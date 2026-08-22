"use strict";

const {
  findPycharmExecutables,
  findPycharmPluginArtifact,
  normalizePycharmExecutable,
  parseRegistryInstallLocations,
  pycharmConfigRoots,
  restartPycharmPlugin,
} = require("./pycharm-support");

const PYCHARM_BUILD_TIMEOUT_MS = 10 * 60 * 1000;
const PYCHARM_BUILD_LOG_LIMIT = 4000;

function registerProjectOpenerIpc(deps) {
  const {
    ipcMain, app, fs, path, execFile, spawn, dialog, BrowserWindow, getWindow, appRoot,
    platform = process.platform, selectProjectOpenerCommand, launchProjectOpener,
  } = deps;

  let pycharmBuildPromise = null;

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
  
  function commandsOnPath(bin) {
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
    const appData = app && typeof app.getPath === "function" ? app.getPath("appData") : null;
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

  async function pycharmCommands() {
    const pathCommands = (await Promise.all(["pycharm", "pycharm64"].map((bin) => commandsOnPath(bin)))).flat();
    const toolbox = toolboxScriptFor(/^pycharm/i);
    const registryCommands = (await registryInstallLocations()).flatMap((location) => {
      const executable = normalizePycharmExecutable(location, { platform, fs, path });
      return executable ? [executable] : [];
    });
    return [...new Set([
      ...pathCommands,
      ...(toolbox ? [toolbox] : []),
      ...findPycharmExecutables({ platform, env: process.env, fs, path, home: app && app.getPath ? app.getPath("home") : "" }),
      ...registryCommands,
    ])];
  }
  
  /** 探测一次并缓存（OpenFileInfo 很少变化）；force 可强制重扫 */
  let openersCache = null;
  async function detectProjectOpeners(force) {
    if (openersCache && !force) return openersCache;
    const defs = [
      ...PROJECT_OPENER_DEFS.map((d) => ({ ...d, group: "ide" })),
      ...PROJECT_TERMINAL_DEFS.map((d) => ({ ...d, group: "terminal" })),
    ];
    const found = await Promise.all(
      defs.map(async (d) => {
        if (d.id === "pycharm") {
          const candidates = await pycharmCommands();
          const bin = selectProjectOpenerCommand(candidates, platform);
          return bin ? { id: d.id, label: d.label, group: d.group, bin } : null;
        }
        const candidates = [];
        for (const b of d.bins) {
          // Windows 要检查全部别名，以便让 pycharm64.exe 优先于 pycharm.bat。
          // eslint-disable-next-line no-await-in-loop
          candidates.push(...(await commandsOnPath(b)));
          if (platform !== "win32" && candidates.length) break;
        }
        let bin = selectProjectOpenerCommand(candidates);
        if (!bin && d.toolboxScript) bin = toolboxScriptFor(d.toolboxScript);
        return bin ? { id: d.id, label: d.label, group: d.group, bin } : null;
      })
    );
    openersCache = found.filter(Boolean);
    return openersCache;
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

  async function resolvePycharmCommand(event) {
    const list = await detectProjectOpeners(false);
    const detected = list.find((item) => item.id === "pycharm" && item.bin);
    if (detected) return { ok: true, command: detected.bin };
    return choosePycharmExecutable(event);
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
      return { ok: false, error: String(err && err.message ? err.message : err) };
    }
  }

  async function installPlugin(event) {
    const command = await resolvePycharmCommand(event);
    if (!command.ok) return command;
    const artifact = findPycharmPluginArtifact({ appRoot, env: process.env, fs, path });
    if (!artifact) return { ok: false, error: "缺少 PyCharm 插件 ZIP，请先点击“构建插件”" };
    const roots = pycharmConfigRoots({ platform, env: process.env, fs, path, home: app && app.getPath ? app.getPath("home") : "" });
    try {
      const outcome = await restartPycharmPlugin({
        artifact,
        configRoots: roots,
        command: command.command,
        platform,
        fs,
        path,
        spawn,
      });
      return { ok: true, command: command.command, artifact: path.basename(artifact), ...outcome };
    } catch (error) {
      return { ok: false, error: String((error && error.message) || error) };
    }
  }

  function canBuildPycharmPlugin() {
    return Boolean(
      appRoot &&
      fs.existsSync(path.join(appRoot, "tools", "build-pycharm-plugin.js")) &&
      fs.existsSync(path.join(appRoot, "pycharm-plugin", "build.gradle.kts")),
    );
  }

  function buildPlugin() {
    if (!canBuildPycharmPlugin()) {
      return Promise.resolve({ ok: false, error: "当前安装包不包含 PyCharm 插件源码，无法在此处构建" });
    }
    if (pycharmBuildPromise) {
      return Promise.resolve({ ok: false, busy: true, error: "PyCharm 插件正在构建，请稍候" });
    }

    const script = path.join(appRoot, "tools", "build-pycharm-plugin.js");
    pycharmBuildPromise = new Promise((resolve) => {
      const stdout = [];
      const stderr = [];
      let child;
      let settled = false;
      let timer;
      const logText = (lines) => lines.join("").slice(-PYCHARM_BUILD_LOG_LIMIT).trim();
      const settle = (result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(result);
      };

      try {
        child = spawn(process.execPath, [script], {
          cwd: appRoot,
          env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
        });
      } catch (error) {
        settle({ ok: false, error: `启动插件构建失败：${error.message || error}` });
        return;
      }

      child.stdout?.on("data", (chunk) => stdout.push(String(chunk)));
      child.stderr?.on("data", (chunk) => stderr.push(String(chunk)));
      child.once("error", (error) => settle({ ok: false, error: `插件构建进程失败：${error.message || error}` }));
      child.once("close", (code, signal) => {
        if (code !== 0) {
          const detail = logText(stderr) || logText(stdout);
          settle({ ok: false, error: `构建 PyCharm 插件失败${detail ? `：${detail}` : `（退出码 ${code ?? "未知"}${signal ? `，${signal}` : ""}）`}` });
          return;
        }
        const artifact = findPycharmPluginArtifact({ appRoot, env: process.env, fs, path });
        if (!artifact) {
          settle({ ok: false, error: "构建完成但没有生成可安装的 PyCharm 插件 ZIP" });
          return;
        }
        const artifactBuiltAt = Date.now();
        fs.utimesSync(artifact, new Date(artifactBuiltAt), new Date(artifactBuiltAt));
        settle({ ok: true, artifact: path.basename(artifact), artifactBuiltAt });
      });
      timer = setTimeout(() => {
        child.kill();
        settle({ ok: false, error: "构建 PyCharm 插件超时（10 分钟）" });
      }, PYCHARM_BUILD_TIMEOUT_MS);
    }).finally(() => {
      pycharmBuildPromise = null;
    });
    return pycharmBuildPromise;
  }

  ipcMain.handle("projects:openWith", (event, payload) => openProjectWith(event, payload));
  ipcMain.handle("projects:openPycharm", (event, dir) => openProjectWith(event, { id: "pycharm", dir }));
  ipcMain.handle("pycharm:status", async () => {
    const openers = await detectProjectOpeners(true);
    const artifact = findPycharmPluginArtifact({ appRoot, env: process.env, fs, path });
    let artifactBuiltAt = null;
    if (artifact) {
      try {
        const { mtimeMs } = fs.statSync(artifact);
        if (Number.isFinite(mtimeMs)) artifactBuiltAt = mtimeMs;
      } catch {
        // 构建产物可能在扫描后被清理，时间显示为空即可。
      }
    }
    return {
      ok: true,
      detected: openers.filter((item) => item.id === "pycharm").length,
      configCount: pycharmConfigRoots({ platform, env: process.env, fs, path, home: app && app.getPath ? app.getPath("home") : "" }).length,
      artifact: artifact ? path.basename(artifact) : null,
      artifactBuiltAt,
      buildable: canBuildPycharmPlugin(),
    };
  });
  ipcMain.handle("pycharm:installPlugin", installPlugin);
  ipcMain.handle("pycharm:buildPlugin", buildPlugin);
  return { openProjectWith: (payload) => openProjectWith(null, payload) };
}

module.exports = { registerProjectOpenerIpc };
