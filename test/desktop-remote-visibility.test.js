"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { createChannelRuntime } = require("../src/main/channel-runtime");
const { createChannelBundleBuilder } = require("../src/main/channel-bundle");
const { mergeLivePoolSessions, registerAgentIpc } = require("../src/main/agent-ipc");
const { isChannelBusy, isChannelIdle } = require("../src/main/channel-state");
const { AntigravityAcpAdapter } = require("../src/main/antigravity-acp-client");
const { AntigravityAcpHost } = require("../src/main/antigravity-acp-host");
const { AsyncRevisionCache } = require("../src/main/async-revision-cache");
const { SessionHistoryStore } = require("../src/main/session-history");

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

test("poolStatus carries title/backend and __sessions_changed__ waits for async transcript flush without blocking prompt", async () => {
  const pool = new Map();
  const rendered = [];
  const state = { activeKey: null, currentCwd: "/proj", maintenanceActive: false, navigationSeq: 0 };
  let clock = 1_700_000_000_000;

  const flushGate = deferred();
  const metaFlushGate = deferred();
  let flushCalls = 0;

  const client = new EventEmitter();
  client.running = true;
  client.backend = "antigravity-acp";
  client.transcript = {
    flush: () => {
      flushCalls += 1;
      return flushCalls === 1 ? flushGate.promise : metaFlushGate.promise;
    },
  };
  client.sendCommand = async (cmd) => {
    if (cmd.type === "prompt") {
      client.streaming = true;
      return { type: "response", command: "prompt", success: true };
    }
    return { type: "response", command: cmd.type, success: true };
  };

  const sessionFile = "/sessions/remote-acp.jsonl";
  const channel = {
    client,
    backend: "antigravity-acp",
    cwd: "/proj",
    sessionFile,
    remoteOnly: true,
    streaming: false,
    promptPending: false,
    runPhase: "idle",
    runStartedAt: null,
    dead: false,
    identityInvalid: false,
    pendingUi: new Map(),
    bundleCache: { invalidate() {} },
  };
  pool.set(sessionFile, channel);

  const runtime = createChannelRuntime({
    pool,
    state,
    usageStore: { observeEvent() {} },
    isChannelBusy,
    isChannelIdle,
    rememberLastSelectedModel() {},
    rememberChannelSettings() {},
    detectPrematureEnd: () => ({ trigger: false }),
    continuePrompt: () => "",
    restartContinuePrompt: () => "",
    canScheduleRecovery: () => false,
    autoContinueMax: 0,
    sendToRenderer: (_ch, payload) => rendered.push(payload),
    smokeLog() {},
    onChannelEvent() {},
    now: () => clock,
    runChannelOperation: (_ch, op) => op(),
    clearPendingUi() {},
    getReapPool: () => () => {},
    getEnsureSpare: () => () => {},
    getReleaseSpareIfRedundant: () => () => {},
  });

  // Prompt hot path returns immediately while transcript flush is still pending.
  const longFirstLine = "  排查远程 Antigravity 会话不可见问题   \n第二行不应进入标题";
  const promptRes = await runtime.sendChannelCommand(channel, {
    type: "prompt",
    message: longFirstLine,
    __sessionFile: sessionFile,
  });
  assert.equal(promptRes.success, true);

  // Initial __pool_status__ already carries snippet title and backend.
  const statusEvents = rendered.filter((e) => e.type === "__pool_status__");
  assert.ok(statusEvents.length >= 1);
  assert.deepEqual(statusEvents[0].running, [{
    file: sessionFile,
    cwd: "/proj",
    phase: "starting",
    startedAt: clock,
    title: "排查远程 Antigravity 会话不可见问题",
    backend: "antigravity-acp",
  }]);

  // __sessions_changed__ must NOT fire until transcript.flush() resolves.
  await Promise.resolve();
  assert.equal(rendered.filter((e) => e.type === "__sessions_changed__").length, 0);

  clock += 50;
  flushGate.resolve();
  await new Promise((r) => setImmediate(r));

  const changedAfterPrompt = rendered.filter((e) => e.type === "__sessions_changed__");
  assert.equal(changedAfterPrompt.length, 1);
  assert.deepEqual(changedAfterPrompt[0], {
    type: "__sessions_changed__",
    file: sessionFile,
    cwd: "/proj",
    title: "排查远程 Antigravity 会话不可见问题",
    backend: "antigravity-acp",
    mtime: clock,
  });

  // session_meta_update overrides snippet title in poolStatus() and emits __sessions_changed__ after flush.
  runtime.forwardChannelEvent(channel, {
    type: "session_meta_update",
    file: sessionFile,
    name: "Fix Android remote visibility",
    title: "Fix Android remote visibility",
    sessionName: "Fix Android remote visibility",
  });
  assert.equal(runtime.poolStatus()[0].title, "Fix Android remote visibility");
  assert.equal(rendered.filter((e) => e.type === "__sessions_changed__").length, 1);

  clock += 50;
  metaFlushGate.resolve();
  await new Promise((r) => setImmediate(r));

  const changedAfterMeta = rendered.filter((e) => e.type === "__sessions_changed__");
  assert.equal(changedAfterMeta.length, 2);
  assert.equal(changedAfterMeta[1].title, "Fix Android remote visibility");
  assert.equal(changedAfterMeta[1].name, "Fix Android remote visibility");
  assert.equal(changedAfterMeta[1].backend, "antigravity-acp");
  assert.equal("name" in changedAfterPrompt[0], false);

  // Explicit set_session_name also emits __sessions_changed__ with non-empty name.
  client.sendCommand = async (cmd) => ({ type: "response", command: cmd.type, success: true, data: { name: "Explicit Rename" } });
  const renameRes = await runtime.sendChannelCommand(channel, {
    type: "set_session_name",
    name: "Explicit Rename",
    __sessionFile: sessionFile,
  });
  assert.equal(renameRes.success, true);
  await new Promise((r) => setImmediate(r));
  const changedAfterRename = rendered.filter((e) => e.type === "__sessions_changed__");
  assert.equal(changedAfterRename.at(-1).name, "Explicit Rename");
  assert.equal(changedAfterRename.at(-1).title, "Explicit Rename");

  // Rekeying channel to a different real session file clears stale title/snippet metadata.
  channel.sessionFile = "/sessions/next-session.jsonl";
  pool.delete(sessionFile);
  pool.set(channel.sessionFile, channel);
  assert.equal(runtime.poolStatus()[0].title, "");

  // Failed prompt on empty channel restores empty snippet and emits no __sessions_changed__.
  const countBeforeFail = rendered.filter((e) => e.type === "__sessions_changed__").length;
  client.sendCommand = async () => ({ type: "response", command: "prompt", success: false, error: "rejected" });
  channel.streaming = false;
  client.streaming = false;
  const failRes = await runtime.sendChannelCommand(channel, {
    type: "prompt",
    message: "should rollback snippet",
    __sessionFile: channel.sessionFile,
  });
  assert.equal(failRes.success, false);
  assert.equal(channel.lastPromptSnippet, "");
  assert.equal(rendered.filter((e) => e.type === "__sessions_changed__").length, countBeforeFail);

  runtime.clearPromptPending(channel);
});

