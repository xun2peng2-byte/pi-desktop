"use strict";

// 终端剪贴板与拖放路径共享逻辑（UMD，供终端工作区、快捷终端面板、SSH 终端、Warp 编辑器与 Node 单测共用）
((root, factory) => {
  const api = factory();
  if (typeof module === "object" && module && module.exports) module.exports = api;
  if (root) root.TerminalClipboard = api;
})(typeof globalThis !== "undefined" ? globalThis : window, () => {
  const SAFE_POSIX_PATH = /^[A-Za-z0-9_./:@%+=,-]+$/;
  const SAFE_WIN_PATH = /^[A-Za-z0-9_./:\\@%+=,-]+$/;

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

  /** 从 DataTransfer（drag/drop 或 paste 的 clipboardData）同步提取本地文件路径列表。 */
  function extractDataTransferFilePaths(dataTransfer, api) {
    if (!dataTransfer || !dataTransfer.files || !dataTransfer.files.length) return [];
    const out = [];
    const seen = new Set();
    for (const file of [...dataTransfer.files]) {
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
      if (resolved && !seen.has(resolved)) {
        seen.add(resolved);
        out.push(resolved);
      }
    }
    return out;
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

  /**
   * 统一解析终端粘贴载荷：
   * 1. 本地终端优先检查系统剪贴板文件（如 macOS 访达 / Windows 资源管理器复制的图片或文件），
   *    避免 macOS 访达复制文件时 clipboard.readText() 只返回不含目录的纯文件名。
   * 2. 再读取剪贴板纯文本。
   * 3. 剪贴板无文件、无纯文本时：
   *    - imageStrategy === "ctrl-v"（交互终端 / xterm / TUI）：检测到剪贴板图片（或 forceCtrlVFallback）时
   *      透传原始 Ctrl+V (\x16)，兼容 macOS / Windows 下 claude / agy / codex 原生图片粘贴；
   *    - imageStrategy === "save-path"（Warp 底部输入编辑器等非 PTY 输入框）：将剪贴板图片写入临时 PNG
   *      并粘贴转义后的完整文件路径。
   */
  async function resolveTerminalPastePayload({
    api,
    readText,
    isLocal = true,
    isWindows = false,
    imageStrategy = "ctrl-v",
    allowCtrlVFallback = true,
    forceCtrlVFallback = false,
  } = {}) {
    if (isLocal) {
      const files = await readClipboardFiles(api);
      if (files.length) {
        const text = formatTerminalPaths(files, { isWindows });
        if (text) return { kind: "files", text, paths: files };
      }
    }

    const text = typeof readText === "function" ? String((await readText()) || "") : "";
    if (text) return { kind: "text", text };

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
      }
      return { kind: "empty" };
    }

    if (allowCtrlVFallback) {
      if (forceCtrlVFallback || (await hasClipboardImage(api))) {
        return { kind: "ctrl-v" };
      }
    }
    return { kind: "empty" };
  }

  return {
    quoteTerminalPath,
    formatTerminalPaths,
    extractDataTransferFilePaths,
    hasDataTransferImage,
    readClipboardFiles,
    hasClipboardImage,
    saveClipboardImageTemp,
    resolveTerminalPastePayload,
  };
});
