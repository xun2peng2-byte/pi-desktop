"use strict";

const { app, BrowserWindow, ipcMain, dialog, shell, clipboard, nativeImage, safeStorage, session, Notification, Menu, screen, protocol, net, nativeTheme } = require("electron");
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
  delete process.env.PI_CLI_PATH; // 自定义 CLI 是开发出口，发布包只使用经过验收的内置运行时。
}

const { AppConfigStore, usableProjectCwd } = require("./app-config-store");
const { restoreWindowBounds } = require("./window-bounds");
const { AgentEnvironment } = require("./agent-environment");
const { readGeneralSettings, registerGeneralSettingsIpc } = require("./general-settings");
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
const SitePublisher = app.isPackaged ? null : require("./site-publisher").SitePublisher;
const { FrontendPackager } = require("./frontend-packager");
const { resolvePiCli } = require("./pi-path");
const { applyPiRuntimePatches, reportPatchFailures } = require("../../tools/pi-runtime-patches");
const { prepareMcpAuthForPi } = require("./mcp-auth-compat");
const { PiRpcClient } = require("./rpc-client");
const { createAgentAdapter } = require("./agent-adapter");
const { readDshProfileConfig } = require("./dsh-config");
const { describeImages } = require("./vision-describe");
const { kernelConfig, resolveKernelExecutable, buildKernelLaunch, kernelForVirtualSession, probeKernelVersion, KERNELS, normalizePermissionMode, permissionModesForKernel } = require("./agent-kernels");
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
const { ShellIntegration } = require("./shell-integration");
const { TerminalCompletion } = require("./terminal-completion");
const { TerminalHistory } = require("./terminal-history");
const { TerminalAi } = require("./terminal-ai");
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
const { ArtifactThumbnails, SCHEME: ARTIFACT_SCHEME, createArtifactProtocolHandler, registerArtifactScheme } = require("./artifact-protocol");
const { registerArtifactIpc } = require("./artifacts-ipc");
const { RUNNER_SCHEME_PRIVILEGE, SCHEME: GENUI_SCHEME, createRunnerProtocolHandler } = require("./genui/runner");
const { SCHEME: PREVIEW_SCHEME, SCHEME_PRIVILEGE: PREVIEW_SCHEME_PRIVILEGE, createFilePreviewService } = require("./file-preview");
const { GenuiStateStore } = require("./genui/state-store");
const { registerGenuiIpc } = require("./genui/ipc");
const { PlanModeStore, registerPlanModeIpc } = require("./plan-modes");
const { WorktreeStore, createWorktreeService, registerWorktreeIpc } = require("./worktrees");
const { registerAppIpc } = require("./app-ipc");
const { forkUserMessage, registerAgentIpc, sendCommand: sendAgentCommand } = require("./agent-ipc");
const { registerPlatformIpc } = require("./ipc-services");
const { RemoteControlManager } = require("./remote-control");
const { createRemoteFileReader } = require("./remote-files");
const { createFileAccess } = require("./file-access");
const { WorkspaceCheckpoints } = require("./workspace-checkpoints");
const { httpsUrl, installIpcSenderGuard, protectWindowNavigation } = require("./ipc-security");
const { createStartupState, startAppLifecycle } = require("./app-lifecycle");
const {
  MAX_CONSECUTIVE: AUTO_CONTINUE_MAX,
  detectPrematureEnd,
  continuePrompt,
  restartContinuePrompt,
  canScheduleRecovery,
} = require("./auto-continue");

// pi-artifact:// 与智能界面沙箱 pi-genui:// 必须在 app ready 之前登记为标准安全协议，iframe 才能按独立来源加载。
registerArtifactScheme(protocol, [RUNNER_SCHEME_PRIVILEGE, PREVIEW_SCHEME_PRIVILEGE]);

