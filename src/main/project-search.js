"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { Worker } = require("node:worker_threads");
const { isSearchableFile, walkFiles } = require("./workspace-files");
const { safeTarget } = require("./checkpoint-files");

const cap = 2 * 1024 * 1024;
const fingerprint = bytes => crypto.createHash("sha256").update(bytes).digest("hex");

async function files(root, git) {
  const result = await git.runGit(["ls-files", "--cached", "--others", "--exclude-standard", "-z", "--", "."], root);
  const paths = result.code === 0 ? result.stdout.split("\0") : await walkFiles(fs, path, root);
  return [...new Set(paths.map(file => file.split(path.sep).join("/")).filter(file =>
    file && isSearchableFile(file) && !/(?:^|\/)(?:\.git|node_modules|\.venv|vendor)(?:$|\/)|\.(?:pem|p12|key|min\.js)$/i.test(file)))].slice(0, 20000);
}

async function read(root, relative) {
  const file = await safeTarget(root, relative);
  const stat = await fs.promises.lstat(file);
  if (stat.size > cap || !stat.isFile() || stat.isSymbolicLink()) throw new Error("跳过大文件、链接或目录");
  const bytes = await fs.promises.readFile(file);
  if (bytes.includes(0) || !require("node:buffer").isUtf8(bytes)) throw new Error("仅支持 UTF-8 文本");
  return { file, text: bytes.toString(), revision: fingerprint(bytes), mode: stat.mode };
}

function matcher(request) {
  const query = request.query;
  if (typeof query !== "string" || !query || query.length > 512 || /[\r\n\0]/.test(query)) throw new Error("请输入单行搜索词");
  const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(escaped, request.matchCase ? "gu" : "giu");
}

async function search(root, request, git, signal) {
  const pattern = matcher(request);
  const list = await files(root, git);
  const matches = [];
  let skipped = 0, scanned = 0, total = 0, truncated = false;
  for (let i = 0; i < list.length; i += 8) {
    signal?.throwIfAborted();
    const batch = await Promise.all(list.slice(i, i + 8).map(async relative => {
      try { return { relative, ...await read(root, relative) }; } catch { skipped++; return null; }
    }));
    for (const doc of batch) {
      if (!doc) continue;
      scanned++;
      const lines = [];
      let count = 0;
      let line = 1, last = 0;
      for (const match of doc.text.matchAll(pattern)) {
        count++;
        if (lines.length >= 25) continue;
        const offset = match.index;
        let newline;
        while ((newline = doc.text.indexOf("\n", last)) !== -1 && newline < offset) { last = newline + 1; line++; }
        lines.push({ line, column: offset - last + 1, text: doc.text.slice(Math.max(last, offset - 65),
          Math.min(newline < 0 ? Infinity : newline, offset + 145)).trim() });
      }
      if (count) matches.push({ file: doc.relative, revision: doc.revision, lines, count });
      total += count;
    }
    if (matches.length >= 300) { truncated = i + 8 < list.length; break; }
  }
  return { matches, total, scanned, skipped, truncated: truncated || list.length === 20000 };
}

