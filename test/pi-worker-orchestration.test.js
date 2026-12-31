"use strict";

const assert = require("node:assert/strict");
const EventEmitter = require("node:events");
const os = require("node:os");
const test = require("node:test");
const {
  PiWorkerManager,
  pickSmartDefaultModel,
  resolveModelFromCatalog,
} = require("../src/main/pi-worker-manager");
const {
  executeWorkerTool,
  WORKER_TOOLS,
} = require("../src/main/pi-worker-bridge");
const {
  AntigravityAcpAdapter,
  normalizeAcpToolCall,
  extractAcpToolResult,
} = require("../src/main/antigravity-acp-client");

function createMemoryConfigStore(initial = {}) {
  let state = structuredClone(initial);
  return {
    load: () => state,
    read: () => structuredClone(state),
    update: (mutator) => {
      const next = structuredClone(state);
      const res = mutator(next);
      state = next;
      return res;
    },
  };
}

class MockPiRpcClient extends EventEmitter {
  constructor(behavior = {}) {
    super();
    this.behavior = behavior;
    this.running = false;
    this.commands = [];
    this.startOpts = null;
    this.model = { provider: "dianxin", id: "deepseek-v4.1-flash", name: "DeepSeek V4.1" };
    this.thinkingLevel = "off";
  }

  start(opts) {
    this.startOpts = opts;
    this.running = true;
  }

  stop() {
    if (!this.running) return;
    this.running = false;
    this.emit("exit", { code: 0, signal: null, stderr: "", intentional: true });
  }

  async sendCommand(cmd) {
    this.commands.push(cmd);
    if (cmd.type === "get_state") {
      return { success: true, data: { model: this.model, thinkingLevel: this.thinkingLevel } };
    }
    if (cmd.type === "set_model") {
      this.model = { provider: cmd.provider, id: cmd.modelId, name: cmd.modelId === "codex/gpt-6.2-sol" ? "GPT-6.2-Sol" : cmd.modelId };
      return { success: true, data: this.model };
    }
    if (cmd.type === "set_thinking_level") {
      this.thinkingLevel = cmd.level;
      return { success: true, data: { level: cmd.level } };
    }
    if (cmd.type === "prompt") {
      if (typeof this.behavior.onPrompt === "function") {
        setImmediate(() => this.behavior.onPrompt(this, cmd.message));
      } else {
        setImmediate(() => {
          this.emit("event", { type: "agent_start" });
          this.emit("event", { type: "tool_execution_start", toolCallId: "t1", toolName: "edit", args: { path: "src/app.js" } });
          this.emit("event", { type: "tool_execution_end", toolCallId: "t1", toolName: "edit", result: { content: [{ type: "text", text: "updated src/app.js" }] }, isError: false });
          this.emit("event", {
            type: "message_end",
            message: {
              role: "assistant",
              content: [{ type: "text", text: `Done: ${cmd.message}` }],
              usage: { input: 1200, output: 300, cacheRead: 400, cost: { total: 0.0125 } },
              stopReason: "stop",
            },
          });
          this.emit("event", { type: "agent_end", messages: [] });
        });
      }
      return { success: true };
    }
    if (cmd.type === "abort") {
      return { success: true };
    }
    return { success: true };
  }
}

test("resolveModelFromCatalog handles slash-containing model IDs and resolves available native ACP models", () => {
  const catalog = [
    { provider: "antigravity-acp", id: "gemini-4-neon", name: "Gemini 4 Neon" },
    { provider: "myown", id: "codex/gpt-6.2-sol", name: "GPT-6.2-Sol" },
    { provider: "dianxin", id: "glm-5.4", name: "GLM 5.4" },
  ];

  const exact = resolveModelFromCatalog(catalog, { provider: "myown", modelId: "codex/gpt-6.2-sol" });
  assert.equal(exact.provider, "myown");
  assert.equal(exact.id, "codex/gpt-6.2-sol");
  assert.equal(exact.name, "GPT-6.2-Sol");

  const combined = resolveModelFromCatalog(catalog, { model: "myown/codex/gpt-6.2-sol" });
  assert.equal(combined.provider, "myown");
  assert.equal(combined.id, "codex/gpt-6.2-sol");

  const bySuffix = resolveModelFromCatalog(catalog, { model: "gpt-6.2-sol" });
  assert.equal(bySuffix.provider, "myown");
  assert.equal(bySuffix.id, "codex/gpt-6.2-sol");

  const acp = resolveModelFromCatalog(catalog, { model: "gemini-4-neon" });
  assert.equal(acp.provider, "antigravity-acp");

  // Smart default model prefers lastPiSelectedModel, else prioritizes gpt-6.2-sol / codex
  const autoSol = pickSmartDefaultModel([
    { provider: "dianxin", id: "glm-5.4", name: "GLM 5.4" },
    { provider: "myown", id: "codex/gpt-6.2-sol", name: "GPT-6.2-Sol" },
  ]);
  assert.equal(autoSol.id, "codex/gpt-6.2-sol");

  const fromLastPi = pickSmartDefaultModel([
    { provider: "dianxin", id: "glm-5.4", name: "GLM 5.4" },
    { provider: "myown", id: "codex/gpt-6.2-sol", name: "GPT-6.2-Sol" },
  ], { provider: "dianxin", modelId: "glm-5.4" });
  assert.equal(fromLastPi.id, "glm-5.4");
});

