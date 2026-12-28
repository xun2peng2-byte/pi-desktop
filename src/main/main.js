"use strict";

const { app, BrowserWindow, ipcMain, dialog, shell, clipboard, nativeImage, safeStorage, session, Notification, Menu, screen, protocol, net, nativeTheme } = require("electron");
const fs = require("fs");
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
  delete process.env.PI_CLI_PATH; // 自定义 CLI 是开发出口，发布包只使用经过验收的内置运行时。
}

const { AppConfigStore, usableProjectCwd } = require("./app-config-store");
const { restoreWindowBounds } = require("./window-bounds");
const { readGeneralSettings, registerGeneralSettingsIpc } = require("./general-settings");
const { AppearanceStore } = require("./appearance-store");
const { errorText } = require("./error-text");
const { ArtifactThumbnails, SCHEME: ARTIFACT_SCHEME, createArtifactProtocolHandler, registerArtifactScheme } = require("./artifact-protocol");
const { RUNNER_SCHEME_PRIVILEGE, SCHEME: GENUI_SCHEME, createRunnerProtocolHandler } = require("./genui/runner");
const { SCHEME: PREVIEW_SCHEME, SCHEME_PRIVILEGE: PREVIEW_SCHEME_PRIVILEGE, createFilePreviewService } = require("./file-preview");
const { createFileAccess } = require("./file-access");
const { installIpcSenderGuard, protectWindowNavigation } = require("./ipc-security");
const { createStartupState, startAppLifecycle } = require("./app-lifecycle");
const { createSystemProxyController } = require("./system-proxy-controller");

// pi-artifact:// 与智能界面沙箱 pi-genui:// 必须在 app ready 之前登记为标准安全协议，iframe 才能按独立来源加载。
registerArtifactScheme(protocol, [RUNNER_SCHEME_PRIVILEGE, PREVIEW_SCHEME_PRIVILEGE]);

const DEV = !app.isPackaged && process.argv.includes("--dev");
// DEV_WORKBENCH_BEGIN
const DEV_WORKBENCH = !app.isPackaged && (DEV || process.argv.includes("--workbench"));
// DEV_WORKBENCH_END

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
const services = {};
let servicesInitialized = false;
function confirmRunningSessions(action, parent = win) {
  const running = services.channelManager ? services.channelManager.channelStates().filter((item) => item.busy || item.pendingUi) : [];
  if (!running.length || SILENT_TEST) return true;
  const detail = running.slice(0, 10).map((item) => `• ${path.basename(item.file || item.cwd || "未保存会话")}（${item.cwd || "无项目"}）`).join("\n");
  const options = {
    type: "warning", title: "运行中的会话", buttons: ["取消", "继续"], defaultId: 0, cancelId: 0, noLink: true,
    message: `${action}时仍有 ${running.length} 个会话正在运行或等待确认`,
    detail: `${detail}${running.length > 10 ? `\n另有 ${running.length - 10} 个会话` : ""}\n\n关窗/退出会中断这些会话；切换内核或代理时，它们会在后台完成当前任务。`,
  };
  return (parent && !parent.isDestroyed()
    ? dialog.showMessageBoxSync(parent, options)
    : dialog.showMessageBoxSync(options)) === 1;
}
const startup = createStartupState();
const rendererFile = path.join(__dirname, "..", "renderer", "index.html");
const fileAccess = createFileAccess({ path });
installIpcSenderGuard(ipcMain, { rendererFile, getWindow: () => win, getWindows: () => [...windows],
  // DEV_WORKBENCH_BEGIN
  getAdditionalRendererFiles: () => DEV_WORKBENCH ? [path.join(APP_ROOT, "devtools", "window.html")] : [],
  // DEV_WORKBENCH_END
});

// ---------------------------------------------------------------------------
// Small persisted config (projects, pinned sessions, last cwd)
// ---------------------------------------------------------------------------

const defaultEmptyProjectCwd = path.join(app.getPath("userData"), "empty-project");
const configStore = new AppConfigStore(
  path.join(app.getPath("userData"), "pi-desktop-config.json"),
  defaultEmptyProjectCwd,
  { excludedProjects: [defaultEmptyProjectCwd] }
);
const activeGeneralSettings = readGeneralSettings(configStore.load(), defaultEmptyProjectCwd);
let emptyProjectCwd = activeGeneralSettings.emptyProjectCwd;
try { fs.mkdirSync(emptyProjectCwd, { recursive: true }); } catch (error) {
  startup.startupWarnings.push(`无项目任务目录无法使用：${emptyProjectCwd}（${error.message}），本次使用默认目录`);
  emptyProjectCwd = defaultEmptyProjectCwd;
  fs.mkdirSync(emptyProjectCwd, { recursive: true });
}
activeGeneralSettings.emptyProjectCwd = emptyProjectCwd;
configStore.fallbackCwd = emptyProjectCwd;
for (const directory of [emptyProjectCwd, ...(configStore.load().emptyProjectDirectories || [])]) configStore.excludedProjects.add(directory);
const appearanceStore = new AppearanceStore({
  configStore,
  assetDir: path.join(app.getPath("userData"), "appearance"),
});
const systemProxy = createSystemProxyController({
  getSession: () => session.defaultSession,
  configStore,
  confirmSwitch: () => confirmRunningSessions("切换系统代理"),
  restartChannels: () => services.channelManager && services.channelManager.restartForProxy(),
});

// ---------------------------------------------------------------------------
// Window
// ---------------------------------------------------------------------------

// 界面缩放：Electron 没有默认菜单就没有 Ctrl +/-/0，由渲染层快捷键调 window:zoom，
// 倍率随配置持久化（主窗口与小窗共用）。
const UI_ZOOM_MIN = -3;
const UI_ZOOM_MAX = 4;
const UI_ZOOM_STEP = 0.5;

function readUiZoom() {
  const value = Number(configStore.load().uiZoom);
  return Number.isFinite(value) ? Math.min(UI_ZOOM_MAX, Math.max(UI_ZOOM_MIN, value)) : 0;
}

/** action: "in" / "out" / "reset"，返回生效后的倍率。 */
function applyUiZoom(webContents, action) {
  const current = webContents.getZoomLevel();
  const target = action === "reset" ? 0 : action === "out" ? current - UI_ZOOM_STEP : current + UI_ZOOM_STEP;
  const next = Math.min(UI_ZOOM_MAX, Math.max(UI_ZOOM_MIN, Math.round(target / UI_ZOOM_STEP) * UI_ZOOM_STEP));
  webContents.setZoomLevel(next);
  configStore.update((config) => { config.uiZoom = next; });
  return next;
}

