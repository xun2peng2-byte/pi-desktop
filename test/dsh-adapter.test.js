"use strict";

// DshAcpAdapter 的契约测试：假进程回放 docs/dsh-harness/design.html 附录里的真实 ACP 帧。
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const { DshAcpAdapter } = require("../src/main/dsh-adapter");
const { kernelForVirtualSession, virtualSessionFile, parseKernelVersion, versionAtLeast } = require("../src/main/agent-kernels");

// 探针实测的 configOptions 形状：model 是分组的 select，值是 ["provider","model"] JSON 串。
const CONFIG_OPTIONS = [
  {
    id: "model",
    category: "model",
    type: "select",
    currentValue: JSON.stringify(["deepseek-official", "deepseek-v4-flash"]),
    options: [{
      group: "deepseek-official",
      name: "DeepSeek",
      options: [
        { value: JSON.stringify(["deepseek-official", "deepseek-v4-flash"]), name: "deepseek-v4-flash" },
        { value: JSON.stringify(["deepseek-official", "deepseek-flash"]), name: "DeepSeek-V41-Flash" },
      ],
    }],
  },
  {
    id: "reasoning_effort",
    category: "thought_level",
    type: "select",
    currentValue: "high",
    options: [{ value: "off" }, { value: "low" }, { value: "high" }, { value: "max" }],
  },
];

function fakeDsh({ protocolVersion = 1, version = "0.1.5-rc.2" } = {}) {
  const proc = new EventEmitter();
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  const writes = [];
  const pendingPrompts = [];
  let sessionSeq = 0;
  const send = (message) => setImmediate(() => proc.stdout.emit("data", Buffer.from(`${JSON.stringify(message)}\n`)));
  proc.stdin = {
    write(line, callback) {
      const message = JSON.parse(line);
      writes.push(message);
      if (callback) callback();
      if (message.id == null) return; // 通知（session/cancel）
      const respond = (result) => send({ jsonrpc: "2.0", id: message.id, result });
      if (message.method === "initialize") {
        respond({ protocolVersion, agentInfo: { name: "deepseek-harness-acp", version: "0.0.1" }, agentCapabilities: { promptCapabilities: { image: false } } });
      } else if (message.method === "session/new") {
        sessionSeq += 1;
        respond({ sessionId: `session-${sessionSeq}`, configOptions: CONFIG_OPTIONS });
      } else if (message.method === "session/resume") {
        respond({ sessionId: message.params.sessionId, configOptions: CONFIG_OPTIONS });
      } else if (message.method === "session/set_config_option") {
        respond({ configOptions: CONFIG_OPTIONS });
      } else if (message.method === "session/prompt") {
        pendingPrompts.push(message);
      } else {
        respond({});
      }
    },
    end() {},
  };
  proc.kill = () => { proc.killed = true; };
  proc.writes = writes;
  proc.pendingPrompts = pendingPrompts;
  proc.pushUpdate = (update) => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "session-1", update } });
  proc.finishPrompt = (stopReason = "end_turn") => {
    const message = pendingPrompts.shift();
    send({ jsonrpc: "2.0", id: message.id, result: { stopReason } });
  };
  proc.failPrompt = (message = "turn failed") => {
    const request = pendingPrompts.shift();
    send({ jsonrpc: "2.0", id: request.id, error: { code: -32000, message } });
  };
  proc.requestPermission = (id) => send({
    jsonrpc: "2.0",
    id,
    method: "session/request_permission",
    params: {
      sessionId: "session-1",
      toolCall: { toolCallId: "call-1", title: "bash", rawInput: { command: "rm -rf build" } },
      options: [
        { optionId: "allow-once", name: "允许一次", kind: "allow_once" },
        { optionId: "reject-once", name: "拒绝", kind: "reject_once" },
      ],
    },
  });
  proc.serverResponses = () => writes.filter((message) => message.id != null && !message.method);
  proc.version = version;
  return proc;
}

