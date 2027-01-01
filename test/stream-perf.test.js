"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");

const AssistantStream = require("../src/renderer/assistant-stream");
const ThinkingFilter = require("../src/renderer/thinking-filter");
const PiRunMetrics = require("../src/renderer/run-metrics");

const readRenderer = (name) => fs.readFileSync(path.join(__dirname, "..", "src", "renderer", name), "utf8");

test("AssistantStream supports streamed image events and applyBatch", () => {
  const message = { role: "assistant", content: [] };
  AssistantStream.applyBatch(message, [
    { type: "text_start", contentIndex: 0 },
    { type: "text_delta", contentIndex: 0, delta: "Chart:" },
    { type: "image", contentIndex: 1, image: { type: "image", data: "QUJD", mimeType: "image/png" } },
  ]);
  assert.deepEqual(message.content, [
    { type: "text", text: "Chart:" },
    { type: "image", data: "QUJD", mimeType: "image/png" },
  ]);
});

test("ThinkingFilter O(Δ) prefix caching matches fresh full parse across large code, think, and DCP streams", () => {
  const prefix = "const list: Array<Record<string, number>> = [];\n".repeat(12); // >500 chars with `<`
  const chunks = [
    prefix,
    prefix + "Check x < y and <thi",
    prefix + "Check x < y and <think>hidden reasoning <alpha>",
    prefix + "Check x < y and <think>hidden reasoning <alpha></think> visible <dcp-id>m01",
    prefix + "Check x < y and <think>hidden reasoning <alpha></think> visible <dcp-id>m01</dcp-id> done!",
  ];
  const streamFilter = ThinkingFilter.createStreamFilter();
  for (const full of chunks) {
    const viaCached = ThinkingFilter.stripThinking(full);
    const viaStream = streamFilter.process(full);
    // Fresh reference via stripThinkingParts on split short chunks (<256 chars each)
    const pieces = [];
    for (let i = 0; i < full.length; i += 100) pieces.push(full.slice(i, i + 100));
    const reference = ThinkingFilter.stripThinkingParts(pieces).join("");
    assert.equal(viaCached, reference);
    assert.equal(viaStream, reference);
  }
  const finalOut = ThinkingFilter.stripThinking(chunks.at(-1));
  assert.ok(finalOut.includes("Array<Record<string, number>>"));
  assert.ok(finalOut.includes("visible  done!"));
  assert.ok(!finalOut.includes("hidden reasoning"));
  assert.ok(!finalOut.includes("dcp-id"));
});

test("PiRunMetrics.getTurnTelemetry extracts TTFT, duration, tok/s, and tokens across block shapes", () => {
  const assistantBlock = {
    kind: "assistant",
    firstTokenMs: 420,
    durationMs: 2800,
    usage: { input: 1000, output: 200, cacheRead: 200, cacheWrite: 0, total: 1400 },
  };
  const telemetry = PiRunMetrics.getTurnTelemetry(assistantBlock);
  assert.equal(telemetry.firstTokenMs, 420);
  assert.equal(telemetry.durationMs, 2800);
  assert.equal(telemetry.inputTokens, 1000);
  assert.equal(telemetry.outputTokens, 200);
  assert.equal(telemetry.totalTokens, 1400);
  assert.ok(telemetry.tokPerSec > 80 && telemetry.tokPerSec < 90);

  const turnActionsBlock = {
    kind: "turnActions",
    statsBlock: {
      startedAt: 1000,
      endedAt: 4000,
      firstTokenMs: 500,
      inputTokens: 800,
      outputTokens: 250,
      totalTokens: 1050,
    },
  };
  const turnTel = PiRunMetrics.getTurnTelemetry(turnActionsBlock);
  assert.equal(turnTel.durationMs, 3000);
  assert.equal(turnTel.firstTokenMs, 500);
  assert.equal(turnTel.tokPerSec, 100);
  assert.equal(turnTel.totalTokens, 1050);

  // Cached summarize invalidates when block length or tail usage changes
  const blocks = [{ kind: "user" }, { kind: "assistant" }];
  const s1 = PiRunMetrics.summarize({ blocks, liveRate: { tps: 50, streaming: true } });
  const s2 = PiRunMetrics.summarize({ blocks, liveRate: { tps: 75, streaming: true } });
  assert.equal(s1.turns, 1);
  assert.equal(s2.steps, 1);
  blocks[1].usage = { input: 10, output: 20, cacheRead: 0, cacheWrite: 0, total: 30 };
  const s3 = PiRunMetrics.summarize({ blocks });
  assert.equal(s3.tokens.total, 30);
});

