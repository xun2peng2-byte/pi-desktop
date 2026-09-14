"use strict";

const { app, BrowserWindow, ipcMain, dialog, shell, clipboard, nativeImage, safeStorage, session, Notification } = require("electron");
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

const { AppConfigStore, usableProjectCwd } = require("./app-config-store");
const { compileCacheKey, piVersionForCli, pruneCompileCaches, resolveCompileCachePath } = require("./compile-cache");
const { resolvedVersion: resolvedNodeRuntimeVersion } = require("../../tools/node-runtime");
const { applyPendingSessionMigration, remapSessionPath } = require("./session-storage");
const { AppearanceStore } = require("./appearance-store");
const { ModelsStore } = require("./models-store");
const { ProviderAutomation } = require("./provider-automation");
const { createCodexAccountService } = require("./codex-account");
const { ResourceReloader } = require("./resource-reloader");
const { DevReloadController } = require("./dev-reloader");
const { createRestartRecoveryStore } = require("./restart-recovery");
const { PiMaintenanceRunner } = require("./pi-maintenance-runner");
const { SshManager } = require("./ssh-manager");
const bashRuntime = require("./bash-runtime");
const { SitePublisher } = require("./site-publisher");
const { FrontendPackager } = require("./frontend-packager");
const { FrontendPublisher } = require("./frontend-publisher");
const { resolvePiCli } = require("./pi-path");
const { applyPiRuntimePatches, reportPatchFailures } = require("../../tools/pi-runtime-patches");
const { PiRpcClient } = require("./rpc-client");
const { createAgentAdapter } = require("./agent-adapter");
const { kernelConfig, resolveKernelExecutable, buildKernelLaunch, kernelForVirtualSession, probeKernelVersion, virtualSessionFile } = require("./agent-kernels");
const { listDshSessions } = require("./dsh-acp");
const { AsyncRevisionCache } = require("./async-revision-cache");
const { isChannelBusy, isChannelIdle } = require("./channel-state");
const {
  configureSessionMetadataCache,
  configureSessionKernelResolver,
  configureExternalSessionResolver,
  listSessions,
  searchSessionContents,
  readSessionCwd,
  sessionHasMessages,
  listMessagelessSessions,
  getAgentDir,
  getSessionsRoot,
  configureSessionStorageRoot,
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
const { BrowserManager } = require("./browser-manager");
const { ImageGenerationBridge } = require("./image-generation-bridge");
const { registerAppIpc } = require("./app-ipc");
const { forkUserMessage, registerAgentIpc, sendCommand: sendAgentCommand } = require("./agent-ipc");
const { registerPlatformIpc } = require("./ipc-services");
const { RemoteControlManager } = require("./remote-control");
const { createFileAccess } = require("./file-access");
const { httpsUrl, installIpcSenderGuard, protectWindowNavigation } = require("./ipc-security");
const { createStartupState, startAppLifecycle } = require("./app-lifecycle");
const {
  MAX_CONSECUTIVE: AUTO_CONTINUE_MAX,
  detectPrematureEnd,
  continuePrompt,
  restartContinuePrompt,
  canScheduleRecovery,
} = require("./auto-continue");

const DEV = process.argv.includes("--dev");
// V8 编译缓存：pi 冷启动 ~2/3 耗在编译扩展 JS，缓存后 ~3.0s → ~1.7s。
// 子进程（RPC 频道、git AI 提交信息等）经 process.env 继承，统一生效。
// 目录按「Node 版本 + pi 版本」共享，换安装路径不再冷启动。
const COMPILE_CACHE_KEY = compileCacheKey({
  nodeVersion: resolvedNodeRuntimeVersion(),
  piVersion: piVersionForCli(resolvePiCli()),
});
process.env.NODE_COMPILE_CACHE = resolveCompileCachePath({
  userData: app.getPath("userData"),
  key: COMPILE_CACHE_KEY,
});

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
const windows = new Set(); // 主窗口 + 拆分出去的小窗：共享同一频道池与后端
const startup = createStartupState();
let remoteControl = null;
let openProjectWith = null;
const rendererFile = path.join(__dirname, "..", "renderer", "index.html");
const fileAccess = createFileAccess({ path });
installIpcSenderGuard(ipcMain, { rendererFile, getWindow: () => win, getWindows: () => [...windows] });

// ---------------------------------------------------------------------------
// Small persisted config (projects, pinned sessions, last cwd)
// ---------------------------------------------------------------------------

const emptyProjectCwd = path.join(app.getPath("userData"), "empty-project");
fs.mkdirSync(emptyProjectCwd, { recursive: true });
const configStore = new AppConfigStore(
  path.join(app.getPath("userData"), "pi-desktop-config.json"),
  emptyProjectCwd,
  { excludedProjects: [emptyProjectCwd] }
);
const sessionStorageResult = applyPendingSessionMigration(configStore);
configureSessionMetadataCache(path.join(app.getPath("userData"), "session-metadata-v1.json"));
configureSessionStorageRoot(configStore.getSessionStorageDir());
configureSessionKernelResolver((file) => configStore.getSessionKernel(file));
configureExternalSessionResolver(() => [...configStore.getCodexSessions(), ...configStore.getDshSessions()]);
const appearanceStore = new AppearanceStore({
  configStore,
  assetDir: path.join(app.getPath("userData"), "appearance"),
});
const loadConfig = () => configStore.read();
// 上次打开的项目目录若已不存在（换机迁移、目录被删、外接盘未挂载），启动时回退到
// 空项目：拿失效目录去启动 pi 只会得到误导性的 "spawn node.exe ENOENT"。
const resolveStartupCwd = () => usableProjectCwd(loadConfig().lastCwd, emptyProjectCwd);
const saveConfig = (config) => configStore.write(config);
// sessionKernels 只增不减（失效条目占 94%）会让每次列会话的整份配置读写不断变重：启动后台清理。
setImmediate(() => {
  configStore.pruneMissingSessionKernels()
    .then((removed) => { if (removed) smokeLog(`pruned ${removed} stale session kernel entries`); })
    .catch((error) => console.warn(`[pi-desktop] 清理失效会话记录失败: ${error && error.message ? error.message : error}`));
  const reclaimed = pruneCompileCaches({
    userData: app.getPath("userData"),
    currentDir: process.env.NODE_COMPILE_CACHE,
    log: smokeLog,
  });
  if (reclaimed) smokeLog(`removed ${reclaimed} stale compile caches`);
});
const { detectProxyUrl, proxyEnvForUrl, applyProcessProxy, clearProcessProxy } = require("./system-proxy");
const SYSTEM_PROXY_PRELOAD = path.join(__dirname, "system-proxy.js");
let systemProxyUrl = typeof configStore.read().systemProxyUrl === "string" ? configStore.read().systemProxyUrl : null;
const getSystemProxyEnabled = () => configStore.read().systemProxyEnabled === true;
const getSystemProxyUrl = () => systemProxyUrl;
const systemProxyEnvironment = () => getSystemProxyEnabled() && systemProxyUrl
  ? proxyEnvForUrl(systemProxyUrl)
  : {};
const configureElectronProxy = (url) => {
  if (!url) return session.defaultSession.setProxy({ mode: "direct" });
  const parsed = new URL(url);
  const port = Number(parsed.port) || 80;
  const rule = `${parsed.hostname}:${port}`;
  return session.defaultSession.setProxy({
    proxyRules: `http=${rule};https=${rule}`,
    proxyBypassRules: "localhost,127.0.0.1,::1",
  });
};
const configureSystemProxy = async () => {
  if (!getSystemProxyEnabled()) {
    clearProcessProxy();
    await session.defaultSession.setProxy({ mode: "direct" });
    return;
  }
  const url = await detectProxyUrl();
  if (!url) {
    systemProxyUrl = null;
    configStore.update((config) => { config.systemProxyEnabled = false; config.systemProxyUrl = null; });
    clearProcessProxy();
    await session.defaultSession.setProxy({ mode: "direct" });
    return;
  }
  systemProxyUrl = url;
  configStore.update((config) => { config.systemProxyEnabled = true; config.systemProxyUrl = url; });
  applyProcessProxy(url, { preloadPath: SYSTEM_PROXY_PRELOAD });
  await configureElectronProxy(url);
};
const setSystemProxy = async (enabled) => {
  if (enabled === true) {
    const url = await detectProxyUrl();
    if (!url) throw new Error("未检测到本机代理（已检查环境变量、系统代理与 127.0.0.1 常用端口），请先启动 Clash/Mihomo");
    systemProxyUrl = url;
    applyProcessProxy(url, { preloadPath: SYSTEM_PROXY_PRELOAD });
    await configureElectronProxy(url);
    await session.defaultSession.closeAllConnections();
    configStore.update((config) => { config.systemProxyEnabled = true; config.systemProxyUrl = url; });
    channelManager.restartForProxy();
    return { enabled: true, url };
  }
  systemProxyUrl = null;
  clearProcessProxy();
  await session.defaultSession.setProxy({ mode: "direct" });
  await session.defaultSession.closeAllConnections();
  configStore.update((config) => { config.systemProxyEnabled = false; config.systemProxyUrl = null; });
  channelManager.restartForProxy();
  return { enabled: false, url: null };
};
const getAgentKernel = () => kernelConfig(loadConfig().agentKernel);
// DeepSeek Harness 的 CLI 路径单独持久化：切到 Pi/Codex 时 agentKernel.path 会换成别的内核的
// 路径，不能拿它当 dsh 的配置源（Codex 曾经踩过这个坑，见 agent-kernels 的候选路径注释）。
const getDshPath = () => {
  const value = loadConfig().dshPath;
  return typeof value === "string" ? value.trim() : "";
};
const getDshKernel = () => ({ id: "dsh", path: getDshPath() });
const getAgentKernelStatus = () => {
  const kernel = getAgentKernel();
  if (kernel.id === "pi") return { kernel, available: !!resolvePiCli(), executable: resolvePiCli() || null, error: null };
  try {
    const source = kernel.id === "dsh" && !kernel.path ? getDshKernel() : kernel;
    const executable = resolveKernelExecutable(source);
    return { kernel: { ...kernel, path: source.path }, available: true, executable, error: null };
  } catch (error) {
    return { kernel, available: false, executable: null, error: String(error && error.message ? error.message : error) };
  }
};
const validateAgentKernel = (value) => {
  const next = kernelConfig(value);
  if (next.id === "dsh" && !next.path) next.path = getDshPath();
  if (next.id !== "pi") resolveKernelExecutable(next);
  return next;
};
const saveAgentKernel = (value) => {
  const next = validateAgentKernel(value);
  configStore.update((config) => {
    config.agentKernel = next;
    if (next.id === "dsh" && next.path) config.dshPath = next.path;
  });
  return next;
};
const saveDshPath = (value) => {
  const next = String(value || "").trim();
  if (next) resolveKernelExecutable({ id: "dsh", path: next });
  configStore.update((config) => {
    config.dshPath = next;
    if (kernelConfig(config.agentKernel).id === "dsh") config.agentKernel = { id: "dsh", path: next, permissionMode: kernelConfig(config.agentKernel).permissionMode };
  });
  return { path: next };
};

/** 把 dsh 自己建的会话（如 dsh web）并进桌面端索引：它们没有本地历史镜像。 */
async function syncDshSessions(executable, cwd) {
  const listed = await listDshSessions({ executable, cwd, env: systemProxyEnvironment() });
  if (!listed.length) return 0;
  const known = new Map(configStore.getDshSessions().map((session) => [session.file, session]));
  for (const session of listed) {
    const file = virtualSessionFile("dsh", session.id);
    const knownSession = known.get(file);
    const generic = `dsh 会话 ${session.id.slice(0, 8)}`;
    configStore.setDshSession({
      file,
      id: session.id,
      cwd: session.cwd || cwd,
      timestamp: session.timestamp,
      name: knownSession && knownSession.name ? knownSession.name : null,
      // 标题只升级不降级：镜像里的首条用户消息 > ACP 自己给的标题 > 已索引标题（可能是用户改过的）> 占位名。
      title: (knownSession && knownSession.name) || readDshMirrorTitle(session.id) || session.title || (knownSession && knownSession.title) || generic,
      model: knownSession ? knownSession.model : null,
      thinkingLevel: knownSession ? knownSession.thinkingLevel : "off",
      mtime: session.mtime || (knownSession && knownSession.mtime) || Date.now(),
    });
  }
  return listed.length;
}

/** 历史镜像里第一条用户消息：dsh 自己的会话日志不可读，镜像是有历史时的唯一标题来源。 */
function readDshMirrorTitle(sessionId) {
  try {
    const raw = fs.readFileSync(path.join(app.getPath("userData"), "dsh-history", `${sessionId}.jsonl`), "utf8");
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      const entry = JSON.parse(line);
      const message = entry && entry.message;
      if (!message || message.role !== "user") continue;
      const text = typeof message.content === "string"
        ? message.content
        : Array.isArray(message.content) ? message.content.filter((part) => part && part.type === "text").map((part) => part.text || "").join(" ") : "";
      if (text.trim()) return text.trim().split("\n")[0].slice(0, 120);
    }
  } catch {
    // 没有镜像就是没有镜像
  }
  return null;
}

