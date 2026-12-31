"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const path = require("node:path");
const { RemoteControlManager } = require("../src/main/remote-control");
const { CommandDetails } = require("../src/main/remote-debug");
const { RemoteDisplay } = require("../src/main/remote-display");
const { BrowserManager } = require("../src/main/browser-manager");
const { planBlockReason } = require("../src/main/extensions/plan-mode-core");

const deviceId = "test-phone";
function fakeDisplay() {
  const child = new EventEmitter();
  child.lines = [];
  child.stdin = { write: v => child.lines.push(v), end: v => child.lines.push(v) };
  child.kill = () => child.emit("close");
  return child;
}

async function setup(t, extra = {}) {
  const data = {}, children = [], blocks = new Set();
  const power = Object.assign(new EventEmitter(), {
    isOnBatteryPower() { return !!this.battery; },
    getSystemIdleState() { return this.locked ? "locked" : "active"; },
  });
  class Socket extends EventEmitter { close() {} }
  const opts = {
    configurable: true, configStore: { read: () => data, update: fn => fn(data) }, platform: "win32",
    powerSaveBlocker: { start(kind) { assert.equal(kind, "prevent-app-suspension"); blocks.add(0); return 0; },
      stop: id => blocks.delete(id), isStarted: id => blocks.has(id) }, powerMonitor: power,
    defaultWebUrl: "https://example.invalid/", defaultRelayUrl: "wss://example.invalid/r",
    codec: { encrypt: key => "protected:" + key, decrypt: v => v.slice(10) },
    WebSocket: Socket, qrcode: { toDataURL: async () => "qr" },
    startDisplay: () => { const child = fakeDisplay(); children.push(child); return child; }, ...extra,
  };
  function create() {
    const manager = new RemoteControlManager(opts);
    t.after(() => manager.shutdown());
    manager.sent = [];
    manager.deliver = async p => manager.sent.push(p);
    return manager;
  }
  const manager = create();
  await manager.startPairing();
  await manager.handlePayload({ type: "hello_device", deviceId, name: "qa" });
  return { manager, power, children, blocks, data, create };
}

async function change(manager, enabled, extra = {}) {
  await manager.handlePayload({ type: "command", deviceId, localId: "qa",
    command: { type: "set_screen_mode", enabled, version: manager.screenStatus().version }, ...extra });
  return manager.sent.at(-1).response;
}

test("power mode stays awake on disconnect and resumes with the pairing, then releases only its own blocker", async t => {
  const { manager, create, children, blocks, data } = await setup(t);
  assert.equal(children.length, 0);
  assert.equal((await change(manager, true)).success, true);
  assert.equal(data.remoteControl.pairing.screenMode, true);
  assert.equal(blocks.size, 1);
  children[0].emit("display", "ready");
  assert.deepEqual(children[0].lines, ["off\n"]);
  assert.equal(manager.screenStatus().display, "pending");
  children[0].emit("display", "off");
  assert.equal(manager.screenStatus().display, "off");
  manager.closeSockets();
  assert.equal(blocks.size, 1);
  const beforeRestart = manager.screenStatus().version;
  manager.shutdown();
  assert.equal(blocks.size, 0);
  const next = create();
  await next.resume();
  assert.equal(next.screenModeEnabled(), true);
  assert.equal(blocks.size, 1);
  assert.equal(children.length, 2);
  children[1].emit("display", "ready");
  assert.equal((await change(next, false, { command: { type: "set_screen_mode", enabled: false, version: beforeRestart } })).success, false);
  assert.equal((await change(next, false)).success, true);
  assert.deepEqual(children[1].lines, ["off\n", "on\n"]);
  assert.equal(blocks.size, 0);
  assert.equal(data.remoteControl.pairing.screenMode, false);
});

test("screen mode rejects invalid devices, scopes, stale writes and malformed input without touching Windows", async t => {
  const { manager, children } = await setup(t);
  for (const extra of [{ deviceId: "" }, { deviceId: "never-registered" }, { file: "session" },
    { command: { type: "set_screen_mode", enabled: true, version: "stale" } }]) {
    assert.equal((await change(manager, true, extra)).success, false);
  }
  assert.equal((await change(manager, "false")).success, false);
  assert.equal(children.length, 0);
  const { manager: mac } = await setup(t, { platform: "darwin" });
  assert.equal((await change(mac, true)).success, false);
  assert.equal(mac.screenStatus().supported, false);
});

test("screen status is safe to send and preserves the existing AC-only preference", async t => {
  const { manager, power, blocks, children } = await setup(t);
  manager.keepAwake = true;
  manager.mobileCount = 1;
  manager.updatePower();
  await change(manager, true);
  power.battery = true;
  power.locked = true;
  power.emit("on-battery");
  assert.equal(blocks.size, 1);
  assert.equal(manager.screenStatus().locked, true);
  assert.equal(manager.screenStatus().onBattery, true);
  assert.equal(children.length, 1);
  await change(manager, false);
  assert.equal(blocks.size, 0);
  power.battery = false;
  power.emit("on-ac");
  assert.equal(blocks.size, 1);
  assert.equal(manager.keepAwake, true);
  assert.doesNotMatch(JSON.stringify(manager.sent), /secret|qrDataUrl|pairUrl|sessionId|remote-ws/);
  manager.deviceAction("revoke", deviceId);
  assert.equal(blocks.size, 0);
});

