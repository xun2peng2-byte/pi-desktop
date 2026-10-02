// 项目 git 仓库管理 —— 查询层（status / branches / log / diff）
// 变更操作（commit / checkout / merge / AI 提交信息）在 git-ops.js。
// 注意：git status --porcelain 输出的路径恒为「仓库根目录」相对路径，
// 因此所有命令统一在 repoRoot 下执行，避免项目目录是仓库子目录时路径错乱。
"use strict";

const { spawn } = require("child_process");
const fsp = require("fs/promises");
const path = require("path");
const { shellQuoteArgs } = require("./shell-quote");

const GIT_TIMEOUT_MS = 30000;
const MAX_DIFF_OUTPUT = 400 * 1024;
const DEFAULT_LOG_LIMIT = 300;

// ---------------------------------------------------------------------------
// 进程执行
// ---------------------------------------------------------------------------

function spawnGit(args, cwd, { timeoutMs = GIT_TIMEOUT_MS, input = null, useShell = false, env = null } = {}) {
  return new Promise((resolve) => {
    let spawnArgs = args;
    if (useShell) {
      try {
        // shell 会把参数拼成命令行重新解析，必须逐个引用（见 shell-quote.js）
        spawnArgs = shellQuoteArgs(args);
      } catch (error) {
        resolve({ code: -1, stdout: "", stderr: "", error, truncated: false });
        return;
      }
    }
    let settled = false;
    const proc = spawn("git", spawnArgs, {
      cwd,
      windowsHide: true,
      timeout: timeoutMs,
      shell: useShell,
      ...(env ? { env: { ...process.env, ...env } } : {}),
    });
    let stdout = "";
    let stderr = "";
    let outLen = 0;
    let truncated = false;
    proc.stdout.setEncoding("utf8");
    proc.stderr.setEncoding("utf8");
    proc.stdout.on("data", (c) => {
      outLen += Buffer.byteLength(c);
      if (outLen <= MAX_DIFF_OUTPUT) stdout += c;
      else truncated = true;
    });
    proc.stderr.on("data", (c) => (stderr += c));
    const done = (code, error) => {
      if (settled) return;
      settled = true;
      resolve({ code: code ?? -1, stdout, stderr, error, truncated });
    };
    proc.on("error", (err) => done(-1, err));
    // 用 close 而不是 exit：exit 早于 stdout 排空，400KB 上限的大 diff 会被截断。
    proc.on("close", (code) => done(code));
    if (input != null) proc.stdin.write(input);
    proc.stdin.end();
  });
}

/** 直接 spawn git；ENOENT（如 Windows cmd shim 环境）时回退 shell 模式 */
async function runGit(args, cwd, opts = {}) {
  const r = await spawnGit(args, cwd, { ...opts, useShell: false });
  if (r.code === -1 && r.error && /ENOENT/i.test(String(r.error.message || r.error))) {
    return spawnGit(args, cwd, { ...opts, useShell: true });
  }
  return r;
}

function shortErr(r) {
  const text = (r.stderr || r.stdout || "").trim();
  if (text) return text.split("\n").slice(-2).join("\n").slice(0, 400);
  return r.error ? String(r.error.message || r.error) : `git 退出码 ${r.code}`;
}

// ---------------------------------------------------------------------------
// 仓库根目录解析（带缓存；项目目录可以是仓库子目录）
// ---------------------------------------------------------------------------

const rootCache = new Map(); // cwd -> { root, at }
const ROOT_CACHE_TTL = 60000;

async function repoRoot(cwd) {
  const hit = rootCache.get(cwd);
  if (hit && Date.now() - hit.at < ROOT_CACHE_TTL) return hit.root;
  const r = await runGit(["rev-parse", "--show-toplevel"], cwd);
  if (r.code !== 0) return null;
  const root = r.stdout.trim();
  if (root) rootCache.set(cwd, { root, at: Date.now() });
  return root || null;
}

/** 失效缓存（clone/ init 等结构变化后调用） */
function invalidateRoot(cwd) {
  rootCache.delete(cwd);
}

