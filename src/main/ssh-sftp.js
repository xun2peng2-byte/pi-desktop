"use strict";

// ---------------------------------------------------------------------------
// SFTP 操作（ssh2 sftp 子系统）：ssh_transfer 工具的传输执行层 + 文件浏览器的目录操作。
//
// 目录语义沿用 OpenSSH sftp 的 put/get（-r），与原批处理实现保持一致：
//   - 目标是已存在的目录时，放进 <目标>/<来源名>；否则就以目标路径为名；
//   - 递归时跳过符号链接与特殊文件（OpenSSH 默认不跟随），并在输出里注明；
//   - 上传保留本地文件的权限位。
// ---------------------------------------------------------------------------

const fs = require("node:fs");
const path = require("node:path");
const posix = path.posix;

const S_IFMT = 0o170000;
const S_IFDIR = 0o040000;
const S_IFREG = 0o100000;
const S_IFLNK = 0o120000;
const MAX_DEPTH = 64;
const MAX_LIST_ENTRIES = 5000;
const SYMLINK_STAT_LIMIT = 200;
const SYMLINK_STAT_CONCURRENCY = 8;

function promisify(sftp, method, ...args) {
  return new Promise((resolve, reject) => {
    sftp[method](...args, (error, value) => (error ? reject(error) : resolve(value)));
  });
}

function entryType(mode) {
  const type = Number(mode) & S_IFMT;
  if (type === S_IFDIR) return "directory";
  if (type === S_IFREG) return "file";
  if (type === S_IFLNK) return "symlink";
  return "other";
}

function permissionString(mode) {
  const value = Number(mode) || 0;
  const flags = ["r", "w", "x"];
  let text = "";
  for (let shift = 6; shift >= 0; shift -= 3) {
    for (let bit = 0; bit < 3; bit += 1) text += (value >> (shift + 2 - bit)) & 1 ? flags[bit] : "-";
  }
  return text;
}

async function remoteStat(sftp, remotePath) {
  try { return await promisify(sftp, "stat", remotePath); } catch { return null; }
}

function isDirectoryStat(stat) {
  return !!stat && (typeof stat.isDirectory === "function" ? stat.isDirectory() : entryType(stat.mode) === "directory");
}

function localStat(target, follow = true) {
  try { return follow ? fs.statSync(target) : fs.lstatSync(target); } catch { return null; }
}

function sftpErrorText(error) {
  if (!error) return "未知错误";
  const code = error.code;
  // ssh2 的 SFTP 状态码：2 不存在、3 无权限、4 一般失败。
  if (code === 2) return "文件或目录不存在";
  if (code === 3) return "没有权限";
  return error.message || String(error);
}

function wrapError(action, target, error) {
  const wrapped = new Error(`${action} ${target} 失败：${sftpErrorText(error)}`);
  wrapped.code = error && error.code;
  return wrapped;
}

class TransferContext {
  constructor(options = {}) {
    this.signal = options.signal || null;
    this.onProgress = typeof options.onProgress === "function" ? options.onProgress : null;
    this.notes = [];
    this.files = 0;
    this.bytes = 0;
    this.totalBytes = options.totalBytes || 0;
    this.lastProgressAt = 0;
  }

  checkAborted() {
    if (this.signal && this.signal.aborted) {
      const error = new Error("传输已取消");
      error.cancelled = true;
      throw error;
    }
  }

  progress(file, fileBytes, force = false) {
    if (!this.onProgress) return;
    const now = Date.now();
    if (!force && now - this.lastProgressAt < 200) return;
    this.lastProgressAt = now;
    this.onProgress({ file, transferred: this.bytes + fileBytes, total: this.totalBytes, files: this.files });
  }
}

/** fastPut/fastGet 不支持中途取消：取消时结束整个 sftp 会话，回调随即以错误返回。 */
function cancellable(sftp, context, run) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      try { sftp.end(); } catch { /* 已关闭 */ }
    };
    context.signal?.addEventListener("abort", onAbort, { once: true });
    run((error) => {
      settled = true;
      context.signal?.removeEventListener("abort", onAbort);
      if (context.signal?.aborted) {
        const cancelled = new Error("传输已取消");
        cancelled.cancelled = true;
        reject(cancelled);
      } else if (error) {
        reject(error);
      } else {
        resolve();
      }
    });
  });
}

async function mkdirRemote(sftp, remotePath, mode) {
  try {
    await promisify(sftp, "mkdir", remotePath, mode ? { mode } : {});
  } catch (error) {
    const stat = await remoteStat(sftp, remotePath);
    if (!isDirectoryStat(stat)) throw wrapError("创建远端目录", remotePath, error);
  }
}

async function ensureRemoteParents(sftp, remotePath) {
  const directory = posix.dirname(remotePath);
  if (!directory || directory === "." || directory === "/") return;
  const absolute = directory.startsWith("/");
  let current = absolute ? "" : ".";
  for (const segment of directory.split("/").filter(Boolean)) {
    if (segment === ".") continue;
    if (segment === "..") return;
    current = current === "." ? segment : `${current}/${segment}`;
    const target = absolute && !current.startsWith("/") ? `/${current}` : current;
    if (isDirectoryStat(await remoteStat(sftp, target))) continue;
    await mkdirRemote(sftp, target);
  }
}

