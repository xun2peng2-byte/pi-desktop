"use strict";

// ---------------------------------------------------------------------------
// RPC 事件处理
// ---------------------------------------------------------------------------

/** 工具参数实时展示：HTML / SVG 内嵌对话，文档进入侧栏，exit_plan_mode 显示方案卡片。 */
function forwardArtifactToolCall(message, assistantEvent) {
  const evType = assistantEvent && assistantEvent.type;
  if (typeof evType !== "string" || !evType.startsWith("toolcall_")) return;
  const part = Array.isArray(message.content) ? message.content[assistantEvent.contentIndex] : null;
  if (!part || part.type !== "toolCall") return;
  if (part.name === "exit_plan_mode" && window.PlanMode) PlanMode.onToolCallPart(part);
  if (!isArtifactTool(part.name) || !window.ArtifactDock) return;
  ArtifactDock.onToolCallPart(part, evType === "toolcall_end");
}

/** 金额短格式：≥1 元两位小数，以下按需增位，零返回 ¥0 */
function fmtMoneyShort(n) {
  if (n == null || !isFinite(n) || n <= 0) return "¥0";
  if (n >= 1) return "¥" + n.toFixed(2);
  if (n >= 0.01) return "¥" + n.toFixed(3);
  return "¥" + n.toFixed(4);
}

// compaction_start 已到达但缓存统计（异步 scan）尚未回来：标记后由
// compaction_cache_stats 事件消费，避免统计迟到时无处挂载提示。
let compactionCachePending = false;
const liveToolCalls = new Set();
const pendingToolOutputBlocks = new Set();
let toolOutputFlushRaf = 0;

function flushPendingToolOutputs() {
  toolOutputFlushRaf = 0;
  if (!pendingToolOutputBlocks.size) return;
  const batch = [...pendingToolOutputBlocks];
  pendingToolOutputBlocks.clear();
  const inspectorActive = !!(state.inspectorOpen && state.inspectorTab === "tool" && els.sessionInspectorBody);
  const ops = [];
  // 先批量读（检查是否贴底），再批量写（优先 Text.appendData 零重排追加），彻底消除读-写-读强制同步布局。
  for (const block of batch) {
    const text = block.output || "执行中…";
    if (inspectorActive && state.inspectorToolId === block.toolCallId) {
      const outEl = els.sessionInspectorBody.querySelector(".tool-output");
      if (outEl && outEl.textContent !== text) ops.push({ el: outEl, text, scroll: false });
    }
    const inlineOutEl = block.el ? block.el.querySelector(".tool-output") : null;
    if (inlineOutEl && inlineOutEl.textContent !== text) {
      const atBottom = inlineOutEl.scrollHeight - inlineOutEl.scrollTop - inlineOutEl.clientHeight < 24;
      ops.push({ el: inlineOutEl, text, scroll: atBottom });
    }
  }
  for (const op of ops) {
    const node = op.el.childNodes.length === 1 && op.el.firstChild.nodeType === 3 ? op.el.firstChild : null;
    if (node && op.text.startsWith(node.data)) {
      const delta = op.text.slice(node.data.length);
      if (delta) node.appendData(delta);
    } else {
      op.el.textContent = op.text;
    }
  }
  for (const op of ops) {
    if (op.scroll) op.el.scrollTop = op.el.scrollHeight;
  }
}

function scheduleToolOutputFlush(block) {
  if (!block) return;
  pendingToolOutputBlocks.add(block);
  if (!toolOutputFlushRaf) {
    if (typeof requestAnimationFrame === "function") {
      toolOutputFlushRaf = requestAnimationFrame(flushPendingToolOutputs);
    } else {
      flushPendingToolOutputs();
    }
  }
}

function clearPendingToolOutputs() {
  pendingToolOutputBlocks.clear();
  if (toolOutputFlushRaf && typeof cancelAnimationFrame === "function") {
    cancelAnimationFrame(toolOutputFlushRaf);
  }
  toolOutputFlushRaf = 0;
}

function mergeToolEventMeta(block, event) {
  if (!block || !event) return false;
  let changed = false;
  if (event.args && typeof event.args === "object" && Object.keys(event.args).length > 0) {
    block.args = block.args && typeof block.args === "object"
      ? { ...block.args, ...event.args }
      : { ...event.args };
    changed = true;
  }
  if (typeof event.title === "string" && event.title && block.title !== event.title) {
    block.title = event.title;
    changed = true;
  }
  if (typeof event.kind === "string" && event.kind && block.toolKind !== event.kind) {
    block.toolKind = event.kind;
    changed = true;
  }
  if (typeof event.rawKind === "string" && event.rawKind && block.rawKind !== event.rawKind) {
    block.rawKind = event.rawKind;
    changed = true;
  }
  if (typeof event.target === "string" && event.target && block.target !== event.target) {
    block.target = event.target;
    changed = true;
  }
  if (typeof event.status === "string" && event.status && block.acpStatus !== event.status) {
    block.acpStatus = event.status;
    changed = true;
  }
  if (Array.isArray(event.locations) && event.locations.length) {
    block.locations = event.locations;
    changed = true;
  }
  if (event.exitCode != null && block.exitCode !== event.exitCode) {
    block.exitCode = event.exitCode;
    changed = true;
  }
  return changed;
}

function modelsCatalogSignature() {
  const models = Array.isArray(state.models) ? state.models : [];
  const parts = [String(models.length), state.kernels?.mode || ""];
  for (let i = 0; i < models.length; i++) {
    const m = models[i];
    if (!m) continue;
    parts.push(`${m.provider || ""}/${m.id || ""}:${m.name || ""}:${m.reasoning ? 1 : 0}:${m.contextWindow || 0}`);
  }
  const names = state.providerNames || {};
  for (const k of Object.keys(names).sort()) parts.push(`n:${k}=${names[k]}`);
  const meta = state.providerMeta || {};
  for (const k of Object.keys(meta).sort()) parts.push(`m:${k}=${meta[k]?.family || ""}:${meta[k]?.keyLabel || ""}`);
  return parts.join("|");
}

function applyInlineAcpUsage(event) {
  if (!event || typeof event !== "object") return false;
  const hasContext = !!(event.contextUsage && typeof event.contextUsage === "object");
  const incomingTokens = event.totals || event.sessionTokens || null;
  const hasTokens = !!(incomingTokens && typeof incomingTokens === "object");
  const hasStepUsage = !!(event.usage && typeof event.usage === "object");
  if (!hasContext && !hasTokens && !hasStepUsage) return false;

  const prev = state.stats && typeof state.stats === "object" ? state.stats : {};
  const next = { ...prev };
  if (hasContext) next.contextUsage = { ...event.contextUsage };
  if (hasTokens) {
    next.tokens = { ...incomingTokens };
  } else if (hasStepUsage && (!next.tokens || !next.tokens.total)) {
    next.tokens = { ...event.usage };
  }
  if (event.cost && typeof event.cost === "object") {
    next.cost = { ...event.cost };
  }
  state.stats = next;
  if (typeof refreshRunMetrics === "function") refreshRunMetrics();
  if (hasContext && typeof maybeWarnContextUsage === "function" && typeof contextPercentOf === "function") {
    maybeWarnContextUsage(contextPercentOf(state.stats));
  }
  return true;
}

const SESSION_TITLE_FALLBACK = new Set(["", "会话", "未命名会话", "(empty session)"]);

/** 会话文件 → 标题（后台会话的事件不带标题，从列表快照取） */
function sessionTitleOf(file) {
  const listed = (state.sessions || []).find((session) => session.file === file);
  const title = listed && typeof listed.title === "string" ? listed.title.trim() : "";
  return SESSION_TITLE_FALLBACK.has(title) ? "" : title;
}

/** 本轮最终回答的摘要：通知卡片/系统通知里让人一眼知道「跑完了什么」 */
function lastAssistantPreview() {
  const last = state.blocks.findLast((block) => ["user", "assistant", "activity", "tool"].includes(block.kind));
  if (last?.kind !== "assistant" || last.streaming || last.stopReason === "toolUse") return "";
  return GenuiSegments.plainText(PiThinkingFilter.visibleMessageText(last.message)).trim();
}