/** 在项目目录初始化仓库；目录已位于某个仓库内时拒绝，避免嵌套仓库 */
async function init(cwd) {
  if (await repoRoot(cwd)) return { ok: false, error: "该目录已在 git 仓库中" };
  const r = await runGit(["init"], cwd);
  invalidateRoot(cwd);
  if (r.code !== 0) return { ok: false, error: shortErr(r) };
  return { ok: true, root: await repoRoot(cwd) };
}

// ---------------------------------------------------------------------------
// porcelain 解析
// ---------------------------------------------------------------------------

/** 解析 `git status --porcelain=v1 -z --branch` 输出 */
function parsePorcelain(out) {
  const fields = out.split("\0");
  const result = { branch: "", upstream: "", ahead: 0, behind: 0, entries: [] };
  let i = 0;
  for (; i < fields.length; i++) {
    const f = fields[i];
    if (!f) continue;
    if (f.startsWith("## ")) {
      parseBranchHeader(f.slice(3), result);
      continue;
    }
    if (f.length < 4) continue;
    const x = f[0]; // 暂存区状态
    const y = f[1]; // 工作区状态
    const filePath = f.slice(3);
    if (x === "R" || x === "C") i++; // 重命名/复制多占一个 NUL 字段（原始名），跳过
    result.entries.push({ path: filePath, x, y });
  }
  return result;
}

/** 解析 `## main...origin/main [ahead 1, behind 2]` / `## No commits yet on main` */
function parseBranchHeader(header, result) {
  const noCommits = header.match(/^No commits yet on (.+)$/);
  if (noCommits) {
    result.branch = noCommits[1];
    result.detached = false;
    return;
  }
  const m = header.match(/^([^\s.]+(?:\.\.\.[^\s]+)?)(?:\s+\[(.*)\])?$/);
  const refPart = header.split(" ")[0];
  if (refPart.startsWith("HEAD")) {
    result.detached = true;
    result.branch = refPart;
  } else {
    const dots = refPart.indexOf("...");
    result.branch = dots === -1 ? refPart : refPart.slice(0, dots);
    if (dots !== -1) result.upstream = refPart.slice(dots + 3);
  }
  const track = m && m[2];
  if (track) {
    const ahead = track.match(/ahead (\d+)/);
    const behind = track.match(/behind (\d+)/);
    if (ahead) result.ahead = parseInt(ahead[1], 10);
    if (behind) result.behind = parseInt(behind[1], 10);
  }
}

// ---------------------------------------------------------------------------
// 查询 API
// ---------------------------------------------------------------------------

