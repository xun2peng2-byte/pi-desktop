"use strict";

const { registerNotificationIpc } = require("./notification-ipc");

function registerInitIpc({ ipcMain, app, getStartupRecoveryResult, getStartupWarnings, loadConfig, resolvePiCli, getProjectState, appearanceStore, emptyProjectCwd, resolveStartupCwd, getAgentKernel, getAgentKernelStatus, sessionStorageResult, getSystemProxyEnabled, getSystemProxyUrl }) {
  ipcMain.handle("app:init", async () => {
    // 中断会话恢复完成前也要立即返回：结果带 pending 标记，完成后由 __restart_recovery__ 事件补发。
    const config = loadConfig();
    const cliPath = resolvePiCli();
    const projectState = getProjectState();
    const startupWarnings = typeof getStartupWarnings === "function" ? getStartupWarnings() : [];
    return {
      piFound: !!cliPath,
      ...(typeof getAgentKernel === "function" ? { agentKernel: getAgentKernel() } : {}),
      ...(typeof getAgentKernelStatus === "function" ? { agentKernelStatus: getAgentKernelStatus() } : {}),
      cliPath,
      cwd: resolveStartupCwd(),
      emptyProjectCwd,
      recentCwds: config.recentCwds || [],
      projects: projectState.projects,
      pinnedProjects: projectState.pinnedProjects,
      appearance: appearanceStore.getState({ includeImageData: false }),
      home: app.getPath("home"),
      versions: { electron: process.versions.electron, node: process.versions.node },
      restartRecovery: getStartupRecoveryResult(),
      systemProxyEnabled: typeof getSystemProxyEnabled === "function" && getSystemProxyEnabled(),
      systemProxyUrl: typeof getSystemProxyUrl === "function" ? getSystemProxyUrl() : null,
      ...(config.sessionStorageMigration ? { sessionStorageMigration: config.sessionStorageMigration } : {}),
      ...(sessionStorageResult ? { sessionStorageResult } : {}),
      ...(startupWarnings.length ? { startupWarnings: [...startupWarnings] } : {}),
    };
  });
}

function registerSystemProxyIpc({ ipcMain, setSystemProxy }) {
  ipcMain.handle("systemProxy:set", async (_event, enabled) => {
    try {
      return { ok: true, ...(await setSystemProxy(enabled === true)) };
    } catch (error) {
      return { ok: false, error: String(error && error.message ? error.message : error) };
    }
  });
}

function registerFolderIpc({ ipcMain, BrowserWindow, dialog, getWindow, app, channelManager, emptyProjectCwd }) {
  ipcMain.handle("folder:pick", async (event) => {
    const parent = BrowserWindow.fromWebContents(event.sender) || getWindow();
    const cwd = channelManager.getCurrentCwd();
    const result = await dialog.showOpenDialog(parent, {
      title: "选择项目文件夹",
      defaultPath: cwd && cwd !== emptyProjectCwd ? cwd : app.getPath("home"),
      properties: ["openDirectory", "createDirectory"],
    });
    return result.canceled || !result.filePaths[0] ? null : result.filePaths[0];
  });
}

function registerWindowIpc({ ipcMain, BrowserWindow, getWindow }) {
  // 多窗口：窗口控制作用于发起调用的窗口（小窗的最小化/关闭不再误操作主窗口）。
  const senderWindow = (event) => {
    try {
      const fromSender = event && event.sender && BrowserWindow && BrowserWindow.fromWebContents(event.sender);
      if (fromSender && !fromSender.isDestroyed()) return fromSender;
    } catch {
      /* 回落到主窗口 */
    }
    return getWindow();
  };
  ipcMain.handle("window:minimize", (event) => senderWindow(event)?.minimize());
  ipcMain.handle("window:maximize", (event) => {
    const window = senderWindow(event);
    if (!window) return;
    if (window.isMaximized()) window.unmaximize();
    else window.maximize();
  });
  ipcMain.handle("window:close", (event) => senderWindow(event)?.close());
  ipcMain.handle("window:flash", (event) => {
    const window = senderWindow(event);
    if (window && !window.isDestroyed() && !window.isFocused()) window.flashFrame(true);
  });
}

