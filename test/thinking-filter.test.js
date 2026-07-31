// Inline reasoning tag filtering tests.
"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");

const { stripThinking, stripThinkingParts } = require("../src/renderer/thinking-filter");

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
