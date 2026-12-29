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

test("会话文件变更覆盖分页及压缩前历史，并隔离会话和废弃分支", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-session-changes-"));
  const entry = (id, parentId, message) => ({ type: "message", id, parentId, timestamp: "2026-01-01T00:00:00.000Z", message });
  const edit = (id, parentId, name) => [
    entry(`${id}-call`, parentId, { role: "assistant", content: [{ type: "toolCall", id, name: "edit", arguments: { path: name, oldText: "old", newText: "next" } }] }),
    entry(`${id}-result`, `${id}-call`, { role: "toolResult", toolCallId: id, toolName: "edit", content: [] }),
  ];
  const entries = [
    messageEntry("start", null, "first"),
    ...edit("old", "start", "old.js"),
    ...edit("discarded", "old-result", "discarded.js"),
    entry("nested", "old-result", { role: "toolResult", toolCallId: "code", toolName: "codemode", nestedCalls: { calls: [
      { id: "child", name: "write", arguments: { path: "nested.js", content: "child" }, status: "done" },
      { id: "unfinished", name: "write", arguments: { path: "unfinished.js", content: "child" }, status: "unfinished" },
    ] } }),
    { type: "compaction", id: "compact", parentId: "nested", firstKeptEntryId: "nested", summary: "summary" },
  ];
  let parent = "compact";
  for (let index = 0; index < 60; index++) {
    entries.push(messageEntry(`u${index}`, parent, `message ${index}`));
    parent = `u${index}`;
  }
  entries.push(...edit("recent", parent, "recent.js"));
  const file = await writeSession(dir, entries);
  const second = path.join(dir, "second.jsonl");
  await fs.writeFile(second, edit("other", null, "other.js").map((item) => JSON.stringify(item)).join("\n") + "\n");
  const store = new SessionHistoryStore({ pageSize: 2 });
  const page = await store.readInitialPage(file);
  assert.equal(page.hasMore, true);
  const paths = async (target, options) => (await store.readFileChanges(target, options)).flatMap((record) => record.files.map((item) => item.path));
  assert.deepEqual(await paths(file), ["old.js", "nested.js", "recent.js"]);
  assert.deepEqual(await paths(second), ["other.js"]);
  assert.deepEqual(await paths(file, { leafId: "discarded-result" }), ["old.js", "discarded.js"]);
  assert.deepEqual(await paths(file), ["old.js", "nested.js", "recent.js"]);
  await fs.appendFile(file, edit("appended", "recent-result", "new.js").map((item) => JSON.stringify(item)).join("\n") + "\n");
  assert.deepEqual(await paths(file), ["old.js", "nested.js", "recent.js", "new.js"]);
});

async function waitForFile(file) {
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      await fs.access(file);
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
  throw new Error(`timed out waiting for ${file}`);
}

