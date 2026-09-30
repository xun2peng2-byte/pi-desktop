"use strict";

const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const test = require("node:test");
const {
  CodexAdapter,
  messagesFromThread,
  WINDOWS_TEXT_ENCODING_INSTRUCTIONS,
} = require("../src/main/codex-adapter");

function fakeProcess() {
  const proc = new EventEmitter();
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  const writes = [];
  proc.stdin = {
    write(line, callback) {
      writes.push(JSON.parse(line));
      if (callback) callback();
      const message = writes[writes.length - 1];
      if (message.id && message.method === "initialize") {
        setImmediate(() => proc.stdout.emit("data", Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: {} }) + "\n")));
      } else if (message.id && message.method === "thread/start") {
        setImmediate(() => proc.stdout.emit("data", Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { thread: { id: "thread-1" } } }) + "\n")));
      } else if (message.id && message.method === "model/list") {
        setImmediate(() => proc.stdout.emit("data", Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { data: [] } }) + "\n")));
      } else if (message.id && message.method === "turn/start") {
        setImmediate(() => proc.stdout.emit("data", Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: {} }) + "\n")));
      }
    },
    end() {},
  };
  proc.kill = () => {};
  proc.writes = writes;
  return proc;
}

test("Codex adapter initializes, acknowledges, unwraps thread id, and prompts", async () => {
  const proc = fakeProcess();
  const adapter = new CodexAdapter({ executable: "C:\\codex.exe", spawnFn: () => proc, fsImpl: { existsSync: () => true } });
  const events = [];
  adapter.on("event", (event) => events.push(event));
  await adapter.start({ cwd: "C:\\project" });
  assert.equal(proc.writes[0].method, "initialize");
  assert.equal(proc.writes[1].method, "initialized");
  const state = await adapter.sendCommand({ type: "get_state" });
  assert.equal(state.data.sessionFile, "codex-thread-1");
  await adapter.sendCommand({ type: "prompt", message: "hello" });
  const turn = proc.writes.find((message) => message.method === "turn/start");
  assert.equal(turn.params.threadId, "thread-1");
  assert.equal(turn.params.input[0].text, "hello");
  proc.stdout.emit("data", Buffer.from(JSON.stringify({ method: "message/delta", params: { text: "should-not-render" } }) + "\n"));
  proc.stdout.emit("data", Buffer.from(JSON.stringify({ method: "item/agentMessage/delta", params: { delta: "answer" } }) + "\n"));
  proc.stdout.emit("data", Buffer.from(JSON.stringify({ method: "turn/completed", params: {} }) + "\n"));
  assert.deepEqual(events.map((event) => event.type), ["message_start", "message_end", "agent_start", "message_update", "agent_end", "agent_settled"]);
  assert.equal(events[0].message.role, "user");
  assert.equal(events[0].message.content, "hello");
  assert.equal(events[3].assistantMessageEvent.delta, "answer");
  adapter.stop();
  proc.stdout.emit("data", Buffer.from(JSON.stringify({ method: "item/agentMessage/delta", params: { delta: "late" } }) + "\n"));
  assert.equal(events.length, 6);
});

test("Codex mirrors user image input in Pi events and app-server input", async () => {
  const proc = protocolProcess();
  const adapter = new CodexAdapter({ executable: "C:\\codex.exe", spawnFn: () => proc, fsImpl: { existsSync: () => true } });
  const events = [];
  adapter.on("event", (event) => events.push(event));
  await adapter.start({ cwd: "C:\\project" });
  await adapter.sendCommand({ type: "get_state" });
  await adapter.sendCommand({ type: "prompt", message: "look", images: [{ type: "image", data: "aGVsbG8=", mimeType: "image/png" }] });
  const user = events.find((event) => event.type === "message_start");
  assert.equal(user.message.content[0].text, "look");
  assert.equal(user.message.content[1].type, "image");
  const turn = proc.writes.find((item) => item.method === "turn/start");
  assert.deepEqual(turn.params.input, [
    { type: "text", text: "look" },
    { type: "image", url: "data:image/png;base64,aGVsbG8=" },
  ]);
  adapter.stop();
});

