"use strict";

function registerFileIpc(deps) {
  const { ipcMain, shell, path, resolveChatFile, clipboard, fs, dialog, BrowserWindow, getWindow, getCurrentCwd } = deps;

  ipcMain.handle("shell:openExternal", (_e, url) => {
    if (typeof url === "string" && /^https?:\/\//i.test(url)) shell.openExternal(url);
  });
  
  ipcMain.handle("shell:showItem", (_e, p) => {
    // 渲染层可能拼接 root/相对路径（混用斜杠），先归一化再交给系统
    if (typeof p === "string") shell.showItemInFolder(path.normalize(p));
  });
  
  // ---------------------------------------------------------------------------
  // 聊天文件引用（Codex 风格文件 chip）：解析相对会话目录的路径并打开/校验
  // ---------------------------------------------------------------------------
  
  /** Open only a path that resolves to one exact, existing filesystem entry. */
  ipcMain.handle("files:openPath", async (_e, payload) => {
    try {
      const info = resolveChatFile(
        payload && payload.path,
        payload && payload.cwd,
        payload && payload.context
      );
      if (!info.exists) {
        return {
          ok: false,
          exists: false,
          resolved: info.resolved,
          ambiguous: !!info.ambiguous,
        };
      }
      const err = await shell.openPath(info.resolved);
      return err
        ? { ok: false, error: err, resolved: info.resolved }
        : { ok: true, resolved: info.resolved, isDir: info.isDir };
    } catch (err) {
      return { ok: false, error: String(err && err.message ? err.message : err) };
    }
  });
  
  /** Resolve each candidate independently so identical names in different messages cannot collide. */
  ipcMain.handle("files:resolvePaths", (_e, payload) => {
    const list = (payload && payload.paths) || [];
    const cwd = payload && payload.cwd;
    return list.map((reference) => {
      const input = typeof reference === "string" ? reference : reference && reference.path;
      const context = typeof reference === "object" && reference ? reference.context : "";
      return { input, ...resolveChatFile(input, cwd, context) };
    });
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
  
  ipcMain.handle("clipboard:readFiles", () => readClipboardFiles());
  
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
  
  ipcMain.handle("files:readBase64", async (_e, filePath) => {
    try {
      if (typeof filePath !== "string" || !filePath) return { ok: false, error: "无效路径" };
      const stat = await fs.promises.stat(filePath);
      if (!stat.isFile()) return { ok: false, error: "不是文件" };
      if (stat.size > MAX_FILE_READ) return { ok: false, error: "文件过大（>30MB）", size: stat.size };
      const data = await fs.promises.readFile(filePath);
      return { ok: true, data: data.toString("base64"), size: stat.size };
    } catch (err) {
      return { ok: false, error: String(err && err.message ? err.message : err) };
    }
  });
  
  ipcMain.handle("files:stat", async (_e, filePath) => {
    try {
      if (typeof filePath !== "string" || !filePath) return null;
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
    return result.filePaths;
  });
}

module.exports = { registerFileIpc };
