"use strict";

function registerProjectOpenerIpc(deps) {
  const { ipcMain, app, fs, path, execFile, spawn, selectProjectOpenerCommand, launchProjectOpener } = deps;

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
    process.platform === "win32"
      ? [
          { id: "wt", label: "Windows Terminal", bins: ["wt"] },
          { id: "powershell", label: "PowerShell", bins: ["powershell"] },
          { id: "cmd", label: "命令提示符 (cmd)", bins: ["cmd"] },
        ]
      : process.platform === "darwin"
        ? [{ id: "iterm", label: "iTerm", bins: ["iterm"] }]
        : [];
  
  function commandsOnPath(bin) {
    return new Promise((resolve) => {
      const cmd = process.platform === "win32" ? "where" : "which";
      execFile(cmd, [bin], { windowsHide: true, timeout: 4000 }, (err, stdout) => {
        if (err || !stdout) return resolve([]);
        resolve(stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean));
      });
    });
  }
  
  /** Windows: JetBrains Toolbox 会在 %LOCALAPPDATA%\\JetBrains\\Toolbox\\scripts 下生成启动脚本。 */
  function toolboxScriptFor(pattern) {
    if (process.platform !== "win32" || !pattern) return null;
    const roots = [process.env.LOCALAPPDATA, app.getPath("appData")].filter(Boolean);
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
        const candidates = [];
        for (const b of d.bins) {
          // Windows 要检查全部别名，以便让 pycharm64.exe 优先于 pycharm.bat。
          // eslint-disable-next-line no-await-in-loop
          candidates.push(...(await commandsOnPath(b)));
          if (process.platform !== "win32" && candidates.length) break;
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
    const list = await detectProjectOpeners(!!(payload && payload.force));
    // 不向前台暴露内部 bin 路径；打开时由主进程按 id 查缓存，避免渲染层伪造命令路径
    return list.map(({ id, label, group }) => ({ id, label, group }));
  });
  
  async function openProjectWith(payload) {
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
    const opener = list.find((o) => o.id === id);
    if (!opener) return { ok: false, error: "该程序未检测到或已被移除" };
    try {
      if (opener.group === "terminal") openTerminalIn(opener.id, resolved);
      else await launchProjectOpener(opener.bin, resolved);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: String(err && err.message ? err.message : err) };
    }
  }

  ipcMain.handle("projects:openWith", (_e, payload) => openProjectWith(payload));
  return { openProjectWith };
}

module.exports = { registerProjectOpenerIpc };
