"use strict";

// 侧栏文件预览（借鉴 DSH 的文档预览面板）：
//   files:preview        解析聊天里的路径并读取一次，返回类型、文本与 pi-preview 令牌
//   files:previewRead    按令牌重新读取（自动刷新 / 手动重新读取）
//   files:previewStat    按令牌查询修改时间，渲染层轮询判断文件是否变化
//   files:previewRelease 标签关闭后释放令牌
// 图片、PDF、音视频和 HTML 经 pi-preview://<令牌>/<文件名> 只读提供：令牌只覆盖该文件所在目录，
// 方便 HTML 引用同目录的样式与图片；HTML 默认带禁止脚本的 CSP，需要时才放开内联/同目录脚本。

const crypto = require("crypto");
const { pathToFileURL } = require("url");
const { errorText } = require("./error-text");

const SCHEME = "pi-preview";
const SCHEME_PRIVILEGE = { scheme: SCHEME, privileges: { standard: true, secure: true, stream: true } };

const TEXT_LIMIT = 2 * 1024 * 1024;
const MEDIA_LIMIT = 512 * 1024 * 1024;

const KINDS = {
  image: ["png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "svg", "avif"],
  pdf: ["pdf"],
  video: ["mp4", "webm", "m4v", "ogv", "mov"],
  audio: ["mp3", "wav", "ogg", "oga", "flac", "m4a", "aac", "opus"],
  html: ["html", "htm", "xhtml"],
  markdown: ["md", "markdown", "mdx"],
  csv: ["csv", "tsv"],
  office: ["doc", "docx", "xls", "xlsx", "xlsm", "ppt", "pptx", "odt", "ods", "odp", "rtf"],
  binary: ["zip", "7z", "rar", "gz", "tgz", "bz2", "xz", "tar", "exe", "dll", "so", "dylib", "bin", "class", "jar",
    "pyc", "o", "a", "lib", "obj", "wasm", "ttf", "otf", "woff", "woff2", "eot", "psd", "sqlite", "db", "iso", "dmg", "msi", "apk"],
};
const KIND_BY_EXT = new Map(Object.entries(KINDS).flatMap(([kind, exts]) => exts.map((ext) => [ext, kind])));

function extensionOf(file, path) {
  return path.extname(file).slice(1).toLowerCase();
}

function looksBinary(buffer) {
  const sample = buffer.subarray(0, Math.min(buffer.length, 8192));
  return sample.includes(0);
}

function createFilePreviewService({ fs, path, platform = process.platform }) {
  const byToken = new Map(); // token → { file, dir }
  const byFile = new Map(); // 规范化路径 → token

  const fileKey = (file) => (platform === "win32" ? path.resolve(file).toLowerCase() : path.resolve(file));

  function register(file) {
    const key = fileKey(file);
    const existing = byFile.get(key);
    if (existing && byToken.has(existing)) return existing;
    const token = crypto.randomBytes(12).toString("hex");
    byToken.set(token, { file: path.resolve(file), dir: path.dirname(path.resolve(file)) });
    byFile.set(key, token);
    return token;
  }

  function release(token) {
    const entry = byToken.get(token);
    if (!entry) return;
    byToken.delete(token);
    if (byFile.get(fileKey(entry.file)) === token) byFile.delete(fileKey(entry.file));
  }

  function resourceUrl(token, file) {
    return `${SCHEME}://${token}/${encodeURIComponent(path.basename(file))}`;
  }

  async function describe(token) {
    const entry = byToken.get(token);
    if (!entry) return { ok: false, error: "预览已失效，请重新打开" };
    let stat;
    try {
      stat = await fs.promises.stat(entry.file);
    } catch (error) {
      if (error && error.code === "ENOENT") return { ok: false, exists: false, error: "文件不存在，可能已被移动或删除" };
      throw error;
    }
    if (!stat.isFile()) return { ok: false, error: "该路径不是普通文件，没有可显示的内容" };
    const ext = extensionOf(entry.file, path);
    let kind = KIND_BY_EXT.get(ext) || "text";
    const result = {
      ok: true,
      token,
      resolved: entry.file,
      name: path.basename(entry.file),
      ext,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      url: resourceUrl(token, entry.file),
    };
    if (["image", "pdf", "video", "audio"].includes(kind)) {
      if (stat.size > MEDIA_LIMIT) kind = "too-large";
      return { ...result, kind };
    }
    if (kind === "office" || kind === "binary") return { ...result, kind };
    // 文本类（含 Markdown / CSV / HTML 源码）：最多读 2 MiB，含 NUL 视为二进制
    const handle = await fs.promises.open(entry.file, "r");
    try {
      const length = Math.min(stat.size, TEXT_LIMIT);
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buffer, 0, length, 0);
      const data = buffer.subarray(0, bytesRead);
      if (looksBinary(data)) return { ...result, kind: "binary" };
      let text = data.toString("utf8");
      const truncated = stat.size > TEXT_LIMIT;
      // 截断可能切在多字节字符中间：去掉末尾的替换字符
      if (truncated) text = text.replace(/�+$/, "");
      if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
      return { ...result, kind, text, truncated };
    } finally {
      await handle.close();
    }
  }

  async function stat(token) {
    const entry = byToken.get(token);
    if (!entry) return { ok: false };
    try {
      const info = await fs.promises.stat(entry.file);
      return { ok: true, exists: true, mtimeMs: info.mtimeMs, size: info.size };
    } catch {
      return { ok: true, exists: false };
    }
  }

  /** pi-preview://<令牌>/<相对路径>：只读，限定在令牌对应文件的目录内。 */
  function createProtocolHandler(net) {
    return async (request) => {
      let url;
      try {
        url = new URL(request.url);
      } catch {
        return new Response("Bad Request", { status: 400 });
      }
      const entry = byToken.get(url.hostname);
      if (!entry) return new Response("Not Found", { status: 404 });
      let relative;
      try {
        relative = decodeURIComponent(url.pathname.replace(/^\/+/, ""));
      } catch {
        return new Response("Bad Request", { status: 400 });
      }
      const target = path.resolve(entry.dir, relative);
      const inside = target === entry.dir || target.startsWith(entry.dir.endsWith(path.sep) ? entry.dir : entry.dir + path.sep);
      if (!relative || !inside) return new Response("Forbidden", { status: 403 });
      const ext = extensionOf(target, path);
      let response;
      try {
        response = await net.fetch(pathToFileURL(target).toString(), {
          headers: request.headers.has("range") ? { range: request.headers.get("range") } : undefined,
        });
      } catch {
        return new Response("Not Found", { status: 404 });
      }
      const headers = new Headers(response.headers);
      headers.set("cache-control", "no-store");
      if (KIND_BY_EXT.get(ext) === "html") {
        const scripts = url.searchParams.get("scripts") === "1";
        headers.set("content-type", "text/html; charset=utf-8");
        headers.set(
          "content-security-policy",
          "default-src 'none'; img-src pi-preview: data: blob:; media-src pi-preview: data: blob:; " +
            "style-src pi-preview: 'unsafe-inline'; font-src pi-preview: data:; " +
            (scripts ? "script-src pi-preview: 'unsafe-inline';" : "script-src 'none';")
        );
      } else if (ext === "svg") {
        headers.set("content-type", "image/svg+xml");
        headers.set("content-security-policy", "default-src 'none'; style-src 'unsafe-inline'; img-src data:");
      }
      return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
    };
  }

  return { register, release, describe, stat, createProtocolHandler };
}

function registerFilePreviewIpc({ ipcMain, service, resolveTarget }) {
  const failure = (error) => ({ ok: false, error: errorText(error) });

  ipcMain.handle("files:preview", async (_event, payload) => {
    try {
      const resolved = await resolveTarget(payload);
      if (resolved.result) return resolved.result;
      if (resolved.info.isDir) return { ok: false, isDir: true, resolved: resolved.info.resolved };
      const token = service.register(resolved.info.resolved);
      const result = await service.describe(token);
      return { ...result, line: resolved.info.line || null };
    } catch (error) {
      return failure(error);
    }
  });
  ipcMain.handle("files:previewRead", async (_event, token) => {
    try {
      return await service.describe(String(token || ""));
    } catch (error) {
      return failure(error);
    }
  });
  ipcMain.handle("files:previewStat", (_event, token) => service.stat(String(token || "")));
  ipcMain.handle("files:previewRelease", (_event, token) => {
    service.release(String(token || ""));
    return { ok: true };
  });
}

module.exports = { SCHEME, SCHEME_PRIVILEGE, createFilePreviewService, registerFilePreviewIpc };