function registerProjectIpc({ ipcMain, configStore, getProjects, getProjectState }) {
  ipcMain.handle("projects:list", () => getProjects());
  ipcMain.handle("projects:state", () => getProjectState());
  ipcMain.handle("projects:add", (_event, project) => configStore.addProject(project));
  ipcMain.handle("projects:remove", (_event, project) => configStore.removeProject(project));
  ipcMain.handle("projects:setPinned", (_event, project, pinned) => configStore.setProjectPinned(project, !!pinned));
  ipcMain.handle("projects:reorder", (_event, projects) => configStore.reorderProjects(projects));
}

function registerClipboardIpc({ ipcMain, clipboard }) {
  ipcMain.handle("clipboard:writeText", (_event, text) => {
    if (typeof text !== "string") return { ok: false };
    clipboard.writeText(text);
    return { ok: true };
  });
  ipcMain.handle("clipboard:readText", () => ({ ok: true, text: clipboard.readText() || "" }));
}

function registerKernelIpc({ ipcMain, getAgentKernel, saveAgentKernel, saveAgentPermissionMode, validateAgentKernel, channelManager }) {
  ipcMain.handle("agentKernel:get", () => getAgentKernel());
  ipcMain.handle("agentKernel:set", async (_event, config) => {
    try {
      const next = typeof validateAgentKernel === "function" ? validateAgentKernel(config) : config;
      await channelManager.setKernel(next);
      saveAgentKernel(next);
      return { ok: true, kernel: next };
    } catch (error) {
      return { ok: false, error: String(error && error.message ? error.message : error) };
    }
  });
  // 权限档位切换不重启内核：热下发给在跑的适配器并持久化。
  ipcMain.handle("agentKernel:setPermission", async (_event, value) => {
    if (typeof saveAgentPermissionMode !== "function") return { ok: false, error: "当前版本不支持权限档位设置" };
    try {
      return { ok: true, kernel: saveAgentPermissionMode(value) };
    } catch (error) {
      return { ok: false, error: String(error && error.message ? error.message : error) };
    }
  });
}

function registerDshIpc({ ipcMain, getDshStatus, saveDshPath, openDshWeb }) {
  ipcMain.handle("dsh:status", async () => {
    if (typeof getDshStatus !== "function") return { ok: false, error: "当前版本不支持 DeepSeek Harness" };
    try {
      return { ok: true, ...(await getDshStatus()) };
    } catch (error) {
      return { ok: false, error: String(error && error.message ? error.message : error) };
    }
  });
  ipcMain.handle("dsh:setPath", (_event, value) => {
    if (typeof saveDshPath !== "function") return { ok: false, error: "当前版本不支持 DeepSeek Harness" };
    try {
      return { ok: true, ...saveDshPath(value) };
    } catch (error) {
      return { ok: false, error: String(error && error.message ? error.message : error) };
    }
  });
  ipcMain.handle("dsh:openWeb", async () => {
    if (typeof openDshWeb !== "function") return { ok: false, error: "当前版本不支持 DeepSeek Harness" };
    try {
      return { ok: true, ...(await openDshWeb()) };
    } catch (error) {
      return { ok: false, error: String(error && error.message ? error.message : error) };
    }
  });
}

function registerAppIpc(deps) {
  registerInitIpc(deps);
  registerSystemProxyIpc(deps);
  registerFolderIpc(deps);
  registerWindowIpc(deps);
  registerProjectIpc(deps);
  registerClipboardIpc(deps);
  registerKernelIpc(deps);
  registerDshIpc(deps);
  registerNotificationIpc(deps);
}

module.exports = { registerAppIpc };