/**
 * 任务完成统一入口：通知中心（点击跳转）+ 系统通知 + 未读角标 + 完成提示音。
 * @param {{ file?: string, title?: string, aborted?: boolean, error?: string, preview?: string, durationMs?: number }} input
 */
function recordTaskDone(input = {}) {
  return NotificationCenter.showTaskDone(input);
}

let restartRecoveryNotified = false;
const agentErrors = new Map();

/** 重启后自动续跑的提示：app:init 返回或 __restart_recovery__ 事件任一先到都生效，只提示一次。 */
function applyRestartRecovery(recovery) {
  if (!recovery || recovery.pending || restartRecoveryNotified) return;
  restartRecoveryNotified = true;
  if (recovery.restored && recovery.restored.length) {
    toast(`重启后已自动继续 ${recovery.restored.length} 个会话`, "info", 4000);
  }
  if (recovery.failed && recovery.failed.length) {
    toast(`${recovery.failed.length} 个会话未能自动继续，请检查会话状态`, "warning", 7000);
  }
}

function resolveEventPhase(event) {
  switch (event.type) {
    case "agent_start":
    case "tool_execution_end":
    case "auto_retry_end":
      return "thinking";
    case "message_start":
      if (event.message && event.message.role === "assistant") {
        const content = event.message.content;
        const hasText = Array.isArray(content)
          ? content.some((part) => part && part.type === "text" && part.text)
          : typeof content === "string" && !!content;
        return hasText ? "responding" : "thinking";
      }
      return null;
    case "acp_phase":
      return event.phase === "connecting" || event.phase === "loading_session" ? event.phase : null;
    case "tool_execution_start":
      return "tool";
    case "compaction_start":
      return "compacting";
    case "auto_retry_start":
      return "retrying";
    case "extension_ui_request":
      return ["select", "confirm", "input", "editor"].includes(event.method) ? "waiting" : null;
    case "agent_end":
      return event.willRetry || event.autoRetryPending ? "retrying" : "finishing";
    default:
      return null;
  }
}

function extractUserTitleSnippet(message) {
  if (!message) return "";
  const raw = typeof messageText === "function" ? messageText(message).trim() : "";
  if (!raw) return "";
  if (typeof isAutoContinueMessage === "function" && isAutoContinueMessage(raw)) return "";
  const parsed = typeof parseUserMessage === "function" ? parseUserMessage(raw) : { text: raw };
  const visible = String(parsed?.text || raw).trim();
  if (visible) return visible.split("\n")[0].slice(0, 120);
  const refs = [
    ...(Array.isArray(parsed?.contextReferences) ? parsed.contextReferences : []),
    ...(Array.isArray(parsed?.databaseReferences) ? parsed.databaseReferences : []),
  ]
    .map((ref) => String(ref?.label || ref?.name || "").trim())
    .filter(Boolean);
  return refs.length ? refs.map((label) => `@${label}`).join(" ").slice(0, 120) : "";
}

function lookupRunDetail(file) {
  if (!file) return null;
  if (typeof findRunDetail === "function") return findRunDetail(file);
  return state.runDetails?.get?.(file) || null;
}

function sameSessionPath(left, right) {
  if (!left || !right) return false;
  if (left === right) return true;
  if (typeof normalizePathKey === "function") return normalizePathKey(left) === normalizePathKey(right);
  return false;
}

function handleBackgroundSessionEvent(__sf, eventFile, event) {
  if (event.type === "agent_start") {
    const existing = typeof findSessionByFile === "function" ? findSessionByFile(__sf) : null;
    const run = lookupRunDetail(__sf);
    if (typeof upsertSessionEntry === "function") {
      upsertSessionEntry({
        file: existing?.file || __sf,
        cwd: existing?.cwd || run?.cwd || "",
        title: existing ? "" : (run?.title || ""),
        backend: existing?.backend || run?.backend || "",
        mtime: run?.startedAt || Date.now(),
        touch: true,
        render: true,
      });
    }
    if (typeof refreshSessionsDebounced === "function") refreshSessionsDebounced();
  } else if (event.type === "message_start" && event.message?.role === "user") {
    const snippet = extractUserTitleSnippet(event.message);
    const existing = typeof findSessionByFile === "function" ? findSessionByFile(__sf) : null;
    const run = lookupRunDetail(__sf);
    if (run && snippet && SESSION_TITLE_FALLBACK.has(String(run.title || "").trim())) {
      run.title = snippet;
    }
    if (typeof upsertSessionEntry === "function") {
      upsertSessionEntry({
        file: existing?.file || __sf,
        cwd: existing?.cwd || run?.cwd || "",
        title: snippet,
        backend: existing?.backend || run?.backend || "",
        mtime: Number.isFinite(event.message.timestamp) ? event.message.timestamp : Date.now(),
        touch: true,
        render: true,
      });
    }
    if (typeof refreshSessionsDebounced === "function") refreshSessionsDebounced();
  } else if (event.type === "extension_ui_request" && ["select", "confirm", "input", "editor"].includes(event.method)) {
    notifyDone();
    NotificationCenter.showApproval({ sessionFile: __sf, sessionTitle: sessionTitleOf(__sf) });
  } else if (event.type === "agent_settled" || event.type === "auto_retry_failed") {
    const interrupted = !!(event.aborted || event.error || agentErrors.get(eventFile) || event.type === "auto_retry_failed");
    handleQueueOnSettle(interrupted, __sf);
    notifyDone(); // 完成提示音 + 失焦时闪烁任务栏
    recordTaskDone({ sessionFile: __sf, sessionTitle: sessionTitleOf(__sf), error: agentErrors.get(eventFile) || event.error || event.type === "auto_retry_failed" });
    agentErrors.delete(eventFile);
    refreshSessions();
    if (window.WorkspaceTabs) WorkspaceTabs.markDone(__sf);
  }
}

function handleVisionStreamEvent(event) {
  // 流式识图：按 requestId 匹配渲染进程挂起的识图 Promise（增量/最终结果）
  const waiter = window.__visionWaiters && window.__visionWaiters.get(event.requestId);
  if (!waiter) return;
  if (typeof event.delta === "string") {
    if (waiter.onDelta) waiter.onDelta(event.delta);
    return;
  }
  window.__visionWaiters.delete(event.requestId);
  waiter.resolve({
    ok: !!event.ok,
    description: event.description,
    error: event.error,
    modelId: event.modelId,
    providerId: event.providerId,
  });
}

function handleRpcExitEvent(event) {
  if (window.ArtifactDock) ArtifactDock.onRunEnd();
  // 只有当前活动会话的意外退出才提示（主动停止已被主进程过滤）
  resetExtensionUi();
  applyBackgroundTasks([]);
  if (!state.connected) return;
  const wasStreaming = state.isStreaming || state.request?.status === "sending";
  if (typeof removePendingAssistantBlock === "function") removePendingAssistantBlock();
  // 区分「连接意外中断」与「用户主动停止」：保留已显示的半截回答并给出可重试/继续提示。
  if (state.currentAssistant) {
    const partial = state.currentAssistant;
    partial.streaming = false;
    partial.stopReason = "error";
    partial.status = "error";
    partial.message = {
      ...partial.message,
      stopReason: "error",
      errorMessage: "连接意外中断，已保留已生成内容，可点击继续或重试。",
    };
    flushScheduledRender(partial);
    state.currentAssistant = null;
  } else if (wasStreaming) {
    appendBlock({
      kind: "notice",
      level: "error",
      text: "连接意外中断，尚未收到首段回复，请重连后重试。",
      action: { label: "重试", kind: "retry" },
    });
  }
  state.connected = false;
  setConnDot("disconnected");
  setRequestStatus(wasStreaming ? "error" : "idle", { runId: null, error: wasStreaming ? "连接意外中断" : null });
  setStreaming(false);
  setRunPhase(null);
  if (typeof updateAcpSwarmToggle === "function") updateAcpSwarmToggle();
  finalizeRunStats({ error: true }); // 进程死了，本轮定格为出错
  if (wasStreaming && typeof announceChatStatus === "function") {
    announceChatStatus("连接意外中断，已保留当前内容");
  }
  const code = event.code != null ? `code ${event.code}` : event.signal || "unknown";
  if (SMOKE) console.log(`[smoke] rpc exit event ${code}`);
  // 主动改配置引起的重启（*‑changed）不是意外退出，不要用红色错误吓人。
  const planned = typeof event.signal === "string" && event.signal.endsWith("-changed");
  toast(planned ? "智能体连接已按新配置重启，正在重连…" : `连接意外中断（${code}），正在自动重连…`, planned ? "info" : "error", 8000);
  scheduleSessionReconnect(event.unsaved);
}

