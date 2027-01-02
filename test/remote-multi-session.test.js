"use strict";

// 多会话远程控制：手机看到的是整台机器的会话，打开任意一个都不动桌面当前视图。
const assert = require("node:assert/strict");
const test = require("node:test");
const { RemoteControlManager, sessionCommand } = require("../src/main/remote-control");
const { RemoteSessionIndex } = require("../src/main/remote-sessions");
const { RemoteDeviceRegistry } = require("../src/main/remote-devices");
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
  const token = new URLSearchParams(new URL(value).hash.slice(1)).get("pair");
  return JSON.parse(Buffer.from(token, "base64url").toString("utf8"));
}


function harness(overrides = {}) {
  FakeSocket.instances.length = 0;
  const desktop = { active: "one.jsonl", mounted: [], commands: [], pendingByFile: new Map() };
  const bundles = {
    "one.jsonl": { cwd: "C:/repo", state: { sessionName: "主会话", sessionFile: "one.jsonl" }, messages: [] },
    "two.jsonl": { cwd: "C:/repo", state: { sessionName: "后台会话", sessionFile: "two.jsonl" }, messages: [] },
  };
  const manager = new RemoteControlManager({
    configStore: store(),
    sendToRenderer: () => {},
    getSnapshot: async () => bundles[desktop.active],
    getNavigation: async () => ({
      projects: ["C:/repo"],
      sessions: [
        { file: "one.jsonl", cwd: "C:/repo", name: "主会话", mtime: 20 },
        { file: "two.jsonl", cwd: "C:/repo", name: "后台会话", mtime: 10 },
      ],
    }),
    getPendingUi: () => desktop.pendingByFile.get(desktop.active) || [],
    getSessionPendingUi: (file) => desktop.pendingByFile.get(file) || [],
    pendingUiByFile: () => desktop.pendingByFile,
    channelStates: () => [
      { file: "one.jsonl", cwd: "C:/repo", busy: false, pendingUi: false, dead: false, active: desktop.active === "one.jsonl" },
      { file: "two.jsonl", cwd: "C:/repo", busy: false, pendingUi: false, dead: false, active: desktop.active === "two.jsonl" },
    ],
    // 无头挂载：返回快照但绝不改变 desktop.active。
    mountSession: async (file) => {
      desktop.mounted.push(file);
      return bundles[file] || null;
    },
    sendCommand: async (command) => {
      desktop.commands.push(command);
      return { success: true, data: { accepted: true } };
    },
    switchProject: async () => ({}),
    switchSession: async (file) => {
      desktop.active = file;
      return {};
    },
    editMessage: async () => ({}),
    isActiveSession: (file) => file === desktop.active,
    WebSocket: FakeSocket,
    qrcode: { toDataURL: async () => "data:image/png;base64,cG5n" },
    ...overrides,
  });
  return { manager, desktop, bundles };
}

async function paired(harnessed) {
  const { manager } = harnessed;
  manager.configure({ relayUrl: "ws://localhost:8080/remote-ws", webUrl: "http://localhost:8080/remote/" });
  const status = await manager.startPairing();
  const socket = FakeSocket.instances[0];
  socket.emit("open");
  const key = await importPairingKey(pairingFromUrl(status.pairUrl).secret);
  return { ...harnessed, socket, key, status };
}

async function payloads(socket, key) {
  const out = [];
  for (const raw of socket.sent) {
    const message = JSON.parse(raw);
    if (message.type === "data") out.push((await decryptPayload(key, message.data)).payload);
  }
  return out;
}

function plain(socket) {
  return socket.sent.map((raw) => JSON.parse(raw)).filter((message) => message.type !== "data");
}

