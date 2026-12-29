"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const path = require("node:path");
const fs = require("node:fs");
const os = require("node:os");
const { EventEmitter } = require("node:events");
const git = require("../src/main/git");
const { inspect } = require("../src/main/git-inspect");
const { search, replace, language } = require("../src/main/project-search");
const { parseCron, normalizeRule, Automation } = require("../src/main/automation");
const { MemoryService } = require("../src/main/memory-service");
const { sessionToMarkdown } = require("../src/main/sessions");
const { sessionCommand } = require("../src/main/remote-control");
const { DesktopTools } = require("../src/main/desktop-tools");
const { PiWorkerManager } = require("../src/main/pi-worker-manager");
const { AntigravityAcpAdapter } = require("../src/main/antigravity-acp-client");

function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-wb-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 }));
  return root;
}

test("project-wide replace checks revisions before writing and keeps CRLF and literal dollars", async t => {
  const root = fixture(t);
  for (const name of ["a.txt", "b.ts", ".env", "bin.png"]) fs.writeFileSync(path.join(root, name), "a+$\r\na+$");
  const result = await search(root, { query: "a+$" }, git);
  assert.equal(result.total, 4);
  const b = path.join(root, "b.ts");
  const a = path.join(root, "a.txt");
  const request = { query: "a+$", files: result.matches, replacement: "$&" };
  fs.writeFileSync(b, "new");
  await assert.rejects(replace(root, request, git), /重新搜索/);
  assert.equal(fs.readFileSync(a, "utf8"), "a+$\r\na+$");
  await assert.rejects(replace(root, { ...request, files: [{ file: "../x" }] }, git));
  const one = await replace(root, { ...request, files: result.matches.filter(row => row.file === "a.txt") }, git);
  assert.equal(one.count, 2);
  assert.equal(fs.readFileSync(a, "utf8"), "$&\r\n$&");
});

test("local language worker resolves definitions across files and reports mismatched types", async t => {
  const root = fixture(t);
  const file = path.join(root, "test.ts");
  const text = 'import { value } from "./dep";\nconst x: string = value;';
  fs.writeFileSync(file, text);
  fs.writeFileSync(path.join(root, "dep.ts"), "export const value = 3;");
  const result = await language(root, { file, text, offset: text.lastIndexOf("value") }, git);
  assert.ok(result.diagnostics.some(d => d.text.includes("2322")));
  assert.equal(path.basename(result.definitions[0].path), "dep.ts");
});

test("stash preview locks identity, pop and blame use literal paths", async t => {
  const root = fixture(t);
  const run = async (...args) => {
    const r = await git.runGit(args, root);
    assert.equal(r.code, 0, r.stderr);
    return r.stdout;
  };
  const file = "one [1].txt";
  const write = text => fs.writeFileSync(path.join(root, file), text);
  await run("init");
  await run("config", "user.name", "Workbench");
  await run("config", "user.email", "test@example.invalid");
  write("before\n");
  await run("add", "-A");
  await run("commit", "-m", "first");
  const history = await inspect(root, { action: "history", file });
  assert.equal(history.commits[0].subject, "first");
  assert.equal((await inspect(root, { action: "blame", file })).lines[0].hash, history.commits[0].hash);
  write("after\n");
  await run("stash", "push", "-m", "first stash");
  const entry = (await inspect(root, { action: "stashes" })).stashes[0];
  const options = { ...entry, repo: root };
  assert.match((await inspect(root, { ...options, action: "preview" })).patch, /\+after/);
  write("replaced\n");
  await run("stash", "push", "-m", "newest");
  await assert.rejects(inspect(root, { ...options, action: "drop" }), /已变化/);
  const latest = (await inspect(root, { action: "stashes" })).stashes[0];
  await inspect(root, { ...latest, repo: root, action: "drop" });
  await inspect(root, { ...options, action: "apply" });
  assert.equal((await inspect(root, { action: "stashes" })).stashes.length, 1);
  await run("restore", "--worktree", "--", ".");
  await inspect(root, { ...options, action: "pop" });
  assert.equal((await inspect(root, { action: "stashes" })).stashes.length, 0);
  assert.equal(fs.readFileSync(path.join(root, file), "utf8").trim(), "after");
});

