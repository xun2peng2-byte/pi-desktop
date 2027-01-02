// 协调会话频道池、内核启动和空闲频道回收。
"use strict";

const { createChannelSettings } = require("./channel-settings");
const { agentRoots } = require("./usage-sources");
const { BUILTIN_PROVIDER_NAMES, createChannelBundleBuilder } = require("./channel-bundle");
const { createChannelRuntime } = require("./channel-runtime");
const { createChannelSpares } = require("./channel-spare");
const { createChannelNavigation } = require("./channel-navigation");
const { composerDefaults, createRemoteStart } = require("./remote-start");
const { SessionPrompts } = require("./session-prompts");
const { createRemoteChannels } = require("./remote-channels");
const { resolveAntigravityModelPricing } = require("./antigravity-acp-client");
const { CodexAdapter } = require("./codex-adapter");
const { CODEX, GOOGLE, CHATGPT, providerBackend, createKernelRouter } = require("./chat-kernels");
const { errorText } = require("./error-text");

const DEFAULT_MAX_IDLE_CHANNELS = 2;
const DEFAULT_IDLE_CHANNEL_TTL_MS = 5 * 60 * 1000;

function clampedSetting(option, envName, min, max, fallback, isValid = Number.isSafeInteger) {
  const configured = Number.parseInt(process.env[envName] || "", 10);
  const value = isValid(option) ? option : Number.isSafeInteger(configured) ? configured : null;
  return value === null ? fallback : Math.max(min, Math.min(max, value));
}