async function getDshStatus({ sync = false, cwd = null } = {}) {
  const kernel = getDshKernel();
  let executable = null;
  let version = null;
  let error = null;
  try {
    executable = resolveKernelExecutable(kernel);
    version = (await probeKernelVersion(kernel)).version;
  } catch (probeError) {
    error = String(probeError && probeError.message ? probeError.message : probeError);
  }
  let sessionError = null;
  if (sync && executable) {
    try {
      await syncDshSessions(executable, cwd || resolveStartupCwd());
    } catch (syncError) {
      sessionError = String(syncError && syncError.message ? syncError.message : syncError);
    }
  }
  return {
    available: !error,
    executable,
    version,
    path: kernel.path,
    error,
    sessionError,
    sessions: configStore.getDshSessions().length,
  };
}

async function openDshWeb() {
  // 同样走 buildKernelLaunch：Windows 上 npm 的 dsh 是 .cmd，spawn 会 EINVAL。
  const launch = buildKernelLaunch(getDshKernel(), { launchArgs: ["web"] });
  const child = spawn(launch.executable, launch.args, { detached: true, stdio: "ignore", windowsHide: false, cwd: resolveStartupCwd(), windowsVerbatimArguments: launch.windowsVerbatimArguments === true });
  child.unref();
  return { ok: true, executable: launch.executable };
}
const rememberCwd = (cwd) => configStore.rememberCwd(cwd);
const getPinned = () => configStore.getPinned();
const getProjectState = () => configStore.getProjectState();
const getProjects = () => configStore.getProjects();
const restartRecoveryStore = createRestartRecoveryStore({
  fs,
  path,
  file: path.join(app.getPath("userData"), "pi-desktop-restart-recovery.json"),
  sessionsRoot: getSessionsRoot(),
  mapSessionFile: (file) => remapSessionPath(file, configStore.read().sessionStorageMigration),
});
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
const getCodexFastMode = () => configStore.getCodexFastMode();
const setCodexFastMode = async (enabled) => configStore.setCodexFastMode(enabled);
const readModelsConfig = () => modelsStore.read();
const visionBridge = new VisionBridge({ readModelsConfig });
const browserManager = new BrowserManager();
const imageGenerationBridge = new ImageGenerationBridge({
  readModelsConfig,
  fetch: providerAutomation.fetch,
});

