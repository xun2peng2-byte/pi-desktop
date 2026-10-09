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

const BRAILLE = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

const RUN_PHASE_LABELS = Object.freeze({
  starting: "准备中",
  thinking: "模型处理中",
  responding: "模型回复中",
  tool: "执行工具",
  waiting: "等待操作",
  compacting: "压缩上下文",
  retrying: "重试中",
  finishing: "收尾中",
  background: "后台测试运行中",
});

function runPhaseLabel(phase) {
  return RUN_PHASE_LABELS[phase] || "运行中";
}

function setRunPhase(phase, { startedAt = null } = {}) {
  state.runPhase = phase || null;
  if (startedAt) {
    state.runStarts.set(state.activeFile, startedAt);
    state.runStartedAt = startedAt;
  }
  if (phase) setStatusEntry("agent", `${runPhaseLabel(phase)}…`);
  else if (!state.isStreaming) setStatusEntry("agent", null);
  if (typeof refreshStreamingThought === "function") refreshStreamingThought();
  updateRunIndicator();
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

function updateRunIndicator() {
  const background = state.backgroundTasks || [];
  const visible = state.sendPreparing || state.isStreaming || background.length > 0;
  els.streamingIndicator.classList.toggle("hidden", !visible);
  if (!visible) return;
  const now = Date.now();
  const tools = state.isStreaming ? [...(state.toolBlocks?.values() || [])].filter((block) =>
    !block.parentTool && (block.status === "running" || (block.status === "waiting" && block.group === state.currentActivityGroup))) : [];
  const tool = tools[0];
  let label = state.sendPreparing && !state.isStreaming ? "正在准备回答…" : runPhaseLabel(state.runPhase);
  let target = "";
  let startedAt = state.isStreaming ? state.runStartedAt : null;
  let lastActivityAt = state.isStreaming ? state.runLastActivityAt || startedAt : null;
  if (tool && state.runPhase !== "waiting") {
    label = `等待工具结果 · ${toolRowLabel(tool.name)}${tools.length > 1 ? `（${tools.length} 项操作运行中）` : ""}`;
    target = toolKeyArg(tool.args, tool.name);
    startedAt = tool.startedAt || tool.group?.startedAt || startedAt;
    lastActivityAt = tool.lastActivityAt || state.runLastActivityAt || startedAt;
  } else if (!state.isStreaming && !state.sendPreparing && background.length) {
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
  const frame = BRAILLE[Math.floor(Date.now() / 120) % BRAILLE.length];
  const html = `<span class="braille" aria-hidden="true">${frame}</span><div class="run-activity-body">` +
    `<div class="run-activity-title"><span>${escapeHtml(label)}</span><span class="run-activity-time">${escapeHtml(elapsed)}</span></div>` +
    (target ? `<div class="run-activity-target" title="${escapeHtml(target)}">${escapeHtml(target)}</div>` : "") +
    (note ? `<div class="run-activity-note">${escapeHtml(note)}</div>` : "") + '</div>';
  if (els.streamingIndicator.innerHTML !== html) els.streamingIndicator.innerHTML = html;
}

function setComposerPreparing(on) {
  state.sendPreparing = !!on;
  if (state.isStreaming) return;
  els.btnStop.classList.add("hidden");
  updateRunIndicator();
  syncRunUiTimer(true);
}

function setStreaming(on) {
  state.isStreaming = on;
  if (on) state.sendPreparing = false;
  els.btnStop.classList.toggle("hidden", !on);
  if (on) {
    runHadActivity = true; // 重挂到正在运行的会话，完成时同样提醒
    startRunTimer();
  } else {
    stopRunTimer();
    updateRunIndicator();
  }
  renderQueueChips(); // 队列按钮文案随运行状态切换（插队/发送）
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
// 运行中发送的消息默认进入本地队列（不直接 steer 插队）：
// 当前回复完成后自动依序发出；chip 上可「插队」（立即中断当前回复并发送）
// 或「取回」（从队列移除并放回输入框）。队列按会话文件保存，切走再切回仍在。

let queueSeq = 0;
let jumpPending = null; // 已点「插队」、等待当前回复中断后立即发送的队列项

function queueStateForFile(file) {
  const key = file || "__pending__";
  let qs = state.sendQueues.get(key);
  if (!qs) {
    qs = { items: [], paused: false };
    state.sendQueues.set(key, qs);
  }
  return qs;
}

function queueState() {
  return queueStateForFile(state.activeFile);
}

function pruneEmptySendQueues() {
  const activeKey = state.activeFile || "__pending__";
  for (const [key, queue] of state.sendQueues) {
    if (key !== activeKey && !queue.items.length) state.sendQueues.delete(key);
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

function renderQueueChips() {
  const chips = [];
  const qs = queueState();
  for (const item of qs.items) {
    const label = chipLabel(item);
    const jumpText = state.isStreaming ? "插队" : "发送";
    const jumpTitle = state.isStreaming ? "立即终止当前回复并发送此消息" : "立即发送";
    chips.push(
      `<div class="queue-chip local" data-qid="${item.id}">` +
        `<span class="tag${qs.paused ? " paused" : ""}">${qs.paused ? "已暂停" : "排队"}</span>` +
        `<span class="queue-text" data-tip="${escapeHtml(label)}">${escapeHtml(label)}</span>` +
        `<button class="queue-act jump" data-act="jump" data-tip="${jumpTitle}">${jumpText}</button>` +
        `<button class="queue-act" data-act="recall" data-tip="从队列移除并放回输入框">取回</button>` +
        `</div>`
    );
  }
  // pi 原生队列（扩展等 steer/followUp 进去的消息）：只读展示
  for (const text of state.queue.steering) {
    chips.push(
      `<div class="queue-chip"><span class="tag">插队</span><span class="queue-text">${escapeHtml(text)}</span></div>`
    );
  }
  for (const text of state.queue.followUp) {
    chips.push(
      `<div class="queue-chip"><span class="tag">排队</span><span class="queue-text">${escapeHtml(text)}</span></div>`
    );
  }
  els.queueChips.innerHTML = chips.join("");
}

/** 发送一个队列项；被拒时放回队首（不丢消息与附件） */
/** 思考档位「自动」：按消息复杂度决定。短消息/无代码特征 → off，
 *  中等 → low，长消息或含代码/报错/修复意图 → high。启发式即可，
 *  目标是避免 trivial 提示词上浪费 thinking token（30–300/次）。 */
function autoThinkingLevel(message) {
  if (!message) return "off";
  if (
    message.length >= 400 ||
    /(?:error|exception|traceback|failed|fix|refactor|debug|bug|报错|修复|测试|编译)/i.test(message)
  ) {
    return "high";
  }
  return message.length >= 120 ? "low" : "off";
}

// --- 流式识图 ----------------------------------------------------------------
// 主进程 vision:stream 立即返回 requestId，识别增量/结果通过 pi:event 的
// __vision_stream__ 事件推送；渲染进程按 requestId 匹配挂起的 Promise，
// 增量实时渲染到本地预渲染块上（识别过程可见）。

const visionWaiters = new Map();
window.__visionWaiters = visionWaiters; // chat-events 的 __vision_stream__ 分发入口

let visionSeq = 0;

/** 发起流式识图；识别期间增量实时渲染到块上，返回完整结果。 */
function visionDescribeStream(message, images, file, block) {
  const requestId = `r${++visionSeq}`;
  return new Promise((resolve) => {
    visionWaiters.set(requestId, {
      resolve,
      onDelta: (delta) => {
        if (!block) return;
        block.visionText = String(block.visionText || "") + delta;
        if (typeof rerenderUserBlock === "function") rerenderUserBlock(block);
      },
    });
    api
      .visionStream(message, images, file)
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

async function sendQueueItem(item) {
  const sendFile = state.activeFile;
  let message = item.message;
  let images = item.images;
  let pendingVisionBlock = null;
  // 所选模型无识图能力：先把用户消息（含图片）本地渲染出来，识图在后台进行，
  // 完成后把描述拼进消息再发给会话所选模型——像真识图模型一样无感（会话模型不变）
  const needsVision = images && images.length && typeof currentModelSupportsImages === "function" && !currentModelSupportsImages();
  if (needsVision) {
    pendingVisionBlock = {
      kind: "user",
      text: message,
      images: images.map((img) => ({ mimeType: img.mimeType, data: img.data })),
      visionPending: true,
      __local: true,
      __file: sendFile, // 切换会话后按此归属恢复本地块
    };
    appendBlock(pendingVisionBlock);
    state.pendingVisionBlocks = state.pendingVisionBlocks || [];
    state.pendingVisionBlocks.push(pendingVisionBlock);
    const described = await visionDescribeStream(message, images, sendFile, pendingVisionBlock);
    const stillPending = state.pendingVisionBlocks.includes(pendingVisionBlock); // message_start 已接管则不再改本地块
    if (stillPending) {
      if (described && described.ok && described.description) {
        message = `${message}\n\n[图片内容（opencode/${described.modelId || "MiMo-V2.5"} 识别）]\n${described.description}`;
        images = undefined;
      } else {
        toast(`图片识别失败（${(described && described.error) || "未知错误"}），图片将按原样发送`, "warning", 5000);
      }
      pendingVisionBlock.visionPending = false;
      pendingVisionBlock.text = message;
      pendingVisionBlock.images = images ? images.map((img) => ({ mimeType: img.mimeType, data: img.data })) : [];
      rerenderUserBlock(pendingVisionBlock);
    }
    // 识图期间切走了会话：消息放回原会话的队列，不把问题发进别的会话；切回后自动续发
    if (state.activeFile !== sendFile) {
      queueStateForFile(sendFile).items.unshift(item);
      renderQueueChips();
      toast("会话已切换，消息仍保留在队列中", "warning", 3000);
      return false;
    }
  }
  // 思考档位「自动」：本次请求前按消息复杂度临时决定（auto 是 pi-desktop 本地档位，
  // pi 侧只认具体级别，故发送前把计算出的级别同步过去）。
  if (state.autoThinking && state.session && state.session.model && state.session.model.reasoning) {
    await api.command({
      type: "set_thinking_level",
      level: autoThinkingLevel(message),
      __sessionFile: sendFile,
    });
  }
  const cmd = { type: "prompt", message, __sessionFile: sendFile };
  if (images && images.length) cmd.images = images;
  const res = await api.command(cmd);
  if (!res || res.success === false) {
    if (pendingVisionBlock) {
      // 未进入历史：移除本地预渲染块，消息放回队首等待重发
      state.pendingVisionBlocks = (state.pendingVisionBlocks || []).filter((b) => b !== pendingVisionBlock);
      const index = state.blocks.indexOf(pendingVisionBlock);
      if (index >= 0) {
        state.blocks.splice(index, 1);
        if (pendingVisionBlock.el) pendingVisionBlock.el.remove();
      }
    }
    queueStateForFile(sendFile).items.unshift(item);
    renderQueueChips();
    if (!res || (!res.cancelled && !res.stale)) {
      toast((res && res.error) || "消息被拒绝", "error");
    }
    return false;
  }
  if (res.data?.disposition === "handled") {
    if (sendFile === state.activeFile && !state.isStreaming) {
      setRunPhase(null);
      finalizeRunStats({});
    }
    setTimeout(() => maybeDrainQueue(), 0);
    return true;
  }
  if (res.data?.disposition === "queued") return true;
  // 发送成功：当前会话立即置顶可见（新会话此时文件尚未落盘，先放占位条目）
  state.activeMsgCount++; // 不等 message_start 回传，避免「发完立刻切走」被误判为空会话
  const referenceTitle = (item.atts || [])
    .filter((attachment) => ["context-reference", "database"].includes(attachment.kind))
    .map((attachment) => `@${attachment.name || "引用"}`)
    .join(" ");
  upsertCurrentSessionEntry((item.rawText || referenceTitle).split("\n")[0].slice(0, 120) || null);
  refreshSessionsDebounced(); // 会话文件落盘后尽快与磁盘扫描对齐（如扩展命令被即时处理），稍候自动续发队列下一条；
  // 正常触发运行时 isStreaming=true，此检查为空操作
  setTimeout(() => maybeDrainQueue(), 800);
  return true;
}

/** 空闲且队列未暂停时，发出队首消息 */
async function maybeDrainQueue() {
  const qs = queueState();
  if (state.isStreaming || qs.paused || !qs.items.length) return;
  const item = qs.items.shift();
  renderQueueChips();
  // await：识图回退是长耗时操作，串行发送避免多条消息并发识图、事件乱序
  await sendQueueItem(item);
}

/** 一轮结束后的队列调度：插队待发 > 用户主动中断（暂停） > 自动发下一条 */
async function handleQueueOnSettle(wasAborted, sf) {
  // 后台会话的结束不触发发送（主进程只把命令路由到前台频道）
  if (sf && sf !== state.activeFile) return;
  if (jumpPending) {
    const item = jumpPending;
    jumpPending = null;
    queueState().paused = false;
    sendQueueItem(item); // 插队：中断后立即发出
    return;
  }
  const qs = queueState();
  if (!qs.items.length) return;
  if (wasAborted) {
    // 用户主动中断（Esc/停止）：队列转为暂停，chip 保留，可手动发送/取回
    qs.paused = true;
    renderQueueChips();
    return;
  }
  maybeDrainQueue();
}

/** 插队：立即终止当前回复并插入发送（空闲时直接发送） */
function jumpQueuedItem(qid) {
  const qs = queueState();
  const idx = qs.items.findIndex((x) => x.id === qid);
  if (idx < 0) return;
  const [item] = qs.items.splice(idx, 1);
  // 已有待发的插队项（连点）→ 放回队首，只保留最新的一次插队
  if (jumpPending) {
    qs.items.unshift(jumpPending);
    jumpPending = null;
  }
  qs.paused = false;
  renderQueueChips();
  if (!state.isStreaming) {
    sendQueueItem(item);
    return;
  }
  jumpPending = item;
  abortRequested = true; // 主动中断不播放完成提示音
  api.command({ type: "abort" }).then((res) => {
    // 中断失败（如进程已死）→ 消息放回队列，不丢
    if (res && res.success === false && jumpPending === item) {
      jumpPending = null;
      queueState().items.unshift(item);
      renderQueueChips();
      if (!res.cancelled && !res.stale) toast(res.error || "中断失败", "error");
    }
  });
}

/** 取回：从队列移除，文本与附件放回输入区 */
function recallQueuedItem(qid) {
  const qs = queueState();
  const idx = qs.items.findIndex((x) => x.id === qid);
  if (idx < 0) return;
  const [item] = qs.items.splice(idx, 1);
  renderQueueChips();
  if (item.rawText) {
    if (item.rawHtml && typeof els.input.setRichHtml === "function") els.input.setRichHtml(item.rawHtml);
    else els.input.value = item.rawText;
    autogrow();
  }
  if (item.atts && item.atts.length) {
    state.pendingAttachments = item.atts.concat(state.pendingAttachments);
  }
  renderAttachTray();
  if (typeof updateSendEnabled === "function") updateSendEnabled();
  els.input.focus();
}

els.queueChips.addEventListener("click", (e) => {
  const btn = e.target.closest("[data-act]");
  if (!btn) return;
  const chip = btn.closest("[data-qid]");
  if (!chip) return;
  const qid = Number(chip.dataset.qid);
  if (btn.dataset.act === "jump") jumpQueuedItem(qid);
  else if (btn.dataset.act === "recall") recallQueuedItem(qid);
});