async function fromPhone(manager, key, payload, deviceId = "ph-testdevice01") {
  const envelope = await encryptPayload(key, { deviceId, ...payload });
  await manager.onMessage(JSON.stringify({ type: "data", data: envelope }));
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("会话清单覆盖所有频道，待确认与运行中排在最前", async () => {
  const { manager, socket, key, desktop } = await paired(harness());
  desktop.pendingByFile.set("two.jsonl", [{ id: "ui-1", method: "confirm", title: "要继续吗" }]);
  await manager.publishIndex();
  const [index] = (await payloads(socket, key)).filter((payload) => payload.type === "session_index");
  const files = index.index.sessions.map((session) => session.file);
  assert.deepEqual(files, ["two.jsonl", "one.jsonl"]);
  assert.equal(index.index.sessions[0].state, "attention");
  assert.equal(index.index.sessions[0].project, "repo");
  assert.equal(index.index.activeFile, "one.jsonl");
  assert.equal(index.index.sessions[1].active, true);
  manager.stopPairing();
});

test("手机打开后台会话只做无头挂载，桌面当前会话不变", async () => {
  const { manager, socket, key, desktop } = await paired(harness());
  assert.equal(desktop.active, "one.jsonl");
  await fromPhone(manager, key, { type: "subscribe", file: "two.jsonl" });
  assert.deepEqual(desktop.mounted, ["two.jsonl"]);
  // 关键：订阅不会改变桌面正在显示的会话。
  assert.equal(desktop.active, "one.jsonl");
  const snapshot = (await payloads(socket, key)).find((payload) => payload.type === "session_snapshot");
  assert.equal(snapshot.file, "two.jsonl");
  assert.equal(snapshot.bundle.state.sessionName, "后台会话");
  assert.deepEqual(manager.status().watching, ["two.jsonl"]);
  manager.stopPairing();
});

test("后台会话的事件只在被订阅后才推流，并按会话分组", async () => {
  const { manager, socket, key } = await paired(harness());
  await manager.onMessage(JSON.stringify({ type: "peer", connected: true, role: "mobile" }));
  await fromPhone(manager, key, { type: "subscribe", file: "one.jsonl" });
  // 未订阅：事件只更新索引，不推流。
  manager.forwardChannelEvent({ sessionFile: "two.jsonl", event: { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "后台回答" }] } } });
  await sleep(60);
  assert.equal((await payloads(socket, key)).some((payload) => payload.type === "events"), false);

  await fromPhone(manager, key, { type: "subscribe", file: "two.jsonl" });
  socket.sent.length = 0;
  manager.forwardChannelEvent({ sessionFile: "two.jsonl", event: { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "订阅后的回答" }] } } });
  manager.forwardChannelEvent({ sessionFile: "one.jsonl", event: { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "当前会话的回答" }] } } });
  await sleep(80);
  const events = (await payloads(socket, key)).filter((payload) => payload.type === "events");
  const grouped = Object.fromEntries(events.map((payload) => [payload.file, payload.events.length]));
  assert.deepEqual(grouped, { "two.jsonl": 1, "one.jsonl": 1 });
  manager.stopPairing();
});

test("会话级命令按会话文件定向，不落到桌面当前频道", async () => {
  const { manager, socket, key, desktop } = await paired(harness());
  await fromPhone(manager, key, { type: "command", file: "two.jsonl", localId: "echo-1", command: { type: "prompt", message: "在后台会话里继续" } });
  assert.deepEqual(desktop.commands, [{ type: "prompt", message: "在后台会话里继续", __sessionFile: "two.jsonl", __clientMessageId: "echo-1" }]);
  assert.equal(desktop.active, "one.jsonl");
  const result = (await payloads(socket, key)).find((payload) => payload.type === "command_result");
  assert.equal(result.file, "two.jsonl");
  assert.equal(result.localId, "echo-1");
  assert.equal(result.response.success, true);
  manager.stopPairing();
});

test("会话级命令白名单：越权命令被拒绝并回报失败", async () => {
  const { manager, socket, key, desktop } = await paired(harness());
  await fromPhone(manager, key, { type: "command", file: "two.jsonl", command: { type: "bash", command: "rm -rf /" } });
  assert.deepEqual(desktop.commands, []);
  const result = (await payloads(socket, key)).find((payload) => payload.type === "command_result");
  assert.equal(result.response.success, false);
  assert.match(result.response.error, /不被允许/);
  manager.stopPairing();
});

