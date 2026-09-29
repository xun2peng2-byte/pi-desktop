"use strict";

// 手机远程预览项目文件：路径必须落在该会话的项目目录内，且有体积上限。
// 真正的读盘放在这里，remote-control.js 只做白名单校验并把结果转发给手机。

const MAX_REMOTE_FILE_BYTES = 1536 * 1024;
const MAX_DOWNLOAD_BYTES = 64 * 1024 * 1024;
const DOWNLOAD_CHUNK_BYTES = 128 * 1024;
const SNIFF_BYTES = 8192;
const IMAGE_TYPES = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
};

function looksBinary(buffer) {
  const end = Math.min(buffer.length, SNIFF_BYTES);
  for (let index = 0; index < end; index += 1) {
    if (buffer[index] === 0) return true;
  }
  return false;
}

function createRemoteFileReader({ fs, path, maxBytes = MAX_REMOTE_FILE_BYTES }) {
  async function readExact(handle, size, offset) {
    const buffer = Buffer.alloc(size);
    for (let done = 0; done < size;) {
      const { bytesRead } = await handle.read(buffer, done, size - done, offset + done);
      if (!bytesRead) throw new Error("文件读取过程中已更改，请重新打开");
      done += bytesRead;
    }
    return buffer;
  }

  /** 把手机给的路径钉死在项目目录里：绝对路径也要落在目录内才放行。 */
  function resolveInside(cwd, target) {
    const raw = typeof target === "string" ? target.trim() : "";
    if (!raw) throw new Error("文件路径无效");
    // cwd 必须是一个真实的绝对目录：空串会被 path.resolve 解析成桌面进程的工作目录，
    // 那等于把整个进程目录暴露出去。
    const base = typeof cwd === "string" ? cwd.trim() : "";
    if (!base || !path.isAbsolute(base)) throw new Error("会话没有可用的项目目录");
    const root = path.resolve(base);
    const resolved = path.resolve(root, raw);
    const relative = path.relative(root, resolved);
    if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new Error("只能预览项目目录内的文件");
    return { root, resolved, relative: relative || path.basename(resolved) };
  }

  async function read({ cwd, target }) {
    const { resolved, relative } = resolveInside(cwd, target);
    const root = await fs.promises.realpath(cwd);
    const actual = await fs.promises.realpath(resolved);
    const realRelative = path.relative(root, actual);
    if (realRelative === ".." || realRelative.startsWith(`..${path.sep}`) || path.isAbsolute(realRelative)) {
      throw new Error("只能预览项目目录内的文件");
    }
    const stat = await fs.promises.stat(actual);
    if (!stat.isFile()) throw new Error("不是文件");
    const name = path.basename(resolved);
    const extension = path.extname(resolved).toLowerCase();
    const mediaType = IMAGE_TYPES[extension] || "";
    if (stat.size > maxBytes) {
      return { path: relative, name, size: stat.size, mtimeMs: stat.mtimeMs, kind: "too-large", mediaType, limit: maxBytes, downloadLimit: MAX_DOWNLOAD_BYTES };
    }
    const handle = await fs.promises.open(actual, "r");
    let buffer;
    try {
      const before = await handle.stat();
      if (before.size !== stat.size || before.mtimeMs !== stat.mtimeMs || before.ino !== stat.ino || before.dev !== stat.dev) throw new Error("文件读取过程中已更改，请重新打开");
      buffer = await readExact(handle, stat.size, 0);
      const after = await handle.stat();
      if (after.size !== stat.size || after.mtimeMs !== stat.mtimeMs) throw new Error("文件读取过程中已更改，请重新打开");
    } finally { await handle.close(); }
    if (mediaType) {
      return { path: relative, name, size: stat.size, kind: "image", mediaType, data: buffer.toString("base64") };
    }
    if (looksBinary(buffer)) {
      return { path: relative, name, size: stat.size, kind: "binary", data: buffer.toString("base64") };
    }
    return { path: relative, name, size: stat.size, kind: "text", text: buffer.toString("utf8") };
  }

  async function readChunk({ cwd, target, offset, expectedSize, expectedMtime }) {
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(expectedSize) || !Number.isFinite(expectedMtime)) {
      throw new Error("下载位置或文件信息无效");
    }
    const { resolved, relative } = resolveInside(cwd, target);
    const root = await fs.promises.realpath(cwd);
    const actual = await fs.promises.realpath(resolved);
    const inside = path.relative(root, actual);
    if (inside === ".." || inside.startsWith(`..${path.sep}`) || path.isAbsolute(inside)) throw new Error("只能下载项目目录内的文件");
    const handle = await fs.promises.open(actual, "r");
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size !== expectedSize || stat.mtimeMs !== expectedMtime) throw new Error("文件已更改，请重新打开后下载");
      if (stat.size > MAX_DOWNLOAD_BYTES) throw new Error(`文件超过手机端下载上限（${MAX_DOWNLOAD_BYTES} 字节）`);
      if (offset >= stat.size) throw new Error("下载位置超出文件范围");
      const buffer = await readExact(handle, Math.min(DOWNLOAD_CHUNK_BYTES, stat.size - offset), offset);
      const after = await handle.stat();
      if (after.size !== stat.size || after.mtimeMs !== stat.mtimeMs) throw new Error("文件下载过程中已更改，请重新打开后下载");
      return { path: relative, name: path.basename(resolved), size: stat.size, mtimeMs: stat.mtimeMs, offset, data: buffer.toString("base64") };
    } finally { await handle.close(); }
  }

  return { read, readChunk, resolveInside, maxBytes };
}

module.exports = { createRemoteFileReader, MAX_REMOTE_FILE_BYTES, MAX_DOWNLOAD_BYTES, DOWNLOAD_CHUNK_BYTES, IMAGE_TYPES };
