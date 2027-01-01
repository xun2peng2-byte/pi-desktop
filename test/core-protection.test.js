"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { AgentBudget } = require("../src/main/agent-budget");
const { registerShutdown, scheduleSmokeActions } = require("../src/main/app-lifecycle");
const { installIpcSenderGuard } = require("../src/main/ipc-security");
const { createKernelRouter, providerBackend, CODEX, GOOGLE, CHATGPT, ULTRA } = require("../src/main/chat-kernels");
const crypto = require("../src/main/remote-crypto");
const { createConsoleTransactions } = require("../src/main/db/console-transactions");

test("IPC accepts registered windows and rejects untrusted senders", () => {
  const rendererFile = path.resolve("src/renderer/index.html");
  const sender = {};
  const ipc = { handle: (_, listener) => { ipc.invoke = listener; }, on: () => {} };
  installIpcSenderGuard(ipc, { rendererFile, getWindows: () => [{ webContents: sender, isDestroyed: () => false }] });
  ipc.handle("demo", () => true);
  const senderFrame = { url: pathToFileURL(rendererFile).href + "#popout=1" };
  assert.equal(ipc.invoke({ sender, senderFrame }), true);
  assert.throws(() => ipc.invoke({ sender: {}, senderFrame }));
  assert.throws(() => ipc.invoke({ sender, senderFrame: { url: "https://example.com" } }));
});

test("remote envelope interoperability and authentication", async () => {
  const secret = crypto.createPairingSecret();
  const key = await crypto.importPairingKey(secret);
  const payload = { type: "test", text: "远程" };
  const envelope = await crypto.encryptPayload(key, payload);
  assert.deepEqual((await crypto.decryptPayload(await crypto.importPairingKey(secret), envelope)).payload, payload);
  await assert.rejects(crypto.decryptPayload(key, { ...envelope, v: 0 }));
  await assert.rejects(crypto.decryptPayload(await crypto.importPairingKey(crypto.createPairingSecret()), envelope));
});

test("kernel routing requires matching account, subscription and model", async () => {
  const model = { id: "model" };
  let probes = 0;
  const router = createKernelRouter({
    codexKernel: {
      snapshot: () => ({ connected: true, sameAccount: true, models: [model] }),
      status: async () => { probes += 1; return { connected: true, sameAccount: true, models: [model] }; },
    },
    antigravityAcp: { cachedModels: () => [model] },
  });
  for (const [provider, expected] of [[CHATGPT, CODEX], [ULTRA, GOOGLE], ["openai", "openai"]]) {
    assert.equal(router.resolve({ provider, modelId: model.id }).provider, expected);
    assert.equal(router.resolve({ provider, modelId: "missing" }).provider, provider);
  }
  await router.prepare({ provider: CODEX, modelId: model.id }, "auto");
  assert.equal(probes, 0);
  await router.prepare({ provider: CODEX, modelId: "missing" }, "auto");
  assert.equal(probes, 1);
  assert.deepEqual([CODEX, GOOGLE, "openai"].map(providerBackend), ["codex", GOOGLE, "pi"]);
});

test("DB transactions isolate owners and release exclusive connections on close and failure", async () => {
  const calls = [];
  const sender = new EventEmitter();
  const adapter = { createRaw: () => ({}), txBegin: () => calls.push("begin"), txCommit: () => { throw Error("offline"); },
    txRollback: () => calls.push("rollback"), closeRaw: () => calls.push("close") };
  const tx = createConsoleTransactions({ adapters: { sqlite: adapter }, sourceById: id => ({ type: "sqlite", readOnly: id === "ro" }),
    effectiveConfig: x => x, applySessionScope: () => {}, enqueueQuery: async (_, fn) => fn() });
  const begin = async () => (await tx.begin("db", null, null, 1, sender)).transactionId;
  await assert.rejects(tx.begin("ro"), /只读/);
  const token = await begin();
  await assert.rejects(tx.finish("db", token, 2, "commit"), /不属于/);
  await tx.finish("db", token, 1, "rollback");
  await assert.rejects(tx.finish("db", await begin(), 1, "commit"), /提交结果不确定/);
  await begin();
  sender.emit("destroyed");
  assert.deepEqual(calls, ["begin", "rollback", "close", "begin", "close", "begin", "close"]);
});