test("Codex sends the selected permission profile on thread and turn start", async () => {
  const proc = protocolProcess();
  const adapter = new CodexAdapter({
    executable: "C:\\codex.exe",
    permissionMode: "full-access",
    spawnFn: () => proc,
    fsImpl: { existsSync: () => true },
  });
  await adapter.start({ cwd: "C:\\project" });
  await adapter.sendCommand({ type: "get_state" });
  await adapter.sendCommand({ type: "prompt", message: "run" });
  const thread = proc.writes.find((item) => item.method === "thread/start");
  const turn = proc.writes.find((item) => item.method === "turn/start");
  assert.equal(thread.params.sandbox, "danger-full-access");
  assert.deepEqual(turn.params.sandboxPolicy, { type: "dangerFullAccess" });
  assert.equal(thread.params.approvalPolicy, "never");
  assert.equal(turn.params.approvalPolicy, "never");
  assert.match(thread.params.developerInstructions, /perform the requested changes directly/);
  adapter.stop();
});

test("Codex applies a runtime permission switch on the next turn", async () => {
  const proc = protocolProcess();
  const adapter = new CodexAdapter({ executable: "C:\\codex.exe", spawnFn: () => proc, fsImpl: { existsSync: () => true } });
  await adapter.start({ cwd: "C:\\project" });
  await adapter.sendCommand({ type: "get_state" });

  assert.equal(adapter.setPermissionMode("read-only"), "read-only");
  await adapter.sendCommand({ type: "prompt", message: "看" });
  const readonly = proc.writes.filter((item) => item.method === "turn/start").at(-1);
  assert.deepEqual(readonly.params.sandboxPolicy, { type: "readOnly" });
  assert.equal(readonly.params.approvalPolicy, "on-request");

  proc.stdout.emit("data", Buffer.from(JSON.stringify({ method: "turn/completed", params: {} }) + "\n"));
  assert.equal(adapter.setPermissionMode("full-access"), "full-access");
  await adapter.sendCommand({ type: "prompt", message: "改" });
  const full = proc.writes.filter((item) => item.method === "turn/start").at(-1);
  assert.deepEqual(full.params.sandboxPolicy, { type: "dangerFullAccess" });
  assert.equal(full.params.approvalPolicy, "never");
  adapter.stop();
});

test("Codex sends the Fast service tier on thread and turn start", async () => {
  const proc = protocolProcess();
  const adapter = new CodexAdapter({
    executable: "C:\\codex.exe",
    fastMode: true,
    spawnFn: () => proc,
    fsImpl: { existsSync: () => true },
  });
  await adapter.start({ cwd: "C:\\project" });
  await adapter.sendCommand({ type: "prompt", message: "fast" });
  const thread = proc.writes.find((item) => item.method === "thread/start");
  const turn = proc.writes.find((item) => item.method === "turn/start");
  assert.equal(thread.params.serviceTier, "priority");
  assert.equal(turn.params.serviceTier, "priority");
  adapter.setFastMode(false);
  proc.stdout.emit("data", Buffer.from(JSON.stringify({ method: "item/started", params: { item: { type: "agentMessage" } } }) + "\n"));
  const events = [];
  adapter.on("event", (event) => events.push(event));
  proc.stdout.emit("data", Buffer.from(JSON.stringify({ method: "item/completed", params: { item: {
    type: "agentMessage", text: "fast response", usage: { inputTokens: 100, cachedInputTokens: 40, outputTokens: 10 },
  } } }) + "\n"));
  const usage = events.find((event) => event.type === "message_end").message.usage;
  assert.equal(usage.serviceTier, "priority", "途中关闭 Fast 不改动当前回合计费");
  assert.equal(usage.input, 60);
  assert.equal(usage.cacheRead, 40);
  proc.stdout.emit("data", Buffer.from(JSON.stringify({ method: "turn/completed", params: {} }) + "\n"));
  adapter.setFastMode(false);
  await adapter.sendCommand({ type: "new_session" });
  const nextThread = proc.writes.filter((item) => item.method === "thread/start").at(-1);
  assert.equal(nextThread.params.serviceTier, null);
  adapter.stop();
});

