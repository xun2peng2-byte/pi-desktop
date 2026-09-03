"use strict";

const { kernelConfig, resolveKernelExecutable } = require("./agent-kernels");

function createChannelManager(deps) {
  const {
    fs,
    os,
    resolvePiCli,
    PiRpcClient,
    createAgentAdapter,
    getAgentKernel,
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
    getLastSelectedModel,
    rememberLastSelectedModel,
    rememberCwd,
    rememberSessionKernel,
    rememberCodexSession,
    forgetCodexSession,
    getCodexSession,
    getSessionKernel,
    detectPrematureEnd,
    continuePrompt,
    restartContinuePrompt,
    canScheduleRecovery,
    autoContinueMax,
    sendToRenderer,
    getRpcEnvironment,
    smokeLog,
    onChannelEvent,
    dev,
    historyCacheDir,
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
  /** 每个项目最近使用的频道（切回项目时直接重挂，秒开） */
  const lastByProject = new Map();
  let activeKey = null;
  const runtimeState = { currentCwd: null };
  let kernelRevision = 0;
  let activeKernel = kernelConfig(typeof getAgentKernel === "function" ? getAgentKernel() : { id: "pi", path: "" });
  let activeKernelId = activeKernel.id;
  let channelSeq = 0;
  // Settings belong to a session, not to the process that currently hosts it.
  // A channel is only a live mirror of the entry keyed by sessionFile.
  const sessionSettings = new Map();
  // 所有会话导航共享一个世代；迟到的新建/切换结果不得覆盖用户最后选择的项目或会话。
  let navigationSeq = 0;
  const configuredMaxChannels = Number.parseInt(process.env.PI_DESKTOP_MAX_CHANNELS || "", 10);
  const MAX_POOL = Number.isSafeInteger(maxChannels)
    ? Math.max(2, Math.min(10, maxChannels))
    : Number.isSafeInteger(configuredMaxChannels)
      ? Math.max(2, Math.min(10, configuredMaxChannels))
      : 10;
  const configuredIdleChannels = Number.parseInt(process.env.PI_DESKTOP_MAX_IDLE_CHANNELS || "", 10);
  const MAX_IDLE_CHANNELS = Number.isSafeInteger(maxIdleChannels)
    ? Math.max(0, Math.min(MAX_POOL - 1, maxIdleChannels))
    : Number.isSafeInteger(configuredIdleChannels)
      ? Math.max(0, Math.min(MAX_POOL - 1, configuredIdleChannels))
      : 1;
  const configuredIdleTtlMs = Number.parseInt(process.env.PI_DESKTOP_IDLE_CHANNEL_TTL_MS || "", 10);
  const IDLE_CHANNEL_TTL_MS = Number.isFinite(idleChannelTtlMs)
    ? Math.max(1000, Math.min(60 * 60 * 1000, idleChannelTtlMs))
    : Number.isSafeInteger(configuredIdleTtlMs)
      ? Math.max(1000, Math.min(60 * 60 * 1000, configuredIdleTtlMs))
      : 2 * 60 * 1000;
  let idleReaperTimer = setIntervalFn(() => reapPool(), Math.min(60 * 1000, IDLE_CHANNEL_TTL_MS));
  if (idleReaperTimer && typeof idleReaperTimer.unref === "function") idleReaperTimer.unref();
  const historyStore = new SessionHistoryStore({ cacheDir: historyCacheDir });
  const usageStore = new UsageStore({
    getRoot: getSessionsRoot,
    getCodexRoot: getCodexUsageRoot,
    getSessionKernel: (file) => typeof getSessionKernel === "function" ? getSessionKernel(file) : null,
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

  function rememberChannelSessionKernel(channel) {
    if (!channel || !channel.sessionFile || channel.sessionFile.startsWith("ephemeral-")) return;
    if (channel.kernel === "codex") {
      const metadata = channel.client && typeof channel.client.getSessionMetadata === "function"
        ? channel.client.getSessionMetadata()
        : null;
      // Match Pi's lifecycle: creating an empty session is only an in-memory
      // operation. Persist it after the first user turn or an explicit rename.
      if (!metadata || (!metadata.hasMessages && !metadata.named)) return;
      if (typeof rememberSessionKernel === "function") rememberSessionKernel(channel.sessionFile, channel.kernel);
      if (typeof rememberCodexSession === "function") rememberCodexSession(metadata);
      return;
    }
    if (typeof rememberSessionKernel === "function") rememberSessionKernel(channel.sessionFile, channel.kernel);
  }

  function sessionSwitchCommand(file, metadata) {
    const command = { type: "switch_session", sessionPath: file };
    if (!metadata || metadata.kernel !== "codex") return command;
    if (metadata.model && typeof metadata.model.id === "string") command.model = metadata.model;
    if (typeof metadata.thinkingLevel === "string" && metadata.thinkingLevel) command.thinkingLevel = metadata.thinkingLevel;
    if (typeof metadata.name === "string" && metadata.name.trim()) command.named = true;
    return command;
  }

  function cloneSessionSettings(settings) {
    if (!settings || typeof settings !== "object") return null;
    const next = {};
    if (settings.model && typeof settings.model === "object" && typeof settings.model.id === "string" && settings.model.id) {
      next.model = { ...settings.model };
    }
    if (typeof settings.thinkingLevel === "string" && settings.thinkingLevel) next.thinkingLevel = settings.thinkingLevel;
    // 会话是否有消息决定模型选择是否已落盘：空会话的 set_model 只在内存里，
    // 频道重启后需要用「最后一次选择」补回（见 applyRememberedModelIfEmpty）。
    if (typeof settings.messageCount === "number") next.messageCount = settings.messageCount;
    return Object.keys(next).length ? next : null;
  }

  function replaceSessionSettings(channel, data) {
    const settings = cloneSessionSettings(data);
    if (channel && channel.sessionFile) {
      if (settings) sessionSettings.set(channel.sessionFile, settings);
      else sessionSettings.delete(channel.sessionFile);
    }
    if (channel) channel.settings = settings ? cloneSessionSettings(settings) : null;
    return settings;
  }

  function rememberChannelSettings(channel, data) {
    if (!channel || !data || typeof data !== "object") return;
    const next = cloneSessionSettings(sessionSettings.get(channel.sessionFile)) || {};
    if (data.model && typeof data.model === "object" && typeof data.model.id === "string" && data.model.id) {
      next.model = { ...data.model };
    }
    if (typeof data.thinkingLevel === "string" && data.thinkingLevel) next.thinkingLevel = data.thinkingLevel;
    replaceSessionSettings(channel, next);
  }

  function clearChannelSettings(channel, sessionFile = channel && channel.sessionFile) {
    if (sessionFile) sessionSettings.delete(sessionFile);
    if (channel && (!sessionFile || channel.sessionFile === sessionFile)) channel.settings = null;
  }

  async function syncSessionSettings(
    channel,
    { clearOnFailure = true, invalidateBundle = true, expectedSessionFile = channel && channel.sessionFile } = {}
  ) {
    if (!channel) return { ok: false, settings: null, stateResponse: null, sessionFile: null };
    const token = (channel.settingsSyncToken || 0) + 1;
    channel.settingsSyncToken = token;
    try {
      const response = await channel.client.sendCommand({ type: "get_state" }, { timeoutMs: 30000 });
      if (token !== channel.settingsSyncToken) {
        return { ok: false, settings: null, stateResponse: null, stale: true, sessionFile: channel.sessionFile };
      }
      if (!response || !response.success || !response.data || typeof response.data !== "object") {
        if (clearOnFailure && expectedSessionFile) clearChannelSettings(channel, expectedSessionFile);
        return { ok: false, settings: null, stateResponse: response || null, sessionFile: channel.sessionFile };
      }
      const reportedFile = typeof response.data.sessionFile === "string" && response.data.sessionFile
        ? response.data.sessionFile
        : null;
      if (!reportedFile) {
        if (clearOnFailure && expectedSessionFile) clearChannelSettings(channel, expectedSessionFile);
        return { ok: false, settings: null, stateResponse: response, sessionFile: channel.sessionFile };
      }
      if (expectedSessionFile && reportedFile !== expectedSessionFile) {
        if (clearOnFailure) clearChannelSettings(channel, expectedSessionFile);
        return {
          ok: false,
          settings: null,
          stale: true,
          stateResponse: response,
          sessionFile: channel.sessionFile,
        };
      }
      if (reportedFile !== channel.sessionFile) rekeyChannel(channel, reportedFile);
      const settings = replaceSessionSettings(channel, response.data);
      if (invalidateBundle) channel.bundleCache.invalidate();
      return { ok: true, settings, stateResponse: response, sessionFile: channel.sessionFile };
    } catch (error) {
      if (token === channel.settingsSyncToken && clearOnFailure && expectedSessionFile) {
        clearChannelSettings(channel, expectedSessionFile);
      }
      smokeLog(`session settings sync failed: ${error && error.message ? error.message : error}`);
      return {
        ok: false,
        settings: null,
        stateResponse: { success: false, error: (error && error.message) || "会话状态读取失败" },
        sessionFile: channel.sessionFile,
      };
    }
  }

  async function readChannelSettings(channel) {
    const cached = cloneSessionSettings(channel && sessionSettings.get(channel.sessionFile));
    const result = await syncSessionSettings(channel, { clearOnFailure: false });
    if (result.stale) {
      stopUnusableChannel(channel);
      const error = new Error("会话身份校验失败");
      error.code = "PI_SESSION_STATE_SYNC_FAILED";
      throw error;
    }
    return result.ok ? result.settings : cached;
  }

  async function restoreChannelSettings(channel, settings, { requestSeq, sessionFile } = {}) {
    if (!channel) return;
    const expectedFile = sessionFile || channel.sessionFile;
    const assertRestoreTarget = () => {
      if (requestSeq != null) assertCurrentNavigation(requestSeq, "新会话恢复请求已过期");
      if (channel.sessionFile === expectedFile) return;
      const error = new Error("新会话恢复目标已改变");
      error.stale = true;
      throw error;
    };
    // remembered（用户最后一次明确选择）优先于 previousSettings：
    // pi 冷启动的 get_state 返回的是默认模型（不是用户选择），如果把它当
    // previousSettings 传进来会覆盖掉 remembered。只有 remembered 不存在时
    // （用户从未选择过模型）才用 previousSettings 里的（通常也是默认）。
    const remembered = rememberedModelSelection(channel.kernel);
    const model = remembered || (settings && settings.model);
    if (model && typeof model.id === "string" && model.id) {
      try {
        assertRestoreTarget();
        const response = await channel.client.sendCommand({
          type: "set_model",
          ...(typeof model.provider === "string" && model.provider ? { provider: model.provider } : {}),
          modelId: model.id,
        });
        assertRestoreTarget();
        if (response && response.success) rememberChannelSettings(channel, { model: response.data || model });
        else smokeLog(`new_session model restore failed: ${(response && response.error) || "unknown error"}`);
      } catch (error) {
        if (error && error.stale) throw error;
        // 恢复失败（模型已不可用等）不阻断新建会话，落回 pi 默认模型。
        smokeLog(`new_session model restore failed: ${error && error.message ? error.message : error}`);
      }
    }
    if (settings && typeof settings.thinkingLevel === "string" && settings.thinkingLevel) {
      try {
        assertRestoreTarget();
        const response = await channel.client.sendCommand({ type: "set_thinking_level", level: settings.thinkingLevel });
        assertRestoreTarget();
        if (response && response.success) rememberChannelSettings(channel, { thinkingLevel: settings.thinkingLevel });
        else smokeLog(`new_session thinking restore failed: ${(response && response.error) || "unknown error"}`);
      } catch (error) {
        if (error && error.stale) throw error;
        smokeLog(`new_session thinking restore failed: ${error && error.message ? error.message : error}`);
      }
    }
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

  function rememberedModelSelection(kernel) {
    const remembered = typeof getLastSelectedModel === "function" ? getLastSelectedModel(kernel) : null;
    if (!remembered || typeof remembered !== "object") return null;
    const provider = typeof remembered.provider === "string" ? remembered.provider : "";
    const modelId = typeof remembered.modelId === "string" ? remembered.modelId : "";
    return provider && modelId ? { provider, id: modelId } : null;
  }

  function sameModelSelection(a, b) {
    return !!(a && b && a.provider === b.provider && a.id === b.id);
  }

  /** 把「最后一次选择」应用到空会话：已同款或会话已有消息时不动。 */
  async function applyRememberedModelIfEmpty(channel) {
    if (!channel || channel.dead || !channel.client.running) return false;
    const remembered = rememberedModelSelection(channel.kernel);
    if (!remembered) return false;
    const settings = channel.settings;
    // 已有消息的会话：模型选择已随会话文件落盘，resume 时 pi 自己会恢复。
    if (!settings || (typeof settings.messageCount === "number" && settings.messageCount > 0)) return false;
    if (sameModelSelection(settings.model, remembered)) return false;
    const response = await channel.client.sendCommand({
      type: "set_model",
      provider: remembered.provider,
      modelId: remembered.id,
    });
    if (!response || !response.success) {
      smokeLog(`remembered model apply failed: ${(response && response.error) || "unknown error"}`);
      return false;
    }
    rememberChannelSettings(channel, { model: response.data || remembered });
    channel.bundleCache.invalidate();
    return true;
  }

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

  async function executeChannelCommand(channel, wireCommand, targetFile) {
    if (targetFile && (!channel || channel.sessionFile !== targetFile)) {
      return { type: "response", success: false, stale: true, error: "会话已切换，请求已失效" };
    }
    if (!channel || channel.dead || channel.identityInvalid || !channel.client.running) {
      return { type: "response", success: false, error: "pi 进程未运行" };
    }
    const isPrompt = !!(wireCommand && wireCommand.type === "prompt");
    try {
      if (isPrompt) {
        resetAutoContinue(channel);
        markPromptPending(channel);
        pushPoolStatus();
      }
      const response = await channel.client.sendCommand(wireCommand);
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
      }
      if (isPrompt && (!response || response.success === false)) finishPrompt(channel);
      return response;
    } catch (error) {
      if (isPrompt) finishPrompt(channel);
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
    if (!channel || channel.kernelRevision !== kernelRevision) return;
    if (msg && msg.type === "message_start" && msg.message && msg.message.role === "user") {
      rememberChannelSessionKernel(channel);
    }
    if (msg && msg.type === "codex_ui_resolved" && msg.id) {
      clearPendingUi(channel, msg.id);
      sendToRenderer("pi:event", { __sf: channel.sessionFile, ...msg });
      forwardExternalEvent(channel, { ...msg });
      return;
    }
    // 增量只供流式 UI 使用；message_end/agent_settled 会使首屏缓存失效。
    if (!msg || msg.type !== "message_update") channel.bundleCache.invalidate();
    const isAssistantStart = msg && msg.type === "message_start" && msg.message && msg.message.role === "assistant";
    if (isAssistantStart) {
      usageStore.observeEvent(channel.sessionFile, { ...msg, cwd: channel.cwd, kernel: channel.kernel, thinkingLevel: channel.settings && channel.settings.thinkingLevel });
    } else if (msg && msg.type === "message_end" && msg.message && msg.message.usage) {
      usageStore.observeEvent(channel.sessionFile, { ...msg, cwd: channel.cwd, kernel: channel.kernel, thinkingLevel: channel.settings && channel.settings.thinkingLevel });
      sendToRenderer("pi:event", { type: "__usage_updated__", __sf: channel.sessionFile });
    } else if (msg && msg.type === "compaction_end" && msg.result && msg.result.usage) {
      usageStore.observeEvent(channel.sessionFile, { ...msg, cwd: channel.cwd, kernel: channel.kernel, thinkingLevel: channel.settings && channel.settings.thinkingLevel });
      sendToRenderer("pi:event", { type: "__usage_updated__", __sf: channel.sessionFile });
    } else if (msg && msg.type === "session_tree" && msg.summaryEntry && msg.summaryEntry.usage) {
      usageStore.observeEvent(channel.sessionFile, { ...msg, cwd: channel.cwd, kernel: channel.kernel, thinkingLevel: channel.settings && channel.settings.thinkingLevel });
      sendToRenderer("pi:event", { type: "__usage_updated__", __sf: channel.sessionFile });
    }
    let phaseChanged = false;
    if (msg && msg.type === "agent_start") {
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
      phaseChanged = setChannelPhase(channel, "tool") || phaseChanged;
    } else if (msg && msg.type === "tool_execution_end") {
      phaseChanged = setChannelPhase(channel, "thinking") || phaseChanged;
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
      clearPromptPending(channel);
      channel.lastActive = now();
      autoRetryPending = scheduleAutoContinue(channel);
      channel.streaming = autoRetryPending;
      phaseChanged = setChannelPhase(channel, autoRetryPending ? "retrying" : "idle") || phaseChanged;
      if (!autoRetryPending) channel.runStartedAt = null;
      releaseSpareIfRedundant(channel.cwd);
      if (!autoRetryPending) reapPool();
    }
    if (phaseChanged || (msg && ["agent_start", "agent_settled"].includes(msg.type))) pushPoolStatus();
    // 打上会话标记转发给渲染进程（渲染进程据此区分前台/后台事件）
    sendToRenderer("pi:event", {
      __sf: channel.sessionFile,
      ...msg,
      ...(msg && msg.type === "agent_end" && channel.pendingContinue ? { autoRetryPending: true } : {}),
      ...(autoRetryPending ? { autoRetryPending: true } : {}),
    });
    forwardExternalEvent(channel, {
      ...msg,
      ...(msg && msg.type === "agent_end" && channel.pendingContinue ? { autoRetryPending: true } : {}),
      ...(autoRetryPending ? { autoRetryPending: true } : {}),
    });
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
        phase: ch.runPhase || (ch.promptPending ? "starting" : "thinking"),
        startedAt: ch.runStartedAt || null,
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

  async function spawnChannel(cwd, { prewarm = false, sessionFile = null, sessionMetadata = null } = {}) {
    if (!ensureChannelCapacity({ prewarm })) return null;
    const spawnRevision = kernelRevision;
    // Keep the in-memory selection authoritative between IPC persistence and
    // the next renderer reconnect. This also makes a same-kernel path change
    // take effect immediately instead of reusing the old executable.
    const kernel = activeKernel || (typeof getAgentKernel === "function" ? getAgentKernel() : { id: "pi" });
    const cliPath = kernel.id === "pi" ? resolvePiCli() : null;
    let executable = null;
    if (kernel.id !== "pi") {
      executable = resolveKernelExecutable(kernel);
    }
    if (kernel.id === "pi" && !cliPath) {
      throw new Error(
        "找不到 pi CLI（dist/cli.js）。请先全局安装：npm i -g @earendil-works/pi-coding-agent"
      );
    }
    const client = typeof createAgentAdapter === "function"
      ? createAgentAdapter({
        kernel,
        PiRpcClient,
        executable,
        permissionMode: kernel.permissionMode,
        fastMode: kernel.id === "codex" && typeof getCodexFastMode === "function" && getCodexFastMode() === true,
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
    client.on("session_updated", () => rememberChannelSessionKernel(channel));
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
        client.start({ cwd, cliPath, env: typeof getRpcEnvironment === "function" ? getRpcEnvironment() : undefined });
      } else {
        await client.start({ cwd });
      }
      smokeLog(`rpc started cwd=${cwd}`);
  
      const initialCodexSession = kernel.id === "codex"
        && typeof sessionFile === "string"
        && sessionFile.startsWith("codex-")
        ? sessionFile
        : null;
      const stateRes = initialCodexSession
        ? await client.sendCommand(sessionSwitchCommand(initialCodexSession, sessionMetadata), { timeoutMs: 30000 })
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
      if (kernel.id === "pi" && !initialCodexSession) {
        try {
          await applyRememberedModelIfEmpty(channel);
        } catch (error) {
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
    const samePermission = next.id !== "codex" || next.permissionMode === current.permissionMode;
    if (next.id === current.id && next.path === current.path && samePermission) return { kernel: next.id };
    navigationSeq += 1;
    kernelRevision += 1;
    stopStartingChannels();
    projectStartInflight.clear();
    projectPrewarmRequests.clear();
    spareInflight.clear();
    for (const channel of pool.values()) {
      channel.client.stop();
    }
    pool.clear();
    lastByProject.clear();
    activeKey = null;
    activeKernel = next;
    activeKernelId = next.id;
    pushPoolStatus();
    return { kernel: next.id };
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

  function setActive(channel) {
    const previous = activeChannel();
    channel.spare = false;
    activeKey = channel.sessionFile;
    runtimeState.currentCwd = channel.cwd;
    channel.lastActive = now();
    lastByProject.set(channel.cwd, channel.sessionFile);
    if (previous && previous !== channel) releaseSpareIfRedundant(previous.cwd);
    releaseSpareIfRedundant(channel.cwd);
  }
  
  /** 回收过期或超出内存预算的空闲后台进程。 */
  function reapPool({ reserveSlots = 0, expiredOnly = false } = {}) {
    const idle = [...pool.values()].filter(
      (channel) => channel.sessionFile !== activeKey && isChannelIdle(channel)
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
      return historyStore.readInitialPage(file);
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
      return !ids || ids.has(String(model.id).trim().replace(/^models\//, ""));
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
    const configuredProviders = readModelsConfig().providers || {};
    const providerNames = {};
    const providerMeta = {};
    for (const [id, config] of Object.entries(configuredProviders)) {
      const name = config && typeof config.name === "string" ? config.name.trim() : "";
      const keyLabel = config && typeof config.keyLabel === "string" ? config.keyLabel.trim() : "";
      const family = config && typeof config.family === "string" ? config.family.trim() : "";
      if (name) providerNames[id] = name;
      providerMeta[id] = { family: family || id, keyLabel };
    }
    return {
      cwd: channel.cwd,
      kernel: channel.kernel,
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
      models: filterConfiguredModels(extras.models, configuredProviders),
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
        pendingUi: [...channel.pendingUi.values()],
      };
    });
  }
  
  function findProjectChannel(cwd) {
    const lastFile = lastByProject.get(cwd);
    let channel = lastFile ? pool.get(lastFile) : null;
    if (channel && channel.dead) channel = null;
    for (const candidate of pool.values()) {
      if (candidate.cwd !== cwd || candidate.dead) continue;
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
      if (candidate.cwd !== cwd || candidate.dead || !candidate.client.running || !isChannelIdle(candidate)) continue;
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

  function sendToSession(sessionFile, command) {
    const channel = pool.get(sessionFile);
    return sendChannelCommand(channel, command);
  }

  function sendCommand(command) {
    const targetFile = commandSessionFile(command);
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
  async function connectProject(cwd) {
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
    const codexSession = typeof getCodexSession === "function" ? getCodexSession(file) : null;
    const sessionKernel = (typeof getSessionKernel === "function" ? getSessionKernel(file) : null)
      || (codexSession && codexSession.kernel);
    if (sessionKernel && sessionKernel !== activeKernel.id) {
      const configured = typeof getAgentKernel === "function" ? kernelConfig(getAgentKernel()) : activeKernel;
      await setKernel(sessionKernel === "codex"
        ? {
            id: "codex",
            path: configured.id === "codex" ? configured.path : "",
            permissionMode: configured.id === "codex" ? configured.permissionMode : "workspace",
          }
        : { id: "pi", path: configured.id === "pi" ? configured.path : "" });
    }
    const requestSeq = ++navigationSeq;
    const pooled = pool.get(file);
    if (pooled && !pooled.dead) {
      return activateSessionChannel(pooled, requestSeq, "会话切换请求已过期");
    }
  
    // 用会话自己的 cwd 起进程（跨项目重挂时工具才能在正确目录执行）
    const sessionCwd = String(file || "").startsWith("codex-")
      ? (codexSession && codexSession.cwd) || pool.get(file)?.cwd || null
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
        sessionSwitchCommand(file, codexSession),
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
  
    const channel = (await takeSpare(targetCwd)) || (await spawnChannel(targetCwd, { sessionFile: file, sessionMetadata: codexSession }));
    assertCurrentNavigation(requestSeq, "会话切换请求已过期");
    const alreadyResumed = channel.kernel === "codex" && channel.sessionFile === file;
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
          sessionSwitchCommand(file, codexSession),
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
    runningSessions,
    resumeInterruptedSessions,
    reapPool,
    stopStartingChannels,
    killAllChannels,
    allChannelsIdle,
    prepareProject,
    cancelPrepareProject,
    connectProject,
    sendToSession,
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
    getCurrentCwd: () => runtimeState.currentCwd,
    forgetCodexSession: (file) => typeof forgetCodexSession === "function" ? forgetCodexSession(file) : false,
    setKernel,
    setCodexFastMode,
  };
}

module.exports = { createChannelManager };