test("agent budget includes processes stopping in other kernels", () => {
  const budget = new AgentBudget(2);
  const first = budget.spawn("pi", () => new EventEmitter());
  budget.spawn("codex", () => new EventEmitter());
  assert.throws(() => budget.spawn("pi", () => new EventEmitter()), { code: "AGENT_CAPACITY" });
  first.emit("exit");
  first.emit("close");
  const last = budget.spawn("acp", () => new EventEmitter());
  last.emit("error", new Error("spawn"));
  assert.equal(budget.status().used, 1);
});

test("packaged smoke cannot schedule JS or screenshots", t => {
  const timers = [];
  t.mock.method(global, "setTimeout", (fn, delay) => timers.push(delay));
  scheduleSmokeActions({ app: { isPackaged: true }, processRef: { env: {
    PI_DESKTOP_SMOKE_QUIT_MS: "30000", PI_DESKTOP_SMOKE_JS: "bad", PI_DESKTOP_SMOKE_SHOT: "bad",
    PI_DESKTOP_SMOKE_SWITCH: "bad", PI_DESKTOP_SMOKE_PROJECT: "bad",
  } } });
  assert.deepEqual(timers, [30000]);
});

test("asynchronous quit can cancel, then cleans up exactly once", async () => {
  const app = new EventEmitter();
  const calls = [];
  app.quit = () => calls.push("quit");
  let confirmed = false;
  registerShutdown({ app, confirmExit: async () => confirmed, terminalSwarm: { shutdown: () => calls.push("swarm") },
    terminalManager: { killAll: () => calls.push("terminal") }, channelManager: { killAllChannels: () => calls.push("channels") } });
  const quit = () => app.emit("before-quit", { preventDefault() {} });
  quit();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, []);
  confirmed = true;
  quit();
  quit();
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, ["swarm", "terminal", "channels", "quit"]);
});

test("Pi shutdown and failed startup preserve the original result when collaboration is off", async t => {
  const { createChannelManager } = require("../src/main/channel-manager");
  const cwd = process.cwd();
  let fail = false;
  class Client extends EventEmitter {
    start() { this.running = true; }
    stop() {
      if (!this.running) return;
      this.running = false;
      this.emit("exit", { intentional: true });
    }
    async sendCommand() {
      return fail ? { success: false, error: "fixture startup failure" }
        : { success: true, data: { sessionFile: "test.jsonl", model: { provider: "local", id: "test" }, messageCount: 1 } };
    }
  }
  class Cache {
    get() { return Promise.resolve({ state: {} }); }
    hasValue() { return true; }
    invalidate() {}
  }
  const manager = createChannelManager({
    fs: require("node:fs"), resolvePiCli: () => "fixture", getRuntimeReady: async () => {}, getRpcEnvironment: () => ({}),
    getLastSelectedModel: () => null, getKernelMode: () => "pi", getSessionsRoot: () => cwd,
    PiRpcClient: Client, AsyncRevisionCache: Cache, SessionHistoryStore: class {}, UsageStore: class {},
    workersEnabled: () => false, createDesktopTools: () => assert.fail("unexpected worker MCP"),
    readModelsConfig: () => ({}), isChannelBusy: () => false, isChannelIdle: () => true,
    sendToRenderer() {}, smokeLog() {},
  });
  t.after(() => manager.killAllChannels());
  assert.equal((await manager.prepareProject(cwd)).ready, true);
  assert.equal(manager.pool.size, 1);
  manager.killAllChannels();
  assert.equal(manager.pool.size, 0);
  fail = true;
  await assert.rejects(manager.prepareProject(cwd), /fixture startup failure/);
});
