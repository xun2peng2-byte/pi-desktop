"use strict";

// Protocol v3 remote optimizations: v2 deflate crypto, 1-RTT hello_device, fastPreview,
// delta index + switch_watch, clientMsgId echo, turn_phase + gated streamThinking,
// ephemeral read_file outbox isolation, device write throttling, and ACP fast paths.
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const test = require("node:test");
const { RemoteControlManager, sessionCommand } = require("../src/main/remote-control");
const {
  createPairingSecret,
  decryptPayload,
  encryptPayload,
  importPairingKey,
} = require("../src/main/remote-crypto");
const { RemoteDeviceRegistry } = require("../src/main/remote-devices");
const { CommandDetails } = require("../src/main/remote-debug");
const { mobileEvent, mobileTurnPhase, remoteBundle, remoteSettings, appendMobileEvent } = require("../src/main/remote-view");
const { composerDefaults, createRemoteStart } = require("../src/main/remote-start");
const { createRemoteChannels } = require("../src/main/remote-channels");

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
  let writes = 0;
  return {
    config,
    get writes() { return writes; },
    read: () => structuredClone(config),
    update: (mutator) => { writes += 1; mutator(config); },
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

async function sendPhone(manager, key, payload, deviceId = "ph-v3-device01", options = null) {
  const envelope = await encryptPayload(key, { deviceId, ...payload }, undefined, options);
  await manager.onMessage(JSON.stringify({ type: "data", data: envelope }));
}

const V3_CAPS = {
  fastPreview: true,
  deltaIndex: true,
  turnPhase: true,
  lightEvents: true,
  resync: true,
  switchWatch: true,
  streamThinking: true,
  compress: "deflate",
};

test("remote-crypto v2 raw deflate round-trips, shrinks large JSON, and stays compatible with v1", async () => {
  const secret = createPairingSecret();
  const key = await importPairingKey(secret);

  // Small payload stays v1 even when compress is requested.
  const small = { type: "ping", seq: 1 };
  const smallEnv = await encryptPayload(key, small, undefined, { compress: true });
  assert.equal(smallEnv.v, 1);
  assert.equal((await decryptPayload(key, smallEnv)).payload.seq, 1);

  // Large compressible JSON upgrades to v2 with z=1 and shrinks dramatically.
  const large = {
    type: "session_snapshot",
    messages: Array.from({ length: 40 }, (_, i) => ({
      role: i % 2 ? "assistant" : "user",
      content: "Antigravity ACP streaming performance optimization test message ".repeat(10),
    })),
  };
  const v1 = await encryptPayload(key, large, undefined, { compress: false });
  const v2 = await encryptPayload(key, large, undefined, { compress: true });
  assert.equal(v1.v, 1);
  assert.equal(v2.v, 2);
  assert.equal(v2.z, 1);
  assert.ok(v2.data.length < v1.data.length * 0.25, `expected >75% compression, got ${v2.data.length} vs ${v1.data.length}`);
  assert.deepEqual((await decryptPayload(key, v2)).payload, large);

  // Tampering version between v1/v2 fails AAD verification.
  await assert.rejects(() => decryptPayload(key, { ...v2, v: 1 }));
  await assert.rejects(() => decryptPayload(key, { ...v2, z: 0 }), /压缩格式/);
});

test("RemoteDeviceRegistry throttles lastSeen disk writes while persisting metadata changes immediately", () => {
  let now = 10_000;
  const cfg = store();
  const registry = new RemoteDeviceRegistry({ configStore: cfg, now: () => now });
  registry.seen({ id: "ph-throttle01", name: "Pixel 9", platform: "Android 15" });
  assert.equal(cfg.writes, 1);

  // Rapid subsequent commands within 5 minutes do zero disk writes.
  for (let i = 0; i < 20; i += 1) {
    now += 1000;
    registry.seen({ id: "ph-throttle01" });
  }
  assert.equal(cfg.writes, 1);

  // Name change persists immediately.
  now += 1000;
  registry.seen({ id: "ph-throttle01", name: "Pixel 9 Pro" });
  assert.equal(cfg.writes, 2);

  // Crossing the 5-minute interval persists once.
  now += 5 * 60 * 1000 + 1;
  registry.seen({ id: "ph-throttle01" });
  assert.equal(cfg.writes, 3);
});

test("1-RTT hello_device delivers protocol v3 capabilities, enriched composer, session_index_unchanged, and fastPreview -> session_ready", async () => {
  FakeSocket.instances.length = 0;
  let now = 1000;
  let navCalls = 0;
  const mountDeferred = Promise.withResolvers();
  const cfg = store();
  const manager = new RemoteControlManager({
    configStore: cfg,
    now: () => now,
    navCacheTtlMs: 5000,
    sendToRenderer: () => {},
    getProjects: () => ["D:/repo"],
    composerDefaults: () => ({
      model: { provider: "antigravity-acp", id: "gemini-4-neon", name: "Gemini 4 Neon", reasoning: true, levels: ["low", "medium", "high"] },
      models: [{ provider: "antigravity-acp", id: "gemini-4-neon", name: "Gemini 4 Neon", reasoning: true, levels: ["low", "medium", "high"] }],
      effort: "high",
      levels: ["low", "medium", "high"],
      thinkingLevels: ["low", "medium", "high"],
      acpMode: "default",
      acpModes: [{ id: "default", name: "Default" }, { id: "auto", name: "Auto" }],
      kernels: { mode: "auto", google: { installed: true, connected: true, error: null } },
    }),
    prepareRemoteSession: async () => ({ file: "new.jsonl", cwd: "D:/repo", backend: "antigravity-acp", bundle: { cwd: "D:/repo", state: { sessionFile: "new.jsonl" }, messages: [] } }),
    getNavigation: async () => {
      navCalls += 1;
      return {
        projects: ["D:/repo"],
        sessions: [{ file: "ag-1.jsonl", cwd: "D:/repo", name: "反重力会话", backend: "antigravity-acp", mtime: 500 }],
      };
    },
    listedSession: async (file) => file === "ag-1.jsonl"
      ? { file: "ag-1.jsonl", cwd: "D:/repo", name: "反重力会话", backend: "antigravity-acp", mtime: 500 }
      : null,
    channelStates: () => [],
    isSessionPooled: () => false,
    pendingUiByFile: () => new Map(),
    getSessionPendingUi: () => [],
    readInitialPage: async () => ({
      messages: [{ role: "user", content: "你好", timestamp: 10 }, { role: "assistant", content: [{ type: "text", text: "你好，这是本地快速预览" }], timestamp: 20 }],
      cursor: { position: 0, leafId: null },
      hasMore: false,
      total: 2,
      remaining: 0,
    }),
    readSessionHeader: async () => ({ cwd: "D:/repo", backend: "antigravity-acp" }),
    mountSession: () => mountDeferred.promise,
    WebSocket: FakeSocket,
    qrcode: { toDataURL: async () => "data:image/png;base64,cG5n" },
  });

  manager.configure({ relayUrl: "ws://localhost:8080/remote-ws", webUrl: "http://localhost:8080/remote/" });
  const status = await manager.startPairing();
  const socket = FakeSocket.instances[0];
  socket.emit("open");
  const key = await importPairingKey(pairingFromUrl(status.pairUrl).secret);
  await manager.onMessage(JSON.stringify({ type: "presence", devices: [{ role: "desktop", deviceId: "desktop" }, { role: "mobile", deviceId: "ph-v3-device01" }] }));

  // Pipelined 1-RTT hello_device with wantIndex + subscribeFile.
  await sendPhone(manager, key, {
    type: "hello_device",
    protocol: 3,
    composer: true,
    lightSettings: true,
    capabilities: V3_CAPS,
    wantIndex: true,
    subscribeFile: "ag-1.jsonl",
  });

  const firstBatch = await decodeSent(socket, key);
  const ready = firstBatch.find((m) => m.payload.type === "device_ready");
  assert.equal(ready.payload.protocol, 3);
  assert.equal(ready.payload.epoch, manager.epoch);
  assert.equal(ready.payload.capabilities.fastPreview, true);
  assert.equal(ready.payload.capabilities.compress, "deflate");
  assert.equal(ready.payload.composer.acpMode, "default");
  assert.equal(ready.payload.composer.acpModes.length, 2);
  assert.equal(ready.payload.composer.kernels.google.connected, true);
  assert.equal(ready.envelope.v, 2); // v3 client advertising deflate compresses large device_ready (>1KB).
  assert.equal("seq" in ready.payload, false, "device_ready must stay ephemeral without advancing global seq");
  assert.equal(ready.payload.headSeq, 0);

  const indexMsg = firstBatch.find((m) => m.payload.type === "session_index");
  assert.ok(indexMsg);
  const rev = indexMsg.payload.index.revision;
  assert.equal(indexMsg.payload.index.sessions[0].file, "ag-1.jsonl");

  // Fast preview snapshot arrived BEFORE mountSession resolved!
  const preview = firstBatch.find((m) => m.payload.type === "session_snapshot");
  assert.ok(preview);
  assert.equal(preview.payload.preview, true);
  assert.equal(preview.payload.file, "ag-1.jsonl");
  assert.equal(preview.payload.bundle.messages.length, 2);
  assert.equal("remoteSelector" in preview.payload.bundle.messages[0], false); // lightEvents omits remoteSelector.

  // Now resolve background mount -> emits session_ready without clearing transcript.
  socket.sent.length = 0;
  mountDeferred.resolve({
    cwd: "D:/repo",
    state: {
      sessionFile: "ag-1.jsonl",
      backend: "antigravity-acp",
      model: { provider: "antigravity-acp", id: "gemini-4-neon", name: "Gemini 4 Neon", reasoning: true },
      thinkingLevel: "high",
      acpMode: "auto",
      acpModes: [{ id: "default", name: "Default" }, { id: "auto", name: "Auto" }],
    },
    thinkingLevels: ["low", "medium", "high"],
    models: [{ provider: "antigravity-acp", id: "gemini-4-neon", name: "Gemini 4 Neon", reasoning: true }],
    providerNames: { "antigravity-acp": "Google Antigravity" },
    messages: [],
  });
  await new Promise((resolve) => setTimeout(resolve, 25));
  const afterMount = await decodeSent(socket, key);
  const sessionReady = afterMount.find((m) => m.payload.type === "session_ready");
  assert.ok(sessionReady);
  assert.equal(sessionReady.payload.file, "ag-1.jsonl");
  assert.equal(sessionReady.payload.settings.acpMode, "auto");
  assert.equal(sessionReady.payload.capabilities.forkSupported, false);

  // Reconnect with matching indexRevision + lastEpoch + lastSeq gets session_index_unchanged & zero full snapshot!
  socket.sent.length = 0;
  const lastSeq = manager.seq;
  await sendPhone(manager, key, {
    type: "hello_device",
    protocol: 3,
    composer: true,
    lightSettings: true,
    capabilities: V3_CAPS,
    wantIndex: true,
    indexRevision: rev,
    subscribeFile: "ag-1.jsonl",
    lastEpoch: manager.epoch,
    lastSeq,
  });
  const resumed = await decodeSent(socket, key);
  assert.equal(resumed.filter((m) => m.payload.type === "device_ready").length, 1, "must not replay duplicate device_ready");
  const unchanged = resumed.find((m) => m.payload.type === "session_index_unchanged" && m.payload.revision === rev);
  assert.ok(unchanged);
  assert.equal(unchanged.payload.ephemeral, true);
  assert.equal("seq" in unchanged.payload, false, "session_index_unchanged must not advance global seq");
  assert.equal(resumed.some((m) => m.payload.type === "session_snapshot"), false);
  // Navigation cache avoided redundant getNavigation() disk walk within 5s TTL.
  assert.equal(navCalls, 1);

  // Reconnect with stale epoch and matching indexRevision=1 MUST send full session_index, NOT session_index_unchanged!
  socket.sent.length = 0;
  await sendPhone(manager, key, {
    type: "hello_device",
    protocol: 3,
    composer: true,
    lightSettings: true,
    capabilities: V3_CAPS,
    wantIndex: true,
    indexRevision: rev,
    lastEpoch: "stale-prior-epoch",
    lastSeq: 99,
  });
  const afterRestart = await decodeSent(socket, key);
  assert.equal(afterRestart.some((m) => m.payload.type === "session_index_unchanged"), false);
  assert.ok(afterRestart.some((m) => m.payload.type === "session_index"));
  manager.stopPairing();
});

test("delta index, atomic switch_watch, session_meta_update, clientMsgId echo, and ephemeral read_file outbox isolation", async () => {
  FakeSocket.instances.length = 0;
  const sentCommands = [];
  const sessions = [
    { file: "a.jsonl", cwd: "D:/repo", name: "会话 A", backend: "antigravity-acp", mtime: 20 },
    { file: "b.jsonl", cwd: "D:/repo", name: "会话 B", backend: "antigravity-acp", mtime: 10 },
  ];
  const manager = new RemoteControlManager({
    configStore: store(),
    sendToRenderer: () => {},
    getNavigation: async () => ({ projects: ["D:/repo"], sessions }),
    listedSession: async (file) => sessions.find((s) => s.file === file) || null,
    channelStates: () => sessions.map((s) => ({ file: s.file, cwd: s.cwd, backend: s.backend, busy: false, pendingUi: false, dead: false })),
    pendingUiByFile: () => new Map(),
    getSessionPendingUi: () => [],
    mountSession: async (file) => ({
      cwd: "D:/repo",
      state: { sessionFile: file, backend: "antigravity-acp", isStreaming: false },
      messages: [],
    }),
    sendCommand: async (cmd) => {
      sentCommands.push(cmd);
      return { success: true, data: { disposition: cmd.type === "steer" ? "interrupt-and-resume" : undefined } };
    },
    readProjectFile: async () => ({ kind: "text", text: "huge-file-".repeat(500), size: 5000, mtimeMs: 1 }),
    WebSocket: FakeSocket,
    qrcode: { toDataURL: async () => "qr" },
  });

  manager.configure({ relayUrl: "ws://localhost:8080/remote-ws", webUrl: "http://localhost:8080/remote/" });
  const status = await manager.startPairing();
  const socket = FakeSocket.instances[0];
  socket.emit("open");
  const key = await importPairingKey(pairingFromUrl(status.pairUrl).secret);
  await manager.onMessage(JSON.stringify({ type: "presence", devices: [{ role: "desktop", deviceId: "desktop" }, { role: "mobile", deviceId: "ph-v3-device01" }] }));

  await sendPhone(manager, key, {
    type: "hello_device",
    protocol: 3,
    lightSettings: true,
    capabilities: V3_CAPS,
    wantIndex: true,
    subscribeFile: "a.jsonl",
  });

  // Atomic switch_watch from a.jsonl -> b.jsonl triggers delta index (not full session_index).
  socket.sent.length = 0;
  await sendPhone(manager, key, { type: "switch_watch", fromFile: "a.jsonl", toFile: "b.jsonl" });
  await new Promise((resolve) => setTimeout(resolve, 280));
  const switched = await decodeSent(socket, key);
  assert.equal(manager.isWatched("a.jsonl"), false);
  assert.equal(manager.isWatched("b.jsonl"), true);
  const delta = switched.find((m) => m.payload.type === "session_index_delta");
  assert.ok(delta, "expected session_index_delta on deltaIndex client");
  assert.equal(switched.some((m) => m.payload.type === "session_index"), false);
  assert.deepEqual(delta.payload.upserts.map((s) => s.file).sort(), ["a.jsonl", "b.jsonl"]);

  // clientMsgId echo + disposition on steer.
  socket.sent.length = 0;
  const parsedSteer = sessionCommand({ type: "steer", message: "补充要求", clientMsgId: "cid-42" });
  assert.equal(parsedSteer.clientMsgId, "cid-42");
  await sendPhone(manager, key, {
    type: "command",
    file: "b.jsonl",
    localId: "loc-42",
    command: { type: "steer", message: "补充要求", clientMsgId: "cid-42" },
  });
  const steerRes = (await decodeSent(socket, key)).find((m) => m.payload.type === "command_result" && m.payload.localId === "loc-42");
  assert.equal(steerRes.payload.response.success, true);
  assert.equal(steerRes.payload.response.data.clientMsgId, "cid-42");
  assert.equal(steerRes.payload.response.data.disposition, "interrupt-and-resume");
  assert.equal(sentCommands.at(-1).__clientMessageId, "cid-42");

  // session_meta_update forwards title & partial settings without clobbering model/planMode/fullAccess/fastMode!
  socket.sent.length = 0;
  manager.forwardChannelEvent({
    sessionFile: "b.jsonl",
    cwd: "D:/repo",
    backend: "antigravity-acp",
    event: { type: "session_meta_update", title: "自动生成标题", acpMode: "plan" },
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  const metaMsg = (await decodeSent(socket, key)).find((m) => m.payload.type === "session_meta_update");
  assert.equal(metaMsg.payload.title, "自动生成标题");
  assert.equal(metaMsg.payload.settings.acpMode, "plan");
  assert.equal("model" in metaMsg.payload.settings, false);
  assert.equal("planMode" in metaMsg.payload.settings, false);
  assert.equal("fullAccess" in metaMsg.payload.settings, false);
  assert.equal("fastMode" in metaMsg.payload.settings, false);
  assert.equal("swarmMode" in metaMsg.payload.settings, false);

  // Ephemeral read_file NEVER pollutes outbox, uses toDeviceId unicast, and compresses with v2!
  const outboxBefore = manager.outbox.length;
  socket.sent.length = 0;
  await sendPhone(manager, key, {
    type: "command",
    localId: "read-1",
    command: { type: "read_file", file: "b.jsonl", path: "README.md" },
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(manager.outbox.length, outboxBefore);
  const readMsg = (await decodeSent(socket, key)).find((m) => m.payload.type === "command_result" && m.payload.localId === "read-1");
  assert.equal(readMsg.payload.ephemeral, true);
  assert.equal(readMsg.toDeviceId, "ph-v3-device01");
  assert.equal(readMsg.envelope.v, 2);
  manager.stopPairing();
});

test("turn_phase is privacy-safe, streamThinking is strictly gated & capped, and lightEvents emits deltaComplete", async () => {
  // Default privacy invariant: mobileEvent & remoteBundle keep excluding thinking text!
  assert.equal(mobileEvent({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "PRIVATE" } }), null);
  const phase = mobileTurnPhase({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "PRIVATE" } }, "D:/repo", 100);
  assert.equal(phase.type, "turn_phase");
  assert.equal(phase.phase, "thinking");
  assert.equal(JSON.stringify(phase).includes("PRIVATE"), false);
  const toolPhase = mobileTurnPhase({ type: "tool_execution_start", toolName: "read_file", args: { Path: "D:/repo/src/app.js" } }, "D:/repo", 101);
  assert.equal(toolPhase.phase, "tool");
  assert.equal(toolPhase.target, "src/app.js");

  // Coalescing user message_start + message_end drops duplicate echo while keeping message_start.
  const list = [];
  appendMobileEvent(list, { type: "message_start", message: { role: "user", content: "hi", timestamp: 99, clientMsgId: "c1" } });
  appendMobileEvent(list, { type: "message_end", message: { role: "user", content: "hi", timestamp: 99, clientMsgId: "c1" } });
  assert.equal(list.length, 1);
  assert.equal(list[0].type, "message_start");

  // Mixed watchers: phone-v3 has streamThinking, phone-legacy does NOT -> thinking goes unicast ONLY to phone-v3!
  FakeSocket.instances.length = 0;
  const manager = new RemoteControlManager({
    configStore: store(),
    sendToRenderer: () => {},
    getNavigation: async () => ({ projects: ["D:/repo"], sessions: [{ file: "s.jsonl", cwd: "D:/repo", backend: "antigravity-acp" }] }),
    channelStates: () => [{ file: "s.jsonl", cwd: "D:/repo", backend: "antigravity-acp", busy: false, pendingUi: false, dead: false }],
    pendingUiByFile: () => new Map(),
    getSessionPendingUi: () => [],
    mountSession: async () => ({ cwd: "D:/repo", state: { sessionFile: "s.jsonl", backend: "antigravity-acp" }, messages: [] }),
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
      { role: "mobile", deviceId: "ph-v3-device01" },
      { role: "mobile", deviceId: "ph-legacy00001" },
    ],
  }));
  await sendPhone(manager, key, { type: "hello_device", protocol: 3, lightSettings: true, capabilities: V3_CAPS }, "ph-v3-device01");
  await sendPhone(manager, key, { type: "hello_device" }, "ph-legacy00001");
  await sendPhone(manager, key, { type: "subscribe", file: "s.jsonl" }, "ph-v3-device01");
  await sendPhone(manager, key, { type: "subscribe", file: "s.jsonl" }, "ph-legacy00001");
  socket.sent.length = 0;

  const seqBeforeThinking = manager.seq;
  const outboxBeforeThinking = manager.outbox.length;
  manager.forwardChannelEvent({ sessionFile: "s.jsonl", cwd: "D:/repo", backend: "antigravity-acp", event: { type: "agent_start" } });
  manager.forwardChannelEvent({ sessionFile: "s.jsonl", cwd: "D:/repo", backend: "antigravity-acp", event: { type: "message_update", assistantMessageEvent: { type: "thinking_start", contentIndex: 0 } } });
  manager.forwardChannelEvent({ sessionFile: "s.jsonl", cwd: "D:/repo", backend: "antigravity-acp", event: { type: "message_update", assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "step-1 " } } });
  manager.forwardChannelEvent({ sessionFile: "s.jsonl", cwd: "D:/repo", backend: "antigravity-acp", event: { type: "message_update", assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "step-2" } } });
  manager.forwardChannelEvent({ sessionFile: "s.jsonl", cwd: "D:/repo", backend: "antigravity-acp", event: { type: "agent_settled", aborted: true } });
  await new Promise((resolve) => setTimeout(resolve, 60));

  const decoded = await decodeSent(socket, key);
  const broadcastEvents = decoded.filter((m) => m.payload.type === "events" && !m.toDeviceId);
  const unicastThinking = decoded.filter((m) => m.payload.type === "events" && m.toDeviceId === "ph-v3-device01");
  // Broadcast frames & shared outbox NEVER contain raw thinking text!
  assert.equal(JSON.stringify(broadcastEvents).includes("step-1"), false);
  assert.equal(JSON.stringify(manager.outbox).includes("step-1"), false);
  assert.ok(broadcastEvents.some((m) => m.payload.events.some((e) => e.type === "turn_phase" && e.phase === "thinking")));
  assert.ok(broadcastEvents.some((m) => m.payload.events.some((e) => e.type === "agent_settled" && e.aborted === true)));
  // Unicast thinking is ephemeral (no global seq) and strictly arrives BEFORE agent_settled!
  assert.equal(unicastThinking.length, 1);
  assert.equal(unicastThinking[0].payload.ephemeral, true);
  assert.equal("seq" in unicastThinking[0].payload, false);
  const thinkingIdx = decoded.indexOf(unicastThinking[0]);
  const settledIdx = decoded.findIndex((m) => m.payload.type === "events" && m.payload.events.some((e) => e.type === "agent_settled"));
  assert.ok(thinkingIdx < settledIdx, `expected thinking (${thinkingIdx}) before agent_settled (${settledIdx})`);
  const thinkingDelta = unicastThinking[0].payload.events.find((e) => e.assistantMessageEvent?.type === "thinking_delta");
  assert.equal(thinkingDelta.assistantMessageEvent.delta, "step-1 step-2");

  // Replaying outbox to legacy phone NEVER leaks thinking and has contiguous global seqs!
  socket.sent.length = 0;
  const replayed = await manager.tryReplay(seqBeforeThinking, { deviceId: "ph-legacy00001" });
  assert.equal(replayed, true);
  assert.ok(manager.outbox.length > outboxBeforeThinking);
  const legacyReplay = await decodeSent(socket, key);
  assert.equal(JSON.stringify(legacyReplay).includes("step-1"), false);

  // Drop legacy device -> lightEvents emits deltaComplete: true on clean message_end,
  // but preserves full content + errorMessage on mid-stream error!
  manager.dropDevice("ph-legacy00001");
  socket.sent.length = 0;
  manager.forwardChannelEvent({ sessionFile: "s.jsonl", cwd: "D:/repo", backend: "antigravity-acp", event: { type: "agent_start" } });
  manager.forwardChannelEvent({ sessionFile: "s.jsonl", cwd: "D:/repo", backend: "antigravity-acp", event: { type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "已流式发送的长回复" } } });
  manager.forwardChannelEvent({ sessionFile: "s.jsonl", cwd: "D:/repo", backend: "antigravity-acp", event: { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "已流式发送的长回复" }], stopReason: "stop", timestamp: 123 } } });
  await new Promise((resolve) => setTimeout(resolve, 60));
  const lightDecoded = await decodeSent(socket, key);
  const msgEnd = lightDecoded.flatMap((m) => m.payload.type === "events" ? m.payload.events : []).find((e) => e.type === "message_end");
  assert.equal(msgEnd.deltaComplete, true);
  assert.equal(msgEnd.message.content, "");
  assert.equal(msgEnd.message.stopReason, "stop");

  // Error mid-stream keeps content and does NOT set deltaComplete!
  socket.sent.length = 0;
  manager.forwardChannelEvent({ sessionFile: "s.jsonl", cwd: "D:/repo", backend: "antigravity-acp", event: { type: "agent_start" } });
  manager.forwardChannelEvent({ sessionFile: "s.jsonl", cwd: "D:/repo", backend: "antigravity-acp", event: { type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "部分内容" } } });
  manager.forwardChannelEvent({ sessionFile: "s.jsonl", cwd: "D:/repo", backend: "antigravity-acp", event: { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "部分内容" }], stopReason: "error", errorMessage: "rate limited", timestamp: 124 } } });
  await new Promise((resolve) => setTimeout(resolve, 60));
  const errDecoded = await decodeSent(socket, key);
  const errEnd = errDecoded.flatMap((m) => m.payload.type === "events" ? m.payload.events : []).find((e) => e.type === "message_end");
  assert.equal(errEnd.deltaComplete, undefined);
  assert.equal(errEnd.message.content[0].text, "部分内容");
  assert.equal(errEnd.message.errorMessage, "rate limited");
  manager.stopPairing();
});