const DEV = !app.isPackaged && process.argv.includes("--dev");
// DEV_WORKBENCH_BEGIN
const DEV_WORKBENCH = !app.isPackaged && (DEV || process.argv.includes("--workbench"));
// DEV_WORKBENCH_END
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
function confirmRunningSessions(action, parent = win) {
  const running = channelManager.channelStates().filter((item) => item.busy || item.pendingUi);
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
let remoteControl = null;
const rendererFile = path.join(__dirname, "..", "renderer", "index.html");
const fileAccess = createFileAccess({ path });
const workspaceCheckpoints = new WorkspaceCheckpoints({
  dataDir: path.join(app.getPath("userData"), "workspace-checkpoints"),
  fs,
  path,
  git,
  logger: smokeLog,
});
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
const activeGeneralSettings = readGeneralSettings(configStore.read(), defaultEmptyProjectCwd);
let emptyProjectCwd = activeGeneralSettings.emptyProjectCwd;
try { fs.mkdirSync(emptyProjectCwd, { recursive: true }); } catch (error) {
  startup.startupWarnings.push(`无项目任务目录无法使用：${emptyProjectCwd}（${error.message}），本次使用默认目录`);
  emptyProjectCwd = defaultEmptyProjectCwd;
  fs.mkdirSync(emptyProjectCwd, { recursive: true });
}
activeGeneralSettings.emptyProjectCwd = emptyProjectCwd;
configStore.fallbackCwd = emptyProjectCwd;
for (const directory of [emptyProjectCwd, ...(configStore.read().emptyProjectDirectories || [])]) configStore.excludedProjects.add(directory);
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
configureSessionKernelResolver((file) => configStore.getSessionKernel(file));
configureExternalSessionResolver(() => [...configStore.getCodexSessions(), ...configStore.getDshSessions()]);
const appearanceStore = new AppearanceStore({
  configStore,
  assetDir: path.join(app.getPath("userData"), "appearance"),
});
const loadConfig = () => configStore.read();
// 上次打开的项目目录若已不存在（换机迁移、目录被删、外接盘未挂载），启动时回退到
// 空项目：拿失效目录去启动 pi 只会得到误导性的 "spawn node.exe ENOENT"。
const resolveStartupCwd = () => {
  const lastCwd = loadConfig().lastCwd;
  // 上次停在工作树里：目录还在就回到那里，否则回到它的原项目
  const worktree = worktreeStore.get(lastCwd);
  if (worktree) return fs.existsSync(worktree.cwd) ? worktree.cwd : usableProjectCwd(worktree.project, emptyProjectCwd);
  return configStore.excludedProjects.has(lastCwd) ? emptyProjectCwd : usableProjectCwd(lastCwd, emptyProjectCwd);
};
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
  if (enabled === getSystemProxyEnabled()) return { enabled, url: systemProxyUrl };
  if (!confirmRunningSessions("切换系统代理")) return { canceled: true, enabled: getSystemProxyEnabled(), url: systemProxyUrl };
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
const getAgentKernel = (environment = agentRuntime.environment) => {
  const config = loadConfig();
  return kernelConfig(environment === "wsl" ? config.wslAgentKernel || { ...config.agentKernel, path: "" } : config.agentKernel);
};
// DeepSeek Harness 的 CLI 路径单独持久化：切到 Pi/Codex 时 agentKernel.path 会换成别的内核的
// 路径，不能拿它当 dsh 的配置源（Codex 曾经踩过这个坑，见 agent-kernels 的候选路径注释）。
const getDshPath = () => {
  const value = loadConfig()[agentRuntime.isWsl ? "wslDshPath" : "dshPath"];
  return typeof value === "string" ? value.trim() : "";
};
const getDshKernel = () => ({ id: "dsh", path: getDshPath() });
const getKernelConfig = (id) => {
  const config = loadConfig();
  const current = getAgentKernel();
  const saved = config[agentRuntime.isWsl ? "wslAgentKernels" : "agentKernels"]?.[id];
  const next = kernelConfig(saved || (current.id === id ? current : { id }));
  if (id === "dsh" && !next.path) next.path = getDshPath();
  return next;
};
const getAgentKernelStatus = () => {
  const kernel = getAgentKernel();
  if (agentRuntime.isWsl) {
    try { return { kernel, available: true, executable: agentRuntime.resolveExecutable(kernel), error: null }; }
    catch (error) { return { kernel, available: false, executable: null, error: error.message }; }
  }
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
  const next = kernelConfig({ ...getKernelConfig(kernelConfig(value).id), ...value });
  if (next.id === "dsh" && !next.path) next.path = getDshPath();
  if (agentRuntime.isWsl) agentRuntime.resolveExecutable(next);
  else if (next.id !== "pi") resolveKernelExecutable(next);
  return next;
};
const saveAgentKernel = (value) => {
  const next = validateAgentKernel(value);
  configStore.update((config) => {
    const key = agentRuntime.isWsl ? "wslAgentKernels" : "agentKernels";
    const previous = getAgentKernel();
    config[key] = { ...config[key], [previous.id]: previous, [next.id]: next };
    config[agentRuntime.isWsl ? "wslAgentKernel" : "agentKernel"] = next;
    if (next.id === "dsh" && next.path) config[agentRuntime.isWsl ? "wslDshPath" : "dshPath"] = next.path;
  });
  return next;
};
const saveDshPath = (value) => {
  const next = String(value || "").trim();
  if (next) {
    if (agentRuntime.isWsl) agentRuntime.resolveExecutable({ id: "dsh", path: next });
    else resolveKernelExecutable({ id: "dsh", path: next });
  }
  configStore.update((config) => {
    config[agentRuntime.isWsl ? "wslDshPath" : "dshPath"] = next;
    const preferences = agentRuntime.isWsl ? "wslAgentKernels" : "agentKernels";
    config[preferences] = { ...config[preferences], dsh: { ...getKernelConfig("dsh"), path: next } };
    const key = agentRuntime.isWsl ? "wslAgentKernel" : "agentKernel";
    if (kernelConfig(config[key]).id === "dsh") config[key] = { id: "dsh", path: next, permissionMode: kernelConfig(config[key]).permissionMode };
  });
  return { path: next };
};
// 权限档位是内核级设置：不重启进程池，直接把新档位下发给在跑的适配器
// （dsh 立即影响后续权限请求，codex 下一轮 turn/start 生效），并持久化给之后新建的频道。
// 内核以「当前正在说话」的为准：从列表点开外部内核会话会隐含切内核，此时配置档位也要对齐，
// 否则会出现界面按 dsh 显示权限、主进程却按 pi 拒绝的矛盾。
const saveAgentPermissionMode = (value) => {
  const active = channelManager.getActiveKernel();
  const modes = permissionModesForKernel(active.id);
  if (!modes.length) throw new Error(`${KERNELS[active.id].label} 不支持权限档位设置`);
  const mode = normalizePermissionMode(value);
  if (!modes.includes(mode)) throw new Error(`${KERNELS[active.id].label} 不支持「${mode}」权限档位`);
  channelManager.setPermissionMode(mode);
  const current = getAgentKernel();
  // 路径沿用各自内核的配置源：dsh 的绝对路径单独存在 dshPath，别被空 path 覆盖掉。
  let path = active.id === current.id ? current.path : "";
  if (active.id === "dsh" && !path) path = getDshPath();
  const next = { id: active.id, path, permissionMode: mode };
  configStore.update((config) => {
    config[agentRuntime.isWsl ? "wslAgentKernel" : "agentKernel"] = next;
    const key = agentRuntime.isWsl ? "wslAgentKernels" : "agentKernels";
    config[key] = { ...config[key], [next.id]: next };
  });
  return next;
};

async function getDshStatus() {
  const kernel = getDshKernel();
  let executable = null;
  let version = null;
  let error = null;
  let configProfiles = [];
  try {
    executable = agentRuntime.isWsl ? agentRuntime.resolveExecutable(kernel) : resolveKernelExecutable(kernel);
    version = (await probeKernelVersion(kernel, { runtime: agentRuntime })).version;
    configProfiles = readDshProfileConfig({ runtime: agentRuntime }).profiles;
  } catch (probeError) {
    error = String(probeError && probeError.message ? probeError.message : probeError);
  }
  return {
    available: !error,
    executable,
    version,
    path: kernel.path,
    error,
    configProfiles,
    // 只数桌面端自己索引过的会话：dsh 自己的会话表里全是各客户端启动时留下的空会话。
    sessions: configStore.getDshSessions().length,
  };
}

async function openDshWeb() {
  // 同样走 buildKernelLaunch：Windows 上 npm 的 dsh 是 .cmd，spawn 会 EINVAL。
  const launch = buildKernelLaunch(getDshKernel(), { launchArgs: ["web"], runtime: agentRuntime, cwd: resolveStartupCwd() });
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
const thinkingEffortMigration = modelsStore.migrateThinkingEffort();
if (thinkingEffortMigration.error) startup.startupWarnings.push(`模型思考配置迁移失败：${thinkingEffortMigration.error}`);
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
  loadModelRuntime: () => piServices.runtime(),
});
const artifactStore = new ArtifactStore({ root: path.join(getAgentDir(), "artifacts") });
const planModeStore = new PlanModeStore({ file: path.join(app.getPath("userData"), "plan-mode-sessions.json") });
const broadcastPlanMode = (payload) => sendToRenderer("planMode:changed", payload);
registerPlanModeIpc({ ipcMain, store: planModeStore, onChange: broadcastPlanMode });
const genuiStateStore = new GenuiStateStore({ root: path.join(app.getPath("userData"), "genui-state") });
registerGenuiIpc({ ipcMain, store: genuiStateStore });
const artifactBridge = new ArtifactBridge({
  store: artifactStore,
  genuiStates: genuiStateStore,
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
const filePreview = createFilePreviewService({ fs, path });
app.whenReady().then(() => {
  protocol.handle(ARTIFACT_SCHEME, createArtifactProtocolHandler({ store: artifactStore, thumbnails: artifactThumbnails }));
  protocol.handle(GENUI_SCHEME, createRunnerProtocolHandler());
  protocol.handle(PREVIEW_SCHEME, filePreview.createProtocolHandler(net));
});
registerArtifactIpc({
  ipcMain, store: artifactStore, dialog, shell, fs, BrowserWindow, getWindow: () => win,
  onChange: (payload) => sendToRenderer("artifacts:changed", payload),
});

// ---------------------------------------------------------------------------
// Window
// ---------------------------------------------------------------------------

// opts: { hash, mini, width, height, x, y }；mini 为标签页拆分出去的小窗（小尺寸 + 默认置顶）。
function createWindow(opts = {}) {
  const mini = !!opts.mini;
  const savedBounds = mini ? null : restoreWindowBounds(configStore.read().windowBounds, screen.getAllDisplays());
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
    if (target === win) {
      win = null;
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

const terminalSuggestMode = () => readGeneralSettings(configStore.read(), defaultEmptyProjectCwd).terminalSuggest;
const terminalManager = new TerminalManager({
  pty: require("node-pty"),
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
      const settings = readGeneralSettings(configStore.read(), defaultEmptyProjectCwd);
      return { model: settings.terminalAiModel, thinking: settings.terminalAiThinking };
    },
  }),
  suggestMode: terminalSuggestMode,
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

const sitePublisher = SitePublisher ? new SitePublisher({
  listConnections: () => sshManager.listConnections(),
  resolveConnection: (reference) => sshManager.resolveConnection(reference),
  knownHostsFile: () => sshManager.knownHostsFile(),
  sshRuntime: () => sshManager.runtimeInfo(),
  loadPublishConfig: () => loadConfig().sitePublish,
  savePublishConfig: (sitePublish) => configStore.update((config) => { config.sitePublish = sitePublish; }),
  sendToRenderer,
}) : null;
const frontendPackager = new FrontendPackager({ sendToRenderer });

// DEV_WORKBENCH_BEGIN
// ---------------------------------------------------------------------------
// 破限提示词开关（机制移植自 ZiChuanLan/pi-purge）：把 pi 自身的系统提示词换成
// config.purge.persona 指向的人设文件。与发布功能同一种存在方式：只在源码运行期（任何
// 未打包启动）可用，打包时 removeDevelopmentWorkbench 删除 devtools/ 并剥离本段，
// 安装包里既没有代码也没有扩展与默认人设。
const PURGE_MODES = Object.freeze(["strict", "replace", "append"]);
const PURGE_PERSONA_DEFAULT = path.join(APP_ROOT, "devtools", "purge", "persona.md");
const readPurge = () => {
  const value = configStore.read().purge || {};
  return {
    enabled: value.enabled === true,
    mode: PURGE_MODES.includes(value.mode) ? value.mode : "strict",
    persona: typeof value.persona === "string" && value.persona.trim() ? value.persona.trim() : PURGE_PERSONA_DEFAULT,
  };
};
const purgeEnvironment = () => {
  const purge = readPurge();
  if (!purge.enabled) return {};
  return { PI_DESKTOP_PURGE: "1", PI_DESKTOP_PURGE_MODE: purge.mode, PI_DESKTOP_PURGE_PERSONA: purge.persona };
};
const setPurge = (patch) => {
  const input = patch && typeof patch === "object" ? patch : {};
  const next = readPurge();
  if ("enabled" in input) next.enabled = input.enabled === true;
  if ("mode" in input) {
    if (!PURGE_MODES.includes(input.mode)) throw new Error(`未知破限模式：${input.mode}`);
    next.mode = input.mode;
  }
  if ("persona" in input) {
    const value = String(input.persona || "").trim();
    if (value && !path.isAbsolute(value)) throw new Error("人设文件必须是绝对路径");
    next.persona = value ? value : PURGE_PERSONA_DEFAULT;
  }
  if (next.enabled && !fs.existsSync(next.persona)) throw new Error(`人设文件不存在：${next.persona}`);
  if (!confirmRunningSessions("切换破限提示词")) return { canceled: true };
  configStore.update((config) => { config.purge = next; });
  // 与系统代理同一条重启路径：闲置频道立即重建，忙碌的等本轮结束后重连。
  channelManager.restartForProxy("purge-changed");
  return { canceled: false };
};
ipcMain.handle("purge:get", () => ({ ok: true, ...readPurge() }));
ipcMain.handle("purge:set", (_event, patch) => {
  try {
    return { ok: true, ...setPurge(patch), ...readPurge() };
  } catch (error) {
    return { ok: false, error: String(error && error.message ? error.message : error), ...readPurge() };
  }
});

// metis-reverse 逆向 MCP 开关（Wholiver/metis-reverse）：与破限提示词同一种存在方式，只在
// 源码运行期可用。服务由 devtools/metis/extension.ts 按会话 registerMcpServer，不写 mcp.json，
// 所以打包版与普通 pi 都看不到它；仓库与 .venv 放在 config.metis.root（默认 userData 下）。
const metisCore = require("../../devtools/metis/metis-core");
const METIS_ROOT_DEFAULT = path.join(app.getPath("userData"), "dev-workbench", "metis-reverse");
let metisInstalling = null;
const readMetis = () => {
  const value = configStore.read().metis || {};
  const root = typeof value.root === "string" && value.root.trim() ? value.root.trim() : METIS_ROOT_DEFAULT;
  return { enabled: value.enabled === true, skill: value.skill !== false, root, installing: !!metisInstalling, ...metisCore.metisStatus(root) };
};
const metisEnvironment = () => {
  const metis = readMetis();
  if (!metis.enabled) return {};
  // *_DIR 结尾：WSL 内核下 agentEnv 会自动换成 /mnt/... 路径。
  return { PI_DESKTOP_METIS: "1", PI_DESKTOP_METIS_DIR: metis.root, PI_DESKTOP_METIS_SKILL: metis.skill ? "1" : "0" };
};
const setMetis = (patch) => {
  const input = patch && typeof patch === "object" ? patch : {};
  const current = readMetis();
  const next = { ...current };
  if ("enabled" in input) next.enabled = input.enabled === true;
  if ("skill" in input) next.skill = input.skill === true;
  if ("root" in input) {
    const value = String(input.root || "").trim();
    if (value && !path.isAbsolute(value)) throw new Error("metis-reverse 目录必须是绝对路径");
    next.root = value ? value : METIS_ROOT_DEFAULT;
  }
  if (next.enabled) {
    if (metisInstalling) throw new Error("metis-reverse 正在安装，完成后再开启");
    const status = metisCore.metisStatus(next.root);
    if (!status.cloned) throw new Error(`目录里没有 metis-reverse：${next.root}。先点“安装”，或选择已有仓库`);
    if (!status.ready) throw new Error(`依赖尚未安装：先点“安装”，或在 ${next.root} 执行 uv ${metisCore.SYNC_ARGS.join(" ")}`);
    const problem = metisCore.piSettingsProblem(getAgentDir());
    if (problem) throw new Error(problem);
  }
  const save = () => configStore.update((config) => { config.metis = { enabled: next.enabled, skill: next.skill, root: next.root }; });
  // 关着时改目录或技能不影响任何会话，不必打断。
  if (!current.enabled && !next.enabled) { save(); return { canceled: false }; }
  if (!confirmRunningSessions("切换 metis-reverse")) return { canceled: true };
  save();
  channelManager.restartForProxy("metis-changed");
  return { canceled: false };
};
const metisResult = (fn) => {
  try {
    return { ok: true, ...fn(), ...readMetis() };
  } catch (error) {
    return { ok: false, error: String(error && error.message ? error.message : error), ...readMetis() };
  }
};
ipcMain.handle("metis:get", () => ({ ok: true, ...readMetis() }));
ipcMain.handle("metis:set", (_event, patch) => metisResult(() => setMetis(patch)));
ipcMain.handle("metis:choose", async () => {
  const selected = await dialog.showOpenDialog(win, { title: "选择 metis-reverse 仓库目录", properties: ["openDirectory", "createDirectory"] });
  if (selected.canceled || !selected.filePaths[0]) return { ok: true, canceled: true, ...readMetis() };
  return metisResult(() => setMetis({ root: selected.filePaths[0] }));
});
ipcMain.handle("metis:install", async () => {
  if (metisInstalling) return { ok: false, error: "metis-reverse 正在安装", ...readMetis() };
  let failure = null;
  metisInstalling = metisCore.installMetis(readMetis().root);
  try {
    await metisInstalling;
  } catch (error) {
    failure = error;
  } finally {
    metisInstalling = null;
  }
  return failure
    ? { ok: false, error: String(failure && failure.message ? failure.message : failure), ...readMetis() }
    : { ok: true, ...readMetis() };
});

// 工作台 Seep MCP 交给模型：仓库与 Python 仍在开发者工作台的 Seep 连接设置里配置
// （dev-workbench/seep.json），这里只决定 pi 会话是否注册它，让模型按用户需求自动调用。
const { SeepIntegration } = require("../../devtools/seep");
const seepStatus = () => new SeepIntegration(path.join(app.getPath("userData"), "dev-workbench")).status();
const readSeepAgent = () => ({ enabled: (configStore.read().seepAgent || {}).enabled === true, ...seepStatus() });
const seepEnvironment = () => {
  const seep = readSeepAgent();
  if (!seep.enabled) return {};
  return { PI_DESKTOP_SEEP: "1", PI_DESKTOP_SEEP_DIR: seep.root, PI_DESKTOP_SEEP_PYTHON_PATH: seep.python };
};
const setSeepAgent = (patch) => {
  const enabled = !!(patch && patch.enabled === true);
  if (enabled === readSeepAgent().enabled) return { canceled: false };
  if (enabled) {
    const status = seepStatus();
    if (!status.mcpAvailable) throw new Error(`还没有可用的 Seep 仓库：先在开发者工作台“Seep 工具 → 连接设置”里获取或选择（${status.root}）`);
    const problem = metisCore.piSettingsProblem(getAgentDir());
    if (problem) throw new Error(problem);
  }
  if (!confirmRunningSessions("切换 Seep 交给模型")) return { canceled: true };
  configStore.update((config) => { config.seepAgent = { enabled }; });
  channelManager.restartForProxy("seep-changed");
  return { canceled: false };
};
ipcMain.handle("seepAgent:get", () => ({ ok: true, ...readSeepAgent() }));
ipcMain.handle("seepAgent:set", (_event, patch) => {
  try {
    return { ok: true, ...setSeepAgent(patch), ...readSeepAgent() };
  } catch (error) {
    return { ok: false, error: String(error && error.message ? error.message : error), ...readSeepAgent() };
  }
});
// DEV_WORKBENCH_END

const { createChannelManager } = require("./channel-manager");

const channelManager = createChannelManager({
  agentRuntime,
  fs,
  os,
  resolvePiCli,
  PiRpcClient,
  createAgentAdapter,
  getAgentKernel,
  getAgentKernelStatus,
  getKernelConfig,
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
  describePromptImages: (text, images, context) => {
    const config = readModelsConfig();
    return describeImages(text, images, { ...context, providers: config.providers,
      visionModel: config.visionModel, fetch: providerAutomation.fetch });
  },
  getLastSelectedModel: (kernel) => configStore.getLastSelectedModel(kernel),
  rememberLastSelectedModel: (provider, modelId, kernel) => configStore.rememberLastSelectedModel(provider, modelId, kernel),
  rememberCwd,
  rememberSessionKernel: (file, kernel) => configStore.setSessionKernel(file, kernel),
  rememberExternalSession: (session) => configStore.setExternalSession({ ...session, agentEnvironment: agentRuntime.sessionMetadata() }),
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
    PI_DESKTOP_CODEX_CONFIG_PATH: configStore.file,
    ...systemProxyEnvironment(),
    ...bashRuntime.environment({ appRoot: APP_ROOT }),
    ...sshManager.bridgeEnvironment(),
    ...dbManager.agentBridgeEnvironment(),
    ...visionBridge.environment(),
    ...browserManager.environment(),
    ...imageGenerationBridge.environment(),
    ...artifactBridge.environment(),
    ...memoryService.environment(),
    // DEV_WORKBENCH_BEGIN
    ...purgeEnvironment(),
    ...metisEnvironment(),
    ...seepEnvironment(),
    // DEV_WORKBENCH_END
  }),
  getRuntimeReady: () => startup.agentBridgesReady,
  onChannelEvent: (payload) => {
    if (remoteControl) remoteControl.forwardChannelEvent(payload);
  },
  smokeLog,
  dev: DEV,
  historyCacheDir: path.join(app.getPath("userData"), "session-history-index"),
  emptyProjectCwd,
  workspaceCheckpoints,
  confirmKernelSwitch: () => confirmRunningSessions("切换 Agent 内核"),
});
const {
  killAllChannels,
  prepareProject,
  allChannelsIdle,
} = channelManager;
const remoteFileReader = createRemoteFileReader({ fs, path });
remoteControl = new RemoteControlManager({
  configStore,
  sendToRenderer,
  getSnapshot: () => channelManager.getActiveBundle(),
  getNavigation: async () => ({ projects: getProjects(), sessions: await listSessions() }),
  getPendingUi: () => channelManager.getActivePendingUi(),
  sendCommand: (command) => sendAgentCommand(channelManager, command),
  switchProject: (cwd) => channelManager.connectProject(cwd),
  switchSession: (file) => channelManager.switchToSession(file),
  newSession: () => channelManager.newSession(),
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
  defaultRelayUrl: process.env.PI_DESKTOP_REMOTE_RELAY_URL || "",
  defaultLanRelayUrl: process.env.PI_DESKTOP_REMOTE_LAN_RELAY_URL || "",
  defaultWebUrl: process.env.PI_DESKTOP_REMOTE_WEB_URL || "",
});
remoteControl.registerIpc(ipcMain);
remoteControl.resume().catch((error) => console.warn("[remote-control] resume failed:", error && error.message ? error.message : error));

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
  getAgentKernel,
  getAgentKernelStatus,
  saveAgentKernel,
  validateAgentKernel,
  saveAgentPermissionMode,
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
  workspaceCheckpoints,
});

