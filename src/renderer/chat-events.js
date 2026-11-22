"use strict";

// ---------------------------------------------------------------------------
// RPC 事件处理
// ---------------------------------------------------------------------------

/** 工具参数实时展示：HTML / SVG 内嵌对话，文档进入侧栏，exit_plan_mode 显示方案卡片。 */
function forwardArtifactToolCall(message, assistantEvent) {
  if (!assistantEvent || !/^toolcall_/.test(assistantEvent.type || "")) return;
  const part = Array.isArray(message.content) ? message.content[assistantEvent.contentIndex] : null;
  if (!part || part.type !== "toolCall") return;
  if (part.name === "exit_plan_mode" && window.PlanMode) PlanMode.onToolCallPart(part);
  if (part.name !== "artifact" || !window.ArtifactDock) return;
  ArtifactDock.onToolCallPart(part, assistantEvent.type === "toolcall_end");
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

const SESSION_TITLE_FALLBACK = new Set(["", "会话", "未命名会话", "(empty session)"]);

/** 会话文件 → 标题（后台会话的事件不带标题，从列表快照取） */
function sessionTitleOf(file) {
  const listed = (state.sessions || []).find((session) => session.file === file);
  const title = listed && typeof listed.title === "string" ? listed.title.trim() : "";
  return SESSION_TITLE_FALLBACK.has(title) ? "" : title;
}

/** 本轮最终回答的摘要：通知卡片/系统通知里让人一眼知道「跑完了什么」 */
function lastAssistantPreview() {
  const blocks = state.blocks || [];
  for (let i = blocks.length - 1; i >= 0; i -= 1) {
    const block = blocks[i];
    if (!block || block.kind !== "assistant" || !block.message) continue;
    const text = GenuiSegments.plainText(PiThinkingFilter.visibleMessageText(block.message));
    if (text && text.trim()) return text.trim();
  }
  return "";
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

function handleEvent(raw) {
  if (!raw || typeof raw !== "object") return;
  const { __sf, ...event } = raw;
  // 计时用的开始时间在这里就要取出来：下面的清账会把 runStarts 里的记录删掉。
  const runStartedAt = __sf && event.type === "agent_settled" ? state.runStarts.get(__sf) : undefined;

  // 按会话记录运行开始时间（先于前/后台过滤：后台会话的起止也要记账，
  // 这样切换到正在运行的会话时，「工作中」计时接着走而不是从 0 重来）
  if (__sf) {
    if (event.type === "agent_start" && !state.runStarts.has(__sf)) state.runStarts.set(__sf, Date.now());
    else if (event.type === "agent_settled" || event.type === "__rpc_exit__") {
      state.runStarts.delete(__sf);
    }
  }

  const eventPhase = event.type === "agent_start" ? "thinking"
    : event.type === "message_start" && event.message && event.message.role === "assistant" ? "responding"
      : event.type === "tool_execution_start" ? "tool"
        : event.type === "tool_execution_end" ? "thinking"
          : event.type === "compaction_start" ? "compacting"
            : event.type === "compaction_end" ? "thinking"
              : event.type === "auto_retry_start" ? "retrying"
                : event.type === "auto_retry_end" ? "thinking"
                  : event.type === "extension_ui_request" && ["select", "confirm", "input", "editor"].includes(event.method) ? "waiting"
                    : event.type === "agent_end" ? (event.willRetry || event.autoRetryPending ? "retrying" : "finishing")
                      : event.type === "agent_settled" ? (event.autoRetryPending ? "retrying" : null)
                        : null;
  if (eventPhase && (!__sf || __sf === state.activeFile)) setRunPhase(eventPhase);
  if (event.type === "agent_settled" && !event.autoRetryPending && (!__sf || __sf === state.activeFile)) setRunPhase(null);
  const eventFile = __sf || state.activeFile;
  if (event.type === "agent_start") agentErrors.delete(eventFile);
  if (event.type === "agent_end" && event.error && !event.willRetry && !event.autoRetryPending) {
    agentErrors.set(eventFile, typeof event.error === "string" ? event.error : event.error.message || String(event.error));
  }

  // 重启恢复结果由主进程事件推送（app:init 不再等恢复完成）：
  // 响应与事件两条路径共用本函数，重复到达只提示一次。
  if (event.type === "__restart_recovery__") {
    applyRestartRecovery(event);
    return;
  }

  // 用量是全局看板数据，后台会话的 usage 更新也必须穿透当前会话过滤。
  if (event.type === "__usage_updated__") {
    if (window.UsagePanel) window.UsagePanel.onUsageUpdated(event);
    return;
  }

  // 已打开的子代理标签先接收结构化工具事件，后台父会话同样实时更新。
  if (["tool_execution_start", "tool_execution_update", "tool_execution_end"].includes(event.type) && window.SubagentPanel) {
    window.SubagentPanel.updateFromEvent(__sf || state.activeFile, event);
  }

  // 插话簿记先于后台过滤：后台会话的插话同样要出列或退回队列
  noteSteerEvent(eventFile, event);

  // 后台会话事件：不干扰当前视图；项目正在切换时 activeFile 为空，
  // 旧频道的迟到事件也必须走后台路径，不能写进新项目的空白页。
  if (__sf && __sf !== state.activeFile) {
    if (event.type === "extension_ui_request" && ["select", "confirm", "input", "editor"].includes(event.method)) {
      notifyDone();
      {
        NotificationCenter.showApproval({ sessionFile: __sf, sessionTitle: sessionTitleOf(__sf) });
      }
    } else if (event.type === "agent_settled") {
      notifyDone(); // 完成提示音 + 失焦时闪烁任务栏
      recordTaskDone({ sessionFile: __sf, sessionTitle: sessionTitleOf(__sf), error: agentErrors.get(eventFile) || event.error || false });
      agentErrors.delete(eventFile);
      refreshSessions();
      if (window.WorkspaceTabs) WorkspaceTabs.markDone(__sf);
    }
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

  switch (event.type) {
    case "__codex_device_code__":
    case "__openai_device_code__": {
      toast(`${event.type === "__openai_device_code__" ? "OpenAI" : "Codex"} 登录需要设备代码：${event.userCode || "未知"}；已打开验证页面`, "info", 120000);
      return;
    }

    case "__vision_stream__": {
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
      return;
    }

    case "__pool_status__": {
      // 运行指示：主进程推送的运行中会话清单（跨项目）
      if (applyRunningSessions(event.running || [])) {
        renderSessionList();
      }
      return;
    }

    case "__rpc_exit__": {
      if (window.ArtifactDock) ArtifactDock.onRunEnd();
      // 只有当前活动会话的意外退出才提示（主动停止已被主进程过滤）
      resetExtensionUi();
      applyBackgroundTasks([]);
      if (!state.connected) return;
      state.connected = false;
      setConnDot("disconnected");
      setStreaming(false);
      setRunPhase(null);
      finalizeRunStats({ error: true }); // 进程死了，本轮定格为出错
      if (jumpPending) {
        // 进程死在插队中断途中 → 消息放回队列，不丢
        queueState().items.unshift(jumpPending);
        jumpPending = null;
        renderQueueChips();
      }
      const code = event.code != null ? `code ${event.code}` : event.signal || "unknown";
      if (SMOKE) console.log(`[smoke] rpc exit event ${code}`);
      // 主动改配置引起的重启（*‑changed）不是意外退出，不要用红色错误吓人。
      const planned = typeof event.signal === "string" && event.signal.endsWith("-changed");
      toast(planned ? "智能体连接已按新配置重启，正在重连…" : `pi 进程意外退出（${code}），正在自动重连…`, planned ? "info" : "error", 8000);
      setTimeout(() => {
        if (!state.connected && state.cwd) connectTo(state.cwd);
      }, 1500);
      return;
    }

    case "agent_start":
      if (window.ArtifactDock) ArtifactDock.onRunStart();
      state.turnPresentationRevision += 1;
      setStreaming(true);
      setRunPhase("thinking");
      abortRequested = false;
      ensureRunSummary();
      return;

    case "agent_end":
    case "agent_settled":
      if (window.Worktrees) Worktrees.refresh(400);
      if (window.PlanMode && !event.willRetry && !event.autoRetryPending) PlanMode.settle();
      if (event.type === "agent_end") {
        if (event.error && !event.willRetry && !event.autoRetryPending) {
          const lastAgentError = agentErrors.get(eventFile);
          const last = [...state.blocks].reverse().find((block) => block.kind === "assistant" || block.kind === "user");
          if (last && last.kind === "assistant" && last.stopReason === "error") {
            last.message = { ...last.message, errorMessage: last.message?.errorMessage || lastAgentError };
            flushScheduledRender(last);
          } else {
            const hint = PiMessageErrors.explain(lastAgentError);
            appendBlock({ kind: "notice", level: "error", text: hint.text, action: { label: hint.label, kind: hint.action } });
          }
        }
        state.settlingTurnRevision = state.turnPresentationRevision;
        if (event.willRetry || event.autoRetryPending) {
          // 中间失败不是本轮最终结果。立即移除，避免在下一次尝试开始前闪出红框。
          state.retryArtifact = removeLastAssistantBlock(state.blocks);
          state.retryArtifactHandled = true;
        } else {
          state.retryArtifact = null;
          state.retryArtifactHandled = false;
        }
      }
      // agent_end 只结束低层 run；Pi 仍可能在此后处理队列、重试或压缩。
      // 运行态、计时与完成态都等 agent_settled。
      if (event.type === "agent_settled") {
        if (event.autoRetryPending) return; // 自动续跑仍属同一轮，不能提前生成完成态文件汇总
        if (state.settlingTurnRevision != null && state.settlingTurnRevision !== state.turnPresentationRevision) return;
        if (window.ArtifactDock) ArtifactDock.onRunEnd();
        state.settlingTurnRevision = null;
        setStreaming(false);
        setRunPhase(null);
        finalizeRunStats({
          aborted: abortRequested || !!(runSummary && runSummary.lastStopReason === "aborted"),
          error: !!(agentErrors.get(eventFile) || event.error || (runSummary && runSummary.lastStopReason === "error")),
        });
        const aborted = abortRequested || !!(runSummary && runSummary.lastStopReason === "aborted");
        const failed = !!(agentErrors.get(eventFile) || event.error || (runSummary && runSummary.lastStopReason === "error"));
        const hadActivity = runHadActivity;
        finalizeSettledTurnPresentation();
        runHadActivity = false;
        const wasAborted = abortRequested;
        abortRequested = false;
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
        agentErrors.delete(eventFile);
        refreshSessionsDebounced();
        handleQueueOnSettle(wasAborted, __sf);
        // 当前会话完成但其标签未激活（正在看 Git/数据库页）→ 标签打未读点
        if (__sf && window.WorkspaceTabs) WorkspaceTabs.markDone(__sf);
        if (SMOKE) {
          const assistant = state.blocks.find((b) => b.kind === "assistant");
          console.log(`[smoke] settled, blocks=${state.blocks.length}, streamed=${JSON.stringify(messageText((assistant || {}).message || {}))}`);
        }
      }
      return;

    case "auto_retry_failed":
      if (window.ArtifactDock) ArtifactDock.onRunEnd();
      // 恢复 prompt 未能发出时，刚才的错误就是最终结果，必须重新展示。
      if (state.retryArtifact && !state.blocks.includes(state.retryArtifact)) appendBlock(state.retryArtifact);
      state.retryArtifact = null;
      state.retryArtifactHandled = false;
      state.settlingTurnRevision = null;
      setStreaming(false);
      setRunPhase(null);
      finalizeRunStats({ error: true });
      finalizeSettledTurnPresentation();
      runHadActivity = false;
      refreshStats();
      refreshSessionsDebounced();
      return;

    case "message_start": {
      const message = event.message;
      if (!message) return;
      if (message.role === "user") {
        const rawText = messageText(message).trim();
        // 识图回退的本地预渲染块：pi 已广播真实用户消息，移除过渡展示，走标准渲染
        const pendingVision = (state.pendingVisionBlocks || []).shift();
        if (pendingVision) {
          const index = state.blocks.indexOf(pendingVision);
          if (index >= 0) {
            state.blocks.splice(index, 1);
            if (pendingVision.el) pendingVision.el.remove();
          }
        }
        if (isAutoContinueMessage(rawText)) {
          // agent_end 已经处理过当前无效块；重连等丢事件场景再走兜底移除。
          if (state.retryArtifactHandled) {
            state.retryArtifact = null;
            state.retryArtifactHandled = false;
          } else removeLastAssistantBlock(state.blocks);
          return;
        }
        const parsed = parseUserMessage(rawText);
        const text = parsed.text;
        state.retryArtifact = null;
        state.retryArtifactHandled = false;
        state.activeMsgCount++;
        closeCurrentActivityGroup();
        const images = messageImages(message);
        if (text || images.length || parsed.databaseReferences.length || parsed.contextReferences.length) {
          collapseDeferredTurnProcesses();
          const userBlock = {
            kind: "user", text, rawText, images,
            databaseRefs: parsed.databaseReferences, contextRefs: parsed.contextReferences,
            entryId: message.__historyEntryId || null,
            ts: message.timestamp || null,
          };
          appendBlock(userBlock);
          // steer 插队提问：上一段统计先定格，再为本问题另起一段
          if (runSummary && runSummary.statsBlock && !runSummary.statsBlock.finalized) finalizeRunStats({});
          newRunStatsBlock(userBlock);
          refreshRunMetrics(); // 轮次 +1，指标行立即跟上
        }
      } else if (message.role === "assistant") {
        // 已收到下一次模型消息，说明恢复 prompt 确实启动；旧错误不再需要回滚。
        state.retryArtifact = null;
        state.retryArtifactHandled = false;
        state.activeMsgCount++;
        // 首条助手消息产生时 pi 才把会话文件落盘 → 尽快刷新列表换成真实数据
        if (pendingStubs.has(state.activeFile)) refreshSessionsDebounced();
        noteRunStepStart(); // 一步一个助手消息：tok/s 的计时起点
        const block = newAssistantBlock(message, true);
        state.currentAssistant = block;
        appendBlock(block);
        refreshRunMetrics(); // 步数 +1
      }
      return;
    }

    case "message_update": {
      noteRunStepDelta(); // 首个增量决定 tok/s 的计时窗口
      let block = state.currentAssistant;
      let message = event.message;
      if (!message && block) message = AssistantStream.apply(block.message, event.assistantMessageEvent);
      if (!message && !block && event.assistantMessageEvent) {
        // 中途切入流式会话，漏掉了 message_start：建空壳累积增量，
        // message_end 会用完整消息替换；否则整段输出永久丢失。
        message = AssistantStream.apply({ role: "assistant", content: [] }, event.assistantMessageEvent);
        state.activeMsgCount++;
      }
      if (!message || message.role !== "assistant") return;
      if (!block) {
        block = newAssistantBlock(message, true);
        state.currentAssistant = block;
        appendBlock(block);
      } else {
        block.message = message;
      }
      if (!block.activityBoundaryApplied && assistantMessageVisible(message)) {
        closeCurrentActivityGroup();
        block.activityBoundaryApplied = true;
      }
      forwardArtifactToolCall(message, event.assistantMessageEvent);
      scheduleRender(block);
      return;
    }

    case "message_end": {
      const message = event.message;
      if (!message) return;
      if (message.role === "assistant") {
        let block = state.currentAssistant;
        trackAssistantEnd(message); // 无论块是否存在（迟连接漏 start）都累计本轮成本
        if (!block && assistantMessageVisible(message)) {
          // 漏掉了 message_start（如中途切入流式会话）：用完整消息建块，否则输出永久丢失。
          block = newAssistantBlock(message, false);
          state.activeMsgCount++;
          state.currentAssistant = block;
          appendBlock(block);
        }
        if (block) {
          block.message = message;
          block.streaming = false;
          block.stopReason = message.stopReason;
          block.usage = message.usage;
          if (assistantMessageVisible(message)) {
            flushScheduledRender(block);
          } else {
            const index = state.blocks.indexOf(block);
            if (index >= 0) state.blocks.splice(index, 1);
            if (block.el) block.el.remove();
          }
          state.currentAssistant = null;
        }
        const visible = assistantMessageVisible(message);
        if (visible && (!block || !block.activityBoundaryApplied)) {
          closeCurrentActivityGroup();
          if (block) block.activityBoundaryApplied = true;
        }
        // 迟连接时补齐未收到 start 事件的工具记录；可见文本后的调用归入新批次。
        for (const part of message.content || []) {
          if (part.type === "toolCall" && part.id && !state.toolBlocks.has(part.id)) {
            const toolBlock = toolBlockFromCall(part);
            state.toolBlocks.set(part.id, toolBlock);
            if (isPlanCardBlock(toolBlock)) {
              closeCurrentActivityGroup();
              appendBlock(toolBlock);
            } else appendToolBlock(toolBlock, { startedAt: message.timestamp });
          }
        }
        // 每条助手消息落地即结算本步实测速度，并刷新 token/上下文统计，
        // 不必等整轮 agent_settled（一轮可能跑很久，期间一直显示旧值）
        noteRunStepEnd(message.usage);
        refreshStats();
        // 消息落地时复查文件 chip：轮次中「待生成」的文件此刻一般已写完，
        // 之前降级为普通样式的引用可升级为可点击 chip
        recheckUnresolvedFileChips();
      } else if (message.role === "toolResult" && message.usage) {
        const total = message.usage.cost?.total || 0;
        if (runSummary?.statsBlock) runSummary.statsBlock.cost += total;
        refreshStats();
      }
      if (message.role === "toolResult" && message.nestedCalls) {
        const parent = state.toolBlocks.get(message.toolCallId);
        if (parent) { restoreNestedCalls(parent, message.nestedCalls); rerenderBlock(parent); }
      }
      return;
    }

    case "tool_execution_start": {
      let block = state.toolBlocks.get(event.toolCallId);
      if (!block) {
        block = { kind: "tool", toolCallId: event.toolCallId };
        state.toolBlocks.set(event.toolCallId, block);
      }
      block.name = event.toolName;
      block.args = event.args || {};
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
        rerenderBlock(parent);
      } else if (isPlanCardBlock(block)) {
        // 方案卡片不并入「已执行 N 项操作」：单独一块，后续操作另起一批
        if (!block.el) {
          closeCurrentActivityGroup();
          appendBlock(block);
        } else rerenderBlock(block);
      } else if (!block.group) appendToolBlock(block, { startedAt: block.startedAt });
      else rerenderBlock(block);
      if (block.name === "artifact" && window.ArtifactDock) ArtifactDock.onToolStart(block);
      updateRunIndicator();
      scrollToBottom();
      return;
    }

    case "tool_execution_update": {
      const block = state.toolBlocks.get(event.toolCallId);
      if (!block) return;
      block.lastActivityAt = Date.now();
      block.output = resultText(event.partialResult);
      block.details = (event.partialResult && event.partialResult.details) || block.details;
      // 输出只在审阅栏「操作」页显示：正在看这个工具时直接改文本（textContent 天然防注入且零解析开销）
      const showing = state.inspectorOpen && state.inspectorTab === "tool" && state.inspectorToolId === block.toolCallId;
      const outEl = showing ? els.sessionInspectorBody.querySelector(".tool-output") : null;
      if (outEl) {
        const text = block.output || "执行中…";
        if (outEl.textContent !== text) outEl.textContent = text;
      }
      // 命令行内如果用户已经原位展开，直接轻量增量更新其输出节点（不触发全块重建）
      const inlineOutEl = block.el ? block.el.querySelector(".tool-output") : null;
      if (inlineOutEl) {
        const text = block.output || "执行中…";
        if (inlineOutEl.textContent !== text) {
          const atBottom = inlineOutEl.scrollHeight - inlineOutEl.scrollTop - inlineOutEl.clientHeight < 24;
          inlineOutEl.textContent = text;
          if (atBottom) inlineOutEl.scrollTop = inlineOutEl.scrollHeight;
        }
      }
      // 命令行内只有命令预览，逐段输出（约每 100ms 一次）不必重建行和整个审阅栏（会连带刷新 git 工作区）；
      // 子任务 / 待办等工具的行内进度来自 details，仍按节流重渲染。
      if (block.name !== "bash") scheduleRender(block);
      updateRunIndicator();
      return;
    }

    case "tool_execution_end": {
      const block = state.toolBlocks.get(event.toolCallId);
      if (!block) return;
      const endedAt = Date.now();
      if (block.startedAt) block.duration = (endedAt - block.startedAt) / 1000;
      block.output = resultText(event.result);
      block.images = resultImages(event.result);
      block.details = (event.result && event.result.details) || null;
      block.exitCode = event.result && (event.result.exitCode ?? event.result.exit_code ?? block.exitCode);
      block.cancelled = !!(event.result && event.result.cancelled);
      const logicalError = !!event.isError || !!(block.details && block.details.error);
      block.status = logicalError ? "error" : "done";
      if (block.group && (block.group.endedAt == null || endedAt > block.group.endedAt)) block.group.endedAt = endedAt;
      if (isTodoTool(event.toolName) && !logicalError) applyTodoDetails(block.details);
      if (block.name === "artifact" && window.ArtifactDock) ArtifactDock.onToolEnd(block);
      else if (window.Worktrees && /^(edit|write|apply_patch|bash)$/.test(block.name || "")) Worktrees.refresh(600);
      rerenderBlock(block);
      updateRunIndicator();
      scrollToBottom();
      return;
    }

    case "queue_update":
      state.queue = { steering: event.steering || [], followUp: event.followUp || [] };
      renderQueueChips();
      return;

    case "compaction_start":
      setRunPhase("compacting");
      setStatusEntry("compaction", null);
      compactionCachePending = true;
      return;

    case "compaction_cache_stats": {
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
      return;
    }

    case "compaction_end": {
      compactionCachePending = false;
      if (state.isStreaming) setRunPhase("thinking");
      setStatusEntry("compaction", null);
      if (event.result) {
        appendBlock({
          kind: "notice",
          text: `上下文已压缩 · ${fmtTokens(event.result.tokensBefore)} → ${fmtTokens(event.result.estimatedTokensAfter)} tokens`,
          level: "",
        });
      } else if (event.aborted) {
        appendBlock({ kind: "notice", text: "上下文压缩已取消", level: "warn" });
      } else if (event.errorMessage) {
        appendBlock({ kind: "notice", text: `上下文压缩失败：${event.errorMessage}`, level: "error" });
      }
      refreshStats();
      return;
    }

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

    case "entry_appended":
      if (event.entry?.type === "usage") refreshStats();
      return;

    case "extension_error":
      toast(`扩展出错：${event.error || "未知错误"}`, "error", 8000);
      return;

    case "extension_ui_request":
      handleExtensionUi(event);
      return;

    case "extension_ui_resolved":
      resolveExtensionUi(event.id);
      return;

    case "bash_execution_update":
      return; // v1 无内置终端

    default:
      return;
  }
}