test("FTS and optional cosine ranking use project scope and paused-session privacy", async t => {
  const root = fixture(t);
  const history = path.join(root, "previous.jsonl");
  fs.writeFileSync(history, JSON.stringify({ type: "compaction", summary: "订单退款单据回写" }));
  const service = new MemoryService({ file: path.join(root, "memory.json"),
    listSessions: async () => [{ file: history, cwd: root, title: "订单回写", mtime: Date.now() }] });
  t.after(() => service.shutdown());
  const call = (action, input = {}) => service.handle({ action, cwd: root, sessionFile: "current", ...input }, false);
  assert.equal((await call("context")).active, false);
  await call("configure", { patch: { enabled: true, vectors: true, history: true } });
  await call("save", { title: "退款策略", text: "订单退款优先使用原支付渠道", scope: "project" });
  await call("save", { title: "Secret project", text: "隐藏内容", scope: "project", cwd: path.join(root, "other") });
  for (let i = 0; i < 12; i++) await call("save", { title: "偏好 " + i, text: "黑色边框", scope: "global" });
  const data = await call("context", { query: "订单退款" });
  assert.equal(data.items[0].title, "退款策略");
  assert.ok(data.items.some(i => i.source === "history"));
  assert.ok(data.items.every(i => i.text !== "隐藏内容"));
  assert.ok(data.items.length <= 8);
  assert.deepEqual((await call("search", { query: "unmatchedword" })).items, []);
  assert.ok((await call("context", { query: "unmatchedword" })).items.every(i => i.scope === "global"));
  assert.equal((await call("search", { query: "订单" })).items.length, 2);
  await call("configure", { patch: { paused: true } });
  assert.deepEqual((await call("context", { query: "订单退款" })).items, []);
});

test("Markdown export streams readable messages, excluding tool details", async t => {
  const root = fixture(t);
  const source = path.join(root, "session.jsonl");
  const dest = path.join(root, "session.md");
  fs.writeFileSync(source, JSON.stringify({ type: "session", cwd: "project" }) + "\n" +
    ["user", "toolResult", "assistant"].map(role => JSON.stringify({ type: "message", message: { role, content: role } })).join("\n") + "\n{");
  await sessionToMarkdown(source, { destination: dest });
  const text = fs.readFileSync(dest, "utf8");
  assert.equal(text, await sessionToMarkdown(source));
  assert.match(text, /user[\s\S]+assistant/);
  assert.doesNotMatch(text, /toolResult/);
});

test("cron supports ranges and Sunday 7, coalesces a minute and fails closed before commit", async t => {
  const cwd = fixture(t);
  const now = new Date(2026, 11, 27, 2, 15);
  assert.ok(parseCron("*/15 1-4 * * 7")(now));
  assert.ok(!parseCron("0,45 1-4 * * 7")(now));
  for (const invalid of ["x", "60 * * * *", "*/0 * * * *", "2 1 * 16 2"]) assert.throws(() => parseCron(invalid));
  const rule = { title: "fixture", trigger: "cron", cron: "*/15 * * * *", action: "program", program: process.execPath, args: ["-e", "process.exit(0)"], cwd, enabled: true };
  assert.throws(() => normalizeRule(rule, []));
  const config = { desktopRules: [normalizeRule(rule, [cwd])] };
  const reports = [];
  const a = new Automation({ config: { load: () => config, update: fn => fn(config) }, projects: () => [cwd],
    report: row => reports.push(row), now: () => now.getTime() });
  t.after(() => a.shutdown());
  a.tick(); a.tick();
  for (let i = 0; i < 100 && a.running.size; i++) await new Promise(resolve => setTimeout(resolve, 20));
  a.tick();
  assert.equal(reports.length, 1);
  assert.equal(reports[0].status, "成功");
  config.desktopRules = [normalizeRule({ ...rule, trigger: "git_before_commit", args: ["-e", "process.exit(5)"] }, [cwd])];
  await assert.rejects(a.fire("git_before_commit", { cwd }), /退出码 5/);
});

