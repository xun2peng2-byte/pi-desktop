"use strict";

const assert = require("node:assert/strict");
const { EventEmitter, once } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { PassThrough } = require("node:stream");
const test = require("node:test");
const {
  AntigravityAcpAdapter, AcpBrainTranscriptReader, parseAcpConfigState, normalizeAcpToolCall,
  extractAcpToolResult, extractAcpLocations, synthesizeUnifiedDiff, mapAcpUsage, subtractAcpUsage, sumPendingStepUsages,
  resolveAntigravityBrainTranscriptPath, resolveAntigravitySwarmMembersPath, readAcpSessionHeader, classifyAcpToolMeta,
  formatPermissionPrompt,
} = require("../src/main/antigravity-acp-client");

// Minimal ACP stdio fixture. It serves the protocol that a native CLI speaks,
// including server-initiated RPCs and fragmented UTF-8 response notifications.
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-acp-fixture-"));
  const proc = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
  const calls = [], events = [];
  let seq = 0, options, prompt;
  const send = obj => {
    const bytes = Buffer.from(JSON.stringify({ jsonrpc: "2.0", ...obj }) + "\r\n");
    const cut = bytes.indexOf(Buffer.from("中")) + 1;
    if (cut) proc.stdout.write(bytes.subarray(0, cut));
    proc.stdout.write(bytes.subarray(cut));
  };
  const resets = () => ["model", "thought_level", "mode"].map((id, i) => ({ id, category: id,
    currentValue: ["gemini-4-neon", "high", "default"][i], options: [
      ["gemini-4-neon", "gemini-4-carbon"], ["low", "medium", "high"], ["default", "plan", "accept-edits", "auto"],
    ][i].map(value => ({ value, name: value })) }));
  proc.kill = () => { proc.emit("exit", 0, null); proc.emit("close"); };
  proc.stdin.setEncoding("utf8").on("data", line => {
    const request = JSON.parse(line);
    calls.push(request);
    const { method, id, params } = request;
    if (method === "initialize") send({ id, result: { agentInfo: { version: "fixture" }, agentCapabilities: { mcpCapabilities: { http: true } } } });
    if (method === "session/new" || method === "session/load") {
      options = resets();
      send({ id, result: { sessionId: params.sessionId || "local-" + (++seq), configOptions: options } });
    }
    if (method === "session/set_config_option") {
      const key = options.find(o => o.id === params.configId);
      if (!key || !key.options.some(o => o.value === params.value)) send({ id, error: { code: -32602, message: "invalid option" } });
      else { key.currentValue = params.value; send({ id, result: { configOptions: options } }); }
    }
    if (method === "session/close") send({ id, result: {} });
    if (method === "session/prompt") prompt = id;
    if (method === "session/cancel") send({ id: prompt, result: { stopReason: "cancelled" } });
  });
  const client = new AntigravityAcpAdapter({ sessionsRoot: root, antigravityDataDir: root,
    transcriptPollMs: 0, binaryPath: process.execPath, spawnFn: () => proc,
    getSessionConfig: () => ({ mcpServers: [{ type: "http", name: "fixture", url: "http://127.0.0.1:1/mcp" }], systemPromptAppend: "fixture" }) });
  client.on("event", e => events.push(e));
  t.after(() => { client.stop(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 }); });
  const command = async (type, args) => {
    const r = await client.sendCommand({ type, ...args });
    assert.equal(r.success, true, r.error);
    return r.data;
  };
  const update = (sessionUpdate, data = {}) => send({ method: "session/update", params: { sessionId: client.sessionId, update: { sessionUpdate, ...data } } });
  const chunk = text => update("agent_message_chunk", { content: { type: "text", text } });
  const finish = async (result, error) => {
    const done = new Promise(resolve => {
      const listener = event => {
        if (event.type === "agent_settled") { client.off("event", listener); resolve(event); }
      };
      client.on("event", listener);
    });
    send({ id: prompt, result: result || { stopReason: "end_turn", usage: { inputTokens: 30, outputTokens: 12 } }, error });
    return done;
  };
  client.start({ cwd: root });
  return { root, client, proc, command, calls, events, send, update, chunk, finish };
}

test("ACP handles split Unicode, mode approval, dynamic tools and restores session settings", async t => {
  const { client, proc, command, events, calls, send, update, chunk, finish } = fixture(t);
  const first = await command("get_state");
  assert.equal(first.backend, "antigravity-acp");
  assert.equal(first.messageCount, 0);
  assert.equal(first.model.fastTier, undefined);
  assert.equal(first.fastMode, undefined);
  assert.equal(calls[1].params.mcpServers[0].name, "fixture");
  assert.equal(calls[1].params._meta.antigravity.systemPrompt.append, "fixture");
  assert.equal((await command("get_available_models")).models.length, 2);
  assert.deepEqual((await command("get_available_thinking_levels")).levels, ["low", "medium", "high"]);
  update("available_commands_update", { availableCommands: [{ name: "diff" }, null] });
  assert.equal((await command("get_commands")).commands[0].name, "diff");
  await command("set_session_name", { name: "中文项目" });
  await command("set_model", { modelId: "gemini-4-carbon" });
  await command("set_thinking_level", { level: "medium" });
  assert.equal((await client.sendCommand({ type: "set_fast_mode", modelId: "gemini-4-carbon", enabled: true })).success, false);
  assert.ok(!fs.existsSync(first.sessionFile));
  assert.equal((await command("set_acp_mode", { mode: "plan" })).mode, "plan");
  assert.equal((await command("set_acp_mode", { mode: "inherit" })).effectiveMode, "default");
  assert.equal((await client.sendCommand({ type: "set_acp_mode", mode: "unsafe" })).success, false);
  assert.equal((await client.sendCommand({ type: "prompt", message: "" })).success, false);
  await command("prompt", { message: "生成文档", images: [{ data: "YWJj", mimeType: "image/png" }] });
  assert.equal((await client.sendCommand({ type: "prompt", message: "double" })).success, false);
  assert.equal(calls.at(-1).params.prompt[1].type, "image");
  proc.stdout.write("malformed fixture\n");
  proc.stderr.write("fixture diagnostic");
  update("session_info_update", { title: "订单项目" });
  update("current_mode_update", { currentModeId: "default" });
  update("agent_thought_chunk", { content: { type: "text", text: "Thinking" } });
  chunk("中文");
  chunk("结果");
  update("usage_update", { used: 45, size: 3000 });
  const stats = await command("get_session_stats");
  assert.equal(stats.contextUsage.tokens, 45);
  const ask = { id: 701, method: "session/request_permission", params: {
    toolCall: { title: "Test command", rawInput: { CommandLine: "echo test" } },
    options: [{ optionId: "ok", name: "Allow once" }, { optionId: "no", name: "Deny" }],
  } };
  send(ask);
  const question = events.find(e => e.type === "extension_ui_request");
  await command("extension_ui_response", { id: question.id, value: "Allow once" });
  assert.equal(calls.at(-1).result.outcome.optionId, "ok");
  send({ id: 702, method: "unknown", params: {} });
  assert.equal(calls.at(-1).error.code, -32601);
  const name = "mcp__pi-desktop-session__artifact";
  update("tool_call", { toolCallId: "tool1", name, args: { action: "create" } });
  update("tool_call_update", { toolCallId: "tool1", status: "in_progress", args: { type: "html" }, content: [{ type: "text", text: "working" }] });
  const details = { id: "abc", action: "create", version: 1, type: "html", title: "demo" };
  update("tool_call_update", { toolCallId: "tool1", status: "completed", content: [{ type: "content", content: { type: "text", text: JSON.stringify({ details }) } }] });
  update("tool_call_update", { toolCallId: "tool2", name: "read_file", status: "failed", rawOutput: { text: "missing file" } });
  assert.deepEqual(events.find(e => e.type === "tool_execution_end").result.details, details);
  chunk("已完成");
  await finish();
  assert.equal(events.at(-1).type, "agent_settled");
  assert.equal((await command("get_messages")).messages[0].role, "user");
  assert.equal((await command("get_session_stats")).tokens.total, 42);
  const count = (await command("get_session_stats")).totalMessages;
  assert.equal((await command("sync_acp_orchestration")).preservedHistory, true);
  assert.equal((await command("get_session_stats")).totalMessages, count);
  await command("new_session");
  assert.equal((await command("get_state")).fastMode, undefined);
  await command("switch_session", { sessionPath: first.sessionFile });
  const state = await command("get_state");
  assert.equal(state.sessionName, "订单项目");
  assert.equal(state.model.id, "gemini-4-carbon");
  assert.equal(state.thinkingLevel, "medium");
  assert.equal(state.model.fastTier, undefined);
  assert.equal((await client.sendCommand({ type: "set_fast_mode", modelId: state.model.id, enabled: false })).success, false);
  assert.equal((await client.sendCommand({ type: "fork" })).success, false);
  assert.equal((await client.sendCommand({ type: "unknown" })).success, false);
  await client.transcript.flush();
});

test("ACP usage and step replay avoid duplicate costs after tool and failed turns", async t => {
  const { root, client, command, chunk, update, events, finish } = fixture(t);
  const state = await command("get_state");
  const file = resolveAntigravityBrainTranscriptPath({ sessionId: state.sessionId, antigravityDataDir: root });
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const event = (step, status = "DONE") => ({ type: "PLANNER_RESPONSE", status, step_index: step,
    created_at: new Date().toISOString(), input_tokens: 7, output_tokens: 3, model: "gemini-4-neon-high" });
  const append = (...entries) => fs.appendFileSync(file, entries.map(e => JSON.stringify(e)).join("\n") + "\n");
  await command("prompt", { message: "request" });
  chunk("one");
  append({ type: "USER_INPUT" }, event(1), event(1));
  assert.equal(await client._syncBrainTranscriptStepsAsync(), 1);
  assert.equal((await command("get_session_stats")).tokens.total, 10);
  update("tool_call", { name: "read_file", toolCallId: "read1", rawInput: { Path: "fixture" } });
  update("tool_call_update", { toolCallId: "read1", status: "completed", rawOutput: "file" });
  append(event(2, "ERROR"));
  await client._syncBrainTranscriptStepsAsync();
  chunk("last");
  append(event(3));
  await finish({ stopReason: "end_turn", usage: { inputTokens: 21, outputTokens: 9 } });
  assert.equal((await command("get_session_stats")).tokens.total, 30);
  await command("compact");
  chunk("pending");
  append(event(4, "CANCELED"));
  await finish(null, { message: "quota exceeded" });
  assert.match(events.at(-1).error, /quota/);
  await command("prompt", { message: "retry" });
  await finish({ stopReason: "end_turn", usage: { inputTokens: 2 } });
  assert.equal((await command("get_session_stats")).tokens.total, 42);
  const reader = new AcpBrainTranscriptReader({ filePath: file });
  assert.equal(reader.readNewEvents().filter(e => e.kind === "planner_response").length, 4);
  assert.deepEqual(await reader.readNewEventsAsync(), []);
});