test("sessions:list merges busy/started in-memory remote channels, bumps running disk mtime, and excludes prepared drafts", async () => {
  const diskOld = Object.freeze({
    file: "/sessions/old-resumed.jsonl",
    id: "old-1",
    cwd: "/proj",
    timestamp: "2026-12-30T00:00:00.000Z",
    backend: "antigravity-acp",
    name: null,
    title: "(empty session)",
    mtime: 1000,
    size: 512,
  });
  const diskRecent = Object.freeze({
    file: "/sessions/recent-idle.jsonl",
    id: "recent-1",
    cwd: "/proj",
    timestamp: "2026-12-31T00:00:00.000Z",
    backend: "pi",
    name: null,
    title: "Recent idle chat",
    mtime: 5000,
    size: 1024,
  });

  const pool = new Map([
    ["/sessions/live-not-on-disk.jsonl", {
      sessionFile: "/sessions/live-not-on-disk.jsonl",
      sessionId: "acp-live-1",
      cwd: "/proj",
      backend: "antigravity-acp",
      streaming: true,
      runStartedAt: 9000,
      lastPromptSnippet: "正在安卓端运行的新会话",
      hasUserMessage: true,
      metaSessionFile: "/sessions/live-not-on-disk.jsonl",
      client: { sessionId: "acp-live-1" },
    }],
    ["/sessions/prepared-draft.jsonl", {
      sessionFile: "/sessions/prepared-draft.jsonl",
      cwd: "/proj",
      backend: "antigravity-acp",
      remoteOnly: true,
      freshEmpty: true,
      preparedFor: "phone-1",
      streaming: false,
      promptPending: false,
      client: { messages: [] },
    }],
    ["ephemeral-1", {
      sessionFile: "ephemeral-1",
      cwd: "/proj",
      backend: "pi",
      streaming: true,
    }],
    ["/sessions/old-resumed.jsonl", {
      sessionFile: "/sessions/old-resumed.jsonl",
      cwd: "/proj",
      backend: "antigravity-acp",
      streaming: true,
      runStartedAt: 8000,
      sessionTitle: "Resumed ACP title",
      metaSessionFile: "/sessions/old-resumed.jsonl",
    }],
  ]);

  const channelManager = {
    pool,
    channelStates: () => [
      { file: "/sessions/live-not-on-disk.jsonl", cwd: "/proj", backend: "antigravity-acp", remoteDraft: true, prepared: false, busy: true, pendingUi: false, dead: false, active: false },
      { file: "/sessions/prepared-draft.jsonl", cwd: "/proj", backend: "antigravity-acp", remoteDraft: true, prepared: true, busy: false, pendingUi: false, dead: false, active: false },
      { file: "ephemeral-1", cwd: "/proj", backend: "pi", remoteDraft: false, prepared: false, busy: true, pendingUi: false, dead: false, active: false },
      { file: "/sessions/old-resumed.jsonl", cwd: "/proj", backend: "antigravity-acp", remoteDraft: true, prepared: false, busy: true, pendingUi: false, dead: false, active: false },
    ],
    poolStatus: () => [
      { file: "/sessions/live-not-on-disk.jsonl", cwd: "/proj", phase: "tool", startedAt: 9000, title: "正在安卓端运行的新会话", backend: "antigravity-acp" },
      { file: "/sessions/old-resumed.jsonl", cwd: "/proj", phase: "thinking", startedAt: 8000, title: "Resumed ACP title", backend: "antigravity-acp" },
    ],
  };

  const merged = mergeLivePoolSessions([diskRecent, diskOld], channelManager, () => 9500);
  assert.deepEqual(merged.map((s) => s.file), [
    "/sessions/live-not-on-disk.jsonl",
    "/sessions/old-resumed.jsonl",
    "/sessions/recent-idle.jsonl",
  ]);
  // Prepared draft & ephemeral channel strictly excluded.
  assert.equal(merged.some((s) => s.file === "/sessions/prepared-draft.jsonl"), false);
  assert.equal(merged.some((s) => s.file === "ephemeral-1"), false);
  // In-memory session schema matches disk entry fields.
  assert.deepEqual(merged[0], {
    file: "/sessions/live-not-on-disk.jsonl",
    id: "acp-live-1",
    cwd: "/proj",
    timestamp: new Date(9000).toISOString(),
    backend: "antigravity-acp",
    name: null,
    title: "正在安卓端运行的新会话",
    mtime: 9000,
    size: 0,
  });
  // Existing disk session gets mtime bumped & generic title filled without mutating frozen source.
  assert.equal(merged[1].mtime, 8000);
  assert.equal(merged[1].title, "Resumed ACP title");
  assert.equal(merged[1].name, "Resumed ACP title");
  assert.equal(diskOld.mtime, 1000);

  // Verify IPC handler sessions:list wires mergeLivePoolSessions cleanly.
  const handlers = new Map();
  registerAgentIpc({
    ipcMain: { handle: (name, fn) => handlers.set(name, fn) },
    fs,
    shell: {},
    configStore: { getAutoPin: () => false, getArchived: () => [] },
    getAgentBridgesReady: async () => {},
    channelManager,
    listSessions: async () => [diskRecent, diskOld],
    listedSession: async () => null,
    searchSessionContents: async () => [],
    getPinned: () => [],
    getProjects: () => ["/proj"],
    getSessionsRoot: () => "/sessions",
    sessionHasMessages: async () => true,
    buildChatReferenceContext: async () => ({}),
    dialog: {},
    BrowserWindow: {},
    sendToRenderer() {},
  });
  const ipcResult = await handlers.get("sessions:list")();
  assert.equal(ipcResult.ok, true);
  assert.deepEqual(ipcResult.sessions.map((s) => s.file), [
    "/sessions/live-not-on-disk.jsonl",
    "/sessions/old-resumed.jsonl",
    "/sessions/recent-idle.jsonl",
  ]);
});

