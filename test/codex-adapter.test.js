"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { EventEmitter, once } = require("node:events");
const { CodexAdapter } = require("../src/main/codex-adapter");
const { CodexSession } = require("../src/main/codex-session");
const { promptInput, turnUsage } = require("../src/main/codex-turn");
const { CODEX } = require("../src/main/chat-kernels");

async function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-codex-adapter-"));
  const server = new EventEmitter();
  const requests = [], events = [], writes = [];
  let count = 0;
  const notify = (method, data) => server.emit("notification", method, { threadId: "right", ...data });
  const item = (id, type, fields) => notify("item/completed", { item: { id, type, ...fields } });
  const last = method => requests.findLast(x => x.method === method)?.params;
  Object.assign(server, {
    start: async () => {}, stop() {}, write: message => writes.push(message),
    unsupported: id => writes.push({ id, unsupported: true }),
    async request(method, params) {
      requests.push({ method, params });
      if (method === "thread/start" || method === "thread/resume") return { thread: { id: "right" }, modelProvider: "openai" };
      if (method === "thread/turns/list") return { data: server.history || [{ id: "turn-1" }] };
      if (method === "turn/start") {
        const turn = { id: "turn-" + ++count };
        notify("item/started", { turnId: turn.id, item: { type: "userMessage", id: "echo", clientId: params.clientUserMessageId } });
        return { turn };
      }
      if (method === "turn/interrupt") throw new Error("offline");
      return {};
    },
  });
  const models = ["a", "b"].map(id => ({ id, provider: CODEX, levels: ["off", "low", "high"], reasoning: true, fastTier: "priority" }));
  const kernel = { saved: null, serverFor: () => server, accountKey: () => "fixture", verify: async () => ({ linked: false }),
    snapshot: () => ({ models, connected: true }), status: async () => kernel.snapshot(),
    savePermission: (_, mode) => { kernel.saved = mode; }, readPermission: () => kernel.saved };
  const desktop = { definitions: () => [{ name: "artifact", inputSchema: { type: "object" }, description: "demo" }],
    guidance: () => "fixture", commands: async () => [{ name: "check" }], isPlan: () => false, context: async () => "local sample",
    callTool: async () => ({ content: [{ type: "text", text: "ok" }, { type: "image", data: "AA==", mimeType: "image/png" }] }) };
  const client = new CodexAdapter({ sessionsRoot: root, codexKernel: kernel, artifactBridge: {}, desktop });
  client.on("event", e => events.push(e));
  client.start({ cwd: root, initialModelId: "a", initialThinkingLevel: "high" });
  await client.ready;
  const cmd = (type, options) => client.command({ type, ...options });
  const settled = async (status = "completed") => client.settle({ status });
  t.after(async () => {
    client.stop();
    await client.session.writes;
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { root, client, server, kernel, requests, events, writes, last, item, notify, desktop, cmd, settled };
}

test("empty Codex sessions stay in memory and keep per-thread settings across resume", async t => {
  const { client, cmd, last, item, notify, settled, events, server } = await fixture(t);
  const initial = await cmd("get_state");
  assert.equal(initial.thinkingLevel, "high");
  assert.equal((await cmd("get_commands")).commands[0].name, "check");
  assert.equal((await cmd("get_available_models")).models.length, 2);
  assert.deepEqual((await cmd("get_available_thinking_levels")).levels, ["off", "low", "high"]);
  await cmd("set_session_name", { name: " demo " });
  await cmd("set_fast_mode", { enabled: true, modelId: "a" });
  await cmd("set_thinking_level", { level: "low" });
  assert.ok(!fs.existsSync(initial.sessionFile));
  const composerInput = { type: "mention", name: "pdf", path: "plugin://pdf@local" };
  await cmd("prompt", { message: "first", composerInput });
  assert.deepEqual(last("turn/start").input[1], composerInput);
  assert.equal(last("thread/start").dynamicTools[0].name, "artifact");
  assert.equal(last("thread/start").sandbox, "workspace-write");
  assert.equal(last("turn/start").sandboxPolicy.type, "workspaceWrite");
  assert.equal(last("turn/start").additionalContext.pi_desktop.value, "local sample");
  assert.equal(last("turn/start").input[0].text, "first");
  assert.equal(last("turn/start").serviceTier, "priority");
  assert.equal(last("turn/start").effort, "low");
  await assert.rejects(cmd("compact"), /本轮/);
  await cmd("steer", { message: "second" });
  item("follow", "userMessage", { clientId: last("turn/steer").clientUserMessageId });
  notify("item/agentMessage/delta", { threadId: "another", itemId: "a", delta: "wrong" });
  notify("item/reasoning/summaryTextDelta", { itemId: "reason", delta: "checking" });
  notify("item/agentMessage/delta", { itemId: "a", delta: "partial" });
  item("a", "agentMessage", { text: "progress", phase: "commentary" });
  notify("item/agentMessage/delta", { itemId: "a", delta: "late" });
  item("b", "agentMessage", { text: "result", phase: "final_answer" });
  notify("thread/tokenUsage/updated", { tokenUsage: { last: { totalTokens: 20 }, modelContextWindow: 200,
    total: { totalTokens: 20, inputTokens: 15, cachedInputTokens: 2, outputTokens: 5 } } });
  await settled();
  const messages = events.find(e => e.type === "agent_end").messages;
  assert.deepEqual(messages.filter(m => m.role === "user").map(m => m.content), ["first", "second"]);
  assert.deepEqual(messages.filter(m => m.role === "assistant").map(m => m.phase), ["commentary", "final_answer"]);
  assert.equal(messages.at(-1).usage.input, 13);
  assert.equal((await cmd("get_session_stats")).contextUsage.percent, 10);
  await cmd("set_model", { modelId: "b" });
  await cmd("set_thinking_level", { level: "high" });
  await cmd("set_fast_mode", { enabled: false, modelId: "b" });
  assert.doesNotMatch(fs.readFileSync(initial.sessionFile, "utf8"), /local sample|wrong|late/);
  await cmd("new_session");
  assert.equal((await cmd("get_state")).model.id, "b");
  await cmd("set_thinking_level", { level: "off" });
  assert.ok(!fs.existsSync(client.session.file));
  server.history = [
    { id: "remote", status: "completed", items: [{ type: "agentMessage", id: "remote", text: "from phone" }] },
    { id: "turn-1" },
  ];
  await cmd("switch_session", { sessionPath: initial.sessionFile });
  const next = await cmd("get_state");
  assert.equal(next.sessionName, "demo");
  assert.equal(next.model.id, "b");
  assert.equal(next.thinkingLevel, "high");
  assert.equal(next.fastMode, false);
  assert.equal(client.session.lastTurnId, "remote");
  assert.equal(last("thread/resume").dynamicTools, undefined);
  assert.match(fs.readFileSync(initial.sessionFile, "utf8"), /from phone/);
  server.history = [{ id: "different" }];
  await assert.rejects(client.restoreRemoteTurns(), /分支/);
});

test("完全权限使 Codex 按轮次跳过审批，保留计划和用户输入，关闭后恢复原只读权限", async t => {
  const { client, cmd, server, last, desktop, writes, events, settled, kernel } = await fixture(t);
  await cmd("set_codex_permission", { sessionId: client.session.id, mode: "read-only" });
  desktop.fullAccess = true;
  await cmd("prompt", { message: "first" });
  assert.equal(last("thread/start").sandbox, "danger-full-access");
  assert.equal(last("turn/start").sandboxPolicy.type, "dangerFullAccess");
  assert.equal(last("turn/start").approvalPolicy, "never");
  const request = (id, method, params = {}) => server.emit("request", { id, method, params: { threadId: "right", turnId: client.turn.id, ...params } });
  request(1, "item/commandExecution/requestApproval");
  assert.equal(writes.at(-1).result.decision, "accept");
  request(2, "item/permissions/requestApproval", { permissions: { network: { enabled: true } } });
  assert.deepEqual(writes.at(-1).result, { permissions: { network: { enabled: true } }, scope: "turn" });
  request(3, "item/tool/requestUserInput", { questions: [{ id: "q", question: "which?" }] });
  assert.equal(events.at(-1).method, "input");
  await cmd("extension_ui_response", { id: events.at(-1).id, value: "first" });
  request(4, "item/fileChange/requestApproval", { turnId: "stale" });
  assert.equal(events.at(-1).method, "confirm");
  await settled();
  desktop.planTurn = true;
  await cmd("prompt", { message: "plan" });
  assert.equal(last("turn/start").sandboxPolicy.type, "readOnly");
  request(5, "item/commandExecution/requestApproval");
  assert.equal(writes.at(-1).result.decision, "decline");
  await settled();
  desktop.planTurn = desktop.fullAccess = false;
  await cmd("prompt", { message: "restored" });
  assert.equal(last("turn/start").sandboxPolicy.type, "readOnly");
  assert.equal(kernel.saved, "read-only");
  await settled();
});

test("Codex rejects stale authorizations and binds desktop calls to the active turn", async t => {
  const { client, cmd, last, server, kernel, desktop, notify, events, writes, settled, item } = await fixture(t);
  const sessionId = client.session.id;
  const mode = "danger-full-access";
  await assert.rejects(cmd("set_codex_permission", { mode, sessionId: "wrong", confirmed: true }), /会话/);
  await assert.rejects(cmd("set_codex_permission", { mode, sessionId }), /确认/);
  await cmd("set_codex_permission", { mode, sessionId, confirmed: true });
  assert.equal(kernel.saved, mode);
  desktop.planTurn = true;
  await cmd("prompt", { message: "plan" });
  assert.equal(last("turn/start").sandboxPolicy.type, "readOnly");
  const params = { threadId: "right", turnId: "turn-1", tool: "artifact", callId: "c", arguments: {} };
  const request = (id, method, patch) => server.emit("request", { id, method, params: { ...params, ...patch } });
  request(1, "item/commandExecution/requestApproval");
  assert.equal(writes.at(-1).result.decision, "decline");
  request(2, "item/tool/call", { turnId: "other" });
  assert.ok(writes.at(-1).unsupported);
  request(3, "item/tool/call");
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(writes.at(-1).result.contentItems[1].imageUrl, "data:image/png;base64,AA==");
  desktop.planTurn = false;
  request(4, "item/fileChange/requestApproval", { grantRoot: "demo" });
  await cmd("extension_ui_response", { id: events.at(-1).id, confirmed: false });
  assert.equal(writes.at(-1).result.decision, "decline");
  notify("item/started", { item: { type: "commandExecution", id: "run", command: "tests" } });
  notify("item/commandExecution/outputDelta", { itemId: "run", delta: "partial" });
  item("run", "commandExecution", { aggregatedOutput: "done", exitCode: 0 });
  item("call", "mcpToolCall", { server: "pi_desktop_session", tool: "artifact", status: "completed",
    result: { content: [{ text: JSON.stringify({ details: { type: "html" } }) }] } });
  const messages = (await cmd("get_messages")).messages;
  assert.equal(messages.at(-1).details.type, "html");
  await settled();
  await cmd("set_codex_permission", { sessionId, mode: "workspace-write" });
  kernel.savePermission = () => { throw new Error("save failed"); };
  await assert.rejects(cmd("set_codex_permission", { sessionId, mode: "read-only" }), /save failed/);
  assert.equal(last("thread/settings/update").sandboxPolicy.type, "workspaceWrite");
  assert.equal(client.session.permissionMode, "workspace-write");
  await cmd("compact");
  notify("thread/compacted", {});
  assert.equal(events.at(-1).type, "compaction_end");
  assert.equal(client.busy, false);
});

test("Codex interrupted prompts, process exit and malformed input settle without ghost turns", async t => {
  const { client, cmd, server, notify, events, root } = await fixture(t);
  assert.throws(() => promptInput({ images: [{ mimeType: "text/plain", data: "x" }] }));
  assert.throws(() => promptInput({ message: "" }));
  assert.equal(promptInput({ images: [{ mimeType: "image/webp", data: "AA==" }] }).input[0].type, "image");
  assert.equal(turnUsage({}, {}, null), null);
  await assert.rejects(CodexSession.load(root, root, path.join(root, "..", "other.jsonl")), /无效/);
  assert.equal((await client.sendCommand({ type: "compact" })).success, false);
  await cmd("prompt", { message: "cancel" });
  notify("item/started", { item: { type: "webSearch", id: "search", query: "demo" } });
  await cmd("abort");
  await client.session.writes;
  assert.equal(events.at(-1).type, "agent_settled");
  assert.ok(events.find(e => e.type === "tool_execution_end").isError);
  assert.equal(client.busy, false);
  server.removeAllListeners();
  await cmd("prompt", { message: "exit" });
  server.emit("exit", { code: 1 });
  await client.session.writes;
  assert.match(events.at(-1).error, /退出/);
  assert.equal(client.busy, false);
  const stop = once(client, "exit");
  client.stop();
  await stop;
  assert.equal((await client.sendCommand({ type: "get_state" })).success, false);
});

test("mobile prewarm shares one transport and waits for a prompt to create a thread", async t => {
  const { client, server, kernel, requests, cmd, settled } = await fixture(t);
  let starts = 0, verifies = 0;
  server.start = async () => { starts++; };
  kernel.verify = async () => { verifies++; return { linked: false }; };
  await Promise.all([client.prepareServer(), client.prepareServer()]);
  assert.equal(starts, 1);
  assert.equal(requests.length, 0);
  assert.equal(verifies, 0);
  await cmd("prompt", { message: "send" });
  assert.equal(starts, 1);
  assert.equal(verifies, 1);
  assert.equal(requests.filter(r => r.method === "thread/start").length, 1);
  await settled();
});