/** 使用 Git 解析实际管理目录，兼容 linked worktree。 */
async function operationState(root) {
  const r = await runGit(["rev-parse", "--absolute-git-dir"], root);
  if (r.code !== 0) throw new Error(shortErr(r));
  const dir = r.stdout.trim();
  const markers = [["rebase-merge", "rebase"], ["rebase-apply", "rebase"],
    ["MERGE_HEAD", "merge"], ["CHERRY_PICK_HEAD", "cherry-pick"], ["REVERT_HEAD", "revert"]];
  for (const [marker, operation] of markers) {
    try {
      await fsp.stat(path.join(dir, marker));
      return operation;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  return null;
}

/** 仓库状态总览：分支 / upstream / 领先落后 / 变更文件分组 */
async function status(cwd) {
  const root = await repoRoot(cwd);
  if (!root) return { ok: false, error: "当前项目不是 git 仓库", notRepo: true };
  // 与 status 子进程并行；status 提前返回时忽略其错误，否则由下方 await 抛出
  const operation = operationState(root);
  operation.catch(() => {});
  const r = await runGit(["status", "--porcelain=v1", "-z", "--branch"], root);
  if (r.code !== 0) return { ok: false, error: shortErr(r) };
  if (r.truncated) return { ok: false, error: "Git 状态输出被截断，无法完整读取变更与冲突列表" };
  const p = parsePorcelain(r.stdout);
  const staged = [];
  const unstaged = [];
  const untracked = [];
  const conflicts = [];
  for (const e of p.entries) {
    if (["DD", "AU", "UD", "UA", "DU", "AA", "UU"].includes(e.x + e.y)) {
      conflicts.push({ path: e.path, status: e.x + e.y });
      continue;
    }
    if (e.x === "?" && e.y === "?") {
      untracked.push(e.path);
      continue;
    }
    if (e.x !== " " && e.x !== "?") staged.push({ path: e.path, status: e.x });
    if (e.y !== " " && e.y !== "?") unstaged.push({ path: e.path, status: e.y });
  }
  return {
    ok: true,
    root,
    branch: p.branch,
    upstream: p.upstream,
    detached: !!p.detached,
    ahead: p.ahead,
    behind: p.behind,
    staged,
    unstaged,
    untracked,
    conflicts,
    operation: await operation,
  };
}

function parseNumstat(out) {
  const fields = String(out || "").split("\0");
  const entries = [];
  for (let i = 0; i < fields.length; i++) {
    const match = fields[i].match(/^(\d+|-)\t(\d+|-)\t(.*)$/s);
    if (!match) continue;
    let filePath = match[3];
    if (!filePath) {
      i++; // rename/copy: old path
      filePath = fields[++i] || "";
    }
    if (!filePath) continue;
    entries.push({
      path: filePath,
      add: match[1] === "-" ? 0 : Number(match[1]),
      del: match[2] === "-" ? 0 : Number(match[2]),
    });
  }
  return entries;
}

function workspaceStatus(code) {
  if (code === "U") return "conflict";
  if (code === "?") return "untracked";
  if (code === "A" || code === "C") return "added";
  if (code === "D") return "deleted";
  if (code === "R") return "renamed";
  return "modified";
}

function mergeWorkspaceStatus(previous, next) {
  if (!previous) return next;
  if (previous === "added" && next === "modified") return "added";
  if (previous === "deleted" && (next === "added" || next === "untracked")) return "modified";
  if (previous === "renamed" && next === "modified") return "renamed";
  return next;
}

function buildWorkspaceFiles(st, numstat) {
  const stats = new Map();
  for (const entry of numstat) {
    const previous = stats.get(entry.path) || { add: 0, del: 0 };
    stats.set(entry.path, { add: previous.add + entry.add, del: previous.del + entry.del });
  }
  const files = new Map();
  const add = (path, code, untracked = false) => {
    const previous = files.get(path);
    files.set(path, {
      path,
      status: mergeWorkspaceStatus(previous && previous.status, workspaceStatus(code)),
      untracked: !!untracked,
    });
  };
  for (const entry of st.staged) add(entry.path, entry.status);
  for (const entry of st.unstaged) add(entry.path, entry.status);
  for (const filePath of st.untracked) add(filePath, "?", true);
  for (const entry of st.conflicts || []) add(entry.path, "U");
  return [...files.values()].map((file) => {
    const fileStats = stats.get(file.path);
    return {
      ...file,
      add: fileStats ? fileStats.add : 0,
      del: fileStats ? fileStats.del : 0,
      statsKnown: !!fileStats,
    };
  });
}

/** 当前工作区相对 HEAD 的净变更，供会话审阅栏轻量实时刷新。 */
async function workspaceChanges(cwd) {
  const st = await status(cwd);
  if (!st.ok) return st;
  // Untracked files have no HEAD numstat; a clean/untracked-only tree needs no second Git process.
  if (!st.staged.length && !st.unstaged.length) {
    return { ...st, files: buildWorkspaceFiles(st, []) };
  }
  let numstat = await runGit(["diff", "--numstat", "-z", "HEAD", "--"], st.root);
  let entries = [];
  if (numstat.code === 0) {
    entries = parseNumstat(numstat.stdout);
  } else {
    // 空仓库没有 HEAD；分别读取暂存区与工作区仍可给出有效统计。
    const [staged, unstaged] = await Promise.all([
      runGit(["diff", "--numstat", "-z", "--cached", "--"], st.root),
      runGit(["diff", "--numstat", "-z", "--"], st.root),
    ]);
    if (staged.code === 0) entries.push(...parseNumstat(staged.stdout));
    if (unstaged.code === 0) entries.push(...parseNumstat(unstaged.stdout));
  }
  return { ...st, files: buildWorkspaceFiles(st, entries) };
}

/** 分支列表：本地（含 upstream / ahead-behind / 最后提交）+ 远端 */
async function branches(cwd) {
  const root = await repoRoot(cwd);
  if (!root) return { ok: false, error: "当前项目不是 git 仓库", notRepo: true };
  const fmt = "%(refname)%00%(upstream)%00%(upstream:remotename)%00%(upstream:remoteref)%00%(upstream:track)%00%(objectname:short)%00%(subject)%00%(committerdate:relative)";
  const [localRes, remoteRes] = await Promise.all([
    runGit(["for-each-ref", `--format=${fmt}`, "refs/heads/"], root),
    runGit(["for-each-ref", `--format=${fmt}`, "refs/remotes/"], root),
  ]);
  if (localRes.code !== 0) return { ok: false, error: shortErr(localRes) };
  const parseRefLine = (line, isRemote) => {
    const [ref, upstream, remote, remoteRef, track, hash, subject, date] = line.split("\0");
    const name = ref.replace(/^refs\/(heads|remotes)\//, "");
    if (isRemote && name.endsWith("/HEAD")) return null; // origin/HEAD 符号引用
    const t = (track || "").trim();
    return {
      name,
      upstream: upstream ? upstream.replace(/^refs\/remotes\//, "") : "",
      remote: remote || "",
      remoteRef: remoteRef || "",
      ahead: parseInt((t.match(/ahead (\d+)/) || [])[1] || "0", 10),
      behind: parseInt((t.match(/behind (\d+)/) || [])[1] || "0", 10),
      gone: t.includes("gone"),
      hash: hash || "",
      subject: subject || "",
      date: date || "",
    };
  };
  const tagRes = await runGit(["for-each-ref", "--format=%(refname:short)", "--sort=-creatordate", "refs/tags/"], root);
  return {
    ok: true,
    root,
    local: localRes.stdout.split("\n").filter(Boolean).map((l) => parseRefLine(l, false)).filter(Boolean),
    remote: (remoteRes.code === 0 ? remoteRes.stdout : "")
      .split("\n")
      .filter(Boolean)
      .map((l) => parseRefLine(l, true))
      .filter(Boolean),
    tags: tagRes.code === 0 ? tagRes.stdout.split("\n").filter(Boolean) : [],
  };
}

/** 单个提交详情：元信息 + 更改的文件列表（--first-parent 让合并提交也有文件清单） */
async function commitDetail(cwd, hash) {
  const root = await repoRoot(cwd);
  if (!root) return { ok: false, error: "当前项目不是 git 仓库", notRepo: true };
  if (typeof hash !== "string" || !/^[0-9a-f]{4,40}$/i.test(hash)) return { ok: false, error: "无效提交 hash" };
  const fmt = "%H%x00%h%x00%an%x00%ae%x00%ad%x00%ar%x00%s%x00%b%x00%D%x00%P";
  const [metaRes, filesRes] = await Promise.all([
    runGit(["show", "-s", `--format=${fmt}`, "--date=format-local:%Y-%m-%d %H:%M", hash], root),
    runGit(["show", "--first-parent", "--name-status", "--format=", hash], root),
  ]);
  if (metaRes.code !== 0) return { ok: false, error: shortErr(metaRes) };
  const f = metaRes.stdout.replace(/\n$/, "").split("\x00");
  const files = (filesRes.stdout || "")
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const parts = line.split("\t");
      const status = parts[0];
      if (status.startsWith("R") || status.startsWith("C")) {
        return { status: status[0], path: parts[2], oldPath: parts[1] };
      }
      return { status: status[0], path: parts[1] };
    })
    .filter((x) => x.path);
  return {
    ok: true,
    root,
    full: f[0] || "",
    short: f[1] || "",
    author: f[2] || "",
    email: f[3] || "",
    date: f[4] || "",
    rel: f[5] || "",
    subject: f[6] || "",
    body: (f[7] || "").trim(),
    refs: f[8] || "",
    merge: (f[9] || "").trim().split(" ").filter(Boolean).length > 1,
    files,
  };
}

/** 标注每个提交的推送状态；仓库无任何远端时不标注（pushed 字段保持 undefined） */
async function markPushedState(root, commits, { limit, branch }) {
  if (!commits.length) return;
  const remotes = await runGit(["remote"], root);
  if (remotes.code !== 0 || !remotes.stdout.trim()) return;
  // 窗口内未推送的提交一定是 rev-list 前 limit 条未推送提交的子集，同序截取不会漏标
  const r = await runGit(["rev-list", `--max-count=${limit}`, branch || "HEAD", "--not", "--remotes"], root);
  if (r.code !== 0) return;
  const unpushed = new Set(r.stdout.split("\n").filter(Boolean));
  for (const c of commits) c.pushed = !unpushed.has(c.hash);
}

/** 提交历史 */
async function log(cwd, { limit = DEFAULT_LOG_LIMIT, branch = "" } = {}) {
  const root = await repoRoot(cwd);
  if (!root) return { ok: false, error: "当前项目不是 git 仓库", notRepo: true };
  const maxCount = Math.min(Math.max(limit, 1), 1000);
  const args = [
    "log",
    `--max-count=${maxCount}`,
    "--date=relative",
    "--pretty=format:%H%x00%h%x00%an%x00%ad%x00%s%x00%D",
  ];
  if (branch) args.push(branch);
  const r = await runGit(args, root);
  if (r.code !== 0) {
    // 空仓库（尚无提交）不视为错误
    if (/does not have any commits|bad default revision/i.test(r.stderr)) {
      return { ok: true, root, commits: [] };
    }
    return { ok: false, error: shortErr(r) };
  }
  const commits = r.stdout
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [hash, short, author, date, subject, refs] = line.split("\0");
      return { hash, short, author, date, subject, refs: refs || "" };
    });
  await markPushedState(root, commits, { limit: maxCount, branch });
  return { ok: true, root, commits };
}