test("ACP partial transcripts, errors and interruptions do not keep a stale busy session", async t => {
  const { client, events, command, calls, send, chunk } = fixture(t);
  await command("get_state");
  await command("prompt", { message: "cancel" });
  send({ id: 55, method: "session/request_permission", params: { options: [{ name: "Allow" }] } });
  chunk("unfinished");
  const wait = new Promise(resolve => client.on("event", e => { if (e.type === "agent_settled") resolve(); }));
  await command("abort");
  await wait;
  assert.ok(calls.some(m => m.id === 55 && m.result?.outcome.outcome === "cancelled"));
  assert.ok(events.some(e => e.type === "agent_end"));
  assert.equal((await command("get_state")).isStreaming, false);
  await assert.rejects(client._rpcRequest("fixture/timeout", {}, 25), /timeout/);
  const exited = once(client, "exit");
  client.stop();
  await exited;
  assert.equal(client.pending.size, 0);
});

test("ACP mappings retain path hints, tool details, fallback catalogs and metered usage", () => {
  assert.equal(resolveAntigravityBrainTranscriptPath({ sessionId: "../unsafe" }), null);
  const state = parseAcpConfigState({ models: { currentModelId: "one", availableModels: [{ modelId: "one" }] },
    modes: { currentModeId: "plan", availableModes: [{ id: "plan" }] } });
  assert.equal(state.currentMode, "plan");
  assert.equal(state.currentModel.id, "one");
  const edit = normalizeAcpToolCall({ name: "edit_file", rawInput: { Edits: [{ Target: "before", Replacement: "after" }] }, locations: [{ path: "file" }] });
  assert.equal(edit.args.edits[0].newText, "after");
  assert.equal(normalizeAcpToolCall({ name: "write_file", rawInput: { Content: "content" } }).args.content, "content");
  assert.equal(normalizeAcpToolCall({ name: "run_command", rawInput: { CommandLine: "demo" } }).args.command, "demo");
  assert.equal(normalizeAcpToolCall({ name: "read_file", args: { StartLine: 4, EndLine: 8 } }).args.limit, 5);
  assert.equal(normalizeAcpToolCall({ name: "pi_worker_start" }).toolName, "pi_worker_start");
  assert.equal(extractAcpToolResult({ content: [{ type: "diff", path: "a", patch: "x" }] }).result.details.patch, "x");
  const usage = mapAcpUsage({ inputTokens: 5, outputTokens: 7, cachedReadTokens: 3, thoughtTokens: 2 });
  assert.equal(usage.totalTokens, 15);
  assert.equal(sumPendingStepUsages([{ usage }, { usage }]).totalTokens, 30);
  assert.equal(subtractAcpUsage(usage, { input: 3, output: 4, cacheRead: 2 }).totalTokens, 6);
});

test("AntigravityAcpHost multiplexes sessions, supports lazy open/prepareServer, and recovers from crashes", async t => {
  const { AntigravityAcpHost, AntigravityAcpServer } = require("../src/main/antigravity-acp-host");
  const { readAcpSessionHeader, classifyAcpToolMeta } = require("../src/main/antigravity-acp-client");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-acp-host-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 }));

  let spawns = 0;
  let seq = 0;
  let activeProc = null;
  const promptsBySession = new Map();
  const rpcCalls = [];

  const createMockProc = () => {
    spawns += 1;
    const proc = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    });
    const send = (obj) => proc.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...obj })}\n`);
    const opts = () => ["model", "thought_level", "mode"].map((id, i) => ({
      id, category: id,
      currentValue: ["gemini-4-neon", "high", "default"][i],
      options: [
        ["gemini-4-neon", "gemini-4-carbon"], ["low", "medium", "high"], ["default", "plan", "accept-edits", "auto"],
      ][i].map((value) => ({ value, name: value })),
    }));
    const sessionOpts = new Map();
    proc.kill = () => { proc.emit("exit", 0, null); proc.emit("close"); };
    proc.stdin.setEncoding("utf8").on("data", (chunk) => {
      for (const line of chunk.split(/\r?\n/).filter(Boolean)) {
        const req = JSON.parse(line);
        rpcCalls.push(req);
        if (req.method === "initialize") {
          send({ id: req.id, result: { agentInfo: { version: "1.6.7" }, agentCapabilities: { promptCapabilities: { image: true } } } });
        } else if (req.method === "session/new" || req.method === "session/load") {
          const sid = req.params.sessionId || `host-sess-${++seq}`;
          const o = opts();
          sessionOpts.set(sid, o);
          send({ id: req.id, result: { sessionId: sid, configOptions: o } });
        } else if (req.method === "session/set_config_option") {
          const o = sessionOpts.get(req.params.sessionId) || opts();
          const target = o.find((x) => x.id === req.params.configId);
          if (target) target.currentValue = req.params.value;
          send({ id: req.id, result: { configOptions: o } });
        } else if (req.method === "session/close") {
          send({ id: req.id, result: {} });
        } else if (req.method === "session/prompt") {
          promptsBySession.set(req.params.sessionId, { id: req.id, send });
        }
      }
    });
    activeProc = proc;
    return proc;
  };

  const host = new AntigravityAcpHost(() => new AntigravityAcpServer({
    binaryPath: process.execPath, cwd: root, spawnFn: createMockProc, useBudget: false,
  }));
  t.after(() => host.dispose());

  const cachedSnap = {
    connected: true, version: "1.6.7",
    models: [
      { provider: "antigravity-acp", id: "gemini-4-neon", name: "Neon", reasoning: true, levels: ["low", "medium", "high"] },
      { provider: "antigravity-acp", id: "gemini-4-carbon", name: "Carbon", reasoning: true, levels: ["low", "medium", "high"] },
    ],
    modes: [{ id: "default", name: "Default" }, { id: "plan", name: "Plan" }],
    thinkingLevels: ["low", "medium", "high"],
  };
  const fakeService = { cachedSnapshot: () => cachedSnap, cachedModels: () => cachedSnap.models };

  const a = new AntigravityAcpAdapter({ sessionsRoot: root, antigravityDataDir: root, transcriptPollMs: 0, acpHost: host, antigravityAcp: fakeService });
  const b = new AntigravityAcpAdapter({ sessionsRoot: root, antigravityDataDir: root, transcriptPollMs: 0, acpHost: host, antigravityAcp: fakeService });
  const eventsA = [], eventsB = [];
  a.on("event", (e) => eventsA.push(e));
  b.on("event", (e) => eventsB.push(e));
  t.after(() => { a.stop(); b.stop(); });

  a.start({ cwd: root, initialModelId: "gemini-4-carbon", initialThinkingLevel: "medium" });
  b.start({ cwd: root, initialModelId: "gemini-4-neon" });

  // Lazy open resolves immediately from cache with ZERO process spawns and stable sessionFile.
  const stateA = (await a.sendCommand({ type: "get_state" })).data;
  const stateB = (await b.sendCommand({ type: "get_state" })).data;
  assert.equal(spawns, 0);
  assert.equal(stateA.model.id, "gemini-4-carbon");
  assert.equal(stateB.model.id, "gemini-4-neon");
  assert.equal(stateA.thinkingLevel, "medium");
  assert.deepEqual(a.acpState.models[0].levels, ["low", "medium", "high"]);
  assert.equal(a.acpState.acpMode, "default");

  // prepareServer warms the single shared host once across both adapters.
  await Promise.all([a.prepareServer(), b.prepareServer()]);
  assert.equal(spawns, 1);

  // Prompting attaches sessions on the SAME host, propagates clientMsgId, and isolates streaming updates by sessionId.
  const resA = await a.prompt("hello A", { clientMsgId: "cid-a-1" });
  const resB = await b.prompt("hello B", { clientMsgId: "cid-b-1" });
  assert.equal(resA.success, true);
  assert.equal(resB.success, true);
  assert.equal(spawns, 1);
  assert.equal(a.sessionFile, stateA.sessionFile, "sessionFile stays stable after lazy session/new");
  assert.equal(eventsA.find((e) => e.type === "message_start" && e.message.role === "user").clientMsgId, "cid-a-1");
  assert.equal(eventsA.find((e) => e.type === "message_end" && e.message.role === "user").message.clientMsgId, "cid-a-1");

  const pA = promptsBySession.get(a.sessionId);
  const pB = promptsBySession.get(b.sessionId);
  pA.send({ method: "session/update", params: { sessionId: a.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "only-A" } } } });
  pB.send({ method: "session/update", params: { sessionId: b.sessionId, update: { sessionUpdate: "tool_call", toolCallId: "t1", name: "grep_search", rawInput: { Query: "needle", SearchPath: path.join(root, "src") } } } });
  pA.send({ method: "session/update", params: { sessionId: a.sessionId, update: { sessionUpdate: "session_info_update", title: "Renamed A" } } });
  await new Promise((r) => setImmediate(r));

  assert.ok(eventsA.some((e) => e.assistantMessageEvent?.delta === "only-A"));
  assert.ok(!eventsB.some((e) => e.assistantMessageEvent?.delta === "only-A"));
  assert.ok(eventsA.some((e) => e.type === "session_meta_update" && e.title === "Renamed A"));
  const toolStartB = eventsB.find((e) => e.type === "tool_execution_start");
  assert.equal(toolStartB.toolName, "grep");
  assert.equal(toolStartB.kind, "search");
  assert.ok(toolStartB.title);
  assert.equal(classifyAcpToolMeta("read_url", { url: "https://example.com/docs" }, {}, root).kind, "fetch");

  const doneA = once(a, "event").then(() => {});
  pA.send({ id: pA.id, result: { stopReason: "end_turn" } });
  pB.send({ id: pB.id, result: { stopReason: "end_turn" } });
  await doneA;
  await new Promise((r) => setTimeout(r, 20));
  await a.transcript.flush();

  // Verify readAcpSessionHeader skips huge base64 lines without crashing and preserves metadata.
  fs.appendFileSync(a.sessionFile, JSON.stringify({
    type: "message",
    message: { role: "user", content: [{ type: "image", data: "A".repeat(8192), mimeType: "image/png" }] },
    id: "big-img-1",
    parentId: null,
    timestamp: new Date().toISOString(),
  }) + "\n");
  const parsedHeader = await readAcpSessionHeader(a.sessionFile);
  assert.equal(parsedHeader.lastEntryId, "big-img-1");
  assert.equal(parsedHeader.sessionName, "Renamed A");
  assert.equal(parsedHeader.lastModelId, "gemini-4-carbon");
  assert.ok(parsedHeader.userMessages >= 2);

  // Unexpected host crash notifies active adapters and next acquisition recovers cleanly.
  const exitSeen = once(a, "exit");
  activeProc.emit("exit", 1, "SIGKILL");
  const [exitInfo] = await exitSeen;
  assert.equal(exitInfo.intentional, false);
  assert.equal(host.isRunning(), false);

  const c = new AntigravityAcpAdapter({ sessionsRoot: root, antigravityDataDir: root, transcriptPollMs: 0, acpHost: host, antigravityAcp: fakeService });
  t.after(() => c.stop());
  c.start({ cwd: root });
  await c.prepareServer();
  assert.equal(spawns, 2);
  assert.equal(host.isRunning(), true);
});

test("ACP abort watchdog guarantees settle when session/cancel hangs and _resumeSteer runs desktop context", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-acp-watchdog-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 }));
  const proc = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
  const send = (obj) => proc.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...obj })}\n`);
  const contextCalls = [];
  let promptIds = [];
  let cancelCount = 0;
  proc.kill = () => { proc.emit("exit", 0, null); proc.emit("close"); };
  proc.stdin.setEncoding("utf8").on("data", (chunk) => {
    for (const line of chunk.split(/\r?\n/).filter(Boolean)) {
      const req = JSON.parse(line);
      if (req.method === "initialize") send({ id: req.id, result: { agentInfo: { version: "1.6.7" }, agentCapabilities: {} } });
      else if (req.method === "session/new") send({ id: req.id, result: { sessionId: "watch-1", configOptions: [] } });
      else if (req.method === "session/prompt") promptIds.push(req.id);
      else if (req.method === "session/cancel") {
        cancelCount += 1;
        // First cancel (steer) responds normally; second cancel (abort) hangs forever to test watchdog!
        if (cancelCount === 1) send({ id: promptIds.at(-1), result: { stopReason: "cancelled" } });
      }
    }
  });
  const desktop = {
    attach: async () => ({ type: "http", name: "pi-desktop-session", url: "http://127.0.0.1:1/mcp/x", headers: [] }),
    isPlan: () => false,
    guidance: () => "",
    context: async (msg) => { contextCalls.push(msg); return `ctx:${msg}`; },
  };
  const client = new AntigravityAcpAdapter({
    sessionsRoot: root, antigravityDataDir: root, transcriptPollMs: 0,
    abortWatchdogMs: 40, binaryPath: process.execPath, spawnFn: () => proc, desktop,
  });
  const events = [];
  client.on("event", (e) => events.push(e));
  t.after(() => client.stop());
  client.start({ cwd: root });

  await client.prompt("initial");
  await client.steer("follow up", { clientMsgId: "steer-1" });
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(contextCalls, ["initial", "follow up"], "_resumeSteer must invoke desktop.context");

  const settledPromise = new Promise((resolve) => {
    const onEv = (e) => { if (e.type === "agent_settled") { client.off("event", onEv); resolve(e); } };
    client.on("event", onEv);
  });
  await client.abort();
  const settled = await settledPromise;
  assert.equal(settled.aborted, true);
  assert.equal(client.streaming, false);
  // Follow-up prompt works immediately after watchdog recovery.
  const next = await client.prompt("after watchdog");
  assert.equal(next.success, true);
});