test("Codex adds Windows UTF-8 file and stdout guidance", async () => {
  const proc = protocolProcess();
  const adapter = new CodexAdapter({
    executable: "C:\\codex.exe",
    platform: "win32",
    spawnFn: () => proc,
    fsImpl: { existsSync: () => true },
  });
  await adapter.start({ cwd: "C:\\project" });
  await adapter.sendCommand({ type: "prompt", message: "读取中文文件" });
  const thread = proc.writes.find((item) => item.method === "thread/start");
  assert.match(thread.params.developerInstructions, /Get-Content -Encoding UTF8/);
  assert.match(thread.params.developerInstructions, /Console\]::OutputEncoding/);
  assert.equal(thread.params.developerInstructions.includes(WINDOWS_TEXT_ENCODING_INSTRUCTIONS), true);
  adapter.stop();
});

test("Codex does not add Windows-only encoding guidance on non-Windows hosts", async () => {
  const proc = protocolProcess();
  const adapter = new CodexAdapter({
    executable: "/usr/local/bin/codex",
    platform: "linux",
    spawnFn: () => proc,
    fsImpl: { existsSync: () => true },
  });
  await adapter.start({ cwd: "/workspace" });
  await adapter.sendCommand({ type: "prompt", message: "read" });
  const thread = proc.writes.find((item) => item.method === "thread/start");
  assert.equal(thread.params.developerInstructions.includes(WINDOWS_TEXT_ENCODING_INSTRUCTIONS), false);
  adapter.stop();
});

test("a stale Codex process exit cannot clear a newer process", async () => {
  const processes = [];
  const adapter = new CodexAdapter({
    executable: "C:\\codex.exe",
    fsImpl: { existsSync: () => true },
    spawnFn: () => {
      const proc = fakeProcess();
      processes.push(proc);
      return proc;
    },
  });
  const exits = [];
  adapter.on("exit", (info) => exits.push(info));
  const first = adapter.start({ cwd: "C:\\project" });
  await first;
  const second = adapter.start({ cwd: "C:\\project" });
  await second;
  processes[0].emit("exit", 1, null);
  assert.equal(adapter.running, true);
  assert.equal(exits.length, 0);
  processes[1].emit("exit", 0, null);
  assert.equal(adapter.running, false);
  assert.equal(exits.length, 1);
});

function protocolProcess({ emptyRead = false } = {}) {
  const proc = new EventEmitter();
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  proc.writes = [];
  proc.stdin = {
    write(line, callback) {
      const message = JSON.parse(line);
      proc.writes.push(message);
      if (callback) callback();
      const response = (result, error) => setImmediate(() => proc.stdout.emit("data", Buffer.from(JSON.stringify({ id: message.id, ...(error ? { error } : { result }) }) + "\n")));
      if (message.method === "initialize") response({});
      else if (message.method === "thread/start") response({ thread: { id: "thr-1", name: "first" } });
      else if (message.method === "thread/read" && emptyRead) response(null, { code: -32600, message: "thread thr-1 is not materialized yet; includeTurns is unavailable before first user message" });
      else if (message.method === "thread/resume" || message.method === "thread/read" || message.method === "thread/fork") response({ thread: { id: message.method === "thread/fork" ? "thr-fork" : "thr-2", turns: [{ items: [{ type: "userMessage", content: [{ type: "text", text: "old" }] }, { type: "agentMessage", text: "answer" }] }] } });
      else if (message.method === "model/list") response({ data: [{ id: "gpt-5-codex", displayName: "GPT-5 Codex", supportedReasoningEfforts: ["low", "high"], isDefault: true }] });
      else if (message.method === "turn/start") response({ turn: { id: "turn-1" } });
      else if (message.method === "turn/interrupt") response({});
    },
    end() {},
  };
  proc.kill = () => {};
  return proc;
}

