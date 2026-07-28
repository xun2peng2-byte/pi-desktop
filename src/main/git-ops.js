// 项目 git 仓库管理 —— 变更操作层（stage / commit / branch / merge / pull / push）
// 以及「AI 生成提交信息」（短命 pi -p 进程，不污染当前会话）。
// 所有写操作失败时原样返回 git 错误（不静默兜底），由渲染层展示详情。
"use strict";

const { spawn } = require("child_process");
const git = require("./git");
const { resolvePiCli } = require("./pi-path");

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
  if (r.code !== 0) return { ok: false, error: git.shortErr(r) };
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
  if (r.code !== 0) return { ok: false, error: git.shortErr(r) };
  return { ok: true };
}

/** 丢弃工作区改动（tracked → checkout，untracked → clean -f）。不可恢复，渲染层需二次确认。 */
async function discard(cwd, files) {
  assertFiles(files);
  const root = await mustRoot(cwd);
  const r = await git.runGit(["checkout", "--", ...files], root);
  if (r.code !== 0) return { ok: false, error: git.shortErr(r) };
  const c = await git.runGit(["clean", "-f", "--", ...files], root);
  if (c.code !== 0) return { ok: false, error: git.shortErr(c) };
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
  if (!amend && !files.length) return { ok: false, error: "未选择要提交的文件" };
  const root = await mustRoot(cwd);
  const untracked = files.filter((f) => f.startsWith("?? ")).map((f) => f.slice(3));
  if (untracked.length) {
    const add = await git.runGit(["add", "--", ...untracked], root);
    if (add.code !== 0) return { ok: false, error: git.shortErr(add) };
  }
  const paths = files.map((f) => (f.startsWith("?? ") ? f.slice(3) : f));
  const args = ["commit", "-F", "-"];
  if (amend) args.push("--amend", "--reset-author");
  // amend 且无 pathspec → --allow-empty（仅替换消息）；有 pathspec 时 pathspec 已过滤内容，无需该标志
  if (amend && !paths.length) args.push("--allow-empty");
  args.push("--", ...paths);
  const r = await git.runGit(args, root, { input: message });
  if (r.code !== 0) return { ok: false, error: git.shortErr(r), detail: (r.stderr || r.stdout || "").trim() || null };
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
    return { ok: false, error: git.shortErr(r), detail: (r.stderr || "").trim() || null, dirtyConflict };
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
  const root = await mustRoot(cwd);
  const args = [checkout ? "checkout" : "branch"];
  if (checkout) args.push("-b");
  args.push(name);
  if (startPoint) args.push(startPoint);
  const r = await git.runGit(args, root);
  if (r.code !== 0) return { ok: false, error: git.shortErr(r) };
  return { ok: true };
}

async function renameBranch(cwd, { oldName, newName }) {
  assertBranchName(oldName);
  assertBranchName(newName);
  const root = await mustRoot(cwd);
  const r = await git.runGit(["branch", "-m", oldName, newName], root);
  if (r.code !== 0) return { ok: false, error: git.shortErr(r) };
  return { ok: true };
}

async function deleteBranch(cwd, { name, force = false }) {
  assertBranchName(name);
  const root = await mustRoot(cwd);
  const r = await git.runGit(["branch", force ? "-D" : "-d", name], root);
  if (r.code !== 0) return { ok: false, error: git.shortErr(r), notFullyMerged: /not fully merged/i.test(r.stderr) };
  return { ok: true };
}

/** 在指定提交上创建标签；push 为 true 时创建后立即推送远端 */
async function createTag(cwd, { name, hash = "", push = false }) {
  assertBranchName(name); // 标签名与分支名同规则
  const root = await mustRoot(cwd);
  if (hash && !/^[0-9a-f]{4,40}$/i.test(hash)) return { ok: false, error: "无效提交 hash" };
  const args = ["tag", name];
  if (hash) args.push(hash);
  const r = await git.runGit(args, root);
  if (r.code !== 0) return { ok: false, error: git.shortErr(r) };
  if (!push) return { ok: true };
  const pushed = await pushTag(cwd, name);
  return { ok: true, pushed };
}

async function pushTag(cwd, name) {
  assertBranchName(name);
  const root = await mustRoot(cwd);
  const r = await git.runGit(["push", "origin", `refs/tags/${name}`], root, { timeoutMs: git.NETWORK_TIMEOUT_MS });
  if (r.code !== 0) return { ok: false, error: git.shortErr(r), detail: (r.stderr || "").trim() || null };
  const upToDate = /Everything up-to-date/i.test(r.stderr + r.stdout);
  return { ok: true, upToDate };
}

async function merge(cwd, name) {
  assertBranchName(name);
  const root = await mustRoot(cwd);
  const r = await git.runGit(["merge", "--no-edit", name], root, { timeoutMs: git.NETWORK_TIMEOUT_MS });
  if (r.code !== 0) {
    const conflict = /CONFLICT|Automatic merge failed/i.test(r.stdout + r.stderr);
    return { ok: false, error: git.shortErr(r), detail: (r.stdout + "\n" + r.stderr).trim() || null, conflict };
  }
  return { ok: true, output: (r.stdout || "").trim() };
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
  if (r.code !== 0) return { ok: false, error: git.shortErr(r), detail: (r.stderr || "").trim() || null };
  return { ok: true };
}