function handleAgentEndEvent(eventFile, event) {
  if (event.willRetry || event.autoRetryPending) {
    state.retryArtifact = removeRetryError(state.blocks);
    return;
  }
  state.retryArtifact = null;
  if (event.error) {
    if (typeof removePendingAssistantBlock === "function") removePendingAssistantBlock();
    const lastAgentError = agentErrors.get(eventFile);
    const last = state.blocks.findLast((block) => block.kind === "assistant" || block.kind === "user");
    if (last && last.kind === "assistant" && last.stopReason === "error") {
      last.message = { ...last.message, errorMessage: last.message?.errorMessage || lastAgentError };
      flushScheduledRender(last);
    } else {
      const hint = PiMessageErrors.presentation(lastAgentError || event.error);
      appendBlock({ kind: "notice", level: "error", text: hint.text, errorDetails: hint.details, action: { label: hint.label, kind: hint.action } });
    }
  }
}

function handleAgentSettledEvent(__sf, eventFile, event, runStartedAt) {
  if (typeof removePendingAssistantBlock === "function") removePendingAssistantBlock();
  if (window.Worktrees) Worktrees.refresh(400);
  if (window.PlanMode) PlanMode.settle();
  if (window.ArtifactDock) ArtifactDock.onRunEnd();
  const aborted = abortRequested || !!event.aborted || runSummary?.lastStopReason === "aborted";
  const failed = !!(agentErrors.get(eventFile) || event.error || (runSummary && runSummary.lastStopReason === "error"));
  setRequestStatus(failed ? "error" : aborted ? "aborted" : "completed", {
    runId: null,
    error: failed ? (agentErrors.get(eventFile) || event.error || "请求失败") : null,
  });
  setStreaming(false);
  setRunPhase(null);
  if (typeof updateAcpSwarmToggle === "function") updateAcpSwarmToggle();
  finalizeRunStats({ aborted, error: failed });
  const hadActivity = runHadActivity;
  finalizeSettledTurnPresentation();
  runHadActivity = false;
  abortRequested = false;
  if (hadActivity && typeof announceChatStatus === "function") {
    announceChatStatus(failed ? "请求失败，可查看详情或重试" : aborted ? "回答已停止" : "回答已完成");
  }
  // 任务完成是唯一的「完成通知」入口：提示音 + 通知中心 + 系统通知。
  if (hadActivity && !aborted) notifyDone();
  if (hadActivity) {
    const sessionTitle = sessionTitleOf(__sf);
    recordTaskDone({
      file: __sf,
      sessionFile: __sf,
      sessionTitle,
      aborted,
      error: failed && (agentErrors.get(eventFile) || event.error || true),
      preview: failed ? "" : lastAssistantPreview(),
      durationMs: runStartedAt ? Date.now() - runStartedAt : undefined,
    });
  }
  refreshStats();
  refreshGitButton();
  agentErrors.delete(eventFile);
  refreshSessionsDebounced();
  handleQueueOnSettle(aborted || failed, __sf);
  // 当前会话完成但其标签未激活（正在看 Git/数据库页）→ 标签打未读点
  if (__sf && window.WorkspaceTabs) WorkspaceTabs.markDone(__sf);
  if (SMOKE) {
    const assistant = state.blocks.find((b) => b.kind === "assistant");
    console.log(`[smoke] settled, blocks=${state.blocks.length}, streamed=${JSON.stringify(messageText((assistant || {}).message || {}))}`);
  }
}

function handleAutoRetryFailedEvent() {
  if (window.ArtifactDock) ArtifactDock.onRunEnd();
  // 恢复 prompt 未能发出时，刚才的错误就是最终结果，必须重新展示。
  if (state.retryArtifact && !state.blocks.includes(state.retryArtifact)) appendBlock(state.retryArtifact);
  state.retryArtifact = null;
  setRequestStatus("error", { runId: null, error: "自动续跑失败" });
  setStreaming(false);
  setRunPhase(null);
  if (typeof updateAcpSwarmToggle === "function") updateAcpSwarmToggle();
  finalizeRunStats({ error: true });
  finalizeSettledTurnPresentation();
  runHadActivity = false;
  refreshStats();
  refreshSessionsDebounced();
}

function matchOptimisticUserBlock(rawText, clientMessageId, list = state.pendingUserBlocks, file = state.activeFile) {
  if (!Array.isArray(list) || !list.length) return null;
  const idx = list.findIndex((b) => b && b.__file === file && !b.visionPending &&
    (clientMessageId && b.clientMessageId ? b.clientMessageId === clientMessageId : b.rawText === rawText));
  if (idx < 0) return null;
  const [matched] = list.splice(idx, 1);
  return matched;
}

function handleMessageStartEvent(event, meta = {}) {
  const message = event.message;
  if (!message) return;
  if (message.role === "user") {
    const rawText = messageText(message).trim();
    if (isAutoContinueMessage(rawText)) {
      if (!state.retryArtifact) removeRetryError(state.blocks);
      state.retryArtifact = null;
      return;
    }
    const parsed = parseUserMessage(rawText);
    const text = parsed.text;
    state.retryArtifact = null;
    state.activeMsgCount++;
    closeCurrentActivityGroup();
    const images = messageImages(message);
    if (text || images.length || parsed.databaseReferences.length || parsed.contextReferences.length) {
      collapseDeferredTurnProcesses();
      // 若已有乐观预渲染的用户消息块，原位对齐为服务端确认版本，绝不生成两条相同用户消息。
      const optimistic = matchOptimisticUserBlock(rawText, meta.clientMessageId)
        || matchOptimisticUserBlock(rawText, meta.clientMessageId, state.pendingVisionBlocks);
      let userBlock;
      if (optimistic && state.blocks.includes(optimistic)) {
        const preserveContent = !optimistic.__local && optimistic.rawText === rawText && optimistic.text === text &&
          (optimistic.images?.length || 0) === images.length &&
          images.every((img, i) => img.data === optimistic.images[i].data && img.mimeType === optimistic.images[i].mimeType);
        optimistic.text = text;
        optimistic.rawText = rawText;
        optimistic.images = images;
        optimistic.databaseRefs = parsed.databaseReferences;
        optimistic.contextRefs = parsed.contextReferences;
        optimistic.entryId = message.__historyEntryId || optimistic.entryId || null;
        optimistic.ts = message.timestamp || optimistic.ts || null;
        optimistic.status = "completed";
        optimistic.__optimistic = false;
        optimistic.__local = false;
        rerenderUserBlock(optimistic, { preserveContent });
        if (!preserveContent) syncTurnNavigation();
        userBlock = optimistic;
      } else {
        userBlock = {
          kind: "user", text, rawText, images,
          databaseRefs: parsed.databaseReferences, contextRefs: parsed.contextReferences,
          entryId: message.__historyEntryId || null,
          ts: message.timestamp || null,
          status: "completed",
        };
        appendBlock(userBlock);
        if (state.activeFile && typeof upsertSessionEntry === "function") {
          const snippet = extractUserTitleSnippet(message);
          upsertSessionEntry({
            file: state.activeFile,
            cwd: state.cwd || "",
            title: snippet,
            backend: state.session?.backend || "",
            mtime: Number.isFinite(message.timestamp) ? message.timestamp : Date.now(),
            touch: true,
            render: true,
          });
          if (typeof refreshSessionsDebounced === "function") refreshSessionsDebounced();
        }
      }
      // steer 插队提问：上一段统计先定格，再为本问题另起一段
      if (runSummary && runSummary.statsBlock && !runSummary.statsBlock.finalized) finalizeRunStats({});
      newRunStatsBlock(userBlock);
      refreshRunMetrics(); // 轮次 +1，指标行立即跟上
    }
  } else if (message.role === "assistant") {
    // 已收到下一次模型消息，说明恢复 prompt 确实启动；旧错误不再需要回滚。
    state.retryArtifact = null;
    state.activeMsgCount++;
    // 若上一条流式助手块尚未收到 message_end 就开启了下一条，先收口旧块，避免双流式占位重叠。
    if (state.currentAssistant && state.currentAssistant.streaming && !state.currentAssistant.frozen) {
      const prev = state.currentAssistant;
      prev.streaming = false;
      if (typeof flushScheduledRender === "function") flushScheduledRender(prev);
      state.currentAssistant = null;
    }
    // 首条助手消息产生时 pi 才把会话文件落盘 → 尽快刷新列表换成真实数据
    if (typeof hasPendingStub === "function" ? hasPendingStub(state.activeFile) : pendingStubs.has(state.activeFile)) refreshSessionsDebounced();
    noteRunStepStart(); // 一步一个助手消息：tok/s 的计时起点
    const upgraded = typeof upgradePendingAssistantBlock === "function"
      ? upgradePendingAssistantBlock(message, meta)
      : null;
    if (upgraded) {
      if (typeof syncPendingAssistantPhase === "function") {
        syncPendingAssistantPhase(state.runPhase || "thinking");
      }
      if (Array.isArray(message.content) ? message.content.length > 0 : !!message.content) {
        rerenderBlock(upgraded, { scroll: false });
      }
    } else {
      const block = newAssistantBlock(message, true);
      block.runId = meta.runId || state.request?.runId || null;
      block.status = "streaming";
      state.currentAssistant = block;
      appendBlock(block);
    }
    refreshRunMetrics(); // 步数 +1
  }
}

