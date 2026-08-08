// 自动续跑判定（src/main/auto-continue.js）单元测试。
// 背景：网关丢工具调用导致「伪结束」——模型输出 preamble 或空内容后 stop。
"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");

const {
  MAX_CONSECUTIVE,
  NOTICE_PREFIX,
  LEGACY_NOTICE_PREFIX,
  detectPrematureEnd,
  continuePrompt,
  canScheduleRecovery,
} = require("../src/main/auto-continue");

function userMsg(text) {
  return { role: "user", content: [{ type: "text", text }] };
}

function assistantMsg(text, opts = {}) {
  return {
    role: "assistant",
    stopReason: opts.stopReason || "stop",
    responseId: opts.responseId,
    api: opts.api,
    errorMessage: opts.errorMessage,
    content: text == null ? [] : [{ type: "text", text }],
  };
}

function assistantWithTool(text) {
  return {
    role: "assistant",
    stopReason: "toolUse",
    content: [
      { type: "text", text },
      { type: "toolCall", id: "bash_1", name: "bash", arguments: { command: "ls" } },
    ],
  };
}

function toolResult() {
  return { role: "toolResult", toolCallId: "bash_1", toolName: "bash", content: [{ type: "text", text: "ok" }] };
}

test("空响应（content 为空数组）触发 empty", () => {
  const r = detectPrematureEnd([userMsg("改一下页面"), assistantMsg(null, { responseId: "resp_x" })]);
  assert.equal(r.trigger, true);
  assert.equal(r.reason, "empty");
});

test("空响应（只有空白文本）触发 empty", () => {
  const r = detectPrematureEnd([userMsg("改一下页面"), assistantMsg("  \n ")]);
  assert.equal(r.trigger, true);
  assert.equal(r.reason, "empty");
});

test("前言型伪结束触发 preamble（本次事故原文）", () => {
  const r = detectPrematureEnd([
    userMsg("耗材系统的目标值录入是否可以更加智能化一点"),
    assistantMsg("我先来了解一下现有的前端和后端代码结构。", { responseId: "resp_7a4a" }),
  ]);
  assert.equal(r.trigger, true);
  assert.equal(r.reason, "preamble");
});

test("chatcmpl 正常通道上的短行动前言不做语言学猜测", () => {
  const r = detectPrematureEnd([
    userMsg("检查一下"),
    assistantMsg("我先来了解一下现有的前端和后端代码结构。", { responseId: "chatcmpl-ok" }),
  ]);
  assert.equal(r.trigger, false);
});

test("正常收尾不触发（有实质内容的总结）", () => {
  const r = detectPrematureEnd([
    userMsg("这个配置什么意思？"),
    assistantMsg("确认了：death_service 是 Pydantic Settings，按 ENVIRONMENT 环境变量读 .env.dev"),
  ]);
  assert.equal(r.trigger, false);
});

test("干过活之后的短收尾不触发", () => {
  const r = detectPrematureEnd([
    userMsg("修复它"),
    assistantWithTool("我看看"),
    toolResult(),
    assistantMsg("改完了。"),
  ]);
  assert.equal(r.trigger, false);
});

test("整轮有工具调用时不触发前言判定", () => {
  const r = detectPrematureEnd([
    userMsg("修复它"),
    assistantWithTool("先检查"),
    toolResult(),
    assistantMsg("接下来我会继续观察"),
  ]);
  assert.equal(r.trigger, false);
});

test("结论性措辞优先于前言措辞", () => {
  const r = detectPrematureEnd([userMsg("看下吧"), assistantMsg("我看过了，无需修改，如果还有问题随时说")]);
  assert.equal(r.trigger, false);
});

test("Responses SSE 截断产生的 JSON SyntaxError 触发 stream 恢复", () => {
  const r = detectPrematureEnd([
    userMsg("继续"),
    assistantMsg("", {
      stopReason: "error",
      api: "openai-responses",
      responseId: "resp_truncated",
      errorMessage: "Unexpected end of JSON input",
    }),
  ]);
  assert.deepEqual(r, { trigger: true, reason: "stream" });
});

