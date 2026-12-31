"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { getAssistantErrorText, explain } = require("../src/renderer/message-errors");

test("getAssistantErrorText preserves the provider error details", () => {
  assert.equal(
    getAssistantErrorText({ errorMessage: "  429: rate limit reached\nretry after 30s  " }),
    "429: rate limit reached\nretry after 30s"
  );
});

test("常见失败给中文操作提示且保留原始错误", () => {
  assert.deepEqual(explain("429 rate limit"), { text: "请求过于频繁，请稍后继续。\n429 rate limit", action: "continue", label: "继续" });
  assert.equal(explain("401 Unauthorized").action, "settings");
  assert.equal(explain("context_length_exceeded").action, "compact");
  assert.match(explain("ECONNRESET").text, /网络连接异常/);
});

test("getAssistantErrorText accepts Error-like values", () => {
  assert.equal(getAssistantErrorText({ errorMessage: new Error("Connection error.") }), "Connection error.");
});

test("getAssistantErrorText falls back only when details are absent", () => {
  assert.equal(getAssistantErrorText({ errorMessage: "   " }), "未知错误");
  assert.equal(getAssistantErrorText({}), "未知错误");
  assert.equal(getAssistantErrorText(null), "未知错误");
});

test("没有密钥时给出设置入口，技术路径仅保存在详情中", () => {
  const raw = "No API key found for the selected model. Use /login. See: D:\\PI Desktop\\docs\\models.md";
  const result = require("../src/renderer/message-errors").presentation(raw);
  assert.equal(result.action, "settings");
  assert.match(result.text, /登录订阅账号/);
  assert.doesNotMatch(result.text, /login|models.md/);
  assert.equal(result.details, raw);
});