test("host.dispose() settles active adapters, _resumeSteer failure emits settle, tool_execution_end keeps late args, and concurrent set_* waits for background session/load", async t => {
  const { AntigravityAcpHost, AntigravityAcpServer } = require("../src/main/antigravity-acp-host");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-acp-reg19-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 }));

  // 1. host.dispose() notifies active adapters (no zombie channel).
  let releaseLoad = null;
  const configCalls = [];
  const createMockProc = () => {
    const proc = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
    const send = (obj) => proc.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...obj })}\n`);
    proc.kill = () => { proc.emit("exit", 0, null); proc.emit("close"); };
    let sidSeq = 0;
    const makeOpts = () => [
      { id: "model", category: "model", currentValue: "m-one", options: [{ value: "m-one", name: "M One" }, { value: "m-two", name: "M Two" }] },
      { id: "thought_level", category: "thought_level", currentValue: "low", options: [{ value: "low", name: "Low" }, { value: "high", name: "High" }] },
      { id: "mode", category: "mode", currentValue: "default", options: [{ value: "default", name: "Default" }, { value: "auto", name: "Auto" }] },
    ];
    const sessionOpts = new Map();
    proc.stdin.setEncoding("utf8").on("data", (chunk) => {
      for (const line of chunk.split(/\r?\n/).filter(Boolean)) {
        const req = JSON.parse(line);
        if (req.method === "initialize") {
          send({ id: req.id, result: { agentInfo: { version: "1.6.7" }, agentCapabilities: { loadSession: true } } });
        } else if (req.method === "session/new") {
          sidSeq += 1;
          const sid = `reg-sid-${sidSeq}`;
          const o = makeOpts();
          sessionOpts.set(sid, o);
          send({ id: req.id, result: { sessionId: sid, configOptions: o } });
        } else if (req.method === "session/load") {
          const sid = req.params.sessionId;
          const o = makeOpts();
          sessionOpts.set(sid, o);
          releaseLoad = () => send({ id: req.id, result: { sessionId: sid, configOptions: o } });
        } else if (req.method === "session/set_config_option") {
          configCalls.push({ configId: req.params.configId, value: req.params.value });
          const o = sessionOpts.get(req.params.sessionId) || makeOpts();
          const target = o.find((item) => item.id === req.params.configId);
          if (target) target.currentValue = req.params.value;
          send({ id: req.id, result: { configOptions: o } });
        } else if (req.method === "session/close") {
          send({ id: req.id, result: {} });
        } else if (req.method === "session/prompt") {
          // Emit tool_call with empty rawInput, then late args in tool_call_update, then completed.
          send({ method: "session/update", params: { sessionId: req.params.sessionId, update: { sessionUpdate: "tool_call", toolCallId: "tc-late", name: "run_command", rawInput: {} } } });
          send({ method: "session/update", params: { sessionId: req.params.sessionId, update: { sessionUpdate: "tool_call_update", toolCallId: "tc-late", rawInput: { CommandLine: "npm test" }, status: "in_progress" } } });
          send({ method: "session/update", params: { sessionId: req.params.sessionId, update: { sessionUpdate: "tool_call_update", toolCallId: "tc-late", status: "completed", rawOutput: "ok" } } });
          send({ id: req.id, result: { stopReason: "end_turn" } });
        }
      }
    });
    return proc;
  };
  const host = new AntigravityAcpHost(() => new AntigravityAcpServer({
    binaryPath: process.execPath, cwd: root, spawnFn: createMockProc, useBudget: false,
  }));
  const fakeService = {
    cachedSnapshot: () => ({
      connected: true,
      version: "1.6.7",
      models: [
        { provider: "antigravity-acp", id: "m-one", name: "M One", reasoning: true, levels: ["low", "high"] },
        { provider: "antigravity-acp", id: "m-two", name: "M Two", reasoning: true, levels: ["low", "high"] },
      ],
      modes: [{ id: "default", name: "Default" }, { id: "auto", name: "Auto" }],
      thinkingLevels: ["low", "high"],
    }),
  };
  t.after(() => host.dispose());

  // Check late ACP tool args on tool_execution_end + host.dispose() exit notification.
  const a = new AntigravityAcpAdapter({ sessionsRoot: root, antigravityDataDir: root, transcriptPollMs: 0, acpHost: host, antigravityAcp: fakeService });
  const eventsA = [];
  a.on("event", (e) => eventsA.push(e));
  t.after(() => a.stop());
  a.start({ cwd: root, initialModelId: "m-one", initialThinkingLevel: "low" });
  const settledA = new Promise((resolve) => a.on("event", (e) => { if (e.type === "agent_settled") resolve(e); }));
  await a.prompt("run tests");
  await settledA;
  const toolEnd = eventsA.find((e) => e.type === "tool_execution_end" && e.toolCallId === "tc-late");
  assert.ok(toolEnd, "tool_execution_end emitted");
  assert.equal(toolEnd.args?.command, "npm test", "tool_execution_end must include backfilled args");

  const disposeExit = once(a, "exit");
  host.dispose();
  const [disposeInfo] = await disposeExit;
  assert.equal(disposeInfo.intentional, false);
  assert.equal(a.running, false);
  assert.equal(a.remoteSessionReady, false);

  // 2. Concurrent set_model / set_thinking_level / set_acp_mode wait for in-flight background session/load.
  await host.warm();
  const resumeFile = path.join(root, "resume-race.jsonl");
  fs.writeFileSync(resumeFile, [
    JSON.stringify({ type: "session", version: 3, id: "reg-resume-1", timestamp: new Date().toISOString(), cwd: root, acp: { backend: "antigravity-acp", sessionId: "reg-resume-1" } }),
    JSON.stringify({ type: "model_change", id: "mc1", parentId: null, timestamp: new Date().toISOString(), provider: "antigravity-acp", modelId: "m-one" }),
  ].join("\n") + "\n");
  const r = new AntigravityAcpAdapter({ sessionsRoot: root, antigravityDataDir: root, transcriptPollMs: 0, acpHost: host, antigravityAcp: fakeService });
  t.after(() => r.stop());
  r.start({ cwd: root, resumeSessionFile: resumeFile });
  await r.readyPromise;
  // Background session/load is now in flight (waiting on releaseLoad).
  await new Promise((res) => setTimeout(res, 15));
  assert.ok(releaseLoad, "background session/load started on warm host");
  const setModelP = r.sendCommand({ type: "set_model", modelId: "m-two" });
  const setThinkP = r.sendCommand({ type: "set_thinking_level", level: "high" });
  const setModeP = r.sendCommand({ type: "set_acp_mode", mode: "auto" });
  releaseLoad();
  const [resModel, resThink, resMode] = await Promise.all([setModelP, setThinkP, setModeP]);
  assert.equal(resModel.success, true);
  assert.equal(resThink.success, true);
  assert.equal(resMode.success, true);
  assert.equal(r.acpState.currentModel.id, "m-two");
  assert.equal(r.acpState.currentThinking, "high");
  assert.equal(r.acpState.currentMode, "auto");
  assert.ok(configCalls.some((c) => c.configId === "model" && c.value === "m-two"));
  assert.ok(configCalls.some((c) => c.configId === "thought_level" && c.value === "high"));
  assert.ok(configCalls.some((c) => c.configId === "mode" && c.value === "auto"));

  // 3. _resumeSteer() throwing inside .then() or .catch() still emits assistant error + agent_end + agent_settled.
  for (const mode of ["then", "catch"]) {
    const proc = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
    const send = (obj) => proc.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...obj })}\n`);
    let lastPromptId = null;
    proc.kill = () => { proc.emit("exit", 0, null); proc.emit("close"); };
    proc.stdin.setEncoding("utf8").on("data", (chunk) => {
      for (const line of chunk.split(/\r?\n/).filter(Boolean)) {
        const req = JSON.parse(line);
        if (req.method === "initialize") send({ id: req.id, result: { agentInfo: { version: "1.6.7" }, agentCapabilities: {} } });
        else if (req.method === "session/new") send({ id: req.id, result: { sessionId: `steer-err-${mode}`, configOptions: [] } });
        else if (req.method === "session/prompt") lastPromptId = req.id;
        else if (req.method === "session/cancel") {
          if (mode === "then") send({ id: lastPromptId, result: { stopReason: "cancelled" } });
          else send({ id: lastPromptId, error: { code: -32000, message: "prompt failed" } });
        }
      }
    });
    let ctxCalls = 0;
    const desktop = {
      attach: async () => ({ type: "http", name: "pi-desktop-session", url: "http://127.0.0.1:1/mcp/e", headers: [] }),
      isPlan: () => false,
      guidance: () => "",
      context: async () => {
        ctxCalls += 1;
        if (ctxCalls === 2) throw new Error(`steer-ctx-boom-${mode}`);
        return "";
      },
    };
    const c = new AntigravityAcpAdapter({
      sessionsRoot: root, antigravityDataDir: root, transcriptPollMs: 0,
      binaryPath: process.execPath, spawnFn: () => proc, desktop,
    });
    const evs = [];
    c.on("event", (e) => evs.push(e));
    t.after(() => c.stop());
    c.start({ cwd: root });
    await c.prompt("first");
    const settledP = new Promise((resolve) => {
      const onEv = (e) => { if (e.type === "agent_settled") { c.off("event", onEv); resolve(e); } };
      c.on("event", onEv);
    });
    await c.steer("will throw on resume");
    const settled = await settledP;
    assert.match(settled.error || "", new RegExp(`steer-ctx-boom-${mode}`));
    assert.equal(c.streaming, false);
    assert.ok(evs.some((e) => e.type === "agent_end"));
    assert.ok(evs.some((e) => e.type === "message_end" && e.message?.role === "assistant" && String(e.message.errorMessage || "").includes(`steer-ctx-boom-${mode}`)));
  }
});