test("channelBundle flushes pending transcript writes before reading disk and attaches liveTurn snapshot mid-turn", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-bundle-live-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sessionFile = path.join(dir, "acp-live.jsonl");
  const historyStore = new SessionHistoryStore();

  let flushed = false;
  const writeOnFlush = async () => {
    const lines = [
      JSON.stringify({ type: "session", version: 3, id: "s1", timestamp: "2027-01-01T00:00:00.000Z", cwd: dir, acp: { backend: "antigravity-acp", sessionId: "s1" } }),
      JSON.stringify({ type: "message", id: "m1", parentId: null, timestamp: "2027-01-01T00:00:01.000Z", message: { role: "user", content: "hello from android", timestamp: 1001 } }),
    ].join("\n") + "\n";
    await fs.promises.writeFile(sessionFile, lines, "utf8");
    flushed = true;
  };

  const liveSnapshot = {
    phase: "tool",
    assistantMessage: {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "Inspecting workspace" },
        { type: "text", text: "Let me check that file." },
        { type: "toolCall", id: "tc-1", name: "read", arguments: { path: "README.md" } },
      ],
      timestamp: 2000,
    },
    activeTools: [{
      toolCallId: "tc-1",
      toolName: "read",
      args: { path: "README.md" },
      partialResult: { content: [{ type: "text", text: "reading..." }] },
      startedAt: 2005,
    }],
  };

  const client = {
    streaming: true,
    transcript: { flush: writeOnFlush },
    getLiveTurnSnapshot: () => liveSnapshot,
    sendCommand: async (cmd) => {
      switch (cmd.type) {
        case "get_available_thinking_levels": return { success: true, data: { levels: ["off", "high"] } };
        case "get_available_models": return { success: true, data: { models: [{ provider: "antigravity-acp", id: "gemini-4-neon", name: "Neon" }] } };
        case "get_commands": return { success: true, data: { commands: [] } };
        case "get_session_stats": return { success: true, data: { totalMessages: 1 } };
        default: return { success: true, data: {} };
      }
    },
  };

  const channel = {
    cwd: dir,
    backend: "antigravity-acp",
    sessionFile,
    streaming: true,
    runPhase: "tool",
    client,
  };

  const { buildChannelBundle } = createChannelBundleBuilder({
    fs,
    historyStore,
    readModelsConfig: () => ({ providers: {} }),
  });

  const bundle = await buildChannelBundle(channel, {
    success: true,
    data: { sessionFile, sessionId: "s1", isStreaming: true, backend: "antigravity-acp" },
  });

  assert.equal(flushed, true);
  assert.equal(bundle.messages.length, 1);
  assert.equal(bundle.messages[0].content, "hello from android");
  assert.deepEqual(bundle.liveTurn, liveSnapshot);

  // When idle, liveTurn is null.
  channel.streaming = false;
  client.streaming = false;
  const idleBundle = await buildChannelBundle(channel, {
    success: true,
    data: { sessionFile, sessionId: "s1", isStreaming: false, backend: "antigravity-acp" },
  });
  assert.equal(idleBundle.liveTurn, null);
});

