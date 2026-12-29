"use strict";

const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { DatabaseSync } = require("node:sqlite");
const db = require("../src/main/db");
const postgres = require("../src/main/db/postgres");

test("独占 PostgreSQL 连接关闭时等待客户端结束，断线拒绝不泄漏", async () => {
  let finish;
  const pending = new Promise((resolve) => { finish = resolve; });
  let closed = false;
  const shuttingDown = postgres.closeRaw({ conn: { end: () => pending }, tunnel: { close: () => { closed = true; } } });
  assert.equal(closed, true);
  let completed = false;
  shuttingDown.then(() => { completed = true; });
  await Promise.resolve();
  assert.equal(completed, false);
  finish();
  await shuttingDown;
  assert.equal(completed, true);
  await postgres.closeRaw({ conn: { end: () => Promise.reject(new Error("已断线")) } });
});

test("控制台手动事务独占连接：未提交不可见、提交可见、回滚和断线不留修改", async (t) => {
  const dir = fs.mkdtempSync(path.join(process.env.PI_TEST_ROOT || os.tmpdir(), "db-console-tx-"));
  t.after(() => { db.shutdown(); fs.rmSync(dir, { recursive: true, force: true }); });
  const filePath = path.join(dir, "data.sqlite");
  const conn = new DatabaseSync(filePath);
  conn.exec("CREATE TABLE items (id INTEGER PRIMARY KEY)");
  conn.close();
  const id = "aabbccddeeff";
  const config = { dbSources: { [id]: { id, name: "Local", type: "sqlite", filePath } } };
  const handlers = new Map();
  db.registerIpc({
    loadConfig: () => config, saveConfig() {}, sendToRenderer() {},
    secretCodec: { encrypt: (v) => v, decrypt: (v) => v },
    ipc: { handle: (name, handler) => handlers.set(name, handler) },
  });
  const sender = new EventEmitter();
  sender.id = 41;
  const event = { sender };
  const invoke = (name, ...args) => handlers.get(name)(event, ...args);
  const query = (sql, transactionId) => invoke("db:query", id, sql, null, null, 100, { transactionId });
  const start = await invoke("db:beginTransaction", id, null, null);
  assert.equal(start.ok, true, start.error);
  const token = start.transactionId;
  assert.equal((await query("INSERT INTO items VALUES (1)", token)).ok, true);
  assert.equal((await query("SELECT count(*) AS n FROM items")).rows[0].n, 0);
  const stranger = new EventEmitter(); stranger.id = 42;
  assert.match((await handlers.get("db:commitTransaction")({ sender: stranger }, id, token)).error, /不属于当前控制台/);
  assert.match((await handlers.get("db:query")({ sender: stranger }, id, "INSERT INTO items VALUES (99)", null, null, 100, { transactionId: token })).error, /不属于当前控制台/);
  assert.equal((await invoke("db:commitTransaction", id, token)).ok, true);
  assert.equal((await query("SELECT count(*) AS n FROM items")).rows[0].n, 1);

  const second = (await invoke("db:beginTransaction", id, null, null)).transactionId;
  await query("INSERT INTO items VALUES (2)", second);
  assert.equal((await invoke("db:rollbackTransaction", id, second)).ok, true);
  assert.equal((await query("SELECT count(*) AS n FROM items")).rows[0].n, 1);

  const third = (await invoke("db:beginTransaction", id, null, null)).transactionId;
  await query("INSERT INTO items VALUES (3)", third);
  sender.emit("did-start-navigation");
  await new Promise(setImmediate);
  assert.equal((await query("SELECT count(*) AS n FROM items")).rows[0].n, 1);
  assert.equal((await query("INSERT INTO items VALUES (4)", third)).ok, false);
  const fourth = (await invoke("db:beginTransaction", id, null, null)).transactionId;
  await query("INSERT INTO items VALUES (4)", fourth);
  await invoke("db:disconnect", id);
  assert.equal((await query("SELECT count(*) AS n FROM items")).rows[0].n, 1);
  assert.match((await query("/* comment */ COMMIT")).error, /事务按钮/);
  assert.match((await query("-- comment\nEND")).error, /事务按钮/);
  assert.match((await query("# comment\nCOMMIT")).error, /事务按钮/);
});
