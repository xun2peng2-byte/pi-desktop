// Git 面板「撤销上一次操作」：本次会话内、按仓库保留最近 20 条本地写操作记录（只在内存中，不持久化）。
// 每条记录在操作前后各读一次 HEAD / 分支；撤销前重新校验仓库仍处于操作刚完成时的状态，
// 被 AI 代理、终端或其他工具改动过就拒绝，绝不在陌生状态上回退。
// 设计参考 viff（https://github.com/1lck/viff，MIT）internal/app/undo.go。
"use strict";

const git = require("./git");

const UNDO_LIMIT = 20;
const records = new Map(); // repo root -> 记录数组（新的在后）
let seq = 0;

const HEAD_KINDS = new Set(["commit", "amend", "merge", "pull", "cherryPick", "revert", "reset", "checkout"]);
const BRANCH_KINDS = new Set(["createBranch", "deleteBranch", "renameBranch"]);

/** HEAD 当前指向：提交 hash 与检出的分支（游离 HEAD 时 branch 为空；尚无提交时 head 为空） */
async function headState(root) {
  const [sym, sha] = await Promise.all([
    git.runGit(["symbolic-ref", "--quiet", "--short", "HEAD"], root),
    git.runGit(["rev-parse", "--verify", "-q", "HEAD"], root),
  ]);
  // symbolic-ref 对游离 HEAD 返回 1；rev-parse 对未出生分支返回 1，都不是错误
  if (sym.code !== 0 && sym.code !== 1) throw new Error(git.shortErr(sym));
  if (sha.code !== 0 && sha.code !== 1) throw new Error(git.shortErr(sha));
  return { branch: sym.code === 0 ? sym.stdout.trim() : "", head: sha.code === 0 ? sha.stdout.trim() : "" };
}

async function branchHash(root, name) {
  const r = await git.runGit(["rev-parse", "--verify", "-q", `refs/heads/${name}`], root);
  return r.code === 0 ? r.stdout.trim() : "";
}

function sameState(a, b) {
  return !!a && !!b && a.head === b.head && a.branch === b.branch;
}

/** 记录一次已成功的写操作；什么都没改变的操作（已是最新的合并等）不记录 */
function record(root, entry) {
  if (!HEAD_KINDS.has(entry.kind) && !BRANCH_KINDS.has(entry.kind)) return null;
  if (HEAD_KINDS.has(entry.kind)) {
    const changed = entry.kind === "checkout" ? !sameState(entry.before, entry.after) : entry.before.head !== entry.after.head;
    if (!changed) return null;
  }
  const list = records.get(root) || [];
  const saved = { ...entry, root, id: ++seq, at: Date.now() };
  list.push(saved);
  if (list.length > UNDO_LIMIT) list.splice(0, list.length - UNDO_LIMIT);
  records.set(root, list);
  return saved;
}

function latest(root) {
  const list = records.get(root);
  return list && list.length ? list[list.length - 1] : null;
}

function describe(entry) {
  if (!entry) return null;
  return { id: entry.id, kind: entry.kind, label: entry.label, at: entry.at, count: (records.get(entry.root) || []).length };
}

async function peek(cwd) {
  const root = await git.repoRoot(cwd);
  if (!root) return { ok: true, entry: null };
  return { ok: true, entry: describe(latest(root)) };
}

function refused(error) {
  return { ok: false, refused: true, error };
}

async function run(root, args, options) {
  const r = await git.runGit(args, root, options);
  if (r.code !== 0) throw Object.assign(new Error(git.shortErr(r)), { result: r });
  return r;
}

/** 回到操作前检出的位置：原来在分支上就切回分支，否则游离到原提交 */
async function checkoutBefore(root, before) {
  if (before.branch) return run(root, ["checkout", before.branch, "--"]);
  if (!before.head) throw new Error("操作前没有可检出的提交");
  return run(root, ["checkout", "--detach", before.head, "--"]);
}