test("CommandDetails backfills late-arriving ACP command and label on tool_execution_update", () => {
  const details = new CommandDetails(() => 1000);
  const started = details.record("s.jsonl", { type: "tool_execution_start", toolCallId: "t1", toolName: "bash", args: {} });
  assert.equal(started.label, "终端命令");
  assert.equal(details.read("s.jsonl", [started.ref]).entries[0].command, "");

  const updated = details.record("s.jsonl", {
    type: "tool_execution_update",
    toolCallId: "t1",
    toolName: "bash",
    args: { command: "npm test" },
    partialResult: { content: [{ type: "text", text: "running..." }] },
  });
  assert.equal(updated.label, "运行测试与检查");
  const entry = details.read("s.jsonl", [started.ref]).entries[0];
  assert.equal(entry.command, "npm test");
  assert.equal(entry.output, "running...");
});

test("remote-start reuses spare channels, enriches Antigravity composerDefaults, and skips throwaway prepare; remote-channels resolves acpState without full channelBundle", async () => {
  const model = { provider: "antigravity-acp", id: "gemini-4-neon", name: "Gemini 4 Neon", reasoning: true, levels: ["low", "high"] };
  let prepared = 0;
  const kernels = {
    resolve: () => ({ provider: "antigravity-acp", modelId: "gemini-4-neon" }),
    codex: () => ({ connected: false, models: [] }),
    googleModels: () => [model],
    describe: () => ({ mode: "auto", codex: { connected: false }, google: { installed: true, connected: true } }),
    prepare: async () => { prepared += 1; },
  };
  const defaults = composerDefaults({
    kernels,
    listPiModels: () => [],
    getLastSelectedThinkingLevel: () => "high",
    acpCache: { modes: [{ id: "default", name: "Default" }, { id: "auto", name: "Auto" }], thinkingLevels: ["low", "high"], acpMode: "default" },
  });
  assert.equal(defaults.acpMode, "default");
  assert.equal(defaults.acpModes.length, 2);
  assert.deepEqual(defaults.thinkingLevels, ["low", "high"]);
  assert.equal(defaults.kernels.google.connected, true);
  assert.deepEqual(remoteBundle({ models: [model], messages: [] }).models[0].levels, ["low", "high"]);

  let prepareServerCalled = 0;
  const neverResolves = new Promise(() => {});
  const spare = {
    sessionFile: "spare.jsonl",
    cwd: "D:/repo",
    backend: "antigravity-acp",
    spare: true,
    freshEmpty: true,
    dead: false,
    proxyStale: false,
    pendingUi: new Map(),
    client: {
      running: true,
      prepareServer: () => {
        prepareServerCalled += 1;
        return neverResolves;
      },
    },
    initialStateResponse: { success: true, data: { sessionFile: "spare.jsonl" } },
  };
  const pool = new Map([["spare.jsonl", spare]]);
  let spawned = 0;
  let remoteFlag = false;
  const prepareRemoteSession = createRemoteStart({
    pool,
    state: { activeKey: null, maintenanceActive: false },
    kernels,
    getPreferredBackend: () => "antigravity-acp",
    getLastSelectedThinkingLevel: () => "high",
    spawnChannel: async () => { spawned += 1; return null; },
    disposeChannel: () => {},
    channelBundle: async (ch, opts) => { remoteFlag = opts?.remote === true; return { cwd: ch.cwd, state: { sessionFile: ch.sessionFile }, messages: [] }; },
    isChannelBusy: () => false,
    now: () => 1000,
  });
  const res = await prepareRemoteSession("ph-1", "D:/repo", false);
  assert.equal(res.file, "spare.jsonl");
  assert.equal(spawned, 0);
  assert.equal(prepared, 0);
  assert.equal(remoteFlag, true);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(prepareServerCalled, 1, "prepareServer warms in background without blocking prepare_session");

  // remote-channels resolves set_acp_mode directly from acpState without calling mountSessionHeadless!
  let mounted = 0;
  const acpChannel = {
    sessionFile: "ag.jsonl",
    cwd: "D:/repo",
    backend: "antigravity-acp",
    dead: false,
    pendingUi: new Map(),
    bundleCache: { value: null, revision: 1, invalidate() { this.revision += 1; this.value = null; } },
    client: {
      running: true,
      acpState: {
        currentModel: model,
        currentThinking: "high",
        currentMode: "default",
        modes: [{ id: "default", name: "Default" }, { id: "plan", name: "Plan" }],
        thinkingLevels: ["low", "high"],
        models: [model],
      },
      sendCommand: async (cmd) => ({ success: true, data: { mode: cmd.mode } }),
    },
  };
  const channels = createRemoteChannels({
    pool: new Map([["ag.jsonl", acpChannel]]),
    state: { activeKey: null, maintenanceActive: false },
    kernels,
    isChannelBusy: () => false,
    spawnChannel: async () => { throw new Error("should not spawn"); },
    disposeChannel: () => {},
    getPreferredBackend: () => "antigravity-acp",
    isFullAccess: () => false,
    mountSessionHeadless: async () => { mounted += 1; throw new Error("should not mount"); },
    runChannelOperation: (_ch, fn) => fn(),
    syncSessionSettings: async () => ({
      ok: true,
      stateResponse: { success: true, data: { sessionFile: "ag.jsonl", backend: "antigravity-acp", acpMode: "plan", acpModes: acpChannel.client.acpState.modes, model } },
    }),
    channelBundle: async () => { throw new Error("should not rebuild full bundle"); },
    sendToRenderer: () => {},
    now: () => 2000,
  });
  const updated = await channels.changeRemoteSetting("ag.jsonl", { type: "set_acp_mode", mode: "plan" });
  assert.equal(updated.success, true);
  assert.equal(updated.data.settings.acpMode, "plan");
  assert.equal(mounted, 0);
});

