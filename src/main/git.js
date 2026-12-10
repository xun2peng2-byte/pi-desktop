// 项目 git 仓库管理 —— 查询层（status / branches / log / diff）
// 变更操作（commit / checkout / merge / AI 提交信息）在 git-ops.js。
// 注意：git status --porcelain 输出的路径恒为「仓库根目录」相对路径，
// 因此所有命令统一在 repoRoot 下执行，避免项目目录是仓库子目录时路径错乱。
"use strict";

const { spawn } = require("child_process");
const fsp = require("fs/promises");
const path = require("path");
const { createHash } = require("crypto");
const { shellQuoteArgs } = require("./shell-quote");
const GitModel = require("../renderer/git-model");

const GIT_TIMEOUT_MS = 30000;
const MAX_DIFF_OUTPUT = 400 * 1024;
const DEFAULT_LOG_LIMIT = 200;
const MAX_LOG_LIMIT = 1000;

// ---------------------------------------------------------------------------
// 进程执行
// ---------------------------------------------------------------------------

/**
 * 每条命令固定前置的 -c 参数：无论用户怎么配置，输出都保持可解析。
 * - core.quotepath=false：非 ASCII 路径（中文文件名）原样输出，不转成 "\344\270\255" 八进制转义；
 * - color.ui=false / log.showSignature=false：不混入颜色码和签名校验行；
 * - diff.noprefix=false：保留 a/ b/ 前缀，按行暂存拼出的补丁才能被 git apply 以 -p1 应用。
 * 做法参考 viff（https://github.com/1lck/viff，MIT）internal/gitcli/runner.go。
 */
const BASE_ARGS = Object.freeze([
  "-c", "core.quotepath=false",
  "-c", "color.ui=false",
  "-c", "log.showSignature=false",
  "-c", "diff.noprefix=false",
]);

/**
 * 子进程环境：
 * - LC_MESSAGES=C：报错按英文文本判断（not fully merged / would be overwritten 等），
 *   中文版 Git（如 Git for Windows）也不会让判断静默失效；只固定消息语言，字符集等其余类别
 *   仍沿用用户 locale，钩子脚本输出中文不受影响。LC_ALL 会压过 LC_MESSAGES，因此把它降级为 LANG。
 * - GIT_TERMINAL_PROMPT=0：GUI 没有终端可提示，缺凭据时立即失败而不是卡到超时。
 * - GIT_OPTIONAL_LOCKS=0：只读查询（实时刷新的 status）不去抢 index.lock，避免与 AI 代理自己的 git 命令冲突。
 */
function gitEnv(extra) {
  const env = { ...process.env };
  if (env.LC_ALL) {
    env.LANG = env.LC_ALL;
    delete env.LC_ALL;
  }
  delete env.LANGUAGE;
  env.LC_MESSAGES = "C";
  env.GIT_TERMINAL_PROMPT = "0";
  env.GIT_OPTIONAL_LOCKS = "0";
  return extra ? Object.assign(env, extra) : env;
}

/**
 * 失败分类：把 Git 的英文报错归成稳定的类别，界面据此给出可操作的中文提示。
 * 匹配顺序与 viff 的 classify 一致；未识别的返回 "other"。
 */
function classifyFailure(text, { timedOut = false, missing = false } = {}) {
  const s = String(text || "").toLowerCase();
  const has = (...needles) => needles.some((needle) => s.includes(needle));
  // shell 回退模式下找不到 git 时，错误来自 shell 而不是 spawn
  if (missing || has("is not recognized as an internal or external command", "git: command not found")) return "noGit";
  if (timedOut) return "timeout";
  if (has("authentication failed", "could not read username", "could not read password", "permission denied (publickey",
    "terminal prompts disabled", "invalid username or password", "returned error: 403", "returned error: 401")) return "auth";
  if (has("index.lock") || (s.includes("unable to create") && s.includes(".lock"))) return "locked";
  if (has("not a git repository")) return "notRepository";
  if (has("untracked working tree files would be overwritten")) return "untrackedOverwrite";
  if (has("your local changes to the following files would be overwritten")) return "localChanges";
  if (has("conflict", "could not apply", "fix conflicts")) return "conflict";
  if (has("[rejected]", "non-fast-forward", "fetch first", "stale info")) return "rejected";
  if (has("is not fully merged")) return "notMerged";
  if (has("nothing to commit", "nothing added to commit")) return "nothingToCommit";
  if (s.includes("hook") && has("failed", "exit")) return "hookFailed";
  if (has("does not exist", "unknown revision", "bad revision", "did not match any")) return "notFound";
  return "other";
}

