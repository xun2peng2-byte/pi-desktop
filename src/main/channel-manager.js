"use strict";

const { createChannelSettings } = require("./channel-settings");
const { createChannelBundleBuilder } = require("./channel-bundle");
const { createChannelRuntime } = require("./channel-runtime");
const { createChannelSpares } = require("./channel-spare");
const { createChannelNavigation } = require("./channel-navigation");
const { errorText } = require("./error-text");

const DEFAULT_MAX_IDLE_CHANNELS = 2;
const DEFAULT_IDLE_CHANNEL_TTL_MS = 5 * 60 * 1000;

function clampedSetting(option, envName, min, max, fallback, isValid = Number.isSafeInteger) {
  const configured = Number.parseInt(process.env[envName] || "", 10);
  const value = isValid(option) ? option : Number.isSafeInteger(configured) ? configured : null;
  return value === null ? fallback : Math.max(min, Math.min(max, value));
}

function createChannelManager(deps) {
  const {
    fs,
    resolvePiCli,
    PiRpcClient,
    AsyncRevisionCache,
    isChannelBusy,
    isChannelIdle,
    readSessionCwd,
    getSessionsRoot,
    SessionHistoryStore,
    UsageStore,
    readModelsConfig,
    getLastSelectedModel,
    rememberLastSelectedModel,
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
    dev,
    historyCacheDir,
    emptyProjectCwd,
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
  let idleReaperTimer = setIntervalFn(() => reapPool(), Math.min(60 * 1000, IDLE_CHANNEL_TTL_MS));
  if (idleReaperTimer && typeof idleReaperTimer.unref === "function") idleReaperTimer.unref();

  const historyStore = new SessionHistoryStore({ cacheDir: historyCacheDir });
  const { buildChannelBundle } = createChannelBundleBuilder({ fs, historyStore, readModelsConfig });
  const usageStore = new UsageStore({
    getRoot: getSessionsRoot,
    getCurrentProviders: () => Object.keys(readModelsConfig().providers || {}),
    getProviderName: (provider) => {
      const config = readModelsConfig();
      const entry = config.providers && config.providers[provider];
      if (!entry) return provider;
      const name = (entry.name && String(entry.name).trim()) || provider;
      const label = entry.keyLabel && String(entry.keyLabel).trim();
      return label ? `${name} · ${label}` : name;
    },
    getModelPricing: (provider, model) => {
      const config = readModelsConfig();
      const entry = config.providers && config.providers[provider];
      const match = entry && Array.isArray(entry.models) && entry.models.find((item) => item && item.id === model);
      return match && match.cost;
    },
  });

  function activeChannel() {
    return state.activeKey ? pool.get(state.activeKey) : null;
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
    getLastSelectedModel,
    smokeLog,
    assertCurrentNavigation,
    rekeyChannel,
    stopUnusableChannel,
  });

  const runtime = createChannelRuntime({
    pool,
    state,
    usageStore,
    isChannelBusy,
    isChannelIdle,
    rememberLastSelectedModel,
    rememberChannelSettings: sessionSettingsApi.rememberChannelSettings,
    detectPrematureEnd,
    continuePrompt,
    restartContinuePrompt,
    canScheduleRecovery,
    autoContinueMax,
    sendToRenderer,
    smokeLog,
    onChannelEvent,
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
  });

  function rekeyChannel(channel, sessionFile) {
    const previousFile = channel.sessionFile;
    const wasActive = state.activeKey === previousFile;
    if (previousFile && pool.get(previousFile) === channel) pool.delete(previousFile);
    channel.sessionFile = sessionFile;
    if (workspaceCheckpoints) workspaceCheckpoints.rekeySession(previousFile, sessionFile);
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
    if (spares.releaseParkedSpare("yielded to foreground navigation") && channelCount() < MAX_POOL) return true;
    throw channelCapacityError();
  }

  async function spawnChannel(cwd, { prewarm = false, reserveSlots = 0, forkFrom = null } = {}) {
    await getRuntimeReady();
    if (state.maintenanceActive) throw new Error("Pi 正在更新，暂时不能启动新频道");
    if (!ensureChannelCapacity({ prewarm, reserveSlots })) return null;
    const cliPath = resolvePiCli();
    if (!cliPath) throw new Error("内置 Pi 运行时不可用，请检查应用更新或查看启动错误。");
    const agentEnvironment = getRpcEnvironment();
    const client = new PiRpcClient();
    const channel = {
      client,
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
    };
    client.on("event", (msg) => runtime.forwardChannelEvent(channel, msg));
    client.on("session_updated", () => {
      channel.bundleCache.invalidate();
      channel.extrasPromise = null;
    });
    client.on("exit", (info) => {
      startingChannels.delete(channel);
      channel.dead = true;
      channel.pendingUi.clear();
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
      if (!info.intentional) {
        sendToRenderer("pi:event", { type: "__rpc_exit__", __sf: channel.sessionFile, ...info });
      }
      runtime.pushPoolStatus();
    });
    if (dev) client.on("stderr", (text) => process.stderr.write(`[pi stderr] ${text}`));

    startingChannels.add(channel);
    try {
      client.start({ cwd, cliPath, env: agentEnvironment, forkFrom });
      smokeLog(`rpc started cwd=${cwd}`);
      const stateRes = await client.sendCommand({ type: "get_state" }, { timeoutMs: 30000 });
      if (!stateRes.success) throw new Error(stateRes.error || "pi 启动失败");
      channel.sessionFile = stateRes.data.sessionFile || `ephemeral-${channel.id}`;
      sessionSettingsApi.replaceSessionSettings(channel, stateRes.data);
      try {
        await sessionSettingsApi.applyRememberedModelIfEmpty(channel);
      } catch (error) {
        smokeLog(`remembered model apply failed: ${errorText(error)}`);
      }
      pool.set(channel.sessionFile, channel);
      return channel;
    } catch (err) {
      client.stop();
      throw err;
    } finally {
      startingChannels.delete(channel);
    }
  }

  function setActive(channel) {
    const previous = activeChannel();
    channel.spare = false;
    channel.persistent = false;
    state.activeKey = channel.sessionFile;
    state.currentCwd = channel.cwd;
    channel.lastActive = now();
    lastByProject.set(channel.cwd, channel.sessionFile);
    if (previous && previous !== channel) spares.releaseSpareIfRedundant(previous.cwd);
    spares.releaseSpareIfRedundant(channel.cwd);
    spares.ensurePersistentSpare();
  }

  function reapPool({ reserveSlots = 0, expiredOnly = false } = {}) {
    let staleRemoved = false;
    for (const channel of [...pool.values()]) {
      if (!channel.proxyStale || !isChannelIdle(channel)) continue;
      pool.delete(channel.sessionFile);
      staleRemoved = true;
      if (channel.sessionFile === state.activeKey) {
        state.activeKey = null;
        sendToRenderer("pi:event", { type: "__rpc_exit__", __sf: channel.sessionFile, signal: "proxy-changed" });
      }
      channel.client.stop();
    }
    if (staleRemoved) runtime.pushPoolStatus();
    const idle = [...pool.values()].filter(
      (channel) => channel.sessionFile !== state.activeKey && !channel.persistent && isChannelIdle(channel),
    );
    idle.sort((a, b) => a.lastActive - b.lastActive);
    let retainedIdle = idle.length;
    const targetSize = Math.max(1, MAX_POOL - Math.max(0, reserveSlots));
    for (const victim of idle) {
      const expired = now() - victim.lastActive >= IDLE_CHANNEL_TTL_MS;
      const overCapacity = channelCount() > targetSize;
      const overIdleBudget = retainedIdle > MAX_IDLE_CHANNELS;
      if (!expired && (expiredOnly || (!overCapacity && !overIdleBudget))) continue;
      if (disposeChannel(victim, expired ? "expired idle" : "reaped")) retainedIdle -= 1;
    }
  }

  function stopStartingChannels() {
    for (const channel of startingChannels) channel.client.stop();
    startingChannels.clear();
    projectStartInflight.clear();
    projectPrewarmRequests.clear();
  }

  function killAllChannels() {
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
      ? { type: "__rpc_exit__", __sf: active.sessionFile, signal }
      : null;
    for (const channel of [...pool.values()]) {
      if (isChannelIdle(channel)) {
        pool.delete(channel.sessionFile);
        channel.client.stop();
      } else channel.proxyStale = true;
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

  function channelBundle(channel, { stateResponse = null } = {}) {
    const cached = channel.bundleCache.hasValue();
    const startedAt = Date.now();
    return channel.bundleCache.get(async () => {
      const synced = stateResponse
        ? { stateResponse }
        : await runChannelOperation(channel, () => sessionSettingsApi.syncSessionSettings(channel, { invalidateBundle: false }));
      if (!stateResponse && !synced.ok) {
        stopUnusableChannel(channel);
        const error = new Error("会话状态同步失败");
        error.code = "PI_SESSION_STATE_SYNC_FAILED";
        throw error;
      }
      return buildChannelBundle(channel, synced.stateResponse);
    }).then((bundle) => {
      smokeLog(`channel bundle ${cached ? "hit" : "miss"} ${Date.now() - startedAt}ms sf=${channel.sessionFile}`);
      return {
        ...bundle,
        pendingUi: [...channel.pendingUi.values()],
        backgroundTasks: channel.backgroundTasks || [],
      };
    });
  }

  const spares = createChannelSpares({
    pool,
    spareInflight,
    state,
    emptyProjectCwd,
    isChannelBusy,
    isChannelIdle,
    activeChannel,
    disposeChannel,
    ensureChannelCapacity,
    spawnChannel,
    reapPool,
    smokeLog,
    getFindIdleProjectChannel: () => navigation.findIdleProjectChannel,
  });

  const navigation = createChannelNavigation({
    fs,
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
    readSessionCwd,
    rememberCwd,
    rememberLastSelectedModel,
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

  function channelStates() {
    const states = [];
    for (const channel of pool.values()) {
      if (!channel || !channel.sessionFile) continue;
      states.push({
        file: channel.sessionFile,
        cwd: channel.cwd || "",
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

  function getSessionPendingUi(sessionFile) {
    const channel = pool.get(sessionFile);
    return channel && channel.pendingUi ? [...channel.pendingUi.values()] : [];
  }

  function getSessionBundle(sessionFile) {
    const channel = pool.get(sessionFile);
    if (!channel || channel.dead || !channel.client.running) return null;
    return channelBundle(channel);
  }

  return {
    activeChannel,
    clearPromptPending: runtime.clearPromptPending,
    clearPendingUi,
    markPromptPending: runtime.markPromptPending,
    resetAutoContinue: runtime.resetAutoContinue,
    pushPoolStatus: runtime.pushPoolStatus,
    poolStatus: runtime.poolStatus,
    releaseCwd,
    runningSessions: runtime.runningSessions,
    resumeInterruptedSessions: runtime.resumeInterruptedSessions,
    reapPool,
    stopStartingChannels,
    killAllChannels,
    restartForProxy,
    allChannelsIdle,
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
    getSessionBundle,
    getSessionPendingUi,
    channelStates,
    pendingUiByFile,
    getCurrentCwd: () => state.currentCwd,
  };
}

module.exports = { createChannelManager };
