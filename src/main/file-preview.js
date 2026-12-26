"use strict";

// 侧栏文件预览（借鉴 DSH 的文档预览面板）：
//   files:preview        解析聊天里的路径并读取一次，返回类型、文本与 pi-preview 令牌
//   files:previewRead    按令牌重新读取（自动刷新 / 手动重新读取）
//   files:previewStat    按令牌查询修改时间，渲染层轮询判断文件是否变化
//   files:previewRelease 标签关闭后释放令牌
//   files:previewWrite   保存侧栏编辑器里的内容（磁盘上已被改过时拒绝，避免静默覆盖）
//   files:previewBase    读取 git HEAD 里的版本，作为编辑器里「改了什么」的对照基线
//   files:listDir        列出一层目录内容，文件树按需展开用
// 图片、PDF、音视频和 HTML 经 pi-preview://<令牌>/<文件名> 只读提供：令牌只覆盖该文件所在目录，
// 方便 HTML 引用同目录的样式与图片；HTML 默认带禁止脚本的 CSP，需要时才放开内联/同目录脚本。

const crypto = require("crypto");
const { pathToFileURL, fileURLToPath } = require("url");
const { errorText } = require("./error-text");

const SCHEME = "pi-preview";
const SCHEME_PRIVILEGE = {
  scheme: SCHEME,
  privileges: { standard: true, secure: true, stream: true, corsEnabled: true, supportFetchAPI: true },
};
const IMAGE_MIME = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  bmp: "image/bmp",
  ico: "image/x-icon",
  svg: "image/svg+xml",
  avif: "image/avif",
};

const TEXT_LIMIT = 2 * 1024 * 1024;
const MEDIA_LIMIT = 512 * 1024 * 1024;
const CHAT_IMAGE_LIMIT = 32 * 1024 * 1024;
const BOM = Buffer.from([0xef, 0xbb, 0xbf]);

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

