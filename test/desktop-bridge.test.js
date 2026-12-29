"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { EventEmitter, once } = require("node:events");
const { ExternalMcpServer, SERVER_NAME, parsePort, normalizeTools, formatDatabaseResult, runCliCommand } = require("../src/main/external-mcp");
const { PiWorkerManager } = require("../src/main/pi-worker-manager");
const { executeWorkerTool } = require("../src/main/pi-worker-bridge");
const { DesktopTools } = require("../src/main/desktop-tools");
const { ArtifactBridge } = require("../src/main/artifact-bridge");
const { ArtifactStore } = require("../src/main/artifact-store");

function harness(t, extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "desktop-mcp-"));
  const updates = [], config = {};
  const configStore = { load: () => config, read: () => structuredClone(config), update: mutate => mutate(config) };
  const server = new ExternalMcpServer({ configStore, homeDir: dir, env: {}, claudeCliPath: "fixture-cli",
    codec: { encrypt: value => Buffer.from(value).toString("base64"), decrypt: value => Buffer.from(value, "base64").toString() },
    sendToRenderer: (channel, payload) => updates.push(payload),
    sshManager: { listConnections: () => [{ name: "staging", host: "fixture.invalid", password: "never-return" }] }, ...extra });
  t.after(async () => { await server.shutdown(); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4 }); });
  return { dir, server, config, configStore, updates };
}

async function freePort() {
  const s = require("node:net").createServer().listen(0, "127.0.0.1");
  await once(s, "listening");
  const { port } = s.address();
  await new Promise(resolve => s.close(resolve));
  return port;
}

test("external listener remains opt-in, authenticates requests and invalidates old tokens", async t => {
  const { server, updates, config } = harness(t);
  assert.equal(await server.startIfEnabled(), null);
  assert.equal(server.status().enabled, false);
  const port = await freePort();
  await server.configure({ enabled: true, port, tools: { ssh: true } });
  const status = server.status({ revealToken: true });
  assert.equal(status.running, true);
  assert.equal(status.port, port);
  assert.ok(status.rawSnippet.includes(status.token));
  assert.ok(!JSON.stringify(updates).includes(status.token));
  assert.equal(config.externalMcp.tokenPlain, "");
  const call = (payload, options = {}) => fetch(status.url, {
    method: "POST", body: JSON.stringify(payload), headers: { authorization: "Bearer " + status.token,
      "Content-Type": "application/json", ...options },
  });
  const init = await call({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } });
  const sid = init.headers.get("mcp-session-id");
  assert.ok(sid);
  assert.equal((await init.json()).result.protocolVersion, "2025-03-26");
  const headers = { "mcp-session-id": sid, authorization: "Bearer " + status.token };
  assert.equal((await call({ jsonrpc: "2.0", method: "notifications/initialized" }, headers)).status, 202);
  const batch = await call(["ping", "tools/list", "unknown"].map((method, id) => ({ jsonrpc: "2.0", method, id })), headers);
  const values = await batch.json();
  assert.equal(values[1].result.tools.length, 3);
  assert.equal(values[2].error.code, -32601);
  const result = await (await call({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "ssh_list" } }, headers)).json();
  assert.ok(JSON.stringify(result).includes("staging"));
  assert.ok(!JSON.stringify(result).includes("never-return"));
  assert.equal((await call([], headers)).status, 400);
  assert.equal((await call({}, { ...headers, origin: "https://example.invalid" })).status, 403);
  assert.equal((await fetch(status.url, { method: "GET", headers })).status, 405);
  assert.equal((await fetch(status.url + "/other", { headers })).status, 404);
  assert.equal((await fetch(status.url, { method: "DELETE", headers })).status, 204);
  assert.equal(server.sessions.size, 0);
  server.rotateToken();
  assert.equal((await call({ jsonrpc: "2.0", method: "ping", id: 1 })).status, 401);
  await server.configure({ enabled: false });
  assert.equal(server.status().running, false);
  await assert.rejects(server.configure({ port: 70000 }));
  assert.throws(() => parsePort(-1));
  assert.equal(normalizeTools({ ssh: false }).ssh, false);
});