test("手机开关完全权限：必须确认且已打开会话，运行中可撤销，并同步给手机", async () => {
  const saved = [];
  const h = harness({ setFullAccess: (enabled, confirmed) => {
    saved.push([enabled, confirmed]);
    h.bundles["two.jsonl"].state.fullAccess = enabled;
  } });
  const { manager, socket, key, desktop } = await paired(h);
  const set = (command) => fromPhone(manager, key, { type: "command", file: "two.jsonl", command: { type: "set_full_access", ...command } });
  const last = async (type) => (await payloads(socket, key)).filter((payload) => payload.type === type).at(-1);
  await manager.onMessage(JSON.stringify({ type: "peer", connected: true, role: "mobile" }));
  await set({ enabled: true, confirmed: true });
  assert.match((await last("command_result")).response.error, /打开目标会话/);
  await fromPhone(manager, key, { type: "subscribe", file: "two.jsonl" });
  assert.equal((await last("session_snapshot")).fullAccessSupported, true);
  assert.equal((await last("session_snapshot")).bundle.state.fullAccess, false);
  for (const bad of [{ enabled: true }, { enabled: "true", confirmed: true }]) {
    await set(bad);
    assert.equal((await last("command_result")).response.success, false);
  }
  assert.deepEqual(saved, []);
  h.bundles["two.jsonl"].state.isStreaming = true;
  for (const enabled of [true, false]) {
    await set({ enabled, confirmed: enabled });
    assert.equal((await last("command_result")).response.success, true);
    await sleep(30);
    assert.equal((await last("session_snapshot")).bundle.state.fullAccess, enabled);
  }
  assert.deepEqual(saved, [[true, true], [false, false]]);
  assert.deepEqual(desktop.commands, []);
  manager.stopPairing();
});

test("待确认响应必须命中该会话真实挂起的请求", async () => {
  const { manager, desktop } = await paired(harness());
  desktop.pendingByFile.set("two.jsonl", [{ id: "ui-9", method: "confirm" }]);
  assert.throws(() => sessionCommand({ type: "extension_ui_response", id: "ui-none", confirmed: true }, new Map()), /不被允许/);
  const allowed = sessionCommand({ type: "extension_ui_response", id: "ui-9", confirmed: true }, new Map([["ui-9", { id: "ui-9" }]]));
  assert.deepEqual(allowed, { type: "extension_ui_response", id: "ui-9", confirmed: true });
  manager.stopPairing();
});

test("撤销设备轮换共享密钥，旧手机无法伪造新设备重新接入", async () => {
  const { manager, socket, key, desktop, status } = await paired(harness());
  await fromPhone(manager, key, { type: "hello_device", deviceId: "ph-testdevice01", name: "iPhone", platform: "Safari" });
  const ready = (await payloads(socket, key)).find((payload) => payload.type === "device_ready");
  assert.equal(ready.device.name, "iPhone");
  assert.equal(manager.status().devices.length, 1);

  const revoked = manager.deviceAction("revoke", "ph-testdevice01");
  assert.equal(revoked.ok, true);
  assert.equal(revoked.requiresRePairing, true);
  assert.equal(manager.status().active, false);
  assert.equal(manager.status().devices[0].revoked, true);
  await fromPhone(manager, key, { type: "command", file: "two.jsonl", command: { type: "prompt", message: "还想发" } }, "ph-forgeddevice");
  assert.deepEqual(desktop.commands, []);

  manager.deviceAction("restore", "ph-testdevice01");
  const next = await manager.startPairing();
  const nextKey = await importPairingKey(pairingFromUrl(next.pairUrl).secret);
  assert.notEqual(pairingFromUrl(next.pairUrl).secret, pairingFromUrl(status.pairUrl).secret);
  const freshSocket = FakeSocket.instances.at(-1);
  freshSocket.emit("open");
  await fromPhone(manager, key, { type: "command", file: "two.jsonl", command: { type: "prompt", message: "伪造新设备" } }, "ph-forgeddevice");
  assert.deepEqual(desktop.commands, []);
  await fromPhone(manager, nextKey, { type: "command", file: "two.jsonl", command: { type: "prompt", message: "重新扫码后可以发" } });
  assert.equal(desktop.commands.length, 1);
  manager.stopPairing();
});

