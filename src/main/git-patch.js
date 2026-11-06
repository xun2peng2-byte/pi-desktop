// 按块 / 按行暂存、取消暂存、回滚：从当前 diff 只挑出所选改动行拼成补丁，用 git apply 应用。
// - 暂存：未暂存 diff（index → 工作区）的所选行 → git apply --cached
// - 取消暂存：已暂存 diff（HEAD → index）的所选行 → git apply --cached --reverse
// - 回滚：未暂存 diff 的所选行 → git apply --reverse（先在内存保留补丁，可一键恢复）
// 应用前重新读取 diff 并比对指纹：界面看到的 diff 已过期（AI 代理或编辑器改了文件）就拒绝，要求刷新后重选。
// git apply 默认原子执行：任何一块对不上都不会改动文件。
"use strict";

const git = require("./git");
const GitModel = require("../renderer/git-model");

const ACTIONS = {
  stage: { source: "unstaged", reverse: false, args: ["apply", "--cached", "--whitespace=nowarn", "-"] },
  unstage: { source: "staged", reverse: true, args: ["apply", "--cached", "--reverse", "--whitespace=nowarn", "-"] },
  discard: { source: "unstaged", reverse: true, args: ["apply", "--reverse", "--whitespace=nowarn", "-"] },
};
const MAX_BACKUPS = 20;
const backups = new Map(); // id -> { root, file, patch }
let backupSeq = 0;

function parseSelection(lines, hunks, file) {
  const keys = new Set();
  for (const key of Array.isArray(lines) ? lines : []) {
    if (typeof key === "string" && /^\d+:\d+$/.test(key)) keys.add(key);
  }
  for (const index of Array.isArray(hunks) ? hunks : []) {
    if (Number.isInteger(index)) for (const key of GitModel.hunkLineKeys(file, index)) keys.add(key);
  }
  return keys;
}

async function applyLines(cwd, { file, action, fingerprint, lines, hunks } = {}) {
  const spec = ACTIONS[action];
  if (!spec) throw new Error("无效的按行操作");
  if (typeof file !== "string" || !file || file.includes("\0")) throw new Error("无效文件路径");
  const root = await git.repoRoot(cwd);
  if (!root) return { ok: false, error: "当前项目不是 git 仓库", notRepo: true };
  const current = await git.runGit(git.fileDiffArgs(file, { staged: spec.source === "staged" }), root);
  if (current.code !== 0) return git.failure(current);
  if (current.truncated) return { ok: false, error: "diff 过大，只能整文件操作" };
  if (!fingerprint || git.diffFingerprint(current.stdout) !== fingerprint) {
    return { ok: false, stale: true, error: "文件内容已变化，请刷新差异后重新选择" };
  }
  const parsed = GitModel.parseUnifiedDiff(current.stdout).files;
  if (parsed.length !== 1) return { ok: false, error: "差异包含多个文件，无法按行操作" };
  const support = GitModel.lineOpsSupport(parsed[0]);
  if (!support.ok) return { ok: false, error: support.reason };
  const selected = parseSelection(lines, hunks, parsed[0]);
  let patch;
  try {
    patch = GitModel.buildPartialPatch(parsed[0], (h, i) => selected.has(`${h}:${i}`), { reverse: spec.reverse });
  } catch (error) {
    return { ok: false, error: error.message };
  }
  if (!patch) return { ok: false, error: "没有选中任何改动行" };
  const r = await git.runGit(spec.args, root, { input: patch });
  if (r.code !== 0) return git.failure(r, { detail: [r.stdout, r.stderr].filter(Boolean).join("\n").trim() || null });
  if (action !== "discard") return { ok: true };
  const id = String(++backupSeq);
  backups.set(id, { root, file, patch });
  while (backups.size > MAX_BACKUPS) backups.delete(backups.keys().next().value);
  return { ok: true, backup: id };
}

/** 恢复被回滚的行：把保存的补丁正向应用回工作区；这些位置后来又被改过时 git apply 会拒绝 */
async function restoreLines(cwd, backup) {
  const saved = backups.get(String(backup));
  if (!saved) return { ok: false, error: "备份已失效，无法恢复" };
  const root = await git.repoRoot(cwd);
  if (root !== saved.root) return { ok: false, error: "备份不属于当前仓库" };
  const r = await git.runGit(["apply", "--whitespace=nowarn", "-"], root, { input: saved.patch });
  if (r.code !== 0) return git.failure(r, { detail: [r.stdout, r.stderr].filter(Boolean).join("\n").trim() || null });
  backups.delete(String(backup));
  return { ok: true, file: saved.file };
}

module.exports = { applyLines, restoreLines };
