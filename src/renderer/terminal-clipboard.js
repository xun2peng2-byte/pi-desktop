"use strict";

// 终端剪贴板与拖放路径共享逻辑（UMD，供终端工作区、快捷终端面板、SSH 终端与 Node 单测共用）
((root, factory) => {
  const api = factory();
  if (typeof module === "object" && module && module.exports) module.exports = api;
  if (root) root.TerminalClipboard = api;
})(typeof globalThis !== "undefined" ? globalThis : window, () => {
  const SAFE_POSIX_PATH = /^[A-Za-z0-9_./:@%+=,-]+$/;
  const SAFE_WIN_PATH = /^[A-Za-z0-9_./:\\@%+=,-]+$/;
  const RASTER_IMAGE_MIMES = new Set([
    "image/png", "image/jpeg", "image/jpg", "image/gif", "image/webp", "image/bmp", "image/avif",
  ]);
  const IMAGE_EXT_BY_MIME = {
    "image/png": "png",
    "image/jpeg": "jpg",
    "image/jpg": "jpg",
    "image/gif": "gif",
    "image/webp": "webp",
    "image/bmp": "bmp",
    "image/avif": "avif",
  };
  const BARE_IMAGE_FILENAME_RE = /^[^/\\\r\n]+\.(png|jpe?g|gif|webp|bmp|avif|tiff?|svg|heic|heif)$/i;
  const MAX_EMBEDDED_DATA_IMAGES = 12;

  /**
   * 按目标 shell 习惯转义文件路径（借鉴 Warp 终端拖拽/粘贴文件路径策略）：
   * - 纯安全字符原样保留（如 /Users/mac/Desktop/shot.png），减少不必要引号；
   * - 含空格、括号、非 ASCII 等字符时用引号安全包裹。
   */
  function quoteTerminalPath(filePath, { isWindows = false } = {}) {
    const raw = String(filePath || "").trim();
    if (!raw) return "";
    if (isWindows) {
      if (SAFE_WIN_PATH.test(raw)) return raw;
      return `"${raw.replace(/"/g, '\\"')}"`;
    }
    if (SAFE_POSIX_PATH.test(raw)) return raw;
    return `'${raw.replace(/'/g, "'\\''")}'`;
  }

  function formatTerminalPaths(paths, options = {}) {
    if (!Array.isArray(paths) || !paths.length) return "";
    const parts = [];
    for (const item of paths) {
      const quoted = quoteTerminalPath(item, options);
      if (quoted) parts.push(quoted);
    }
    return parts.join(" ");
  }

  function normalizePathKey(filePath, { isWindows = false } = {}) {
    const value = String(filePath || "").trim();
    if (!value) return "";
    return isWindows ? value.replace(/\//g, "\\").toLowerCase() : value;
  }

  function baseNameOf(filePath) {
    return String(filePath || "").split(/[\\/]/).filter(Boolean).pop() || "";
  }

  function resolveFileOsPath(file, api) {
    let resolved = "";
    try {
      if (api && typeof api.getPathForFile === "function") {
        resolved = String(api.getPathForFile(file) || "").trim();
      }
    } catch {
      resolved = "";
    }
    if (!resolved && file && typeof file.path === "string") {
      resolved = file.path.trim();
    }
    return resolved;
  }

  /**
   * 同步收集 DataTransfer（drag/drop 或 paste 的 clipboardData）中的所有文件项，
   * 保留真实本地路径（osPath）与无路径虚拟文件对象（file），避免异步后 Chromium 清空 DataTransfer。
   */
  function collectDataTransferFiles(dataTransfer, api) {
    if (!dataTransfer) return [];
    const out = [];
    const seenPaths = new Set();
    const seenFiles = new Set();
    const pushEntry = (file) => {
      if (!file || seenFiles.has(file)) return;
      seenFiles.add(file);
      const osPath = resolveFileOsPath(file, api);
      if (osPath) {
        const key = osPath.toLowerCase();
        if (seenPaths.has(key)) return;
        seenPaths.add(key);
      }
      out.push({ file, osPath });
    };
    if (dataTransfer.items && dataTransfer.items.length) {
      for (const item of [...dataTransfer.items]) {
        if (!item || item.kind !== "file") continue;
        const file = typeof item.getAsFile === "function" ? item.getAsFile() : null;
        if (file) pushEntry(file);
      }
    }
    if (dataTransfer.files && dataTransfer.files.length) {
      for (const file of [...dataTransfer.files]) {
        pushEntry(file);
      }
    }
    return out;
  }

  /** 从 DataTransfer（drag/drop 或 paste 的 clipboardData）同步提取本地文件路径列表。 */
  function extractDataTransferFilePaths(dataTransfer, api) {
    const out = [];
    const seen = new Set();
    for (const entry of collectDataTransferFiles(dataTransfer, api)) {
      if (entry.osPath && !seen.has(entry.osPath)) {
        seen.add(entry.osPath);
        out.push(entry.osPath);
      }
    }
    return out;
  }

  /** 在 DOM paste 事件同步帧内抓取完整快照，供异步解析安全读取。 */
  function snapshotClipboardData(clipboardData, api) {
    if (!clipboardData) return null;
    const text = typeof clipboardData.getData === "function"
      ? (clipboardData.getData("text/plain") || clipboardData.getData("text") || "")
      : "";
    const html = typeof clipboardData.getData === "function"
      ? (clipboardData.getData("text/html") || "")
      : "";
    const files = collectDataTransferFiles(clipboardData, api);
    return { text, html, files };
  }

  function hasDataTransferImage(dataTransfer) {
    if (!dataTransfer) return false;
    if (dataTransfer.items && dataTransfer.items.length) {
      for (const item of [...dataTransfer.items]) {
        if (item && item.kind === "file" && (!item.type || item.type.startsWith("image/"))) {
          return true;
        }
      }
    }
    if (dataTransfer.files && dataTransfer.files.length) {
      for (const file of [...dataTransfer.files]) {
        if (file && (!file.type || file.type.startsWith("image/"))) return true;
      }
    }
    return false;
  }

  async function readClipboardFiles(api) {
    try {
      if (api && typeof api.readClipboardFiles === "function") {
        const files = await api.readClipboardFiles();
        if (Array.isArray(files)) return files.filter((p) => typeof p === "string" && p.trim());
      }
    } catch {
      // 忽略剪贴板文件读取失败
    }
    return [];
  }

  async function readClipboardHtml(api) {
    try {
      if (api && typeof api.readClipboardHtml === "function") {
        const html = await api.readClipboardHtml();
        if (typeof html === "string") return html;
      }
    } catch {
      // 忽略 HTML 剪贴板读取失败
    }
    return "";
  }

  async function hasClipboardImage(api) {
    try {
      if (api && typeof api.hasClipboardImage === "function") {
        return Boolean(await api.hasClipboardImage());
      }
    } catch {
      // 回退 readClipboardImage
    }
    try {
      if (api && typeof api.readClipboardImage === "function") {
        return Boolean(await api.readClipboardImage());
      }
    } catch {
      // 忽略剪贴板图片检测失败
    }
    return false;
  }

  async function saveClipboardImageTemp(api) {
    try {
      if (api && typeof api.saveClipboardImageTemp === "function") {
        const res = await api.saveClipboardImageTemp();
        if (res && res.ok && typeof res.path === "string" && res.path.trim()) {
          return res.path.trim();
        }
      }
    } catch {
      // 忽略临时保存失败
    }
    return "";
  }

  function inferTempFileName(file) {
    const rawName = String((file && file.name) || "").trim();
    if (rawName) return rawName;
    const mime = String((file && file.type) || "").toLowerCase().trim();
    const ext = IMAGE_EXT_BY_MIME[mime] || "bin";
    return `paste-${Date.now()}.${ext}`;
  }

  async function saveVirtualFileTemp(file, api) {
    if (!file || !api || typeof api.saveClipboardFileTemp !== "function") return "";
    if (typeof file.arrayBuffer !== "function") return "";
    try {
      const buf = await file.arrayBuffer();
      if (!buf) return "";
      const res = await api.saveClipboardFileTemp({
        name: inferTempFileName(file),
        data: new Uint8Array(buf),
      });
      if (res && res.ok && typeof res.path === "string" && res.path.trim()) {
        return res.path.trim();
      }
    } catch {
      // 忽略单个虚拟文件落盘失败
    }
    return "";
  }

  /**
   * 解析 DataTransfer / 已收集文件条目：
   * - 有本地 OS 路径直接返回真实路径；
   * - 无本地路径的虚拟/内存文件（如微信/浏览器/压缩包流）落盘至系统临时目录后返回路径。
   */
  async function extractOrSaveDataTransferFiles(
    source,
    api,
    { isWindows = false, skipRasterImages = false, excludePathKeys = null, excludeNames = null } = {}
  ) {
    const entries = Array.isArray(source) ? source : collectDataTransferFiles(source, api);
    const out = [];
    const seen = new Set(excludePathKeys || []);
    for (const entry of entries) {
      if (!entry) continue;
      if (entry.osPath) {
        const key = normalizePathKey(entry.osPath, { isWindows });
        if (key && !seen.has(key)) {
          seen.add(key);
          out.push(entry.osPath);
        }
        continue;
      }
      const file = entry.file;
      if (!file) continue;
      const nameLower = String(file.name || "").trim().toLowerCase();
      if (excludeNames && nameLower && excludeNames.has(nameLower)) continue;
      const mime = String(file.type || "").toLowerCase().trim();
      if (skipRasterImages && RASTER_IMAGE_MIMES.has(mime)) continue;
      const saved = await saveVirtualFileTemp(file, api);
      if (saved) {
        const key = normalizePathKey(saved, { isWindows });
        if (key && !seen.has(key)) {
          seen.add(key);
          out.push(saved);
        }
      }
    }
    return out;
  }

  function decodeBasicHtmlEntities(str) {
    return String(str || "")
      .replace(/&nbsp;/gi, " ")
      .replace(/&amp;/gi, "&")
      .replace(/&lt;/gi, "<")
      .replace(/&gt;/gi, ">")
      .replace(/&quot;/gi, "\"")
      .replace(/&#39;|&apos;/gi, "'");
  }

  function extractEmbeddedDataImages(html) {
    const raw = String(html || "");
    if (!raw || !raw.includes("data:image/")) return [];
    const out = [];
    const seen = new Set();
    const re = /<img\b[^>]*\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)')[^>]*>/gi;
    let m;
    while ((m = re.exec(raw)) && out.length < MAX_EMBEDDED_DATA_IMAGES) {
      const src = decodeBasicHtmlEntities(m[1] || m[2] || "").trim();
      const match = src.match(/^data:(image\/(?:png|jpeg|jpg|gif|webp|bmp|avif));base64,([A-Za-z0-9+/=\s]+)$/i);
      if (!match) continue;
      const mime = match[1].toLowerCase();
      const base64 = match[2].replace(/\s+/g, "");
      if (!base64 || seen.has(base64)) continue;
      seen.add(base64);
      out.push({ mime, ext: IMAGE_EXT_BY_MIME[mime] || "png", base64 });
    }
    return out;
  }

  async function saveEmbeddedDataImages(html, api) {
    if (!api || typeof api.saveClipboardFileTemp !== "function") return [];
    const images = extractEmbeddedDataImages(html);
    if (!images.length) return [];
    const out = [];
    const stamp = Date.now();
    for (let i = 0; i < images.length; i += 1) {
      try {
        const res = await api.saveClipboardFileTemp({
          name: `paste-img-${stamp}-${i + 1}.${images[i].ext}`,
          data: images[i].base64,
        });
        if (res && res.ok && typeof res.path === "string" && res.path.trim()) {
          out.push(res.path.trim());
        }
      } catch {
        // 忽略单张保存失败
      }
    }
    return out;
  }

  /**
   * 判断 HTML + 纯文本是否属于“纯复制图片”（如浏览器/微信/飞书右键复制图片）：
   * HTML 仅含 <img> 标签而无可见正文，且纯文本为空或仅为该图片的 src/alt/图片文件名。
   */
  function isPureImageHtmlAndText(html, text) {
    const rawHtml = String(html || "");
    if (!rawHtml || !/<img\b/i.test(rawHtml)) return false;
    const stripped = rawHtml
      .replace(/<!--[\s\S]*?-->/g, "")
      .replace(/<(head|style|script)\b[\s\S]*?<\/\1>/gi, "")
      .replace(/<meta\b[^>]*>/gi, "");

    const imgAttrs = new Set();
    const imgRe = /<img\b([^>]*)>/gi;
    let imgMatch;
    let imgCount = 0;
    while ((imgMatch = imgRe.exec(stripped))) {
      imgCount += 1;
      const attrs = imgMatch[1] || "";
      for (const attrName of ["src", "alt", "title"]) {
        const attrRe = new RegExp(`\\b${attrName}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "i");
        const found = attrs.match(attrRe);
        const val = decodeBasicHtmlEntities((found && (found[1] || found[2])) || "").trim();
        if (val) imgAttrs.add(val.toLowerCase());
      }
    }
    if (!imgCount) return false;

    const visibleText = decodeBasicHtmlEntities(
      stripped
        .replace(/<img\b[^>]*>/gi, "")
        .replace(/<[^>]+>/g, " ")
    ).replace(/\s+/g, " ").trim();
    if (visibleText) return false;

    const plain = String(text || "").trim();
    if (!plain) return true;
    if (imgAttrs.has(plain.toLowerCase())) return true;
    return BARE_IMAGE_FILENAME_RE.test(plain);
  }

  function isClipboardTextRedundantForPaths(text, paths) {
    const lines = String(text || "")
      .split(/\r?\n/)
      .map((line) => line.trim().replace(/^["']|["']$/g, ""))
      .filter(Boolean);
    if (!lines.length || !Array.isArray(paths) || !paths.length) return false;
    const known = new Set();
    const addKnown = (value) => {
      const clean = String(value || "").trim();
      if (!clean) return;
      known.add(clean.toLowerCase());
      known.add(clean.replace(/\\/g, "/").toLowerCase());
    };
    for (const p of paths) {
      addKnown(p);
      addKnown(baseNameOf(p));
      addKnown(`file:///${String(p).replace(/\\/g, "/").replace(/^\/+/, "")}`);
    }
    return lines.every((line) => known.has(line.toLowerCase()) || known.has(line.replace(/\\/g, "/").toLowerCase()));
  }

  /**
   * 统一解析终端粘贴载荷（Windows / macOS / Linux 通用）：
   * 1. 本地终端优先检查系统剪贴板真实文件/文件夹路径（Finder / Explorer）及 DOM 粘贴事件中的虚拟文件，
   *    避免 macOS 访达复制文件时 clipboard.readText() 只返回不含目录的纯文件名。
   * 2. 读取纯文本与 HTML：
   *    - 若属于“纯复制图片”（浏览器/微信/飞书附带 <img> HTML 与冗余文件名/URL），按图片策略处理而非粘贴无用文件名；
   *    - 若属于“文字 + 内嵌 data:image/* 图片”（如图文消息），将图片落盘并把路径拼在文本后，让 agy 同时读取图文；
   *    - 否则直接返回纯文本。
   * 3. 剪贴板无文件、无纯文本时：
   *    - imageStrategy === "ctrl-v"（交互终端 / xterm / TUI）：检测到剪贴板图片（或 forceCtrlVFallback）时
   *      透传原始 Ctrl+V (\x16)，兼容 macOS / Windows 下 agy / claude / codex 原生图片粘贴；
   *    - imageStrategy === "save-path"（Rich Input 多行输入框等非 PTY 输入框）：将剪贴板图片写入临时 PNG
   *      并粘贴转义后的完整文件路径。
   */
  async function resolveTerminalPastePayload({
    api,
    readText,
    readHtml,
    clipboardSnapshot = null,
    isLocal = true,
    isWindows = false,
    imageStrategy = "ctrl-v",
    allowCtrlVFallback = true,
    forceCtrlVFallback = false,
  } = {}) {
    const snap = clipboardSnapshot && typeof clipboardSnapshot === "object" ? clipboardSnapshot : null;
    const snapFiles = Array.isArray(snap && snap.files) ? snap.files : [];

    // 1) 本地文件/文件夹路径 + DOM 粘贴事件中的非光栅/虚拟文件
    if (isLocal) {
      const osPaths = await readClipboardFiles(api);
      const seenPathKeys = new Set();
      const combinedPaths = [];
      const pushPath = (p) => {
        const key = normalizePathKey(p, { isWindows });
        if (!key || seenPathKeys.has(key)) return;
        seenPathKeys.add(key);
        combinedPaths.push(p);
      };
      for (const p of osPaths) pushPath(p);
      const osPathNames = new Set(osPaths.map((p) => baseNameOf(p).toLowerCase()).filter(Boolean));
      if (snapFiles.length) {
        const fromSnap = await extractOrSaveDataTransferFiles(snapFiles, api, {
          isWindows,
          // PTY 模式下纯光栅内存图交由后续原生 Ctrl+V 图片策略处理，避免覆盖 agy 原生贴图；
          // Rich Input (save-path) 模式下直接落盘为路径。
          skipRasterImages: imageStrategy !== "save-path",
          excludePathKeys: seenPathKeys,
          excludeNames: osPathNames,
        });
        for (const p of fromSnap) pushPath(p);
      }
      if (combinedPaths.length) {
        const formatted = formatTerminalPaths(combinedPaths, { isWindows });
        if (formatted) {
          const snapText = snap && typeof snap.text === "string" ? snap.text : "";
          if (snapText && !isClipboardTextRedundantForPaths(snapText, combinedPaths)) {
            return { kind: "files", text: `${snapText} ${formatted}`, paths: combinedPaths };
          }
          return { kind: "files", text: formatted, paths: combinedPaths };
        }
      }
    }

    // 2) 读取纯文本与 HTML
    const text = snap && typeof snap.text === "string" && snap.text
      ? snap.text
      : (typeof readText === "function" ? String((await readText()) || "") : "");

    let html = snap && typeof snap.html === "string" ? snap.html : "";
    if (!html && isLocal) {
      if (typeof readHtml === "function") html = String((await readHtml()) || "");
      else html = await readClipboardHtml(api);
    }

    // 3) 浏览器/微信/飞书“纯复制图片”同时携带 <img> HTML 与冗余文件名/URL 文本时，按图片策略处理
    if (text && isLocal && html && isPureImageHtmlAndText(html, text)) {
      const hasImg = await hasClipboardImage(api);
      if (hasImg) {
        if (imageStrategy === "save-path") {
          const savedPath = await saveClipboardImageTemp(api);
          if (savedPath) {
            return {
              kind: "image-path",
              path: savedPath,
              text: quoteTerminalPath(savedPath, { isWindows }),
            };
          }
        } else if (allowCtrlVFallback) {
          return { kind: "ctrl-v" };
        }
      }
      const embeddedSaved = await saveEmbeddedDataImages(html, api);
      if (embeddedSaved.length) {
        return {
          kind: "files",
          paths: embeddedSaved,
          text: formatTerminalPaths(embeddedSaved, { isWindows }),
        };
      }
    }

    // 4) 正常文本（若同时包含内嵌 data:image/* 图片，一并落盘拼入路径）
    if (text) {
      if (isLocal && html && html.includes("data:image/")) {
        const embeddedSaved = await saveEmbeddedDataImages(html, api);
        if (embeddedSaved.length) {
          const formatted = formatTerminalPaths(embeddedSaved, { isWindows });
          if (formatted) {
            return { kind: "text", text: `${text} ${formatted}`, paths: embeddedSaved };
          }
        }
      }
      return { kind: "text", text };
    }

    // 5) 无文件、无纯文本：图片 / 内嵌 data:image/* / 虚拟光栅图片兜底
    if (imageStrategy === "save-path") {
      if (isLocal) {
        const savedPath = await saveClipboardImageTemp(api);
        if (savedPath) {
          return {
            kind: "image-path",
            path: savedPath,
            text: quoteTerminalPath(savedPath, { isWindows }),
          };
        }
        const embeddedSaved = html ? await saveEmbeddedDataImages(html, api) : [];
        if (embeddedSaved.length) {
          return {
            kind: "files",
            paths: embeddedSaved,
            text: formatTerminalPaths(embeddedSaved, { isWindows }),
          };
        }
        if (snapFiles.length) {
          const fallbackSaved = await extractOrSaveDataTransferFiles(snapFiles, api, {
            isWindows,
            skipRasterImages: false,
          });
          if (fallbackSaved.length) {
            return {
              kind: "files",
              paths: fallbackSaved,
              text: formatTerminalPaths(fallbackSaved, { isWindows }),
            };
          }
        }
      }
      return { kind: "empty" };
    }

    if (allowCtrlVFallback) {
      if (forceCtrlVFallback || (await hasClipboardImage(api))) {
        return { kind: "ctrl-v" };
      }
    }

    if (isLocal) {
      const embeddedSaved = html ? await saveEmbeddedDataImages(html, api) : [];
      if (embeddedSaved.length) {
        return {
          kind: "files",
          paths: embeddedSaved,
          text: formatTerminalPaths(embeddedSaved, { isWindows }),
        };
      }
      if (snapFiles.length) {
        const fallbackSaved = await extractOrSaveDataTransferFiles(snapFiles, api, {
          isWindows,
          skipRasterImages: false,
        });
        if (fallbackSaved.length) {
          return {
            kind: "files",
            paths: fallbackSaved,
            text: formatTerminalPaths(fallbackSaved, { isWindows }),
          };
        }
      }
    }
    return { kind: "empty" };
  }

  return {
    quoteTerminalPath,
    formatTerminalPaths,
    collectDataTransferFiles,
    extractDataTransferFilePaths,
    extractOrSaveDataTransferFiles,
    snapshotClipboardData,
    hasDataTransferImage,
    readClipboardFiles,
    readClipboardHtml,
    hasClipboardImage,
    saveClipboardImageTemp,
    extractEmbeddedDataImages,
    saveEmbeddedDataImages,
    isPureImageHtmlAndText,
    isClipboardTextRedundantForPaths,
    resolveTerminalPastePayload,
  };
});
