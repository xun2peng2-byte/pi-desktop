"use strict";

const { app, BrowserWindow, ipcMain, dialog, shell, clipboard, nativeImage, safeStorage } = require("electron");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFile, spawn } = require("child_process");
const { runtimeRootForInstallation } = require("./runtime-root");

const APP_ROOT = path.join(__dirname, "..", "..");

// Packaged resources are immutable seeds on every platform. Pi/Node updates and
// health stamps are isolated per installation so side-by-side versions cannot
// replace each other's Pi/Node runtime.
if (app.isPackaged) {
  process.env.PI_DESKTOP_RUNTIME_ROOT ||= runtimeRootForInstallation(app.getPath("userData"), APP_ROOT);
  process.env.PI_DESKTOP_BUNDLED_ROOT ||= APP_ROOT;
}

const { AppConfigStore } = require("./app-config-store");
const { AppearanceStore } = require("./appearance-store");
const { ModelsStore } = require("./models-store");
const { ProviderAutomation } = require("./provider-automation");
const { createCodexAccountService } = require("./codex-account");
const { ResourceReloader } = require("./resource-reloader");
const { DevReloadController } = require("./dev-reloader");
const { createRestartRecoveryStore } = require("./restart-recovery");
const { PiMaintenanceRunner } = require("./pi-maintenance-runner");
const { SshManager } = require("./ssh-manager");
const { SitePublisher } = require("./site-publisher");
const { FrontendPackager } = require("./frontend-packager");
const { FrontendPublisher } = require("./frontend-publisher");
const { resolvePiCli } = require("./pi-path");
const { applyPiRuntimePatches, reportPatchFailures } = require("../../tools/pi-runtime-patches");
const { PiRpcClient } = require("./rpc-client");
const { createAgentAdapter } = require("./agent-adapter");
const { kernelConfig, resolveKernelExecutable } = require("./agent-kernels");
const { AsyncRevisionCache } = require("./async-revision-cache");
const { isChannelBusy, isChannelIdle } = require("./channel-state");
const {
  configureSessionMetadataCache,
  configureSessionKernelResolver,
  configureExternalSessionResolver,
  listSessions,
  readSessionCwd,
  sessionHasMessages,
  listMessagelessSessions,
  getAgentDir,
  getSessionsRoot,
} = require("./sessions");
const { SessionHistoryStore } = require("./session-history");
const { buildChatReferenceContext } = require("./chat-references");
const { UsageStore } = require("./usage");
const { resolveCodexSessionsRoot } = require("./codex-usage");
const { TerminalManager } = require("./terminal-manager");
const extManager = require("./extensions");
const packageConfigs = require("./package-configs");
const updater = require("./updater");
const git = require("./git");
const gitOps = require("./git-ops");
const dbManager = require("./db");
const { VisionBridge } = require("./vision-bridge");
const { registerAppIpc } = require("./app-ipc");
const { forkUserMessage, registerAgentIpc, sendCommand: sendAgentCommand } = require("./agent-ipc");
const { registerPlatformIpc } = require("./ipc-services");
const { RemoteControlManager } = require("./remote-control");
const { IdeBridge } = require("./ide-bridge");
const { ideHistoryMessages } = require("./ide-history");
const { registerIdeBridgeIpc } = require("./ide-bridge-ipc");
const { createFileAccess } = require("./file-access");
const { httpsUrl, installIpcSenderGuard, protectWindowNavigation } = require("./ipc-security");
const {
  MAX_CONSECUTIVE: AUTO_CONTINUE_MAX,
  detectPrematureEnd,
  continuePrompt,
  restartContinuePrompt,
  canScheduleRecovery,
} = require("./auto-continue");