test("ACP promptBlocks places user text before desktopContext then images, and handles swarm injection, dedupe, manual /swarm auto-enable, toggle-off directive, and .jsonl persistence", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-acp-swarm-live-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 }));
  const proc = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
  const send = (obj) => proc.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...obj })}\n`);
  const promptRequests = [];
  let seq = 0;
  let lastPromptId = null;
  proc.kill = () => { proc.emit("exit", 0, null); proc.emit("close"); };
  proc.stdin.setEncoding("utf8").on("data", (chunk) => {
    for (const line of chunk.split(/\r?\n/).filter(Boolean)) {
      const req = JSON.parse(line);
      if (req.method === "initialize") {
        send({ id: req.id, result: { agentInfo: { version: "1.6.7" }, agentCapabilities: { promptCapabilities: { image: true } } } });
      } else if (req.method === "session/new" || req.method === "session/load") {
        const sid = req.params.sessionId || `swarm-live-${++seq}`;
        send({
          id: req.id,
          result: {
            sessionId: sid,
            configOptions: [
              { id: "model", category: "model", currentValue: "gemini-4-neon", options: [{ value: "gemini-4-neon", name: "Neon" }] },
              { id: "thought_level", category: "thought_level", currentValue: "high", options: [{ value: "low", name: "Low" }, { value: "high", name: "High" }] },
              { id: "mode", category: "mode", currentValue: "default", options: [{ value: "default", name: "Default" }, { value: "plan", name: "Plan" }] },
            ],
          },
        });
      } else if (req.method === "session/close") {
        send({ id: req.id, result: {} });
      } else if (req.method === "session/prompt") {
        lastPromptId = req.id;
        promptRequests.push(req.params);
      }
    }
  });

  const desktop = {
    attach: async () => ({ type: "http", name: "pi-desktop-session", url: "http://127.0.0.1:1/mcp/s", headers: [] }),
    isPlan: () => false,
    guidance: () => "",
    context: async (msg) => `DESKTOP_CTX:${msg}`,
  };
  const client = new AntigravityAcpAdapter({
    sessionsRoot: root,
    antigravityDataDir: root,
    transcriptPollMs: 0,
    binaryPath: process.execPath,
    spawnFn: () => proc,
    desktop,
  });
  const events = [];
  client.on("event", (e) => events.push(e));
  t.after(() => client.stop());
  client.start({ cwd: root });

  const finishTurn = async () => {
    const settled = new Promise((resolve) => {
      const onEv = (e) => { if (e.type === "agent_settled") { client.off("event", onEv); resolve(e); } };
      client.on("event", onEv);
    });
    send({ id: lastPromptId, result: { stopReason: "end_turn" } });
    return settled;
  };

  // 1. Default swarmMode is false; promptBlocks puts user text FIRST, then desktopContext, then images.
  const initialState = (await client.sendCommand({ type: "get_state" })).data;
  assert.equal(initialState.swarmMode, false);
  const firstPrompt = await client.sendCommand({
    type: "prompt",
    message: "plain request",
    images: [{ data: "YWJj", mimeType: "image/png" }],
  });
  assert.equal(firstPrompt.success, true);
  assert.deepEqual(promptRequests[0].prompt, [
    { type: "text", text: "plain request" },
    { type: "text", text: "DESKTOP_CTX:plain request" },
    { type: "image", data: "YWJj", mimeType: "image/png" },
  ]);
  // Reject set_acp_swarm_mode while streaming/busy and on non-boolean enabled.
  assert.equal((await client.sendCommand({ type: "set_acp_swarm_mode", enabled: true })).success, false);
  assert.equal((await client.sendCommand({ type: "set_acp_swarm_mode", enabled: "yes" })).success, false);
  await finishTurn();

  // 2. Enable swarmMode -> prepends "/swarm " when no members.json on disk, adds TUI hint, keeps userMessage raw.
  const enableRes = await client.sendCommand({ type: "set_acp_swarm_mode", enabled: true });
  assert.equal(enableRes.success, true);
  assert.equal(enableRes.data.swarmMode, true);
  assert.equal((await client.sendCommand({ type: "get_state" })).data.swarmMode, true);

  await client.sendCommand({ type: "prompt", message: "refactor module" });
  const req2 = promptRequests[1].prompt;
  assert.equal(req2[0].text, "/swarm refactor module");
  assert.match(req2[1].text, /DESKTOP_CTX:refactor module/);
  assert.match(req2[1].text, /\/swarm board/);
  assert.match(req2[1].text, /Alt\+S/);
  // UI event and .jsonl mirror keep raw user text without noisy "/swarm " prefix.
  const userMsgEvents = events.filter((e) => e.type === "message_end" && e.message?.role === "user");
  assert.equal(userMsgEvents.at(-1).message.content, "refactor module");
  await finishTurn();

  // Slash commands (e.g., /compact) are NOT prefixed with "/swarm " even when swarmMode is true.
  await client.sendCommand({ type: "compact" });
  assert.equal(promptRequests[2].prompt[0].text, "/compact");
  await finishTurn();

  // 3. Once members.json exists on disk, follow-up turns do NOT prepend "/swarm " again (dedupe SKILL.md expansion).
  const membersPath = resolveAntigravitySwarmMembersPath({ sessionId: client.sessionId, antigravityDataDir: root });
  assert.ok(membersPath);
  fs.mkdirSync(path.dirname(membersPath), { recursive: true });
  fs.writeFileSync(membersPath, JSON.stringify([{ name: "worker-1", state: "waiting" }]), "utf8");

  await client.sendCommand({ type: "prompt", message: "follow-up check" });
  assert.equal(promptRequests[3].prompt[0].text, "follow-up check");
  assert.match(promptRequests[3].prompt[1].text, /Alt\+S/);
  await finishTurn();

  // 4. Toggle OFF while members.json exists -> no "/swarm " prefix AND appends single-agent directive.
  const disableRes = await client.sendCommand({ type: "set_acp_swarm_mode", enabled: false });
  assert.equal(disableRes.success, true);
  assert.equal(disableRes.data.swarmMode, false);

  await client.sendCommand({ type: "prompt", message: "quick single edit" });
  assert.equal(promptRequests[4].prompt[0].text, "quick single edit");
  assert.match(promptRequests[4].prompt[1].text, /DESKTOP_CTX:quick single edit/);
  assert.match(promptRequests[4].prompt[1].text, /用户已关闭蜂群模式：本轮直接单代理完成，不要新增 swarm worker，不要继续派发蜂群任务/);
  await finishTurn();

  // 5. Manual "/swarm ..." while swarmMode is false auto-enables swarmMode, persists, and emits session_meta_update.
  events.length = 0;
  await client.sendCommand({ type: "prompt", message: "/swarm audit security" });
  assert.equal(client.swarmMode, true);
  assert.equal(promptRequests[5].prompt[0].text, "/swarm audit security");
  assert.match(promptRequests[5].prompt[1].text, /Alt\+S/);
  const metaEvent = events.find((e) => e.type === "session_meta_update" && e.swarmMode === true);
  assert.ok(metaEvent, "manual /swarm must emit session_meta_update { swarmMode: true }");
  await finishTurn();
  await client.transcript.flush();

  // Verify transcript file contains swarm_mode_change records and raw user messages without injected prefix.
  const lines = fs.readFileSync(client.sessionFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const swarmRecords = lines.filter((r) => r.type === "swarm_mode_change").map((r) => r.enabled);
  assert.deepEqual(swarmRecords, [true, false, true]);
  const storedUserTexts = lines.filter((r) => r.type === "message" && r.message?.role === "user").map((r) => r.message.content);
  assert.ok(storedUserTexts.includes("refactor module"));
  assert.ok(!storedUserTexts.includes("/swarm refactor module"));

  // 6. readAcpSessionHeader & switch_session restore persisted swarmMode; new_session resets to false.
  const parsed = await readAcpSessionHeader(client.sessionFile);
  assert.equal(parsed.lastSwarmMode, true);
  const firstFile = client.sessionFile;
  await client.sendCommand({ type: "new_session" });
  assert.equal((await client.sendCommand({ type: "get_state" })).data.swarmMode, false);
  await client.sendCommand({ type: "switch_session", sessionPath: firstFile });
  assert.equal((await client.sendCommand({ type: "get_state" })).data.swarmMode, true);
});

test("ACP swarmMode works in lazy-open mode without spawning agy acp, persists on first prompt, and restores cleanly", async t => {
  const { AntigravityAcpHost, AntigravityAcpServer } = require("../src/main/antigravity-acp-host");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-acp-swarm-lazy-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 }));

  let spawns = 0;
  let seq = 0;
  const promptRequests = [];
  const createMockProc = () => {
    spawns += 1;
    const proc = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
    const send = (obj) => proc.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...obj })}\n`);
    proc.kill = () => { proc.emit("exit", 0, null); proc.emit("close"); };
    const opts = [
      { id: "model", category: "model", currentValue: "gemini-4-neon", options: [{ value: "gemini-4-neon", name: "Neon" }] },
      { id: "thought_level", category: "thought_level", currentValue: "high", options: [{ value: "high", name: "High" }] },
      { id: "mode", category: "mode", currentValue: "default", options: [{ value: "default", name: "Default" }] },
    ];
    proc.stdin.setEncoding("utf8").on("data", (chunk) => {
      for (const line of chunk.split(/\r?\n/).filter(Boolean)) {
        const req = JSON.parse(line);
        if (req.method === "initialize") {
          send({ id: req.id, result: { agentInfo: { version: "1.6.7" }, agentCapabilities: { loadSession: true } } });
        } else if (req.method === "session/new" || req.method === "session/load") {
          const sid = req.params.sessionId || `lazy-swarm-${++seq}`;
          send({ id: req.id, result: { sessionId: sid, configOptions: opts } });
        } else if (req.method === "session/close") {
          send({ id: req.id, result: {} });
        } else if (req.method === "session/prompt") {
          promptRequests.push(req.params);
          send({ id: req.id, result: { stopReason: "end_turn" } });
        }
      }
    });
    return proc;
  };

  const host = new AntigravityAcpHost(() => new AntigravityAcpServer({
    binaryPath: process.execPath, cwd: root, spawnFn: createMockProc, useBudget: false,
  }));
  t.after(() => host.dispose());
  const fakeService = {
    cachedSnapshot: () => ({
      connected: true,
      version: "1.6.7",
      models: [{ provider: "antigravity-acp", id: "gemini-4-neon", name: "Neon", reasoning: true, levels: ["high"] }],
      modes: [{ id: "default", name: "Default" }],
      thinkingLevels: ["high"],
    }),
  };

  const a = new AntigravityAcpAdapter({ sessionsRoot: root, antigravityDataDir: root, transcriptPollMs: 0, acpHost: host, antigravityAcp: fakeService });
  t.after(() => a.stop());
  a.start({ cwd: root });

  const state0 = (await a.sendCommand({ type: "get_state" })).data;
  assert.equal(spawns, 0);
  assert.equal(state0.swarmMode, false);

  // Toggling swarmMode in lazy-open mode must NOT spawn agy acp or create an empty .jsonl file.
  const toggleRes = await a.sendCommand({ type: "set_acp_swarm_mode", enabled: true });
  assert.equal(toggleRes.success, true);
  assert.equal(toggleRes.data.swarmMode, true);
  assert.equal(spawns, 0, "lazy set_acp_swarm_mode must not spawn agy acp");
  assert.equal(fs.existsSync(state0.sessionFile), false, "empty session file must not be created before first prompt");
  assert.equal((await a.sendCommand({ type: "get_state" })).data.swarmMode, true);

  // First prompt lazily spawns server, preserves swarmMode=true, prepends /swarm, and writes swarm_mode_change to .jsonl.
  const settled = new Promise((resolve) => {
    const onEv = (e) => { if (e.type === "agent_settled") { a.off("event", onEv); resolve(e); } };
    a.on("event", onEv);
  });
  await a.sendCommand({ type: "prompt", message: "lazy swarm task" });
  await settled;
  await a.transcript.flush();
  assert.equal(spawns, 1);
  assert.equal(promptRequests[0].prompt[0].text, "/swarm lazy swarm task");
  assert.equal((await readAcpSessionHeader(a.sessionFile)).lastSwarmMode, true);

  // Resuming that file in a fresh lazy adapter restores swarmMode=true immediately without blocking on session/load.
  const b = new AntigravityAcpAdapter({ sessionsRoot: root, antigravityDataDir: root, transcriptPollMs: 0, acpHost: host, antigravityAcp: fakeService });
  t.after(() => b.stop());
  b.start({ cwd: root, resumeSessionFile: a.sessionFile });
  assert.equal((await b.sendCommand({ type: "get_state" })).data.swarmMode, true);
});