async function undoHeadKind(root, entry, current) {
  if (!sameState(current, entry.after)) {
    return refused("仓库状态已变化（HEAD 或分支已被其他操作改动），无法安全撤销");
  }
  const { before } = entry;
  if (entry.kind === "checkout") {
    await checkoutBefore(root, before);
    return { ok: true };
  }
  if (!before.head) {
    // 首次提交：删掉分支引用即回到「尚无提交」，暂存区内容保持不变
    if (entry.kind !== "commit" || !entry.after.branch) return refused("首个提交之前的状态无法通过撤销恢复");
    await run(root, ["update-ref", "-d", `refs/heads/${entry.after.branch}`, entry.after.head]);
    return { ok: true };
  }
  if (entry.kind === "commit" || entry.kind === "amend") {
    // 软回退：提交里的改动回到暂存区，工作区不动
    await run(root, ["reset", "--soft", before.head]);
    return { ok: true };
  }
  if (entry.kind === "reset" && entry.mode === "soft") {
    await run(root, ["reset", "--soft", before.head]);
    return { ok: true };
  }
  if (entry.kind === "reset" && entry.mode === "mixed") {
    // 工作区未被 mixed reset 改动；回到原提交后原先暂存的内容变为未暂存，不丢数据
    await run(root, ["reset", "--mixed", "-q", before.head]);
    return { ok: true };
  }
  // 合并 / 拉取 / 拣选 / 还原 / hard、keep 重置：--keep 会拒绝覆盖本地改动，失败时什么都不改
  await run(root, ["reset", "--keep", before.head]);
  return { ok: true };
}

async function undoBranchKind(root, entry, current) {
  if (entry.kind === "createBranch") {
    if ((await branchHash(root, entry.name)) !== entry.hash) {
      return refused(`分支 ${entry.name} 已被移动或删除，无法安全撤销`);
    }
    if (current.branch === entry.name) {
      if (!sameState(current, entry.after)) return refused("仓库状态已变化，无法安全撤销");
      await checkoutBefore(root, entry.before);
    }
    await run(root, ["branch", "-D", entry.name]);
    return { ok: true };
  }
  if (entry.kind === "deleteBranch") {
    if (await branchHash(root, entry.name)) return refused(`已存在同名分支 ${entry.name}，无法恢复`);
    await run(root, ["branch", entry.name, entry.hash]);
    return { ok: true };
  }
  // renameBranch
  if ((await branchHash(root, entry.name)) !== entry.hash) return refused(`分支 ${entry.name} 已被移动或删除，无法安全撤销`);
  if (await branchHash(root, entry.oldName)) return refused(`已存在同名分支 ${entry.oldName}，无法改回原名`);
  await run(root, ["branch", "-m", entry.name, entry.oldName]);
  return { ok: true };
}

/** 撤销最近一条记录；expectId 防止界面显示的记录与实际执行的不一致 */
async function undoLatest(cwd, { expectId } = {}) {
  const root = await git.repoRoot(cwd);
  if (!root) return { ok: false, error: "当前项目不是 git 仓库", notRepo: true };
  const entry = latest(root);
  if (!entry) return refused("没有可撤销的操作");
  if (expectId !== undefined && expectId !== entry.id) return refused("可撤销的操作已变化，请刷新后重试");
  const operation = await git.operationState(root);
  if (operation) return refused("仓库正处于合并、变基等操作中，请先完成或中止");
  const current = await headState(root);
  let result;
  try {
    result = HEAD_KINDS.has(entry.kind) ? await undoHeadKind(root, entry, current) : await undoBranchKind(root, entry, current);
  } catch (error) {
    // Git 拒绝执行（例如本地改动会被覆盖）：仓库未被改动，记录保留，用户处理后可再试
    return error.result ? git.failure(error.result) : { ok: false, error: error.message || String(error) };
  }
  if (!result.ok) return result;
  const list = records.get(root);
  list.pop();
  if (!list.length) records.delete(root);
  return { ok: true, label: entry.label, next: describe(latest(root)) };
}

/** 测试与切换仓库时使用 */
function clear(root) {
  if (root) records.delete(root);
  else records.clear();
}

module.exports = { headState, branchHash, record, peek, undoLatest, clear, UNDO_LIMIT };
