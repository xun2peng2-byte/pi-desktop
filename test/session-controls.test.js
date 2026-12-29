"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const os = require("node:os");
const { EventEmitter } = require("node:events");
const { AgentEnvironment } = require("../src/main/agent-environment");
const { AntigravityAcpAdapter, normalizeAcpToolCall, readAcpSessionHeader } = require("../src/main/antigravity-acp-client");
const { AgentCoordinator } = require("../src/main/agent-coordinator");
const { MemoryService } = require("../src/main/memory-service");
const { DesktopTools } = require("../src/main/desktop-tools");
const { createRemoteChannels } = require("../src/main/remote-channels");
const { WorkspaceCheckpoints } = require("../src/main/workspace-checkpoints");
const { schemaObjects } = require("../src/main/db/schema-objects");
const git = require("../src/main/git");

function temporary(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-session-controls-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("WSL discovery is async, honors custom drive mounts and rejects foreign distributions", async () => {
  const calls = [];
  const runtime = new AgentEnvironment({ environment: "wsl", platform: "win32", exec: (bin, args, options, done) => {
    const last = args.at(-1);
    calls.push(last);
    const output = last === "command -v node" ? "/usr/bin/node\n" : last === "WSL_DISTRO_NAME" ? "Debian" :
      last === "process.versions.node" ? "22.20.0" : "c:/mnt/c/\ne:/disk/e/\n";
    setImmediate(() => done(null, output));
  } });
  await runtime.check();
  assert.equal(runtime.toAgentPath("E:\\abc\\a.txt"), "/disk/e/abc/a.txt");
  assert.equal(runtime.toHostPath("/disk/e/abc/a.txt"), "E:\\abc\\a.txt");
  assert.equal(runtime.toHostPath("/home/dev/file"), "\\\\wsl.localhost\\Debian\\home\\dev\\file");
  assert.throws(() => runtime.toAgentPath("\\\\wsl.localhost\\Arch\\file"));
  assert.equal(runtime.resolveNode(), "/usr/bin/node");
  assert.equal(calls.length, 4);
});

test("ACP mirror reads a long JSONL incrementally and skips partial tail records", async t => {
  const file = path.join(temporary(t), "mirror.jsonl");
  fs.writeFileSync(file, [{ type: "session", acp: { sessionId: "x" } }, { type: "session_info", name: "review" },
    { type: "message", message: { role: "user", content: "a".repeat(70000) } },
    { type: "message", id: "last", message: { role: "assistant" } }].map(v => JSON.stringify(v)).join("\n") + "\n{");
  const parsed = await readAcpSessionHeader(file);
  assert.equal(parsed.lastEntryId, "last");
  assert.equal(parsed.messageCount, 2);
  assert.equal(parsed.sessionName, "review");
  assert.equal(normalizeAcpToolCall({ name: "mcp__pi-desktop-session__artifact" }).toolName, "artifact");
});

test("ACP resumes after a steer and never resumes after explicit abort", async () => {
  const client = new AntigravityAcpAdapter();
  const calls = [];
  client.proc = {};
  client.streaming = true;
  client.sessionId = "id";
  client._rpcNotify = async method => calls.push(method);
  client._startPromptTurn = ({ message }) => { calls.push(message); return { success: true }; };
  for (const message of ["one", "two"]) assert.ok((await client.sendCommand({ type: "steer", message })).success);
  assert.equal(await client._resumeSteer(), true);
  assert.deepEqual(calls, ["session/cancel", "one\ntwo"]);
  await client.sendCommand({ type: "steer", message: "no" });
  await client.sendCommand({ type: "abort" });
  assert.equal(await client._resumeSteer(), false);
});

test("native plan review binds the approval to a session and keeps current turn restricted", async () => {
  const session = { sessionFile: "s", backend: "codex", cwd: "project", running: true, busy: true, mode: "workspace-write" };
  let enabled = true;
  const bridge = new DesktopTools({ services: { memory: { handle: () => ({ active: false }) } }, session: () => session,
    artifactBridge: { isPlanSession: () => enabled, handle: body => { if (body.action === "plan-set") enabled = body.on; return {}; } } });
  let prompt;
  bridge.emitUi = e => { if (e.type === "extension_ui_request") prompt = e; };
  assert.match(await bridge.context("request"), /计划模式/);
  const pending = bridge.callTool("exit_plan_mode", { plan: "Add a test" });
  assert.equal(prompt.method, "select");
  assert.equal(bridge.respond({ id: "unknown" }), false);
  assert.equal(bridge.respond({ id: prompt.id, value: JSON.stringify({ decision: "approve", plan: "Run the test" }) }), true);
  assert.equal((await pending).isError, undefined);
  assert.equal(enabled, false);
  assert.equal(bridge.approved.text, "Run the test");
  assert.ok((await bridge.callTool("memory", { action: "save" })).isError);
  await bridge.shutdown();
});

test("desktop tool permissions, scoped worker lookups and authenticated hooks", async () => {
  const session = { sessionFile: "s", backend: "codex", cwd: "project", running: true, busy: true, mode: "workspace-write" };
  const calls = [];
  const tools = new DesktopTools({ services: {
    ssh: { executeReference: async () => { calls.push("ssh"); return { exitCode: 0, output: "ok" }; } },
    worker: { readSettings: () => ({ enabled: true }), getWorker: () => ({ worker: { parentSessionFile: "other" } }) },
  }, session: () => session, beforeTool: async name => calls.push(name) });
  const events = [];
  tools.emitUi = e => events.push(e);
  const invoke = () => tools.callTool("ssh_exec", { connection: "mock", command: "demo" });
  const denied = invoke();
  tools.cancelQuestions();
  assert.ok((await denied).isError);
  assert.equal(calls.length, 0);
  const accepted = invoke();
  tools.respond({ id: events.at(-1).id, confirmed: true });
  assert.equal((await accepted).content[0].text, "ok");
  assert.deepEqual(calls, ["ssh_exec", "ssh"]);
  const changed = invoke();
  session.sessionFile = "other";
  tools.respond({ id: events.at(-1).id, confirmed: true });
  assert.ok((await changed).isError);
  session.sessionFile = "s";
  assert.ok((await tools.callTool("pi_worker_status", { workerId: "x" })).isError);
  await tools.shutdown();
});

test("remote plan and permission actions stay bound to the idle mounted channel", async () => {
  const file = "one.jsonl", sent = [];
  const bundle = { state: { sessionId: "local", model: { id: "test", provider: "codex-app-server" } } };
  const channel = { sessionFile: file, backend: "codex", client: { running: true, sendCommand: cmd => {
    sent.push(cmd); return { success: true };
  } }, bundleCache: { invalidate() {} } };
  const remote = createRemoteChannels({ pool: new Map([[file, channel]]), state: { activeKey: "another" },
    isChannelBusy: c => c.busy, mountSessionHeadless: async () => bundle,
    runChannelOperation: async (_, task) => task(), syncSessionSettings: async () => ({ ok: true }),
    channelBundle: () => bundle, now: Date.now, planModeStore: { set: (key, val) => { assert.equal(key, file); return val; } },
    broadcastPlanMode: event => sent.push(event) });
  await remote.changeRemoteSetting(file, { type: "set_codex_permission", mode: "read-only", sessionId: "foreign" });
  assert.equal(sent[0].sessionId, "local");
  await remote.changeRemoteSetting(file, { type: "set_plan_mode", enabled: true });
  assert.deepEqual(sent.at(-1), { sessionFile: file, on: true });
  await assert.rejects(remote.changeRemoteSetting(file, { type: "set_acp_mode", mode: "plan" }));
  await assert.rejects(remote.changeRemoteSetting(file, { type: "set_plan_mode", enabled: false }, () => false));
  channel.busy = true;
  await assert.rejects(remote.changeRemoteSetting(file, { type: "set_plan_mode", enabled: false }));
});

test("swarm routes only to live matching project terminals and reports stalled and quota tasks", async t => {
  const cwd = temporary(t);
  const workers = Object.assign(new EventEmitter(), {
    listWorkers: () => [{ id: "task", title: "review", parentSessionFile: "s", status: "running", lastActivity: 1 }],
    listAvailableModels: () => [],
  });
  const records = [{ summary: { id: "a", boundTerminalId: "terminal", hasLiveProcess: true, workspacePaths: [cwd] },
    snapshot: { members: [{ name: "reviewer", alert: { kind: "quota" } }] } }];
  const calls = [];
  const svc = new AgentCoordinator({ workers, remote: {}, terminalSwarm: { coordinationRecords: async () => records,
    memberAction: async args => { calls.push(args); return { dispatched: true }; } } });
  t.after(() => svc.shutdown());
  const { tasks } = await svc.handle("s", cwd, { type: "agents_list" });
  assert.equal(tasks.length, 2);
  assert.equal(tasks[1].alert, "配额不足");
  assert.ok(tasks[0].alert.includes("无进展"));
  await svc.handle("s", cwd, { id: tasks[1].id, action: "nudge" });
  assert.equal(calls[0].terminalId, "terminal");
  await assert.rejects(svc.handle("s", cwd, { id: tasks[1].id, action: "nudge" }, () => false));
  await assert.rejects(svc.handle("other", path.join(cwd, "unrelated"), { id: tasks[1].id, action: "nudge" }));
});

test("concurrent memory updates serialize and reject stale revisions", async t => {
  const dir = temporary(t);
  const service = new MemoryService({ file: path.join(dir, "memory.json") });
  t.after(() => service.shutdown());
  await service.handle({ action: "configure", patch: { enabled: true } }, false);
  const save = name => service.handle({ action: "save", title: name, text: "fact", scope: "global" });
  await Promise.all([save("one"), save("two"), save("three")]);
  const { items } = await service.handle({ action: "list" });
  assert.equal(items.length, 3);
  await service.handle({ ...items[0], text: "revised", action: "save" });
  await assert.rejects(service.handle({ ...items[0], action: "delete" }), /已被修改/);
  await assert.rejects(service.handle({ action: "save", title: "credentials", text: "password=secretvalue", scope: "global" }));
});

test("fork preview supports selective rollback, keeps conflicting edits and permits undo on target", async t => {
  const root = temporary(t);
  const cwd = path.join(root, "project");
  fs.mkdirSync(cwd);
  const store = new WorkspaceCheckpoints({ dataDir: path.join(root, "backups"), fs, path, git });
  const write = (name, data) => fs.writeFileSync(path.join(cwd, name), data);
  const read = name => fs.readFileSync(path.join(cwd, name), "utf8");
  write("a", "old");
  const from = { sessionFile: "source", cwd, message: "change" };
  const turn = await store.beginTurn(from);
  write("a", "new"); write("b", "created");
  const record = await store.finishTurn(turn);
  write("b", "manual");
  const preview = await store.preview(from);
  assert.deepEqual(preview.conflicts, ["b"]);
  assert.equal((await store.diff("source", record.id, "a", true)).before, "old");
  await assert.rejects(store.restoreBeforeMessage(from), /停止恢复/);
  const restoredToken = await store.restoreBeforeMessage({ ...from, selection: ["a"] });
  assert.equal(read("a"), "old");
  assert.equal(read("b"), "manual");
  await store.forkSession({ sourceFile: "source", targetFile: "fork", restoredToken });
  await store.undoTurn("fork");
  assert.equal(read("a"), "new");
});

test("SQLite returns distinct view and trigger definitions without modifying records", async () => {
  const raw = { conn: new (require("node:sqlite").DatabaseSync)(":memory:") };
  try {
    raw.conn.exec("CREATE TABLE orders(id INTEGER); CREATE VIEW v_orders AS SELECT * FROM orders; CREATE TRIGGER new_order AFTER INSERT ON orders BEGIN SELECT 1; END;");
    const data = await schemaObjects({ raw, type: "sqlite", adapter: require("../src/main/db/sqlite") });
    assert.deepEqual(data.objects.map(item => item.kind).sort(), ["trigger", "view"]);
    assert.ok(data.objects.every(item => item.ddl.includes("orders")));
    assert.equal(raw.conn.prepare("SELECT COUNT(*) AS n FROM orders").get().n, 0);
  } finally { raw.conn.close(); }
});

test("only a single confirmed tool call in the active legacy Codex turn is approved", () => {
  const { CodexRequests } = require("../src/main/codex-requests");
  const replies = [], prompts = [];
  const ui = new CodexRequests((id, result) => replies.push({ id, ...result }), form => prompts.push(form));
  const params = { threadId: "ours", turnId: "turn", serverName: "pi_desktop_session", mode: "form",
    _meta: { codex_approval_kind: "mcp_tool_call", tool_params: { title: "demo" } },
    requestedSchema: { type: "object", properties: {} }, message: "artifact" };
  const receive = (id, patch) => ui.receive({ method: "mcpServer/elicitation/request", id, params: { ...params, ...patch } }, "ours", "workspace-write", "turn");
  assert.equal(receive(0, { threadId: "foreign" }), false);
  receive(1, { serverName: "unknown" });
  receive(2, { turnId: "old" });
  receive(3, { requestedSchema: { type: "object", properties: { secret: {} } } });
  assert.deepEqual(replies.map(r => r.action), ["decline", "decline", "decline"]);
  assert.equal(prompts.length, 0);
  receive(4);
  assert.match(prompts[0].message, /demo/);
  ui.respond({ id: prompts[0].id, confirmed: true, cancelled: true });
  assert.equal(replies.at(-1).action, "decline");
  receive(5);
  ui.respond({ id: prompts[1].id, confirmed: true });
  ui.respond({ id: prompts[1].id, confirmed: true });
  assert.deepEqual(replies.at(-1), { id: 5, action: "accept", content: {} });
  assert.equal(replies.length, 5);
});

test("browser sessions are isolated per client and closed at the end of the turn", async () => {
  const opened = [], closed = [];
  const session = { sessionFile: "same", cwd: "project", busy: true, running: true, backend: "codex", mode: "danger-full-access" };
  const browser = {
    execute: async ({ sessionId }, signal) => { opened.push({ sessionId, signal }); return { text: "ok" }; },
    closeSession: id => closed.push(id),
  };
  const make = () => new DesktopTools({ services: { browser }, session: () => session });
  const first = make(), second = make();
  for (const client of [first, first, second]) assert.equal((await client.callTool("browser", { action: "open" })).isError, undefined);
  assert.equal(opened[0].sessionId, opened[1].sessionId);
  assert.notEqual(opened[0].sessionId, opened[2].sessionId);
  await first.endTurn();
  assert.equal(opened[0].signal.aborted, true);
  assert.equal(opened[2].signal.aborted, false);
  assert.deepEqual(closed, [opened[0].sessionId]);
  await first.shutdown();
  await second.shutdown();
  assert.deepEqual(closed, [opened[0].sessionId, opened[2].sessionId]);
});