function createFilePreviewService({ fs, path, platform = process.platform, git = null }) {
  const byToken = new Map(); // token → { file, dir, owners: Set<number> }
  const byFile = new Map(); // 规范化路径 → token
  const tokensByOwner = new Map(); // senderId → Set<token>

  const fileKey = (file) => (platform === "win32" ? path.resolve(file).toLowerCase() : path.resolve(file));

  // 正文里的图片各自持有只读令牌。关闭同名侧栏标签、重绘流式消息都不能让其他图片失效。
  function register(file, ownerId = null, imageOnly = false) {
    const key = fileKey(file);
    let token = imageOnly ? null : byFile.get(key);
    if (!token || !byToken.has(token)) {
      token = crypto.randomBytes(12).toString("hex");
      const resolved = path.resolve(file);
      byToken.set(token, { file: resolved, dir: path.dirname(resolved), owners: new Set(), imageOnly });
      if (!imageOnly) byFile.set(key, token);
    }
    if (Number.isInteger(ownerId)) {
      byToken.get(token).owners.add(ownerId);
      let owned = tokensByOwner.get(ownerId);
      if (!owned) {
        owned = new Set();
        tokensByOwner.set(ownerId, owned);
      }
      owned.add(token);
    }
    return token;
  }

  function release(token, ownerId = null) {
    const entry = byToken.get(token);
    if (!entry) return;
    if (Number.isInteger(ownerId) && entry.owners.size) {
      entry.owners.delete(ownerId);
      const owned = tokensByOwner.get(ownerId);
      if (owned) {
        owned.delete(token);
        if (!owned.size) tokensByOwner.delete(ownerId);
      }
      if (entry.owners.size > 0) return;
    } else {
      for (const id of entry.owners) {
        const owned = tokensByOwner.get(id);
        if (owned) {
          owned.delete(token);
          if (!owned.size) tokensByOwner.delete(id);
        }
      }
    }
    byToken.delete(token);
    if (byFile.get(fileKey(entry.file)) === token) byFile.delete(fileKey(entry.file));
  }

  function clearOwner(ownerId) {
    if (!Number.isInteger(ownerId)) return;
    const owned = tokensByOwner.get(ownerId);
    if (!owned) return;
    for (const token of [...owned]) release(token, ownerId);
    tokensByOwner.delete(ownerId);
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
    if (entry.imageOnly) {
      if (kind !== "image") return { ok: false, error: "不支持该图片格式" };
      if (stat.size > CHAT_IMAGE_LIMIT) return { ok: false, error: "图片超过 32 MB，请在侧栏打开" };
    }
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

  /** 文件开头是不是 UTF-8 BOM：describe 读文本时去掉了它，保存时要原样写回。 */
  async function hasBom(file) {
    const handle = await fs.promises.open(file, "r");
    try {
      const head = Buffer.alloc(BOM.length);
      const { bytesRead } = await handle.read(head, 0, BOM.length, 0);
      return bytesRead === BOM.length && head.equals(BOM);
    } finally {
      await handle.close();
    }
  }

  /**
   * 保存编辑器内容：只覆盖令牌对应的那一个文件。
   * expectedMtimeMs 是渲染层读到的那一版；磁盘上已经变了（agent 或别的编辑器改过）就拒绝，不静默覆盖。
   */
  async function write(token, text, expectedMtimeMs) {
    const entry = byToken.get(token);
    if (!entry) return { ok: false, error: "预览已失效，请重新打开" };
    if (entry.imageOnly) return { ok: false, error: "对话图片为只读" };
    if (typeof text !== "string") return { ok: false, error: "没有可保存的内容" };
    if (Buffer.byteLength(text, "utf8") > TEXT_LIMIT) return { ok: false, error: "内容超过 2 MiB，无法在侧栏保存" };
    const before = await fs.promises.stat(entry.file);
    if (!before.isFile()) return { ok: false, error: "该路径不是普通文件，没有可保存的内容" };
    if (Number.isFinite(expectedMtimeMs) && before.mtimeMs !== expectedMtimeMs) {
      return { ok: false, conflict: true, mtimeMs: before.mtimeMs, error: "文件已在磁盘上被修改，重新读取后再保存" };
    }
    const content = (await hasBom(entry.file) ? BOM : Buffer.alloc(0));
    const temporary = `${entry.file}.pi-preview-${process.pid}-${Date.now()}.tmp`;
    let replaced = false;
    try {
      await fs.promises.writeFile(temporary, Buffer.concat([content, Buffer.from(text, "utf8")]));
      await fs.promises.chmod(temporary, before.mode);
      await fs.promises.rename(temporary, entry.file);
      replaced = true;
    } finally {
      if (!replaced) await fs.promises.rm(temporary, { force: true });
    }
    const after = await fs.promises.stat(entry.file);
    return { ok: true, mtimeMs: after.mtimeMs, size: after.size };
  }

  /** 对照基线：git HEAD 里的版本；不在仓库、文件未跟踪或仓库还没有提交时没有基线。 */
  async function base(token) {
    const entry = byToken.get(token);
    if (!entry) return { ok: false, error: "预览已失效，请重新打开" };
    if (!git) throw new Error("文件预览服务没有配置 git，读取对照基线失败");
    // Git 自己解析文件目录相对仓库的位置，避免 Windows 长短路径混用导致找不到基线。
    const result = await git.runGit(["show", `HEAD:./${path.basename(entry.file)}`], entry.dir);
    if (result.code !== 0 || result.truncated || result.stdout.length > TEXT_LIMIT) return { ok: true, base: null };
    return { ok: true, base: result.stdout };
  }

  /** 文件树用：只列一层，目录在前，同类按名称不区分大小写排序；目录不存在等错误直接抛出。 */
  async function list(directory) {
    if (!directory) return { ok: false, error: "没有可列出的目录" };
    const target = path.resolve(directory);
    const entries = await fs.promises.readdir(target, { withFileTypes: true });
    const items = entries.map((entry) => ({
      name: entry.name,
      kind: entry.isDirectory() ? "dir" : "file",
      path: path.join(target, entry.name),
    }));
    items.sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name, undefined, { sensitivity: "base" }) : a.kind === "dir" ? -1 : 1));
    return { ok: true, dir: target, entries: items };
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
      const isInsideDir = (candidate, dir) => {
        const normTarget = platform === "win32" ? candidate.toLowerCase() : candidate;
        const normDir = platform === "win32" ? dir.toLowerCase() : dir;
        return normTarget === normDir || normTarget.startsWith(normDir.endsWith(path.sep) ? normDir : normDir + path.sep);
      };
      const target = path.resolve(entry.dir, relative);
      if (!relative || !isInsideDir(target, entry.dir)) return new Response("Forbidden", { status: 403 });
      if (entry.imageOnly && fileKey(target) !== fileKey(entry.file)) return new Response("Forbidden", { status: 403 });
      let fetchTarget = target;
      if (fs && fs.promises && typeof fs.promises.realpath === "function") {
        let realDir;
        let realTarget;
        try {
          [realDir, realTarget] = await Promise.all([
            fs.promises.realpath(entry.dir),
            fs.promises.realpath(target),
          ]);
        } catch (error) {
          if (error && (error.code === "ENOENT" || error.code === "ENOTDIR")) {
            return new Response("Not Found", { status: 404 });
          }
          return new Response("Forbidden", { status: 403 });
        }
        if (!isInsideDir(realTarget, realDir)) return new Response("Forbidden", { status: 403 });
        fetchTarget = realTarget;
      }
      const ext = extensionOf(fetchTarget, path);
      if (entry.imageOnly && KIND_BY_EXT.get(ext) !== "image") return new Response("Forbidden", { status: 403 });
      let response;
      try {
        response = await net.fetch(pathToFileURL(fetchTarget).toString(), {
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
        headers.set("content-type", IMAGE_MIME.svg);
        headers.set("content-security-policy", "default-src 'none'; style-src 'unsafe-inline'; img-src data:");
        headers.set("access-control-allow-origin", "*");
      } else if (KIND_BY_EXT.get(ext) === "image") {
        if (IMAGE_MIME[ext]) headers.set("content-type", IMAGE_MIME[ext]);
        headers.set("access-control-allow-origin", "*");
      }
      return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
    };
  }

  return { register, release, clearOwner, describe, stat, write, base, list, createProtocolHandler };
}

