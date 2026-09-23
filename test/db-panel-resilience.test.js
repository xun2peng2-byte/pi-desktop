"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const { EventEmitter } = require("node:events");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const root = path.join(__dirname, "..", "src");
const read = (file) => fs.readFileSync(path.join(root, file), "utf8");

function element() {
  return {
    isConnected: true,
    querySelector(selector) {
      if (selector === ".db-ai-input") return { value: "统计订单" };
      if (selector === ".db-ai-status") return this.status;
      if (selector === ".db-ai-result") return this.result;
      return null;
    },
    status: { innerHTML: "" },
    result: { hidden: true, innerHTML: "" },
    classList: {
      values: new Set(),
      toggle(name, value) { value ? this.values.add(name) : this.values.delete(name); },
      remove(name) { this.values.delete(name); },
    },
  };
}

test("AI schema/API reject clears busy state and exposes an error", async () => {
  const source = read("renderer/db-panel-ai.js");
  const start = source.indexOf("  function setStatus");
  const end = source.indexOf("\n  function insertSql", start);
  const context = vm.createContext({ escapeHtml: String, DbViews: {}, copyText() {} });
  const send = vm.runInContext(`${source.slice(start, end)}; send`, context);
  const el = element();
  const a = {
    mode: "ask",
    el,
    c: {
      tab: { dialect: "postgres", schema: "public" },
      panel: { schemaContext: async () => { throw new Error("schema down"); } },
      ctx: { api: { dbAiSql: async () => ({ ok: true }) } },
    },
  };

  await send(a);
  assert.equal(a.busy, false);
  assert.equal(el.classList.values.has("busy"), false);
  assert.match(el.status.innerHTML, /schema down/);
});

test("AI sends only one request while the first request is pending", async () => {
  const source = read("renderer/db-panel-ai.js");
  const start = source.indexOf("  function setStatus");
  const end = source.indexOf("\n  function insertSql", start);
  const context = vm.createContext({ escapeHtml: String, DbViews: { aiResult: () => "" }, copyText() {} });
  const send = vm.runInContext(`${source.slice(start, end)}; send`, context);
  const el = element();
  let release;
  let schemaCalls = 0;
  let aiCalls = 0;
  const a = {
    mode: "ask",
    el,
    c: {
      tab: { dialect: "postgres", schema: "public" },
      panel: { schemaContext: async () => { schemaCalls++; await new Promise((resolve) => { release = resolve; }); return "users"; } },
      ctx: { api: { dbAiSql: async () => { aiCalls++; return { ok: true, sql: "SELECT 1", raw: "" }; } } },
    },
  };

  const first = send(a);
  const second = send(a);
  assert.equal(schemaCalls, 1);
  assert.equal(await second, undefined);
  assert.equal(aiCalls, 0);
  release();
  await Promise.all([first, second]);
  assert.equal(aiCalls, 1);
});

test("不同窗口的 AI SQL 请求在主进程串行，结果不会串线", async () => {
  const source = read("main/db/index.js");
  const start = source.indexOf("function aiSql(");
  const end = source.indexOf("\nfunction buildAiPrompt", start);
  const client = new EventEmitter();
  const sent = [];
  client.sendCommand = async ({ message }) => { sent.push(message); };
  const context = {
    ensureAiClient: async () => ({ client }), buildAiPrompt: ({ question }) => question,
    extractAssistantText: (message) => message.content[0].text,
    extractSql: (text) => text, AI_TIMEOUT_MS: 1000, setTimeout, clearTimeout,
  };
  const aiSql = vm.runInNewContext(`let aiSqlQueue = Promise.resolve(); ${source.slice(start, end)}; aiSql`, context);
  const first = aiSql({ question: "A" });
  const second = aiSql({ question: "B" });
  await new Promise(setImmediate);
  assert.deepEqual(sent, ["A"]);
  client.emit("event", { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "answer A" }] } });
  client.emit("event", { type: "agent_end" });
  assert.equal((await first).sql, "answer A");
  await new Promise(setImmediate);
  assert.deepEqual(sent, ["A", "B"]);
  client.emit("event", { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "answer B" }] } });
  client.emit("event", { type: "agent_end" });
  assert.equal((await second).sql, "answer B");
});

test("SQL console dbQuery reject restores running state", async () => {
  const source = read("renderer/db-panel-console.js");
  const start = source.indexOf("  async function runStatements");
  const end = source.indexOf("\n  // ---------------------------------------------------------------------------", start);
  const errors = [];
  const context = vm.createContext({
    addResult() {},
    recordHistory() {},
  });
  const runStatements = vm.runInContext(`${source.slice(start, end)}; runStatements`, context);
  const classes = new Set();
  const c = {
    running: false,
    el: { classList: { add: (name) => classes.add(name), remove: (name) => classes.delete(name) } },
    tab: { sourceId: "s1", db: "db", schema: null },
    ctx: {
      api: { dbQuery: async () => { throw new Error("channel closed"); } },
      showErrorToast: (message) => errors.push(message),
      toast() {},
    },
  };

  await runStatements(c, ["SELECT 1"]);
  assert.equal(c.running, false);
  assert.equal(classes.has("running"), false);
  assert.deepEqual(errors, ["查询失败"]);
});