const DEV = process.argv.includes("--dev");
const IDE_SERVICE = process.argv.includes("--ide-service");
// V8 编译缓存：pi 冷启动 ~2/3 耗在编译扩展 JS，缓存后 ~3.0s → ~1.7s。
// 子进程（RPC 频道、git AI 提交信息等）经 process.env 继承，统一生效。
if (!process.env.NODE_COMPILE_CACHE) {
  process.env.NODE_COMPILE_CACHE = path.join(
    process.env.PI_DESKTOP_RUNTIME_ROOT || app.getPath("userData"),
    "compile-cache"
  );
}

// Optional smoke-test logging: set PI_DESKTOP_SMOKE_LOG to a file path to
// record milestones + renderer console output, PI_DESKTOP_SMOKE_QUIT_MS to
// auto-quit after N ms (used by automated smoke tests without a display).
const SMOKE_LOG = process.env.PI_DESKTOP_SMOKE_LOG;
const SILENT_TEST = process.env.PI_DESKTOP_SMOKE_HIDDEN === "1"
  || (process.argv.some((arg) => arg.startsWith("--remote-debugging-port"))
    && !process.argv.includes("--show-window"));
function smokeLog(msg) {
  if (!SMOKE_LOG) return;
  try {
    fs.appendFileSync(SMOKE_LOG, `[${new Date().toISOString()}] ${msg}\n`);
  } catch {
    // ignore
  }
}

let win = null;
let agentBridgesReady = Promise.resolve();
let remoteControl = null;
let ideBridge = null;
let openProjectWith = null;
const rendererFile = path.join(__dirname, "..", "renderer", "index.html");
const fileAccess = createFileAccess({ path });
installIpcSenderGuard(ipcMain, { rendererFile, getWindow: () => win });

// ---------------------------------------------------------------------------
// Small persisted config (projects, pinned sessions, last cwd)
// ---------------------------------------------------------------------------

const emptyProjectCwd = path.join(app.getPath("userData"), "empty-project");
fs.mkdirSync(emptyProjectCwd, { recursive: true });
const configStore = new AppConfigStore(
  path.join(app.getPath("userData"), "pi-desktop-config.json"),
  process.cwd(),
  { excludedProjects: [emptyProjectCwd] }
);
configureSessionMetadataCache(path.join(app.getPath("userData"), "session-metadata-v1.json"));
configureSessionKernelResolver((file) => configStore.getSessionKernel(file));
configureExternalSessionResolver(() => configStore.getCodexSessions());
const appearanceStore = new AppearanceStore({
  configStore,
  assetDir: path.join(app.getPath("userData"), "appearance"),
});
const loadConfig = () => configStore.read();
const saveConfig = (config) => configStore.write(config);
const getAgentKernel = () => kernelConfig(loadConfig().agentKernel);
const getAgentKernelStatus = () => {
  const kernel = getAgentKernel();
  if (kernel.id === "pi") return { kernel, available: !!resolvePiCli(), executable: resolvePiCli() || null, error: null };
  try {
    const executable = resolveKernelExecutable(kernel);
    return { kernel, available: true, executable, error: null };
  } catch (error) {
    return { kernel, available: false, executable: null, error: String(error && error.message ? error.message : error) };
  }
};
const validateAgentKernel = (value) => {
  const next = kernelConfig(value);
  if (next.id !== "pi") resolveKernelExecutable(next);
  return next;
};
const saveAgentKernel = (value) => {
  const next = validateAgentKernel(value);
  configStore.update((config) => { config.agentKernel = next; });
  return next;
};
const rememberCwd = (cwd) => configStore.rememberCwd(cwd);
const getPinned = () => configStore.getPinned();
const getProjectState = () => configStore.getProjectState();
const getProjects = () => configStore.getProjects();
const restartRecoveryStore = createRestartRecoveryStore({
  fs,
  path,
  file: path.join(app.getPath("userData"), "pi-desktop-restart-recovery.json"),
  sessionsRoot: getSessionsRoot(),
});
let startupRecoveryReady = Promise.resolve();
let startupRecoveryResult = { restored: [], failed: [] };
const modelsStore = new ModelsStore(getAgentDir());
const providerAutomation = new ProviderAutomation({ appRoot: APP_ROOT });
const codexAccount = createCodexAccountService({
  resolvePiCli,
  getAgentDir,
  openExternal: (url) => {
    const external = httpsUrl(url);
    if (!external) throw new Error("登录地址必须使用 HTTPS");
    return shell.openExternal(external);
  },
  onDeviceCode: (event) => sendToRenderer("pi:event", {
    type: "__codex_device_code__",
    userCode: event.userCode,
    verificationUri: event.verificationUri,
  }),
});
const readModelsConfig = () => modelsStore.read();
const visionBridge = new VisionBridge({ readModelsConfig });

