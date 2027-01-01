"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const path = require("node:path");
const fs = require("node:fs");
const os = require("node:os");
const { createChannelManager } = require("../src/main/channel-manager");
const { AsyncRevisionCache } = require("../src/main/async-revision-cache");
const { isChannelBusy, isChannelIdle } = require("../src/main/channel-state");

function harness(t, extra = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "desktop-channels-"));
  const selections = [], events = [], forwarded = [], sent = [], checkpoints = [], usage = [];
  const states = new Map();
  const models = ["first", "second"].map(id => ({ id, provider: "fixture", name: id }));
  let sequence = 0, selected, thinking;
  const fresh = (cwd, name) => {
    const id = name || "session-" + ++sequence;
    const sessionFile = path.join(root, id + ".jsonl");
    const state = { sessionFile, cwd, sessionId: id, model: models[0], thinkingLevel: "low", messageCount: 0 };
    states.set(sessionFile, state);
    return state;
  };
  class Client extends EventEmitter {
    start({ cwd }) {
      this.running = true;
      this.state = fresh(cwd);
      this.calls = [];
    }
    stop() {
      if (!this.running) return;
      this.running = false;
      this.emit("exit", { intentional: true });
    }
    event(type, data) { this.emit("event", { type, ...data }); }
    async sendCommand(command) {
      this.calls.push(command);
      const ok = data => ({ success: true, type: "response", command: command.type, data: structuredClone(data || {}) });
      switch (command.type) {
        case "get_state": return ok(this.state);
        case "get_messages": return ok({ messages: [] });
        case "get_session_stats": return ok({ totalMessages: this.state.messageCount });
        case "get_available_models": return ok({ models });
        case "get_commands": return ok({ commands: [{ name: "help" }] });
        case "get_available_thinking_levels": return ok({ levels: ["off", "low", "high"] });
        case "set_model": {
          const model = models.find(m => m.id === command.modelId);
          if (!model) return { success: false, error: "unknown model" };
          this.state.model = model;
          return ok(model);
        }
        case "set_thinking_level":
          this.state.thinkingLevel = command.level;
          return ok({ level: command.level });
        case "new_session":
          this.state = fresh(this.state.cwd);
          return ok({ cancelled: false });
        case "switch_session":
          if (!states.has(command.sessionPath)) return { success: false, error: "missing session" };
          this.state = states.get(command.sessionPath);
          return ok({ cancelled: false });
        case "prompt":
          if (command.message === "fail") return { success: false, error: "rejected" };
          if (command.message === "throw") throw new Error("transport lost");
          if (command.message === "/info") return ok({ disposition: "handled" });
          this.state.messageCount++;
          this.event("agent_start");
          this.event("message_start", { message: { role: "user", content: command.message } });
          return ok({ disposition: "started" });
        default: return ok();
      }
    }
  }
  const manager = createChannelManager({
    fs, AsyncRevisionCache, PiRpcClient: Client, isChannelBusy, isChannelIdle,
    SessionHistoryStore: class {}, UsageStore: class {
      observeEvent(file, data) { usage.push({ file, data }); }
      async sessionCacheStats() { return { requests: 3 }; }
    },
    getSessionsRoot: () => root, resolvePiCli: () => "fixture", getRuntimeReady: async () => {},
    getRpcEnvironment: () => ({}), getKernelMode: () => "pi", workersEnabled: () => false,
    readModelsConfig: () => ({ providers: { fixture: { name: "Fixture", models } } }),
    getLastSelectedModel: () => selected, getLastSelectedThinkingLevel: () => thinking,
    rememberLastSelectedModel(provider, modelId) {
      selected = { provider, modelId };
      selections.push(selected);
    },
    rememberLastSelectedThinkingLevel(value) { thinking = value; }, rememberCwd() {}, smokeLog() {},
    readSessionHeader: async file => {
      const state = states.get(file);
      if (!state) throw new Error("unknown session");
      return { cwd: state.cwd, backend: "pi" };
    },
    detectPrematureEnd: () => ({ trigger: false }), canScheduleRecovery: () => false,
    onUserMessageSent: file => sent.push(file), sendToRenderer: (key, event) => events.push(event),
    onChannelEvent: payload => forwarded.push(payload),
    workspaceCheckpoints: {
      rekeySession: (from, to) => checkpoints.push(["rekey", from, to]),
      beginTurn: async data => { checkpoints.push(["start", data]); return data; },
      noteUserMessage: (_, message) => checkpoints.push(["message", message.content]),
      cancelTurn: async data => checkpoints.push(["cancel", data.message]),
      finishTurn: async (data, getFile) => checkpoints.push(["finish", data.message, getFile()]),
    },
    ...extra,
  });
  t.after(() => { manager.killAllChannels(); fs.rmSync(root, { recursive: true, force: true }); });
  const send = (type, fields) => manager.sendCommand({ type, ...fields });
  return { manager, root, models, states, selections, events, sent, forwarded, usage, checkpoints, fresh, send };
}