test("classifyAcpToolMeta provides friendly Chinese metadata for swarm tools and non-ACP channels reject set_acp_swarm_mode", async t => {
  // 1. Friendly tool metadata overrides upstream generic "Run swarm" titles.
  const swarmMeta = classifyAcpToolMeta("swarm", { action: "add", name: "echo" }, { kind: "other", title: "Run swarm" });
  assert.equal(swarmMeta.title, "蜂群调度 · add echo");
  assert.equal(swarmMeta.kind, "execute");
  assert.equal(classifyAcpToolMeta("swarm", {}, { title: "Run swarm" }).title, "蜂群调度");
  assert.equal(classifyAcpToolMeta("post_message", { text: "@echo hi" }, { title: "Run post_message" }).title, "蜂群发帖 · @echo hi");
  const boardMeta = classifyAcpToolMeta("read_board", { since: 4 }, { title: "Run read_board" });
  assert.equal(boardMeta.title, "读取蜂群板 · since #4");
  assert.equal(boardMeta.kind, "read");
  assert.equal(classifyAcpToolMeta("swarm_wait", {}, { title: "Run swarm_wait" }).title, "等待蜂群回复");

  // 2. desktop-policy validation rejects non-ACP backends and non-boolean enabled.
  const { settingRequest } = require("../src/main/desktop-policy");
  assert.deepEqual(settingRequest({ type: "set_acp_swarm_mode", enabled: true }, "antigravity-acp"), { type: "set_acp_swarm_mode", enabled: true });
  assert.deepEqual(settingRequest({ type: "set_acp_swarm_mode", enabled: false }), { type: "set_acp_swarm_mode", enabled: false });
  assert.throws(() => settingRequest({ type: "set_acp_swarm_mode", enabled: true }, "pi"), /Antigravity/);
  assert.throws(() => settingRequest({ type: "set_acp_swarm_mode", enabled: true }, "codex"), /Antigravity/);
  assert.throws(() => settingRequest({ type: "set_acp_swarm_mode", enabled: "true" }, "antigravity-acp"), /参数无效/);

  // 3. channel-manager + channel-runtime reject non-ACP, expose swarmMode in bundle & session_meta_update on ACP, and allow under fullAccess.
  const { createChannelManager } = require("../src/main/channel-manager");
  const { AsyncRevisionCache } = require("../src/main/async-revision-cache");
  const { isChannelBusy, isChannelIdle } = require("../src/main/channel-state");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-acp-swarm-mgr-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 }));

  const forwarded = [];
  const piModels = [{ id: "m1", provider: "fixture", name: "M1" }];
  const acpModels = [{ id: "gemini-4-neon", provider: "antigravity-acp", name: "Neon", reasoning: true, levels: ["high"] }];

  class FakePiClient extends EventEmitter {
    start({ cwd }) {
      this.running = true;
      this.state = { sessionFile: path.join(root, "pi.jsonl"), cwd, sessionId: "pi-1", model: piModels[0], thinkingLevel: "low", messageCount: 0 };
    }
    stop() { this.running = false; }
    async sendCommand(cmd) {
      if (cmd.type === "get_state") return { success: true, data: { ...this.state } };
      if (cmd.type === "get_available_models") return { success: true, data: { models: piModels } };
      if (cmd.type === "get_available_thinking_levels") return { success: true, data: { levels: ["low"] } };
      if (cmd.type === "get_commands") return { success: true, data: { commands: [] } };
      if (cmd.type === "get_messages") return { success: true, data: { messages: [] } };
      if (cmd.type === "get_session_stats") return { success: true, data: { totalMessages: 0 } };
      return { success: true, data: {} };
    }
  }

  class FakeAcpClient extends EventEmitter {
    constructor() {
      super();
      this.swarmMode = false;
      this.acpState = { currentModel: acpModels[0], currentThinking: "high", thinkingLevels: ["high"], currentMode: "default", modes: [{ id: "default", name: "Default" }], models: acpModels };
    }
    start({ cwd }) {
      this.running = true;
      this.sessionFile = path.join(root, "acp.jsonl");
      this.sessionId = "acp-1";
      this.cwd = cwd;
    }
    stop() { this.running = false; }
    async sendCommand(cmd) {
      if (cmd.type === "get_state") {
        return {
          success: true,
          data: {
            sessionFile: this.sessionFile, sessionId: this.sessionId, model: acpModels[0],
            thinkingLevel: "high", messageCount: 0, backend: "antigravity-acp",
            acpMode: "default", acpModes: this.acpState.modes, swarmMode: this.swarmMode,
          },
        };
      }
      if (cmd.type === "set_acp_swarm_mode") {
        this.swarmMode = !!cmd.enabled;
        return { success: true, command: "set_acp_swarm_mode", data: { swarmMode: this.swarmMode } };
      }
      if (cmd.type === "get_available_models") return { success: true, data: { models: acpModels } };
      if (cmd.type === "get_available_thinking_levels") return { success: true, data: { levels: ["high"] } };
      if (cmd.type === "get_commands") return { success: true, data: { commands: [] } };
      if (cmd.type === "get_messages") return { success: true, data: { messages: [] } };
      if (cmd.type === "get_session_stats") return { success: true, data: { totalMessages: 0 } };
      return { success: true, data: {} };
    }
  }

  let kernelMode = "pi";
  const manager = createChannelManager({
    fs, AsyncRevisionCache, PiRpcClient: FakePiClient, AntigravityAcpClient: FakeAcpClient,
    antigravityAcp: {
      providerId: "antigravity-acp", providerName: "Google Antigravity (ACP)",
      isAvailable: () => true, canBootstrap: () => true,
      cachedModels: () => acpModels,
      cachedSnapshot: () => ({ connected: true, models: acpModels, modes: [{ id: "default", name: "Default" }], thinkingLevels: ["high"] }),
    },
    permissionStore: { getFullAccess: () => true },
    isChannelBusy, isChannelIdle,
    SessionHistoryStore: class {}, UsageStore: class { observeEvent() {} },
    getSessionsRoot: () => root, resolvePiCli: () => "fixture", getRuntimeReady: async () => {},
    getRpcEnvironment: () => ({}), getKernelMode: () => kernelMode, workersEnabled: () => false,
    readModelsConfig: () => ({ providers: { fixture: { name: "Fixture", models: piModels } } }),
    getLastSelectedModel: () => (kernelMode === "antigravity-acp" ? { provider: "antigravity-acp", modelId: "gemini-4-neon" } : { provider: "fixture", modelId: "m1" }),
    rememberLastSelectedModel() {}, rememberCwd() {}, smokeLog() {},
    detectPrematureEnd: () => ({ trigger: false }), canScheduleRecovery: () => false,
    sendToRenderer() {}, onChannelEvent: (payload) => forwarded.push(payload),
  });
  t.after(() => manager.killAllChannels());

  // Pi channel rejects set_acp_swarm_mode and does not expose swarmMode in bundle.state.
  const piBundle = await manager.connectProject(root);
  assert.equal(piBundle.state.swarmMode, undefined);
  const piReject = await manager.sendCommand({ type: "set_acp_swarm_mode", enabled: true, __sessionFile: piBundle.state.sessionFile });
  assert.equal(piReject.success, false);
  assert.match(piReject.error, /Antigravity/);

  // ACP channel exposes swarmMode in bundle.state, succeeds even under fullAccess, and emits session_meta_update.
  kernelMode = "antigravity-acp";
  const acpRemote = await manager.createRemoteSession(root, { provider: "antigravity-acp", modelId: "gemini-4-neon" });
  const acpBundle0 = await manager.getSessionBundle(acpRemote.file);
  assert.equal(acpBundle0.state.swarmMode, false);

  const acpOk = await manager.sendToSession(acpRemote.file, { type: "set_acp_swarm_mode", enabled: true, __sessionFile: acpRemote.file });
  assert.equal(acpOk.success, true);
  assert.equal(acpOk.data.swarmMode, true);
  const metaUpdate = forwarded.find((p) => p.sessionFile === acpRemote.file && p.event.type === "session_meta_update");
  assert.ok(metaUpdate);
  assert.equal(metaUpdate.event.swarmMode, true);
  assert.equal(metaUpdate.event.settings.swarmMode, true);

  const acpBundle1 = await manager.getSessionBundle(acpRemote.file);
  assert.equal(acpBundle1.state.swarmMode, true);

  // Busy ACP channel rejects set_acp_swarm_mode.
  const acpChannel = manager.pool.get(acpRemote.file);
  acpChannel.streaming = true;
  const busyReject = await manager.sendToSession(acpRemote.file, { type: "set_acp_swarm_mode", enabled: false, __sessionFile: acpRemote.file });
  assert.equal(busyReject.success, false);
  assert.match(busyReject.error, /完成后/);
  acpChannel.streaming = false;
});

