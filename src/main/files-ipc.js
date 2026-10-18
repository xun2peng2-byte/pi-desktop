"use strict";

const { createWorkspaceEntrySearch } = require("./workspace-files");
const { webUrl } = require("./ipc-security");
const { registerFilePreviewIpc } = require("./file-preview");

function registerFileIpc(deps) {
  const {
    ipcMain, shell, path, resolveChatFile, clipboard, fs, dialog, BrowserWindow,
    getWindow, getCurrentCwd, fileAccess, spawn, platform = process.platform,
    openDefaultPath = (target) => shell.openPath(target), mapAgentPath = (value) => value,
    git, searchWorkspaceEntries = createWorkspaceEntrySearch({ fs, path, git }), filePreview,
  } = deps;

  const canonicalPath = (value) => {
    const resolved = path.resolve(String(value || ""));
    return platform === "win32" ? resolved.toLowerCase() : resolved;
  };

  ipcMain.handle("shell:openExternal", (_e, url) => {
    // Only web pages leave the app; file:, javascript: and custom schemes are rejected.
    const external = webUrl(url);
    return external ? shell.openExternal(external) : undefined;
  });
  
  ipcMain.handle("shell:showItem", (_e, p) => {
    // 渲染层可能拼接 root/相对路径（混用斜杠），先归一化再交给系统
    if (typeof p === "string") shell.showItemInFolder(path.normalize(p));
  });
  
  // ---------------------------------------------------------------------------
  // 聊天文件引用（Codex 风格文件 chip）：解析相对会话目录的路径并打开/校验
  // ---------------------------------------------------------------------------

  function resolveExistingFile(payload) {
    const info = resolveChatFile(
      mapAgentPath(payload && payload.path),
      mapAgentPath(payload && payload.cwd),
      payload && payload.context
    );
    if (info.exists) return { info };
    return {
      result: {
        ok: false,
        exists: false,
        resolved: info.resolved,
        ambiguous: !!info.ambiguous,
      },
    };
  }

  function launchDetached(command, args, options = {}) {
    return new Promise((resolve, reject) => {
      let child;
      try {
        child = spawn(command, args, { detached: true, stdio: "ignore", ...options });
      } catch (error) {
        reject(error);
        return;
      }
      child.once("error", reject);
      child.once("spawn", () => {
        child.unref();
        resolve();
      });
    });
  }

  async function chooseApplication(event, target) {
    if (platform === "win32") {
      await launchDetached("rundll32.exe", ["shell32.dll,OpenAs_RunDLL", target], { windowsHide: false });
      return true;
    }
    const parent = BrowserWindow.fromWebContents(event.sender) || getWindow();
    const result = await dialog.showOpenDialog(parent, {
      title: "选择打开方式",
      defaultPath: platform === "darwin" ? "/Applications" : "/usr/bin",
      properties: ["openFile"],
    });
    if (result.canceled || !result.filePaths[0]) return false;
    if (platform === "darwin") await launchDetached("/usr/bin/open", ["-a", result.filePaths[0], target]);
    else await launchDetached(result.filePaths[0], [target]);
    return true;
  }
  
  /** Open only a path that resolves to one exact, existing filesystem entry. */
  ipcMain.handle("files:openPath", async (_e, payload) => {
    try {
      const { info, result } = resolveExistingFile(payload);
      if (result) return result;
      const err = await openDefaultPath(info.resolved);
      if (!err) return { ok: true, resolved: info.resolved, isDir: info.isDir };
      if (info.isDir) return { ok: false, error: err, resolved: info.resolved };
      // 系统里没有能打开该类型的应用（如 macOS 上的 .apk）时退回到在文件管理器中定位文件
      shell.showItemInFolder(info.resolved);
      return { ok: true, revealed: true, resolved: info.resolved, isDir: false };
    } catch (err) {
      return { ok: false, error: String(err && err.message ? err.message : err) };
    }
  });

  if (filePreview) registerFilePreviewIpc({ ipcMain, service: filePreview, resolveTarget: resolveExistingFile });

  ipcMain.handle("files:revealPath", (_e, payload) => {
    try {
      const { info, result } = resolveExistingFile(payload);
      if (result) return result;
      shell.showItemInFolder(info.resolved);
      return { ok: true, resolved: info.resolved, isDir: info.isDir };
    } catch (error) {
      return { ok: false, error: String(error && error.message ? error.message : error) };
    }
  });

  ipcMain.handle("files:copyPath", (_e, payload) => {
    try {
      const { info, result } = resolveExistingFile(payload);
      if (result) return result;
      clipboard.writeText(info.resolved);
      return { ok: true, resolved: info.resolved, isDir: info.isDir };
    } catch (error) {
      return { ok: false, error: String(error && error.message ? error.message : error) };
    }
  });

  /** DROPFILES 头部（写侧对应 readClipboardFiles 的 CF_HDROP）：pFiles 偏移 0、fWide 偏移 16 */
  function hdropBuffer(files) {
    const header = Buffer.alloc(20);
    header.writeUInt32LE(header.length, 0);
    header.writeUInt32LE(1, 16);
    const names = files.map((file) => Buffer.from(`${file}\0`, "utf16le"));
    return Buffer.concat([header, ...names, Buffer.from([0, 0])]);
  }

  /** macOS 文件剪贴板格式 NSFilenamesPboardType：属性列表数组，兼容 & < > 等路径字符 */
  function fileNamesPlist(files) {
    const entries = files
      .map((file) => `<string>${file.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")}</string>`)
      .join("");
    return Buffer.from(
      `<?xml version="1.0" encoding="UTF-8"?>\n` +
      `<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n` +
      `<plist version="1.0"><array>${entries}</array></plist>`,
      "utf8"
    );
  }

  /** 把文件本体写入系统剪贴板，使其能在访达/资源管理器中直接粘贴 */
  function writeFilesToClipboard(target) {
    if (platform === "darwin") clipboard.writeBuffer("NSFilenamesPboardType", fileNamesPlist([target]));
    else if (platform === "win32") clipboard.writeBuffer("CF_HDROP", hdropBuffer([target]));
    else clipboard.writeBuffer("text/uri-list", Buffer.from(`file://${encodeURI(target)}\r\n`, "utf8"));
  }

  ipcMain.handle("files:copyFile", (_e, payload) => {
    try {
      const { info, result } = resolveExistingFile(payload);
      if (result) return result;
      writeFilesToClipboard(info.resolved);
      return { ok: true, resolved: info.resolved, isDir: info.isDir };
    } catch (error) {
      return { ok: false, error: String(error && error.message ? error.message : error) };
    }
  });

  ipcMain.handle("files:openWith", async (event, payload) => {
    try {
      const { info, result } = resolveExistingFile(payload);
      if (result) return result;
      if (info.isDir) return { ok: false, error: "文件夹不支持选择打开方式" };
      const opened = await chooseApplication(event, info.resolved);
      return opened ? { ok: true, resolved: info.resolved } : { ok: false, cancelled: true };
    } catch (error) {
      return { ok: false, error: String(error && error.message ? error.message : error) };
    }
  });
  
  /** Resolve each candidate independently so identical names in different messages cannot collide. */
  ipcMain.handle("files:resolvePaths", (_e, payload) => {
    const list = (payload && payload.paths) || [];
    const cwd = payload && payload.cwd;
    return list.map((reference) => {
      const input = typeof reference === "string" ? reference : reference && reference.path;
      const context = typeof reference === "object" && reference ? reference.context : "";
      return { input, ...resolveChatFile(mapAgentPath(input), mapAgentPath(cwd), context) };
    });
  });

  ipcMain.handle("files:searchWorkspace", async (_event, payload) => {
    try {
      const cwd = String((payload && payload.cwd) || "");
      if (!cwd || canonicalPath(cwd) !== canonicalPath(getCurrentCwd())) {
        return { ok: false, error: "工作区已切换，请重新输入 @ 引用" };
      }
      return {
        ok: true,
        entries: await searchWorkspaceEntries(
          cwd,
          String((payload && payload.query) || "").slice(0, 200),
          String((payload && payload.kind) || ""),
        ),
      };
    } catch (error) {
      return { ok: false, error: String(error && error.message ? error.message : error), entries: [] };
    }
  });
  
  // ---------------------------------------------------------------------------
  // 附件：剪贴板文件 / 文件读取 / 文件选择
  // ---------------------------------------------------------------------------
  
  /** 解析 Windows CF_HDROP 剪贴板格式（资源管理器 Ctrl+C 复制的文件）
   *  DROPFILES 结构：DWORD pFiles(0) + POINT pt(4,8字节) + BOOL fNC(12) + BOOL fWide(16)
   *  pFiles 偏移处为 null 分隔的文件名列表（fWide 时 UTF-16LE），以双 null 结尾 */
  function parseHDrop(buf) {
    try {
      if (!buf || buf.length < 21) return [];
      const pFiles = buf.readUInt32LE(0);
      const fWide = buf.readUInt32LE(16) !== 0;
      const files = [];
      if (fWide) {
        let pos = pFiles;
        while (pos + 1 < buf.length) {
          let end = pos;
          while (end + 1 < buf.length && buf.readUInt16LE(end) !== 0) end += 2;
          if (end >= buf.length - 1) break;
          const name = buf.toString("utf16le", pos, end);
          if (!name) break;
          files.push(name);
          pos = end + 2;
        }
      } else {
        let pos = pFiles;
        while (pos < buf.length) {
          let end = pos;
          while (end < buf.length && buf[end] !== 0) end++;
          if (end >= buf.length) break;
          const name = buf.toString("utf8", pos, end);
          if (!name) break;
          files.push(name);
          pos = end + 1;
        }
      }
      return files;
    } catch {
      return [];
    }
  }
  
  /** 从系统剪贴板读取文件路径列表（资源管理器/访达中复制的文件） */
  function readClipboardFiles() {
    try {
      const formats = clipboard.availableFormats();
      if (process.platform === "win32") {
        if (formats.includes("CF_HDROP")) {
          return parseHDrop(clipboard.readBuffer("CF_HDROP")).filter((f) => fs.existsSync(f));
        }
      } else if (process.platform === "darwin") {
        if (formats.includes("NSFilenamesPboardType")) {
          const raw = clipboard.read("NSFilenamesPboardType");
          const files = [];
          const re = /<string>([^<]+)<\/string>/g;
          let m;
          while ((m = re.exec(raw))) files.push(m[1]);
          return files.filter((f) => fs.existsSync(f));
        }
      } else {
        // Linux: text/uri-list
        for (const fmt of ["text/uri-list", "x-special/gnome-copied-files"]) {
          if (!formats.includes(fmt)) continue;
          const raw = clipboard.read(fmt) || "";
          return raw
            .split("\n")
            .map((l) => l.trim())
            .filter((l) => l.startsWith("file://"))
            .map((l) => decodeURIComponent(l.replace(/^file:\/\//, "/")))
            .filter((f) => fs.existsSync(f));
        }
      }
    } catch {
      // ignore
    }
    return [];
  }
  
  ipcMain.handle("clipboard:readFiles", (event) => {
    const files = readClipboardFiles();
    files.forEach((file) => fileAccess.authorize(event, file));
    return files;
  });
  
  ipcMain.handle("clipboard:readImage", () => {
    try {
      const img = clipboard.readImage();
      if (img && !img.isEmpty()) return img.toDataURL();
    } catch {
      // ignore
    }
    return null;
  });
  
  const MAX_FILE_READ = 30 * 1024 * 1024; // 30MB 原始文件上限
  
  ipcMain.handle("files:readBase64", async (event, filePath) => {
    try {
      fileAccess.assertAuthorized(event, filePath);
      const stat = await fs.promises.stat(filePath);
      if (!stat.isFile()) return { ok: false, error: "不是文件" };
      if (stat.size > MAX_FILE_READ) return { ok: false, error: "文件过大（>30MB）", size: stat.size };
      const data = await fs.promises.readFile(filePath);
      return { ok: true, data: data.toString("base64"), size: stat.size };
    } catch (err) {
      return { ok: false, error: String(err && err.message ? err.message : err) };
    }
  });
  
  ipcMain.handle("files:stat", async (event, filePath) => {
    try {
      fileAccess.assertAuthorized(event, filePath);
      const stat = await fs.promises.stat(filePath);
      if (!stat.isFile()) return null;
      return { size: stat.size, name: path.basename(filePath) };
    } catch {
      return null;
    }
  });
  
  ipcMain.handle("files:pick", async (e) => {
    const parent = BrowserWindow.fromWebContents(e.sender) || getWindow();
    const result = await dialog.showOpenDialog(parent, {
      title: "添加附件",
      defaultPath: getCurrentCwd() || undefined,
      properties: ["openFile", "multiSelections"],
    });
    if (result.canceled) return [];
    result.filePaths.forEach((file) => fileAccess.authorize(e, file));
    return result.filePaths;
  });
}

module.exports = { registerFileIpc };