test("messages travel once, request approvals, attach hook arguments and finish one checkpoint", async t => {
  const { manager, root, send, events, checkpoints, usage, forwarded, sent } = harness(t);
  const { state, models, commands, thinkingLevels, providerNames } = await manager.connectProject(root);
  const channel = manager.activeChannel();
  const client = channel.client, file = state.sessionFile;
  assert.equal(manager.getCurrentCwd(), root);
  assert.equal(models.length, 2);
  assert.equal(commands[0].name, "help");
  assert.deepEqual(thinkingLevels, ["off", "low", "high"]);
  assert.equal(providerNames.fixture, "Fixture");
  assert.equal((await manager.getActiveBundle()).state.sessionFile, file);
  const prompt = { message: "sample", __sessionFile: file, __clientMessageId: "local", __runId: "run" };
  assert.ok((await send("prompt", prompt)).success);
  assert.equal((await send("prompt", prompt)).deduplicated, true);
  assert.equal(sent.length, 1);
  assert.deepEqual(client.calls.filter(command => command.type === "prompt"), [{ type: "prompt", message: "sample" }]);
  assert.ok(manager.channelStates().find(c => c.file === file).busy);
  const firstUser = events.find(e => e.type === "message_start");
  assert.equal(firstUser.__clientMessageId, "local");
  assert.equal(firstUser.__runId, "run");
  assert.equal(firstUser.__sf, file);
  assert.equal((await send("compact")).success, false);
  client.event("extension_ui_request", { method: "confirm", title: "approve", id: "ui" });
  assert.equal(manager.getSessionPendingUi(file)[0].id, "ui");
  assert.equal(manager.getActivePendingUi().length, 1);
  assert.equal(manager.pendingUiByFile().size, 1);
  assert.equal(channel.runPhase, "waiting");
  assert.ok((await manager.sendToSession(file, { type: "extension_ui_response", id: "ui", confirmed: true })).success);
  assert.equal(manager.pendingUiByFile().size, 0);
  client.event("tool_execution_start", { toolName: "bash", toolCallId: "id", args: { command: "npm test" } });
  assert.equal(channel.runPhase, "tool");
  client.event("tool_execution_end", { toolName: "bash", toolCallId: "id", isError: true, result: { content: [] } });
  assert.equal(forwarded.find(call => call.event.type === "tool_execution_end").event.args.command, "npm test");
  client.event("message_start", { message: { role: "assistant" } });
  client.event("message_update", { assistantMessageEvent: { type: "text_delta", delta: "done" } });
  client.event("message_end", { message: { role: "assistant", usage: { input: 10 } } });
  assert.equal(usage.length, 2);
  client.event("agent_end", { messages: [] });
  client.event("agent_settled");
  assert.deepEqual(checkpoints.map(row => row[0]), ["start", "message", "finish"]);
  assert.deepEqual(checkpoints.at(-1), ["finish", "sample", file]);
  assert.ok(!isChannelBusy(channel));
  assert.equal(channel.runPhase, "idle");
  const ids = events.map(e => e.__eventSeq).filter(Boolean);
  assert.deepEqual([...new Set(ids)].sort((a,b) => a-b), ids);
});

