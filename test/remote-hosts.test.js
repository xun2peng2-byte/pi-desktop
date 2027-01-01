"use strict";

// 两台电脑经真实的本地中继通信：A 为本机客户端，B 为真实的 RemoteControlManager。
const assert = require("node:assert/strict");
const { once } = require("node:events");
const test = require("node:test");
const { RemoteControlManager } = require("../src/main/remote-control");
const { RemoteHosts } = require("../src/main/remote-hosts");
const { RemotePc } = require("../src/main/remote-pc");
const { SessionPrompts } = require("../src/main/session-prompts");
const { DesktopTools } = require("../src/main/desktop-tools");
const { ExternalMcpServer, TOOL_CATALOG } = require("../src/main/external-mcp");
const { postBridge } = require("../src/main/extensions/bridge-request");
const { planBlockReason } = require("../src/main/extensions/plan-mode-core");
const { reviewer } = require("../src/main/tool-review");
const { createRelayServer } = require("../deploy/pi-desktop-site/remote-relay/server");

const PROJECT = "C:/work";
const FILE = "b.jsonl";
const codec = { encrypt: value => "sealed:" + Buffer.from(value).toString("hex"), decrypt: value => Buffer.from(value.slice(7), "hex").toString() };

function store() {
  const config = {};
  return { config, load: () => config, read: () => structuredClone(config), update: mutate => mutate(config) };
}