// ---------------------------------------------------------------------------
// Window
// ---------------------------------------------------------------------------

function createWindow() {
  win = new BrowserWindow({
    width: 1400,
    height: 880,
    minWidth: 1000,
    minHeight: 640,
    backgroundColor: "#0c0c0e",
    title: "PI Desktop",
    icon: path.join(__dirname, "..", "..", "assets", "icon.ico"), // 任务栏/窗口图标，与左上角 π 标识一致
    frame: false, // custom titlebar
    show: !SILENT_TEST, // 自动化测试默认隐藏窗口，不打扰用户
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
      paintWhenInitiallyHidden: true,
      autoplayPolicy: "no-user-gesture-required", // 完成提示音无需用户手势
    },
  });

  protectWindowNavigation(win.webContents, {
    rendererFile,
    openExternal: (url) => shell.openExternal(url),
  });
  win.loadFile(rendererFile, {
    hash: process.env.PI_DESKTOP_SMOKE_PROMPT
      ? "smoke:" + encodeURIComponent(process.env.PI_DESKTOP_SMOKE_PROMPT)
      : "",
  });
  if (DEV) win.webContents.openDevTools({ mode: "detach" });

  smokeLog("window created");
  win.webContents.on("did-finish-load", () => {
    smokeLog("did-finish-load");
    const smokeTheme = process.env.PI_DESKTOP_SMOKE_THEME;
    if (smokeTheme) {
      win.webContents.executeJavaScript(
        `document.documentElement.dataset.theme = ${JSON.stringify(smokeTheme)};`
      );
    }
  });
  win.webContents.on("did-fail-load", (_e, code, desc) => smokeLog(`did-fail-load ${code} ${desc}`));

  win.webContents.on("console-message", (_e, level, message) => {
    if (DEV) console.log("[renderer]", message);
    if (SMOKE_LOG) smokeLog(`[renderer:${level}] ${message}`);
  });
  win.webContents.on("render-process-gone", (_e, details) => {
    console.error("[renderer gone]", details);
  });

  win.on("focus", () => {
    if (win && !win.isDestroyed()) win.flashFrame(false); // 聚焦后停止任务栏闪烁
  });
  const windowId = win.webContents.id;
  win.on("closed", () => {
    fileAccess.clear(windowId);
    win = null;
    if (remoteControl) remoteControl.stopPairing();
    killAllChannels();
    terminalManager.killAll();
  });
}

// ---------------------------------------------------------------------------
// Git 标签的仓库上下文：主窗口同一时刻只展示一个 Git 标签，渲染层切换标签时
// 经 gitproj:setContext 绑定该标签的仓库目录；未绑定则回落到当前项目 cwd。
// ---------------------------------------------------------------------------

const contextCwds = new Map(); // webContents.id -> Git 标签绑定的仓库目录

