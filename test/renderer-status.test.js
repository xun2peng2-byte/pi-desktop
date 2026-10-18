"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

test("status bar strips extension ANSI colors", () => {
  const statusText = { textContent: "" };
  const context = vm.createContext({
    window: {}, // run-runtime 顶层注册流式识图 waiter（window.__visionWaiters）
    els: {
      btnSound: { addEventListener() {} },
      queueChips: { addEventListener() {} },
      statusText,
    },
    state: { statusEntries: new Map() },
  });
  const source = fs.readFileSync(path.join(__dirname, "..", "src", "renderer", "run-runtime.js"), "utf8");
  vm.runInContext(source, context);

  vm.runInContext('setStatusEntry("ponytail", "\\x1b[38;2;102;102;102m●\\x1b[39m 🐴 \\x1b[38;2;128;128;128mponytail: \\x1b[39m\\x1b[38;2;212;212;212m⚡ FULL\\x1b[39m")', context);
  assert.equal(statusText.textContent, "● 🐴 ponytail: ⚡ FULL");

  vm.runInContext('setStatusEntry("agent", "运行中…")', context);
  assert.equal(statusText.textContent, "● 🐴 ponytail: ⚡ FULL  ·  运行中…");

  vm.runInContext('setStatusEntry("ponytail", null)', context);
  assert.equal(statusText.textContent, "运行中…");
});

test("run phase is visible and clears after settlement", () => {
  const statusText = { textContent: "" };
  const indicator = { classList: { toggle() {} }, innerHTML: "" };
  const context = vm.createContext({
    window: {}, // run-runtime 顶层注册流式识图 waiter（window.__visionWaiters）
    els: {
      btnSound: { addEventListener() {} },
      queueChips: { addEventListener() {} },
      statusText,
      streamingIndicator: indicator,
      btnStop: { classList: { add() {}, remove() {} } },
    },
    state: {
      statusEntries: new Map(),
      runStarts: new Map(),
      activeFile: "session.jsonl",
      runStartedAt: null,
      runPhase: null,
      isStreaming: false,
      sendPreparing: false,
    },
  });
  const source = fs.readFileSync(path.join(__dirname, "..", "src", "renderer", "run-runtime.js"), "utf8");
  vm.runInContext(source, context);

  vm.runInContext('setRunPhase("tool")', context);
  assert.equal(statusText.textContent, "执行工具…");
  vm.runInContext('setRunPhase(null)', context);
  assert.equal(statusText.textContent, "");
});

test("streaming thought label follows the current run phase", () => {
  const source = fs.readFileSync(path.join(__dirname, "..", "src", "renderer", "chat-blocks.js"), "utf8");
  const start = source.indexOf("function streamingThoughtLabel()");
  const end = source.indexOf("\nfunction createTextEl()", start);
  const label = { textContent: "" };
  const context = vm.createContext({
    state: { runPhase: "tool", blocks: [{ phEl: { querySelector: () => label } }] },
    runPhaseLabel: (phase) => ({ tool: "执行工具", waiting: "等待操作" }[phase] || "运行中"),
  });
  // 切片末尾可能停在一行注释上：必须换行再调用，否则在 LF 检出的机器上
  // 这句会被注释吞掉，测试变成什么都没跑。
  vm.runInContext(`${source.slice(start, end)}\nrefreshStreamingThought()`, context);
  assert.equal(label.textContent, "执行工具");
  vm.runInContext('state.runPhase = "waiting"; refreshStreamingThought()', context);
  assert.equal(label.textContent, "等待操作");
});