async function waitForDirectoryEntry(dir) {
  for (let attempt = 0; attempt < 100; attempt++) {
    // 原子写入期间目录里会短暂出现 *.tmp，随后被 rename 掉：只认落盘后的正式文件
    const names = (await fs.readdir(dir).catch(() => [])).filter((name) => !name.endsWith(".tmp"));
    if (names.length) return names[0];
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for an entry in ${dir}`);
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

test("历史助手消息保留生成时间和落盘结束时间", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-history-"));
  const startedAt = Date.parse("2026-01-01T00:00:00.000Z");
  const file = await writeSession(dir, [
    { type: "message", id: "answer", parentId: null, timestamp: "2026-01-01T00:00:04.000Z",
      message: { role: "assistant", content: [{ type: "text", text: "done" }], timestamp: startedAt } },
  ]);
  const page = await new SessionHistoryStore().readInitialPage(file);
  assert.equal(page.messages[0].timestamp, startedAt);
  assert.equal(page.messages[0].__historyEndedAt, startedAt + 4000);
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
  const store = new SessionHistoryStore({ pageSize: 2 });
  const page = await store.readInitialPage(file);
  assert.equal(page.messages[0].role, "user");
  assert.deepEqual(page.messages[1].content, []);
  assert.equal(page.messages[1].__outputLineCount, 2);
  assert.equal(page.partialStart, false);
  const full = await store.readMessage(file, page.messages[1].__historyEntryId);
  assert.deepEqual(full.content, toolResult.message.content);
});

test("向上翻页时也保留工具结果正文", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-history-"));
  const file = await writeSession(dir, [
    { type: "session", id: "session", timestamp: "2026-01-01T00:00:00.000Z", cwd: dir },
    messageEntry("prompt", null, "run"),
    {
      type: "message",
      id: "call-entry",
      parentId: "prompt",
      timestamp: "2026-01-01T00:00:01.000Z",
      message: { role: "assistant", content: [{ type: "toolCall", id: "call", name: "read", arguments: { path: "src/App.kt" } }] },
    },
    {
      type: "message",
      id: "result-entry",
      parentId: "call-entry",
      timestamp: "2026-01-01T00:00:02.000Z",
      message: { role: "toolResult", toolCallId: "call", toolName: "read", content: [{ type: "text", text: "older output" }] },
    },
    messageEntry("latest", "result-entry", "latest question"),
  ]);
  const store = new SessionHistoryStore({ pageSize: 1 });
  const latest = await store.readInitialPage(file, { lazyTools: false });
  const older = await store.readOlderPage(file, latest.cursor, { lazyTools: false });

  assert.equal(latest.messages[0].content, "latest question");
  assert.equal(older.messages[0].role, "toolResult");
  assert.deepEqual(older.messages[0].content, [{ type: "text", text: "older output" }]);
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
  const store = new SessionHistoryStore({ pageSize: 2 });
  const page = await store.readInitialPage(file);
  const summary = page.messages[1];
  assert.equal(summary.role, "bashExecution");
  assert.equal(summary.output, "");
  assert.equal(summary.__outputLineCount, 3);
  const full = await store.readMessage(file, summary.__historyEntryId);
  assert.equal(full.output, bashMessage.output);
  assert.equal(full.exitCode, 0);
});

test("超长最新轮次保持首屏分页上限", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-history-turn-"));
  const entries = [
    { type: "session", id: "session", timestamp: "2026-01-01T00:00:00.000Z", cwd: dir },
    messageEntry("old-user", null, "上一轮"),
    { type: "message", id: "old-answer", parentId: "old-user", timestamp: "2026-01-01T00:00:01.000Z", message: { role: "assistant", content: [{ type: "text", text: "上一轮回答" }] } },
    messageEntry("current-user", "old-answer", "当前长任务"),
  ];
  let parentId = "current-user";
  for (let index = 0; index < 8; index++) {
    const callId = `call-${index}`;
    const assistantId = `assistant-${index}`;
    const resultId = `result-${index}`;
    entries.push({
      type: "message",
      id: assistantId,
      parentId,
      timestamp: `2026-01-01T00:00:${String(index + 2).padStart(2, "0")}.000Z`,
      message: { role: "assistant", content: [{ type: "toolCall", id: callId, name: "read", arguments: { path: `file-${index}.js` } }] },
    });
    entries.push({
      type: "message",
      id: resultId,
      parentId: assistantId,
      timestamp: `2026-01-01T00:00:${String(index + 3).padStart(2, "0")}.000Z`,
      message: { role: "toolResult", toolCallId: callId, toolName: "read", content: [{ type: "text", text: `result-${index}` }] },
    });
    parentId = resultId;
  }
  const file = await writeSession(dir, entries);
  const page = await new SessionHistoryStore({ pageSize: 4 }).readInitialPage(file);

  assert.deepEqual(page.messages.map((message) => message.role), ["assistant", "toolResult", "assistant", "toolResult"]);
  assert.equal(page.messages.length, 4);
  assert.equal(page.cursor.position, 15);
  assert.equal(page.hasMore, true);
  assert.equal(page.partialStart, true);
});

test("自动续跑的隐藏用户消息不作为首屏轮次起点", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-history-retry-turn-"));
  const entries = [
    { type: "session", id: "session", timestamp: "2026-01-01T00:00:00.000Z", cwd: dir },
    messageEntry("user", null, "真实用户问题"),
  ];
  let parentId = "user";
  for (let index = 0; index < 5; index++) {
    const id = `assistant-${index}`;
    entries.push({
      type: "message",
      id,
      parentId,
      timestamp: `2026-01-01T00:00:${String(index + 1).padStart(2, "0")}.000Z`,
      message: { role: "assistant", content: [{ type: "text", text: `执行阶段 ${index}` }], stopReason: "stop" },
    });
    parentId = id;
  }
  entries.push({
    type: "message",
    id: "auto-retry",
    parentId,
    timestamp: "2026-01-01T00:00:07.000Z",
    message: { role: "user", content: [{ type: "text", text: "[[pi-desktop:auto-retry]] continue" }] },
  });
  entries.push({
    type: "message",
    id: "after-retry",
    parentId: "auto-retry",
    timestamp: "2026-01-01T00:00:08.000Z",
    message: { role: "assistant", content: [{ type: "text", text: "继续执行" }], stopReason: "stop" },
  });
  const file = await writeSession(dir, entries);
  const page = await new SessionHistoryStore({ pageSize: 2 }).readInitialPage(file);

  assert.equal(page.messages.length, 2);
  assert.equal(page.messages[0].role, "user");
  assert.match(page.messages[0].content[0].text, /^\[\[pi-desktop:auto-retry\]\]/);
  assert.equal(page.cursor.position, 6);
  assert.equal(page.partialStart, true);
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

test("会话索引跨 store 持久化并精确复原分页", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-history-persist-"));
  const cacheDir = path.join(dir, "cache");
  const entries = [{ type: "session", id: "session", timestamp: "2026-01-01T00:00:00.000Z", cwd: dir }];
  let parentId = null;
  for (let index = 0; index < 120; index++) {
    const id = `message-${index}`;
    entries.push(messageEntry(id, parentId, `message ${index}`));
    parentId = id;
  }
  const file = await writeSession(dir, entries);
  const first = await new SessionHistoryStore({ pageSize: 10, cacheDir }).readInitialPage(file);
  const persisted = await waitForDirectoryEntry(cacheDir);
  await waitForFile(path.join(cacheDir, persisted));

  const second = await new SessionHistoryStore({ pageSize: 10, cacheDir }).readInitialPage(file);
  assert.equal(typeof second.revision, "string");
  assert.deepEqual({ ...second, revision: first.revision }, first);
  assert.equal(second.total, 120);
});

test("已缓存会话增长时只追加索引描述符", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-history-append-"));
  const file = await writeSession(dir, [
    { type: "session", id: "session", timestamp: "2026-01-01T00:00:00.000Z", cwd: dir },
    messageEntry("first", null, "first"),
  ]);
  const store = new SessionHistoryStore({ pageSize: 10 });
  await store.readInitialPage(file);
  const firstDescriptor = store.cache.get(file).allEntries[0];
  const appended = messageEntry("second", "first", "second");
  await fs.appendFile(file, `${JSON.stringify(appended)}\n`);

  const page = await store.readInitialPage(file);
  assert.equal(page.total, 2);
  assert.deepEqual(page.messages.map((message) => message.content), ["first", "second"]);
  assert.equal(store.cache.get(file).allEntries[0], firstDescriptor);
});