test("powerMonitor resume immediately probes open relay sockets and resets reconnect backoff", async () => {
  FakeSocket.instances.length = 0;
  const power = Object.assign(new EventEmitter(), {
    isOnBatteryPower: () => false,
    getSystemIdleState: () => "active",
  });
  const manager = new RemoteControlManager({
    configStore: store(),
    powerMonitor: power,
    sendToRenderer: () => {},
    WebSocket: FakeSocket,
    qrcode: { toDataURL: async () => "qr" },
  });
  manager.configure({ relayUrl: "ws://localhost:8080/remote-ws", webUrl: "http://localhost:8080/remote/" });
  await manager.startPairing();
  const socket = FakeSocket.instances[0];
  socket.emit("open");
  socket.sent.length = 0;
  manager.reconnectAttempt = 4;

  power.emit("resume");
  assert.equal(manager.reconnectAttempt, 0);
  assert.deepEqual(socket.sent.map((raw) => JSON.parse(raw)), [{ type: "ping" }]);
  assert.equal(manager.socketMeta.get("ws://localhost:8080/remote-ws").alive, false);
  manager.shutdown();
});

test("missing remote session flags sessionMissing on snapshot and command_result, and unwatched changes force fresh snapshot after grace window", async () => {
  FakeSocket.instances.length = 0;
  let listed = true;
  let now = 10_000;
  const manager = new RemoteControlManager({
    configStore: store(),
    now: () => now,
    sendToRenderer: () => {},
    getProjects: () => ["D:/repo"],
    getNavigation: async () => ({
      projects: ["D:/repo"],
      sessions: listed ? [{ file: "s1.jsonl", cwd: "D:/repo", name: "会话 1", backend: "antigravity-acp", mtime: 100 }] : [],
    }),
    listedSession: async (file) => (listed && file === "s1.jsonl"
      ? { file: "s1.jsonl", cwd: "D:/repo", name: "会话 1", backend: "antigravity-acp", mtime: 100 }
      : null),
    channelStates: () => [],
    pendingUiByFile: () => new Map(),
    getSessionPendingUi: () => [],
    mountSession: async (file) => ({
      cwd: "D:/repo",
      state: { sessionFile: file, backend: "antigravity-acp", isStreaming: false },
      messages: [{ role: "assistant", content: [{ type: "text", text: "后台已完成回复" }], timestamp: 200 }],
    }),
    WebSocket: FakeSocket,
    qrcode: { toDataURL: async () => "qr" },
  });

  manager.configure({ relayUrl: "ws://localhost:8080/remote-ws", webUrl: "http://localhost:8080/remote/" });
  const status = await manager.startPairing();
  const socket = FakeSocket.instances[0];
  socket.emit("open");
  const key = await importPairingKey(pairingFromUrl(status.pairUrl).secret);
  await manager.onMessage(JSON.stringify({ type: "presence", devices: [{ role: "desktop", deviceId: "desktop" }, { role: "mobile", deviceId: "ph-v3-device01" }] }));

  // Initial subscribe succeeds.
  await sendPhone(manager, key, {
    type: "hello_device",
    protocol: 3,
    lightSettings: true,
    capabilities: V3_CAPS,
    wantIndex: true,
    subscribeFile: "s1.jsonl",
  });
  const seqAfterFirst = manager.seq;

  // Phone suspends (disconnects from relay) -> desktop drops mobileCount to 0 and starts 90s grace window.
  await manager.onMessage(JSON.stringify({ type: "presence", devices: [{ role: "desktop", deviceId: "desktop" }] }));
  assert.equal(manager.mobileCount, 0);

  // Advance clock past the 90s grace window so s1.jsonl is genuinely unwatched.
  now += 95_000;

  // While phone is suspended past grace window, s1.jsonl finishes a turn on desktop (events aren't pushed to outbox).
  manager.forwardChannelEvent({
    sessionFile: "s1.jsonl",
    cwd: "D:/repo",
    backend: "antigravity-acp",
    event: { type: "agent_settled" },
  });

  // Phone reconnects with matching epoch & seq -> MUST receive a fresh session_snapshot instead of empty tryReplay!
  await manager.onMessage(JSON.stringify({ type: "presence", devices: [{ role: "desktop", deviceId: "desktop" }, { role: "mobile", deviceId: "ph-v3-device01" }] }));
  socket.sent.length = 0;
  await sendPhone(manager, key, {
    type: "hello_device",
    protocol: 3,
    lightSettings: true,
    capabilities: V3_CAPS,
    wantIndex: true,
    subscribeFile: "s1.jsonl",
    lastEpoch: manager.epoch,
    lastSeq: seqAfterFirst,
  });
  const resumedMsgs = await decodeSent(socket, key);
  const refreshedSnap = resumedMsgs.find((m) => m.payload.type === "session_snapshot" && m.payload.file === "s1.jsonl");
  assert.ok(refreshedSnap, "expected fresh session_snapshot after unwatched session updates");
  assert.equal(refreshedSnap.payload.bundle.messages.length, 1);

  // Now simulate evicted/missing empty draft: subscribe and command_result both report sessionMissing: true.
  listed = false;
  socket.sent.length = 0;
  await sendPhone(manager, key, {
    type: "hello_device",
    protocol: 3,
    lightSettings: true,
    capabilities: V3_CAPS,
    wantIndex: true,
    subscribeFile: "evicted-empty.jsonl",
    lastEpoch: manager.epoch,
    lastSeq: manager.seq,
  });
  const missingSnap = (await decodeSent(socket, key)).find((m) => m.payload.type === "session_snapshot" && m.payload.file === "evicted-empty.jsonl");
  assert.ok(missingSnap);
  assert.equal(missingSnap.payload.bundle, null);
  assert.equal(missingSnap.payload.sessionMissing, true);
  assert.match(missingSnap.payload.error, /不在桌面会话列表中/);

  socket.sent.length = 0;
  await sendPhone(manager, key, {
    type: "command",
    file: "evicted-empty.jsonl",
    localId: "loc-missing",
    command: { type: "prompt", message: "hello" },
  });
  const missingCmd = (await decodeSent(socket, key)).find((m) => m.payload.type === "command_result" && m.payload.localId === "loc-missing");
  assert.ok(missingCmd);
  assert.equal(missingCmd.payload.response.success, false);
  assert.equal(missingCmd.payload.response.sessionMissing, true);
  manager.stopPairing();
});

