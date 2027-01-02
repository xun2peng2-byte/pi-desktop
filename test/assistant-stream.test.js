"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");

const AssistantStream = require("../src/renderer/assistant-stream");

function assistantMessage() {
  return { role: "assistant", content: [], model: "test-model", timestamp: 1000 };
}

test("reconstructs text from delta-only assistant events", () => {
  const message = assistantMessage();

  AssistantStream.apply(message, { type: "text_start", contentIndex: 0 });
  AssistantStream.apply(message, { type: "text_delta", contentIndex: 0, delta: "stream" });
  AssistantStream.apply(message, { type: "text_delta", contentIndex: 0, delta: "ing" });

  assert.deepEqual(message.content, [{ type: "text", text: "streaming" }]);
  assert.equal(message.model, "test-model");
});

test("end events replace partial text and thinking with authoritative content", () => {
  const message = assistantMessage();

  AssistantStream.apply(message, { type: "thinking_delta", contentIndex: 0, delta: "partial" });
  AssistantStream.apply(message, {
    type: "thinking_end",
    contentIndex: 0,
    content: "complete thought",
    contentSignature: "thinking-signature",
  });
  AssistantStream.apply(message, { type: "text_delta", contentIndex: 1, delta: "partial" });
  AssistantStream.apply(message, {
    type: "text_end",
    contentIndex: 1,
    content: "complete answer",
    contentSignature: "text-signature",
  });

  assert.deepEqual(message.content, [
    {
      type: "thinking",
      thinking: "complete thought",
      thinkingSignature: "thinking-signature",
    },
    { type: "text", text: "complete answer", textSignature: "text-signature" },
  ]);
});

test("keeps tool call slots structurally valid until the final tool call arrives", () => {
  const message = assistantMessage();
  const toolCall = { type: "toolCall", id: "call-1", name: "read", arguments: { path: "README.md" } };

  AssistantStream.apply(message, {
    type: "toolcall_start",
    contentIndex: 0,
    id: "call-1",
    toolName: "read",
  });
  assert.deepEqual(message.content[0], { type: "toolCall", id: "call-1", name: "read", arguments: {} });

  AssistantStream.apply(message, { type: "toolcall_delta", contentIndex: 0, delta: '{"path":' });
  AssistantStream.apply(message, { type: "toolcall_end", contentIndex: 0, toolCall });
  assert.deepEqual(message.content[0], toolCall);
});

test("accumulates raw tool-call argument text for live previews", () => {
  const message = assistantMessage();
  AssistantStream.apply(message, { type: "toolcall_start", contentIndex: 1, id: "call-2", toolName: "artifact" });
  AssistantStream.apply(message, { type: "toolcall_delta", contentIndex: 1, delta: '{"action":"fill",' });
  AssistantStream.apply(message, { type: "toolcall_delta", contentIndex: 1, delta: '"content":"## 目' });
  assert.equal(message.content[1].partialJson, '{"action":"fill","content":"## 目');
  assert.deepEqual(message.content[1].arguments, {}, "参数对象等 toolcall_end 再替换成完整值");

  AssistantStream.apply(message, { type: "toolcall_checkpoint", contentIndex: 1, json: '{"action":"fill"}' });
  assert.equal(message.content[1].partialJson, '{"action":"fill"}');
  AssistantStream.apply(message, { type: "toolcall_delta", contentIndex: 5, delta: "ignored" });
  assert.equal(message.content[5], undefined);
});

test("ignores malformed and unrelated events", () => {
  const message = assistantMessage();

  assert.equal(AssistantStream.apply(message, null), message);
  AssistantStream.apply(message, { type: "text_delta", contentIndex: -1, delta: "ignored" });
  AssistantStream.apply(message, { type: "start" });

  assert.deepEqual(message.content, []);
});

