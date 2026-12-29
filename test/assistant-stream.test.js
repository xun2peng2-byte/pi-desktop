"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");

const AssistantStream = require("../src/renderer/assistant-stream");

function assistantMessage() {
  return { role: "assistant", content: [], model: "test-model", timestamp: 1000 };
}

test("reconstructs text from delta-only assistant events", () => {
  const message = assistantMessage();

  AssistantStream.apply(message, { type: "text_start", contentIndex: 0 });
  AssistantStream.apply(message, { type: "text_delta", contentIndex: 0, delta: "stream" });
  AssistantStream.apply(message, { type: "text_delta", contentIndex: 0, delta: "ing" });

  assert.deepEqual(message.content, [{ type: "text", text: "streaming" }]);
  assert.equal(message.model, "test-model");
});

test("end events replace partial text and thinking with authoritative content", () => {
  const message = assistantMessage();

  AssistantStream.apply(message, { type: "thinking_delta", contentIndex: 0, delta: "partial" });
  AssistantStream.apply(message, {
    type: "thinking_end",
    contentIndex: 0,
    content: "complete thought",
    contentSignature: "thinking-signature",
  });
  AssistantStream.apply(message, { type: "text_delta", contentIndex: 1, delta: "partial" });
  AssistantStream.apply(message, {
    type: "text_end",
    contentIndex: 1,
    content: "complete answer",
    contentSignature: "text-signature",
  });

  assert.deepEqual(message.content, [
    {
      type: "thinking",
      thinking: "complete thought",
      thinkingSignature: "thinking-signature",
    },
    { type: "text", text: "complete answer", textSignature: "text-signature" },
  ]);
});

test("keeps tool call slots structurally valid until the final tool call arrives", () => {
  const message = assistantMessage();
  const toolCall = { type: "toolCall", id: "call-1", name: "read", arguments: { path: "README.md" } };

  AssistantStream.apply(message, {
    type: "toolcall_start",
    contentIndex: 0,
    id: "call-1",
    toolName: "read",
  });
  assert.deepEqual(message.content[0], { type: "toolCall", id: "call-1", name: "read", arguments: {} });

  AssistantStream.apply(message, { type: "toolcall_delta", contentIndex: 0, delta: '{"path":' });
  AssistantStream.apply(message, { type: "toolcall_end", contentIndex: 0, toolCall });
  assert.deepEqual(message.content[0], toolCall);
});

test("accumulates raw tool-call argument text for live previews", () => {
  const message = assistantMessage();
  AssistantStream.apply(message, { type: "toolcall_start", contentIndex: 1, id: "call-2", toolName: "artifact" });
  AssistantStream.apply(message, { type: "toolcall_delta", contentIndex: 1, delta: '{"action":"fill",' });
  AssistantStream.apply(message, { type: "toolcall_delta", contentIndex: 1, delta: '"content":"## 目' });
  assert.equal(message.content[1].partialJson, '{"action":"fill","content":"## 目');
  assert.deepEqual(message.content[1].arguments, {}, "参数对象等 toolcall_end 再替换成完整值");

  AssistantStream.apply(message, { type: "toolcall_checkpoint", contentIndex: 1, json: '{"action":"fill"}' });
  assert.equal(message.content[1].partialJson, '{"action":"fill"}');
  AssistantStream.apply(message, { type: "toolcall_delta", contentIndex: 5, delta: "ignored" });
  assert.equal(message.content[5], undefined);
});

test("ignores malformed and unrelated events", () => {
  const message = assistantMessage();

  assert.equal(AssistantStream.apply(message, null), message);
  AssistantStream.apply(message, { type: "text_delta", contentIndex: -1, delta: "ignored" });
  AssistantStream.apply(message, { type: "start" });

  assert.deepEqual(message.content, []);
});
