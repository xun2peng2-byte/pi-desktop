"use strict";

// Focused regression tests for Desktop -> Android remote sync parity fixes (board #8).
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const { RemoteControlManager } = require("../src/main/remote-control");
const { decryptPayload, encryptPayload, importPairingKey } = require("../src/main/remote-crypto");
const { preview } = require("../src/main/remote-sessions");
const { mobileEvent, mobileTurnPhase, remoteBundle, appendMobileEvent } = require("../src/main/remote-view");
const { readSessionHeader } = require("../src/main/sessions");
const { createChannelRuntime } = require("../src/main/channel-runtime");
const { isChannelBusy, isChannelIdle } = require("../src/main/channel-state");
const { registerAgentIpc } = require("../src/main/agent-ipc");
const { registerAppIpc } = require("../src/main/app-ipc");

class FakeSocket {
  static instances = [];
  constructor(url) {
    this.url = url;
    this.readyState = 0;
    this.handlers = new Map();
    this.sent = [];
    FakeSocket.instances.push(this);
  }
  addEventListener(type, handler) {
    const list = this.handlers.get(type) || [];
    list.push(handler);
    this.handlers.set(type, list);
  }
  emit(type, value) {
    this.readyState = type === "open" ? 1 : type === "close" ? 3 : this.readyState;
    for (const handler of this.handlers.get(type) || []) handler(value);
  }
  send(value) { this.sent.push(value); }
  close() { this.emit("close"); }
}

function store() {
  const config = {};
  return {
    config,
    read: () => structuredClone(config),
    update: (mutator) => mutator(config),
  };
}

function pairingFromUrl(value) {
  const token = new URLSearchParams(new URL(value).hash.slice(1)).get("pair");
  return JSON.parse(Buffer.from(token, "base64url").toString("utf8"));
}

async function decodeSent(socket, key) {
  const out = [];
  for (const raw of socket.sent) {
    const frame = JSON.parse(raw);
    if (frame.type === "data") {
      out.push({
        envelope: frame.data,
        toDeviceId: frame.toDeviceId || "",
        payload: (await decryptPayload(key, frame.data)).payload,
      });
    }
  }
  return out;
}

async function sendPhone(manager, key, payload, deviceId = "ph-sync-0001") {
  const envelope = await encryptPayload(key, { deviceId, ...payload });
  await manager.onMessage(JSON.stringify({ type: "data", data: envelope }));
}

const V3_CAPS = {
  fastPreview: true,
  deltaIndex: true,
  turnPhase: true,
  lightEvents: true,
  resync: true,
  switchWatch: true,
  streamThinking: false,
  compress: "deflate",
};