// ---------------------------------------------------------------------------
// Window
// ---------------------------------------------------------------------------

// opts: { hash, mini, width, height, x, y }；mini 为标签页拆分出去的小窗（小尺寸 + 默认置顶）。
function createWindow(opts = {}) {
  const mini = !!opts.mini;
  const target = new BrowserWindow({
    width: opts.width || (mini ? 460 : 1400),
    height: opts.height || (mini ? 740 : 880),
    minWidth: mini ? 340 : 1000,
    minHeight: mini ? 480 : 640,
    x: opts.x,
    y: opts.y,
    backgroundColor: "#0c0c0e",
    title: "PI Desktop",
    icon: path.join(__dirname, "..", "..", "assets", "icon.ico"), // 任务栏/窗口图标，与左上角 π 标识一致
    frame: false, // custom titlebar
    show: !SILENT_TEST, // 自动化测试默认隐藏窗口，不打扰用户
    alwaysOnTop: mini, // 小窗默认置顶，盯着任务跑时不被盖住
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
      paintWhenInitiallyHidden: true,
      autoplayPolicy: "no-user-gesture-required", // 完成提示音无需用户手势
    },
  });
  if (!mini) win = target;
  else target.setTitle("PI Desktop · 小窗"); // 小窗标题区分，品牌字面量保留给主窗口
  windows.add(target);

  protectWindowNavigation(target.webContents, {
    rendererFile,
    openExternal: (url) => shell.openExternal(url),
  });
  target.loadFile(rendererFile, {
    hash: opts.hash != null
      ? opts.hash
      : process.env.PI_DESKTOP_SMOKE_PROMPT
        ? "smoke:" + encodeURIComponent(process.env.PI_DESKTOP_SMOKE_PROMPT)
        : "",
  });
  if (DEV) target.webContents.openDevTools({ mode: "detach" });

  smokeLog(mini ? "popout window created" : "window created");
  target.webContents.on("did-finish-load", () => {
    smokeLog("did-finish-load");
    const smokeTheme = process.env.PI_DESKTOP_SMOKE_THEME;
    if (smokeTheme) {
      target.webContents.executeJavaScript(
        `document.documentElement.dataset.theme = ${JSON.stringify(smokeTheme)};`
      );
    }
  });
  target.webContents.on("did-fail-load", (_e, code, desc) => smokeLog(`did-fail-load ${code} ${desc}`));

  target.webContents.on("console-message", (_e, level, message) => {
    if (DEV) console.log("[renderer]", message);
    if (SMOKE_LOG) smokeLog(`[renderer:${level}] ${message}`);
  });
  target.webContents.on("render-process-gone", (_e, details) => {
    console.error("[renderer gone]", details);
  });

  target.on("focus", () => {
    if (!target.isDestroyed()) target.flashFrame(false); // 聚焦后停止任务栏闪烁
  });
  const windowId = target.webContents.id;
  target.on("closed", () => {
    windows.delete(target);
    fileAccess.clear(windowId);
    if (target === win) {
      win = null;
      if (remoteControl) remoteControl.stopPairing();
      killAllChannels();
      terminalManager.killAll();
    }
  });
  return target;
}