test("Codex get_state is idempotent and exposes model catalog", async () => {
  const proc = protocolProcess();
  const adapter = new CodexAdapter({ executable: "C:\\codex.exe", spawnFn: () => proc, fsImpl: { existsSync: () => true } });
  await adapter.start({ cwd: "C:\\project" });
  const first = await adapter.sendCommand({ type: "get_state" });
  const second = await adapter.sendCommand({ type: "get_state" });
  assert.equal(first.data.sessionFile, "codex-thr-1");
  assert.equal(second.data.sessionFile, first.data.sessionFile);
  assert.equal(proc.writes.filter((item) => item.method === "thread/start").length, 1);
  const models = await adapter.sendCommand({ type: "get_available_models" });
  assert.equal(models.data.models[0].id, "gpt-5-codex");
  assert.deepEqual((await adapter.sendCommand({ type: "get_available_thinking_levels" })).data.levels, ["low", "high"]);
  adapter.stop();
});

test("Codex exposes stable session metadata after the first prompt", async () => {
  const proc = protocolProcess();
  const adapter = new CodexAdapter({ executable: "C:\\codex.exe", spawnFn: () => proc, fsImpl: { existsSync: () => true } });
  await adapter.start({ cwd: "C:\\project" });
  await adapter.sendCommand({ type: "get_state" });
  assert.equal(adapter.getSessionMetadata().title, "first");
  assert.equal(adapter.getSessionMetadata().hasMessages, false);
  assert.equal(adapter.getSessionMetadata().named, false);

  await adapter.sendCommand({ type: "prompt", message: "remember this session" });
  const metadata = adapter.getSessionMetadata();
  assert.equal(metadata.file, "codex-thr-1");
  assert.equal(metadata.kernel, "codex");
  assert.equal(metadata.title, "first");
  adapter.stop();
});

test("Codex restores per-session model and thinking settings", async () => {
  const proc = protocolProcess();
  const adapter = new CodexAdapter({ executable: "C:\\codex.exe", spawnFn: () => proc, fsImpl: { existsSync: () => true } });
  await adapter.start({ cwd: "C:\\project" });
  await adapter.sendCommand({ type: "get_state" });
  await adapter.sendCommand({ type: "switch_session", sessionPath: "codex-thr-2", model: { id: "gpt-target", name: "Target", provider: "openai-codex" }, thinkingLevel: "high" });
  const state = await adapter.sendCommand({ type: "get_state" });
  assert.equal(state.data.model.id, "gpt-target");
  assert.equal(state.data.thinkingLevel, "high");
  adapter.stop();
});

test("Codex keeps the selected model and thinking level when creating a new session", async () => {
  const proc = protocolProcess();
  const adapter = new CodexAdapter({ executable: "C:\\codex.exe", spawnFn: () => proc, fsImpl: { existsSync: () => true } });
  await adapter.start({ cwd: "C:\\project" });
  await adapter.sendCommand({ type: "get_state" });
  await adapter.sendCommand({ type: "set_model", provider: "openai-codex", modelId: "gpt-target" });
  await adapter.sendCommand({ type: "set_thinking_level", level: "high" });
  await adapter.sendCommand({ type: "new_session" });
  const state = await adapter.sendCommand({ type: "get_state" });
  assert.equal(state.data.model.id, "gpt-target");
  assert.equal(state.data.thinkingLevel, "high");
  adapter.stop();
});

test("Codex thread history retains command and file operations", () => {
  const messages = messagesFromThread({ turns: [{ items: [
    { type: "userMessage", content: [{ type: "text", text: "inspect" }] },
    { type: "commandExecution", id: "cmd-1", command: "git status", cwd: "C:\\project", aggregatedOutput: "clean", exitCode: 0, status: "completed" },
    { type: "fileChange", id: "change-1", kind: "edit", path: "src/app.js", changes: [{ path: "src/app.js", diff: "@@ -1 +1 @@" }], status: "completed" },
  ] }] });
  assert.equal(messages[1].role, "toolResult");
  assert.equal(messages[1].toolName, "bash");
  assert.equal(messages[1].args.command, "git status");
  assert.equal(messages[2].toolName, "edit");
  assert.equal(messages[2].args.path, "src/app.js");
  assert.equal(messages[2].args.patch, "@@ -1 +1 @@");
  assert.equal(messages[2].details.patch, "@@ -1 +1 @@");
});