test("AntigravityAcpAdapter exposes busy during lazyOpen _remoteSessionPromise, live turn snapshot mid-turn, and full session_meta_update keys", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-acp-live-snap-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 }));

  const sessionNewGate = deferred();
  const fakeServer = new EventEmitter();
  fakeServer.running = true;
  fakeServer.agentInfo = { version: "1.0.0" };
  fakeServer.agentCapabilities = { promptCapabilities: { image: true } };
  fakeServer.authMethods = [];
  fakeServer.start = async () => fakeServer;
  fakeServer.stop = () => { fakeServer.running = false; };
  fakeServer.notify = async () => {};
  fakeServer.respond = async () => {};
  fakeServer.respondError = async () => {};

  let promptRpcDeferred = null;
  fakeServer.request = async (method, params) => {
    if (method === "session/new") {
      await sessionNewGate.promise;
      return {
        sessionId: "acp-sess-99",
        configOptions: [
          { id: "model", category: "model", currentValue: "gemini-4-neon", options: [{ value: "gemini-4-neon", name: "Neon" }] },
          { id: "thought_level", category: "thought_level", currentValue: "high", options: [{ value: "high", name: "High" }] },
          { id: "mode", category: "mode", currentValue: "default", options: [{ value: "default", name: "Default" }] },
        ],
      };
    }
    if (method === "session/prompt") {
      promptRpcDeferred = deferred();
      return promptRpcDeferred.promise;
    }
    return {};
  };

  const host = new AntigravityAcpHost(() => fakeServer);
  const antigravityAcp = {
    cachedSnapshot: () => ({
      version: "1.0.0",
      models: [{ provider: "antigravity-acp", id: "gemini-4-neon", name: "Neon", reasoning: true, levels: ["high"] }],
      modes: [{ id: "default", name: "Default" }],
      thinkingLevels: ["high"],
    }),
  };

  const client = new AntigravityAcpAdapter({
    sessionsRoot: root,
    antigravityDataDir: root,
    transcriptPollMs: 0,
    acpHost: host,
    antigravityAcp,
    lazyOpen: true,
  });
  const events = [];
  client.on("event", (e) => events.push(e));
  t.after(() => { client.stop(); host.dispose(); });

  client.start({ cwd: root });
  const initialState = await client.sendCommand({ type: "get_state" });
  assert.equal(initialState.success, true);
  assert.equal(client.busy, false);
  assert.equal(client.getLiveTurnSnapshot(), null);

  // Trigger prompt while session/new is still gated: busy MUST be true during _remoteSessionPromise.
  const promptPromise = client.sendCommand({ type: "prompt", message: "Inspect repo" });
  await new Promise((r) => setImmediate(r));
  assert.equal(client.streaming, false);
  assert.equal(client.busy, true);

  sessionNewGate.resolve();
  const promptResult = await promptPromise;
  assert.equal(promptResult.success, true);
  assert.equal(client.streaming, true);
  assert.equal(client.busy, true);

  // Emit thinking, text, tool call, partial tool update, and session_info_update mid-turn.
  const emitUpdate = (update) => fakeServer.emit("notification", "session/update", { sessionId: "acp-sess-99", update });
  emitUpdate({ sessionUpdate: "session_info_update", title: "Live ACP Title" });
  emitUpdate({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Planning step 1" } });
  assert.equal(client.getLiveTurnSnapshot().phase, "thinking");
  emitUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Reading file..." } });
  assert.equal(client.getLiveTurnSnapshot().phase, "responding");
  emitUpdate({ sessionUpdate: "tool_call", toolCallId: "t-1", name: "read_file", rawInput: { Path: "package.json" } });
  emitUpdate({ sessionUpdate: "tool_call_update", toolCallId: "t-1", status: "in_progress", content: [{ type: "text", text: "partial chunk" }] });

  // Pending permission request switches liveTurn phase to "waiting".
  fakeServer.emit("request", {
    id: 501,
    method: "session/request_permission",
    params: {
      sessionId: "acp-sess-99",
      toolCall: { title: "Run command" },
      options: [{ optionId: "allow", name: "Allow once", kind: "allow_once" }],
    },
  });
  assert.equal(client.getLiveTurnSnapshot().phase, "waiting");
  const permReq = events.find((e) => e.type === "extension_ui_request");
  assert.ok(permReq);
  await client.sendCommand({ type: "extension_ui_response", id: permReq.id, value: "Allow once" });

  const metaEvt = events.find((e) => e.type === "session_meta_update" && e.title === "Live ACP Title");
  assert.ok(metaEvt);
  assert.equal(metaEvt.name, "Live ACP Title");
  assert.equal(metaEvt.sessionName, "Live ACP Title");

  const snap = client.getLiveTurnSnapshot();
  assert.ok(snap);
  assert.equal(snap.phase, "tool");
  assert.equal(snap.assistantMessage.role, "assistant");
  assert.deepEqual(snap.assistantMessage.content, [
    { type: "thinking", thinking: "Planning step 1" },
    { type: "text", text: "Reading file..." },
    { type: "toolCall", id: "t-1", name: "read", arguments: { Path: "package.json", path: "package.json" } },
  ]);
  assert.equal(snap.activeTools.length, 1);
  assert.equal(snap.activeTools[0].toolCallId, "t-1");
  assert.equal(snap.activeTools[0].toolName, "read");
  assert.equal(snap.activeTools[0].args.path, "package.json");
  assert.deepEqual(snap.activeTools[0].partialResult, { content: [{ type: "text", text: "partial chunk" }] });
  assert.equal(typeof snap.activeTools[0].startedAt, "number");

  // Mutating returned snapshot must NOT affect adapter's live activeTurn state.
  snap.assistantMessage.content[1].text = "MUTATED";
  snap.activeTools[0].args.path = "MUTATED";
  const snap2 = client.getLiveTurnSnapshot();
  assert.equal(snap2.assistantMessage.content[1].text, "Reading file...");
  assert.equal(snap2.activeTools[0].args.path, "package.json");

  // Completing the tool removes it from activeTools and shifts phase cleanly.
  emitUpdate({ sessionUpdate: "tool_call_update", toolCallId: "t-1", status: "completed", content: [{ type: "text", text: "done" }] });
  const snapAfterTool = client.getLiveTurnSnapshot();
  assert.equal(snapAfterTool.activeTools.length, 0);
  assert.equal(snapAfterTool.assistantMessage, null);
  assert.equal(snapAfterTool.phase, "thinking");

  // Settling the turn clears busy and returns null snapshot.
  const settled = new Promise((resolve) => {
    const onEvt = (e) => {
      if (e.type === "agent_settled") { client.off("event", onEvt); resolve(); }
    };
    client.on("event", onEvt);
  });
  promptRpcDeferred.resolve({ stopReason: "end_turn" });
  await settled;
  assert.equal(client.busy, false);
  assert.equal(client.getLiveTurnSnapshot(), null);
});

