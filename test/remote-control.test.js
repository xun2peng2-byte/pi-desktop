"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { RemoteControlManager, normalizeEndpoint, remoteCommand, validateRemoteAction } = require("../src/main/remote-control");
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
  const url = new URL(value);
  const token = url.searchParams.get("pair") || new URLSearchParams(url.hash.slice(1)).get("pair");
  return JSON.parse(Buffer.from(token, "base64url").toString("utf8"));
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
  let qrOptions = null;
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
    qrcode: {
      toDataURL: async (_url, options) => {
        qrOptions = options;
        return "data:image/png;base64,cG5n";
      },
    },
  });
  const started = await manager.configure({ relayUrl: "ws://localhost:8080/remote-ws", webUrl: "http://localhost:8080/remote/" });
  assert.equal(started.configured, true);
  const paired = await manager.startPairing();
  assert.match(paired.qrDataUrl, /^data:image\/png;base64,/);
  assert.deepEqual(qrOptions, {
    margin: 4,
    width: 320,
    color: { dark: "#000000ff", light: "#ffffffff" },
  });
  assert.match(new URL(paired.pairUrl).hash, /^#pair=/);
  assert.equal(new URL(paired.pairUrl).searchParams.has("pair"), false);
  const socket = FakeSocket.instances[0];
  const pairing = pairingFromUrl(paired.pairUrl);
  const key = await importPairingKey(pairing.secret);
  socket.emit("open");
  await manager.onMessage(JSON.stringify({ type: "peer", role: "mobile", connected: true }));
  const snapshotEnvelope = JSON.parse(socket.sent.at(-1)).data;
  const snapshot = (await decryptPayload(key, snapshotEnvelope)).payload;
  assert.equal(snapshot.type, "snapshot");
  assert.deepEqual(snapshot.bundle, snapshots[0]);
  assert.deepEqual(snapshot.navigation, { projects: [], sessions: [] });
  assert.deepEqual(snapshot.interactions, []);
  assert.equal(typeof snapshot.seq, "number");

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

test("remote navigation is restricted to the desktop whitelist and edits through a current user selector", () => {
  const navigation = {
    projects: ["C:/repo"],
    sessions: [{ file: "C:/repo/.jsonl", cwd: "C:/repo", title: "demo" }],
  };
  const bundle = { messages: [{ role: "user", __historyEntryId: "entry-1", content: [{ type: "text", text: "old" }] }] };
  assert.deepEqual(validateRemoteAction({ type: "switch_project", cwd: "C:/repo" }, navigation, bundle), { type: "switch_project", cwd: "C:/repo" });
  assert.deepEqual(validateRemoteAction({ type: "switch_session", file: "C:/repo/.jsonl" }, navigation, bundle), { type: "switch_session", file: "C:/repo/.jsonl" });
  assert.deepEqual(validateRemoteAction({ type: "edit_message", entryId: "entry-1", message: "new" }, navigation, bundle), {
    type: "edit_message", selector: { entryId: "entry-1", rawText: "old" }, message: "new",
  });
  assert.throws(() => validateRemoteAction({ type: "switch_project", cwd: "C:/other" }, navigation, bundle), /不在桌面项目列表/);
  assert.throws(() => validateRemoteAction({ type: "switch_session", file: "C:/other/.jsonl" }, navigation, bundle), /不在桌面会话列表/);
  assert.throws(() => validateRemoteAction({ type: "edit_message", entryId: "forged", message: "new" }, navigation, bundle), /不在当前会话/);
  // 新建会话：不带 cwd 表示「桌面当前项目」，带了就同样受项目白名单约束。
  assert.deepEqual(validateRemoteAction({ type: "new_session" }, navigation, bundle), { type: "new_session", cwd: "" });
  assert.deepEqual(validateRemoteAction({ type: "new_session", cwd: "C:/repo" }, navigation, bundle), { type: "new_session", cwd: "C:/repo" });
  assert.throws(() => validateRemoteAction({ type: "new_session", cwd: "C:/other" }, navigation, bundle), /不在桌面项目列表/);
  // 读文件始终绑定一个会话：项目目录由桌面的会话清单决定，手机说了不算。
  assert.deepEqual(
    validateRemoteAction({ type: "read_file", file: "C:/repo/.jsonl", path: "src/app.js" }, navigation, bundle),
    { type: "read_file", file: "C:/repo/.jsonl", path: "src/app.js", cwd: "C:/repo" }
  );
  assert.throws(
    () => validateRemoteAction({ type: "read_file", file: "C:/other/.jsonl", path: "a.js" }, navigation, bundle),
    /不在桌面会话列表/
  );
  assert.throws(
    () => validateRemoteAction({ type: "read_file", file: "C:/repo/.jsonl", path: "  " }, navigation, bundle),
    /远程文件路径无效/
  );
  assert.deepEqual(validateRemoteAction({ type: "download_file", file: "C:/repo/.jsonl", path: "big.bin", offset: 0, expectedSize: 2097152, expectedMtime: 123 }, navigation, bundle),
    { type: "download_file", file: "C:/repo/.jsonl", path: "big.bin", cwd: "C:/repo", offset: 0, expectedSize: 2097152, expectedMtime: 123 });
  assert.throws(() => validateRemoteAction({ type: "download_file", file: "C:/other/.jsonl", path: "big.bin", offset: 0, expectedSize: 1, expectedMtime: 1 }, navigation, bundle), /不在桌面会话列表/);
  assert.throws(() => validateRemoteAction({ type: "download_file", file: "C:/repo/.jsonl", path: "big.bin", offset: -1, expectedSize: 1, expectedMtime: 1 }, navigation, bundle), /下载位置/);
});

test("remote navigation commands dispatch only validated desktop callbacks", async () => {
  FakeSocket.instances.length = 0;
  const calls = [];
  const bundle = { cwd: "C:/repo", state: { sessionFile: "C:/repo/one.jsonl" }, messages: [{ role: "user", __historyEntryId: "entry-1", content: [{ type: "text", text: "old" }] }] };
  const manager = new RemoteControlManager({
    configStore: store(), sendToRenderer: () => {}, getSnapshot: async () => bundle,
    getNavigation: async () => ({ projects: ["C:/repo"], sessions: [{ file: "C:/repo/one.jsonl", cwd: "C:/repo" }] }),
    getPendingUi: () => [], sendCommand: async () => ({ success: true }),
    switchProject: async (cwd) => calls.push(["project", cwd]),
    switchSession: async (file) => calls.push(["session", file]),
    newSession: async () => calls.push(["new", "C:/repo"]),
    editMessage: async (input) => calls.push(["edit", input]),
    isActiveSession: () => true, WebSocket: FakeSocket,
    qrcode: { toDataURL: async () => "data:image/png;base64,cG5n" },
  });
  manager.configure({ relayUrl: "ws://localhost:8080/remote-ws", webUrl: "http://localhost:8080/remote/" });
  const paired = await manager.startPairing();
  const socket = FakeSocket.instances[0];
  socket.emit("open");
  const key = await importPairingKey(pairingFromUrl(paired.pairUrl).secret);
  for (const command of [
    { type: "switch_project", cwd: "C:/repo" },
    { type: "switch_session", file: "C:/repo/one.jsonl" },
    { type: "new_session", cwd: "C:/repo" },
    { type: "edit_message", entryId: "entry-1", message: "new" },
  ]) {
    await manager.onMessage(JSON.stringify({ type: "data", data: await encryptPayload(key, { type: "command", command }) }));
  }
  assert.deepEqual(calls, [
    ["project", "C:/repo"], ["session", "C:/repo/one.jsonl"],
    // 新建会话先切到目标项目，再开一轮空会话。
    ["project", "C:/repo"], ["new", "C:/repo"],
    ["edit", { type: "edit_message", selector: { entryId: "entry-1", rawText: "old" }, message: "new" }],
  ]);
  manager.stopPairing();
});

test("桌面每次运行都换一个代际标记，手机据此重置序号游标", async () => {
  FakeSocket.instances.length = 0;
  const make = () => new RemoteControlManager({
    configStore: store(), sendToRenderer: () => {}, getSnapshot: async () => ({ messages: [] }),
    getNavigation: async () => ({ projects: [], sessions: [] }),
    getPendingUi: () => [], sendCommand: async () => ({ success: true }),
    switchProject: async () => {}, switchSession: async () => {}, editMessage: async () => {},
    isActiveSession: () => true, WebSocket: FakeSocket,
    qrcode: { toDataURL: async () => "data:image/png;base64,cG5n" },
  });
  const first = make();
  const second = make();
  assert.notEqual(first.epoch, second.epoch);

  first.configure({ relayUrl: "ws://localhost:8080/remote-ws", webUrl: "http://localhost:8080/remote/" });
  const paired = await first.startPairing();
  const socket = FakeSocket.instances[0];
  socket.emit("open");
  const key = await importPairingKey(pairingFromUrl(paired.pairUrl).secret);
  socket.sent.length = 0;
  await first.publish({ type: "session_index", index: { projects: [], sessions: [] } });
  const sent = socket.sent.map((raw) => JSON.parse(raw)).filter((message) => message.type === "data");
  const payload = (await decryptPayload(key, sent[0].data)).payload;
  assert.equal(payload.epoch, first.epoch);
  assert.equal(payload.seq, 1);
  first.stopPairing();
});

test("手机每次问好都把配对有效期往后推，用着就不会被要求重新扫码", async () => {
  FakeSocket.instances.length = 0;
  let now = Date.UTC(2026, 0, 1);
  const configStore = store();
  const manager = new RemoteControlManager({
    configStore, sendToRenderer: () => {}, getSnapshot: async () => ({ messages: [] }),
    getNavigation: async () => ({ projects: [], sessions: [] }),
    getPendingUi: () => [], sendCommand: async () => ({ success: true }),
    switchProject: async () => {}, switchSession: async () => {}, editMessage: async () => {},
    isActiveSession: () => true, WebSocket: FakeSocket, now: () => now,
    qrcode: { toDataURL: async () => "data:image/png;base64,cG5n" },
  });
  manager.configure({ relayUrl: "ws://localhost:8080/remote-ws", webUrl: "http://localhost:8080/remote/" });
  await manager.startPairing();
  FakeSocket.instances[0].emit("open");
  const first = manager.pairing.expiresAt;

  // 还早得很，不必续。
  now += 24 * 60 * 60 * 1000;
  manager.handleDeviceHello({ deviceId: "ph-abcdefghijkl", name: "iPhone", platform: "Safari" });
  assert.equal(manager.pairing.expiresAt, first);

  // 过了大半个有效期再问好，就续满并落盘。
  now += 25 * 24 * 60 * 60 * 1000;
  manager.handleDeviceHello({ deviceId: "ph-abcdefghijkl", name: "iPhone", platform: "Safari" });
  assert.ok(manager.pairing.expiresAt > first);
  assert.equal(configStore.read().remoteControl.pairing.expiresAt, manager.pairing.expiresAt);
  manager.stopPairing();
});

test("关窗和退出只断开传输，重启后同一配对密钥可恢复；显式关闭才清除密钥", async () => {
  FakeSocket.instances.length = 0;
  const configStore = store();
  const make = () => new RemoteControlManager({
    configStore, WebSocket: FakeSocket, sendToRenderer: () => {},
    qrcode: { toDataURL: async () => "data:image/png;base64,cG5n" },
  });
  const first = make();
  first.configure({ relayUrl: "ws://localhost:8080/relay", webUrl: "http://localhost:8080/remote/" });
  const original = await first.startPairing();
  first.shutdown();
  first.shutdown(); // 窗口关闭与 before-quit 都可能调用
  assert.equal(first.status().active, false);
  assert.ok(configStore.read().remoteControl.pairing);
  const second = make();
  const resumed = await second.resume();
  assert.equal(resumed.active, true);
  assert.equal(pairingFromUrl(resumed.pairUrl).secret, pairingFromUrl(original.pairUrl).secret);
  second.stopPairing();
  assert.equal(configStore.read().remoteControl.pairing, null);
});

test("多个中继的在线人数独立计数，一个中继报零不会抹去另一边的订阅", async () => {
  FakeSocket.instances.length = 0;
  const manager = new RemoteControlManager({
    configStore: store(), WebSocket: FakeSocket, sendToRenderer: () => {},
    getSnapshot: async () => ({ messages: [] }), getNavigation: async () => ({ sessions: [{ file: "one", cwd: "C:/repo" }] }),
    qrcode: { toDataURL: async () => "data:image/png;base64,cG5n" },
  });
  manager.configure({ relayUrl: "ws://localhost:8080/public", lanRelayUrl: "ws://localhost:8080/lan", webUrl: "http://localhost:8080/remote/" });
  await manager.startPairing();
  const [lan, publicRelay] = FakeSocket.instances;
  lan.emit("open");
  publicRelay.emit("open");
  await manager.onSocketMessage(lan.url, lan, JSON.stringify({ type: "presence", devices: [{ role: "mobile" }] }));
  await manager.subscribe("phone", "one");
  await manager.onSocketMessage(publicRelay.url, publicRelay, JSON.stringify({ type: "presence", devices: [] }));
  assert.equal(manager.status().deviceCount, 1);
  assert.deepEqual(manager.status().watching, ["one"]);
  lan.emit("close");
  assert.equal(manager.status().deviceCount, 0);
  assert.deepEqual(manager.status().watching, []);
  manager.stopPairing();
});
