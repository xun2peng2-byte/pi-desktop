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
const { errorResult } = require("./ipc-result");
const { SshManager } = require("./ssh-manager");
const { SitePublisher } = require("./site-publisher");
const { FrontendPackager } = require("./frontend-packager");
const { FrontendPublisher } = require("./frontend-publisher");
const { resolvePiCli } = require("./pi-path");
const { applySessionPersistPatch } = require("../../tools/pi-session-persist-patch");
const { applyReasoningPatch } = require("../../tools/pi-ai-reasoning-patch");
const { applyAbortCompactionPatch } = require("../../tools/pi-abort-compaction-patch");
const { applyCodexCompactionPatch } = require("../../tools/pi-codex-compaction-patch");
const { resolveChatFile } = require("./chat-files");
const { PiRpcClient } = require("./rpc-client");
const { AsyncRevisionCache } = require("./async-revision-cache");
const { isChannelBusy, isChannelIdle } = require("./channel-state");
const {
  configureSessionMetadataCache,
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
const { TerminalManager } = require("./terminal-manager");
const { launchProjectOpener, selectProjectOpenerCommand } = require("./project-openers");
const extManager = require("./extensions");
const updater = require("./updater");
const git = require("./git");
const gitOps = require("./git-ops");
const dbManager = require("./db");
const { VisionBridge } = require("./vision-bridge");
const {
  MAX_CONSECUTIVE: AUTO_CONTINUE_MAX,
  detectPrematureEnd,
  continuePrompt,
  restartContinuePrompt,
  canScheduleRecovery,
} = require("./auto-continue");

const DEV = process.argv.includes("--dev");
const BUNDLE_MUTATING_COMMANDS = new Set([
  "prompt",
  "bash",
  "compact",
  "set_model",
  "cycle_model",
  "set_thinking_level",
  "cycle_thinking_level",
  "set_session_name",
  "set_auto_compaction",
  "set_auto_retry",
]);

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
const appearanceStore = new AppearanceStore({
  configStore,
  assetDir: path.join(app.getPath("userData"), "appearance"),
});
const loadConfig = () => configStore.read();
const saveConfig = (config) => configStore.write(config);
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
  openExternal: (url) => shell.openExternal(url),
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

  win.loadFile(path.join(__dirname, "..", "renderer", "index.html"), {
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

  win.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: "deny" };
  });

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
  win.on("closed", () => {
    win = null;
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

// 数据库管理（数据源 / 连接 / 驱动 / AI SQL）
dbManager.registerIpc({ loadConfig, saveConfig, sendToRenderer });

// SSH 密码和私钥口令仅以 Electron safeStorage 密文落盘；Pi 扩展经本机令牌代理执行，
// 无法从配置、工具参数或工具结果中读取明文凭据。
const sshDataDir = path.join(app.getPath("userData"), "ssh");
const sshManager = new SshManager({
  file: path.join(sshDataDir, "connections.json"),
  dataDir: sshDataDir,
  appRoot: APP_ROOT,
  codec: {
    encrypt(value) {
      if (!safeStorage.isEncryptionAvailable()) throw new Error("当前系统的凭据加密服务不可用，无法保存 SSH 凭据");
      return safeStorage.encryptString(value).toString("base64");
    },
    decrypt(value) {
      if (!safeStorage.isEncryptionAvailable()) throw new Error("当前系统的凭据加密服务不可用");
      return safeStorage.decryptString(Buffer.from(value, "base64"));
    },
  },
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
  AsyncRevisionCache,
  isChannelBusy,
  isChannelIdle,
  readSessionCwd,
  getSessionsRoot: require("./sessions").getSessionsRoot,
  SessionHistoryStore,
  UsageStore,
  readModelsConfig,
  rememberCwd,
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
  smokeLog,
  dev: DEV,
  historyCacheDir: path.join(app.getPath("userData"), "session-history-index"),
});
const {
  activeChannel,
  clearPromptPending,
  markPromptPending,
  resetAutoContinue,
  pushPoolStatus,
  poolStatus,
  reapPool,
  killAllChannels,
  prepareProject,
  connectProject,
  switchToSession,
  newSession,
  forkFromUserMessage,
  historyStore,
  usageStore,
  pool,
  allChannelsIdle,
} = channelManager;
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

const { registerAppearanceIpc } = require("./appearance-ipc");
registerAppearanceIpc({ ipcMain, store: appearanceStore });

ipcMain.handle("app:init", async () => {
  await startupRecoveryReady;
  const cfg = loadConfig();
  const cliPath = resolvePiCli();
  const projectState = getProjectState();
  return {
    piFound: !!cliPath,
    cliPath,
    cwd: cfg.lastCwd || process.cwd(),
    emptyProjectCwd,
    recentCwds: cfg.recentCwds || [],
    projects: projectState.projects,
    pinnedProjects: projectState.pinnedProjects,
    appearance: appearanceStore.getState({ includeImageData: false }),
    home: app.getPath("home"),
    versions: { electron: process.versions.electron, node: process.versions.node },
    restartRecovery: startupRecoveryResult,
  };
});

ipcMain.handle("folder:pick", async (e) => {
  const parent = BrowserWindow.fromWebContents(e.sender) || win;
  const result = await dialog.showOpenDialog(parent, {
    title: "选择项目文件夹",
    defaultPath:
      channelManager.getCurrentCwd() && channelManager.getCurrentCwd() !== emptyProjectCwd
        ? channelManager.getCurrentCwd()
        : app.getPath("home"),
    properties: ["openDirectory", "createDirectory"],
  });
  if (result.canceled || !result.filePaths[0]) return null;
  return result.filePaths[0];
});



ipcMain.handle("pi:connect", async (_e, cwd) => {
  try {
    await agentBridgesReady;
    return { ok: true, data: await connectProject(cwd) };
  } catch (err) {
    return errorResult(err);
  }
});

ipcMain.handle("pi:prepareProject", async (_e, cwd) => {
  try {
    await agentBridgesReady;
    return { ok: true, ...(await prepareProject(cwd)) };
  } catch (err) {
    return errorResult(err);
  }
});

ipcMain.handle("pi:cancelPrepareProject", (_e, cwd) => ({
  ok: true,
  ...channelManager.cancelPrepareProject(cwd),
}));

ipcMain.handle("pi:switchSession", async (_e, file) => {
  try {
    return { ok: true, data: await switchToSession(file) };
  } catch (err) {
    return errorResult(err);
  }
});

ipcMain.handle("pi:newSession", async () => {
  try {
    return { ok: true, ...(await newSession()) };
  } catch (err) {
    return errorResult(err);
  }
});

ipcMain.handle("pi:forkUserMessage", async (_e, selector) => {
  try {
    const result = await forkFromUserMessage(selector || {});
    let warning = "";
    let sourceDiscarded = false;
    if (selector && selector.discardSource === true && result.sourceFile) {
      try {
        if (fs.existsSync(result.sourceFile)) await shell.trashItem(result.sourceFile);
        configStore.setPinned(result.sourceFile, false);
        historyStore.invalidate(result.sourceFile);
        sourceDiscarded = true;
      } catch (error) {
        warning = `已切换到新的会话分支，但原会话移入回收站失败：${String(error && error.message ? error.message : error)}`;
      }
    }
    return { ok: true, ...result, warning, sourceDiscarded };
  } catch (error) {
    return errorResult(error);
  }
});

ipcMain.handle("pi:cmd", async (_e, cmd) => {
  const channel = activeChannel();
  if (!channel || channel.dead || !channel.client.running) {
    return { type: "response", success: false, error: "pi 进程未运行" };
  }
  const isPrompt = !!(cmd && cmd.type === "prompt");
  try {
    // prompt 写入到 agent_start 之间也视为运行中，防止快速切换时被空闲回收。
    if (isPrompt) {
      resetAutoContinue(channel);
      markPromptPending(channel);
      pushPoolStatus();
    }
    const response = await channel.client.sendCommand(cmd);
    if (response && response.success && cmd && BUNDLE_MUTATING_COMMANDS.has(cmd.type)) {
      channel.bundleCache.invalidate();
      if (cmd.type === "set_model" || cmd.type === "cycle_model") channel.extrasPromise = null;
    }
    if (isPrompt && (!response || response.success === false)) {
      clearPromptPending(channel);
      pushPoolStatus();
      reapPool();
    }
    return response;
  } catch (err) {
    if (isPrompt) {
      clearPromptPending(channel);
      pushPoolStatus();
      reapPool();
    }
    return {
      type: "response",
      success: false,
      error: String(err && err.message ? err.message : err),
      ...(err && err.cancelled ? { cancelled: true } : {}),
      ...(err && err.stale ? { stale: true } : {}),
    };
  }
});

ipcMain.handle("sessions:list", async () => {
  try {
    return { ok: true, sessions: await listSessions(), pinned: getPinned() };
  } catch (err) {
    return { ok: false, error: String(err && err.message ? err.message : err), sessions: [], pinned: [] };
  }
});

ipcMain.handle("references:buildChatContext", async (_e, references) => {
  try {
    const listSkills = async () => {
      const channel = activeChannel();
      if (!channel || channel.dead || !channel.client.running) return [];
      const response = await channel.client.sendCommand({ type: "get_commands" }, { timeoutMs: 10000 });
      if (!response.success) return [];
      return (response.data.commands || [])
        .filter((command) => command && command.source === "skill" && command.name)
        .map((command) => ({
          target: command.name,
          label: command.name.startsWith("skill:") ? command.name.slice("skill:".length) : command.name,
          description: command.description || "",
          path: command.sourceInfo && command.sourceInfo.path || "",
        }));
    };
    return {
      ok: true,
      ...(await buildChatReferenceContext(references, { listSessions, getProjects, listSkills, historyStore })),
    };
  } catch (err) {
    return { ok: false, error: String(err && err.message ? err.message : err), references: [], context: "" };
  }
});

ipcMain.handle("sessions:historyPage", async (_e, file, cursor) => {
  const active = activeChannel();
  if (!active || active.dead || active.sessionFile !== file) {
    return { ok: false, error: "会话已切换，历史分页请求已失效" };
  }
  try {
    return { ok: true, page: await historyStore.readOlderPage(file, cursor) };
  } catch (err) {
    return { ok: false, error: String(err && err.message ? err.message : err) };
  }
});

ipcMain.handle("sessions:initialHistory", async (_e, file) => {
  try {
    const root = path.resolve(getSessionsRoot());
    const target = typeof file === "string" ? path.resolve(file) : "";
    if (!target || (target !== root && !target.startsWith(`${root}${path.sep}`))) {
      throw new TypeError("会话历史路径无效");
    }
    return { ok: true, page: await historyStore.readInitialPage(target) };
  } catch (err) {
    return { ok: false, error: String(err && err.message ? err.message : err) };
  }
});

ipcMain.handle("sessions:prepareHistory", async (_e, file) => {
  try {
    const root = path.resolve(getSessionsRoot());
    const target = typeof file === "string" ? path.resolve(file) : "";
    if (!target || (target !== root && !target.startsWith(`${root}${path.sep}`))) {
      throw new TypeError("会话历史路径无效");
    }
    return { ok: true, ...(await historyStore.prepare(file)) };
  } catch (err) {
    return { ok: false, error: String(err && err.message ? err.message : err) };
  }
});

ipcMain.handle("sessions:historyMessage", async (_e, file, entryId) => {
  const active = activeChannel();
  if (!active || active.dead || active.sessionFile !== file) {
    return { ok: false, error: "会话已切换，工具输出请求已失效" };
  }
  try {
    return { ok: true, message: await historyStore.readMessage(file, entryId) };
  } catch (err) {
    return { ok: false, error: String(err && err.message ? err.message : err) };
  }
});

ipcMain.handle("sessions:subagent", async (_e, file, toolCallId) => {
  try {
    if (typeof file !== "string" || typeof toolCallId !== "string") throw new TypeError("子代理请求无效");
    const known = await listSessions();
    const normalized = path.resolve(file);
    if (!known.some((session) => path.resolve(session.file) === normalized)) {
      throw new Error("子代理所属会话不存在");
    }
    return { ok: true, exchange: await historyStore.readToolExchange(file, toolCallId) };
  } catch (err) {
    return { ok: false, error: String(err && err.message ? err.message : err) };
  }
});

// ---------------------------------------------------------------------------
// 自定义供应商与模型（~/.pi/agent/models.json）
// pi 进程只在启动时读取 models.json，因此保存后热重启空闲频道让配置立即生效
// ---------------------------------------------------------------------------


const restartIdleChannels = () => resourceReloader.restartIdleChannels();

ipcMain.handle("pool:status", () => poolStatus());

ipcMain.handle("usage:query", async (_e, filters) => {
  try {
    return { ok: true, data: await usageStore.query(filters || {}) };
  } catch (err) {
    return { ok: false, error: String(err && err.message ? err.message : err) };
  }
});

const { registerExtensionsIpc } = require("./extensions-ipc");
registerExtensionsIpc({
  ipcMain,
  shell,
  extensions: extManager,
  reloadResources: restartIdleChannels,
  sendToRenderer,
});

const { registerGitIpc } = require("./git-ipc");
registerGitIpc({
  ipcMain,
  app,
  git,
  operations: gitOps,
  packager: frontendPackager,
  frontendPublisher,
  publisher: sitePublisher,
  contextCwds,
  getCwd: (webContents) =>
    contextCwds.get(webContents.id) || channelManager.getCurrentCwd() || process.cwd(),
});

const { UpdateController } = require("./update-controller");
const { registerRuntimeIpc } = require("./runtime-ipc");

const updateController = new UpdateController({
  app,
  ipcMain,
  updater,
  sendToRenderer,
  killAllChannels,
  saveRestartRecovery: () => restartRecoveryStore.save(channelManager.runningSessions()),
});
updateController.registerIpc();
registerRuntimeIpc({
  ipcMain,
  app,
  resolvePiCli,
  modelsStore,
  providerAutomation,
  resourceReloader,
  piMaintenance,
  sendToRenderer,
  channelManager,
  codexAccount,
});
const checkForUpdatesAndNotify = (options) => updateController.check(options);

ipcMain.handle("sessions:setPinned", (_e, file, pinned) => configStore.setPinned(file, pinned));

ipcMain.handle("sessions:delete", async (_e, file) => {
  try {
    // 若在进程池中，先停掉对应进程
    const channel = pool.get(file);
    if (channel) {
      pool.delete(file);
      channel.client.stop();
    }
    // 文件可能从未落盘（pi 首条助手消息才写盘），不存在时视为已删除
    if (fs.existsSync(file)) await shell.trashItem(file);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: String(err && err.message ? err.message : err) };
  }
});

// 空会话自动清理：仅当会话没有任何消息时才删除（文件未落盘则只清池子）。
// 渲染端只在离开会话（prev != current）或用户主动关闭标签时调用；
// 有消息的会话由 sessionHasMessages 兜底保护，即使频道仍挂在该文件上也会先 stop。
ipcMain.handle("sessions:deleteIfEmpty", async (_e, file) => {
  try {
    if (typeof file !== "string" || !file) return { ok: false, error: "bad file" };
    if (!fs.existsSync(file)) return { ok: true, deleted: false }; // 从未落盘：磁盘上本就不存在
    if (await sessionHasMessages(file)) return { ok: true, deleted: false };
    const channel = pool.get(file);
    if (channel) {
      pool.delete(file);
      channel.client.stop();
    }
    await shell.trashItem(file);
    return { ok: true, deleted: true };
  } catch (err) {
    return { ok: false, error: String(err && err.message ? err.message : err) };
  }
});

const { registerFileIpc } = require("./files-ipc");
registerFileIpc({
  ipcMain,
  shell,
  path,
  resolveChatFile,
  clipboard,
  fs,
  dialog,
  BrowserWindow,
  getWindow: () => win,
  getCurrentCwd: () => channelManager.getCurrentCwd(),
});

// ---------------------------------------------------------------------------
// Window controls (custom titlebar)
// ---------------------------------------------------------------------------

ipcMain.handle("window:minimize", () => {
  if (win) win.minimize();
});
ipcMain.handle("window:maximize", () => {
  if (!win) return;
  if (win.isMaximized()) win.unmaximize();
  else win.maximize();
});
ipcMain.handle("window:close", () => {
  if (win) win.close();
});
ipcMain.handle("window:flash", () => {
  // 任务完成时窗口不在前台 → 闪烁任务栏图标提醒
  if (win && !win.isDestroyed() && !win.isFocused()) win.flashFrame(true);
});

// ---------------------------------------------------------------------------
// Projects (Codex-style multi-project sidebar)
// ---------------------------------------------------------------------------

ipcMain.handle("projects:list", () => getProjects());

ipcMain.handle("projects:state", () => getProjectState());

ipcMain.handle("projects:add", (_e, project) => configStore.addProject(project));

ipcMain.handle("projects:remove", (_e, project) => configStore.removeProject(project));

ipcMain.handle("projects:setPinned", (_e, project, pinned) =>
  configStore.setProjectPinned(project, !!pinned)
);

ipcMain.handle("projects:reorder", (_e, projects) => configStore.reorderProjects(projects));

const { registerProjectOpenerIpc } = require("./project-openers-ipc");
registerProjectOpenerIpc({
  ipcMain,
  app,
  fs,
  path,
  execFile,
  spawn,
  selectProjectOpenerCommand,
  launchProjectOpener,
});

ipcMain.handle("clipboard:writeText", (_e, text) => {
  if (typeof text !== "string") return { ok: false };
  clipboard.writeText(text);
  return { ok: true };
});

// ---------------------------------------------------------------------------
// App lifecycle
// ---------------------------------------------------------------------------

function startAgentBridges() {
  return Promise.all([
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
  // macOS Dock 图标：BrowserWindow 的 icon 选项在 mac 上不生效，开发模式下
  // Dock 默认显示 Electron 自带图标，需用 app.dock.setIcon 显式覆盖。
  if (process.platform === "darwin" && SILENT_TEST) {
    app.setActivationPolicy("accessory");
  } else if (process.platform === "darwin") {
    const dockIcon = nativeImage.createFromPath(path.join(__dirname, "..", "..", "assets", "icon.png"));
    if (!dockIcon.isEmpty()) app.dock.setIcon(dockIcon);
  }
  createWindow();
  const pendingRestartRecovery = restartRecoveryStore.take();
  if (devReloader) devReloader.start();
  if (process.platform === "darwin" && SILENT_TEST) app.hide();
  agentBridgesReady = startAgentBridges();
  // 窗口、代理桥和 Pi RPC 并行启动。renderer 随后的 connectProject 会复用
  // 同一条 projectStartInflight，不会重复启动频道。
  const startupConfig = loadConfig();
  const startupCwd = startupConfig.lastCwd || process.cwd();
  let startupWarmup = Promise.resolve();
  const startupCli = resolvePiCli();
  if (startupCli) {
    // 启动即应用「发送即落盘」补丁：确保首个 RPC 频道就在已打补丁的 pi 上运行。
    const startupPatch = applySessionPersistPatch(path.dirname(path.dirname(startupCli)));
    if (!startupPatch.ok) smokeLog(`session persist patch skipped: ${startupPatch.reason}`);
    const startupReasoningPatch = applyReasoningPatch(path.dirname(path.dirname(startupCli)));
    if (!startupReasoningPatch.ok) smokeLog(`reasoning strip patch skipped: ${startupReasoningPatch.reason}`);
    const startupAbortCompactionPatch = applyAbortCompactionPatch(path.dirname(path.dirname(startupCli)));
    if (!startupAbortCompactionPatch.ok) smokeLog(`abort_compaction patch skipped: ${startupAbortCompactionPatch.reason}`);
    const startupCodexCompactionPatch = applyCodexCompactionPatch(path.dirname(path.dirname(startupCli)));
    if (!startupCodexCompactionPatch.ok) smokeLog(`Codex remote compaction patch skipped: ${startupCodexCompactionPatch.reason}`);
    // 清理旧版补丁遗留的无消息空会话文件（补丁已改为「有消息才建文件」，此处一次性扫尾）
    listMessagelessSessions()
      .then((files) =>
        Promise.all(
          files.map(async (file) => {
            const channel = pool.get(file);
            if (channel) {
              pool.delete(file);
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
  startupRecoveryReady = agentBridgesReady
    .then(() => channelManager.resumeInterruptedSessions(pendingRestartRecovery))
    .then((result) => {
      startupRecoveryResult = result;
      return result;
    });
  if (startupCli) {
    startupWarmup = startupRecoveryReady
      .then(() => prepareProject(startupCwd))
      .catch((error) => smokeLog(`startup prewarm failed: ${error && error.message}`));
  }
  // 内置 pi 自愈 + 每日静默更新（绿色版不经 start.js，在这里补齐同样的引导逻辑）：
  // 可写运行时损坏时优先联网修复，断网则从包内只读 vendor/pi 种子恢复。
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
  // 自更新：启动 8 秒后首次检查，之后每 10 分钟轮询 main 分支远端
  setTimeout(() => checkForUpdatesAndNotify(), 8000);
  setInterval(() => checkForUpdatesAndNotify(), 10 * 60 * 1000);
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
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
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
  killAllChannels();
});