test("background session/load does not mark ACP adapter busy, and poolStatus never leaks phase 'idle'", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-acp-bgload-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 }));
  const resumeFile = path.join(root, "existing.jsonl");
  fs.writeFileSync(
    resumeFile,
    JSON.stringify({ type: "session", version: 3, id: "acp-old", timestamp: "2027-01-01T00:00:00.000Z", cwd: root, acp: { backend: "antigravity-acp", sessionId: "acp-old" } }) + "\n",
    "utf8",
  );

  const loadGate = deferred();
  const fakeServer = new EventEmitter();
  fakeServer.running = true;
  fakeServer.agentInfo = { version: "1.0.0" };
  fakeServer.agentCapabilities = { promptCapabilities: { image: true } };
  fakeServer.authMethods = [];
  fakeServer.start = async () => fakeServer;
  fakeServer.stop = () => { fakeServer.running = false; };
  fakeServer.notify = async () => {};
  fakeServer.respond = async () => {};
  fakeServer.respondError = async () => {};
  fakeServer.request = async (method) => {
    if (method === "session/load") {
      await loadGate.promise;
      return {
        sessionId: "acp-old",
        configOptions: [
          { id: "model", category: "model", currentValue: "gemini-4-neon", options: [{ value: "gemini-4-neon", name: "Neon" }] },
          { id: "thought_level", category: "thought_level", currentValue: "high", options: [{ value: "high", name: "High" }] },
          { id: "mode", category: "mode", currentValue: "default", options: [{ value: "default", name: "Default" }] },
        ],
      };
    }
    return {};
  };

  const host = new AntigravityAcpHost(() => fakeServer);
  const antigravityAcp = {
    cachedSnapshot: () => ({
      version: "1.0.0",
      models: [{ provider: "antigravity-acp", id: "gemini-4-neon", name: "Neon", reasoning: true, levels: ["high"] }],
      modes: [{ id: "default", name: "Default" }],
      thinkingLevels: ["high"],
    }),
  };
  const client = new AntigravityAcpAdapter({
    sessionsRoot: root,
    antigravityDataDir: root,
    transcriptPollMs: 0,
    acpHost: host,
    antigravityAcp,
    lazyOpen: true,
  });
  t.after(() => { client.stop(); host.dispose(); });

  client.start({ cwd: root, resumeSessionFile: resumeFile });
  await client.sendCommand({ type: "get_state" });
  await new Promise((r) => setImmediate(r));
  // Background session/load is in flight via _remoteSessionPromise, but adapter MUST NOT report busy!
  assert.ok(client._remoteSessionPromise);
  assert.equal(client.busy, false);

  loadGate.resolve();
  await client._remoteSessionPromise;
  assert.equal(client.busy, false);

  // poolStatus() must never emit phase "idle" even if runPhase was "idle" while client.busy is true.
  const pool = new Map();
  const ch = {
    sessionFile: resumeFile,
    cwd: root,
    backend: "antigravity-acp",
    streaming: false,
    promptPending: false,
    runPhase: "idle",
    runStartedAt: 12345,
    dead: false,
    client: { busy: true },
  };
  pool.set(resumeFile, ch);
  const runtime = createChannelRuntime({
    pool,
    state: { activeKey: null, currentCwd: root, maintenanceActive: false, navigationSeq: 0 },
    usageStore: { observeEvent() {} },
    isChannelBusy,
    isChannelIdle,
    rememberLastSelectedModel() {},
    rememberChannelSettings() {},
    detectPrematureEnd: () => ({ trigger: false }),
    continuePrompt: () => "",
    restartContinuePrompt: () => "",
    canScheduleRecovery: () => false,
    autoContinueMax: 0,
    sendToRenderer() {},
    smokeLog() {},
    onChannelEvent() {},
    now: () => 12345,
    runChannelOperation: (_c, op) => op(),
    clearPendingUi() {},
    getReapPool: () => () => {},
    getEnsureSpare: () => () => {},
    getReleaseSpareIfRedundant: () => () => {},
  });
  const running = runtime.poolStatus();
  assert.equal(running.length, 1);
  assert.equal(running[0].phase, "starting");
  assert.equal(running[0].startedAt, 12345);
});

