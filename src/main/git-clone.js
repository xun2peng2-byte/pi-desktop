// 克隆仓库（PyCharm「克隆仓库…」）：校验 URL 与目标目录，运行 git clone --progress，
// 把 stderr 里的进度行解析成阶段与百分比推给发起窗口；支持取消，失败 / 取消时清理本次新建的目录。
"use strict";

const fsp = require("fs/promises");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");
const git = require("./git");
const { shellQuoteArgs } = require("./shell-quote");

const CLONE_TIMEOUT_MS = 60 * 60 * 1000; // 大仓库可能很慢；界面始终可以取消
const PROGRESS_INTERVAL_MS = 120;
const STDERR_LIMIT = 64 * 1024;
const MAX_DEPTH = 1000000;
const running = new Map(); // 克隆 id -> { proc, cancelled }

const STAGES = {
  "Enumerating objects": "枚举对象",
  "Counting objects": "统计对象",
  "Compressing objects": "压缩对象",
  "Receiving objects": "接收对象",
  "Resolving deltas": "处理差异",
  "Updating files": "检出文件",
  "Filtering content": "处理 LFS 文件",
};

/** 校验仓库地址：只接受 http(s) / ssh / git / file 协议、scp 风格（git@host:owner/repo）与本地绝对路径 */
function validateUrl(url) {
  const value = typeof url === "string" ? url.trim() : "";
  if (!value) return "请输入仓库 URL";
  if (value.startsWith("-") || /[\0\r\n]/.test(value)) return "仓库 URL 不合法";
  if (/^(https?|ssh|git|file):\/\/\S+$/i.test(value)) return "";
  if (/^[\w.-]+@[\w.-]+:\S+$/.test(value)) return "";
  if (path.isAbsolute(value) || /^[A-Za-z]:[\\/]/.test(value)) return "";
  return "仓库 URL 格式不正确，例如 https://github.com/owner/repo.git 或 git@github.com:owner/repo.git";
}