test("Codex live command events use Pi tool cards and remain in the turn transcript", async () => {
  const proc = protocolProcess();
  const adapter = new CodexAdapter({ executable: "C:\\codex.exe", spawnFn: () => proc, fsImpl: { existsSync: () => true } });
  const events = [];
  adapter.on("event", (event) => events.push(event));
  await adapter.start({ cwd: "C:\\project" });
  await adapter.sendCommand({ type: "get_state" });
  await adapter.sendCommand({ type: "prompt", message: "run checks" });
  proc.stdout.emit("data", Buffer.from(JSON.stringify({ method: "item/started", params: {
    item: { type: "commandExecution", id: "cmd-1", command: "npm test", cwd: "C:\\project" },
  } }) + "\n"));
  proc.stdout.emit("data", Buffer.from(JSON.stringify({ method: "item/commandExecution/outputDelta", params: { itemId: "cmd-1", delta: "ok" } }) + "\n"));
  proc.stdout.emit("data", Buffer.from(JSON.stringify({ method: "item/completed", params: {
    item: { type: "commandExecution", id: "cmd-1", command: "npm test", cwd: "C:\\project", aggregatedOutput: "ok", exitCode: 0, status: "completed" },
  } }) + "\n"));
  proc.stdout.emit("data", Buffer.from(JSON.stringify({ method: "turn/completed", params: {} }) + "\n"));
  const start = events.find((event) => event.type === "tool_execution_start");
  const end = events.find((event) => event.type === "tool_execution_end");
  const settled = events.find((event) => event.type === "agent_end");
  assert.equal(start.toolName, "bash");
  assert.equal(start.args.command, "npm test");
  assert.equal(end.toolCallId, "cmd-1");
  assert.equal(settled.messages.some((message) => message.role === "toolResult" && message.toolName === "bash"), true);
  adapter.stop();
});

test("Codex item lifecycle notifications do not masquerade as text deltas", async () => {
  const proc = protocolProcess();
  const adapter = new CodexAdapter({ executable: "C:\\codex.exe", spawnFn: () => proc, fsImpl: { existsSync: () => true } });
  const events = [];
  adapter.on("event", (event) => events.push(event));
  await adapter.start({ cwd: "C:\\project" });
  await adapter.sendCommand({ type: "get_state" });
  await adapter.sendCommand({ type: "prompt", message: "do the work" });
  proc.stdout.emit("data", Buffer.from(JSON.stringify({ method: "item/started", params: {
    item: { type: "agentMessage", id: "msg-1", text: "preamble", phase: "commentary" },
  } }) + "\n"));
  proc.stdout.emit("data", Buffer.from(JSON.stringify({ method: "item/completed", params: {
    item: { type: "agentMessage", id: "msg-1", text: "preamble", phase: "commentary" },
  } }) + "\n"));
  assert.deepEqual(events.filter((event) => event.type === "message_update"), []);
  assert.equal(events.filter((event) => event.type === "message_start").length, 2);
  assert.equal(events.filter((event) => event.type === "message_end").length, 2);
  adapter.stop();
});