test("Fix 1 & 2: remoteBundle sanitizes liveTurn (stripping think/DCP & raw args) and deltaComplete never truncates mid-stream joiners", async () => {
  const projected = remoteBundle({
    cwd: "D:/repo",
    state: { sessionFile: "s.jsonl", backend: "antigravity-acp", isStreaming: true, swarmMode: true },
    messages: [
      { role: "user", content: "<dcp-id>u1</dcp-id>帮我查一下 <think>literal</think>", timestamp: 1 },
      {
        role: "assistant",
        content: [
          { type: "text", text: "<think>hidden part 1" },
          { type: "text", text: " part 2</think><analysis>nope</analysis><dcp-system-reminder>sys</dcp-system-reminder>可见回复" },
        ],
        timestamp: 2,
      },
    ],
    liveTurn: {
      phase: "tool",
      assistantMessage: {
        role: "assistant",
        content: [{ type: "text", text: "<reasoning>internal</reasoning><thought>hmm</thought>部分流式回复" }],
        timestamp: 3,
      },
      activeTools: [
        { toolCallId: "t-lookup", toolName: "read_file", args: { Path: "D:/repo/secret.txt" } },
        {
          toolCallId: "t-swarm",
          toolName: "swarm",
          args: { action: "add", name: "worker-1", brief: "SECRET_BRIEF" },
          partialResult: { content: [{ type: "text", text: "RAW_TOOL_OUTPUT" }] },
          status: "in_progress",
          startedAt: 1000,
        },
      ],
      plan: [
        { content: "第一步 <think>secret</think>", priority: "high", status: "in_progress" },
        { content: "第二步", priority: "invalid", status: "unknown" },
      ],
    },
  });

  // History sanitization: user keeps literal <think>, strips <dcp-id>; assistant strips all reasoning/DCP tags.
  assert.equal(projected.messages[0].content, "帮我查一下 <think>literal</think>");
  assert.deepEqual(projected.messages[1].content, [{ type: "text", text: "" }, { type: "text", text: "可见回复" }]);

  // liveTurn sanitization: assistant partial text stripped, lookup filtered, raw args/output dropped, plan normalized.
  assert.ok(projected.liveTurn);
  assert.equal(projected.liveTurn.phase, "tool");
  assert.deepEqual(projected.liveTurn.assistantMessage.content, [{ type: "text", text: "部分流式回复" }]);
  assert.equal(projected.liveTurn.activeTools.length, 1);
  assert.equal(projected.liveTurn.activeTools[0].toolCallId, "t-swarm");
  assert.equal(projected.liveTurn.activeTools[0].label, "蜂群调度");
  assert.equal(projected.liveTurn.activeTools[0].target, "add worker-1");
  assert.equal(projected.liveTurn.activeTools[0].status, "in_progress");
  assert.equal(JSON.stringify(projected.liveTurn).includes("SECRET_BRIEF"), false);
  assert.equal(JSON.stringify(projected.liveTurn).includes("RAW_TOOL_OUTPUT"), false);
  assert.deepEqual(projected.liveTurn.plan, [
    { content: "第一步", priority: "high", status: "in_progress" },
    { content: "第二步", priority: "medium", status: "pending" },
  ]);

  // Mid-stream join disables deltaComplete so Android never truncates the final reply.
  FakeSocket.instances.length = 0;
  const manager = new RemoteControlManager({
    configStore: store(),
    sendToRenderer: () => {},
    getNavigation: async () => ({ projects: ["D:/repo"], sessions: [{ file: "s.jsonl", cwd: "D:/repo", backend: "antigravity-acp", mtime: 1 }] }),
    channelStates: () => [{ file: "s.jsonl", cwd: "D:/repo", backend: "antigravity-acp", busy: true, pendingUi: false, dead: false }],
    pendingUiByFile: () => new Map(),
    getSessionPendingUi: () => [],
    mountSession: async () => ({
      cwd: "D:/repo",
      state: { sessionFile: "s.jsonl", backend: "antigravity-acp", isStreaming: true },
      messages: [],
      liveTurn: { phase: "responding", assistantMessage: { role: "assistant", content: [{ type: "text", text: "前半段" }], timestamp: 10 }, activeTools: [] },
    }),
    WebSocket: FakeSocket,
    qrcode: { toDataURL: async () => "qr" },
  });
  manager.configure({ relayUrl: "ws://localhost:8080/remote-ws", webUrl: "http://localhost:8080/remote/" });
  const status = await manager.startPairing();
  const socket = FakeSocket.instances[0];
  socket.emit("open");
  const key = await importPairingKey(pairingFromUrl(status.pairUrl).secret);
  await manager.onMessage(JSON.stringify({
    type: "presence",
    devices: [
      { role: "desktop", deviceId: "desktop" },
      { role: "mobile", deviceId: "ph-sync-0001" },
      { role: "mobile", deviceId: "ph-sync-0002" },
    ],
  }));
  await sendPhone(manager, key, { type: "hello_device", protocol: 3, lightSettings: true, capabilities: V3_CAPS, subscribeFile: "s.jsonl" }, "ph-sync-0001");
  await sendPhone(manager, key, { type: "hello_device", protocol: 3, lightSettings: true, capabilities: V3_CAPS }, "ph-sync-0002");

  // Turn starts while only phone 1 is watching; inline <think> tag split across deltas is stripped.
  socket.sent.length = 0;
  manager.forwardChannelEvent({ sessionFile: "s.jsonl", cwd: "D:/repo", backend: "antigravity-acp", event: { type: "agent_start" } });
  manager.forwardChannelEvent({ sessionFile: "s.jsonl", cwd: "D:/repo", backend: "antigravity-acp", event: { type: "message_start", message: { role: "assistant", content: [], timestamp: 10 } } });
  manager.forwardChannelEvent({ sessionFile: "s.jsonl", cwd: "D:/repo", backend: "antigravity-acp", event: { type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "<thi" } } });
  manager.forwardChannelEvent({ sessionFile: "s.jsonl", cwd: "D:/repo", backend: "antigravity-acp", event: { type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "nk>secret</think>前半段" } } });
  await new Promise((r) => setTimeout(r, 50));
  const firstStream = (await decodeSent(socket, key)).flatMap((m) => m.payload.type === "events" ? m.payload.events : []);
  assert.equal(JSON.stringify(firstStream).includes("secret"), false);
  assert.ok(firstStream.some((e) => e.assistantMessageEvent?.type === "text_delta" && e.assistantMessageEvent.delta === "前半段"));

  // Phone 2 joins mid-stream -> receives snapshot with liveTurn AND invalidates deltaComplete!
  socket.sent.length = 0;
  await sendPhone(manager, key, { type: "subscribe", file: "s.jsonl" }, "ph-sync-0002");
  const snapFrames = await decodeSent(socket, key);
  const midSnap = snapFrames.find((m) => m.payload.type === "session_snapshot");
  assert.ok(midSnap.payload.bundle.liveTurn);
  assert.equal(midSnap.payload.bundle.liveTurn.assistantMessage.content[0].text, "前半段");

  // Tail arrives and message ends -> MUST send full content (deltaComplete MUST NOT be true).
  socket.sent.length = 0;
  manager.forwardChannelEvent({ sessionFile: "s.jsonl", cwd: "D:/repo", backend: "antigravity-acp", event: { type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "后半段" } } });
  manager.forwardChannelEvent({
    sessionFile: "s.jsonl",
    cwd: "D:/repo",
    backend: "antigravity-acp",
    event: { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "<think>secret</think>前半段后半段" }], stopReason: "stop", timestamp: 10 } },
  });
  await new Promise((r) => setTimeout(r, 50));
  const endEvents = (await decodeSent(socket, key)).flatMap((m) => m.payload.type === "events" ? m.payload.events : []);
  const msgEnd = endEvents.find((e) => e.type === "message_end");
  assert.equal(msgEnd.deltaComplete, undefined);
  assert.equal(msgEnd.message.content[0].text, "前半段后半段");
  manager.stopPairing();
});

