"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const { test } = require("node:test");
const { registerAgentIpc } = require("../src/main/agent-ipc");
const { createChannelRuntime } = require("../src/main/channel-runtime");
const { SessionHistoryStore } = require("../src/main/session-history");
const sessions = require("../src/main/sessions");

function fixture(t) {
  const root = fs.mkdtempSync(path.join(process.env.PI_TEST_ROOT || os.tmpdir(), "session-fixture-"));
  const dir = path.join(root, "sessions");
  fs.mkdirSync(dir);
  sessions.configureSessionStorageRoot(dir);
  sessions.configureSessionMetadataCache(path.join(root, "meta.json"));
  t.after(() => {
    sessions.configureSessionMetadataCache(null);
    sessions.configureSessionStorageRoot(null);
    fs.rmSync(root, { recursive: true, force: true });
  });
  const write = (name, messages = []) => {
    const file = path.join(dir, `${name}.jsonl`);
    const lines = [{ type: "session", cwd: root, id: name }, ...messages.map((message, i) => ({
      type: "message", id: `m${i}`, parentId: i ? `m${i - 1}` : null, message,
    }))];
    fs.writeFileSync(file, lines.map((row) => JSON.stringify(row)).join("\r\n") + "\r\n");
    return file;
  };
  return { root, write };
}

function ipc(overrides = {}) {
  const handlers = new Map();
  registerAgentIpc({ ...sessions, fs, channelManager: { pool: new Map(), historyStore: new SessionHistoryStore() },
    ipcMain: { handle: (key, fn) => handlers.set(key, fn) }, ...overrides });
  return (name, ...args) => handlers.get(`sessions:${name}`)(...args);
}

test("simultaneous previews share a page until the branch, file or tool mode changes", async (t) => {
  const { write } = fixture(t);
  const file = write("preview", [{ role: "user", content: "一" }, { role: "assistant", content: "二" }]);
  const store = new SessionHistoryStore();
  const [first, second] = await Promise.all([store.readInitialPage(file), store.readInitialPage(file)]);
  assert.strictEqual(second, first);
  assert.strictEqual(await store.readInitialPage(file), first);
  const earlier = await store.readInitialPage(file, { leafId: "m0" });
  assert.notEqual(earlier.revision, first.revision);
  assert.equal(earlier.messages.length, 1);
  const expanded = await store.readInitialPage(file, { lazyTools: false });
  assert.notEqual(expanded.revision, first.revision);
  fs.appendFileSync(file, JSON.stringify({ type: "message", id: "m2", parentId: "m1",
    message: { role: "user", content: "三" } }) + "\n");
  const fresh = await store.readInitialPage(file);
  assert.notEqual(fresh.revision, first.revision);
  assert.equal(fresh.messages.at(-1).content, "三");
  assert.equal(first.messages.length, 2);
  store.invalidate(file);
  assert.notStrictEqual(await store.readInitialPage(file), fresh);
});

test("opening a subagent validates one session and notices removal without a directory scan", async (t) => {
  const { write } = fixture(t);
  const file = write("subagent", [{ role: "user", content: "任务" }]);
  const calls = [];
  const run = ipc({
    listSessions: () => assert.fail("must not scan the session library"),
    channelManager: { historyStore: { readToolExchange: (name, id) => calls.push([name, id]) } },
  });
  assert.equal((await run("subagent", null, file, "a")).ok, true);
  fs.unlinkSync(file);
  assert.equal((await run("subagent", null, file, "b")).ok, false);
  assert.deepEqual(calls, [[file, "a"]]);
});

test("failed switches return the surviving channel and stale switches never recover over a newer one", async () => {
  const handlers = new Map();
  const current = { file: "a" };
  let reads = 0;
  registerAgentIpc({ ipcMain: { handle: (key, fn) => handlers.set(key, fn) }, channelManager: {
    switchToSession: async file => { throw Object.assign(new Error("failed"), { stale: file === "c" }); },
    getActiveBundle: async () => { reads++; return current; },
  } });
  const move = handlers.get("pi:switchSession");
  assert.deepEqual(await move(null, "b"), { ok: false, error: "failed", current });
  assert.deepEqual(await move(null, "c"), { ok: false, error: "failed", stale: true });
  assert.equal(reads, 1);
});