test("per-device model, kernel, and thinking preferences persist across set_model, hello_device, and prepare_session without clobbering desktop defaults", async () => {
  FakeSocket.instances.length = 0;
  const cfg = store();
  const models = [
    { provider: "antigravity-acp", id: "gemini-4-carbon", name: "Gemini 4 Carbon", reasoning: true, levels: ["low", "medium", "high"] },
    { provider: "antigravity-acp", id: "gemini-4-neon", name: "Gemini 4 Neon", reasoning: true, levels: ["low", "medium", "high", "xhigh"] },
    { provider: "codex-app-server", id: "gpt-5.4", name: "GPT-5.4", reasoning: true, levels: ["low", "medium", "high"] },
  ];
  const preparedCalls = [];
  const manager = new RemoteControlManager({
    configStore: cfg,
    sendToRenderer: () => {},
    getProjects: () => ["D:/repo"],
    composerDefaults: (preferred) => {
      const m = preferred?.model
        ? models.find((item) => item.provider === preferred.model.provider && item.id === preferred.model.modelId)
        : models[0];
      return {
        model: m || models[0],
        models,
        effort: preferred?.thinkingLevel || "medium",
        levels: (m || models[0]).levels,
        thinkingLevels: (m || models[0]).levels,
      };
    },
    prepareRemoteSession: async (deviceId, cwd, interactive, preferred) => {
      preparedCalls.push({ deviceId, cwd, interactive, preferred });
      const chosen = preferred?.model
        ? models.find((item) => item.provider === preferred.model.provider && item.id === preferred.model.modelId)
        : models[0];
      return {
        file: "draft-1.jsonl",
        cwd,
        backend: chosen.provider === "codex-app-server" ? "codex" : chosen.provider,
        bundle: {
          cwd,
          state: {
            sessionFile: "draft-1.jsonl",
            backend: chosen.provider === "codex-app-server" ? "codex" : chosen.provider,
            model: chosen,
            thinkingLevel: preferred?.thinkingLevel || "medium",
          },
          models,
          thinkingLevels: chosen.levels,
          messages: [],
        },
      };
    },
    changeRemoteSetting: async (file, cmd) => {
      if (cmd.type === "set_model") {
        const chosen = models.find((item) => item.provider === cmd.provider && item.id === cmd.modelId);
        return {
          success: true,
          data: {
            file: cmd.provider === "codex-app-server" ? "codex-1.jsonl" : file,
            cwd: "D:/repo",
            backend: cmd.provider === "codex-app-server" ? "codex" : cmd.provider,
            settings: { model: chosen, backend: cmd.provider === "codex-app-server" ? "codex" : cmd.provider },
          },
        };
      }
      if (cmd.type === "set_thinking_level") {
        return { success: true, data: { file, settings: { thinkingLevel: cmd.level } } };
      }
      return { success: false, error: "unsupported" };
    },
    getNavigation: async () => ({ projects: ["D:/repo"], sessions: [] }),
    channelStates: () => [{ file: "draft-1.jsonl", cwd: "D:/repo", backend: "antigravity-acp", remoteDraft: true, busy: false, pendingUi: false, dead: false }],
    pendingUiByFile: () => new Map(),
    getSessionPendingUi: () => [],
    mountSession: async (file) => ({ cwd: "D:/repo", state: { sessionFile: file, backend: "antigravity-acp", model: models[0] }, models, messages: [] }),
    WebSocket: FakeSocket,
    qrcode: { toDataURL: async () => "qr" },
  });

  manager.configure({ relayUrl: "ws://localhost:8080/remote-ws", webUrl: "http://localhost:8080/remote/" });
  const status = await manager.startPairing();
  const socket = FakeSocket.instances[0];
  socket.emit("open");
  const key = await importPairingKey(pairingFromUrl(status.pairUrl).secret);
  await manager.onMessage(JSON.stringify({ type: "presence", devices: [{ role: "desktop", deviceId: "desktop" }, { role: "mobile", deviceId: "ph-pref00001" }] }));

  // Connect and prepare initial session (defaults to models[0]).
  await sendPhone(manager, key, { type: "hello_device", protocol: 3, composer: true, lightSettings: true, capabilities: V3_CAPS }, "ph-pref00001");
  await sendPhone(manager, key, { type: "command", localId: "p1", command: { type: "prepare_session", cwd: "D:/repo" } }, "ph-pref00001");
  assert.equal(preparedCalls.at(-1).preferred, undefined);

  // Phone selects a different model (gemini-4-neon) and thinking level (xhigh).
  await sendPhone(manager, key, {
    type: "command",
    file: "draft-1.jsonl",
    localId: "m1",
    command: { type: "set_model", provider: "antigravity-acp", modelId: "gemini-4-neon" },
  }, "ph-pref00001");
  await sendPhone(manager, key, {
    type: "command",
    file: "draft-1.jsonl",
    localId: "t1",
    command: { type: "set_thinking_level", level: "xhigh" },
  }, "ph-pref00001");

  assert.deepEqual(manager.deviceRegistry.getPreferences("ph-pref00001"), {
    model: { provider: "antigravity-acp", modelId: "gemini-4-neon" },
    thinkingLevel: "xhigh",
  });
  // Verify persistence across registry reload.
  const reloaded = new RemoteDeviceRegistry({ configStore: cfg });
  assert.deepEqual(reloaded.getPreferences("ph-pref00001"), {
    model: { provider: "antigravity-acp", modelId: "gemini-4-neon" },
    thinkingLevel: "xhigh",
  });

  // Subsequent hello_device & prepare_session restore gemini-4-neon + xhigh automatically!
  socket.sent.length = 0;
  await sendPhone(manager, key, { type: "hello_device", protocol: 3, composer: true, lightSettings: true, capabilities: V3_CAPS }, "ph-pref00001");
  const helloReady = (await decodeSent(socket, key)).find((m) => m.payload.type === "device_ready");
  assert.equal(helloReady.payload.composer.model.id, "gemini-4-neon");
  assert.equal(helloReady.payload.composer.effort, "xhigh");

  await sendPhone(manager, key, { type: "command", localId: "p2", command: { type: "prepare_session", cwd: "D:/repo" } }, "ph-pref00001");
  assert.deepEqual(preparedCalls.at(-1).preferred, {
    model: { provider: "antigravity-acp", modelId: "gemini-4-neon" },
    thinkingLevel: "xhigh",
  });

  // Switching to another kernel (codex-app-server / gpt-5.4) updates the saved model/kernel without wiping thinkingLevel.
  await sendPhone(manager, key, {
    type: "command",
    file: "draft-1.jsonl",
    localId: "m2",
    command: { type: "set_model", provider: "codex-app-server", modelId: "gpt-5.4" },
  }, "ph-pref00001");
  assert.deepEqual(manager.deviceRegistry.getPreferences("ph-pref00001"), {
    model: { provider: "codex-app-server", modelId: "gpt-5.4" },
    thinkingLevel: "xhigh",
  });

  // Desktop's own lastSelectedModel was NEVER mutated!
  assert.equal(cfg.config.lastSelectedModel, undefined);
  manager.stopPairing();
});

test("createRemoteStart launches and aligns phone-preferred kernel/model/thinking and falls back cleanly if unavailable", async () => {
  const agyModels = [
    { provider: "antigravity-acp", id: "gemini-4-carbon", name: "Gemini 4 Carbon", reasoning: true, levels: ["low", "high"] },
    { provider: "antigravity-acp", id: "gemini-4-neon", name: "Gemini 4 Neon", reasoning: true, levels: ["low", "high", "xhigh"] },
  ];
  const codexModels = [
    { provider: "codex-app-server", id: "gpt-5.4", name: "GPT-5.4", reasoning: true, levels: ["medium", "high"] },
  ];
  const kernels = {
    resolve: (sel) => sel || { provider: "antigravity-acp", modelId: "gemini-4-carbon" },
    codex: () => ({ connected: true, models: codexModels }),
    googleModels: () => agyModels,
    describe: () => ({ mode: "auto", codex: { connected: true }, google: { installed: true, connected: true } }),
    prepare: async () => {},
  };

  // composerDefaults overlays valid preferred model & kernel, falls back when preferred model is missing.
  const prefDefaults = composerDefaults({
    kernels,
    listPiModels: () => [],
    getLastSelectedThinkingLevel: () => "low",
    preferred: { model: { provider: "codex-app-server", modelId: "gpt-5.4" }, thinkingLevel: "high" },
  });
  assert.equal(prefDefaults.model.id, "gpt-5.4");
  assert.equal(prefDefaults.backend, "codex");
  assert.equal(prefDefaults.effort, "high");

  const fallbackDefaults = composerDefaults({
    kernels,
    listPiModels: () => [],
    getLastSelectedThinkingLevel: () => "low",
    preferred: { model: { provider: "codex-app-server", modelId: "removed-model" }, thinkingLevel: "high" },
  });
  assert.equal(fallbackDefaults.model.id, "gemini-4-carbon");

  // prepareRemoteSession aligns a spare channel whose model differs from the phone's preference.
  const commands = [];
  const spare = {
    sessionFile: "spare-agy.jsonl",
    cwd: "D:/repo",
    backend: "antigravity-acp",
    spare: true,
    freshEmpty: true,
    dead: false,
    proxyStale: false,
    pendingUi: new Map(),
    settings: { model: agyModels[0], thinkingLevel: "low" },
    bundleCache: { invalidate() {} },
    client: {
      running: true,
      sendCommand: async (cmd) => {
        commands.push(cmd);
        if (cmd.type === "set_model") spare.settings.model = agyModels[1];
        if (cmd.type === "set_thinking_level") spare.settings.thinkingLevel = cmd.level;
        return { success: true };
      },
    },
  };
  const pool = new Map([["spare-agy.jsonl", spare]]);
  const spawned = [];
  const prepareRemoteSession = createRemoteStart({
    pool,
    state: { activeKey: null, maintenanceActive: false },
    kernels,
    getPreferredBackend: () => "antigravity-acp",
    getLastSelectedThinkingLevel: () => "low",
    canUseAntigravityAcp: () => true,
    spawnChannel: async (cwd, opts) => {
      spawned.push({ cwd, opts });
      const ch = {
        sessionFile: `spawned-${spawned.length}.jsonl`,
        cwd,
        backend: opts.backend,
        remoteOnly: opts.remoteOnly,
        preparedFor: opts.preparedFor,
        startPreferences: opts.startPreferences,
        freshEmpty: true,
        dead: false,
        proxyStale: false,
        pendingUi: new Map(),
        settings: {
          model: opts.backend === "codex" ? codexModels[0] : agyModels[0],
          thinkingLevel: opts.initialThinkingLevel || "low",
        },
        client: { running: true, sendCommand: async () => ({ success: true }) },
      };
      pool.set(ch.sessionFile, ch);
      return ch;
    },
    disposeChannel: (ch) => { pool.delete(ch.sessionFile); ch.dead = true; },
    channelBundle: async (ch) => ({ cwd: ch.cwd, state: { sessionFile: ch.sessionFile, backend: ch.backend, model: ch.settings.model, thinkingLevel: ch.settings.thinkingLevel }, messages: [] }),
    isChannelBusy: () => false,
    now: () => 5000,
  });

  const aligned = await prepareRemoteSession("ph-1", "D:/repo", false, {
    model: { provider: "antigravity-acp", modelId: "gemini-4-neon" },
    thinkingLevel: "xhigh",
  });
  assert.equal(aligned.file, "spare-agy.jsonl");
  assert.equal(aligned.bundle.state.model.id, "gemini-4-neon");
  assert.equal(aligned.bundle.state.thinkingLevel, "xhigh");
  assert.deepEqual(commands.map((c) => c.type), ["set_model", "set_thinking_level"]);

  // Changing phone preference to Codex disposes the old untouched ACP start and launches Codex!
  const codexStart = await prepareRemoteSession("ph-1", "D:/repo", false, {
    model: { provider: "codex-app-server", modelId: "gpt-5.4" },
    thinkingLevel: "high",
  });
  assert.equal(codexStart.backend, "codex");
  assert.equal(codexStart.bundle.state.model.id, "gpt-5.4");
  assert.equal(pool.has("spare-agy.jsonl"), false);
  assert.equal(spawned[0].opts.backend, "codex");
  assert.equal(spawned[0].opts.initialModelId, "gpt-5.4");
  assert.equal(spawned[0].opts.initialThinkingLevel, "high");
});