// Markdown 图片会自动加载。仅接受本地路径，避免对网络共享或其他协议发起隐式访问。
function localImagePath(input) {
  let value = typeof input === "string" ? input.trim() : "";
  if (/^file:\/\//i.test(value)) value = fileURLToPath(value);
  if (/^[\\/]{2}|[\x00-\x1f]|^(?![a-z]:[\\/])[a-z][\w+.-]*:/i.test(value)) return "";
  return KIND_BY_EXT.get(value.split(".").pop().toLowerCase()) === "image" ? value : "";
}

function registerFilePreviewIpc({ ipcMain, service, resolveTarget }) {
  const failure = (error) => ({ ok: false, error: errorText(error) });
  const ownerOf = (event) => (event && event.sender && Number.isInteger(event.sender.id) ? event.sender.id : null);

  ipcMain.handle("files:previewChatImage", async (event, payload) => {
    const owner = ownerOf(event);
    let token;
    try {
      const path = localImagePath(payload?.path);
      const cwd = payload?.cwd || "";
      if (!path || /^[\\/]{2}/.test(cwd)) return { ok: false, error: "不支持该图片地址" };
      let target = await resolveTarget({ path, cwd });
      if (target.result && /%[\da-f]{2}/i.test(path)) {
        const decoded = localImagePath(decodeURIComponent(path));
        if (decoded) target = await resolveTarget({ path: decoded, cwd });
      }
      if (!target.info || target.info.isDir) return { ok: false, error: "找不到图片" };
      token = service.register(target.info.resolved, owner, true);
      const result = await service.describe(token);
      if (!result.ok) service.release(token, owner);
      return result;
    } catch (error) {
      if (token) service.release(token, owner);
      return failure(error);
    }
  });
  ipcMain.handle("files:preview", async (event, payload) => {
    try {
      const resolved = await resolveTarget(payload);
      if (resolved.result) return resolved.result;
      if (resolved.info.isDir) return { ok: false, isDir: true, resolved: resolved.info.resolved };
      const token = service.register(resolved.info.resolved, ownerOf(event));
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
  ipcMain.handle("files:previewRelease", (event, token) => {
    service.release(String(token || ""), ownerOf(event));
    return { ok: true };
  });
  ipcMain.handle("files:previewWrite", async (_event, payload) => {
    try {
      return await service.write(String((payload && payload.token) || ""), payload && payload.text, payload && payload.mtimeMs);
    } catch (error) {
      return failure(error);
    }
  });
  ipcMain.handle("files:previewBase", async (_event, token) => {
    try {
      return await service.base(String(token || ""));
    } catch (error) {
      return failure(error);
    }
  });
  ipcMain.handle("files:listDir", async (_event, directory) => {
    try {
      return await service.list(String(directory || ""));
    } catch (error) {
      return failure(error);
    }
  });
}

module.exports = { SCHEME, SCHEME_PRIVILEGE, createFilePreviewService, registerFilePreviewIpc };
