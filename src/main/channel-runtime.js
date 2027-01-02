"use strict";

const { errorText } = require("./error-text");
const { isToolApproval } = require("./extensions/tool-policy");
const { extractSourcesFromTool } = require("./chat-sources");
const { providerBackend, normalizeKernelMode } = require("./chat-kernels");

const PROMPT_START_GRACE_MS = 10000;
const ABORT_SETTLE_TIMEOUT_MS = 1800;
const MAX_CLIENT_MESSAGE_IDS = 64;
const BUNDLE_MUTATING_COMMANDS = new Set([
  "prompt",
  "steer",
  "bash",
  "compact",
  "set_model",
  "cycle_model",
  "set_thinking_level",
  "set_fast_mode",
  "set_codex_permission",
  "set_acp_mode",
  "set_acp_swarm_mode",
  "set_acp_config_option",
  "cycle_thinking_level",
  "set_session_name",
  "set_auto_compaction",
  "set_auto_retry",
]);
const SESSION_SETTING_COMMANDS = new Set(["set_model", "set_thinking_level", "set_fast_mode", "set_codex_permission", "set_acp_mode", "set_acp_swarm_mode", "set_acp_config_option"]);
const USAGE_PROGRESS_NOTIFY_MIN_MS = 1000;
const NON_BUNDLE_INVALIDATING_EVENTS = new Set(["acp_phase", "acp_plan_update", "acp_context_usage", "acp_usage_progress", "acp_usage_clear", "acp_commands_update"]);

function commandSessionFile(command) {
  return command && typeof command.__sessionFile === "string" && command.__sessionFile
    ? command.__sessionFile
    : null;
}

function commandClientMessageId(command) {
  if (command && typeof command.__clientMessageId === "string" && command.__clientMessageId.trim()) {
    return command.__clientMessageId.trim();
  }
  return command && typeof command.clientMsgId === "string" && command.clientMsgId.trim()
    ? command.clientMsgId.trim()
    : null;
}

function commandRunId(command) {
  return command && typeof command.__runId === "string" && command.__runId.trim()
    ? command.__runId.trim()
    : null;
}

function stripInternalCommandFields(command) {
  if (!command || typeof command !== "object") return command;
  const {
    __sessionFile: _sessionFile,
    __clientMessageId: _clientMessageId,
    __runId: _runId,
    __automatic: _automatic,
    ...wireCommand
  } = command;
  return wireCommand;
}

function messageText(value) {
  const content = value && typeof value === "object" ? value.content : value;
  return typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content.filter((part) => part && typeof part.text === "string").map((part) => part.text).join("\n")
      : "";
}

function recoveryPrompt(value) {
  return messageText(value).includes("[[pi-desktop:auto-retry]]");
}

function isSystemRecoveryMessage(value) {
  const text = messageText(value);
  return text.includes("[[pi-desktop:auto-retry]]") || text.includes("[[pi-desktop:restart-recovery]]");
}

function promptTitleSnippet(value) {
  if (isSystemRecoveryMessage(value)) return "";
  const text = messageText(value).replace(/\r\n?/g, "\n").trim();
  if (!text) return "";
  const firstLine = text.split("\n").find((line) => line.trim()) || "";
  return firstLine.trim().replace(/\s+/g, " ").slice(0, 120);
}

function syncChannelMetaFile(channel) {
  if (!channel) return;
  const prev = channel.metaSessionFile;
  const cur = channel.sessionFile;
  if (prev === cur) return;
  if (prev && !prev.startsWith("ephemeral-")) {
    channel.sessionTitle = null;
    channel.lastPromptSnippet = "";
    channel.hasUserMessage = false;
  }
  channel.metaSessionFile = cur;
}

function channelTitleOf(channel) {
  if (!channel) return "";
  syncChannelMetaFile(channel);
  const candidates = [
    channel.sessionTitle,
    channel.client?.sessionName,
    channel.client?.sessionTitle,
    channel.client?.session?.name,
    channel.lastPromptSnippet,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim()) return candidate.trim().slice(0, 120);
  }
  return "";
}

function channelBackendOf(channel) {
  return (channel && (channel.backend || channel.client?.backend)) || "";
}