test("Responses 上游 stream_read_error 触发 stream 恢复", () => {
  const r = detectPrematureEnd([
    userMsg("继续"),
    assistantMsg("", {
      stopReason: "error",
      api: "openai-responses",
      responseId: "resp_stream_read_error",
      errorMessage: "stream_read_error",
    }),
  ]);
  assert.deepEqual(r, { trigger: true, reason: "stream" });
});

test("Error-like stream_read_error 同样触发 stream 恢复", () => {
  const r = detectPrematureEnd([
    assistantMsg("", {
      stopReason: "error",
      api: "azure-openai-responses",
      errorMessage: { message: "upstream_error: stream_read_error" },
    }),
  ]);
  assert.deepEqual(r, { trigger: true, reason: "stream" });
});

test("带 SyntaxError 前缀的 Responses 截断错误同样触发恢复", () => {
  const r = detectPrematureEnd([
    assistantMsg("", {
      stopReason: "error",
      api: "azure-openai-responses",
      errorMessage: "SyntaxError: Unexpected end of JSON input",
    }),
  ]);
  assert.equal(r.trigger, true);
  assert.equal(r.reason, "stream");
});

test("非 Responses API 或无关 error 不触发桌面端恢复", () => {
  const cases = [
    assistantMsg("", {
      stopReason: "error",
      api: "openai-completions",
      errorMessage: "Unexpected end of JSON input",
    }),
    assistantMsg("", {
      stopReason: "error",
      api: "openai-completions",
      errorMessage: "stream_read_error",
    }),
    assistantMsg("", {
      stopReason: "error",
      api: "openai-responses",
      errorMessage: "401 invalid_api_key",
    }),
  ];
  for (const message of cases) assert.equal(detectPrematureEnd([message]).trigger, false);
});

test("普通 aborted / error / length 不触发", () => {
  for (const stopReason of ["aborted", "error", "length"]) {
    const r = detectPrematureEnd([userMsg("干活"), assistantMsg("我先来了解一下", { stopReason })]);
    assert.equal(r.trigger, false, stopReason);
  }
});

test("最后一条助手消息带工具调用不触发", () => {
  const r = detectPrematureEnd([userMsg("干活"), assistantWithTool("我先看")]);
  assert.equal(r.trigger, false);
});

test("超长文本不触发（有实质内容）", () => {
  const long = "我先解释一下这个系统的结构。" + "这是一段很长的说明文字。".repeat(20);
  const r = detectPrematureEnd([userMsg("讲讲架构"), assistantMsg(long)]);
  assert.equal(r.trigger, false);
});

test("向用户提问澄清不触发", () => {
  const r = detectPrematureEnd([userMsg("改一下吧"), assistantMsg("我先确认一下：要改 A 还是 B？")]);
  assert.equal(r.trigger, false);
});

test("空消息列表 / 无助手消息不触发", () => {
  assert.equal(detectPrematureEnd([]).trigger, false);
  assert.equal(detectPrematureEnd([userMsg("hi")]).trigger, false);
  assert.equal(detectPrematureEnd(null).trigger, false);
});

test("恢复额度耗尽时不再通知 UI 隐藏最终错误", () => {
  const verdict = { trigger: true, reason: "stream" };
  assert.equal(canScheduleRecovery(verdict, 0, 2), true);
  assert.equal(canScheduleRecovery(verdict, 1, 2), true);
  assert.equal(canScheduleRecovery(verdict, 2, 2), false);
  assert.equal(canScheduleRecovery({ trigger: false }, 0, 2), false);
});

test("续跑 prompt：首次按原因区分，重试统一加压，且都带内部标记", () => {
  const empty = continuePrompt("empty", 0);
  const preamble = continuePrompt("preamble", 0);
  const stream = continuePrompt("stream", 0);
  const retry = continuePrompt("empty", 1);
  assert.ok(empty.startsWith(NOTICE_PREFIX));
  assert.ok(preamble.startsWith(NOTICE_PREFIX));
  assert.ok(stream.startsWith(NOTICE_PREFIX));
  assert.ok(retry.startsWith(NOTICE_PREFIX));
  assert.notEqual(empty, preamble);
  assert.notEqual(preamble, stream);
  assert.notEqual(empty, retry);
  assert.ok(MAX_CONSECUTIVE >= 1);
  assert.ok(LEGACY_NOTICE_PREFIX.length > 0);
});
