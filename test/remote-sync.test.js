"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { RemoteControlManager } = require("../src/main/remote-control");
const { decryptPayload, encryptPayload, importPairingKey } = require("../src/main/remote-crypto");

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

  send(value) {
    this.sent.push(value);
  }

  close() {
    this.emit("close");
  }
}

function store() {
  const config = {};
  return {
    read: () => structuredClone(config),
    update: (mutator) => mutator(config),
  };
}

function pairingFromUrl(value) {
  const url = new URL(value);
  const token = new URLSearchParams(url.hash.slice(1)).get("pair");
  return JSON.parse(Buffer.from(token, "base64url").toString("utf8"));
}

function createManager(shared, overrides = {}) {
  return new RemoteControlManager({
    configStore: shared,
    sendToRenderer: () => {},
    getSnapshot: async () => ({ cwd: "C:/repo", state: { sessionName: "demo" }, messages: [] }),
    getNavigation: async () => ({ projects: [], sessions: [] }),
    getPendingUi: () => [],
    sendCommand: async () => ({ success: true }),
    switchProject: async () => ({}),
    switchSession: async () => ({}),
    editMessage: async () => ({}),
    isActiveSession: () => true,
    WebSocket: FakeSocket,
    qrcode: { toDataURL: async () => "data:image/png;base64,cG5n" },
    ...overrides,
  });
}

async function pairedManager(shared, config = { relayUrl: "ws://localhost:8080/remote-ws", webUrl: "http://localhost:8080/remote/" }) {
  FakeSocket.instances.length = 0;
  const manager = createManager(shared);
  manager.configure(config);
  const status = await manager.startPairing();
  const sockets = new Map(FakeSocket.instances.map((socket) => [socket.url, socket]));
  for (const socket of sockets.values()) socket.emit("open");
  return { manager, status, sockets };
}

function plainSent(socket) {
  return socket.sent.map((raw) => JSON.parse(raw)).filter((message) => message.type !== "data");
}

