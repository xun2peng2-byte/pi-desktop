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
  constructor(clients, stateGates) {
    super();
    this.id = clients.length + 1;
    this.sessionFile = `session-${this.id}.jsonl`;
    this.stateGate = stateGates.get(this.id) || null;
    this.proc = null;
    this.stopped = false;
    clients.push(this);
  }

  get running() {
    return !!this.proc;
  }

  start() {
    this.proc = {};
  }

  async sendCommand(command) {
    if (!this.running) throw new Error("client is stopped");
    if (command.type === "new_session") {
      this.sessionFile = `session-${this.id}-new.jsonl`;
      return { success: true, data: {} };
    }
    if (command.type === "get_state") {
      if (this.stateGate) {
        const gate = this.stateGate;
        this.stateGate = null;
        await gate;
      }
      return { success: true, data: { sessionFile: this.sessionFile } };
    }
    if (command.type === "get_available_models") {
      return { success: true, data: { models: [] } };
    }
    if (command.type === "get_available_thinking_levels") {
      return { success: true, data: { levels: ["off"] } };
    }
    if (command.type === "get_commands") return { success: true, data: { commands: [] } };
    if (command.type === "get_messages") return { success: true, data: { messages: [] } };
    return { success: true, data: {} };
  }

  stop() {
    if (!this.proc) return;
    this.proc = null;
    this.stopped = true;
    this.emit("exit", { intentional: true, code: 0, signal: null, stderr: "" });
  }
}

class EmptyHistoryStore {}
class EmptyUsageStore {
  observeEvent() {}
}

function createHarness(stateGates = new Map()) {
  const clients = [];
  class HarnessClient extends FakeClient {
    constructor() {
      super(clients, stateGates);
    }
  }
  const manager = createChannelManager({
    fs: { existsSync: () => false },
    os: { totalmem: () => TEST_MEMORY_BYTES },
    resolvePiCli: () => "/pi/cli.js",
    PiRpcClient: HarnessClient,
    AsyncRevisionCache,
    isChannelBusy,
    isChannelIdle,
    readSessionCwd: async () => "/project",
    getSessionsRoot: () => "/sessions",
    SessionHistoryStore: EmptyHistoryStore,
    UsageStore: EmptyUsageStore,
    readModelsConfig: () => ({ providers: {} }),
    rememberCwd() {},
    detectPrematureEnd: () => ({ trigger: false }),
    continuePrompt: () => "continue",
    canScheduleRecovery: () => false,
    autoContinueMax: TEST_AUTO_CONTINUE_MAX,
    sendToRenderer() {},
    smokeLog() {},
    dev: false,
  });
  return { clients, manager };
}

function startActiveRun(manager) {
  const channel = manager.activeChannel();
  channel.client.emit("event", { type: "agent_start" });
  return channel;
}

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