test("explicit terminal configuration preserves adjacent entries and fails safely on damaged JSON", async t => {
  const calls = [];
  const { server } = harness(t, { runCommand: async (program, args) => { calls.push({ program, args }); return { code: 0 }; } });
  const file = server.antigravityConfigFile;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ mcpServers: { fixture: { url: "http://localhost" } } }));
  assert.equal(server.inspectAntigravityConfig().status, "not_configured");
  assert.equal(server.syncAntigravityConfig().antigravity.status, "synced");
  const cfg = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(cfg.mcpServers.fixture.url, "http://localhost");
  assert.ok(cfg.mcpServers[SERVER_NAME]);
  fs.writeFileSync(server.claudeConfigFile, JSON.stringify(cfg));
  assert.equal(server.inspectClaudeCodeConfig().status, "synced");
  await server.syncClaudeCodeConfig();
  await server.removeClaudeCodeConfig();
  assert.deepEqual(calls.map(c => c.args[1]), ["remove", "add", "remove"]);
  server.rotateToken();
  assert.equal(server.inspectAntigravityConfig().status, "outdated");
  assert.equal(server.removeAntigravityConfig().antigravity.status, "not_configured");
  fs.writeFileSync(file, "{");
  assert.equal(server.inspectAntigravityConfig().status, "invalid");
  assert.throws(() => server.syncAntigravityConfig());
  assert.throws(() => server.removeAntigravityConfig());
  assert.equal(fs.readFileSync(file, "utf8"), "{");
  const secret = server.status({ revealToken: true }).token;
  server.runCommand = async () => { throw new Error("failure " + secret); };
  await assert.rejects(server.runClaudeCli("fixture", [], secret), error => !error.message.includes(secret));
  const processResult = await runCliCommand(process.execPath, ["-e", "process.stdout.write('fixture')"], { timeoutMs: 5000 });
  assert.equal(processResult.stdout, "fixture");
});

test("tool dispatch honors feature switches and keeps approval and scope in service code", async t => {
  const { server, config, dir } = harness(t, {
    dbManager: { executeAgentTool: async ({ action }) => ({ action, context: "schema", rows: [{ id: 4 }] }) },
    browserManager: { execute: async ({ sessionId }) => ({ text: sessionId }) },
    visionBridge: { describe: async () => ({ description: "example" }) },
    imageGenerationBridge: { generate: async ({ cwd }) => ({ path: path.join(cwd, "output.png"), bytes: 123 }) },
    memoryService: { handle: async body => ({ cwd: body.cwd }) },
    sshManager: { transferReference: async (_, args) => ({ ...args, bytes: 2048 }), executeReference: async (_, command) =>
      command === "timeout" ? { timedOut: true } : command === "abort" ? { cancelled: true } : { exitCode: 1, output: "error" } },
  });
  const ctx = { sessionId: "test" };
  const call = (name, args) => server.callTool(name, args, ctx);
  assert.ok((await call("unknown", {})).isError);
  assert.ok((await call("browser", { action: "open" })).isError);
  config.externalMcp = { tools: { database: true, browser: true, ssh: true, vision: true, image: true, memory: true } };
  assert.ok((await call("browser", { includeBody: true })).isError);
  assert.match((await call("browser", { action: "tabs" })).content[0].text, /external-mcp:test/);
  assert.match((await call("describe_image", {})).content[0].text, /example/);
  assert.match((await call("generate_image", { cwd: dir })).content[0].text, /output.png/);
  assert.equal(JSON.parse((await call("memory", { action: "list", cwd: dir })).content[0].text).cwd, dir);
  for (const action of ["query", "schema", "execute", "list"]) assert.match((await call("database", { action })).content[0].text, /untrusted/);
  assert.match(formatDatabaseResult({ action: "schema", context: "x".repeat(60000) }), /truncated/);
  for (const command of ["timeout", "abort", "fail"]) assert.ok((await call("ssh_exec", { connection: "fake", command })).isError);
  assert.match((await call("ssh_transfer", { direction: "upload", connection: "fake", localPath: "x", remotePath: "y" })).content[0].text, /2\.0 KB/);
});

