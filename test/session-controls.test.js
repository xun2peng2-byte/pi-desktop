"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const os = require("node:os");
const vm = require("node:vm");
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

function loadRendererScript(relativePath, sandbox = {}) {
  const fullPath = path.join(__dirname, "..", relativePath);
  const code = fs.readFileSync(fullPath, "utf8");
  const context = vm.createContext({
    console,
    Date,
    Math,
    JSON,
    Set,
    Map,
    Array,
    Object,
    String,
    Number,
    Boolean,
    RegExp,
    Error,
    Promise,
    ...sandbox,
  });
  vm.runInContext(code, context, { filename: fullPath });
  return context;
}

test("ACP tool icons parse MCP namespaces, label ACP/Swarm tools and extract PascalCase args", () => {
  const win = {};
  const ctx = loadRendererScript("src/renderer/tool-icons.js", { window: win });
  assert.deepEqual({ ...win.PiToolIcons.parseMcpToolName("mcp__pi-desktop__database") }, { server: "pi desktop", tool: "database" });
  assert.deepEqual({ ...win.PiToolIcons.parseMcpToolName("mcp_github.search_code") }, { server: "github", tool: "search_code" });
  assert.equal(win.PiToolIcons.parseMcpToolName("read_file"), null);
  assert.equal(ctx.toolIconName("mcp__pi-desktop__database"), "database");
  assert.equal(ctx.toolIconName("mcp__custom__inspect"), "mcp");
  assert.equal(ctx.toolIconName("swarm"), "swarm");
  assert.equal(ctx.toolIconName("ssh_exec"), "ssh");
  assert.equal(ctx.toolRowLabel("run_command"), "运行命令");
  assert.equal(ctx.toolRowLabel("post_message"), "蜂群发帖");
  assert.equal(ctx.toolKeyArg({ CommandLine: "pnpm test" }, "run_command"), "pnpm test");
  assert.equal(ctx.toolKeyArg({ TargetFile: "src/app.js" }, "edit_file"), "src/app.js");
  assert.equal(ctx.toolKeyArg({ source: "prod", action: "query" }, "database"), "prod · query");
});

test("ACP UX helpers synthesize diffs, scope plan updates, clean thinking summaries and format telemetry", () => {
  const runMetrics = require("../src/renderer/run-metrics");
  const todoClasses = new Set(["hidden"]);
  const todoPanel = {
    innerHTML: "",
    classList: {
      add: (c) => todoClasses.add(c),
      remove: (c) => todoClasses.delete(c),
      toggle: (c, on) => (on ? todoClasses.add(c) : todoClasses.delete(c)),
      contains: (c) => todoClasses.has(c),
    },
    replaceChildren() { this.innerHTML = ""; },
    addEventListener() {},
  };
  const win = { PiRunMetrics: runMetrics };
  const state = { activeFile: "session-a.jsonl", acpPlan: [], acpPlanFile: "", todo: null, todoCollapsed: true };
  const ctx = loadRendererScript("src/renderer/chat-blocks.js", {
    window: win,
    state,
    els: { todoPanel },
    escapeHtml: (s) => String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;"),
    fmtDuration: (s) => (s < 1 ? `${Math.round(s * 1000)}ms` : `${s.toFixed(1)}s`),
    fmtTokens: (n) => String(n),
    runStatsFolded: (b) => !!(b && b.foldedIntoActions && b.finalized),
    scheduleSessionInspectorRender: () => {},
  });

  // Diff synthesis for ACP details.diffs and edit args
  const acpDiff = ctx.toolPatch({
    name: "edit",
    details: { diffs: [{ path: "src/a.js", oldText: "const x = 1;\n", newText: "const x = 2;\n" }] },
  });
  assert.match(acpDiff, /--- src\/a\.js/);
  assert.match(acpDiff, /-const x = 1;/);
  assert.match(acpDiff, /\+const x = 2;/);
  const editArgDiff = ctx.toolPatch({
    name: "edit",
    args: { Path: "src/b.js", Target: "oldFn()", Replacement: "newFn()" },
  });
  assert.match(editArgDiff, /-oldFn\(\)/);
  assert.match(editArgDiff, /\+newFn\(\)/);

  // Plan strip normalization + session scoping (state.acpPlan stays an Array)
  win.applyAcpPlanUpdate([
    { content: "Audit renderer", status: "completed", priority: "high" },
    { content: "Implement dock", status: "in_progress", priority: "medium" },
  ]);
  assert.equal(Array.isArray(state.acpPlan), true);
  assert.equal(state.acpPlan.length, 2);
  assert.equal(todoClasses.has("hidden"), false);
  assert.match(todoPanel.innerHTML, /计划进度/);
  assert.match(todoPanel.innerHTML, /1\/2/);
  assert.match(todoPanel.innerHTML, /50%/);
  state.activeFile = "session-b.jsonl";
  assert.equal(ctx.activePlanTasks().tasks.length, 0);

  // Reasoning summary strips markdown syntax and tracks latest line while running
  assert.equal(ctx.reasoningSummary("## Inspecting `app.js`\n- Checking **diff**", true), "Checking diff");
  assert.equal(ctx.reasoningSummary("## Inspecting `app.js`\n- Checking **diff**", false), "Inspecting app.js");

  // Special fence detector skips regular code blocks during streaming and detects split GenUI/Widget openers
  assert.equal(ctx.hasSpecialFenceMarker("```js\nconst x = 1;\n```", "", false, true), false);
  assert.equal(ctx.hasSpecialFenceMarker("hello\n```di", "hello\n```", false, true), false);
  assert.equal(ctx.hasSpecialFenceMarker("hello\n```dil\n<title>A</title>", "hello\n```di", false, true), true);
  assert.equal(ctx.hasSpecialFenceMarker("text\n~~~intelligent-ui\n", "text\n~~~int", false, true), true);
  assert.equal(ctx.hasSpecialFenceMarker("text\n```widget\n{}", "text\n```wid", false, true), true);

  // Turn actions telemetry works for historical ACP answers without live statsBlock
  const telemetry = ctx.formatTurnActionsTelemetry({
    answers: [{
      message: {
        acpTiming: { totalDurationMs: 2800, firstTokenMs: 420 },
        usage: { input: 1000, output: 205, total: 1205 },
      },
    }],
  });
  assert.ok(telemetry);
  assert.match(telemetry.text, /2\.8s/);
  assert.match(telemetry.text, /TTFT 420ms/);
  assert.match(telemetry.text, /tok\/s/);
  assert.match(telemetry.text, /1\.2K tok/);
});

