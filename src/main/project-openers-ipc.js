"use strict";

const nativeFs = require("node:fs");
const { execFile: nativeExecFile } = require("node:child_process");
const {
  findPycharmExecutables,
  normalizePycharmExecutable,
  parseRegistryInstallLocations,
} = require("./pycharm-discovery");
const {
  buildWincOpenArgs,
  findWincExecutables,
  normalizeWincExecutable,
} = require("./winc-discovery");
const {
  createSystemDefaultAppCache,
  describeDefaultOpener,
} = require("./default-opener");
const { errorText } = require("./error-text");

function registerProjectOpenerIpc(deps) {
  const {
    ipcMain, app, fs, path, execFile, spawn, dialog, BrowserWindow, getWindow,
    platform = process.platform, selectProjectOpenerCommand, launchProjectOpener,
    getGeneralSettings = () => ({ defaultFileOpener: "system" }), shell,
  } = deps;
  const appPath = (name) => { try { return app?.getPath?.(name) || null; } catch { return null; } };

  // ---------------------------------------------------------------------------
  // 项目右键菜单：检测本机可用的 IDE / 终端，并可一键用其打开项目目录
  // ---------------------------------------------------------------------------
  
  /** 候选 opener 清单：探测到才出现在「在 IDE 中打开」子菜单里 */
  const PROJECT_OPENER_DEFS = [
    { id: "vscode", label: "Visual Studio Code", bins: ["code"] },
    { id: "vscode-insiders", label: "VS Code - Insiders", bins: ["code-insiders"] },
    { id: "cursor", label: "Cursor", bins: ["cursor"] },
    { id: "windsurf", label: "Windsurf", bins: ["windsurf"] },
    { id: "zed", label: "Zed", bins: ["zed"] },
    { id: "winc", label: "Winc", bins: ["winc"] },
    { id: "sublime", label: "Sublime Text", bins: ["subl", "sublime_text"] },
    { id: "pycharm", label: "PyCharm", bins: ["pycharm", "pycharm64"], toolboxScript: /^pycharm/i },
    { id: "idea", label: "IntelliJ IDEA", bins: ["idea", "idea64"], toolboxScript: /^idea/i },
    { id: "webstorm", label: "WebStorm", bins: ["webstorm", "webstorm64"], toolboxScript: /^webstorm/i },
    { id: "goland", label: "GoLand", bins: ["goland", "goland64"], toolboxScript: /^goland/i },
    { id: "clion", label: "CLion", bins: ["clion", "clion64"], toolboxScript: /^clion/i },
    { id: "rider", label: "Rider", bins: ["rider"], toolboxScript: /^rider/i },
    { id: "notepadpp", label: "Notepad++", bins: ["notepad++"] },
  ];
  
  const PROJECT_TERMINAL_DEFS =
    platform === "win32"
      ? [
          { id: "wt", label: "Windows Terminal", bins: ["wt"] },
          { id: "powershell", label: "PowerShell", bins: ["powershell"] },
          { id: "cmd", label: "命令提示符 (cmd)", bins: ["cmd"] },
        ]
        : platform === "darwin"
        ? [{ id: "iterm", label: "iTerm", bins: ["iterm"] }]
        : [];
  
  /** 一次异步并发扫完 PATH 中各目录并建立文件名索引，替代逐个拉起 20+ 次 where.exe / which 子进程，也不阻塞主进程事件循环。 */
  async function buildPathIndex() {
    const rawPath = process.env.PATH || process.env.Path || "";
    const delimiter = platform === "win32" ? ";" : path.delimiter;
    const dirs = rawPath.split(delimiter).map((d) => d.trim().replace(/^"|"$/g, "")).filter(Boolean);
    const seenDirs = new Set();
    const uniqueDirs = [];
    const isWin = platform === "win32";
    for (const dir of dirs) {
      const key = isWin ? dir.toLowerCase() : dir;
      if (seenDirs.has(key)) continue;
      seenDirs.add(key);
      uniqueDirs.push(dir);
    }
    const index = new Map(); // lowerName -> Array<{ full, dirOrder, isFile }>
    const useAsyncNative = fs.readdirSync === nativeFs.readdirSync
      && fs.promises
      && typeof fs.promises.readdir === "function";
    const dirEntries = useAsyncNative
      ? await Promise.all(uniqueDirs.map((dir) => fs.promises.readdir(dir, { withFileTypes: true }).catch(() => null)))
      : uniqueDirs.map((dir) => {
          try { return fs.readdirSync(dir); } catch { return null; }
        });
    for (let dirOrder = 0; dirOrder < uniqueDirs.length; dirOrder++) {
      const entries = dirEntries[dirOrder];
      if (!entries) continue;
      const dir = uniqueDirs[dirOrder];
      for (const entry of entries) {
        const isDirent = entry && typeof entry === "object" && typeof entry.name === "string";
        const name = isDirent ? entry.name : String(entry);
        const lookup = isWin ? name.toLowerCase() : name;
        const full = path.join(dir, name);
        // Dirent 已携带文件/目录类型，普通文件与目录无需再 statSync；仅符号链接等未知项延后按需 stat。
        const isFile = isDirent
          ? (entry.isFile() ? true : entry.isDirectory() ? false : null)
          : null;
        let list = index.get(lookup);
        if (!list) {
          list = [];
          index.set(lookup, list);
        }
        list.push({ full, dirOrder, isFile });
      }
    }
    return index;
  }

  function isRegularFile(hit) {
    if (hit && hit.isFile === true) return true;
    if (hit && hit.isFile === false) return false;
    const full = typeof hit === "string" ? hit : hit.full;
    try {
      return fs.statSync(full).isFile();
    } catch {
      return false;
    }
  }

  function lookupInPathIndex(pathIndex, bin) {
    if (platform === "win32") {
      const pathext = (process.env.PATHEXT || ".COM;.EXE;.BAT;.CMD;.VBS;.VBE;.JS;.JSE;.WSF;.WSH;.MSC")
        .split(";")
        .map((ext) => ext.trim().toLowerCase())
        .filter(Boolean);
      const lowerBin = String(bin).toLowerCase();
      const hasExt = /\.[a-z0-9]+$/i.test(lowerBin);
      const names = hasExt ? [lowerBin] : [lowerBin, ...pathext.map((ext) => `${lowerBin}${ext}`)];
      const matches = [];
      const seen = new Set();
      for (let extOrder = 0; extOrder < names.length; extOrder++) {
        const hits = pathIndex.get(names[extOrder]);
        if (!hits) continue;
        for (const hit of hits) {
          const k = hit.full.toLowerCase();
          if (seen.has(k) || !isRegularFile(hit)) continue;
          seen.add(k);
          matches.push({ full: hit.full, dirOrder: hit.dirOrder, extOrder });
        }
      }
      matches.sort((a, b) => (a.dirOrder - b.dirOrder) || (a.extOrder - b.extOrder));
      return matches.map((m) => m.full);
    }
    const hits = pathIndex.get(String(bin)) || [];
    return hits.filter((hit) => {
      if (!isRegularFile(hit)) return false;
      try {
        fs.accessSync(hit.full, fs.constants.X_OK);
        return true;
      } catch {
        return false;
      }
    }).map((hit) => hit.full);
  }

  function commandsOnPath(bin, pathIndex = null) {
    if (pathIndex && execFile === nativeExecFile) {
      return Promise.resolve(lookupInPathIndex(pathIndex, bin));
    }
    return new Promise((resolve) => {
      const cmd = platform === "win32" ? "where" : "which";
      execFile(cmd, [bin], { windowsHide: true, timeout: 4000 }, (err, stdout) => {
        if (err || !stdout) return resolve([]);
        resolve(stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean));
      });
    });
  }
  
  /** Windows: JetBrains Toolbox 会在 %LOCALAPPDATA%\\JetBrains\\Toolbox\\scripts 下生成启动脚本。 */
  function toolboxScriptFor(pattern) {
    if (platform !== "win32" || !pattern) return null;
    const appData = appPath("appData"); // 隔离环境可能没有 appData，继续扫描可用路径
    const roots = [process.env.LOCALAPPDATA, appData].filter(Boolean);
    for (const root of [...new Set(roots)]) {
      try {
        const dir = path.join(root, "JetBrains", "Toolbox", "scripts");
        const names = fs.readdirSync(dir).filter((n) => pattern.test(n) && n.toLowerCase().endsWith(".cmd"));
        // 多版本共存时取排序靠后的（通常是较新版本）
        names.sort();
        if (names.length) return path.join(dir, names[names.length - 1]);
      } catch {
        // 继续检查兼容目录
      }
    }
    return null;
  }

  function registryInstallLocations() {
    if (platform !== "win32") return Promise.resolve([]);
    const roots = [
      "HKCU\\Software\\JetBrains",
      "HKLM\\Software\\JetBrains",
      "HKLM\\Software\\WOW6432Node\\JetBrains",
    ];
    return Promise.all(roots.map((root) => new Promise((resolve) => {
      execFile("reg.exe", ["query", root, "/s"], { windowsHide: true, timeout: 4000 }, (_error, stdout) => {
        resolve(parseRegistryInstallLocations(stdout));
      });
    }))).then((locations) => locations.flat());
  }

  async function pycharmCommands(pathIndex = null) {
    const pathCommands = (await Promise.all(["pycharm", "pycharm64"].map((bin) => commandsOnPath(bin, pathIndex)))).flat();
    const toolbox = toolboxScriptFor(/^pycharm/i);
    const knownCommands = findPycharmExecutables({ platform, env: process.env, fs, path, home: appPath("home") || "" });
    const fastCandidates = [
      ...pathCommands,
      ...(toolbox ? [toolbox] : []),
      ...knownCommands,
    ];
    // Windows 上仅当已找到原生 .exe/.com（而非 .cmd/.bat 脚本）时才跳过 3 棵 reg.exe /s 注册表扫描，
    // 防止 PATH 中的脚本遮蔽自定义目录安装的原生 pycharm64.exe；未命中或注入 mock 时照常扫描注册表。
    const hasNativeFastCandidate = fastCandidates.some((cmd) => {
      if (platform !== "win32") return true;
      const ext = path.extname(String(cmd)).toLowerCase();
      return ext === ".exe" || ext === ".com";
    });
    const needRegistry = !hasNativeFastCandidate || execFile !== nativeExecFile;
    const registryCommands = needRegistry
      ? (await registryInstallLocations()).flatMap((location) => {
          const executable = normalizePycharmExecutable(location, { platform, fs, path });
          return executable ? [executable] : [];
        })
      : [];
    return [...new Set([...fastCandidates, ...registryCommands])];
  }
  
  let manualWincCommand = null;

  async function wincCommands(pathIndex = null) {
    const pathCommands = await commandsOnPath("winc", pathIndex);
    const knownCommands = findWincExecutables({ platform, env: process.env, fs, path, home: appPath("home") || "" });
    const manual = manualWincCommand && fs.existsSync(manualWincCommand) ? [manualWincCommand] : [];
    return [...new Set([...manual, ...pathCommands, ...knownCommands])];
  }

  /** 探测一次并缓存（OpenFileInfo 很少变化）；force 可强制重扫 */
  let openersCache = null;
  let openersInflight = null;
  let openersSeq = 0;
  async function detectProjectOpeners(force) {
    if (openersCache && !force) return openersCache;
    if (openersInflight && !force) return openersInflight;
    const seq = ++openersSeq;
    let run;
    run = (async () => {
      try {
        const pathIndex = execFile === nativeExecFile ? await buildPathIndex() : null;
        const defs = [
          ...PROJECT_OPENER_DEFS.map((d) => ({ ...d, group: "ide" })),
          ...PROJECT_TERMINAL_DEFS.map((d) => ({ ...d, group: "terminal" })),
        ];
        const found = await Promise.all(
          defs.map(async (d) => {
            if (d.id === "pycharm") {
              const candidates = await pycharmCommands(pathIndex);
              const bin = selectProjectOpenerCommand(candidates, platform);
              return bin ? { id: d.id, label: d.label, group: d.group, bin } : null;
            }
            if (d.id === "winc") {
              const candidates = await wincCommands(pathIndex);
              const bin = selectProjectOpenerCommand(candidates, platform);
              return bin ? { id: d.id, label: d.label, group: d.group, bin } : null;
            }
            const candidates = [];
            for (const b of d.bins) {
              // Windows 要检查全部别名，以便让 pycharm64.exe 优先于 pycharm.bat。
              // eslint-disable-next-line no-await-in-loop
              candidates.push(...(await commandsOnPath(b, pathIndex)));
              if (platform !== "win32" && candidates.length) break;
            }
            let bin = selectProjectOpenerCommand(candidates, platform);
            if (!bin && d.toolboxScript) bin = toolboxScriptFor(d.toolboxScript);
            return bin ? { id: d.id, label: d.label, group: d.group, bin } : null;
          })
        );
        const list = found.filter(Boolean);
        if (seq === openersSeq) openersCache = list;
        return list;
      } finally {
        if (openersInflight === run) openersInflight = null;
      }
    })();
    if (!force) openersInflight = run;
    return run;
  }
  
  function shellQuote(s) {
    return `'"'"'${String(s).replace(/'/g, `'"\\''`)}'"'"'`;
  }
  
  /** 在目标目录打开终端（各平台差异化处理） */
  function openTerminalIn(id, dir) {
    if (process.platform === "win32") {
      if (id === "wt") spawn("wt", ["-d", dir], { detached: true, stdio: "ignore", windowsHide: true }).unref();
      else if (id === "powershell") spawn("powershell", ["-NoExit", "-Command", `Set-Location -LiteralPath '${dir.replace(/'/g, "''")}'`], { detached: true, stdio: "ignore", windowsHide: false }).unref();
      else spawn("cmd", ["/c", "start", "pi Desktop", "/d", dir, "cmd"], { detached: true, stdio: "ignore", windowsHide: true }).unref();
      return;
    }
    if (process.platform === "darwin") {
      const script =
        id === "iterm"
          ? `tell application "iTerm" to activate\ntell application "iTerm" to create window with default profile command "cd ${shellQuote(dir)}; exec $SHELL"`
          : `tell application "Terminal" to activate\ntell application "Terminal" to do script "cd ${shellQuote(dir)}"`;
      spawn("osascript", ["-e", script], { detached: true, stdio: "ignore" }).unref();
      return;
    }
    // Linux：挨个尝试常见终端
    const tries = [
      ["x-terminal-emulator", ["--working-directory=" + dir]],
      ["gnome-terminal", ["--working-directory=" + dir]],
      ["konsole", ["--workdir", dir]],
      ["xfce4-terminal", ["--working-directory=" + dir]],
    ];
    const attempt = (i) => {
      if (i >= tries.length) return;
      const [cmd, args] = tries[i];
      const cp = spawn(cmd, args, { detached: true, stdio: "ignore" });
      cp.on("error", () => attempt(i + 1));
      cp.unref();
    };
    attempt(0);
  }
  
  ipcMain.handle("projects:listOpeners", async (_e, payload) => {
    const list = [...await detectProjectOpeners(!!(payload && payload.force))];
    if (!list.some((item) => item.id === "pycharm")) {
      list.push({ id: "pycharm", label: "PyCharm", group: "ide", selectable: true });
    }
    // 不向前台暴露内部 bin 路径；打开时由主进程按 id 查缓存，避免渲染层伪造命令路径
    return list.map(({ id, label, group }) => ({ id, label, group }));
  });
  
  function choosePycharmExecutable(event) {
    const parent = event && event.sender && BrowserWindow
      ? BrowserWindow.fromWebContents(event.sender) || getWindow()
      : getWindow();
    return dialog.showOpenDialog(parent, {
      title: "选择 PyCharm",
      defaultPath: platform === "win32" ? process.env.ProgramFiles : platform === "darwin" ? "/Applications" : "/opt",
      properties: ["openFile", "openDirectory"],
      filters: platform === "win32" ? [{ name: "PyCharm", extensions: ["exe", "bat", "cmd"] }] : [],
    }).then((result) => {
      if (result.canceled || !result.filePaths[0]) return { cancelled: true };
      const command = normalizePycharmExecutable(result.filePaths[0], { platform, fs, path });
      if (!command) return { ok: false, error: "所选路径不是有效的 PyCharm 可执行文件或应用" };
      return { ok: true, command };
    });
  }

  async function openProjectWith(event, payload) {
    const id = payload && payload.id;
    const dir = payload && payload.dir;
    if (typeof dir !== "string" || !dir) return { ok: false, error: "无效目录" };
    const resolved = path.resolve(dir);
    try {
      const st = fs.statSync(resolved);
      if (!st.isDirectory()) return { ok: false, error: "目录不存在" };
    } catch {
      return { ok: false, error: "目录不存在" };
    }
    const list = await detectProjectOpeners(false);
    let opener = list.find((o) => o.id === id);
    if (!opener && id === "pycharm") {
      const selected = await choosePycharmExecutable(event);
      if (!selected.ok) return selected;
      opener = { id: "pycharm", group: "ide", bin: selected.command };
      openersCache = [...list, opener];
    }
    if (!opener) return { ok: false, error: "该程序未检测到或已被移除" };
    try {
      if (opener.group === "terminal") openTerminalIn(opener.id, resolved);
      else await launchProjectOpener(opener.bin, resolved);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: errorText(err) };
    }
  }

  ipcMain.handle("projects:openWith", (event, payload) => openProjectWith(event, payload));
  ipcMain.handle("projects:openPycharm", (event, dir) => openProjectWith(event, { id: "pycharm", dir }));
  async function listDefaultOpeners() {
    return (await detectProjectOpeners(false)).filter((item) => item.group === "ide")
      .map(({ id, label }) => ({ id, label }));
  }

  function chooseWincExecutable(event) {
    if (!dialog || typeof dialog.showOpenDialog !== "function") {
      return Promise.resolve({ ok: false, error: "当前环境不支持选择文件" });
    }
    const parent = event && event.sender && BrowserWindow
      ? BrowserWindow.fromWebContents(event.sender) || getWindow()
      : getWindow();
    return dialog.showOpenDialog(parent, {
      title: "选择 Winc",
      defaultPath: platform === "win32"
        ? (process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, "Programs") : process.env.ProgramFiles)
        : platform === "darwin" ? "/Applications" : "/usr/local/bin",
      properties: ["openFile", "openDirectory"],
      filters: platform === "win32" ? [{ name: "Winc", extensions: ["exe", "cmd", "bat"] }] : [],
    }).then((result) => {
      if (result.canceled || !result.filePaths[0]) return { cancelled: true };
      const command = normalizeWincExecutable(result.filePaths[0], { platform, fs, path });
      if (!command) return { ok: false, error: "所选路径不是有效的 Winc 可执行文件或应用" };
      manualWincCommand = command;
      if (openersCache) {
        const next = openersCache.filter((item) => item.id !== "winc");
        next.push({ id: "winc", label: "Winc", group: "ide", bin: command });
        openersCache = next;
      }
      return { ok: true, command };
    });
  }

  async function getOpenerCommand(id, options = {}) {
    const list = await detectProjectOpeners(!!(options && options.force));
    const opener = list.find((item) => item.id === id);
    return opener ? opener.bin : null;
  }

  const systemDefaultAppCache = createSystemDefaultAppCache();

  async function getDefaultOpenerInfo(target) {
    return describeDefaultOpener(target, {
      settings: getGeneralSettings(),
      detectProjectOpeners,
      platform,
      fs,
      path,
      execFile: execFile || nativeExecFile,
      cache: systemDefaultAppCache,
      includeSystemAppName: true,
    });
  }

  async function openDefaultPath(target, options = {}) {
    const settings = getGeneralSettings();
    const info = await describeDefaultOpener(target, {
      settings,
      detectProjectOpeners,
      platform,
      fs,
      path,
      execFile: execFile || nativeExecFile,
      cache: systemDefaultAppCache,
      includeSystemAppName: false,
    });
    if (info.mode === "system") return shell.openPath(target);
    if (!info.command || !fs.existsSync(info.command)) throw new Error("默认打开应用不可用，请在常规设置中重新选择");
    const launchTarget = settings.defaultFileOpener === "winc" && !options.isDir && options.line
      ? buildWincOpenArgs({ target, line: options.line, column: options.column })
      : target;
    await launchProjectOpener(info.command, launchTarget);
    return "";
  }
  return {
    openProjectWith: (payload) => openProjectWith(null, payload),
    listDefaultOpeners,
    openDefaultPath,
    getDefaultOpenerInfo,
    getOpenerCommand,
    chooseWincExecutable,
  };
}

module.exports = { registerProjectOpenerIpc };