test("PiWorkerManager defaults to disabled (opt-in) and prewarms/claims spare only when explicitly enabled", async () => {
  const created = [];
  const manager = new PiWorkerManager({
    configStore: createMemoryConfigStore(),
    resolvePiCli: () => "/fake/pi/cli.js",
    createClient: () => {
      const client = new MockPiRpcClient();
      created.push(client);
      return client;
    },
    getDefaultCwd: () => os.tmpdir(),
    getPiModels: () => [
      { provider: "dianxin", id: "glm-5.4", name: "GLM 5.4" },
      { provider: "myown", id: "codex/gpt-6.2-sol", name: "GPT-6.2-Sol", reasoning: true },
    ],
  });

  // Zero-config: collaboration mode is optional and OFF by default, while smart default model is ready if opted in
  const initial = manager.getStatus();
  assert.equal(initial.enabled, false);
  assert.equal(initial.resolvedModel.id, "codex/gpt-6.2-sol");

  // Prewarm is skipped while disabled (no background Pi worker spawned)
  const skippedWarm = await manager.prewarm(os.tmpdir());
  assert.equal(skippedWarm, false);
  assert.equal(created.length, 0);

  // Explicit opt-in enables collaboration and allows prewarm with smart default GPT-6.2-Sol
  const enabled = manager.configure({ enabled: true });
  assert.equal(enabled.enabled, true);
  assert.equal(enabled.resolvedModel.id, "codex/gpt-6.2-sol");

  const warmed = await manager.prewarm(os.tmpdir());
  assert.equal(warmed, true);
  assert.equal(created.length, 1);
  assert.ok(created[0].commands.some((c) => c.type === "set_model" && c.modelId === "codex/gpt-6.2-sol"));

  // Claiming the warm spare skips cold get_state and immediately sends prompt on created[0]
  manager.enablePrewarm = false; // prevent automatic replacement spare during assertion
  const res = await manager.runWorker({ task: "Fast warm task" });
  assert.equal(res.worker.status, "completed");
  assert.equal(created.length, 1);
  assert.ok(created[0].commands.some((c) => c.type === "prompt" && c.message === "Fast warm task"));

  // Explicit opt-out is persisted and respected
  const disabled = manager.configure({ enabled: false });
  assert.equal(disabled.enabled, false);
  manager.shutdown();
});

test("PiWorkerManager runs tasks, supports multi-turn follow-up, worktree isolation, and live SubagentPanel updates", async () => {
  const configStore = createMemoryConfigStore();
  const rendererEvents = [];
  const createdWorktrees = [];
  const clients = [];

  const manager = new PiWorkerManager({
    configStore,
    resolvePiCli: () => "/fake/pi/cli.js",
    createClient: () => {
      const client = new MockPiRpcClient();
      clients.push(client);
      return client;
    },
    getDefaultCwd: () => os.tmpdir(),
    getPiModels: () => [
      { provider: "myown", id: "codex/gpt-6.2-sol", name: "GPT-6.2-Sol", reasoning: true },
    ],
    worktreeService: {
      create: async ({ project, name }) => {
        createdWorktrees.push({ project, name });
        return { cwd: os.tmpdir(), dir: os.tmpdir(), branch: `pi/${name}`, base: "main", name };
      },
    },
    sendToRenderer: (channel, payload) => rendererEvents.push({ channel, payload }),
  });

  const cfg = manager.configure({
    enabled: true,
    provider: "myown",
    modelId: "codex/gpt-6.2-sol",
    thinkingLevel: "high",
    worktreeDefault: true,
  });
  assert.equal(cfg.enabled, true);
  assert.equal(cfg.resolvedModel.id, "codex/gpt-6.2-sol");

  const runRes = await manager.runWorker({ task: "Implement feature X", title: "Feature X" });
  assert.equal(runRes.timedOut, false);
  assert.equal(runRes.worker.status, "completed");
  assert.equal(runRes.worker.provider, "myown");
  assert.equal(runRes.worker.modelId, "codex/gpt-6.2-sol");
  assert.equal(runRes.worker.turnCount, 1);
  assert.equal(runRes.worker.usage.input, 1200);
  assert.equal(runRes.worker.usage.output, 300);
  assert.match(runRes.worker.finalOutput, /Implement feature X/);
  assert.equal(createdWorktrees.length, 1);
  assert.ok(runRes.worker.worktree.branch.startsWith("pi/w-"));

  // Check set_model & set_thinking_level commands were sent to PiRpcClient
  assert.ok(clients[0].commands.some((c) => c.type === "set_model" && c.provider === "myown" && c.modelId === "codex/gpt-6.2-sol"));
  assert.ok(clients[0].commands.some((c) => c.type === "set_thinking_level" && c.level === "high"));

  // Follow-up message reuses the same worker client and increments turnCount
  const followUp = await manager.sendMessage(runRes.worker.id, "Add null check");
  assert.equal(followUp.worker.status, "completed");
  assert.equal(followUp.worker.turnCount, 2);
  assert.match(followUp.worker.finalOutput, /Add null check/);
  assert.equal(clients.length, 1);

  // SubagentPanel-compatible events were emitted
  const workerEvents = rendererEvents.filter((e) => e.channel === "pi-worker:event");
  assert.ok(workerEvents.length >= 3);
  const lastEvent = workerEvents[workerEvents.length - 1].payload;
  assert.equal(lastEvent.subagent.agentScope, "pi-worker");
  assert.equal(lastEvent.subagent.results[0].actualModel, "codex/gpt-6.2-sol");

  manager.shutdown();
});