test("人在电脑前时不打扰手机，离开后恢复唤醒", async () => {
  let focused = true;
  const { manager, socket } = await paired(harness({ isDesktopFocused: () => focused }));
  manager.forwardChannelEvent({ sessionFile: "one.jsonl", event: { type: "extension_ui_request", id: "ui-1", method: "confirm" } });
  assert.equal(plain(socket).some((message) => message.type === "notify"), false);
  focused = false;
  manager.forwardChannelEvent({ sessionFile: "one.jsonl", event: { type: "extension_ui_request", id: "ui-2", method: "confirm" } });
  assert.equal(plain(socket).filter((message) => message.type === "notify" && message.kind === "approval").length, 1);

  // 关掉静音开关后即使在电脑前也照常唤醒。
  focused = true;
  manager.setMute(false);
  manager.forwardChannelEvent({ sessionFile: "one.jsonl", event: { type: "extension_ui_request", id: "ui-3", method: "confirm" } });
  assert.equal(plain(socket).filter((message) => message.type === "notify" && message.kind === "approval").length, 2);
  manager.stopPairing();
});

test("索引把运行、待确认、完成的状态迁移都反映出来", () => {
  const index = new RemoteSessionIndex({ now: () => 1000 });
  index.ingest("a.jsonl", { type: "agent_start" });
  index.ingest("a.jsonl", { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "很长的一段回答".repeat(40) }] } });
  let built = index.build({ navigation: { projects: [], sessions: [{ file: "a.jsonl", cwd: "/p/demo", mtime: 1 }] }, channels: [] });
  assert.equal(built.sessions[0].state, "running");
  assert.ok(built.sessions[0].preview.endsWith("…"));
  assert.ok(built.sessions[0].preview.length <= 141);

  index.ingest("a.jsonl", { type: "extension_ui_request", id: "x" });
  built = index.build({ navigation: { projects: [], sessions: [{ file: "a.jsonl", cwd: "/p/demo" }] }, channels: [] });
  assert.equal(built.sessions[0].state, "attention");

  // 桌面把挂起请求清掉后，待确认状态必须跟着消失。
  index.syncAttention(new Map());
  index.ingest("a.jsonl", { type: "agent_settled" });
  built = index.build({ navigation: { projects: [], sessions: [{ file: "a.jsonl", cwd: "/p/demo" }] }, channels: [] });
  assert.equal(built.sessions[0].state, "idle");
});

test("设备表持久化并可撤销、恢复、删除", () => {
  const shared = store();
  const registry = new RemoteDeviceRegistry({ configStore: shared, now: () => 5 });
  assert.equal(registry.seen({ id: "bad" }).ok, false);
  registry.seen({ id: "ph-abcdefgh", name: "iPhone 15", platform: "Safari" });
  assert.equal(registry.allowed("ph-abcdefgh"), true);
  registry.revoke("ph-abcdefgh");
  assert.equal(registry.allowed("ph-abcdefgh"), false);
  // 已撤销的设备再次上线仍然是撤销状态，不会因为重连自动恢复。
  assert.equal(registry.seen({ id: "ph-abcdefgh" }).revoked, true);
  const reloaded = new RemoteDeviceRegistry({ configStore: shared, now: () => 6 });
  assert.equal(reloaded.allowed("ph-abcdefgh"), false);
  reloaded.restore("ph-abcdefgh");
  assert.equal(reloaded.allowed("ph-abcdefgh"), true);
  reloaded.remove("ph-abcdefgh");
  assert.deepEqual(reloaded.list(), []);
});