test("bundleCache invalidates on liveTurn message_update and buildChannelBundle re-reads history to avoid torn snapshot", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-bundle-torn-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sessionFile = path.join(dir, "acp-torn.jsonl");
  fs.writeFileSync(
    sessionFile,
    [
      JSON.stringify({ type: "session", version: 3, id: "s1", timestamp: "2027-01-01T00:00:00.000Z", cwd: dir, acp: { backend: "antigravity-acp", sessionId: "s1" } }),
      JSON.stringify({ type: "message", id: "m1", parentId: null, timestamp: "2027-01-01T00:00:01.000Z", message: { role: "user", content: "hi", timestamp: 1001 } }),
    ].join("\n") + "\n",
    "utf8",
  );

  // 1) channel-runtime invalidates bundleCache on message_update only when cached/pending on liveTurn adapter.
  const bundleCache = new AsyncRevisionCache({ maxAgeMs: 30000 });
  const pool = new Map();
  const channel = {
    cwd: dir,
    backend: "antigravity-acp",
    sessionFile,
    streaming: true,
    promptPending: false,
    runPhase: "responding",
    runStartedAt: 1000,
    dead: false,
    pendingUi: new Map(),
    bundleCache,
    client: {
      streaming: true,
      getLiveTurnSnapshot: () => ({ phase: "responding", assistantMessage: { role: "assistant", content: [{ type: "text", text: "step 2" }], timestamp: 3000 }, activeTools: [] }),
    },
  };
  pool.set(sessionFile, channel);
  const runtime = createChannelRuntime({
    pool,
    state: { activeKey: null, currentCwd: dir, maintenanceActive: false, navigationSeq: 0 },
    usageStore: { observeEvent() {} },
    isChannelBusy,
    isChannelIdle,
    rememberLastSelectedModel() {},
    rememberChannelSettings() {},
    detectPrematureEnd: () => ({ trigger: false }),
    continuePrompt: () => "",
    restartContinuePrompt: () => "",
    canScheduleRecovery: () => false,
    autoContinueMax: 0,
    sendToRenderer() {},
    smokeLog() {},
    onChannelEvent() {},
    now: () => 2000,
    runChannelOperation: (_c, op) => op(),
    clearPendingUi() {},
    getReapPool: () => () => {},
    getEnsureSpare: () => () => {},
    getReleaseSpareIfRedundant: () => () => {},
  });

  const revEmpty = bundleCache.revision;
  runtime.forwardChannelEvent(channel, { type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "a" } });
  assert.equal(bundleCache.revision, revEmpty);

  await bundleCache.get(async () => ({ cached: true }));
  assert.equal(bundleCache.hasValue(), true);
  const revCached = bundleCache.revision;
  runtime.forwardChannelEvent(channel, { type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "b" } });
  assert.equal(bundleCache.revision, revCached + 1);
  assert.equal(bundleCache.hasValue(), false);

  // 2) buildChannelBundle re-reads history if bundleCache invalidated while slow RPCs were in flight.
  const historyStore = new SessionHistoryStore();
  const statsGate = deferred();
  let snapshotStep = "step 1";
  channel.client.sendCommand = async (cmd) => {
    switch (cmd.type) {
      case "get_session_stats":
        await statsGate.promise;
        return { success: true, data: { totalMessages: 2 } };
      case "get_available_thinking_levels": return { success: true, data: { levels: ["off"] } };
      case "get_available_models": return { success: true, data: { models: [] } };
      case "get_commands": return { success: true, data: { commands: [] } };
      default: return { success: true, data: {} };
    }
  };
  channel.client.getLiveTurnSnapshot = () => ({
    phase: "responding",
    assistantMessage: { role: "assistant", content: [{ type: "text", text: snapshotStep }], timestamp: 3000 },
    activeTools: [],
  });

  const { buildChannelBundle } = createChannelBundleBuilder({
    fs,
    historyStore,
    readModelsConfig: () => ({ providers: {} }),
  });

  const bundlePromise = buildChannelBundle(channel, {
    success: true,
    data: { sessionFile, sessionId: "s1", isStreaming: true, backend: "antigravity-acp" },
  });
  // Wait for first initialChannelHistory read (1 message), then finalize step 1 onto disk and bump revision.
  await new Promise((r) => setTimeout(r, 20));
  fs.appendFileSync(
    sessionFile,
    JSON.stringify({ type: "message", id: "m2", parentId: "m1", timestamp: "2027-01-01T00:00:02.000Z", message: { role: "assistant", content: [{ type: "text", text: "step 1 done" }], timestamp: 2000 } }) + "\n",
    "utf8",
  );
  snapshotStep = "step 2 in-flight";
  bundleCache.invalidate();
  statsGate.resolve();

  const bundle = await bundlePromise;
  assert.equal(bundle.messages.length, 2);
  assert.equal(bundle.messages[1].content[0].text, "step 1 done");
  assert.equal(bundle.liveTurn.assistantMessage.content[0].text, "step 2 in-flight");
});