test("Codex keeps commentary and final agent messages in separate items", async () => {
  const proc = protocolProcess();
  const adapter = new CodexAdapter({ executable: "C:\\codex.exe", spawnFn: () => proc, fsImpl: { existsSync: () => true } });
  await adapter.start({ cwd: "C:\\project" });
  await adapter.sendCommand({ type: "get_state" });
  await adapter.sendCommand({ type: "prompt", message: "do the work" });
  const emit = (method, params) => proc.stdout.emit("data", Buffer.from(JSON.stringify({ method, params }) + "\n"));
  emit("item/started", { item: { type: "agentMessage", id: "commentary-1", phase: "commentary" } });
  emit("item/agentMessage/delta", { itemId: "commentary-1", delta: "我先检查" });
  emit("item/completed", { item: { type: "agentMessage", id: "commentary-1", phase: "commentary", text: "我先检查" } });
  emit("item/started", { item: { type: "agentMessage", id: "final-1", phase: "final_answer" } });
  emit("item/agentMessage/delta", { itemId: "final-1", delta: "已完成修复" });
  emit("item/completed", { item: { type: "agentMessage", id: "final-1", phase: "final_answer", text: "已完成修复" } });
  assert.deepEqual(adapter.messages.filter((message) => message.role === "assistant").map((message) => message.content), [
    "我先检查",
    "已完成修复",
  ]);
  adapter.stop();
});

test("Codex treats an unmaterialized new thread as empty history", async () => {
  const proc = protocolProcess({ emptyRead: true });
  const adapter = new CodexAdapter({ executable: "C:\\codex.exe", spawnFn: () => proc, fsImpl: { existsSync: () => true } });
  await adapter.start({ cwd: "C:\\project" });
  const history = await adapter.sendCommand({ type: "get_messages" });
  assert.deepEqual(history, { type: "response", success: true, data: { messages: [] } });
  adapter.stop();
});

test("Codex resumes sessions and interrupts the active turn with its turn id", async () => {
  const proc = protocolProcess();
  const adapter = new CodexAdapter({ executable: "C:\\codex.exe", spawnFn: () => proc, fsImpl: { existsSync: () => true } });
  await adapter.start({ cwd: "C:\\project" });
  await adapter.sendCommand({ type: "get_state" });
  await adapter.sendCommand({ type: "switch_session", sessionPath: "codex-thr-2" });
  const history = await adapter.sendCommand({ type: "get_messages" });
  assert.deepEqual(history.data.messages, [{ role: "user", content: "old" }, { role: "assistant", content: "answer" }]);
  await adapter.sendCommand({ type: "prompt", message: "continue" });
  await adapter.sendCommand({ type: "abort" });
  const interrupt = proc.writes.find((item) => item.method === "turn/interrupt");
  assert.deepEqual(interrupt.params, { threadId: "thr-2", turnId: "turn-1" });
  adapter.stop();
});

test("Codex approval requests are surfaced as UI and answered on the JSON-RPC wire", async () => {
  const proc = protocolProcess();
  const adapter = new CodexAdapter({ executable: "C:\\codex.exe", spawnFn: () => proc, fsImpl: { existsSync: () => true } });
  const events = [];
  adapter.on("event", (event) => events.push(event));
  await adapter.start({ cwd: "C:\\project" });
  await adapter.sendCommand({ type: "get_state" });
  proc.stdout.emit("data", Buffer.from(JSON.stringify({
    jsonrpc: "2.0",
    id: 77,
    method: "item/commandExecution/requestApproval",
    params: { command: "npm test", cwd: "C:\\project", reason: "run checks" },
  }) + "\n"));
  const request = events.find((event) => event.type === "extension_ui_request");
  assert.equal(request.method, "confirm");
  await adapter.sendCommand({ type: "extension_ui_response", id: request.id, confirmed: true });
  const response = proc.writes.find((item) => item.id === 77 && item.result);
  assert.deepEqual(response.result, { decision: "accept" });
  proc.stdout.emit("data", Buffer.from(JSON.stringify({
    jsonrpc: "2.0",
    id: 78,
    method: "item/permissions/requestApproval",
    params: { permissions: { fileSystem: { write: ["C:\\project"] } } },
  }) + "\n"));
  const permission = events.filter((event) => event.type === "extension_ui_request").at(-1);
  await adapter.sendCommand({ type: "extension_ui_response", id: permission.id, confirmed: true });
  assert.deepEqual(proc.writes.find((item) => item.id === 78 && item.result).result, {
    scope: "turn",
    permissions: { fileSystem: { write: ["C:\\project"] } },
  });
  adapter.stop();
});