function assistantContentCharLength(message) {
  if (!message || !Array.isArray(message.content)) return 0;
  let total = 0;
  for (const part of message.content) {
    if (!part) continue;
    if (typeof part.text === "string") total += part.text.length;
    else if (typeof part.thinking === "string") total += part.thinking.length;
  }
  return total;
}

function handleMessageUpdateEvent(event, meta = {}) {
  const assistantEv = event && event.assistantMessageEvent;
  const eventDelta = assistantEv && typeof assistantEv.delta === "string"
    ? assistantEv.delta.length
    : 0;
  let block = state.currentAssistant;
  if (block && block.frozen) return;
  // 增量事件已自带 delta 长度时免扫描整条历史文本，避免每帧 O(N) 字符累加。
  const prevLen = eventDelta > 0 ? 0 : (block ? assistantContentCharLength(block.message) : 0);
  let message = event.message;
  if (!message && block) message = AssistantStream.apply(block.message, assistantEv);
  if (!message && !block && assistantEv) {
    // 中途切入流式会话，漏掉了 message_start：建空壳累积增量，
    // message_end 会用完整消息替换；否则整段输出永久丢失。
    message = AssistantStream.apply({ role: "assistant", content: [] }, assistantEv);
    state.activeMsgCount++;
  }
  const deltaChars = eventDelta > 0
    ? eventDelta
    : Math.max(0, assistantContentCharLength(message) - prevLen);
  noteRunStepDelta(deltaChars); // 首个增量决定 tok/s 的计时窗口，并驱动流式实时估算速率
  if (!message || message.role !== "assistant") return;
  if (!block) {
    const upgraded = typeof upgradePendingAssistantBlock === "function"
      ? upgradePendingAssistantBlock(message, meta)
      : null;
    if (upgraded) {
      block = upgraded;
    } else {
      block = newAssistantBlock(message, true);
      block.runId = meta.runId || state.request?.runId || null;
      block.status = "streaming";
      state.currentAssistant = block;
      appendBlock(block);
    }
  } else {
    block.message = message;
  }
  // 工具参数不进入助手正文。仍逐片更新 Artifact/方案预览；整帧快照可能附带正文，照常渲染。
  const evType = assistantEv?.type;
  if (!event.message && typeof evType === "string" && evType.startsWith("toolcall_")) {
    forwardArtifactToolCall(message, assistantEv);
    return;
  }
  const suppressAcpThinking = typeof isAcpQuietThinkingSession === "function"
    ? isAcpQuietThinkingSession()
    : (typeof isAcpThinkingSuppressed === "function" && isAcpThinkingSuppressed());
  // 一旦确认已有可见正文，缓存到 block 上，避免后续高频流式分片反复正则扫描整段正文（O(N²) → O(1)）。
  let hasVisibleProse = !!block.hasVisibleProse;
  if (!hasVisibleProse && evType !== "thinking_start" && evType !== "thinking_delta" && evType !== "thinking_end") {
    hasVisibleProse = !!PiThinkingFilter.visibleMessageText(message).trim();
    if (hasVisibleProse) block.hasVisibleProse = true;
  }
  if (!suppressAcpThinking && !hasVisibleProse
      && (evType === "thinking_start" || evType === "thinking_delta")
      && typeof setRunPhase === "function" && state.runPhase !== "thinking") {
    setRunPhase("thinking");
  }
  if (hasVisibleProse && (evType === "text_start" || evType === "text_delta") && typeof setRunPhase === "function" && state.runPhase !== "responding") {
    setRunPhase("responding");
  }
  if (hasVisibleProse && !block.firstChunkMarked && window.__piChatPerf) {
    block.firstChunkMarked = true;
    window.__piChatPerf.markServerFirstChunk();
  }
  const closesActivity = typeof assistantClosesActivityGroup === "function"
    ? assistantClosesActivityGroup(message, { hasVisibleProse })
    : (!!hasVisibleProse || ["error", "aborted"].includes(message?.stopReason));
  if (!block.activityBoundaryApplied && closesActivity) {
    closeCurrentActivityGroup();
    block.activityBoundaryApplied = true;
  }
  forwardArtifactToolCall(message, assistantEv);
  // 首段可读文字或首段原生思考到达立即同步刷出（零额外 rAF 帧延迟），后续高频分片合并到下一帧渲染。
  const firstProse = hasVisibleProse && !block.firstVisibleRendered;
  const firstThinking = !suppressAcpThinking && evType === "thinking_delta" && !block.firstThinkingRendered;
  if (firstThinking) block.firstThinkingRendered = true;
  scheduleRender(block, { immediate: firstProse, sync: firstProse || firstThinking });
}