/** 从 URL 推导默认目录名：最后一段去掉 .git，并替换文件名中不允许的字符 */
function repoNameFromUrl(url) {
  const value = String(url || "").trim().replace(/[\\/]+$/, "").replace(/\.git$/i, "");
  const last = value.split(/[\\/:]/).pop() || "";
  return last.replace(/[<>:"|?*\x00-\x1f]/g, "-").replace(/^\.+$/, "");
}

/** 目标目录状态：new（不存在）/ empty（空目录，可克隆）/ nonEmpty / file / invalid */
async function inspectTarget(target) {
  if (typeof target !== "string" || !target.trim() || !path.isAbsolute(target.trim())) return { ok: true, state: "invalid" };
  const dir = path.resolve(target.trim());
  try {
    const stat = await fsp.stat(dir);
    if (!stat.isDirectory()) return { ok: true, state: "file", path: dir };
    const entries = await fsp.readdir(dir);
    return { ok: true, state: entries.length ? "nonEmpty" : "empty", path: dir };
  } catch (error) {
    if (error.code === "ENOENT") return { ok: true, state: "new", path: dir };
    return { ok: false, error: error.message };
  }
}

/** 默认的父目录：当前项目所在目录（例如 ~/PycharmProjects），没有项目时用主目录 */
function defaults(hintCwd, home = os.homedir()) {
  const hint = typeof hintCwd === "string" && path.isAbsolute(hintCwd) ? hintCwd : "";
  return { ok: true, parent: hint ? path.dirname(hint) : home, separator: path.sep };
}

/** 解析一行进度：「Receiving objects:  45% (450/1000), 1.2 MiB | 2 MiB/s」 */
function parseProgress(line) {
  const m = /^(?:remote:\s*)?([A-Za-z ]+?):\s+(\d{1,3})%/.exec(line.trim());
  if (!m) return null;
  return { stage: STAGES[m[1]] || m[1], percent: Math.min(Number(m[2]), 100), remote: /^remote:/.test(line.trim()) };
}

function spawnClone(args, cwd, useShell) {
  const full = [...git.BASE_ARGS, ...args];
  return spawn("git", useShell ? shellQuoteArgs(full) : full, {
    cwd,
    env: git.gitEnv(),
    windowsHide: true,
    shell: useShell,
  });
}

function runClone(args, cwd, { id, onLine }) {
  return new Promise((resolve) => {
    const start = (useShell) => {
      let stderr = "";
      let partial = "";
      let settled = false;
      const proc = spawnClone(args, cwd, useShell);
      const entry = running.get(id);
      if (entry) entry.proc = proc;
      if (entry && entry.cancelled) proc.kill();
      const timer = setTimeout(() => {
        if (entry) entry.timedOut = true;
        proc.kill();
      }, CLONE_TIMEOUT_MS);
      proc.stdout.on("data", () => {});
      proc.stderr.setEncoding("utf8");
      proc.stderr.on("data", (chunk) => {
        stderr = (stderr + chunk).slice(-STDERR_LIMIT);
        const parts = (partial + chunk).split(/[\r\n]/);
        partial = parts.pop();
        for (const line of parts) if (line.trim()) onLine(line);
      });
      const done = (code, error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (partial.trim()) onLine(partial);
        resolve({ code: code ?? -1, stderr, error });
      };
      proc.on("error", (error) => {
        // 与 runGit 相同：Windows 下直接 spawn 找不到 git（cmd shim）时回退 shell 模式
        if (!useShell && /ENOENT/i.test(String(error.message || error)) && process.platform === "win32") {
          settled = true;
          clearTimeout(timer);
          start(true);
          return;
        }
        done(-1, error);
      });
      proc.on("close", (code) => done(code));
    };
    start(false);
  });
}

const FAILURE_HINTS = [
  [/host key verification failed/i, "首次通过 SSH 连接该主机，需要先在终端执行一次 ssh -T（如 ssh -T git@github.com）确认主机指纹"],
  [/repository not found|does not appear to be a git repository|returned error: 404/i, "仓库不存在，或当前账号没有访问权限"],
  [/could not resolve host|unable to access|connection (timed out|refused)|network is unreachable/i, "无法连接远端，请检查网络、代理或仓库地址"],
];

/**
 * 执行克隆。payload: { id, url, target, depth }；progress(event) 接收 { stage, percent, line }。
 * 成功返回 { ok, path }；取消返回 { ok: false, cancelled }；失败返回带 errorKind 的结果。
 */
async function clone(payload, progress = () => {}) {
  const { id } = payload || {};
  if (typeof id !== "string" || !id || running.has(id)) throw new Error("无效的克隆任务");
  // 先同步登记：界面点「克隆」后立刻点取消，也能在 git 启动前生效
  const entry = { proc: null, cancelled: false, timedOut: false };
  running.set(id, entry);
  try {
    return await runCloneTask(entry, payload, progress);
  } finally {
    running.delete(id);
  }
}

async function runCloneTask(entry, { id, url, target, depth }, progress) {
  const cancelled = { ok: false, cancelled: true, error: "已取消克隆" };
  const urlError = validateUrl(url);
  if (urlError) return { ok: false, error: urlError };
  if (depth !== undefined && depth !== null && (!Number.isInteger(depth) || depth < 1 || depth > MAX_DEPTH)) {
    return { ok: false, error: "浅层克隆的提交数必须是正整数" };
  }
  const info = await inspectTarget(target);
  if (!info.ok) return info;
  if (info.state === "invalid") return { ok: false, error: "请填写目标目录的绝对路径" };
  if (info.state === "file") return { ok: false, error: "目标路径是一个文件" };
  if (info.state === "nonEmpty") return { ok: false, error: "目标目录已存在且不为空" };
  const dir = info.path;
  const parent = path.dirname(dir);
  await fsp.mkdir(parent, { recursive: true });
  if (entry.cancelled) return cancelled;
  let lastSent = 0;
  let lastStage = "";
  const args = ["clone", "--progress", ...(depth ? ["--depth", String(depth)] : []), "--", url.trim(), dir];
  const result = await runClone(args, parent, {
    id,
    onLine: (line) => {
      const parsed = parseProgress(line);
      const now = Date.now();
      // 阶段切换与 100% 立即推送，其余按间隔节流，避免高频 IPC
      if (parsed && parsed.stage === lastStage && parsed.percent < 100 && now - lastSent < PROGRESS_INTERVAL_MS) return;
      lastSent = now;
      if (parsed) lastStage = parsed.stage;
      progress({ id, line: line.trim().slice(0, 300), ...(parsed || {}) });
    },
  });
  if (result.code === 0) return { ok: true, path: dir };
  // 取消 / 超时 / 失败：清掉本次新建的目录（原本就存在的空目录只清空，不删除）
  await cleanup(dir, info.state === "new");
  if (entry.cancelled) return cancelled;
  const stderr = result.stderr || (result.error ? String(result.error.message || result.error) : "");
  const kind = git.classifyFailure(stderr, { timedOut: entry.timedOut, missing: !!result.error });
  const hint = FAILURE_HINTS.find(([pattern]) => pattern.test(stderr));
  const lines = stderr.split(/[\r\n]+/).map((l) => l.trim()).filter((l) => l && !parseProgress(l));
  return {
    ok: false,
    error: lines.slice(-2).join("\n").slice(0, 400) || `git 退出码 ${result.code}`,
    detail: lines.join("\n").slice(-8000) || null,
    hint: hint ? hint[1] : "",
    ...(kind !== "other" ? { errorKind: kind } : {}),
  };
}

async function cleanup(dir, created) {
  try {
    if (created) {
      await fsp.rm(dir, { recursive: true, force: true });
      return;
    }
    for (const name of await fsp.readdir(dir)) await fsp.rm(path.join(dir, name), { recursive: true, force: true });
  } catch {
    // 目录已不存在或无法清理：不覆盖克隆本身的结果
  }
}

function cancel(id) {
  const entry = running.get(id);
  if (!entry) return { ok: false, error: "克隆已结束" };
  entry.cancelled = true;
  if (entry.proc) entry.proc.kill();
  return { ok: true };
}

module.exports = { validateUrl, repoNameFromUrl, inspectTarget, defaults, parseProgress, clone, cancel };