test("hover builds one index, lazy tool text stays unread until expansion, and cursor keeps its branch", async (t) => {
  const { write } = fixture(t);
  const tool = { role: "toolResult", toolName: "read", toolCallId: "a", isError: false, timestamp: 999,
    content: [{ type: "text", text: "行\n".repeat(40000) }, { type: "text", text: "末行" }] };
  const rich = { ...tool, toolCallId: "b", details: { exitCode: 0, nested: [1] }, content: [] };
  const file = write("history", [{ role: "user", content: "old" }, { role: "user", content: "new" }, tool, rich]);
  const store = new SessionHistoryStore({ pageSize: 3 });
  const opens = t.mock.method(fsp, "open");
  const scans = t.mock.method(fsp, "readFile");
  const preview = await store.prepare(file);
  assert.equal(opens.mock.callCount(), 0);
  const page = await store.readInitialPage(file);
  assert.deepEqual(preview, { total: page.total, cursor: page.cursor });
  assert.equal(scans.mock.callCount(), 1);
  assert.deepEqual(page.messages[1], { ...tool, content: [], __historyEntryId: "m2", __outputLineCount: 40002 });
  assert.deepEqual(page.messages[2].details, rich.details);
  assert.deepEqual(await store.readMessage(file, "m2"), tool);
  assert.deepEqual((await store.readInitialPage(file, { lazyTools: false })).messages[1], tool);
  fs.appendFileSync(file, JSON.stringify({ type: "message", id: "other", parentId: "m0", message: { role: "user", content: "fork" } }) + "\n");
  assert.equal((await store.readInitialPage(file)).total, 2);
  assert.equal((await store.readOlderPage(file, page.cursor)).messages[0].content, "old");
});

test("history prefetch, reference, file changes and open share scans; invalidated reads don't repopulate the cache", async (t) => {
  const { write } = fixture(t);
  const file = write("history", [{ role: "user", content: "hello" }]);
  const readFile = fsp.readFile;
  const scans = t.mock.method(fsp, "readFile");
  const store = new SessionHistoryStore();
  await Promise.all([store.prepare(file), store.readReferenceMessages(file), store.readFileChanges(file), store.readInitialPage(file)]);
  assert.equal(scans.mock.callCount(), 1);
  store.invalidate(file);
  scans.mock.mockImplementationOnce((...args) => {
    const pending = readFile(...args);
    queueMicrotask(() => store.invalidate(file));
    return pending;
  });
  await store.prepare(file);
  assert.equal(store.cache.has(file), false);
});

test("incomplete final record resumes at the original offset; a complete malformed record remains an error", async (t) => {
  const { write } = fixture(t);
  const file = write("append", [{ role: "user", content: "one" }]);
  const store = new SessionHistoryStore();
  await store.prepare(file);
  const line = JSON.stringify({ type: "message", id: "m1", parentId: "m0", message: { role: "user", content: "两行" } });
  fs.appendFileSync(file, line.slice(0, -4));
  assert.equal((await store.readInitialPage(file)).total, 1);
  fs.appendFileSync(file, line.slice(-4) + "\n");
  assert.equal((await store.readInitialPage(file)).messages[1].content, "两行");
  fs.appendFileSync(file, "{not-json}\n");
  await assert.rejects(new SessionHistoryStore().prepare(file), SyntaxError);
});

test("event sequences increase across channel replacement for the same file", () => {
  const seen = [];
  const runtime = createChannelRuntime({ sendToRenderer: (_, event) => seen.push(event.__eventSeq) });
  const channel = () => ({ sessionFile: "same.jsonl", pendingUi: new Map() });
  const first = channel();
  for (const ch of [first, first, channel()]) runtime.forwardChannelEvent(ch, { type: "message_update" });
  assert.ok(seen[0] < seen[1] && seen[1] < seen[2]);
});