test("switching and new sessions keep independent model and thinking choices without creating empty files", async t => {
  const { manager, root, send, selections, fresh, models, checkpoints } = harness(t);
  await manager.prepareProject(root);
  const first = await manager.connectProject(root);
  const file = first.state.sessionFile;
  assert.ok((await send("set_model", { provider: "fixture", modelId: "second" })).success);
  assert.ok((await send("set_thinking_level", { level: "high" })).success);
  assert.equal(selections.at(-1).modelId, "second");
  const { bundle: second } = await manager.newSession();
  assert.notEqual(second.state.sessionFile, file);
  assert.equal(second.state.model.id, "second");
  assert.equal(second.state.thinkingLevel, "high");
  assert.equal(fs.existsSync(file), false);
  const old = fresh(root, "old");
  old.messageCount = 4;
  old.model = models[0];
  const oldBundle = await manager.switchToSession(old.sessionFile);
  assert.equal(oldBundle.state.model.id, "first");
  assert.equal(oldBundle.state.thinkingLevel, "low");
  const restored = await manager.switchToSession(second.state.sessionFile);
  assert.equal(restored.state.model.id, "second");
  assert.equal(restored.state.thinkingLevel, "high");
  await assert.rejects(manager.switchToSession("missing"), /unknown session/);
  await assert.rejects(manager.branchPage("missing", 0), /未连接/);
  await assert.rejects(manager.branchPage(second.state.sessionFile, -1), /游标/);
  manager.invalidateAllBundles();
  assert.equal((await manager.getActiveBundle()).state.model.id, "second");
  assert.equal(manager.allChannelsIdle(), true);
  assert.ok(manager.listPiModels().some(m => m.id === "second"));
  assert.deepEqual(checkpoints, [], "changing the conversation cannot transfer its checkpoints");
});

test("remote model changes and drafts never redirect the foreground channel", async t => {
  const { manager, root, selections, fresh, events } = harness(t);
  const main = await manager.connectProject(root);
  const remote = await manager.createRemoteSession(root, { provider: "fixture", modelId: "second" });
  assert.ok(manager.channelStates().find(c => c.file === remote.file)?.remoteDraft);
  assert.equal((await manager.getSessionBundle(remote.file)).state.model.id, "second");
  await manager.changeRemoteSetting(remote.file, { type: "set_thinking_level", level: "high" });
  const channel = manager.pool.get(remote.file);
  const callsBefore = channel.client.calls.length;
  channel.bundleCache.cachedAt = 0; // 模拟超过 30s TTL：同内核换模型仍应复用内存缓存，不重读历史/统计
  const modelChanged = await manager.changeRemoteSetting(remote.file, { type: "set_model", provider: "fixture", modelId: "first" });
  assert.equal(modelChanged.data.settings.model.id, "first");
  assert.deepEqual(modelChanged.data.settings.thinkingLevels, ["off", "low", "high"]);
  const switchCalls = channel.client.calls.slice(callsBefore).map(c => c.type);
  assert.ok(!switchCalls.includes("get_messages") && !switchCalls.includes("get_session_stats"));
  await assert.rejects(manager.changeRemoteSetting(remote.file, { type: "set_thinking_level", level: "bad" }), /不支持/);
  await assert.rejects(manager.changeRemoteSetting(remote.file, { type: "set_fast_mode", enabled: true, modelId: "first" }), /Fast/);
  await assert.rejects(manager.changeRemoteSetting(remote.file, { type: "set_model", modelId: "unknown" }), /列表/);
  assert.equal((await manager.getSessionBundle(remote.file)).state.thinkingLevel, "high");
  const old = fresh(root, "from-phone");
  const [a,b] = await Promise.all([manager.sendToSession(old.sessionFile, { type: "get_state" }),
    manager.sendToSession(old.sessionFile, { type: "get_state" })]);
  assert.equal(a.data.sessionFile, old.sessionFile);
  assert.deepEqual(a.data, b.data);
  assert.equal(manager.activeChannel().sessionFile, main.state.sessionFile);
  assert.deepEqual(selections, []);
  await manager.changeRemoteSetting(main.state.sessionFile, { type: "set_thinking_level", level: "high" });
  assert.ok(events.some(e => e.type === "__remote_settings__" && e.thinkingLevel === "high"));
  manager.restartForProxy();
  assert.equal(manager.activeChannel(), null);
});