test("ACP adaptive delta coalescer flushes first chunk at 0ms, batches bursts, closes blocks cleanly, and emits streamed images", async t => {
  const { events, command, update, chunk, finish } = fixture(t);
  await command("get_state");
  await command("prompt", { message: "stream burst" });

  // 1. First thought chunk flushes synchronously at 0ms; subsequent 30 chunks coalesce.
  update("agent_thought_chunk", { content: { type: "text", text: "T0" } });
  const firstThoughtEvents = events.filter((e) => e.assistantMessageEvent?.type === "thinking_delta");
  assert.equal(firstThoughtEvents.length, 1);
  assert.equal(firstThoughtEvents[0].assistantMessageEvent.delta, "T0");
  for (let i = 1; i <= 30; i += 1) {
    update("agent_thought_chunk", { content: { type: "text", text: ` t${i}` } });
  }
  // Still buffered before timer or transition:
  assert.equal(events.filter((e) => e.assistantMessageEvent?.type === "thinking_delta").length, 1);

  // 2. First text chunk flushes thinking delta, emits thinking_end, starts text, and flushes first text delta at 0ms!
  chunk("Hello");
  const thoughtDeltas = events.filter((e) => e.assistantMessageEvent?.type === "thinking_delta");
  assert.equal(thoughtDeltas.length, 2, "30 buffered thought deltas coalesced into 1 event");
  assert.equal(thoughtDeltas.map((e) => e.assistantMessageEvent.delta).join(""), "T0" + Array.from({ length: 30 }, (_, i) => ` t${i + 1}`).join(""));
  assert.ok(events.some((e) => e.assistantMessageEvent?.type === "thinking_end"), "thinking_end emitted on text transition");
  const textDeltasAfterFirst = events.filter((e) => e.assistantMessageEvent?.type === "text_delta");
  assert.equal(textDeltasAfterFirst.length, 1);
  assert.equal(textDeltasAfterFirst[0].assistantMessageEvent.delta, "Hello");

  // 3. Burst of 40 text chunks coalesces; crossing 2KB cap flushes immediately.
  for (let i = 0; i < 40; i += 1) chunk("abcdefghij");
  assert.equal(events.filter((e) => e.assistantMessageEvent?.type === "text_delta").length, 1, "400 chars stay buffered until 12ms or 2KB cap");
  chunk("X".repeat(2100));
  assert.equal(events.filter((e) => e.assistantMessageEvent?.type === "text_delta").length, 2, "2KB cap triggers immediate flush");

  // 4. tool_call closes text block (text_end) and later text opens a new text index.
  chunk(" tail");
  update("tool_call", { toolCallId: "tc-mid", name: "read_file", rawInput: { Path: "a.js" } });
  assert.ok(events.some((e) => e.assistantMessageEvent?.type === "text_end"), "text_end emitted before tool_call");
  const firstTextIdx = events.find((e) => e.assistantMessageEvent?.type === "text_start").assistantMessageEvent.contentIndex;

  // Streamed image emits message_update(image) and resource_link renders text at a fresh index.
  update("agent_message_chunk", { content: { type: "image", data: "aW1n", mimeType: "image/png" } });
  const imgEv = events.find((e) => e.assistantMessageEvent?.type === "image");
  assert.ok(imgEv, "streamed image emits message_update");
  assert.equal(imgEv.assistantMessageEvent.image.data, "aW1n");

  update("agent_message_chunk", { content: { type: "resource_link", uri: "https://example.com/spec", title: "Spec" } });
  const textStarts = events.filter((e) => e.assistantMessageEvent?.type === "text_start");
  assert.equal(textStarts.length, 2, "text after tool_call/image starts a fresh contentIndex");
  assert.ok(textStarts[1].assistantMessageEvent.contentIndex > firstTextIdx);

  await finish();
  const msgEnd = events.filter((e) => e.type === "message_end" && e.message?.role === "assistant").at(-1);
  assert.ok(msgEnd.message.content.some((p) => p.type === "text" && p.text.includes("[Spec](https://example.com/spec)")));
});