// opts: { hash, mini, width, height, x, y }；mini 为标签页拆分出去的小窗（小尺寸 + 默认置顶）。
function createWindow(opts = {}) {
  const mini = !!opts.mini;
  const savedBounds = mini ? null : restoreWindowBounds(configStore.load().windowBounds, screen.getAllDisplays());
  const appearance = appearanceStore.readPersisted();
  const background = appearance.customThemes.find((theme) => theme.id === appearance.activeTheme)?.colors?.["--bg"] ||
    ({
      system: nativeTheme.shouldUseDarkColors ? "#151517" : "#ffffff",
      dark: "#151517", light: "#ffffff", onyx: "#000000", ocean: "#0d1622", forest: "#0c130e", sand: "#f5f2ea",
    }[appearance.activeTheme] || "#151517");
  const target = new BrowserWindow({
    width: opts.width || savedBounds?.width || (mini ? 460 : 1400),
    height: opts.height || savedBounds?.height || (mini ? 740 : 880),
    minWidth: mini ? 340 : 1000,
    minHeight: mini ? 480 : 640,
    x: opts.x ?? savedBounds?.x,
    y: opts.y ?? savedBounds?.y,
    backgroundColor: background,
    title: "PI Desktop",
    icon: path.join(__dirname, "..", "..", "assets", "icon.ico"), // 任务栏/窗口图标，与左上角 π 标识一致
    // Windows / Linux 自绘标题栏；macOS 保留系统红黄绿按钮，内容延伸到标题栏区域。
    ...(process.platform === "darwin"
      ? { titleBarStyle: "hidden", trafficLightPosition: { x: 16, y: 21 } }
      : { frame: false }),
    show: !SILENT_TEST, // 自动化测试默认隐藏窗口，不打扰用户
    alwaysOnTop: mini, // 小窗默认置顶，盯着任务跑时不被盖住
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      // DEV_WORKBENCH_BEGIN
      additionalArguments: DEV_WORKBENCH ? ["--pi-dev-workbench"] : [],
      // DEV_WORKBENCH_END
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      // 只用于 Chromium 内置 PDF 查看器（侧栏文件预览的 PDF 走 pi-preview:// iframe）
      plugins: true,
      paintWhenInitiallyHidden: true,
      autoplayPolicy: "no-user-gesture-required", // 完成提示音无需用户手势
    },
  });
  if (!mini) win = target;
  else target.setTitle("PI Desktop · 小窗"); // 小窗标题区分，品牌字面量保留给主窗口
  windows.add(target);
  target.webContents.setZoomLevel(readUiZoom());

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
  if (DEV && !SILENT_TEST) target.webContents.openDevTools({ mode: "detach" });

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
  // macOS 全屏时系统隐藏红黄绿按钮，渲染层据此收回为它们预留的标题栏空间。
  for (const [name, fullscreen] of [["enter-full-screen", true], ["leave-full-screen", false]]) {
    target.on(name, () => {
      if (!target.isDestroyed()) target.webContents.send("window:fullscreen", fullscreen);
    });
  }
  let boundsTimer;
  const saveBounds = () => {
    clearTimeout(boundsTimer);
    if (!mini && !SILENT_TEST && !target.isDestroyed()) {
      configStore.update((config) => { config.windowBounds = target.getNormalBounds(); });
    }
  };
  if (!mini) {
    for (const name of ["move", "resize"]) target.on(name, () => {
      clearTimeout(boundsTimer);
      boundsTimer = setTimeout(saveBounds, 500);
    });
  }
  target.on("close", (event) => {
    if (target === win && !confirmRunningSessions("关闭窗口", target)) event.preventDefault();
    else saveBounds();
  });
  const windowId = target.webContents.id;
  target.on("closed", () => {
    clearTimeout(boundsTimer);
    windows.delete(target);
    fileAccess.clear(windowId);
    if (services.filePreview) services.filePreview.clearOwner(windowId);
    if (target === win) {
      win = null;
      if (services.killAllChannels) services.killAllChannels();
      if (services.terminalManager) services.terminalManager.killAll();
      if (services.terminalSwarm) services.terminalSwarm.shutdown();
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

// ---------------------------------------------------------------------------
// Deferred main-process services (loaded right after createWindow() inside
// app.whenReady() so BrowserWindow starts rendering immediately while heavy
// subsystems initialize and register IPCs before the renderer finishes loading)
// ---------------------------------------------------------------------------

function initDeferredServices() {
  if (servicesInitialized) return services;
  servicesInitialized = true;

  const { AgentEnvironment } = require("./agent-environment");
  const { FeedbackService, registerFeedbackIpc } = require("./feedback");
  const { compileCacheKey, piVersionForCli, pruneCompileCaches, resolveCompileCachePath } = require("./compile-cache");
  const { resolvedVersion: resolvedNodeRuntimeVersion } = require("../../tools/node-runtime");
  const { applyPendingSessionMigration, remapSessionPath } = require("./session-storage");
  const { ModelsStore } = require("./models-store");
  const { ProviderAutomation } = require("./provider-automation");
  const { createChatGPTAccountService } = require("./chatgpt-account");
  const { createCodexKernel } = require("./codex-kernel");
  const { ResourceReloader } = require("./resource-reloader");
  const { DevReloadController } = require("./dev-reloader");
  const { createRestartRecoveryStore } = require("./restart-recovery");
  const { PiMaintenanceRunner } = require("./pi-maintenance-runner");
  const { SshManager } = require("./ssh-manager");
  const bashRuntime = require("./bash-runtime");
  const SitePublisher = app.isPackaged ? null : require("./site-publisher").SitePublisher;
  const { FrontendPackager } = require("./frontend-packager");
  const { resolvePiCli } = require("./pi-path");
  const { applyPiRuntimePatches, reportPatchFailures } = require("../../tools/pi-runtime-patches");
  const { prepareMcpAuthForPi } = require("./mcp-auth-compat");
  const { PiRpcClient } = require("./rpc-client");
  const { AntigravityAcpAdapter } = require("./antigravity-acp-client");
  const { createAntigravityAcpService } = require("./antigravity-acp-service");
  const { AsyncRevisionCache } = require("./async-revision-cache");
  const { isChannelBusy, isChannelIdle } = require("./channel-state");
  const {
    configureSessionMetadataCache,
    listSessions,
    listedSession,
    searchSessionContents,
    readSessionHeader,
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
  const { TerminalManager } = require("./terminal-manager");
  const { ShellIntegration } = require("./shell-integration");
  const { TerminalCompletion } = require("./terminal-completion");
  const { TerminalHistory } = require("./terminal-history");
  const { TerminalAi } = require("./terminal-ai");
  const { TerminalWorkflows } = require("./terminal-workflows");
  const { TerminalSwarmService } = require("./terminal-swarm");
  const extManager = require("./extensions");
  const packageConfigs = require("./package-configs");
  const updater = require("./updater");
  const git = require("./git");
  const gitOps = require("./git-ops");
  const dbManager = require("./db");
  const { VisionBridge } = require("./vision-bridge");
  const { BrowserManager } = require("./browser-manager");
  const { ImageGenerationBridge } = require("./image-generation-bridge");
  const { ArtifactStore } = require("./artifact-store");
  const { ArtifactBridge } = require("./artifact-bridge");
  const { MemoryService } = require("./memory-service");
  const { ExternalMcpServer } = require("./external-mcp");
  const { PiWorkerManager } = require("./pi-worker-manager");
  const { PiWorkerBridge } = require("./pi-worker-bridge");
  const { registerArtifactIpc } = require("./artifacts-ipc");
  const { GenuiStateStore } = require("./genui/state-store");
  const { registerGenuiIpc, createCompileCache } = require("./genui/ipc");
  const { validateAnswer, createSandboxRequester } = require("./genui/autofix");
  const { PlanModeStore, registerPlanModeIpc } = require("./plan-modes");
  const { WorktreeStore, createWorktreeService, registerWorktreeIpc } = require("./worktrees");
  const { registerAppIpc } = require("./app-ipc");
  const { forkUserMessage, registerAgentIpc, sendCommand: sendAgentCommand } = require("./agent-ipc");
  const { registerPlatformIpc } = require("./ipc-services");
  const { RemoteControlManager } = require("./remote-control");
  const { createRemoteFileReader } = require("./remote-files");
  const { WorkspaceCheckpoints } = require("./workspace-checkpoints");
  const {
    MAX_CONSECUTIVE: AUTO_CONTINUE_MAX,
    detectPrematureEnd,
    continuePrompt,
    restartContinuePrompt,
    canScheduleRecovery,
  } = require("./auto-continue");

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

  let remoteControl = null;
  let channelManager = null;
  const workspaceCheckpoints = new WorkspaceCheckpoints({
    dataDir: path.join(app.getPath("userData"), "workspace-checkpoints"),
    fs,
    path,
    git,
    logger: smokeLog,
  });
  // 工作树目录不进项目列表：它的会话挂在原项目下面显示
  const worktreeStore = new WorktreeStore({ file: path.join(app.getPath("userData"), "worktrees.json") });
  const excludeWorktreeProjects = () => {
    for (const record of worktreeStore.list()) configStore.excludedProjects.add(record.cwd);
  };
  excludeWorktreeProjects();
  const agentRuntime = new AgentEnvironment({ environment: activeGeneralSettings.agentEnvironment, distribution: activeGeneralSettings.wslDistribution });
  require("./agent-environment").configureAgentEnvironment(agentRuntime);
  require("./sessions").configureSessionPathMapper((value) => agentRuntime.toHostPath(value));
  const sessionStorageResult = applyPendingSessionMigration(configStore);
  configureSessionMetadataCache(path.join(app.getPath("userData"), "session-metadata-v1.json"));
  configureSessionStorageRoot(configStore.getSessionStorageDir());
  const loadConfig = () => configStore.read();
  // 上次打开的项目目录若已不存在（换机迁移、目录被删、外接盘未挂载），启动时回退到
  // 空项目：拿失效目录去启动 pi 只会得到误导性的 "spawn node.exe ENOENT"。
  const resolveStartupCwd = () => {
    const lastCwd = configStore.load().lastCwd;
    // 上次停在工作树里：目录还在就回到那里，否则回到它的原项目
    const worktree = worktreeStore.get(lastCwd);
    if (worktree) return fs.existsSync(worktree.cwd) ? worktree.cwd : usableProjectCwd(worktree.project, emptyProjectCwd);
    return configStore.excludedProjects.has(lastCwd) ? emptyProjectCwd : usableProjectCwd(lastCwd, emptyProjectCwd);
  };
  const saveConfig = (config) => configStore.write(config);
  // 旧版 Codex / DeepSeek Harness 内核的会话索引与桌面端历史镜像已无程序读取：启动后台一次性删除。
  setImmediate(() => {
    try {
      if (configStore.pruneLegacyKernelState()) smokeLog("pruned legacy multi-kernel config");
      fs.rmSync(path.join(app.getPath("userData"), "dsh-history"), { recursive: true, force: true });
    } catch (error) {
      console.warn(`[pi-desktop] 清理旧版内核数据失败: ${errorText(error)}`);
    }
    const reclaimed = pruneCompileCaches({
      userData: app.getPath("userData"),
      currentDir: process.env.NODE_COMPILE_CACHE,
      log: smokeLog,
    });
    if (reclaimed) smokeLog(`removed ${reclaimed} stale compile caches`);
  });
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
  const thinkingEffortMigration = modelsStore.migrateThinkingEffort();
  if (thinkingEffortMigration.error) startup.startupWarnings.push(`模型思考配置迁移失败：${thinkingEffortMigration.error}`);
  const providerAutomation = new ProviderAutomation({
    appRoot: APP_ROOT,
    cacheDir: path.join(app.getPath("userData"), "model-catalog"),
  });
  const chatGPTAccount = createChatGPTAccountService({ getAgentDir, openExternal: url => shell.openExternal(url) });
  app.on("will-quit", () => chatGPTAccount.cancelLogin());
  const codexKernel = createCodexKernel({
    chatGPTAccount, configStore, getEnv: () => systemProxy.environment(), getCwd: () => emptyProjectCwd,
    openExternal: url => shell.openExternal(url), version: app.getVersion(),
  });
  const { CodexRemote } = require("./codex-remote");
  const { powerSaveBlocker, powerMonitor } = require("electron");
  const codexRemote = new CodexRemote({
    kernel: codexKernel, configStore, sendToRenderer, powerMonitor, powerSaveBlocker,
    openExternal: url => shell.openExternal(url),
    currentThread: () => {
      const active = channelManager?.activeChannel();
      return active?.backend === "codex" && active.client.session?.written ? active.client.session.threadId : null;
    },
  });
  codexRemote.register(ipcMain);
  codexRemote.resume();
  app.on("will-quit", () => { codexRemote.dispose(); codexKernel.dispose(); });
  const antigravityAcp = createAntigravityAcpService({
    getPermissionMode: () => configStore.getAntigravityAcpMode(),
    setPermissionMode: (mode) => configStore.setAntigravityAcpMode(mode),
    loadCache: () => configStore.getAntigravityAcpCache(),
    saveCache: (snapshot) => configStore.setAntigravityAcpCache(snapshot),
    loadUsageCache: () => configStore.getAntigravityAcpUsageCache(),
    saveUsageCache: (usage) => configStore.setAntigravityAcpUsageCache(usage),
    getLiveRuntime: () => (channelManager && typeof channelManager.getLiveAntigravitySnapshot === "function"
      ? channelManager.getLiveAntigravitySnapshot()
      : null),
    onUsageUpdated: (usage) => sendToRenderer("pi:event", {
      type: "__usage_updated__",
      reason: "antigravity_acp_usage",
      antigravityUsage: usage,
    }),
    getProbeCwd: () => emptyProjectCwd,
    getEnv: () => systemProxy.environment(),
    clientVersion: app.getVersion(),
  });
  app.on("will-quit", () => antigravityAcp.dispose());
  const readModelsConfig = () => modelsStore.read();
  const visionBridge = new VisionBridge({ readModelsConfig });
  const browserManager = new BrowserManager({ headless: () => remoteControl?.screenModeEnabled() });
  let piServices = null;
  const imageGenerationBridge = new ImageGenerationBridge({
    readModelsConfig,
    fetch: providerAutomation.fetch,
    loadModelRuntime: () => piServices.runtime(),
  });
  const artifactStore = new ArtifactStore({ root: path.join(getAgentDir(), "artifacts") });
  const planModeStore = new PlanModeStore({ file: path.join(app.getPath("userData"), "plan-mode-sessions.json") });
  const broadcastPlanMode = (payload) => sendToRenderer("planMode:changed", payload);
  registerPlanModeIpc({ ipcMain, store: planModeStore, onChange: broadcastPlanMode });
  const genuiStateStore = new GenuiStateStore({ root: path.join(app.getPath("userData"), "genui-state") });
  // 同轮自动修正的「试跑」只在主窗口渲染层的 pi-genui 沙箱里执行模型代码
  const genuiSandbox = createSandboxRequester({ getWindow: () => win });
  const genuiValidateCompile = createCompileCache(16);
  registerGenuiIpc({ ipcMain, store: genuiStateStore, sandboxRequester: genuiSandbox });
  const genuiMode = () => readGeneralSettings(configStore.load(), defaultEmptyProjectCwd).intelligentUi;
  const stopSideChats = require("./side-chat").registerSideChatIpc({
    ipcMain, genuiMode, cwd: app.getPath("userData"),
    createClient: () => new PiRpcClient(), resolveCliPath: resolvePiCli,
    getEnv: () => ({ ...systemProxy.environment() }),
  });
  app.on("will-quit", stopSideChats);
  const artifactBridge = new ArtifactBridge({
    store: artifactStore,
    genuiStates: genuiStateStore,
    genuiValidator: (request) => validateAnswer(request, { compile: genuiValidateCompile, runInSandbox: genuiSandbox.request }),
    genuiMode,
    onGenuiAutofix: (payload) => sendToRenderer("genui:autofix", payload),
    planModes: planModeStore,
    onPlanChange: broadcastPlanMode,
    mapAgentPath: (value) => agentRuntime.toHostPath(value),
    onChange: (payload) => sendToRenderer("artifacts:changed", payload),
  });
  const artifactThumbnails = new ArtifactThumbnails({ BrowserWindow, store: artifactStore });
  const memoryService = new MemoryService({
    file: path.join(app.getPath("userData"), "memory.json"),
    excludedCwds: [...configStore.excludedProjects],
    mapAgentPath: (value) => agentRuntime.toHostPath(value),
    onChange: () => sendToRenderer("memory:changed", {}),
  });
  memoryService.registerIpc(ipcMain);
  // 侧栏文件预览：pi-preview:// 只读提供聊天里点开的文件（见 file-preview.js）
  const filePreview = createFilePreviewService({ fs, path, git });
  protocol.handle(ARTIFACT_SCHEME, createArtifactProtocolHandler({ store: artifactStore, thumbnails: artifactThumbnails }));
  protocol.handle(GENUI_SCHEME, createRunnerProtocolHandler());
  protocol.handle(PREVIEW_SCHEME, filePreview.createProtocolHandler(net));
  registerArtifactIpc({
    ipcMain, store: artifactStore, dialog, shell, fs, BrowserWindow, getWindow: () => win,
    onChange: (payload) => sendToRenderer("artifacts:changed", payload),
  });

  const terminalSuggestMode = () => readGeneralSettings(configStore.load(), defaultEmptyProjectCwd).terminalSuggest;
  const terminalWorkflows = new TerminalWorkflows({
    file: path.join(app.getPath("userData"), "terminal-workflows.json"),
  });
  const terminalManager = new TerminalManager({
    pty: () => require("node-pty"),
    fs,
    path,
    platform: process.platform,
    env: process.env,
    homeDir: app.getPath("home"),
    integration: new ShellIntegration({
      fs,
      path,
      targetDir: path.join(app.getPath("userData"), "shell-integration"),
      enabled: () => terminalSuggestMode() !== "off",
    }),
    completion: new TerminalCompletion({ homeDir: app.getPath("home"), history: new TerminalHistory() }),
    ai: new TerminalAi({
      homeDir: app.getPath("home"),
      settings: () => {
        const settings = readGeneralSettings(configStore.load(), defaultEmptyProjectCwd);
        return { model: settings.terminalAiModel, thinking: settings.terminalAiThinking, titleModel: settings.terminalTitleModel };
      },
    }),
    workflows: terminalWorkflows,
    bundledBashPath: bashRuntime.resolveBashRuntime({ appRoot: APP_ROOT }).bashPath,
    suggestMode: terminalSuggestMode,
  });
  terminalManager.registerIpc(ipcMain);
  // 在 Pi 维护进程执行同步自检期间流式解压，不阻塞主线程或等待代理配置。
  const bashReady = app.isPackaged && process.platform === "win32"
    ? require("../../tools/prepare-bash").prepareBash(APP_ROOT, process.env.PI_DESKTOP_RUNTIME_ROOT)
      .then(file => {
        if (file) terminalManager.setBundledBashPath(file);
        if (file) smokeLog("startup Git Bash ready");
      }, error => {
        smokeLog(error.message);
        startup.startupWarnings.push(error.message);
        sendToRenderer("pi:event", { type: "extension_ui_request", method: "notify", notifyType: "warning", message: error.message });
      })
    : null;
  const terminalSwarm = new TerminalSwarmService({
    terminalManager,
    antigravityService: antigravityAcp,
    platform: process.platform,
    homeDir: process.env.PI_DESKTOP_TEST_RUN === "1" && process.env.HOME ? process.env.HOME : app.getPath("home"),
  });
  terminalSwarm.registerIpc(ipcMain);
  app.on("will-quit", () => {
    terminalSwarm.shutdown();
  });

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
  dbManager.registerIpc({
    loadConfig,
    saveConfig,
    sendToRenderer,
    secretCodec: credentialCodec,
    getProxyEnv: () => systemProxy.environment(),
  });

  // SSH 密码和私钥口令仅以 Electron safeStorage 密文落盘；Pi 扩展经本机令牌代理执行，
  // 无法从配置、工具参数或工具结果中读取明文凭据。
  const sshDataDir = path.join(app.getPath("userData"), "ssh");
  const sshManager = new SshManager({
    file: path.join(sshDataDir, "connections.json"),
    dataDir: sshDataDir,
    appRoot: APP_ROOT,
    codec: credentialCodec,
    sendToRenderer,
    // 隔离测试运行（runIsolatedTest）给了临时 HOME；macOS 的 app.getPath("home") 不看 HOME，
    // 不改的话测试会去读真实的 ~/.ssh/config。
    homeDir: process.env.PI_DESKTOP_TEST_RUN === "1" && process.env.HOME ? process.env.HOME : app.getPath("home"),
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
    pickUploadPaths: async () => {
      const result = await dialog.showOpenDialog(win || undefined, {
        title: "选择要上传的文件",
        properties: ["openFile", "multiSelections"],
      });
      return result.canceled ? [] : result.filePaths;
    },
    pickDownloadDirectory: async () => {
      const result = await dialog.showOpenDialog(win || undefined, {
        title: "选择保存位置",
        defaultPath: app.getPath("downloads"),
        properties: ["openDirectory", "createDirectory"],
      });
      return result.canceled ? null : result.filePaths[0] || null;
    },
    hasWindow: () => [...windows].some((target) => target && !target.isDestroyed()),
    // SSH 工作区的终端 AI 助手：每个终端一个专用 pi RPC 进程，模型 / 思考跟随常规设置里的终端 AI。
    assistant: {
      createClient: () => new PiRpcClient(),
      resolveCliPath: resolvePiCli,
      cwd: app.getPath("userData"),
      getEnv: () => systemProxy.environment(),
      settings: () => {
        const settings = readGeneralSettings(configStore.load(), defaultEmptyProjectCwd);
        return { model: settings.terminalAiModel, thinking: settings.terminalAiThinking };
      },
    },
  });
  sshManager.registerIpc(ipcMain);

  const sitePublisher = SitePublisher ? new SitePublisher({
    listConnections: () => sshManager.listConnections(),
    resolveConnection: (reference) => sshManager.resolveConnection(reference),
    knownHostsFile: () => sshManager.knownHostsFile(),
    sshRuntime: () => sshManager.legacyRuntime(),
    loadPublishConfig: () => loadConfig().sitePublish,
    savePublishConfig: (sitePublish) => configStore.update((config) => { config.sitePublish = sitePublish; }),
    sendToRenderer,
  }) : null;
  const frontendPackager = new FrontendPackager({ sendToRenderer });

  // DEV_WORKBENCH_BEGIN
  // 破限提示词 / metis-reverse / Seep 交给模型：只在源码运行期存在，打包时随 devtools/ 一起剥离。
  const devAgentIntegrations = require("../../devtools/agent-integrations").installAgentIntegrations({
    ipcMain, dialog, configStore, userData: app.getPath("userData"), getAgentDir, getWindow: () => win,
    confirmRunningSessions, restartChannels: (reason) => channelManager.restartForProxy(reason),
  });
  // DEV_WORKBENCH_END

  const { createChannelManager } = require("./channel-manager");

  const getRpcEnvironment = () => ({
    ...systemProxy.environment(),
    ...bashRuntime.environment({ appRoot: APP_ROOT, bundledBashPath: terminalManager.bundledBashPath }),
    ...sshManager.bridgeEnvironment(),
    ...dbManager.agentBridgeEnvironment(),
    ...visionBridge.environment(),
    ...browserManager.environment(),
    ...imageGenerationBridge.environment(),
    ...artifactBridge.environment(),
    ...memoryService.environment(),
    // DEV_WORKBENCH_BEGIN
    ...devAgentIntegrations.environment(),
    // DEV_WORKBENCH_END
  });

  let piWorkerBridge = null;
  let piWorkerManager = null;
  channelManager = createChannelManager({
    fs,
    resolvePiCli,
    PiRpcClient,
    codexKernel,
    artifactBridge,
    AntigravityAcpClient: AntigravityAcpAdapter,
    antigravityAcp,
    getAcpSessionConfig: () => (piWorkerBridge ? piWorkerBridge.acpSessionConfig() : { mcpServers: [], systemPromptAppend: "" }),
    onAcpChannelActive: (cwd) => {
      if (piWorkerManager) piWorkerManager.prewarm(cwd).catch(() => {});
    },
    AsyncRevisionCache,
    isChannelBusy,
    isChannelIdle,
    readSessionHeader,
    readSessionCwd,
    getSessionsRoot,
    SessionHistoryStore,
    UsageStore,
    readModelsConfig,
    getLastSelectedModel: () => configStore.getLastSelectedModel(),
    getKernelMode: () => configStore.getKernelMode(),
    rememberLastSelectedModel: (provider, modelId, mode) => configStore.rememberLastSelectedModel(provider, modelId, mode),
    getLastSelectedThinkingLevel: () => configStore.getLastSelectedThinkingLevel(),
    rememberLastSelectedThinkingLevel: (level) => configStore.rememberLastSelectedThinkingLevel(level),
    loadPiModelsCache: () => configStore.getPiModelsCache(),
    getChatGPTModels: () => chatGPTAccount.cachedModels(),
    savePiModelsCache: (models) => configStore.setPiModelsCache(models),
    saveLastThinkingLevels: (levels) => configStore.setLastThinkingLevels(levels),
    rememberCwd,
    detectPrematureEnd,
    continuePrompt,
    restartContinuePrompt,
    canScheduleRecovery,
    autoContinueMax: AUTO_CONTINUE_MAX,
    sendToRenderer,
    getRpcEnvironment,
    getExternalEnvironment: () => systemProxy.environment(),
    getRuntimeReady: () => startup.agentBridgesReady,
    onChannelEvent: (payload) => {
      if (remoteControl) remoteControl.forwardChannelEvent(payload);
    },
    onUserMessageSent: (sessionFile) => {
      const archived = configStore.unarchiveIfNeeded(sessionFile);
      const pinned = configStore.getAutoPin() ? configStore.ensurePinned(sessionFile) : null;
      if (pinned || archived) {
        sendToRenderer("pi:event", {
          type: "__pin_state__",
          ...(pinned ? { pinned } : {}),
          ...(archived ? { archived } : {}),
        });
      }
    },
    smokeLog,
    dev: DEV,
    historyCacheDir: path.join(app.getPath("userData"), "session-history-index"),
    workspaceCheckpoints,
  });
  const {
    killAllChannels,
    prepareProject,
    allChannelsIdle,
  } = channelManager;
  require("./codex-project-threads").createProjectThreads({
    kernel: codexKernel, getCwd: channelManager.getCurrentCwd, getSessionsRoot, listSessions,
  }).register(ipcMain);
  let worktreeServiceRef = null;
  piWorkerManager = new PiWorkerManager({
    configStore,
    resolvePiCli,
    createClient: () => new PiRpcClient(),
    getRpcEnvironment,
    getDefaultCwd: () => channelManager.getCurrentCwd() || emptyProjectCwd,
    getPiModels: () => channelManager.listPiModels(),
    worktreeService: {
      create: (opts) => {
        if (!worktreeServiceRef) throw new Error("Git Worktree 服务尚未初始化");
        return worktreeServiceRef.create(opts);
      },
    },
    sendToRenderer,
  });
  piWorkerBridge = new PiWorkerBridge({
    manager: piWorkerManager,
    version: app.getVersion(),
    getActiveSessionFile: () => {
      const active = channelManager.activeChannel();
      return active ? active.sessionFile : null;
    },
  });
  const wrapPiWorkerIpc = (fn) => async (_event, payload) => {
    try {
      return await fn(payload || {});
    } catch (error) {
      return { ok: false, error: errorText(error) };
    }
  };
  ipcMain.handle("piWorker:status", wrapPiWorkerIpc(() => piWorkerManager.getStatus()));
  ipcMain.handle("piWorker:models", wrapPiWorkerIpc(() => ({ ok: true, models: piWorkerManager.listAvailableModels() })));
  ipcMain.handle("piWorker:configure", wrapPiWorkerIpc(async (patch) => {
    const before = piWorkerManager.readSettings();
    const status = piWorkerManager.configure(patch);
    const changedAttach = before.enabled !== status.enabled
      || (status.enabled && (before.provider !== status.provider || before.modelId !== status.modelId || before.thinkingLevel !== status.thinkingLevel || before.worktreeDefault !== status.worktreeDefault));
    if (changedAttach) {
      if (status.enabled) {
        await piWorkerBridge.start().catch(() => null);
      }
      await channelManager.syncAntigravityOrchestration().catch((err) => {
        smokeLog(`sync antigravity orchestration failed: ${errorText(err)}`);
      });
      if (status.enabled) {
        const active = channelManager.activeChannel();
        if (active && active.backend === "antigravity-acp") {
          piWorkerManager.prewarm(active.cwd).catch(() => {});
        }
      } else {
        await piWorkerBridge.shutdown().catch(() => null);
      }
    }
    return status;
  }));
  ipcMain.handle("piWorker:list", wrapPiWorkerIpc(() => ({ ok: true, workers: piWorkerManager.listWorkers() })));
  ipcMain.handle("piWorker:get", wrapPiWorkerIpc(({ workerId }) => {
    const found = piWorkerManager.getWorker(workerId, { includeMessages: true });
    if (!found) return { ok: false, error: `未找到 Worker：${workerId}` };
    return { ok: true, ...found };
  }));
  ipcMain.handle("piWorker:abort", wrapPiWorkerIpc(async ({ workerId, remove }) => {
    const worker = await piWorkerManager.abortWorker(workerId, { remove: remove === true });
    return { ok: true, worker };
  }));
  const externalMcp = new ExternalMcpServer({
    configStore,
    codec: credentialCodec,
    homeDir: app.getPath("home"),
    version: app.getVersion(),
    getDefaultCwd: () => channelManager.getCurrentCwd() || emptyProjectCwd,
    sendToRenderer,
    dbManager,
    sshManager,
    browserManager,
    memoryService,
    visionBridge,
    imageGenerationBridge,
    piWorkerManager,
  });
  externalMcp.registerIpc(ipcMain);
  const remoteFileReader = createRemoteFileReader({ fs, path, nativeImage });
  remoteControl = new RemoteControlManager({
    configStore,
    attachmentRoot: path.join(app.getPath("userData"), "remote-attachments"),
    powerMonitor, powerSaveBlocker,
    codec: credentialCodec,
    sendToRenderer,
    getSnapshot: () => channelManager.getActiveBundle(),
    getNavigation: async () => ({ projects: getProjects(), sessions: await listSessions() }),
    listedSession,
    getPendingUi: () => channelManager.getActivePendingUi(),
    sendCommand: (command) => sendAgentCommand(channelManager, command),
    switchProject: (cwd) => channelManager.connectProject(cwd),
    switchSession: (file) => channelManager.switchToSession(file),
    newSession: (cwd) => channelManager.newSession(cwd),
    createRemoteSession: (cwd) => channelManager.createRemoteSession(cwd),
    changeRemoteSetting: (file, command) => channelManager.changeRemoteSetting(file, command),
    readOlderPage: (file, cursor) => channelManager.historyStore.readOlderPage(file, cursor),
    hostName: require("node:os").hostname(),
    readProjectFile: ({ cwd, path: target }) => remoteFileReader.read({ cwd, target }),
    readProjectFileChunk: ({ cwd, path: target, offset, expectedSize, expectedMtime }) =>
      remoteFileReader.readChunk({ cwd, target, offset, expectedSize, expectedMtime }),
    editMessage: async ({ selector, message }) => {
      const result = await forkUserMessage(channelManager, fs, shell, configStore, { ...selector, discardSource: true }, workspaceCheckpoints);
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
    defaultRelayUrl: process.env.PI_DESKTOP_REMOTE_RELAY_URL || "wss://140.233.175.39/pi-desktop/remote-ws",
    defaultLanRelayUrl: process.env.PI_DESKTOP_REMOTE_LAN_RELAY_URL || "",
    defaultWebUrl: process.env.PI_DESKTOP_REMOTE_WEB_URL || "https://140.233.175.39/pi-desktop/remote/",
  });
  remoteControl.registerIpc(ipcMain);
  remoteControl.resume().catch((error) => console.warn("[remote-control] resume failed:", errorText(error)));

  /** 按当前内核版本整理 MCP OAuth 凭据（1.0.0 改了 mcp-auth.json 的键），须在 Pi 进程启动前调用。 */
  function prepareMcpAuth(piDir) {
    let version = null;
    try { version = JSON.parse(fs.readFileSync(path.join(piDir, "package.json"), "utf8")).version; } catch { return; }
    const result = prepareMcpAuthForPi(getAgentDir(), version);
    if (result.action !== "none" && result.action !== "skipped") smokeLog(`mcp-auth ${result.action}: ${result.reason || result.backup || result.moved || ""}`);
  }

  const resourceReloader = new ResourceReloader(channelManager, isChannelIdle, {
    afterInstall: () => { const cli = resolvePiCli(); if (cli) prepareMcpAuth(path.dirname(path.dirname(cli))); },
  });
  let developmentIdle = allChannelsIdle;
  // DEV_WORKBENCH_BEGIN
  const devWorkbench = DEV_WORKBENCH ? require("../../devtools/main").install({
    app, ipcMain, dialog, shell, clipboard, BrowserWindow, root: APP_ROOT, getWindow: () => win,
    registerWindow: (target) => windows.add(target), unregisterWindow: (target) => windows.delete(target), idle: allChannelsIdle,
    agentDir: getAgentDir(), nodePath: require("../../tools/node-runtime").resolveNodeForSpawn() || process.execPath,
  }) : null;
  developmentIdle = () => allChannelsIdle() && !devWorkbench?.busy();
  // DEV_WORKBENCH_END
  const devReloader = DEV && !SILENT_TEST
    ? new DevReloadController({
        app,
        getWindow: () => win,
        allChannelsIdle: developmentIdle,
        watchRoots: [
          { kind: "renderer", path: path.join(APP_ROOT, "src", "renderer") },
          { kind: "main", path: path.join(APP_ROOT, "src", "main") },
          { kind: "main", path: path.join(APP_ROOT, "tools") },
          // DEV_WORKBENCH_BEGIN
          { kind: "main", path: path.join(APP_ROOT, "devtools") },
          // DEV_WORKBENCH_END
          { kind: "renderer", path: path.join(APP_ROOT, "release-notes.js") },
        ],
        saveRestartRecovery: () => restartRecoveryStore.save(channelManager.runningSessions()),
        logger: (message) => console.log(`[dev] ${message}`),
      })
    : null;
  const piMaintenance = new PiMaintenanceRunner({
    appRoot: APP_ROOT,
    resolveNode: (operation) => require(path.join(__dirname, "..", "..", "tools", "node-runtime.js")).resolveNodeForSpawn({ preferBundled: operation === "prepare-startup" }),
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
    nativeImage,
    Menu,
    fs,
    Notification,
    platform: process.platform,
    getWindow: () => win,
    getStartupRecoveryResult: () => startup.startupRecoveryResult,
    getStartupWarnings: () => startup.startupWarnings,
    loadConfig,
    resolvePiCli,
    getProjects,
    getProjectState,
    configStore,
    appearanceStore,
    modelsStore,
    antigravityAcp,
    emptyProjectCwd,
    resolveStartupCwd,
    channelManager,
    sessionStorageResult,
    getSystemProxyEnabled: systemProxy.isEnabled,
    getSystemProxyUrl: systemProxy.url,
    setSystemProxy: systemProxy.set,
    applyUiZoom,
  });
  registerAgentIpc({
    ipcMain,
    fs,
    shell,
    configStore,
    getAgentBridgesReady: () => startup.agentBridgesReady,
    channelManager,
    listSessions,
    listedSession,
    searchSessionContents,
    getPinned,
    getProjects,
    getSessionsRoot,
    sessionHasMessages,
    buildChatReferenceContext,
    dialog,
    BrowserWindow,
    workspaceCheckpoints,
    sendToRenderer,
  });

  const restartIdleChannels = () => resourceReloader.restartIdleChannels();
  const { PiServices } = require("./pi-services");
  piServices = new PiServices({ resolvePiCli, getAgentDir, agentRuntime, getCwd: () => channelManager.getCurrentCwd(),
    openExternal: (url) => {
      if (!/^https:\/\//i.test(url)) throw new Error("登录地址必须使用 HTTPS");
      return shell.openExternal(url);
    }, sendToRenderer });
  const worktreeService = createWorktreeService({
    git,
    store: worktreeStore,
    isCwdBusy: (cwd) => channelManager.poolStatus().some((entry) => entry.cwd === cwd),
    releaseCwd: (cwd) => channelManager.releaseCwd(cwd),
    copyTrust: (fromCwd, toCwd) => piServices.copyTrust(fromCwd, toCwd),
    onChange: (change) => {
      excludeWorktreeProjects();
      sendToRenderer("worktrees:changed", change);
    },
  });
  worktreeServiceRef = worktreeService;
  registerWorktreeIpc({ ipcMain, service: worktreeService, store: worktreeStore });
  const platformIpc = registerPlatformIpc({
    piServices,
    filePreview,
    getProjects,
    getGeneralSettings: () => readGeneralSettings(configStore.load(), defaultEmptyProjectCwd),
    mapAgentPath: (value) => agentRuntime.toHostPath(value),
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
    chatGPTAccount,
    codexKernel,
    antigravityAcp,
    fileAccess,
  });
  registerGeneralSettingsIpc({
    ipcMain, configStore, defaultCwd: defaultEmptyProjectCwd, activeSettings: activeGeneralSettings,
    openers: platformIpc.projectOpeners, dialog, BrowserWindow, getWindow: () => win,
  });
  const feedbackService = new FeedbackService({
    configStore,
    historyFile: path.join(app.getPath("userData"), "feedback-history.json"),
    app,
    resolvePiCli,
    dialog,
  });
  registerFeedbackIpc({ ipcMain, service: feedbackService, BrowserWindow, getWindow: () => win });
  const { checkForUpdatesAndNotify } = platformIpc;

  function startAgentBridges() {
    const bridges = [
      ["ssh", () => sshManager.startBridge()],
      ["database", () => dbManager.startAgentBridge()],
      ["vision", () => visionBridge.startBridge()],
      ["browser", () => browserManager.startBridge()],
      ["image generation", () => imageGenerationBridge.startBridge()],
      ["artifact", () => artifactBridge.startBridge()],
      ["memory", () => memoryService.startBridge(), (error) => startup.startupWarnings.push(`跨会话记忆服务启动失败：${error.message}`)],
      ["pi worker bridge", () => piWorkerBridge.startIfEnabled()],
      ["external mcp", () => externalMcp.startIfEnabled(), (error) => startup.startupWarnings.push(`终端 MCP 服务启动失败：${error.message}`)],
    ];
    // Antigravity ACP 探测会拉起外部 CLI 子进程，放后台异步刷新，绝不阻塞首屏频道启动。
    // 若首选后端已是 ACP 且有磁盘缓存，稍作错峰让首屏 ACP 频道直接回写快照，避免同时起两个 agy acp 进程。
    const preferAcp = configStore.getLastSelectedModel()?.provider === antigravityAcp.providerId && antigravityAcp.isAvailable();
    const runAntigravityWarmup = () => {
      const beforeSig = JSON.stringify(antigravityAcp.cachedModels());
      antigravityAcp.warmStatus().then((snapshot) => {
        const nextModels = antigravityAcp.cachedModels();
        const changed = JSON.stringify(nextModels) !== beforeSig;
        if (changed) channelManager.invalidateAllBundles();
        sendToRenderer("pi:event", { type: "__usage_updated__", reason: "antigravity_acp_status" });
        if (snapshot && changed) {
          sendToRenderer("pi:event", {
            type: "__models_updated__",
            providerId: antigravityAcp.providerId,
            models: nextModels,
            providerNames: { [antigravityAcp.providerId]: antigravityAcp.providerName },
            providerMeta: { [antigravityAcp.providerId]: { family: antigravityAcp.providerId, keyLabel: "官方 ACP" } },
          });
        }
        // 仅首选 ACP 后端时在启动后预热额度；非 ACP 用户在打开供应商/用量页时按需拉取，避免启动瞬间额外拉起 180MB agy usage 子进程。
        if (snapshot && snapshot.connected && preferAcp) {
          antigravityAcp.warmUsage().catch(() => null);
        }
      }).catch((error) => {
        smokeLog(`antigravity acp warmup failed: ${error && error.message}`);
      });
    };
    if (configStore.getKernelMode() !== "pi" && antigravityAcp.canBootstrap()) {
      const scheduleDeferredWarmup = (delayMs, retriesLeft) => {
        const timer = setTimeout(() => {
          if (preferAcp && retriesLeft > 0 && channelManager && typeof channelManager.hasStartingAntigravityChannel === "function"
            && channelManager.hasStartingAntigravityChannel()) {
            scheduleDeferredWarmup(2000, retriesLeft - 1);
            return;
          }
          runAntigravityWarmup();
        }, delayMs);
        if (typeof timer.unref === "function") timer.unref();
      };
      scheduleDeferredWarmup(5000, preferAcp ? 3 : 0);
    }
    // 单个桥接失败只让对应工具不可用，不影响其它桥接与频道启动。
    return Promise.all(bridges.map(([name, start, onError]) => start().catch((error) => {
      smokeLog(`${name} bridge failed: ${error && error.message}`);
      if (onError) onError(error);
      else console.error(`[${name} bridge]`, error);
    })));
  }

  Object.assign(services, {
    devReloader,
    restartRecoveryStore,
    channelManager,
    killAllChannels,
    resolvePiCli,
    applyPiRuntimePatches,
    reportPatchFailures,
    prepareMcpAuth,
    listMessagelessSessions,
    sessionHasMessages,
    prepareProject,
    piMaintenance,
    preparePiRuntime: app.isPackaged && !agentRuntime.isWsl ? async () => {
      const result = await piMaintenance.prepareStartup();
      smokeLog("startup Pi check complete");
      await bashReady;
      require("../../tools/node-runtime").resetNodeResolution();
      return result;
    } : null,
    checkForUpdatesAndNotify,
    startAgentBridges,
    resolveStartupCwd,
    frontendPackager,
    sitePublisher,
    dbManager,
    visionBridge,
    browserManager,
    imageGenerationBridge,
    artifactBridge,
    memoryService,
    sshManager,
    externalMcp,
    piWorkerBridge,
    piWorkerManager,
    remoteControl,
    terminalManager,
    terminalSwarm,
    filePreview,
  });
  return services;
}

// ---------------------------------------------------------------------------
// App lifecycle
// ---------------------------------------------------------------------------

startAppLifecycle({
  app,
  BrowserWindow,
  nativeImage,
  path,
  fs,
  startup,
  createWindow,
  getWindow: () => win,
  initServices: initDeferredServices,
  getServices: () => services,
  shell,
  smokeLog,
  configureSystemProxy: systemProxy.configure,
  sendToRenderer,
  silentTest: SILENT_TEST,
  appRoot: APP_ROOT,
  confirmExit: () => confirmRunningSessions("退出应用"),
});