test("Antigravity ACP swarmMode projects strictly for antigravity-acp, exposes swarm tool labels, and routes set_acp_swarm_mode end-to-end", async () => {
  // 1) remote-view projection & friendly tool labels.
  const acpSettings = remoteSettings({ backend: "antigravity-acp", swarmMode: true });
  assert.equal(acpSettings.swarmMode, true);
  assert.equal(acpSettings.swarmModeSupported, true);
  const codexSettings = remoteSettings({ backend: "codex", swarmMode: true });
  assert.equal(codexSettings.swarmMode, false);
  assert.equal(codexSettings.swarmModeSupported, false);
  const piBundle = remoteBundle({ state: { backend: "pi", swarmMode: true }, messages: [] });
  assert.equal(piBundle.state.swarmMode, false);
  assert.equal(piBundle.state.swarmModeSupported, false);
  const acpBundle = remoteBundle({ state: { backend: "antigravity-acp", swarmMode: true }, messages: [] });
  assert.equal(acpBundle.state.swarmMode, true);
  assert.equal(acpBundle.state.swarmModeSupported, true);
  assert.deepEqual(mobileEvent({ type: "swarm_mode", enabled: true }), { type: "swarm_mode", enabled: true });
  assert.deepEqual(mobileEvent({ type: "swarm_mode", enabled: false }), { type: "swarm_mode", enabled: false });

  assert.equal(mobileTurnPhase({ type: "tool_execution_start", toolName: "swarm" }, "D:/repo", 1).label, "蜂群调度");
  assert.equal(mobileTurnPhase({ type: "tool_execution_start", toolName: "post_message" }, "D:/repo", 2).label, "蜂群发帖");
  assert.equal(mobileTurnPhase({ type: "tool_execution_start", toolName: "read_board" }, "D:/repo", 3).label, "读取蜂群板");
  assert.equal(mobileTurnPhase({ type: "tool_execution_start", toolName: "swarm_wait" }, "D:/repo", 4).label, "等待蜂群回复");

  // 2) sessionCommand validation strips extra fields and rejects invalid enabled.
  assert.deepEqual(sessionCommand({ type: "set_acp_swarm_mode", enabled: true, extra: 1 }), { type: "set_acp_swarm_mode", enabled: true });
  assert.deepEqual(sessionCommand({ type: "set_acp_swarm_mode", enabled: false }), { type: "set_acp_swarm_mode", enabled: false });
  assert.throws(() => sessionCommand({ type: "set_acp_swarm_mode", enabled: "yes" }), /蜂群模式参数无效/);

  // 3) remote-channels changeRemoteSetting routes set_acp_swarm_mode, notifies desktop active session, and rejects non-ACP or busy.
  const model = { provider: "antigravity-acp", id: "gemini-4-neon", name: "Gemini 4 Neon", reasoning: true };
  let busy = false;
  let acpSwarmState = false;
  const rendererEvents = [];
  const acpChannel = {
    sessionFile: "ag-swarm.jsonl",
    cwd: "D:/repo",
    backend: "antigravity-acp",
    dead: false,
    pendingUi: new Map(),
    bundleCache: { value: null, revision: 1, invalidate() { this.revision += 1; this.value = null; } },
    client: {
      running: true,
      acpState: { currentModel: model, currentThinking: "high", currentMode: "default", modes: [{ id: "default", name: "Default" }], thinkingLevels: ["low", "high"], models: [model], swarmMode: false },
      sendCommand: async (cmd) => {
        if (cmd.type === "set_acp_swarm_mode") {
          acpSwarmState = cmd.enabled;
          acpChannel.client.acpState.swarmMode = cmd.enabled;
          return { success: true, data: { swarmMode: cmd.enabled } };
        }
        return { success: true };
      },
    },
  };
  const codexChannel = {
    sessionFile: "codex-1.jsonl",
    cwd: "D:/repo",
    backend: "codex",
    dead: false,
    pendingUi: new Map(),
    bundleCache: { value: { state: { sessionFile: "codex-1.jsonl", backend: "codex" } }, revision: 1, invalidate() { this.revision += 1; this.value = null; } },
    client: { running: true, sendCommand: async () => ({ success: true }) },
  };
  const channels = createRemoteChannels({
    pool: new Map([["ag-swarm.jsonl", acpChannel], ["codex-1.jsonl", codexChannel]]),
    state: { activeKey: "ag-swarm.jsonl", maintenanceActive: false },
    kernels: { googleModels: () => [model], codex: () => ({ models: [] }) },
    isChannelBusy: () => busy,
    spawnChannel: async () => { throw new Error("unexpected spawn"); },
    disposeChannel: () => {},
    getPreferredBackend: () => "antigravity-acp",
    isFullAccess: () => false,
    mountSessionHeadless: async () => { throw new Error("should resolve pooled channel"); },
    runChannelOperation: (_ch, fn) => fn(),
    syncSessionSettings: async (ch) => ({
      ok: true,
      stateResponse: {
        success: true,
        data: { sessionFile: ch.sessionFile, backend: ch.backend, model, acpMode: "default", swarmMode: acpSwarmState },
      },
    }),
    channelBundle: async () => { throw new Error("should not rebuild full bundle"); },
    sendToRenderer: (_ch, payload) => rendererEvents.push(payload),
    now: () => 3000,
  });

  const enabledRes = await channels.changeRemoteSetting("ag-swarm.jsonl", { type: "set_acp_swarm_mode", enabled: true });
  assert.equal(enabledRes.success, true);
  assert.equal(enabledRes.data.swarmMode, true);
  assert.equal(enabledRes.data.settings.swarmMode, true);
  assert.equal(enabledRes.data.settings.swarmModeSupported, true);
  assert.equal(rendererEvents.at(-1).type, "__remote_settings__");
  assert.equal(rendererEvents.at(-1).swarmMode, true);
  assert.equal(rendererEvents.at(-1).swarmOnly, true);

  await assert.rejects(() => channels.changeRemoteSetting("codex-1.jsonl", { type: "set_acp_swarm_mode", enabled: true }), /不支持蜂群模式/);
  busy = true;
  await assert.rejects(() => channels.changeRemoteSetting("ag-swarm.jsonl", { type: "set_acp_swarm_mode", enabled: false }), /等待当前任务完成/);
  busy = false;

  // 4) RemoteControlManager snapshot capability, two-phone broadcast on set_acp_swarm_mode, and session_meta_update forwarding.
  FakeSocket.instances.length = 0;
  const sessions = [
    { file: "ag-swarm.jsonl", cwd: "D:/repo", name: "ACP 蜂群会话", backend: "antigravity-acp", mtime: 50 },
    { file: "codex-1.jsonl", cwd: "D:/repo", name: "Codex 会话", backend: "codex", mtime: 40 },
  ];
  const manager = new RemoteControlManager({
    configStore: store(),
    sendToRenderer: () => {},
    getNavigation: async () => ({ projects: ["D:/repo"], sessions }),
    listedSession: async (file) => sessions.find((s) => s.file === file) || null,
    channelStates: () => sessions.map((s) => ({ file: s.file, cwd: s.cwd, backend: s.backend, busy: false, pendingUi: false, dead: false })),
    pendingUiByFile: () => new Map(),
    getSessionPendingUi: () => [],
    mountSession: async (file) => ({
      cwd: "D:/repo",
      state: {
        sessionFile: file,
        backend: file === "ag-swarm.jsonl" ? "antigravity-acp" : "codex",
        swarmMode: file === "ag-swarm.jsonl" ? acpSwarmState : false,
        isStreaming: false,
      },
      messages: [],
    }),
    changeRemoteSetting: (file, cmd, allowed) => channels.changeRemoteSetting(file, cmd, allowed),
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
      { role: "mobile", deviceId: "ph-swarm-001" },
      { role: "mobile", deviceId: "ph-swarm-002" },
    ],
  }));

  await sendPhone(manager, key, { type: "hello_device", protocol: 3, lightSettings: true, capabilities: V3_CAPS, subscribeFile: "ag-swarm.jsonl" }, "ph-swarm-001");
  await sendPhone(manager, key, { type: "hello_device", protocol: 3, lightSettings: true, capabilities: V3_CAPS, subscribeFile: "ag-swarm.jsonl" }, "ph-swarm-002");
  const initialMsgs = await decodeSent(socket, key);
  const acpSnap = initialMsgs.find((m) => m.payload.type === "session_snapshot" && m.payload.file === "ag-swarm.jsonl");
  assert.equal(acpSnap.payload.swarmModeSupported, true);
  assert.equal(acpSnap.payload.bundle.state.swarmMode, true);
  assert.equal(acpSnap.payload.bundle.state.swarmModeSupported, true);

  // Phone 1 disables swarm mode -> command_result returns updated state AND session_settings broadcasts to phone 2!
  socket.sent.length = 0;
  await sendPhone(manager, key, {
    type: "command",
    file: "ag-swarm.jsonl",
    localId: "swarm-off",
    command: { type: "set_acp_swarm_mode", enabled: false },
  }, "ph-swarm-001");
  const toggled = await decodeSent(socket, key);
  const cmdRes = toggled.find((m) => m.payload.type === "command_result" && m.payload.localId === "swarm-off");
  assert.equal(cmdRes.payload.response.success, true);
  assert.equal(cmdRes.payload.response.data.swarmMode, false);
  assert.equal(cmdRes.payload.response.data.settings.swarmMode, false);
  assert.equal(cmdRes.payload.response.data.settings.swarmModeSupported, true);
  const broadcastSettings = toggled.find((m) => m.payload.type === "session_settings" && m.payload.file === "ag-swarm.jsonl");
  assert.ok(broadcastSettings, "expected session_settings broadcast to second watching device");
  assert.equal(broadcastSettings.payload.settings.swarmMode, false);
  assert.equal(broadcastSettings.payload.settings.swarmModeSupported, true);

  // Desktop toggles swarm mode -> session_meta_update forwards swarmMode + swarmModeSupported to mobile.
  socket.sent.length = 0;
  manager.forwardChannelEvent({
    sessionFile: "ag-swarm.jsonl",
    cwd: "D:/repo",
    backend: "antigravity-acp",
    event: { type: "session_meta_update", swarmMode: true },
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  const metaSwarm = (await decodeSent(socket, key)).find((m) => m.payload.type === "session_meta_update");
  assert.equal(metaSwarm.payload.settings.swarmMode, true);
  assert.equal(metaSwarm.payload.settings.swarmModeSupported, true);

  // Codex session snapshot reports swarmModeSupported: false and rejects set_acp_swarm_mode cleanly.
  socket.sent.length = 0;
  await sendPhone(manager, key, { type: "subscribe", file: "codex-1.jsonl" }, "ph-swarm-001");
  const codexSnap = (await decodeSent(socket, key)).find((m) => m.payload.type === "session_snapshot" && m.payload.file === "codex-1.jsonl");
  assert.equal(codexSnap.payload.swarmModeSupported, false);
  assert.equal(codexSnap.payload.bundle.state.swarmModeSupported, false);

  socket.sent.length = 0;
  await sendPhone(manager, key, {
    type: "command",
    file: "codex-1.jsonl",
    localId: "swarm-codex-fail",
    command: { type: "set_acp_swarm_mode", enabled: true },
  }, "ph-swarm-001");
  const codexReject = (await decodeSent(socket, key)).find((m) => m.payload.type === "command_result" && m.payload.localId === "swarm-codex-fail");
  assert.equal(codexReject.payload.response.success, false);
  assert.match(codexReject.payload.response.error, /不支持蜂群模式/);

  manager.stopPairing();
});