test("自动档位只影响当前会话，手动档位仍用于下一会话", async t => {
  const saved = [];
  const { manager, root, send } = harness(t, { rememberLastSelectedThinkingLevel: level => saved.push(level) });
  const { state } = await manager.connectProject(root);
  await send("set_thinking_level", { level: "high" });
  await send("set_thinking_level", { level: "low", __automatic: true, __sessionFile: state.sessionFile });
  assert.deepEqual(saved, ["high"]);
  assert.equal(manager.activeChannel().client.state.thinkingLevel, "low");
  assert.equal((await manager.newSession()).bundle.state.thinkingLevel, "high");
});

test("abort freezes output, while failed and locally handled prompts release reservations", async t => {
  const { manager, root, send, checkpoints, events } = harness(t);
  assert.equal((await send("prompt", { message: "before" })).success, false);
  await manager.connectProject(root);
  const channel = manager.activeChannel(), client = channel.client;
  for (const message of ["fail", "throw", "/info"]) {
    const result = await send("prompt", { message, __clientMessageId: "retry" });
    assert.equal(result.success, message === "/info");
    assert.ok(!channel.promptPending);
    assert.equal(checkpoints.at(-1)[0], "cancel");
  }
  assert.ok((await send("prompt", { message: "one", __runId: "run1" })).success);
  assert.equal((await send("set_model", { provider: "fixture", modelId: "second" })).success, false);
  assert.ok((await send("steer", { message: "more" })).success);
  assert.ok((await send("abort", { __runId: "run1" })).success);
  client.event("message_update", { late: true });
  client.event("agent_end", { messages: [] });
  client.event("agent_settled");
  assert.ok(!events.some(event => event.late));
  assert.ok(!channel.abortSettling);
  assert.ok((await send("prompt", { message: "next" })).success);
  client.event("agent_settled");
  client.event("compaction_start");
  client.event("compaction_end");
  assert.equal(channel.runPhase, "idle");
  manager.setMaintenanceActive(true);
  assert.equal((await send("prompt", { message: "denied" })).success, false);
  manager.setMaintenanceActive(false);
  await assert.rejects(manager.connectProject(root, "other"), /会话已切换/);
});

test("phone prepares one isolated empty channel and uses its actual model on the first turn", async t => {
  const { manager, root, states, selections } = harness(t, {
    getLastSelectedModel: () => ({ provider: "fixture", modelId: "second" }),
    getLastSelectedThinkingLevel: () => "high",
  });
  const desktop = await manager.connectProject(root);
  const initial = manager.composerDefaults();
  assert.equal(initial.model.id, "second");
  assert.equal(initial.effort, "high");
  assert.equal(states.size, 1, "reading the menu must not launch a new kernel");
  const prepare = () => manager.prepareRemoteSession("phone", root);
  const [first, second] = await Promise.all([prepare(), prepare()]);
  assert.equal(first.file, second.file);
  assert.equal((await prepare()).file, first.file);
  assert.equal(states.size, 2);
  assert.equal(first.bundle.state.model.id, "second");
  assert.equal(first.bundle.state.thinkingLevel, "high");
  assert.equal(manager.channelStates().find(c => c.file === first.file).prepared, true);
  assert.ok((await manager.sendToSession(first.file, { type: "prompt", message: "first tap" })).success);
  assert.equal(states.size, 2);
  assert.equal(manager.channelStates().find(c => c.file === first.file).prepared, false);
  assert.notEqual((await prepare()).file, first.file);
  assert.equal(manager.activeChannel().sessionFile, desktop.state.sessionFile);
  assert.deepEqual(selections, []);
});

