"use strict";

const crypto = require("node:crypto");
const os = require("node:os");
const { fileURLToPath } = require("node:url");
const { createWorkspaceEntrySearch } = require("./workspace-files");
const { webUrl } = require("./ipc-security");
const { registerFilePreviewIpc } = require("./file-preview");
const { registerWincIpc } = require("./winc-ipc");
const { describeDefaultOpener } = require("./default-opener");
const { errorText } = require("./error-text");

function registerFileIpc(deps) {
  const {
    ipcMain, shell, path, resolveChatFile, clipboard, fs, dialog, BrowserWindow,
    getWindow, getCurrentCwd, getProjects = () => [], fileAccess, spawn, platform = process.platform,
    openDefaultPath = (target) => shell.openPath(target),
    getDefaultOpenerInfo = (target) => describeDefaultOpener(target, { platform, fs, path }),
    mapAgentPath = (value) => value,
    git, searchWorkspaceEntries = createWorkspaceEntrySearch({ fs, path, git }), filePreview,
    getWincCommand = null, chooseWincCommand = null, launchProjectOpener = null,
    readWindowsClipboardFiles: customReadWindowsClipboardFiles,
    writeWindowsClipboardFiles: customWriteWindowsClipboardFiles,
    readMacClipboardFiles: customReadMacClipboardFiles,
  } = deps;

  const canonicalPath = (value) => {
    const resolved = path.resolve(String(value || ""));
    return platform === "win32" ? resolved.toLowerCase() : resolved;
  };

  const isInsideDir = (candidate, dir) => {
    const normTarget = canonicalPath(candidate);
    const normDir = canonicalPath(dir);
    return normTarget === normDir || normTarget.startsWith(normDir.endsWith(path.sep) ? normDir : normDir + path.sep);
  };

  const isAuthorizedWorkspaceRoot = (dir) => {
    if (typeof dir !== "string" || !dir.trim()) return false;
    const target = canonicalPath(dir);
    const current = typeof getCurrentCwd === "function" ? getCurrentCwd() : "";
    const projects = typeof getProjects === "function" ? (getProjects() || []) : [];
    const allowed = [current, ...projects].filter((item) => typeof item === "string" && item.trim());
    return allowed.some((rootDir) => canonicalPath(rootDir) === target);
  };

  async function resolveAuthorizedRoot(rawRoot) {
    if (!isAuthorizedWorkspaceRoot(rawRoot)) {
      return { error: "仅允许操作当前工作区或已添加项目目录内的文件" };
    }
    const root = path.resolve(String(rawRoot));
    let stat;
    try {
      stat = await fs.promises.stat(root);
    } catch {
      return { error: "工作区目录不存在" };
    }
    if (!stat.isDirectory()) return { error: "工作区路径不是目录" };
    let realRoot = root;
    if (typeof fs.promises.realpath === "function") {
      try {
        realRoot = await fs.promises.realpath(root);
      } catch {
        realRoot = root;
      }
    }
    return { root, realRoot };
  }

  async function assertRealAncestorInside(targetPath, realRoot) {
    if (typeof fs.promises.realpath !== "function") return true;
    let cursor = path.dirname(targetPath);
    while (true) {
      try {
        const realAncestor = await fs.promises.realpath(cursor);
        return isInsideDir(realAncestor, realRoot);
      } catch (error) {
        if (!error || (error.code !== "ENOENT" && error.code !== "ENOTDIR")) return false;
        const parent = path.dirname(cursor);
        if (parent === cursor) return false;
        cursor = parent;
      }
    }
  }

  function validateRelativeEntryName(rawName, { allowNested = true } = {}) {
    const trimmed = String(rawName || "").trim();
    if (!trimmed) return { error: "名称不能为空" };
    if (/[\x00-\x1f\x7f]/.test(trimmed)) return { error: "名称包含非法控制字符" };
    if (path.isAbsolute(trimmed) || /^[A-Za-z]:/.test(trimmed)) return { error: "请输入相对名称而非绝对路径" };
    const normalized = trimmed.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
    if (!normalized) return { error: "名称不能为空" };
    const segments = normalized.split("/");
    if (!allowNested && segments.length > 1) return { error: "名称不能包含路径分隔符" };
    for (const seg of segments) {
      if (!seg || seg === "." || seg === "..") return { error: "名称不能包含 . 或 .." };
      if (/[<>:"|?*]/.test(seg)) return { error: "名称包含不支持的特殊字符" };
    }
    return { relative: segments.join(path.sep) };
  }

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

  async function resolveExistingFile(payload) {
    const info = await resolveChatFile(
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
      const { info, result } = await resolveExistingFile(payload);
      if (result) return result;
      const err = await openDefaultPath(info.resolved, { line: info.line, isDir: info.isDir });
      if (!err) return { ok: true, resolved: info.resolved, isDir: info.isDir };
      if (info.isDir) return { ok: false, error: err, resolved: info.resolved };
      // 系统里没有能打开该类型的应用（如 macOS 上的 .apk）时退回到在文件管理器中定位文件
      shell.showItemInFolder(info.resolved);
      return { ok: true, revealed: true, resolved: info.resolved, isDir: false };
    } catch (err) {
      return { ok: false, error: errorText(err) };
    }
  });

  ipcMain.handle("files:defaultOpener", async (_e, payload) => {
    try {
      const { info, result } = await resolveExistingFile(payload);
      if (result) return result;
      const opener = await getDefaultOpenerInfo(info.resolved);
      return {
        ok: true,
        resolved: info.resolved,
        isDir: info.isDir,
        mode: opener.mode || "system",
        appName: opener.appName || "",
        source: opener.source || "system",
        forcedSystem: !!opener.forcedSystem,
        available: opener.available !== false,
      };
    } catch (error) {
      return { ok: false, error: errorText(error) };
    }
  });

  if (filePreview) registerFilePreviewIpc({ ipcMain, service: filePreview, resolveTarget: resolveExistingFile });
  if (typeof getWincCommand === "function" && typeof launchProjectOpener === "function") {
    registerWincIpc({
      ipcMain,
      fs,
      path,
      resolveTarget: resolveExistingFile,
      filePreview,
      git,
      getWincCommand,
      chooseWincCommand,
      launchProjectOpener,
      platform,
    });
  }

  ipcMain.handle("files:revealPath", async (_e, payload) => {
    try {
      const { info, result } = await resolveExistingFile(payload);
      if (result) return result;
      shell.showItemInFolder(info.resolved);
      return { ok: true, resolved: info.resolved, isDir: info.isDir };
    } catch (error) {
      return { ok: false, error: errorText(error) };
    }
  });

  ipcMain.handle("files:copyPath", async (_e, payload) => {
    try {
      const { info, result } = await resolveExistingFile(payload);
      if (result) return result;
      clipboard.writeText(info.resolved);
      return { ok: true, resolved: info.resolved, isDir: info.isDir };
    } catch (error) {
      return { ok: false, error: errorText(error) };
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

  function runWindowsPowerShell(script, { env, timeoutMs = 4000 } = {}) {
    if (typeof spawn !== "function") return Promise.resolve({ ok: false, stdout: "" });
    return new Promise((resolve) => {
      let child;
      let settled = false;
      const chunks = [];
      const finish = (ok) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ ok, stdout: Buffer.concat(chunks).toString("utf8") });
      };
      const timer = setTimeout(() => {
        try {
          if (child && !child.killed) child.kill();
        } catch {
          // ignore
        }
        finish(false);
      }, timeoutMs);
      try {
        child = spawn(
          "powershell.exe",
          ["-NoProfile", "-NonInteractive", "-Sta", "-Command", script],
          {
            windowsHide: true,
            stdio: ["ignore", "pipe", "ignore"],
            env: env ? { ...process.env, ...env } : process.env,
          }
        );
      } catch {
        finish(false);
        return;
      }
      if (child.stdout) child.stdout.on("data", (chunk) => chunks.push(chunk));
      child.once("error", () => finish(false));
      child.once("close", (code) => finish(code === 0));
    });
  }

  async function defaultReadWindowsClipboardFiles() {
    const script = [
      "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8;",
      "Add-Type -AssemblyName System.Windows.Forms;",
      "$items = New-Object System.Collections.Generic.List[string];",
      "$drop = [System.Windows.Forms.Clipboard]::GetFileDropList();",
      "if ($drop -and $drop.Count -gt 0) { foreach ($p in $drop) { if ($p) { $items.Add([string]$p) } } }",
      "elseif ([System.Windows.Forms.Clipboard]::ContainsData('FileNameW')) {",
      "  $raw = [System.Windows.Forms.Clipboard]::GetData('FileNameW');",
      "  foreach ($p in @($raw)) { if ($p) { $items.Add([string]$p) } }",
      "}",
      "if ($items.Count -gt 0) { ConvertTo-Json -InputObject @($items) -Compress } else { '[]' }",
    ].join(" ");
    const res = await runWindowsPowerShell(script);
    if (!res.ok || !res.stdout) return [];
    try {
      const parsed = JSON.parse(res.stdout.trim());
      if (Array.isArray(parsed)) return parsed.filter((item) => typeof item === "string" && item.trim());
      if (typeof parsed === "string" && parsed.trim()) return [parsed];
    } catch {
      // ignore
    }
    return [];
  }

  async function defaultWriteWindowsClipboardFiles(files) {
    const script = [
      "Add-Type -AssemblyName System.Windows.Forms;",
      "$list = ConvertFrom-Json $env:PI_CLIPBOARD_FILES_JSON;",
      "$col = New-Object System.Collections.Specialized.StringCollection;",
      "foreach ($p in @($list)) { if ($p) { [void]$col.Add([string]$p) } }",
      "if ($col.Count -gt 0) { [System.Windows.Forms.Clipboard]::SetFileDropList($col) }",
    ].join(" ");
    const res = await runWindowsPowerShell(script, {
      env: { PI_CLIPBOARD_FILES_JSON: JSON.stringify(files) },
    });
    return res.ok;
  }

  function runMacOsaScript(script, { timeoutMs = 4000 } = {}) {
    if (typeof spawn !== "function") return Promise.resolve({ ok: false, stdout: "" });
    return new Promise((resolve) => {
      let child;
      let settled = false;
      const chunks = [];
      const finish = (ok) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ ok, stdout: Buffer.concat(chunks).toString("utf8") });
      };
      const timer = setTimeout(() => {
        try {
          if (child && !child.killed) child.kill();
        } catch {
          // ignore
        }
        finish(false);
      }, timeoutMs);
      try {
        child = spawn(
          "osascript",
          ["-l", "JavaScript", "-e", script],
          {
            stdio: ["ignore", "pipe", "ignore"],
          }
        );
      } catch {
        finish(false);
        return;
      }
      if (child.stdout) child.stdout.on("data", (chunk) => chunks.push(chunk));
      child.once("error", () => finish(false));
      child.once("close", (code) => finish(code === 0));
    });
  }

  async function defaultReadMacClipboardFiles() {
    const script = [
      'ObjC.import("AppKit");',
      'ObjC.import("Foundation");',
      "const pb = $.NSPasteboard.generalPasteboard;",
      "const out = [];",
      "const pushPath = (val) => {",
      "  if (!val) return;",
      "  const s = ObjC.unwrap(val);",
      '  if (typeof s === "string" && s.trim()) out.push(s.trim());',
      "};",
      "try {",
      "  const classes = $.NSArray.arrayWithObject($.NSURL);",
      '  const opts = $.NSDictionary.dictionaryWithObjectForKey($.NSNumber.numberWithBool(true), $("NSPasteboardURLReadingFileURLsOnlyKey"));',
      "  const urls = pb.readObjectsForClassesOptions(classes, opts);",
      "  if (urls && urls.count) {",
      "    for (let i = 0; i < urls.count; i++) {",
      "      const u = urls.objectAtIndex(i);",
      "      const fp = u.filePathURL ? u.filePathURL : u;",
      "      pushPath(fp.path);",
      "    }",
      "  }",
      "} catch (e) {}",
      "if (!out.length) {",
      "  try {",
      '    const plist = pb.propertyListForType($("NSFilenamesPboardType"));',
      "    if (plist && plist.count) {",
      "      for (let i = 0; i < plist.count; i++) pushPath(plist.objectAtIndex(i));",
      "    }",
      "  } catch (e) {}",
      "}",
      "if (!out.length) {",
      "  try {",
      '    const raw = pb.stringForType($("public.file-url"));',
      "    if (raw) {",
      "      const u = $.NSURL.URLWithString(raw);",
      "      const fp = u && u.filePathURL ? u.filePathURL : u;",
      "      if (fp) pushPath(fp.path);",
      "    }",
      "  } catch (e) {}",
      "}",
      "JSON.stringify(out);",
    ].join(" ");
    const res = await runMacOsaScript(script);
    if (!res.ok || !res.stdout) return [];
    try {
      const parsed = JSON.parse(res.stdout.trim());
      if (Array.isArray(parsed)) return parsed.filter((item) => typeof item === "string" && item.trim());
      if (typeof parsed === "string" && parsed.trim()) return [parsed];
    } catch {
      // ignore
    }
    return [];
  }

  const readWindowsClipboardFiles = customReadWindowsClipboardFiles || defaultReadWindowsClipboardFiles;
  const writeWindowsClipboardFiles = customWriteWindowsClipboardFiles || defaultWriteWindowsClipboardFiles;
  const readMacClipboardFiles = customReadMacClipboardFiles || defaultReadMacClipboardFiles;

  /** 把文件本体写入系统剪贴板，使其能在访达/资源管理器中直接粘贴 */
  async function writeFilesToClipboard(target) {
    if (platform === "darwin") {
      clipboard.writeBuffer("NSFilenamesPboardType", fileNamesPlist([target]));
      return;
    }
    if (platform === "win32") {
      const wrote = await writeWindowsClipboardFiles([target]);
      if (!wrote && typeof clipboard.writeBuffer === "function") {
        clipboard.writeBuffer("CF_HDROP", hdropBuffer([target]));
      }
      return;
    }
    clipboard.writeBuffer("text/uri-list", Buffer.from(`file://${encodeURI(target)}\r\n`, "utf8"));
  }

  ipcMain.handle("files:copyFile", async (_e, payload) => {
    try {
      const { info, result } = await resolveExistingFile(payload);
      if (result) return result;
      await writeFilesToClipboard(info.resolved);
      return { ok: true, resolved: info.resolved, isDir: info.isDir };
    } catch (error) {
      return { ok: false, error: errorText(error) };
    }
  });

  ipcMain.handle("files:openWith", async (event, payload) => {
    try {
      const { info, result } = await resolveExistingFile(payload);
      if (result) return result;
      if (info.isDir) return { ok: false, error: "文件夹不支持选择打开方式" };
      const opened = await chooseApplication(event, info.resolved);
      return opened ? { ok: true, resolved: info.resolved } : { ok: false, cancelled: true };
    } catch (error) {
      return { ok: false, error: errorText(error) };
    }
  });
  
  /** Resolve each candidate independently so identical names in different messages cannot collide. */
  ipcMain.handle("files:resolvePaths", (_e, payload) => {
    const list = (payload && payload.paths) || [];
    const cwd = payload && payload.cwd;
    return Promise.all(list.map(async (reference) => {
      const input = typeof reference === "string" ? reference : reference && reference.path;
      const context = typeof reference === "object" && reference ? reference.context : "";
      return { input, ...(await resolveChatFile(mapAgentPath(input), mapAgentPath(cwd), context)) };
    }));
  });

  require("./project-search").registerProjectSearch({ ipcMain, resolveAuthorizedRoot, git });
  ipcMain.handle("files:searchWorkspace", async (_event, payload) => {
    try {
      const cwd = String((payload && payload.cwd) || "");
      if (!cwd || !isAuthorizedWorkspaceRoot(cwd)) {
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
      return { ok: false, error: errorText(error), entries: [] };
    }
  });

  ipcMain.handle("files:createFile", async (_event, payload) => {
    try {
      const rootInfo = await resolveAuthorizedRoot(payload && payload.root);
      if (rootInfo.error) return { ok: false, error: rootInfo.error };
      const baseDir = payload && payload.dir ? path.resolve(String(payload.dir)) : rootInfo.root;
      if (!isInsideDir(baseDir, rootInfo.root)) return { ok: false, error: "目标目录超出工作区范围" };
      const nameCheck = validateRelativeEntryName(payload && payload.name, { allowNested: true });
      if (nameCheck.error) return { ok: false, error: nameCheck.error };
      const target = path.resolve(baseDir, nameCheck.relative);
      if (!isInsideDir(target, rootInfo.root) || canonicalPath(target) === canonicalPath(rootInfo.root)) {
        return { ok: false, error: "目标路径超出工作区范围" };
      }
      if (!await assertRealAncestorInside(target, rootInfo.realRoot)) {
        return { ok: false, error: "目标目录包含指向工作区外的符号链接" };
      }
      await fs.promises.mkdir(path.dirname(target), { recursive: true });
      const content = typeof (payload && payload.content) === "string" ? payload.content : "";
      try {
        await fs.promises.writeFile(target, content, { encoding: "utf8", flag: "wx" });
      } catch (error) {
        if (error && error.code === "EEXIST") return { ok: false, exists: true, error: "同名文件或目录已存在" };
        throw error;
      }
      return { ok: true, path: target, name: path.basename(target) };
    } catch (error) {
      return { ok: false, error: errorText(error) };
    }
  });

  ipcMain.handle("files:createDir", async (_event, payload) => {
    try {
      const rootInfo = await resolveAuthorizedRoot(payload && payload.root);
      if (rootInfo.error) return { ok: false, error: rootInfo.error };
      const baseDir = payload && payload.dir ? path.resolve(String(payload.dir)) : rootInfo.root;
      if (!isInsideDir(baseDir, rootInfo.root)) return { ok: false, error: "目标目录超出工作区范围" };
      const nameCheck = validateRelativeEntryName(payload && payload.name, { allowNested: true });
      if (nameCheck.error) return { ok: false, error: nameCheck.error };
      const target = path.resolve(baseDir, nameCheck.relative);
      if (!isInsideDir(target, rootInfo.root) || canonicalPath(target) === canonicalPath(rootInfo.root)) {
        return { ok: false, error: "目标路径超出工作区范围" };
      }
      if (!await assertRealAncestorInside(target, rootInfo.realRoot)) {
        return { ok: false, error: "目标目录包含指向工作区外的符号链接" };
      }
      try {
        await fs.promises.lstat(target);
        return { ok: false, exists: true, error: "同名文件或目录已存在" };
      } catch (error) {
        if (!error || error.code !== "ENOENT") throw error;
      }
      await fs.promises.mkdir(target, { recursive: true });
      return { ok: true, path: target, name: path.basename(target) };
    } catch (error) {
      return { ok: false, error: errorText(error) };
    }
  });

  ipcMain.handle("files:renamePath", async (_event, payload) => {
    try {
      const rootInfo = await resolveAuthorizedRoot(payload && payload.root);
      if (rootInfo.error) return { ok: false, error: rootInfo.error };
      const target = path.resolve(String((payload && payload.target) || ""));
      if (!isInsideDir(target, rootInfo.root) || canonicalPath(target) === canonicalPath(rootInfo.root)) {
        return { ok: false, error: "无法重命名工作区根目录或目录外路径" };
      }
      if (!await assertRealAncestorInside(target, rootInfo.realRoot)) {
        return { ok: false, error: "目标路径超出工作区范围" };
      }
      try {
        await fs.promises.lstat(target);
      } catch {
        return { ok: false, exists: false, error: "原文件或目录不存在" };
      }
      const nameCheck = validateRelativeEntryName(payload && payload.newName, { allowNested: false });
      if (nameCheck.error) return { ok: false, error: nameCheck.error };
      const nextPath = path.join(path.dirname(target), nameCheck.relative);
      if (!isInsideDir(nextPath, rootInfo.root)) return { ok: false, error: "目标路径超出工作区范围" };
      if (target === nextPath) {
        return { ok: true, oldPath: target, path: nextPath, name: path.basename(nextPath), unchanged: true };
      }
      if (canonicalPath(target) !== canonicalPath(nextPath)) {
        try {
          await fs.promises.lstat(nextPath);
          return { ok: false, exists: true, error: "目标名称已存在" };
        } catch (error) {
          if (!error || error.code !== "ENOENT") throw error;
        }
      }
      await fs.promises.rename(target, nextPath);
      return { ok: true, oldPath: target, path: nextPath, name: path.basename(nextPath) };
    } catch (error) {
      return { ok: false, error: errorText(error) };
    }
  });

  ipcMain.handle("files:deletePath", async (_event, payload) => {
    try {
      const rootInfo = await resolveAuthorizedRoot(payload && payload.root);
      if (rootInfo.error) return { ok: false, error: rootInfo.error };
      const target = path.resolve(String((payload && payload.target) || ""));
      if (!isInsideDir(target, rootInfo.root) || canonicalPath(target) === canonicalPath(rootInfo.root)) {
        return { ok: false, error: "无法删除工作区根目录或目录外路径" };
      }
      if (!await assertRealAncestorInside(target, rootInfo.realRoot)) {
        return { ok: false, error: "目标路径超出工作区范围" };
      }
      try {
        await fs.promises.lstat(target);
      } catch {
        return { ok: false, exists: false, error: "目标文件或目录不存在" };
      }
      if (typeof shell.trashItem === "function") {
        await shell.trashItem(target);
        return { ok: true, path: target, trashed: true };
      }
      await fs.promises.rm(target, { recursive: true, force: false });
      return { ok: true, path: target, trashed: false };
    } catch (error) {
      return { ok: false, error: errorText(error) };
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
  
  function decodeXmlEntities(text) {
    return String(text || "").replace(/&(?:#x([0-9a-fA-F]+)|#(\d+)|([a-zA-Z]+));/g, (match, hex, dec, named) => {
      if (hex) return String.fromCodePoint(parseInt(hex, 16));
      if (dec) return String.fromCodePoint(parseInt(dec, 10));
      if (named === "amp") return "&";
      if (named === "lt") return "<";
      if (named === "gt") return ">";
      if (named === "quot") return "\"";
      if (named === "apos") return "'";
      return match;
    });
  }

  function parseFileUriList(raw) {
    const out = [];
    for (const line of String(raw || "").split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#") || !trimmed.startsWith("file://")) continue;
      // macOS 的 file:///.file/id=... 是文件引用 ID 而非 POSIX 路径，跳过交给其他格式处理
      if (/^file:\/\/\/\.file\/id=/i.test(trimmed)) continue;
      try {
        const filePath = fileURLToPath(trimmed);
        if (filePath) out.push(filePath);
      } catch {
        // 忽略非法 URL
      }
    }
    return out;
  }

  function parseFileNameW(buf) {
    try {
      if (!buf || buf.length < 2) return [];
      let end = 0;
      while (end + 1 < buf.length && buf.readUInt16LE(end) !== 0) end += 2;
      const name = buf.toString("utf16le", 0, end).trim();
      return name ? [name] : [];
    } catch {
      return [];
    }
  }

  function dedupeExistingPaths(candidates) {
    const out = [];
    const seen = new Set();
    for (const raw of candidates || []) {
      const value = typeof raw === "string" ? raw.trim() : "";
      if (!value) continue;
      let exists = false;
      try {
        exists = fs.existsSync(value);
      } catch {
        exists = false;
      }
      if (!exists) continue;
      const key = canonicalPath(value);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(value);
    }
    return out;
  }

  function hasClipboardFormat(formats, name) {
    try {
      if (typeof clipboard.has === "function" && clipboard.has(name)) return true;
    } catch {
      // ignore
    }
    return Array.isArray(formats) && formats.includes(name);
  }

  function hasWindowsClipboardFileSignal(formats) {
    const candidates = [
      "CF_HDROP",
      "FileDrop",
      "FileNameW",
      "FileName",
      "Preferred DropEffect",
      "Shell IDList Array",
      "FileGroupDescriptorW",
      "text/uri-list",
    ];
    return candidates.some((name) => hasClipboardFormat(formats, name));
  }

  function hasMacClipboardFileSignal(formats, sawFileUrl) {
    if (sawFileUrl) return true;
    const candidates = [
      "NSFilenamesPboardType",
      "public.file-url",
      "text/uri-list",
      "CorePasteboardFlavorType 0x6675726C",
    ];
    return candidates.some((name) => hasClipboardFormat(formats, name));
  }

  /** 从系统剪贴板读取文件路径列表（资源管理器/访达中复制的文件与文件夹） */
  async function readClipboardFiles() {
    try {
      const formats = typeof clipboard.availableFormats === "function" ? clipboard.availableFormats() : [];
      if (platform === "win32") {
        if (hasClipboardFormat(formats, "CF_HDROP") && typeof clipboard.readBuffer === "function") {
          const existing = dedupeExistingPaths(parseHDrop(clipboard.readBuffer("CF_HDROP")));
          if (existing.length) return existing;
        }
        if (hasClipboardFormat(formats, "FileNameW") && typeof clipboard.readBuffer === "function") {
          const existing = dedupeExistingPaths(parseFileNameW(clipboard.readBuffer("FileNameW")));
          if (existing.length) return existing;
        }
        if (hasClipboardFormat(formats, "text/uri-list") && typeof clipboard.read === "function") {
          const existing = dedupeExistingPaths(parseFileUriList(clipboard.read("text/uri-list") || ""));
          if (existing.length) return existing;
        }
        // Electron 43+ 在 Windows 下会将 "CF_HDROP" 视作自定义格式名而非 Win32 标准 CF_HDROP(15)，
        // availableFormats() 仅暴露 text/uri-list 或 has("FileNameW")/has("Preferred DropEffect") 为真。
        // 检测到文件剪贴板信号时通过 Win32 STA 读取完整 FileDropList（支持多文件、文件夹与中文路径）。
        if (hasWindowsClipboardFileSignal(formats)) {
          const existing = dedupeExistingPaths(await readWindowsClipboardFiles());
          if (existing.length) return existing;
        }
      } else if (platform === "darwin") {
        // macOS Electron 的 availableFormats() 只返回 MIME 类型，不含 NSFilenamesPboardType / public.file-url
        let sawMacFileUrl = false;
        if (hasClipboardFormat(formats, "NSFilenamesPboardType") || typeof clipboard.has !== "function") {
          const raw = clipboard.read("NSFilenamesPboardType") || "";
          if (raw) {
            const files = [];
            const re = /<string>([^<]+)<\/string>/g;
            let m;
            while ((m = re.exec(raw))) files.push(decodeXmlEntities(m[1]));
            const existing = dedupeExistingPaths(files);
            if (existing.length) return existing;
          }
        }
        if (hasClipboardFormat(formats, "public.file-url") || typeof clipboard.has !== "function") {
          const rawUrl = clipboard.read("public.file-url") || "";
          if (rawUrl && /file:\/\//i.test(rawUrl)) sawMacFileUrl = true;
          const existing = dedupeExistingPaths(parseFileUriList(rawUrl));
          if (existing.length) return existing;
        }
        if (hasClipboardFormat(formats, "text/uri-list")) {
          const rawUri = clipboard.read("text/uri-list") || "";
          if (rawUri && /file:\/\//i.test(rawUri)) sawMacFileUrl = true;
          const existing = dedupeExistingPaths(parseFileUriList(rawUri));
          if (existing.length) return existing;
        }
        // macOS 部分应用只写入 file:///.file/id=... 引用 URL 或二进制 plist，
        // 检测到文件剪贴板信号且常规读取为空时，回退至 Cocoa NSPasteboard (JXA) 解析真实 POSIX 路径。
        if (hasMacClipboardFileSignal(formats, sawMacFileUrl)) {
          const existing = dedupeExistingPaths(await readMacClipboardFiles());
          if (existing.length) return existing;
        }
      } else {
        // Linux: text/uri-list / x-special/gnome-copied-files
        for (const fmt of ["text/uri-list", "x-special/gnome-copied-files"]) {
          if (!hasClipboardFormat(formats, fmt)) continue;
          const existing = dedupeExistingPaths(parseFileUriList(clipboard.read(fmt) || ""));
          if (existing.length) return existing;
        }
      }
    } catch {
      // ignore
    }
    return [];
  }

  let lastClipboardPruneAt = 0;
  let lastClipboardFilePruneAt = 0;
  const CLIPBOARD_PRUNE_INTERVAL_MS = 30 * 60 * 1000;
  const MAX_TEMP_FILE_WRITE = 50 * 1024 * 1024; // 50MB 临时剪贴板文件上限

  function sanitizeClipboardFileName(rawName) {
    const base = path.basename(String(rawName || "").trim())
      .replace(/[<>:"/\\|?*]/g, "_")
      .replace(/[\x00-\x1f\x7f]/g, "")
      .replace(/^\.+/, "")
      .replace(/[. ]+$/, "");
    if (!base) return `paste-${Date.now()}.bin`;
    if (base.length <= 180) return base;
    const ext = path.extname(base).slice(0, 24);
    const stem = base.slice(0, Math.max(1, 180 - ext.length));
    return `${stem}${ext}`;
  }

  async function pruneOldClipboardFiles(dir) {
    const now = Date.now();
    if (now - lastClipboardFilePruneAt < CLIPBOARD_PRUNE_INTERVAL_MS) return;
    lastClipboardFilePruneAt = now;
    try {
      const cutoff = now - 24 * 60 * 60 * 1000;
      const names = await fs.promises.readdir(dir);
      await Promise.all(names.map(async (name) => {
        if (!name.startsWith("paste-")) return;
        const full = path.join(dir, name);
        try {
          const st = await fs.promises.stat(full);
          if (st.mtimeMs < cutoff) await fs.promises.rm(full, { recursive: true, force: true });
        } catch {
          // ignore
        }
      }));
    } catch {
      // ignore
    }
  }

  async function pruneOldClipboardImages(dir) {
    const now = Date.now();
    if (now - lastClipboardPruneAt < CLIPBOARD_PRUNE_INTERVAL_MS) return;
    lastClipboardPruneAt = now;
    try {
      const cutoff = now - 24 * 60 * 60 * 1000;
      const names = await fs.promises.readdir(dir);
      await Promise.all(names.map(async (name) => {
        if (!name.startsWith("paste-") || !name.endsWith(".png")) return;
        const full = path.join(dir, name);
        try {
          const st = await fs.promises.stat(full);
          if (st.isFile() && st.mtimeMs < cutoff) await fs.promises.unlink(full);
        } catch {
          // ignore
        }
      }));
    } catch {
      // ignore
    }
  }
  
  ipcMain.handle("clipboard:readFiles", async (event) => {
    const files = await readClipboardFiles();
    files.forEach((file) => fileAccess.authorize(event, file));
    return files;
  });

  ipcMain.handle("clipboard:readHtml", () => {
    try {
      return typeof clipboard.readHTML === "function" ? (clipboard.readHTML() || "") : "";
    } catch {
      return "";
    }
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

  ipcMain.handle("clipboard:hasImage", () => {
    try {
      const img = clipboard.readImage();
      return !!(img && !img.isEmpty());
    } catch {
      return false;
    }
  });

  ipcMain.handle("clipboard:saveImageTemp", async (event) => {
    try {
      const img = clipboard.readImage();
      if (!img || img.isEmpty()) return { ok: false, empty: true };
      const png = img.toPNG();
      if (!png || !png.length) return { ok: false, empty: true };
      const dir = path.join(os.tmpdir(), "pi-clipboard-images");
      await fs.promises.mkdir(dir, { recursive: true });
      const filePath = path.join(dir, `paste-${Date.now()}-${crypto.randomBytes(4).toString("hex")}.png`);
      await fs.promises.writeFile(filePath, png);
      fileAccess.authorize(event, filePath);
      pruneOldClipboardImages(dir).catch(() => {});
      return { ok: true, path: filePath };
    } catch (err) {
      return { ok: false, error: errorText(err) };
    }
  });

  ipcMain.handle("clipboard:saveFileTemp", async (event, payload) => {
    try {
      const raw = payload && payload.data;
      let buf = null;
      if (Buffer.isBuffer(raw)) buf = raw;
      else if (raw instanceof Uint8Array) buf = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
      else if (raw instanceof ArrayBuffer) buf = Buffer.from(raw);
      else if (typeof raw === "string") buf = Buffer.from(raw, payload && payload.encoding === "utf8" ? "utf8" : "base64");
      if (!buf) return { ok: false, error: "无效的文件数据" };
      if (buf.length > MAX_TEMP_FILE_WRITE) return { ok: false, error: "文件过大（>50MB）", size: buf.length };
      const rootDir = path.join(os.tmpdir(), "pi-clipboard-files");
      const batchDir = path.join(rootDir, `paste-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`);
      await fs.promises.mkdir(batchDir, { recursive: true });
      const safeName = sanitizeClipboardFileName(payload && payload.name);
      const filePath = path.join(batchDir, safeName);
      await fs.promises.writeFile(filePath, buf);
      fileAccess.authorize(event, filePath);
      pruneOldClipboardFiles(rootDir).catch(() => {});
      return { ok: true, path: filePath, size: buf.length, name: safeName };
    } catch (err) {
      return { ok: false, error: errorText(err) };
    }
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
      return { ok: false, error: errorText(err) };
    }
  });
  
  ipcMain.handle("files:stat", async (event, filePath) => {
    try {
      fileAccess.assertAuthorized(event, filePath);
      const stat = await fs.promises.stat(filePath);
      if (!stat.isFile() && !stat.isDirectory()) return null;
      return {
        size: stat.isDirectory() ? 0 : stat.size,
        name: path.basename(filePath),
        isDir: stat.isDirectory(),
      };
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