test("Pi RPC message_update prefers incremental assistantMessageEvent over full event.message and enables deltaComplete", async () => {
  // Direct mobileEvent check: text_delta preferred over full partial message; toolcall_delta dropped; absent assistantMessageEvent falls back.
  const fullPartial = { role: "assistant", content: [{ type: "text", text: "Hello world ".repeat(200) }], timestamp: 77 };
  const textView = mobileEvent({
    type: "message_update",
    message: fullPartial,
    assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "next" },
  });
  assert.equal("message" in textView, false);
  assert.deepEqual(textView.assistantMessageEvent, { type: "text_delta", contentIndex: 0, delta: "next", content: undefined });
  assert.equal(mobileEvent({
    type: "message_update",
    message: fullPartial,
    assistantMessageEvent: { type: "toolcall_delta", contentIndex: 1, delta: "{\"path\":\"a.js\"}" },
  }), null);
  const legacySnapshot = mobileEvent({ type: "message_update", message: fullPartial });
  assert.equal(legacySnapshot.message.role, "assistant");

  // End-to-end RemoteControlManager: Pi RPC stream stays O(Δ) and finishes with deltaComplete: true.
  FakeSocket.instances.length = 0;
  const manager = new RemoteControlManager({
    configStore: store(),
    sendToRenderer: () => {},
    getNavigation: async () => ({ projects: ["D:/repo"], sessions: [{ file: "pi.jsonl", cwd: "D:/repo", backend: "pi" }] }),
    channelStates: () => [{ file: "pi.jsonl", cwd: "D:/repo", backend: "pi", busy: false, pendingUi: false, dead: false }],
    pendingUiByFile: () => new Map(),
    getSessionPendingUi: () => [],
    mountSession: async () => ({ cwd: "D:/repo", state: { sessionFile: "pi.jsonl", backend: "pi" }, messages: [] }),
    WebSocket: FakeSocket,
    qrcode: { toDataURL: async () => "qr" },
  });
  manager.configure({ relayUrl: "ws://localhost:8080/remote-ws", webUrl: "http://localhost:8080/remote/" });
  const status = await manager.startPairing();
  const socket = FakeSocket.instances[0];
  socket.emit("open");
  const key = await importPairingKey(pairingFromUrl(status.pairUrl).secret);
  await manager.onMessage(JSON.stringify({ type: "presence", devices: [{ role: "desktop", deviceId: "desktop" }, { role: "mobile", deviceId: "ph-pi-rpc-01" }] }));
  await sendPhone(manager, key, { type: "hello_device", protocol: 3, lightSettings: true, capabilities: V3_CAPS, subscribeFile: "pi.jsonl" }, "ph-pi-rpc-01");
  socket.sent.length = 0;

  let acc = "";
  manager.forwardChannelEvent({ sessionFile: "pi.jsonl", cwd: "D:/repo", backend: "pi", event: { type: "agent_start" } });
  for (let i = 0; i < 10; i += 1) {
    const chunk = `tok${i} `;
    acc += chunk;
    manager.forwardChannelEvent({
      sessionFile: "pi.jsonl",
      cwd: "D:/repo",
      backend: "pi",
      event: {
        type: "message_update",
        message: { role: "assistant", content: [{ type: "text", text: acc }], timestamp: 88 },
        assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: chunk },
      },
    });
  }
  manager.forwardChannelEvent({
    sessionFile: "pi.jsonl",
    cwd: "D:/repo",
    backend: "pi",
    event: {
      type: "message_update",
      message: { role: "assistant", content: [{ type: "text", text: acc }], timestamp: 88 },
      assistantMessageEvent: { type: "toolcall_delta", contentIndex: 1, delta: "{\"x\":1}" },
    },
  });
  manager.forwardChannelEvent({
    sessionFile: "pi.jsonl",
    cwd: "D:/repo",
    backend: "pi",
    event: { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: acc }], stopReason: "stop", timestamp: 88 } },
  });
  await new Promise((resolve) => setTimeout(resolve, 40));
  const events = (await decodeSent(socket, key)).flatMap((m) => m.payload.type === "events" ? m.payload.events : []);
  const updates = events.filter((e) => e.type === "message_update");
  assert.ok(updates.length >= 1);
  assert.ok(updates.every((e) => !e.message && e.assistantMessageEvent?.type === "text_delta"));
  const endEvt = events.find((e) => e.type === "message_end");
  assert.equal(endEvt.deltaComplete, true);
  assert.equal(endEvt.message.content, "");
  manager.stopPairing();
});

test("hello_device parallelizes subscribe with slow index, unicasts toDeviceId with outer ephemeral flag, and keeps v2 deflate with mixed v1 peer", async () => {
  FakeSocket.instances.length = 0;
  const navDeferred = Promise.withResolvers();
  const mountDeferred = Promise.withResolvers();
  const manager = new RemoteControlManager({
    configStore: store(),
    sendToRenderer: () => {},
    getProjects: () => ["D:/repo"],
    getNavigation: () => navDeferred.promise,
    listedSession: async (file) => ({ file, cwd: "D:/repo", name: "并行会话", backend: "antigravity-acp", mtime: 100 }),
    channelStates: () => [],
    isSessionPooled: () => false,
    pendingUiByFile: () => new Map(),
    getSessionPendingUi: () => [],
    readInitialPage: async () => ({
      messages: Array.from({ length: 12 }, (_, i) => ({
        role: i % 2 ? "assistant" : "user",
        content: [{ type: "text", text: `Parallel fast preview payload ${i} `.repeat(8) }],
        timestamp: 100 + i,
      })),
      cursor: { position: 0, leafId: null },
      hasMore: false,
      total: 12,
      remaining: 0,
    }),
    readSessionHeader: async () => ({ cwd: "D:/repo", backend: "antigravity-acp", swarmMode: false }),
    mountSession: () => mountDeferred.promise,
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
      { role: "mobile", deviceId: "ph-v1-web001" },
      { role: "mobile", deviceId: "ph-v3-and001" },
    ],
  }));
  // Connect a v1-only peer first (no compress capability).
  await sendPhone(manager, key, { type: "hello_device", protocol: 2 }, "ph-v1-web001");
  socket.sent.length = 0;

  // Start v3 hello_device while getNavigation() is intentionally blocked!
  const helloTask = sendPhone(manager, key, {
    type: "hello_device",
    protocol: 3,
    lightSettings: true,
    capabilities: V3_CAPS,
    wantIndex: true,
    subscribeFile: "fast.jsonl",
  }, "ph-v3-and001");
  await new Promise((resolve) => setTimeout(resolve, 25));

  // fastPreview snapshot MUST arrive BEFORE getNavigation() resolves, unicast with v2 deflate + outer ephemeral: true!
  const rawBeforeNav = socket.sent.map((raw) => JSON.parse(raw));
  const decodedBeforeNav = await decodeSent(socket, key);
  const previewIdx = decodedBeforeNav.findIndex((m) => m.payload.type === "session_snapshot" && m.payload.preview === true);
  assert.ok(previewIdx >= 0, "expected fastPreview to arrive while getNavigation() is still pending");
  assert.equal(decodedBeforeNav[previewIdx].toDeviceId, "ph-v3-and001");
  assert.equal(decodedBeforeNav[previewIdx].envelope.v, 2, "unicast to v3 device must stay v2 compressed even when v1 peer is connected");
  const previewOuter = rawBeforeNav.filter((f) => f.type === "data")[previewIdx];
  assert.equal(previewOuter.ephemeral, true);
  assert.equal(previewOuter.toDeviceId, "ph-v3-and001");

  // Unblock navigation and verify session_index arrives unicast + ephemeral.
  navDeferred.resolve({ projects: ["D:/repo"], sessions: [{ file: "fast.jsonl", cwd: "D:/repo", name: "并行会话", backend: "antigravity-acp", mtime: 100 }] });
  await helloTask;
  const allDecoded = await decodeSent(socket, key);
  const indexEntry = allDecoded.find((m) => m.payload.type === "session_index");
  assert.ok(indexEntry);
  assert.equal(indexEntry.toDeviceId, "ph-v3-and001");
  assert.equal(indexEntry.payload.ephemeral, true);

  // Leading thinking_delta flushes immediately via setImmediate (well under 16ms).
  socket.sent.length = 0;
  const t0 = performance.now();
  manager.forwardChannelEvent({
    sessionFile: "fast.jsonl",
    cwd: "D:/repo",
    backend: "antigravity-acp",
    event: { type: "message_update", assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "instant thought" } },
  });
  await new Promise((resolve) => setImmediate(() => setTimeout(resolve, 5)));
  const elapsed = performance.now() - t0;
  const thinkMsgs = (await decodeSent(socket, key)).filter((m) => m.payload.type === "events" && m.toDeviceId === "ph-v3-and001");
  assert.equal(thinkMsgs.length, 1);
  assert.ok(elapsed < 25, `expected leading thinking_delta fast flush, got ${elapsed.toFixed(1)}ms`);

  mountDeferred.resolve({
    cwd: "D:/repo",
    state: { sessionFile: "fast.jsonl", backend: "antigravity-acp" },
    models: [{ provider: "antigravity-acp", id: "gemini-4-neon", name: "Neon", reasoning: true }],
    providerNames: { "antigravity-acp": "Google" },
    messages: [],
  });
  await new Promise((resolve) => setTimeout(resolve, 15));
  manager.stopPairing();
});