test("mergeLivePoolSessions strips disk-backed untouched prepared drafts and normalizes Windows paths", () => {
  const preparedDiskFile = process.platform === "win32" ? "D:\\sessions\\prepared-on-disk.jsonl" : "/sessions/prepared-on-disk.jsonl";
  const activeDiskFile = process.platform === "win32" ? "D:\\sessions\\win-case.jsonl" : "/sessions/win-case.jsonl";
  const activePoolFile = process.platform === "win32" ? "d:/sessions/WIN-CASE.jsonl" : "/sessions/win-case.jsonl";

  const diskSessions = [
    { file: preparedDiskFile, id: "prep-1", cwd: "D:\\proj", timestamp: "2027-01-01T00:00:00.000Z", backend: "pi", name: null, title: "(empty session)", mtime: 5000, size: 120 },
    { file: activeDiskFile, id: "win-1", cwd: "D:\\proj", timestamp: "2027-01-01T00:00:00.000Z", backend: "antigravity-acp", name: null, title: "(empty session)", mtime: 1000, size: 400 },
  ];

  const pool = new Map([
    [preparedDiskFile, { sessionFile: preparedDiskFile, cwd: "D:\\proj", backend: "pi", remoteOnly: true, freshEmpty: true, preparedFor: "phone-1", streaming: false, promptPending: false, client: { messages: [] } }],
    [activePoolFile, { sessionFile: activePoolFile, cwd: "D:\\proj", backend: "antigravity-acp", streaming: true, runStartedAt: 9000, sessionTitle: "Normalized Title", metaSessionFile: activePoolFile }],
  ]);

  const channelManager = {
    pool,
    channelStates: () => [
      { file: preparedDiskFile, cwd: "D:\\proj", backend: "pi", remoteDraft: true, prepared: true, busy: false, pendingUi: false, dead: false, active: false },
      { file: activePoolFile, cwd: "D:\\proj", backend: "antigravity-acp", remoteDraft: true, prepared: false, busy: true, pendingUi: false, dead: false, active: false },
    ],
    poolStatus: () => [
      { file: activePoolFile, cwd: "D:\\proj", phase: "tool", startedAt: 9000, title: "Normalized Title", backend: "antigravity-acp" },
    ],
  };

  const merged = mergeLivePoolSessions(diskSessions, channelManager, () => 9500);
  // Untouched disk-backed prepared draft must be stripped; Windows casing/slash variant must merge without duplicates.
  assert.equal(merged.length, 1);
  assert.equal(merged[0].file, activeDiskFile);
  assert.equal(merged[0].mtime, 9000);
  assert.equal(merged[0].title, "Normalized Title");
  assert.equal(merged[0].name, "Normalized Title");
});

