"use strict";

// ---------------------------------------------------------------------------
// 完成提示音（WebAudio 合成双音，无需音频文件）
// ---------------------------------------------------------------------------

let audioCtx = null;
let runHadActivity = false; // 本次运行产生过活动（区分加载回放，避免误响）
let abortRequested = false; // 用户主动中断时不播放提示音

function soundOn() {
  return localStorage.getItem("piDesktop.sound") !== "off"; // 默认开
}

function updateSoundButton() {
  const on = soundOn();
  els.btnSound.textContent = on ? "已开启" : "已关闭";
  els.btnSound.setAttribute("aria-pressed", String(on));
  els.btnSound.classList.toggle("muted", !on);
  PiTooltip.setText(els.btnSound, on ? "完成提示音：开（点击关闭）" : "完成提示音：关（点击开启）");
  els.btnSound.setAttribute("aria-label", on ? "完成提示音：开" : "完成提示音：关");
}

function playDoneChime() {
  if (!soundOn()) return;
  try {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    audioCtx = audioCtx || new AC();
    if (audioCtx.state === "suspended") audioCtx.resume();
    const t0 = audioCtx.currentTime + 0.02;
    // 两音上行「叮—咚」：A5 → D6
    [880, 1174.66].forEach((freq, i) => {
      const osc = audioCtx.createOscillator();
      const gain = audioCtx.createGain();
      osc.type = "sine";
      osc.frequency.value = freq;
      const t = t0 + i * 0.13;
      gain.gain.setValueAtTime(0.0001, t);
      gain.gain.exponentialRampToValueAtTime(0.22, t + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.45);
      osc.connect(gain);
      gain.connect(audioCtx.destination);
      osc.start(t);
      osc.stop(t + 0.5);
    });
  } catch {
    // 音频设备不可用时静默
  }
}

/** 任务完成提醒：提示音 + 窗口失焦时闪烁任务栏 */
function notifyDone() {
  playDoneChime();
  if (!document.hasFocus()) api.flashFrame();
}

els.btnSound.addEventListener("click", () => {
  localStorage.setItem("piDesktop.sound", soundOn() ? "off" : "on");
  updateSoundButton();
  if (soundOn()) playDoneChime(); // 开启时试听
});

// ---------------------------------------------------------------------------
// 流式 / 状态 UI
// ---------------------------------------------------------------------------

// --- 运行计时（pi CLI 的 Working... + 秒数） ---

const RUN_PHASE_LABELS = Object.freeze({
  connecting: "正在连接 Antigravity",
  loading_session: "正在恢复会话",
  sending: "正在发送",
  starting: "准备中",
  thinking: "思考中",
  responding: "正在生成回答",
  tool: "处理中",
  waiting: "等待操作",
  compacting: "压缩上下文",
  retrying: "重试中",
  finishing: "收尾中",
  background: "后台测试运行中",
});

function toTurnPhaseAttr(phase) {
  if (phase === "connecting") return "connecting";
  if (phase === "loading_session") return "loading_session";
  if (phase === "tool") return "tool";
  if (phase === "responding" || phase === "streaming") return "streaming";
  if ((phase === "sending" || !phase) && (state.projectConnecting || state.sessionPreparing)) return "connecting";
  return "thinking";
}

function syncPendingAssistantPhase(phase) {
  const attr = toTurnPhaseAttr(phase);
  const pending = state.pendingAssistantBlock;
  if (pending && pending.el) {
    pending.turnPhase = attr;
    if (pending.el.dataset.turnPhase !== attr) pending.el.dataset.turnPhase = attr;
    const labelEl = pending.phEl?.querySelector?.(".streaming-thought-label")
      || pending.el.querySelector?.(".streaming-thought-label");
    if (labelEl) {
      const next = runPhaseLabel(phase || (attr === "connecting" ? "connecting" : "thinking"));
      if (labelEl.textContent !== next) labelEl.textContent = next;
    }
  }
  const active = state.currentAssistant;
  if (active && active.streaming && active.el && active.el.dataset) {
    if (active.el.dataset.turnPhase !== attr) active.el.dataset.turnPhase = attr;
  }
}

function mountPendingAssistantShell({ file, clientMessageId = null, phase = "thinking" } = {}) {
  if (typeof document === "undefined") return null;
  removePendingAssistantBlock();
  const attr = toTurnPhaseAttr(phase);
  const block = {
    kind: "assistant",
    message: { role: "assistant", content: [] },
    streaming: true,
    status: "streaming",
    pendingTurn: true,
    turnPhase: attr,
    clientMessageId,
    __file: file,
  };
  state.pendingAssistantBlock = block;
  appendBlock(block, { reveal: true });
  if (block.el) {
    block.el.classList.remove("assistant-without-prose");
    block.el.classList.add("is-streaming", "is-pending-turn");
    block.el.dataset.turnPhase = attr;
    syncPendingAssistantPhase(phase);
  }
  return block;
}

function removePendingAssistantBlock(target = null) {
  const block = target || state.pendingAssistantBlock;
  if (!block) return;
  if (state.pendingAssistantBlock === block) state.pendingAssistantBlock = null;
  if (!block.pendingTurn) return;
  const idx = state.blocks.indexOf(block);
  if (idx >= 0) state.blocks.splice(idx, 1);
  if (block.el) block.el.remove();
}

function upgradePendingAssistantBlock(message, meta = {}) {
  const block = state.pendingAssistantBlock;
  if (!block || !block.pendingTurn || !state.blocks.includes(block)) return null;
  state.pendingAssistantBlock = null;
  block.pendingTurn = false;
  block.message = message;
  block.streaming = true;
  block.runId = meta.runId || state.request?.runId || null;
  block.status = "streaming";
  if (block.el) {
    block.el.classList.remove("is-pending-turn");
    block.el.classList.add("is-streaming");
    block.el.dataset.turnPhase = toTurnPhaseAttr(state.runPhase || "thinking");
  }
  state.currentAssistant = block;
  return block;
}

function mountOptimisticTurn(item, { file = state.activeFile, phase = "thinking", reveal = true } = {}) {
  const rawMessage = String(item.message || "").trim();
  const parsed = parseUserMessage(rawMessage);
  const optimisticUserBlock = {
    kind: "user",
    text: parsed.text || item.rawText || "",
    rawText: rawMessage,
    images: (item.images || []).map((img) => ({ mimeType: img.mimeType, data: img.data })),
    databaseRefs: parsed.databaseReferences,
    contextRefs: parsed.contextReferences,
    entryId: null,
    ts: Date.now(),
    clientMessageId: item.clientMessageId,
    status: "sending",
    __optimistic: true,
    __file: file,
  };
  closeCurrentActivityGroup();
  collapseDeferredTurnProcesses();
  appendBlock(optimisticUserBlock, { reveal });
  state.pendingUserBlocks = state.pendingUserBlocks || [];
  state.pendingUserBlocks.push(optimisticUserBlock);
  setRequestStatus("sending", { clientMessageId: item.clientMessageId, runId: null, error: null });
  setRunPhase(phase);
  const assistantBlock = mountPendingAssistantShell({
    file,
    clientMessageId: item.clientMessageId,
    phase,
  });
  optimisticUserBlock.__pendingAssistant = assistantBlock;
  if (window.__piChatPerf) window.__piChatPerf.markUiFeedback();
  const turn = { userBlock: optimisticUserBlock, assistantBlock };
  item.__optimisticTurn = turn;
  return turn;
}