test("switching workspaces releases only untouched starts from the same phone", async t => {
  const { manager, root } = harness(t);
  const a = await manager.prepareRemoteSession("a", root);
  const b = await manager.prepareRemoteSession("b", root);
  assert.notEqual(a.file, b.file);
  const next = await manager.prepareRemoteSession("a", path.join(root, "next"));
  assert.equal(manager.pool.has(a.file), false);
  assert.ok(manager.pool.has(b.file));
  assert.equal(next.bundle.cwd, path.join(root, "next"));
  await manager.changeRemoteSetting(next.file, { type: "set_thinking_level", level: "high" });
  assert.notEqual((await manager.prepareRemoteSession("a", next.cwd)).file, next.file);
  assert.ok(manager.pool.has(next.file));
});

test("background mobile preparation cannot evict a channel to make room", async t => {
  const { manager, root } = harness(t, { maxChannels: 2 });
  const active = await manager.connectProject(root);
  const idle = await manager.createRemoteSession(root);
  await assert.rejects(manager.prepareRemoteSession("a", root), /已满/);
  assert.ok(manager.pool.has(idle.file));
  const retry = await manager.prepareRemoteSession("a", root, true);
  assert.ok(manager.pool.has(retry.file));
  assert.equal(manager.activeChannel().sessionFile, active.state.sessionFile);
});

test("unexpected exit forwards __rpc_exit__, desktop settings emit session_meta_update, remote bundle skips commands/stats, and headless mounts reuse remoteOnly channels", async t => {
  const { manager, root, fresh, forwarded, send } = harness(t);
  await manager.connectProject(root);
  const active = manager.activeChannel();

  // Desktop setting changes emit session_meta_update to remote listeners.
  await send("set_model", { provider: "fixture", modelId: "second", __sessionFile: active.sessionFile });
  await send("set_thinking_level", { level: "high", __sessionFile: active.sessionFile });
  await send("set_session_name", { name: "Renamed Tab", __sessionFile: active.sessionFile });
  assert.ok(forwarded.some((p) => p.event.type === "session_meta_update" && p.event.model?.id === "second"));
  assert.ok(forwarded.some((p) => p.event.type === "session_meta_update" && p.event.thinkingLevel === "high"));
  assert.ok(forwarded.some((p) => p.event.type === "session_meta_update" && p.event.title === "Renamed Tab"));

  // channelBundle({ remote: true }) skips get_commands and get_session_stats.
  const remote = await manager.createRemoteSession(root);
  const remoteCh = manager.pool.get(remote.file);
  const beforeCalls = remoteCh.client.calls.length;
  const slim = await manager.channelBundle(remoteCh, { remote: true });
  const slimCalls = remoteCh.client.calls.slice(beforeCalls).map((c) => c.type);
  assert.equal(slim.state.sessionFile, remote.file);
  assert.ok(!slimCalls.includes("get_commands"));
  assert.ok(!slimCalls.includes("get_session_stats"));

  // mountSessionHeadless coalesces concurrent mounts and reuses idle remoteOnly non-preparedFor channels.
  const old = fresh(root, "headless-reuse");
  const poolSizeBefore = manager.pool.size;
  const [m1, m2] = await Promise.all([
    manager.mountSessionHeadless(old.sessionFile, { remote: true }),
    manager.mountSessionHeadless(old.sessionFile, { remote: true }),
  ]);
  assert.equal(m1.state.sessionFile, old.sessionFile);
  assert.equal(m2.state.sessionFile, old.sessionFile);
  assert.equal(manager.pool.size, poolSizeBefore, "reused existing idle remoteOnly channel without spawning a new process");

  // Unexpected exit forwards __rpc_exit__ to onChannelEvent so remote clients clear running state.
  const mounted = manager.pool.get(old.sessionFile);
  mounted.client.emit("exit", { code: 1, signal: "SIGKILL", intentional: false });
  assert.ok(forwarded.some((p) => p.sessionFile === old.sessionFile && p.event.type === "__rpc_exit__"));
});