function handleMessageEndEvent(event) {
  let message = event.message;
  if (!message) return;
  if (message.role === "assistant") {
    let block = state.currentAssistant;
    if (block && block.frozen) return;
    trackAssistantEnd(message); // 无论块是否存在（迟连接漏 start）都累计本轮成本
    let hasVisibleProse = !!PiThinkingFilter.visibleMessageText(message).trim();
    // 若服务端下发中断/错误终态消息但 content 为空，保留已流式渲染的部分正文，绝不清空用户已看到的文字。
    if (block && ["aborted", "error"].includes(message.stopReason) && !hasVisibleProse && block.message) {
      const prevProse = !!PiThinkingFilter.visibleMessageText(block.message).trim();
      if (prevProse) {
        message = { ...message, content: block.message.content };
        hasVisibleProse = true;
      }
    }
    const visible = assistantMessageVisible(message, { hasVisibleProse });
    const closesActivity = typeof assistantClosesActivityGroup === "function"
      ? assistantClosesActivityGroup(message, { hasVisibleProse })
      : (!!hasVisibleProse || ["error", "aborted"].includes(message?.stopReason));
    // 活动批次打开期间的纯思考过渡步骤静默并入该批次，防止工具继续追加后在底部留下错位孤立「已思考」。
    const absorbedIntoActivity = !!(visible && !closesActivity && state.currentActivityGroup);
    if (absorbedIntoActivity) {
      const thinkingNote = (message.content || [])
        .filter((part) => part && part.type === "thinking" && !part.redacted && String(part.thinking || "").trim())
        .map((part) => String(part.thinking || "").trim())
        .join("\n\n");
      if (thinkingNote) (state.currentActivityGroup.absorbedThinking ||= []).push(thinkingNote);
    }
    if (!block && visible && !absorbedIntoActivity) {
      // 漏掉了 message_start（如中途切入流式会话）：用完整消息建块，否则输出永久丢失。
      block = newAssistantBlock(message, false);
      state.activeMsgCount++;
      state.currentAssistant = block;
      appendBlock(block);
    }
    if (block) {
      const stepStartedAt = typeof runMetricsState !== "undefined" ? runMetricsState.stepStartedAt : null;
      const firstDeltaAt = typeof runMetricsState !== "undefined" ? runMetricsState.firstDeltaAt : null;
      const nowMs = Date.now();
      const firstTokenMs = Number.isFinite(event.firstTokenMs)
        ? event.firstTokenMs
        : Number.isFinite(message.acpTiming?.firstTokenMs)
          ? message.acpTiming.firstTokenMs
          : (stepStartedAt && firstDeltaAt && firstDeltaAt >= stepStartedAt ? firstDeltaAt - stepStartedAt : null);
      const durationMs = Number.isFinite(event.totalDurationMs)
        ? event.totalDurationMs
        : Number.isFinite(message.acpTiming?.totalDurationMs)
          ? message.acpTiming.totalDurationMs
          : (stepStartedAt && nowMs >= stepStartedAt ? nowMs - stepStartedAt : null);
      block.message = message;
      block.streaming = false;
      block.stopReason = message.stopReason;
      block.status = message.stopReason === "error" ? "error" : message.stopReason === "aborted" ? "aborted" : "completed";
      block.usage = message.usage;
      if (absorbedIntoActivity) block.absorbedIntoActivity = true;
      if (firstTokenMs != null) block.firstTokenMs = firstTokenMs;
      if (durationMs != null) block.durationMs = durationMs;
      if (window.PiRunMetrics && typeof PiRunMetrics.getTurnTelemetry === "function") {
        block.runStats = PiRunMetrics.getTurnTelemetry(block);
      } else {
        block.runStats = { firstTokenMs, durationMs, tokPerSec: null, totalTokens: null };
      }
      const hasToolCallPart = Array.isArray(message.content) && message.content.some((part) => part && part.type === "toolCall");
      if (runSummary && runSummary.statsBlock) {
        const sb = runSummary.statsBlock;
        if (hasToolCallPart) sb.hasTools = true;
        if (firstTokenMs != null && sb.firstTokenMs == null) sb.firstTokenMs = firstTokenMs;
        if (durationMs != null) {
          sb.durationMs = (sb.durationMs || 0) + durationMs;
          sb.llmDurationMs = (sb.llmDurationMs || 0) + durationMs;
        }
        if (block.runStats?.tokPerSec != null) sb.tokPerSec = block.runStats.tokPerSec;
        if (block.runStats?.inputTokens != null) sb.inputTokens = (sb.inputTokens || 0) + block.runStats.inputTokens;
        if (block.runStats?.outputTokens != null) sb.outputTokens = (sb.outputTokens || 0) + block.runStats.outputTokens;
        if (block.runStats?.totalTokens != null) sb.totalTokens = (sb.totalTokens || 0) + block.runStats.totalTokens;
      }
      if (state.turnSources && state.turnSources.length && hasVisibleProse) {
        block.sources = window.PiChatSources
          ? PiChatSources.mergeSourceList([...(block.sources || []), ...state.turnSources])
          : state.turnSources.slice();
      }
      if (visible && !absorbedIntoActivity) {
        flushScheduledRender(block);
      } else {
        pendingRenders.delete(block);
        const index = state.blocks.indexOf(block);
        if (index >= 0) state.blocks.splice(index, 1);
        if (block.el) block.el.remove();
      }
      state.currentAssistant = null;
    }
    if (closesActivity && (!block || !block.activityBoundaryApplied)) {
      closeCurrentActivityGroup();
      if (block) block.activityBoundaryApplied = true;
    }
    // 迟连接时补齐未收到 start 事件的工具记录；可见文本后的调用归入新批次。
    for (const part of message.content || []) {
      if (part?.type === "toolCall" && part.id && !state.toolBlocks.has(part.id)) {
        const toolBlock = toolBlockFromCall(part, message.timestamp);
        state.toolBlocks.set(part.id, toolBlock);
        if (isPlanCardBlock(toolBlock)) {
          closeCurrentActivityGroup();
          appendBlock(toolBlock);
        } else appendToolBlock(toolBlock, { startedAt: message.timestamp });
      }
    }
    // 每条助手消息落地即结算本步实测速度，并刷新 token/上下文统计，
    // 不必等整轮 agent_settled（一轮可能跑很久，期间一直显示旧值）
    noteRunStepEnd(message.usage, {
      modelId: message.model || null,
      firstTokenMs: event.firstTokenMs,
      totalDurationMs: event.totalDurationMs,
    });
    refreshStats();
    // 消息落地时复查文件 chip：轮次中「待生成」的文件此刻一般已写完，
    // 之前降级为普通样式的引用可升级为可点击 chip
    recheckUnresolvedFileChips();
  } else if (message.role === "toolResult") {
    if (message.usage) {
      const total = message.usage.cost?.total || 0;
      if (runSummary?.statsBlock) runSummary.statsBlock.cost += total;
      refreshStats();
    }
    const parent = message.toolCallId ? state.toolBlocks.get(message.toolCallId) : null;
    if (parent) {
      let dirty = false;
      if (typeof restoreToolResultMeta === "function") {
        const prevExit = parent.exitCode;
        const prevTitle = parent.title;
        const prevTarget = parent.target;
        restoreToolResultMeta(parent, message);
        dirty = parent.exitCode !== prevExit || parent.title !== prevTitle || parent.target !== prevTarget;
      }
      if (message.nestedCalls) {
        restoreNestedCalls(parent, message.nestedCalls);
        if (typeof markSessionFileChangesDirty === "function") markSessionFileChangesDirty();
        dirty = true;
      }
      if (dirty) rerenderBlock(parent, { scroll: false });
    }
  }
}

function handleToolExecutionStartEvent(event) {
  if (typeof removePendingAssistantBlock === "function") removePendingAssistantBlock();
  if (runSummary && runSummary.statsBlock) runSummary.statsBlock.hasTools = true;
  let block = state.toolBlocks.get(event.toolCallId);
  if (!block) {
    block = { kind: "tool", toolCallId: event.toolCallId };
    state.toolBlocks.set(event.toolCallId, block);
  }
  block.name = event.toolName;
  block.args = event.args && typeof event.args === "object" ? { ...event.args } : {};
  mergeToolEventMeta(block, event);
  block.status = "running";
  block.startedAt = Date.now(); // 计时
  block.lastActivityAt = block.startedAt;
  block.duration = null;
  block.output = "";
  block.details = null;
  block.streaming = false;
  if (event.parentToolCallId) {
    let parent = state.toolBlocks.get(event.parentToolCallId);
    if (!parent) {
      parent = { kind: "tool", toolCallId: event.parentToolCallId, name: "codemode", status: "running", args: {} };
      state.toolBlocks.set(parent.toolCallId, parent);
      appendToolBlock(parent, { startedAt: block.startedAt });
    }
    block.parentTool = parent;
    (parent.nestedTools ||= []).push(block);
    rerenderBlock(parent, { scroll: false });
  } else if (isPlanCardBlock(block)) {
    // 方案卡片不并入「已执行 N 项操作」：单独一块，后续操作另起一批
    if (!block.el) {
      closeCurrentActivityGroup();
      appendBlock(block);
    } else rerenderBlock(block, { scroll: false });
  } else if (!block.group) appendToolBlock(block, { startedAt: block.startedAt });
  else rerenderBlock(block, { scroll: false });
  if (isArtifactTool(block.name) && window.ArtifactDock) ArtifactDock.onToolStart(block);
  updateRunIndicator();
  scrollToBottom(false, { fromStream: true });
}

