// 会话历史分页读取器单元测试：覆盖分页、分支选择与 compaction 语义。
"use strict";

const assert = require("node:assert/strict");
const fs = require("fs/promises");
const os = require("os");
const path = require("path");
const test = require("node:test");

const { SessionHistoryStore } = require("../src/main/session-history");

/** @param {string} dir 临时目录；@param {object[]} entries 会话条目。 */
async function writeSession(dir, entries) {
  const file = path.join(dir, "session.jsonl");
  await fs.writeFile(file, entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
  return file;
}

/** @param {string} id 条目 ID；@param {string|null} parentId 父条目；@param {string} text 文本。 */
function messageEntry(id, parentId, text) {
  return { type: "message", id, parentId, timestamp: "2026-01-01T00:00:00.000Z", message: { role: "user", content: text } };
}

test("按页读取当前叶子分支，不返回废弃分支", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-history-"));
  const file = await writeSession(dir, [
    { type: "session", id: "session", timestamp: "2026-01-01T00:00:00.000Z", cwd: dir },
    messageEntry("a", null, "a"),
    messageEntry("discarded", "a", "discarded"),
    messageEntry("b", "a", "b"),
    messageEntry("c", "b", "c"),
  ]);
  const store = new SessionHistoryStore({ pageSize: 2 });
  const latest = await store.readInitialPage(file);
  assert.deepEqual(latest.messages.map((message) => message.content), ["b", "c"]);
  assert.deepEqual(latest.messages.map((message) => message.__historyEntryId), ["b", "c"]);
  assert.equal(latest.total, 3);
  const older = await store.readOlderPage(file, latest.cursor);
  assert.deepEqual(older.messages.map((message) => message.content), ["a"]);
  assert.equal(older.hasMore, false);
});

test("compaction 后只返回摘要、保留段和后续消息", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-history-"));
  const file = await writeSession(dir, [
    { type: "session", id: "session", timestamp: "2026-01-01T00:00:00.000Z", cwd: dir },
    messageEntry("old", null, "old"),
    messageEntry("kept", "old", "kept"),
    { type: "compaction", id: "compact", parentId: "kept", firstKeptEntryId: "kept", summary: "summary", tokensBefore: 100, timestamp: "2026-01-01T00:00:01.000Z" },
    messageEntry("new", "compact", "new"),
  ]);
  const store = new SessionHistoryStore({ pageSize: 10 });
  const page = await store.readInitialPage(file);
  assert.deepEqual(page.messages.map((message) => message.role), ["compactionSummary", "user", "user"]);
  assert.deepEqual(page.messages.map((message) => message.summary || message.content), ["summary", "kept", "new"]);
});

test("工具结果正文延迟到单条读取", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-history-"));
  const toolResult = {
    type: "message",
    id: "result",
    parentId: "prompt",
    timestamp: "2026-01-01T00:00:00.000Z",
    message: { role: "toolResult", toolCallId: "call", toolName: "read", content: [{ type: "text", text: "one\ntwo" }], isError: false },
  };
  const file = await writeSession(dir, [
    { type: "session", id: "session", timestamp: "2026-01-01T00:00:00.000Z", cwd: dir },
    messageEntry("prompt", null, "run"),
    toolResult,
  ]);
  const store = new SessionHistoryStore({ pageSize: 1 });
  const page = await store.readInitialPage(file);
  assert.deepEqual(page.messages[0].content, []);
  assert.equal(page.messages[0].__outputLineCount, 2);
  assert.equal(page.partialStart, true);
  const full = await store.readMessage(file, page.messages[0].__historyEntryId);
  assert.deepEqual(full.content, toolResult.message.content);
});