async function replace(root, request, git) {
  const pattern = matcher(request);
  const replacement = request.replacement;
  if (typeof replacement !== "string" || replacement.length > 8192 || !request.files?.length || request.files.length > 310)
    throw new Error("请选择需要替换的文件");
  const allowed = new Set(await files(root, git));
  const prepared = [];
  let size = 0, count = 0;
  for (const { file, revision } of request.files) {
    if (!allowed.delete(file)) throw new Error("文件不在搜索范围内");
    const doc = await read(root, file);
    if (doc.revision !== revision) throw new Error("搜索后文件有变化，请重新搜索 " + file);
    let occurrences = 0;
    for (const _ of doc.text.matchAll(pattern)) {
      occurrences++;
      if (occurrences * replacement.length > cap) throw new Error("替换结果过大 " + file);
    }
    if (!occurrences) throw new Error("搜索条件已变化，请重新搜索");
    const next = doc.text.replace(pattern, () => replacement);
    if (Buffer.byteLength(next) > cap || (size += Buffer.byteLength(next) + Buffer.byteLength(doc.text)) > 48 * 1024 * 1024)
      throw new Error("替换结果过大，请分批替换");
    prepared.push({ ...doc, relative: file, next });
    count += occurrences;
  }
  const completed = [];
  const commit = async (doc, value) => {
    const temp = doc.file + "." + crypto.randomUUID() + ".tmp";
    try {
      await fs.promises.writeFile(temp, value, { flag: "wx", mode: doc.mode & 0o777 });
      const current = await read(root, doc.relative);
      if (current.revision !== (value === doc.next ? doc.revision : fingerprint(doc.next))) throw new Error("替换期间文件有变化 " + doc.relative);
      await fs.promises.rename(temp, doc.file);
    } finally { await fs.promises.rm(temp, { force: true }); }
  };
  try {
    for (const doc of prepared) { await commit(doc, doc.next); completed.push(doc); }
  } catch (error) {
    const failed = [];
    for (const doc of completed.reverse()) {
      try { await commit(doc, doc.text); } catch { failed.push(doc.relative); }
    }
    if (failed.length) throw new Error(error.message + "。以下文件未能自动还原 " + failed.join("、"));
    throw error;
  }
  return { count, files: prepared.length };
}

async function language(root, request, git) {
  root = await fs.promises.realpath(root);
  const requested = path.resolve(request.file);
  if ((await fs.promises.lstat(requested)).isSymbolicLink()) throw new Error("不分析符号链接");
  const resolved = await fs.promises.realpath(requested);
  const file = path.relative(root, resolved).split(path.sep).join("/");
  if (!/\.[cm]?[jt]sx?$/i.test(file) || typeof request.text !== "string" || request.text.length > cap)
    throw new Error("请选择 2 MiB 以内的 JavaScript 或 TypeScript 文件");
  await safeTarget(root, file);
  const paths = (await files(root, git)).filter(name => /\.[cm]?[jt]sx?$/i.test(name) && name !== file);
  const docs = [[path.resolve(root, file), request.text]];
  let bytes = 0;
  for (let i = 0; i < Math.min(800, paths.length) && bytes < 12 * 1024 * 1024; i += 8) {
    const group = await Promise.all(paths.slice(i, i + 8).map(name => read(root, name).catch(() => null)));
    for (const doc of group) if (doc) { bytes += doc.text.length; docs.push([doc.file, doc.text]); }
  }
  return new Promise((resolve, reject) => {
    const worker = new Worker(require.resolve("./editor-language"), { workerData: { root, docs, offset: request.offset },
      resourceLimits: { maxOldGenerationSizeMb: 320 } });
    const timeout = setTimeout(() => { reject(new Error("语言服务超时")); worker.terminate(); }, 25000);
    worker.once("message", resolve);
    worker.once("error", reject);
    worker.once("exit", () => { clearTimeout(timeout); reject(new Error("语言服务已退出")); });
  });
}

function registerProjectSearch({ ipcMain, resolveAuthorizedRoot, git }) {
  const pending = new Map();
  ipcMain.handle("files:project", async ({ sender }, request = {}) => {
    const id = sender.id;
    try {
      const { realRoot, error } = await resolveAuthorizedRoot(request.root);
      if (error || !realRoot) throw new Error(error || "无效项目");
      if (request.action === "replace") return { ok: true, ...await git.withRepoLock(realRoot, () => replace(realRoot, request, git)) };
      if (request.action === "language") return { ok: true, ...await language(realRoot, request, git) };
      if (request.action !== "search") throw new Error("无效操作");
      pending.get(id)?.abort();
      const controller = new AbortController();
      pending.set(id, controller);
      try { return { ok: true, ...await search(realRoot, request, git, controller.signal) }; }
      finally { if (pending.get(id) === controller) pending.delete(id); }
    } catch (error) { return { ok: false, error: error.message }; }
  });
}

module.exports = { registerProjectSearch, search, replace, language };
