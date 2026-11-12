"use strict";

// ---------------------------------------------------------------------------
// SSH 文件传输请求的校验与规划（ssh_transfer 工具 / 文件浏览器共用）。
// 实际搬运由 ssh-sftp.js 经 ssh2 的 SFTP 子系统完成，凭据不出主进程。
// ---------------------------------------------------------------------------

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const DEFAULT_TIMEOUT_SECONDS = 300;
const MIN_TIMEOUT_SECONDS = 1;
const MAX_TIMEOUT_SECONDS = 3600;
const MAX_PATH_LENGTH = 4096;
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

// SFTP 的相对路径以远端用户主目录为基准，所以 `~/x` 去掉前缀即等价；不能原样交给
// SFTP——它没有 shell，会把 `~` 当成一个普通目录名。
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

/**
 * 校验一次传输请求，并在本地侧做好准备（上传前确认来源存在、下载前补建父目录）。
 * 返回的 plan 交给 ssh-sftp.js 的 runTransfer 执行。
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

module.exports = {
  DEFAULT_TIMEOUT_SECONDS,
  MAX_TIMEOUT_SECONDS,
  clampTimeoutSeconds,
  normalizeDirection,
  normalizeRemotePath,
  planTransfer,
  resolveLocalPath,
};
