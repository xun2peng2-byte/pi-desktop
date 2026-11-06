// 项目 git 仓库管理 —— 变更操作层（stage / commit / branch / merge / pull / push）
// 以及「AI 生成提交信息」（短命 pi -p 进程，不污染当前会话）。
// 所有写操作失败时原样返回 git 错误（不静默兜底），由渲染层展示详情。
"use strict";

const fsp = require("fs/promises");
const path = require("path");
const git = require("./git");
const { resolvePiCli } = require("./pi-path");
const { runPiOneShot } = require("./pi-oneshot");
const undo = require("./git-undo");
const patches = require("./git-patch");

// ---------------------------------------------------------------------------
// 参数校验
// ---------------------------------------------------------------------------

const BRANCH_NAME_RE = /^(?!\/)(?!.*\/\/)(?!.*\.\.)(?!.*@\{)[\w][\w.\-\/]*(?<!\/)(?<!\.lock)(?<![.\/])$/;

function assertFiles(files) {
  if (!Array.isArray(files) || !files.length || files.some((f) => typeof f !== "string" || !f)) {
    throw new Error("文件列表为空");
  }
}

function assertBranchName(name) {
  if (typeof name !== "string" || !BRANCH_NAME_RE.test(name) || name.length > 200) {
    throw new Error(`分支名不合法：${name}`);
  }
}

// ---------------------------------------------------------------------------
// 暂存 / 提交
// ---------------------------------------------------------------------------

async function stage(cwd, files) {
  assertFiles(files);
  const root = await mustRoot(cwd);
  const r = await git.runGit(["add", "--", ...files], root);
  if (r.code !== 0) return git.failure(r);
  return { ok: true };
}

async function unstage(cwd, files) {
  assertFiles(files);
  const root = await mustRoot(cwd);
  // 无 HEAD（初始提交前）时用 rm --cached，否则 restore --staged
  const head = await git.runGit(["rev-parse", "--verify", "HEAD"], root);
  const args =
    head.code === 0
      ? ["restore", "--staged", "--", ...files]
      : ["rm", "-r", "--cached", "--", ...files];
  const r = await git.runGit(args, root);
  if (r.code !== 0) return git.failure(r);
  return { ok: true };
}

/** 先保留选中文件的工作区和索引快照，再丢弃工作区改动。 */
async function discard(cwd, files) {
  assertFiles(files);
  const root = await mustRoot(cwd);
  const listed = await git.runGit(["ls-files", "-z", "--", ...files], root);
  if (listed.code !== 0) return git.failure(listed);
  const trackedSet = new Set(listed.stdout.split("\0").filter(Boolean));
  const untracked = files.filter((file) => !trackedSet.has(file));
  if (untracked.length) {
    // 未跟踪文件先入索引才能进带 pathspec 的 stash；
    // 不能改用 stash push -u：它内部 git add 被 .gitignore 命中的目录时会失败
    const staged = await git.runGit(["add", "--", ...untracked], root);
    if (staged.code !== 0) return git.failure(staged);
  }
  const before = await git.runGit(["rev-parse", "-q", "--verify", "refs/stash"], root);
  const saved = await git.runGit(["stash", "push", "-m", "PI Desktop 丢弃前备份", "--", ...files], root);
  if (saved.code !== 0) return git.failure(saved);
  const after = await git.runGit(["rev-parse", "-q", "--verify", "refs/stash"], root);
  const backup = after.code === 0 && after.stdout.trim() !== before.stdout.trim() ? after.stdout.trim() : null;
  if (!backup) return { ok: true }; // 没有更改可丢弃
  const restored = await git.runGit(["stash", "apply", "--index", backup], root);
  if (restored.code !== 0) return { ok: false, error: `备份已保存为 ${backup}，但恢复工作区失败：${git.shortErr(restored)}` };
  // 只回滚选中路径：索引和工作区一起回 HEAD，新增文件退回未跟踪后由 clean 删掉
  const rolled = await rollback(root, files);
  if (!rolled.ok) return { ok: false, error: `备份 ${backup} 已保留：${rolled.error}` };
  const cleaned = await git.runGit(["clean", "-f", "--", ...files], root);
  if (cleaned.code !== 0) return { ok: false, error: `备份 ${backup} 已保留：${git.shortErr(cleaned)}` };
  return { ok: true, backup };
}

async function restoreDiscard(cwd, backup) {
  if (typeof backup !== "string" || !/^[0-9a-f]{40,64}$/.test(backup)) throw new Error("备份标识不合法");
  const root = await mustRoot(cwd);
  const result = await git.runGit(["stash", "apply", "--index", backup], root);
  return result.code === 0 ? { ok: true } : git.failure(result);
}

/**
 * 回滚文件到 HEAD 状态（PyCharm Rollback）：
 * - HEAD 中存在的文件：索引 + 工作区都恢复（--staged --worktree）；
 * - HEAD 中不存在的文件（新增未提交）：仅移出索引（内容保留为未跟踪，不丢数据）。
 */
async function rollback(cwd, files) {
  assertFiles(files);
  const root = await mustRoot(cwd);
  const inHead = [];
  const notInHead = [];
  for (const f of files) {
    // HEAD:path 对路径中的特殊字符安全（走 argv 不走 shell）
    const probe = await git.runGit(["cat-file", "-e", `HEAD:${f}`], root);
    (probe.code === 0 ? inHead : notInHead).push(f);
  }
  if (inHead.length) {
    const r = await git.runGit(["restore", "--source=HEAD", "--staged", "--worktree", "--", ...inHead], root);
    if (r.code !== 0) return git.failure(r);
  }
  if (notInHead.length) {
    const r = await git.runGit(["rm", "-r", "--cached", "--ignore-unmatch", "--quiet", "--", ...notInHead], root);
    if (r.code !== 0) return git.failure(r);
  }
  return { ok: true };
}

/** 从磁盘删除文件（tracked 删除后显示为「已删除」变更，可再回滚恢复；untracked 不可恢复）。 */
async function deleteFiles(cwd, files) {
  assertFiles(files);
  const root = await mustRoot(cwd);
  // git 返回的根路径是正斜杠风格（E:/...），先归一化再做包含判断
  const rootN = path.normalize(root);
  for (const f of files) {
    const resolved = path.resolve(rootN, f);
    if (resolved !== rootN && !resolved.startsWith(rootN + path.sep)) {
      return { ok: false, error: `非法路径：${f}` };
    }
    await fsp.rm(resolved, { recursive: true, force: true });
  }
  return { ok: true };
}

/** 把路径追加到仓库根 .gitignore（幂等：已存在则返回 already）。 */
async function addToGitignore(cwd, file) {
  if (typeof file !== "string" || !file.trim()) return { ok: false, error: "路径为空" };
  const root = await mustRoot(cwd);
  const rootN = path.normalize(root);
  const resolved = path.resolve(rootN, file);
  if (resolved !== rootN && !resolved.startsWith(rootN + path.sep)) {
    return { ok: false, error: `非法路径：${file}` };
  }
  const line = "/" + file.replace(/\\/g, "/").replace(/^\/+/, "");
  const giPath = path.join(root, ".gitignore");
  let content = "";
  try {
    content = await fsp.readFile(giPath, "utf8");
  } catch {
    // 文件不存在 → 直接新建
  }
  const lines = content.split(/\r?\n/).map((l) => l.trim());
  if (lines.includes(line) || lines.includes(line.slice(1))) return { ok: true, already: true };
  const prefix = content && !content.endsWith("\n") ? "\n" : "";
  await fsp.appendFile(giPath, `${prefix}${line}\n`);
  return { ok: true };
}

/**
 * 提交勾选的文件：`git commit -F - -- <paths>`（消息走 stdin，避免转义问题）。
 * pathspec 语义：只提交这些路径的工作区内容，其余已暂存改动保持不动 —— 与勾选语义一致。
 * 未跟踪文件需先 add 才能进入 pathspec 提交。
 */
async function commit(cwd, { message, files, amend = false }) {
  if (typeof message !== "string" || !message.trim()) return { ok: false, error: "提交信息为空" };
  files = Array.isArray(files) ? files : [];
  const root = await mustRoot(cwd);
  const st = await git.status(root);
  if (!st.ok) return st;
  if (st.conflicts.length) return { ok: false, conflict: true, error: "请先解决所有冲突并标记为已解决" };
  if (st.operation && st.operation !== "merge") {
    return { ok: false, operation: st.operation, error: "请使用「继续操作」完成当前变基或拣选，不要创建普通提交" };
  }
  if (st.operation === "merge") {
    if (amend) return { ok: false, error: "合并期间不能修正上一条提交" };
    const r = await git.runGit(["commit", "-F", "-"], root, { input: message });
    return operationResult(root, r);
  }
  if (!amend && !files.length) return { ok: false, error: "未选择要提交的文件" };
  const untracked = files.filter((f) => f.startsWith("?? ")).map((f) => f.slice(3));
  if (untracked.length) {
    const add = await git.runGit(["add", "--", ...untracked], root);
    if (add.code !== 0) return git.failure(add);
  }
  const paths = files.map((f) => (f.startsWith("?? ") ? f.slice(3) : f));
  const args = ["commit", "-F", "-"];
  if (amend) args.push("--amend", "--reset-author");
  // 无路径的 amend 只替换消息，不带入其他已暂存改动。
  if (amend && !paths.length) args.push("--only", "--allow-empty");
  args.push("--", ...paths);
  const r = await git.runGit(args, root, { input: message });
  if (r.code !== 0) return git.failure(r, { detail: [r.stdout, r.stderr].filter(Boolean).join("\n").trim() || null });
  return { ok: true, output: r.stdout.trim() };
}

// ---------------------------------------------------------------------------
// 分支操作
// ---------------------------------------------------------------------------

async function mustRoot(cwd) {
  const root = await git.repoRoot(cwd);
  if (!root) {
    const err = new Error("当前项目不是 git 仓库");
    err.notRepo = true;
    throw err;
  }
  return root;
}

/** 切换分支；dirty 冲突时返回 dirtyConflict 标记，由渲染层确认后再走 stash 流程 */
async function checkout(cwd, name) {
  assertBranchName(name);
  const root = await mustRoot(cwd);
  const r = await git.runGit(["checkout", name], root, { timeoutMs: git.NETWORK_TIMEOUT_MS });
  if (r.code !== 0) {
    const text = (r.stderr + r.stdout).toLowerCase();
    const dirtyConflict = text.includes("would be overwritten") || text.includes("local changes");
    return git.failure(r, { detail: (r.stderr || "").trim() || null, dirtyConflict });
  }
  return { ok: true };
}

/** 用户确认后：stash → checkout → stash pop（PyCharm Smart Checkout 语义） */
async function checkoutWithStash(cwd, name) {
  assertBranchName(name);
  const root = await mustRoot(cwd);
  const steps = [];
  const stash = await git.runGit(["stash", "push", "-u", "-m", "pi-desktop checkout"], root);
  if (stash.code !== 0) return { ok: false, error: `暂存失败：${git.shortErr(stash)}`, steps };
  steps.push("已暂存本地改动");
  const co = await git.runGit(["checkout", name], root, { timeoutMs: git.NETWORK_TIMEOUT_MS });
  if (co.code !== 0) {
    steps.push(`切换失败：${git.shortErr(co)}（改动保留在 stash 中）`);
    return { ok: false, error: `切换分支失败：${git.shortErr(co)}`, steps };
  }
  steps.push(`已切换到 ${name}`);
  const pop = await git.runGit(["stash", "pop"], root);
  if (pop.code !== 0) {
    steps.push("恢复改动时发生冲突，改动保留在 stash 中（git stash pop 手动恢复）");
    return { ok: true, steps, warning: "恢复改动时发生冲突，改动保留在 stash 中" };
  }
  steps.push("已恢复本地改动");
  return { ok: true, steps };
}

async function createBranch(cwd, { name, startPoint = "", checkout = true }) {
  assertBranchName(name);
  if (startPoint && (typeof startPoint !== "string" || startPoint.startsWith("-") || /[\0\n]/.test(startPoint))) {
    throw new Error("无效起点");
  }
  const root = await mustRoot(cwd);
  const args = [checkout ? "checkout" : "branch"];
  if (checkout) args.push("-b");
  args.push(name);
  if (startPoint) args.push(startPoint);
  const r = await git.runGit(args, root);
  if (r.code !== 0) return git.failure(r);
  return { ok: true };
}

async function renameBranch(cwd, { oldName, newName }) {
  assertBranchName(oldName);
  assertBranchName(newName);
  const root = await mustRoot(cwd);
  const r = await git.runGit(["branch", "-m", oldName, newName], root);
  if (r.code !== 0) return git.failure(r);
  return { ok: true };
}

async function deleteBranch(cwd, { name, force = false }) {
  assertBranchName(name);
  const root = await mustRoot(cwd);
  const r = await git.runGit(["branch", force ? "-D" : "-d", name], root);
  if (r.code !== 0) return git.failure(r, { notFullyMerged: /not fully merged/i.test(r.stderr) });
  return { ok: true };
}

async function branchRefInfo(root, name) {
  const fmt = "%(refname)%00%(upstream)%00%(upstream:remotename)%00%(upstream:remoteref)%00%(upstream:track)%00%(push:remotename)%00%(push:remoteref)";
  const r = await git.runGit(["for-each-ref", `--format=${fmt}`, `refs/heads/${name}`], root);
  if (r.code !== 0) return git.failure(r);
  const [localRef, trackingRef, remote, remoteRef, track, pushRemote, pushRemoteRef] = r.stdout.replace(/\r?\n$/, "").split("\0");
  if (localRef !== `refs/heads/${name}`) return { ok: false, error: `本地分支不存在：${name}` };
  return { ok: true, localRef, trackingRef, remote, remoteRef, pushRemote, pushRemoteRef, gone: track.includes("gone") };
}

/** 不切换工作树，按上游 refspec 快进更新指定本地分支及其远端跟踪引用。 */
async function updateBranch(cwd, name) {
  assertBranchName(name);
  const root = await mustRoot(cwd);
  const info = await branchRefInfo(root, name);
  if (!info.ok) return info;
  if (!info.trackingRef) return { ok: false, error: `分支 ${name} 没有跟踪远端`, noUpstream: true };
  if (info.remote === ".") return { ok: false, error: `分支 ${name} 跟踪的是本地分支，无法从远端更新`, localUpstream: true };
  if (!info.remote || !info.remoteRef) return { ok: false, error: `分支 ${name} 的上游配置无效`, invalidUpstream: true };
  if (info.gone) return { ok: false, error: `分支 ${name} 跟踪的远端分支已删除`, upstreamGone: true };
  const refspecs = [`${info.remoteRef}:${info.localRef}`, `${info.remoteRef}:${info.trackingRef}`];
  const r = await git.runGit(["fetch", "--atomic", "--no-tags", info.remote, ...refspecs], root, {
    timeoutMs: git.NETWORK_TIMEOUT_MS,
  });
  if (r.code !== 0) {
    const detail = (r.stderr || r.stdout || "").trim() || null;
    return git.failure(r, { detail, nonFastForward: /non-fast-forward|rejected/i.test(detail || "") });
  }
  return { ok: true, output: (r.stderr || r.stdout || "").trim() };
}

/** 用完整 refspec 推送任意本地分支；无上游时发布到 origin 同名分支。 */
async function pushBranch(cwd, name, expectedTarget) {
  assertBranchName(name);
  const root = await mustRoot(cwd);
  const info = await branchRefInfo(root, name);
  if (!info.ok) return info;
  const remote = info.pushRemote || (info.remote && info.remote !== "." ? info.remote : "origin");
  if (remote === ".") return { ok: false, error: `分支 ${name} 的推送目标是本地仓库`, localUpstream: true };
  if (info.trackingRef && remote === info.remote && !info.remoteRef) {
    return { ok: false, error: `分支 ${name} 的上游配置无效`, invalidUpstream: true };
  }
  const remoteRef = info.pushRemoteRef || (remote === info.remote && info.remoteRef ? info.remoteRef : info.localRef);
  if (expectedTarget && (expectedTarget.branch !== name || expectedTarget.remote !== remote || expectedTarget.remoteRef !== remoteRef)) {
    return { ok: false, error: "推送目标已变化，请确认后重新推送" };
  }
  const args = ["push", "--porcelain"];
  if (!info.trackingRef) args.push("--set-upstream");
  args.push(remote, `${info.localRef}:${remoteRef}`);
  const r = await git.runGit(args, root, { timeoutMs: git.NETWORK_TIMEOUT_MS });
  const target = { branch: name, remote, remoteRef };
  if (r.code !== 0) {
    const detail = [r.stdout, r.stderr].filter(Boolean).join("\n").trim();
    const nonFastForward = /^!\t.*\[rejected\].*\((fetch first|non-fast-forward)\)/m.test(r.stdout);
    return git.failure(r, { detail, nonFastForward, target });
  }
  return { ok: true, output: (r.stdout || r.stderr || "").trim(), target };
}

/** 在指定提交上创建标签；push 为 true 时创建后立即推送远端 */
async function createTag(cwd, { name, hash = "", push = false }) {
  assertBranchName(name); // 标签名与分支名同规则
  const root = await mustRoot(cwd);
  if (hash && !/^[0-9a-f]{4,40}$/i.test(hash)) return { ok: false, error: "无效提交 hash" };
  const args = ["tag", name];
  if (hash) args.push(hash);
  const r = await git.runGit(args, root);
  if (r.code !== 0) return git.failure(r);
  if (!push) return { ok: true };
  const pushed = await pushTag(cwd, name);
  return { ok: true, pushed };
}

async function pushTag(cwd, name) {
  assertBranchName(name);
  const root = await mustRoot(cwd);
  const r = await git.runGit(["push", "origin", `refs/tags/${name}`], root, { timeoutMs: git.NETWORK_TIMEOUT_MS });
  if (r.code !== 0) return git.failure(r, { detail: (r.stderr || "").trim() || null });
  const upToDate = /Everything up-to-date/i.test(r.stderr + r.stdout);
  return { ok: true, upToDate };
}

async function merge(cwd, name) {
  assertBranchName(name);
  const root = await mustRoot(cwd);
  const r = await git.runGit(["merge", "--no-edit", name], root, { timeoutMs: git.NETWORK_TIMEOUT_MS });
  return operationResult(root, r);
}

/** 检出远端分支：已有同名本地分支则直接切换，否则创建跟踪分支 */
async function checkoutRemote(cwd, remoteName) {
  if (typeof remoteName !== "string" || !remoteName.includes("/")) return { ok: false, error: "无效远端分支" };
  const root = await mustRoot(cwd);
  const localName = remoteName.split("/").slice(1).join("/");
  assertBranchName(localName);
  const exists = await git.runGit(["show-ref", "--verify", `refs/heads/${localName}`], root);
  if (exists.code === 0) return checkout(cwd, localName);
  const r = await git.runGit(["checkout", "--track", remoteName], root, { timeoutMs: git.NETWORK_TIMEOUT_MS });
  if (r.code !== 0) return git.failure(r, { detail: (r.stderr || "").trim() || null });
  return { ok: true };
}

// ---------------------------------------------------------------------------
// 远端操作
// ---------------------------------------------------------------------------

async function fetchAll(cwd) {
  const root = await mustRoot(cwd);
  const r = await git.runGit(["fetch", "--all", "--prune"], root, { timeoutMs: git.NETWORK_TIMEOUT_MS });
  if (r.code !== 0) return git.failure(r);
  return { ok: true, output: (r.stderr || r.stdout || "").trim() };
}

async function operationResult(root, r) {
  const st = await git.status(root);
  if (!st.ok) return st;
  const detail = [r.stdout, r.stderr].filter(Boolean).join("\n").trim();
  const conflict = st.conflicts.length > 0;
  if (r.code !== 0 || conflict) {
    return git.failure(r, { error: conflict ? "存在未解决的文件冲突" : git.shortErr(r), detail, conflict, operation: st.operation });
  }
  return { ok: true, output: detail, operation: st.operation };
}

async function configuredPullFlags(root, branch) {
  const [branchRebase, pullRebase, pullFf] = await Promise.all([`branch.${branch}.rebase`, "pull.rebase", "pull.ff"].map(async (key) => {
    const r = await git.runGit(["config", "--get", key], root);
    if (r.code !== 0 && r.code !== 1) throw new Error(git.shortErr(r));
    return r.code === 0 ? r.stdout.trim() : null;
  }));
  const flags = branchRebase === null && pullRebase === null ? ["--no-rebase"] : [];
  // CLI --no-rebase 会隐式放宽配置中的 ff-only，须把用户的约束也放到 CLI。
  return pullFf === "only" ? [...flags, "--ff-only"] : flags;
}

async function validatePullTarget(root, branch, target) {
  if (target.branch !== branch) throw new Error("当前分支已变化，请重新推送");
  const remotes = await git.runGit(["remote"], root);
  if (remotes.code !== 0) throw new Error(git.shortErr(remotes));
  if (!remotes.stdout.split(/\r?\n/).includes(target.remote) || target.remote.startsWith("-")) throw new Error("无效推送远端");
  if (typeof target.remoteRef !== "string" || !target.remoteRef.startsWith("refs/heads/")) throw new Error("无效目标分支");
  const ref = await git.runGit(["check-ref-format", target.remoteRef], root);
  if (ref.code !== 0) throw new Error("无效目标分支");
}

async function pullArgs(root, { strategy = "config", autostash, target } = {}) {
  const strategies = { config: [], merge: ["--no-rebase", "--ff"], rebase: ["--rebase", "--ff"], "ff-only": ["--no-rebase", "--ff-only"] };
  if (!Object.hasOwn(strategies, strategy)) throw new Error("无效更新方式");
  if (autostash !== undefined && typeof autostash !== "boolean") throw new Error("无效自动暂存选项");
  const branch = await git.runGit(["symbolic-ref", "--quiet", "--short", "HEAD"], root);
  if (branch.code !== 0) throw new Error("当前处于游离 HEAD，无法拉取");
  const name = branch.stdout.trim();
  const flags = strategy === "config" ? await configuredPullFlags(root, name) : strategies[strategy];
  const args = ["pull", "--no-edit", ...flags];
  if (autostash !== undefined) args.push(autostash ? "--autostash" : "--no-autostash");
  if (target) {
    await validatePullTarget(root, name, target);
    args.push(target.remote, target.remoteRef);
  }
  return args;
}

async function pull(cwd, options = {}) {
  const root = await mustRoot(cwd);
  const args = await pullArgs(root, options);
  const r = await git.runGit(args, root, { timeoutMs: git.NETWORK_TIMEOUT_MS });
  return operationResult(root, r);
}

async function push(cwd, { target } = {}) {
  const root = await mustRoot(cwd);
  const st = await git.status(root);
  if (!st.ok) return { ok: false, error: st.error };
  if (st.operation || st.conflicts.length) return { ok: false, conflict: !!st.conflicts.length, error: "请先完成或中止当前冲突操作，再推送" };
  if (!st.branch || st.detached) return { ok: false, error: "当前处于游离 HEAD，无法推送" };
  return pushBranch(root, st.branch, target);
}

// ---------------------------------------------------------------------------
// AI 生成提交信息：短命 `pi -p --no-session --no-tools` 进程
// （一次性问答，不写会话文件、不占用工具，不污染当前聊天会话）
// ---------------------------------------------------------------------------

const COMMIT_MSG_PROMPT = `你是 git 提交信息生成器，运行在非交互环境：没有工具可用，无法提问，你的输出会被直接用作提交信息。
根据下面的上下文与变更 diff 生成一条规范的提交信息。
要求：
- 第一行是简洁的标题（中文，不超过 72 个字符，祈使句，说明"做了什么"而非"怎么做"）
- 改动较多时，空一行后用 "- " 列出 2-5 个要点
- 只输出提交信息本身：不要解释、不要提问、不要引号、不要代码块标记、不要 "commit message:" 之类的前缀
- diff 可能不完整：也必须基于现有内容直接给出最佳提交信息，不要说明局限或要求补充内容
`;

const MAX_PROMPT_CHARS = 8000;

/** 生成上下文：最近提交标题（对齐风格）与当前版本（如需版本号前缀可推断），取不到则留空。 */
async function collectContextForMessage(root) {
  const parts = [];
  const r = await git.runGit(["log", "-8", "--format=%s"], root);
  const subjects = (r.stdout || "").trim();
  if (r.code === 0 && subjects) {
    parts.push(`最近提交（用于对齐风格，不要照抄）：\n${subjects}`);
  }
  try {
    const pkg = JSON.parse(await fsp.readFile(path.join(root, "package.json"), "utf8"));
    if (pkg && typeof pkg.version === "string" && pkg.version) {
      parts.push(`当前版本：${pkg.version}（如需版本号前缀，在此基础上合理推断，不要编造大版本）`);
    }
  } catch {
    // 非 Node 项目没有 package.json：跳过版本上下文
  }
  return parts.join("\n\n");
}

/** 组装最终提示词：自定义模板含 {{diff}} 则原位替换，否则将 diff 追加在末尾 */
function buildPrompt(customPrompt, contextBlock, diffBody) {
  const custom = typeof customPrompt === "string" ? customPrompt.trim() : "";
  if (!custom) {
    const parts = [COMMIT_MSG_PROMPT];
    if (contextBlock) parts.push(contextBlock);
    parts.push(`变更 diff：\n${diffBody}`);
    return parts.join("\n\n");
  }
  const capped = custom.slice(0, MAX_PROMPT_CHARS);
  if (capped.includes("{{diff}}")) return capped.replaceAll("{{diff}}", diffBody);
  return `${capped}\n\n变更 diff：\n${diffBody}`;
}

async function collectDiffForMessage(root) {
  const st = await git.status(root);
  if (!st.ok) return { diff: "", hint: null };
  let r;
  let hint = null;
  if (st.staged.length) {
    r = await git.runGit(["diff", "--cached"], root);
  } else if (st.unstaged.length) {
    r = await git.runGit(["diff"], root);
    hint = "（基于未暂存改动生成；暂存文件后将基于暂存区生成）";
  } else {
    // 仅有未跟踪文件：读取前几个文件的内容片段，让 AI 能判断文件用途
    const previews = [];
    for (const f of st.untracked.slice(0, 8)) {
      const d = await git.diff(root, { file: f, untracked: true });
      if (d.ok && d.diff) previews.push(d.diff.slice(0, 2000));
    }
    if (previews.length) return { diff: previews.join("\n"), hint: "（仅包含未跟踪新文件）" };
    return { diff: "", hint: null };
  }
  let diff = r.stdout || "";
  if (st.untracked.length) {
    diff += `\n# 未跟踪的新文件：\n${st.untracked.map((f) => `#   ${f}`).join("\n")}\n`;
  }
  return { diff, hint };
}

async function generateCommitMessage(cwd, { model = "", prompt = "" } = {}) {
  const root = await mustRoot(cwd);
  const cliPath = resolvePiCli();
  if (!cliPath) {
    return { ok: false, error: "找不到 pi CLI，无法使用 AI 生成（请先安装 @earendil-works/pi-coding-agent）" };
  }
  const { diff, hint } = await collectDiffForMessage(root);
  if (!diff.trim()) return { ok: false, error: "没有可用于生成提交信息的改动" };
  const truncated = diff.length > git.MAX_DIFF_CHARS;
  // 截断说明保持中性：「已截断」曾诱导模型拒绝生成并反问完整 diff
  const body = truncated ? diff.slice(0, git.MAX_DIFF_CHARS) + "\n\n（注：diff 过长，此处为截断后的部分内容）" : diff;
  const contextBlock = await collectContextForMessage(root);
  const result = await runPiOneShot({ cwd: root, prompt: buildPrompt(prompt, contextBlock, body), model, timeoutMs: git.AI_TIMEOUT_MS, cliPath });
  return result.ok ? { ok: true, message: result.text, hint, truncated } : result;
}

// ---------------------------------------------------------------------------
// 历史操作：拣选 / 还原 / 重置 / 检出修订（提交右键菜单）
// ---------------------------------------------------------------------------

const HASH_RE = /^[0-9a-f]{4,64}$/i;
const RESET_MODES = new Set(["soft", "mixed", "hard", "keep"]);

/** 校验并解析为完整提交 hash；之后的命令只传完整 hash，不会被当成选项或路径 */
async function resolveCommit(root, hash) {
  if (typeof hash !== "string" || !HASH_RE.test(hash)) throw new Error("无效提交 hash");
  const r = await git.runGit(["rev-parse", "--verify", "-q", `${hash}^{commit}`], root);
  if (r.code !== 0) throw new Error(`提交不存在：${hash}`);
  return r.stdout.trim();
}

async function parentCount(root, full) {
  const r = await git.runGit(["rev-list", "--parents", "-n", "1", full], root);
  if (r.code !== 0) throw new Error(git.shortErr(r));
  return Math.max(r.stdout.trim().split(/\s+/).length - 1, 0);
}

/** 合并 / 变基等进行中时拒绝新的历史操作，避免叠加出难以收拾的状态 */
async function blockedByOperation(root) {
  const st = await git.status(root);
  if (!st.ok) return st;
  if (st.operation || st.conflicts.length) {
    return { ok: false, conflict: !!st.conflicts.length, operation: st.operation, error: "请先完成或中止当前的合并、变基或拣选" };
  }
  return null;
}

/** 把某个提交的改动应用到当前分支；合并提交相对第一父提交拣选 */
async function cherryPick(cwd, { hash } = {}) {
  const root = await mustRoot(cwd);
  const full = await resolveCommit(root, hash);
  const blocked = await blockedByOperation(root);
  if (blocked) return blocked;
  const mainline = (await parentCount(root, full)) > 1 ? ["-m", "1"] : [];
  const r = await git.runGit(["cherry-pick", ...mainline, full], root, { timeoutMs: git.NETWORK_TIMEOUT_MS, env: { GIT_EDITOR: "true" } });
  return operationResult(root, r);
}

/** 生成一个反向提交撤消某个提交；合并提交相对第一父提交还原 */
async function revert(cwd, { hash } = {}) {
  const root = await mustRoot(cwd);
  const full = await resolveCommit(root, hash);
  const blocked = await blockedByOperation(root);
  if (blocked) return blocked;
  const mainline = (await parentCount(root, full)) > 1 ? ["-m", "1"] : [];
  const r = await git.runGit(["revert", "--no-edit", ...mainline, full], root, { timeoutMs: git.NETWORK_TIMEOUT_MS });
  return operationResult(root, r);
}

/** 把当前分支重置到指定提交：soft 保留暂存、mixed 保留工作区、keep 保留不冲突的本地改动、hard 丢弃全部改动 */
async function resetTo(cwd, { hash, mode = "mixed" } = {}) {
  if (!RESET_MODES.has(mode)) throw new Error("无效重置方式");
  const root = await mustRoot(cwd);
  const full = await resolveCommit(root, hash);
  const blocked = await blockedByOperation(root);
  if (blocked) return blocked;
  const r = await git.runGit(["reset", `--${mode}`, ...(mode === "mixed" ? ["-q"] : []), full], root);
  if (r.code !== 0) return git.failure(r, { detail: [r.stdout, r.stderr].filter(Boolean).join("\n").trim() || null });
  return { ok: true };
}

/** 检出某个提交（游离 HEAD）；本地改动冲突时与切换分支一样返回 dirtyConflict */
async function checkoutRevision(cwd, { hash } = {}) {
  const root = await mustRoot(cwd);
  const full = await resolveCommit(root, hash);
  const r = await git.runGit(["checkout", "--detach", full], root, { timeoutMs: git.NETWORK_TIMEOUT_MS });
  if (r.code !== 0) {
    const text = (r.stderr + r.stdout).toLowerCase();
    const dirtyConflict = text.includes("would be overwritten") || text.includes("local changes");
    return git.failure(r, { detail: (r.stderr || "").trim() || null, dirtyConflict });
  }
  return { ok: true };
}

// ---------------------------------------------------------------------------
// 撤销记录：成功的本地写操作前后各读一次 HEAD，交给 git-undo 记录
// ---------------------------------------------------------------------------

const shortHash = (hash) => String(hash || "").slice(0, 7);

/**
 * 包装一个写操作：执行前读 HEAD（以及 capture 需要的引用），成功后读 HEAD，
 * 由 describe 生成记录（label 等字段，返回 null 表示不记录）。记录失败不影响操作结果。
 */
function tracked(kind, fn, { capture, describe }) {
  return async (cwd, ...args) => {
    const root = await git.repoRoot(cwd);
    if (!root) return fn(cwd, ...args);
    let before = null;
    let pre = null;
    try {
      before = await undo.headState(root);
      pre = capture ? await capture(root, ...args) : null;
    } catch {
      before = null;
    }
    const result = await fn(cwd, ...args);
    if (!before || !result || !result.ok) return result;
    try {
      const after = await undo.headState(root);
      const info = await describe({ root, args, result, before, after, pre });
      if (info) undo.record(root, { kind, before, after, ...info });
    } catch {
      // 读取状态失败只意味着这次不能撤销
    }
    return result;
  };
}

const trackedCommit = tracked("commit", commit, {
  capture: (root) => git.operationState(root),
  describe: ({ args: [payload], pre }) => {
    const subject = String((payload && payload.message) || "").split("\n")[0].slice(0, 60);
    if (pre === "merge") return { kind: "merge", label: "完成合并提交" };
    if (payload && payload.amend) return { kind: "amend", label: `修正提交「${subject}」` };
    return { label: `提交「${subject}」` };
  },
});

const checkoutLabel = (name) => ({ label: `切换到 ${name}` });

const writeOps = {
  stage,
  unstage,
  discard,
  restoreDiscard,
  rollback,
  deleteFiles,
  addToGitignore,
  commit: trackedCommit,
  checkout: tracked("checkout", checkout, { describe: ({ args: [name] }) => checkoutLabel(name) }),
  checkoutWithStash: tracked("checkout", checkoutWithStash, { describe: ({ args: [name] }) => checkoutLabel(name) }),
  checkoutRemote: tracked("checkout", checkoutRemote, { describe: ({ args: [name] }) => ({ label: `检出 ${name}` }) }),
  checkoutRevision: tracked("checkout", checkoutRevision, {
    describe: ({ args: [payload] }) => ({ label: `检出提交 ${shortHash(payload && payload.hash)}` }),
  }),
  createBranch: tracked("createBranch", createBranch, {
    describe: async ({ root, args: [payload] }) => {
      const hash = await undo.branchHash(root, payload.name);
      return hash ? { name: payload.name, hash, label: `新建分支 ${payload.name}` } : null;
    },
  }),
  renameBranch: tracked("renameBranch", renameBranch, {
    describe: async ({ root, args: [payload] }) => {
      const hash = await undo.branchHash(root, payload.newName);
      return hash ? { name: payload.newName, oldName: payload.oldName, hash, label: `重命名分支 ${payload.oldName} → ${payload.newName}` } : null;
    },
  }),
  deleteBranch: tracked("deleteBranch", deleteBranch, {
    capture: (root, payload) => undo.branchHash(root, (payload && payload.name) || ""),
    describe: ({ args: [payload], pre }) => (pre ? { name: payload.name, hash: pre, label: `删除分支 ${payload.name}` } : null),
  }),
  updateBranch,
  pushBranch,
  createTag,
  pushTag,
  merge: tracked("merge", merge, { describe: ({ args: [name] }) => ({ label: `合并 ${name}` }) }),
  fetchAll,
  pull: tracked("pull", pull, { describe: () => ({ label: "拉取更新" }) }),
  push,
  cherryPick: tracked("cherryPick", cherryPick, { describe: ({ args: [p] }) => ({ label: `拣选 ${shortHash(p && p.hash)}` }) }),
  revert: tracked("revert", revert, { describe: ({ args: [p] }) => ({ label: `还原 ${shortHash(p && p.hash)}` }) }),
  resetTo: tracked("reset", resetTo, {
    describe: ({ args: [p] }) => ({ mode: (p && p.mode) || "mixed", label: `重置到 ${shortHash(p && p.hash)}（${(p && p.mode) || "mixed"}）` }),
  }),
  applyLines: patches.applyLines,
  restoreLines: patches.restoreLines,
  undo: undo.undoLatest,
};

// 同一仓库的写操作串行：界面连点、AI 代理并发写时不会互相抢 index.lock。
// 内部互相调用（push → pushBranch 等）用的是未包装的函数，不会自锁。
const serializedOps = Object.fromEntries(Object.entries(writeOps).map(([name, fn]) => [name, git.serializeWrites(fn)]));

module.exports = {
  COMMIT_MSG_PROMPT,
  ...serializedOps,
  undoPeek: undo.peek,
  operationResult,
  generateCommitMessage,
};