/** 单文件 diff；untracked 文件用 --no-index 与空设备对比；commit 模式看该提交对该文件的改动 */
async function diff(cwd, { file, staged = false, untracked = false, head = false, commit = "" } = {}) {
  const root = await repoRoot(cwd);
  if (!root) return { ok: false, error: "当前项目不是 git 仓库", notRepo: true };
  if (typeof file !== "string" || !file) return { ok: false, error: "无效文件路径" };
  let args;
  if (commit) {
    if (!/^[0-9a-f]{4,40}$/i.test(commit)) return { ok: false, error: "无效提交 hash" };
    args = ["show", "--first-parent", "--format=", commit, "--", file];
  } else if (untracked) {
    // 注意不能用 os.devNull：Windows 下它是 \\\.\nul 设备路径，git 无法访问；
    // Git for Windows 能正确翻译 /dev/null，且 macOS/Linux 本就是真实路径
    args = ["diff", "--no-index", "--", "/dev/null", file];
  } else if (head) {
    args = ["diff", "HEAD", "--", file];
  } else {
    args = staged ? ["diff", "--cached", "--", file] : ["diff", "--", file];
  }
  const r = await runGit(args, root);
  // --no-index 有差异时退出码为 1 属正常，但此时 stdout 必非空；
  // 若为空则是命令本身失败（如设备路径不可访问），不能静默当成“无差异”
  const noIndexOk = untracked && r.code === 1 && r.stdout.trim().length > 0;
  if (r.code !== 0 && !noIndexOk) {
    return { ok: false, error: shortErr(r) };
  }
  return { ok: true, root, diff: r.stdout, truncated: !!r.truncated };
}

module.exports = {
  runGit,
  shortErr,
  repoRoot,
  invalidateRoot,
  init,
  status,
  operationState,
  workspaceChanges,
  branches,
  log,
  commitDetail,
  diff,
  parseNumstat,
  buildWorkspaceFiles,
  GIT_TIMEOUT_MS,
  MAX_DIFF_CHARS: 16000,
  AI_TIMEOUT_MS: 120000,
  NETWORK_TIMEOUT_MS: 120000,
};
