"use strict";

// ---------------------------------------------------------------------------
// SSH 文件传输（ssh_transfer 工具的执行层）。
//
// ssh_exec 走的是一条持久 shell 会话，只能下发命令、回收文本输出，二进制文件既
// 传不上去也取不下来。这里复用「前端发布」已经在用的内置 sftp 运行时：把一次
// 传输编译成一小段 sftp 批处理脚本（sftp -b -），交给子进程一次执行完。
//
// 凭据仍然只经 sshpass 的环境变量传递，不出现在命令行参数、批处理脚本或返回给
// 模型的结果里。
// ---------------------------------------------------------------------------

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn: defaultSpawn } = require("node:child_process");
const { StringDecoder } = require("node:string_decoder");

const DEFAULT_TIMEOUT_SECONDS = 300;
const MIN_TIMEOUT_SECONDS = 1;
const MAX_TIMEOUT_SECONDS = 3600;
const MAX_PATH_LENGTH = 4096;
const MAX_PARENT_DIRECTORIES = 32;
const MAX_OUTPUT_CHARS = 8000;
const DIRECTIONS = new Set(["upload", "download"]);

function clampTimeoutSeconds(value) {
  const seconds = Number(value);
  if (!Number.isFinite(seconds) || seconds <= 0) return DEFAULT_TIMEOUT_SECONDS;
  return Math.max(MIN_TIMEOUT_SECONDS, Math.min(MAX_TIMEOUT_SECONDS, Math.floor(seconds)));
}

function normalizeDirection(value) {
  const direction = String(value == null ? "" : value).trim().toLowerCase();
  if (!DIRECTIONS.has(direction)) throw new Error("传输方向必须是 upload 或 download");
  return direction;
}

function assertPath(value, label) {
  const text = String(value == null ? "" : value).trim();
  if (!text) throw new Error(`请填写${label}`);
  if (text.length > MAX_PATH_LENGTH) throw new Error(`${label}过长`);
  if (/[\0\r\n]/.test(text)) throw new Error(`${label}不能包含换行或空字符`);
  return text;
}

// sftp 登录后的工作目录就是远端用户主目录，所以 `~/x` 去掉前缀即等价；不能交给
// sftp 自己展开——它没有 shell，会把 `~` 当成一个普通目录名。
function normalizeRemotePath(value) {
  const remotePath = assertPath(value, "远端路径");
  if (remotePath === "~") return ".";
  if (remotePath.startsWith("~/")) return remotePath.slice(2).trim() || ".";
  if (remotePath.startsWith("~")) throw new Error(`无法解析远端路径中的用户目录：${remotePath}`);
  return remotePath;
}

function resolveLocalPath(value, cwd, options = {}) {
  const home = options.home || os.homedir();
  const raw = assertPath(value, "本地路径");
  const expanded = raw.replace(/^~(?=$|[\\/])/, home);
  if (path.isAbsolute(expanded)) return path.resolve(expanded);
  const base = String(cwd == null ? "" : cwd).trim();
  if (!base || !path.isAbsolute(base)) throw new Error(`本地路径必须是绝对路径：${raw}`);
  return path.resolve(base, expanded);
}

