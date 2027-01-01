// PI Desktop 主进程入口，在窗口和后端启动前选定当前账号空间。
"use strict";

const { app, BrowserWindow, ipcMain, dialog, shell, clipboard, nativeImage, safeStorage, session, Notification, Menu, screen, protocol, net, nativeTheme } = require("electron");
const fs = require("fs");
const path = require("path");
const { execFile, spawn } = require("child_process");
const { runtimeRootForInstallation } = require("./runtime-root");
const { ensureWindowsSystemPath } = require("./windows-path");

// 父进程可能以缺失 System32 的 PATH 启动本应用，先补齐，所有终端 / ACP / pi 子进程统一继承。
ensureWindowsSystemPath(process.env);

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
const { createStartupState, startAppLifecycle, shutdownAppServices } = require("./app-lifecycle");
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
function runningSessions(includeTasks) {
  const running = services.channelManager?.channelStates().filter(item => item.busy || item.pendingUi) || [];
  if (!includeTasks) return running;
  for (const worker of services.piWorkerManager?.listWorkers() || []) {
    if (worker.status === "starting" || worker.status === "running")
      running.push({ label: "协作任务 · " + worker.title, cwd: worker.cwd });
  }
  const automation = services.automation;
  if (automation?.running.size) {
    for (const rule of automation.rules()) {
      if (automation.running.has(rule.id) && rule.action !== "agent")
        running.push({ label: "自动化 · " + rule.title, cwd: rule.cwd });
    }
  }
  return running;
}
async function confirmRunningSessions(action, parent = win) {
  const running = runningSessions(action === "关闭窗口" || action === "退出应用");
  if (!running.length || SILENT_TEST) return true;
  const detail = running.slice(0, 10).map((item) => `• ${item.label || path.basename(item.file || item.cwd || "未保存会话")}（${item.cwd || "无项目"}）`).join("\n");
  const options = {
    type: "warning", title: "运行中的会话", buttons: ["取消", "继续"], defaultId: 0, cancelId: 0, noLink: true,
    message: `${action}时仍有 ${running.length} 个会话或任务正在运行或等待确认`,
    detail: `${detail}${running.length > 10 ? `\n另有 ${running.length - 10} 个会话或任务` : ""}\n\n关闭最后一个窗口或退出应用会中断这些任务。切换内核或代理时，已有任务会继续在后台执行。`,
  };
  const { response } = await (parent && !parent.isDestroyed()
    ? dialog.showMessageBox(parent, options)
    : dialog.showMessageBox(options));
  return response === 1;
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

const profile = require("./sync/profile").selectProfile(app.getPath("userData"));
// Chromium 的标签、草稿和外观镜像同样按账号分区。系统密钥和应用运行时仍归本机所有。
if (profile.browser) app.setPath("sessionData", profile.browser);
const defaultEmptyProjectCwd = path.join(profile.directory, "empty-project");
const configStore = new AppConfigStore(
  profile.configFile,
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
  assetDir: path.join(profile.directory, "appearance"),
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
      backgroundThrottling: !SILENT_TEST,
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
      : !app.isPackaged && process.env.PI_DESKTOP_SMOKE_PROMPT
        ? "smoke:" + encodeURIComponent(process.env.PI_DESKTOP_SMOKE_PROMPT)
        : "",
  });
  if (DEV && !SILENT_TEST) target.webContents.openDevTools({ mode: "detach" });

  smokeLog(mini ? "popout window created" : "window created");
  target.webContents.on("did-finish-load", () => {
    smokeLog("did-finish-load");
    const smokeTheme = !app.isPackaged && process.env.PI_DESKTOP_SMOKE_THEME;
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
  let closing = false;
  target.on("close", (event) => {
    smokeLog("window close requested remaining=" + windows.size);
    const needsConfirm = !SILENT_TEST && !startup.quitting && !closing && windows.size === 1 &&
      runningSessions(true).length > 0;
    if (needsConfirm) {
      event.preventDefault();
      if (startup.confirming) return;
      startup.confirming = true;
      confirmRunningSessions("关闭窗口", target).then(ok => {
        if (!ok || target.isDestroyed()) return;
        closing = true;
        startup.confirming = false;
        setImmediate(() => { if (!target.isDestroyed()) target.close(); });
      }).catch(error => smokeLog(errorText(error))).finally(() => { startup.confirming = false; });
      return;
    }
    saveBounds();
  });
  const windowId = target.webContents.id;
  target.on("closed", () => {
    clearTimeout(boundsTimer);
    windows.delete(target);
    smokeLog("window closed remaining=" + windows.size);
    contextCwds.delete(windowId);
    fileAccess.clear(windowId);
    services.filePreview?.clearOwner(windowId);
    if (target === win) win = [...windows].find(w => !w.isDestroyed()) || null;
    if (!windows.size && process.platform === "darwin" && !startup.quitting) {
      services.killAllChannels?.();
      services.terminalSwarm?.shutdown();
      services.terminalManager?.killAll();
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
  const { registerArtifactIpc } = require("./artifacts-ipc");
  const { GenuiStateStore } = require("./genui/state-store");
  const { registerGenuiIpc, createCompileCache } = require("./genui/ipc");
  const { validateAnswer, createSandboxRequester } = require("./genui/autofix");
  const { PlanModeStore, registerPlanModeIpc } = require("./plan-modes");
  const { WorktreeStore, createWorktreeService, registerWorktreeIpc } = require("./worktrees");
  const { registerAppIpc } = require("./app-ipc");
  const { registerAgentIpc } = require("./agent-ipc");
  const { registerPlatformIpc } = require("./ipc-services");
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

  let channelManager = null;
  const workspaceCheckpoints = new WorkspaceCheckpoints({
    dataDir: path.join(profile.directory, "workspace-checkpoints"),
    fs,
    path,
    git,
    logger: smokeLog,
  });
  // 工作树目录不进项目列表：它的会话挂在原项目下面显示
  const worktreeStore = new WorktreeStore({ file: path.join(profile.directory, "worktrees.json") });
  const excludeWorktreeProjects = () => {
    for (const record of worktreeStore.list()) configStore.excludedProjects.add(record.cwd);
  };
  excludeWorktreeProjects();
  const agentRuntime = new AgentEnvironment({ environment: activeGeneralSettings.agentEnvironment, distribution: activeGeneralSettings.wslDistribution });
  require("./agent-environment").configureAgentEnvironment(agentRuntime);
  require("./sessions").configureSessionPathMapper((value) => agentRuntime.toHostPath(value));
  const sessionStorageResult = applyPendingSessionMigration(configStore);
  configureSessionMetadataCache(path.join(profile.directory, "session-metadata-v1.json"));
  const defaultSessionsRoot = getSessionsRoot();
  configureSessionStorageRoot(configStore.getSessionStorageDir() || profile.sessions);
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
    file: path.join(profile.directory, "pi-desktop-restart-recovery.json"),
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
  const browserManager = new BrowserManager({
    headless: file => remoteControl?.screenModeEnabled() || (!!file && file !== channelManager?.activeChannel()?.sessionFile),
  });
  let piServices = null;
  const imageGenerationBridge = new ImageGenerationBridge({
    readModelsConfig,
    fetch: providerAutomation.fetch,
    loadModelRuntime: () => piServices.runtime(),
  });
  const artifactStore = new ArtifactStore({ root: path.join(getAgentDir(), "artifacts") });
  const planModeStore = new PlanModeStore({ file: path.join(profile.directory, "plan-mode-sessions.json") });
  let remotePlanChanged;
  const broadcastPlanMode = (payload) => {
    sendToRenderer("planMode:changed", payload);
    remotePlanChanged?.(payload);
  };
  registerPlanModeIpc({ ipcMain, store: planModeStore, onChange: broadcastPlanMode });
  const genuiStateStore = new GenuiStateStore({ root: path.join(profile.directory, "genui-state") });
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
    listSessions,
    file: path.join(profile.directory, "memory.json"),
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

  const { terminalManager, terminalSwarm, bashReady } = require("./terminal-services").createTerminalServices({
    app, ipcMain, configStore, defaultEmptyProjectCwd, APP_ROOT, smokeLog, startup, sendToRenderer, antigravityAcp,
  });

  const { credentialCodec, sshManager } = require("./connection-services").createConnectionServices({
    app, ipcMain, dialog, safeStorage, dbManager, systemProxy, configStore, defaultEmptyProjectCwd, APP_ROOT, loadConfig, saveConfig, sendToRenderer, getWindow: () => win, windows, resolvePiCli,
    askSession: (...args) => channelManager.askSession(...args),
  });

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
    ...remotePc.environment(),
    // DEV_WORKBENCH_BEGIN
    ...devAgentIntegrations.environment(),
    // DEV_WORKBENCH_END
  });

  const { DesktopTools } = require("./desktop-tools");
  const createDesktopTools = (session, workerOnly) => new DesktopTools({
    services: externalMcp.services, artifactBridge, session, workerOnly,
    beforeTool: (name, current) => automation?.fire("tool_before", { tool: name, cwd: current.cwd, backend: current.backend }),
  });
  channelManager = createChannelManager({
    fs,
    resolvePiCli,
    PiRpcClient,
    codexKernel,
    artifactBridge,
    AntigravityAcpClient: AntigravityAcpAdapter,
    permissionStore: configStore,
    antigravityAcp,
    createDesktopTools, planModeStore, broadcastPlanMode,
    workersEnabled: () => piWorkerManager?.readSettings().enabled,
    getHookEnvironment: () => automation?.bridge.environment() || {},
    onAcpChannelActive: (cwd) => {
      if (piWorkerManager) piWorkerManager.prewarm(cwd).catch(() => {});
    },
    onActiveSessionChanged: () => {
      if (remoteControl) {
        remoteControl.invalidateNavCache();
        remoteControl.scheduleIndex();
      }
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
    isRemoteWatched: file => remoteControl.isWatched(file),
    onChannelEvent: (payload) => {
      if (remoteControl) remoteControl.forwardChannelEvent(payload);
      if (automation && ["agent_end", "tool_execution_start", "tool_execution_end"].includes(payload.event?.type)) automation.onEvent(payload);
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
        if (remoteControl) remoteControl.notifySessionsChanged();
      }
    },
    smokeLog,
    dev: DEV,
    historyCacheDir: path.join(profile.directory, "session-history-index"),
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
  const { piWorkerManager, wrapPiWorkerIpc } = require("./worker-services").createWorkerServices({
    app, ipcMain, configStore, resolvePiCli, codexKernel, antigravityAcp, systemProxy, getRpcEnvironment, channelManager, emptyProjectCwd, sendToRenderer, getWorktrees: () => worktreeServiceRef, smokeLog, silentTest: SILENT_TEST,
  });

  const { externalMcp, remoteControl, remotePc } = require("./remote-services").createRemoteServices({
    app, ipcMain, configStore, credentialCodec, channelManager, emptyProjectCwd, sendToRenderer, dbManager, sshManager, browserManager, memoryService, visionBridge, imageGenerationBridge, piWorkerManager, nativeImage, powerMonitor, powerSaveBlocker, getProjects, listSessions, listedSession, shell, workspaceCheckpoints, getWindow: () => win, planModeStore,
  });
  remotePlanChanged = ({ sessionFile, on }) => remoteControl.forwardChannelEvent({
    sessionFile, event: { type: "plan_mode", enabled: on },
  });

  const { automation } = require("./automation-services").createAutomationServices({
    configStore, getProjects, piWorkerManager, sendToRenderer, SILENT_TEST, Notification, getWindow: () => win, remoteControl, ipcMain, terminalSwarm, wrapPiWorkerIpc, channelManager, planModeStore,
  });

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
  const shutdownForRelaunch = () => shutdownAppServices(services, { startup, timeoutMs: 800 });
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
        beforeExit: shutdownForRelaunch,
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
    onProjectsChanged: () => remoteControl?.notifySessionsChanged(),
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
    onSessionsChanged: (change) => remoteControl?.notifySessionsChanged(change),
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
    bashReady,
    automation,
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
    beforeRelaunchExit: shutdownForRelaunch,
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
    ipcMain, configStore, sendToRenderer, defaultCwd: defaultEmptyProjectCwd, activeSettings: activeGeneralSettings,
    openers: platformIpc.projectOpeners, dialog, BrowserWindow, getWindow: () => win,
    onFullAccess: () => remoteControl.refreshPhones(),
  });
  const feedbackService = new FeedbackService({
    configStore,
    historyFile: path.join(profile.directory, "feedback-history.json"),
    app,
    resolvePiCli,
    dialog,
  });
  registerFeedbackIpc({ ipcMain, service: feedbackService, BrowserWindow, getWindow: () => win });
  const { checkForUpdatesAndNotify } = platformIpc;
  require("./sync/ipc").registerSyncIpc({
    app, profile, configStore, credentialCodec, channelManager, ipcMain, sendToRenderer,
    sessions: require("./sessions"), emptyCwd: agentRuntime.toAgentPath(emptyProjectCwd),
    defaultRoot: defaultSessionsRoot, running: () => runningSessions(true).length > 0,
  });

  const { startAgentBridges } = require("./bridge-startup").createBridgeStartup({
    automation, sshManager, dbManager, visionBridge, browserManager, imageGenerationBridge, artifactBridge, memoryService, remotePc, startup, externalMcp, configStore, antigravityAcp, channelManager, sendToRenderer, smokeLog,
  });

  Object.assign(services, {
    automation, workspaceCheckpoints,
    flushMetadataCache: require("./sessions").flushMetadataCache,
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
    preparePiRuntime: agentRuntime.isWsl ? async () => {
      await agentRuntime.check();
      return { action: "wsl", version: "Linux Node" };
    } : app.isPackaged ? async () => {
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
    piWorkerManager,
    remoteControl,
    remotePc,
    terminalManager,
    terminalSwarm,
    filePreview,
    codexRemote,
    codexKernel,
    antigravityAcp,
    chatGPTAccount,
    stopSideChats,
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
  confirmExit: () => !windows.size || confirmRunningSessions("退出应用"),
});
