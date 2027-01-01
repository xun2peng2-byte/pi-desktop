// 装配主进程各平台服务与 IPC，只有主进程可选择已验证安装包的打开方式。
"use strict";

const { registerAppearanceIpc } = require("./appearance-ipc");
const { registerExtensionsIpc } = require("./extensions-ipc");
const { registerGitIpc } = require("./git-ipc");
const { UpdateController } = require("./update-controller");
const { registerRuntimeIpc } = require("./runtime-ipc");
const { registerFileIpc } = require("./files-ipc");
const { registerProjectOpenerIpc } = require("./project-openers-ipc");
const { showSystemNotification } = require("./notification-ipc");
const { resolveChatFile } = require("./chat-files");
const { launchProjectOpener: defaultLaunchProjectOpener, selectProjectOpenerCommand: defaultSelectProjectOpenerCommand } = require("./project-openers");

function registerAppearance(deps) {
  deps.registerAppearanceIpc({
    ipcMain: deps.ipcMain,
    store: deps.appearanceStore,
    dialog: deps.dialog,
    BrowserWindow: deps.BrowserWindow,
  });
}

function registerExtensions(deps) {
  deps.registerExtensionsIpc({
    openDefaultPath: (target) => deps.openDefaultPath ? deps.openDefaultPath(target) : deps.shell.openPath(target),
    ipcMain: deps.ipcMain,
    shell: deps.shell,
    extensions: deps.extensions,
    piServices: deps.piServices,
    packageConfigs: deps.packageConfigs,
    reloadResources: deps.restartIdleChannels,
    sendToRenderer: deps.sendToRenderer,
  });
}

function registerGit(deps) {
  deps.registerGitIpc({
    bashReady: deps.bashReady,
    ipcMain: deps.ipcMain,
    app: deps.app,
    git: deps.git,
    operations: deps.gitOps,
    automation: deps.automation,
    getProjects: deps.getProjects,
    packager: deps.frontendPackager,
    publisher: deps.sitePublisher,
    contextCwds: deps.contextCwds,
    dialog: deps.dialog,
    BrowserWindow: deps.BrowserWindow,
    getWindow: deps.getWindow,
    getCwd: (webContents) => deps.contextCwds.get(webContents.id) || deps.channelManager.getCurrentCwd() || process.cwd(),
  });
}

function registerUpdater(deps) {
  const controller = new deps.UpdateController({
    app: deps.app,
    ipcMain: deps.ipcMain,
    updater: deps.updater,
    openInstaller: file => deps.shell.openPath(file),
    sendToRenderer: deps.sendToRenderer,
    killAllChannels: deps.channelManager.killAllChannels,
    beforeExit: deps.beforeRelaunchExit,
    saveRestartRecovery: () => deps.restartRecoveryStore.save(deps.channelManager.runningSessions()),
    // 窗口不在前台时用系统通知提醒有新版本，无人看着应用也能收到更新推送
    notifyDesktop: (payload) => showSystemNotification({
      Notification: deps.Notification,
      getWindow: deps.getWindow,
      sendToRenderer: deps.sendToRenderer,
    }, payload),
  });
  controller.registerIpc();
  return controller;
}

function registerRuntime(deps) {
  deps.registerRuntimeIpc({
    ipcMain: deps.ipcMain,
    app: deps.app,
    resolvePiCli: deps.resolvePiCli,
    modelsStore: deps.modelsStore,
    providerAutomation: deps.providerAutomation,
    resourceReloader: deps.resourceReloader,
    piMaintenance: deps.piMaintenance,
    sendToRenderer: deps.sendToRenderer,
    channelManager: deps.channelManager,
    chatGPTAccount: deps.chatGPTAccount,
    codexKernel: deps.codexKernel,
    antigravityAcp: deps.antigravityAcp,
    piServices: deps.piServices,
  });
}

function registerFileAndOpeners(deps) {
  let projectOpeners;
  deps.registerFileIpc({
    openDefaultPath: (target, options) => projectOpeners.openDefaultPath(target, options),
    getDefaultOpenerInfo: (target) => projectOpeners.getDefaultOpenerInfo(target),
    getWincCommand: (options) => projectOpeners.getOpenerCommand("winc", options),
    chooseWincCommand: (event) => projectOpeners.chooseWincExecutable(event),
    launchProjectOpener: deps.launchProjectOpener,
    mapAgentPath: deps.mapAgentPath,
    filePreview: deps.filePreview,
    ipcMain: deps.ipcMain,
    shell: deps.shell,
    path: deps.path,
    resolveChatFile: deps.resolveChatFile,
    clipboard: deps.clipboard,
    fs: deps.fs,
    dialog: deps.dialog,
    BrowserWindow: deps.BrowserWindow,
    getWindow: deps.getWindow,
    getCurrentCwd: () => deps.channelManager.getCurrentCwd(),
    getProjects: deps.getProjects,
    fileAccess: deps.fileAccess,
    git: deps.git,
    spawn: deps.spawn,
    platform: deps.platform,
  });
  projectOpeners = deps.registerProjectOpenerIpc({
    shell: deps.shell,
    getGeneralSettings: deps.getGeneralSettings,
    ipcMain: deps.ipcMain,
    app: deps.app,
    fs: deps.fs,
    path: deps.path,
    dialog: deps.dialog,
    BrowserWindow: deps.BrowserWindow,
    getWindow: deps.getWindow,
    appRoot: deps.appRoot,
    platform: deps.platform,
    execFile: deps.execFile,
    spawn: deps.spawn,
    selectProjectOpenerCommand: deps.selectProjectOpenerCommand,
    launchProjectOpener: deps.launchProjectOpener,
  });
  return projectOpeners;
}

function registerPlatformIpc(deps) {
  const services = {
    ...deps,
    registerAppearanceIpc: deps.registerAppearanceIpc || registerAppearanceIpc,
    registerExtensionsIpc: deps.registerExtensionsIpc || registerExtensionsIpc,
    registerGitIpc: deps.registerGitIpc || registerGitIpc,
    UpdateController: deps.UpdateController || UpdateController,
    registerRuntimeIpc: deps.registerRuntimeIpc || registerRuntimeIpc,
    registerFileIpc: deps.registerFileIpc || registerFileIpc,
    registerProjectOpenerIpc: deps.registerProjectOpenerIpc || registerProjectOpenerIpc,
    resolveChatFile: deps.resolveChatFile || resolveChatFile,
    selectProjectOpenerCommand: deps.selectProjectOpenerCommand || defaultSelectProjectOpenerCommand,
    launchProjectOpener: deps.launchProjectOpener || defaultLaunchProjectOpener,
  };
  registerAppearance(services);
  registerExtensions(services);
  registerGit(services);
  const updateController = registerUpdater(services);
  registerRuntime(services);
  const projectOpeners = registerFileAndOpeners(services) || {};
  services.openDefaultPath = projectOpeners.openDefaultPath;
  return {
    updateController,
    openProjectWith: projectOpeners.openProjectWith,
    projectOpeners,
    checkForUpdatesAndNotify: (options) => updateController.check(options),
  };
}

module.exports = { registerPlatformIpc };