test("a rejected config write cannot leave the screen off", async t => {
  const { manager, blocks, children } = await setup(t);
  const write = manager.configStore.update;
  manager.configStore.update = () => { throw Error("disk full"); };
  assert.equal((await change(manager, true)).success, false);
  assert.equal(children.length, 0);
  assert.equal(blocks.size, 0);
  manager.configStore.update = write;
  await change(manager, true);
  children[0].emit("display", "ready");
  manager.configStore.update = () => { throw Error("disk full"); };
  assert.equal((await change(manager, false)).success, false);
  assert.equal(manager.screenModeEnabled(), false);
  assert.equal(children[0].lines.at(-1), "on\n");
});

test("expiry, session-only storage and revocation stop remote display work", async t => {
  let now = Date.now();
  const { manager, blocks, data, children } = await setup(t, { codec: null, now: () => now });
  await change(manager, true);
  assert.equal(manager.screenStatus().sessionOnly, true);
  assert.equal(data.remoteControl.pairing, null);
  now = manager.pairing.expiresAt;
  await manager.handleEnvelope({});
  children[0].emit("display", "ready");
  assert.equal(children[0].lines.includes("off\n"), false);
  assert.equal(blocks.size, 0);
  await manager.startPairing();
  assert.equal(manager.screenModeEnabled(), false);
  await change(manager, true);
  manager.deviceAction("remove", deviceId);
  assert.equal(manager.pairing, null);
  assert.equal(blocks.size, 0);
});

test("display uses confirmation, re-arms after input, retries failures, and ignores a stopped worker", () => {
  let timer;
  const workers = [];
  const display = new RemoteDisplay({ onChange() {}, setTimeout: (fn, ms) => timer = { fn, ms },
    clearTimeout: token => { if (timer === token) timer = null; },
    start() { const child = fakeDisplay(); workers.push(child); return child; } });
  display.enable();
  const worker = workers[0];
  worker.emit("display", "ready");
  assert.equal(display.state, "pending");
  timer.fn();
  assert.equal(display.state, "unconfirmed");
  timer.fn();
  worker.emit("display", "off");
  assert.equal(timer, null);
  worker.emit("display", "on");
  const action = timer;
  worker.emit("display", "on");
  assert.equal(timer, action);
  assert.ok(timer.ms < 1000);
  timer.fn();
  assert.deepEqual(worker.lines, ["off\n", "off\n", "off\n"]);
  worker.emit("close");
  assert.equal(display.state, "error");
  timer.fn();
  assert.equal(workers.length, 2);
  worker.emit("display", "off");
  assert.equal(display.state, "starting");
  display.stop(true);
  workers[1].emit("display", "ready");
  assert.equal(timer, null);
  assert.equal(display.state, "inactive");
});

test("inline details hide local reads, protect secrets, and only expose the requested steps", () => {
  const activity = new CommandDetails();
  const emit = (type, extra) => activity.record("a", { type, toolName: "bash", toolCallId: "tool", ...extra });
  const start = emit("tool_execution_start", { args: { command: "node test.js --token TOPSECRET" } });
  const first = emit("tool_execution_update", { partialResult: { content: [{ type: "text", text: "step 1" }] } });
  assert.equal(first.ref, start.ref);
  assert.equal(first.running, true);
  assert.equal(activity.read("a", [start.ref]).entries[0].output, "step 1");
  const finish = emit("tool_execution_end", { isError: true, result: { content: [{ type: "text", text: "fail\napi_key=TOPSECRET\nhttps://localhost/#pair=TOPSECRET\nAuthorization: Bearer TOPSECRET" }] } });
  assert.equal(finish.ref, start.ref);
  assert.equal(finish.failed, true);
  assert.equal(finish.running, false);
  assert.doesNotMatch(JSON.stringify([start, first, finish]), /node test|TOPSECRET|step 1/);
  assert.equal(emit("tool_execution_start", { toolCallId: "lookup", args: { command: "cat .env" } }), null);
  assert.equal(emit("tool_execution_end", { toolCallId: "lookup", result: "TOPSECRET" }), null);
  assert.equal(emit("message_update", { assistantMessageEvent: { type: "thinking_delta", delta: "TOPSECRET" } }), null);
  const network = emit("tool_execution_start", { toolName: "browser", toolCallId: "net", args: { action: "network", includeBody: true } });
  emit("tool_execution_end", { toolCallId: "net", result: "TOPSECRET" });
  const text = JSON.stringify(activity.read("a", [start.ref, network.ref]));
  assert.doesNotMatch(text, /TOPSECRET/);
  assert.match(text, /fail/);
  assert.equal(activity.read("a", [network.ref]).entries.length, 1);
  assert.deepEqual(activity.read("b", [start.ref]).entries, []);
  assert.throws(() => activity.read("a", []), /请求无效/);
  assert.throws(() => activity.read("a", new Array(129).fill(start.ref)), /请求无效/);
});