test("手机只收到当前会话的工具摘要，发送时重新解析，禁用、未订阅和失效的选择均不能执行", async t => {
  const { composerEntries } = require("../src/main/remote-composer");
  const catalog = composerEntries([
    { source: "skill", name: "skill:docs", description: "新文档", sourceInfo: { path: "/private/docs" } },
    { source: "prompt", name: "skill:other" },
  ], { marketplaces: [{ plugins: [
    { name: "pdf", id: "pdf@test", installed: true, enabled: true },
    { name: "hidden", id: "hidden@test", installed: false, enabled: true },
    { name: "blocked", id: "disabled@test", installed: true, enabled: false },
  ] }] }, { data: [{ skills: [
    { name: "forms", path: "/private/forms", enabled: true },
    { name: "off", path: "/private/off", enabled: false },
  ] }] });
  const file = "two.jsonl";
  let available = catalog;
  const { manager, socket, key, desktop } = await paired(harness({
    composerTools: async target => { assert.equal(target, file); return available; },
  }));
  t.after(() => manager.stopPairing());
  const send = (command, localId = "test") => fromPhone(manager, key, { type: "command", file, command, localId });
  const last = async () => (await payloads(socket, key)).filter(p => p.type === "command_result").at(-1);
  await fromPhone(manager, key, { type: "hello_device", name: "Android", platform: "Android" });
  await send({ type: "composer_tools" });
  assert.equal((await last()).response.success, false);
  await fromPhone(manager, key, { type: "subscribe", file });
  await send({ type: "composer_tools" });
  const result = await last();
  assert.equal(result.ephemeral, true);
  const list = result.response.data.tools;
  assert.deepEqual(list.map(tool => tool.name), ["pdf", "docs", "forms"]);
  assert.doesNotMatch(JSON.stringify(list), /private|plugin:|sourceInfo/);
  const prompt = toolId => send({ type: "prompt_with_tool", toolId, message: "hello", composerInput: { path: "ignored" } });
  await prompt(list[0].id);
  assert.deepEqual(desktop.commands.at(-1).composerInput, { type: "mention", name: "pdf", path: "plugin://pdf@test" });
  assert.equal(desktop.commands.at(-1).__sessionFile, file);
  await prompt(list[1].id);
  assert.equal(desktop.commands.at(-1).message, "/skill:docs hello");
  await prompt(list[2].id);
  assert.deepEqual(desktop.commands.at(-1).composerInput, { type: "skill", name: "forms", path: "/private/forms" });
  available = [];
  await prompt(list[1].id);
  assert.equal((await last()).response.success, false);
  await prompt("../fake");
  available = catalog;
  await fromPhone(manager, key, { type: "unsubscribe", file });
  await prompt(list[0].id);
  assert.equal(desktop.commands.length, 3);
  assert.equal(desktop.active, "one.jsonl");
});

test("按会话目录读取 Codex 插件和技能，空会话不新建线程，频道更换后拒绝旧结果", async () => {
  const { readComposerTools } = require("../src/main/remote-composer");
  const requests = [];
  let stopped = 0;
  const server = {
    start: async () => {},
    stop: () => { stopped++; },
    request: async (method, params) => {
      requests.push({ method, params });
      if (method === "plugin/installed") return { marketplaces: [{ plugins: [
        { name: "local", installed: true, enabled: true, id: "local@test" },
      ] }] };
      return { data: [{ skills: [{ name: "forms", enabled: true, path: "/folder/forms" }] }] };
    },
  };
  const client = {
    cwd: "/folder", running: true, session: { accountKey: "expected" },
    sendCommand: async () => ({ data: { commands: [] } }),
    kernel: { serverFor: () => server, verify: (s, key) => assert.equal(key, "expected") },
  };
  const channel = { sessionFile: "f", backend: "codex", client };
  const pool = new Map([["f", channel]]);
  assert.deepEqual((await readComposerTools(pool, "f", true)).map(t => t.name), ["local", "forms"]);
  assert.deepEqual(requests, [
    { method: "plugin/installed", params: { cwds: ["/folder"] } },
    { method: "skills/list", params: { cwds: ["/folder"], forceReload: true } },
  ]);
  assert.equal(stopped, 1);
  client.server = server;
  const inflight = readComposerTools(pool, "f");
  pool.clear();
  await assert.rejects(inflight, /已切换/);
  assert.equal(stopped, 1);
});

