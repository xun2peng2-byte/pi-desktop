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

function fakeDsh({ protocolVersion = 1, version = "0.1.5-rc.2", image = false } = {}) {
  const proc = new EventEmitter();
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  const writes = [];
  const pendingPrompts = [];
  let sessionSeq = 0;
  let configOptions = structuredClone(CONFIG_OPTIONS);
  const send = (message) => setImmediate(() => proc.stdout.emit("data", Buffer.from(`${JSON.stringify(message)}\n`)));
  proc.stdin = {
    write(line, callback) {
      const message = JSON.parse(line);
      writes.push(message);
      if (callback) callback();
      if (message.id == null) return; // 通知（session/cancel）
      const respond = (result) => send({ jsonrpc: "2.0", id: message.id, result });
      if (message.method === "initialize") {
        respond({ protocolVersion, agentInfo: { name: "deepseek-harness-acp", version: "0.0.1" }, agentCapabilities: { promptCapabilities: { image } } });
      } else if (message.method === "session/new") {
        sessionSeq += 1;
        configOptions = structuredClone(CONFIG_OPTIONS);
        respond({ sessionId: `session-${sessionSeq}`, configOptions });
      } else if (message.method === "session/resume") {
        configOptions = structuredClone(CONFIG_OPTIONS);
        respond({ sessionId: message.params.sessionId, configOptions });
      } else if (message.method === "session/set_config_option") {
        if (proc.rejectConfig) {
          send({ jsonrpc: "2.0", id: message.id, error: { code: -32602, message: "configuration rejected" } });
          return;
        }
        if (message.params.configId === "model" && proc.modelConfigOptions) configOptions = proc.modelConfigOptions;
        configOptions = configOptions.map((option) => option.id === message.params.configId
          ? { ...option, currentValue: message.params.value } : option);
        respond({ configOptions });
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
  const dir = fs.mkdtempSync(path.join(process.env.PI_TEST_ROOT || os.tmpdir(), "dsh-adapter-"));
  const adapter = new DshAcpAdapter({
    executable: process.execPath,
    spawnFn: () => proc,
    fsImpl: fs,
    historyDir: dir,
    execFileImpl: (_file, _args, _options, callback) => callback(null, `${proc.version}\n`, ""),
    prepareConfig: () => ({ launchArgs: ["--profile", "acp"], selection: null, dispose() {} }),
    ...overrides.options,
  });
  return { adapter, proc, dir };
}

async function tick() {
  for (let index = 0; index < 8; index += 1) await new Promise((resolve) => setImmediate(resolve));
}

/** prompt 受理即返回，本轮结局只在事件流里：等 agent_settled。 */
function settled(adapter) {
  return new Promise((resolve) => {
    const onEvent = (event) => {
      if (event.type !== "agent_settled") return;
      adapter.off("event", onEvent);
      resolve(event);
    };
    adapter.on("event", onEvent);
  });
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

test("prompt 受理即返回：运行中可读快照，已结束的消息即时落镜像", async (t) => {
  const { adapter, proc, dir } = createAdapter();
  t.after(() => { adapter.stop(); fs.rmSync(dir, { recursive: true, force: true }); });
  await adapter.start({ cwd: "/project" });
  await adapter.sendCommand({ type: "get_state" });
  const mirror = () => fs.readFileSync(path.join(dir, "session-1.jsonl"), "utf8").trim().split("\n")
    .map((line) => JSON.parse(line).message.role);

  // 不等 session/prompt 的响应（整轮结束才回）就应答，频道操作队列不被整轮占住。
  const response = await adapter.sendCommand({ type: "prompt", message: "长任务" });
  assert.equal(response.success, true);
  assert.equal(adapter.turnActive, true);
  assert.equal((await adapter.sendCommand({ type: "get_state" })).data.isStreaming, true);
  assert.deepEqual(mirror(), ["user"]);

  await waitFor(() => proc.pendingPrompts.length === 1);
  proc.pushUpdate({ sessionUpdate: "tool_call", toolCallId: "t1", title: "bash", rawInput: { command: "ls" } });
  proc.pushUpdate({ sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed",
    content: [{ type: "content", content: { type: "text", text: "a\n" } }] });
  proc.pushUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "进行中" } });
  await waitFor(() => adapter.activeAssistant && adapter.activeAssistant.content.length === 1);

  // 快照与 pi 一致：不含仍在输出的助手段（中途切回靠后续增量 + message_end 补齐，不重复渲染）。
  const snapshot = (await adapter.sendCommand({ type: "get_messages" })).data.messages;
  assert.deepEqual(snapshot.map((message) => message.role), ["user", "assistant", "toolResult"]);
  assert.deepEqual(mirror(), ["user", "assistant", "toolResult"]);

  const done = settled(adapter);
  proc.finishPrompt();
  await done;
  assert.deepEqual(mirror(), ["user", "assistant", "toolResult", "assistant"]);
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

test("图片附件按真实 ACP 能力发送，并在历史中保留原图", async (t) => {
  const { adapter, proc, dir } = createAdapter({ proc: fakeDsh({ image: true }) });
  t.after(() => { adapter.stop(); fs.rmSync(dir, { recursive: true, force: true }); });
  await adapter.start({ cwd: "/project" });
  const state = await adapter.sendCommand({ type: "get_state" });
  assert.equal(state.data.promptCapabilities.image, true);
  const image = { type: "image", data: "aGVsbG8=", mimeType: "image/png" };
  const prompt = adapter.sendCommand({ type: "prompt", message: "看图", images: [image] });
  await waitFor(() => proc.pendingPrompts.length === 1);
  assert.deepEqual(proc.pendingPrompts[0].params.prompt, [{ type: "text", text: "看图" }, image]);
  proc.finishPrompt();
  await prompt;
  const history = (await adapter.sendCommand({ type: "get_messages" })).data.messages;
  assert.deepEqual(history[0].content, [{ type: "text", text: "看图" }, image]);
  const mirror = JSON.parse(fs.readFileSync(path.join(dir, "session-1.jsonl"), "utf8").trim());
  assert.deepEqual(mirror.message.content, history[0].content);
});

test("文本 DSH 路由通过已配置识图服务接力，原图不丢、不改会话模型", async (t) => {
  const calls = [];
  const { adapter, proc, dir } = createAdapter({ options: {
    describePromptImages: async (...args) => {
      calls.push(args);
      return { ok: true, description: "截图显示权限错误", providerId: "vision", modelId: "fixture" };
    },
  } });
  t.after(() => { adapter.stop(); fs.rmSync(dir, { recursive: true, force: true }); });
  await adapter.start({ cwd: "/project" });
  const images = [{ data: "aGVsbG8=", mimeType: "image/png" }];
  const prompt = adapter.sendCommand({ type: "prompt", message: "怎么修复？", images });
  await waitFor(() => proc.pendingPrompts.length === 1);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0][2], { sessionId: "session-1", sessionKey: "dsh-session-1" });
  const blocks = proc.pendingPrompts[0].params.prompt;
  assert.equal(blocks.length, 1);
  assert.match(blocks[0].text, /怎么修复？[\s\S]*vision\/fixture[\s\S]*权限错误/);
  proc.finishPrompt();
  await prompt;
  assert.equal(adapter.messages[0].content[1].data, images[0].data);
  assert.equal(adapter.model.id, "deepseek-v4-flash");
});

test("识图失败明确结束本轮，不静默丢图或向文本 ACP 发送图片", async (t) => {
  const { adapter, proc, dir } = createAdapter({ options: {
    describePromptImages: async () => ({ ok: false, error: "未配置识图模型" }),
  } });
  t.after(() => { adapter.stop(); fs.rmSync(dir, { recursive: true, force: true }); });
  await adapter.start({ cwd: "/project" });
  const done = settled(adapter);
  const result = await adapter.sendCommand({ type: "prompt", message: "看图", images: [{ data: "aGVsbG8=", mimeType: "image/png" }] });
  assert.equal(result.success, true);
  assert.match((await done).error, /未配置识图模型/);
  assert.equal(proc.pendingPrompts.length, 0);
  assert.equal(adapter.turnActive, false);
  assert.equal(adapter.messages[0].content[1].data, "aGVsbG8=");
});

test("识图期间取消立即结算，迟到的描述不会触发模型请求", async (t) => {
  let finishVision;
  const { adapter, proc, dir } = createAdapter({ options: {
    describePromptImages: () => new Promise((resolve) => { finishVision = resolve; }),
  } });
  t.after(() => { adapter.stop(); fs.rmSync(dir, { recursive: true, force: true }); });
  await adapter.start({ cwd: "/project" });
  const done = settled(adapter);
  await adapter.sendCommand({ type: "prompt", message: "看图", images: [{ data: "aGVsbG8=", mimeType: "image/png" }] });
  await waitFor(() => !!finishVision);
  await adapter.sendCommand({ type: "abort" });
  assert.equal((await done).error, undefined);
  assert.deepEqual(adapter.messages.map((message) => message.role), ["user"]);
  assert.equal(adapter.turnActive, false);
  finishVision({ ok: true, description: "迟到描述", modelId: "fixture", providerId: "vision" });
  await tick();
  assert.equal(proc.pendingPrompts.length, 0);
});

test("一轮失败以「本轮出错」收尾：留在会话里，且不当作未送达消息", async () => {
  const { adapter, proc, dir } = createAdapter();
  const events = [];
  adapter.on("event", (event) => events.push(event));
  await adapter.start({ cwd: "/project" });
  await adapter.sendCommand({ type: "get_state" });
  const done = settled(adapter);
  const response = await adapter.sendCommand({ type: "prompt", message: "会失败" });
  // 命令级 success 必须为真：渲染层把 success:false 的 prompt 视为未送达并重发。
  assert.equal(response.success, true);
  await waitFor(() => proc.pendingPrompts.length === 1);
  proc.failPrompt("llm-deepseek: no API key for provider route \"deepseek-official\"");
  assert.match((await done).error, /no API key/);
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

test("DSH 导入的默认模型与推理设置应用于首个及后续新会话", async (t) => {
  let disposed = false;
  let launchArgs;
  const proc = fakeDsh();
  const { adapter, dir } = createAdapter({ proc, options: {
    spawnFn: (_file, args) => { launchArgs = args; return proc; },
    platform: "linux",
    prepareConfig: () => ({
      launchArgs: ["--profile", "acp", "--patch", "/shared.yml"],
      selection: { model: { provider: "deepseek-official", id: "deepseek-flash" }, thinkingLevel: "max" },
      dispose() { disposed = true; },
    }),
  } });
  t.after(() => { adapter.stop(); fs.rmSync(dir, { recursive: true, force: true }); });
  await adapter.start({ cwd: "/project" });
  assert.deepEqual(launchArgs, ["--profile", "acp", "--patch", "/shared.yml"]);
  const initial = (await adapter.sendCommand({ type: "get_state" })).data;
  assert.equal(initial.model.id, "deepseek-flash");
  assert.equal(initial.thinkingLevel, "max");
  await adapter.sendCommand({ type: "new_session" });
  const next = (await adapter.sendCommand({ type: "get_state" })).data;
  assert.equal(next.sessionFile, "dsh-session-2");
  assert.equal(next.model.id, "deepseek-flash");
  assert.equal(next.thinkingLevel, "max");
  adapter.stop();
  assert.equal(disposed, true);
});

test("配置变更被拒绝时不伪造成功状态，能力更新清掉过期推理档位", async (t) => {
  const { adapter, proc, dir } = createAdapter();
  t.after(() => { adapter.stop(); fs.rmSync(dir, { recursive: true, force: true }); });
  await adapter.start({ cwd: "/project" });
  const initial = (await adapter.sendCommand({ type: "get_state" })).data;
  proc.rejectConfig = true;
  await assert.rejects(adapter.sendCommand({ type: "set_model", provider: "deepseek-official", modelId: "deepseek-flash" }), /configuration rejected/);
  await assert.rejects(adapter.sendCommand({ type: "set_thinking_level", level: "max" }), /configuration rejected/);
  assert.deepEqual((await adapter.sendCommand({ type: "get_state" })).data, initial);
  proc.pushUpdate({ sessionUpdate: "config_option_update", configOptions: [CONFIG_OPTIONS[0]] });
  await tick();
  assert.deepEqual((await adapter.sendCommand({ type: "get_available_thinking_levels" })).data.levels, ["off"]);
  assert.equal((await adapter.sendCommand({ type: "get_state" })).data.thinkingLevel, "off");
});

test("版本探测期间停止频道，不会在迟到结果之后启动僵尸进程", async (t) => {
  let finishProbe;
  const { adapter, proc, dir } = createAdapter({ options: {
    execFileImpl: (_file, _args, _options, callback) => { finishProbe = callback; },
  } });
  t.after(() => { adapter.stop(); fs.rmSync(dir, { recursive: true, force: true }); });
  const starting = adapter.start({ cwd: "/project" });
  adapter.stop();
  finishProbe(null, "0.1.5", "");
  await assert.rejects(starting, /启动已取消/);
  assert.equal(adapter.running, false);
  assert.equal(proc.writes.length, 0);
});

test("工具增量不提前结算，结果中的图片保留在事件和镜像中", async (t) => {
  const { adapter, proc, dir } = createAdapter();
  t.after(() => { adapter.stop(); fs.rmSync(dir, { recursive: true, force: true }); });
  const events = [];
  adapter.on("event", (event) => events.push(event));
  await adapter.start({ cwd: "/project" });
  const done = settled(adapter);
  await adapter.sendCommand({ type: "prompt", message: "截图" });
  await waitFor(() => proc.pendingPrompts.length === 1);
  proc.pushUpdate({ sessionUpdate: "tool_call", toolCallId: "shot", title: "screenshot" });
  proc.pushUpdate({ sessionUpdate: "tool_call_update", toolCallId: "shot", status: "in_progress",
    content: [{ type: "content", content: { type: "text", text: "working" } }] });
  await tick();
  assert.equal(events.filter((event) => event.type === "tool_execution_end").length, 0);
  assert.equal(events.find((event) => event.type === "tool_execution_update").partialResult.output, "working");
  const image = { type: "image", data: "aGVsbG8=", mimeType: "image/png" };
  proc.pushUpdate({ sessionUpdate: "tool_call_update", toolCallId: "shot", status: "completed",
    content: [{ type: "content", content: image }] });
  proc.finishPrompt();
  await done;
  assert.deepEqual(events.find((event) => event.type === "tool_execution_end").result.content, [image]);
  assert.deepEqual(adapter.messages.find((message) => message.role === "toolResult").content, [image]);
});

test("切模型不重发新模型不支持的旧档位，供应商默认档位可往返", async (t) => {
  const { adapter, proc, dir } = createAdapter();
  t.after(() => { adapter.stop(); fs.rmSync(dir, { recursive: true, force: true }); });
  await adapter.start({ cwd: "/project" });
  await adapter.sendCommand({ type: "get_state" });
  proc.modelConfigOptions = [CONFIG_OPTIONS[0], { ...CONFIG_OPTIONS[1], currentValue: "",
    options: [{ value: "", name: "Provider default" }, { value: "low" }] }];
  const before = proc.writes.length;
  await adapter.sendCommand({ type: "set_model", modelId: "deepseek-flash" });
  const changes = proc.writes.slice(before).filter((message) => message.method === "session/set_config_option");
  assert.deepEqual(changes.map((message) => message.params.configId), ["model"]);
  assert.equal(adapter.thinkingLevel, "default");
  assert.deepEqual(adapter.thinkingLevels, ["default", "low"]);
  await adapter.sendCommand({ type: "set_thinking_level", level: "default" });
  assert.equal(proc.writes.at(-1).params.value, "");
  proc.modelConfigOptions = [CONFIG_OPTIONS[0]];
  await adapter.sendCommand({ type: "set_model", modelId: "deepseek-v4-flash" });
  assert.equal(adapter.model.reasoning, false);
});

test("权限请求补回工具详情，未知选项不得自动放行", async (t) => {
  const { adapter, proc, dir } = createAdapter();
  t.after(() => { adapter.stop(); fs.rmSync(dir, { recursive: true, force: true }); });
  const events = [];
  adapter.on("event", (event) => events.push(event));
  await adapter.start({ cwd: "/project" });
  await adapter.sendCommand({ type: "get_state" });
  proc.pushUpdate({ sessionUpdate: "tool_call", toolCallId: "native-call", title: "bash", rawInput: { command: "rm build" } });
  await tick();
  proc.stdout.emit("data", Buffer.from(JSON.stringify({ id: "native-approval-2", method: "session/request_permission", params: {
    toolCall: { toolCallId: "native-call" }, options: [{ optionId: "yes", name: "Allow once", kind: "allow_once" }],
  } }) + "\n"));
  const request = events.filter((event) => event.type === "extension_ui_request").at(-1);
  assert.match(request.message, /rm build/);
  await assert.rejects(adapter.sendCommand({ type: "extension_ui_response", id: request.id, value: "typo" }), /选项无效/);
  assert.equal(proc.serverResponses().length, 0);
  await adapter.sendCommand({ type: "extension_ui_response", id: request.id, cancelled: true });
  assert.deepEqual(proc.serverResponses().at(-1).result.outcome, { outcome: "cancelled" });
});