test("scoped artifact and diagram tools store results in the requesting conversation", async t => {
  const { dir } = harness(t);
  const store = new ArtifactStore({ root: dir });
  const bridge = new ArtifactBridge({ store });
  const session = { sessionFile: "current", cwd: dir, mode: "workspace-write", busy: true, running: true };
  const tools = new DesktopTools({ services: {}, session: () => session, artifactBridge: bridge });
  const call = async (name, args) => JSON.parse((await tools.callTool(name, args)).content[0].text);
  const { details } = await call("artifact", { action: "create", type: "html", title: "doc", content: "<p>one</p>", sessionFile: "other" });
  assert.equal(store.read(details.id).artifact.sessionFile, "current");
  const read = await call("artifact", { action: "read", id: details.id });
  assert.match(read.content, /one/);
  const diagram = await call("draw_diagram", { action: "create", nodes: [{ id: "one", label: "Start" }], title: "diagram", edges: [] });
  assert.equal(diagram.details.type, "diagram");
  session.sessionFile = "different";
  assert.ok((await tools.callTool("artifact", { action: "read", id: details.id })).isError);
  assert.ok((await tools.callTool("artifact", { action: "plan-set", on: true })).isError);
  await tools.shutdown();
});

test("worker tool can reuse an idle client, wait for progress, nudge, change model and abort", async t => {
  const { dir, configStore } = harness(t);
  const clients = [];
  function createClient() {
    const client = Object.assign(new EventEmitter(), {
      start() { client.running = true; }, stop() { client.running = false; },
      async sendCommand(cmd) {
        if (cmd.type === "get_state") return { success: true, data: { model: { provider: "test", id: "one" } } };
        if (cmd.type === "prompt") client.emit("event", { type: "agent_start" });
        return { success: true, data: {} };
      },
    });
    clients.push(client);
    return client;
  }
  const manager = new PiWorkerManager({ configStore, resolvePiCli: () => "fixture", getDefaultCwd: () => dir, createClient,
    getPiModels: () => ["one", "two"].map(id => ({ provider: "test", id, name: "Test " + id })) });
  t.after(() => manager.shutdown());
  const call = (name, args) => executeWorkerTool(manager, "pi_worker_" + name, args, { parentSessionFile: "session" });
  manager.configure({ enabled: true, modelId: "one", provider: "test", maxConcurrent: 1 });
  assert.equal((await call("list_models")).isError, undefined);
  await manager.prewarm(dir);
  const result = await call("start", { task: "write code" });
  const workerId = result.content[0].text.match(/workerId: (w_\w+)/)[1];
  const [client] = clients;
  assert.ok((await call("start", { task: "duplicate" })).isError);
  assert.match((await call("status", {})).content[0].text, /write code/);
  await manager.control(workerId, { action: "nudge" });
  const emit = event => client.emit("event", event);
  const waiting = call("wait", { workerIds: [workerId] });
  emit({ type: "tool_execution_start", toolName: "read", args: { path: "a.js" } });
  emit({ type: "tool_execution_end", toolName: "read", result: { content: [{ type: "text", text: "ready" }] } });
  emit({ type: "message_update", assistantMessageEvent: { type: "text_delta" } });
  emit({ type: "message_end", message: { role: "assistant", content: "result", usage: { input: 2, output: 3 } } });
  emit({ type: "agent_end" });
  assert.match((await waiting).content[0].text, /result/);
  assert.equal(manager.getWorker(workerId).worker.usage.input, 2);
  const busy = await manager.startWorker({ task: "other" });
  await assert.rejects(manager.sendMessage(workerId, "review", { wait: false }), /上限/);
  await manager.abortWorker(busy.id, { remove: true });
  await call("message", { workerId, message: "review", wait: false });
  assert.match((await call("status", { workerId })).content[0].text, /running/);
  const changed = await manager.control(workerId, { action: "switch-model", model: "test/two" });
  assert.equal(changed.worker.modelId, "two");
  const aborted = await call("abort", { workerId: changed.worker.id });
  assert.match(aborted.content[0].text, /aborted/);
  await manager.abortWorker(workerId, { remove: true });
  assert.equal(manager.getWorker(workerId), null);
  manager.configure({ enabled: false });
});