test("schema 读取失败不写入成功缓存", async () => {
  const source = read("renderer/db-panel.js");
  const start = source.indexOf("  async function schemaContext");
  const end = source.indexOf("\n  const sources =", start);
  const context = vm.createContext({
    dp: { schemaCache: new Map() },
    ctx: { api: { dbListTables: async () => ({ ok: false, error: "offline" }) } },
    SCHEMA_CACHE_TTL: 300000,
    AI_MAX_TABLES: 12,
    AI_SCHEMA_CHAR_LIMIT: 10000,
  });
  const schemaContext = vm.runInContext(`${source.slice(start, end)}; schemaContext`, context);

  await assert.rejects(schemaContext({ sourceId: "s1", db: "db", schema: null }), /offline/);
  assert.equal(context.dp.schemaCache.size, 0);
});

test("旧版逐条写入路径已删除：缺少事务 API 时不提交任何行", async () => {
  const source = read("renderer/db-panel-grid.js");
  const start = source.indexOf("  async function submit(g)");
  const end = source.indexOf("\n  async function revert", start);
  const calls = [];
  const errors = [];
  let reloaded = 0;
  const context = vm.createContext({
    dirtyCount: () => 3,
    renderTable() {},
    renderEditBar() {},
    load: () => { reloaded += 1; },
  });
  const submit = vm.runInContext(`${source.slice(start, end)}; submit`, context);
  const tab = { sourceId: "s1", db: "db", schema: null, table: "users", newRows: [{ values: { id: 1 } }, { values: { id: 2 } }, { values: { id: 3 } }], edits: new Map(), deleted: new Set() };
  const g = {
    tab,
    ctx: {
      api: { dbInsertRow: async (_id, req) => { calls.push(req.values.id); return calls.length === 1 ? { ok: true, affectedRows: 1 } : { ok: false, error: "duplicate" }; } },
      showErrorToast: (message) => errors.push(message),
      toast() {},
    },
  };

  await submit(g);
  assert.deepEqual(calls, []);
  assert.deepEqual(tab.newRows.map((row) => row.values.id), [1, 2, 3]);
  assert.equal(reloaded, 1);
  assert.match(errors[0], /部分更改可能已生效/);
});

test("批量提交走事务 API：失败整批回滚且保留待定更改", async () => {
  const source = read("renderer/db-panel-grid.js");
  const start = source.indexOf("  async function submit(g)");
  const end = source.indexOf("\n  async function revert", start);
  const ops = [];
  let reloaded = 0;
  const errors = [];
  const context = vm.createContext({
    dirtyCount: () => 1,
    renderTable() {},
    renderEditBar() {},
    load: () => { reloaded += 1; },
  });
  const submit = vm.runInContext(`${source.slice(start, end)}; submit`, context);
  const tab = { sourceId: "s1", db: "db", schema: null, table: "users", newRows: [{ values: { id: 9 } }], edits: new Map(), deleted: new Set() };
  const g = {
    tab,
    ctx: {
      api: {
        dbApplyChanges: async (_id, req) => { ops.push(...req.ops); return { ok: false, error: "第 1 项未匹配到任何行" }; },
      },
      showErrorToast: (message) => errors.push(message),
      toast() {},
    },
  };

  await submit(g);
  assert.equal(ops.length, 1);
  assert.equal(ops[0].kind, "insert");
  assert.equal(tab.newRows.length, 1);
  assert.equal(reloaded, 0);
  assert.match(errors[0], /整批回滚/);
});

test("无事务数据库拒绝批量写入而不是提交半批数据", async () => {
  const source = read("main/db/index.js");
  const start = source.indexOf("async function inTransaction(");
  const end = source.indexOf("\nconst EXPORT_PAGE_SIZE", start);
  const apply = vm.runInNewContext(`${source.slice(start, end)}; runInTransaction`);
  let writes = 0;
  const entry = { raw: {}, adapter: { insertRow: async () => { writes++; return { affectedRows: 1 }; } } };
  await assert.rejects(apply(entry, { table: "items" }, [{ kind: "insert" }, { kind: "insert" }]), /不支持事务/);
  assert.equal(writes, 0);
});