test("chat-events routes ACP session_meta_update, acp_phase, acp_plan_update, acp_commands_update, inline usage, and post-abort steer", () => {
  const calls = {
    pickerRebuilt: 0,
    modePickerUpdated: 0,
    planUpdates: [],
    commandUpdates: [],
    statsRefreshes: 0,
    runMetricsRefreshes: 0,
    phases: [],
    renders: 0,
  };
  const state = {
    activeFile: "acp.jsonl",
    cwd: "/repo",
    session: { backend: "antigravity-acp", sessionFile: "acp.jsonl", acpMode: "default" },
    models: [],
    providerNames: {},
    providerMeta: {},
    kernels: { mode: "auto" },
    thinkingLevels: ["off"],
    commands: [{ name: "local-skill", description: "Local skill", source: "skill" }],
    blocks: [],
    toolBlocks: new Map(),
    runStarts: new Map(),
    runDetails: new Map(),
    lastEventSeqByFile: new Map(),
    suppressedRunIds: new Set(["old-run"]),
    request: { status: "aborted", runId: null, error: null },
    isStreaming: false,
    runPhase: null,
    activeMsgCount: 0,
    pendingUserBlocks: [],
    pendingVisionBlocks: [],
    acpPlan: [],
    stats: null,
  };
  const ctx = vm.createContext({
    window: {
      applyAcpPlanUpdate: (entries) => calls.planUpdates.push(entries),
      updateAcpModePicker: () => { calls.modePickerUpdated += 1; },
      updateAcpCommands: (cmds) => {
        calls.commandUpdates.push(cmds);
        // Mirror session-controls.js: preserve existing skill commands in state.commands
        const skills = (state.commands || []).filter((c) => c && c.source === "skill");
        state.commands = [...skills, ...(Array.isArray(cmds) ? cmds : [])];
      },
    },
    state,
    els: { sessionName: { value: "" } },
    AssistantStream,
    PiThinkingFilter: ThinkingFilter,
    noteSteerEvent: () => {},
    setRunPhase: (phase) => { state.runPhase = phase; calls.phases.push(phase); },
    setRequestStatus: (status, patch = {}) => { state.request = { ...state.request, ...patch, status }; },
    setStreaming: (on) => { state.isStreaming = !!on; },
    rebuildModelPicker: () => { calls.pickerRebuilt += 1; },
    updatePickerLabels: () => {},
    updateAcpSwarmToggle: () => {},
    refreshStats: () => { calls.statsRefreshes += 1; },
    refreshRunMetrics: () => { calls.runMetricsRefreshes += 1; },
    ensureRunSummary: () => {},
    noteRunStepStart: () => {},
    noteRunStepDelta: () => {},
    noteRunStepEnd: () => {},
    newAssistantBlock: (message, streaming) => ({ kind: "assistant", message, streaming }),
    appendBlock: (b) => state.blocks.push(b),
    rerenderBlock: () => { calls.renders += 1; },
    scheduleRender: () => { calls.renders += 1; },
    flushScheduledRender: () => { calls.renders += 1; },
    closeCurrentActivityGroup: () => {},
    collapseDeferredTurnProcesses: () => {},
    newRunStatsBlock: () => {},
    runSummary: null,
    messageText: (m) => (typeof m?.content === "string" ? m.content : ""),
    messageImages: () => [],
    parseUserMessage: (t) => ({ text: t, databaseReferences: [], contextReferences: [] }),
    isAutoContinueMessage: () => false,
    assistantMessageVisible: () => true,
    updateRunIndicator: () => {},
    scrollToBottom: () => {},
    appendToolBlock: (b) => state.blocks.push(b),
    isPlanCardBlock: () => false,
    isArtifactTool: () => false,
    isTodoTool: () => false,
    resultText: (r) => (typeof r === "string" ? r : ""),
    resultImages: () => [],
    trackAssistantEnd: () => {},
    recheckUnresolvedFileChips: () => {},
    setStatusEntry: () => {},
    upsertSessionEntry: () => {},
    refreshSessionsDebounced: () => {},
    pendingStubs: new Set(),
  });
  vm.runInContext(readRenderer("chat-events.js"), ctx, { filename: "chat-events.js" });

  // 1. session_meta_update syncs ACP mode/model/thinking/configOptions/commands live
  ctx.handleEvent({
    __sf: "acp.jsonl",
    type: "session_meta_update",
    acpMode: "auto",
    acpModes: [{ id: "default" }, { id: "auto" }],
    model: { provider: "antigravity-acp", id: "gemini-4-neon" },
    thinkingLevel: "high",
    thinkingLevels: ["low", "medium", "high"],
    configOptions: [{ id: "mode", value: "auto" }],
    commands: [{ name: "review", description: "Review code", inputHint: "<path>" }],
  });
  assert.equal(state.session.acpMode, "auto");
  assert.equal(state.session.model.id, "gemini-4-neon");
  assert.equal(state.session.thinkingLevel, "high");
  assert.deepEqual(state.thinkingLevels, ["low", "medium", "high"]);
  assert.equal(state.commands.length, 2, "must preserve local skill commands when updateAcpCommands runs");
  assert.equal(state.commands[0].source, "skill");
  assert.equal(state.commands[1].name, "review");
  assert.equal(calls.pickerRebuilt, 1);
  assert.equal(calls.modePickerUpdated, 1);
  assert.equal(calls.commandUpdates.length, 1);

  // Also verify acp_commands_update preserves existing skill commands before calling updateAcpCommands
  ctx.handleEvent({
    __sf: "acp.jsonl",
    type: "acp_commands_update",
    commands: [{ name: "explain", description: "Explain code", source: "acp" }],
  });
  assert.deepEqual(state.commands.map((c) => c.name), ["local-skill", "explain"]);

  // 2. acp_phase, acp_plan_update, acp_commands_update
  ctx.handleEvent({ __sf: "acp.jsonl", type: "acp_phase", phase: "connecting" });
  assert.equal(state.runPhase, "connecting");
  ctx.handleEvent({
    __sf: "acp.jsonl",
    type: "acp_plan_update",
    entries: [{ content: "Audit hotpaths", priority: "high", status: "in_progress" }],
  });
  assert.equal(calls.planUpdates.length, 1);
  assert.equal(state.acpPlan[0].content, "Audit hotpaths");

  // 3. Inline acp_usage_progress & acp_context_usage update metrics with ZERO get_session_stats IPC
  ctx.handleEvent({
    __sf: "acp.jsonl",
    type: "acp_usage_progress",
    contextUsage: { tokens: 12000, contextWindow: 100000, percent: 12 },
    totals: { input: 10000, output: 2000, cacheRead: 0, cacheWrite: 0, total: 12000 },
  });
  assert.equal(calls.statsRefreshes, 0, "inline ACP usage must not fire get_session_stats IPC");
  assert.equal(state.stats.contextUsage.percent, 12);
  assert.equal(state.stats.tokens.total, 12000);
  assert.ok(calls.runMetricsRefreshes >= 1);

  // 4. Suppressed runId stays dropped, but new user message / fresh runId resumes cleanly after abort
  ctx.handleEvent({ __sf: "acp.jsonl", __runId: "old-run", type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "stale" } });
  assert.equal(state.blocks.length, 0);
  ctx.handleEvent({
    __sf: "acp.jsonl",
    __runId: "new-run",
    type: "message_start",
    message: { role: "user", content: "follow up" },
  });
  assert.equal(state.request.status, "streaming");
  assert.equal(state.blocks.length, 1);

  // 5. Late tool metadata merging on tool_execution_start / update / end
  ctx.handleEvent({
    __sf: "acp.jsonl",
    __runId: "new-run",
    type: "tool_execution_start",
    toolCallId: "tc-1",
    toolName: "edit",
    args: {},
    rawKind: "edit",
  });
  ctx.handleEvent({
    __sf: "acp.jsonl",
    __runId: "new-run",
    type: "tool_execution_update",
    toolCallId: "tc-1",
    args: { path: "src/app.js" },
    title: "Edit src/app.js",
    locations: [{ path: "src/app.js", line: 42 }],
    status: "in_progress",
    partialResult: "diff chunk",
  });
  const toolBlock = state.toolBlocks.get("tc-1");
  assert.equal(toolBlock.args.path, "src/app.js");
  assert.equal(toolBlock.title, "Edit src/app.js");
  assert.equal(toolBlock.rawKind, "edit");
  assert.deepEqual(toolBlock.locations, [{ path: "src/app.js", line: 42 }]);
  assert.equal(toolBlock.acpStatus, "in_progress");
});

