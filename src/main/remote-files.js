"use strict";

const { isUtf8 } = require("node:buffer");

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
  ".avif": "image/avif",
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

function createRemoteFileReader({ fs, path, nativeImage, maxBytes = MAX_REMOTE_FILE_BYTES }) {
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
  function checkRelative(root, resolved, operation) {
    const relative = path.relative(root, resolved);
    if (relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) {
      throw new Error("只能" + operation + "项目目录内的文件");
    }
    return relative;
  }

  function resolveInside(cwd, target, operation = "预览") {
    const raw = typeof target === "string" ? target.trim() : "";
    if (!raw) throw new Error("文件路径无效");
    // cwd 必须是一个真实的绝对目录：空串会被 path.resolve 解析成桌面进程的工作目录，
    // 那等于把整个进程目录暴露出去。
    const base = typeof cwd === "string" ? cwd.trim() : "";
    if (!base || !path.isAbsolute(base)) throw new Error("会话没有可用的项目目录");
    const root = path.resolve(base);
    const resolved = path.resolve(root, raw);
    const relative = checkRelative(root, resolved, operation);
    return { root, resolved, relative: relative || path.basename(resolved) };
  }

  async function locate(cwd, target, operation = "预览") {
    const { resolved, relative } = resolveInside(cwd, target, operation);
    const [root, actual] = await Promise.all([fs.promises.realpath(cwd), fs.promises.realpath(resolved)]);
    checkRelative(root, actual, operation);
    return { resolved, relative, actual };
  }

  async function read({ cwd, target }) {
    const { resolved, relative, actual } = await locate(cwd, target);
    const stat = await fs.promises.stat(actual);
    if (!stat.isFile()) throw new Error("不是文件");
    const name = path.basename(resolved);
    const extension = path.extname(resolved).toLowerCase();
    const mediaType = IMAGE_TYPES[extension] || "";
    const info = { path: relative, fullPath: resolved, name, size: stat.size, mtimeMs: stat.mtimeMs, mediaType };
    if (stat.size > maxBytes) {
      // Keep the original out of the preview frame. Windows/macOS can produce
      // an asynchronous display thumbnail; the save action still uses chunks.
      if (nativeImage && stat.size <= MAX_DOWNLOAD_BYTES && /^image\/(png|jpeg|webp|bmp|gif)$/.test(mediaType)) {
        const image = await nativeImage.createThumbnailFromPath(actual, { width: 1024, height: 1024 }).catch(() => null);
        if (image && !image.isEmpty()) {
          const jpeg = image.toJPEG(85);
          if (jpeg.length <= MAX_REMOTE_FILE_BYTES) info.thumbnail = jpeg.toString("base64");
        }
      }
      return { ...info, kind: "too-large", limit: maxBytes, downloadLimit: MAX_DOWNLOAD_BYTES };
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
    // Keep non-UTF-8 data byte-exact when the phone saves it.
    if (mediaType || looksBinary(buffer) || !isUtf8(buffer)) {
      return { ...info, kind: mediaType ? "image" : "binary", data: buffer.toString("base64") };
    }
    return { ...info, kind: "text", text: buffer.toString("utf8") };
  }

  async function readChunk({ cwd, target, offset, expectedSize, expectedMtime }) {
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(expectedSize) || !Number.isFinite(expectedMtime)) {
      throw new Error("下载位置或文件信息无效");
    }
    const { resolved, relative, actual } = await locate(cwd, target, "下载");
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