function removeOptimisticTurn(turn) {
  if (!turn) return;
  if (turn.assistantBlock) removePendingAssistantBlock(turn.assistantBlock);
  if (turn.userBlock) removePendingUserBlock(turn.userBlock);
}

function rekeyOptimisticTurn(fromFile, toFile) {
  if (!toFile || fromFile === toFile) return false;
  let moved = false;
  for (const block of state.pendingUserBlocks || []) {
    if (block && block.__file === fromFile) {
      block.__file = toFile;
      moved = true;
    }
  }
  if (state.pendingAssistantBlock && state.pendingAssistantBlock.__file === fromFile) {
    state.pendingAssistantBlock.__file = toFile;
    moved = true;
  }
  return moved;
}

function setRequestStatus(status, patch = {}) {
  const prev = state.request || { status: "idle", runId: null, clientMessageId: null, error: null, updatedAt: 0 };
  const next = {
    ...prev,
    ...patch,
    status: status || "idle",
    updatedAt: Date.now(),
  };
  if (next.status === "idle" || next.status === "completed") next.error = null;
  state.request = next;
  const composerEl = document.getElementById("composer");
  if (composerEl) {
    composerEl.dataset.requestStatus = next.status;
    composerEl.classList.toggle("is-sending", next.status === "sending");
    composerEl.classList.toggle("is-streaming", next.status === "streaming" || !!state.isStreaming);
  }
  if (typeof updateSendEnabled === "function") updateSendEnabled();
  if (typeof updateRunIndicator === "function") updateRunIndicator();
  if (typeof updateSendButtonTip === "function") updateSendButtonTip();
  return next;
}

function runPhaseLabel(phase) {
  return RUN_PHASE_LABELS[phase] || "运行中";
}

function setRunPhase(phase, { startedAt = null } = {}) {
  state.runPhase = phase || null;
  if (typeof updateCodexPermissions === "function" && UiMenu.isOpen(els.permissionMenu)) updateCodexPermissions();
  if (startedAt) {
    state.runStarts.set(state.activeFile, startedAt);
    state.runStartedAt = startedAt;
  }
  syncPendingAssistantPhase(state.runPhase);
  refreshStreamingThought();
  updateRunIndicator();
  if (typeof updateChatScrollButton === "function") updateChatScrollButton(undefined, undefined, { phaseOnly: true });
}

function startRunTimer() {
  // 优先用该会话真实的运行开始时间：进程池重挂到正在运行的会话时，
  // 计时从原始起点继续，而不是重置为 0（消息耗时 runDuration 同理受益）
  state.runStartedAt = (state.activeFile && state.runStarts.get(state.activeFile)) || Date.now();
  updateRunIndicator();
  syncRunUiTimer(true);
}

function stopRunTimer() {
  syncRunUiTimer();
}

function applyBackgroundTasks(tasks) {
  state.backgroundTasks = Array.isArray(tasks)
    ? tasks.filter((task) => task && ["running", "cancelling"].includes(task.status)) : [];
  updateRunIndicator();
  syncRunUiTimer();
}

let runIndicatorParts = null;

function ensureRunIndicatorParts() {
  const root = els.streamingIndicator;
  if (runIndicatorParts && runIndicatorParts.root === root && runIndicatorParts.titleEl.parentNode) {
    return runIndicatorParts;
  }
  root.innerHTML =
    '<span class="run-spinner" aria-hidden="true"><svg viewBox="0 0 18 18"><circle class="run-spinner-track" cx="9" cy="9" r="6.5"/><path class="run-spinner-arc" d="M9 2.5A6.5 6.5 0 0 1 15.5 9"/></svg></span>' +
    '<div class="run-activity-body">' +
      '<div class="run-activity-title"><span class="run-activity-label"></span><span class="run-activity-time"></span></div>' +
      '<div class="run-activity-target" hidden></div>' +
      '<div class="run-activity-note" hidden></div>' +
    '</div>' +
    '<span class="run-activity-hint" aria-hidden="true" hidden><kbd>Esc</kbd><span>停止</span></span>';
  runIndicatorParts = {
    root,
    titleEl: root.querySelector(".run-activity-label"),
    timeEl: root.querySelector(".run-activity-time"),
    targetEl: root.querySelector(".run-activity-target"),
    noteEl: root.querySelector(".run-activity-note"),
    hintEl: root.querySelector(".run-activity-hint"),
  };
  return runIndicatorParts;
}

function collectActiveIndicatorTools() {
  if (!state.isStreaming) return [];
  const tools = [];
  const seen = new Set();
  const consider = (block) => {
    if (!block || seen.has(block) || block.parentTool) return;
    if (block.status === "running" || (block.status === "waiting" && block.group === state.currentActivityGroup)) {
      seen.add(block);
      tools.push(block);
    }
  };
  if (typeof liveToolCalls !== "undefined" && liveToolCalls && liveToolCalls.size && state.toolBlocks) {
    for (const id of liveToolCalls) consider(state.toolBlocks.get(id));
  }
  if (state.currentActivityGroup && Array.isArray(state.currentActivityGroup.items)) {
    for (const item of state.currentActivityGroup.items) consider(item);
  }
  return tools;
}

function updateRunIndicator() {
  const background = state.backgroundTasks || [];
  const reqStatus = state.request?.status || "idle";
  const isSending = reqStatus === "sending";
  const visible = state.sendPreparing || isSending || state.isStreaming || background.length > 0;
  els.streamingIndicator.classList.toggle("hidden", !visible);
  // 进度已经出现在输入框上方时，页脚只保留扩展、重试等额外状态。
  const footer = !visible && state.runPhase ? `${runPhaseLabel(state.runPhase)}…` : null;
  if ((state.statusEntries.get("agent") || null) !== footer) setStatusEntry("agent", footer);
  if (!visible) return;
  const now = Date.now();
  // 普通对话只显示整轮进度，避免每次读取文件时切换目标路径、重置计时。
  const tools = transcriptPolicy().showToolDetails ? collectActiveIndicatorTools() : [];
  const tool = tools[0];
  let label = state.sendPreparing && !state.isStreaming
    ? "正在准备会话…"
    : isSending && !state.isStreaming
      ? "已发送，等待首段内容…"
      : runPhaseLabel(state.runPhase);
  let target = "";
  let startedAt = state.isStreaming ? runSummary?.statsBlock?.startedAt || state.runStartedAt : isSending ? state.request?.updatedAt : null;
  let lastActivityAt = state.isStreaming ? state.runLastActivityAt || startedAt : null;
  if (tool && state.runPhase !== "waiting") {
    label = `等待工具结果 · ${toolRowLabel(tool.name)}${tools.length > 1 ? `（${tools.length} 项操作运行中）` : ""}`;
    target = toolKeyArg(tool.args, tool.name);
    startedAt = tool.startedAt || tool.group?.startedAt || startedAt;
    lastActivityAt = tool.lastActivityAt || state.runLastActivityAt || startedAt;
  } else if (!state.isStreaming && !state.sendPreparing && !isSending && background.length) {
    label = background[0].status === "cancelling" ? "后台测试取消中" : "后台测试运行中";
    if (background.length > 1) label += `（${background.length} 项）`;
    target = background[0].command || "";
    startedAt = background[0].startedAt;
    lastActivityAt = null;
  }
  const elapsed = startedAt ? `已运行 ${fmtDuration(Math.max(0, now - startedAt) / 1000)}` : "";
  const silent = lastActivityAt && now - lastActivityAt >= 10000 && state.runPhase !== "waiting";
  const note = silent ? `${fmtDuration((now - lastActivityAt) / 1000)} 暂无新输出，仍在等待结果`
    : background.length ? `${background.length} 项后台测试尚未结束，等待结果` : "";
  const canAbort = !!(state.isStreaming || isSending);
  const parts = ensureRunIndicatorParts();
  if (parts.titleEl.textContent !== label) parts.titleEl.textContent = label;
  if (parts.timeEl.textContent !== elapsed) parts.timeEl.textContent = elapsed;
  parts.targetEl.hidden = !target;
  if (parts.targetEl.textContent !== target) parts.targetEl.textContent = target;
  if (parts.targetEl.title !== target) parts.targetEl.title = target;
  parts.noteEl.hidden = !note;
  if (note && parts.noteEl.textContent !== note) parts.noteEl.textContent = note;
  parts.hintEl.hidden = !canAbort;
}