test("直接命令输出也延迟到首次展开读取", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-history-"));
  const bashMessage = {
    role: "bashExecution",
    command: "rg -n tool src",
    output: "first\nsecond\nthird",
    exitCode: 0,
    cancelled: false,
    truncated: false,
  };
  const file = await writeSession(dir, [
    { type: "session", id: "session", timestamp: "2026-01-01T00:00:00.000Z", cwd: dir },
    messageEntry("prompt", null, "run"),
    { type: "message", id: "bash", parentId: "prompt", timestamp: "2026-01-01T00:00:01.000Z", message: bashMessage },
  ]);
  const store = new SessionHistoryStore({ pageSize: 1 });
  const page = await store.readInitialPage(file);
  const summary = page.messages[0];
  assert.equal(summary.role, "bashExecution");
  assert.equal(summary.output, "");
  assert.equal(summary.__outputLineCount, 3);
  const full = await store.readMessage(file, summary.__historyEntryId);
  assert.equal(full.output, bashMessage.output);
  assert.equal(full.exitCode, 0);
});

test("按 toolCallId 恢复 compaction 前的子代理调用和完整结果", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-history-"));
  const call = { type: "toolCall", id: "sub-call", name: "subagent", arguments: { agent: "reviewer", task: "审查当前改动" } };
  const result = {
    role: "toolResult",
    toolCallId: "sub-call",
    toolName: "subagent",
    content: [{ type: "text", text: "审查完成" }],
    details: { mode: "single", results: [{ agent: "reviewer", task: "审查当前改动", finalOutput: "没有发现问题", exitCode: 0 }] },
    isError: false,
  };
  const file = await writeSession(dir, [
    { type: "session", id: "session", timestamp: "2026-01-01T00:00:00.000Z", cwd: dir },
    messageEntry("prompt", null, "run"),
    { type: "message", id: "assistant", parentId: "prompt", timestamp: "2026-01-01T00:00:01.000Z", message: { role: "assistant", content: [call] } },
    { type: "message", id: "result", parentId: "assistant", timestamp: "2026-01-01T00:00:02.000Z", message: result },
    { type: "compaction", id: "compact", parentId: "result", firstKeptEntryId: null, summary: "summary", tokensBefore: 100, timestamp: "2026-01-01T00:00:03.000Z" },
    messageEntry("after", "compact", "continue"),
  ]);
  const store = new SessionHistoryStore({ pageSize: 2 });
  await store.readInitialPage(file);
  const exchange = await store.readToolExchange(file, "sub-call");
  assert.deepEqual(exchange.call, call);
  assert.deepEqual(exchange.result.content, result.content);
  assert.equal(exchange.result.details.results[0].finalOutput, "没有发现问题");
});

test("对话引用只读取当前分支中的用户、可见助手正文和摘要", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-history-ref-"));
  const file = await writeSession(dir, [
    { type: "session", id: "session", timestamp: "2026-01-01T00:00:00.000Z", cwd: dir },
    messageEntry("user", null, "当前需求"),
    { type: "message", id: "discarded", parentId: "user", timestamp: "2026-01-01T00:00:01.000Z", message: { role: "assistant", content: [{ type: "text", text: "废弃分支" }] } },
    { type: "message", id: "call", parentId: "user", timestamp: "2026-01-01T00:00:02.000Z", message: { role: "assistant", content: [{ type: "toolCall", id: "tool", name: "read", arguments: { path: "large.txt" } }] } },
    { type: "message", id: "result", parentId: "call", timestamp: "2026-01-01T00:00:03.000Z", message: { role: "toolResult", toolCallId: "tool", toolName: "read", content: [{ type: "text", text: "不应进入引用" }] } },
    { type: "message", id: "answer", parentId: "result", timestamp: "2026-01-01T00:00:04.000Z", message: { role: "assistant", content: [{ type: "text", text: "最终结论" }] } },
  ]);
  const store = new SessionHistoryStore();
  const messages = await store.readReferenceMessages(file, 10);

  assert.deepEqual(messages.map((message) => message.role), ["user", "assistant"]);
  assert.deepEqual(messages.map((message) => message.content), ["当前需求", [{ type: "text", text: "最终结论" }]]);
});