async function putFile(sftp, localPath, remotePath, context) {
  context.checkAborted();
  const stat = fs.statSync(localPath);
  await cancellable(sftp, context, (done) => {
    sftp.fastPut(localPath, remotePath, {
      mode: stat.mode & 0o777,
      step: (transferred) => context.progress(localPath, transferred),
    }, done);
  }).catch((error) => {
    if (error.cancelled) throw error;
    throw wrapError("上传", remotePath, error);
  });
  context.files += 1;
  context.bytes += stat.size;
  context.progress(localPath, 0, true);
}

async function getFile(sftp, remotePath, localPath, context) {
  context.checkAborted();
  fs.mkdirSync(path.dirname(localPath), { recursive: true });
  let size = 0;
  await cancellable(sftp, context, (done) => {
    sftp.fastGet(remotePath, localPath, {
      step: (transferred, _chunk, total) => {
        size = total;
        context.progress(remotePath, transferred);
      },
    }, done);
  }).catch((error) => {
    if (error.cancelled) throw error;
    throw wrapError("下载", remotePath, error);
  });
  if (!size) size = localStat(localPath)?.size || 0;
  context.files += 1;
  context.bytes += size;
  context.progress(remotePath, 0, true);
}

async function putDirectory(sftp, localDir, remoteDir, context, depth = 0) {
  context.checkAborted();
  if (depth > MAX_DEPTH) throw new Error(`目录层级过深：${localDir}`);
  const stat = fs.statSync(localDir);
  await mkdirRemote(sftp, remoteDir, stat.mode & 0o777);
  for (const entry of fs.readdirSync(localDir, { withFileTypes: true })) {
    const source = path.join(localDir, entry.name);
    const target = `${remoteDir.replace(/\/+$/, "")}/${entry.name}`;
    if (entry.isDirectory()) await putDirectory(sftp, source, target, context, depth + 1);
    else if (entry.isFile()) await putFile(sftp, source, target, context);
    else context.notes.push(`已跳过非普通文件：${source}`);
  }
}

async function getDirectory(sftp, remoteDir, localDir, context, depth = 0) {
  context.checkAborted();
  if (depth > MAX_DEPTH) throw new Error(`目录层级过深：${remoteDir}`);
  fs.mkdirSync(localDir, { recursive: true });
  let entries;
  try { entries = await promisify(sftp, "readdir", remoteDir); }
  catch (error) { throw wrapError("读取远端目录", remoteDir, error); }
  for (const entry of entries) {
    if (entry.filename === "." || entry.filename === "..") continue;
    if (/[\\/]/.test(entry.filename) || entry.filename.includes("\0")) {
      context.notes.push(`已跳过名称无效的条目：${entry.filename}`);
      continue;
    }
    const source = `${remoteDir.replace(/\/+$/, "")}/${entry.filename}`;
    const target = path.join(localDir, entry.filename);
    const type = entryType(entry.attrs && entry.attrs.mode);
    if (type === "directory") await getDirectory(sftp, source, target, context, depth + 1);
    else if (type === "file") await getFile(sftp, source, target, context);
    else context.notes.push(`已跳过非普通文件：${source}`);
  }
}

function localTreeBytes(target, depth = 0) {
  const stat = localStat(target, false);
  if (!stat) return 0;
  if (stat.isFile()) return stat.size;
  if (!stat.isDirectory() || depth > MAX_DEPTH) return 0;
  let total = 0;
  for (const name of fs.readdirSync(target)) total += localTreeBytes(path.join(target, name), depth + 1);
  return total;
}

/**
 * 执行一次已规划的传输（plan 来自 ssh-transfer.js 的 planTransfer）。
 * 返回实际落点与统计；失败抛错（cancelled=true 表示用户取消）。
 */