test("chat-history + chat-events + run-runtime: Codex 探索连贯性、热缓存键、工具元数据还原、隐藏悬浮胶囊与中断保文", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const vm = require("node:vm");
  const PiThinkingFilter = require("../src/renderer/thinking-filter");
  const PiRunMetrics = require("../src/renderer/run-metrics");

  const makeEl = (tag = "div") => {
    const classes = new Set();
    const el = {
      tagName: tag.toUpperCase(),
      dataset: {},
      style: {},
      textContent: "",
      innerHTML: "",
      hidden: false,
      childElementCount: 1,
      classList: {
        add(...cs) { cs.forEach((c) => classes.add(c)); },
        remove(...cs) { cs.forEach((c) => classes.delete(c)); },
        toggle(c, force) {
          const on = force == null ? !classes.has(c) : !!force;
          if (on) classes.add(c); else classes.delete(c);
          return on;
        },
        contains(c) { return classes.has(c); },
      },
      querySelector() { return null; },
      querySelectorAll() { return []; },
      addEventListener() {},
      remove() {},
      replaceChildren() {},
      closest() { return null; },
      getAttribute() { return ""; },
      setAttribute() {},
    };
    return el;
  };

  let idSeq = 0;
  let currentPolicy = { mode: "standard", collapseTiming: "immediate", showToolDetails: false };
  let currentKernel = "pi";
  const indicatorEl = makeEl("div");
  indicatorEl.classList.add("hidden");
  const chatEl = makeEl("div");
  const innerEl = makeEl("div");
  chatEl.querySelector = (sel) => (sel === ".chat-inner" ? innerEl : null);

  const ctx = {
    console,
    Date,
    Math,
    Set,
    Map,
    Array,
    Object,
    JSON,
    Number,
    String,
    Boolean,
    Promise,
    setTimeout,
    clearTimeout,
    PiThinkingFilter,
    PiRunMetrics,
    AssistantStream,
    window: { PiRunMetrics },
    document: {
      documentElement: { dataset: {} },
      getElementById() { return null; },
      createElement: makeEl,
    },
    localStorage: { getItem() { return null; }, setItem() {} },
    IntersectionObserver: class { observe() {} disconnect() {} },
    els: {
      chat: chatEl,
      streamingIndicator: indicatorEl,
      statusText: makeEl("span"),
      btnSound: makeEl("button"),
      composerSendMode: makeEl("div"),
      queueChips: makeEl("div"),
    },
    state: {
      activeFile: "s1.jsonl",
      isStreaming: false,
      sendPreparing: false,
      runPhase: null,
      request: { status: "idle", runId: null, clientMessageId: null, error: null },
      session: { backend: "pi", model: { provider: "openai-codex", id: "gpt-5" } },
      statusEntries: new Map(),
      backgroundTasks: [],
      blocks: [],
      toolBlocks: new Map(),
      pendingUserBlocks: [],
      pendingVisionBlocks: [],
      pendingAssistantBlock: null,
      currentActivityGroup: null,
      currentAssistant: null,
      suppressedRunIds: new Set(),
      sendQueues: new Map(),
      queue: { steering: [], followUp: [] },
      history: { revision: 1 },
      runStarts: new Map(),
      turnSources: [],
      activeMsgCount: 0,
    },
    displayedChatFile: "s1.jsonl",
    runSummary: null,
    stickToBottom: true,
    nextBlockId: () => `b_${++idSeq}`,
    transcriptPolicy: () => currentPolicy,
    activeKernel: () => currentKernel,
    timestampMs: (v) => (typeof v === "number" ? v : null),
    messageText: (m) => (typeof m?.content === "string" ? m.content : (m?.content || []).filter((p) => p?.type === "text").map((p) => p.text || "").join("")),
    messageImages: () => [],
    parseUserMessage: (raw) => ({ text: raw, databaseReferences: [], contextReferences: [] }),
    isAutoContinueMessage: () => false,
    isPlanCardBlock: () => false,
    isArtifactTool: () => false,
    isTodoTool: () => false,
    chatImagePayload: () => null,
    resultText: (m) => (typeof m?.content === "string" ? m.content : (m?.content || []).filter((p) => p?.type === "text").map((p) => p.text || "").join("\n")),
    resultImages: () => [],
    restoreNestedCalls: () => {},
    replayTodoFromMessages: () => {},
    createActivityGroup: (startedAt) => ({ id: `g_${++idSeq}`, kind: "activity", items: [], startedAt: startedAt || null, endedAt: null, closed: false, presentationLive: false }),
    attachToolToActivityGroup: (group, toolBlock, timing = {}) => {
      toolBlock.group = group;
      group.items.push(toolBlock);
      if (timing.startedAt != null && group.startedAt == null) group.startedAt = timing.startedAt;
    },
    decorateCompletedTurnBlocks: () => {},
    sentinelObserver: { disconnect() {}, observe() {} },
    unresolvedFileRefs: new Set(),
    syncRunUiTimer: () => {},
    updateChatScrollButton: () => {},
    syncTurnNavigation: () => {},
    scheduleSessionInspectorRender: () => {},
    scrollToBottom: () => {},
    rememberChatPosition: () => {},
    cancelReadingRestore: () => {},
    cancelBottomSettle: () => {},
    renderRaf: 0,
    nextRenderAt: 0,
    refreshStreamingThought: () => {},
    updateSendEnabled: () => {},
    renderQueueChips: () => {},
    refreshRunMetrics: () => {},
    refreshStats: () => {},
    recheckUnresolvedFileChips: () => {},
    trackAssistantEnd: () => {},
    noteRunStepStart: () => {},
    noteRunStepDelta: () => {},
    noteRunStepEnd: () => {},
    newAssistantBlock: (message, streaming) => ({ id: `a_${++idSeq}`, kind: "assistant", message, streaming: !!streaming }),
    appendBlock: (b) => { ctx.state.blocks.push(b); },
    appendToolBlock: (toolBlock, timing) => {
      if (!ctx.state.currentActivityGroup) {
        const g = ctx.createActivityGroup(timing?.startedAt);
        ctx.state.currentActivityGroup = g;
        ctx.state.blocks.push(g);
      }
      ctx.attachToolToActivityGroup(ctx.state.currentActivityGroup, toolBlock, timing);
    },
    closeCurrentActivityGroup: () => {
      if (ctx.state.currentActivityGroup) {
        ctx.state.currentActivityGroup.closed = true;
        ctx.state.currentActivityGroup = null;
      }
    },
    scheduleRender: () => {},
    flushScheduledRender: () => {},
    rerenderBlock: () => {},
    pendingRenders: new Set(),
    finalizeRunStats: () => {},
    finalizeSettledTurnPresentation: () => { ctx.__settledCalled = (ctx.__settledCalled || 0) + 1; },
    api: { command: async () => ({ success: true }) },
    PiTooltip: { setText() {} },
    PiPlatform: { shortcutText: (s) => s, isImeKey: () => false },
    UiMenu: { isOpen: () => false },
    fmtDuration: (s) => `${Math.round(s)}s`,
    errorText: (e) => String(e),
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  for (const rel of ["src/renderer/chat-history.js", "src/renderer/chat-events.js", "src/renderer/run-runtime.js"]) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, "..", rel), "utf8"), ctx, { filename: rel });
  }

  // 1. 历史回放：连续读/搜工具中间夹杂 thinking-only 助手消息时，不拆断 activityGroup；还原工具 exitCode/duration/target/locations
  const built = ctx.createBlocksFromMessages([
    { role: "user", content: "检查代码", timestamp: 1000 },
    { role: "assistant", timestamp: 1100, content: [{ type: "toolCall", id: "t1", name: "read", arguments: { path: "a.js" } }] },
    { role: "toolResult", toolCallId: "t1", toolName: "read", timestamp: 1500, content: [{ type: "text", text: "ok" }], exitCode: 0, target: "a.js", locations: [{ path: "a.js", line: 1 }] },
    { role: "assistant", timestamp: 1600, content: [{ type: "thinking", thinking: "**检查关联文件**" }, { type: "toolCall", id: "t2", name: "grep", arguments: { pattern: "foo" } }] },
    { role: "toolResult", toolCallId: "t2", toolName: "grep", timestamp: 2100, content: [{ type: "text", text: "hit" }], durationMs: 500 },
    { role: "assistant", timestamp: 2200, __historyEndedAt: 3200, stopReason: "stop", usage: { input: 500, output: 100, totalTokens: 600 }, content: [{ type: "text", text: "检查完毕" }] },
  ], { historical: true });
  const activities = built.blocks.filter((b) => b.kind === "activity");
  assert.equal(activities.length, 1, "thinking-only 步骤不应把连续探索工具拆成两组");
  assert.equal(activities[0].items.length, 2);
  assert.deepEqual(Array.from(activities[0].absorbedThinking), ["**检查关联文件**"]);
  const assistants = built.blocks.filter((b) => b.kind === "assistant");
  assert.equal(assistants.length, 1, "活动批次内的纯思考过渡步骤不应在底部遗留错位孤立 assistant 块");
  assert.equal(activities[0].items[0].exitCode, 0);
  assert.equal(activities[0].items[0].target, "a.js");
  assert.deepEqual(activities[0].items[0].locations, [{ path: "a.js", line: 1 }]);
  assert.equal(activities[0].items[0].duration, 0.4);
  assert.equal(activities[0].items[1].duration, 0.5);
  const statsBlock = built.blocks.find((b) => b.kind === "runStats");
  assert.equal(statsBlock.hasTools, true);
  assert.equal(statsBlock.llmDurationMs, 1000);
  assert.equal(statsBlock.outputTokens, 100);

  // 2. isStreaming 历史回放：只把尾部未关闭批次标为 presentationLive，不重标已关闭的旧批次
  const liveBuilt = ctx.createBlocksFromMessages([
    { role: "user", content: "先读再跑", timestamp: 1000 },
    { role: "assistant", timestamp: 1100, content: [{ type: "toolCall", id: "t1", name: "read", arguments: { path: "a.js" } }] },
    { role: "toolResult", toolCallId: "t1", toolName: "read", timestamp: 1200, content: [{ type: "text", text: "ok" }] },
    { role: "assistant", timestamp: 1300, content: [{ type: "text", text: "先改一下" }, { type: "toolCall", id: "t2", name: "bash", arguments: { command: "npm test" } }] },
  ], { isStreaming: true });
  const liveActivities = liveBuilt.blocks.filter((b) => b.kind === "activity");
  assert.equal(liveActivities.length, 2);
  assert.equal(liveActivities[0].closed, true);
  assert.equal(liveActivities[0].presentationLive, false);
  assert.equal(liveActivities[1].closed, false);
  assert.equal(liveActivities[1].presentationLive, true);

  // 3. hotSessionCache 键包含 collapseTiming 和 kernel
  ctx.state.blocks = [{ id: "u1", kind: "user", text: "hi" }];
  vm.runInContext('displayedChatFile = "s1.jsonl";', ctx);
  assert.equal(ctx.tryCacheCurrentChat(), true);
  currentPolicy = { mode: "standard", collapseTiming: "next_turn", showToolDetails: false };
  assert.equal(ctx.tryRestoreHotSession("s1.jsonl", { revision: 1 }), false, "collapseTiming 变更时不能命中旧缓存");
  currentPolicy = { mode: "standard", collapseTiming: "immediate", showToolDetails: false };
  currentKernel = "antigravity-acp";
  assert.equal(ctx.tryRestoreHotSession("s1.jsonl", { revision: 1 }), false, "kernel 变更时不能命中旧缓存");
  currentKernel = "pi";
  assert.equal(ctx.tryRestoreHotSession("s1.jsonl", { revision: 1 }), true, "mode/collapseTiming/kernel 全一致时命中热缓存");

  // 4. 流式与发送期间保持 #streaming-indicator 隐藏，且普通 phase 不写入页脚
  ctx.state.isStreaming = true;
  ctx.state.runPhase = "thinking";
  ctx.updateRunIndicator();
  assert.equal(indicatorEl.classList.contains("hidden"), true);
  assert.equal(ctx.state.statusEntries.get("agent") || null, null);

  // 5. ACP 静默思考：messageHasThinking 在 antigravity-acp 下返回 false
  ctx.state.session = { backend: "antigravity-acp" };
  assert.equal(ctx.messageHasThinking({ role: "assistant", content: [{ type: "thinking", thinking: "hidden" }] }), false);

  // 6. 中断终态空 content 不清空已流式正文
  ctx.state.session = { backend: "pi" };
  ctx.state.currentAssistant = {
    id: "a_stream",
    kind: "assistant",
    streaming: true,
    message: { role: "assistant", content: [{ type: "text", text: "已输出的部分结论" }] },
  };
  ctx.state.blocks = [ctx.state.currentAssistant];
  ctx.handleMessageEndEvent({ message: { role: "assistant", stopReason: "aborted", content: [] } });
  assert.equal(PiThinkingFilter.visibleMessageText(ctx.state.blocks[0].message), "已输出的部分结论");

  // 7. 实时流式：活动批次打开期间的纯思考过渡步骤在 message_end 时被静默吸收，不遗留底部孤立 assistant 块
  const openGroup = ctx.createActivityGroup(5000);
  ctx.state.currentActivityGroup = openGroup;
  const minorThinkingBlock = {
    id: "a_minor",
    kind: "assistant",
    streaming: true,
    message: { role: "assistant", content: [{ type: "thinking", thinking: "**继续检索**" }] },
  };
  ctx.state.currentAssistant = minorThinkingBlock;
  ctx.state.blocks = [openGroup, minorThinkingBlock];
  ctx.handleMessageEndEvent({
    message: {
      role: "assistant",
      stopReason: "toolUse",
      content: [
        { type: "thinking", thinking: "**继续检索**" },
        { type: "toolCall", id: "t_next", name: "grep", arguments: { pattern: "bar" } },
      ],
    },
  });
  assert.equal(minorThinkingBlock.absorbedIntoActivity, true);
  assert.deepEqual(Array.from(openGroup.absorbedThinking), ["**继续检索**"]);
  assert.equal(ctx.state.blocks.includes(minorThinkingBlock), false);
  assert.equal(openGroup.closed, false);
});
