"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { getAssistantErrorText } = require("../src/renderer/message-errors");

test("getAssistantErrorText preserves the provider error details", () => {
  assert.equal(
    getAssistantErrorText({ errorMessage: "  429: rate limit reached\nretry after 30s  " }),
    "429: rate limit reached\nretry after 30s"
  );
});

test("getAssistantErrorText accepts Error-like values", () => {
  assert.equal(getAssistantErrorText({ errorMessage: new Error("Connection error.") }), "Connection error.");
});

test("getAssistantErrorText falls back only when details are absent", () => {
  assert.equal(getAssistantErrorText({ errorMessage: "   " }), "未知错误");
  assert.equal(getAssistantErrorText({}), "未知错误");
  assert.equal(getAssistantErrorText(null), "未知错误");
});