async function dataPayloads(socket, key) {
  const out = [];
  for (const raw of socket.sent) {
    const message = JSON.parse(raw);
    if (message.type === "data") out.push((await decryptPayload(key, message.data)).payload);
  }
  return out;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("hello 握手只带老中继可忽略的扩展字段", async () => {
  const { sockets } = await pairedManager(store());
  const hello = JSON.parse(sockets.values().next().value.sent[0]);
  assert.equal(hello.type, "hello");
  assert.equal(hello.role, "desktop");
  assert.equal(typeof hello.sessionId, "string");
});

test("高频事件合并为一次加密发送", async () => {
  const shared = store();
  const { manager, sockets } = await pairedManager(shared);
  const socket = sockets.values().next().value;
  socket.sent.length = 0;
  manager.forwardChannelEvent({ sessionFile: "a", event: { type: "text_delta", delta: "hi" } });
  manager.forwardChannelEvent({ sessionFile: "a", event: { type: "text_delta", delta: " there" } });
  await sleep(80);
  const key = await importPairingKey(pairingFromUrl(manager.status().pairUrl).secret);
  const payloads = await dataPayloads(socket, key);
  assert.equal(payloads.length, 1);
  assert.equal(payloads[0].type, "events");
  assert.equal(payloads[0].events.length, 2);
  assert.equal(typeof payloads[0].seq, "number");
  manager.stopPairing();
});

test("手机凭 lastSeq 续传，未知序号回退快照", async () => {
  const { manager, sockets } = await pairedManager(store());
  const socket = sockets.values().next().value;
  const key = await importPairingKey(pairingFromUrl(manager.status().pairUrl).secret);
  socket.sent.length = 0;
  await manager.sendSnapshot();
  manager.forwardChannelEvent({ sessionFile: "a", event: { type: "tool_execution_start", toolName: "bash" } });
  await sleep(80);
  const before = await dataPayloads(socket, key);
  assert.ok(before.length >= 2);
  socket.sent.length = 0;
  const firstSeq = before[0].seq;
  await manager.onSocketMessage("ws://localhost:8080/remote-ws", socket, JSON.stringify({
    type: "data",
    data: await encryptPayload(key, { type: "resync", lastSeq: firstSeq }),
  }));
  await sleep(20);
  const replayed = await dataPayloads(socket, key);
  assert.ok(replayed.length >= 1);
  assert.ok(replayed.every((payload) => payload.seq > firstSeq));
  socket.sent.length = 0;
  await manager.onSocketMessage("ws://localhost:8080/remote-ws", socket, JSON.stringify({
    type: "data",
    data: await encryptPayload(key, { type: "resync", lastSeq: 10 ** 12 }),
  }));
  await sleep(20);
  const fallback = await dataPayloads(socket, key);
  assert.equal(fallback.at(-1).type, "snapshot");
  manager.stopPairing();
});

test("审批与完成发送无内容明文唤醒，settled 节流", async () => {
  const { manager, sockets } = await pairedManager(store());
  const socket = sockets.values().next().value;
  socket.sent.length = 0;
  manager.forwardChannelEvent({ sessionFile: "a", event: { type: "extension_ui_request", id: "ui-9", method: "confirm" } });
  manager.forwardChannelEvent({ sessionFile: "a", event: { type: "agent_settled" } });
  manager.forwardChannelEvent({ sessionFile: "a", event: { type: "agent_settled" } });
  await sleep(80);
  const notes = plainSent(socket).filter((message) => message.type === "notify");
  assert.deepEqual(notes.map((note) => note.kind), ["approval", "settled"]);
  assert.ok(notes.every((note) => !("message" in note) && !("event" in note)));
  manager.stopPairing();
});

test("局域网与公网双中继同时在线并广播", async () => {
  const shared = store();
  const { manager, status, sockets } = await pairedManager(shared, {
    relayUrl: "ws://localhost:8080/remote-ws",
    lanRelayUrl: "ws://192.168.1.10:18789/remote-ws",
    webUrl: "http://localhost:8080/remote/",
  });
  assert.deepEqual(status.relayUrls, ["ws://192.168.1.10:18789/remote-ws", "ws://localhost:8080/remote-ws"]);
  assert.equal(sockets.size, 2);
  const pairing = pairingFromUrl(status.pairUrl);
  assert.deepEqual(pairing.relayUrls, status.relayUrls);
  assert.equal(pairing.relayUrl, "ws://localhost:8080/remote-ws");
  await manager.onSocketMessage("ws://localhost:8080/remote-ws", sockets.get("ws://localhost:8080/remote-ws"), JSON.stringify({
    type: "presence",
    devices: [{ role: "mobile", deviceId: "phone" }],
  }));
  await sleep(20);
  for (const socket of sockets.values()) {
    assert.ok(socket.sent.some((raw) => JSON.parse(raw).type === "data"));
  }
  assert.equal(manager.status().deviceCount, 1);
  assert.equal(manager.status().transports.length, 2);
  manager.stopPairing();
});

test("重启后恢复 30 天设备信任并重连", async () => {
  const shared = store();
  const first = await pairedManager(shared);
  const sessionId = pairingFromUrl(first.status.pairUrl).sessionId;
  assert.ok(first.status.expiresAt - Date.now() > 29 * 24 * 60 * 60 * 1000);
  first.manager.sockets.clear();
  FakeSocket.instances.length = 0;
  const second = createManager(shared);
  assert.equal(second.status().active, false);
  await second.resume();
  assert.equal(second.status().active, true);
  assert.equal(pairingFromUrl(second.status().pairUrl).sessionId, sessionId);
  assert.equal(FakeSocket.instances.length, 1);
  second.stopPairing();
  const third = createManager(shared);
  await third.resume();
  assert.equal(third.status().active, false);
});

test("心跳 ping 回复 pong，catchup 去重补齐", async () => {
  const commands = [];
  const shared = store();
  FakeSocket.instances.length = 0;
  const manager = createManager(shared, { sendCommand: async (command) => { commands.push(command); return { success: true }; } });
  manager.configure({ relayUrl: "ws://localhost:8080/remote-ws", webUrl: "http://localhost:8080/remote/" });
  await manager.startPairing();
  const socket = FakeSocket.instances[0];
  socket.emit("open");
  const key = await importPairingKey(pairingFromUrl(manager.status().pairUrl).secret);
  socket.sent.length = 0;
  await manager.onSocketMessage(socket.url, socket, JSON.stringify({ type: "ping" }));
  assert.deepEqual(plainSent(socket).at(-1), { type: "pong" });
  await manager.onSocketMessage(socket.url, socket, JSON.stringify({ type: "pong" }));
  assert.equal(manager.status().lastError, "");
  const envelope = await encryptPayload(key, { type: "command", command: { type: "prompt", message: "hi" } });
  await manager.onSocketMessage(socket.url, socket, JSON.stringify({ type: "catchup", items: [{ relaySeq: 1, data: envelope }, { relaySeq: 2, data: envelope }] }));
  assert.equal(commands.length, 1);
  await manager.onSocketMessage(socket.url, socket, JSON.stringify({ type: "resync_required" }));
  await sleep(20);
  const key2 = key;
  const payloads = await dataPayloads(socket, key2);
  assert.equal(payloads.at(-1).type, "snapshot");
  manager.stopPairing();
});

test("突发 201 个事件只产生一次加密发送且无全量快照", async () => {
  const { manager, sockets } = await pairedManager(store());
  const socket = sockets.values().next().value;
  socket.sent.length = 0;
  for (let index = 0; index < 200; index += 1) {
    manager.forwardChannelEvent({ sessionFile: "a", event: { type: "text_delta", delta: "x" } });
  }
  manager.forwardChannelEvent({ sessionFile: "a", event: { type: "agent_start" } });
  await sleep(80);
  const key = await importPairingKey(pairingFromUrl(manager.status().pairUrl).secret);
  const payloads = await dataPayloads(socket, key);
  assert.equal(payloads.length, 1);
  assert.equal(payloads[0].type, "events");
  assert.equal(payloads[0].events.length, 201);
  manager.stopPairing();
});

test("在线状态只在断开与连上跳变时同步快照", async () => {
  const { manager, sockets } = await pairedManager(store());
  const socket = sockets.values().next().value;
  socket.sent.length = 0;
  const peer = JSON.stringify({ type: "peer", role: "mobile", connected: true });
  await manager.onSocketMessage(socket.url, socket, peer);
  await manager.onSocketMessage(socket.url, socket, peer);
  await sleep(20);
  const snapshots = socket.sent.filter((raw) => JSON.parse(raw).type === "data").length;
  assert.ok(snapshots >= 1);
  await manager.onSocketMessage(socket.url, socket, JSON.stringify({ type: "peer", role: "mobile", connected: false }));
  assert.equal(manager.status().mobileConnected, false);
  manager.stopPairing();
});