test("todo panel hides completed snapshots without discarding task history", () => {
  const source = fs.readFileSync(path.join(__dirname, "..", "src", "renderer", "chat-blocks.js"), "utf8");
  const classes = new Set();
  const panel = {
    innerHTML: "",
    classList: {
      add: (name) => classes.add(name),
      remove: (name) => classes.delete(name),
      toggle: (name, on) => on ? classes.add(name) : classes.delete(name),
    },
    replaceChildren() { this.innerHTML = ""; },
    addEventListener() {},
  };
  const state = { todo: null, todoCollapsed: false };
  const context = vm.createContext({ els: { todoPanel: panel }, state, escapeHtml: String });
  vm.runInContext(source.slice(source.indexOf('const TODO_TOOL_NAME = "todo";'), source.indexOf("function renderDiff(")), context);
  for (const [statuses, hidden] of [
    [[], true], [["deleted"], true], [["completed", "completed"], true], [["completed", "deleted"], true],
    [["completed", "pending"], false], [["completed", "in_progress"], false],
  ]) {
    context.applyTodoDetails({ tasks: statuses.map((status, i) => ({ id: i + 1, subject: `任务 ${i + 1}`, status })), nextId: 4 });
    assert.equal(classes.has("hidden"), hidden, statuses.join(","));
    assert.equal(state.todo.tasks.length, statuses.length);
    if (hidden) assert.equal(panel.innerHTML, "");
    else assert.match(panel.innerHTML, /todo-rows/);
  }
  const completed = { tasks: [{ id: 1, subject: "已完成", status: "completed" }], nextId: 2 };
  context.replayTodoFromMessages([{ role: "toolResult", toolName: "todo_batch", details: completed }], { reset: true });
  assert.equal(classes.has("hidden"), true);
  assert.equal(state.todo.tasks[0].status, "completed");
  assert.match(context.todoRowHtml(state.todo.tasks[0]), /todo-row done/);
  context.applyTodoDetails({ todos: [{ id: 1, text: "旧格式任务", done: true }], nextId: 2 });
  assert.equal(classes.has("hidden"), true);
  context.applyTodoDetails({ todos: [{ id: 1, text: "重新打开", done: false }], nextId: 2 });
  assert.equal(classes.has("hidden"), false);
});

test("history summaries use a collapsed disclosure instead of a notice", () => {
  const history = fs.readFileSync(path.join(__dirname, "..", "src", "renderer", "chat-history.js"), "utf8");
  const blocks = fs.readFileSync(path.join(__dirname, "..", "src", "renderer", "chat-blocks.js"), "utf8");
  assert.match(history, /message\.role === "compactionSummary" \|\| message\.role === "branchSummary"/);
  assert.match(history, /kind: "summary"/);
  assert.match(blocks, /class="chat-summary-header" aria-expanded="\$\{expanded\}"/);
  assert.match(blocks, /class="chat-summary-body"\$\{expanded \? "" : " hidden"\}/);
});

test("history run stats use assistant completion rather than generation start", () => {
  const source = fs.readFileSync(path.join(__dirname, "..", "src", "renderer", "chat-history.js"), "utf8");
  const start = source.indexOf("function createBlocksFromMessages(");
  const end = source.indexOf("\n/** @param {object[]} messages 当前首屏", start);
  const context = vm.createContext({
    nextBlockId: (() => { let id = 0; return () => ++id; })(),
    messageText: (message) => message.content,
    parseUserMessage: (text) => ({ text, databaseReferences: [], contextReferences: [] }),
    messageImages: () => [],
    isAutoContinueMessage: () => false,
    assistantMessageVisible: () => true,
    decorateCompletedTurnBlocks: () => {},
    transcriptPolicy: () => ({ collapseTiming: "completion" }),
  });
  vm.runInContext(source.slice(start, end), context);
  const startedAt = Date.parse("2026-01-01T00:00:00.000Z");
  const blocks = context.createBlocksFromMessages([
    { role: "user", content: "question", timestamp: startedAt },
    { role: "assistant", content: [], timestamp: startedAt, __historyEndedAt: startedAt + 4000 },
  ]).blocks;
  assert.equal(blocks[1].kind, "runStats");
  assert.equal(blocks[1].endedAt - blocks[1].startedAt, 4000);
});