test("ACP autoThinking passes thinkingLevel directly on prompt cmd (no serial set_thinking_level IPC)", async () => {
  const sent = [];
  const state = {
    isStreaming: false,
    activeFile: "acp.jsonl",
    session: { backend: "antigravity-acp", model: { reasoning: true } },
    autoThinking: true,
    thinkingLevels: ["low", "medium", "high"],
    activeMsgCount: 0,
    blocks: [],
    sendQueues: new Map(),
    request: { status: "idle" },
  };
  const el = { addEventListener: () => {} };
  const ctx = vm.createContext({
    window: {},
    state,
    api: { command: async (cmd) => { sent.push(cmd); return { success: true }; } },
    els: { btnSound: el, composerSendMode: el, queueChips: el },
    toast: () => {},
    setTimeout: () => {},
    hideSlashPopup: () => {},
    syncTurnNavigation: () => {},
    renderEmptyState: () => {},
    closeCurrentActivityGroup: () => {},
    collapseDeferredTurnProcesses: () => {},
    parseUserMessage: (text) => ({ text }),
    appendBlock: (b) => state.blocks.push(b),
    upsertCurrentSessionEntry: () => {},
    refreshSessionsDebounced: () => {},
    errorText: (e) => e.message,
    rerenderUserBlock: () => {},
    currentModelSupportsImages: () => true,
  });
  vm.runInContext(readRenderer("run-runtime.js"), ctx);
  ctx.renderQueueChips = () => {};
  ctx.setRequestStatus = (status) => { state.request.status = status; };
  ctx.setRunPhase = () => {};

  await ctx.sendQueueItem({
    id: 1,
    clientMessageId: "cm-acp-1",
    message: "帮我重构并优化渲染管线性能",
    rawText: "帮我重构并优化渲染管线性能",
    images: [],
    atts: [],
  });
  assert.equal(sent.length, 1, "ACP prompt must not await a separate set_thinking_level command");
  assert.equal(sent[0].type, "prompt");
  assert.equal(sent[0].thinkingLevel, "high");
});