test("Fix 3 & 8: Desktop IPC mutations invalidate navCache, forget deleted files, and push pinned/archived session index deltas", async () => {
  FakeSocket.instances.length = 0;
  const projects = ["D:/repo"];
  let sessions = [
    { file: "s1.jsonl", cwd: "D:/repo", name: "会话 1", backend: "pi", mtime: 100 },
    { file: "s2.jsonl", cwd: "D:/repo", name: "会话 2", backend: "pi", mtime: 200 },
    { file: "s3.jsonl", cwd: "D:/repo", name: "已归档会话", backend: "pi", mtime: 300 },
  ];
  let pinned = ["s1.jsonl"];
  let archived = ["s3.jsonl"];

  const manager = new RemoteControlManager({
    configStore: store(),
    navCacheTtlMs: 5000,
    sendToRenderer: () => {},
    getNavigation: async () => ({ projects: [...projects], sessions: [...sessions], pinned: [...pinned], archived: [...archived] }),
    channelStates: () => [],
    pendingUiByFile: () => new Map(),
    getSessionPendingUi: () => [],
    WebSocket: FakeSocket,
    qrcode: { toDataURL: async () => "qr" },
  });
  manager.configure({ relayUrl: "ws://localhost:8080/remote-ws", webUrl: "http://localhost:8080/remote/" });
  const status = await manager.startPairing();
  const socket = FakeSocket.instances[0];
  socket.emit("open");
  const key = await importPairingKey(pairingFromUrl(status.pairUrl).secret);
  await manager.onMessage(JSON.stringify({ type: "presence", devices: [{ role: "desktop", deviceId: "desktop" }, { role: "mobile", deviceId: "ph-sync-0001" }] }));

  await sendPhone(manager, key, { type: "hello_device", protocol: 3, lightSettings: true, capabilities: V3_CAPS, wantIndex: true });
  const firstIndex = (await decodeSent(socket, key)).find((m) => m.payload.type === "session_index").payload.index;
  // Archived session s3.jsonl is excluded; pinned s1.jsonl sorts ahead of newer unpinned s2.jsonl!
  assert.deepEqual(firstIndex.sessions.map((s) => s.file), ["s1.jsonl", "s2.jsonl"]);
  assert.equal(firstIndex.sessions[0].pinned, true);
  assert.equal(firstIndex.sessions[1].pinned, false);

  // Desktop IPC hooks wire pin, archive, delete, and project changes into notifySessionsChanged.
  const handlers = new Map();
  const ipcMain = { handle: (ch, fn) => handlers.set(ch, fn) };
  const fakeConfigStore = {
    setPinned: (file, on) => { pinned = on ? [...new Set([...pinned, file])] : pinned.filter((f) => f !== file); return pinned; },
    getArchived: () => archived,
    setArchived: (file, on) => {
      archived = on ? [...new Set([...archived, file])] : archived.filter((f) => f !== file);
      if (on) pinned = pinned.filter((f) => f !== file);
      return { pinned, archived };
    },
    setAutoPin: (v) => v,
    addProject: (p) => { projects.push(p); return [...projects]; },
    removeProject: (p) => { const idx = projects.indexOf(p); if (idx >= 0) projects.splice(idx, 1); return [...projects]; },
    setProjectPinned: () => ({ projects, pinnedProjects: [] }),
    reorderProjects: () => ({ projects, pinnedProjects: [] }),
  };
  const mutations = [];
  registerAgentIpc({
    ipcMain,
    fs,
    shell: { trashItem: async () => {}, openPath: () => {} },
    configStore: fakeConfigStore,
    getAgentBridgesReady: async () => {},
    channelManager: { pool: new Map(), historyStore: { invalidate() {} }, activeChannel: () => null, poolStatus: () => [] },
    listSessions: async () => sessions,
    listedSession: async () => null,
    searchSessionContents: async () => [],
    getPinned: () => pinned,
    getProjects: () => projects,
    getSessionsRoot: () => os.tmpdir(),
    sessionHasMessages: async () => true,
    buildChatReferenceContext: async () => ({ references: [], context: "" }),
    dialog: {},
    BrowserWindow: {},
    sendToRenderer: () => {},
    onSessionsChanged: (change) => { mutations.push(change || {}); manager.notifySessionsChanged(change); },
  });
  registerAppIpc({
    ipcMain,
    app: { isPackaged: false, getPath: () => os.tmpdir() },
    BrowserWindow: { fromWebContents: () => null },
    dialog: {},
    clipboard: { writeText() {}, readText: () => "", write() {} },
    nativeImage: {},
    Menu: {},
    fs,
    Notification: { isSupported: () => false },
    platform: process.platform,
    getWindow: () => null,
    getStartupRecoveryResult: () => null,
    loadConfig: () => ({}),
    configStore: fakeConfigStore,
    resolvePiCli: () => "",
    getProjects: () => projects,
    getProjectState: () => ({ projects, pinnedProjects: [] }),
    appearanceStore: { getState: () => ({}) },
    modelsStore: { read: () => ({ providers: {} }) },
    emptyProjectCwd: os.tmpdir(),
    resolveStartupCwd: () => os.tmpdir(),
    channelManager: { getCurrentCwd: () => os.tmpdir() },
    onProjectsChanged: () => { mutations.push({ project: true }); manager.notifySessionsChanged(); },
  });

  // Unpin s1, archive s2, add a project -> navCache invalidated & delta pushed automatically!
  socket.sent.length = 0;
  await handlers.get("sessions:setPinned")({}, "s1.jsonl", false);
  await handlers.get("sessions:setArchived")({}, "s2.jsonl", true);
  await handlers.get("projects:add")({}, "D:/repo-2");
  await new Promise((r) => setTimeout(r, 320));

  const deltaMsg = (await decodeSent(socket, key)).find((m) => m.payload.type === "session_index_delta");
  assert.ok(deltaMsg, "expected session_index_delta after desktop mutations");
  assert.deepEqual(deltaMsg.payload.removed, ["s2.jsonl"]);
  assert.deepEqual(deltaMsg.payload.projects, ["D:/repo", "D:/repo-2"]);
  assert.equal(deltaMsg.payload.upserts.find((s) => s.file === "s1.jsonl").pinned, false);
  assert.equal(mutations.length, 3);

  // Preview helper strips <think> and <dcp-id> tags.
  assert.equal(preview("<think>secret</think><dcp-id>x</dcp-id>实际摘要"), "实际摘要");
  manager.stopPairing();
});