test("switching sessions forces the restored conversation to its latest message", () => {
  const sidebar = fs.readFileSync(path.join(__dirname, "..", "src", "renderer", "workspace-sidebar.js"), "utf8");
  // bundle 比索引页旧时会走另一条分支，两条分支之后都必须强制回到最新消息。
  assert.match(sidebar, /applyConnectData\(res\.data, \{ retainConversation \}\);\s*\}\s*if \(state\.activeFile === file\) scrollToBottom\(true\);/);
});

test("rapid session tab switches queue instead of deleting the clicked tab", async () => {
  const sidebar = fs.readFileSync(path.join(__dirname, "..", "src", "renderer", "workspace-sidebar.js"), "utf8");
  const start = sidebar.indexOf("let sessionSwitching = false;");
  const end = sidebar.indexOf("\n// --- 相对时间过期刷新", start);
  let releaseFirst;
  const calls = [];
  const firstSwitch = new Promise((resolve) => { releaseFirst = resolve; });
  const state = {
    activeFile: "session-a",
    projectConnecting: false,
    sessionPreparing: false,
    session: null,
    isStreaming: false,
    activeMsgCount: 1,
    runningSessions: new Map(),
    sessions: [],
  };
  const context = vm.createContext({
    api: {
      loadInitialHistory: async () => ({ ok: false }),
      switchSession: (file) => {
        calls.push(file);
        return calls.length === 1
          ? firstSwitch
          : Promise.resolve({ ok: true, data: { state: { sessionFile: file, isStreaming: false } } });
      },
    },
    state,
    ensureProjectReady: async () => true,
    invalidatePendingNewSession: () => null,
    snapshotActiveSession: () => ({ file: state.activeFile, empty: false }),
    showChatLoading() {},
    hideChatLoading() {},
    resetConversationView() {},
    historyPageMatchesBundle: () => false,
    applyConnectData: (data) => { state.activeFile = data.state.sessionFile; },
    scrollToBottom() {},
    cleanupEmptySession() {},
    renderSessionList() {},
    toast() {},
  });
  vm.runInContext(`let sessionPreparePromise = null; let forceCleanupFile = null;\n${sidebar.slice(start, end)}`, context);

  const first = vm.runInContext('switchToSession("session-b")', context);
  await new Promise((resolve) => setImmediate(resolve));
  const second = vm.runInContext('switchToSession("session-c")', context);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, ["session-b"]);

  let secondSettled = false;
  second.then(() => { secondSettled = true; });
  await Promise.resolve();
  assert.equal(secondSettled, false);

  releaseFirst({ ok: true, data: { state: { sessionFile: "session-b", isStreaming: false } } });
  assert.equal(await first, true);
  assert.equal(await second, true);
  assert.deepEqual(calls, ["session-b", "session-c"]);
  assert.equal(state.activeFile, "session-c");
});

test("custom tooltips support keyboard focus and name icon-only buttons", () => {
  const tooltip = fs.readFileSync(path.join(__dirname, "..", "src", "renderer", "ui-tooltip.js"), "utf8");
  const publisher = fs.readFileSync(path.join(__dirname, "..", "src", "renderer", "site-publish-ui.js"), "utf8");
  assert.match(tooltip, /document\.addEventListener\("focusin", onFocusIn\)/);
  assert.match(tooltip, /document\.addEventListener\("focusout", onFocusOut\)/);
  assert.match(tooltip, /node\.setAttribute\("aria-label", tip\)/);
  assert.match(tooltip, /new MutationObserver/);
  assert.match(tooltip, /let scheduled = null/);
  assert.match(tooltip, /else clearTimers\(\);/);
  assert.match(tooltip, /function cancelScheduled\(\)/);
  assert.match(tooltip, /else if \(node === scheduled\) \{[\s\S]*cancelScheduled\(\);[\s\S]*scheduleHide\(\);/);
  assert.doesNotMatch(publisher, /id="gp-site-publish"[\s\S]{0,180}title=/);
  assert.match(publisher, /id="gp-site-publish"[\s\S]{0,180}data-tip=/);
});