test("mobile settings require explicit elevated authorization, reject unsafe fields", () => {
  assert.throws(() => sessionCommand({ type: "set_codex_permission", mode: "danger-full-access" }));
  assert.throws(() => sessionCommand({ type: "set_acp_mode", mode: "auto" }));
  assert.throws(() => sessionCommand({ type: "set_plan_mode", enabled: "true" }));
  assert.deepEqual(sessionCommand({ type: "set_acp_mode", mode: "plan", extra: true }), { type: "set_acp_mode", mode: "plan", confirmed: false });
  assert.deepEqual(sessionCommand({ type: "set_plan_mode", enabled: true }), { type: "set_plan_mode", enabled: true });
  assert.throws(() => sessionCommand({ type: "agent_control", id: "1", action: "kill" }));
});

test("private ACP MCP uses expiring session authority and blocks writes in plan mode", async t => {
  const calls = [];
  const current = { running: true, busy: true, mode: "default", sessionFile: "session", cwd: fixture(t), backend: "antigravity-acp" };
  const bridge = new DesktopTools({ services: { memory: { handle: args => { calls.push(args); return { ok: true }; } } },
    artifactBridge: { isPlanSession: () => false }, session: () => current });
  t.after(() => bridge.shutdown());
  const endpoint = await bridge.attach();
  const invoke = (method, params, token = endpoint.headers[0].value) => fetch(endpoint.url, { method: "POST",
    headers: { Authorization: token, "Content-Type": "application/json" }, body: JSON.stringify({ id: 1, jsonrpc: "2.0", method, params }) });
  assert.equal((await invoke("tools/list", {}, "Bearer wrong")).status, 401);
  const tools = (await (await invoke("tools/list", {})).json()).result.tools;
  for (const name of ["memory", "draw_diagram", "artifact"]) assert.ok(tools.some(tool => tool.name === name));
  const save = () => bridge.callTool("memory", { sessionFile: "foreign", cwd: "foreign", action: "save" });
  await save();
  assert.equal(calls[0].sessionFile, "session");
  assert.equal(calls[0].cwd, current.cwd);
  current.mode = "plan";
  assert.ok((await save()).isError);
  current.busy = false;
  assert.ok((await bridge.callTool("memory", { action: "list" })).isError);
  assert.equal(calls.length, 1);
});

test("three worker backends use the same scheduler and worktree service", async t => {
  const cwd = fixture(t);
  const calls = [];
  const manager = new PiWorkerManager({ resolvePiCli: () => "mock", getDefaultCwd: () => cwd,
    getPiModels: () => [{ provider: "test", id: "a" }], getNativeModels: () => [{ provider: "codex-app-server", id: "b" }, { provider: "antigravity-acp", id: "c" }],
    worktreeService: { create: async ({ project }) => ({ cwd: project, branch: "test" }) },
    createClient: kernel => {
      calls.push(kernel);
      const client = new EventEmitter();
      client.start = () => { client.running = true; };
      client.stop = () => { client.running = false; };
      client.sendCommand = async cmd => {
        if (cmd.type === "prompt") setImmediate(() => client.emit("event", { type: "agent_end", messages: [] }));
        return { success: true, data: {} };
      };
      return client;
    } });
  t.after(() => manager.shutdown());
  for (const model of ["test/a", "codex-app-server/b", "antigravity-acp/c"]) {
    const { worker } = await manager.runWorker({ task: "fixture", model, worktree: true });
    assert.equal(worker.status, "completed");
    assert.equal(worker.worktree.branch, "test");
  }
  assert.deepEqual(calls, ["pi", "codex", "antigravity-acp"]);
});