function handleToolExecutionUpdateEvent(event) {
  const block = state.toolBlocks.get(event.toolCallId);
  if (!block) return;
  block.lastActivityAt = Date.now();
  const metaChanged = mergeToolEventMeta(block, event);
  if (event.partialResult != null) {
    block.output = resultText(event.partialResult);
    block.details = (event.partialResult && event.partialResult.details) || block.details;
  }
  // 将 .tool-output DOM 写入合并到 rAF，并用 Text.appendData 零重排追加。
  scheduleToolOutputFlush(block);
  // 命令行内只有命令预览，逐段输出不必重建整行；但若 ACP 补发了迟到 args/title/locations 或非 bash 工具，则按帧合并渲染。
  if (block.name !== "bash" || metaChanged) scheduleRender(block);
  updateRunIndicator();
}

function handleToolExecutionEndEvent(event, meta = {}) {
  const block = state.toolBlocks.get(event.toolCallId);
  if (!block) return;
  pendingToolOutputBlocks.delete(block);
  const endedAt = Date.now();
  if (block.startedAt) block.duration = (endedAt - block.startedAt) / 1000;
  mergeToolEventMeta(block, event);
  block.output = resultText(event.result);
  block.images = resultImages(event.result);
  block.details = (event.result && event.result.details) || block.details || null;
  block.exitCode = event.exitCode ?? (event.result && (event.result.exitCode ?? event.result.exit_code)) ?? block.exitCode;
  block.cancelled = !!(event.result && event.result.cancelled);
  const logicalError = !!event.isError || !!(block.details && block.details.error);
  block.status = logicalError ? "error" : "done";
  // 登记真实工具来源（优先使用主进程随事件下发的稳定 sourceId，缺失时由工具块提取）
  if (!logicalError && window.PiChatSources) {
    const incoming = Array.isArray(meta.sources) && meta.sources.length
      ? meta.sources
      : PiChatSources.extractFromToolBlock(block);
    if (incoming.length) {
      const registered = PiChatSources.sessionRegistry.register(incoming);
      state.turnSources = PiChatSources.mergeSourceList([...(state.turnSources || []), ...registered]);
    }
  }
  if (block.group && (block.group.endedAt == null || endedAt > block.group.endedAt)) block.group.endedAt = endedAt;
  if (isTodoTool(event.toolName) && !logicalError) applyTodoDetails(block.details);
  if (isArtifactTool(block.name) && window.ArtifactDock) ArtifactDock.onToolEnd(block);
  else if (window.Worktrees && /^(edit|write|apply_patch|bash)$/.test(block.name || "")) Worktrees.refresh(600);
  if (/^(edit|write|apply_patch)$/.test(block.name || "") && typeof markSessionFileChangesDirty === "function") {
    markSessionFileChangesDirty();
  }
  pendingRenders.delete(block);
  rerenderBlock(block, { scroll: false });
  updateRunIndicator();
  scrollToBottom(false, { fromStream: true });
}

function handleCompactionCacheStatsEvent(event) {
  if (!compactionCachePending || !event.stats) return;
  compactionCachePending = false;
  const s = event.stats;
  if (s.cacheRate < 0.3) return; // 本来就没什么缓存命中，不打扰
  const pct = Math.round(s.cacheRate * 100);
  const perRound = s.costTotal / Math.max(1, s.requests);
  const extra = perRound > 0 ? `，压缩后每轮约多付 ${fmtMoneyShort(perRound)}` : "";
  appendBlock({
    kind: "notice",
    level: "warn",
    text: `本次压缩将丢弃约 ${pct}% 的缓存命中（最近 ${s.requests} 轮）${extra}`,
    action: { label: "跳过本次压缩", command: { type: "abort_compaction" } },
  });
}

function handleCompactionEndEvent(event) {
  compactionCachePending = false;
  setRunPhase(state.isStreaming ? "thinking" : null);
  if (typeof updateAcpSwarmToggle === "function") updateAcpSwarmToggle();
  setStatusEntry("compaction", null);
  if (event.result) {
    appendBlock({
      kind: "notice",
      text: `上下文已压缩 · ${fmtTokens(event.result.tokensBefore)} → ${fmtTokens(event.result.estimatedTokensAfter)} tokens`,
      level: "",
    });
  } else if (event.aborted) {
    appendBlock({ kind: "notice", text: "上下文压缩已取消", level: "warn" });
  } else if (event.errorMessage || event.error) {
    appendBlock({ kind: "notice", text: `上下文压缩失败：${event.errorMessage || errorText(event.error)}`, level: "error" });
  }
  refreshStats();
}

/** 重读当前账号的列表和主题；已打开的会话由主进程保留，不替换正在输入的内容。 */
async function refreshSyncedLibrary() {
  await refreshSessions();
  const result = await api.getAppearance();
  if (!result.ok) throw new Error(result.error);
  hydrateAppearance(result.appearance);
}

