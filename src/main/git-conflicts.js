"use strict";

const fs = require("fs");
const fsp = require("fs/promises");
const path = require("path");
const { createHash } = require("crypto");
const git = require("./git");
const { operationResult } = require("./git-ops");

const MAX_TEXT_BYTES = 400 * 1024;
const TEXT_MODES = new Set(["100644", "100755"]);
const LITERAL_ENV = { GIT_LITERAL_PATHSPECS: "1" };

async function checkedGit(root, args, options = {}) {
  const r = await git.runGit(args, root, { ...options, env: { ...LITERAL_ENV, ...options.env } });
  if (r.code !== 0) throw new Error([r.stdout, r.stderr, git.shortErr(r)].filter(Boolean).join("\n"));
  return r;
}

async function conflictPath(cwd, file) {
  const root = await git.repoRoot(cwd);
  if (!root) throw new Error("当前项目不是 Git 仓库");
  if (typeof file !== "string" || !file || file.includes("\0") || path.isAbsolute(file)) throw new Error("无效文件路径");
  const full = path.resolve(root, file);
  const relative = path.relative(root, full);
  if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`)) throw new Error("文件不在仓库内");
  // 不允许通过父目录符号链接修改仓库外的文件。
  const parent = await fsp.realpath(path.dirname(full));
  const realRoot = await fsp.realpath(root);
  if (parent !== realRoot && !parent.startsWith(realRoot + path.sep)) throw new Error("文件父目录位于仓库外");
  return { root, full };
}

function textContent(buffer) {
  if (buffer.length > MAX_TEXT_BYTES || buffer.includes(0)) return null;
  const text = buffer.toString("utf8");
  return Buffer.from(text, "utf8").equals(buffer) ? text : null;
}

async function workVersion(full) {
  let stat;
  try { stat = await fsp.lstat(full); }
  catch (error) {
    if (error.code === "ENOENT") return { content: "", fingerprint: "missing", editable: true };
    throw error;
  }
  if (!stat.isFile()) return { content: null, fingerprint: `${stat.mode}:${stat.mtimeMs}`, editable: false };
  const hash = createHash("sha256");
  for await (const chunk of fs.createReadStream(full)) hash.update(chunk);
  const content = stat.size <= MAX_TEXT_BYTES ? textContent(await fsp.readFile(full)) : null;
  return { content, fingerprint: hash.digest("hex"), editable: content !== null };
}

async function snapshot(cwd, file) {
  const { root, full } = await conflictPath(cwd, file);
  const r = await checkedGit(root, ["ls-files", "--unmerged", "-z", "--", file]);
  if (r.truncated) throw new Error("冲突索引过大，请使用外部工具处理");
  const entries = r.stdout.split("\0").filter(Boolean).map((line) => {
    const match = /^(\d+) ([0-9a-f]+) ([123])\t/.exec(line);
    if (!match || line.slice(match[0].length) !== file) throw new Error("冲突路径与索引不一致");
    return { mode: match[1], oid: match[2], stage: Number(match[3]) };
  });
  if (!entries.length) throw new Error("该文件已不处于冲突状态，请刷新");
  const work = await workVersion(full);
  const version = createHash("sha256").update(r.stdout).update(work.fingerprint).digest("hex");
  return { root, full, entries, work, version };
}

async function stageContent(root, entry) {
  if (!entry) return { exists: false, content: "", editable: true };
  if (!TEXT_MODES.has(entry.mode)) return { exists: true, content: null, editable: false };
  const r = await checkedGit(root, ["cat-file", "blob", entry.oid]);
  const content = r.truncated || r.stdout.includes("\0") || r.stdout.includes("\ufffd") ? null : r.stdout;
  return { exists: true, content, editable: content !== null };
}

async function read(cwd, { file }) {
  const snap = await snapshot(cwd, file);
  const [base, ours, theirs] = await Promise.all([1, 2, 3].map((stage) =>
    stageContent(snap.root, snap.entries.find((entry) => entry.stage === stage))));
  return {
    ok: true, file, version: snap.version, base, ours, theirs,
    result: snap.work.content,
    editable: snap.work.editable && [base, ours, theirs].every((side) => side.editable),
    operation: await git.operationState(snap.root),
  };
}

async function resolve(cwd, { file, version, choice, content }) {
  if (!["ours", "theirs", "edited", "working"].includes(choice)) throw new Error("无效冲突处理方式");
  const snap = await snapshot(cwd, file);
  if (typeof version !== "string" || version !== snap.version) throw new Error("文件或冲突状态已变化，请重新打开后处理，未覆盖现有修改");
  if (choice === "edited") await saveEdited(snap, content);
  if (choice === "ours" || choice === "theirs") {
    const entry = snap.entries.find((item) => item.stage === (choice === "ours" ? 2 : 3));
    if (!entry) {
      await checkedGit(snap.root, ["rm", "--", file]);
      return { ok: true };
    }
    await checkedGit(snap.root, ["checkout", `--${choice}`, "--", file]);
  }
  if (choice === "working" && snap.work.content !== null) assertResolved(snap.work.content);
  await checkedGit(snap.root, ["add", "-A", "--", file]);
  return { ok: true };
}

function assertResolved(content) {
  if (/^(<{7,}|\|{7,}|={7,}|>{7,})(?: |\r?$)/m.test(content)) throw new Error("文件仍包含冲突标记，请先完成编辑");
}

async function saveEdited(snap, content) {
  if (typeof content !== "string" || Buffer.byteLength(content) > MAX_TEXT_BYTES || content.includes("\0")) throw new Error("无效合并内容或内容过大");
  if (!snap.work.editable || snap.entries.some((entry) => !TEXT_MODES.has(entry.mode))) throw new Error("二进制文件、符号链接或子模块不能作为文本保存");
  assertResolved(content);
  // textarea 会把 CRLF 归一化为 LF，写回时保留工作区原有的换行风格。
  const result = snap.work.content?.includes("\r\n") ? content.replace(/\r?\n/g, "\r\n") : content;
  await fsp.writeFile(snap.full, result, { flag: "w" });
}

async function finish(cwd, { operation, abort = false }) {
  if (typeof abort !== "boolean") throw new Error("无效中止选项");
  const st = await git.status(cwd);
  if (!st.ok) return st;
  if (!["merge", "rebase", "cherry-pick", "revert"].includes(operation) || st.operation !== operation) {
    return { ok: false, error: "当前操作状态已变化，请刷新" };
  }
  if (!abort && st.conflicts.length) return { ok: false, conflict: true, error: "请先解决所有冲突" };
  const r = await git.runGit([operation, abort ? "--abort" : "--continue"], st.root, {
    timeoutMs: git.NETWORK_TIMEOUT_MS,
    env: { GIT_EDITOR: "true", GIT_SEQUENCE_EDITOR: "true" },
  });
  return operationResult(st.root, r);
}

module.exports = { read, resolve: git.serializeWrites(resolve), finish: git.serializeWrites(finish) };