test("sessions.readSessionHeader caches ACP swarmMode by (mtimeMs, size) and invalidates on append", async (t) => {
  const fs = require("node:fs/promises");
  const os = require("node:os");
  const path = require("node:path");
  const { readSessionHeader } = require("../src/main/sessions");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-hdr-cache-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "acp-header.jsonl");
  await fs.writeFile(file, [
    JSON.stringify({ type: "session", id: "s1", cwd: dir, acp: { backend: "antigravity-acp", sessionId: "acp-1" } }),
    JSON.stringify({ type: "swarm_mode_change", enabled: true }),
  ].join("\n") + "\n", "utf8");

  const first = await readSessionHeader(file);
  assert.equal(first.backend, "antigravity-acp");
  assert.equal(first.acpSessionId, "acp-1");
  assert.equal(first.swarmMode, true);

  // Second call returns exact cached reference (zero full-file re-read).
  const second = await readSessionHeader(file);
  assert.strictEqual(second, first);

  // Appending a new swarm_mode_change invalidates cache immediately via size/mtime change.
  await fs.appendFile(file, JSON.stringify({ type: "swarm_mode_change", enabled: false }) + "\n", "utf8");
  const third = await readSessionHeader(file);
  assert.equal(third.swarmMode, false);
});

test("RemoteHostClient staggered parallel relay race falls back rapidly without 10s LAN stall", async () => {
  const { RemoteHostClient } = require("../src/main/remote-host-client");
  const secret = createPairingSecret();
  const key = await importPairingKey(secret);
  const created = [];
  class RaceSocket {
    constructor(url) {
      this.url = url;
      this.readyState = 0;
      this.handlers = new Map();
      this.closed = false;
      created.push(this);
      if (url.includes("wan.example")) {
        queueMicrotask(() => {
          if (this.closed) return;
          this.readyState = 1;
          this.emit("open");
        });
      }
      // lan.local intentionally hangs forever (dropped SYN).
    }
    addEventListener(type, fn) { (this.handlers.get(type) || this.handlers.set(type, []).get(type)).push(fn); }
    emit(type, val) { for (const fn of this.handlers.get(type) || []) fn(val); }
    send(raw) {
      const msg = JSON.parse(raw);
      if (msg.type === "data") {
        void encryptPayload(key, {
          type: "device_ready",
          deviceId: "host-dev-1",
          composer: { projects: ["D:/repo"] },
          capabilities: { compress: "deflate" },
        }).then((env) => {
          if (!this.closed) this.emit("message", { data: JSON.stringify({ type: "data", data: env }) });
        });
      }
    }
    close() { this.closed = true; this.readyState = 3; }
  }
  const client = new RemoteHostClient({
    host: {
      name: "Peer",
      sessionId: "sess-race-00000000001",
      secret,
      deviceId: "host-dev-1",
      relayUrls: ["ws://192.168.1.99:9999/ws", "wss://wan.example/ws"],
    },
    deviceName: "Local",
    WebSocket: RaceSocket,
  });
  const t0 = performance.now();
  const ready = await client.connect();
  const elapsed = performance.now() - t0;
  assert.equal(ready.type, "device_ready");
  assert.equal(client.preferredRelayIndex, 1);
  assert.ok(elapsed < 1500, `expected fast staggered WAN win, got ${elapsed.toFixed(1)}ms`);
  assert.equal(created[0].closed, true, "losing LAN attempt must be closed");
  client.close();
});

test("leading-edge forwardChannelEvent flushes via ref'd setImmediate (<50ms) even with no short timers active", async () => {
  FakeSocket.instances.length = 0;
  const manager = new RemoteControlManager({
    configStore: store(),
    sendToRenderer: () => {},
    getNavigation: async () => ({ projects: ["D:/repo"], sessions: [{ file: "imm.jsonl", cwd: "D:/repo", backend: "pi" }] }),
    channelStates: () => [{ file: "imm.jsonl", cwd: "D:/repo", backend: "pi", busy: false, pendingUi: false, dead: false }],
    pendingUiByFile: () => new Map(),
    getSessionPendingUi: () => [],
    mountSession: async () => ({ cwd: "D:/repo", state: { sessionFile: "imm.jsonl", backend: "pi" }, messages: [] }),
    WebSocket: FakeSocket,
    qrcode: { toDataURL: async () => "qr" },
  });
  manager.configure({ relayUrl: "ws://localhost:8080/remote-ws", webUrl: "http://localhost:8080/remote/" });
  const status = await manager.startPairing();
  const socket = FakeSocket.instances[0];
  socket.emit("open");
  const key = await importPairingKey(pairingFromUrl(status.pairUrl).secret);
  await manager.onMessage(JSON.stringify({ type: "presence", devices: [{ role: "desktop", deviceId: "desktop" }, { role: "mobile", deviceId: "ph-imm-0001" }] }));
  await sendPhone(manager, key, { type: "hello_device", protocol: 3, lightSettings: true, capabilities: V3_CAPS, subscribeFile: "imm.jsonl" }, "ph-imm-0001");
  socket.sent.length = 0;

  // Keep the event loop alive only with a long 1500ms timer (no short timers!) to catch unref'd setImmediate IOCP stalls.
  const keepAlive = setTimeout(() => {}, 1500);
  const origSend = socket.send.bind(socket);
  let resolveSent;
  const sentPromise = new Promise((res) => { resolveSent = res; });
  socket.send = (raw) => {
    origSend(raw);
    resolveSent(performance.now());
  };
  try {
    const t0 = performance.now();
    manager.forwardChannelEvent({
      sessionFile: "imm.jsonl",
      cwd: "D:/repo",
      backend: "pi",
      event: { type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "fast" } },
    });
    const sentAt = await Promise.race([
      sentPromise,
      new Promise((_, rej) => setTimeout(() => rej(new Error("leading-edge flush stalled > 500ms")), 500)),
    ]);
    const elapsed = sentAt - t0;
    assert.ok(elapsed < 50, `expected leading-edge flush < 50ms without short timers, got ${elapsed.toFixed(2)}ms`);
  } finally {
    clearTimeout(keepAlive);
    manager.stopPairing();
  }
});

test("fast-resume: disconnect grace window buffers outbox for tryReplay, screen_state/device_ready stay ephemeral without seq holes, composer:false omits composer, and 30s navCache", async () => {
  FakeSocket.instances.length = 0;
  let now = 50_000;
  let navCalls = 0;
  const bigModels = Array.from({ length: 24 }, (_, i) => ({
    provider: "antigravity-acp",
    id: `model-${i}-extended-name`,
    name: `Model ${i} Extended Display Name`,
    reasoning: true,
    levels: ["low", "medium", "high"],
  }));
  const power = Object.assign(new EventEmitter(), {
    battery: false,
    locked: false,
    isOnBatteryPower() { return this.battery; },
    getSystemIdleState() { return this.locked ? "locked" : "active"; },
  });
  const manager = new RemoteControlManager({
    configStore: store(),
    now: () => now,
    navCacheTtlMs: 30_000,
    powerMonitor: power,
    sendToRenderer: () => {},
    getProjects: () => ["D:/repo"],
    composerDefaults: () => ({ model: bigModels[0], models: bigModels, effort: "high", levels: ["low", "medium", "high"] }),
    prepareRemoteSession: async () => ({ file: "new.jsonl", cwd: "D:/repo", backend: "antigravity-acp", bundle: { cwd: "D:/repo", state: { sessionFile: "new.jsonl" }, messages: [] } }),
    getNavigation: async () => {
      navCalls += 1;
      return {
        projects: ["D:/repo"],
        sessions: [{ file: "s1.jsonl", cwd: "D:/repo", name: "快速恢复会话", backend: "antigravity-acp", mtime: 100 }],
      };
    },
    listedSession: async (file) => (file === "s1.jsonl"
      ? { file: "s1.jsonl", cwd: "D:/repo", name: "快速恢复会话", backend: "antigravity-acp", mtime: 100 }
      : null),
    channelStates: () => [{ file: "s1.jsonl", cwd: "D:/repo", backend: "antigravity-acp", busy: false, pendingUi: false, dead: false }],
    pendingUiByFile: () => new Map(),
    getSessionPendingUi: () => [],
    mountSession: async (file) => ({
      cwd: "D:/repo",
      state: { sessionFile: file, backend: "antigravity-acp", isStreaming: false },
      messages: [{ role: "user", content: "hi", timestamp: 1 }],
    }),
    WebSocket: FakeSocket,
    qrcode: { toDataURL: async () => "qr" },
  });

  manager.configure({ relayUrl: "ws://localhost:8080/remote-ws", webUrl: "http://localhost:8080/remote/" });
  const status = await manager.startPairing();
  const socket = FakeSocket.instances[0];
  socket.emit("open");
  const key = await importPairingKey(pairingFromUrl(status.pairUrl).secret);

  // 1. Legacy/Web client without compress capability gets v1 device_ready, no seq, no outbox entry.
  await manager.onMessage(JSON.stringify({ type: "presence", devices: [{ role: "desktop", deviceId: "desktop" }, { role: "mobile", deviceId: "web-v1-client" }] }));
  socket.sent.length = 0;
  await sendPhone(manager, key, { type: "hello_device", composer: true, lightSettings: true }, "web-v1-client");
  const webRawFrames = socket.sent.map((raw) => JSON.parse(raw)).filter((f) => f.type === "data");
  const webMsgs = await decodeSent(socket, key);
  const webReady = webMsgs.find((m) => m.payload.type === "device_ready");
  assert.ok(webReady);
  assert.equal(webReady.envelope.v, 1, "legacy/Web client must still receive v1 device_ready");
  assert.equal("seq" in webReady.payload, false, "device_ready must not consume seq");
  assert.equal(webRawFrames[0].ephemeral, true, "device_ready outer relay frame must be ephemeral");
  assert.equal(manager.seq, 0);
  assert.equal(manager.outbox.length, 0);

  // 2. Android v3 client connects -> compressed v2 device_ready with composer, still seq 0.
  await manager.onMessage(JSON.stringify({
    type: "presence",
    devices: [{ role: "desktop", deviceId: "desktop" }, { role: "mobile", deviceId: "ph-grace-001" }],
  }));
  socket.sent.length = 0;
  await sendPhone(manager, key, {
    type: "hello_device",
    protocol: 3,
    composer: true,
    lightSettings: true,
    capabilities: V3_CAPS,
    wantIndex: true,
    subscribeFile: "s1.jsonl",
  }, "ph-grace-001");
  const firstBatch = await decodeSent(socket, key);
  const androidReady = firstBatch.find((m) => m.payload.type === "device_ready");
  assert.equal(androidReady.envelope.v, 2, "v3 client advertising deflate must compress large device_ready");
  assert.ok(androidReady.payload.composer?.models?.length === 24);
  assert.equal(androidReady.payload.headSeq, 0);
  assert.equal(manager.seq, 0);
  const indexRev = firstBatch.find((m) => m.payload.type === "session_index").payload.index.revision;
  assert.equal(navCalls, 1);

  // 3. Multiple powerChanged() events send ephemeral screen_state (no inner ephemeral flag, no seq, no outbox holes).
  socket.sent.length = 0;
  power.battery = true;
  power.emit("on-battery");
  await new Promise((r) => setTimeout(r, 10));
  power.locked = true;
  power.emit("lock-screen");
  await new Promise((r) => setTimeout(r, 10));
  const powerRaw = socket.sent.map((raw) => JSON.parse(raw)).filter((f) => f.type === "data");
  const powerMsgs = await decodeSent(socket, key);
  assert.equal(powerMsgs.length, 2);
  for (let i = 0; i < powerMsgs.length; i += 1) {
    assert.equal(powerMsgs[i].payload.type, "screen_state");
    assert.equal("seq" in powerMsgs[i].payload, false, "screen_state must not advance seq");
    assert.equal("ephemeral" in powerMsgs[i].payload, false, "inner screen_state must stay Web-compatible (no inner ephemeral)");
    assert.equal(powerRaw[i].ephemeral, true, "outer screen_state relay frame must be ephemeral");
  }
  assert.equal(manager.seq, 0);
  assert.equal(manager.outbox.length, 0);

  // 4. Phone disconnects briefly (mobileCount -> 0); events + meta updates arrive within 90s grace window.
  await manager.onMessage(JSON.stringify({ type: "presence", devices: [{ role: "desktop", deviceId: "desktop" }] }));
  assert.equal(manager.mobileCount, 0);
  assert.equal(manager.isRecentlyWatched("s1.jsonl"), true);

  socket.sent.length = 0;
  now += 20_000; // 20s later: still inside both 30s navCache TTL and 90s grace window!
  manager.forwardChannelEvent({
    sessionFile: "s1.jsonl",
    cwd: "D:/repo",
    backend: "antigravity-acp",
    event: { type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "切屏期间的增量回复" } },
  });
  manager.forwardChannelEvent({
    sessionFile: "s1.jsonl",
    cwd: "D:/repo",
    backend: "antigravity-acp",
    event: { type: "agent_settled" },
  });
  manager.forwardChannelEvent({
    sessionFile: "s1.jsonl",
    cwd: "D:/repo",
    backend: "antigravity-acp",
    event: { type: "session_meta_update", title: "已更新标题" },
  });
  await new Promise((r) => setTimeout(r, 30));

  // Grace buffering during mobileCount === 0 must not transmit data frames over an empty relay room,
  // yet must keep contiguous entries in outbox without tripping unwatchedFileTick.
  assert.equal(socket.sent.filter((raw) => JSON.parse(raw).type === "data").length, 0);
  assert.ok(manager.outbox.length >= 2);
  assert.equal(manager.unwatchedFileTick.get("s1.jsonl") || 0, 0);
  const seqBeforeReconnect = manager.seq;
  assert.ok(seqBeforeReconnect >= 2);

  // 5. Phone reconnects within grace window with composer: false & lastSeq: 0 -> fast-resumes via tryReplay, NO snapshot!
  await manager.onMessage(JSON.stringify({
    type: "presence",
    devices: [{ role: "desktop", deviceId: "desktop" }, { role: "mobile", deviceId: "ph-grace-001" }],
  }));
  socket.sent.length = 0;
  await sendPhone(manager, key, {
    type: "hello_device",
    protocol: 3,
    composer: false,
    lightSettings: true,
    capabilities: V3_CAPS,
    wantIndex: true,
    indexRevision: indexRev,
    subscribeFile: "s1.jsonl",
    lastEpoch: manager.epoch,
    lastSeq: 0,
  }, "ph-grace-001");
  const resumed = await decodeSent(socket, key);
  const resumedReady = resumed.find((m) => m.payload.type === "device_ready");
  assert.ok(resumedReady);
  assert.equal("composer" in resumedReady.payload, false, "composer:false must omit composer from device_ready");
  assert.equal("seq" in resumedReady.payload, false, "device_ready must not advance seq ahead of tryReplay");
  assert.equal(resumedReady.payload.headSeq, seqBeforeReconnect);
  assert.equal(manager.seq, seqBeforeReconnect, "hello_device must not advance global seq");
  assert.equal(resumed.some((m) => m.payload.type === "session_snapshot"), false, "grace-window reconnect must replay outbox instead of full snapshot");
  const replayedSeqs = resumed.filter((m) => typeof m.payload.seq === "number").map((m) => m.payload.seq);
  assert.deepEqual(replayedSeqs, Array.from({ length: seqBeforeReconnect }, (_, i) => i + 1), "replayed seqs must be strictly contiguous starting at 1");
  assert.ok(resumed.some((m) => m.payload.type === "events" && JSON.stringify(m.payload.events).includes("切屏期间的增量回复")));
  assert.ok(resumed.some((m) => m.payload.type === "session_meta_update" && m.payload.title === "已更新标题"));
  // 20s < 30s navCacheTtlMs: no redundant getNavigation() disk scan!
  assert.equal(navCalls, 1);

  // 6. Cache invalidation works immediately via notifySessionsChanged, and TTL expires past 30s.
  manager.notifySessionsChanged();
  await manager.readNavigation();
  assert.equal(navCalls, 2);
  now += 29_000;
  await manager.readNavigation();
  assert.equal(navCalls, 2, "within 30s TTL must reuse navCache");
  now += 2_000;
  await manager.readNavigation();
  assert.equal(navCalls, 3, "past 30s TTL must refresh navCache");

  // 7. Grace window cap (MAX_RECENT_WATCH_FILES = 32) and cleanup on stopPairing/shutdown.
  for (let i = 0; i < 40; i += 1) {
    manager.rememberRecentWatch(`cap-${i}.jsonl`, V3_CAPS);
  }
  assert.equal(manager.recentWatchExpiry.size, 32);
  assert.equal(manager.isRecentlyWatched("cap-0.jsonl"), false);
  assert.equal(manager.isRecentlyWatched("cap-39.jsonl"), true);

  manager.stopPairing();
  assert.equal(manager.recentWatchExpiry.size, 0);
  assert.equal(manager.recentWatchTimer, null);

  // 8. Verify remote-services.js configures navCacheTtlMs: 30000.
  const fs = require("node:fs");
  const path = require("node:path");
  const servicesSrc = fs.readFileSync(path.join(__dirname, "..", "src", "main", "remote-services.js"), "utf8");
  assert.match(servicesSrc, /navCacheTtlMs:\s*30000/);
});