test("ACP v1 protocol richness: plan, commands+inputHint, contextUsage+cost, diffs/terminals/locations/exitCode, rich permissions, and config options", async t => {
  const { client, events, command, send, update, finish } = fixture(t);
  const st0 = await command("get_state");
  assert.ok(Array.isArray(st0.configOptions) && st0.configOptions.length === 3);
  assert.equal(st0.agentCapabilities?.mcpCapabilities?.http, true);

  // available_commands_update pushes acp_commands_update with inputHint.
  update("available_commands_update", {
    availableCommands: [{ name: "review", description: "Code review", input: { hint: "<path>" } }],
  });
  const cmdEv = events.find((e) => e.type === "acp_commands_update");
  assert.ok(cmdEv);
  assert.equal(cmdEv.commands[0].inputHint, "<path>");

  // set_acp_config_option sets option and returns updated configOptions.
  const cfgRes = await command("set_acp_config_option", { configId: "mode", value: "accept-edits" });
  assert.equal(cfgRes.acpMode, "accept-edits");
  assert.ok(Array.isArray(cfgRes.configOptions));

  await command("prompt", { message: "check protocol" });

  // plan update -> acp_plan_update + getLiveTurnSnapshot().plan.
  update("plan", {
    entries: [
      { content: "Audit backend", priority: "high", status: "completed" },
      { content: "Optimize streaming", priority: "medium", status: "in_progress" },
    ],
  });
  const planEv = events.find((e) => e.type === "acp_plan_update");
  assert.ok(planEv);
  assert.equal(planEv.entries.length, 2);
  assert.equal(planEv.entries[1].status, "in_progress");
  assert.equal(client.getLiveTurnSnapshot().plan.length, 2);

  // usage_update with cost -> acp_context_usage + enriched acp_usage_progress.
  update("usage_update", { used: 1200, size: 100000, cost: { amount: 0.012, currency: "USD" } });
  const ctxEv = events.find((e) => e.type === "acp_context_usage");
  assert.ok(ctxEv);
  assert.equal(ctxEv.contextUsage.tokens, 1200);
  assert.equal(ctxEv.cost.amount, 0.012);
  const progEv = events.find((e) => e.type === "acp_usage_progress");
  assert.ok(progEv);
  assert.equal(progEv.contextUsage.tokens, 1200);
  assert.equal(progEv.sessionTokens, 1200);

  // Rich tool_call + tool_call_update: locations, rawKind, status, standard ACP oldText/newText diff, terminal, resource, exitCode, and late artifact toolcall_end.
  update("tool_call", {
    toolCallId: "t-rich",
    name: "edit_file",
    kind: "delete",
    status: "pending",
    locations: [{ path: "src/foo.js", line: 42 }, { path: "src/bar.js", line: 7 }],
    rawInput: { Path: "src/foo.js" },
  });
  const startEv = events.find((e) => e.type === "tool_execution_start" && e.toolCallId === "t-rich");
  assert.equal(startEv.rawKind, "delete");
  assert.equal(startEv.status, "pending");
  assert.deepEqual(startEv.locations, [{ path: "src/foo.js", line: 42 }, { path: "src/bar.js", line: 7 }]);

  update("tool_call_update", {
    toolCallId: "t-rich",
    status: "completed",
    content: [
      { type: "diff", path: "src/foo.js", oldText: "const a = 1;\nconst b = 2;\n", newText: "const a = 1;\nconst b = 3;\n" },
      { type: "diff", path: "src/bar.js", oldText: "", newText: "export const ok = true;\n" },
      { type: "terminal", terminalId: "term-9", output: "all green" },
      { type: "resource_link", uri: "file:///src/foo.js", name: "foo.js", mimeType: "text/javascript" },
    ],
    rawOutput: { exitCode: 0 },
  });
  const endEv = events.find((e) => e.type === "tool_execution_end" && e.toolCallId === "t-rich");
  assert.equal(endEv.status, "completed");
  assert.equal(endEv.result.exitCode, 0);
  assert.equal(endEv.result.details.diffs.length, 2);
  assert.match(endEv.result.details.patch, /-const b = 2;/);
  assert.match(endEv.result.details.patch, /\+const b = 3;/);
  assert.equal(endEv.result.details.terminals[0].terminalId, "term-9");
  assert.equal(endEv.result.details.resources[0].uri, "file:///src/foo.js");

  // Late args on artifact tool re-emit toolcall_end so ArtifactDock sees populated args.
  update("tool_call", { toolCallId: "t-art", name: "mcp__pi-desktop-session__artifact", rawInput: {} });
  update("tool_call_update", { toolCallId: "t-art", status: "in_progress", rawInput: { action: "create", type: "html", title: "Demo" } });
  const artToolCallEnds = events.filter((e) => e.assistantMessageEvent?.type === "toolcall_end" && e.assistantMessageEvent.toolCall?.id === "t-art");
  assert.equal(artToolCallEnds.length, 2, "late artifact args re-emit toolcall_end");
  assert.equal(artToolCallEnds[1].assistantMessageEvent.toolCall.arguments.title, "Demo");

  // Rich permission prompt preserves acpPermission alongside legacy select fields.
  send({
    id: 901,
    method: "session/request_permission",
    params: {
      toolCall: {
        toolCallId: "t-perm",
        name: "run_command",
        title: "Run deploy",
        kind: "execute",
        locations: [{ path: "scripts/deploy.sh", line: 10 }],
        rawInput: { CommandLine: "npm run deploy" },
      },
      options: [
        { optionId: "allow-1", name: "Allow once", kind: "allow_once" },
        { optionId: "allow-all", name: "Allow always", kind: "allow_always" },
        { optionId: "deny-1", name: "Reject", kind: "reject_once" },
      ],
    },
  });
  const permEv = events.find((e) => e.type === "extension_ui_request" && e.id === "acp-perm-901");
  assert.ok(permEv);
  assert.equal(permEv.method, "select");
  assert.deepEqual(permEv.options, ["Allow once", "Allow always", "Reject"]);
  assert.equal(permEv.acpPermission.toolCall.toolCallId, "t-perm");
  assert.equal(permEv.acpPermission.toolCall.command, "npm run deploy");
  assert.equal(permEv.acpPermission.options[0].kind, "allow_once");
  assert.equal(permEv.acpPermission.options[1].kind, "allow_always");
  assert.equal(permEv.acpPermission.options[2].kind, "reject_once");
  await command("extension_ui_response", { id: permEv.id, value: "allow-1" });

  await finish();
  assert.equal(extractAcpLocations({ locations: [{ path: "x.js", line: 3 }] })[0].line, 3);
  assert.match(synthesizeUnifiedDiff("x.js", "old\n", "new\n"), /\+new/);
  assert.equal(formatPermissionPrompt({ toolCall: { rawInput: { Path: "a.js", oldText: "a", newText: "b" } }, options: [] }).acpPermission.toolCall.diff.path, "a.js");
});

