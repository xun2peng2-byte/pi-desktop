"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");

const { ideHistoryMessages } = require("../src/main/ide-history");
const { safeToolOutput } = require("../src/main/ide-bridge-protocol");
const { forwardReviewEvent } = require("../src/main/ide-bridge-reviews");

const historyFixture = [
  { role: "user", content: "检查项目" },
  { role: "assistant", content: [{ type: "toolCall", id: "call-1", name: "bash", arguments: { command: "rg TODO" } }] },
  { role: "toolResult", toolCallId: "call-1", toolName: "bash", content: [{ type: "text", text: "src/App.kt:1 TODO" }] },
  { role: "assistant", content: [{ type: "toolCall", id: "call-2", name: "read", arguments: { path: "src/App.kt" } }] },
  { role: "toolResult", toolName: "read", content: [{ type: "text", text: "文件内容" }] },
];

test("IDE history fixture pairs tool start/end and keeps command blocks collapsed", () => {
  const messages = ideHistoryMessages(historyFixture);
  const tools = messages.filter((message) => message.role === "tool");

  assert.equal(tools.length, 2);
  assert.deepEqual(tools.map((tool) => [tool.toolCallId, tool.toolName]), [
    ["call-1", "bash"],
    ["call-2", "read"],
  ]);
  assert.deepEqual(tools.map((tool) => [tool.toolStart, tool.toolEnd, tool.completed, tool.collapsed]), [
    [true, true, true, true],
    [true, true, true, true],
  ]);
  assert.equal(tools[0].args.command, "rg TODO");
  assert.equal(tools[0].output, "src/App.kt:1 TODO");
  assert.equal(tools[1].output, "文件内容");
});

test("IDE tool output redacts secrets before history or SSE delivery", () => {
  const secret = "super-secret-abc123";
  const output = safeToolOutput(`TOKEN=${secret}\nAuthorization: Bearer ${secret}\n--password ${secret}`);
  assert.doesNotMatch(output, new RegExp(secret));
  assert.match(output, /TOKEN=\[已隐藏\]/);
  assert.match(output, /Authorization: Bearer \[已隐藏\]/);
  assert.match(output, /--password \[已隐藏\]/);

  const events = [];
  const review = {
    requestId: "request-1",
    projectRoot: "/project",
    sessionFile: "/session.jsonl",
    cancelled: false,
    tools: new Map(),
  };
  const bridge = {
    reviews: new Map([[review.requestId, review]]),
    publish: (event) => events.push(event),
  };
  forwardReviewEvent(bridge, review.requestId, {
    type: "tool_execution_start",
    toolCallId: "call-1",
    toolName: "bash",
    args: { command: `echo TOKEN=${secret}` },
  });
  forwardReviewEvent(bridge, review.requestId, {
    type: "tool_execution_end",
    toolCallId: "call-1",
    toolName: "bash",
    isError: false,
    result: { output: `TOKEN=${secret}` },
  });
  const end = events.find((event) => event.type === "review.tool_end");
  const start = events.find((event) => event.type === "review.tool_start");
  assert.ok(end);
  assert.ok(start);
  assert.doesNotMatch(JSON.stringify(start.args), new RegExp(secret));
  assert.doesNotMatch(end.output, new RegExp(secret));
});