test("Fix 4: deviceSyncedTick updates on subscribe/switchWatch/forwardChannelEvent to prevent spurious full snapshots on reconnect", async () => {
  FakeSocket.instances.length = 0;
  const sessions = [
    { file: "a.jsonl", cwd: "D:/repo", name: "A", backend: "antigravity-acp", mtime: 20 },
    { file: "b.jsonl", cwd: "D:/repo", name: "B", backend: "antigravity-acp", mtime: 10 },
  ];
  const manager = new RemoteControlManager({
    configStore: store(),
    sendToRenderer: () => {},
    getNavigation: async () => ({ projects: ["D:/repo"], sessions }),
    listedSession: async (file) => sessions.find((s) => s.file === file) || null,
    channelStates: () => sessions.map((s) => ({ file: s.file, cwd: s.cwd, backend: s.backend, busy: false, pendingUi: false, dead: false })),
    pendingUiByFile: () => new Map(),
    getSessionPendingUi: () => [],
    mountSession: async (file) => ({ cwd: "D:/repo", state: { sessionFile: file, backend: "antigravity-acp", isStreaming: false }, messages: [] }),
    WebSocket: FakeSocket,
    qrcode: { toDataURL: async () => "qr" },
  });
  manager.configure({ relayUrl: "ws://localhost:8080/remote-ws", webUrl: "http://localhost:8080/remote/" });
  const status = await manager.startPairing();
  const socket = FakeSocket.instances[0];
  socket.emit("open");
  const key = await importPairingKey(pairingFromUrl(status.pairUrl).secret);
  await manager.onMessage(JSON.stringify({ type: "presence", devices: [{ role: "desktop", deviceId: "desktop" }, { role: "mobile", deviceId: "ph-sync-0001" }] }));

  // Connect watching A.
  await sendPhone(manager, key, { type: "hello_device", protocol: 3, lightSettings: true, capabilities: V3_CAPS, subscribeFile: "a.jsonl" });

  // While phone watches A, unwatched session B gets an event (advancing unwatchedFileTick[B] = 1).
  manager.forwardChannelEvent({ sessionFile: "b.jsonl", cwd: "D:/repo", backend: "antigravity-acp", event: { type: "agent_settled" } });

  // Phone switches to B via switch_watch -> receives full snapshot of B and syncs tick for B!
  await sendPhone(manager, key, { type: "switch_watch", fromFile: "a.jsonl", toFile: "b.jsonl" });
  const seqAfterSwitch = manager.seq;

  // Phone reconnects to B with up-to-date epoch/lastSeq -> MUST NOT force a spurious full session_snapshot!
  socket.sent.length = 0;
  await sendPhone(manager, key, {
    type: "hello_device",
    protocol: 3,
    lightSettings: true,
    capabilities: V3_CAPS,
    subscribeFile: "b.jsonl",
    lastEpoch: manager.epoch,
    lastSeq: seqAfterSwitch,
  });
  const resumed = await decodeSent(socket, key);
  assert.equal(resumed.some((m) => m.payload.type === "session_snapshot"), false, "must not falsely resend full snapshot after switch_watch");
  manager.stopPairing();
});