function createAdapter(overrides = {}) {
  const proc = overrides.proc || fakeDsh();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-adapter-"));
  const adapter = new DshAcpAdapter({
    executable: process.execPath,
    spawnFn: () => proc,
    fsImpl: fs,
    historyDir: dir,
    execFileImpl: (_file, _args, _options, callback) => callback(null, `${proc.version}\n`, ""),
    ...overrides.options,
  });
  return { adapter, proc, dir };
}

async function tick() {
  for (let index = 0; index < 8; index += 1) await new Promise((resolve) => setImmediate(resolve));
}

async function waitFor(predicate) {
  for (let index = 0; index < 40; index += 1) {
    if (predicate()) return;
    await tick();
  }
  throw new Error("条件未达成");
}

test("start 握手后建会话拿到 dsh 会话 id、模型与推理档位", async () => {
  const { adapter, proc, dir } = createAdapter();
  const events = [];
  adapter.on("event", (event) => events.push(event));

  await adapter.start({ cwd: "/project" });
  assert.equal(proc.writes[0].method, "initialize");
  assert.equal(proc.writes[0].params.protocolVersion, 1);
  assert.equal(proc.writes[0].params.clientCapabilities.fs.readTextFile, false);

  const state = await adapter.sendCommand({ type: "get_state" });
  const created = proc.writes.find((message) => message.method === "session/new");
  assert.deepEqual(created.params, { cwd: "/project", mcpServers: [] });
  assert.equal(state.data.sessionFile, "dsh-session-1");
  assert.deepEqual(state.data.model, { provider: "deepseek-official", id: "deepseek-v4-flash", name: "deepseek-v4-flash", reasoning: true });
  assert.equal(state.data.thinkingLevel, "high");

  const models = await adapter.sendCommand({ type: "get_available_models" });
  assert.deepEqual(models.data.models.map((model) => `${model.provider}/${model.id}`), [
    "deepseek-official/deepseek-v4-flash",
    "deepseek-official/deepseek-flash",
  ]);
  // 分组名是给人看的供应商显示名（model 选项的 group.name），provider 仍是分组 id
  assert.equal(models.data.models[0].providerName, "DeepSeek");

  const levels = await adapter.sendCommand({ type: "get_available_thinking_levels" });
  assert.deepEqual(levels.data.levels, ["off", "low", "high", "max"]);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("一轮 prompt 把 ACP 通知翻译成 pi 事件，并写入历史镜像", async () => {
  const { adapter, proc, dir } = createAdapter();
  const events = [];
  adapter.on("event", (event) => events.push(event));
  await adapter.start({ cwd: "/project" });
  await adapter.sendCommand({ type: "get_state" });

  const prompt = adapter.sendCommand({ type: "prompt", message: "运行 ls package.json" });
  await waitFor(() => proc.pendingPrompts.length === 1);
  const promptRequest = proc.writes.find((message) => message.method === "session/prompt");
  assert.deepEqual(promptRequest.params.prompt, [{ type: "text", text: "运行 ls package.json" }]);

  proc.pushUpdate({ sessionUpdate: "usage_update", used: 7710, size: 1000000 });
  proc.pushUpdate({ sessionUpdate: "tool_call", toolCallId: "call_00_9Tsm", title: "bash", kind: "other", status: "in_progress", rawInput: { command: "ls package.json" } });
  proc.pushUpdate({
    sessionUpdate: "tool_call_update",
    toolCallId: "call_00_9Tsm",
    status: "completed",
    content: [{ type: "content", content: { type: "text", text: "package.json\n" } }],
  });
  proc.pushUpdate({ sessionUpdate: "agent_message_chunk", messageId: "c5758cb2", content: { type: "text", text: "输出原样如下：\n\n```\npackage.json\n```" } });
  proc.pushUpdate({ sessionUpdate: "usage_update", used: 7742, size: 1000000 });
  proc.finishPrompt("end_turn");
  await prompt;
  await tick();

  // 工具调用先开一条助手消息；工具结果之后模型的下一次输出是新的助手消息（pi 的结构）。
  assert.deepEqual(events.map((event) => event.type), [
    "message_start",
    "message_end",
    "agent_start",
    "message_start",
    "tool_execution_start",
    "tool_execution_end",
    "message_end",
    "message_start",
    "message_update",
    "message_end",
    "agent_end",
    "agent_settled",
  ]);
  assert.equal(events[0].message.role, "user");
  assert.equal(events[3].message.role, "assistant");
  assert.equal(events[4].toolName, "bash");
  assert.deepEqual(events[4].args, { command: "ls package.json" });
  assert.equal(events[5].result.output, "package.json\n");
  assert.equal(events[5].isError, false);
  assert.equal(events[6].message.stopReason, "toolUse");
  assert.equal(events[8].assistantMessageEvent.delta, "输出原样如下：\n\n```\npackage.json\n```");
  assert.equal(events[8].assistantMessageEvent.contentIndex, 0);
  assert.equal(events[9].message.stopReason, "stop");
  assert.equal(events[10].messages.at(-1).role, "assistant");
  assert.equal(events[10].messages.at(-2).role, "toolResult");
  assert.equal(events[10].messages[1].stopReason, "toolUse");

  const stats = await adapter.sendCommand({ type: "get_session_stats" });
  assert.equal(stats.data.contextUsage.percent, 0.8);
  assert.equal(stats.data.contextUsage.contextWindow, 1000000);

  const mirror = path.join(dir, "session-1.jsonl");
  const lines = fs.readFileSync(mirror, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(lines.map((entry) => entry.message.role), ["user", "assistant", "toolResult", "assistant"]);
  assert.equal(lines[1].message.content[0].type, "toolCall");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("模型与推理档位通过 set_config_option 下发，取消走 session/cancel 通知", async () => {
  const { adapter, proc, dir } = createAdapter();
  await adapter.start({ cwd: "/project" });
  await adapter.sendCommand({ type: "get_state" });

  const applied = await adapter.sendCommand({ type: "set_model", provider: "deepseek-official", modelId: "deepseek-flash" });
  const modelCall = proc.writes.filter((message) => message.method === "session/set_config_option" && message.params.configId === "model").at(-1);
  assert.equal(modelCall.params.configId, "model");
  // set_model 之后同时重发推理档位：dsh 会话级配置项必须与桌面端显示保持一致。
  assert.equal(proc.writes.filter((message) => message.method === "session/set_config_option").at(-1).params.configId, "reasoning_effort");
  assert.equal(modelCall.params.value, JSON.stringify(["deepseek-official", "deepseek-flash"]));
  assert.equal(applied.data.id, "deepseek-flash");

  const effort = await adapter.sendCommand({ type: "set_thinking_level", level: "max" });
  assert.equal(effort.data.thinkingLevel, "max");
  assert.equal(proc.writes.filter((message) => message.method === "session/set_config_option").at(-1).params.configId, "reasoning_effort");

  const cycled = await adapter.sendCommand({ type: "cycle_thinking_level" });
  assert.equal(cycled.data.thinkingLevel, "off"); // max 之后回卷

  const prompt = adapter.sendCommand({ type: "prompt", message: "长任务" });
  await waitFor(() => proc.pendingPrompts.length === 1);
  const aborted = await adapter.sendCommand({ type: "abort" });
  assert.equal(aborted.success, true);
  const cancel = proc.writes.find((message) => message.method === "session/cancel");
  assert.equal(cancel.id, undefined); // ACP 里取消是通知
  assert.equal(cancel.params.sessionId, "session-1");
  proc.finishPrompt("cancelled");
  await prompt;
  fs.rmSync(dir, { recursive: true, force: true });
});

test("恢复会话必须显式重发模型，并从镜像回放历史", async () => {
  const { adapter, proc, dir } = createAdapter();
  await adapter.start({ cwd: "/project" });
  await adapter.sendCommand({ type: "get_state" });
  fs.writeFileSync(
    path.join(dir, "session-9.jsonl"),
    `${JSON.stringify({ type: "message", message: { role: "user", content: "之前的问题" } })}\n`,
    "utf8"
  );

  const resumed = await adapter.sendCommand({
    type: "switch_session",
    sessionPath: "dsh-session-9",
    model: { provider: "deepseek-official", id: "deepseek-flash", name: "DeepSeek-V41-Flash" },
    thinkingLevel: "low",
  });
  assert.equal(resumed.data.sessionFile, "dsh-session-9");
  assert.equal(proc.writes.filter((message) => message.method === "session/resume").at(-1).params.sessionId, "session-9");
  const modelCalls = proc.writes.filter((message) => message.method === "session/set_config_option" && message.params.configId === "model");
  assert.equal(modelCalls.at(-1).params.value, JSON.stringify(["deepseek-official", "deepseek-flash"]));

  const messages = await adapter.sendCommand({ type: "get_messages" });
  assert.deepEqual(messages.data.messages.map((message) => message.content), ["之前的问题"]);
  assert.equal((await adapter.sendCommand({ type: "get_state" })).data.messageCount, 1);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("权限请求转成扩展 UI 选择框，选择结果回成 ACP outcome", async () => {
  const { adapter, proc, dir } = createAdapter();
  const events = [];
  adapter.on("event", (event) => events.push(event));
  await adapter.start({ cwd: "/project" });
  await adapter.sendCommand({ type: "get_state" });

  const prompt = adapter.sendCommand({ type: "prompt", message: "清理构建产物" });
  await waitFor(() => proc.pendingPrompts.length === 1);
  proc.requestPermission("wire-7");
  await tick();
  const request = events.find((event) => event.type === "extension_ui_request");
  assert.equal(request.method, "select");
  assert.deepEqual(request.options, ["允许一次", "拒绝"]);
  assert.match(request.message, /rm -rf build/);

  await adapter.sendCommand({ type: "extension_ui_response", id: request.id, value: "允许一次" });
  await tick();
  const reply = proc.serverResponses().at(-1);
  assert.deepEqual(reply.result, { outcome: { outcome: "selected", optionId: "allow-once" } });

  proc.finishPrompt("end_turn");
  await prompt;
  fs.rmSync(dir, { recursive: true, force: true });
});

test("完全访问模式下自动放行权限请求", async () => {
  const { adapter, proc, dir } = createAdapter({ options: { permissionMode: "full-access" } });
  await adapter.start({ cwd: "/project" });
  await adapter.sendCommand({ type: "get_state" });
  proc.requestPermission("wire-9");
  await tick();
  const reply = proc.serverResponses().at(-1);
  assert.deepEqual(reply.result, { outcome: { outcome: "selected", optionId: "allow-once" } });
  fs.rmSync(dir, { recursive: true, force: true });
});

test("setPermissionMode 运行中切换档位：询问 ⇄ 自动放行，无需重启进程", async () => {
  const { adapter, proc, dir } = createAdapter();
  const events = [];
  adapter.on("event", (event) => events.push(event));
  await adapter.start({ cwd: "/project" });
  await adapter.sendCommand({ type: "get_state" });

  // 默认工作区：权限请求转成扩展 UI 选择框，用户作答后才回 ACP outcome。
  proc.requestPermission("wire-switch-1");
  await tick();
  const request = events.find((event) => event.type === "extension_ui_request");
  assert.ok(request, "工作区模式必须把权限请求转给用户");
  assert.equal(proc.serverResponses().length, 0);
  await adapter.sendCommand({ type: "extension_ui_response", id: request.id, value: "拒绝" });
  await tick();
  assert.deepEqual(proc.serverResponses().at(-1).result, { outcome: { outcome: "selected", optionId: "reject-once" } });

  // 切到完全访问：同样的请求直接放行，不再产生 UI 选择框。
  assert.equal(adapter.setPermissionMode("full-access"), "full-access");
  const before = events.length;
  proc.requestPermission("wire-switch-2");
  await tick();
  assert.equal(events.slice(before).some((event) => event.type === "extension_ui_request"), false);
  assert.deepEqual(proc.serverResponses().at(-1).result, { outcome: { outcome: "selected", optionId: "allow-once" } });

  // 切回工作区：重新转给用户。
  assert.equal(adapter.setPermissionMode("workspace"), "workspace");
  proc.requestPermission("wire-switch-3");
  await tick();
  assert.ok(events.slice(before).some((event) => event.type === "extension_ui_request"));
  // 切档位不重启进程：还是同一个 dsh 会话句柄。
  assert.equal(adapter.running, true);
  assert.equal(proc.killed, undefined);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("协议版本与版本门槛不匹配时拒绝启动", async () => {
  const { adapter, proc, dir } = createAdapter({ proc: fakeDsh({ protocolVersion: 2 }) });
  await assert.rejects(() => adapter.start({ cwd: "/project" }), /协议版本不匹配/);
  assert.equal(proc.killed, true);
  fs.rmSync(dir, { recursive: true, force: true });

  const stale = createAdapter({ proc: fakeDsh({ version: "0.1.4" }) });
  await assert.rejects(() => stale.adapter.start({ cwd: "/project" }), /版本过低或无法识别/);
  fs.rmSync(stale.dir, { recursive: true, force: true });
});

test("图片附件按 ACP 能力显式拒绝，不静默丢弃", async () => {
  const { adapter, proc, dir } = createAdapter();
  await adapter.start({ cwd: "/project" });
  await adapter.sendCommand({ type: "get_state" });
  await assert.rejects(
    () => adapter.sendCommand({ type: "prompt", message: "看图", images: [{ data: "aGVsbG8=", mimeType: "image/png" }] }),
    /暂不支持图片输入/
  );
  assert.equal(proc.pendingPrompts.length, 0);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("一轮失败以「本轮出错」收尾：留在会话里，且不当作未送达消息", async () => {
  const { adapter, proc, dir } = createAdapter();
  const events = [];
  adapter.on("event", (event) => events.push(event));
  await adapter.start({ cwd: "/project" });
  await adapter.sendCommand({ type: "get_state" });
  const prompt = adapter.sendCommand({ type: "prompt", message: "会失败" });
  await waitFor(() => proc.pendingPrompts.length === 1);
  proc.failPrompt("llm-deepseek: no API key for provider route \"deepseek-official\"");
  const response = await prompt;
  await tick();
  // 命令级 success 必须为真：渲染层把 success:false 的 prompt 视为未送达并重发。
  assert.equal(response.success, true);
  assert.equal(response.data.stopReason, "error");
  assert.match(response.error, /no API key/);
  const end = events.find((event) => event.type === "agent_end");
  assert.match(end.error, /no API key/);
  assert.equal(events.at(-1).type, "agent_settled");
  const errorMessage = events.find((event) => event.type === "message_end" && event.message.stopReason === "error");
  assert.match(errorMessage.message.errorMessage, /no API key/);
  const mirror = fs.readFileSync(path.join(dir, "session-1.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(mirror.map((entry) => entry.message.role), ["user", "assistant"]);
  assert.equal(mirror[1].message.stopReason, "error");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("虚拟会话命名空间与版本比较是纯函数", () => {
  assert.equal(virtualSessionFile("dsh", "abc"), "dsh-abc");
  assert.equal(kernelForVirtualSession("dsh-abc"), "dsh");
  assert.equal(kernelForVirtualSession("codex-1"), "codex");
  assert.equal(kernelForVirtualSession("/sessions/s1.jsonl"), null);
  assert.deepEqual(parseKernelVersion("0.1.5-rc.2"), [0, 1, 5]);
  assert.equal(versionAtLeast("0.1.5-rc.2", "0.1.5"), true);
  assert.equal(versionAtLeast("0.1.4", "0.1.5"), false);
  assert.equal(versionAtLeast("1.0.0", "0.1.5"), true);
});