// ---------------------------------------------------------------------------
// Git 标签的仓库上下文：主窗口同一时刻只展示一个 Git 标签，渲染层切换标签时
// 经 gitproj:setContext 绑定该标签的仓库目录；未绑定则回落到当前项目 cwd。
// ---------------------------------------------------------------------------

const contextCwds = new Map(); // webContents.id -> Git 标签绑定的仓库目录

function sendToRenderer(channel, payload) {
  // 多窗口广播：主窗口与拆分出去的小窗各自按 activeFile 过滤，只消费属于自己的会话事件。
  for (const target of [...windows]) {
    if (target && !target.isDestroyed()) target.webContents.send(channel, payload);
  }
}

// ---------------------------------------------------------------------------
// 标签页拆分到小窗：渲染层先把标签快照写入 localStorage（key 见 tabs.js），
// 主进程按 nonce 建小窗并落在拖放点附近；小窗启动后认领快照、只打开这一个标签。
// ---------------------------------------------------------------------------

ipcMain.handle("window:detachTab", (event, payload) => {
  const data = payload && typeof payload === "object" ? payload : {};
  const nonce = typeof data.nonce === "string" ? data.nonce : "";
  const sender = BrowserWindow.fromWebContents(event.sender);
  const anchor = sender && !sender.isDestroyed() ? sender.getBounds() : { x: 120, y: 80 };
  const POPOUT_WIDTH = 460;
  let x = Number.isFinite(data.x) ? Math.round(data.x) - Math.round(POPOUT_WIDTH / 2) : anchor.x + 64;
  let y = Number.isFinite(data.y) ? Math.round(data.y) - 60 : anchor.y + 64;
  if (x < 0) x = 0;
  if (y < 0) y = 0;
  createWindow({
    mini: true,
    width: POPOUT_WIDTH,
    height: 740,
    x,
    y,
    hash: nonce ? `#popout=${encodeURIComponent(nonce)}` : "",
  });
  return { ok: true };
});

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
  getCodexFastMode,
  AsyncRevisionCache,
  isChannelBusy,
  isChannelIdle,
  readSessionCwd,
  getSessionsRoot: require("./sessions").getSessionsRoot,
  getCodexUsageRoot: resolveCodexSessionsRoot,
  SessionHistoryStore,
  UsageStore,
  readModelsConfig,
  getLastSelectedModel: (kernel) => configStore.getLastSelectedModel(kernel),
  rememberLastSelectedModel: (provider, modelId, kernel) => configStore.rememberLastSelectedModel(provider, modelId, kernel),
  rememberCwd,
  rememberSessionKernel: (file, kernel) => configStore.setSessionKernel(file, kernel),
  rememberExternalSession: (session) => configStore.setExternalSession(session),
  forgetExternalSession: (file) => configStore.removeExternalSession(file),
  getExternalSession: (file) => {
    const kernel = kernelForVirtualSession(file);
    if (kernel === "codex") return configStore.getCodexSessions().find((session) => session.file === file) || null;
    if (kernel === "dsh") return configStore.getDshSessions().find((session) => session.file === file) || null;
    return null;
  },
  getSessionKernel: (file) => configStore.getSessionKernel(file)
    || (kernelForVirtualSession(file) ? null : "pi"),
  dshHistoryDir: path.join(app.getPath("userData"), "dsh-history"),
  detectPrematureEnd,
  continuePrompt,
  restartContinuePrompt,
  canScheduleRecovery,
  autoContinueMax: AUTO_CONTINUE_MAX,
  sendToRenderer,
  getRpcEnvironment: () => ({
    ...systemProxyEnvironment(),
    ...bashRuntime.environment({ appRoot: APP_ROOT }),
    ...sshManager.bridgeEnvironment(),
    ...dbManager.agentBridgeEnvironment(),
    ...visionBridge.environment(),
    ...browserManager.environment(),
    ...imageGenerationBridge.environment(),
  }),
  onChannelEvent: (payload) => {
    if (remoteControl) remoteControl.forwardChannelEvent(payload);
  },
  smokeLog,
  dev: DEV,
  historyCacheDir: path.join(app.getPath("userData"), "session-history-index"),
  emptyProjectCwd,
});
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
  // 手机可以打开任意会话：后台无头挂载，桌面当前显示的会话不受影响。
  mountSession: (file) => channelManager.mountSessionHeadless(file),
  getSessionBundle: (file) => channelManager.getSessionBundle(file),
  getSessionPendingUi: (file) => channelManager.getSessionPendingUi(file),
  channelStates: () => channelManager.channelStates(),
  pendingUiByFile: () => channelManager.pendingUiByFile(),
  isDesktopFocused: () => !!(win && !win.isDestroyed() && win.isFocused()),
  defaultRelayUrl: process.env.PI_DESKTOP_REMOTE_RELAY_URL || "",
  defaultLanRelayUrl: process.env.PI_DESKTOP_REMOTE_LAN_RELAY_URL || "",
  defaultWebUrl: process.env.PI_DESKTOP_REMOTE_WEB_URL || "",
});
remoteControl.registerIpc(ipcMain);
remoteControl.resume().catch((error) => console.warn("[remote-control] resume failed:", error && error.message ? error.message : error));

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
  Notification,
  platform: process.platform,
  getWindow: () => win,
  getStartupRecoveryResult: () => startup.startupRecoveryResult,
  getStartupWarnings: () => startup.startupWarnings,
  loadConfig,
  resolvePiCli,
  getAgentKernel,
  getAgentKernelStatus,
  saveAgentKernel,
  validateAgentKernel,
  getDshStatus,
  saveDshPath,
  openDshWeb,
  getProjects,
  getProjectState,
  configStore,
  appearanceStore,
  emptyProjectCwd,
  resolveStartupCwd,
  channelManager,
  sessionStorageResult,
  getSystemProxyEnabled,
  getSystemProxyUrl,
  setSystemProxy,
  configureSystemProxy,
});
registerAgentIpc({
  ipcMain,
  fs,
  shell,
  configStore,
  getAgentBridgesReady: () => startup.agentBridgesReady,
  channelManager,
  listSessions,
  searchSessionContents,
  getPinned,
  getProjects,
  getSessionsRoot,
  sessionHasMessages,
  buildChatReferenceContext,
  dialog,
  BrowserWindow,
});