function handleEvent(raw) {
  if (!raw || typeof raw !== "object") return;
  if (raw.type === "__event_batch__" && Array.isArray(raw.events)) {
    for (let i = 0; i < raw.events.length; i++) handleEvent(raw.events[i]);
    return;
  }
  const {
    __sf,
    __runId,
    __eventSeq,
    __clientMessageId,
    __sources,
    ...event
  } = raw;
  const eventFile = __sf || state.activeFile;

  // 后台/前台会话产生新内容时失效热切换缓存，避免回到该会话看到旧快照。
  if (eventFile && typeof invalidateHotSessionCache === "function" &&
      ["agent_start", "message_start", "message_end", "agent_settled"].includes(event.type)) {
    invalidateHotSessionCache(eventFile);
  }

  // 事件序号去重：重连或重复回放时丢弃已消费过的旧事件。
  if (Number.isInteger(__eventSeq) && eventFile && state.lastEventSeqByFile) {
    const prevSeq = state.lastEventSeqByFile.get(eventFile) || 0;
    if (__eventSeq <= prevSeq) return;
    state.lastEventSeqByFile.set(eventFile, __eventSeq);
  }

  // 用户主动停止后的迟到事件防线：按 __runId 拦截被停止的旧轮次；
  // 若新用户消息或新的未拦截 __runId 到达（含 ACP steer 续跑），主动解除 aborted 拦截。
  const isNewUserStart = event.type === "message_start" && event.message?.role === "user";
  const isFreshRunId = !!(__runId && (!state.suppressedRunIds || !state.suppressedRunIds.has(__runId)));
  if (event.type !== "agent_start" && !isNewUserStart && event.type !== "session_meta_update" && !String(event.type || "").startsWith("__")) {
    if (__runId && state.suppressedRunIds && state.suppressedRunIds.has(__runId)) return;
    if (
      (!__sf || __sf === state.activeFile) &&
      state.request?.status === "aborted" &&
      !isFreshRunId &&
      ["message_start", "message_update", "message_end", "tool_execution_start", "tool_execution_update", "tool_execution_end", "agent_end", "agent_settled"].includes(event.type)
    ) {
      return;
    }
  }
  if ((!__sf || __sf === state.activeFile) && state.request?.status === "aborted" && (isNewUserStart || isFreshRunId)) {
    setRequestStatus("streaming", { runId: __runId || state.request?.runId || null, error: null });
    if (!state.isStreaming) setStreaming(true);
  }

  // 在计时、队列、通知及工具状态清理前统一排除重试和上一轮迟到的结束事件。
  if (event.type === "agent_settled" && (event.autoRetryPending || event.willRetry)) return;
  if ((event.type === "agent_end" || event.type === "agent_settled") && eventFile === state.activeFile &&
      __runId && state.request.runId && __runId !== state.request.runId) return;

  // 计时用的开始时间在这里就要取出来：下面的清账会把 runStarts 里的记录删掉。
  const runStartedAt = __sf && event.type === "agent_settled" ? state.runStarts.get(__sf) : undefined;

  // 按会话记录运行开始时间（先于前/后台过滤：后台会话的起止也要记账，
  // 这样切换到正在运行的会话时，「工作中」计时接着走而不是从 0 重来）
  if (__sf) {
    if (event.type === "agent_start" && !state.runStarts.has(__sf)) state.runStarts.set(__sf, Date.now());
    else if (event.type === "agent_settled" || event.type === "auto_retry_failed" || event.type === "__rpc_exit__") {
      state.runStarts.delete(__sf);
    }
  }

  const eventPhase = resolveEventPhase(event);
  if (eventPhase && (!__sf || __sf === state.activeFile)) setRunPhase(eventPhase);
  if (event.type === "agent_start") agentErrors.delete(eventFile);
  if (event.type === "agent_end" && event.error && !event.willRetry && !event.autoRetryPending) {
    agentErrors.set(eventFile, typeof event.error === "string" ? event.error : event.error.message || String(event.error));
  }

  // 重启恢复结果由主进程事件推送（app:init 不再等恢复完成）：
  // 响应与事件两条路径共用本函数，重复到达只提示一次。
  if (event.type === "__restart_recovery__") { applyRestartRecovery(event); return; }

  if (event.type === "__sync_applied__") {
    refreshSyncedLibrary().catch(error => showErrorToast("刷新同步内容失败", error.message));
    return;
  }

  if (event.type === "__full_access__" && !__sf) {
    state.fullAccess = event.enabled === true;
    updateCodexPermissions();
    window.dispatchEvent(new CustomEvent("pi:full-access", { detail: state.fullAccess }));
    return;
  }

  // 置顶列表与自动置顶开关跨窗口同步（主窗口、小窗、手机远程发消息共享同一份状态）。
  if (event.type === "__pin_state__") {
    if (typeof applyPinStateUpdate === "function") applyPinStateUpdate(event);
    return;
  }

  // 远程或后台会话新建/更新：立即在侧栏对齐条目并延迟刷新磁盘快照。
  if (event.type === "__sessions_changed__") {
    const changedFile = event.file || __sf;
    if (changedFile && typeof upsertSessionEntry === "function") {
      const existing = typeof findSessionByFile === "function" ? findSessionByFile(changedFile) : null;
      const run = lookupRunDetail(changedFile);
      const incomingTitle = [event.name, event.title, event.sessionName]
        .find((value) => typeof value === "string" && value.trim())?.trim() || "";
      if (run && incomingTitle && SESSION_TITLE_FALLBACK.has(String(run.title || "").trim())) {
        run.title = incomingTitle;
      }
      upsertSessionEntry({
        file: existing?.file || changedFile,
        cwd: event.cwd || existing?.cwd || run?.cwd || "",
        title: incomingTitle,
        name: typeof event.name === "string" ? event.name.trim() : "",
        backend: event.backend || existing?.backend || run?.backend || "",
        mtime: Number.isFinite(event.mtime) ? event.mtime : Date.now(),
        touch: true,
        forceTitle: !!(typeof event.name === "string" && event.name.trim()),
        render: true,
      });
    } else if (typeof renderSessionList === "function") {
      renderSessionList();
    }
    if (typeof refreshSessionsDebounced === "function") refreshSessionsDebounced();
    return;
  }

  // 会话元数据更新（如 Antigravity ACP 自动生成标题、模型/模式/思考级别/配置选项/蜂群模式切换）：前台与后台会话均实时更新。
  if (event.type === "session_meta_update") {
    const targetFile = __sf || event.file || state.activeFile;
    const isActive = sameSessionPath(targetFile, state.activeFile);
    const nextTitle = [event.name, event.title, event.sessionName]
      .find((value) => typeof value === "string" && value.trim())?.trim() || "";
    if (targetFile && nextTitle) {
      const existing = typeof findSessionByFile === "function" ? findSessionByFile(targetFile) : null;
      const run = lookupRunDetail(targetFile);
      if (run) run.title = nextTitle;
      if (typeof upsertSessionEntry === "function") {
        upsertSessionEntry({
          file: existing?.file || targetFile,
          cwd: event.cwd || existing?.cwd || run?.cwd || (isActive ? (state.cwd || "") : ""),
          title: nextTitle,
          name: nextTitle,
          backend: event.backend || existing?.backend || run?.backend || "",
          mtime: existing?.mtime || run?.startedAt || Date.now(),
          touch: false,
          forceTitle: true,
          render: true,
        });
      }
      if (isActive) {
        if (state.session) state.session = { ...state.session, sessionName: nextTitle };
        if (typeof els !== "undefined" && els?.sessionName && (typeof document === "undefined" || document.activeElement !== els.sessionName)) {
          els.sessionName.value = nextTitle;
        }
        if (typeof updateSessionIdentity === "function") updateSessionIdentity();
        if (typeof window !== "undefined" && window.WorkspaceTabs) window.WorkspaceTabs.render();
      }
    }
    if (isActive) {
      const patch = {};
      let pickerDirty = false;
      let modeDirty = false;
      if (typeof event.swarmMode === "boolean") patch.swarmMode = event.swarmMode;
      if (typeof event.backend === "string" && event.backend) patch.backend = event.backend;
      if (typeof event.acpMode === "string" && event.acpMode) {
        patch.acpMode = event.acpMode;
        modeDirty = true;
      }
      if (Array.isArray(event.acpModes)) {
        patch.acpModes = event.acpModes;
        modeDirty = true;
      }
      if (event.model && typeof event.model === "object") {
        patch.model = event.model;
        pickerDirty = true;
      }
      if (typeof event.thinkingLevel === "string" && event.thinkingLevel) {
        patch.thinkingLevel = event.thinkingLevel;
        pickerDirty = true;
      }
      if (Array.isArray(event.configOptions)) {
        patch.configOptions = event.configOptions;
        modeDirty = true;
        pickerDirty = true;
      }
      if (Object.keys(patch).length) {
        state.session = { ...(state.session || {}), ...patch };
      }
      if (Array.isArray(event.thinkingLevels) && event.thinkingLevels.length) {
        state.thinkingLevels = event.thinkingLevels;
        pickerDirty = true;
      }
      if (Array.isArray(event.commands)) {
        if (typeof window !== "undefined" && typeof window.updateAcpCommands === "function") {
          window.updateAcpCommands(event.commands);
        } else {
          state.commands = event.commands;
        }
      }
      if (typeof event.swarmMode === "boolean" && typeof updateAcpSwarmToggle === "function") {
        updateAcpSwarmToggle();
      }
      if (pickerDirty) {
        if (typeof rebuildModelPicker === "function") rebuildModelPicker();
        else if (typeof updatePickerLabels === "function") updatePickerLabels();
      }
      if ((modeDirty || pickerDirty) && typeof window !== "undefined" && typeof window.updateAcpModePicker === "function") {
        window.updateAcpModePicker();
      }
    }
    return;
  }

  // 用量是全局看板数据，后台会话的 usage 更新也必须穿透当前会话过滤。
  if (event.type === "__usage_updated__") {
    if (event.reason === "antigravity_acp_usage" && event.antigravityUsage) {
      state.lastAntigravityUsage = event.antigravityUsage;
      if (typeof window.onAntigravityUsageUpdated === "function") {
        window.onAntigravityUsageUpdated(event.antigravityUsage);
      }
    }
    if (window.UsagePanel) window.UsagePanel.onUsageUpdated(event);
    return;
  }

  // 后台探测刷新了外部模型目录（如 Antigravity ACP）：仅在内容确有变化时原地合并，避免无谓重绘模型选择器。
  if (event.type === "__models_updated__") {
    const incoming = Array.isArray(event.models) ? event.models : [];
    const providerId = typeof event.providerId === "string" ? event.providerId : "";
    const beforeSig = modelsCatalogSignature();
    if (event.kernels) state.kernels = event.kernels;
    if (event.providerNames && typeof event.providerNames === "object") {
      state.providerNames = { ...state.providerNames, ...event.providerNames };
    }
    if (event.providerMeta && typeof event.providerMeta === "object") {
      state.providerMeta = { ...state.providerMeta, ...event.providerMeta };
    }
    const retained = providerId
      ? state.models.filter((model) => model && model.provider !== providerId)
      : [...state.models];
    const seen = new Set(retained.map((model) => `${model.provider}/${model.id}`));
    for (const model of incoming) {
      if (!model || !model.provider || !model.id) continue;
      const key = `${model.provider}/${model.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      retained.push(model);
    }
    state.models = retained;
    const afterSig = modelsCatalogSignature();
    if (afterSig !== beforeSig && typeof rebuildModelPicker === "function") rebuildModelPicker();
    return;
  }

  // 已打开的子代理标签先接收结构化工具事件，后台父会话同样实时更新。
  if (["tool_execution_start", "tool_execution_update", "tool_execution_end"].includes(event.type) && window.SubagentPanel) {
    window.SubagentPanel.updateFromEvent(__sf || state.activeFile, event);
  }

  // 插话簿记先于后台过滤：后台会话的插话同样要出列或退回队列
  noteSteerEvent(eventFile, event);
  // 识图请求由 requestId 归属，切到其他会话后也必须完成回调。
  if (event.type === "__vision_stream__") return handleVisionStreamEvent(event);

  // 后台会话事件：不干扰当前视图；项目正在切换时 activeFile 为空，
  // 旧频道的迟到事件也必须走后台路径，不能写进新项目的空白页。
  if (__sf && __sf !== state.activeFile) {
    if (event.type === "message_start" && event.message?.role === "user") {
      const text = messageText(event.message).trim();
      const pending = matchOptimisticUserBlock(text, __clientMessageId, state.pendingVisionBlocks || [], __sf)
        || matchOptimisticUserBlock(text, __clientMessageId, state.pendingUserBlocks || [], __sf);
      if (pending) pending.status = "completed";
    }
    handleBackgroundSessionEvent(__sf, eventFile, event);
    return;
  }

  if (["agent_start", "message_start", "message_update", "tool_execution_start", "tool_execution_update", "tool_execution_end"].includes(event.type)) {
    state.runLastActivityAt = Date.now();
  }
  if (event.type === "tool_execution_start") liveToolCalls.add(event.toolCallId);
  if (event.type === "tool_execution_end") {
    liveToolCalls.delete(event.toolCallId);
    if (liveToolCalls.size) setRunPhase("tool");
  }
  if (["agent_start", "agent_settled", "__rpc_exit__"].includes(event.type)) liveToolCalls.clear();

  const meta = { runId: __runId || null, clientMessageId: __clientMessageId || null, sources: __sources || null };

  switch (event.type) {
    case "__remote_settings__":
      if (sameSessionPath(__sf, state.activeFile)) {
        if (event.speedOnly) {
          state.session = { ...state.session, fastMode: event.fastMode };
          if (typeof updateChatGPTFastToggle === "function") updateChatGPTFastToggle();
          return;
        }
        if (event.swarmOnly) {
          state.session = { ...state.session, swarmMode: event.swarmMode === true };
          if (typeof updateAcpSwarmToggle === "function") updateAcpSwarmToggle();
          return;
        }
        state.session = {
          ...state.session,
          model: event.model,
          thinkingLevel: event.thinkingLevel,
          fastMode: event.fastMode,
          ...(typeof event.swarmMode === "boolean" ? { swarmMode: event.swarmMode } : {}),
          permissionMode: event.permissionMode,
          acpMode: event.acpMode,
          selectionError: null,
        };
        if (Array.isArray(event.levels)) state.thinkingLevels = event.levels;
        state.autoThinking = false;
        rebuildModelPicker();
      }
      return;
    case "__openai_device_code__":
      toast("登录需要设备代码 " + (event.userCode || "未知") + "，已打开验证页面", "info", 120000);
      return;
    case "__pool_status__": applyRunningSessions(event.running || []); return;
    case "__rpc_exit__": handleRpcExitEvent(event); return;
    case "agent_start":
      if (window.ArtifactDock) ArtifactDock.onRunStart();
      state.turnSources = [];
      abortRequested = false;
      setRequestStatus("streaming", { runId: __runId || `run_${Date.now()}`, error: null });
      setStreaming(true);
      if (typeof updateAcpSwarmToggle === "function") updateAcpSwarmToggle();
      ensureRunSummary();
      return;
    case "agent_end":
      handleAgentEndEvent(eventFile, event);
      return;
    case "agent_settled":
      // agent_end 只结束低层 run；Pi 仍可能在此后处理队列、重试或压缩。运行态、计时与完成态都等 agent_settled。
      handleAgentSettledEvent(__sf, eventFile, event, runStartedAt);
      return;
    case "auto_retry_failed": handleAutoRetryFailedEvent(); return;
    case "message_start": handleMessageStartEvent(event, meta); return;
    case "message_update": handleMessageUpdateEvent(event, meta); return;
    case "message_end": handleMessageEndEvent(event); return;
    case "tool_execution_start": handleToolExecutionStartEvent(event); return;
    case "tool_execution_update": handleToolExecutionUpdateEvent(event); return;
    case "tool_execution_end": handleToolExecutionEndEvent(event, meta); return;
    case "queue_update":
      state.queue = { steering: event.steering || [], followUp: event.followUp || [] };
      renderQueueChips();
      return;
    case "compaction_start":
      setRunPhase("compacting");
      if (typeof updateAcpSwarmToggle === "function") updateAcpSwarmToggle();
      setStatusEntry("compaction", null);
      compactionCachePending = true;
      return;
    case "compaction_cache_stats": handleCompactionCacheStatsEvent(event); return;
    case "compaction_end": handleCompactionEndEvent(event); return;
    case "auto_retry_start":
      setRunPhase("retrying");
      setStatusEntry("retry", `第 ${event.attempt}/${event.maxAttempts} 次（${fmtDuration((event.delayMs || 0) / 1000)}后）…`);
      return;
    case "auto_retry_end":
      if (state.isStreaming) setRunPhase("thinking");
      setStatusEntry("retry", null);
      if (event.success === false && event.finalError) {
        toast(`多次重试后仍失败：${event.finalError}`, "error", 9000);
      }
      return;
    case "summarization_retry_scheduled":
      setRunPhase("retrying");
      setStatusEntry("retry", `摘要 ${event.attempt}/${event.maxAttempts}…`);
      return;
    case "summarization_retry_finished":
      setStatusEntry("retry", null);
      return;
    case "acp_phase":
      if (event.phase === "connecting" || event.phase === "loading_session") {
        setRunPhase(event.phase);
      } else if (event.phase === "ready" && (state.runPhase === "connecting" || state.runPhase === "loading_session")) {
        setRunPhase(state.isStreaming ? "thinking" : null);
      }
      return;
    case "acp_plan_update": {
      const entries = Array.isArray(event.entries) ? event.entries : [];
      state.acpPlan = entries;
      if (typeof window !== "undefined" && typeof window.applyAcpPlanUpdate === "function") {
        window.applyAcpPlanUpdate(entries);
      }
      return;
    }
    case "acp_commands_update": {
      const commands = Array.isArray(event.commands) ? event.commands : [];
      if (typeof window !== "undefined" && typeof window.updateAcpCommands === "function") {
        window.updateAcpCommands(commands);
      } else {
        state.commands = commands;
        if (typeof slashVisible === "function" && slashVisible() && typeof updateSlashPopup === "function") {
          updateSlashPopup();
        }
      }
      return;
    }
    case "acp_context_usage":
      applyInlineAcpUsage(event);
      return;
    case "entry_appended":
      if (event.entry?.type === "usage") {
        if (!applyInlineAcpUsage(event.entry)) refreshStats();
      }
      return;
    case "acp_usage_progress":
      if (!applyInlineAcpUsage(event)) refreshStats();
      return;
    case "acp_usage_clear":
      return;
    case "extension_error":
      toast(`扩展出错：${event.error || "未知错误"}`, "error", 8000);
      return;
    case "extension_ui_request": handleExtensionUi(event); return;
    case "extension_ui_resolved": resolveExtensionUi(event.id); return;
    case "bash_execution_update": return; // v1 无内置终端
    default: return;
  }
}