test("ACP Fast restores the exact prior setting", async () => {
  const client = new AntigravityAcpAdapter();
  client.acpState = { currentModel: { id: "m" }, thinkingLevels: ["low", "medium", "high"], currentThinking: "high" };
  client._applyConfigOption = async (key, level) => { assert.equal(key, "thought_level"); client.acpState.currentThinking = level; };
  await client._setFast({ enabled: true, modelId: "m" });
  assert.equal(client.acpState.currentThinking, "low");
  await client._setFast({ enabled: false, modelId: "m" });
  assert.equal(client.acpState.currentThinking, "high");
});

test("renderer model preserves explicit keys and separates DDL object types", async () => {
  const { infer, mermaid } = await import("../src/renderer/workbench/relations.mjs");
  const { compareObjects, alignedLines } = await import("../src/renderer/workbench/schema.mjs");
  const tables = [{ name: "users", columns: [{ name: "id", isPk: true }] }, { name: "orders", columns: [{ name: "userId" }] }];
  const edges = infer(tables, []);
  assert.equal(edges.length, 1);
  assert.equal(infer(tables, edges).length, 0);
  assert.match(mermaid(tables, edges), /inferred/);
  assert.equal(compareObjects([{ name: "a", kind: "view" }], [{ name: "a", kind: "trigger" }]).length, 2);
  assert.deepEqual(alignedLines("a\nb", "c\na\nb"), [[undefined, "c"], ["a", "a"], ["b", "b"]]);
});

test("scheduled workers honor their full timeout and abort once when cancelled", async t => {
  const cwd = fixture(t);
  const config = {}, waits = [], reports = [], cancelled = [];
  let stop;
  const workers = {
    startWorker: async () => ({ id: "mock" }),
    abortWorker: async id => { cancelled.push(id); },
    waitForWorkers: async (_ids, { waitSeconds, signal }) => {
      waits.push(waitSeconds);
      if (stop) stop();
      return { timedOut: waits.length === 1 || signal.aborted, workers: [{ status: "completed", finalOutput: "done" }] };
    },
  };
  const service = new Automation({ config: { load: () => config, update: fn => fn(config) }, projects: () => [cwd],
    workers, report: result => reports.push(result) });
  t.after(() => service.shutdown());
  const rule = normalizeRule({ trigger: "turn_end", action: "agent", task: "test", title: "fixture", model: "test/demo", cwd, timeout: 735 }, [cwd]);
  await service.run(rule);
  assert.deepEqual(waits, [600, 135]);
  assert.equal(reports[0].detail, "done");
  assert.equal(service.running.size, 0);
  stop = () => service.running.get(rule.id).abort();
  await assert.rejects(service.run(rule), /超时或取消/);
  assert.deepEqual(cancelled, ["mock"]);
  assert.equal(reports[1].status, "失败");
});

test("terminal find maps Chinese glyphs to cell widths and navigates wrapped hits", async () => {
  const { createTerminalFind } = await import("../src/renderer/workbench/terminal-find.mjs");
  const count = {}, selections = [];
  const glyphs = [["甲",2],["",0],["a",1],["甲",2],["",0]];
  const buf = { length: 1, getLine: () => ({
    length: glyphs.length, translateToString: () => "甲a甲",
    getCell: x => ({ getWidth: () => glyphs[x][1], getChars: () => glyphs[x][0] }),
  }) };
  const pane = { el: { querySelector: () => count }, searchQuery: "甲", findHits: [], findIndex: -1,
    terminal: { buffer: { active: buf }, scrollToLine() {}, select: (...args) => selections.push(args), clearSelection() {} } };
  const search = createTerminalFind({});
  search.refreshFindHits(pane);
  search.stepFindHit(pane, 1);
  assert.deepEqual(selections, [[3, 0, 2], [0, 0, 2]]);
  assert.equal(count.textContent, "1 / 2");
  pane.searchQuery = "missing";
  search.refreshFindHits(pane);
  assert.equal(count.textContent, "无匹配");
});