test("only complete empty sessions are cleanup candidates and busy channels survive cleanup", async (t) => {
  const { write } = fixture(t);
  const empty = write("empty");
  const partial = write("partial");
  fs.appendFileSync(partial, '{"type":"message",');
  fs.writeFileSync(write("other"), '{"type":"unrelated"}\n');
  fs.appendFileSync(write("custom"), '{"type":"custom_message","content":"保留"}\n');
  fs.appendFileSync(write("summary"), '{"type":"compaction","summary":"保留"}\n');
  assert.deepEqual(await sessions.listMessagelessSessions(), [empty]);
  const pool = new Map([[empty, { streaming: true, client: { stop: () => assert.fail("busy channel stopped") } }]]);
  const call = ipc({ channelManager: { pool, activeChannel: () => pool.get(empty) } });
  assert.deepEqual(await call("deleteIfEmpty", {}, empty), { ok: true, deleted: false });
  pool.get(empty).streaming = false;
  assert.deepEqual(await call("deleteIfEmpty", {}, empty), { ok: true, deleted: false });
  assert.equal(pool.size, 1);
});

test("empty cleanup skips new writes and unpersisted sessions without rescanning the directory", async (t) => {
  const { write } = fixture(t);
  const file = write("race");
  const call = ipc({ sessionHasMessages: async (target) => {
    fs.appendFileSync(target, '{"type":"message","message":{"role":"user","content":"just arrived"}}\n');
    return false;
  } });
  assert.deepEqual(await call("deleteIfEmpty", {}, file), { ok: true, deleted: false });
  const unlisted = ipc({ listSessions: () => assert.fail("unexpected scan") });
  assert.equal((await unlisted("deleteIfEmpty", {}, file + "-new.jsonl")).missing, true);
  const empty = write("cleanable");
  const trashItem = t.mock.fn();
  assert.deepEqual(await ipc({ shell: { trashItem } })("deleteIfEmpty", {}, empty), { ok: true, deleted: true });
  assert.deepEqual(trashItem.mock.calls[0].arguments, [empty]);
});

test("search filters tool lines, handles multibyte text and escaped roles, invalidates after append", async (t) => {
  const { write } = fixture(t);
  const file = write("search", [{ role: "user", content: "用户问题" },
    { role: "toolResult", content: [{ type: "text", text: "不应命中".repeat(10000) }] },
    { role: "assistant", content: [{ type: "text", text: "好".repeat(32000) + "Answer答案" }] }]);
  assert.deepEqual(await sessions.searchSessionContents("不应命中"), []);
  assert.equal((await sessions.searchSessionContents("answer答案"))[0].count, 1);
  fs.appendFileSync(file, '{"type":"message","message":{"role":"\\u0075ser","content":"answer答案"}}\n');
  assert.equal((await sessions.searchSessionContents("answer答案"))[0].count, 2);
  assert.deepEqual(await sessions.searchSessionContents("答案", { signal: AbortSignal.abort() }), []);
});

test("superseded searches are cancelled only within their own window", async () => {
  const signals = [];
  const call = ipc({ searchSessionContents: async (_, { signal }) => { signals.push(signal); return []; } });
  const a = { sender: {} };
  const b = { sender: {} };
  await Promise.all([call("search", a, "old"), call("search", b, "other"), call("search", a, "new")]);
  assert.deepEqual(signals.map((s) => s.aborted), [true, false, false]);
});

test("clear uses one list lookup, checks each file, and history IPC rejects out-of-root paths", async (t) => {
  const { root, write } = fixture(t);
  const files = [write("first"), write("second"), write("third")];
  const trash = [];
  const listSessions = t.mock.fn(sessions.listSessions);
  const call = ipc({ listSessions, shell: { trashItem: async (file) => { trash.push(file); } } });
  const outside = path.join(root, "other.jsonl");
  for (const name of ["historyPage", "historyMessage", "prepareHistory", "initialHistory", "delete"]) {
    assert.match((await call(name, {}, outside, "entry")).error, /路径无效/);
  }
  assert.equal((await call("clear")).ok, true);
  assert.deepEqual(trash.sort(), files.sort());
  assert.equal(listSessions.mock.callCount(), 1);
  const stale = await sessions.listSessions();
  fs.appendFileSync(stale[0].file, "\n");
  const race = ipc({ listSessions: async () => stale, shell: { trashItem: async () => assert.fail("changed file removed") } });
  assert.match((await race("clear")).error, /已变更/);
});