test("PiWorkerManager handles headless extension UI requests and abort cleanly", async () => {
  const manager = new PiWorkerManager({
    configStore: createMemoryConfigStore({ acpOrchestration: { enabled: true, provider: "myown", modelId: "codex/gpt-6.2-sol" } }),
    resolvePiCli: () => "/fake/pi/cli.js",
    createClient: () => new MockPiRpcClient({
      onPrompt: (client) => {
        client.emit("event", { type: "agent_start" });
        client.emit("event", { type: "extension_ui_request", id: "ui-1", method: "confirm", title: "Confirm?" });
      },
    }),
    getDefaultCwd: () => os.tmpdir(),
    getPiModels: () => [{ provider: "myown", id: "codex/gpt-6.2-sol", name: "GPT-6.2-Sol" }],
  });

  const started = await manager.startWorker({ task: "Long running task" });
  const waited = await manager.waitForWorkers([started.id], { waitSeconds: 1 });
  assert.equal(waited.timedOut, true);
  assert.equal(waited.workers[0].status, "running");

  // Headless worker automatically replied to extension_ui_request
  const rawWorker = manager.workers.get(started.id);
  assert.ok(rawWorker.client.commands.some((c) => c.type === "extension_ui_response" && c.id === "ui-1" && c.cancelled === true));

  const aborted = await manager.abortWorker(started.id);
  assert.equal(aborted.status, "aborted");
  manager.shutdown();
});

test("Worker tools enforce parent-session ownership and restrict the visible catalog", async () => {
  const aborted = [];
  const manager = {
    getStatus: () => ({ enabled:true, resolvedModel:{ provider:"other", id:"private" } }),
    permittedModels: parent => [{ provider:"local", id:parent }],
    getWorker: id => ({ worker:{ id, parentSessionFile:"owner" } }),
    abortWorker: id => { aborted.push(id); return { id, status:"aborted" }; },
  };
  assert.ok(WORKER_TOOLS.some(tool => tool.name === "pi_worker_abort"));
  const call = (name, parentSessionFile) => executeWorkerTool(manager, name, { workerId:"w1" }, { parentSessionFile });
  const models = JSON.parse((await call("pi_worker_list_models", "owner")).content[0].text);
  assert.equal(models.defaultModel, null);
  assert.deepEqual(models.availableModels, [{ provider:"local", id:"owner" }]);
  assert.equal((await call("pi_worker_abort", "other")).isError, true);
  assert.deepEqual(aborted, []);
  await call("pi_worker_abort", "owner");
  assert.deepEqual(aborted, ["w1"]);
});