async function runTransfer(sftp, plan, options = {}) {
  const context = new TransferContext(options);
  const startedAt = Date.now();
  let localPath = plan.localPath;
  let remotePath = plan.remotePath;
  let kind;

  if (plan.direction === "upload") {
    const local = localStat(plan.localPath);
    if (!local) throw new Error(`本地路径不存在：${plan.localPath}`);
    context.totalBytes = local.isDirectory() ? localTreeBytes(plan.localPath) : local.size;
    await ensureRemoteParents(sftp, plan.remotePath);
    const remote = await remoteStat(sftp, plan.remotePath);
    if (isDirectoryStat(remote)) remotePath = `${plan.remotePath.replace(/\/+$/, "")}/${path.basename(plan.localPath)}`;
    if (local.isDirectory()) {
      if (!plan.recursive) throw new Error(`${plan.localPath} 是目录，请设置 recursive=true 再上传`);
      kind = "directory";
      await putDirectory(sftp, plan.localPath, remotePath, context);
    } else {
      kind = "file";
      await putFile(sftp, plan.localPath, remotePath, context);
    }
  } else {
    const remote = await remoteStat(sftp, plan.remotePath);
    if (!remote) throw new Error(`远端路径不存在：${plan.remotePath}`);
    const local = localStat(plan.localPath);
    if (local && local.isDirectory()) {
      const base = posix.basename(plan.remotePath.replace(/(.)\/+$/, "$1"));
      if (base && base !== "." && base !== "..") localPath = path.join(plan.localPath, base);
    }
    if (isDirectoryStat(remote)) {
      if (!plan.recursive) throw new Error(`远端 ${plan.remotePath} 是目录，请设置 recursive=true 再下载`);
      kind = "directory";
      await getDirectory(sftp, plan.remotePath, localPath, context);
    } else {
      kind = "file";
      context.totalBytes = Number(remote.size) || 0;
      await getFile(sftp, plan.remotePath, localPath, context);
    }
  }

  const bytes = kind === "file" ? context.bytes : null;
  const summary = [`${plan.direction === "upload" ? "上传" : "下载"} ${context.files} 个文件，共 ${context.bytes} bytes`, ...context.notes.slice(0, 50)];
  if (context.notes.length > 50) summary.push(`……另有 ${context.notes.length - 50} 条提示`);
  return {
    localPath,
    remotePath,
    kind,
    bytes,
    files: context.files,
    transferredBytes: context.bytes,
    output: summary.join("\n"),
    durationMs: Date.now() - startedAt,
  };
}

// ---------------------------------------------------------------------------
// 文件浏览器
// ---------------------------------------------------------------------------

async function realpath(sftp, target) {
  try { return await promisify(sftp, "realpath", target || "."); }
  catch (error) { throw wrapError("解析路径", target || ".", error); }
}

async function listDirectory(sftp, directory, initialHome) {
  const resolved = initialHome && directory === initialHome ? initialHome : await realpath(sftp, directory);
  let raw;
  try { raw = await promisify(sftp, "readdir", resolved); }
  catch (error) { throw wrapError("读取目录", resolved, error); }
  const entries = [];
  const links = [];
  for (const item of raw) {
    if (item.filename === "." || item.filename === "..") continue;
    const attrs = item.attrs || {};
    const entry = {
      name: item.filename,
      path: posix.join(resolved, item.filename),
      type: entryType(attrs.mode),
      linkTarget: null,
      size: Number(attrs.size) || 0,
      mtime: Number(attrs.mtime) ? Number(attrs.mtime) * 1000 : null,
      permissions: permissionString(attrs.mode),
      hidden: item.filename.startsWith("."),
    };
    entries.push(entry);
    if (entry.type === "symlink" && links.length < SYMLINK_STAT_LIMIT) links.push(entry);
    if (entries.length >= MAX_LIST_ENTRIES) break;
  }
  // 多个链接共享同一 SFTP 通道，限制并发，避免每个链接都串行等待一次网络往返。
  const pending = links.values();
  async function resolveLinks() {
    for (const entry of pending) {
      const stat = await remoteStat(sftp, entry.path);
      if (stat) entry.linkTarget = entryType(stat.mode);
    }
  }
  if (links.length) await Promise.all(Array.from({ length: Math.min(links.length, SYMLINK_STAT_CONCURRENCY) }, resolveLinks));
  const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
  const isDir = (entry) => entry.type === "directory" || entry.linkTarget === "directory";
  entries.sort((left, right) => (isDir(left) === isDir(right)
    ? collator.compare(left.name, right.name)
    : isDir(left) ? -1 : 1));
  return { path: resolved, entries, truncated: raw.length - 2 > entries.length && entries.length >= MAX_LIST_ENTRIES };
}

async function removeRemote(sftp, target, options = {}, depth = 0) {
  if (depth > MAX_DEPTH) throw new Error(`目录层级过深：${target}`);
  let stat;
  try { stat = await promisify(sftp, "lstat", target); }
  catch (error) { throw wrapError("删除", target, error); }
  const type = entryType(stat.mode);
  if (type !== "directory") {
    try { await promisify(sftp, "unlink", target); } catch (error) { throw wrapError("删除", target, error); }
    return 1;
  }
  if (!options.recursive) throw new Error(`${target} 是目录`);
  let removed = 0;
  const entries = await promisify(sftp, "readdir", target).catch((error) => { throw wrapError("读取目录", target, error); });
  for (const entry of entries) {
    if (entry.filename === "." || entry.filename === "..") continue;
    removed += await removeRemote(sftp, `${target.replace(/\/+$/, "")}/${entry.filename}`, options, depth + 1);
  }
  try { await promisify(sftp, "rmdir", target); } catch (error) { throw wrapError("删除目录", target, error); }
  return removed + 1;
}

async function renameRemote(sftp, from, to) {
  try { await promisify(sftp, "rename", from, to); } catch (error) { throw wrapError("重命名", from, error); }
}

async function makeDirectory(sftp, target) {
  try { await promisify(sftp, "mkdir", target, {}); } catch (error) { throw wrapError("新建文件夹", target, error); }
}

module.exports = {
  entryType,
  ensureRemoteParents,
  listDirectory,
  makeDirectory,
  permissionString,
  realpath,
  remoteStat,
  removeRemote,
  renameRemote,
  runTransfer,
};
