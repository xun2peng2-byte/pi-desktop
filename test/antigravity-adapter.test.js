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
  extractAcpToolResult, mapAcpUsage, subtractAcpUsage, sumPendingStepUsages, resolveAntigravityBrainTranscriptPath,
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