test("ACP permission requests normalize risk levels, option kinds and legacy text fallback", () => {
  const ctx = loadRendererScript("src/renderer/extension-ui.js", {
    window: {},
    document: { addEventListener() {}, getElementById: () => null },
    els: { appModalOverlay: { classList: { contains: () => true } } },
  });
  assert.equal(ctx.isAcpPermissionRequest({ method: "select", id: "acp-perm-1", options: ["允许一次"] }), true);
  assert.equal(ctx.isAcpPermissionRequest({ method: "select", id: "ext-1", options: ["A"] }), false);

  const highRisk = ctx.normalizeAcpPermission({
    method: "select",
    id: "acp-perm-2",
    acpPermission: {
      toolCall: { name: "run_command", kind: "execute", title: "Clean build", command: "rm -rf ./dist" },
      options: [
        { optionId: "allow_once", label: "允许一次", kind: "allow_once" },
        { optionId: "allow_always", label: "始终允许", kind: "allow_always" },
        { optionId: "reject_once", label: "拒绝", kind: "reject_once" },
      ],
    },
  });
  assert.equal(highRisk.risk.level, "high");
  assert.equal(highRisk.command, "rm -rf ./dist");
  assert.deepEqual(highRisk.options.map((o) => ctx.acpPermButtonTone(o.kind)), ["primary", "warn", "danger"]);

  const legacyFallback = ctx.normalizeAcpPermission({
    method: "select",
    id: "acp-perm-3",
    title: "Antigravity 权限确认",
    message: "工具：bash\n命令：npm test",
    options: ["允许一次", "拒绝"],
  });
  assert.equal(legacyFallback.command, "npm test");
  assert.equal(legacyFallback.risk.level, "medium");
  assert.equal(legacyFallback.options[0].kind, "allow_once");
  assert.equal(legacyFallback.options[1].kind, "reject_once");
});

test("ACP slash command updates merge inputHint while preserving skill commands", () => {
  const source = fs.readFileSync(path.join(__dirname, "..", "src/renderer/session-controls.js"), "utf8");
  const start = source.indexOf("function updateAcpCommands(");
  const end = source.indexOf("\nif (typeof window", start);
  assert.ok(start >= 0 && end > start);
  let popupRefreshed = 0;
  const state = {
    commands: [
      { name: "deploy", description: "Deploy skill", source: "skill" },
      { name: "old-acp", description: "Stale", source: "acp" },
    ],
  };
  const ctx = vm.createContext({
    state,
    slashVisible: () => true,
    updateSlashPopup: () => { popupRefreshed += 1; },
  });
  vm.runInContext(source.slice(start, end), ctx);
  ctx.updateAcpCommands([
    { name: "/review", description: "Review PR", inputHint: "<pr-number>" },
    { name: "deploy", description: "Duplicate", inputHint: "<env>" },
  ]);
  assert.equal(popupRefreshed, 1);
  assert.deepEqual(Array.from(state.commands, (c) => c.name), ["deploy", "review"]);
  assert.equal(state.commands[1].description, "Review PR · <pr-number>");
  assert.equal(state.commands[1].inputHint, "<pr-number>");
});

test("ACP mode list normalizes string arrays, object items and empty fallbacks", () => {
  const source = fs.readFileSync(path.join(__dirname, "..", "src/renderer/session-controls.js"), "utf8");
  const start = source.indexOf("const ACP_MODE_META =");
  const end = source.indexOf("\nfunction updateAcpModePicker(", start);
  assert.ok(start >= 0 && end > start);
  const state = { session: { acpModes: ["default", "plan", "accept-edits", "auto"] } };
  const ctx = vm.createContext({ state });
  vm.runInContext(source.slice(start, end), ctx);

  const fromStrings = Array.from(ctx.acpAvailableModes(), (m) => ({ id: m.id, label: m.label }));
  assert.deepEqual(fromStrings, [
    { id: "default", label: "默认模式" },
    { id: "plan", label: "计划模式" },
    { id: "accept-edits", label: "自动编辑" },
    { id: "auto", label: "自动执行" },
  ]);

  state.session.acpModes = [{ value: "accept-edits" }, { id: "custom", name: "自定义模式", description: "说明" }];
  const fromObjects = Array.from(ctx.acpAvailableModes(), (m) => ({ id: m.id, label: m.label, desc: m.desc }));
  assert.deepEqual(fromObjects, [
    { id: "accept-edits", label: "自动编辑", desc: "自动批准文件修改，终端命令仍需确认" },
    { id: "custom", label: "自定义模式", desc: "说明" },
  ]);

  state.session.acpModes = [null, {}, ""];
  const fromInvalid = Array.from(ctx.acpAvailableModes(), (m) => m.id);
  assert.deepEqual(fromInvalid, ["default", "accept-edits", "auto", "plan"]);
});
