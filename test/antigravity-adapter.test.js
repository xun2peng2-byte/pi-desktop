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