function setComposerPreparing(on) {
  state.sendPreparing = !!on;
  if (state.isStreaming) return;
  if (on) setRequestStatus("sending");
  else if (state.request?.status === "sending" && !state.pendingUserBlocks?.length) setRequestStatus("idle");
  updateRunIndicator();
  syncRunUiTimer(true);
}

function setStreaming(on) {
  state.isStreaming = on;
  if (on) {
    state.sendPreparing = false;
    setRequestStatus("streaming");
  } else if (state.request?.status === "streaming") {
    setRequestStatus("completed");
  }
  const composerEl = document.getElementById("composer");
  if (composerEl) composerEl.classList.toggle("is-streaming", !!on);
  updateSendEnabled();
  if (on) {
    runHadActivity = true; // 重挂到正在运行的会话，完成时同样提醒
    startRunTimer();
  } else {
    stopRunTimer();
    updateRunIndicator();
  }
  if (typeof updateChatScrollButton === "function") updateChatScrollButton();
  renderQueueChips(); // 队列按钮文案随运行状态切换（插话/插队/发送）
  updateSendButtonTip();
}

function setConnDot(status) {
  els.connDot.classList.toggle("connected", status === "connected");
  els.connDot.classList.toggle("disconnected", status === "disconnected");
  PiTooltip.setText(els.connDot, status === "connected" ? "已连接" : status === "disconnected" ? "已断开" : "连接中…");
}