test("AntigravityAcpAdapter normalizes pi_worker MCP tool names and injects mcpServers + systemPrompt", async () => {
  const norm = normalizeAcpToolCall({ name: "mcp_pi-worker_pi_worker_run", rawInput: { task: "Do X" } });
  assert.equal(norm.toolName, "pi_worker_run");
  assert.equal(norm.args.task, "Do X");

  const extracted = extractAcpToolResult({
    status: "completed",
    content: [{ type: "text", text: "workerId: w_deadbeef\nstatus: completed\noutput:\nOK" }],
  });
  assert.equal(extracted.isError, false);
  assert.equal(extracted.result.details.workerId, "w_deadbeef");

  // Verify AntigravityAcpAdapter sends mcpServers & _meta.antigravity.systemPrompt.append in session/new
  // and reloads cleanly on sync_acp_orchestration.
  const rpcCalls = [];
  let sessionSeq = 0;
  let orchestrationEnabled = true;
  const fakeSpawn = () => {
    const proc = new EventEmitter();
    proc.stdout = new EventEmitter();
    proc.stderr = new EventEmitter();
    proc.kill = () => proc.emit("exit", 0, null);
    proc.stdin = {
      destroyed: false,
      end: () => {},
      write: (line, cb) => {
        if (cb) cb(null);
        const msg = JSON.parse(line);
        rpcCalls.push(msg);
        setImmediate(() => {
          if (msg.method === "initialize") {
            proc.stdout.emit("data", Buffer.from(`${JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                agentInfo: { version: "2.0.0" },
                agentCapabilities: {
                  promptCapabilities: { image: true },
                  _meta: { antigravity: { systemPrompt: { append: true } } },
                },
              },
            })}\n`));
          } else if (msg.method === "session/new") {
            sessionSeq += 1;
            proc.stdout.emit("data", Buffer.from(`${JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                sessionId: `acp-sess-${sessionSeq}`,
                configOptions: [
                  { id: "model", category: "model", currentValue: "gemini-4-neon", options: [{ value: "gemini-4-neon", name: "Gemini 4 Neon" }] },
                ],
              },
            })}\n`));
          } else if (msg.method === "session/close") {
            proc.stdout.emit("data", Buffer.from(`${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} })}\n`));
          }
        });
      },
    };
    return proc;
  };

  const adapter = new AntigravityAcpAdapter({
    spawnFn: fakeSpawn,
    fsImpl: {
      existsSync: () => true,
      mkdirSync: () => {},
      appendFileSync: () => {},
      readFileSync: () => "",
    },
    binaryPath: "/fake/agy",
    transcriptPollMs: 0,
    getSessionConfig: () => (orchestrationEnabled
      ? {
        mcpServers: [{ type: "http", name: "pi-worker", url: "http://127.0.0.1:12345/mcp", headers: [{ name: "Authorization", value: "Bearer tok" }] }],
        systemPromptAppend: "Delegate to GPT-6.2-Sol",
      }
      : { mcpServers: [], systemPromptAppend: "" }),
  });

  adapter.start({ cwd: os.tmpdir() });
  const stateRes = await adapter.sendCommand({ type: "get_state" }, { timeoutMs: 5000 });
  assert.equal(stateRes.success, true);

  const firstNew = rpcCalls.find((c) => c.method === "session/new");
  assert.equal(firstNew.params.mcpServers.length, 1);
  assert.equal(firstNew.params.mcpServers[0].name, "pi-worker");
  assert.equal(firstNew.params._meta.antigravity.systemPrompt.append, "Delegate to GPT-6.2-Sol");

  // 普通权限下不自动批准工具调用，包括内部任务。
  const uiRequests = [];
  adapter.on("event", (ev) => {
    if (ev && ev.type === "extension_ui_request") uiRequests.push(ev);
  });
  adapter._handleServerRequest({
    jsonrpc: "2.0",
    id: 901,
    method: "session/request_permission",
    params: {
      toolCall: { name: "mcp_pi-worker_pi_worker_run", title: "pi_worker_run" },
      options: [
        { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
        { optionId: "reject_once", name: "Reject", kind: "reject_once" },
      ],
    },
  });
  assert.equal(uiRequests.length, 1);
  assert.equal(uiRequests[0].id, "acp-perm-901");
  assert.ok(!rpcCalls.some(c => c.id === 901 && c.result));
  await adapter.sendCommand({ type:"extension_ui_response", id:uiRequests[0].id, cancelled:true });
  adapter._handleServerRequest({
    jsonrpc: "2.0",
    id: 902,
    method: "session/request_permission",
    params: {
      toolCall: { name: "run_command", title: "Run rm -rf" },
      options: [{ optionId: "allow_once", name: "Allow once", kind: "allow_once" }],
    },
  });
  assert.equal(uiRequests.length, 2);
  await adapter.sendCommand({ type:"extension_ui_response", id:uiRequests[1].id, cancelled:true });

  // Toggle off and sync orchestration -> opens clean session without mcpServers/_meta
  orchestrationEnabled = false;
  const syncRes = await adapter.sendCommand({ type: "sync_acp_orchestration" }, { timeoutMs: 5000 });
  assert.equal(syncRes.success, true);
  const newCalls = rpcCalls.filter((c) => c.method === "session/new");
  assert.equal(newCalls.length, 2);
  assert.deepEqual(newCalls[1].params.mcpServers, []);
  assert.equal(newCalls[1].params._meta, undefined);

  adapter.stop();
});