function createChannelRuntime(ctx) {
  const {
    isFullAccess = null,
    planModeStore = null,
    pool,
    state,
    kernels,
    readSessionHeader,
    usageStore,
    isChannelBusy,
    isChannelIdle,
    rememberLastSelectedModel,
    rememberLastSelectedThinkingLevel = null,
    rememberChannelSettings,
    detectPrematureEnd,
    continuePrompt,
    restartContinuePrompt,
    canScheduleRecovery,
    autoContinueMax,
    sendToRenderer,
    smokeLog,
    onChannelEvent,
    onUserMessageSent = null,
    onTurnSettled = null,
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
    getSwitchChannelBackend,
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
      const activePhase = ch.runPhase && ch.runPhase !== "idle"
        ? ch.runPhase
        : (ch.promptPending || ch.client?.busy ? "starting" : "thinking");
      out.push({
        file: ch.sessionFile,
        cwd: ch.cwd,
        phase: !ch.streaming && ch.backgroundTasks?.length ? "background" : activePhase,
        startedAt: ch.runStartedAt || ch.backgroundTasks?.[0]?.startedAt || null,
        title: channelTitleOf(ch),
        backend: channelBackendOf(ch),
      });
    }
    return out;
  }

  function emitSessionsChanged(channel, { title = null, name = null, mtime = null } = {}) {
    if (!channel || !channel.sessionFile || channel.sessionFile.startsWith("ephemeral-")) return;
    const file = channel.sessionFile;
    const cwd = channel.cwd || "";
    const backend = channelBackendOf(channel);
    const emit = () => {
      const explicitName = typeof name === "string" && name.trim()
        ? name.trim().slice(0, 120)
        : (channel.sessionFile === file && typeof channel.sessionTitle === "string" && channel.sessionTitle.trim()
          ? channel.sessionTitle.trim().slice(0, 120)
          : "");
      const resolvedTitle = (typeof title === "string" && title.trim() ? title.trim().slice(0, 120) : "")
        || explicitName
        || (channel.sessionFile === file ? channelTitleOf(channel) : "");
      sendToRenderer("pi:event", {
        type: "__sessions_changed__",
        file,
        cwd,
        ...(explicitName ? { name: explicitName } : {}),
        title: resolvedTitle,
        backend,
        mtime: Number.isFinite(mtime) && mtime > 0 ? mtime : now(),
      });
    };
    const pending = [];
    const client = channel.client;
    if (typeof client?.transcript?.flush === "function") {
      pending.push(Promise.resolve().then(() => client.transcript.flush()).catch(() => { /* ignore flush error */ }));
    }
    if (client?.session?.writes && typeof client.session.writes.then === "function") {
      pending.push(Promise.resolve(client.session.writes).catch(() => { /* ignore write queue error */ }));
    }
    if (pending.length) {
      Promise.all(pending).then(emit, emit);
    } else {
      emit();
    }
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
      if (!channel.streaming) {
        if (channel.client?.busy) {
          channel.runPhase = "starting";
        } else {
          channel.runPhase = "idle";
          channel.runStartedAt = null;
        }
      }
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

  function enrichSessionMetaEvent(channel, event) {
    if (!event || event.type !== "session_meta_update") return event;
    const hasSettingField = !!(event.settings || event.model !== undefined || event.thinkingLevel !== undefined
      || event.permissionMode !== undefined || event.acpMode !== undefined || event.swarmMode !== undefined
      || Array.isArray(event.acpModes) || Array.isArray(event.thinkingLevels));
    if (!hasSettingField) return event;
    const acp = channel?.client?.acpState || null;
    const cachedBundle = channel?.bundleCache?.value || null;
    const base = event.settings && typeof event.settings === "object" ? event.settings : {};
    const model = event.model ?? base.model ?? channel?.settings?.model ?? acp?.currentModel ?? cachedBundle?.state?.model ?? null;
    const thinkingLevel = event.thinkingLevel ?? base.thinkingLevel ?? channel?.settings?.thinkingLevel ?? acp?.currentThinking ?? cachedBundle?.state?.thinkingLevel;
    const thinkingLevels = Array.isArray(event.thinkingLevels) ? event.thinkingLevels
      : (Array.isArray(base.thinkingLevels) ? base.thinkingLevels
        : (Array.isArray(acp?.thinkingLevels) && acp.thinkingLevels.length ? acp.thinkingLevels : cachedBundle?.thinkingLevels));
    const permissionMode = event.permissionMode ?? base.permissionMode ?? cachedBundle?.state?.permissionMode;
    const acpMode = event.acpMode ?? base.acpMode ?? acp?.currentMode ?? acp?.acpMode ?? cachedBundle?.state?.acpMode;
    const acpModes = Array.isArray(event.acpModes) ? event.acpModes
      : (Array.isArray(base.acpModes) ? base.acpModes : (acp?.modes || acp?.acpModes || cachedBundle?.state?.acpModes));
    const fullAccess = typeof isFullAccess === "function" ? isFullAccess() === true : (base.fullAccess === true);
    const planMode = planModeStore && channel?.sessionFile ? !!planModeStore.isOn(channel.sessionFile) : !!base.planMode;
    const backend = event.backend || base.backend || channel?.backend || "pi";
    const swarmMode = event.swarmMode !== undefined
      ? !!event.swarmMode
      : (base.swarmMode !== undefined
        ? !!base.swarmMode
        : (backend === "antigravity-acp"
          ? !!(channel?.client?.swarmMode ?? cachedBundle?.state?.swarmMode)
          : undefined));
    return {
      ...event,
      backend,
      ...(model ? { model } : {}),
      ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
      ...(Array.isArray(thinkingLevels) ? { thinkingLevels } : {}),
      ...(permissionMode !== undefined ? { permissionMode } : {}),
      ...(acpMode !== undefined ? { acpMode } : {}),
      ...(Array.isArray(acpModes) ? { acpModes } : {}),
      ...(swarmMode !== undefined ? { swarmMode } : {}),
      settings: {
        ...base,
        backend,
        model,
        ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
        ...(permissionMode !== undefined ? { permissionMode } : {}),
        ...(acpMode !== undefined ? { acpMode } : {}),
        ...(Array.isArray(acpModes) ? { acpModes } : {}),
        ...(swarmMode !== undefined ? { swarmMode } : {}),
        planMode,
        fullAccess,
      },
    };
  }

  function forwardRemoteEvent(channel, event) {
    if (typeof onChannelEvent !== "function") return;
    try {
      const normalized = enrichSessionMetaEvent(channel, event);
      const pending = onChannelEvent({ sessionFile: channel.sessionFile, cwd: channel.cwd, backend: channel.backend || "pi", event: normalized });
      if (pending && typeof pending.catch === "function") {
        pending.catch((error) => smokeLog(`channel event forward failed: ${errorText(error)}`));
      }
    } catch (error) {
      smokeLog(`channel event forward failed: ${errorText(error)}`);
    }
  }

  let runSeq = 0;
  // 渲染层按文件去重；频道回收、重挂或复用时序号也必须继续递增。
  let eventSeq = 0;

  function nextRunId() {
    runSeq += 1;
    return `run_${now()}_${runSeq}`;
  }

  function resolveAbortSettling(channel) {
    if (!channel || !channel.abortSettling) return;
    const settling = channel.abortSettling;
    channel.abortSettling = null;
    if (settling.timer) clearTimeout(settling.timer);
    settling.resolve();
  }

  function beginAbortSettling(channel) {
    resolveAbortSettling(channel);
    let resolve;
    const promise = new Promise((res) => { resolve = res; });
    const timer = setTimeout(() => resolveAbortSettling(channel), ABORT_SETTLE_TIMEOUT_MS);
    if (timer && typeof timer.unref === "function") timer.unref();
    channel.abortSettling = { promise, resolve, timer };
    return promise;
  }

  function rememberClientMessage(channel, clientMessageId, entry) {
    if (!clientMessageId) return;
    if (!channel.seenClientMessages) channel.seenClientMessages = new Map();
    channel.seenClientMessages.set(clientMessageId, entry);
    while (channel.seenClientMessages.size > MAX_CLIENT_MESSAGE_IDS) {
      channel.seenClientMessages.delete(channel.seenClientMessages.keys().next().value);
    }
  }

  async function executeChannelCommand(channel, wireCommand, targetFile, meta = {}) {
    const clientMessageId = meta.clientMessageId || null;
    const requestedRunId = meta.runId || null;
    if (targetFile && (!channel || channel.sessionFile !== targetFile)) {
      return { type: "response", success: false, stale: true, error: "会话已切换，请求已失效" };
    }
    if (!channel || channel.dead || channel.identityInvalid || !channel.client.running) {
      return { type: "response", success: false, error: "pi 进程未运行" };
    }
    const isPrompt = !!(wireCommand && wireCommand.type === "prompt");
    const isSteer = !!(wireCommand && wireCommand.type === "steer");
    const isAbort = !!(wireCommand && wireCommand.type === "abort");
    const isRecoveryPrompt = isPrompt && recoveryPrompt(wireCommand.message);
    const isUserMessage = (isPrompt || isSteer) && !isSystemRecoveryMessage(wireCommand.message);
    if ((isPrompt || isSteer) && channel.selectionError) return { type: "response", success: false, error: channel.selectionError };
    if (state.maintenanceActive) return { type: "response", success: false, error: "Pi 正在更新，请稍后重试" };
    if (["set_codex_permission", "set_acp_mode"].includes(wireCommand?.type)) {
      if (ctx.isFullAccess?.()) return { success: false, error: "请先在设置中关闭完全权限，再修改会话权限。" };
      try { require("./desktop-policy").settingRequest(wireCommand, channel.backend); }
      catch (error) { return { success: false, error: error.message }; }
      if (!targetFile) return { success: false, error: "请先打开对应会话。" };
      if (isChannelBusy(channel) || channel.pendingUi?.size) return { success: false, error: "请等本轮完成后再切换权限。" };
    }
    if (wireCommand?.type === "set_acp_swarm_mode") {
      try { require("./desktop-policy").settingRequest(wireCommand, channel.backend || "pi"); }
      catch (error) { return { type: "response", command: "set_acp_swarm_mode", success: false, error: error.message }; }
      if (isChannelBusy(channel) || channel.pendingUi?.size) {
        return { type: "response", command: "set_acp_swarm_mode", success: false, error: "请等本轮完成后再切换蜂群模式。" };
      }
    }

    // 用户主动停止：立即冻结服务端运行态、阻止自动续跑/重启复活，并建立落盘等待栅栏。
    if (isAbort) {
      if (channel.client.desktop) {
        channel.client.desktop.approved = null;
        channel.client.desktop.cancelQuestions();
      }
      const wasBusy = !!(channel.streaming || channel.promptPending);
      const targetRunId = requestedRunId || channel.activeRunId || channel.pendingRunId || "__abort__";
      channel.abortedRunId = targetRunId;
      resetAutoContinue(channel);
      channel.streaming = false;
      clearPromptPending(channel);
      channel.activeToolCalls?.clear();
      if (wasBusy) beginAbortSettling(channel);
      pushPoolStatus();
      try {
        return await channel.client.sendCommand(wireCommand);
      } catch (error) {
        return {
          type: "response",
          success: false,
          error: errorText(error),
          ...(error && error.cancelled ? { cancelled: true } : {}),
          ...(error && error.stale ? { stale: true } : {}),
        };
      }
    }

    // 同一 clientMessageId 幂等防重：双击发送、重复回调、网络重放不会产生第二条用户消息。
    if (isPrompt && clientMessageId && channel.seenClientMessages?.has(clientMessageId)) {
      return {
        type: "response",
        success: true,
        deduplicated: true,
        data: { disposition: "deduplicated", clientMessageId },
      };
    }

    // 停止后立即追问：等旧 run 完成中止与落盘，再发送新 prompt，避免串流或丢失已显示的部分回答。
    if (isPrompt && channel.abortSettling) {
      await channel.abortSettling.promise;
      if (targetFile && (!channel || channel.sessionFile !== targetFile)) {
        return { type: "response", success: false, stale: true, error: "会话已切换，请求已失效" };
      }
      if (!channel || channel.dead || channel.identityInvalid || !channel.client.running) {
        return { type: "response", success: false, error: "pi 进程未运行" };
      }
    }

    const wasStreaming = channel.streaming;
    syncChannelMetaFile(channel);
    const previousPromptSnippet = channel.lastPromptSnippet || "";
    let preparedTurnPromise = null;
    const cancelPreparedTurn = async () => {
      const targetPromise = preparedTurnPromise;
      const syncTurn = channel.workspaceTurn;
      if (targetPromise && channel.workspaceTurnPromise === targetPromise) {
        channel.workspaceTurnPromise = null;
        channel.workspaceTurn = null;
        const resolved = await targetPromise.catch(() => null);
        if (resolved && workspaceCheckpoints) {
          await workspaceCheckpoints.cancelTurn(resolved).catch(() => { /* ignore cleanup error */ });
        }
      } else if (syncTurn && workspaceCheckpoints) {
        channel.workspaceTurn = null;
        await workspaceCheckpoints.cancelTurn(syncTurn).catch(() => { /* ignore cleanup error */ });
      }
    };
    if (wireCommand?.type === "compact" && (wasStreaming || channel.promptPending || channel.runPhase === "compacting")) {
      return { type: "response", success: false, error: "请等当前会话运行结束后再压缩" };
    }
    let selection, mode;
    try {
      if (wireCommand?.type === "set_model" && wireCommand.provider) {
        selection = { provider: wireCommand.provider, modelId: wireCommand.modelId };
        mode = normalizeKernelMode(wireCommand.kernelMode ?? kernels?.mode());
        if (isChannelBusy(channel) || channel.pendingUi?.size) throw new Error("请等本轮完成后再切换模型或内核。");
        const seq = state.navigationSeq;
        await kernels?.prepare(selection, mode);
        if (seq !== state.navigationSeq || channel.dead || (targetFile && targetFile !== channel.sessionFile)) {
          return { type: "response", success: false, stale: true, error: "会话已切换" };
        }
        const resolved = kernels?.resolve(selection, mode) || selection;
        const desiredBackend = providerBackend(resolved.provider);
        if (mode !== "auto" && desiredBackend !== mode) throw new Error("此模型与固定内核不兼容，请先切回自动。");
        if (desiredBackend !== (channel.backend || "pi") && getSwitchChannelBackend) {
          return await getSwitchChannelBackend()(channel, { backend: desiredBackend, ...resolved, selection, mode });
        }
        wireCommand = { type: "set_model", ...resolved };
      }
      if (["prompt", "steer", "bash"].includes(wireCommand && wireCommand.type)) {
        channel.freshEmpty = false;
        channel.initialStateResponse = null;
      }
      if (isUserMessage) {
        const snippet = promptTitleSnippet(wireCommand.message);
        if (snippet && !channel.lastPromptSnippet) channel.lastPromptSnippet = snippet;
      }
      if (isPrompt && !wasStreaming) {
        channel.abortedRunId = null;
        channel.pendingRunId = requestedRunId || nextRunId();
        channel.pendingClientMessageId = clientMessageId;
        if (clientMessageId) rememberClientMessage(channel, clientMessageId, { at: now(), status: "pending" });
        resetAutoContinue(channel);
        const turnSessionFile = targetFile || channel.sessionFile;
        const isPlan = !!ctx.planModeStore?.isOn(turnSessionFile);
        if (workspaceCheckpoints && !isRecoveryPrompt && !isPlan) {
          const prevTurn = channel.workspaceTurn;
          const prevPromise = channel.workspaceTurnPromise;
          channel.workspaceTurn = null;
          channel.workspaceTurnPromise = null;
          // 并发启动检查点快照，避免 Windows 下 500ms-3.5s git 进程瀑布阻塞 LLM 首字延迟；
          // 写类工具执行前与 agent_settled/cancel 前会自动等待其完成。
          const startPromise = (async () => {
            if (prevPromise) {
              const prev = await prevPromise.catch(() => null);
              if (prev) await workspaceCheckpoints.cancelTurn(prev).catch(() => {});
            } else if (prevTurn) {
              await workspaceCheckpoints.cancelTurn(prevTurn).catch(() => {});
            }
            const turn = await workspaceCheckpoints.beginTurn({
              sessionFile: turnSessionFile,
              cwd: channel.cwd,
              message: wireCommand.message,
            });
            if (channel.workspaceTurnPromise === startPromise) channel.workspaceTurn = turn;
            return turn;
          })().catch((error) => {
            if (channel.workspaceTurnPromise === startPromise) channel.workspaceTurn = null;
            smokeLog(`workspace checkpoint start failed: ${errorText(error)}`);
            return null;
          });
          channel.workspaceTurnPromise = startPromise;
          preparedTurnPromise = startPromise;
        }
        if (channel.abortedRunId || channel.dead) {
          resolveAbortSettling(channel);
          const error = new Error("发送已取消");
          error.cancelled = true;
          throw error;
        }
        markPromptPending(channel);
        pushPoolStatus();
      }
      const response = wireCommand?.type === "extension_ui_response" && channel.prompts?.respond(wireCommand)
        ? { type: "response", command: "extension_ui_response", success: true }
        : await channel.client.sendCommand(wireCommand);
      if (
        isUserMessage
        && response
        && response.success !== false
        && response.data?.disposition !== "handled"
      ) {
        channel.hasUserMessage = true;
        const messageSessionFile = targetFile || channel.sessionFile;
        if (messageSessionFile && typeof onUserMessageSent === "function") {
          try {
            onUserMessageSent(messageSessionFile);
          } catch { /* 自动置顶持久化失败不阻断消息发送 */ }
        }
        emitSessionsChanged(channel);
      }
      if (isPrompt && response?.success && ["handled", "queued"].includes(response.data?.disposition)) {
        if (!channel.streaming) finishPrompt(channel);
        if (preparedTurnPromise && channel.workspaceTurnPromise === preparedTurnPromise && !channel.streaming) {
          await cancelPreparedTurn();
        }
      }
      if (response && response.success && BUNDLE_MUTATING_COMMANDS.has(wireCommand && wireCommand.type)) {
        channel.bundleCache.invalidate();
        channel.initialStateResponse = null;
        if (wireCommand.type === "set_model" || wireCommand.type === "cycle_model") {
          channel.thinkingLevelsPromise = null;
          channel.extrasPromise = null;
        }
      }
      if (response && response.success && wireCommand && wireCommand.type === "set_model") {
        channel.selectionError = null;
        const applied = response.data || { provider: wireCommand.provider, id: wireCommand.modelId };
        // 用户主动切换模型 → 记入磁盘，空会话频道重启后据此恢复
        if (applied && applied.provider && applied.id) {
          rememberLastSelectedModel(selection?.provider || applied.provider, selection?.modelId || applied.id, mode);
          if (kernels) response.kernels = kernels.describe();
        }
        rememberChannelSettings(channel, { model: applied });
        forwardRemoteEvent(channel, {
          type: "session_meta_update",
          file: channel.sessionFile,
          model: applied,
          ...(channel.settings?.thinkingLevel ? { thinkingLevel: channel.settings.thinkingLevel } : {}),
        });
      } else if (response && response.success && wireCommand && wireCommand.type === "set_thinking_level") {
        const level = response.data?.level || wireCommand.level;
        if (meta.automatic) channel.beforeAutoThinking ??= channel.settings?.thinkingLevel || "";
        else delete channel.beforeAutoThinking;
        if (!meta.automatic && typeof rememberLastSelectedThinkingLevel === "function") {
          try { rememberLastSelectedThinkingLevel(level); } catch { /* 持久化失败不阻断 */ }
        }
        rememberChannelSettings(channel, { thinkingLevel: level });
        forwardRemoteEvent(channel, {
          type: "session_meta_update",
          file: channel.sessionFile,
          thinkingLevel: level,
        });
      } else if (response && response.success && wireCommand && wireCommand.type === "set_acp_mode") {
        const nextMode = response.data?.effectiveMode || response.data?.mode || wireCommand.mode;
        forwardRemoteEvent(channel, {
          type: "session_meta_update",
          file: channel.sessionFile,
          acpMode: nextMode,
        });
      } else if (response && response.success && wireCommand && wireCommand.type === "set_codex_permission") {
        const permissionMode = response.data?.permissionMode || wireCommand.mode;
        if (permissionMode) {
          forwardRemoteEvent(channel, {
            type: "session_meta_update",
            file: channel.sessionFile,
            permissionMode,
          });
        }
      } else if (response && response.success && wireCommand && wireCommand.type === "set_acp_config_option") {
        const data = response.data && typeof response.data === "object" ? response.data : {};
        if (data.model || data.thinkingLevel !== undefined || data.acpMode !== undefined) {
          if (data.model || data.thinkingLevel !== undefined) {
            rememberChannelSettings(channel, {
              ...(data.model ? { model: data.model } : {}),
              ...(data.thinkingLevel !== undefined ? { thinkingLevel: data.thinkingLevel } : {}),
            });
          }
          forwardRemoteEvent(channel, {
            type: "session_meta_update",
            file: channel.sessionFile,
            ...(data.model ? { model: data.model } : {}),
            ...(data.thinkingLevel !== undefined ? { thinkingLevel: data.thinkingLevel } : {}),
            ...(data.acpMode !== undefined ? { acpMode: data.acpMode } : {}),
          });
        }
      } else if (response && response.success && wireCommand && wireCommand.type === "set_acp_swarm_mode") {
        const enabled = typeof response.data?.swarmMode === "boolean"
          ? response.data.swarmMode
          : !!wireCommand.enabled;
        forwardRemoteEvent(channel, {
          type: "session_meta_update",
          file: channel.sessionFile,
          swarmMode: enabled,
        });
      } else if (response && response.success && wireCommand && wireCommand.type === "set_session_name") {
        const title = response.data?.name || wireCommand.name || "";
        syncChannelMetaFile(channel);
        channel.sessionTitle = typeof title === "string" && title.trim() ? title.trim().slice(0, 120) : null;
        emitSessionsChanged(channel, { title: channel.sessionTitle || "", name: channel.sessionTitle || "" });
        if (isChannelBusy(channel)) pushPoolStatus();
        forwardRemoteEvent(channel, {
          type: "session_meta_update",
          file: channel.sessionFile,
          title,
        });
      }
      if (response && response.success && wireCommand && wireCommand.type === "extension_ui_response") {
        clearPendingUi(channel, wireCommand.id);
        setChannelPhase(channel, channel.pendingUi.size ? "waiting" : channel.streaming ? "thinking" : "idle");
        pushPoolStatus();
        sendToRenderer("pi:event", { __sf: channel.sessionFile, type: "extension_ui_resolved", id: wireCommand.id });
        forwardRemoteEvent(channel, { type: "extension_ui_resolved", id: wireCommand.id });
      }
      if (isPrompt && (!response || response.success === false)) {
        if (!channel.hasUserMessage) channel.lastPromptSnippet = previousPromptSnippet;
        if (clientMessageId) channel.seenClientMessages?.delete(clientMessageId);
        channel.pendingRunId = null;
        channel.pendingClientMessageId = null;
        finishPrompt(channel);
        await cancelPreparedTurn();
      }
      return response;
    } catch (error) {
      if (isPrompt) {
        if (!channel.hasUserMessage) channel.lastPromptSnippet = previousPromptSnippet;
        if (clientMessageId) channel.seenClientMessages?.delete(clientMessageId);
        channel.pendingRunId = null;
        channel.pendingClientMessageId = null;
        finishPrompt(channel);
        await cancelPreparedTurn();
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
    const clientMessageId = commandClientMessageId(command);
    const runId = commandRunId(command);
    const wireCommand = stripInternalCommandFields(command);
    const execute = () => executeChannelCommand(channel, wireCommand, targetFile, { clientMessageId, runId, automatic: command?.__automatic === true });
    // abort 立即发出，不排队等待慢操作，保证等待工具时也能即时中止。
    if (wireCommand && wireCommand.type === "abort") return execute();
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
    const isAcpProgress = msg?.type === "acp_usage_progress" && !!msg.usage;
    const isAcpClear = msg?.type === "acp_usage_clear" || !!msg?.replacesTurnId;
    const carriesUsage = isAcpProgress
      || (msg?.type === "message_end" && msg.message?.usage)
      || (msg?.type === "compaction_end" && msg.result?.usage)
      || (msg?.type === "session_tree" && msg.summaryEntry?.usage)
      || (msg?.type === "entry_appended" && msg.entry?.type === "usage");
    if (isAssistantStart || carriesUsage || isAcpClear) {
      usageStore.observeEvent(channel.sessionFile, {
        ...msg,
        cwd: channel.cwd,
        thinkingLevel: msg.thinkingLevel || (channel.settings && channel.settings.thinkingLevel),
      });
      if (carriesUsage || isAcpClear) {
        if (isAcpProgress && !isAcpClear) {
          const ts = now();
          if (channel._lastUsageProgressNotifyAt && (ts - channel._lastUsageProgressNotifyAt) < USAGE_PROGRESS_NOTIFY_MIN_MS) {
            return;
          }
          channel._lastUsageProgressNotifyAt = ts;
        } else {
          channel._lastUsageProgressNotifyAt = 0;
        }
        sendToRenderer("pi:event", { type: "__usage_updated__", __sf: channel.sessionFile });
      }
    }
  }

  function updatePhaseForEvent(channel, msg) {
    if (!msg) return false;
    if (msg.type === "acp_phase") {
      if (msg.phase === "connecting" || msg.phase === "loading_session") {
        return setChannelPhase(channel, msg.phase);
      }
      if (msg.phase === "ready") {
        return setChannelPhase(channel, channel.streaming ? "thinking" : (channel.promptPending ? "starting" : "idle"));
      }
      return false;
    }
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
    syncChannelMetaFile(channel);
    if (msg?.type === "extension_ui_resolved") channel.pendingUi.delete(msg.id);
    if (msg?.type === "extension_ui_request" && msg.method === "setStatus" && handleExtensionStatusMessage(channel, msg)) {
      return;
    }
    if (msg?.type === "session_meta_update") {
      const nextTitle = msg.name || msg.title || msg.sessionName;
      if (typeof nextTitle === "string" && nextTitle.trim()) {
        channel.sessionTitle = nextTitle.trim().slice(0, 120);
        emitSessionsChanged(channel, { title: channel.sessionTitle, name: channel.sessionTitle });
        if (isChannelBusy(channel)) pushPoolStatus();
      }
      if ((msg.model && typeof msg.model === "object" && msg.model.id) || typeof msg.thinkingLevel === "string") {
        rememberChannelSettings(channel, {
          ...(msg.model && typeof msg.model === "object" && msg.model.id ? { model: msg.model } : {}),
          ...(typeof msg.thinkingLevel === "string" && msg.thinkingLevel ? { thinkingLevel: msg.thinkingLevel } : {}),
        });
      }
    }
    if (msg?.type === "acp_commands_update") {
      channel.staticExtrasPromise = null;
      channel.extrasPromise = null;
    }
    if (msg && msg.type === "message_start" && msg.message?.role === "user" && !isSystemRecoveryMessage(msg.message)) {
      channel.hasUserMessage = true;
      if (!channel.lastPromptSnippet) {
        const snippet = promptTitleSnippet(msg.message);
        if (snippet) channel.lastPromptSnippet = snippet;
      }
    }
    if (msg && msg.type === "agent_start") {
      channel.freshEmpty = false;
      channel.initialStateResponse = null;
      channel.activeRunId = channel.pendingRunId || nextRunId();
      channel.pendingRunId = null;
      channel.activeClientMessageId = channel.pendingClientMessageId || null;
      channel.pendingClientMessageId = null;
      channel.abortedRunId = null;
      channel.toolArgsByCallId = new Map();
    }
    const isAbortedRunEvent = !!(
      channel.abortedRunId &&
      msg &&
      msg.type !== "agent_start" &&
      (channel.abortedRunId === "__abort__" || channel.activeRunId === channel.abortedRunId)
    );
    if (channel.backend === "pi" && isToolApproval(msg) &&
        ctx.isFullAccess?.() && !ctx.planModeStore?.isOn(channel.sessionFile)) {
      channel.client.sendCommand({ type: "extension_ui_response", id: msg.id, confirmed: !isAbortedRunEvent })
        .catch(error => smokeLog("Pi 工具授权响应失败：" + errorText(error)));
      return;
    }
    if (msg && msg.type === "tool_execution_start" && msg.toolCallId) {
      (channel.toolArgsByCallId ||= new Map()).set(msg.toolCallId, {
        toolName: msg.toolName || "",
        args: msg.args || {},
      });
    }
    if (msg && msg.type === "tool_execution_update" && msg.toolCallId && msg.args && typeof msg.args === "object" && Object.keys(msg.args).length > 0) {
      const map = (channel.toolArgsByCallId ||= new Map());
      const prev = map.get(msg.toolCallId);
      map.set(msg.toolCallId, {
        toolName: msg.toolName || prev?.toolName || "",
        args: { ...(prev?.args || {}), ...msg.args },
      });
    }
    if (msg && msg.type === "message_start" && msg.message && msg.message.role === "user"
      && workspaceCheckpoints && (channel.workspaceTurn || channel.workspaceTurnPromise) && !recoveryPrompt(msg.message)) {
      if (channel.workspaceTurn) {
        workspaceCheckpoints.noteUserMessage(channel.workspaceTurn, msg.message);
      } else if (channel.workspaceTurnPromise) {
        const userMsg = msg.message;
        const promiseRef = channel.workspaceTurnPromise;
        promiseRef.then((turn) => {
          if (turn) workspaceCheckpoints.noteUserMessage(turn, userMsg);
        }).catch(() => {});
      }
    }
    // 增量只供流式 UI 使用；message_end/agent_settled 会使首屏缓存失效。
    // 若适配器暴露实时轮次快照（liveTurn），已有/进行中的首屏缓存也须随 message_update 失效，
    // 防止切走再切回时命中冻结的旧 liveTurn。单独记录 historyRevision，避免流式增量触发无谓的磁盘重读。
    const isLiveTurnUpdate = msg?.type === "message_update"
      && typeof channel.client?.getLiveTurnSnapshot === "function";
    if (!msg || (!NON_BUNDLE_INVALIDATING_EVENTS.has(msg.type) && (msg.type !== "message_update"
      || (isLiveTurnUpdate && (channel.bundleCache?.hasValue?.() || channel.bundleCache?.pending))))) {
      if (!isLiveTurnUpdate) channel.historyRevision = (channel.historyRevision || 0) + 1;
      channel.bundleCache.invalidate();
      if (isLiveTurnUpdate) channel.liveOnlyRevision = channel.bundleCache.revision;
    }
    observeUsageEvent(channel, msg);
    let phaseChanged = isAbortedRunEvent ? false : updatePhaseForEvent(channel, msg);
    if (msg && msg.type === "agent_end") {
      if (isAbortedRunEvent || channel.backend === "codex" || channel.backend === "antigravity-acp") {
        channel.pendingContinue = null;
      } else {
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
    }
    let autoRetryPending = false;
    const eventRunId = channel.activeRunId || null;
    if (msg && msg.type === "agent_settled") {
      channel.activeToolCalls?.clear();
      channel.toolArgsByCallId?.clear();
      clearPromptPending(channel);
      channel.lastActive = now();
      const desktop = channel.client.desktop;
      const approved = desktop?.approved;
      void desktop?.endTurn();
      if (approved) channel.pendingContinue = null;
      autoRetryPending = isAbortedRunEvent ? false : scheduleAutoContinue(channel);
      if (approved && !isAbortedRunEvent && !msg.error) {
        setImmediate(async () => {
          try {
            await workspaceCheckpoints?.flush();
            if (channel.dead || channel.sessionFile !== approved.sessionFile || isChannelBusy(channel) || desktop.isPlan()) return;
            const result = await sendChannelCommand(channel, { type: "prompt", __sessionFile: approved.sessionFile,
              message: "按已批准的方案继续实施，保留现有权限。\n\n" + approved.text });
            if (!result.success) throw new Error(result.error || "发送失败");
          } catch (error) {
            sendToRenderer("pi:event", { type: "extension_ui_request", method: "notify", __sf: approved.sessionFile,
              notifyType: "warning", message: "方案已批准，自动继续失败 " + errorText(error) });
          }
        });
      }
      channel.streaming = autoRetryPending;
      phaseChanged = setChannelPhase(channel, autoRetryPending ? "retrying" : "idle") || phaseChanged;
      if (!autoRetryPending) {
        channel.runStartedAt = null;
        channel.activeRunId = null;
        channel.activeClientMessageId = null;
        if (isAbortedRunEvent) channel.abortedRunId = null;
      }
      if (!autoRetryPending && workspaceCheckpoints && (channel.workspaceTurn || channel.workspaceTurnPromise)) {
        const turn = channel.workspaceTurn;
        const turnPromise = channel.workspaceTurnPromise;
        channel.workspaceTurn = null;
        channel.workspaceTurnPromise = null;
        if (turn) {
          workspaceCheckpoints.finishTurn(turn, () => channel.sessionFile)
            .catch((error) => smokeLog(`workspace checkpoint finish failed: ${errorText(error)}`));
        } else if (turnPromise) {
          turnPromise
            .then((resolved) => resolved && workspaceCheckpoints.finishTurn(resolved, () => channel.sessionFile))
            .catch((error) => smokeLog(`workspace checkpoint finish failed: ${errorText(error)}`));
        }
      }
      resolveAbortSettling(channel);
      getReleaseSpareIfRedundant()(channel.cwd);
      if (!autoRetryPending) {
        if (typeof onTurnSettled === "function") {
          try {
            onTurnSettled(channel, { aborted: isAbortedRunEvent });
          } catch (error) {
            smokeLog(`turn settled callback failed: ${errorText(error)}`);
          }
        }
        if (channel.proxyStale) setTimeout(() => getReapPool()(), 0); // 先把最终事件送到界面，再断开过期频道
        else getReapPool()();
      }
    }
    if (isAbortedRunEvent) {
      // 用户主动停止后，迟到的增量/工具/结束事件不再改写前端已冻结的回答。
      if (msg && msg.type === "agent_settled") {
        pushPoolStatus();
        forwardRemoteEvent(channel, { type: "agent_settled", aborted: true });
      }
      return;
    }
    if (channel.pendingUi.size && phaseChanged) setChannelPhase(channel, "waiting");
    if (phaseChanged || (msg && ["agent_start", "agent_settled"].includes(msg.type))) pushPoolStatus();
    // 工具执行完成时由主进程登记真实来源（稳定 sourceId），随事件下发给前端。
    let extraSources = null;
    let executedArgs;
    if (msg && msg.type === "tool_execution_end") {
      const tracked = channel.toolArgsByCallId?.get(msg.toolCallId);
      const msgHasArgs = msg.args && typeof msg.args === "object" && Object.keys(msg.args).length > 0;
      executedArgs = msgHasArgs
        ? { ...(tracked?.args || {}), ...msg.args }
        : tracked?.args;
      channel.toolArgsByCallId?.delete(msg.toolCallId);
      const sources = extractSourcesFromTool({
        toolName: msg.toolName || tracked?.toolName || "",
        toolCallId: msg.toolCallId || "",
        args: executedArgs || {},
        result: msg.result || null,
      });
      if (sources.length) extraSources = sources;
    }
    // 打上会话、运行代次与事件序号标记转发给渲染进程（渲染进程据此隔离会话、拦截迟到事件与去重）
    const retryFlag = autoRetryPending || (msg && msg.type === "agent_end" && channel.pendingContinue)
      ? { autoRetryPending: true } : {};
    const userClientMsgId = (msg?.type === "message_start" || msg?.type === "message_end") && msg.message?.role === "user"
      ? (msg.clientMsgId || msg.message.clientMsgId || channel.activeClientMessageId || null)
      : null;
    const envelope = {
      __sf: channel.sessionFile,
      ...(eventRunId ? { __runId: eventRunId } : {}),
      ...(msg?.type === "message_start" && msg.message?.role === "user" && channel.activeClientMessageId
        ? { __clientMessageId: channel.activeClientMessageId }
        : {}),
      ...(extraSources ? { __sources: extraSources } : {}),
      ...msg,
      ...retryFlag,
      __eventSeq: ++eventSeq,
    };
    sendToRenderer("pi:event", envelope);
    const remoteMsg = userClientMsgId
      ? {
        ...msg,
        clientMsgId: userClientMsgId,
        message: msg.message?.clientMsgId ? msg.message : { ...msg.message, clientMsgId: userClientMsgId },
      }
      : msg;
    forwardRemoteEvent(channel, { ...remoteMsg, ...(executedArgs ? { args: executedArgs } : {}), ...retryFlag, ...(extraSources ? { __sources: extraSources } : {}) });
    // 运行结束后在后台重建首屏缓存，用户稍后切回来时不再等待历史与 RPC 聚合（remoteOnly 会话跳过避免无谓盘读）。
    // background:true 避免占住 operationTail 阻塞用户的连续追问。
    if (msg && msg.type === "agent_settled" && !autoRetryPending && !channel.remoteOnly) {
      setTimeout(() => {
        if (!channel.dead && !channel.operationTail && isChannelIdle(channel) && pool.get(channel.sessionFile) === channel) {
          getChannelBundle()(channel, { background: true }).catch(() => { /* ignore background bundle prewarm error */ });
        }
      }, 150);
    }
  }

  async function resumeInterruptedSession(record) {
    let channel = null;
    try {
      const backend = (await readSessionHeader?.(record.file))?.backend || "pi";
      channel = await getSpawnChannel()(record.cwd, { backend, ...(backend !== "pi" ? { resumeSessionFile: record.file } : {}) });
      const switched = channel.sessionFile === record.file
        ? { response: { success: true }, syncedSettings: { ok: true } }
        : await getSwitchChannelSession()(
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
    forwardRemoteEvent,
    poolStatus,
    runningSessions,
    pushPoolStatus,
    resumeInterruptedSessions,
  };
}

module.exports = { commandSessionFile, createChannelRuntime };