async function until(check) {
  const deadline = Date.now() + 5000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("等待超时");
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

async function setup(t) {
  const relay = createRelayServer({ relayPath: "/ws" });
  relay.server.listen(0, "127.0.0.1");
  await once(relay.server, "listening");
  const port = relay.server.address().port;
  const b = { busy: false, messages: [], pending: [], prompts: [], answers: [] };
  const bundle = () => ({ cwd: PROJECT, state: { sessionFile: FILE, isStreaming: b.busy }, messages: b.messages });
  const manager = new RemoteControlManager({
    configStore: store(), codec, hostName: "B", sendToRenderer() {},
    getProjects: () => [PROJECT], composerDefaults: () => ({}),
    getNavigation: async () => ({ projects: [PROJECT], sessions: [{ file: FILE, cwd: PROJECT, title: "任务" }] }),
    listedSession: async () => ({ file: FILE, cwd: PROJECT }),
    prepareRemoteSession: async () => ({ file: FILE, cwd: PROJECT, backend: "pi", bundle: bundle() }),
    mountSession: async () => bundle(),
    getSessionPendingUi: () => b.pending,
    pendingUiByFile: () => new Map(b.pending.length ? [[FILE, b.pending]] : []),
    channelStates: () => [{ file: FILE, cwd: PROJECT, busy: b.busy, pendingUi: b.pending.length > 0 }],
    sendCommand: async command => {
      if (command.type === "prompt") {
        b.prompts.push(command.message);
        b.busy = true;
        b.messages = [...b.messages, { role: "user", content: command.message }];
      } else if (command.type === "extension_ui_response") {
        b.answers.push(command);
        b.pending = [];
      } else if (command.type === "abort") b.busy = false;
      return { success: true };
    },
  });
  b.manager = manager;
  b.event = event => manager.forwardChannelEvent({ sessionFile: FILE, cwd: PROJECT, event });
  b.finish = text => {
    b.messages = [...b.messages, { role: "assistant", content: text, stopReason: "stop" }];
    b.busy = false;
    b.event({ type: "agent_settled" });
  };
  b.question = request => {
    b.pending = [{ type: "extension_ui_request", ...request }];
    b.event(b.pending[0]);
  };
  manager.configure({ relayUrl: `ws://127.0.0.1:${port}/ws`, webUrl: `http://localhost:${port}/remote/` });
  const { pairUrl } = await manager.startPairing();
  await until(() => manager.status().transports.some(item => item.connected) && relay.sessions.size);
  const a = store();
  const hosts = new RemoteHosts({ configStore: a, codec, hostName: "A" });
  t.after(async () => {
    hosts.shutdown();
    manager.stopPairing();
    relay.server.closeAllConnections();
    await new Promise(resolve => relay.server.close(resolve));
  });
  return { a, b, hosts, pairUrl, relay };
}

const never = () => assert.fail("不应询问用户");

test("配对只保存密文，拒绝本机、重复和损坏的链接，加密不可用时不保存", async t => {
  const { a, b, hosts, pairUrl } = await setup(t);
  await assert.rejects(hosts.add("https://example.com/#pair=bad"), /配对链接无效/);
  a.config.remoteControl = { pairing: { sessionId: b.manager.pairing.sessionId } };
  await assert.rejects(hosts.add(pairUrl), /本机/);
  delete a.config.remoteControl;
  hosts.codec = { encrypt() { throw new Error("加密不可用"); } };
  await assert.rejects(hosts.add(pairUrl), /加密不可用/);
  assert.equal(hosts.list().length, 0);
  hosts.codec = codec;
  const id = await hosts.add(pairUrl, "办公室");
  await assert.rejects(hosts.add(pairUrl, "另一台"), /已经添加/);
  assert.ok(!JSON.stringify(a.config).includes(b.manager.pairing.secret));
  assert.deepEqual(Object.keys(hosts.list()[0]), ["id", "name", "connected"]);
  assert.equal((await hosts.handle({ action: "check", id })).projects, 1);
  assert.match(b.manager.status().devices[0].name, /A · PI Desktop/);
  await hosts.handle({ action: "rename", id, name: "家里" });
  assert.equal(hosts.find("家里").id, id);
  await hosts.handle({ action: "remove", id });
  assert.equal(hosts.list().length, 0);
});

test("派发任务、等待结果、转交确认，断线后不重发", async t => {
  const { b, hosts, pairUrl, relay } = await setup(t);
  await hosts.add(pairUrl, "办公室");
  const pc = new RemotePc({ hosts });
  const run = (args, ask = never) => pc.run({ computer: "办公室", ...args }, { ask });
  assert.deepEqual((await run({ action: "inspect" })).projects, [PROJECT]);
  const sent = await run({ action: "send", project: PROJECT, message: "运行测试" });
  assert.deepEqual(sent, { session: FILE, status: "running" });
  assert.equal((await run({ action: "wait", session: FILE, timeoutSeconds: 1 })).status, "running");
  await assert.rejects(run({ action: "send", session: FILE, message: "再来" }), /仍在运行/);

  const asked = [];
  const waiting = run({ action: "wait", session: FILE, timeoutSeconds: 20 }, async form => { asked.push(form); return { confirmed: true }; });
  b.question({ id: "q1", method: "confirm", title: "删除文件？", message: "rm x" });
  await until(() => b.answers.length);
  assert.equal(b.answers[0].confirmed, true);
  assert.match(asked[0].title, /办公室.*删除文件/);
  for (const session of relay.sessions.values()) {
    for (const client of session.clients) if (client.role === "mobile") client.socket.destroy();
  }
  b.finish("全部通过");
  assert.deepEqual(await waiting, { session: FILE, status: "completed", reply: "全部通过" });
  assert.deepEqual(b.prompts, ["运行测试"]);

  await run({ action: "send", session: FILE, message: "第二项" });
  await run({ action: "abort", session: FILE });
  assert.equal((await run({ action: "wait", session: FILE })).status, "no_reply", "不能把上一轮的回答当成本轮结果");
});

test("别处已回答时收回提问，撤销后立即停止访问", async t => {
  const { b, hosts, pairUrl } = await setup(t);
  await hosts.add(pairUrl, "办公室");
  const client = hosts.client("办公室");
  await client.send({ project: PROJECT, message: "任务" });
  const events = [];
  const prompts = new SessionPrompts(event => events.push(event));
  const waiting = client.wait(FILE, { timeoutMs: 20000, ask: (form, signal) => prompts.ask(form, signal) });
  b.question({ id: "q2", method: "confirm", title: "继续？" });
  await until(() => events.length);
  b.pending = [];
  b.event({ type: "extension_ui_resolved", id: "q2" });
  await until(() => events.length === 2);
  assert.equal(events[1].type, "extension_ui_resolved");
  b.finish("好");
  assert.equal((await waiting).reply, "好");
  assert.equal(b.answers.length, 0);
  b.manager.deviceRegistry.revoke(client.host.deviceId);
  await assert.rejects(client.index(), /撤销/);
});

test("权限：派发需确认，计划模式只读，Pi 桥同样受控，不暴露给外部 MCP", async t => {
  const calls = [];
  const hosts = { find: () => ({ name: "办公室" }), list: () => [], shutdown() {},
    client: () => ({ send: async args => { calls.push(args.message); return { session: FILE, status: "running" }; } }) };
  const send = { action: "send", computer: "办公室", project: PROJECT, message: "任务" };
  let plan = false, full = false, answer = { confirmed: false };
  const forms = [];
  const pc = new RemotePc({ hosts, isPlan: () => plan, isFullAccess: () => full,
    askSession: (file, form) => file === "a" ? (forms.push(form), Promise.resolve(answer)) : null });
  const url = await pc.startBridge();
  t.after(() => pc.shutdown());
  const post = (args, sessionFile = "a") => postBridge(url + "/remote-pc", { token: pc.bridge.token, body: { args, sessionFile } });
  assert.match((await post(send)).result.error, /未授权/);
  assert.match(forms[0].message, /任务/);
  assert.match((await post(send, "unknown")).result.error, /无法向用户确认/);
  answer = { confirmed: true };
  assert.equal((await post(send)).ok, true);
  full = true;
  assert.equal((await post(send)).ok, true);
  assert.equal(forms.length, 2);
  plan = true;
  assert.match((await post(send)).result.error, /计划/);
  assert.equal((await post({ action: "list" })).ok, true);
  assert.equal(calls.length, 2);

  const session = { backend: "codex", cwd: PROJECT, sessionFile: "a", running: true, busy: true, mode: "workspace-write" };
  const tools = new DesktopTools({ services: { remotePc: pc }, session: () => session });
  t.after(() => tools.shutdown());
  tools.emitUi = event => { if (event.type === "extension_ui_request") setImmediate(() => tools.respond({ id: event.id, confirmed: true })); };
  assert.match((await tools.callTool("remote_pc", send)).content[0].text, /running/);
  session.mode = "read-only";
  assert.ok((await tools.callTool("remote_pc", send)).isError);
  assert.ok(!(await tools.callTool("remote_pc", { action: "list" })).isError);
  assert.ok(planBlockReason("remote_pc", { action: "wait" }));
  assert.equal(planBlockReason("remote_pc", { action: "inspect" }), null);
  assert.ok(!TOOL_CATALOG.some(entry => entry.definition.name === "remote_pc"));
  assert.ok((await new ExternalMcpServer({}).callTool("remote_pc", { action: "list" }, {})).isError);
});

test("Pi 的高危 SSH 命令在会话内确认，没有会话时才用系统对话框", async t => {
  const { createConnectionServices } = require("../src/main/connection-services");
  const os = require("node:os"), fs = require("node:fs"), path = require("node:path");
  const dir = fs.mkdtempSync(path.join(process.env.PI_TEST_ROOT || os.tmpdir(), "pi-ssh-confirm-"));
  let dialogs = 0;
  const forms = [];
  const { sshManager } = createConnectionServices({
    app: { getPath: () => dir }, ipcMain: { handle() {}, on() {} }, dbManager: { registerIpc() {} }, safeStorage: {}, systemProxy: {},
    configStore: { getFullAccess: () => false, load: () => ({}) }, sendToRenderer() {}, getWindow: () => null, windows: new Set(), APP_ROOT: dir,
    dialog: { showMessageBox: async () => { dialogs++; return { response: 0 }; } },
    askSession: (file, form) => file === "a" ? (forms.push(form), Promise.resolve({ confirmed: true })) : null,
  });
  t.after(async () => {
    await sshManager.shutdown();
    reviewer.configure({});
    fs.rmSync(dir, { recursive: true, force: true });
  });
  sshManager.executor.executeReference = async () => ({ exitCode: 0, output: "ok" });
  const body = { connection: "demo", command: "reboot" };
  const result = await sshManager.handleBridgeRequest("/execute", { ...body, sessionFile: "a" });
  assert.equal(result.review.decision, "approved");
  assert.match(forms[0].message, /reboot/);
  assert.equal(dialogs, 0);
  await assert.rejects(sshManager.handleBridgeRequest("/execute", { ...body, sessionFile: "other" }), /未获确认/);
  assert.equal(dialogs, 1);
});