// ---------------------------------------------------------------------------
// 远端操作
// ---------------------------------------------------------------------------

async function fetchAll(cwd) {
  const root = await mustRoot(cwd);
  const r = await git.runGit(["fetch", "--all", "--prune"], root, { timeoutMs: git.NETWORK_TIMEOUT_MS });
  if (r.code !== 0) return { ok: false, error: git.shortErr(r) };
  return { ok: true, output: (r.stderr || r.stdout || "").trim() };
}

async function pull(cwd) {
  const root = await mustRoot(cwd);
  const r = await git.runGit(["pull", "--no-edit"], root, { timeoutMs: git.NETWORK_TIMEOUT_MS });
  if (r.code !== 0) {
    const conflict = /CONFLICT|Automatic merge failed/i.test(r.stdout + r.stderr);
    return { ok: false, error: git.shortErr(r), detail: (r.stdout + "\n" + r.stderr).trim() || null, conflict };
  }
  return { ok: true, output: (r.stdout || "").trim() };
}

async function push(cwd) {
  const root = await mustRoot(cwd);
  const st = await git.status(root);
  if (!st.ok) return { ok: false, error: st.error };
  const args = ["push"];
  if (!st.upstream) {
    if (!st.branch || st.detached) return { ok: false, error: "当前处于游离 HEAD，无法推送" };
    args.push("-u", "origin", st.branch);
  }
  const r = await git.runGit(args, root, { timeoutMs: git.NETWORK_TIMEOUT_MS });
  if (r.code !== 0) return { ok: false, error: git.shortErr(r), detail: (r.stderr || "").trim() || null };
  return { ok: true, output: (r.stderr || r.stdout || "").trim() };
}

// ---------------------------------------------------------------------------
// AI 生成提交信息：短命 `pi -p --no-session --no-tools` 进程
// （一次性问答，不写会话文件、不占用工具，不污染当前聊天会话）
// ---------------------------------------------------------------------------

const COMMIT_MSG_PROMPT = `你是 git 提交信息生成器。根据下面的变更 diff 生成一条规范的提交信息。
要求：
- 第一行是简洁的标题（中文，不超过 72 个字符，祈使句，说明"做了什么"而非"怎么做"）
- 改动较多时，空一行后用 "- " 列出 2-5 个要点
- 只输出提交信息本身：不要解释、不要引号、不要代码块标记、不要 "commit message:" 之类的前缀

变更 diff：
`;

const MAX_PROMPT_CHARS = 8000;
const MAX_MODEL_CHARS = 200;

/** 组装最终提示词：自定义模板含 {{diff}} 则原位替换，否则将 diff 追加在末尾 */
function buildPrompt(customPrompt, diffBody) {
  const custom = typeof customPrompt === "string" ? customPrompt.trim() : "";
  if (!custom) return COMMIT_MSG_PROMPT + diffBody;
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
  const body = truncated ? diff.slice(0, git.MAX_DIFF_CHARS) + "\n\n（diff 过长，已截断）" : diff;
  const modelArg = typeof model === "string" ? model.trim().slice(0, MAX_MODEL_CHARS) : "";

  const env = { ...process.env, PI_SKIP_VERSION_CHECK: "1" };
  const { resolveNodeForSpawn } = require("../../tools/node-runtime");
  const node = resolveNodeForSpawn();
  let executable = node;
  if (!executable) {
    executable = process.execPath;
    env.ELECTRON_RUN_AS_NODE = "1";
  }

  return new Promise((resolve) => {
    // stdio: stdin 必须 ignore —— pi 检测到非 TTY stdin 会等待读取管道输入直到 EOF，
    // 默认 pipe 永不关闭会让进程一直挂起（已实测复现）
    const args = [cliPath, "-p", "--no-session", "--no-tools"];
    if (modelArg) args.push("--model", modelArg);
    args.push(buildPrompt(prompt, body));
    const proc = spawn(executable, args, {
      cwd: root,
      env,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    proc.stdout.on("data", (c) => (stdout += c.toString()));
    proc.stderr.on("data", (c) => (stderr += c.toString()));
    // spawn 的 timeout 选项对 GUI 应用宿主不可靠，手动看门狗：超时杀进程并按失败处理
    const watchdog = setTimeout(() => {
      try {
        proc.kill("SIGKILL");
      } catch {
        // ignore
      }
    }, git.AI_TIMEOUT_MS);
    let settled = false;
    const done = (code, error) => {
      if (settled) return;
      settled = true;
      clearTimeout(watchdog);
      const message = stdout.trim();
      if (code === 0 && message) return resolve({ ok: true, message, hint, truncated });
      resolve({
        ok: false,
        error: error ? String(error.message || error) : `AI 生成失败（退出码 ${code}）`,
        detail: (stderr || stdout || "").trim() || null,
      });
    };
    proc.on("error", (err) => done(-1, err));
    proc.on("exit", (code) => done(code));
  });
}

module.exports = {
  COMMIT_MSG_PROMPT,
  stage,
  unstage,
  discard,
  commit,
  checkout,
  checkoutWithStash,
  createBranch,
  renameBranch,
  deleteBranch,
  createTag,
  pushTag,
  merge,
  checkoutRemote,
  fetchAll,
  pull,
  push,
  generateCommitMessage,
};
