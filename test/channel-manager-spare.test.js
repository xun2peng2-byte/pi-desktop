"use strict";

const assert = require("node:assert/strict");
const EventEmitter = require("node:events");
const test = require("node:test");

const { AsyncRevisionCache } = require("../src/main/async-revision-cache");
const { createChannelManager } = require("../src/main/channel-manager");
const { isChannelBusy, isChannelIdle } = require("../src/main/channel-state");

const WAIT_ATTEMPTS = 20;
const TEST_MEMORY_BYTES = 24 * 1024 ** 3;
const TEST_AUTO_CONTINUE_MAX = 3;

function nextTurn() {
  return new Promise((resolve) => setImmediate(resolve));
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function waitFor(predicate) {
  for (let attempt = 0; attempt < WAIT_ATTEMPTS; attempt += 1) {
    if (predicate()) return;
    await nextTurn();
  }
  throw new Error("condition was not reached");
}

class FakeClient extends EventEmitter {
  constructor(clients, stateGates, initialState = {}) {
    super();
    this.id = clients.length + 1;
    this.sessionFile = `session-${this.id}.jsonl`;
    this.stateGate = stateGates.get(this.id) || null;
    this.proc = null;
    this.stopped = false;
    this.commands = [];
    this.forkGate = null;
    this.forkMessagesGate = null;
    this.switchGate = null;
    this.setModelGate = null;
    this.ignoreSwitch = false;
    this.failNextState = false;
    this.metadataHasMessages = false;
    this.stateData = { ...initialState };
    this.forkModel = null;
    clients.push(this);
  }

  get running() {
    return !!this.proc;
  }

  start(options = {}) {
    this.startOptions = options;
    if (options.forkFrom) this.sessionFile = `session-${this.id}-project-fork.jsonl`;
    this.proc = {};
  }

  async sendCommand(command) {
    if (!this.running) throw new Error("client is stopped");
    this.commands.push(command);
    if (command.type === "new_session") {
      this.sessionFile = `session-${this.id}-new.jsonl`;
      this.metadataHasMessages = false;
      this.stateData = { ...this.stateData, model: null, thinkingLevel: "off" };
      return { success: true, data: {} };
    }
    if (command.type === "switch_session") {
      if (this.switchGate) {
        const gate = this.switchGate;
        this.switchGate = null;
        await gate;
      }
      if (!this.ignoreSwitch) this.sessionFile = command.sessionPath;
      if (this.switchResetsState) {
        this.stateData = {
          model: { provider: "first", id: "default-model" },
          thinkingLevel: "off",
          messageCount: 0,
        };
      }
      return { success: true, data: {} };
    }
    if (command.type === "get_state") {
      if (this.failNextState) {
        this.failNextState = false;
        return { success: false, error: "state unavailable" };
      }
      if (this.stateGate) {
        const gate = this.stateGate;
        this.stateGate = null;
        await gate;
      }
      return { success: true, data: { sessionFile: this.sessionFile, ...this.stateData } };
    }
    if (command.type === "get_available_models") {
      return { success: true, data: { models: this.availableModels || [] } };
    }
    if (command.type === "fork") {
      if (this.forkGate) {
        const gate = this.forkGate;
        this.forkGate = null;
        await gate;
      }
      this.sessionFile = `session-${this.id}-fork.jsonl`;
      if (this.forkModel) this.stateData.model = this.forkModel;
      return { success: true, data: { text: "original", cancelled: false } };
    }
    if (command.type === "get_fork_messages") {
      if (this.forkMessagesGate) {
        const gate = this.forkMessagesGate;
        this.forkMessagesGate = null;
        await gate;
      }
      return { success: true, data: { messages: [{ entryId: "latest-user", text: "same text" }] } };
    }
    if (command.type === "get_available_thinking_levels") {
      return { success: true, data: { levels: ["off"] } };
    }
    if (command.type === "set_model") {
      if (this.setModelGate) {
        const gate = this.setModelGate;
        this.setModelGate = null;
        await gate;
      }
      this.stateData.model = { provider: command.provider, id: command.modelId };
      return { success: true, data: this.stateData.model };
    }
    if (command.type === "set_thinking_level") {
      this.stateData.thinkingLevel = command.level;
      return { success: true, data: { thinkingLevel: command.level } };
    }
    if (command.type === "get_commands") return { success: true, data: { commands: [] } };
    if (command.type === "prompt") this.metadataHasMessages = true;
    if (command.type === "get_messages") return { success: true, data: { messages: [] } };
    return { success: true, data: {} };
  }

  getSessionMetadata() {
    return {
      file: this.sessionFile,
      id: this.sessionFile,
      cwd: "/project",
      title: this.metadataHasMessages ? "prompt" : "(empty session)",
      hasMessages: this.metadataHasMessages,
      named: false,
      kernel: "codex",
    };
  }

  stop() {
    if (!this.proc) return;
    this.proc = null;
    this.stopped = true;
    this.emit("exit", { intentional: true, code: 0, signal: null, stderr: "" });
  }
}

class EmptyHistoryStore {
  async readInitialPage() { return { messages: [], cursor: 0, hasMore: false, total: 0, remaining: 0 }; }
}
class EmptyUsageStore {
  constructor() {
    this.events = [];
  }

  observeEvent(file, event) {
    this.events.push({ file, event });
  }
}

class CountingCache extends AsyncRevisionCache {
  constructor(options) {
    super(options);
    this.invalidations = 0;
  }

  invalidate() {
    this.invalidations += 1;
    super.invalidate();
  }
}

function createHarness(stateGates = new Map(), options = {}) {
  const clients = [];
  const events = [];
  const recordedSelections = [];
  const availableModels = options.availableModels || [];
  class HarnessClient extends FakeClient {
    constructor() {
      super(clients, stateGates, options.initialState);
      this.availableModels = availableModels;
      this.switchResetsState = options.switchResetsState || false;
      this.forkModel = options.forkModel || null;
    }
  }
  const manager = createChannelManager({
    fs: { existsSync: options.existsSync || (() => false) },
    os: { totalmem: () => TEST_MEMORY_BYTES },
    resolvePiCli: () => "/pi/cli.js",
    PiRpcClient: HarnessClient,
    AsyncRevisionCache: options.AsyncRevisionCache || AsyncRevisionCache,
    isChannelBusy,
    isChannelIdle,
    readSessionCwd: options.readSessionCwd || (async () => "/project"),
    getSessionsRoot: () => "/sessions",
    getAgentKernel: options.getAgentKernel,
    getKernelConfig: options.getKernelConfig,
    getRuntimeReady: options.getRuntimeReady,
    SessionHistoryStore: EmptyHistoryStore,
    UsageStore: EmptyUsageStore,
    readModelsConfig: options.readModelsConfig || (() => ({ providers: {} })),
    getLastSelectedModel: options.getLastSelectedModel || (() => null),
    rememberLastSelectedModel: options.rememberLastSelectedModel
      || ((provider, modelId, kernel) => {
        recordedSelections.push({ provider, modelId, kernel });
        return true;
      }),
    rememberCwd() {},
    rememberSessionKernel: options.rememberSessionKernel,
    rememberExternalSession: options.rememberExternalSession,
    getExternalSession: options.getExternalSession,
    forgetExternalSession: options.forgetExternalSession,
    detectPrematureEnd: () => ({ trigger: false }),
    continuePrompt: () => "continue",
    restartContinuePrompt: () => "restarted",
    canScheduleRecovery: () => false,
    autoContinueMax: TEST_AUTO_CONTINUE_MAX,
    sendToRenderer(channel, event) {
      events.push({ channel, event });
    },
    smokeLog() {},
    dev: false,
    emptyProjectCwd: options.emptyProjectCwd,
    maxChannels: options.maxChannels,
    maxIdleChannels: options.maxIdleChannels,
    idleChannelTtlMs: options.idleChannelTtlMs,
    now: options.now,
    workspaceCheckpoints: options.workspaceCheckpoints,
    confirmKernelSwitch: options.confirmKernelSwitch,
  });
  return { clients, manager, usageStore: manager.usageStore, events, recordedSelections };
}

test("channel manager exposes the command routing API used by agent IPC", async (t) => {
  const { manager, clients } = createHarness();
  t.after(() => manager.killAllChannels());

  assert.equal(typeof manager.sendCommand, "function");
  await manager.connectProject("/project");

  const response = await manager.sendCommand({ type: "set_model" });

  assert.equal(response.success, true);
  assert.equal(clients[0].commands.at(-1).type, "set_model");
});

test("共享频道入口等待运行时就绪，失败时不创建任何 RPC 进程", async (t) => {
  const gate = deferred();
  const { manager, clients } = createHarness(new Map(), { getRuntimeReady: () => gate.promise });
  t.after(() => manager.killAllChannels());
  const connected = manager.connectProject("/project");
  await nextTurn();
  assert.equal(clients.length, 0);
  gate.resolve();
  await connected;
  assert.equal(clients.length, 1);
  manager.killAllChannels();
  const failed = createHarness(new Map(), { getRuntimeReady: async () => { throw new Error("运行时失效"); } });
  t.after(() => failed.manager.killAllChannels());
  await assert.rejects(failed.manager.connectProject("/project"), /运行时失效/);
  assert.equal(failed.clients.length, 0);
});

test("新版 handled 不等待不存在的 run，queued 不清掉运行态", async (t) => {
  const { manager, clients } = createHarness();
  t.after(() => manager.killAllChannels());
  await manager.connectProject("/project");
  const channel = manager.activeChannel();
  const client = clients[0];
  const original = client.sendCommand.bind(client);
  let disposition = "handled";
  client.sendCommand = (command) => command.type === "prompt"
    ? Promise.resolve({ success: true, data: { disposition } }) : original(command);
  await manager.sendCommand({ type: "prompt", message: "/local" });
  assert.equal(channel.promptPending, false);
  assert.equal(channel.runPhase, "idle");
  client.emit("event", { type: "agent_start" });
  disposition = "queued";
  await manager.sendCommand({ type: "prompt", message: "queued", streamingBehavior: "followUp" });
  assert.equal(channel.streaming, true);
});

test("并行和嵌套工具结束不提前离开工具阶段", async (t) => {
  const { manager, clients } = createHarness();
  t.after(() => manager.killAllChannels());
  await manager.connectProject("/project");
  clients[0].emit("event", { type: "agent_start" });
  clients[0].emit("event", { type: "tool_execution_start", toolCallId: "parent" });
  clients[0].emit("event", { type: "tool_execution_start", toolCallId: "parent/1", parentToolCallId: "parent" });
  clients[0].emit("event", { type: "tool_execution_end", toolCallId: "parent/1", parentToolCallId: "parent" });
  assert.equal(manager.activeChannel().runPhase, "tool");
  clients[0].emit("event", { type: "tool_execution_end", toolCallId: "parent" });
  assert.equal(manager.activeChannel().runPhase, "thinking");
});

test("手机对已过期回收的会话发命令前无头重挂，不会误发到当前会话", async (t) => {
  const { manager, clients } = createHarness();
  t.after(() => manager.killAllChannels());
  await manager.connectProject("/project");
  const file = manager.activeChannel().sessionFile;
  clients[0].emit("event", { type: "agent_start" });
  await manager.connectProject("/other");
  clients[0].emit("event", { type: "agent_settled" });
  manager.pool.get(file).lastActive = 0;
  manager.reapPool();
  assert.equal(manager.pool.has(file), false);
  const activeFile = manager.activeChannel().sessionFile;
  const response = await manager.sendCommand({ type: "prompt", message: "来自手机", __sessionFile: file });
  assert.equal(response.success, true);
  assert.equal(manager.activeChannel().sessionFile, activeFile);
  assert.ok(manager.pool.has(file));
  assert.equal(clients.at(-1).commands.at(-1).message, "来自手机");
});

test("切换内核可取消；确认后只停空闲频道，不中断运行中的其他项目", async (t) => {
  let approved = false;
  const { manager, clients } = createHarness(new Map(), { confirmKernelSwitch: () => approved });
  t.after(() => manager.killAllChannels());
  await manager.connectProject("/project");
  const old = manager.activeChannel();
  clients[0].emit("event", { type: "agent_start" });
  assert.equal((await manager.setKernel({ id: "codex", path: process.execPath })).cancelled, true);
  assert.equal(old.client.running, true);
  approved = true;
  await manager.setKernel({ id: "codex", path: process.execPath });
  assert.equal(old.client.running, true);
  assert.equal(manager.pool.get(old.sessionFile), old);
  assert.equal(manager.activeChannel(), null);
  clients[0].emit("event", { type: "agent_settled" });
  await waitFor(() => { manager.reapPool(); return !manager.pool.has(old.sessionFile); });
  assert.equal(manager.pool.has(old.sessionFile), false);
});

test("内核与新会话准备完成之前保留旧频道，成功后一次接管", async (t) => {
  const gate = deferred();
  const { manager, clients } = createHarness(new Map([[2, gate.promise]]));
  t.after(() => manager.killAllChannels());
  await manager.connectProject("/project");
  const original = manager.activeChannel();
  let persisted = false;
  const switching = manager.switchKernel({ id: "dsh", path: process.execPath }, { commit: () => {
    assert.equal(manager.activeChannel(), original);
    assert.equal(original.client.running, true);
    persisted = true;
  } });
  await waitFor(() => clients.length === 2);
  assert.equal(manager.activeChannel(), original);
  assert.equal(manager.getActiveKernel().id, "pi");
  assert.equal(persisted, false);
  gate.resolve();
  const result = await switching;
  assert.equal(persisted, true);
  assert.equal(result.bundle.kernel, "dsh");
  assert.equal(result.bundle.agentKernel.path, process.execPath);
  assert.equal(manager.activeChannel().kernel, "dsh");
  assert.equal(original.client.running, false);
});

test("目标内核首屏或配置持久化失败时，旧会话仍可正常发送", async (t) => {
  const { manager, clients } = createHarness();
  t.after(() => manager.killAllChannels());
  await manager.connectProject("/project");
  const original = manager.activeChannel();
  await assert.rejects(manager.switchKernel({ id: "dsh", path: process.execPath }, {
    commit: () => { throw new Error("disk full"); },
  }), /disk full/);
  assert.equal(manager.activeChannel(), original);
  assert.equal(manager.getActiveKernel().id, "pi");
  assert.equal(clients[1].running, false);
  assert.equal((await manager.sendCommand({ type: "prompt", message: "still usable" })).success, true);
});

test("迟到的内核切换不能覆盖用户随后选择的项目", async (t) => {
  const gate = deferred();
  const { manager, clients } = createHarness(new Map([[2, gate.promise]]));
  t.after(() => manager.killAllChannels());
  await manager.connectProject("/project");
  let persisted = false;
  const switching = manager.switchKernel({ id: "dsh", path: process.execPath }, { commit: () => { persisted = true; } });
  await waitFor(() => clients.length === 2);
  await manager.connectProject("/other");
  gate.resolve();
  await assert.rejects(switching, (error) => error.stale === true);
  assert.equal(manager.activeChannel().cwd, "/other");
  assert.equal(manager.activeChannel().kernel, "pi");
  assert.equal(persisted, false);
  assert.equal(clients[1].running, false);
});

test("外部内核不受 Pi 同名供应商的模型过滤影响", async (t) => {
  const { manager } = createHarness(new Map(), {
    readModelsConfig: () => ({ providers: { shared: { name: "Pi", models: [{ id: "pi-only" }] } } }),
    availableModels: [{ provider: "shared", id: "dsh-only", providerName: "DSH provider" }],
  });
  t.after(() => manager.killAllChannels());
  await manager.connectProject("/project");
  const { bundle } = await manager.switchKernel({ id: "dsh", path: process.execPath });
  assert.equal(bundle.models[0].id, "dsh-only");
  assert.equal(bundle.providerNames.shared, "DSH provider");
});

test("切换代理时运行中的频道完成后才被回收", async (t) => {
  const { manager, clients, events } = createHarness();
  t.after(() => manager.killAllChannels());
  await manager.connectProject("/project");
  const old = manager.activeChannel();
  clients[0].emit("event", { type: "agent_start" });
  manager.restartForProxy();
  assert.equal(old.client.running, true);
  clients[0].emit("event", { type: "agent_settled" });
  await waitFor(() => !manager.pool.has(old.sessionFile));
  assert.ok(events.some(({ event }) => event.type === "__rpc_exit__" && event.signal === "proxy-changed"));
});

test("project fork preserves the conversation in a new cwd without replacing the source", async (t) => {
  const { manager, clients } = createHarness(new Map(), {
    existsSync: (file) => file === "session-1.jsonl",
  });
  t.after(() => manager.killAllChannels());
  await manager.connectProject("/old");
  const source = manager.activeChannel();
  source.streaming = true;
  await assert.rejects(manager.connectProject("/new", source.sessionFile), /正在运行/);
  source.streaming = false;

  const result = await manager.connectProject("/new", source.sessionFile);
  assert.equal(result.cwd, "/new");
  assert.equal(result.state.sessionFile, "session-2-project-fork.jsonl");
  assert.equal(clients[1].startOptions.forkFrom, source.sessionFile);
  assert.equal(clients[1].startOptions.cwd, "/new");
  assert.equal(manager.pool.get(source.sessionFile), source);
  await assert.rejects(manager.connectProject("/new", source.sessionFile), /已切换/);
});

test("channel manager checkpoints only the user turn and finishes it after settle", async (t) => {
  const calls = [];
  const workspaceCheckpoints = {
    async beginTurn(payload) {
      calls.push(["begin", payload.message]);
      return { id: "turn" };
    },
    noteUserMessage(_turn, message) { calls.push(["note", message.content]); },
    async finishTurn(_turn, getSessionFile) { calls.push(["finish", getSessionFile()]); },
    async cancelTurn() { calls.push(["cancel"]); },
    rekeySession() {},
  };
  const { manager, clients } = createHarness(new Map(), { workspaceCheckpoints });
  t.after(() => manager.killAllChannels());
  await manager.connectProject("/project");

  await manager.sendCommand({ type: "prompt", message: "hello" });
  clients[0].emit("event", { type: "message_start", message: { role: "user", content: "hello" } });
  clients[0].emit("event", { type: "agent_settled" });
  await waitFor(() => calls.some(([name]) => name === "finish"));
  assert.deepEqual(calls.map(([name]) => name), ["begin", "note", "finish"]);

  await manager.sendCommand({ type: "prompt", message: "[[pi-desktop:auto-retry]] continue" });
  clients[0].emit("event", { type: "message_start", message: { role: "user", content: "[[pi-desktop:auto-retry]] continue" } });
  clients[0].emit("event", { type: "agent_settled" });
  assert.equal(calls.filter(([name]) => name === "begin").length, 1);
});

test("permission mode hot-applies to live channels and rejects unsupported modes", async (t) => {
  const { manager } = createHarness(new Map(), {
    getAgentKernel: () => ({ id: "dsh", path: process.execPath, permissionMode: "workspace" }),
  });
  t.after(() => manager.killAllChannels());
  await manager.connectProject("/project");
  const channel = manager.activeChannel();
  assert.ok(channel, "dsh 频道应已建立");
  const applied = [];
  channel.client.setPermissionMode = (mode) => { applied.push(mode); return mode; };

  assert.deepEqual(manager.getActiveKernel(), { id: "dsh", path: process.execPath, permissionMode: "workspace" });
  assert.equal(manager.setPermissionMode("full-access"), "full-access");
  assert.deepEqual(applied, ["full-access"]);
  assert.equal(manager.getActiveKernel().permissionMode, "full-access");
  // 切换档位不重启进程：原频道仍然活着，并沿用新的审批策略。
  assert.equal(manager.activeChannel(), channel);

  // dsh 的 ACP profile 不暴露沙箱切换：只读档位必须显式失败。
  assert.throws(() => manager.setPermissionMode("read-only"), /不支持/);
  // pi 由内置审批策略控制，没有可选档位。
  await manager.setKernel({ id: "pi", path: "" });
  assert.throws(() => manager.setPermissionMode("workspace"), /不支持/);
});

test("Codex does not persist an empty channel until it has a user turn", async (t) => {
  const persisted = [];
  const { manager, clients } = createHarness(new Map(), {
    existsSync: () => false,
    getAgentKernel: () => ({ id: "codex", path: process.execPath, permissionMode: "workspace" }),
    rememberSessionKernel: (...args) => persisted.push({ type: "kernel", args }),
    rememberExternalSession: (session) => persisted.push({ type: "session", session }),
  });
  t.after(() => manager.killAllChannels());

  await manager.connectProject("/project");
  assert.equal(clients.length, 1);
  assert.deepEqual(persisted, []);

  await manager.sendCommand({ type: "prompt", message: "hello" });
  clients[0].emit("event", { type: "message_start", message: { role: "user", content: "hello" } });
  assert.equal(persisted.filter((entry) => entry.type === "session").length, 1);
  assert.equal(persisted.find((entry) => entry.type === "session").session.title, "prompt");
});
test("bundles filter models to those configured in models.json", async (t) => {
  const { manager } = createHarness(new Map(), {
    readModelsConfig: () => ({
      providers: {
        opencode: {
          baseUrl: "https://gw.example/v1",
          models: [{ id: "deepseek-v4-pro" }, { id: "deepseek-v4-flash" }],
        },
        vanilla: { apiKey: "sk-x" }, // 未配置 models → 保留 Pi 返回的全部模型
      },
    }),
    availableModels: [
      { provider: "opencode", id: "deepseek-v4-pro", name: "deepseek-v4-pro" },
      { provider: "opencode", id: "deepseek-v4-flash", name: "deepseek-v4-flash" },
      // Pi 合并语义带出的内置模型（用户未配置）→ 必须被过滤掉
      { provider: "opencode", id: "claude-opus-5", name: "claude-opus-5" },
      { provider: "vanilla", id: "gpt-5", name: "gpt-5" },
      { provider: "other", id: "kimi-k3", name: "kimi-k3" }, // 不在 models.json → 保留
    ],
  });
  t.after(() => manager.killAllChannels());

  const bundle = await manager.connectProject("/project");

  assert.deepEqual(
    bundle.models.map((m) => `${m.provider}/${m.id}`).sort(),
    ["opencode/deepseek-v4-flash", "opencode/deepseek-v4-pro", "other/kimi-k3", "vanilla/gpt-5"].sort()
  );
});

test("channel bundles expose configured provider display names", async (t) => {
  const { manager } = createHarness(new Map(), {
    readModelsConfig: () => ({ providers: { routercode: { name: "Router Code" }, unnamed: {} } }),
  });
  t.after(() => manager.killAllChannels());

  const bundle = await manager.connectProject("/project");

  assert.deepEqual(bundle.providerNames, { routercode: "Router Code" });
  assert.deepEqual(bundle.providerMeta, {
    routercode: { family: "routercode", keyLabel: "" },
    unnamed: { family: "unnamed", keyLabel: "" },
  });
});

test("channel bundles restore pending extension UI requests after a renderer reload", async (t) => {
  const { manager } = createHarness();
  t.after(() => manager.killAllChannels());

  await manager.connectProject("/project");
  const channel = manager.activeChannel();
  const request = {
    type: "extension_ui_request",
    id: "shadow-confirm-1",
    method: "confirm",
    title: "Create Shadow Mind",
    message: "Create code-reviewer in the global registry?",
  };
  channel.client.emit("event", request);

  const bundle = await manager.connectProject("/project");

  assert.deepEqual(bundle.pendingUi, [request]);
});

test("background tests survive settlement, bundle reload and new-session navigation", async (t) => {
  const { manager } = createHarness();
  t.after(() => manager.killAllChannels());
  await manager.connectProject("/project");
  const channel = manager.activeChannel();
  const tasks = [{ jobId: "test-1", status: "running", command: "node --test", startedAt: Date.now() }];
  const publish = (value) => channel.client.emit("event", {
    type: "extension_ui_request", method: "setStatus", statusKey: "pi-desktop:test-jobs", statusText: JSON.stringify(value),
  });
  publish(tasks);
  channel.client.emit("event", { type: "agent_settled" });
  assert.deepEqual((await manager.getActiveBundle()).backgroundTasks, tasks);
  assert.equal(manager.poolStatus()[0].phase, "background");
  assert.equal(isChannelIdle(channel), false);
  await manager.newSession();
  assert.notEqual(manager.activeChannel(), channel);
  assert.equal(channel.client.running, true);
  publish([]);
  assert.equal(isChannelBusy(channel), false);
  assert.deepEqual(channel.backgroundTasks, []);
});

test("successful extension UI responses clear the channel pending request", async (t) => {
  const { manager } = createHarness();
  t.after(() => manager.killAllChannels());

  await manager.connectProject("/project");
  const channel = manager.activeChannel();
  channel.client.emit("event", {
    type: "extension_ui_request",
    id: "shadow-confirm-2",
    method: "confirm",
    title: "Create Shadow Mind",
  });

  const response = await manager.sendCommand({
    type: "extension_ui_response",
    id: "shadow-confirm-2",
    confirmed: true,
  });

  assert.equal(response.success, true);
  assert.deepEqual(manager.getActivePendingUi(), []);
});

function startActiveRun(manager) {
  const channel = manager.activeChannel();
  channel.client.emit("event", { type: "agent_start" });
  return channel;
}

test("pool status exposes the current agent phase", async (t) => {
  const { manager, events } = createHarness();
  t.after(() => manager.killAllChannels());

  await manager.connectProject("/project");
  const channel = manager.activeChannel();
  const statuses = () => events
    .filter(({ event }) => event && event.type === "__pool_status__")
    .at(-1).event.running;

  channel.client.emit("event", { type: "agent_start" });
  assert.equal(statuses()[0].phase, "thinking");
  assert.ok(statuses()[0].startedAt);

  channel.client.emit("event", { type: "tool_execution_start", toolCallId: "tool-1" });
  assert.equal(statuses()[0].phase, "tool");

  channel.client.emit("event", { type: "agent_settled" });
  assert.deepEqual(statuses(), []);
});

test("重启后自动重挂并继续所有记录中的运行会话", async (t) => {
  const { clients, manager } = createHarness();
  t.after(() => manager.killAllChannels());

  const result = await manager.resumeInterruptedSessions([
    { cwd: "/project-a", file: "/sessions/a.jsonl" },
    { cwd: "/project-b", file: "/sessions/b.jsonl" },
  ]);

  assert.equal(clients.length, 2);
  assert.deepEqual(result.failed, []);
  assert.deepEqual(result.restored.map(({ file }) => file).sort(), ["/sessions/a.jsonl", "/sessions/b.jsonl"]);
  assert.equal([...manager.pool.values()].filter((channel) =>
    channel.client.commands.some((command) => command.type === "prompt" && command.message.includes("restarted"))
  ).length, 2);
});

test("assistant response start reaches usage timing collection without streaming every delta", async (t) => {
  const { manager, usageStore } = createHarness();
  t.after(() => manager.killAllChannels());

  await manager.connectProject("/project");
  const channel = manager.activeChannel();
  channel.client.emit("event", {
    type: "message_start",
    message: { role: "assistant", timestamp: 1000 },
  });
  channel.client.emit("event", {
    type: "message_update",
    assistantMessageEvent: { type: "text_delta", delta: "first" },
  });

  assert.deepEqual(usageStore.events.map(({ event }) => event.type), ["message_start"]);
});

test("message deltas do not invalidate the cached bundle on every token", async (t) => {
  const { manager } = createHarness(new Map(), { AsyncRevisionCache: CountingCache });
  t.after(() => manager.killAllChannels());

  await manager.connectProject("/project");
  const cache = manager.activeChannel().bundleCache;
  cache.invalidations = 0;
  manager.activeChannel().client.emit("event", {
    type: "message_update",
    assistantMessageEvent: { type: "text_delta", delta: "first" },
  });
  assert.equal(cache.invalidations, 0);
  manager.activeChannel().client.emit("event", { type: "message_end", message: {} });
  assert.equal(cache.invalidations, 1);
});

test("idle new sessions reuse the active channel", async (t) => {
  const { clients, manager } = createHarness();
  t.after(() => manager.killAllChannels());

  await manager.connectProject("/project");
  const active = manager.activeChannel();
  await manager.newSession();

  assert.equal(clients.length, 1);
  assert.equal(manager.activeChannel(), active);
  assert.equal(manager.activeChannel().sessionFile, "session-1-new.jsonl");
});

test("new sessions inherit the active model and thinking level", async (t) => {
  const { clients, manager } = createHarness(new Map(), {
    initialState: {
      model: { provider: "router", id: "model-selected", name: "Selected" },
      thinkingLevel: "high",
    },
  });
  t.after(() => manager.killAllChannels());

  await manager.connectProject("/project");
  await manager.newSession();

  const types = clients[0].commands.map((command) => command.type);
  const newSessionIndex = types.indexOf("new_session");
  assert.ok(newSessionIndex >= 0);
  assert.deepEqual(types.slice(newSessionIndex, newSessionIndex + 5), [
    "new_session",
    "get_state",
    "set_model",
    "set_thinking_level",
    "get_state",
  ]);
  const state = await clients[0].sendCommand({ type: "get_state" });
  assert.equal(state.data.model.id, "model-selected");
  assert.equal(state.data.thinkingLevel, "high");
});

test("a user model switch is remembered as the last selection", async (t) => {
  const { manager, recordedSelections } = createHarness();
  t.after(() => manager.killAllChannels());

  await manager.connectProject("/project");
  await manager.sendCommand({ type: "set_model", provider: "router", modelId: "model-selected" });

  assert.deepEqual(recordedSelections, [
    { provider: "router", modelId: "model-selected", kernel: "pi" },
  ]);
});

test("fresh channels restore the remembered model selection on empty sessions", async (t) => {
  const { clients, manager } = createHarness(new Map(), {
    initialState: {
      model: { provider: "first", id: "default-model" },
      thinkingLevel: "off",
      messageCount: 0,
    },
    getLastSelectedModel: () => ({ provider: "router", modelId: "model-selected", kernel: "pi" }),
  });
  t.after(() => manager.killAllChannels());

  await manager.connectProject("/project");

  const state = await clients[0].sendCommand({ type: "get_state" });
  assert.equal(state.data.model.id, "model-selected");
  assert.equal(state.data.model.provider, "router");
  assert.ok(clients[0].commands.some(
    (command) => command.type === "set_model" && command.modelId === "model-selected" && command.provider === "router"
  ));
});

test("fresh channels keep a session's own model when it already has messages", async (t) => {
  const { clients, manager } = createHarness(new Map(), {
    initialState: {
      model: { provider: "router", id: "session-model" },
      thinkingLevel: "high",
      messageCount: 3,
    },
    getLastSelectedModel: () => ({ provider: "router", modelId: "model-selected", kernel: "pi" }),
  });
  t.after(() => manager.killAllChannels());

  await manager.connectProject("/project");

  const state = await clients[0].sendCommand({ type: "get_state" });
  assert.equal(state.data.model.id, "session-model");
  assert.equal(clients[0].commands.some((command) => command.type === "set_model"), false);
});

test("switching back to an unsaved empty session restores the remembered model", async (t) => {
  const { clients, manager } = createHarness(new Map(), {
    initialState: {
      model: { provider: "router", id: "model-selected", name: "Selected" },
      thinkingLevel: "high",
      messageCount: 0,
    },
    switchResetsState: true,
    getLastSelectedModel: () => ({ provider: "router", modelId: "model-selected", kernel: "pi" }),
  });
  t.after(() => manager.killAllChannels());

  await manager.connectProject("/project");
  const bundle = await manager.switchToSession("/sessions/empty-target.jsonl");

  assert.equal(bundle.state.model.id, "model-selected");
  const switchIndex = clients[0].commands.findIndex((command) => command.type === "switch_session");
  const restoreIndex = clients[0].commands.findIndex(
    (command) => switchIndex >= 0 && command.type === "set_model" && command.modelId === "model-selected"
  );
  assert.ok(switchIndex >= 0 && restoreIndex > switchIndex);
});

test("new sessions inherit the session cache when a live state read fails", async (t) => {
  const { clients, manager } = createHarness(new Map(), {
    initialState: {
      model: { provider: "router", id: "model-selected", name: "Selected" },
      thinkingLevel: "high",
    },
  });
  t.after(() => manager.killAllChannels());

  await manager.connectProject("/project");
  clients[0].failNextState = true;
  await manager.newSession();

  const state = await clients[0].sendCommand({ type: "get_state" });
  assert.equal(state.data.model.id, "model-selected");
  assert.equal(state.data.thinkingLevel, "high");
});

test("a running active session prepares a channel for instant new-session takeover", async (t) => {
  const { clients, manager } = createHarness();
  t.after(() => manager.killAllChannels());

  await manager.connectProject("/project");
  const running = startActiveRun(manager);
  await waitFor(() => clients.length === 2 && manager.pool.size === 2);

  const standby = [...manager.pool.values()].find((channel) => channel.spare);
  assert.ok(standby);
  await manager.newSession();

  assert.equal(clients.length, 2);
  assert.equal(manager.activeChannel(), standby);
  assert.equal(standby.spare, false);
  assert.equal(running.streaming, true);
});

test("a running session reuses an existing idle project channel for a new session", async (t) => {
  const { clients, manager } = createHarness();
  t.after(() => manager.killAllChannels());

  await manager.connectProject("/project");
  startActiveRun(manager);
  await waitFor(() => clients.length === 2 && manager.pool.size === 2);
  const warm = [...manager.pool.values()].find((channel) => channel.spare);
  warm.spare = false;

  await manager.newSession();

  assert.equal(clients.length, 2);
  assert.equal(manager.activeChannel(), warm);
});

test("session switching reuses an idle channel from the target project", async (t) => {
  const { clients, manager } = createHarness(new Map(), {
    readSessionCwd: async (file) => file.includes("project-a") ? "/project-a" : "/project-b",
  });
  t.after(() => manager.killAllChannels());

  await manager.connectProject("/project-a");
  const warm = manager.activeChannel();
  await manager.connectProject("/project-b");
  await manager.switchToSession("/sessions/project-a-next.jsonl");

  assert.equal(clients.length, 2);
  assert.equal(manager.activeChannel(), warm);
  assert.ok(warm.client.commands.some(
    (command) => command.type === "switch_session" && command.sessionPath === "/sessions/project-a-next.jsonl"
  ));
});

test("session activation rejects a state response for another session", async (t) => {
  const { clients, manager } = createHarness();
  t.after(() => manager.killAllChannels());

  await manager.connectProject("/project");
  const sourceFile = manager.activeChannel().sessionFile;
  clients[0].ignoreSwitch = true;

  await assert.rejects(
    manager.switchToSession("/sessions/target.jsonl"),
    (error) => error && error.code === "PI_SESSION_STATE_SYNC_FAILED"
  );
  assert.equal(manager.activeChannel(), undefined);
  assert.equal(clients[0].running, false);
  assert.equal(manager.pool.has(sourceFile), false);
  assert.equal(manager.pool.has("/sessions/target.jsonl"), false);
});

test("a targeted setting queued behind session rekey becomes stale", async (t) => {
  const { clients, manager } = createHarness();
  t.after(() => manager.killAllChannels());

  await manager.connectProject("/project");
  const sourceFile = manager.activeChannel().sessionFile;
  const switchGate = deferred();
  clients[0].switchGate = switchGate.promise;
  const switching = manager.switchToSession("/sessions/target.jsonl");
  await waitFor(() => clients[0].commands.some((command) => command.type === "switch_session"));
  const setting = manager.sendCommand({
    type: "set_model",
    provider: "router",
    modelId: "model-selected",
    __sessionFile: sourceFile,
  });
  await nextTurn();

  assert.equal(clients[0].commands.some((command) => command.type === "set_model"), false);
  switchGate.resolve();
  await switching;
  assert.equal((await setting).stale, true);
  assert.equal(clients[0].commands.some((command) => command.type === "set_model"), false);
});

test("navigation waits for an in-flight targeted setting on the same channel", async (t) => {
  const { clients, manager } = createHarness();
  t.after(() => manager.killAllChannels());

  await manager.connectProject("/project");
  const file = manager.activeChannel().sessionFile;
  const stateReadsBefore = clients[0].commands.filter((command) => command.type === "get_state").length;
  const gate = deferred();
  clients[0].setModelGate = gate.promise;
  const setting = manager.sendCommand({
    type: "set_model",
    provider: "router",
    modelId: "model-selected",
    __sessionFile: file,
  });
  await waitFor(() => clients[0].commands.some((command) => command.type === "set_model"));

  const navigation = manager.connectProject("/project");
  await nextTurn();
  assert.equal(clients[0].commands.filter((command) => command.type === "get_state").length, stateReadsBefore);
  gate.resolve();
  await setting;
  await navigation;
  assert.ok(clients[0].commands.filter((command) => command.type === "get_state").length > stateReadsBefore);
});

test("new-session claims an in-flight standby instead of spawning a third channel", async (t) => {
  const standbyGate = deferred();
  const { clients, manager } = createHarness(new Map([[2, standbyGate.promise]]));
  t.after(() => manager.killAllChannels());

  await manager.connectProject("/project");
  startActiveRun(manager);
  await waitFor(() => clients.length === 2);

  const pending = manager.newSession();
  await nextTurn();
  assert.equal(clients.length, 2);
  standbyGate.resolve();
  await pending;

  assert.equal(clients.length, 2);
  assert.equal(manager.activeChannel().client, clients[1]);
});

test("a late new-session cannot replace a newer project selection", async (t) => {
  const standbyGate = deferred();
  const { clients, manager } = createHarness(new Map([[2, standbyGate.promise]]));
  t.after(() => manager.killAllChannels());

  await manager.connectProject("/project");
  startActiveRun(manager);
  await waitFor(() => clients.length === 2);

  const pendingNewSession = manager.newSession();
  await nextTurn();
  await manager.connectProject("/other-project");
  standbyGate.resolve();

  await assert.rejects(pendingNewSession, (error) => error && error.stale === true);
  assert.equal(manager.activeChannel().cwd, "/other-project");
});

test("an unused standby channel is released when the active run settles", async (t) => {
  const { clients, manager } = createHarness();
  t.after(() => manager.killAllChannels());

  await manager.connectProject("/project");
  const active = startActiveRun(manager);
  await waitFor(() => manager.pool.size === 2);
  const standby = [...manager.pool.values()].find((channel) => channel.spare);

  active.client.emit("event", { type: "agent_settled" });
  await waitFor(() => manager.pool.size === 1);

  assert.equal(clients.length, 2);
  assert.equal(standby.client.stopped, true);
  assert.equal(manager.activeChannel(), active);
});

test("reaper keeps an idle-looking channel while its bundle is still pending", async (t) => {
  const { manager } = createHarness(new Map(), { maxIdleChannels: 4 });
  t.after(() => manager.killAllChannels());

  await manager.connectProject("/project-1");
  await manager.connectProject("/project-2");
  await manager.connectProject("/project-3");

  const first = manager.pool.get("session-1.jsonl");
  first.lastActive = 0;
  first.bundleCache.pending = { promise: Promise.resolve() };

  await manager.connectProject("/project-4");
  assert.equal(first.client.stopped, false);
  assert.equal(manager.pool.has(first.sessionFile), true);

  first.bundleCache.pending = null;
  manager.reapPool();
  assert.equal(first.client.stopped, true);
  assert.equal(manager.pool.has(first.sessionFile), false);
});

test("concurrent project prewarm reserves the last slot for foreground navigation", async (t) => {
  const { clients, manager } = createHarness(new Map(), { maxChannels: 3, maxIdleChannels: 2 });
  t.after(() => manager.killAllChannels());

  const results = await Promise.all(
    Array.from({ length: 8 }, (_value, index) => manager.prepareProject(`/project-${index}`))
  );

  assert.equal(clients.length, 2);
  assert.equal(results.filter((result) => result.ready).length, 2);
  assert.equal(results.filter((result) => result.skipped === "capacity").length, 6);

  await manager.connectProject("/foreground");
  assert.equal(clients.length, 3);
  assert.equal(manager.activeChannel().cwd, "/foreground");
});

test("default channel cap allows ten processes", async (t) => {
  const { clients, manager } = createHarness(new Map(), { maxIdleChannels: 9 });
  t.after(() => manager.killAllChannels());

  const results = await Promise.all(
    Array.from({ length: 12 }, (_value, index) => manager.prepareProject(`/project-${index}`))
  );

  assert.equal(results.filter((result) => result.ready).length, 9);
  await manager.connectProject("/foreground");
  assert.equal(clients.length, 10);
});

test("cancelled project prewarm releases its channel after startup", async (t) => {
  const stateGate = deferred();
  const { clients, manager } = createHarness(new Map([[1, stateGate.promise]]));
  t.after(() => manager.killAllChannels());

  const pending = manager.prepareProject("/project");
  await waitFor(() => clients.length === 1);
  assert.deepEqual(manager.cancelPrepareProject("/project"), { cancelled: true });
  stateGate.resolve();

  assert.deepEqual(await pending, { ready: false, cancelled: true });
  assert.equal(clients[0].stopped, true);
  assert.equal(manager.pool.size, 0);
});

test("空项目常驻备用频道让 Ctrl+N 免冷启动，离开空项目后重新养一个", async (t) => {
  const { clients, manager } = createHarness(new Map(), { emptyProjectCwd: "/empty" });
  t.after(() => manager.killAllChannels());

  await manager.connectProject("/project");
  await waitFor(() => manager.pool.size === 2);
  const spare = [...manager.pool.values()].find((channel) => channel.persistent);
  assert.ok(spare, "连接项目后应预热一个停在空项目的频道");
  assert.equal(spare.cwd, "/empty");

  // Ctrl+N：先切到空项目（直接接管备用频道），再原地新建会话，不应再冷拉进程。
  await manager.connectProject("/empty");
  assert.equal(manager.activeChannel(), spare);
  const spawnedBeforeNewSession = clients.length;
  await manager.newSession();
  assert.equal(clients.length, spawnedBeforeNewSession);
  assert.equal(manager.activeChannel(), spare);

  // 回其他项目：刚离开的空项目频道重新成为备胎；不重复起进程。
  await manager.connectProject("/project-2");
  assert.equal(clients.length, 3);
  assert.equal(spare.persistent, true);
});

test("活动频道就在空项目时不再多养一个备用进程", async (t) => {
  const { clients, manager } = createHarness(new Map(), { emptyProjectCwd: "/empty" });
  t.after(() => manager.killAllChannels());

  await manager.connectProject("/empty");
  await nextTurn();

  assert.equal(clients.length, 1);
  assert.equal(manager.pool.size, 1);
});

test("常驻备用频道不随空闲 TTL 被回收", async (t) => {
  let clock = 1000;
  const { manager } = createHarness(new Map(), {
    emptyProjectCwd: "/empty",
    idleChannelTtlMs: 1000,
    maxIdleChannels: 0,
    now: () => clock,
  });
  t.after(() => manager.killAllChannels());

  await manager.connectProject("/project");
  await waitFor(() => manager.pool.size === 2);
  const spare = [...manager.pool.values()].find((channel) => channel.persistent);

  clock += 10 * 60 * 1000;
  manager.reapPool();

  assert.equal(spare.client.stopped, false);
  assert.equal(manager.pool.has(spare.sessionFile), true);
});

test("容量打满时前台导航抢用常驻备用的槽位", async (t) => {
  const { clients, manager } = createHarness(new Map(), { emptyProjectCwd: "/empty", maxChannels: 2 });
  t.after(() => manager.killAllChannels());

  await manager.connectProject("/project-1");
  await waitFor(() => manager.pool.size === 2);
  const spare = [...manager.pool.values()].find((channel) => channel.persistent);

  await manager.connectProject("/project-2");

  assert.equal(manager.activeChannel().cwd, "/project-2");
  assert.equal(spare.client.stopped, true);
  assert.equal(clients.length, 3);
});

test("idle project channels expire after the configured TTL", async (t) => {
  let clock = 1000;
  const { manager } = createHarness(new Map(), {
    maxChannels: 5,
    maxIdleChannels: 4,
    idleChannelTtlMs: 1000,
    now: () => clock,
  });
  t.after(() => manager.killAllChannels());

  await manager.connectProject("/project-1");
  const first = manager.activeChannel();
  await manager.connectProject("/project-2");
  clock += 1001;
  manager.reapPool();

  assert.equal(first.client.stopped, true);
  assert.equal(manager.pool.has(first.sessionFile), false);
  assert.equal(manager.activeChannel().cwd, "/project-2");
});

test("foreground navigation fails cleanly when every channel is busy", async (t) => {
  const { manager } = createHarness(new Map(), { maxChannels: 2, maxIdleChannels: 1 });
  t.after(() => manager.killAllChannels());

  await manager.connectProject("/project-1");
  startActiveRun(manager);
  await waitFor(() => manager.pool.size === 2);
  const standby = [...manager.pool.values()].find((channel) => channel.spare);
  standby.streaming = true;

  await assert.rejects(
    manager.connectProject("/project-2"),
    (error) => error && error.code === "PI_CHANNEL_CAPACITY"
  );
  assert.equal(manager.pool.size, 2);
});

test("forking a user message re-keys and keeps the active channel", async (t) => {
  const { clients, manager } = createHarness();
  t.after(() => manager.killAllChannels());

  await manager.connectProject("/project");
  const active = manager.activeChannel();
  const stateReads = clients[0].commands.filter((command) => command.type === "get_state").length;
  const result = await manager.forkFromUserMessage({ entryId: "user-entry" });

  assert.equal(clients.length, 1);
  assert.equal(manager.activeChannel(), active);
  assert.equal(result.sourceFile, "session-1.jsonl");
  assert.equal(result.targetFile, "session-1-fork.jsonl");
  assert.equal(result.bundle.state.sessionFile, "session-1-fork.jsonl");
  assert.equal(
    clients[0].commands.filter((command) => command.type === "get_state").length - stateReads,
    1
  );
  assert.deepEqual([...manager.pool.keys()], ["session-1-fork.jsonl"]);
  assert.ok(clients[0].commands.some((command) => command.type === "fork" && command.entryId === "user-entry"));
});

test("forking a user message restores the source model after Pi rebinds the branch", async (t) => {
  const { clients, manager } = createHarness(new Map(), {
    initialState: { model: { provider: "opencode", id: "glm-5.3-flash" } },
    forkModel: { provider: "routercode", id: "gpt-5.6-sol" },
  });
  t.after(() => manager.killAllChannels());

  await manager.connectProject("/project");
  const result = await manager.forkFromUserMessage({ entryId: "user-entry" });

  assert.equal(result.bundle.state.model.provider, "opencode");
  assert.equal(result.bundle.state.model.id, "glm-5.3-flash");
  assert.ok(clients[0].commands.some((command) => command.type === "set_model" && command.provider === "opencode"));
});

test("forking a live duplicate resolves the newest matching user entry", async (t) => {
  const { clients, manager } = createHarness();
  t.after(() => manager.killAllChannels());

  await manager.connectProject("/project");
  await manager.forkFromUserMessage({ rawText: "same text" });

  assert.ok(clients[0].commands.some((command) => command.type === "fork" && command.entryId === "latest-user"));
});

test("message resolution cannot cross a concurrent navigation", async (t) => {
  const { clients, manager } = createHarness();
  t.after(() => manager.killAllChannels());

  await manager.connectProject("/project");
  const gate = deferred();
  clients[0].forkMessagesGate = gate.promise;
  const pendingFork = manager.forkFromUserMessage({ rawText: "same text" });
  await waitFor(() => clients[0].commands.some((command) => command.type === "get_fork_messages"));

  await manager.connectProject("/other-project");
  gate.resolve();

  await assert.rejects(pendingFork, (error) => error && error.stale === true);
  assert.equal(clients[0].commands.some((command) => command.type === "fork"), false);
});

test("a late message fork cannot replace a newer project selection", async (t) => {
  const { clients, manager } = createHarness();
  t.after(() => manager.killAllChannels());

  await manager.connectProject("/project");
  const forkGate = deferred();
  clients[0].forkGate = forkGate.promise;
  const pendingFork = manager.forkFromUserMessage({ entryId: "user-entry" });
  await waitFor(() => clients[0].commands.some((command) => command.type === "fork"));

  await manager.connectProject("/other-project");
  forkGate.resolve();

  await assert.rejects(pendingFork, (error) => error && error.stale === true);
  assert.equal(manager.activeChannel().cwd, "/other-project");
  assert.equal(manager.pool.get("session-1-fork.jsonl").client, clients[0]);
});

test("远程无头挂载：桌面当前会话、当前项目与渲染视图都不受影响", async (t) => {
  const { manager, clients, events } = createHarness();
  t.after(() => manager.killAllChannels());

  await manager.connectProject("/project");
  const activeBefore = manager.activeChannel().sessionFile;
  const cwdBefore = manager.getCurrentCwd();
  const clientsBefore = clients.length;
  events.length = 0;

  const bundle = await manager.mountSessionHeadless("远程会话.jsonl");

  // 关键不变量：手机打开别的会话，桌面看到的一切都不动。
  assert.equal(manager.activeChannel().sessionFile, activeBefore);
  assert.equal(manager.getCurrentCwd(), cwdBefore);
  assert.ok(bundle);
  assert.ok(clients.length > clientsBefore, "应为远程会话另起频道，而不是抢用当前频道");
  assert.equal(manager.pool.has("远程会话.jsonl"), true);
  assert.equal(events.some((entry) => entry.event && entry.event.type === "session_switched"), false);
});

test("远程挂载已在池中的会话时直接复用，不重复起进程", async (t) => {
  const { manager, clients } = createHarness();
  t.after(() => manager.killAllChannels());

  await manager.connectProject("/project");
  await manager.mountSessionHeadless("复用会话.jsonl");
  const spawned = clients.length;
  const active = manager.activeChannel().sessionFile;

  const again = await manager.mountSessionHeadless("复用会话.jsonl");

  assert.ok(again);
  assert.equal(clients.length, spawned);
  assert.equal(manager.activeChannel().sessionFile, active);
});

test("频道状态与挂起请求按会话列出，供远程会话清单使用", async (t) => {
  const { manager } = createHarness();
  t.after(() => manager.killAllChannels());

  await manager.connectProject("/project");
  const active = manager.activeChannel();
  active.pendingUi.set("ui-1", { id: "ui-1", method: "confirm", title: "继续吗" });

  const states = manager.channelStates();
  const mine = states.find((entry) => entry.file === active.sessionFile);
  assert.equal(mine.active, true);
  assert.equal(mine.pendingUi, true);
  assert.equal(mine.cwd, "/project");

  const byFile = manager.pendingUiByFile();
  assert.equal(byFile.get(active.sessionFile).length, 1);
  assert.equal(manager.getSessionPendingUi(active.sessionFile)[0].id, "ui-1");
  assert.equal(manager.getSessionBundle("不存在.jsonl"), null);
});