test("connection.historyPageMatchesBundle compares structurally without JSON.stringify", () => {
  const ctx = vm.createContext({
    state: {},
    NotificationCenter: { markSessionSeen: () => {} },
    JSON: { stringify() { throw new Error("must not call JSON.stringify"); } },
  });
  vm.runInContext(readRenderer("connection.js"), ctx, { filename: "connection.js" });
  const msg = { role: "assistant", timestamp: 123, content: [{ type: "text", text: "hello" }] };
  assert.equal(
    ctx.historyPageMatchesBundle(
      { partialStart: false, partialEnd: false, total: 1, messages: [msg] },
      { history: { partialStart: false, partialEnd: false, total: 1 }, messages: [{ ...msg, content: [{ type: "text", text: "hello" }] }] }
    ),
    true
  );
  assert.equal(
    ctx.historyPageMatchesBundle(
      { partialStart: false, partialEnd: false, total: 1, messages: [msg] },
      { history: { partialStart: false, partialEnd: false, total: 1 }, messages: [{ ...msg, content: [{ type: "text", text: "hello world" }] }] }
    ),
    false
  );
});

test("app.js updateChatScrollButton avoids scrollHeight forced layout when already visible during streaming", () => {
  const appSrc = readRenderer("app.js");
  const start = appSrc.indexOf("let chatScrollLabelEl = null;");
  const end = appSrc.indexOf("function releaseBottomStick()");
  assert.ok(start >= 0 && end > start);
  let scrollHeightReads = 0;
  const classes = new Set(["hidden"]);
  const labelEl = { textContent: "" };
  const btn = {
    classList: {
      toggle(name, on) {
        if (on) classes.add(name);
        else classes.delete(name);
      },
    },
    setAttribute() {},
    querySelector: () => labelEl,
  };
  const ctx = vm.createContext({
    els: {
      chatScrollBottom: btn,
      chat: {
        get scrollHeight() { scrollHeightReads += 1; return 2000; },
        clientHeight: 600,
        scrollTop: 100,
      },
    },
    state: { isStreaming: true, runPhase: "thinking" },
    stickToBottom: false,
    runPhaseLabel: (p) => (p === "thinking" ? "思考中" : p),
  });
  vm.runInContext(appSrc.slice(start, end), ctx);

  // First call measures once and shows pill with .is-visible + phase text
  ctx.updateChatScrollButton();
  assert.equal(scrollHeightReads, 1);
  assert.ok(classes.has("is-visible"));
  assert.ok(!classes.has("hidden"));
  assert.ok(classes.has("has-live"));
  assert.equal(labelEl.textContent, "思考中 · 回到最新");

  // Subsequent streaming updates MUST NOT read scrollHeight again!
  for (let i = 0; i < 50; i++) {
    ctx.updateChatScrollButton(undefined, undefined, { fromStream: true });
  }
  assert.equal(scrollHeightReads, 1, "must skip forced layout reads during streaming when scrolled up");

  // Phase-only update updates text with zero layout reads
  ctx.state.runPhase = "responding";
  ctx.runPhaseLabel = () => "正在生成回答";
  ctx.updateChatScrollButton(undefined, undefined, { phaseOnly: true });
  assert.equal(scrollHeightReads, 1);
  assert.equal(labelEl.textContent, "正在生成回答 · 回到最新");
});