test("Fix 5, 6 & 9: toolCallId, swarm/non-shell tool_execution_update, isLocalLookup on end, acp_phase/acp_plan_update, Codex/ACP session_meta_update, and tool-name/PascalCase parity", async () => {
  // Fix 5: toolCallId + non-shell tool_execution_update + isLocalLookup suppression on end.
  const swarmStart = mobileEvent({ type: "tool_execution_start", toolCallId: "tc-1", toolName: "swarm", args: { action: "add", name: "verifier" } }, "D:/repo");
  assert.equal(swarmStart.toolCallId, "tc-1");
  assert.equal(swarmStart.target, "add verifier");

  const swarmUpdate = mobileEvent({ type: "tool_execution_update", toolCallId: "tc-1", toolName: "swarm", status: "in_progress", args: { action: "status" } }, "D:/repo");
  assert.equal(swarmUpdate.type, "tool_execution_update");
  assert.equal(swarmUpdate.toolCallId, "tc-1");
  assert.equal(swarmUpdate.label, "蜂群调度");
  assert.equal(swarmUpdate.status, "in_progress");

  const swarmEnd = mobileEvent({ type: "tool_execution_end", toolCallId: "tc-1", toolName: "swarm", isError: false }, "D:/repo");
  assert.equal(swarmEnd.toolCallId, "tc-1");

  // isLocalLookup suppressed on start, update, AND end!
  assert.equal(mobileEvent({ type: "tool_execution_start", toolCallId: "tc-r", toolName: "read_file", args: { Path: "D:/repo/a.js" } }, "D:/repo"), null);
  assert.equal(mobileEvent({ type: "tool_execution_update", toolCallId: "tc-r", toolName: "read_file", args: { Path: "D:/repo/a.js" } }, "D:/repo"), null);
  assert.equal(mobileEvent({ type: "tool_execution_end", toolCallId: "tc-r", toolName: "read_file", args: { Path: "D:/repo/a.js" } }, "D:/repo"), null);

  // Fix 6: acp_phase -> turn_phase, acp_plan_update forwarded & coalesced.
  assert.equal(mobileTurnPhase({ type: "acp_phase", phase: "connecting" }, "D:/repo", 10).phase, "connecting");
  assert.equal(mobileTurnPhase({ type: "acp_phase", phase: "loading_session" }, "D:/repo", 11).phase, "loading_session");
  assert.equal(mobileTurnPhase({ type: "acp_phase", phase: "ready" }, "D:/repo", 12).phase, "ready");

  const planEvt1 = mobileEvent({ type: "acp_plan_update", entries: [{ content: "A", priority: "high", status: "pending" }] });
  const planEvt2 = mobileEvent({ type: "acp_plan_update", entries: [{ content: "A", priority: "high", status: "completed" }] });
  const batch = [];
  appendMobileEvent(batch, planEvt1);
  appendMobileEvent(batch, planEvt2);
  assert.equal(batch.length, 1);
  assert.equal(batch[0].entries[0].status, "completed");

  // Fix 9: MCP, run_command, manage_task, schedule, run_workflow, generate_image, database, ssh_*, PascalCase args.
  assert.equal(mobileTurnPhase({ type: "tool_execution_start", toolName: "run_command", args: { CommandLine: "npm test" } }, "D:/repo", 1).label, "运行测试与检查");
  assert.equal(mobileTurnPhase({ type: "tool_execution_start", toolName: "manage_task", args: {} }, "D:/repo", 1).label, "正在管理后台任务");
  assert.equal(mobileTurnPhase({ type: "tool_execution_start", toolName: "schedule", args: {} }, "D:/repo", 1).label, "正在管理定时任务");
  assert.equal(mobileTurnPhase({ type: "tool_execution_start", toolName: "run_workflow", args: {} }, "D:/repo", 1).label, "正在执行工作流");
  assert.equal(mobileTurnPhase({ type: "tool_execution_start", toolName: "generate_image", args: {} }, "D:/repo", 1).label, "正在生成图片");
  assert.equal(mobileTurnPhase({ type: "tool_execution_start", toolName: "mcp__pi-desktop__database", args: { source: "prod", action: "query", table: "users" } }, "D:/repo", 1).label, "正在查询数据库");
  assert.equal(mobileTurnPhase({ type: "tool_execution_start", toolName: "mcp__pi-desktop__ssh_exec", args: { connection: "web-1", command: "uptime" } }, "D:/repo", 1).label, "正在执行远程操作");
  assert.equal(mobileTurnPhase({ type: "tool_execution_start", toolName: "edit_file", args: { TargetFile: "D:/repo/src/index.js" } }, "D:/repo", 1).target, "src/index.js");
  assert.equal(mobileTurnPhase({ type: "tool_execution_start", toolName: "list_dir", args: { DirectoryPath: "D:/repo/src/main" } }, "D:/repo", 1).target, "src/main");
  assert.equal(mobileTurnPhase({ type: "tool_execution_start", toolName: "view_file", args: { AbsolutePath: "D:/repo/package.json" } }, "D:/repo", 1).target, "package.json");

  // Fix 6 (channel-runtime + remote-control): set_codex_permission & set_acp_config_option emit session_meta_update + forward permissionMode.
  const forwarded = [];
  const client = new EventEmitter();
  client.running = true;
  client.sendCommand = async (cmd) => {
    if (cmd.type === "set_codex_permission") return { success: true, data: { permissionMode: cmd.mode } };
    if (cmd.type === "set_acp_config_option") {
      return { success: true, data: { model: { provider: "antigravity-acp", id: "gemini-4-neon", name: "Neon" }, thinkingLevel: "high", acpMode: "auto" } };
    }
    return { success: true };
  };
  const channel = {
    client,
    backend: "codex",
    cwd: "D:/repo",
    sessionFile: "codex-perm.jsonl",
    dead: false,
    pendingUi: new Map(),
    bundleCache: { value: null, invalidate() {} },
  };
  const runtime = createChannelRuntime({
    pool: new Map([[channel.sessionFile, channel]]),
    state: { activeKey: channel.sessionFile, currentCwd: "D:/repo", maintenanceActive: false, navigationSeq: 0 },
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
    onChannelEvent: (evt) => forwarded.push(evt),
    now: () => 1000,
    runChannelOperation: (_ch, op) => op(),
    clearPendingUi() {},
    getReapPool: () => () => {},
    getEnsureSpare: () => () => {},
    getReleaseSpareIfRedundant: () => () => {},
  });

  const permRes = await runtime.sendChannelCommand(channel, { type: "set_codex_permission", mode: "workspace-write", __sessionFile: "codex-perm.jsonl" });
  assert.equal(permRes.success, true);
  assert.equal(forwarded.at(-1).event.type, "session_meta_update");
  assert.equal(forwarded.at(-1).event.permissionMode, "workspace-write");
  assert.equal(forwarded.at(-1).event.settings.permissionMode, "workspace-write");

  channel.backend = "antigravity-acp";
  const cfgRes = await runtime.sendChannelCommand(channel, { type: "set_acp_config_option", configId: "mode", value: "auto", __sessionFile: "codex-perm.jsonl" });
  assert.equal(cfgRes.success, true);
  assert.equal(forwarded.at(-1).event.type, "session_meta_update");
  assert.equal(forwarded.at(-1).event.acpMode, "auto");
  assert.equal(forwarded.at(-1).event.thinkingLevel, "high");
  assert.equal(forwarded.at(-1).event.model.id, "gemini-4-neon");
});