test("inline history matches live refs, reconstructs plain and structured output, and hides read commands", () => {
  const { mobilePage } = require("../src/main/remote-view");
  const activity = new CommandDetails();
  const describe = activity.history("a", process.cwd());
  const assistant = { role: "assistant", timestamp: 100, content: [
    { type: "toolCall", name: "bash", id: "build", arguments: { command: "npm run build" } },
    { type: "toolCall", name: "bash", id: "lookup", arguments: { command: "rg SECRET" } },
    { type: "toolCall", name: "test_run", id: "test", arguments: { command: "npm test" } },
  ] };
  const messages = [assistant, { role: "toolResult", toolCallId: "build", content: "ok", timestamp: 280 },
    { role: "toolResult", toolCallId: "lookup", content: "SECRET" },
    { role: "toolResult", toolCallId: "test", content: [{ type: "text", text: "AssertionError" }], isError: true }];
  const snapshot = mobilePage(messages, process.cwd(), describe);
  const steps = snapshot[0].commands;
  assert.equal(steps.length, 2);
  assert.doesNotMatch(JSON.stringify(snapshot), /SECRET|npm|AssertionError/);
  assert.equal(steps[1].failed, true);
  assert.deepEqual(mobilePage(messages, process.cwd(), describe), snapshot);
  const details = activity.read("a", steps.map(c => c.ref)).entries;
  assert.equal(details[0].output, "ok");
  assert.equal(details[0].elapsed, 180);
  assert.equal(details[1].output, "AssertionError");
  const run = activity.record("a", { type: "tool_execution_start", toolCallId: "live", toolName: "bash", args: { command: "npm test" } });
  const part = { type: "toolCall", name: "bash", id: "live", arguments: { command: "npm test" } };
  assert.equal(describe(part).ref, run.ref);
  activity.record("a", { type: "agent_settled" });
  assert.equal(describe(part).stopped, true);
  activity.clear();
  assert.equal(activity.read("a", [run.ref]).entries.length, 0);
});

test("project screenshot references never include raw image data or external paths", () => {
  const activity = new CommandDetails();
  const refs = [];
  for (const target of ["./out/test.png", "../escape.png"]) {
    const start = activity.record("a", { type: "tool_execution_start", toolCallId: target, toolName: "window_debug", args: { action: "screenshot" } });
    refs.push(start.ref);
    activity.record("a", { type: "tool_execution_end", toolCallId: target,
      result: { details: { artifactPath: target }, content: [{ type: "image", data: "PRIVATE_IMAGE" }] } }, process.cwd());
  }
  const { entries } = activity.read("a", refs);
  assert.equal(entries[0].image, path.normalize("out/test.png"));
  assert.equal(entries[1].image, "");
  assert.doesNotMatch(JSON.stringify(entries), /PRIVATE_IMAGE|escape/);
  assert.match(planBlockReason("window_debug", { action: "invoke" }), /计划模式/);
});

test("expanded command requires a subscription, stays out of history, and old debug panel is gone", async t => {
  const { manager } = await setup(t);
  const run = manager.commandDetails.record("a", { type: "tool_execution_start", toolName: "bash", toolCallId: "1", args: { command: "npm test" } });
  const request = { type: "command", file: "a", command: { type: "command_details", refs: [run.ref] }, localId: "test", deviceId };
  const size = manager.outbox.length;
  await manager.handlePayload(request);
  assert.equal(manager.sent.at(-1).response.success, false);
  manager.deviceSubs.set(deviceId, new Set(["a"]));
  await manager.handlePayload(request);
  const reply = manager.sent.at(-1);
  assert.equal(reply.ephemeral, true);
  assert.equal(reply.response.data.entries[0].command, "npm test");
  assert.equal(manager.outbox.length, size);
  await manager.handlePayload({ ...request, command: { type: "debug_log" } });
  assert.equal(manager.sent.at(-1).response.success, false);
  manager.stopPairing();
  assert.equal(manager.commandDetails.read("a", [run.ref]).entries.length, 0);
});

test("new browser sessions run headless without interrupting existing windows", async () => {
  const launches = [];
  let mode = false;
  const manager = new BrowserManager({ env: { PI_DESKTOP_BROWSER_EXECUTABLE: process.execPath }, headless: () => mode,
    playwright: { chromium: { async launch(settings) {
      launches.push(settings.headless);
      return { newContext: async options => ({ options, close() {} }), close() {} };
    } } } });
  const local = await manager.ensureSession("local", process.cwd());
  mode = true;
  const mobile = await manager.ensureSession("mobile", process.cwd());
  assert.equal(await manager.ensureSession("local", process.cwd()), local);
  assert.equal(local.context.options.viewport, null);
  assert.deepEqual(mobile.context.options.viewport, { width: 1440, height: 900 });
  assert.deepEqual(launches, [false, true]);
  await manager.closeSession("mobile");
  assert.equal(manager.browsers.size, 1);
  await manager.close();
  assert.equal(manager.browsers.size, 0);
});