function spawnGit(args, cwd, { timeoutMs = GIT_TIMEOUT_MS, input = null, useShell = false, env = null } = {}) {
  return new Promise((resolve) => {
    let spawnArgs = [...BASE_ARGS, ...args];
    if (useShell) {
      try {
        // shell 会把参数拼成命令行重新解析，必须逐个引用（见 shell-quote.js）
        spawnArgs = shellQuoteArgs(spawnArgs);
      } catch (error) {
        resolve({ code: -1, stdout: "", stderr: "", error, truncated: false, kind: "other" });
        return;
      }
    }
    let settled = false;
    const proc = spawn("git", spawnArgs, {
      cwd,
      windowsHide: true,
      timeout: timeoutMs,
      shell: useShell,
      env: gitEnv(env),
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
    const done = (code, error, signal) => {
      if (settled) return;
      settled = true;
      const result = { code: code ?? -1, stdout, stderr, error, truncated };
      if (result.code !== 0) {
        result.kind = classifyFailure(`${stderr}\n${stdout}`, {
          timedOut: !!signal && proc.killed,
          missing: !!error && /ENOENT/i.test(String(error.message || error)),
        });
      }
      resolve(result);
    };
    proc.on("error", (err) => done(-1, err));
    // 用 close 而不是 exit：exit 早于 stdout 排空，400KB 上限的大 diff 会被截断。
    proc.on("close", (code, signal) => done(code, undefined, signal));
    // 子进程提前退出时写 stdin 会触发 EPIPE；结果以 close 为准，这里只吞掉写入错误
    proc.stdin.on("error", () => {});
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

/** 统一的失败结果：原始报错 + 稳定分类（errorKind），渲染层按分类给出中文提示 */
function failure(r, extra = {}) {
  const result = { ok: false, error: shortErr(r), ...extra };
  if (r && r.kind && r.kind !== "other" && !result.errorKind) result.errorKind = r.kind;
  return result;
}

// ---------------------------------------------------------------------------
// 同一仓库的写操作串行执行（暂存、提交、分支、远端同步……）
// ---------------------------------------------------------------------------

const repoQueues = new Map(); // repo root -> 队尾 promise

/** 排在该仓库前一个写操作之后执行；前一个失败不影响后一个 */
function withRepoLock(root, task) {
  const previous = repoQueues.get(root) || Promise.resolve();
  const run = previous.then(() => task());
  const tail = run.then(() => {}, () => {});
  repoQueues.set(root, tail);
  tail.then(() => {
    if (repoQueues.get(root) === tail) repoQueues.delete(root);
  });
  return run;
}

/** 包装写操作：按 cwd 所在仓库排队执行（不是仓库时直接执行，由操作自己报错） */
function serializeWrites(fn) {
  return async (cwd, ...args) => {
    const root = typeof cwd === "string" && cwd ? await repoRoot(cwd) : null;
    return root ? withRepoLock(root, () => fn(cwd, ...args)) : fn(cwd, ...args);
  };
}

// ---------------------------------------------------------------------------
// 仓库根目录解析（带缓存；项目目录可以是仓库子目录）
// ---------------------------------------------------------------------------

const rootCache = new Map(); // cwd -> { root, at }
const gitDirCache = new Map(); // root -> { dir, at }
const ROOT_CACHE_TTL = 60000;
const ROOT_CACHE_LIMIT = 64;

function setBoundedCache(cache, key, value) {
  cache.delete(key);
  cache.set(key, value);
  while (cache.size > ROOT_CACHE_LIMIT) cache.delete(cache.keys().next().value);
}

async function repoRoot(cwd) {
  const hit = rootCache.get(cwd);
  if (hit && Date.now() - hit.at < ROOT_CACHE_TTL) return hit.root;
  const r = await runGit(["rev-parse", "--show-toplevel"], cwd);
  if (r.code !== 0) return null;
  const root = r.stdout.trim();
  if (root) setBoundedCache(rootCache, cwd, { root, at: Date.now() });
  return root || null;
}

async function resolveGitDir(root) {
  const hit = gitDirCache.get(root);
  if (hit && Date.now() - hit.at < ROOT_CACHE_TTL) return hit.dir;
  const r = await runGit(["rev-parse", "--absolute-git-dir"], root);
  if (r.code !== 0) throw new Error(shortErr(r));
  const dir = r.stdout.trim();
  if (dir) setBoundedCache(gitDirCache, root, { dir, at: Date.now() });
  return dir;
}

/** 失效缓存（clone/ init 等结构变化后调用） */
function invalidateRoot(cwd) {
  const hit = rootCache.get(cwd);
  if (hit && hit.root) gitDirCache.delete(hit.root);
  gitDirCache.delete(cwd);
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

/** 使用 Git 解析实际管理目录，兼容 linked worktree（已按 root 缓存，避免每次 status 额外起子进程）。 */
async function operationState(root) {
  const dir = await resolveGitDir(root);
  const markers = [["rebase-merge", "rebase"], ["rebase-apply", "rebase"],
    ["MERGE_HEAD", "merge"], ["CHERRY_PICK_HEAD", "cherry-pick"], ["REVERT_HEAD", "revert"]];
  const results = await Promise.all(markers.map(async ([marker, operation]) => {
    try {
      await fsp.stat(path.join(dir, marker));
      return operation;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      return null;
    }
  }));
  return results.find(Boolean) || null;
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
  const fmt = "%(refname)%00%(upstream)%00%(upstream:remotename)%00%(upstream:remoteref)%00%(upstream:track)%00%(objectname:short)%00%(subject)%00%(committerdate:unix)";
  const [localRes, remoteRes, tagRes] = await Promise.all([
    runGit(["for-each-ref", `--format=${fmt}`, "refs/heads/"], root),
    runGit(["for-each-ref", `--format=${fmt}`, "refs/remotes/"], root),
    runGit(["for-each-ref", "--format=%(refname:short)", "--sort=-creatordate", "refs/tags/"], root),
  ]);
  if (localRes.code !== 0) return { ok: false, error: shortErr(localRes) };
  const parseRefLine = (line, isRemote) => {
    const [ref, upstream, remote, remoteRef, track, hash, subject, time] = line.split("\0");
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
      time: Number(time) || 0, // 提交时间（Unix 秒）；相对时间由界面按中文格式化
    };
  };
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

const HASH_RE = /^[0-9a-f]{4,64}$/i;

/** 解析 `--name-status -z`：状态与路径以 NUL 分隔，重命名 / 复制多一个原路径字段；路径原样保留 */
function parseNameStatusZ(out) {
  const fields = String(out || "").split("\0");
  const files = [];
  for (let i = 0; i < fields.length; i++) {
    const status = fields[i].replace(/^\n+/, "");
    if (!/^[A-Z][0-9]*$/.test(status)) continue;
    if (status[0] === "R" || status[0] === "C") {
      const oldPath = fields[++i];
      const filePath = fields[++i];
      if (filePath) files.push({ status: status[0], path: filePath, oldPath });
    } else {
      const filePath = fields[++i];
      if (filePath) files.push({ status: status[0], path: filePath });
    }
  }
  return files;
}

/** 单个提交详情：元信息 + 更改的文件列表（--first-parent 让合并提交也有文件清单） */
async function commitDetail(cwd, hash) {
  const root = await repoRoot(cwd);
  if (!root) return { ok: false, error: "当前项目不是 git 仓库", notRepo: true };
  if (typeof hash !== "string" || !HASH_RE.test(hash)) return { ok: false, error: "无效提交 hash" };
  const fmt = "%H%x00%h%x00%an%x00%ae%x00%ad%x00%at%x00%s%x00%b%x00%D%x00%P";
  const [metaRes, filesRes] = await Promise.all([
    runGit(["show", "-s", `--format=${fmt}`, "--date=format-local:%Y-%m-%d %H:%M", hash, "--"], root),
    // -z：路径不转义、不受特殊字符影响，中文文件名可以直接回传给 diff
    runGit(["show", "--first-parent", "--name-status", "-z", "--format=", hash, "--"], root),
  ]);
  if (metaRes.code !== 0) return failure(metaRes);
  const f = metaRes.stdout.replace(/\n$/, "").split("\x00");
  const parents = (f[9] || "").trim().split(" ").filter(Boolean);
  return {
    ok: true,
    root,
    full: f[0] || "",
    short: f[1] || "",
    author: f[2] || "",
    email: f[3] || "",
    date: f[4] || "",
    time: Number(f[5]) || 0,
    subject: f[6] || "",
    body: (f[7] || "").trim(),
    refs: f[8] || "",
    parents,
    merge: parents.length > 1,
    files: filesRes.code === 0 ? parseNameStatusZ(filesRes.stdout) : [],
  };
}

/** 历史的起点：指定分支 / 标签，或「全部分支」= 本地 + 远端 + 标签 + HEAD（含游离 HEAD） */
async function logRevisions(root, branch) {
  if (branch) {
    if (typeof branch !== "string" || branch.startsWith("-") || /[\0\n]/.test(branch)) throw new Error("无效分支或标签");
    return [branch];
  }
  const head = await runGit(["rev-parse", "--verify", "-q", "HEAD"], root);
  return ["--branches", "--remotes", "--tags", ...(head.code === 0 ? ["HEAD"] : [])];
}

/**
 * 标注每个提交的推送状态；仓库无任何远端时不标注（pushed 字段保持 undefined）。
 * 未推送提交 = 从起点可达、但任何远端分支都不可达的提交。同一遍历顺序下，窗口
 * （前 skip + limit 条）内的未推送提交一定落在 rev-list 的前 skip + limit 条里，截取不会漏标。
 */
async function markPushedState(root, commits, { window, revisions, remotesResult = null }) {
  if (!commits.length) return;
  const remotes = remotesResult || await runGit(["remote"], root);
  if (remotes.code !== 0 || !remotes.stdout.trim()) return;
  const r = await runGit(["rev-list", "--date-order", `--max-count=${window}`, ...revisions, "--not", "--remotes", "--"], root);
  if (r.code !== 0) return;
  const unpushed = new Set(r.stdout.split("\n").filter(Boolean));
  for (const c of commits) c.pushed = !unpushed.has(c.hash);
}

/** 解析 log 记录：字段用 0x1f 分隔、记录以 0x1e 结束（提交信息里不会出现这两个控制字符） */
function parseLogRecords(out) {
  const commits = [];
  for (const raw of String(out || "").split("\x1e")) {
    const rec = raw.replace(/^\n+/, "");
    if (!rec) continue;
    const [hash, short, parents, author, email, time, subject, refs] = rec.split("\x1f");
    if (!hash) continue;
    commits.push({
      hash,
      short,
      parents: (parents || "").split(" ").filter(Boolean),
      author: author || "",
      email: email || "",
      time: Number(time) || 0,
      subject: subject || "",
      refs: refs || "",
    });
  }
  return commits;
}

/**
 * 提交历史（分页）：--date-order 保证子提交先于父提交出现，界面才能跨页连续绘制分支图；
 * 多取一条判断是否还有下一页。
 */
async function log(cwd, { limit = DEFAULT_LOG_LIMIT, skip = 0, branch = "" } = {}) {
  const root = await repoRoot(cwd);
  if (!root) return { ok: false, error: "当前项目不是 git 仓库", notRepo: true };
  const maxCount = Math.min(Math.max(Number(limit) || DEFAULT_LOG_LIMIT, 1), MAX_LOG_LIMIT);
  const offset = Math.max(Number(skip) || 0, 0);
  const revisions = await logRevisions(root, branch);
  const args = [
    "log",
    "--date-order",
    `--max-count=${maxCount + 1}`,
    ...(offset ? [`--skip=${offset}`] : []),
    "--format=%H%x1f%h%x1f%P%x1f%an%x1f%ae%x1f%at%x1f%s%x1f%D%x1e",
    ...revisions,
    "--",
  ];
  const [r, remotesResult] = await Promise.all([
    runGit(args, root),
    runGit(["remote"], root),
  ]);
  if (r.code !== 0) {
    // 空仓库（尚无提交）不视为错误
    if (/does not have any commits|bad default revision|unknown revision/i.test(r.stderr)) {
      return { ok: true, root, commits: [], hasMore: false, skip: offset };
    }
    return failure(r);
  }
  const commits = parseLogRecords(r.stdout);
  const hasMore = commits.length > maxCount;
  if (hasMore) commits.length = maxCount;
  await markPushedState(root, commits, { window: offset + maxCount, revisions, remotesResult });
  return { ok: true, root, commits, hasMore, skip: offset };
}

/**
 * 工作区 / 暂存区单文件 diff 的参数。按块暂存会重新执行同一条命令比对指纹，
 * 两处必须共用这里：--no-ext-diff 防止用户配置的外部 diff 工具改写输出，-U3 固定上下文行数。
 */
function fileDiffArgs(file, { staged = false, ignoreWhitespace = false } = {}) {
  return ["diff", "--no-ext-diff", "-U3", ...(ignoreWhitespace ? ["-w"] : []), ...(staged ? ["--cached"] : []), "--", file];
}

function diffFingerprint(text) {
  return createHash("sha1").update(String(text || "")).digest("hex");
}

/** 单文件 diff；untracked 文件用 --no-index 与空设备对比；commit 模式看该提交对该文件的改动 */
async function diff(cwd, { file, staged = false, untracked = false, head = false, commit = "", ignoreWhitespace = false } = {}) {
  const root = await repoRoot(cwd);
  if (!root) return { ok: false, error: "当前项目不是 git 仓库", notRepo: true };
  if (typeof file !== "string" || !file) return { ok: false, error: "无效文件路径" };
  const ws = ignoreWhitespace ? ["-w"] : [];
  let args;
  if (commit) {
    if (!HASH_RE.test(commit)) return { ok: false, error: "无效提交 hash" };
    args = ["show", "--first-parent", "--no-ext-diff", ...ws, "--format=", commit, "--", file];
  } else if (untracked) {
    // 注意不能用 os.devNull：Windows 下它是 \\\.\nul 设备路径，git 无法访问；
    // Git for Windows 能正确翻译 /dev/null，且 macOS/Linux 本就是真实路径
    args = ["diff", "--no-index", "--no-ext-diff", ...ws, "--", "/dev/null", file];
  } else if (head) {
    args = ["diff", "--no-ext-diff", ...ws, "HEAD", "--", file];
  } else {
    args = fileDiffArgs(file, { staged, ignoreWhitespace });
  }
  const r = await runGit(args, root);
  // --no-index 有差异时退出码为 1 属正常，但此时 stdout 必非空；
  // 若为空则是命令本身失败（如设备路径不可访问），不能静默当成“无差异”
  const noIndexOk = untracked && r.code === 1 && r.stdout.trim().length > 0;
  if (r.code !== 0 && !noIndexOk) {
    return failure(r);
  }
  const result = { ok: true, root, diff: r.stdout, truncated: !!r.truncated };
  // 只有未暂存 / 已暂存两种来源支持按块、按行操作；忽略空白时 diff 与实际内容不一致，不能用来拼补丁
  if (!commit && !untracked && !head) {
    const support = r.truncated ? { ok: false, reason: "diff 过大，只能整文件操作" }
      : ignoreWhitespace ? { ok: false, reason: "忽略空白时不能按块操作，请先关闭「忽略空白」" }
        : GitModel.lineOpsSupport(GitModel.parseUnifiedDiff(r.stdout).files[0]);
    result.lineOps = support.ok;
    result.lineOpsReason = support.reason;
    if (support.ok) result.fingerprint = diffFingerprint(r.stdout);
  }
  return result;
}

module.exports = {
  runGit,
  shortErr,
  failure,
  classifyFailure,
  gitEnv,
  withRepoLock,
  serializeWrites,
  fileDiffArgs,
  diffFingerprint,
  parseNameStatusZ,
  parseLogRecords,
  BASE_ARGS,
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