test("Oracle 只读事务期间关闭 autoCommit，退出时恢复", async () => {
  const source = read("main/db/index.js");
  const start = source.indexOf("async function runAgentReadOnly(");
  const end = source.indexOf("\nasync function describeForAgent", start);
  const states = [];
  const oracle = { run: async (raw, sql) => { states.push([sql, raw.inTx]); } };
  const runReadOnly = vm.runInNewContext(`${source.slice(start, end)}; runAgentReadOnly`, {
    oracle, mysql: {}, postgres: {}, sqlite: {}, clickhouse: {}, AGENT_QUERY_TIMEOUT_MS: 30000,
  });
  const raw = { inTx: false };
  assert.equal(await runReadOnly({ adapter: oracle, raw }, "SELECT 1", {
    execute: () => { states.push(["SELECT 1", raw.inTx]); return 42; },
  }), 42);
  assert.deepEqual(states, [["SET TRANSACTION READ ONLY", true], ["SELECT 1", true], ["ROLLBACK", true]]);
  assert.equal(raw.inTx, false);
});

test("常规 MySQL/PostgreSQL SELECT 在数据库端限行，不改写带锁或写入的 SQL", () => {
  const source = read("main/db/index.js");
  const start = source.indexOf("function limitedAgentSql(");
  const end = source.indexOf("\nasync function runAgentReadOnly", start);
  const mysql = {};
  const postgres = {};
  const pglite = {};
  const limit = vm.runInNewContext(`${source.slice(start, end)}; boundedConsoleSql`, { mysql, postgres, pglite, oracle: {} });
  assert.equal(limit(mysql, "SELECT id FROM items;", 101), "SELECT * FROM (SELECT id FROM items) AS pi_database_tool LIMIT 101");
  assert.equal(limit(postgres, "WITH x AS (SELECT 1) SELECT * FROM x", 101), "SELECT * FROM (WITH x AS (SELECT 1) SELECT * FROM x) AS pi_database_tool LIMIT 101");
  for (const sql of ["SELECT * FROM items FOR UPDATE", "SELECT 1; DELETE FROM items", "WITH changed AS (UPDATE items SET id=2 RETURNING *) SELECT * FROM changed"]) {
    assert.equal(limit(postgres, sql, 101), sql);
  }
});

test("统一剪贴板 API 的拒绝会返回失败而不是产生未处理 rejection", async () => {
  const source = read("renderer/app.js");
  const start = source.indexOf("async function copyText");
  const end = source.indexOf("\nfunction createErrorActionButton", start);
  const errors = [];
  const context = vm.createContext({
    api: { writeClipboardText: async () => { throw new Error("permission denied"); } },
    toast() {},
    showErrorToast: (message, detail) => errors.push([message, detail]),
  });
  const copyText = vm.runInContext(`${source.slice(start, end)}; copyText`, context);

  assert.equal(await copyText("secret"), false);
  assert.deepEqual(errors, [["复制失败", "permission denied"]]);
});

test("数据库适配器接收控制台查询超时", async () => {
  const mysql = require("../src/main/db/mysql");
  const postgres = require("../src/main/db/postgres");
  const clickhouse = require("../src/main/db/clickhouse");
  let mysqlRequest;
  await mysql.run({ conn: { query: async (request) => { mysqlRequest = request; return [{ affectedRows: 0 }, []]; } } }, "SELECT 1", undefined, { timeoutMs: 1234 });
  assert.deepEqual(mysqlRequest, { sql: "SELECT 1", timeout: 1234 });

  let postgresRequest;
  await postgres.run({ conn: { query: async (request) => { postgresRequest = request; return { fields: [], rows: [], rowCount: 0 }; } } }, "SELECT 1", undefined, { timeoutMs: 1234 });
  assert.equal(postgresRequest.query_timeout, 1234);

  let clickhouseRequest;
  await clickhouse.run({ conn: { query: async (request) => { clickhouseRequest = request; return { json: async () => ({ meta: [], data: [] }) }; } } }, "SELECT 1", undefined, { timeoutMs: 1234 });
  assert.deepEqual(clickhouseRequest.clickhouse_settings, { max_execution_time: 2 });

  await clickhouse.run({ conn: { query: async (request) => { clickhouseRequest = request; return { json: async () => ({ meta: [], data: [] }) }; } } }, "SELECT 1", undefined, { maxRows: 13 });
  assert.equal(clickhouseRequest.clickhouse_settings.max_result_rows, 13);

  const oracle = require("../src/main/db/oracle");
  let oracleOptions;
  await oracle.run({ oracledb: { OUT_FORMAT_OBJECT: 1 }, conn: {
    execute: async (_sql, _binds, options) => { oracleOptions = options; return { rowsAffected: 0 }; },
  } }, "SELECT 1", [], { maxRows: 13 });
  assert.equal(oracleOptions.maxRows, 13);
});
