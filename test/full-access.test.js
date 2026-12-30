"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { DesktopTools } = require("../src/main/desktop-tools");
const { reviewer } = require("../src/main/tool-review");
const { SshAssistant } = require("../src/main/ssh-assistant");
const { createDatabaseAgentService } = require("../src/main/db/agent-tools");
const { AntigravityAcpAdapter } = require("../src/main/antigravity-acp-client");
const { createChannelRuntime } = require("../src/main/channel-runtime");
const { PiWorkerManager } = require("../src/main/pi-worker-manager");
const { APPROVAL_TITLES } = require("../src/main/extensions/tool-policy");

// No live servers or user configuration. Each test changes policy on the same running services.
function setup(t) {
  const config = { enabled: true, reviews: 0, confirmations: 0 };
  reviewer.configure({
    isFullAccess: () => config.enabled,
    model: () => "fixture/model",
    generate: () => { config.reviews++; return { ok: true, text: '["match"]' }; },
    confirm: () => { config.confirmations++; return false; },
  });
  t.after(() => reviewer.configure({}));
  return config;
}

test("全局授权在桌面工具、SSH 桥和终端助手生效，计划模式和撤销优先", async t => {
  const config = setup(t);
  const args = { connection: "fixture", command: "reboot" };
  const session = { backend: "codex", cwd: "fixture", sessionFile: "test", running: true, busy: true, mode: "read-only" };
  let calls = 0;
  const bridge = new DesktopTools({
    session: () => ({ ...session, fullAccess: config.enabled }),
    services: { ssh: { executeReference: async () => { calls++; return { exitCode: 0, output: "mock" }; } } },
  });
  t.after(() => bridge.shutdown());
  const invoke = () => bridge.callTool("ssh_exec", args);
  const result = await invoke();
  assert.equal(result.review.decision, "full");
  assert.equal(result.review.risk, "high");
  assert.equal((await reviewer.authorizeSsh(args.connection, args.command)).decision, "full");
  bridge.planTurn = true;
  assert.match((await invoke()).content[0].text, /计划/);
  bridge.planTurn = false;
  const ssh = new SshAssistant({ send() {} });
  t.after(() => ssh.shutdown());
  const state = ssh.state("mock", 1);
  state.mode = "readonly";
  const shell = { busy: () => false, runCommand: async () => { calls++; return { output: "mock" }; } };
  assert.equal((await ssh.runTool(state, shell, args)).status, "done");
  assert.equal(state.mode, "readonly");
  assert.equal(config.reviews, 0);
  assert.equal(config.confirmations, 0);
  bridge.beforeTool = () => { config.enabled = false; };
  assert.match((await invoke()).content[0].text, /完全权限已关闭/);
  assert.equal((await ssh.runTool(state, shell, { ...args, fullAccess: true })).status, "denied");
  await assert.rejects(reviewer.authorizeSsh(args.connection, args.command), /未获确认/);
  assert.equal(config.confirmations, 1);
  assert.equal(config.reviews, 1);
  assert.equal(calls, 2);
});

test("完全权限跳过 AI 只读和高危 SQL 审批，保留只读保护、单语句检查及执行前复核", async t => {
  const config = setup(t);
  let writes = 0, protectedSource = false;
  const service = createDatabaseAgentService({
    loadSources: () => ({ test: { id: "test", name: "mock", type: "sqlite", readOnly: protectedSource } }),
    loadPermissions: () => ({ defaultMode: "ask", sources: { test: "readonly" } }),
    describe() {}, query() {}, write() { writes++; return { affectedRows: 1 }; },
    requestApproval() { assert.fail("unexpected approval"); },
  });
  const source = async () => (await service.execute({ action: "list" })).sources[0];
  const action = { action: "execute", sql: "DELETE FROM items", source: "test", fullAccess: true };
  assert.equal((await source()).permissionOrigin, "fullAccess");
  assert.equal((await service.execute(action)).review.decision, "full");
  assert.equal(config.reviews, 0);
  await assert.rejects(service.execute({ ...action, sql: "DELETE FROM items; DROP TABLE items" }), /一条/);
  const pending = service.execute(action);
  protectedSource = true;
  await assert.rejects(pending, /权限已更改/);
  assert.equal((await source()).permissionOrigin, "protected");
  await assert.rejects(service.execute(action), /只读保护/);
  protectedSource = false;
  const revoked = service.execute(action);
  config.enabled = false;
  await assert.rejects(revoked, /权限已更改/);
  assert.equal((await source()).permission, "readonly");
  await assert.rejects(service.execute(action), /只读/);
  assert.equal(writes, 1);
});

test("Pi 只自动确认内置工具授权，用户输入、计划模式和只读子代理仍受保护", () => {
  const responses = [], sent = [];
  let plan = false;
  const runtime = createChannelRuntime({ pool: new Map(), now: Date.now, isFullAccess: () => true,
    planModeStore: { isOn: () => plan }, sendToRenderer: (_, event) => sent.push(event) });
  const client = { sendCommand: async reply => responses.push(reply) };
  const channel = { backend: "pi", sessionFile: "test", pendingUi: new Map(), bundleCache: { invalidate() {} }, client };
  const request = { type: "extension_ui_request", method: "confirm", id: "one", title: APPROVAL_TITLES.mcp };
  for (const title of Object.values(APPROVAL_TITLES)) runtime.forwardChannelEvent(channel, { ...request, title });
  assert.equal(responses.length, 3);
  assert.ok(responses.every(reply => reply.confirmed === true));
  assert.equal(channel.pendingUi.size, 0);
  runtime.forwardChannelEvent(channel, { ...request, id: "custom", title: "继续？" });
  runtime.forwardChannelEvent(channel, { ...request, id: "input", method: "input" });
  plan = true;
  runtime.forwardChannelEvent(channel, request);
  assert.deepEqual([...channel.pendingUi.keys()], ["custom", "input", "one"]);
  assert.equal(sent.at(-1).id, request.id);
  const manager = new PiWorkerManager({ configStore: { getFullAccess: () => true } });
  for (const verifier of [true, false]) {
    manager._handleWorkerEvent({ kernel: "pi", client, verifier, status: "running" }, request);
    assert.equal(responses.at(-1).confirmed, !verifier);
  }
});

test("ACP 只在当前会话自动允许单次工具调用，不保存永久授权", () => {
  const client = new AntigravityAcpAdapter({ isFullAccess: () => true });
  client.activeTurn = {};
  client.sessionId = "mock";
  client.acpState = { currentMode: "default" };
  const replies = [];
  client._rpcRespond = async (_, response) => replies.push(response.outcome);
  const request = { method: "session/request_permission", id: 1, params: { sessionId: "mock", options: [
    { kind: "allow_always", optionId: "forever" }, { kind: "allow_once", optionId: "once" },
  ] } };
  client._handleServerRequest(request);
  assert.deepEqual(replies, [{ outcome: "selected", optionId: "once" }]);
  client._handleServerRequest({ ...request, id: 2, params: { ...request.params, sessionId: "other" } });
  client.acpState.currentMode = "plan";
  client._handleServerRequest({ ...request, id: 3 });
  assert.equal(replies.length, 1);
  assert.equal(client.pendingPermissions.size, 2);
});