test("verifier edge cases: composer:false across Desktop restart, syncHead + snapshot headSeq on non-replay reconnect, and request_index lastEpoch guard", async () => {
  FakeSocket.instances.length = 0;
  let now = 100_000;
  const manager = new RemoteControlManager({
    configStore: store(),
    now: () => now,
    navCacheTtlMs: 30_000,
    sendToRenderer: () => {},
    getProjects: () => ["D:/repo"],
    composerDefaults: () => ({
      model: { provider: "antigravity-acp", id: "gemini-4-neon", name: "Gemini 4 Neon", reasoning: true, levels: ["low", "high"] },
      models: [{ provider: "antigravity-acp", id: "gemini-4-neon", name: "Gemini 4 Neon", reasoning: true, levels: ["low", "high"] }],
      effort: "high",
      levels: ["low", "high"],
    }),
    prepareRemoteSession: async () => ({ file: "new.jsonl", cwd: "D:/repo", backend: "antigravity-acp", bundle: { cwd: "D:/repo", state: { sessionFile: "new.jsonl" }, messages: [] } }),
    getNavigation: async () => ({
      projects: ["D:/repo"],
      sessions: [{ file: "s1.jsonl", cwd: "D:/repo", name: "边界验证", backend: "antigravity-acp", mtime: 100 }],
    }),
    listedSession: async (file) => (file === "s1.jsonl"
      ? { file: "s1.jsonl", cwd: "D:/repo", name: "边界验证", backend: "antigravity-acp", mtime: 100 }
      : null),
    channelStates: () => [{ file: "s1.jsonl", cwd: "D:/repo", backend: "antigravity-acp", busy: false, pendingUi: false, dead: false }],
    pendingUiByFile: () => new Map(),
    getSessionPendingUi: () => [],
    isSessionPooled: () => false,
    readInitialPage: async () => ({
      messages: [{ role: "user", content: "hi", timestamp: 1 }],
      cursor: { position: 0, leafId: null },
      hasMore: false,
      total: 1,
      remaining: 0,
    }),
    readSessionHeader: async () => ({ cwd: "D:/repo", backend: "antigravity-acp" }),
    mountSession: async (file) => ({
      cwd: "D:/repo",
      state: { sessionFile: file, backend: "antigravity-acp", isStreaming: false },
      messages: [{ role: "user", content: "hi", timestamp: 1 }],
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
    devices: [{ role: "desktop", deviceId: "desktop" }, { role: "mobile", deviceId: "ph-edge-001" }],
  }));

  // 1. Cross-restart reconnect (composer: false + stale lastEpoch) MUST still send fresh composer AND syncHead: true,
  // and fastPreview ephemeral session_snapshot MUST carry headSeq.
  socket.sent.length = 0;
  await sendPhone(manager, key, {
    type: "hello_device",
    protocol: 3,
    composer: false,
    lightSettings: true,
    capabilities: V3_CAPS,
    wantIndex: true,
    subscribeFile: "s1.jsonl",
    lastEpoch: "old-desktop-epoch",
    lastSeq: 42,
  }, "ph-edge-001");
  const restartBatch = await decodeSent(socket, key);
  const restartReady = restartBatch.find((m) => m.payload.type === "device_ready");
  assert.ok(restartReady.payload.composer?.models?.length === 1, "cross-restart composer:false must include fresh composer");
  assert.equal(restartReady.payload.syncHead, true, "non-replay hello must set syncHead:true");
  const previewSnap = restartBatch.find((m) => m.payload.type === "session_snapshot");
  assert.ok(previewSnap);
  assert.equal(previewSnap.payload.headSeq, manager.seq, "fastPreview snapshot must carry headSeq");
  const currentRev = restartBatch.find((m) => m.payload.type === "session_index").payload.index.revision;

  // Web client (composer omitted / undefined) must NOT receive composer even with mismatched lastEpoch.
  socket.sent.length = 0;
  await sendPhone(manager, key, { type: "hello_device", lightSettings: true }, "web-no-composer");
  const webReady = (await decodeSent(socket, key)).find((m) => m.payload.type === "device_ready");
  assert.equal("composer" in webReady.payload, false, "omitted composer must remain omitted");

  // 2. Advance seq, then reconnect same-epoch with empty subscribeFile -> syncHead: true + headSeq === manager.seq.
  await manager.publish({ type: "events", file: "s1.jsonl", events: [{ type: "agent_settled" }] });
  const headAfterEvent = manager.seq;
  socket.sent.length = 0;
  await sendPhone(manager, key, {
    type: "hello_device",
    protocol: 3,
    composer: false,
    lightSettings: true,
    capabilities: V3_CAPS,
    wantIndex: true,
    indexRevision: currentRev,
    lastEpoch: manager.epoch,
    lastSeq: 0,
  }, "ph-edge-001");
  const noSubReady = (await decodeSent(socket, key)).find((m) => m.payload.type === "device_ready");
  assert.equal("composer" in noSubReady.payload, false, "same-epoch composer:false must omit composer");
  assert.equal(noSubReady.payload.syncHead, true, "same-epoch reconnect without subscribeFile must set syncHead:true");
  assert.equal(noSubReady.payload.headSeq, headAfterEvent);

  // 3. Same-epoch reconnect with subscribeFile where tryReplay fails (outbox overflow) -> fallback session_snapshot carries headSeq.
  manager.outbox = [];
  manager.bufferBytes = 0;
  manager.isSessionPooled = () => true;
  socket.sent.length = 0;
  await sendPhone(manager, key, {
    type: "hello_device",
    protocol: 3,
    composer: false,
    lightSettings: true,
    capabilities: V3_CAPS,
    wantIndex: true,
    indexRevision: currentRev,
    subscribeFile: "s1.jsonl",
    lastEpoch: manager.epoch,
    lastSeq: 0,
  }, "ph-edge-001");
  const overflowBatch = await decodeSent(socket, key);
  const overflowReady = overflowBatch.find((m) => m.payload.type === "device_ready");
  assert.equal(overflowReady.payload.syncHead, undefined, "willTryReplay path leaves syncHead unset on device_ready");
  const fallbackSnap = overflowBatch.find((m) => m.payload.type === "session_snapshot" && m.payload.file === "s1.jsonl");
  assert.ok(fallbackSnap, "outbox overflow must fall back to session_snapshot");
  assert.equal(fallbackSnap.payload.headSeq, headAfterEvent, "fallback ephemeral session_snapshot must carry headSeq");

  // 4. request_index respects lastEpoch: matching epoch -> session_index_unchanged; stale epoch -> full session_index.
  socket.sent.length = 0;
  await sendPhone(manager, key, {
    type: "request_index",
    indexRevision: currentRev,
    lastEpoch: manager.epoch,
  }, "ph-edge-001");
  const sameEpochIdx = await decodeSent(socket, key);
  assert.ok(sameEpochIdx.some((m) => m.payload.type === "session_index_unchanged" && m.payload.revision === currentRev));

  socket.sent.length = 0;
  await sendPhone(manager, key, {
    type: "request_index",
    indexRevision: currentRev,
    lastEpoch: "stale-epoch",
  }, "ph-edge-001");
  const staleEpochIdx = await decodeSent(socket, key);
  assert.equal(staleEpochIdx.some((m) => m.payload.type === "session_index_unchanged"), false);
  assert.ok(staleEpochIdx.some((m) => m.payload.type === "session_index"));

  manager.stopPairing();
});