function stripAnsi(text) {
  return String(text).replace(/(?:\x1B\[|\x9B)[0-?]*[ -/]*[@-~]/g, "");
}

function setStatusEntry(key, text) {
  if (text == null) state.statusEntries.delete(key);
  else state.statusEntries.set(key, stripAnsi(text));
  els.statusText.textContent = [...state.statusEntries.values()].join("  ·  ");
}

// --- 本地发送队列 --------------------------------------------------------------
// 借鉴 DSH 的 Queue / Steer：运行中发送有两种方式——
//   排队发送：进入本地队列，当前回复完成后自动依序发出；
//   插话发送：pi `steer`，不中断当前回复，在当前工具调用结束后作为用户消息送进本轮。
// Enter 与发送按钮使用常规设置里的「繁忙时的发送行为」，Ctrl+Enter 使用另一种；
// 输入框为空时 Ctrl+Enter 把排队消息全部插话发送；队列项上的「插队」是中断当前回复后立即发送。
// 队列按会话文件保存，切走再切回仍在；Esc/停止时未送达的插话退回队列并暂停。

let queueSeq = 0;
let queueCollapsed = false;
let queueEditing = null; // { id, draft }：正在行内编辑的排队消息

const SendMode = (() => {
  const KEY = "piDesktop.busyEnter";
  const LABELS = { queue: "排到下轮", steer: "补充本轮" };
  const listeners = new Set();
  const read = () => {
    try { return localStorage.getItem(KEY) === "steer" ? "steer" : "queue"; } catch { return "queue"; }
  };
  return {
    LABELS,
    get: read,
    set(value) {
      try { localStorage.setItem(KEY, value === "steer" ? "steer" : "queue"); } catch { /* 只影响下次启动 */ }
      for (const listener of listeners) listener(read());
    },
    subscribe(listener) { listeners.add(listener); },
  };
})();

function steerAvailable() {
  return !!state.isStreaming;
}

/** 本次发送的实际方式：Enter/按钮用偏好，Ctrl+Enter 用另一种；不支持插话时一律排队。 */
function resolveBusySendMode(complementary) {
  if (!steerAvailable()) return "queue";
  const preferred = composerOwner?.busyMode || SendMode.get();
  if (!complementary) return preferred;
  return preferred === "queue" ? "steer" : "queue";
}

function isAcpBackendSession() {
  return state.session?.backend === "antigravity-acp";
}

function busySendLabel(mode) {
  if (mode === "steer" && isAcpBackendSession()) return "中断并追问";
  return SendMode.LABELS[mode] || mode;
}

function updateSendButtonTip() {
  if (!els.btnSend) return;
  let tip = "发送（Enter）";
  const commandDraft = els.input?.value.trim().startsWith("/");
  const acp = isAcpBackendSession();
  let busyMode = "";
  if (state.isStreaming && !commandDraft) {
    const enter = resolveBusySendMode(false);
    const other = resolveBusySendMode(true);
    busyMode = enter;
    tip = `${busySendLabel(enter)}（Enter）` + (other !== enter ? ` · Ctrl+Enter ${busySendLabel(other)}` : "");
  }
  if (busyMode && els.btnSend.dataset.busyMode !== busyMode) els.btnSend.dataset.busyMode = busyMode;
  else if (!busyMode && els.btnSend.dataset.busyMode) delete els.btnSend.dataset.busyMode;
  els.composerSendMode.hidden = !busyMode || els.btnSend.classList.contains("hidden") || els.btnSend.disabled;
  if (!els.composerSendMode.hidden && els.composerSendMode.children) {
    for (const button of els.composerSendMode.children) {
      button.setAttribute("aria-pressed", String(button.dataset.mode === busyMode));
      if (button.dataset.mode === "steer") {
        const nextText = acp ? "中断并追问" : "补充本轮";
        const nextTip = acp ? "中断当前生成后在原会话继续追问" : "当前步骤结束后补充要求，不中断本轮";
        if (button.textContent !== nextText) button.textContent = nextText;
        if (button.dataset.tip !== nextTip) {
          if (typeof PiTooltip !== "undefined" && typeof PiTooltip.setText === "function") PiTooltip.setText(button, nextTip);
          else button.dataset.tip = nextTip;
        }
      }
    }
  }
  if (els.input && !(window.PlanMode && typeof PlanMode.isOn === "function" && PlanMode.isOn())) {
    const isArchived = !!(state.activeFile && state.archived && state.archived.has(state.activeFile));
    const placeholder = state.isStreaming
      ? (steerAvailable() && queueState().items.length ? PiPlatform.shortcutText(acp ? "继续输入… Ctrl+Enter 中断并发送排队消息" : "继续输入… Ctrl+Enter 将排队消息全部插话发送") : "继续输入，补充要求或下一步任务…")
      : isArchived
        ? "发送新消息以恢复并继续会话…"
        : "发送消息，@ 引用 · / 命令";
    if (els.input.dataset.placeholder !== placeholder) els.input.dataset.placeholder = placeholder;
    if (els.input.getAttribute("aria-placeholder") !== placeholder) els.input.setAttribute("aria-placeholder", placeholder);
  }
  const label = PiPlatform.shortcutText(tip);
  if (els.btnSend.getAttribute("aria-label") !== label) {
    PiTooltip.setText(els.btnSend, tip);
    els.btnSend.setAttribute("aria-label", label);
  }
}
els.composerSendMode.addEventListener("click", (event) => {
  const mode = event.target.closest("[data-mode]")?.dataset.mode;
  if (!mode) return;
  captureComposerOwner().busyMode = mode;
  updateSendButtonTip();
  els.input.focus();
});
SendMode.subscribe(() => {
  updateSendButtonTip();
  renderQueueChips();
});

function queueStateForFile(file) {
  const key = file || "__pending__";
  let qs = state.sendQueues.get(key);
  if (!qs) {
    qs = { items: [], paused: false, steering: [] };
    state.sendQueues.set(key, qs);
  }
  return qs;
}

function queueState() {
  const qs = queueStateForFile(state.activeFile);
  // 保留最后一次在前台看到的模型能力，后台续发不能借用别的会话的设置。
  qs.autoThinking = !!(state.autoThinking && state.session?.model?.reasoning);
  qs.levels = state.thinkingLevels;
  qs.backend = state.session?.backend || "";
  qs.supportsImages = !Array.isArray(state.session?.model?.input) || state.session.model.input.includes("image");
  return qs;
}

// 尚在本地识图的插话也需要能被「停止」取回，但不会收到后端的送达事件。
const preparingSteers = new WeakSet();

function submittedSteerCount(qs) {
  return qs.steering.reduce((count, item) => count + (preparingSteers.has(item) ? 0 : 1), 0);
}

function pruneEmptySendQueues() {
  const activeKey = state.activeFile || "__pending__";
  for (const [key, queue] of state.sendQueues) {
    if (key !== activeKey && !queue.items.length && !queue.steering.length && !queue.sending && !queue.stopping && !queue.steeringAll) state.sendQueues.delete(key);
  }
}

function chipLabel(item) {
  let label = item.rawText || "";
  if (item.atts && item.atts.length) {
    const names = item.atts.map((a) => a.name || "附件").join("、");
    label = label ? `${label}（附件：${names}）` : `附件：${names}`;
  }
  return label || "[消息]";
}

/** 纯文本消息才能行内编辑：附件、引用、技能展开都已拼进 message，改文字会对不上。 */
function queueItemEditable(item) {
  return !(item.atts && item.atts.length) && !(item.images && item.images.length) && item.message === item.rawText;
}

const QUEUE_ICONS = {
  edit: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M10.5 2.5l3 3-8 8H2.5v-3z" stroke-linejoin="round"/></svg>',
  recall: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M6 4L2.5 7.5 6 11" stroke-linecap="round" stroke-linejoin="round"/><path d="M3 7.5h6.5a4 4 0 010 8H8" stroke-linecap="round"/></svg>',
  remove: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8" stroke-linecap="round"/></svg>',
  save: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 8.5l3.2 3L13 4.5" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  chevron: '<svg class="queue-head-chevron" viewBox="0 0 16 16" aria-hidden="true"><path d="M6 3.5L10.5 8 6 12.5" stroke-linecap="round" stroke-linejoin="round"/></svg>',
};

function queueItemChip(item, qs) {
  const label = chipLabel(item);
  if (queueEditing && queueEditing.id === item.id) {
    return `<div class="queue-chip local editing" data-qid="${item.id}">` +
      `<span class="tag">编辑</span>` +
      `<textarea class="queue-edit" rows="1" aria-label="编辑排队消息">${escapeHtml(queueEditing.draft)}</textarea>` +
      `<button class="queue-icon" data-act="save" data-tip="保存排队消息（Enter）" aria-label="保存排队消息">${QUEUE_ICONS.save}</button>` +
      `<button class="queue-icon" data-act="cancel-edit" data-tip="取消编辑（Esc）" aria-label="取消编辑">${QUEUE_ICONS.remove}</button>` +
      `</div>`;
  }
  let primary;
  if (steerAvailable()) {
    const acp = isAcpBackendSession();
    primary = `<button class="queue-act jump" data-act="steer" data-tip="${acp ? "中断当前生成后在原会话继续追问" : "在当前步骤结束后插入这条消息"}">${acp ? "中断追问" : "插话"}</button>`;
  }
  if (state.isStreaming) primary = (primary || "") + `<button class="queue-act jump" data-act="jump" data-tip="立即终止当前回复并发送此消息">插队</button>`;
  else if (qs.sending || qs.stopping) primary = '<button class="queue-act jump" data-act="jump" disabled>等待中</button>';
  else primary = `<button class="queue-act jump" data-act="jump" data-tip="立即发送">发送</button>`;
  const editable = queueItemEditable(item);
  return `<div class="queue-chip local" data-qid="${item.id}">` +
    `<span class="tag${qs.paused ? " paused" : ""}">${qs.paused ? "已暂停" : "排队"}</span>` +
    `<span class="queue-text" data-tip="${escapeHtml(label)}">${escapeHtml(label)}</span>` +
    primary +
    `<button class="queue-icon" data-act="edit"${editable ? "" : " disabled"} data-tip="${editable ? "编辑排队消息" : "包含附件或引用，请「取回」后编辑"}" aria-label="编辑排队消息">${QUEUE_ICONS.edit}</button>` +
    `<button class="queue-icon" data-act="recall" data-tip="取回：从队列移除并放回输入框" aria-label="取回到输入框">${QUEUE_ICONS.recall}</button>` +
    `<button class="queue-icon" data-act="remove" data-tip="删除排队消息" aria-label="删除排队消息">${QUEUE_ICONS.remove}</button>` +
    `</div>`;
}

function renderQueueChips() {
  const chips = [];
  const qs = queueState();
  // 已插话、等待当前步骤结束后送达的消息
  for (const item of qs.steering) {
    const label = chipLabel(item);
    chips.push(
      `<div class="queue-chip steering"><span class="tag">插话</span>` +
      `<span class="queue-text" data-tip="${escapeHtml(label)}">${escapeHtml(label)}</span>` +
      `<span class="queue-note">${preparingSteers.has(item) ? "正在识别图片…" : "当前步骤结束后送达"}</span></div>`
    );
  }
  const items = qs.items;
  if (items.length > 1) {
    const steerAll = steerAvailable()
      ? `<button class="queue-act jump" data-act="steer-all" data-tip="全部插话发送（输入框为空时 Ctrl+Enter）">全部插话</button>`
      : "";
    chips.push(
      `<div class="queue-head${queueCollapsed ? " collapsed" : ""}">` +
      `<button class="queue-head-toggle" data-act="toggle" aria-expanded="${queueCollapsed ? "false" : "true"}">` +
      `${QUEUE_ICONS.chevron}<span>${items.length} 条排队消息${qs.paused ? "（已暂停）" : ""}</span></button>${steerAll}</div>`
    );
  }
  if (!(items.length > 1 && queueCollapsed)) {
    for (const item of items) chips.push(queueItemChip(item, qs));
  }
  // pi 原生队列里不是本应用插话的消息（扩展等 steer/followUp 进去的）：只读展示
  for (const text of state.queue.steering.slice(submittedSteerCount(qs))) {
    chips.push(
      `<div class="queue-chip"><span class="tag">插话</span><span class="queue-text">${escapeHtml(text)}</span></div>`
    );
  }
  for (const text of state.queue.followUp) {
    chips.push(
      `<div class="queue-chip"><span class="tag">排队</span><span class="queue-text">${escapeHtml(text)}</span></div>`
    );
  }
  const focused = document.activeElement && document.activeElement.classList.contains("queue-edit");
  els.queueChips.innerHTML = chips.join("");
  const editor = els.queueChips.querySelector(".queue-edit");
  if (editor) {
    autosizeQueueEditor(editor);
    if (focused || queueEditing.focus) {
      queueEditing.focus = false;
      editor.focus();
      editor.setSelectionRange(editor.value.length, editor.value.length);
    }
  }
  updateSendButtonTip();
}

function autosizeQueueEditor(editor) {
  editor.style.height = "auto";
  editor.style.height = Math.min(editor.scrollHeight, 160) + "px";
}

/** 思考档位「自动」：按消息复杂度决定。短消息/无代码特征 → off，
 *  中等 → low，长消息或含代码/报错/修复意图 → high。启发式即可，
 *  目标是避免 trivial 提示词上浪费 thinking token（30–300/次）。 */
function autoThinkingLevel(message = "", levels) {
  const complex = message.length >= 400 ||
    /(?:error|exception|traceback|failed|fix|refactor|debug|bug|报错|修复|测试|编译|重构|拆分|排查|调试|设计|实现|优化|架构|迁移|分析|审查|并发)/i.test(message);
  const order = complex ? ["high", "medium", "xhigh", "low", "minimal"] :
    message.length >= 120 ? ["medium", "high", "low", "minimal"] : ["low", "minimal", "medium", "high"];
  return levels?.length ? order.find(level => levels.includes(level)) || levels.find(level => level !== "off") || "off" : order[0];
}

// --- 流式识图 ----------------------------------------------------------------
// 主进程 vision:stream 立即返回 requestId，识别增量/结果通过 pi:event 的
// __vision_stream__ 事件推送；渲染进程按 requestId 匹配挂起的 Promise，
// 增量实时渲染到本地预渲染块上（识别过程可见）。

const visionWaiters = new Map();
window.__visionWaiters = visionWaiters; // chat-events 的 __vision_stream__ 分发入口

/** 发起流式识图；识别期间增量实时渲染到块上，返回完整结果。 */
function visionDescribeStream(message, images, file, block) {
  const requestId = crypto.randomUUID();
  return new Promise((resolve) => {
    visionWaiters.set(requestId, {
      resolve,
      onDelta: (delta) => {
        if (!block) return;
        block.visionText = String(block.visionText || "") + delta;
        const pendingEl = block.el && block.el.querySelector(".vision-pending");
        if (pendingEl) {
          let labelEl = pendingEl.querySelector(".vision-pending-text");
          if (!labelEl) {
            const spinner = pendingEl.querySelector(".spinner") || Object.assign(document.createElement("span"), { className: "spinner" });
            labelEl = document.createElement("span");
            labelEl.className = "vision-pending-text";
            pendingEl.replaceChildren(spinner, labelEl);
          }
          labelEl.textContent = `正在识别图片：${block.visionText.slice(-200)}…`;
        } else if (block.el?.isConnected) {
          rerenderUserBlock(block);
        }
      },
    });
    api
      .visionStream(message, images, file, requestId)
      .then((res) => {
        if (!res || !res.ok) {
          visionWaiters.delete(requestId);
          resolve({ ok: false, error: (res && res.error) || "识图请求失败" });
        }
        // ok：等待 __vision_stream__ 事件推送最终结果
      })
      .catch((error) => {
        visionWaiters.delete(requestId);
        resolve({ ok: false, error: String((error && error.message) || error) });
      });
  });
}

/** 切换/重挂会话后，把属于当前会话的识图预渲染块恢复到聊天视图（识别中切走再切回不丢显示）。 */
function restorePendingVisionBlocks() {
  if (!state.pendingVisionBlocks) return;
  for (const block of state.pendingVisionBlocks) {
    if (block.__file !== state.activeFile) continue;
    if (state.blocks.includes(block)) continue;
    if (block.el && block.el.isConnected) continue;
    appendBlock(block);
  }
}

// IPC 拒绝和后端显式拒绝都走同一条回退路径，保留原始消息、附件和请求 ID。
async function sendMessageCommand(cmd) {
  try { return await api.command(cmd); }
  catch (error) { return { success: false, error: errorText(error) }; }
}

function removePendingUserBlock(block) {
  if (!block) return;
  if (block.__pendingAssistant) {
    removePendingAssistantBlock(block.__pendingAssistant);
    block.__pendingAssistant = null;
  }
  const pending = block.__local ? state.pendingVisionBlocks : state.pendingUserBlocks;
  const pendingIndex = pending?.indexOf(block) ?? -1;
  if (pendingIndex < 0) return; // message_start 已接管
  pending.splice(pendingIndex, 1);
  const index = state.blocks.indexOf(block);
  if (index < 0) return;
  state.blocks.splice(index, 1);
  block.el?.remove();
  if (!state.blocks.length) renderEmptyState();
  syncTurnNavigation();
}

function hasPendingQueue() {
  const qs = queueState();
  return qs.items.length > 0 && !qs.paused && !state.isStreaming;
}

function appendPendingQueue(item) {
  const qs = queueState();
  qs.items.push(item);
  renderQueueChips();
  if (typeof ensureSessionAutoPinned === "function") ensureSessionAutoPinned(state.activeFile);
  if (!qs.sending) void maybeDrainQueue();
  return true;
}

async function sendQueueItem(item, { reveal = true, file = state.activeFile } = {}) {
  const qs = file === state.activeFile ? queueState() : queueStateForFile(file);
  if (qs.stopping) await qs.stopping;
  // 停止时上一个 prompt 的回执可能还在路上。新输入等它退出，不排进暂停的旧队列。
  if (qs.submission?.cancelled) await qs.submission.done;
  // 识图与首条 prompt 回执可能先于 agent_start 等待很久，按会话串行，
  // 此时继续输入、切换会话均不需要等待前一条 RPC。
  if (qs.sending) {
    qs.items.push(item);
    if (file === state.activeFile) renderQueueChips();
    return true;
  }
  qs.sending = true;
  const submission = { cancelled: false };
  qs.submission = submission;
  try {
    submission.done = dispatchQueueItem(item, reveal, file, qs, submission);
    return await submission.done;
  } finally {
    qs.sending = false;
    qs.submission = null;
    if (qs.items.length && file === state.activeFile) renderQueueChips();
    if (qs.drainAfterSend) {
      qs.drainAfterSend = false;
      void maybeDrainQueue(file);
    }
  }
}

async function dispatchQueueItem(item, reveal, sendFile, qs, submission) {
  const clientMessageId = item.clientMessageId || (typeof nextClientMessageId === "function" ? nextClientMessageId() : `cm_${Date.now()}_${++queueSeq}`);
  item.clientMessageId = clientMessageId;
  let message = item.message;
  let images = item.images;
  let pendingVisionBlock = null;
  let optimisticUserBlock = null;
  const isSlash = typeof message === "string" && message.trim().startsWith("/");

  const foreground = sendFile === state.activeFile;
  if (foreground && window.__piChatPerf && window.__piChatPerf.last?.clientMessageId !== clientMessageId) {
    window.__piChatPerf.begin(clientMessageId);
  }

  // 所选模型无识图能力：先把用户消息（含图片）本地渲染出来，识图在后台进行，
  // 完成后把描述拼进消息再发给会话所选模型——像真识图模型一样无感（会话模型不变）
  const needsVision = images && images.length && !(foreground ? currentModelSupportsImages() : qs.supportsImages);
  if (needsVision) {
    pendingVisionBlock = {
      kind: "user",
      text: message,
      images: images.map((img) => ({ mimeType: img.mimeType, data: img.data })),
      visionPending: true,
      clientMessageId,
      status: "sending",
      __local: true,
      __file: sendFile, // 切换会话后按此归属恢复本地块
    };
    if (foreground) appendBlock(pendingVisionBlock, { reveal });
    if (foreground && window.__piChatPerf) window.__piChatPerf.markUiFeedback();
    state.pendingVisionBlocks = state.pendingVisionBlocks || [];
    state.pendingVisionBlocks.push(pendingVisionBlock);
    const described = await visionDescribeStream(message, images, sendFile, pendingVisionBlock);
    if (!state.pendingVisionBlocks.includes(pendingVisionBlock)) return false;
    // 识图期间切走了会话：消息放回原会话的队列，不把问题发进别的会话；切回后自动续发
    if (foreground && state.activeFile !== sendFile) {
      removePendingUserBlock(pendingVisionBlock);
      queueStateForFile(sendFile).items.unshift(item);
      toast("会话已切换，消息仍保留在队列中", "warning", 3000);
      return false;
    }
    if (described?.ok && described.description) {
      message = appendVisionDescription(message, described);
      images = undefined;
    } else {
      toast(`图片识别失败（${described?.error || "未知错误"}），图片将按原样发送`, "warning", 5000);
    }
    pendingVisionBlock.visionPending = false;
    pendingVisionBlock.rawText = message.trim();
    if (state.activeFile === sendFile) rerenderUserBlock(pendingVisionBlock);
  } else if (!isSlash && sendFile === state.activeFile) {
    // 乐观展示用户消息与等待中助手壳：发送瞬间即在聊天流中可见，不等待 RPC 回环；
    // 若 composer.js 已在同步快路径中预先挂载，直接接管不重复创建。
    const preMounted = item.__optimisticTurn;
    if (preMounted && preMounted.userBlock && state.blocks.includes(preMounted.userBlock)) {
      optimisticUserBlock = preMounted.userBlock;
      optimisticUserBlock.__file = sendFile;
      if (preMounted.assistantBlock) preMounted.assistantBlock.__file = sendFile;
      item.__optimisticTurn = null;
      if (state.runPhase === "connecting") setRunPhase("thinking");
    } else {
      const turn = mountOptimisticTurn(item, { file: sendFile, phase: "sending", reveal });
      optimisticUserBlock = turn.userBlock;
      item.__optimisticTurn = null;
    }
  }

  // 思考档位「自动」：ACP 通道直接随 prompt 下发 thinkingLevel，消除发送前串行 IPC；
  // Pi/Codex 通道维持既有 set_thinking_level 命令同步。
  let acpAutoThinkingLevel = null;
  if (qs.autoThinking && !submission.cancelled) {
    const level = autoThinkingLevel(message, qs.levels);
    if (qs.backend === "antigravity-acp") {
      acpAutoThinkingLevel = level;
    } else {
      const result = await sendMessageCommand({
        type: "set_thinking_level",
        level,
        __automatic: true,
        __sessionFile: sendFile,
      });
      if (!result?.success) toast(result?.error || "自动思考设置失败，将沿用当前档位", "warning");
    }
  }
  const cmd = { type: "prompt", message, __sessionFile: sendFile, __clientMessageId: clientMessageId };
  if (acpAutoThinkingLevel) cmd.thinkingLevel = acpAutoThinkingLevel;
  if (images && images.length) cmd.images = images;
  const res = submission.cancelled ? { success: false, cancelled: true } : await sendMessageCommand(cmd);
  if (!res || res.success === false) {
    if (optimisticUserBlock?.status === "completed" || pendingVisionBlock?.status === "completed") return true;
    removePendingUserBlock(pendingVisionBlock || optimisticUserBlock);
    removePendingAssistantBlock();
    if (sendFile === state.activeFile && !state.isStreaming && !res?.cancelled) {
      setRunPhase(null);
      setRequestStatus("error", { error: (res && res.error) || "消息发送失败" });
      if (typeof announceChatStatus === "function") announceChatStatus(`发送失败：${(res && res.error) || "请重试"}`);
    }
    qs.items.unshift(item);
    qs.paused = true;
    if (sendFile === state.activeFile) renderQueueChips();
    if (!res || (!res.cancelled && !res.stale)) {
      toast((res && res.error) || "消息被拒绝", "error");
    }
    return false;
  }
  if (res.deduplicated || res.data?.disposition === "deduplicated") {
    removePendingUserBlock(pendingVisionBlock || optimisticUserBlock);
    removePendingAssistantBlock();
    if (sendFile === state.activeFile && !state.isStreaming && state.request?.clientMessageId === clientMessageId) {
      setRunPhase(null);
      setRequestStatus("idle");
    }
    setTimeout(() => maybeDrainQueue(sendFile), 0);
    return true;
  }
  if (res.data?.disposition === "handled") {
    removePendingUserBlock(pendingVisionBlock);
    removePendingAssistantBlock();
    if (optimisticUserBlock) {
      optimisticUserBlock.__optimistic = false;
      optimisticUserBlock.status = "completed";
      rerenderUserBlock(optimisticUserBlock, { preserveContent: true });
      state.pendingUserBlocks = (state.pendingUserBlocks || []).filter((b) => b !== optimisticUserBlock);
    }
    if (sendFile === state.activeFile && !state.isStreaming) {
      setRunPhase(null);
      setRequestStatus("completed");
      finalizeRunStats({});
    }
    setTimeout(() => maybeDrainQueue(sendFile), 0);
    return true;
  }
  if (res.data?.disposition === "queued") {
    if (typeof ensureSessionAutoPinned === "function") ensureSessionAutoPinned(sendFile, { persist: false });
    return true;
  }
  // 发送成功：当前会话立即置顶可见（新会话此时文件尚未落盘，先放占位条目）
  if (typeof ensureSessionAutoPinned === "function") ensureSessionAutoPinned(sendFile, { persist: false });
  if (sendFile !== state.activeFile) return true;
  state.activeMsgCount++; // 不等 message_start 回传，避免「发完立刻切走」被误判为空会话
  const referenceTitle = (item.atts || [])
    .filter((attachment) => ["context-reference", "database"].includes(attachment.kind))
    .map((attachment) => `@${attachment.name || "引用"}`)
    .join(" ");
  upsertCurrentSessionEntry((item.rawText || referenceTitle).split("\n")[0].slice(0, 120) || null);
  refreshSessionsDebounced(); // 会话文件落盘后尽快与磁盘扫描对齐（如扩展命令被即时处理），稍候自动续发队列下一条；
  // 正常触发运行时 isStreaming=true，此检查为空操作
  setTimeout(() => { if (sendFile === state.activeFile) void maybeDrainQueue(sendFile); }, 800);
  return true;
}

/** 空闲且队列未暂停时，发出队首消息 */
async function maybeDrainQueue(file = state.activeFile) {
  const active = file === state.activeFile;
  const qs = active ? queueState() : state.sendQueues.get(file);
  if (!qs?.items.length || qs.paused || qs.sending || qs.stopping || qs.running ||
      (active && (state.isStreaming || state.connected === false))) return;
  const item = qs.items.shift();
  if (active) renderQueueChips();
  await sendQueueItem(item, { reveal: false, file });
}

function handleQueueOnSettle(interrupted, file) {
  file = file || state.activeFile;
  const qs = state.sendQueues.get(file || "__pending__");
  if (!qs) return;
  qs.running = false;
  if (!qs.items.length) return;
  if (interrupted) {
    qs.paused = true;
    if (file === state.activeFile) renderQueueChips();
    return;
  }
  // 极短的轮次可能先结束、后收到 prompt 回执。
  if (qs.sending) qs.drainAfterSend = true;
  else return maybeDrainQueue(file);
}

/** 插队与普通停止共用主进程的 abortSettling。主动停止不会向桌面转发 agent_settled。 */
async function jumpQueuedItem(qid) {
  const file = state.activeFile;
  const qs = queueState();
  if (qs.stopping || (qs.sending && !state.isStreaming)) return;
  const item = qs.items.find(x => x.id === qid);
  if (!item) return;
  if (state.isStreaming) {
    const result = await abortCurrentRun();
    if (!result?.success || state.sendQueues.get(file) !== qs) {
      if (!result?.cancelled && !result?.stale) toast(result?.error || "中断失败，已保留排队消息", "error");
      return;
    }
  }
  // 等待中仍允许用户取回或删除，不能把已经移走的消息重新发出去。
  const index = qs.items.indexOf(item);
  if (index < 0) return;
  qs.items.splice(index, 1);
  qs.items.unshift(item);
  qs.paused = false;
  if (qs.sending) qs.drainAfterSend = true;
  else await maybeDrainQueue(file);
}

/** 取回：从队列移除，文本与附件放回输入区 */
function recallQueuedItem(qid) {
  if (els.input.readOnly) return;
  const qs = queueState();
  const idx = qs.items.findIndex((x) => x.id === qid);
  if (idx < 0) return;
  const [item] = qs.items.splice(idx, 1);
  renderQueueChips();
  if (item.rawText) {
    const draft = els.input.value;
    if (typeof els.input.setRichHtml === "function" && (item.rawHtml || draft)) {
      const recalled = item.rawHtml || escapeHtml(item.rawText);
      els.input.setRichHtml(draft ? `${recalled}<br><br>${els.input.getRichHtml()}` : recalled);
    } else els.input.value = draft ? `${item.rawText}\n\n${draft}` : item.rawText;
    historyNav = null;
    autogrow();
  }
  if (item.atts && item.atts.length) {
    state.pendingAttachments = item.atts.concat(state.pendingAttachments);
  }
  renderAttachTray();
  updateSendEnabled();
  saveComposerDraft();
  els.input.focus();
}

// --- 插话（steer） -----------------------------------------------------------

function appendVisionDescription(message, described) {
  const model = [described.providerId, described.modelId].filter(Boolean).join("/");
  return `${message}\n\n[图片内容${model ? `（${model} 识别）` : ""}]\n${described.description}`;
}

/** 插话发送：不中断当前回复，pi 在当前工具调用结束、下一次模型请求前送达。 */
async function steerQueueItem(source) {
  // 退回后可能立即重试。每次发送独立登记，上一轮的回执只能移除自己的记录。
  const item = { ...source };
  const file = state.activeFile;
  const qs = queueStateForFile(file);
  let message = item.message;
  let images = item.images;
  // 会话模型不识图：先识别成文字再插话（与排队发送的识图回退一致，只是不预渲染本地块）
  if (images && images.length && !currentModelSupportsImages()) {
    preparingSteers.add(item);
    qs.steering.push(item);
    renderQueueChips();
    const described = await visionDescribeStream(message, images, file, null);
    preparingSteers.delete(item);
    const steeringIdx = qs.steering.indexOf(item);
    // 停止或本轮结束时已经退回队列，迟到的识图结果不能再次提交。
    if (steeringIdx < 0) return false;
    qs.steering.splice(steeringIdx, 1);
    if (described && described.ok && described.description) {
      message = appendVisionDescription(message, described);
      images = undefined;
    } else {
      toast(`图片识别失败（${(described && described.error) || "未知错误"}），图片将按原样发送`, "warning", 5000);
    }
    // 识别期间本轮已结束：改为普通发送，避免插话进空闲会话后无人处理
    if (!state.isStreaming || state.activeFile !== file) {
      qs.items.unshift({ ...item, message, images });
      if (state.activeFile === file) {
        renderQueueChips();
        maybeDrainQueue(file);
      }
      return false;
    }
  }
  // 先登记再发送：pi 可能在响应返回前就把插话送进本轮
  qs.steering.push(item);
  renderQueueChips();
  const cmd = { type: "steer", message, __sessionFile: file };
  if (images && images.length) cmd.images = images;
  const res = await sendMessageCommand(cmd);
  const index = qs.steering.indexOf(item);
  if (!res || res.success === false) {
    if (index < 0) return false;
    qs.steering.splice(index, 1);
    qs.items.unshift(item);
    if (state.activeFile === file) renderQueueChips();
    if (!res || (!res.cancelled && !res.stale)) toast(`插话发送失败：${(res && res.error) || "未知错误"}，消息已放回队列`, "error");
    if (state.activeFile === file && !state.isStreaming) maybeDrainQueue();
    return false;
  }
  // 输入处理器（扩展）直接消费了这条插话：不会再出现在本轮里
  if (res.data?.disposition === "handled" && index >= 0) {
    qs.steering.splice(index, 1);
    if (state.activeFile === file) renderQueueChips();
  } else if (res.data?.disposition !== "handled" && typeof ensureSessionAutoPinned === "function") {
    ensureSessionAutoPinned(file, { persist: false });
  }
  return true;
}

function steerQueuedItem(qid) {
  const qs = queueState();
  const idx = qs.items.findIndex((x) => x.id === qid);
  if (idx < 0) return;
  if (!steerAvailable()) {
    jumpQueuedItem(qid);
    return;
  }
  const [item] = qs.items.splice(idx, 1);
  qs.paused = false;
  renderQueueChips();
  steerQueueItem(item);
}

/** 把排队消息按先后全部插话发送（DSH：空输入框 Ctrl+Enter） */
function steerAllQueued() {
  if (!steerAvailable()) return false;
  const file = state.activeFile;
  const session = state.session;
  const qs = queueState();
  if (!qs.items.length || qs.steeringAll) return false;
  const items = qs.items.slice();
  qs.steeringAll = true;
  qs.paused = false;
  (async () => {
    try {
      // 逐条出队，等待期间未发出的内容仍归原会话，允许用户取回或取消。
      for (const item of items) {
        if (state.activeFile !== file || state.session !== session || !steerAvailable() || qs.paused) break;
        const index = qs.items.indexOf(item);
        if (index < 0) continue;
        qs.items.splice(index, 1);
        if (!await steerQueueItem(item)) break;
      }
    } finally {
      qs.steeringAll = false;
      if (file === state.activeFile) renderQueueChips();
    }
  })();
  return true;
}

/** 未送达的插话退回队首（Esc/停止、本轮意外结束或进程退出时调用） */
function restoreSteeringToQueue(file, extraTexts = []) {
  const qs = queueStateForFile(file);
  const restored = qs.steering.splice(0);
  for (const text of extraTexts) {
    if (text) restored.push({ id: ++queueSeq, rawText: text, rawHtml: "", atts: [], message: text, images: [] });
  }
  if (!restored.length) return 0;
  qs.items.unshift(...restored);
  qs.paused = true;
  if (file === state.activeFile) renderQueueChips();
  return restored.length;
}

/**
 * 用户主动停止：
 * 1. 立即冻结当前回答、保留已显示内容、标记运行中工具为已取消并恢复发送能力；
 * 2. 登记被停止的 runId，拦截一切迟到事件，防止改写当前回答或串入下一轮；
 * 3. 先 clear_queue 拿回未送达插话，再把定向 abort 传给主进程与底层模型/工具。
 */
function abortCurrentRun() {
  const file = state.activeFile;
  const qs = queueState();
  if (qs.stopping) return qs.stopping;
  qs.running = false;
  if (qs.submission) qs.submission.cancelled = true;
  qs.stopping = stopActiveRun().catch(error => ({ success: false, error: errorText(error) })).finally(() => {
    qs.stopping = null;
    if (file === state.activeFile) renderQueueChips();
  });
  renderQueueChips();
  return qs.stopping;
}

async function stopActiveRun() {
  abortRequested = true; // 主动中断不播放完成提示音
  const file = state.activeFile;
  const abortedRunId = state.request?.runId || null;
  if (abortedRunId && state.suppressedRunIds) {
    state.suppressedRunIds.add(abortedRunId);
    if (state.suppressedRunIds.size > 64) {
      state.suppressedRunIds.delete(state.suppressedRunIds.values().next().value);
    }
  }

  // 立即清理尚未收到首段的乐观占位助手壳，并冻结正在流式输出的助手消息。
  removePendingAssistantBlock();
  if (state.currentAssistant) {
    const frozen = state.currentAssistant;
    frozen.streaming = false;
    frozen.stopReason = "aborted";
    frozen.status = "aborted";
    frozen.frozen = true;
    if (state.turnSources?.length && !frozen.sources?.length) {
      frozen.sources = state.turnSources.slice();
    }
    flushScheduledRender(frozen);
    state.currentAssistant = null;
  }

  // 正在执行的工具在 UI 上立即定格为已取消，不再持续转圈。
  for (const tool of state.toolBlocks?.values() || []) {
    if (tool && (tool.status === "running" || tool.status === "waiting")) {
      tool.status = "done";
      tool.cancelled = true;
      rerenderBlock(tool);
    }
  }
  liveToolCalls.clear();
  if (window.ArtifactDock) ArtifactDock.onRunEnd();
  if (window.IntelligentUI) IntelligentUI.finishPending();

  // 立刻恢复发送能力与统一状态，允许用户马上输入并发送下一条追问。
  finalizeRunStats({ aborted: true, error: false });
  setRequestStatus("aborted", { runId: null, error: null });
  setStreaming(false);
  setRunPhase(null);
  if (typeof announceChatStatus === "function") announceChatStatus("已停止生成，可继续提问");

  const qs = queueStateForFile(file);
  if (qs.items.length || qs.steering.length) {
    qs.paused = true;
    renderQueueChips();
  }
  if (qs.steering.length || state.queue.steering.length || state.queue.followUp.length) {
    const cleared = await api.command({ type: "clear_queue", __sessionFile: file }).catch(() => null);
    const data = cleared && cleared.success !== false ? cleared.data || {} : {};
    const steering = Array.isArray(data.steering) ? data.steering : [];
    const extra = steering.slice(submittedSteerCount(qs)).concat(Array.isArray(data.followUp) ? data.followUp : []);
    const restored = restoreSteeringToQueue(file, extra);
    if (restored && file === state.activeFile) toast(`已停止，${restored} 条未送达的插话已放回队列`, "info", 3200);
  }
  return api.command({ type: "abort", __sessionFile: file, ...(abortedRunId ? { __runId: abortedRunId } : {}) });
}

/** 事件簿记（含后台会话）：插话送达时出列；本轮结束或进程退出时退回未送达的插话。 */
function noteSteerEvent(file, event) {
  const qs = state.sendQueues && state.sendQueues.get(file || "__pending__");
  if (qs && event.type === "agent_start") qs.running = true;
  if (qs && (event.type === "__rpc_exit__" || event.type === "auto_retry_failed")) handleQueueOnSettle(true, file);
  if (!qs || !qs.steering.length) return;
  if (event.type === "message_start" && event.message && event.message.role === "user") {
    const index = qs.steering.findIndex(item => !preparingSteers.has(item));
    if (index < 0) return;
    qs.steering.splice(index, 1);
    if (file === state.activeFile) renderQueueChips();
  } else if (event.type === "agent_settled") {
    // pi 不会再自动继续：残留的插话从 pi 队列清掉并退回本地队列，下一条照常排队发出
    api.command({ type: "clear_queue", __sessionFile: file }).catch(() => {});
    const paused = qs.paused;
    restoreSteeringToQueue(file);
    qs.paused = paused || !!event.aborted || !!event.error;
  } else if (event.type === "__rpc_exit__") {
    restoreSteeringToQueue(file);
  }
}

// --- 行内编辑 / 删除 -----------------------------------------------------------

function startQueueEdit(qid) {
  const item = queueState().items.find((x) => x.id === qid);
  if (!item || !queueItemEditable(item)) return;
  queueEditing = { id: qid, draft: item.rawText, focus: true };
  renderQueueChips();
}

function saveQueueEdit() {
  if (!queueEditing) return;
  const qs = queueState();
  const item = qs.items.find((x) => x.id === queueEditing.id);
  const text = queueEditing.draft.trim();
  queueEditing = null;
  if (!item) {
    toast("编辑失败：这条消息可能已经开始发送", "warning");
  } else if (!text) {
    qs.items.splice(qs.items.indexOf(item), 1);
  } else {
    item.rawText = text;
    item.rawHtml = "";
    item.message = text;
  }
  renderQueueChips();
}

function cancelQueueEdit() {
  queueEditing = null;
  renderQueueChips();
}

function removeQueuedItem(qid) {
  const qs = queueState();
  const idx = qs.items.findIndex((x) => x.id === qid);
  if (idx < 0) return;
  qs.items.splice(idx, 1);
  if (queueEditing && queueEditing.id === qid) queueEditing = null;
  renderQueueChips();
}

els.queueChips.addEventListener("click", (e) => {
  const btn = e.target.closest("[data-act]");
  if (!btn || btn.disabled) return;
  const act = btn.dataset.act;
  if (act === "toggle") {
    queueCollapsed = !queueCollapsed;
    renderQueueChips();
    return;
  }
  if (act === "steer-all") {
    steerAllQueued();
    return;
  }
  if (act === "save") return saveQueueEdit();
  if (act === "cancel-edit") return cancelQueueEdit();
  const chip = btn.closest("[data-qid]");
  if (!chip) return;
  const qid = Number(chip.dataset.qid);
  if (act === "steer") steerQueuedItem(qid);
  else if (act === "jump") jumpQueuedItem(qid);
  else if (act === "edit") startQueueEdit(qid);
  else if (act === "recall") recallQueuedItem(qid);
  else if (act === "remove") removeQueuedItem(qid);
});

els.queueChips.addEventListener("input", (e) => {
  if (!e.target.classList.contains("queue-edit") || !queueEditing) return;
  queueEditing.draft = e.target.value;
  autosizeQueueEditor(e.target);
});

els.queueChips.addEventListener("keydown", (e) => {
  if (!e.target.classList.contains("queue-edit")) return;
  if (PiPlatform.isImeKey(e)) return;
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    saveQueueEdit();
  } else if (e.key === "Escape") {
    e.preventDefault();
    e.stopPropagation();
    cancelQueueEdit();
  }
});