test("Fix 7: readSessionHeader reads ACP swarm_mode_change, fastPreview carries planMode+swarmMode, and streaming during mount falls back to full session_snapshot", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-sync-hdr-"));
  const acpFile = path.join(tmpDir, "acp-swarm.jsonl");
  try {
    fs.writeFileSync(acpFile, [
      JSON.stringify({ type: "session", id: "s1", cwd: "D:/repo", acp: { backend: "antigravity-acp", sessionId: "acp-1" } }),
      JSON.stringify({ type: "swarm_mode_change", enabled: true }),
      JSON.stringify({ type: "message", message: { role: "user", content: "hi" } }),
    ].join("\n") + "\n", "utf8");

    const hdr = await readSessionHeader(acpFile);
    assert.equal(hdr.backend, "antigravity-acp");
    assert.equal(hdr.swarmMode, true);
    assert.equal(hdr.lastSwarmMode, true);

    FakeSocket.instances.length = 0;
    const mountDeferred = Promise.withResolvers();
    const manager = new RemoteControlManager({
      configStore: store(),
      sendToRenderer: () => {},
      getNavigation: async () => ({ projects: ["D:/repo"], sessions: [{ file: acpFile, cwd: "D:/repo", name: "ACP", backend: "antigravity-acp", mtime: 1 }] }),
      listedSession: async (file) => (file === acpFile ? { file: acpFile, cwd: "D:/repo", name: "ACP", backend: "antigravity-acp", mtime: 1 } : null),
      channelStates: () => [],
      isSessionPooled: () => false,
      isPlanMode: (file) => file === acpFile,
      pendingUiByFile: () => new Map(),
      getSessionPendingUi: () => [],
      readInitialPage: async () => ({ messages: [], cursor: { position: 0, leafId: null }, hasMore: false, total: 0, remaining: 0 }),
      readSessionHeader,
      mountSession: () => mountDeferred.promise,
      WebSocket: FakeSocket,
      qrcode: { toDataURL: async () => "qr" },
    });
    manager.configure({ relayUrl: "ws://localhost:8080/remote-ws", webUrl: "http://localhost:8080/remote/" });
    const status = await manager.startPairing();
    const socket = FakeSocket.instances[0];
    socket.emit("open");
    const key = await importPairingKey(pairingFromUrl(status.pairUrl).secret);
    await manager.onMessage(JSON.stringify({ type: "presence", devices: [{ role: "desktop", deviceId: "desktop" }, { role: "mobile", deviceId: "ph-sync-0001" }] }));

    await sendPhone(manager, key, { type: "hello_device", protocol: 3, lightSettings: true, capabilities: V3_CAPS, subscribeFile: acpFile });
    const previewMsg = (await decodeSent(socket, key)).find((m) => m.payload.type === "session_snapshot");
    assert.equal(previewMsg.payload.preview, true);
    assert.equal(previewMsg.payload.bundle.state.planMode, true);
    assert.equal(previewMsg.payload.bundle.state.swarmMode, true);
    assert.equal(previewMsg.payload.bundle.state.isStreaming, false);

    // Streaming started while mounting -> falls back to full session_snapshot with isStreaming: true & liveTurn!
    socket.sent.length = 0;
    mountDeferred.resolve({
      cwd: "D:/repo",
      state: { sessionFile: acpFile, backend: "antigravity-acp", isStreaming: true, planMode: true, swarmMode: true },
      messages: [],
      liveTurn: { phase: "responding", assistantMessage: { role: "assistant", content: [{ type: "text", text: "刚启动的流式回答" }], timestamp: 50 }, activeTools: [] },
    });
    await new Promise((r) => setTimeout(r, 30));
    const afterMount = await decodeSent(socket, key);
    const fallbackSnap = afterMount.find((m) => m.payload.type === "session_snapshot");
    assert.ok(fallbackSnap, "expected full session_snapshot fallback when streaming started during mount");
    assert.equal(fallbackSnap.payload.preview, undefined);
    assert.equal(fallbackSnap.payload.bundle.state.isStreaming, true);
    assert.equal(fallbackSnap.payload.bundle.liveTurn.assistantMessage.content[0].text, "刚启动的流式回答");
    manager.stopPairing();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