function sendToRenderer(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

const terminalManager = new TerminalManager({
  pty: require("node-pty"),
  fs,
  path,
  platform: process.platform,
  env: process.env,
  homeDir: app.getPath("home"),
});
terminalManager.registerIpc(ipcMain);

const credentialCodec = {
  encrypt(value) {
    if (!safeStorage.isEncryptionAvailable()) throw new Error("当前系统的凭据加密服务不可用，无法保存凭据");
    return safeStorage.encryptString(value).toString("base64");
  },
  decrypt(value) {
    if (!safeStorage.isEncryptionAvailable()) throw new Error("当前系统的凭据加密服务不可用");
    return safeStorage.decryptString(Buffer.from(value, "base64"));
  },
};

// 数据库管理（数据源 / 连接 / 驱动 / AI SQL）
dbManager.registerIpc({ loadConfig, saveConfig, sendToRenderer, secretCodec: credentialCodec });

// SSH 密码和私钥口令仅以 Electron safeStorage 密文落盘；Pi 扩展经本机令牌代理执行，
// 无法从配置、工具参数或工具结果中读取明文凭据。
const sshDataDir = path.join(app.getPath("userData"), "ssh");
const sshManager = new SshManager({
  file: path.join(sshDataDir, "connections.json"),
  dataDir: sshDataDir,
  appRoot: APP_ROOT,
  codec: credentialCodec,
  sendToRenderer,
  homeDir: app.getPath("home"),
  pickImportDirectory: async (defaultPath) => {
    const result = await dialog.showOpenDialog(win || undefined, {
      title: "选择 SSH 配置文件夹",
      defaultPath,
      properties: ["openDirectory"],
    });
    return result.canceled ? null : result.filePaths[0] || null;
  },
  pickKeyFile: async (defaultPath) => {
    const result = await dialog.showOpenDialog(win || undefined, {
      title: "选择 SSH 私钥",
      defaultPath,
      properties: ["openFile"],
    });
    return result.canceled ? null : result.filePaths[0] || null;
  },
});
sshManager.registerIpc(ipcMain);

const sitePublisher = new SitePublisher({
  listConnections: () => sshManager.listConnections(),
  resolveConnection: (reference) => sshManager.resolveConnection(reference),
  knownHostsFile: () => sshManager.knownHostsFile(),
  sshRuntime: () => sshManager.runtimeInfo(),
  loadPublishConfig: () => loadConfig().sitePublish,
  savePublishConfig: (sitePublish) => configStore.update((config) => { config.sitePublish = sitePublish; }),
  sendToRenderer,
});
const frontendPackager = new FrontendPackager({ sendToRenderer });
const frontendPublisher = new FrontendPublisher({
  listConnections: () => sshManager.listConnections(),
  resolveConnection: (reference) => sshManager.resolveConnection(reference),
  knownHostsFile: () => sshManager.knownHostsFile(),
  sshRuntime: () => sshManager.runtimeInfo(),
  loadConfig: (cwd) => (loadConfig().frontendPublish || {})[cwd],
  saveConfig: (cwd, value) => configStore.update((config) => {
    config.frontendPublish = { ...(config.frontendPublish || {}), [cwd]: value };
  }),
  sendToRenderer,
});

const { createChannelManager } = require("./channel-manager");

const channelManager = createChannelManager({
  fs,
  os,
  resolvePiCli,
  PiRpcClient,
  createAgentAdapter,
  getAgentKernel,
  getAgentKernelStatus,
  AsyncRevisionCache,
  isChannelBusy,
  isChannelIdle,
  readSessionCwd,
  getSessionsRoot: require("./sessions").getSessionsRoot,
  getCodexUsageRoot: resolveCodexSessionsRoot,
  SessionHistoryStore,
  UsageStore,
  readModelsConfig,
  rememberCwd,
  rememberSessionKernel: (file, kernel) => configStore.setSessionKernel(file, kernel),
  rememberCodexSession: (session) => configStore.setCodexSession(session),
  forgetCodexSession: (file) => configStore.removeCodexSession(file),
  getCodexSession: (file) => configStore.getCodexSessions().find((session) => session.file === file) || null,
  getSessionKernel: (file) => configStore.getSessionKernel(file)
    || (typeof file === "string" && !file.startsWith("codex-") ? "pi" : null),
  detectPrematureEnd,
  continuePrompt,
  restartContinuePrompt,
  canScheduleRecovery,
  autoContinueMax: AUTO_CONTINUE_MAX,
  sendToRenderer,
  getRpcEnvironment: () => ({
    ...sshManager.bridgeEnvironment(),
    ...dbManager.agentBridgeEnvironment(),
    ...visionBridge.environment(),
  }),
  onChannelEvent: (payload) => {
    if (!payload.ide) {
      if (remoteControl) remoteControl.forwardChannelEvent(payload);
    }
    if (ideBridge && payload.ide) ideBridge.forwardChannelEvent(payload);
  },
  smokeLog,
  dev: DEV,
  historyCacheDir: path.join(app.getPath("userData"), "session-history-index"),
});
ideBridge = new IdeBridge({
  stateFile: path.join(app.getPath("userData"), "ide-bridge.json"),
  onOpenProject: (projectRoot) => openPycharmProject(projectRoot),
  getSessions: () => listSessions(),
  getHistory: async (file, _projectRoot, cursor) => {
    const page = cursor == null
      ? await channelManager.historyStore.readInitialPage(file, { lazyTools: false })
      : await channelManager.historyStore.readOlderPage(file, cursor, { lazyTools: false });
    return {
      ...page,
      messages: ideHistoryMessages(page.messages),
    };
  },
  onNewSession: async (projectRoot) => ideSessionPayload(await channelManager.newIdeSession(projectRoot)),
  onSwitchSession: async (projectRoot, file) => ideSessionPayload(await channelManager.switchIdeSession(projectRoot, file)),
  getSessionOptions: async (projectRoot, sessionFile) => channelManager.getIdeSessionOptions(projectRoot, sessionFile),
  onSetModel: async ({ projectRoot, sessionFile, provider, modelId }) =>
    channelManager.setIdeModel(projectRoot, sessionFile, provider, modelId),
  onSetThinkingLevel: async ({ projectRoot, sessionFile, level }) =>
    channelManager.setIdeThinkingLevel(projectRoot, sessionFile, level),
  onReview: async (payload) => {
    await agentBridgesReady;
    const session = await channelManager.prepareIdeSession(payload.projectRoot, payload.sessionFile || null);
    const selection = typeof payload.code === "string" && payload.code
      ? `\n\n选中代码（${payload.language || "未知语言"}）：\n\`\`\`${payload.language || ""}\n${payload.code}\n\`\`\``
      : "";
    const location = payload.filePath
      ? `\n文件：${payload.filePath}${payload.selection ? `\n行号：${payload.selection.startLine || 1}-${payload.selection.endLine || payload.selection.startLine || 1}` : ""}`
      : "";
    return {
      ...session,
      start: async () => {
        const response = await channelManager.sendToSession(session.sessionFile, {
          type: "prompt",
          message: `${payload.prompt}${location}${selection}`,
        });
        if (!response || response.success === false) throw new Error(response && response.error || "审查请求未被接受");
      },
    };
  },
  onCancel: async ({ sessionFile }) => {
    if (!sessionFile) return;
    const response = await channelManager.sendToSession(sessionFile, { type: "abort" });
    if (!response || response.success === false) {
      throw new Error(response && response.error || "审查停止请求未被接受");
    }
  },
});

function ideSessionPayload(session) {
  return { ...session, file: session.sessionFile };
}
registerIdeBridgeIpc({ ipcMain, bridge: ideBridge });
const {
  killAllChannels,
  prepareProject,
  allChannelsIdle,
} = channelManager;
remoteControl = new RemoteControlManager({
  configStore,
  sendToRenderer,
  getSnapshot: () => channelManager.getActiveBundle(),
  getNavigation: async () => ({ projects: getProjects(), sessions: await listSessions() }),
  getPendingUi: () => channelManager.getActivePendingUi(),
  sendCommand: (command) => sendAgentCommand(channelManager, command),
  switchProject: (cwd) => channelManager.connectProject(cwd),
  switchSession: (file) => channelManager.switchToSession(file),
  editMessage: async ({ selector, message }) => {
    const result = await forkUserMessage(channelManager, fs, shell, configStore, { ...selector, discardSource: true });
    if (!result.ok) throw new Error(result.error || "编辑消息失败");
    const response = await sendAgentCommand(channelManager, { type: "prompt", message });
    if (!response || response.success === false) throw new Error(response && response.error || "重新发送消息失败");
    return response;
  },
  isActiveSession: (file) => {
    const active = channelManager.activeChannel();
    return !!active && active.sessionFile === file;
  },
  defaultRelayUrl: process.env.PI_DESKTOP_REMOTE_RELAY_URL || "",
  defaultWebUrl: process.env.PI_DESKTOP_REMOTE_WEB_URL || "",
});
remoteControl.registerIpc(ipcMain);

function openPycharmProject(projectRoot) {
  if (typeof openProjectWith !== "function") throw new Error("项目启动器尚未就绪");
  return openProjectWith({ id: "pycharm", dir: projectRoot }).then((result) => {
    if (!result || result.ok !== true) throw new Error(result && result.error || "PyCharm 启动失败");
    return result;
  });
}
const resourceReloader = new ResourceReloader(channelManager, isChannelIdle);
const devReloader = DEV
  ? new DevReloadController({
      app,
      getWindow: () => win,
      allChannelsIdle,
      watchRoots: [
        { kind: "renderer", path: path.join(APP_ROOT, "src", "renderer") },
        { kind: "main", path: path.join(APP_ROOT, "src", "main") },
        { kind: "main", path: path.join(APP_ROOT, "tools") },
        { kind: "renderer", path: path.join(APP_ROOT, "release-notes.js") },
      ],
      saveRestartRecovery: () => restartRecoveryStore.save(channelManager.runningSessions()),
      logger: (message) => console.log(`[dev] ${message}`),
    })
  : null;
const piMaintenance = new PiMaintenanceRunner({
  appRoot: APP_ROOT,
  resolveNode: () => require(path.join(__dirname, "..", "..", "tools", "node-runtime.js")).resolveNodeForSpawn(),
});

// ---------------------------------------------------------------------------
// IPC
// ---------------------------------------------------------------------------

registerAppIpc({
  ipcMain,
  app,
  BrowserWindow,
  dialog,
  clipboard,
  getWindow: () => win,
  getStartupRecoveryReady: () => startupRecoveryReady,
  getStartupRecoveryResult: () => startupRecoveryResult,
  loadConfig,
  resolvePiCli,
  getAgentKernel,
  getAgentKernelStatus,
  saveAgentKernel,
  validateAgentKernel,
  getProjects,
  getProjectState,
  configStore,
  appearanceStore,
  emptyProjectCwd,
  channelManager,
});
registerAgentIpc({
  ipcMain,
  fs,
  shell,
  configStore,
  getAgentBridgesReady: () => agentBridgesReady,
  channelManager,
  listSessions,
  getPinned,
  getProjects,
  getSessionsRoot,
  sessionHasMessages,
  buildChatReferenceContext,
});

const restartIdleChannels = () => resourceReloader.restartIdleChannels();
const platformIpc = registerPlatformIpc({
  ipcMain,
  app,
  BrowserWindow,
  clipboard,
  dialog,
  shell,
  fs,
  path,
  appRoot: APP_ROOT,
  execFile,
  spawn,
  platform: process.platform,
  getWindow: () => win,
  appearanceStore,
  extensions: extManager,
  packageConfigs,
  restartIdleChannels,
  sendToRenderer,
  git,
  gitOps,
  frontendPackager,
  frontendPublisher,
  sitePublisher,
  contextCwds,
  updater,
  restartRecoveryStore,
  channelManager,
  resolvePiCli,
  modelsStore,
  providerAutomation,
  resourceReloader,
  piMaintenance,
  codexAccount,
  fileAccess,
});
openProjectWith = platformIpc.openProjectWith;
const { checkForUpdatesAndNotify } = platformIpc;

// ---------------------------------------------------------------------------
// App lifecycle
// ---------------------------------------------------------------------------

function startAgentBridges() {
  return Promise.all([
    ideBridge.start().catch((error) => {
      smokeLog(`IDE bridge failed: ${error && error.message}`);
      console.error("[IDE bridge]", error);
    }),
    sshManager.startBridge().catch((error) => {
      smokeLog(`ssh bridge failed: ${error && error.message}`);
      console.error("[ssh bridge]", error);
    }),
    dbManager.startAgentBridge().catch((error) => {
      smokeLog(`database bridge failed: ${error && error.message}`);
      console.error("[database bridge]", error);
    }),
    visionBridge.startBridge().catch((error) => {
      smokeLog(`vision bridge failed: ${error && error.message}`);
      console.error("[vision bridge]", error);
    }),
  ]);
}

app.whenReady().then(async () => {
  if (IDE_SERVICE && !app.requestSingleInstanceLock()) {
    app.quit();
    return;
  }
  // macOS Dock 图标：BrowserWindow 的 icon 选项在 mac 上不生效，开发模式下
  // Dock 默认显示 Electron 自带图标，需用 app.dock.setIcon 显式覆盖。
  if (process.platform === "darwin" && SILENT_TEST) {
    app.setActivationPolicy("accessory");
  } else if (process.platform === "darwin") {
    const dockIcon = nativeImage.createFromPath(path.join(__dirname, "..", "..", "assets", "icon.png"));
    if (!dockIcon.isEmpty()) app.dock.setIcon(dockIcon);
  }
  if (!IDE_SERVICE) createWindow();
  const pendingRestartRecovery = IDE_SERVICE ? [] : restartRecoveryStore.take();
  if (devReloader && !IDE_SERVICE) devReloader.start();
  if (process.platform === "darwin" && SILENT_TEST) app.hide();
  agentBridgesReady = startAgentBridges();
  // 窗口、代理桥和 Pi RPC 并行启动。renderer 随后的 connectProject 会复用
  // 同一条 projectStartInflight，不会重复启动频道。
  const startupConfig = loadConfig();
  const startupCwd = startupConfig.lastCwd || process.cwd();
  let startupWarmup = Promise.resolve();
  const startupCli = resolvePiCli();
  if (startupCli) {
    reportPatchFailures(applyPiRuntimePatches(path.dirname(path.dirname(startupCli))), smokeLog);
  }
  if (startupCli && !IDE_SERVICE) {
    // 清理旧版补丁遗留的无消息空会话文件（补丁已改为「有消息才建文件」，此处一次性扫尾）
    listMessagelessSessions()
      .then((files) =>
        Promise.all(
          files.map(async (file) => {
            const channel = channelManager.pool.get(file);
            if (channel) {
              channelManager.pool.delete(file);
              channel.client.stop();
            }
            await shell.trashItem(file);
          })
        )
      )
      .then((removed) => {
        if (removed.length) smokeLog(`cleaned ${removed.length} message-less session files`);
      })
      .catch((error) => smokeLog(`empty-session cleanup failed: ${error && error.message}`));
  }
  startupRecoveryReady = IDE_SERVICE
    ? agentBridgesReady.then(() => startupRecoveryResult)
    : agentBridgesReady
      .then(() => channelManager.resumeInterruptedSessions(pendingRestartRecovery))
      .then((result) => {
        startupRecoveryResult = result;
        return result;
      });
  if (startupCli && !IDE_SERVICE) {
    startupWarmup = startupRecoveryReady
      .then(() => prepareProject(startupCwd))
      .catch((error) => smokeLog(`startup prewarm failed: ${error && error.message}`));
  }
  // 内置 pi 自愈 + 每日静默更新（绿色版不经 start.js，在这里补齐同样的引导逻辑）：
  // 可写运行时损坏时优先联网修复，断网则从包内只读 vendor/pi 种子恢复。
  if (!SILENT_TEST && !IDE_SERVICE) {
    startupWarmup.then(() => setTimeout(() => {
      piMaintenance.ensureAndUpdate().then(({ health, update }) => {
        if (health.action && health.action !== "none") {
          smokeLog(`vendored pi ${health.action}: v${health.version || "?"}`);
        }
        if (update && update.updated) smokeLog(`pi background-updated to v${update.version}`);
      }).catch((err) => {
        smokeLog(`pi bootstrap failed: ${err && err.message}`);
      });
    }, 3000));
  }
  // 自更新：启动 8 秒后首次检查，之后每 10 分钟轮询 main 分支远端
  if (!SILENT_TEST && !IDE_SERVICE) {
    setTimeout(() => checkForUpdatesAndNotify(), 8000);
    setInterval(() => checkForUpdatesAndNotify(), 10 * 60 * 1000);
  }
  const quitMs = Number(process.env.PI_DESKTOP_SMOKE_QUIT_MS || 0);
  const shotPath = process.env.PI_DESKTOP_SMOKE_SHOT;
  if (quitMs > 0 && shotPath) {
    setTimeout(() => {
      if (win && !win.isDestroyed()) {
        win.webContents.capturePage().then((img) => {
          try {
            fs.writeFileSync(shotPath, img.toPNG());
            smokeLog(`screenshot saved ${shotPath}`);
          } catch (err) {
            smokeLog(`screenshot failed ${err}`);
          }
        });
      }
    }, Math.max(quitMs - 6000, 5000));
  }
  const switchFile = process.env.PI_DESKTOP_SMOKE_SWITCH;
  if (quitMs > 0 && switchFile) {
    setTimeout(() => {
      if (win && !win.isDestroyed()) {
        smokeLog(`smoke switch ${switchFile}`);
        win.webContents.executeJavaScript(
          `window.__piSmoke && window.__piSmoke.switchTo(${JSON.stringify(switchFile)})`
        );
      }
    }, Math.max(quitMs - 55000, 20000));
  }
  const switchProject = process.env.PI_DESKTOP_SMOKE_PROJECT;
  if (quitMs > 0 && switchProject) {
    setTimeout(() => {
      if (win && !win.isDestroyed()) {
        smokeLog(`smoke project ${switchProject}`);
        win.webContents.executeJavaScript(
          `window.__piSmoke && window.__piSmoke.connectTo(${JSON.stringify(switchProject)})`
        );
      }
    }, Math.max(quitMs - 30000, 15000));
  }
  const smokeJs = process.env.PI_DESKTOP_SMOKE_JS;
  if (quitMs > 0 && smokeJs) {
    setTimeout(() => {
      if (win && !win.isDestroyed()) win.webContents.executeJavaScript(smokeJs);
    }, Math.max(quitMs - 15000, 10000));
  }
  if (quitMs > 0) {
    setTimeout(() => {
      smokeLog("smoke quit");
      app.quit();
    }, quitMs);
  }
  app.on("activate", () => {
    if (!IDE_SERVICE && BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

app.on("before-quit", () => {
  if (devReloader) devReloader.stop();
  piMaintenance.shutdown();
  frontendPackager.shutdown();
  frontendPublisher.shutdown();
  sitePublisher.shutdown();
  dbManager.shutdown();
  visionBridge.shutdown().catch(() => {});
  sshManager.shutdown().catch(() => {});
  if (remoteControl) remoteControl.shutdown();
  if (ideBridge) ideBridge.stop().catch(() => {});
  killAllChannels();
});
