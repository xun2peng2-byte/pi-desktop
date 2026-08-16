"use strict";

function registerInitIpc({ ipcMain, app, getStartupRecoveryReady, getStartupRecoveryResult, loadConfig, resolvePiCli, getProjectState, appearanceStore, emptyProjectCwd }) {
  ipcMain.handle("app:init", async () => {
    await getStartupRecoveryReady();
    const config = loadConfig();
    const cliPath = resolvePiCli();
    const projectState = getProjectState();
    return {
      piFound: !!cliPath,
      cliPath,
      cwd: config.lastCwd || process.cwd(),
      emptyProjectCwd,
      recentCwds: config.recentCwds || [],
      projects: projectState.projects,
      pinnedProjects: projectState.pinnedProjects,
      appearance: appearanceStore.getState({ includeImageData: false }),
      home: app.getPath("home"),
      versions: { electron: process.versions.electron, node: process.versions.node },
      restartRecovery: getStartupRecoveryResult(),
    };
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

function registerWindowIpc({ ipcMain, getWindow }) {
  ipcMain.handle("window:minimize", () => getWindow()?.minimize());
  ipcMain.handle("window:maximize", () => {
    const window = getWindow();
    if (!window) return;
    if (window.isMaximized()) window.unmaximize();
    else window.maximize();
  });
  ipcMain.handle("window:close", () => getWindow()?.close());
  ipcMain.handle("window:flash", () => {
    const window = getWindow();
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
}

function registerAppIpc(deps) {
  registerInitIpc(deps);
  registerFolderIpc(deps);
  registerWindowIpc(deps);
  registerProjectIpc(deps);
  registerClipboardIpc(deps);
}

module.exports = { registerAppIpc };