const restartIdleChannels = () => resourceReloader.restartIdleChannels();
const platformIpc = registerPlatformIpc({
  ipcMain,
  app,
  BrowserWindow,
  Notification,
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
  resolveNode: () => require(path.join(__dirname, "..", "..", "tools", "node-runtime.js")).resolveNodeForSpawn(),
  codexAccount,
  getCodexFastMode,
  setCodexFastMode,
  fileAccess,
});
openProjectWith = platformIpc.openProjectWith;
const { checkForUpdatesAndNotify } = platformIpc;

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
    browserManager.startBridge().catch((error) => {
      smokeLog(`browser bridge failed: ${error && error.message}`);
      console.error("[browser bridge]", error);
    }),
    imageGenerationBridge.startBridge().catch((error) => {
      smokeLog(`image generation bridge failed: ${error && error.message}`);
      console.error("[image generation bridge]", error);
    }),
  ]);
}

startAppLifecycle({
  app,
  BrowserWindow,
  nativeImage,
  path,
  fs,
  startup,
  createWindow,
  getWindow: () => win,
  devReloader,
  restartRecoveryStore,
  channelManager,
  configStore,
  resolvePiCli,
  applyPiRuntimePatches,
  reportPatchFailures,
  listMessagelessSessions,
  shell,
  smokeLog,
  prepareProject,
  piMaintenance,
  checkForUpdatesAndNotify,
  startAgentBridges,
  sendToRenderer,
  silentTest: SILENT_TEST,
  appRoot: APP_ROOT,
  resolveStartupCwd,
  frontendPackager,
  frontendPublisher,
  sitePublisher,
  dbManager,
  visionBridge,
  browserManager,
  imageGenerationBridge,
  sshManager,
  remoteControl,
});