test("支持轻量设置的手机切换模型不重传全量快照，跨内核直接内联返回新快照", async () => {
  const newBundle = {
    cwd: "C:/repo",
    state: { sessionName: "新内核", sessionFile: "codex.jsonl", backend: "codex", model: { provider: "codex-app-server", id: "gpt-5", privateKey: "secret" } },
    messages: [],
    models: [{ provider: "codex-app-server", id: "gpt-5", fastTier: "fast" }],
    thinkingLevels: ["low", "high"],
  };
  const h = harness({
    changeRemoteSetting: async (file, cmd, allowed) => {
      assert.ok(allowed());
      if (cmd.modelId === "same-fast") {
        return {
          success: true,
          data: {
            file,
            cwd: "C:/repo",
            backend: "pi",
            settings: { backend: "pi", model: { provider: "fixture", id: "same-fast" }, thinkingLevel: "high", thinkingLevels: ["low", "high"], planMode: false, fullAccess: false, fastMode: false },
          },
        };
      }
      return { success: true, data: { file: "codex.jsonl", cwd: "C:/repo", backend: "codex" }, bundle: newBundle };
    },
  });
  const { manager, socket, key, desktop } = await paired(h);
  await fromPhone(manager, key, { type: "hello_device", name: "Phone A", platform: "Android", lightSettings: true }, "ph-light00001");
  await fromPhone(manager, key, { type: "hello_device", name: "Phone B", platform: "Android", lightSettings: true }, "ph-light00002");
  await fromPhone(manager, key, { type: "subscribe", file: "two.jsonl" }, "ph-light00001");
  await fromPhone(manager, key, { type: "subscribe", file: "two.jsonl" }, "ph-light00002");
  socket.sent.length = 0;
  desktop.mounted.length = 0;

  await fromPhone(manager, key, { type: "command", file: "two.jsonl", localId: "m-1", command: { type: "set_model", provider: "fixture", modelId: "same-fast" } }, "ph-light00001");
  const samePayloads = await payloads(socket, key);
  assert.equal(samePayloads.some(p => p.type === "session_snapshot"), false);
  assert.equal(desktop.mounted.length, 0);
  const broadcast = samePayloads.find(p => p.type === "session_settings");
  assert.equal(broadcast.file, "two.jsonl");
  assert.equal(broadcast.settings.model.id, "same-fast");
  const sameResult = samePayloads.find(p => p.type === "command_result" && p.localId === "m-1");
  assert.equal(sameResult.response.data.settings.model.id, "same-fast");

  socket.sent.length = 0;
  await fromPhone(manager, key, { type: "command", file: "two.jsonl", localId: "m-2", command: { type: "set_model", provider: "codex-app-server", modelId: "gpt-5" } }, "ph-light00001");
  const crossPayloads = await payloads(socket, key);
  const crossResult = crossPayloads.find(p => p.type === "command_result" && p.localId === "m-2");
  assert.equal(crossResult.response.data.file, "codex.jsonl");
  assert.equal(crossResult.response.data.snapshot.file, "codex.jsonl");
  assert.equal(crossResult.response.data.snapshot.bundle.state.model.id, "gpt-5");
  assert.equal("bundle" in crossResult.response, false);
  assert.equal(JSON.stringify(crossResult).includes("secret"), false);
  assert.equal(manager.deviceSubs.get("ph-light00001").has("codex.jsonl"), true);

  // 旧客户端未声明 lightSettings 时仍回退推送 session_snapshot
  await fromPhone(manager, key, { type: "hello_device", name: "Legacy", platform: "Android" }, "ph-legacy0001");
  await fromPhone(manager, key, { type: "subscribe", file: "two.jsonl" }, "ph-legacy0001");
  socket.sent.length = 0;
  await fromPhone(manager, key, { type: "command", file: "two.jsonl", localId: "m-3", command: { type: "set_model", provider: "fixture", modelId: "same-fast" } }, "ph-legacy0001");
  const legacyPayloads = await payloads(socket, key);
  assert.equal(legacyPayloads.some(p => p.type === "session_snapshot"), true);
  manager.stopPairing();
});