function sftpQuote(value) {
  const text = String(value);
  if (/[\0\r\n]/.test(text)) throw new Error("SFTP 路径包含无效字符");
  return `"${text.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function portableLocalPath(value, platform = process.platform) {
  return platform === "win32" ? String(value).replace(/\\/g, "/") : String(value);
}

// 上传前逐级补建远端父目录：批处理里以 `-` 前缀执行，目录已存在时不会中断整批。
function remoteParentDirectories(remotePath) {
  const normalized = String(remotePath).replace(/\/{2,}/g, "/").replace(/(.)\/+$/, "$1");
  const slash = normalized.lastIndexOf("/");
  if (slash < 0) return [];
  const directory = normalized.slice(0, slash);
  if (!directory) return [];
  const absolute = directory.startsWith("/");
  const segments = directory.split("/").filter(Boolean);
  if (segments.includes("..")) return [];
  const directories = [];
  let current = "";
  for (const segment of segments) {
    if (segment === ".") continue;
    current = current ? `${current}/${segment}` : absolute ? `/${segment}` : segment;
    directories.push(current);
  }
  return directories.slice(0, MAX_PARENT_DIRECTORIES);
}

function buildTransferBatch(plan, platform = process.platform) {
  const local = sftpQuote(portableLocalPath(plan.localPath, platform));
  const remote = sftpQuote(plan.remotePath);
  const recursive = plan.recursive ? " -r" : "";
  // 带口令的私钥走 sshpass 时不带 -b（见 ssh-core.js），sftp 变成交互模式：批处理跑完后它
  // 还在等下一行输入，sshpass 又在等 sftp 退出，两边互相等待（传输其实已经完成）。补 exit 收尾。
  if (plan.direction === "upload") {
    const lines = remoteParentDirectories(plan.remotePath).map((directory) => `-mkdir ${sftpQuote(directory)}`);
    lines.push(`put${recursive} ${local} ${remote}`);
    return `${lines.join("\n")}\nexit\n`;
  }
  return `get${recursive} ${remote} ${local}\nexit\n`;
}

/**
 * 校验一次传输请求，并在本地侧做好准备（上传前确认来源存在、下载前补建父目录）。
 * 返回的 plan 已经是可以直接编译成 sftp 批处理的形态。
 */
function planTransfer(params = {}, options = {}) {
  const statSync = options.statSync || fs.statSync;
  const mkdirSync = options.mkdirSync || fs.mkdirSync;
  const direction = normalizeDirection(params.direction);
  const remotePath = normalizeRemotePath(params.remotePath);
  const localPath = resolveLocalPath(params.localPath, params.cwd, options);
  const timeoutSeconds = clampTimeoutSeconds(params.timeoutSeconds);
  const requested = params.recursive === undefined || params.recursive === null ? null : !!params.recursive;
  let recursive = requested;
  let localKind = null;
  let localBytes = null;

  if (direction === "upload") {
    let stat;
    try { stat = statSync(localPath); }
    catch { throw new Error(`本地路径不存在：${localPath}`); }
    if (stat.isDirectory()) {
      localKind = "directory";
      if (requested === false) throw new Error(`${localPath} 是目录，请设置 recursive=true 再上传`);
      recursive = true;
    } else if (stat.isFile()) {
      localKind = "file";
      localBytes = stat.size;
      recursive = false;
    } else {
      throw new Error(`只能传输普通文件或目录：${localPath}`);
    }
  } else {
    if (recursive === null) recursive = false;
    mkdirSync(path.dirname(localPath), { recursive: true });
  }

  return { direction, localPath, remotePath, recursive: !!recursive, timeoutSeconds, localKind, localBytes };
}

const CONTROL_SEQUENCE = /\u001b\[[0-9;?]*[A-Za-z]/g;
const CONTROL_CHARACTERS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;

function compactOutput(value) {
  // sftp 的进度条会刷出大量退格与转义序列，留着只会淹没真正的报错。
  const text = String(value || "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .replace(CONTROL_SEQUENCE, "")
    .replace(CONTROL_CHARACTERS, "")
    .trim();
  if (text.length <= MAX_OUTPUT_CHARS) return text;
  return `[SFTP 输出已截断；仅显示最后 ${MAX_OUTPUT_CHARS} 个字符]\n${text.slice(-MAX_OUTPUT_CHARS)}`;
}

function redact(text, secrets) {
  let output = String(text || "");
  for (const secret of secrets || []) {
    if (secret) output = output.split(secret).join("[已隐藏]");
  }
  return output;
}

/** 启动 sftp 子进程、灌入批处理脚本，并收敛超时/取消/退出码。 */
function runSftpBatch(options = {}) {
  const spawn = options.spawn || defaultSpawn;
  const { invocation, environment, batch, signal, secrets, marker } = options;
  const timeoutSeconds = clampTimeoutSeconds(options.timeoutSeconds);
  const startedAt = Date.now();
  if (signal && signal.aborted) {
    return Promise.resolve({ output: "", exitCode: null, timedOut: false, cancelled: true, spawnError: null, durationMs: 0 });
  }
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(invocation.command, invocation.args, {
        env: environment,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        shell: false,
      });
    } catch (error) {
      resolve({
        output: "",
        exitCode: null,
        timedOut: false,
        cancelled: false,
        spawnError: String(error && error.message ? error.message : error),
        durationMs: Date.now() - startedAt,
      });
      return;
    }

    const stdout = new StringDecoder("utf8");
    const stderr = new StringDecoder("utf8");
    let captured = "";
    let timedOut = false;
    let cancelled = false;
    let spawnError = null;
    let settled = false;
    const append = (text) => { if (text) captured = (captured + text).slice(-(MAX_OUTPUT_CHARS * 4)); };
    // Windows 版 sshpass 在 sftp 退出后不回收，完成标记（含退出码）才是传输结束的信号。
    const markerPattern = marker ? new RegExp(String(marker).replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "(\\d+)") : null;
    const scanMarker = () => {
      if (!markerPattern || settled) return;
      const match = markerPattern.exec(captured);
      if (!match) return;
      stop();
      finish(Number(match[1]));
    };
    const stop = () => { try { child.kill(); } catch { /* 进程已退出 */ } };
    const timer = setTimeout(() => { timedOut = true; stop(); }, timeoutSeconds * 1000);
    const onAbort = () => { cancelled = true; stop(); };
    signal?.addEventListener("abort", onAbort, { once: true });

    const finish = (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      append(stdout.end());
      append(stderr.end());
      resolve({
        output: compactOutput(redact(captured, secrets)),
        exitCode: Number.isInteger(code) ? code : null,
        timedOut,
        cancelled,
        spawnError,
        durationMs: Date.now() - startedAt,
      });
    };

    child.stdout?.on("data", (chunk) => { append(stdout.write(chunk)); scanMarker(); });
    child.stderr?.on("data", (chunk) => { append(stderr.write(chunk)); scanMarker(); });
    child.stdin?.on("error", () => { /* 远端提前断开时忽略 EPIPE */ });
    child.once("error", (error) => {
      spawnError = String(error && error.message ? error.message : error);
      finish(null);
    });
    child.once("close", (code) => finish(code));
    try { child.stdin.end(batch); }
    catch { /* 进程已退出，close 事件会给出结果 */ }
  });
}

/** 传输结束后回看本地落点，给出 file/directory 与字节数。 */
function measureLocalTarget(plan, options = {}) {
  const statSync = options.statSync || fs.statSync;
  const inspect = (target) => {
    try {
      const stat = statSync(target);
      if (stat.isDirectory()) return { localPath: target, kind: "directory", bytes: null };
      if (stat.isFile()) return { localPath: target, kind: "file", bytes: stat.size };
    } catch { /* 目标不存在 */ }
    return null;
  };
  const direct = inspect(plan.localPath);
  // 本地目标本身是已存在的目录时，sftp 会把内容放进 <local>/<远端名>。
  if (direct && direct.kind === "directory") {
    const base = path.basename(String(plan.remotePath).replace(/(.)\/+$/, "$1"));
    const nested = base && base !== "." && base !== ".." ? inspect(path.join(plan.localPath, base)) : null;
    if (nested) return nested;
  }
  return direct || { localPath: plan.localPath, kind: null, bytes: null };
}

module.exports = {
  DEFAULT_TIMEOUT_SECONDS,
  MAX_TIMEOUT_SECONDS,
  buildTransferBatch,
  clampTimeoutSeconds,
  compactOutput,
  measureLocalTarget,
  normalizeDirection,
  normalizeRemotePath,
  planTransfer,
  portableLocalPath,
  remoteParentDirectories,
  resolveLocalPath,
  runSftpBatch,
  sftpQuote,
};
