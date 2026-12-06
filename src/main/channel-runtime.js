"use strict";

const { errorText } = require("./error-text");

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

function createChannelRuntime(ctx) {
  const {
    pool,
    state,
    usageStore,
    isChannelBusy,
    isChannelIdle,
    rememberLastSelectedModel,
    rememberChannelSettings,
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
    getReapPool,
    getEnsureSpare,
    getReleaseSpareIfRedundant,
    getChannelBundle,
    getSpawnChannel,
    getSwitchChannelSession,
  } = ctx;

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
      getReapPool()();
    }, PROMPT_START_GRACE_MS);
  }

  function finishPrompt(channel) {
    clearPromptPending(channel);
    pushPoolStatus();
    getReapPool()();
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

  function forwardRemoteEvent(channel, event) {
    if (typeof onChannelEvent !== "function") return;
    try {
      const pending = onChannelEvent({ sessionFile: channel.sessionFile, cwd: channel.cwd, event });
      if (pending && typeof pending.catch === "function") {
        pending.catch((error) => smokeLog(`channel event forward failed: ${errorText(error)}`));
      }
    } catch (error) {
      smokeLog(`channel event forward failed: ${errorText(error)}`);
    }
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
    if (state.maintenanceActive) return { type: "response", success: false, error: "Pi 正在更新，请稍后重试" };
    if (wireCommand?.type === "compact" && (wasStreaming || channel.promptPending || channel.runPhase === "compacting")) {
      return { type: "response", success: false, error: "请等当前会话运行结束后再压缩" };
    }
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
            smokeLog(`workspace checkpoint start failed: ${errorText(error)}`);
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
        if (applied && applied.provider && applied.id) {
          rememberLastSelectedModel(applied.provider, applied.id);
        }
        rememberChannelSettings(channel, { model: applied });
      } else if (response && response.success && wireCommand && wireCommand.type === "set_thinking_level") {
        rememberChannelSettings(channel, { thinkingLevel: wireCommand.level });
      }
      if (response && response.success && wireCommand && wireCommand.type === "extension_ui_response") {
        clearPendingUi(channel, wireCommand.id);
        setChannelPhase(channel, channel.pendingUi.size ? "waiting" : channel.streaming ? "thinking" : "idle");
        pushPoolStatus();
        sendToRenderer("pi:event", { __sf: channel.sessionFile, type: "extension_ui_resolved", id: wireCommand.id });
        forwardRemoteEvent(channel, { type: "extension_ui_resolved", id: wireCommand.id });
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
        if (channel.workspaceTurn && workspaceCheckpoints) {
          await workspaceCheckpoints.cancelTurn(channel.workspaceTurn).catch(() => { /* ignore cleanup error */ });
        }
        channel.workspaceTurn = null;
      }
      return {
        type: "response",
        success: false,
        error: errorText(error),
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

  /** agent_settled 后如判定需要恢复，延时补发 prompt（延时内若有新 run 启动则取消）。 */
  function scheduleAutoContinue(channel) {
    const verdict = channel.pendingContinue;
    channel.pendingContinue = null;
    if (!verdict || channel.dead) return false;
    if (channel.autoContinueCount >= autoContinueMax) {
      smokeLog(`auto-continue give up after ${channel.autoContinueCount} attempts sf=${channel.sessionFile}`);
      return false;
    }
    const attempt = channel.autoContinueCount;
    channel.autoContinueCount += 1;
    smokeLog(`auto-continue scheduled (${verdict.reason}, attempt ${attempt + 1}) sf=${channel.sessionFile}`);
    const targetFile = channel.sessionFile;
    const fail = (err) => {
      smokeLog(`auto-continue prompt failed: ${errorText(err)}`);
      if (channel.dead) return;
      channel.streaming = false;
      pushPoolStatus();
      getReapPool()();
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

  function handleExtensionStatusMessage(channel, msg) {
    if (msg.statusKey === "pi-desktop:test-jobs") {
      try {
        const tasks = JSON.parse(msg.statusText || "[]");
        channel.backgroundTasks = Array.isArray(tasks) ? tasks.filter((task) => task && ["running", "cancelling"].includes(task.status)) : [];
      } catch { channel.backgroundTasks = []; }
      pushPoolStatus();
    }
    if (msg.statusKey === "pi-desktop:branch-page") {
      try { channel.branchPage = JSON.parse(msg.statusText); } catch { channel.branchPage = null; }
      return true;
    }
    if (msg.statusKey === "pi-desktop:integration") {
      try { channel.integration = JSON.parse(msg.statusText); channel.leafId = channel.integration.leafId; } catch { channel.integration = null; }
      channel.bundleCache.invalidate();
    }
    return false;
  }

  function observeUsageEvent(channel, msg) {
    const isAssistantStart = msg?.type === "message_start" && msg.message?.role === "assistant";
    const carriesUsage = (msg?.type === "message_end" && msg.message?.usage)
      || (msg?.type === "compaction_end" && msg.result?.usage)
      || (msg?.type === "session_tree" && msg.summaryEntry?.usage)
      || (msg?.type === "entry_appended" && msg.entry?.type === "usage");
    if (isAssistantStart || carriesUsage) {
      usageStore.observeEvent(channel.sessionFile, { ...msg, cwd: channel.cwd, thinkingLevel: channel.settings && channel.settings.thinkingLevel });
      if (carriesUsage) sendToRenderer("pi:event", { type: "__usage_updated__", __sf: channel.sessionFile });
    }
  }

  function updatePhaseForEvent(channel, msg) {
    if (!msg) return false;
    if (msg.type === "agent_start") {
      channel.activeToolCalls = new Set();
      channel.streaming = true;
      clearPromptPending(channel);
      channel.runStartedAt = channel.runStartedAt || now();
      getEnsureSpare()(channel.cwd);
      // 新 run 启动（用户输入/渲染进程队列/续跑自身）→ 取消未发射的续跑
      if (channel.autoContinueTimer) {
        clearTimeout(channel.autoContinueTimer);
        channel.autoContinueTimer = null;
        channel.pendingContinue = null;
      }
      return setChannelPhase(channel, "thinking");
    }
    if (msg.type === "message_start" && msg.message && msg.message.role === "assistant") {
      return setChannelPhase(channel, "responding");
    }
    if (msg.type === "tool_execution_start") {
      (channel.activeToolCalls ||= new Set()).add(msg.toolCallId);
      return setChannelPhase(channel, "tool");
    }
    if (msg.type === "tool_execution_end") {
      channel.activeToolCalls?.delete(msg.toolCallId);
      return setChannelPhase(channel, channel.activeToolCalls?.size ? "tool" : "thinking");
    }
    if (msg.type === "compaction_start") {
      // 压缩会杀死前缀缓存：异步估算损失带给渲染进程（scan 可能耗时，不阻塞转发）。
      usageStore
        .sessionCacheStats(channel.sessionFile)
        .then((stats) => {
          if (!channel.dead && stats && stats.requests > 0) {
            sendToRenderer("pi:event", { __sf: channel.sessionFile, type: "compaction_cache_stats", stats });
          }
        })
        .catch(() => { /* ignore non-critical cache stats failure */ });
      return setChannelPhase(channel, "compacting");
    }
    if (msg.type === "compaction_end" || msg.type === "auto_retry_end") {
      return setChannelPhase(channel, channel.streaming ? "thinking" : "idle");
    }
    if (msg.type === "auto_retry_start") return setChannelPhase(channel, "retrying");
    if (msg.type === "extension_ui_request" && ["select", "confirm", "input", "editor"].includes(msg.method)) {
      if (msg.id) channel.pendingUi.set(msg.id, msg);
      return setChannelPhase(channel, "waiting");
    }
    return false;
  }

  function forwardChannelEvent(channel, msg) {
    if (!channel || channel.dead) return;
    if (msg?.type === "extension_ui_request" && msg.method === "setStatus" && handleExtensionStatusMessage(channel, msg)) {
      return;
    }
    if (msg && msg.type === "message_start" && msg.message && msg.message.role === "user"
      && workspaceCheckpoints && channel.workspaceTurn && !recoveryPrompt(msg.message)) {
      workspaceCheckpoints.noteUserMessage(channel.workspaceTurn, msg.message);
    }
    // 增量只供流式 UI 使用；message_end/agent_settled 会使首屏缓存失效。
    if (!msg || msg.type !== "message_update") channel.bundleCache.invalidate();
    observeUsageEvent(channel, msg);
    let phaseChanged = updatePhaseForEvent(channel, msg);
    if (msg && msg.type === "agent_end") {
      phaseChanged = setChannelPhase(channel, msg.willRetry ? "retrying" : "finishing") || phaseChanged;
      if (msg.willRetry) {
        channel.pendingContinue = null; // pi 自己会重试，不插手
      } else {
        const verdict = detectPrematureEnd(msg.messages);
        const hasRecoveryBudget = canScheduleRecovery(verdict, channel.autoContinueCount, autoContinueMax);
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
          .catch((error) => smokeLog(`workspace checkpoint finish failed: ${errorText(error)}`));
      }
      getReleaseSpareIfRedundant()(channel.cwd);
      if (!autoRetryPending) {
        if (channel.proxyStale) setTimeout(() => getReapPool()(), 0); // 先把最终事件送到界面，再断开过期频道
        else getReapPool()();
      }
    }
    if (channel.pendingUi.size && phaseChanged) setChannelPhase(channel, "waiting");
    if (phaseChanged || (msg && ["agent_start", "agent_settled"].includes(msg.type))) pushPoolStatus();
    // 打上会话标记转发给渲染进程（渲染进程据此区分前台/后台事件）
    const retryFlag = autoRetryPending || (msg && msg.type === "agent_end" && channel.pendingContinue)
      ? { autoRetryPending: true } : {};
    sendToRenderer("pi:event", { __sf: channel.sessionFile, ...msg, ...retryFlag });
    forwardRemoteEvent(channel, { ...msg, ...retryFlag });
    // 运行结束后在后台重建首屏缓存，用户稍后切回来时不再等待历史与 RPC 聚合。
    if (msg && msg.type === "agent_settled" && !autoRetryPending) {
      setTimeout(() => {
        if (!channel.dead && isChannelIdle(channel) && pool.get(channel.sessionFile) === channel) {
          getChannelBundle()(channel).catch(() => { /* ignore background bundle prewarm error */ });
        }
      }, 120);
    }
  }

  async function resumeInterruptedSession(record) {
    let channel = null;
    try {
      channel = await getSpawnChannel()(record.cwd);
      const switched = await getSwitchChannelSession()(
        channel,
        record.file,
        { type: "switch_session", sessionPath: record.file },
        null,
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
      return { file: record.file, cwd: record.cwd, error: errorText(error) };
    }
  }

  async function resumeInterruptedSessions(records) {
    const results = await Promise.all((records || []).map(resumeInterruptedSession));
    const restored = results.filter((result) => !result.error).map(({ file, cwd }) => ({ file, cwd }));
    const failed = results.filter((result) => result.error);
    pushPoolStatus();
    return { restored, failed };
  }

  return {
    clearPromptPending,
    markPromptPending,
    resetAutoContinue,
    sendChannelCommand,
    forwardChannelEvent,
    poolStatus,
    runningSessions,
    pushPoolStatus,
    resumeInterruptedSessions,
  };
}

module.exports = { commandSessionFile, createChannelRuntime };