function createChannelManager(deps) {
  const isFullAccess = () => deps.permissionStore?.getFullAccess?.() === true;
  const {
    fs,
    resolvePiCli,
    PiRpcClient,
    codexKernel = null,
    artifactBridge = null,
    getKernelMode = null,
    AntigravityAcpClient = null,
    antigravityAcp = null,
    getAcpSessionConfig = null,
    onAcpChannelActive = null,
    onActiveSessionChanged = null,
    AsyncRevisionCache,
    isChannelBusy,
    isChannelIdle,
    readSessionHeader = null,
    readSessionCwd,
    getSessionsRoot,
    SessionHistoryStore,
    UsageStore,
    readModelsConfig,
    getLastSelectedModel,
    rememberLastSelectedModel,
    getLastSelectedThinkingLevel = null,
    rememberLastSelectedThinkingLevel = null,
    loadPiModelsCache = null,
    getChatGPTModels = null,
    savePiModelsCache = null,
    saveLastThinkingLevels = null,
    rememberCwd,
    detectPrematureEnd,
    continuePrompt,
    restartContinuePrompt,
    canScheduleRecovery,
    autoContinueMax,
    sendToRenderer,
    getRpcEnvironment,
    getRuntimeReady,
    smokeLog,
    onChannelEvent,
    onUserMessageSent = null,
    dev,
    historyCacheDir,
    workspaceCheckpoints,
    maxChannels,
    maxIdleChannels,
    idleChannelTtlMs,
    now = Date.now,
    setIntervalFn = setInterval,
    clearIntervalFn = clearInterval,
  } = deps;

  const pool = new Map();
  const startingChannels = new Set();
  const projectStartInflight = new Map();
  const projectPrewarmRequests = new Map();
  const spareInflight = new Map();
  const headlessMounts = new Map();
  const lastByProject = new Map();
  const sessionSettings = new Map();
  const state = {
    activeKey: null,
    currentCwd: null,
    channelSeq: 0,
    navigationSeq: 0,
    maintenanceActive: false,
  };

  const MAX_POOL = clampedSetting(maxChannels, "PI_DESKTOP_MAX_CHANNELS", 2, 10, 10);
  const MAX_IDLE_CHANNELS = clampedSetting(maxIdleChannels, "PI_DESKTOP_MAX_IDLE_CHANNELS", 0, MAX_POOL - 1, DEFAULT_MAX_IDLE_CHANNELS);
  const IDLE_CHANNEL_TTL_MS = clampedSetting(
    idleChannelTtlMs,
    "PI_DESKTOP_IDLE_CHANNEL_TTL_MS",
    1000,
    60 * 60 * 1000,
    DEFAULT_IDLE_CHANNEL_TTL_MS,
    Number.isFinite,
  );
  let idleReaperTimer = null;
  let proxyReapTimer = null;
  function recheckProxyChannels() {
    if (proxyReapTimer) return;
    proxyReapTimer = setTimeout(() => {
      proxyReapTimer = null;
      reapPool();
      if ([...pool.values()].some(channel => channel.proxyStale && !isChannelBusy(channel))) recheckProxyChannels();
    }, 250);
    proxyReapTimer.unref?.();
  }
  function ensureIdleReaper() {
    if (idleReaperTimer) return;
    idleReaperTimer = setIntervalFn(() => reapPool(), Math.min(60 * 1000, IDLE_CHANNEL_TTL_MS));
    if (idleReaperTimer && typeof idleReaperTimer.unref === "function") idleReaperTimer.unref();
  }
  ensureIdleReaper();

  const historyStore = new SessionHistoryStore({ cacheDir: historyCacheDir });
  const kernels = createKernelRouter({ codexKernel, antigravityAcp, getKernelMode, getLastSelectedModel, getChatGPTModels });
  let cachedPiModels = typeof loadPiModelsCache === "function" ? (loadPiModelsCache() || []) : [];

  function fallbackConfiguredPiModels() {
    const configured = readModelsConfig().providers || {};
    const out = [];
    for (const [provider, cfg] of Object.entries(configured)) {
      if (!cfg || !Array.isArray(cfg.models)) continue;
      for (const item of cfg.models) {
        if (!item || !item.id) continue;
        out.push({
          provider,
          id: String(item.id),
          name: String(item.name || item.id),
          reasoning: item.reasoning === true,
          contextWindow: item.contextWindow,
        });
      }
    }
    return out;
  }

  function getExtraModels(channel, channelModels) {
    const backend = (channel && channel.backend) || "pi";
    if (backend === "pi" && Array.isArray(channelModels) && channelModels.length) setCachedPiModels(channelModels);
    const models = backend === "pi" ? [] : listPiModels();
    if (backend !== GOOGLE) models.push(...kernels.googleModels());
    if (backend !== "codex") models.push(...kernels.codex().models);
    return {
      models,
      providerNames: { [GOOGLE]: "Google Antigravity", [CODEX]: BUILTIN_PROVIDER_NAMES[CODEX] },
      providerMeta: { [GOOGLE]: { family: GOOGLE, keyLabel: "官方 ACP" }, [CODEX]: { family: CODEX } },
    };
  }

  function canUseAntigravityAcp() {
    if (!AntigravityAcpClient || !antigravityAcp) return false;
    if (typeof antigravityAcp.canBootstrap === "function") return antigravityAcp.canBootstrap();
    return typeof antigravityAcp.isAvailable === "function" && antigravityAcp.isAvailable();
  }

  function getPreferredBackend() {
    const selected = kernels.resolve();
    if (selected?.provider === CODEX && kernels.codex().models.some(m => m.id === selected.modelId)) return "codex";
    if (selected?.provider === GOOGLE && canUseAntigravityAcp()) return GOOGLE;
    return "pi";
  }

  const { buildChannelBundle } = createChannelBundleBuilder({
    fs,
    historyStore,
    readModelsConfig,
    getExtraModels,
    onThinkingLevels: (channel, levels) => {
      if (typeof saveLastThinkingLevels !== "function") return;
      if (channel && channel.sessionFile === state.activeKey) saveLastThinkingLevels(levels);
    },
  });
  const ANTIGRAVITY_PROVIDER_ID = (antigravityAcp && antigravityAcp.providerId) || "antigravity-acp";
  const ANTIGRAVITY_PROVIDER_NAME = (antigravityAcp && antigravityAcp.providerName) || "Google Antigravity (ACP)";
  const usageStore = new UsageStore({
    agentRoots: agentRoots(),
    getRoot: getSessionsRoot,
    getCurrentProviders: () => {
      const providers = new Set(Object.keys(readModelsConfig().providers || {}));
      const acpAvailable = !!(antigravityAcp && typeof antigravityAcp.isAvailable === "function" && antigravityAcp.isAvailable());
      const hasAcpChannel = [...pool.values()].some((ch) => ch && ch.backend === ANTIGRAVITY_PROVIDER_ID);
      if (acpAvailable || hasAcpChannel) providers.add(ANTIGRAVITY_PROVIDER_ID);
      return [...providers];
    },
    getProviderName: (provider) => {
      if (provider === ANTIGRAVITY_PROVIDER_ID) return ANTIGRAVITY_PROVIDER_NAME;
      const config = readModelsConfig();
      const entry = config.providers && config.providers[provider];
      if (!entry) return BUILTIN_PROVIDER_NAMES[provider] || provider;
      const name = (entry.name && String(entry.name).trim()) || BUILTIN_PROVIDER_NAMES[provider] || provider;
      const label = entry.keyLabel && String(entry.keyLabel).trim();
      return label ? `${name} · ${label}` : name;
    },
    getModelPricing: (provider, model) => {
      const config = readModelsConfig();
      const entry = config.providers && config.providers[provider];
      const match = entry && Array.isArray(entry.models) && entry.models.find((item) => item && item.id === model);
      if (match && match.cost) return match.cost;
      const override = entry && entry.modelOverrides && entry.modelOverrides[model];
      if (override && override.cost) return override.cost;
      if (provider === ANTIGRAVITY_PROVIDER_ID) return resolveAntigravityModelPricing(model);
      return null;
    },
  });

  function activeChannel() {
    return state.activeKey ? pool.get(state.activeKey) : null;
  }

  function extractLiveAntigravityChannelSnapshot(channel) {
    if (!channel || channel.dead || channel.backend !== ANTIGRAVITY_PROVIDER_ID) return null;
    const client = channel.client;
    if (!client || !client.running || !client.sessionId) return null;
    return {
      version: client.agentInfo?.version || null,
      models: Array.isArray(client.acpState?.models) && client.acpState.models.length ? client.acpState.models : null,
      modes: Array.isArray(client.acpState?.modes) && client.acpState.modes.length ? client.acpState.modes : null,
      thinkingLevels: Array.isArray(client.acpState?.thinkingLevels) && client.acpState.thinkingLevels.length ? client.acpState.thinkingLevels : null,
    };
  }

  function getLiveAntigravitySnapshot() {
    const activeSnap = extractLiveAntigravityChannelSnapshot(activeChannel());
    if (activeSnap) return activeSnap;
    for (const channel of pool.values()) {
      const snap = extractLiveAntigravityChannelSnapshot(channel);
      if (snap) return snap;
    }
    return null;
  }

  function hasStartingAntigravityChannel() {
    for (const channel of startingChannels) {
      if (channel && !channel.dead && channel.backend === ANTIGRAVITY_PROVIDER_ID) return true;
    }
    return false;
  }

  function hasBusyAntigravityChannel() {
    if (hasStartingAntigravityChannel()) return true;
    for (const channel of pool.values()) {
      if (channel && !channel.dead && channel.backend === ANTIGRAVITY_PROVIDER_ID && isChannelBusy(channel)) return true;
    }
    return false;
  }

  if (antigravityAcp && typeof antigravityAcp.setBusyChecker === "function") {
    antigravityAcp.setBusyChecker(hasBusyAntigravityChannel);
  }

  function clearPendingUi(channel, id) {
    if (channel && channel.pendingUi) channel.pendingUi.delete(id);
  }

  function channelCount() {
    return new Set([...pool.values(), ...startingChannels]).size;
  }

  function assertCurrentNavigation(requestSeq, message = "导航请求已过期") {
    if (requestSeq === state.navigationSeq) return;
    const error = new Error(message);
    error.stale = true;
    throw error;
  }

  function assertChannelSession(channel, sessionFile, message = "会话操作已失效") {
    if (channel && channel.sessionFile === sessionFile) return;
    const error = new Error(message);
    error.stale = true;
    throw error;
  }

  function runChannelOperation(channel, operation) {
    const task = (channel.operationTail || Promise.resolve()).catch(() => { /* continue queued operations after failure */ }).then(operation);
    channel.operationTail = task;
    return task.finally(() => {
      if (channel.operationTail === task) channel.operationTail = null;
    });
  }

  function stopUnusableChannel(channel) {
    if (!channel || channel.identityInvalid) return;
    channel.identityInvalid = true;
    if (pool.get(channel.sessionFile) === channel) pool.delete(channel.sessionFile);
    channel.client.stop();
  }

  const sessionSettingsApi = createChannelSettings({
    sessionSettings,
    getLastSelectedModel: () => kernels.resolve(),
    getLastSelectedThinkingLevel,
    smokeLog,
    assertCurrentNavigation,
    rekeyChannel,
    stopUnusableChannel,
  });

  const runtime = createChannelRuntime({
    isFullAccess, planModeStore: deps.planModeStore,
    pool,
    state,
    kernels,
    readSessionHeader,
    usageStore,
    isChannelBusy,
    isChannelIdle,
    rememberLastSelectedModel,
    rememberLastSelectedThinkingLevel,
    rememberChannelSettings: sessionSettingsApi.rememberChannelSettings,
    detectPrematureEnd,
    continuePrompt,
    restartContinuePrompt,
    canScheduleRecovery,
    autoContinueMax,
    sendToRenderer,
    smokeLog,
    onChannelEvent,
    onUserMessageSent,
    onTurnSettled: (channel) => {
      if (!channel || channel.backend !== ANTIGRAVITY_PROVIDER_ID || !antigravityAcp) return;
      const liveSnap = extractLiveAntigravityChannelSnapshot(channel);
      if (liveSnap && typeof antigravityAcp.recordRuntimeSnapshot === "function") {
        antigravityAcp.recordRuntimeSnapshot(liveSnap);
      }
      if (!hasBusyAntigravityChannel() && typeof antigravityAcp.scheduleUsageRefresh === "function") {
        antigravityAcp.scheduleUsageRefresh();
      }
    },
    workspaceCheckpoints,
    now,
    runChannelOperation,
    clearPendingUi,
    getReapPool: () => reapPool,
    getEnsureSpare: () => spares.ensureSpare,
    getReleaseSpareIfRedundant: () => spares.releaseSpareIfRedundant,
    getChannelBundle: () => channelBundle,
    getSpawnChannel: () => spawnChannel,
    getSwitchChannelSession: () => navigation.switchChannelSession,
    getSwitchChannelBackend: () => switchChannelBackend,
  });

  function rekeyChannel(channel, sessionFile, reportedId) {
    const previousFile = channel.sessionFile;
    const wasActive = state.activeKey === previousFile;
    if (previousFile && pool.get(previousFile) === channel) pool.delete(previousFile);
    channel.sessionFile = sessionFile;
    if (previousFile !== sessionFile) delete channel.beforeAutoThinking;
    // The same RPC process can switch to a different conversation. Its
    // checkpoints belong to the original session, not to the process.
    if (workspaceCheckpoints && reportedId && reportedId === channel.sessionId &&
        previousFile?.startsWith("ephemeral-")) workspaceCheckpoints.rekeySession(previousFile, sessionFile);
    const settings = sessionSettings.get(sessionFile);
    channel.settings = settings ? sessionSettingsApi.cloneSessionSettings(settings) : null;
    channel.settingsSyncToken = (channel.settingsSyncToken || 0) + 1;
    pool.set(sessionFile, channel);
    if (wasActive) state.activeKey = sessionFile;
    channel.bundleCache.invalidate();
    runtime.resetAutoContinue(channel);
  }

  function channelCapacityError() {
    const error = new Error(`后台会话已达到 ${MAX_POOL} 个进程的内存保护上限，请等待运行中的会话结束后重试`);
    error.code = "PI_CHANNEL_CAPACITY";
    return error;
  }

  function disposeChannel(channel, reason) {
    if (!channel || channel.dead || channel.sessionFile === state.activeKey || !isChannelIdle(channel)) return false;
    if (channel.sessionFile && pool.get(channel.sessionFile) === channel) pool.delete(channel.sessionFile);
    if (lastByProject.get(channel.cwd) === channel.sessionFile) lastByProject.delete(channel.cwd);
    channel.spare = false;
    channel.client.stop();
    smokeLog(`${reason} channel ${channel.sessionFile || channel.id}`);
    return true;
  }

  /** 同步落盘前释放指定文件的空闲频道，正在响应或等待确认的会话留待下次。 */
  function releaseForSync(file) {
    const channel = pool.get(file);
    if (!channel) return true;
    if (channel.pendingUi?.size || channel.remoteOnly) return false;
    return disposeChannel(channel, "同步远端会话");
  }

  function releaseCwd(cwd) {
    const channels = [...new Set([...pool.values(), ...startingChannels])].filter((channel) => channel.cwd === cwd && !channel.dead);
    if (channels.some((channel) => isChannelBusy(channel))) return { ok: false, busy: true };
    if (channels.some((channel) => channel.sessionFile && channel.sessionFile === state.activeKey)) return { ok: false, active: true };
    for (const channel of channels) {
      if (startingChannels.has(channel)) {
        startingChannels.delete(channel);
        channel.client.stop();
      } else {
        disposeChannel(channel, "worktree removed");
      }
    }
    return { ok: true };
  }

  function ensureChannelCapacity({ prewarm = false, reserveSlots = 0 } = {}) {
    const targetSize = Math.max(1, MAX_POOL - Math.max(0, reserveSlots));
    if (channelCount() < targetSize) return true;
    if (prewarm) {
      reapPool({ expiredOnly: true });
      return channelCount() < targetSize;
    }
    reapPool({ reserveSlots: 1 });
    if (channelCount() < MAX_POOL) return true;
    throw channelCapacityError();
  }

  async function spawnChannel(cwd, {
    prewarm = false,
    reserveSlots = 0,
    forkFrom = null,
    backend = null,
    initialModelId = null,
    initialThinkingLevel = null,
    resumeSessionFile = null,
    remoteOnly = false, preparedFor = null, startPreferences = null,
  } = {}) {
    await getRuntimeReady();
    if (state.maintenanceActive) throw new Error("Pi 正在更新，暂时不能启动新频道");
    ensureIdleReaper();
    if (!ensureChannelCapacity({ prewarm, reserveSlots })) return null;
    const targetBackend = backend || (!forkFrom ? getPreferredBackend() : "pi");
    const isAcp = targetBackend === GOOGLE;
    const isCodex = targetBackend === "codex";
    const cliPath = targetBackend === "pi" ? resolvePiCli() : null;
    if (targetBackend === "pi" && !cliPath) throw new Error("内置 Pi 运行时不可用，请检查应用更新或查看启动错误。");
    if (isAcp && !AntigravityAcpClient) throw new Error("Antigravity ACP 客户端未启用");
    if (isCodex && !codexKernel) throw new Error("Codex 内核未启用");
    const agentEnvironment = isCodex ? undefined : isAcp && deps.getExternalEnvironment
      ? deps.getExternalEnvironment() : getRpcEnvironment();
    const remembered = !initialModelId && !resumeSessionFile ? kernels.resolve() : null;
    const resolvedInitialModelId = initialModelId || (remembered && providerBackend(remembered.provider) === targetBackend ? remembered.modelId : null);
    const resolvedInitialThinkingLevel = (isAcp || isCodex) && !resumeSessionFile
      ? (initialThinkingLevel || (typeof getLastSelectedThinkingLevel === "function" ? getLastSelectedThinkingLevel() : null))
      : null;
    const desktop = (isAcp || isCodex || deps.workersEnabled?.()) ? deps.createDesktopTools?.(() => ({
      backend: targetBackend, cwd, sessionFile: client.session?.file || client.sessionFile || channel.sessionFile,
      fullAccess: isFullAccess(),
      mode: client.session?.permissionMode || client.acpState?.currentMode,
      running: client.running && !channel.dead, busy: client.busy || client.streaming || channel.streaming || channel.promptPending,
    }), !isAcp && !isCodex) : null;
    const client = isAcp
      ? new AntigravityAcpClient({
        sessionsRoot: typeof getSessionsRoot === "function" ? getSessionsRoot() : null,
        binaryPath: antigravityAcp && typeof antigravityAcp.resolveBinary === "function" ? antigravityAcp.resolveBinary() : null,
        permissionMode: antigravityAcp && typeof antigravityAcp.getPermissionMode === "function" ? antigravityAcp.getPermissionMode() : "inherit",
        desktop, getSessionConfig: getAcpSessionConfig, permissionStore: deps.permissionStore,
        acpHost: antigravityAcp?.host || null,
        antigravityAcp,
        detachIdleOnCrash: true,
      })
      : isCodex ? new CodexAdapter({ sessionsRoot: getSessionsRoot(), codexKernel, artifactBridge, desktop }) : new PiRpcClient();
    const channel = {
      client,
      remoteOnly, preparedFor, startPreferences,
      backend: targetBackend,
      cwd,
      sessionFile: null,
      streaming: false,
      promptPending: false,
      runPhase: "idle",
      runStartedAt: null,
      promptPendingTimer: null,
      dead: false,
      identityInvalid: false,
      lastActive: now(),
      id: ++state.channelSeq,
      bundleCache: new AsyncRevisionCache({ maxAgeMs: 30000 }),
      pendingUi: new Map(),
      autoContinueCount: 0,
      pendingContinue: null,
      autoContinueTimer: null,
      settings: null,
      operationTail: null,
      waitWorkspaceCheckpoint: () => (channel.workspaceTurnPromise
        ? channel.workspaceTurnPromise.catch(() => null)
        : Promise.resolve(channel.workspaceTurn || null)),
    };
    if (desktop) {
      client.desktop = desktop;
      desktop.emitUi = event => runtime.forwardChannelEvent(channel, event);
      const originalBeforeTool = desktop.beforeTool;
      desktop.beforeTool = async (name, current) => {
        await channel.waitWorkspaceCheckpoint();
        if (typeof originalBeforeTool === "function") return originalBeforeTool(name, current);
      };
    }
    // 主进程发起的会话内确认。Pi 会话通常没有 desktop，也要能在手机上回答。
    channel.prompts = desktop?.prompts || new SessionPrompts(event => runtime.forwardChannelEvent(channel, event));
    client.on("event", (msg) => runtime.forwardChannelEvent(channel, msg));
    client.on("session_updated", () => {
      channel.bundleCache.invalidate();
      channel.thinkingLevelsPromise = null;
      channel.extrasPromise = null;
      if (isAcp || isCodex) channel.staticExtrasPromise = null;
    });
    client.on("exit", (info) => {
      void desktop?.shutdown();
      startingChannels.delete(channel);
      channel.dead = true;
      channel.pendingUi.clear();
      if (workspaceCheckpoints && (channel.workspaceTurn || channel.workspaceTurnPromise)) {
        const turn = channel.workspaceTurn;
        const turnPromise = channel.workspaceTurnPromise;
        channel.workspaceTurn = null;
        channel.workspaceTurnPromise = null;
        if (turn) {
          workspaceCheckpoints.cancelTurn(turn).catch(error => smokeLog(error.message));
        } else if (turnPromise) {
          turnPromise.then((resolved) => resolved && workspaceCheckpoints.cancelTurn(resolved))
            .catch(error => smokeLog(error.message));
        }
      }
      channel.streaming = false;
      runtime.clearPromptPending(channel);
      channel.runPhase = "idle";
      channel.runStartedAt = null;
      if (channel.autoContinueTimer) {
        clearTimeout(channel.autoContinueTimer);
        channel.autoContinueTimer = null;
      }
      channel.pendingContinue = null;
      if (channel.sessionFile && pool.get(channel.sessionFile) === channel) {
        pool.delete(channel.sessionFile);
      }
      spares.releaseSpareIfRedundant(channel.cwd);
      if (!info.intentional && channel.sessionFile) {
        const unsaved = !fs.existsSync(channel.sessionFile);
        sendToRenderer("pi:event", { type: "__rpc_exit__", __sf: channel.sessionFile, unsaved, ...info });
        runtime.forwardRemoteEvent(channel, { type: "__rpc_exit__", unsaved, ...info });
      }
      runtime.pushPoolStatus();
    });
    if (dev) client.on("stderr", (text) => process.stderr.write(`[pi stderr] ${text}`));

    startingChannels.add(channel);
    let startupError = null;
    try {
      if (isAcp || isCodex) {
        client.start({
          cwd,
          env: agentEnvironment,
          initialModelId: resolvedInitialModelId,
          initialThinkingLevel: resolvedInitialThinkingLevel,
          resumeSessionFile,
        });
        smokeLog(`${targetBackend} started cwd=${cwd}`);
      } else {
        if (desktop) {
          const endpoint = await desktop.attach();
          agentEnvironment.PI_DESKTOP_WORKER_URL = endpoint.url;
          agentEnvironment.PI_DESKTOP_WORKER_AUTH = endpoint.headers[0].value;
        }
        client.start({ cwd, cliPath, env: { ...agentEnvironment, ...deps.getHookEnvironment?.() }, forkFrom });
        smokeLog(`rpc started cwd=${cwd}`);
      }
      const stateRes = await client.sendCommand({ type: "get_state" }, { timeoutMs: 30000 });
      if (!stateRes.success) throw new Error(stateRes.error || (isAcp ? "Antigravity ACP 启动失败" : "pi 启动失败"));
      if (isAcp && client.remoteSessionReady && antigravityAcp && typeof antigravityAcp.recordRuntimeSnapshot === "function") {
        let models = Array.isArray(client.acpState?.models) && client.acpState.models.length
          ? client.acpState.models
          : null;
        if (!models) {
          const modelsRes = await client.sendCommand({ type: "get_available_models" }, { timeoutMs: 5000 }).catch(() => null);
          if (modelsRes && modelsRes.success && Array.isArray(modelsRes.data?.models) && modelsRes.data.models.length) {
            models = modelsRes.data.models;
          }
        }
        antigravityAcp.recordRuntimeSnapshot({
          version: stateRes.data && stateRes.data.agentVersion ? stateRes.data.agentVersion : null,
          models,
          modes: Array.isArray(stateRes.data?.acpModes) ? stateRes.data.acpModes : null,
          thinkingLevels: Array.isArray(client.acpState?.thinkingLevels) && client.acpState.thinkingLevels.length
            ? client.acpState.thinkingLevels
            : null,
        });
      }
      channel.sessionFile = stateRes.data.sessionFile || `ephemeral-${channel.id}`;
      channel.sessionId = stateRes.data.sessionId;
      channel.freshEmpty = !forkFrom && !resumeSessionFile && !(stateRes.data && stateRes.data.messageCount > 0);
      channel.initialStateResponse = stateRes;
      sessionSettingsApi.replaceSessionSettings(channel, stateRes.data);
      const alreadyAttemptedModel = !!(isAcp && resolvedInitialModelId && client._initialModelAttempted === resolvedInitialModelId);
      try {
        if (!initialModelId && !alreadyAttemptedModel && await sessionSettingsApi.applyRememberedModelIfEmpty(channel)) {
          channel.initialStateResponse = {
            ...stateRes,
            data: {
              ...stateRes.data,
              ...(channel.settings && channel.settings.model ? { model: channel.settings.model } : {}),
              ...(channel.settings && channel.settings.thinkingLevel ? { thinkingLevel: channel.settings.thinkingLevel } : {}),
            },
          };
        }
      } catch (error) {
        smokeLog(`remembered model apply failed: ${errorText(error)}`);
      }
      if (channel.dead || channel.identityInvalid || !channel.client.running) {
        const stopped = new Error("频道在启动完成前已停止");
        stopped.cancelled = true;
        throw stopped;
      }
      if (channel.freshEmpty && !initialModelId) channel.selectionError = kernels.selectionError(channel.settings?.model);
      pool.set(channel.sessionFile, channel);
      return channel;
    } catch (err) {
      client.stop();
      await desktop?.shutdown();
      startupError = err;
    } finally {
      startingChannels.delete(channel);
    }
    if (!backend && isAcp && !resumeSessionFile && resolvePiCli()) {
      smokeLog(`antigravity acp preferred startup failed, falling back to pi: ${errorText(startupError)}`);
      return spawnChannel(cwd, { prewarm, reserveSlots, forkFrom, backend: "pi" });
    }
    throw startupError;
  }

  function setActive(channel) {
    const previous = activeChannel();
    channel.remoteOnly = false;
    channel.spare = false;
    state.activeKey = channel.sessionFile;
    state.currentCwd = channel.cwd;
    channel.lastActive = now();
    lastByProject.set(channel.cwd, channel.sessionFile);
    if (previous && previous !== channel) spares.releaseSpareIfRedundant(previous.cwd);
    spares.releaseSpareIfRedundant(channel.cwd);
    if (channel.backend === "antigravity-acp") {
      if (typeof channel.client?.prepareServer === "function") {
        Promise.resolve(channel.client.prepareServer({ eagerSession: true })).catch(() => { /* surfaced on next RPC if fatal */ });
      }
      if (typeof onAcpChannelActive === "function") {
        try { onAcpChannelActive(channel.cwd); } catch { /* ignore prewarm hook error */ }
      }
    }
    if (previous?.sessionFile !== channel.sessionFile && typeof onActiveSessionChanged === "function") {
      try { onActiveSessionChanged(channel.sessionFile, previous?.sessionFile || ""); } catch { /* ignore remote sync hook error */ }
    }
  }

  function reapPool({ reserveSlots = 0, expiredOnly = false } = {}) {
    let staleRemoved = false;
    for (const channel of [...pool.values()]) {
      if (!channel.proxyStale || !isChannelIdle(channel)) continue;
      pool.delete(channel.sessionFile);
      staleRemoved = true;
      const unsaved = !!(channel.sessionFile && !fs.existsSync(channel.sessionFile));
      const exitSignal = channel.restartSignal || "proxy-changed";
      if (channel.sessionFile === state.activeKey) {
        state.activeKey = null;
        sendToRenderer("pi:event", { type: "__rpc_exit__", __sf: channel.sessionFile, unsaved, signal: exitSignal });
      }
      if (channel.sessionFile) {
        runtime.forwardRemoteEvent(channel, { type: "__rpc_exit__", unsaved, signal: exitSignal });
      }
      channel.client.stop();
    }
    if (staleRemoved) runtime.pushPoolStatus();
    const idle = [...pool.values()].filter(
      (channel) => channel.sessionFile !== state.activeKey && isChannelIdle(channel),
    );
    idle.sort((a, b) => a.lastActive - b.lastActive);
    let retainedIdle = idle.length;
    const targetSize = Math.max(1, MAX_POOL - Math.max(0, reserveSlots));
    for (const victim of idle) {
      const expired = now() - victim.lastActive >= IDLE_CHANNEL_TTL_MS;
      const overCapacity = channelCount() > targetSize;
      if (victim.remoteOnly && victim.freshEmpty && !overCapacity &&
          (!expired || deps.isRemoteWatched?.(victim.sessionFile))) continue;
      const overIdleBudget = retainedIdle > MAX_IDLE_CHANNELS;
      if (!expired && (expiredOnly || (!overCapacity && !overIdleBudget))) continue;
      if (disposeChannel(victim, expired ? "expired idle" : "reaped")) retainedIdle -= 1;
    }
  }

  function stopStartingChannels({ piOnly = false } = {}) {
    for (const channel of startingChannels) {
      if (piOnly && channel.backend !== "pi") continue;
      channel.client.stop();
      startingChannels.delete(channel);
    }
    if (piOnly) {
      for (const [cwd, launch] of projectStartInflight) {
        if (launch.backend === "pi") projectStartInflight.delete(cwd);
      }
      return;
    }
    projectStartInflight.clear();
    projectPrewarmRequests.clear();
  }

  function killAllChannels() {
    clearTimeout(proxyReapTimer);
    proxyReapTimer = null;
    if (idleReaperTimer) {
      clearIntervalFn(idleReaperTimer);
      idleReaperTimer = null;
    }
    for (const channel of pool.values()) channel.client.stop();
    stopStartingChannels();
    pool.clear();
    state.activeKey = null;
  }

  function restartForProxy(signal = "proxy-changed") {
    const active = activeChannel();
    const event = active && isChannelIdle(active)
      ? { type: "__rpc_exit__", __sf: active.sessionFile, unsaved: !fs.existsSync(active.sessionFile), signal }
      : null;
    for (const channel of [...pool.values()]) {
      if (isChannelIdle(channel)) {
        pool.delete(channel.sessionFile);
        channel.client.stop();
      } else {
        channel.proxyStale = true;
        channel.restartSignal = signal;
        // 刷新统计等只读 RPC 在最后一个 settled 之后仍会短暂占用频道。
        recheckProxyChannels();
      }
    }
    stopStartingChannels();
    if (!active || !pool.has(active.sessionFile)) state.activeKey = null;
    lastByProject.clear();
    if (event) sendToRenderer("pi:event", event);
    runtime.pushPoolStatus();
  }

  function allChannelsIdle() {
    return startingChannels.size === 0 && [...pool.values()].every((channel) => isChannelIdle(channel));
  }

  function decorateChannelBundle(channel, bundle) {
    const history = bundle.history
      ? (bundle.history.revision
        ? bundle.history
        : { ...bundle.history, revision: `mem:${channel.sessionFile || channel.id}:${bundle.history.total ?? 0}` })
      : bundle.history;
    const livePlan = bundle.liveTurn && !Array.isArray(bundle.liveTurn.plan)
      ? (Array.isArray(channel.client?.activeTurn?.plan)
        ? channel.client.activeTurn.plan
        : (Array.isArray(channel.client?.currentPlan) ? channel.client.currentPlan : null))
      : null;
    return {
      ...bundle,
      ...(history ? { history } : {}),
      ...(livePlan ? { liveTurn: { ...bundle.liveTurn, plan: livePlan } } : {}),
      // RPC 快照不包含桌面端自动续跑的等待期，重挂时以频道的实时状态为准。
      state: bundle.state && { ...bundle.state, planMode: !!deps.planModeStore?.isOn(channel.sessionFile), backend: channel.backend, isStreaming: channel.streaming,
        fullAccess: isFullAccess(),
        ...(channel.backend === GOOGLE ? { swarmMode: typeof channel.client?.swarmMode === "boolean" ? channel.client.swarmMode : !!bundle.state.swarmMode } : {}),
        ...(channel.selectionError ? { model: null, selectionError: channel.selectionError } : {}) },
      errors: channel.selectionError ? [...bundle.errors, channel.selectionError] : bundle.errors,
      kernels: kernels.describe(),
      runId: channel.activeRunId || null,
      pendingUi: [...channel.pendingUi.values()],
      backgroundTasks: channel.backgroundTasks || [],
    };
  }

  function channelBundle(channel, { stateResponse = null, remote = false, background = false } = {}) {
    if (background && (channel.operationTail || isChannelBusy(channel))) {
      return Promise.resolve(null);
    }
    const cached = channel.bundleCache.hasValue();
    const startedAt = Date.now();
    const syncState = () => {
      if (stateResponse) return Promise.resolve({ stateResponse });
      // For background prewarm or remote snapshot on ACP, get_state is pure in-memory: skip operationTail so prompts/snapshots never stall each other.
      if ((background || remote) && channel.backend === GOOGLE) {
        return sessionSettingsApi.syncSessionSettings(channel, { invalidateBundle: false });
      }
      return runChannelOperation(channel, () => sessionSettingsApi.syncSessionSettings(channel, { invalidateBundle: false }));
    };
    if (remote && !cached) {
      const histRev = channel.historyRevision || 0;
      if (!stateResponse && channel.remoteBundlePending && channel.remoteBundlePending.histRev === histRev) {
        return channel.remoteBundlePending.promise;
      }
      const promise = (async () => {
        const synced = await syncState();
        if (!stateResponse && !synced.ok) {
          stopUnusableChannel(channel);
          const error = new Error("会话状态同步失败");
          error.code = "PI_SESSION_STATE_SYNC_FAILED";
          throw error;
        }
        const bundle = await buildChannelBundle(channel, synced.stateResponse, { remote: true });
        smokeLog(`channel bundle remote ${Date.now() - startedAt}ms sf=${channel.sessionFile}`);
        return decorateChannelBundle(channel, bundle);
      })();
      if (!stateResponse) {
        channel.remoteBundlePending = { histRev, promise };
        promise.finally(() => {
          if (channel.remoteBundlePending?.promise === promise) channel.remoteBundlePending = null;
        }).catch(() => {});
      }
      return promise;
    }
    return channel.bundleCache.get(async () => {
      const synced = await syncState();
      if (!stateResponse && !synced.ok) {
        stopUnusableChannel(channel);
        const error = new Error("会话状态同步失败");
        error.code = "PI_SESSION_STATE_SYNC_FAILED";
        throw error;
      }
      return buildChannelBundle(channel, synced.stateResponse);
    }).then((bundle) => {
      smokeLog(`channel bundle ${cached ? "hit" : "miss"} ${Date.now() - startedAt}ms sf=${channel.sessionFile}`);
      return decorateChannelBundle(channel, bundle);
    });
  }

  const spares = createChannelSpares({
    pool,
    spareInflight,
    isChannelBusy,
    isChannelIdle,
    activeChannel,
    disposeChannel,
    ensureChannelCapacity,
    spawnChannel,
    reapPool,
    smokeLog,
    getFindIdleProjectChannel: () => navigation.findIdleProjectChannel,
    getPreferredBackend,
    hasSharedAcpHost: () => !!antigravityAcp?.host,
    channelBundle,
  });

  async function switchChannelBackend(channel, { backend, provider, modelId, selection, mode }) {
    if (!channel || channel.dead || channel !== activeChannel()) {
      return { type: "response", command: "set_model", success: false, error: "当前会话已失效" };
    }
    if (isChannelBusy(channel) || channel.pendingUi?.size) {
      return { type: "response", command: "set_model", success: false, error: "当前会话正在运行，请等待完成后再切换模型后端" };
    }
    if (backend === "antigravity-acp" && !canUseAntigravityAcp()) {
      return {
        type: "response",
        command: "set_model",
        success: false,
        error: "请先在「模型与供应商 → 订阅账号」中连接 Google Antigravity (ACP)",
      };
    }

    const requestSeq = ++state.navigationSeq;
    // messageCount is a cached snapshot. A completed turn may already be on
    // disk while it still reads zero. Never adopt another conversation as a spare.
    const hadMessages = !!(channel.settings?.messageCount || (!channel.freshEmpty && fs.existsSync(channel.sessionFile)));
    let nextChannel;
    try {
      const reusable = navigation.findIdleProjectChannel(channel.cwd, backend);
      nextChannel = reusable?.freshEmpty && !reusable.settings?.messageCount ? reusable
        : (await spares.takeSpare(channel.cwd, backend)) || (await spawnChannel(channel.cwd, { backend, initialModelId: modelId }));
      nextChannel.spare = false;
      assertCurrentNavigation(requestSeq, "模型后端切换请求已过期");
      const currentModel = nextChannel.settings && nextChannel.settings.model;
      const modelAlreadyMatched = !!(currentModel && currentModel.provider === provider && currentModel.id === modelId);
      let setRes = null;
      if (modelAlreadyMatched) {
        setRes = { type: "response", command: "set_model", success: true, data: currentModel };
      } else {
        setRes = await runChannelOperation(nextChannel, () =>
          nextChannel.client.sendCommand({ type: "set_model", provider, modelId }, { timeoutMs: 30000 }));
      }
      if (!setRes?.success) throw new Error(setRes?.error || "切换模型失败");
      let synced;
      if (modelAlreadyMatched && nextChannel.initialStateResponse && nextChannel.settings) {
        synced = { ok: true, settings: nextChannel.settings, stateResponse: nextChannel.initialStateResponse };
      } else {
        nextChannel.thinkingLevelsPromise = nextChannel.extrasPromise = null;
        synced = await runChannelOperation(nextChannel, () =>
          sessionSettingsApi.syncSessionSettings(nextChannel, { clearOnFailure: false }));
      }
      if (!synced.ok) throw new Error("切换后会话状态同步失败");
      const effective = synced.settings?.model;
      if (effective?.provider !== provider || effective?.id !== modelId) throw new Error("新内核未能启用所选模型，已保留原会话。");
      nextChannel.selectionError = null;
      nextChannel.initialStateResponse = synced.stateResponse;
      const bundle = await channelBundle(nextChannel, { stateResponse: synced.stateResponse });
      assertCurrentNavigation(requestSeq, "模型后端切换请求已过期");
      rememberLastSelectedModel(selection.provider, selection.modelId, mode);
      bundle.kernels = kernels.describe();
      setActive(nextChannel);
      if (!hadMessages && channel !== nextChannel) {
        if (channel.sessionFile && pool.get(channel.sessionFile) === channel) pool.delete(channel.sessionFile);
        if (lastByProject.get(channel.cwd) === channel.sessionFile) lastByProject.delete(channel.cwd);
        channel.spare = false;
        channel.client.stop();
        smokeLog(`backend switched channel ${channel.sessionFile || channel.id}`);
      }
      reapPool();
      return {
        type: "response",
        command: "set_model",
        success: true,
        data: effective,
        switchedBackend: true,
        openedNewSession: !!hadMessages,
        backend,
        bundle,
      };
    } catch (error) {
      if (nextChannel && !error.stale && nextChannel !== activeChannel()) disposeChannel(nextChannel, "kernel switch failed");
      return {
        type: "response",
        command: "set_model",
        success: false,
        error: errorText(error),
        ...(error && error.stale ? { stale: true } : {}),
      };
    }
  }

  function invalidateAllBundles() {
    for (const channel of pool.values()) {
      if (!channel || channel.dead) continue;
      if (channel.backend === "codex") channel.staticExtrasPromise = channel.extrasPromise = null;
      channel.bundleCache.invalidate();
    }
  }

  async function applyAntigravityMode(mode) {
    for (const channel of pool.values()) {
      if (!channel || channel.dead || channel.backend !== "antigravity-acp" || !channel.client.running) continue;
      channel.client.defaultPermission = mode;
      if (!isChannelIdle(channel) || channel.client.hasSessionPermission) continue;
      await channel.client.sendCommand({ type: "set_acp_mode", mode, fromDefaults: true }, { timeoutMs: 10000 }).catch(() => { /* ignore */ });
      channel.bundleCache.invalidate();
    }
  }

  async function syncAntigravityOrchestration() {
    for (const channel of [...pool.values()]) {
      if (!channel || channel.dead || channel.backend !== "antigravity-acp" || !channel.client.running) continue;
      if (!isChannelIdle(channel)) continue;
      const res = await runChannelOperation(channel, () =>
        channel.client.sendCommand({ type: "sync_acp_orchestration" }, { timeoutMs: 30000 }).catch(() => null));
      if (res && res.success && res.data && res.data.sessionFile && res.data.sessionFile !== channel.sessionFile) {
        rekeyChannel(channel, res.data.sessionFile);
      } else {
        channel.bundleCache.invalidate();
      }
    }
  }

  function listPiModels() {
    const models = cachedPiModels.length ? cachedPiModels.map(item => ({ ...item })) : fallbackConfiguredPiModels();
    if (!getChatGPTModels) return models;
    // An official kernel can be the very first channel. Do not depend on
    // having opened a Pi channel first, or reuse a logged-out catalog.
    const others = models.filter(model => model.provider !== CHATGPT);
    try { return [...getChatGPTModels(), ...others]; }
    catch { return others; }
  }

  function setCachedPiModels(models) {
    if (!Array.isArray(models)) return;
    cachedPiModels = models.filter((model) => model && model.provider && providerBackend(model.provider) === "pi" && model.id);
    if (typeof savePiModelsCache === "function") {
      try { savePiModelsCache(cachedPiModels); } catch { /* 缓存持久化失败不阻断 */ }
    }
  }

  const navigation = createChannelNavigation({
    fs,
    preparePreferredKernel: () => kernels.prepare(),
    selectionError: kernels.selectionError,
    pool,
    state,
    lastByProject,
    projectStartInflight,
    projectPrewarmRequests,
    headlessMounts,
    sessionSettings,
    historyStore,
    isChannelBusy,
    isChannelIdle,
    readSessionHeader,
    readSessionCwd,
    rememberCwd,
    rememberLastSelectedModel,
    getPreferredBackend,
    smokeLog,
    now,
    activeChannel,
    assertCurrentNavigation,
    assertChannelSession,
    runChannelOperation,
    ensureChannelCapacity,
    disposeChannel,
    stopUnusableChannel,
    spawnChannel,
    setActive,
    reapPool,
    channelBundle,
    takeSpare: spares.takeSpare,
    sendChannelCommand: runtime.sendChannelCommand,
    sessionSettingsApi,
  });

  const remoteChannels = createRemoteChannels({
    planModeStore: deps.planModeStore, broadcastPlanMode: deps.broadcastPlanMode, isFullAccess,
    pool, state, kernels, isChannelBusy, spawnChannel, disposeChannel, getPreferredBackend,
    takeSpare: spares.takeSpare, mountSessionHeadless: navigation.mountSessionHeadless, runChannelOperation,
    syncSessionSettings: sessionSettingsApi.syncSessionSettings, channelBundle, sendToRenderer, now,
  });

  function channelStates() {
    const states = [];
    for (const channel of pool.values()) {
      if (!channel || !channel.sessionFile || channel.dead || channel.spare) continue;
      if (channel.freshEmpty && !channel.remoteOnly && channel.sessionFile !== state.activeKey) continue;
      states.push({
        file: channel.sessionFile,
        cwd: channel.cwd || "",
        backend: channel.backend || "pi",
        remoteDraft: !!channel.remoteOnly,
        prepared: !!channel.preparedFor && channel.remoteOnly && channel.freshEmpty,
        busy: isChannelBusy(channel),
        pendingUi: !!(channel.pendingUi && channel.pendingUi.size),
        dead: !!channel.dead,
        active: channel.sessionFile === state.activeKey,
      });
    }
    return states;
  }

  function pendingUiByFile() {
    const map = new Map();
    for (const channel of pool.values()) {
      if (!channel || !channel.sessionFile || !channel.pendingUi || !channel.pendingUi.size) continue;
      map.set(channel.sessionFile, [...channel.pendingUi.values()]);
    }
    return map;
  }

  /** 在指定会话内向用户提问。没有对应的会话时返回 null，由调用方决定如何处理。 */
  function askSession(sessionFile, form, signal) {
    const channel = pool.get(sessionFile);
    return channel && !channel.dead ? channel.prompts.ask(form, signal) : null;
  }

  function getSessionPendingUi(sessionFile) {
    const channel = pool.get(sessionFile);
    return channel && channel.pendingUi ? [...channel.pendingUi.values()] : [];
  }

  function getSessionBundle(sessionFile, options = {}) {
    const channel = pool.get(sessionFile);
    if (!channel || channel.dead || !channel.client.running) return null;
    return channelBundle(channel, options);
  }

  return {
    activeChannel,
    kernels,
    clearPromptPending: runtime.clearPromptPending,
    clearPendingUi,
    markPromptPending: runtime.markPromptPending,
    resetAutoContinue: runtime.resetAutoContinue,
    pushPoolStatus: runtime.pushPoolStatus,
    poolStatus: runtime.poolStatus,
    releaseCwd,
    releaseForSync,
    runningSessions: runtime.runningSessions,
    resumeInterruptedSessions: runtime.resumeInterruptedSessions,
    reapPool,
    stopStartingChannels,
    killAllChannels,
    restartForProxy,
    allChannelsIdle,
    invalidateAllBundles,
    applyAntigravityMode,
    syncAntigravityOrchestration,
    getLiveAntigravitySnapshot,
    hasStartingAntigravityChannel,
    listPiModels,
    setCachedPiModels,
    setMaintenanceActive: (enabled) => { state.maintenanceActive = enabled === true; },
    prepareProject: navigation.prepareProject,
    cancelPrepareProject: navigation.cancelPrepareProject,
    connectProject: navigation.connectProject,
    sendToSession: navigation.sendToSession,
    branchPage: navigation.branchPage,
    navigateBranch: navigation.navigateBranch,
    sendCommand: navigation.sendCommand,
    switchToSession: navigation.switchToSession,
    newSession: navigation.newSession,
    forkFromUserMessage: navigation.forkFromUserMessage,
    historyStore,
    usageStore,
    pool,
    getActiveBundle: () => {
      const channel = activeChannel();
      return channel ? channelBundle(channel) : null;
    },
    getActivePendingUi: () => {
      const channel = activeChannel();
      return channel ? [...channel.pendingUi.values()] : [];
    },
    mountSessionHeadless: navigation.mountSessionHeadless,
    ...remoteChannels,
    composerDefaults: (preferred) => composerDefaults({ kernels, listPiModels, getLastSelectedThinkingLevel, antigravityAcp, preferred }),
    prepareRemoteSession: createRemoteStart({ pool, state, kernels, getPreferredBackend, getLastSelectedThinkingLevel,
      spawnChannel, disposeChannel, channelBundle, isChannelBusy, now, takeSpare: spares.takeSpare,
      canUseAntigravityAcp, runChannelOperation, syncSessionSettings: sessionSettingsApi.syncSessionSettings }),
    channelBundle,
    remoteChannelBundle: (channel, options = {}) => channelBundle(channel, { ...options, remote: true }),
    getSessionBundle,
    getSessionPendingUi,
    askSession,
    channelStates,
    pendingUiByFile,
    getCurrentCwd: () => state.currentCwd,
  };
}

module.exports = { createChannelManager };
