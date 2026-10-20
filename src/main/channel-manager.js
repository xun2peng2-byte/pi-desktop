"use strict";

const { kernelConfig, resolveKernelExecutable, normalizePermissionMode, isPermissionModeSupported, VIRTUAL_SESSION_PREFIX, kernelForVirtualSession } = require("./agent-kernels");
const { createChannelSettings } = require("./channel-settings");

function createChannelManager(deps) {
  const {
    fs,
    resolvePiCli,
    PiRpcClient,
    createAgentAdapter,
    agentRuntime,
    getAgentKernel,
    getKernelConfig,
    getCodexFastMode,
    AsyncRevisionCache,
    isChannelBusy,
    isChannelIdle,
    readSessionCwd,
    getSessionsRoot,
    getCodexUsageRoot,
    SessionHistoryStore,
    UsageStore,
    readModelsConfig,
    describePromptImages,
    getLastSelectedModel,
    rememberLastSelectedModel,
    rememberCwd,
    rememberSessionKernel,
    rememberExternalSession,
    forgetExternalSession,
    getExternalSession,
    getSessionKernel,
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
    confirmKernelSwitch,
    dshHistoryDir,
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
  const DEV = dev;
  const AUTO_CONTINUE_MAX = autoContinueMax;
  const PROMPT_START_GRACE_MS = 10000;
  const BUNDLE_MUTATING_COMMANDS = new Set([
    "prompt",
    "steer",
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
  const SESSION_SETTING_COMMANDS = new Set(["set_model", "set_thinking_level"]);

  // ---------------------------------------------------------------------------
  // Session channel pool: one `pi --mode rpc` process per session.
  // Switching sessions never interrupts a running one — background channels
  // keep streaming and are re-attached when the user comes back.
  // ---------------------------------------------------------------------------
  
  /** @type {Map<string, {client: PiRpcClient, cwd: string, sessionFile: string, streaming: boolean, dead: boolean, lastActive: number}>} */
  const pool = new Map();
  const startingChannels = new Set();
  const projectStartInflight = new Map();
  const projectPrewarmRequests = new Map();
  const spareInflight = new Map();
  const headlessMounts = new Map();
  /** 每个项目最近使用的频道（切回项目时直接重挂，秒开） */
  const lastByProject = new Map();
  let activeKey = null;
  const runtimeState = { currentCwd: null };
  let kernelRevision = 0;
  let activeKernel = kernelConfig(typeof getAgentKernel === "function" ? getAgentKernel() : { id: "pi", path: "" });
  let activeKernelId = activeKernel.id;
  let channelSeq = 0;
  let maintenanceActive = false;
  // Settings belong to a session, not to the process that currently hosts it.
  // A channel is only a live mirror of the entry keyed by sessionFile.
  const sessionSettings = new Map();
  // 所有会话导航共享一个世代；迟到的新建/切换结果不得覆盖用户最后选择的项目或会话。
  let navigationSeq = 0;
  // 显式参数优先，其次环境变量（整数），都缺省时用默认值；有效值夹到 [min, max]。
  const clampedSetting = (option, envName, min, max, fallback, isValid = Number.isSafeInteger) => {
    const configured = Number.parseInt(process.env[envName] || "", 10);
    const value = isValid(option) ? option : Number.isSafeInteger(configured) ? configured : null;
    return value === null ? fallback : Math.max(min, Math.min(max, value));
  };
  const MAX_POOL = clampedSetting(maxChannels, "PI_DESKTOP_MAX_CHANNELS", 2, 10, 10);
  const MAX_IDLE_CHANNELS = clampedSetting(maxIdleChannels, "PI_DESKTOP_MAX_IDLE_CHANNELS", 0, MAX_POOL - 1, 3);
  const IDLE_CHANNEL_TTL_MS = clampedSetting(idleChannelTtlMs, "PI_DESKTOP_IDLE_CHANNEL_TTL_MS",
    1000, 60 * 60 * 1000, 15 * 60 * 1000, Number.isFinite);
  let idleReaperTimer = setIntervalFn(() => reapPool(), Math.min(60 * 1000, IDLE_CHANNEL_TTL_MS));
  if (idleReaperTimer && typeof idleReaperTimer.unref === "function") idleReaperTimer.unref();
  const historyStore = new SessionHistoryStore({ cacheDir: historyCacheDir });
  const usageStore = new UsageStore({
    getRoot: getSessionsRoot,
    getCodexRoot: getCodexUsageRoot,
    getSessionKernel: (file) => typeof getSessionKernel === "function" ? getSessionKernel(file) : null,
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

  /** 会话文件所属的外部内核会话索引项（codex/dsh）；普通 pi 会话返回 null。 */
  function externalSession(file) {
    return typeof getExternalSession === "function" ? getExternalSession(file) : null;
  }

  function activeChannel() {
    return activeKey ? pool.get(activeKey) : null;
  }

  // ---------------------------------------------------------------------------
  // 最后一次选择的模型：跨频道重启/应用重启持久。
  // 空会话（未发过任何消息）的 model_change 不会落盘（发送即落盘补丁），
  // 模型选择只存在 pi 进程内存里；频道重启（供应商保存热重启、空闲回收、
  // 进程崩溃重连）后会退回默认模型。这里在用户 set_model 成功时记入磁盘，
  // 并在频道落到空会话时补回，保证「选过的供应商/模型」不再丢失。
  // ---------------------------------------------------------------------------

  const sessionSettingsApi = createChannelSettings({
    sessionSettings,
    rememberSessionKernel,
    rememberExternalSession,
    getLastSelectedModel,
    smokeLog,
    assertCurrentNavigation,
    rekeyChannel,
    stopUnusableChannel,
  });
  const {
    cloneSessionSettings,
    sessionSwitchCommand,
    rememberChannelSessionKernel,
    replaceSessionSettings,
    rememberChannelSettings,
    syncSessionSettings,
    readChannelSettings,
    restoreChannelSettings,
    applyRememberedModelIfEmpty,
  } = sessionSettingsApi;

  function clearPendingUi(channel, id) {
    if (channel && channel.pendingUi) channel.pendingUi.delete(id);
  }

  function channelCount() {
    return new Set([...pool.values(), ...startingChannels]).size;
  }

  function assertCurrentNavigation(requestSeq, message = "导航请求已过期") {
    if (requestSeq === navigationSeq) return;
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
    const task = (channel.operationTail || Promise.resolve()).catch(() => {}).then(operation);
    channel.operationTail = task;
    return task.finally(() => {
      if (channel.operationTail === task) channel.operationTail = null;
    });
  }
  
  // ---------------------------------------------------------------------------
  // 自动续跑：识别「网关丢工具调用导致的伪结束」（详见 auto-continue.js），
  // agent_settled 后自动补发一条续跑 prompt，让中断的任务接着跑。
  // ---------------------------------------------------------------------------
  
  function clearPromptPending(channel) {
    if (!channel) return;
    channel.promptPending = false;
    if (channel.promptPendingTimer) {
      clearTimeout(channel.promptPendingTimer);
      channel.promptPendingTimer = null;
    }
    if (!channel.streaming) {
      channel.runPhase = "idle";
      channel.runStartedAt = null;
    }
  }

  function setChannelPhase(channel, phase) {
    if (!channel || channel.runPhase === phase) return false;
    channel.runPhase = phase;
    return true;
  }
  
  function markPromptPending(channel) {
    clearPromptPending(channel);
    channel.bundleCache.invalidate();
    channel.promptPending = true;
    channel.runPhase = "starting";
    channel.runStartedAt = channel.runStartedAt || now();
    channel.promptPendingTimer = setTimeout(() => {
      channel.promptPendingTimer = null;
      channel.promptPending = false;
      channel.runPhase = "idle";
      channel.runStartedAt = null;
      pushPoolStatus();
      reapPool();
    }, PROMPT_START_GRACE_MS);
  }

  function finishPrompt(channel) {
    clearPromptPending(channel);
    pushPoolStatus();
    reapPool();
  }

  function commandSessionFile(command) {
    return command && typeof command.__sessionFile === "string" && command.__sessionFile
      ? command.__sessionFile
      : null;
  }

  function withoutCommandSessionFile(command) {
    if (!command || !Object.prototype.hasOwnProperty.call(command, "__sessionFile")) return command;
    const { __sessionFile: _sessionFile, ...wireCommand } = command;
    return wireCommand;
  }

  function recoveryPrompt(value) {
    const content = value && typeof value === "object" ? value.content : value;
    const text = typeof content === "string"
      ? content
      : Array.isArray(content)
        ? content.filter((part) => part && typeof part.text === "string").map((part) => part.text).join("\n")
        : "";
    return text.includes("[[pi-desktop:auto-retry]]");
  }

  async function executeChannelCommand(channel, wireCommand, targetFile) {
    if (targetFile && (!channel || channel.sessionFile !== targetFile)) {
      return { type: "response", success: false, stale: true, error: "会话已切换，请求已失效" };
    }
    if (!channel || channel.dead || channel.identityInvalid || !channel.client.running) {
      return { type: "response", success: false, error: "pi 进程未运行" };
    }
    const isPrompt = !!(wireCommand && wireCommand.type === "prompt");
    const isRecoveryPrompt = isPrompt && recoveryPrompt(wireCommand.message);
    const wasStreaming = channel.streaming;
    let preparedTurn = null;
    if (maintenanceActive && channel.kernel === "pi") return { type: "response", success: false, error: "Pi 正在更新，请稍后重试" };
    try {
      if (isPrompt && !wasStreaming) {
        resetAutoContinue(channel);
        if (workspaceCheckpoints && !isRecoveryPrompt) {
          try {
            if (channel.workspaceTurn) await workspaceCheckpoints.cancelTurn(channel.workspaceTurn);
            channel.workspaceTurn = await workspaceCheckpoints.beginTurn({
              sessionFile: targetFile || channel.sessionFile,
              cwd: channel.cwd,
              message: wireCommand.message,
            });
            preparedTurn = channel.workspaceTurn;
          } catch (error) {
            channel.workspaceTurn = null;
            smokeLog(`workspace checkpoint start failed: ${error && error.message ? error.message : error}`);
          }
        }
        markPromptPending(channel);
        pushPoolStatus();
      }
      const response = await channel.client.sendCommand(wireCommand);
      if (isPrompt && response?.success && ["handled", "queued"].includes(response.data?.disposition)) {
        if (!channel.streaming) finishPrompt(channel);
        if (preparedTurn && channel.workspaceTurn === preparedTurn && !channel.streaming) {
          await workspaceCheckpoints.cancelTurn(preparedTurn);
          channel.workspaceTurn = null;
        }
      }
      if (response && response.success && BUNDLE_MUTATING_COMMANDS.has(wireCommand && wireCommand.type)) {
        channel.bundleCache.invalidate();
        if (wireCommand.type === "set_model" || wireCommand.type === "cycle_model") channel.extrasPromise = null;
      }
      if (response && response.success && wireCommand && wireCommand.type === "set_model") {
        const applied = response.data || { provider: wireCommand.provider, id: wireCommand.modelId };
        // 用户主动切换模型 → 记入磁盘，空会话频道重启后据此恢复
        if (applied && applied.provider && applied.id && typeof rememberLastSelectedModel === "function") {
          rememberLastSelectedModel(applied.provider, applied.id, channel.kernel);
        }
        rememberChannelSettings(channel, {
          model: applied,
        });
      } else if (response && response.success && wireCommand && wireCommand.type === "set_thinking_level") {
        rememberChannelSettings(channel, { thinkingLevel: wireCommand.level });
      }
      if (response && response.success && wireCommand && wireCommand.type === "extension_ui_response") {
        clearPendingUi(channel, wireCommand.id);
        setChannelPhase(channel, channel.pendingUi.size ? "waiting" : channel.streaming ? "thinking" : "idle");
        pushPoolStatus();
        sendToRenderer("pi:event", { __sf: channel.sessionFile, type: "extension_ui_resolved", id: wireCommand.id });
        forwardExternalEvent(channel, { type: "extension_ui_resolved", id: wireCommand.id });
      }
      if (isPrompt && (!response || response.success === false)) {
        finishPrompt(channel);
        if (channel.workspaceTurn && workspaceCheckpoints) await workspaceCheckpoints.cancelTurn(channel.workspaceTurn);
        channel.workspaceTurn = null;
      }
      return response;
    } catch (error) {
      if (isPrompt) {
        finishPrompt(channel);
        if (channel.workspaceTurn && workspaceCheckpoints) await workspaceCheckpoints.cancelTurn(channel.workspaceTurn).catch(() => {});
        channel.workspaceTurn = null;
      }
      return {
        type: "response",
        success: false,
        error: String(error && error.message ? error.message : error),
        ...(error && error.cancelled ? { cancelled: true } : {}),
        ...(error && error.stale ? { stale: true } : {}),
      };
    }
  }

  function sendChannelCommand(channel, command) {
    const targetFile = commandSessionFile(command);
    const wireCommand = withoutCommandSessionFile(command);
    const execute = () => executeChannelCommand(channel, wireCommand, targetFile);
    return channel && (targetFile || SESSION_SETTING_COMMANDS.has(wireCommand && wireCommand.type))
      ? runChannelOperation(channel, execute)
      : execute();
  }
  
  /** 重置频道的自动续跑状态（用户发消息/新建/切换会话/健康结束时调用）。 */
  function resetAutoContinue(channel) {
    if (!channel) return;
    if (channel.autoContinueTimer) {
      clearTimeout(channel.autoContinueTimer);
      channel.autoContinueTimer = null;
    }
    channel.pendingContinue = null;
    channel.autoContinueCount = 0;
  }
  
  /** agent_settled 后如判定需要恢复，延时补发 prompt（延时内若有新 run 启动则取消）。 */
  function scheduleAutoContinue(channel) {
    const verdict = channel.pendingContinue;
    channel.pendingContinue = null;
    if (!verdict || channel.dead) return false;
    if (channel.autoContinueCount >= AUTO_CONTINUE_MAX) {
      smokeLog(`auto-continue give up after ${channel.autoContinueCount} attempts sf=${channel.sessionFile}`);
      return false;
    }
    const attempt = channel.autoContinueCount;
    channel.autoContinueCount += 1;
    smokeLog(`auto-continue scheduled (${verdict.reason}, attempt ${attempt + 1}) sf=${channel.sessionFile}`);
    const targetFile = channel.sessionFile;
    const fail = (err) => {
      smokeLog(`auto-continue prompt failed: ${err && err.message ? err.message : err}`);
      if (channel.dead) return;
      channel.streaming = false;
      pushPoolStatus();
      reapPool();
      sendToRenderer("pi:event", { __sf: channel.sessionFile, type: "auto_retry_failed" });
    };
    channel.autoContinueTimer = setTimeout(() => {
      channel.autoContinueTimer = null;
      if (channel.dead) return;
      if (!channel.client.running) {
        fail(new Error("pi process is not running"));
        return;
      }
      sendChannelCommand(channel, {
        type: "prompt",
        message: continuePrompt(verdict.reason, attempt),
        __sessionFile: targetFile,
      })
        .then((res) => {
          if (res && res.stale) return;
          if (!res || res.success === false) fail(new Error((res && res.error) || "prompt rejected"));
        })
        .catch(fail);
    }, 350);
    return true;
  }
  
  function forwardChannelEvent(channel, msg) {
    if (!channel || channel.dead || (channel.kernelRevision !== kernelRevision && pool.get(channel.sessionFile) !== channel)) return;
    if (msg?.type === "extension_ui_request" && msg.method === "setStatus") {
      if (msg.statusKey === "pi-desktop:test-jobs") {
        try {
          const tasks = JSON.parse(msg.statusText || "[]");
          channel.backgroundTasks = Array.isArray(tasks) ? tasks.filter((task) => task && ["running", "cancelling"].includes(task.status)) : [];
        } catch { channel.backgroundTasks = []; }
        pushPoolStatus();
      }
      if (msg.statusKey === "pi-desktop:branch-page") {
        try { channel.branchPage = JSON.parse(msg.statusText); } catch { channel.branchPage = null; }
        return;
      }
      if (msg.statusKey === "pi-desktop:integration") {
        try { channel.integration = JSON.parse(msg.statusText); channel.leafId = channel.integration.leafId; } catch { channel.integration = null; }
        channel.bundleCache.invalidate();
      }
    }
    if (msg && msg.type === "message_start" && msg.message && msg.message.role === "user") {
      rememberChannelSessionKernel(channel);
      if (workspaceCheckpoints && channel.workspaceTurn && !recoveryPrompt(msg.message)) {
        workspaceCheckpoints.noteUserMessage(channel.workspaceTurn, msg.message);
      }
    }
    if (msg && msg.type === "codex_ui_resolved" && msg.id) {
      clearPendingUi(channel, msg.id);
      sendToRenderer("pi:event", { __sf: channel.sessionFile, ...msg });
      forwardExternalEvent(channel, { ...msg });
      return;
    }
    // 增量只供流式 UI 使用；message_end/agent_settled 会使首屏缓存失效。
    if (!msg || msg.type !== "message_update") channel.bundleCache.invalidate();
    // assistant 的 message_start 只登记首字时间；其余携带用量的事件入账后通知界面刷新。
    const isAssistantStart = msg?.type === "message_start" && msg.message?.role === "assistant";
    const carriesUsage = (msg?.type === "message_end" && msg.message?.usage)
      || (msg?.type === "compaction_end" && msg.result?.usage)
      || (msg?.type === "session_tree" && msg.summaryEntry?.usage)
      || (msg?.type === "entry_appended" && msg.entry?.type === "usage");
    if (isAssistantStart || carriesUsage) {
      usageStore.observeEvent(channel.sessionFile, { ...msg, cwd: channel.cwd, kernel: channel.kernel, thinkingLevel: channel.settings && channel.settings.thinkingLevel });
      if (carriesUsage) sendToRenderer("pi:event", { type: "__usage_updated__", __sf: channel.sessionFile });
    }
    let phaseChanged = false;
    if (msg && msg.type === "agent_start") {
      channel.activeToolCalls = new Set();
      channel.streaming = true;
      clearPromptPending(channel);
      channel.runStartedAt = channel.runStartedAt || now();
      phaseChanged = setChannelPhase(channel, "thinking") || phaseChanged;
      ensureSpare(channel.cwd);
      // 新 run 启动（用户输入/渲染进程队列/续跑自身）→ 取消未发射的续跑
      if (channel.autoContinueTimer) {
        clearTimeout(channel.autoContinueTimer);
        channel.autoContinueTimer = null;
        channel.pendingContinue = null;
      }
    } else if (msg && msg.type === "message_start" && msg.message && msg.message.role === "assistant") {
      phaseChanged = setChannelPhase(channel, "responding") || phaseChanged;
    } else if (msg && msg.type === "tool_execution_start") {
      (channel.activeToolCalls ||= new Set()).add(msg.toolCallId);
      phaseChanged = setChannelPhase(channel, "tool") || phaseChanged;
    } else if (msg && msg.type === "tool_execution_end") {
      channel.activeToolCalls?.delete(msg.toolCallId);
      phaseChanged = setChannelPhase(channel, channel.activeToolCalls?.size ? "tool" : "thinking") || phaseChanged;
    } else if (msg && msg.type === "compaction_start") {
      phaseChanged = setChannelPhase(channel, "compacting") || phaseChanged;
      // 压缩会杀死前缀缓存：异步估算损失带给渲染进程（scan 可能耗时，不阻塞转发）。
      usageStore
        .sessionCacheStats(channel.sessionFile)
        .then((stats) => {
          if (!channel.dead && stats && stats.requests > 0) {
            sendToRenderer("pi:event", { __sf: channel.sessionFile, type: "compaction_cache_stats", stats });
          }
        })
        .catch(() => {});
    } else if (msg && msg.type === "compaction_end") {
      phaseChanged = setChannelPhase(channel, channel.streaming ? "thinking" : "idle") || phaseChanged;
    } else if (msg && msg.type === "auto_retry_start") {
      phaseChanged = setChannelPhase(channel, "retrying") || phaseChanged;
    } else if (msg && msg.type === "auto_retry_end") {
      phaseChanged = setChannelPhase(channel, channel.streaming ? "thinking" : "idle") || phaseChanged;
    } else if (msg && msg.type === "extension_ui_request" && ["select", "confirm", "input", "editor"].includes(msg.method)) {
      if (msg.id) channel.pendingUi.set(msg.id, msg);
      phaseChanged = setChannelPhase(channel, "waiting") || phaseChanged;
    }
    if (msg && msg.type === "agent_end") {
      phaseChanged = setChannelPhase(channel, msg.willRetry ? "retrying" : "finishing") || phaseChanged;
      if (msg.willRetry) {
        channel.pendingContinue = null; // pi 自己会重试，不插手
      } else {
        const verdict = detectPrematureEnd(msg.messages);
        const hasRecoveryBudget = canScheduleRecovery(verdict, channel.autoContinueCount, AUTO_CONTINUE_MAX);
        channel.pendingContinue = hasRecoveryBudget ? verdict : null;
        if (!verdict.trigger) channel.autoContinueCount = 0; // 健康结束 → 连续计数清零
        else if (!hasRecoveryBudget) {
          smokeLog(`auto-continue give up after ${channel.autoContinueCount} attempts sf=${channel.sessionFile}`);
        }
      }
    }
    let autoRetryPending = false;
    if (msg && msg.type === "agent_settled") {
      channel.activeToolCalls?.clear();
      clearPromptPending(channel);
      channel.lastActive = now();
      autoRetryPending = scheduleAutoContinue(channel);
      channel.streaming = autoRetryPending;
      phaseChanged = setChannelPhase(channel, autoRetryPending ? "retrying" : "idle") || phaseChanged;
      if (!autoRetryPending) channel.runStartedAt = null;
      if (!autoRetryPending && workspaceCheckpoints && channel.workspaceTurn) {
        const turn = channel.workspaceTurn;
        channel.workspaceTurn = null;
        workspaceCheckpoints.finishTurn(turn, () => channel.sessionFile)
          .catch((error) => smokeLog(`workspace checkpoint finish failed: ${error && error.message ? error.message : error}`));
      }
      releaseSpareIfRedundant(channel.cwd);
      if (!autoRetryPending) {
        if (channel.proxyStale || channel.kernelRevision !== kernelRevision) setTimeout(() => reapPool(), 0); // 先把最终事件送到界面，再断开过期频道
        else reapPool();
      }
    }
    if (channel.pendingUi.size && phaseChanged) setChannelPhase(channel, "waiting");
    if (phaseChanged || (msg && ["agent_start", "agent_settled"].includes(msg.type))) pushPoolStatus();
    // 打上会话标记转发给渲染进程（渲染进程据此区分前台/后台事件）
    const retryFlag = autoRetryPending || (msg && msg.type === "agent_end" && channel.pendingContinue)
      ? { autoRetryPending: true } : {};
    sendToRenderer("pi:event", { __sf: channel.sessionFile, ...msg, ...retryFlag });
    forwardExternalEvent(channel, { ...msg, ...retryFlag });
    // 运行结束后在后台重建首屏缓存，用户稍后切回来时不再等待历史与 RPC 聚合。
    if (msg && msg.type === "agent_settled" && !autoRetryPending) {
      setTimeout(() => {
        if (!channel.dead && isChannelIdle(channel) && pool.get(channel.sessionFile) === channel) {
          channelBundle(channel).catch(() => {});
        }
      }, 120);
    }
  }

  function forwardExternalEvent(channel, event) {
    if (typeof onChannelEvent !== "function") return;
    try {
      const pending = onChannelEvent({ sessionFile: channel.sessionFile, cwd: channel.cwd, event });
      if (pending && typeof pending.catch === "function") {
        pending.catch((error) => smokeLog(`channel event forward failed: ${error && error.message ? error.message : error}`));
      }
    } catch (error) {
      smokeLog(`channel event forward failed: ${error && error.message ? error.message : error}`);
    }
  }
  
  /** 正在运行的会话（供侧边栏指示器）：[{ file, cwd }] */
  function poolStatus() {
    const out = [];
    for (const ch of pool.values()) {
      if (!isChannelBusy(ch) || !ch.sessionFile || ch.sessionFile.startsWith("ephemeral-")) continue;
      out.push({
        file: ch.sessionFile,
        cwd: ch.cwd,
        phase: !ch.streaming && ch.backgroundTasks?.length ? "background" : ch.runPhase || (ch.promptPending ? "starting" : "thinking"),
        startedAt: ch.runStartedAt || ch.backgroundTasks?.[0]?.startedAt || null,
      });
    }
    return out;
  }

  function runningSessions() {
    return poolStatus().map(({ file, cwd }) => ({ file, cwd }));
  }
  
  function pushPoolStatus() {
    sendToRenderer("pi:event", { type: "__pool_status__", running: poolStatus() });
  }

  async function resumeInterruptedSession(record) {
    let channel = null;
    try {
      channel = await spawnChannel(record.cwd);
      const switched = await switchChannelSession(
        channel,
        record.file,
        { type: "switch_session", sessionPath: record.file },
        null
      );
      if (!switched.response.success || (switched.response.data && switched.response.data.cancelled)) {
        throw new Error(switched.response.error || "恢复会话失败");
      }
      if (!switched.syncedSettings || !switched.syncedSettings.ok) throw new Error("恢复会话状态读取失败");
      const prompted = await sendChannelCommand(channel, {
        type: "prompt",
        message: restartContinuePrompt(),
        __sessionFile: record.file,
      });
      if (!prompted.success) throw new Error(prompted.error || "恢复提示词被拒绝");
      return { file: record.file, cwd: record.cwd };
    } catch (error) {
      if (channel) {
        pool.delete(channel.sessionFile);
        channel.client.stop();
      }
      return { file: record.file, cwd: record.cwd, error: String(error && error.message ? error.message : error) };
    }
  }

  async function resumeInterruptedSessions(records) {
    const results = await Promise.all((records || []).map(resumeInterruptedSession));
    const restored = results.filter((result) => !result.error).map(({ file, cwd }) => ({ file, cwd }));
    const failed = results.filter((result) => result.error);
    pushPoolStatus();
    return { restored, failed };
  }
  
  function channelCapacityError() {
    const error = new Error(`后台会话已达到 ${MAX_POOL} 个进程的内存保护上限，请等待运行中的会话结束后重试`);
    error.code = "PI_CHANNEL_CAPACITY";
    return error;
  }

  function disposeChannel(channel, reason) {
    if (!channel || channel.dead || channel.sessionFile === activeKey || !isChannelIdle(channel)) return false;
    if (channel.sessionFile && pool.get(channel.sessionFile) === channel) pool.delete(channel.sessionFile);
    if (lastByProject.get(channel.cwd) === channel.sessionFile) lastByProject.delete(channel.cwd);
    channel.spare = false;
    channel.client.stop();
    smokeLog(`${reason} channel ${channel.sessionFile || channel.id}`);
    return true;
  }

  /**
   * 目录即将被删除（清理工作树）：停掉这个目录下所有空闲的进程（含备用进程）。
   * 有会话正在运行，或它就是当前显示的会话时拒绝，交给调用方提示用户。
   */
  function releaseCwd(cwd) {
    const channels = [...new Set([...pool.values(), ...startingChannels])].filter((channel) => channel.cwd === cwd && !channel.dead);
    if (channels.some((channel) => isChannelBusy(channel))) return { ok: false, busy: true };
    if (channels.some((channel) => channel.sessionFile && channel.sessionFile === activeKey)) return { ok: false, active: true };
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
    // 前台导航优先：常驻备用进程让出最后一个槽位，用户操作绝不因备胎而失败。
    if (releaseParkedSpare("yielded to foreground navigation") && channelCount() < MAX_POOL) return true;
    throw channelCapacityError();
  }

  async function spawnChannel(cwd, { prewarm = false, sessionFile = null, forkFrom = null, kernel: requestedKernel = activeKernel } = {}) {
    if (typeof getRuntimeReady === "function") await getRuntimeReady();
    if (maintenanceActive) throw new Error("Pi 正在更新，暂时不能启动新频道");
    if (!ensureChannelCapacity({ prewarm })) return null;
    const spawnRevision = kernelRevision;
    // Keep the in-memory selection authoritative between IPC persistence and
    // the next renderer reconnect. This also makes a same-kernel path change
    // take effect immediately instead of reusing the old executable.
    const kernel = requestedKernel;
    const cliPath = kernel.id === "pi" ? resolvePiCli() : null;
    let executable = null;
    if (kernel.id !== "pi") {
      executable = agentRuntime && agentRuntime.isWsl ? agentRuntime.resolveExecutable(kernel) : resolveKernelExecutable(kernel);
    }
    if (kernel.id === "pi" && !cliPath) {
      throw new Error(
        "内置 Pi 运行时不可用，请检查应用更新或查看启动错误。"
      );
    }
    const agentEnvironment = typeof getRpcEnvironment === "function" ? getRpcEnvironment() : {};
    const client = typeof createAgentAdapter === "function"
      ? createAgentAdapter({
        kernel,
        PiRpcClient,
        executable,
        runtime: agentRuntime,
        env: agentEnvironment,
        permissionMode: kernel.permissionMode,
        fastMode: kernel.id === "codex" && typeof getCodexFastMode === "function" && getCodexFastMode() === true,
        historyDir: kernel.id === "dsh" ? dshHistoryDir : null,
        describePromptImages,
      })
      : new PiRpcClient();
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
      id: ++channelSeq,
      kernel: kernel.id,
      kernelConfig: { ...kernel },
      kernelRevision,
      bundleCache: new AsyncRevisionCache({ maxAgeMs: 30000 }),
      pendingUi: new Map(),
      autoContinueCount: 0, // 连续自动续跑次数（健康结束/用户干预时清零）
      pendingContinue: null, // agent_end 判定出的伪结束结论，settled 时消费
      autoContinueTimer: null, // 延时发射的续跑定时器
      settings: null,
      operationTail: null,
    };
    client.on("event", (msg) => forwardChannelEvent(channel, msg));
    client.on("session_updated", () => {
      rememberChannelSessionKernel(channel);
      channel.bundleCache.invalidate();
      channel.extrasPromise = null;
    });
    client.on("exit", (info) => {
      startingChannels.delete(channel);
      channel.dead = true;
      channel.pendingUi.clear();
      channel.streaming = false;
      clearPromptPending(channel);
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
      releaseSpareIfRedundant(channel.cwd);
      // 主动停止（切换项目/进程回收/删除会话）属于正常行为，不通知渲染进程
      if (!info.intentional) {
        sendToRenderer("pi:event", { type: "__rpc_exit__", __sf: channel.sessionFile, ...info });
      }
      pushPoolStatus();
    });
    if (DEV) client.on("stderr", (text) => process.stderr.write(`[pi stderr] ${text}`));
  
    startingChannels.add(channel);
    try {
      if (kernel.id === "pi") {
        client.start({ cwd, cliPath, env: agentEnvironment, forkFrom });
      } else {
        await client.start({ cwd });
      }
      smokeLog(`rpc started cwd=${cwd}`);
  
      const initialExternalSession = kernel.id !== "pi"
        && typeof sessionFile === "string"
        && sessionFile.startsWith(VIRTUAL_SESSION_PREFIX[kernel.id] || "\u0000")
        ? sessionFile
        : null;
      const initialSessionMetadata = initialExternalSession ? externalSession(initialExternalSession) : null;
      const stateRes = initialExternalSession
        ? await client.sendCommand(sessionSwitchCommand(initialExternalSession, initialSessionMetadata), { timeoutMs: 30000 })
        : await client.sendCommand({ type: "get_state" }, { timeoutMs: 30000 });
      if (!stateRes.success) throw new Error(stateRes.error || "pi 启动失败");
      if (spawnRevision !== kernelRevision) {
        client.stop();
        const error = new Error("Agent 内核已切换，旧频道启动已取消");
        error.stale = true;
        throw error;
      }
      channel.sessionFile = stateRes.data.sessionFile || `ephemeral-${channel.id}`;
      replaceSessionSettings(channel, stateRes.data);
      rememberChannelSessionKernel(channel);
      // 新频道初始会话是空会话：补回用户最后一次选择的供应商/模型，
      // 保证供应商保存热重启、空闲回收、崩溃重连后不再退回默认模型。
      // dsh 的 ACP profile 自带默认模型（deepseek-v4-flash），更需要这一层。
      if (kernel.id === "pi" || kernel.id === "dsh") {
        try {
          await applyRememberedModelIfEmpty(channel);
        } catch (error) {
          if (kernel.id === "dsh") throw error;
          smokeLog(`remembered model apply failed: ${error && error.message ? error.message : error}`);
        }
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

  async function setKernel(nextKernel) {
    const next = kernelConfig(nextKernel);
    const current = kernelConfig(activeKernel || { id: activeKernelId, path: "" });
    const samePermission = next.permissionMode === current.permissionMode;
    if (next.id === current.id && next.path === current.path && samePermission) return { kernel: next.id };
    if (typeof confirmKernelSwitch === "function" && !await confirmKernelSwitch()) return { kernel: current.id, cancelled: true };
    commitKernel(next);
    return { kernel: next.id };
  }

  function commitKernel(next, preparedChannel = null) {
    navigationSeq += 1;
    kernelRevision += 1;
    stopStartingChannels();
    projectStartInflight.clear();
    projectPrewarmRequests.clear();
    spareInflight.clear();
    for (const channel of [...pool.values()]) {
      if (channel === preparedChannel) continue;
      if (!isChannelIdle(channel)) continue; // 正在运行/等审批的其他项目留在后台继续
      pool.delete(channel.sessionFile);
      channel.client.stop();
    }
    lastByProject.clear();
    activeKey = null;
    activeKernel = next;
    activeKernelId = next.id;
    if (preparedChannel) preparedChannel.kernelRevision = kernelRevision;
    pushPoolStatus();
  }

  // 新内核的握手、配置与首屏全部成功后才接管；失败不拆掉用户正在看的会话。
  async function switchKernel(nextKernel, { commit } = {}) {
    const next = kernelConfig(nextKernel);
    if (typeof confirmKernelSwitch === "function" && !await confirmKernelSwitch()) {
      return { kernel: activeKernelId, cancelled: true };
    }
    const requestSeq = ++navigationSeq;
    const channel = await spawnChannel(runtimeState.currentCwd, { kernel: next });
    try {
      const bundle = await channelBundle(channel);
      assertCurrentNavigation(requestSeq, "内核切换请求已过期");
      if (commit) commit();
      commitKernel(next, channel);
      setActive(channel);
      reapPool();
      return { kernel: next.id, bundle };
    } catch (error) {
      if (pool.get(channel.sessionFile) === channel) pool.delete(channel.sessionFile);
      channel.client.stop();
      throw error;
    }
  }

  async function setCodexFastMode(enabled) {
    const fastMode = enabled === true;
    for (const channel of pool.values()) {
      if (channel.kernel === "codex" && channel.client && typeof channel.client.setFastMode === "function") {
        channel.client.setFastMode(fastMode);
      }
    }
    return { fastMode };
  }

  /**
   * 运行中切换权限档位：不重启进程池，只改适配器的审批/沙箱策略
   * （dsh 立即影响后续 request_permission 的应答，codex 在下一轮 turn/start 生效）。
   * 档位不属于当前内核时显式失败，避免静默降级。
   */
  function setPermissionMode(mode) {
    const next = normalizePermissionMode(mode);
    if (!isPermissionModeSupported(activeKernel.id, next)) {
      throw new Error(`内核 ${activeKernel.id} 不支持「${next}」权限档位`);
    }
    activeKernel = { ...activeKernel, permissionMode: next };
    for (const channel of pool.values()) {
      if (channel.kernel !== activeKernel.id) continue;
      channel.kernelConfig = { ...channel.kernelConfig, permissionMode: next };
      if (channel.client && typeof channel.client.setPermissionMode === "function") {
        channel.client.setPermissionMode(next);
      }
    }
    return next;
  }

  // 备用频道只覆盖活动会话运行期间的冷启动窗口；空闲活动频道本身即可新建会话。
  function projectNeedsSpare(cwd) {
    const active = activeChannel();
    return !!(active && active.cwd === cwd && isChannelBusy(active));
  }

  function findSpare(cwd) {
    for (const channel of pool.values()) {
      if (channel.spare && channel.cwd === cwd && isChannelIdle(channel) && channel.client.running) {
        return channel;
      }
    }
    return null;
  }

  function disposeSpare(channel, reason) {
    if (!channel || !channel.spare) return;
    if (disposeChannel(channel, `standby ${reason}`)) smokeLog(`standby channel ${reason} cwd=${channel.cwd}`);
  }

  function releaseSpareIfRedundant(cwd) {
    if (!cwd || projectNeedsSpare(cwd)) return;
    for (const channel of [...pool.values()]) {
      if (channel.spare && channel.cwd === cwd) disposeSpare(channel, "released");
    }
  }

  function ensureSpare(cwd) {
    if (!cwd || !projectNeedsSpare(cwd) || findSpare(cwd) || spareInflight.has(cwd)) return;
    // 已有空闲频道时不必再热一个：newSession 直接接管它（例如空项目的常驻备胎）。
    if (findIdleProjectChannel(cwd)) return;
    if (!ensureChannelCapacity({ prewarm: true })) return;

    const launch = { claimed: false, promise: null };
    launch.promise = spawnChannel(cwd, { prewarm: true })
      .then((channel) => {
        if (!channel) return null;
        channel.spare = true;
        if (!launch.claimed && !projectNeedsSpare(cwd)) {
          disposeSpare(channel, "no longer needed");
          return null;
        }
        smokeLog(`standby channel ready cwd=${cwd}`);
        reapPool();
        return channel;
      })
      .catch((error) => {
        console.warn(`[pi-desktop] standby channel failed: ${error && error.message ? error.message : error}`);
        return null;
      })
      .finally(() => {
        if (spareInflight.get(cwd) === launch) spareInflight.delete(cwd);
      });
    spareInflight.set(cwd, launch);
  }

  async function takeSpare(cwd) {
    const ready = findSpare(cwd);
    if (ready) {
      ready.spare = false;
      return ready;
    }
    const launch = spareInflight.get(cwd);
    if (!launch) return null;
    launch.claimed = true;
    const channel = await launch.promise;
    if (!channel || channel.dead || !channel.spare || !channel.client.running) return null;
    channel.spare = false;
    return channel;
  }

  // ---------------------------------------------------------------------------
  // 常驻空项目备用频道：Ctrl+N 会先切到空项目，冷拉一个 pi 要一秒以上（Windows 更久）。
  // 这里始终养着一个停在空项目的空闲进程：被激活取走后立即再补一个，reapPool 不回收它，
  // 但它永远让出最后一个槽位给显式导航（见 ensureChannelCapacity）。
  // ---------------------------------------------------------------------------
  let persistentSparePending = false;

  /** 已停在空项目且空闲、可充当下一次 Ctrl+N 的频道。 */
  function parkedEmptyProjectChannel() {
    if (!emptyProjectCwd) return null;
    for (const channel of pool.values()) {
      if (channel.dead || !channel.client.running) continue;
      if (channel.cwd !== emptyProjectCwd || channel.sessionFile === activeKey) continue;
      if (!isChannelIdle(channel)) continue;
      return channel;
    }
    return null;
  }

  function releaseParkedSpare(reason) {
    const parked = [...pool.values()].find(
      (channel) => channel.persistent && channel.sessionFile !== activeKey && isChannelIdle(channel)
    );
    return parked ? disposeChannel(parked, reason) : false;
  }

  function ensurePersistentSpare() {
    if (!emptyProjectCwd || activeKernelId !== "pi") return;
    const active = activeChannel();
    // 活动频道就在空项目：空闲时 Ctrl+N 原地新建，运行中时 ensureSpare 会补备用频道。
    if (active && active.cwd === emptyProjectCwd) return;
    const parked = parkedEmptyProjectChannel();
    if (parked) {
      parked.persistent = true;
      return;
    }
    if (persistentSparePending) return;
    persistentSparePending = true;
    spawnChannel(emptyProjectCwd, { prewarm: true })
      .then((channel) => {
        if (!channel) return;
        channel.persistent = true;
        smokeLog(`empty-project spare ready cwd=${channel.cwd}`);
        reapPool();
      })
      .catch((error) => {
        smokeLog(`empty-project spare failed: ${error && error.message ? error.message : error}`);
      })
      .finally(() => {
        persistentSparePending = false;
      });
  }

  function setActive(channel) {
    const previous = activeChannel();
    channel.spare = false;
    channel.persistent = false;
    activeKey = channel.sessionFile;
    runtimeState.currentCwd = channel.cwd;
    channel.lastActive = now();
    lastByProject.set(channel.cwd, channel.sessionFile);
    if (previous && previous !== channel) releaseSpareIfRedundant(previous.cwd);
    releaseSpareIfRedundant(channel.cwd);
    ensurePersistentSpare();
  }
  
  /** 回收过期或超出内存预算的空闲后台进程。 */
  function reapPool({ reserveSlots = 0, expiredOnly = false } = {}) {
    let staleRemoved = false;
    for (const channel of [...pool.values()]) {
      if ((channel.kernelRevision === kernelRevision && !channel.proxyStale) || !isChannelIdle(channel)) continue;
      pool.delete(channel.sessionFile);
      staleRemoved = true;
      if (channel.sessionFile === activeKey) {
        activeKey = null;
        sendToRenderer("pi:event", { type: "__rpc_exit__", __sf: channel.sessionFile, signal: channel.proxyStale ? "proxy-changed" : "kernel-changed" });
      }
      channel.client.stop();
    }
    if (staleRemoved) pushPoolStatus();
    const idle = [...pool.values()].filter(
      (channel) => channel.sessionFile !== activeKey && !channel.persistent && isChannelIdle(channel)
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
    activeKey = null;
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
      } else channel.proxyStale = true; // 忙碌的频道完成当前轮后再以新代理重连
    }
    stopStartingChannels();
    if (!active || !pool.has(active.sessionFile)) activeKey = null;
    lastByProject.clear();
    if (event) sendToRenderer("pi:event", event);
    pushPoolStatus();
  }

  function allChannelsIdle() {
    return startingChannels.size === 0 && [...pool.values()].every((channel) => isChannelIdle(channel));
  }
  
  /**
   * 读取会话首屏历史。
   * 已落盘会话走文件分页；尚未落盘的新会话读取 RPC 内存消息。
   */
  async function initialChannelHistory(channel) {
    const file = channel.sessionFile;
    if (file && file.endsWith(".jsonl") && fs.existsSync(file)) {
      return historyStore.readInitialPage(file, { leafId: channel.leafId });
    }
    const response = await channel.client.sendCommand({ type: "get_messages" }, { timeoutMs: 30000 });
    if (!response.success) throw new Error(response.error || "读取会话消息失败");
    const messages = response.data.messages || [];
    return { messages, cursor: 0, hasMore: false, total: messages.length, remaining: 0 };
  }
  
  /**
   * 供应商在 models.json 中显式配置了 models 数组时，模型选择器只显示这些模型；
   * 未配置 models 的供应商（仅 apiKey/baseUrl 的内置供应商）保持 Pi 返回的全部模型。
   * Pi 的合并语义是「内置模型保留 + 自定义模型按 id 追加/覆盖」，
   * 同名内置供应商（如 opencode）会因此带出几十个未配置的内置模型。
   */
  function filterConfiguredModels(models, configuredProviders) {
    const configuredIds = new Map();
    for (const [id, config] of Object.entries(configuredProviders || {})) {
      const list = Array.isArray(config && config.models) ? config.models : [];
      if (list.length) {
        configuredIds.set(
          id,
          new Set(list.map((m) => String((m && m.id) || "").trim().replace(/^models\//, "")))
        );
      }
    }
    if (!configuredIds.size) return models;
    return models.filter((model) => {
      const ids = configuredIds.get(model.provider);
      return model.api === "pi-virtual" || !ids || ids.has(String(model.id).trim().replace(/^models\//, ""));
    });
  }

  /** 实际拉取一个会话的首屏界面数据。 */
  async function buildChannelBundle(channel, stateResponse) {
    const c = channel.client;
    const bundleSessionFile = channel.sessionFile;
    // 模型列表 / 思考级别 / 斜杠命令对同一进程是常量，按频道缓存：
    // 重挂会话时省掉 3 条 RPC 往返（切换明显更快）
    if (!channel.extrasPromise) {
      channel.extrasPromise = Promise.all([
        c.sendCommand({ type: "get_available_models" }, { timeoutMs: 30000 }),
        c.sendCommand({ type: "get_available_thinking_levels" }, { timeoutMs: 30000 }),
        c.sendCommand({ type: "get_commands" }, { timeoutMs: 30000 }),
      ])
        .then(([modelsRes, levelsRes, commandsRes]) => ({
          models: modelsRes.success ? modelsRes.data.models : [],
          thinkingLevels: levelsRes.success ? levelsRes.data.levels : ["off"],
          commands: commandsRes.success ? commandsRes.data.commands : [],
        }))
        .catch(() => {
          channel.extrasPromise = null; // 失败下次重试
          return { models: [], thinkingLevels: ["off"], commands: [] };
        });
    }
    const [stateRes, history, statsRes, extras] = await Promise.all([
      Promise.resolve(stateResponse),
      initialChannelHistory(channel),
      c.sendCommand({ type: "get_session_stats" }, { timeoutMs: 30000 }),
      channel.extrasPromise,
    ]);
    const stateFile = stateRes && stateRes.success && stateRes.data && stateRes.data.sessionFile;
    if (channel.sessionFile !== bundleSessionFile || (stateFile && stateFile !== bundleSessionFile)) {
      const error = new Error("会话状态在加载期间发生变化");
      error.stale = true;
      throw error;
    }
    const configuredProviders = channel.kernel === "pi" ? readModelsConfig().providers || {} : {};
    const providerNames = {};
    const providerMeta = {};
    for (const [id, config] of Object.entries(configuredProviders)) {
      const name = config && typeof config.name === "string" ? config.name.trim() : "";
      const keyLabel = config && typeof config.keyLabel === "string" ? config.keyLabel.trim() : "";
      const family = config && typeof config.family === "string" ? config.family.trim() : "";
      if (name) providerNames[id] = name;
      providerMeta[id] = { family: family || id, keyLabel };
    }
    const models = filterConfiguredModels(extras.models, configuredProviders);
    // 外部内核（dsh）的供应商分组名来自内核自己，不在 models.json 里。
    for (const model of models) {
      if (model && model.providerName && model.provider && !providerNames[model.provider]) {
        providerNames[model.provider] = model.providerName;
      }
    }
    return {
      cwd: channel.cwd,
      kernel: channel.kernel,
      integration: channel.integration || null,
      state: stateRes && stateRes.success ? stateRes.data : null,
      messages: history.messages,
      history: {
        cursor: history.cursor,
        hasMore: history.hasMore,
        total: history.total,
        remaining: history.remaining,
        partialStart: history.partialStart,
        partialEnd: history.partialEnd,
      },
      models,
      providerNames,
      providerMeta,
      thinkingLevels: extras.thinkingLevels,
      commands: extras.commands,
      stats: statsRes && statsRes.success ? statsRes.data : null,
      errors: [stateRes]
        .filter((r) => !r || !r.success)
        .map((r) => (r && r.error) || "unknown error"),
    };
  }
  
  /** 命中缓存时不再重复读历史和发送状态 RPC；并发调用共享同一次构建。 */
  function channelBundle(channel, { stateResponse = null } = {}) {
    const cached = channel.bundleCache.hasValue();
    const startedAt = Date.now();
    return channel.bundleCache.get(async () => {
      const synced = stateResponse
        ? { stateResponse }
        : await runChannelOperation(
            channel,
            () => syncSessionSettings(channel, { invalidateBundle: false })
          );
      if (!stateResponse && !synced.ok) {
        stopUnusableChannel(channel);
        const error = new Error("会话状态同步失败");
        error.code = "PI_SESSION_STATE_SYNC_FAILED";
        throw error;
      }
      return buildChannelBundle(channel, synced.stateResponse);
    }).then((bundle) => {
      smokeLog(`channel bundle ${cached ? "hit" : "miss"} ${Date.now() - startedAt}ms sf=${channel.sessionFile}`);
      // UI requests live outside the cached session bundle. Re-attach them so a
      // renderer reload can restore a confirmation that is still pending in RPC.
      return {
        ...bundle,
        agentKernel: { ...channel.kernelConfig },
        pendingUi: [...channel.pendingUi.values()],
        backgroundTasks: channel.backgroundTasks || [],
      };
    });
  }
  
  function findProjectChannel(cwd) {
    const lastFile = lastByProject.get(cwd);
    let channel = lastFile ? pool.get(lastFile) : null;
    if (channel && (channel.dead || channel.kernelRevision !== kernelRevision || channel.proxyStale)) channel = null;
    for (const candidate of pool.values()) {
      if (candidate.cwd !== cwd || candidate.dead || candidate.kernelRevision !== kernelRevision || candidate.proxyStale) continue;
      if (channel && !channel.spare && candidate.spare) continue;
      if (channel && channel.spare && !candidate.spare) {
        channel = candidate;
        continue;
      }
      if (!channel || candidate.lastActive > channel.lastActive) channel = candidate;
    }
    return channel;
  }

  function findIdleProjectChannel(cwd) {
    let channel = null;
    for (const candidate of pool.values()) {
      if (candidate.cwd !== cwd || candidate.dead || candidate.kernelRevision !== kernelRevision || candidate.proxyStale || !candidate.client.running || !isChannelIdle(candidate)) continue;
      if (!channel || candidate.lastActive > channel.lastActive) channel = candidate;
    }
    return channel;
  }
  
  /** 同一项目的 hover 预备与正式切换共享冷启动，避免重复起两个大进程。 */
  function getOrStartProjectChannel(cwd, { prewarm = false } = {}) {
    const existing = findProjectChannel(cwd);
    if (existing) return Promise.resolve(existing);
    const inflight = projectStartInflight.get(cwd);
    if (inflight) {
      if (!prewarm) inflight.claimed = true;
      return inflight.promise;
    }
    // Hover prewarm is speculative; keep the last slot available for an explicit navigation.
    if (prewarm && !ensureChannelCapacity({ prewarm: true, reserveSlots: 1 })) return Promise.resolve(null);
    const launch = { claimed: !prewarm, promise: null };
    launch.promise = spawnChannel(cwd, { prewarm }).finally(() => {
      if (projectStartInflight.get(cwd) === launch) projectStartInflight.delete(cwd);
    });
    projectStartInflight.set(cwd, launch);
    return launch.promise;
  }

  function rekeyChannel(channel, sessionFile) {
    const previousFile = channel.sessionFile;
    const wasActive = activeKey === previousFile;
    if (previousFile && pool.get(previousFile) === channel) pool.delete(previousFile);
    // The old entry belongs to the detached session and remains available if it is revisited.
    channel.sessionFile = sessionFile;
    if (workspaceCheckpoints) workspaceCheckpoints.rekeySession(previousFile, sessionFile);
    const settings = sessionSettings.get(sessionFile);
    channel.settings = settings ? cloneSessionSettings(settings) : null;
    channel.settingsSyncToken = (channel.settingsSyncToken || 0) + 1;
    rememberChannelSessionKernel(channel);
    pool.set(sessionFile, channel);
    if (wasActive) activeKey = sessionFile;
    channel.bundleCache.invalidate();
    resetAutoContinue(channel);
  }

  async function activateSessionChannel(channel, requestSeq, message, syncedSettings = null) {
    const settings = syncedSettings || await runChannelOperation(
      channel,
      () => syncSessionSettings(channel, { clearOnFailure: true })
    );
    if (!settings.ok) {
      const error = new Error("会话状态同步失败");
      error.code = "PI_SESSION_STATE_SYNC_FAILED";
      throw error;
    }
    assertCurrentNavigation(requestSeq, message);
    setActive(channel);
    reapPool();
    const bundle = await channelBundle(channel, { stateResponse: settings.stateResponse });
    assertCurrentNavigation(requestSeq, message);
    return bundle;
  }

  function switchChannelSession(channel, file, command, requestSeq) {
    return runChannelOperation(channel, async () => {
      if (requestSeq != null) assertCurrentNavigation(requestSeq, "会话切换请求已过期");
      let response;
      try {
        response = await channel.client.sendCommand(command);
      } catch (error) {
        stopUnusableChannel(channel);
        throw error;
      }
      if (!response.success || (response.data && response.data.cancelled)) return { response, syncedSettings: null };
      const syncedSettings = await syncSessionSettings(channel, {
        clearOnFailure: true,
        expectedSessionFile: file,
      });
      if (!syncedSettings.ok) {
        stopUnusableChannel(channel);
        return { response, syncedSettings };
      }
      // 切到空会话（文件未落盘，无消息）：模型选择不在会话文件里，补回最后一次选择。
      // 补回后重新同步一次，让调用方拿到含恢复模型的 stateResponse。
      try {
        if (await applyRememberedModelIfEmpty(channel)) {
          const resynced = await syncSessionSettings(channel, {
            clearOnFailure: true,
            expectedSessionFile: file,
          });
          if (resynced.ok) return { response, syncedSettings: resynced };
          stopUnusableChannel(channel);
          return { response, syncedSettings: resynced };
        }
      } catch (error) {
        if (error && error.stale) throw error;
        smokeLog(`remembered model apply failed: ${error && error.message ? error.message : error}`);
      }
      return { response, syncedSettings };
    });
  }

  function requireSyncedSettings(result, message) {
    if (result && result.ok) return result;
    const error = new Error(message);
    error.code = "PI_SESSION_STATE_SYNC_FAILED";
    throw error;
  }

  async function restoreNewSessionSettings(channel, previousSettings, requestSeq) {
    // 如果当前频道是空会话（无消息），应用 remembered model。
    try {
      await applyRememberedModelIfEmpty(channel);
    } catch (error) {
      smokeLog(`remembered model apply failed: ${error && error.message ? error.message : error}`);
    }
    requireSyncedSettings(
      await syncSessionSettings(channel, { clearOnFailure: true, expectedSessionFile: null }),
      "新会话状态读取失败"
    );
    await restoreChannelSettings(channel, previousSettings, { requestSeq, sessionFile: channel.sessionFile });
    return requireSyncedSettings(
      await syncSessionSettings(channel, { clearOnFailure: true }),
      "新会话设置同步失败"
    );
  }

  function stopUnusableChannel(channel) {
    if (!channel || channel.identityInvalid) return;
    channel.identityInvalid = true;
    if (pool.get(channel.sessionFile) === channel) pool.delete(channel.sessionFile);
    channel.client.stop();
  }

  async function prepareReusedNewSession(channel, previousSettings, requestSeq) {
    try {
      return await runChannelOperation(channel, async () => {
        assertCurrentNavigation(requestSeq, "新建会话请求已过期");
        const originalSettings = cloneSessionSettings(sessionSettings.get(channel.sessionFile));
        channel.settings = null;
        channel.settingsSyncToken = (channel.settingsSyncToken || 0) + 1;
        const response = await channel.client.sendCommand({ type: "new_session" });
        if (!response.success || (response.data && response.data.cancelled)) {
          replaceSessionSettings(channel, originalSettings);
          return { response, syncedSettings: null };
        }
        const syncedSettings = await restoreNewSessionSettings(channel, previousSettings, requestSeq);
        return { response, syncedSettings };
      });
    } catch (error) {
      if (!error || !error.stale) stopUnusableChannel(channel);
      throw error;
    }
  }

  // ---------------------------------------------------------------------------
  // 远程（手机）无头挂载：手机可以打开任意会话，而桌面正在显示的会话不受影响。
  // 全程不调用 setActive，activeKey / currentCwd / 渲染进程视图都保持原样。
  // ---------------------------------------------------------------------------

  /** 池中每个频道对远程索引可见的运行状态。 */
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
        active: channel.sessionFile === activeKey,
      });
    }
    return states;
  }

  /** 每个会话当前挂起的扩展 UI 请求，供远程索引判定「待确认」。 */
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

  /** 为远程会话准备后台频道：已在池中直接复用，否则新起一个并切到该会话。 */
  async function mountSessionHeadless(sessionFile) {
    if (typeof sessionFile !== "string" || !sessionFile) throw new TypeError("会话文件无效");
    const pooled = pool.get(sessionFile);
    if (pooled && !pooled.dead && pooled.client.running) {
      pooled.lastActive = now();
      return channelBundle(pooled);
    }
    const external = externalSession(sessionFile);
    if (agentRuntime) agentRuntime.assertSessionEnvironment(external);
    const sessionCwd = kernelForVirtualSession(sessionFile)
      ? (external && external.cwd) || null
      : await readSessionCwd(sessionFile);
    const targetCwd = sessionCwd || runtimeState.currentCwd;
    if (!targetCwd) throw new Error("找不到该会话所属的项目目录");
    // 只复用「非活动」的空闲频道，绝不动桌面正在用的那一个。
    const reusable = [...pool.values()].find((candidate) => candidate
      && candidate.cwd === targetCwd
      && candidate.sessionFile !== activeKey
      && !candidate.dead
      && candidate.client.running
      && isChannelIdle(candidate));
    const channel = reusable || await spawnChannel(targetCwd, { sessionFile });
    if (!channel) throw new Error("远程会话无法启动频道（已达并发上限）");
    channel.spare = false;
    channel.lastActive = now();
    if (channel.sessionFile === sessionFile) return channelBundle(channel);
    const switched = await switchChannelSession(channel, sessionFile, sessionSwitchCommand(sessionFile, external), null);
    const response = switched && switched.response;
    if (!response || !response.success || (response.data && response.data.cancelled)) {
      throw new Error((response && response.error) || "远程会话挂载失败");
    }
    if (!switched.syncedSettings || !switched.syncedSettings.ok) throw new Error("远程会话状态同步失败");
    channel.lastActive = now();
    return channelBundle(channel, { stateResponse: switched.syncedSettings.stateResponse });
  }

  function sendToSession(sessionFile, command) {
    return sendCommand({ ...command, __sessionFile: sessionFile });
  }

  async function branchPage(file, cursor = 0) {
    const channel = pool.get(file);
    if (!channel || channel.kernel !== "pi") throw new Error("当前会话不支持 Pi 分支浏览");
    if (!Number.isSafeInteger(cursor) || cursor < 0) throw new Error("分支分页游标无效");
    return runChannelOperation(channel, async () => {
      assertChannelSession(channel, file);
      const token = `page-${++channelSeq}`;
      const result = await channel.client.sendCommand({ type: "prompt", message: `/desktop-branches ${token} ${cursor}` }, { timeoutMs: 30000 });
      if (!result.success || channel.branchPage?.token !== token) throw new Error(result.error || "Pi 分支命令未返回分页数据，请重新连接会话");
      return channel.branchPage;
    });
  }

  async function navigateBranch(file, entryId) {
    const channel = pool.get(file);
    if (!channel || channel.kernel !== "pi" || !isChannelIdle(channel)) throw new Error("请先结束当前 Pi 会话的任务");
    if (typeof entryId !== "string" || !/^[A-Za-z0-9_-]+$/.test(entryId)) throw new Error("分支 ID 无效");
    await runChannelOperation(channel, async () => {
      assertChannelSession(channel, file);
      const response = await channel.client.sendCommand({ type: "prompt", message: `/desktop-branch ${entryId}` }, { timeoutMs: 30000 });
      if (!response.success) throw new Error(response.error);
      historyStore.invalidate(file); channel.bundleCache.invalidate();
    });
    return channelBundle(channel);
  }

  async function sendCommand(command) {
    const targetFile = commandSessionFile(command);
    if (targetFile && (!pool.get(targetFile) || pool.get(targetFile).dead || !pool.get(targetFile).client.running)) {
      let mounting = headlessMounts.get(targetFile);
      if (!mounting) {
        mounting = mountSessionHeadless(targetFile);
        headlessMounts.set(targetFile, mounting);
        mounting.finally(() => { if (headlessMounts.get(targetFile) === mounting) headlessMounts.delete(targetFile); }).catch(() => {});
      }
      try { await mounting; }
      catch (error) { return { type: "response", success: false, error: String(error && error.message || error) }; }
    }
    return sendChannelCommand(targetFile ? pool.get(targetFile) : activeChannel(), command);
  }
  
  /** 鼠标移入项目时后台准备频道和首屏；不改变当前活动项目。 */
  async function prepareProject(cwd) {
    if (typeof cwd !== "string" || !cwd) throw new TypeError("项目路径无效");
    const previous = projectPrewarmRequests.get(cwd);
    if (previous) previous.cancelled = true;
    const request = { cancelled: false, claimed: false };
    projectPrewarmRequests.set(cwd, request);
    try {
      const channel = await getOrStartProjectChannel(cwd, { prewarm: true });
      if (!channel) return { ready: false, skipped: "capacity" };
      const releaseCancelled = () => {
        if (!request.cancelled || request.claimed || projectPrewarmRequests.get(cwd) !== request) return false;
        return disposeChannel(channel, "cancelled prewarm");
      };
      if (releaseCancelled()) return { ready: false, cancelled: true };
      channel.lastActive = now();
      await channelBundle(channel);
      if (releaseCancelled()) return { ready: false, cancelled: true };
      reapPool();
      return { ready: true, sessionFile: channel.sessionFile };
    } finally {
      if (projectPrewarmRequests.get(cwd) === request) projectPrewarmRequests.delete(cwd);
    }
  }

  function cancelPrepareProject(cwd) {
    const request = projectPrewarmRequests.get(cwd);
    if (!request) return { cancelled: false };
    request.cancelled = true;
    return { cancelled: true };
  }
  
  /** 启动/切换项目：优先重挂该项目最近的频道；没有可复用频道时才启动进程。 */
  async function connectProject(cwd, forkFrom = null) {
    if (forkFrom) {
      const source = activeChannel();
      if (!source || source.sessionFile !== forkFrom || source.kernel !== "pi") {
        throw new Error("当前会话已切换，或该内核不支持跨项目延续");
      }
      if (isChannelBusy(source)) throw new Error("当前会话正在运行，请等待完成后切换项目");
      if (!forkFrom.endsWith(".jsonl") || !fs.existsSync(forkFrom)) {
        throw new Error("当前会话尚未保存，无法延续到其他项目");
      }
      const requestSeq = ++navigationSeq;
      const channel = await spawnChannel(cwd, { forkFrom });
      try {
        assertCurrentNavigation(requestSeq, "项目切换请求已过期");
        const bundle = await activateSessionChannel(channel, requestSeq, "项目切换请求已过期");
        rememberCwd(cwd);
        return bundle;
      } catch (error) {
        if (pool.get(channel.sessionFile) === channel && activeKey !== channel.sessionFile) {
          pool.delete(channel.sessionFile);
          channel.client.stop();
        }
        throw error;
      }
    }
    const requestSeq = ++navigationSeq;
    runtimeState.currentCwd = cwd;
    rememberCwd(cwd);
    const prewarm = projectPrewarmRequests.get(cwd);
    if (prewarm) prewarm.claimed = true;
  
    const channel = await getOrStartProjectChannel(cwd);
    try {
      assertCurrentNavigation(requestSeq, "项目切换请求已过期");
    } catch (error) {
      reapPool();
      throw error;
    }
  
    return activateSessionChannel(channel, requestSeq, "项目切换请求已过期");
  }
  
  /** 切换到指定会话文件：
   *  1) 进程池里已有 → 直接重挂（不打断后台运行）
   *  2) 目标项目有空闲频道 → 在原进程内 switch_session（与 CLI /resume 同路径，省去冷启动）
   *  3) 否则优先接管运行期间准备的备用频道，再按需启动新进程 */
  async function switchToSession(file) {
    const kernel = kernelForVirtualSession(file);
    const external = kernel ? externalSession(file) : null;
    if (agentRuntime) agentRuntime.assertSessionEnvironment(external);
    const sessionKernel = (typeof getSessionKernel === "function" ? getSessionKernel(file) : null)
      || (external && external.kernel);
    if (sessionKernel && sessionKernel !== activeKernel.id) {
      const configured = typeof getKernelConfig === "function" ? getKernelConfig(sessionKernel)
        : typeof getAgentKernel === "function" ? kernelConfig(getAgentKernel()) : activeKernel;
      const switched = await setKernel(sessionKernel === "pi"
        ? { id: "pi", path: configured.id === "pi" ? configured.path : "" }
        : {
            id: sessionKernel,
            path: configured.id === sessionKernel ? configured.path : "",
            permissionMode: configured.id === sessionKernel ? configured.permissionMode : "workspace",
          });
      if (switched.cancelled) throw new Error("已取消切换内核");
    }
    const requestSeq = ++navigationSeq;
    const pooled = pool.get(file);
    if (pooled && !pooled.dead) {
      return activateSessionChannel(pooled, requestSeq, "会话切换请求已过期");
    }
  
    // 用会话自己的 cwd 起进程（跨项目重挂时工具才能在正确目录执行）
    const sessionCwd = kernel
      ? (external && external.cwd) || pool.get(file)?.cwd || null
      : await readSessionCwd(file);
    assertCurrentNavigation(requestSeq, "会话切换请求已过期");
    const targetCwd = sessionCwd || runtimeState.currentCwd;
  
    // 热路径：复用目标项目的任意空闲频道，跨项目返回时也不重复冷启动。
    const reusable = findIdleProjectChannel(targetCwd);
    if (reusable) {
      reusable.spare = false;
      const switched = await switchChannelSession(
        reusable,
        file,
        sessionSwitchCommand(file, external),
        requestSeq
      );
      const res = switched.response;
      if (res.success && !(res.data && res.data.cancelled)) {
        return activateSessionChannel(
          reusable,
          requestSeq,
          "会话切换请求已过期",
          switched.syncedSettings
        );
      }
      if (res.data && res.data.cancelled) {
        const err = new Error("切换被取消");
        err.cancelled = true;
        throw err;
      }
      // 失败则回退到独立进程路径（当前频道保持原会话不动）
      smokeLog(`in-place switch_session failed: ${res.error || "unknown"}`);
    }
  
    const channel = (await takeSpare(targetCwd)) || (await spawnChannel(targetCwd, { sessionFile: file }));
    assertCurrentNavigation(requestSeq, "会话切换请求已过期");
    const alreadyResumed = kernel !== null && channel.kernel === kernel && channel.sessionFile === file;
    const switched = alreadyResumed
      ? {
          response: { success: true, data: { sessionFile: file } },
          syncedSettings: await runChannelOperation(
            channel,
            () => syncSessionSettings(channel, { clearOnFailure: true })
          ),
        }
      : await switchChannelSession(
          channel,
          file,
          sessionSwitchCommand(file, external),
          requestSeq
        );
    const res = switched.response;
    if (!res.success) {
      pool.delete(channel.sessionFile);
      channel.client.stop();
      throw new Error(res.error || "switch_session 失败");
    }
    if (res.data && res.data.cancelled) {
      pool.delete(channel.sessionFile);
      channel.client.stop();
      const err = new Error("切换被取消");
      err.cancelled = true;
      throw err;
    }
    return activateSessionChannel(channel, requestSeq, "会话切换请求已过期", switched.syncedSettings);
  }
  
  /** 新建会话：当前会话空闲则复用其进程，否则另起进程（不中断运行中的会话） */
  async function newSession() {
    const requestSeq = ++navigationSeq;
    const targetCwd = runtimeState.currentCwd;
    const active = activeChannel();
    const previousSettings = active && active.cwd === targetCwd
      ? await runChannelOperation(active, () => readChannelSettings(active))
      : null;
    assertCurrentNavigation(requestSeq, "新建会话请求已过期");
    const channel = isChannelIdle(active) && active.cwd === targetCwd ? active : findIdleProjectChannel(targetCwd);
    if (channel) {
      channel.spare = false;
      const prepared = await prepareReusedNewSession(channel, previousSettings, requestSeq);
      if (!prepared.response.success) throw new Error(prepared.response.error || "new_session 失败");
      if (prepared.response.data && prepared.response.data.cancelled) return { cancelled: true };
      return {
        bundle: await activateSessionChannel(
          channel,
          requestSeq,
          "新建会话请求已过期",
          prepared.syncedSettings
        ),
      };
    }
    const fresh = (await takeSpare(targetCwd)) || (await spawnChannel(targetCwd));
    let syncedSettings;
    try {
      syncedSettings = await runChannelOperation(
        fresh,
        () => restoreNewSessionSettings(fresh, previousSettings, requestSeq)
      );
    } catch (error) {
      if (!error || !error.stale) stopUnusableChannel(fresh);
      throw error;
    }
    return {
      bundle: await activateSessionChannel(fresh, requestSeq, "新建会话请求已过期", syncedSettings),
    };
  }

  /** Resolve a just-rendered live user message that has not yet been reloaded from disk. */
  async function resolveForkEntryId(channel, selector) {
    if (selector && typeof selector.entryId === "string" && selector.entryId) return selector.entryId;
    const rawText = selector && typeof selector.rawText === "string" ? selector.rawText : "";
    const response = await channel.client.sendCommand({ type: "get_fork_messages" }, { timeoutMs: 30000 });
    if (!response.success) throw new Error(response.error || "读取可编辑消息失败");
    const messages = response.data && Array.isArray(response.data.messages) ? response.data.messages : [];
    const matches = messages.filter((message) => message && message.text === rawText && message.entryId);
    if (!matches.length) throw new Error("该消息已不在当前会话分支中，请刷新后重试");
    return matches[matches.length - 1].entryId;
  }

  function forkChannel(channel, sourceFile, selector, requestSeq) {
    return runChannelOperation(channel, async () => {
      assertCurrentNavigation(requestSeq, "消息分支请求已过期");
      assertChannelSession(channel, sourceFile, "会话已切换，消息操作已失效");
      const entryId = await resolveForkEntryId(channel, selector || {});
      assertCurrentNavigation(requestSeq, "消息分支请求已过期");
      assertChannelSession(channel, sourceFile, "会话已切换，消息操作已失效");
      let response;
      try {
        response = await channel.client.sendCommand({ type: "fork", entryId }, { timeoutMs: 120000 });
      } catch (error) {
        stopUnusableChannel(channel);
        throw error;
      }
      if (!response.success) throw new Error(response.error || "创建消息分支失败");
      if (response.data && response.data.cancelled) {
        const error = new Error("消息操作被扩展取消");
        error.cancelled = true;
        throw error;
      }
      const settings = requireSyncedSettings(
        await syncSessionSettings(channel, { clearOnFailure: true, expectedSessionFile: null }),
        "消息分支状态读取失败"
      );
      if (!settings.sessionFile || settings.sessionFile === sourceFile) {
        const error = new Error("pi 未返回新的分支会话文件");
        error.code = "PI_SESSION_STATE_SYNC_FAILED";
        throw error;
      }
      return { response, settings, targetFile: settings.sessionFile };
    });
  }

  /** Fork before a user message and re-key the active pooled channel to the new session file. */
  async function forkFromUserMessage(selector) {
    const requestSeq = ++navigationSeq;
    const channel = activeChannel();
    if (!channel || channel.dead || !channel.client.running) throw new Error("pi 进程未运行");
    if (!isChannelIdle(channel)) throw new Error("当前会话仍在运行，请先停止后再编辑或撤回消息");

    const sourceFile = channel.sessionFile;
    // fork 会把历史截断到被编辑消息的 parent：首条消息前 fork 时 path 为空，
    // pi 按无历史会话重建 runtime，模型回落到默认供应商（如 routercode）。先记住源会话设置，fork 后补回。
    const sourceSettings = cloneSessionSettings(channel.settings)
      || cloneSessionSettings(sessionSettings.get(sourceFile));
    const sourceModel = sourceSettings && sourceSettings.model && sourceSettings.model.id
      ? { ...sourceSettings.model }
      : null;
    const sourceThinking = sourceSettings && typeof sourceSettings.thinkingLevel === "string"
      ? sourceSettings.thinkingLevel
      : null;
    let forked;
    try {
      forked = await forkChannel(channel, sourceFile, selector, requestSeq);
    } catch (error) {
      if (error && error.code === "PI_SESSION_STATE_SYNC_FAILED") stopUnusableChannel(channel);
      throw error;
    }
    channel.extrasPromise = null;
    const bundle = await activateSessionChannel(
      channel,
      requestSeq,
      "消息分支请求已过期",
      forked.settings
    );
    // 编辑重发应当沿用原供应商/模型，而不是静默切到默认供应商。
    try {
      const cur = bundle && bundle.state && bundle.state.model;
      if (sourceModel && sourceModel.provider && sourceModel.id
        && (!cur || cur.provider !== sourceModel.provider || cur.id !== sourceModel.id)) {
        const restored = await runChannelOperation(channel, () =>
          channel.client.sendCommand({
            type: "set_model",
            provider: sourceModel.provider,
            modelId: sourceModel.id,
          }, { timeoutMs: 30000 }));
        if (restored && restored.success) {
          const applied = restored.data || sourceModel;
          rememberChannelSettings(channel, { model: applied });
          if (typeof rememberLastSelectedModel === "function") {
            try { rememberLastSelectedModel(applied.provider, applied.id, channel.kernel); } catch { /* 持久化失败不阻断 */ }
          }
          if (bundle && bundle.state) bundle.state.model = applied;
          channel.bundleCache.invalidate();
        } else {
          smokeLog(`fork model restore failed: ${(restored && restored.error) || "unknown error"}`);
        }
      }
      if (sourceThinking && bundle && bundle.state && bundle.state.thinkingLevel !== sourceThinking) {
        const r = await runChannelOperation(channel, () =>
          channel.client.sendCommand({ type: "set_thinking_level", level: sourceThinking }, { timeoutMs: 30000 }));
        if (r && r.success) {
          rememberChannelSettings(channel, { thinkingLevel: sourceThinking });
          bundle.state.thinkingLevel = sourceThinking;
          channel.bundleCache.invalidate();
        }
      }
    } catch (error) {
      smokeLog(`fork settings restore failed: ${error && error.message ? error.message : error}`);
    }
    return {
      sourceFile,
      targetFile: forked.targetFile,
      text: forked.response.data && typeof forked.response.data.text === "string" ? forked.response.data.text : "",
      bundle,
    };
  }

  return {
    activeChannel,
    clearPromptPending,
    clearPendingUi,
    markPromptPending,
    resetAutoContinue,
    pushPoolStatus,
    poolStatus,
    releaseCwd,
    runningSessions,
    resumeInterruptedSessions,
    reapPool,
    stopStartingChannels,
    killAllChannels,
    restartForProxy,
    allChannelsIdle,
    setMaintenanceActive: (enabled) => { maintenanceActive = enabled === true; },
    prepareProject,
    cancelPrepareProject,
    connectProject,
    sendToSession,
    branchPage,
    navigateBranch,
    sendCommand,
    switchToSession,
    newSession,
    forkFromUserMessage,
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
    mountSessionHeadless,
    getSessionBundle,
    getSessionPendingUi,
    channelStates,
    pendingUiByFile,
    getCurrentCwd: () => runtimeState.currentCwd,
    // 当前真正在说话的适配器内核：从列表点开外部内核会话时会隐含切内核，
    // 它可能和已配置的 agentKernel 暂时不一致。
    getActiveKernel: () => ({ ...activeKernel }),
    forgetExternalSession: (file) => typeof forgetExternalSession === "function" ? forgetExternalSession(file) : false,
    setKernel,
    switchKernel,
    setCodexFastMode,
    setPermissionMode,
  };
}

module.exports = { createChannelManager };