test("remote-view and remote-control propagate ACP swarmMode visibility cleanly without leaking to non-ACP sessions", () => {
  const { remoteBundle, remoteSettings, mobileTurnPhase } = require("../src/main/remote-view");

  const acpView = remoteBundle({
    cwd: "D:/proj",
    state: { sessionFile: "acp.jsonl", backend: "antigravity-acp", swarmMode: true, isStreaming: false },
    messages: [],
  });
  assert.equal(acpView.state.swarmMode, true);
  assert.equal(acpView.state.swarmModeSupported, true);

  const nonAcpView = remoteBundle({
    cwd: "D:/proj",
    state: { sessionFile: "pi.jsonl", backend: "pi", swarmMode: true, isStreaming: false },
    messages: [],
  });
  assert.equal(nonAcpView.state.swarmMode, false);
  assert.equal(nonAcpView.state.swarmModeSupported, false);

  assert.deepEqual(
    remoteSettings({ backend: "antigravity-acp", swarmMode: false }, undefined, { partial: true }),
    { backend: "antigravity-acp", swarmMode: false, swarmModeSupported: true },
  );
  assert.equal(mobileTurnPhase({ type: "tool_execution_start", toolName: "swarm" }, "D:/proj", 10).label, "蜂群调度");
  assert.equal(mobileTurnPhase({ type: "tool_execution_start", toolName: "swarm_wait" }, "D:/proj", 11).label, "等待蜂群回复");
});

test("live message_update invalidations skip redundant disk re-reads in remote buildChannelBundle", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-bundle-liveonly-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sessionFile = path.join(dir, "acp-live.jsonl");
  fs.writeFileSync(
    sessionFile,
    [
      JSON.stringify({ type: "session", version: 3, id: "s1", timestamp: "2027-01-01T00:00:00.000Z", cwd: dir, acp: { backend: "antigravity-acp", sessionId: "s1" } }),
      JSON.stringify({ type: "message", id: "m1", parentId: null, timestamp: "2027-01-01T00:00:01.000Z", message: { role: "user", content: "hi", timestamp: 1001 } }),
    ].join("\n") + "\n",
    "utf8",
  );

  const bundleCache = new AsyncRevisionCache({ maxAgeMs: 30000 });
  const levelsGate = deferred();
  let pageReads = 0;
  const historyStore = new SessionHistoryStore();
  const origReadInitialPage = historyStore.readInitialPage.bind(historyStore);
  historyStore.readInitialPage = async (...args) => {
    pageReads += 1;
    return origReadInitialPage(...args);
  };

  const channel = {
    cwd: dir,
    backend: "antigravity-acp",
    sessionFile,
    streaming: true,
    promptPending: false,
    runPhase: "responding",
    runStartedAt: 1000,
    dead: false,
    pendingUi: new Map(),
    bundleCache,
    client: {
      streaming: true,
      acpState: { models: [] },
      getLiveTurnSnapshot: () => ({ phase: "responding", assistantMessage: { role: "assistant", content: [{ type: "text", text: "streaming..." }], timestamp: 2000 }, activeTools: [] }),
      sendCommand: async (cmd) => {
        if (cmd.type === "get_available_thinking_levels") {
          await levelsGate.promise;
          return { success: true, data: { levels: ["off"] } };
        }
        return { success: true, data: {} };
      },
    },
  };
  const runtime = createChannelRuntime({
    pool: new Map([[sessionFile, channel]]),
    state: { activeKey: null, currentCwd: dir, maintenanceActive: false, navigationSeq: 0 },
    usageStore: { observeEvent() {} },
    isChannelBusy,
    isChannelIdle,
    rememberLastSelectedModel() {},
    rememberChannelSettings() {},
    detectPrematureEnd: () => ({ trigger: false }),
    continuePrompt: () => "",
    restartContinuePrompt: () => "",
    canScheduleRecovery: () => false,
    autoContinueMax: 0,
    sendToRenderer() {},
    smokeLog() {},
    onChannelEvent() {},
    now: () => 2000,
    runChannelOperation: (_c, op) => op(),
    clearPendingUi() {},
    getReapPool: () => () => {},
    getEnsureSpare: () => () => {},
    getReleaseSpareIfRedundant: () => () => {},
  });

  // Prime cache so message_update triggers bundleCache.invalidate() with liveOnlyRevision.
  await bundleCache.get(async () => ({ cached: true }));
  const { buildChannelBundle } = createChannelBundleBuilder({
    fs,
    historyStore,
    readModelsConfig: () => ({ providers: {} }),
  });

  const pending = buildChannelBundle(channel, {
    success: true,
    data: { sessionFile, sessionId: "s1", isStreaming: true, backend: "antigravity-acp" },
  }, { remote: true });
  await new Promise((r) => setTimeout(r, 15));
  runtime.forwardChannelEvent(channel, { type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "more" } });
  levelsGate.resolve();

  const bundle = await pending;
  assert.equal(pageReads, 1, "live message_update must not trigger redundant initialChannelHistory re-reads");
  assert.equal(bundle.liveTurn.assistantMessage.content[0].text, "streaming...");
});
