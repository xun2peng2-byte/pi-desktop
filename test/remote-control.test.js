"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { RemoteControlManager, normalizeEndpoint, remoteCommand } = require("../src/main/remote-control");
const { decodeBase64Url, decryptPayload, encryptPayload, importPairingKey } = require("../src/main/remote-crypto");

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
  const token = new URL(value).hash.slice("#pair=".length);
  return JSON.parse(Buffer.from(decodeURIComponent(token), "base64url").toString("utf8"));
}

test("remote endpoints require secure transport outside localhost", () => {
  assert.equal(normalizeEndpoint("wss://relay.example/remote-ws", "relay"), "wss://relay.example/remote-ws");
  assert.equal(normalizeEndpoint("http://localhost:8080/remote/", "web"), "http://localhost:8080/remote/");
  assert.equal(normalizeEndpoint("http://localhost:8080/remote", "web"), "http://localhost:8080/remote/");
  assert.throws(() => normalizeEndpoint("ws://relay.example/remote-ws", "relay"), /HTTPS\/WSS/);
  assert.throws(() => normalizeEndpoint("http://relay.example/remote/", "web"), /HTTPS\/WSS/);
});

test("remote commands only allow prompts, abort, and pending extension responses", () => {
  const pending = new Map([["ui-1", {}]]);
  assert.deepEqual(remoteCommand({ type: "prompt", message: "hello" }, pending), { type: "prompt", message: "hello" });
  assert.deepEqual(remoteCommand({ type: "abort" }, pending), { type: "abort" });
  assert.deepEqual(
    remoteCommand({ type: "extension_ui_response", id: "ui-1", confirmed: true }, pending),
    { type: "extension_ui_response", id: "ui-1", confirmed: true }
  );
  assert.throws(() => remoteCommand({ type: "bash", command: "whoami" }, pending), /不被允许/);
  assert.throws(() => remoteCommand({ type: "extension_ui_response", id: "unknown", confirmed: true }, pending), /不被允许/);
});

test("RemoteControlManager pairs, encrypts snapshots, forwards events, and executes validated commands", async () => {
  FakeSocket.instances.length = 0;
  const commands = [];
  const snapshots = [{ cwd: "C:/repo", state: { sessionName: "demo" }, messages: [] }];
  const manager = new RemoteControlManager({
    configStore: store(),
    sendToRenderer: () => {},
    getSnapshot: async () => snapshots[0],
    sendCommand: async (command) => {
      commands.push(command);
      return { success: true, data: { accepted: true } };
    },
    isActiveSession: (file) => file === "active.jsonl",
    WebSocket: FakeSocket,
    qrcode: { toString: async () => "<svg></svg>" },
  });
  const started = await manager.configure({ relayUrl: "ws://localhost:8080/remote-ws", webUrl: "http://localhost:8080/remote/" });
  assert.equal(started.configured, true);
  const paired = await manager.startPairing();
  const socket = FakeSocket.instances[0];
  const pairing = pairingFromUrl(paired.pairUrl);
  const key = await importPairingKey(pairing.secret);
  socket.emit("open");
  await manager.onMessage(JSON.stringify({ type: "peer", role: "mobile", connected: true }));
  const snapshotEnvelope = JSON.parse(socket.sent.at(-1)).data;
  assert.deepEqual((await decryptPayload(key, snapshotEnvelope)).payload, {
    type: "snapshot",
    bundle: snapshots[0],
    interactions: [],
  });

  const prompt = await encryptPayload(key, { type: "command", command: { type: "prompt", message: "hello from phone" } });
  await manager.onMessage(JSON.stringify({ type: "data", data: prompt }));
  assert.deepEqual(commands, [{ type: "prompt", message: "hello from phone" }]);

  manager.forwardChannelEvent({ sessionFile: "active.jsonl", event: { type: "extension_ui_request", id: "ui-1", method: "confirm" } });
  await new Promise((resolve) => setImmediate(resolve));
  const response = await encryptPayload(key, { type: "command", command: { type: "extension_ui_response", id: "ui-1", confirmed: true } });
  await manager.onMessage(JSON.stringify({ type: "data", data: response }));
  assert.deepEqual(commands.at(-1), { type: "extension_ui_response", id: "ui-1", confirmed: true });

  manager.stopPairing();
  assert.equal(manager.status().active, false);
});