test("断线重连保留 lastRelaySeq，按设备路由单播传输，并支持背压等待与热修补 navCache", async () => {
  FakeSocket.instances.length = 0;
  let navCalls = 0;
  const h = harness({
    navCacheTtlMs: 5000,
    getNavigation: async () => {
      navCalls += 1;
      return {
        projects: ["C:/repo"],
        sessions: [
          { file: "one.jsonl", cwd: "C:/repo", title: "会话一", mtime: 20 },
          { file: "two.jsonl", cwd: "C:/repo", title: "会话二", mtime: 10 },
        ],
      };
    },
  });
  h.manager.configure({
    relayUrl: "ws://localhost:8080/remote-ws",
    lanRelayUrl: "ws://192.168.1.5:8080/remote-ws",
    webUrl: "http://localhost:8080/remote/",
  });
  const status = await h.manager.startPairing();
  const [lanSocket, wanSocket] = FakeSocket.instances;
  lanSocket.emit("open");
  wanSocket.emit("open");
  const key = await importPairingKey(pairingFromUrl(status.pairUrl).secret);

  // Presence: ph-lan on LAN socket, ph-wan on WAN socket.
  await h.manager.onSocketMessage(lanSocket.url, lanSocket, JSON.stringify({
    type: "presence",
    devices: [{ role: "desktop", deviceId: "desktop" }, { role: "mobile", deviceId: "ph-lan000001" }],
  }));
  await h.manager.onSocketMessage(wanSocket.url, wanSocket, JSON.stringify({
    type: "presence",
    devices: [{ role: "desktop", deviceId: "desktop" }, { role: "mobile", deviceId: "ph-wan000001" }],
  }));

  // Record relaySeq=42 on WAN socket, then drop & reconnect -> hello must carry lastRelaySeq=42!
  const encHello = await encryptPayload(key, { type: "hello_device", deviceId: "ph-wan000001", wantIndex: true });
  await h.manager.onSocketMessage(wanSocket.url, wanSocket, JSON.stringify({ type: "data", relaySeq: 42, data: encHello }));
  assert.equal(h.manager.lastRelaySeqByUrl.get(wanSocket.url), 42);
  wanSocket.emit("close");
  h.manager.connectAll();
  const reconnectedWan = FakeSocket.instances.at(-1);
  reconnectedWan.emit("open");
  const reconnectHello = JSON.parse(reconnectedWan.sent[0]);
  assert.equal(reconnectHello.type, "hello");
  assert.equal(reconnectHello.lastRelaySeq, 42);

  // Re-establish presence on reconnected WAN socket and verify unicast routing hits only target socket.
  await h.manager.onSocketMessage(reconnectedWan.url, reconnectedWan, JSON.stringify({
    type: "presence",
    devices: [{ role: "desktop", deviceId: "desktop" }, { role: "mobile", deviceId: "ph-wan000001" }],
  }));
  lanSocket.sent.length = 0;
  reconnectedWan.sent.length = 0;
  await h.manager.deliver({ type: "events", ephemeral: true, deviceId: "ph-lan000001", events: [] }, { toDeviceId: "ph-lan000001", ephemeral: true });
  assert.equal(lanSocket.sent.length, 1);
  assert.equal(reconnectedWan.sent.length, 0);
  assert.equal(JSON.parse(lanSocket.sent[0]).ephemeral, true);

  // Bulk backpressure waits briefly while bufferedAmount exceeds threshold, then drains.
  lanSocket.bufferedAmount = 512 * 1024;
  setTimeout(() => { lanSocket.bufferedAmount = 0; }, 15);
  await h.manager.deliver({ type: "command_result", ephemeral: true, deviceId: "ph-lan000001", localId: "b1", response: { success: true } }, { bulk: true, toDeviceId: "ph-lan000001" });
  assert.equal(lanSocket.sent.length, 2);

  // session_meta_update patches navCache in-place without forcing a redundant getNavigation() disk scan.
  const callsBeforeMeta = navCalls;
  h.manager.forwardChannelEvent({ sessionFile: "one.jsonl", cwd: "C:/repo", backend: "pi", event: { type: "session_meta_update", title: "新标题" } });
  await sleep(30);
  await h.manager.readNavigation({ force: false });
  assert.equal(navCalls, callsBeforeMeta);
  assert.equal(h.manager.navCache.value.sessions[0].title, "新标题");
  h.manager.stopPairing();
});
