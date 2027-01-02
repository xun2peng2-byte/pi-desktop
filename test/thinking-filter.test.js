// Inline reasoning tag filtering tests.
"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");

const { stripThinking, stripThinkingParts, visibleMessageText, stripDcpTags, extractReasoningHeadline } = require("../src/renderer/thinking-filter");

test("过滤 <think> 和 <thinking> 内联内容，但保留正常文本", () => {
  assert.equal(stripThinking("before <think>hidden</think> after"), "before  after");
  assert.equal(stripThinking("<thinking>hidden</thinking>Visible"), "Visible");
});

test("过滤大小写、属性和其他常见 reasoning 标签", () => {
  const text = '<THINKING type="hidden">one</THINKING><analysis>two</analysis><reasoning>three</reasoning>answer';
  assert.equal(stripThinking(text), "answer");
});

test("流式文本中未闭合的 reasoning 标签不会泄漏内容", () => {
  assert.equal(stripThinking("answer<thinking>still hidden"), "answer");
  assert.equal(stripThinking("answer<thinking"), "answer");
});

test("标签跨文本 part 时仍保持隐藏，并显示闭合标签后的文本", () => {
  assert.deepEqual(stripThinkingParts(["before <thi", "nking>hidden</think", "ing> after"]), ["before ", "", " after"]);
});

test("普通 HTML-like 文本不会因为名称相似而被过滤", () => {
  assert.equal(stripThinking("<thinker>keep</thinker> <thinking-extra>keep</thinking-extra>"), "<thinker>keep</thinker> <thinking-extra>keep</thinking-extra>");
});

test("可复制回答保留 Markdown，并排除原生及跨 part 思考内容", () => {
  const message = {
    role: "assistant",
    content: [
      { type: "thinking", thinking: "native hidden" },
      { type: "text", text: "**结论**<analysis>inline hidden" },
      { type: "text", text: "cross-part hidden</analysis>\n\n`code`" },
    ],
  };
  assert.equal(visibleMessageText(message), "**结论**\n\n`code`");
});

test("可复制回答兼容字符串 content", () => {
  assert.equal(visibleMessageText({ content: "before<think>hidden</think>after" }), "beforeafter");
});

test("过滤 DCP 定位标签与系统提醒，保留正常文本", () => {
  assert.equal(stripDcpTags("hello\n\n<dcp-id>m033</dcp-id>"), "hello\n\n");
  assert.equal(
    stripDcpTags("<dcp-system-reminder>\nnudge\n</dcp-system-reminder>after"),
    "after"
  );
  assert.equal(stripDcpTags("<dcp-id>m001</dcp-id>"), "");
});

test("助手可见文本排除 DCP 标签：纯标签消息视为空", () => {
  const onlyTag = visibleMessageText({ content: [{ type: "text", text: "\n<dcp-id>m033</dcp-id>" }] });
  assert.equal(onlyTag.trim(), "");
  assert.equal(
    visibleMessageText({ content: "结论\n\n<dcp-id>m037</dcp-id>" }),
    "结论\n\n"
  );
});

test("extractReasoningHeadline: 仅匹配独立加粗标题行，不误截取列表项内联粗体", () => {
  const multi = "**分析现有渲染链路**\n检查了若干文件。\n\n**定位历史回放差异**\n发现缺少 duration 字段。<dcp-id>m012</dcp-id>";
  assert.equal(extractReasoningHeadline(multi, { running: true }), "定位历史回放差异");
  assert.equal(extractReasoningHeadline(multi, { running: false }), "分析现有渲染链路");
  assert.equal(extractReasoningHeadline("## Inspecting `app.js`\n- Checking **diff**", { running: true }), "Checking diff");
  assert.equal(extractReasoningHeadline("## Inspecting `app.js`\n- Checking **diff**", { running: false }), "Inspecting app.js");
  assert.equal(extractReasoningHeadline("- 检查 `src/renderer/chat-events.js` 边界\n<dcp-id>m013</dcp-id>", { running: true }), "检查 src/renderer/chat-events.js 边界");
  assert.equal(extractReasoningHeadline("<dcp-id>m014</dcp-id>", { running: true }), "");
});