test("markdown-stream commits fences/tables/lists incrementally and finalizes without rebuilding stable DOM nodes", () => {
  // Minimal faithful DOM subset to test real node identity preservation across streaming chunks & message_end.
  function createMockDom() {
    class TextNode {
      constructor(data) {
        this.nodeType = 3;
        this.nodeName = "#text";
        this.data = String(data);
        this.parentNode = null;
      }
      get length() { return this.data.length; }
      get nextSibling() {
        if (!this.parentNode) return null;
        const idx = this.parentNode.childNodes.indexOf(this);
        return idx >= 0 ? (this.parentNode.childNodes[idx + 1] || null) : null;
      }
      get isConnected() {
        let cur = this;
        while (cur.parentNode) cur = cur.parentNode;
        return cur === rootHost;
      }
      appendData(s) { this.data += String(s); }
      remove() {
        if (!this.parentNode) return;
        const i = this.parentNode.childNodes.indexOf(this);
        if (i >= 0) this.parentNode.childNodes.splice(i, 1);
        this.parentNode = null;
      }
    }

    class El {
      constructor(tag) {
        this.nodeType = 1;
        this.nodeName = tag.toUpperCase();
        this.tagName = this.nodeName;
        this.childNodes = [];
        this.parentNode = null;
        this.attrs = {};
        this.dataset = {};
        this.classList = {
          contains: (c) => String(this.attrs.class || "").split(/\s+/).includes(c),
        };
      }
      get isConnected() {
        let cur = this;
        while (cur.parentNode) cur = cur.parentNode;
        return cur === rootHost;
      }
      get firstChild() { return this.childNodes[0] || null; }
      get lastChild() { return this.childNodes[this.childNodes.length - 1] || null; }
      get firstElementChild() { return this.childNodes.find((n) => n.nodeType === 1) || null; }
      get nextSibling() {
        if (!this.parentNode) return null;
        const idx = this.parentNode.childNodes.indexOf(this);
        return idx >= 0 ? (this.parentNode.childNodes[idx + 1] || null) : null;
      }
      setAttribute(k, v) {
        this.attrs[k] = String(v);
        if (k.startsWith("data-")) {
          const camel = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
          this.dataset[camel] = String(v);
        }
      }
      appendChild(node) {
        if (node.nodeType === 11) {
          for (const ch of [...node.childNodes]) this.appendChild(ch);
          return node;
        }
        node.remove();
        node.parentNode = this;
        this.childNodes.push(node);
        return node;
      }
      replaceChildren(...nodes) {
        for (const ch of [...this.childNodes]) ch.parentNode = null;
        this.childNodes = [];
        for (const n of nodes) this.appendChild(n);
      }
      replaceWith(next) {
        if (!this.parentNode) return;
        const p = this.parentNode;
        const idx = p.childNodes.indexOf(this);
        if (idx < 0) return;
        next.remove();
        next.parentNode = p;
        p.childNodes[idx] = next;
        this.parentNode = null;
      }
      remove() {
        if (!this.parentNode) return;
        const i = this.parentNode.childNodes.indexOf(this);
        if (i >= 0) this.parentNode.childNodes.splice(i, 1);
        this.parentNode = null;
      }
      querySelector(sel) {
        if (sel === ":scope > code") return this.childNodes.find((n) => n.nodeName === "CODE") || null;
        const tag = sel.toUpperCase();
        for (const ch of this.childNodes) {
          if (ch.nodeType !== 1) continue;
          if (ch.nodeName === tag) return ch;
          const nested = ch.querySelector(sel);
          if (nested) return nested;
        }
        return null;
      }
      querySelectorAll() { return []; }
      get innerHTML() {
        return this.childNodes.map((n) => (n.nodeType === 3 ? n.data : n.outerHTML)).join("");
      }
      get outerHTML() {
        const attrStr = Object.entries(this.attrs).map(([k, v]) => ` ${k}="${v}"`).join("");
        const tag = this.nodeName.toLowerCase();
        if (tag === "hr" || tag === "br") return `<${tag}${attrStr}>`;
        return `<${tag}${attrStr}>${this.innerHTML}</${tag}>`;
      }
      set innerHTML(html) {
        this.replaceChildren(...parseHtml(html));
      }
    }

    function parseHtml(html) {
      const root = new El("ROOT");
      const stack = [root];
      const tokenRe = /<(\/?)([a-zA-Z0-9-]+)([^>]*)>|([^<]+)/g;
      let m;
      while ((m = tokenRe.exec(String(html || "")))) {
        const parent = stack[stack.length - 1];
        if (m[4] !== undefined) {
          parent.appendChild(new TextNode(m[4]));
          continue;
        }
        const closing = m[1] === "/";
        const tag = m[2].toLowerCase();
        if (closing) {
          while (stack.length > 1 && stack[stack.length - 1].nodeName.toLowerCase() !== tag) stack.pop();
          if (stack.length > 1) stack.pop();
          continue;
        }
        const el = new El(tag);
        const attrRe = /([a-zA-Z0-9_-]+)(?:="([^"]*)")?/g;
        let a;
        while ((a = attrRe.exec(m[3] || ""))) {
          if (a[1] === "/") continue;
          el.setAttribute(a[1], a[2] === undefined ? "" : a[2]);
        }
        parent.appendChild(el);
        const selfClose = /\/\s*$/.test(m[3] || "") || ["hr", "br", "rect", "path", "circle", "ellipse"].includes(tag);
        if (!selfClose) stack.push(el);
      }
      return root.childNodes;
    }

    class Template {
      constructor() {
        this.content = new El("FRAGMENT");
        this.content.nodeType = 11;
      }
      set innerHTML(html) {
        this.content.childNodes = [];
        for (const ch of parseHtml(html)) {
          ch.parentNode = this.content;
          this.content.childNodes.push(ch);
        }
      }
    }

    const rootHost = new El("DIV");
    return {
      host: rootHost,
      document: {
        createElement: (tag) => (tag === "template" ? new Template() : new El(tag)),
        createTextNode: (t) => new TextNode(t),
      },
    };
  }

  const { host, document } = createMockDom();
  const window = {};
  const ctx = vm.createContext({ window, document, URL, URLSearchParams, console });
  vm.runInContext(readRenderer("markdown.js"), ctx, { filename: "markdown.js" });
  ctx.Markdown = window.Markdown;
  vm.runInContext(readRenderer("markdown-stream.js"), ctx, { filename: "markdown-stream.js" });

  // Stream a multi-block ACP response with: heading, intro line immediately followed by fenced code (no blank line!),
  // table with incremental rows, flat list, and final paragraph — then finalize with streaming: false.
  const full = [
    "## Plan",
    "Here is the patch:",
    "```js",
    "const a = 1;",
    "const b = 2;",
    "```",
    "| Metric | Value |",
    "| --- | --- |",
    "| FPS | 60 |",
    "| TTFT | 12ms |",
    "",
    "- First item",
    "- Second **bold** item",
    "- Third item",
    "",
    "Final summary with **emphasis** and tail text",
  ].join("\n");

  let acc = "";
  let capturedPre = null;
  let capturedFirstRow = null;
  let capturedFirstLi = null;
  const pieces = [
    "## Plan\nHere is the patch:\n```js\nconst a = 1;",
    "\nconst b = 2;\n```\n| Metric | Value |\n| --- | --- |\n| FPS | 60 |\n",
    "| TTFT | 12ms |\n\n- First item\n- Second **bold** item\n",
    "- Third item\n\nFinal summary with **emphasis**",
    " and tail text",
  ];
  for (const piece of pieces) {
    acc += piece;
    window.Markdown.renderInto(host, acc, { streaming: true });
    if (!capturedPre) capturedPre = host.querySelector("pre");
    if (!capturedFirstRow) {
      const tbody = host.querySelector("tbody");
      if (tbody && tbody.childNodes.length) capturedFirstRow = tbody.childNodes[0];
    }
    if (!capturedFirstLi) {
      const ul = host.querySelector("ul");
      if (ul && ul.childNodes.length) capturedFirstLi = ul.childNodes[0];
    }
  }
  assert.ok(capturedPre, "fenced code without preceding blank line must mount immediately");
  assert.equal(capturedPre.dataset.codeLines, "2");
  assert.ok(capturedFirstRow, "table row must commit incrementally");
  assert.ok(capturedFirstLi, "list item must commit incrementally");

  let renderCachedCalls = 0;
  const origRenderCached = window.Markdown.renderCached;
  window.Markdown.renderCached = (...args) => {
    renderCachedCalls += 1;
    return origRenderCached(...args);
  };
  let decorateCount = 0;
  window.Markdown.renderInto(host, full, { streaming: false, decorate: () => { decorateCount += 1; } });

  assert.equal(renderCachedCalls, 0, "message_end finalization must NOT re-parse the entire document via renderCached");
  assert.strictEqual(host.querySelector("pre"), capturedPre, "stable <pre> DOM node must survive fence close and finalization in-place");
  assert.strictEqual(host.querySelector("tbody").childNodes[0], capturedFirstRow, "stable table <tr> must survive finalization in-place");
  assert.strictEqual(host.querySelector("ul").childNodes[0], capturedFirstLi, "stable list <li> must survive finalization in-place");
  assert.ok(decorateCount >= 1);
  assert.ok(host.innerHTML.includes("Final summary with <strong>emphasis</strong> and tail text"));

  // Verify formatted-paragraph plain-tail fast path skips Markdown.render AND still handles incomplete links safely.
  const paraHost = document.createElement("div");
  const origRender = window.Markdown.render;
  let renderCalls = 0;
  window.Markdown.render = (...args) => {
    renderCalls += 1;
    return origRender(...args);
  };
  let pAcc = "Intro **bold** text";
  window.Markdown.renderInto(paraHost, pAcc, { streaming: true });
  const callsAfterBold = renderCalls;
  const strongEl = paraHost.querySelector("strong");
  pAcc += " more plain words";
  window.Markdown.renderInto(paraHost, pAcc, { streaming: true });
  pAcc += " and still plain";
  window.Markdown.renderInto(paraHost, pAcc, { streaming: true });
  assert.equal(renderCalls, callsAfterBold, "plain words after inline formatting must appendData without re-parsing markdown");
  assert.strictEqual(paraHost.querySelector("strong"), strongEl);

  // Incomplete link must NOT leak URL characters into visible alt text
  pAcc += " [docs](https://exa";
  window.Markdown.renderInto(paraHost, pAcc, { streaming: true });
  pAcc += "mple.com";
  window.Markdown.renderInto(paraHost, pAcc, { streaming: true });
  assert.ok(!paraHost.innerHTML.includes("mple.com"), "unclosed streaming link URL must not leak into alt text");
  pAcc += ")";
  window.Markdown.renderInto(paraHost, pAcc, { streaming: false });
  assert.ok(paraHost.innerHTML.includes('href="https://example.com"'));
});
