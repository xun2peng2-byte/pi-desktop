"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { sidePrompt, registerSideChatIpc } = require("../src/main/side-chat");
const { chartColumns } = require("../src/renderer/visual-answers");

function setup(mode = "rich") {
  const handlers = new Map();
  const clients = [];
  const shutdown = registerSideChatIpc({
    ipcMain: { handle: (channel, callback) => handlers.set(channel, callback) },
    createClient: () => {
      const client = new EventEmitter();
      clients.push(client);
      client.start = ({ buildArgs }) => { client.args = buildArgs("cli.js", (file) => file); };
      client.sendCommand = async (cmd) => { client.cmd = cmd; return { success: true }; };
      client.stop = () => { client.stopped = true; };
      return client;
    },
    getEnv: () => ({}), resolveCliPath: () => "cli.js", genuiMode: () => mode,
  });
  function windowApi() {
    const sender = Object.assign(new EventEmitter(), {
      sent: [], isDestroyed: () => false, send(...args) { this.sent.push(args); },
    });
    return {
      sender,
      ask: (id, request = {}) => handlers.get("sideChat:ask")({ sender }, { id, question: "解释一下", ...request }),
      stop: (id) => handlers.get("sideChat:stop")({ sender }, id),
    };
  }
  return { windowApi, clients, shutdown };
}

test("选段和问题分开编码，限制近期问答和输入长度", () => {
  assert.throws(() => sidePrompt({ question: "   " }), /输入/);
  assert.throws(() => sidePrompt({ question: "文".repeat(20001) }), /精简/);
  const message = JSON.parse(sidePrompt({
    question: " 问题 ", selection: "参考材料".repeat(5000),
    history: Array.from({ length: 20 }, (_, i) => ({ question: String(i), answer: "字".repeat(6000) })),
    controls: '{"n":3}',
  }));
  assert.equal(message.selection.length, 12000);
  assert.equal(message.question, "问题");
  assert.equal(message.controls, '{"n":3}');
  assert.equal(message.history.at(-1).question, "19");
  assert.ok(message.history.length <= 8);
  assert.ok(message.history.reduce((n, t) => n + t.question.length + t.answer.length, 0) <= 48000);
});

test("侧边问答沿用模型、分流正文、隔离停止，清理监听器及 RPC", async () => {
  const { clients, windowApi } = setup();
  const a = windowApi();
  const b = windowApi();
  const first = a.ask("one", { model: "provider/model", thinking: "high", selection: "原文" });
  const second = b.ask("one");
  const [one, two] = clients;
  for (const option of ["--no-tools", "--no-mcp", "--no-session", "--no-extensions", "--no-context-files", "provider/model", "high"]) {
    assert.ok(one.args.includes(option), option);
  }
  assert.equal(one.cmd.type, "prompt");
  assert.equal(JSON.parse(one.cmd.message).selection, "原文");
  assert.match(one.args.join(" "), /DIL.useState/);
  assert.equal((await a.ask("one")).ok, false);
  b.stop("one");
  assert.equal((await second).cancelled, true);
  assert.ok(two.stopped);
  assert.ok(!one.stopped);
  const part = (type) => ({ type: "message_update", assistantMessageEvent: { type, delta: "内容" } });
  one.emit("event", part("thinking_delta"));
  one.emit("event", part("text_delta"));
  assert.deepEqual(a.sender.sent, [["sideChat:delta", { id: "one", delta: "内容" }]]);
  assert.equal(b.sender.sent.length, 0);
  one.emit("event", { type: "message_end", message: { role: "assistant", content: "<think>过程</think>答案" } });
  one.emit("event", { type: "agent_end" });
  assert.deepEqual(await first, { ok: true, text: "答案" });
  assert.ok(one.stopped);
  assert.equal(a.sender.listenerCount("destroyed"), 0);
  one.emit("event", part("text_delta"));
  assert.equal(a.sender.sent.length, 1);
});

test("跟随简洁和关闭设置，错误、窗口关闭、应用退出都能回收进程", async () => {
  for (const mode of ["simple", "off"]) {
    const { clients, windowApi, shutdown } = setup(mode);
    const caller = windowApi();
    const result = caller.ask("one");
    assert.match(clients[0].args.join(" "), mode === "off" ? /已关闭/ : /用户偏好：简洁/);
    clients[0].emit("event", { type: "agent_end", messages: [{ role: "assistant", stopReason: "error", errorMessage: "模型不可用" }] });
    assert.equal((await result).error, "模型不可用");
    const exit = caller.ask("two");
    caller.sender.emit("destroyed");
    assert.ok((await exit).cancelled);
    const other = windowApi().ask("three");
    shutdown();
    assert.ok((await other).cancelled);
    assert.ok(clients.every((client) => client.stopped));
  }
});

test("表格图表按列识别单位，保留负号，跳过编号、空值、混合单位和不规则表格", () => {
  const columns = chartColumns(["项目", "增长", "金额", "时长", "评级", "编号", "缺失"], [
    ["甲", "-12.5%", "¥1,000", "5 ms", "A", "324", ""],
    ["乙", "4%", "¥2,000", "3 s", "B", "712", "1"],
  ]);
  assert.equal(columns.length, 2);
  assert.equal(columns[0].valueSuffix, "%");
  assert.equal(columns[0].data[0].value, -12.5);
  assert.equal(columns[1].valuePrefix, "¥");
  assert.equal(columns[1].data[1].value, 2000);
  assert.deepEqual(chartColumns(["名称", "耗时"], [["A", "1"], ["B"]]), []);
  assert.deepEqual(chartColumns(["类型", "用量"], [["A", ""], ["B", "3"]]), []);
});