test("ACP pre-stream abort cancels prompt prep, inline thinkingLevel applies on prompt, steer watchdog recovers, idle crash detaches, and host idle grace + replay skip + header cache work", async t => {
  const { AntigravityAcpHost, AntigravityAcpServer } = require("../src/main/antigravity-acp-host");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-acp-phase2-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 }));

  let spawns = 0;
  let seq = 0;
  let activeProc = null;
  let promptCount = 0;
  let configCalls = [];
  let hangFirstCancel = false;

  const createMockProc = () => {
    spawns += 1;
    const proc = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
    const send = (obj) => proc.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...obj })}\n`);
    proc.kill = () => { proc.emit("exit", 0, null); proc.emit("close"); };
    const opts = [
      { id: "model", category: "model", currentValue: "gemini-4-neon", options: [{ value: "gemini-4-neon", name: "Neon" }, { value: "gemini-4-carbon", name: "Carbon" }] },
      { id: "thought_level", category: "thought_level", currentValue: "low", options: [{ value: "low", name: "Low" }, { value: "high", name: "High" }] },
      { id: "mode", category: "mode", currentValue: "default", options: [{ value: "default", name: "Default" }, { value: "auto", name: "Auto" }] },
    ];
    proc.stdin.setEncoding("utf8").on("data", (chunk) => {
      for (const line of chunk.split(/\r?\n/).filter(Boolean)) {
        const req = JSON.parse(line);
        if (req.method === "initialize") {
          send({ id: req.id, result: { agentInfo: { version: "1.6.7" }, agentCapabilities: { loadSession: true } } });
        } else if (req.method === "session/new") {
          send({ id: req.id, result: { sessionId: `p2-${++seq}`, configOptions: opts } });
        } else if (req.method === "session/load") {
          // Replay 20 historical chunks before returning result — server fast-skips JSON.parse on them!
          for (let i = 0; i < 20; i += 1) {
            send({ method: "session/update", params: { sessionId: req.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `old-${i}` } } } });
          }
          send({ id: req.id, result: { sessionId: req.params.sessionId, configOptions: opts } });
        } else if (req.method === "session/set_config_option") {
          configCalls.push({ configId: req.params.configId, value: req.params.value });
          const target = opts.find((o) => o.id === req.params.configId);
          if (target) target.currentValue = req.params.value;
          send({ id: req.id, result: { configOptions: opts } });
        } else if (req.method === "session/close") {
          send({ id: req.id, result: {} });
        } else if (req.method === "session/prompt") {
          promptCount += 1;
          if (!hangFirstCancel || promptCount > 1) {
            send({ method: "session/update", params: { sessionId: req.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `reply-${promptCount}` } } } });
            send({ id: req.id, result: { stopReason: "end_turn" } });
          }
        } else if (req.method === "session/cancel") {
          if (!hangFirstCancel) {
            /* normal cancel */
          }
        }
      }
    });
    activeProc = proc;
    return proc;
  };

  // 1. Host idle grace keeps process warm after client releases; disposeIfIdle() disposes it cleanly.
  const host = new AntigravityAcpHost(() => new AntigravityAcpServer({
    binaryPath: process.execPath, cwd: root, spawnFn: createMockProc, useBudget: false,
  }), { idleGraceMs: 60_000 });
  t.after(() => host.dispose());
  const fakeService = {
    cachedSnapshot: () => ({
      connected: true, version: "1.6.7",
      models: [{ provider: "antigravity-acp", id: "gemini-4-neon", name: "Neon", reasoning: true, levels: ["low", "high"] }],
      modes: [{ id: "default", name: "Default" }, { id: "auto", name: "Auto" }],
      thinkingLevels: ["low", "high"],
    }),
  };

  // 2. Abort during slow desktop.context() cancels before session/prompt is ever sent!
  let releaseContext = null;
  const slowDesktop = {
    attach: async () => ({ type: "http", name: "pi-desktop-session", url: "http://127.0.0.1:1/mcp/p", headers: [] }),
    isPlan: () => false,
    guidance: () => "",
    context: () => new Promise((resolve) => { releaseContext = () => resolve("ctx"); }),
  };
  const a = new AntigravityAcpAdapter({
    sessionsRoot: root, antigravityDataDir: root, transcriptPollMs: 0,
    steerWatchdogMs: 40, acpHost: host, antigravityAcp: fakeService, desktop: slowDesktop, detachIdleOnCrash: true,
  });
  const eventsA = [];
  a.on("event", (e) => eventsA.push(e));
  t.after(() => a.stop());
  a.start({ cwd: root });

  // Silent eager prewarm does NOT emit acp_phase!
  await a.prepareServer({ eagerSession: true });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(a.remoteSessionReady, true, "eagerSession pre-opened session/new in background");
  assert.equal(eventsA.filter((e) => e.type === "acp_phase").length, 0, "background eager prewarm emits zero acp_phase");

  const abortedPromptP = a.prompt("should be cancelled", { thinkingLevel: "high" });
  await new Promise((r) => setTimeout(r, 10));
  await a.abort();
  releaseContext();
  const abortedPromptRes = await abortedPromptP;
  assert.equal(abortedPromptRes.success, false);
  assert.equal(abortedPromptRes.cancelled, true);
  assert.equal(promptCount, 0, "aborted prompt during prep must never reach session/prompt");
  assert.ok(configCalls.some((c) => c.configId === "thought_level" && c.value === "high"), "inline prompt.thinkingLevel applied");

  // 3. Steer watchdog recovers when session/cancel hangs and emits agent_start { continued: true }!
  slowDesktop.context = async () => "";
  hangFirstCancel = true;
  eventsA.length = 0;
  await a.prompt("stuck turn");
  const steerSettled = new Promise((resolve) => {
    const onEv = (e) => { if (e.type === "agent_settled") { a.off("event", onEv); resolve(e); } };
    a.on("event", onEv);
  });
  await a.steer("steer recovery");
  await steerSettled;
  assert.ok(eventsA.some((e) => e.type === "agent_start" && e.continued === true), "steer resume emits agent_start { continued: true }");
  assert.equal(promptCount, 2, "steer watchdog resumed queued steer prompt");
  await a.transcript.flush();

  // 4. Idle crash with detachIdleOnCrash:true keeps adapter alive and transparently reconnects + resumes!
  let exitFired = false;
  a.once("exit", () => { exitFired = true; });
  activeProc.emit("exit", 1, "SIGKILL");
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(exitFired, false, "idle channel must detach silently on unexpected host crash");
  assert.equal(a.running, true);
  assert.equal(a.remoteSessionReady, false);

  hangFirstCancel = false;
  eventsA.length = 0;
  const settledAfterCrash = new Promise((resolve) => {
    const onEv = (e) => { if (e.type === "agent_settled") { a.off("event", onEv); resolve(e); } };
    a.on("event", onEv);
  });
  const resAfterCrash = await a.prompt("after idle crash");
  assert.equal(resAfterCrash.success, true);
  await settledAfterCrash;
  assert.ok(eventsA.some((e) => e.type === "acp_phase" && e.phase === "loading_session"), "active prompt on detached resumed session emits loading_session phase");
  assert.ok(eventsA.some((e) => e.type === "acp_phase" && e.phase === "ready"), "emits ready phase after load");
  assert.equal(spawns, 2, "transparently respawned host on next prompt");

  // 5. Incremental readAcpSessionHeader cache hits & incrementally scans appended lines!
  await a.transcript.flush();
  const h1 = await readAcpSessionHeader(a.sessionFile);
  const h2 = await readAcpSessionHeader(a.sessionFile);
  assert.equal(h1.messageCount, h2.messageCount);
  fs.appendFileSync(a.sessionFile, JSON.stringify({ type: "session_info", id: "si-99", parentId: h1.lastEntryId, name: "Incremental Title", timestamp: new Date().toISOString() }) + "\n");
  const h3 = await readAcpSessionHeader(a.sessionFile);
  assert.equal(h3.sessionName, "Incremental Title");
  assert.equal(h3.lastEntryId, "si-99");

  // 6. Releasing last client keeps warm host under idle grace; disposeIfIdle() cleans up.
  a.stop();
  assert.equal(host.isRunning(), true, "host stays warm during idle grace TTL");
  assert.equal(host.disposeIfIdle(), true);
  assert.equal(host.isRunning(), false);
});

test("ACP _openEpoch prevents stale eager prepareServer() from clobbering new_session/switch_session and replay skip preserves commands containing tool_call", async t => {
  const { AntigravityAcpHost, AntigravityAcpServer } = require("../src/main/antigravity-acp-host");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-acp-epoch-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 }));

  let releaseFirstNew = null;
  let newSeq = 0;
  const closedIds = [];
  const createMockProc = () => {
    const proc = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
    const send = (obj) => proc.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...obj })}\n`);
    proc.kill = () => { proc.emit("exit", 0, null); proc.emit("close"); };
    const opts = [
      { id: "model", category: "model", currentValue: "gemini-4-neon", options: [{ value: "gemini-4-neon", name: "Neon" }] },
      { id: "mode", category: "mode", currentValue: "default", options: [{ value: "default", name: "Default" }] },
    ];
    proc.stdin.setEncoding("utf8").on("data", (chunk) => {
      for (const line of chunk.split(/\r?\n/).filter(Boolean)) {
        const req = JSON.parse(line);
        if (req.method === "initialize") {
          send({ id: req.id, result: { agentInfo: { version: "1.6.7" }, agentCapabilities: { loadSession: true } } });
        } else if (req.method === "session/new") {
          const sid = `epoch-new-${++newSeq}`;
          if (newSeq === 1) {
            releaseFirstNew = () => send({ id: req.id, result: { sessionId: sid, configOptions: opts } });
          } else {
            send({ id: req.id, result: { sessionId: sid, configOptions: opts } });
          }
        } else if (req.method === "session/load") {
          // Send a metadata update whose command name literally equals "tool_call" — must NOT be skipped during replay!
          send({
            method: "session/update",
            params: {
              sessionId: req.params.sessionId,
              update: {
                sessionUpdate: "available_commands_update",
                availableCommands: [{ name: "tool_call", description: "inspect tool_call" }],
              },
            },
          });
          // Send a discardable chunk — skipped during replay.
          send({
            method: "session/update",
            params: {
              sessionId: req.params.sessionId,
              update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "old replay" } },
            },
          });
          send({ id: req.id, result: { sessionId: req.params.sessionId, configOptions: opts } });
        } else if (req.method === "session/close") {
          closedIds.push(req.params.sessionId);
          send({ id: req.id, result: {} });
        }
      }
    });
    return proc;
  };

  const host = new AntigravityAcpHost(() => new AntigravityAcpServer({
    binaryPath: process.execPath, cwd: root, spawnFn: createMockProc, useBudget: false,
  }));
  t.after(() => host.dispose());
  const fakeService = {
    cachedSnapshot: () => ({
      connected: true,
      version: "1.6.7",
      models: [{ provider: "antigravity-acp", id: "gemini-4-neon", name: "Neon", reasoning: true, levels: ["high"] }],
      modes: [{ id: "default", name: "Default" }],
      thinkingLevels: ["high"],
    }),
  };

  const adapter = new AntigravityAcpAdapter({
    sessionsRoot: root, antigravityDataDir: root, transcriptPollMs: 0, acpHost: host, antigravityAcp: fakeService,
  });
  t.after(() => adapter.stop());
  adapter.start({ cwd: root });
  const initialFile = (await adapter.sendCommand({ type: "get_state" })).data.sessionFile;

  // Start eager background session/new — holds on releaseFirstNew.
  await adapter.prepareServer({ eagerSession: true });
  await new Promise((r) => setTimeout(r, 15));
  assert.ok(releaseFirstNew, "eager background session/new is in flight");

  // User clicks New Session while the first eager session/new is still in flight!
  await adapter.sendCommand({ type: "new_session" });
  const secondFile = (await adapter.sendCommand({ type: "get_state" })).data.sessionFile;
  assert.notEqual(secondFile, initialFile);

  // Now the stale first session/new finally resolves: must NOT clobber secondFile/remoteSessionReady and MUST close stale sid!
  releaseFirstNew();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(adapter.sessionFile, secondFile, "stale session/new must not clobber new_session file");
  assert.equal(adapter.sessionId, null, "stale session/new must not clobber new_session sessionId");
  assert.equal(adapter.remoteSessionReady, false, "stale session/new must not mark new_session ready");
  assert.ok(closedIds.includes("epoch-new-1"), "orphaned stale remote session must be closed");

  // Verify switch_session -> session/load preserves available_commands_update containing "tool_call" during replay.
  const existingFile = path.join(root, "existing-replay.jsonl");
  fs.writeFileSync(existingFile, JSON.stringify({
    type: "session", version: 3, id: "existing-1", timestamp: new Date().toISOString(), cwd: root,
    acp: { backend: "antigravity-acp", sessionId: "existing-1" },
  }) + "\n");
  await adapter.sendCommand({ type: "switch_session", sessionPath: existingFile });
  await new Promise((r) => setTimeout(r, 25));
  const cmds = (await adapter.sendCommand({ type: "get_commands" })).data.commands;
  assert.ok(cmds.some((c) => c.name === "tool_call"), "replay skip must not drop available_commands_update naming tool_call");
});