test("workspaceCheckpoints.beginTurn runs concurrently with prompt and is skipped in planMode", async t => {
  let releaseBegin;
  const beginStarted = [];
  const planFiles = new Set();
  const { manager, root, send } = harness(t, {
    planModeStore: { isOn: (file) => planFiles.has(file) },
    workspaceCheckpoints: {
      beginTurn: (data) => {
        beginStarted.push(data);
        return new Promise((resolve) => { releaseBegin = () => resolve(data); });
      },
      noteUserMessage: () => {},
      cancelTurn: async () => {},
      finishTurn: async () => {},
    },
  });
  const { state } = await manager.connectProject(root);
  const channel = manager.activeChannel();

  // Slow beginTurn MUST NOT block prompt sendCommand from returning immediately.
  const res = await send("prompt", { message: "fast ttft", __sessionFile: state.sessionFile });
  assert.equal(res.success, true);
  assert.equal(beginStarted.length, 1);
  releaseBegin();
  await channel.waitWorkspaceCheckpoint();
  channel.client.event("agent_settled");

  // In planMode, beginTurn is skipped completely.
  planFiles.add(state.sessionFile);
  const planRes = await send("prompt", { message: "plan only", __sessionFile: state.sessionFile });
  assert.equal(planRes.success, true);
  assert.equal(beginStarted.length, 1, "planMode must skip workspaceCheckpoints.beginTurn");
  channel.client.event("agent_settled");
});

test("channel-runtime updates toolArgsByCallId on tool_execution_update and merges late args onto tool_execution_end", async t => {
  const { manager, root, forwarded } = harness(t);
  await manager.connectProject(root);
  const active = manager.activeChannel();

  active.client.event("agent_start");
  active.client.event("tool_execution_start", { toolCallId: "tc-1", toolName: "bash", args: {} });
  active.client.event("tool_execution_update", { toolCallId: "tc-1", toolName: "bash", args: { command: "git status" } });
  active.client.event("tool_execution_end", { toolCallId: "tc-1", toolName: "bash", result: { content: [{ type: "text", text: "clean" }] }, isError: false });

  // Also verify direct late args arriving only on tool_execution_end override empty start args.
  active.client.event("tool_execution_start", { toolCallId: "tc-2", toolName: "bash", args: {} });
  active.client.event("tool_execution_end", { toolCallId: "tc-2", toolName: "bash", args: { command: "npm test" }, result: { content: [{ type: "text", text: "ok" }] }, isError: false });
  active.client.event("agent_settled");

  const end1 = forwarded.find((p) => p.event.type === "tool_execution_end" && p.event.toolCallId === "tc-1");
  const end2 = forwarded.find((p) => p.event.type === "tool_execution_end" && p.event.toolCallId === "tc-2");
  assert.equal(end1?.event?.args?.command, "git status");
  assert.equal(end2?.event?.args?.command, "npm test");
});

test("reapPool keeps watched empty remote drafts alive past idle TTL even after preparedFor is cleared", async t => {
  let clock = 10_000;
  let watched = true;
  const { manager, root } = harness(t, {
    now: () => clock,
    idleChannelTtlMs: 5000,
    isRemoteWatched: (file) => watched && file === draftFile,
  });
  await manager.connectProject(root);
  const prepared = await manager.prepareRemoteSession("phone-1", root);
  const draftFile = prepared.file;
  // Changing thinking level clears preparedFor, leaving a watched remoteOnly freshEmpty draft.
  await manager.changeRemoteSetting(draftFile, { type: "set_thinking_level", level: "high" });
  assert.equal(manager.pool.get(draftFile).preparedFor, null);

  clock += 10_000;
  manager.reapPool();
  assert.equal(manager.pool.has(draftFile), true, "watched empty remote draft must not expire while phone watches it");

  watched = false;
  manager.reapPool();
  assert.equal(manager.pool.has(draftFile), false, "unwatched expired empty remote draft should still be reaped");
});
