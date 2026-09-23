"use strict";

// 手机远程预览项目文件：路径必须落在该会话的项目目录内，且有体积上限。
// 真正的读盘放在这里，remote-control.js 只做白名单校验并把结果转发给手机。

const MAX_REMOTE_FILE_BYTES = 1536 * 1024;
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
      // 超限的文件不整份搬到手机上，只回元信息，界面据此提示去电脑上看。
      return { path: relative, name, size: stat.size, kind: "too-large", limit: maxBytes };
    }
    const buffer = await fs.promises.readFile(actual);
    if (mediaType) {
      return { path: relative, name, size: stat.size, kind: "image", mediaType, data: buffer.toString("base64") };
    }
    if (looksBinary(buffer)) {
      return { path: relative, name, size: stat.size, kind: "binary", data: buffer.toString("base64") };
    }
    return { path: relative, name, size: stat.size, kind: "text", text: buffer.toString("utf8") };
  }

  return { read, resolveInside, maxBytes };
}

module.exports = { createRemoteFileReader, MAX_REMOTE_FILE_BYTES, IMAGE_TYPES };