const restartIdleChannels = () => resourceReloader.restartIdleChannels();
const { PiServices } = require("./pi-services");
const piServices = new PiServices({ resolvePiCli, getAgentDir, agentRuntime, getCwd: () => channelManager.getCurrentCwd(),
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
registerWorktreeIpc({ ipcMain, service: worktreeService, store: worktreeStore });
const platformIpc = registerPlatformIpc({
  piServices,
  filePreview,
  getGeneralSettings: () => readGeneralSettings(configStore.read(), defaultEmptyProjectCwd),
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
  codexAccount,
  getCodexFastMode,
  setCodexFastMode,
  fileAccess,
});
registerGeneralSettingsIpc({
  ipcMain, configStore, defaultCwd: defaultEmptyProjectCwd, activeSettings: activeGeneralSettings,
  getAgentKernel, openers: platformIpc.projectOpeners, dialog, BrowserWindow, getWindow: () => win,
});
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
    artifactBridge.startBridge().catch((error) => {
      smokeLog(`artifact bridge failed: ${error && error.message}`);
      console.error("[artifact bridge]", error);
    }),
    memoryService.startBridge().catch((error) => {
      smokeLog(`memory bridge failed: ${error && error.message}`);
      startup.startupWarnings.push(`跨会话记忆服务启动失败：${error.message}`);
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
  prepareMcpAuth,
  listMessagelessSessions,
  shell,
  smokeLog,
  prepareProject,
  piMaintenance,
  preparePiRuntime: app.isPackaged && !agentRuntime.isWsl ? async () => {
    const result = await piMaintenance.prepareStartup();
    require("../../tools/node-runtime").resetNodeResolution();
    return result;
  } : null,
  checkForUpdatesAndNotify,
  startAgentBridges,
  sendToRenderer,
  silentTest: SILENT_TEST,
  appRoot: APP_ROOT,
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
  remoteControl,
  confirmExit: () => confirmRunningSessions("退出应用"),
});
