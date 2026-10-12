"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { EventEmitter } = require("node:events");
const test = require("node:test");
const vm = require("node:vm");
const { createRequire } = require("node:module");
const { validateReadOnlySql, publicSource } = require("../src/main/db/agent-tools");

function load(name, replacements = {}) {
  const file = path.join(__dirname, "../src/main/db", name);
  const module = { exports: {} };
  const localRequire = createRequire(file);
  vm.runInNewContext(fs.readFileSync(file, "utf8"), {
    module, Buffer, Date, console, setTimeout, clearTimeout,
    require: (id) => replacements[id] || localRequire(id),
  }, { filename: file });
  return module.exports;
}

function fixture(respond = () => ({}), connectError = null) {
  const calls = [];
  class Request extends EventEmitter {
    constructor(sql, callback) { super(); this.sql = sql; this.callback = callback; this.params = []; }
    setTimeout(timeout) { this.timeout = timeout; }
    addParameter(name, type, value) { this.params.push({ name, type, value }); }
    cancel() { this.cancelled = true; }
  }
  class Connection extends EventEmitter {
    constructor(config) { super(); this.config = config; calls.push(["connect", config]); }
    connect(callback) { callback(connectError); }
    close() { this.closed = true; this.emit("end"); }
    execSql(request) { this.dispatch(request, "parameterized"); }
    execSqlBatch(request) { this.dispatch(request, "batch"); }
    dispatch(request, method) {
      calls.push([method, request]);
      setImmediate(() => {
        const result = respond(request);
        for (const rows of result.sets || (result.rows ? [result.rows] : [])) {
          const names = rows.length ? [...new Set(rows.flatMap((row) => Object.keys(row)))] : ["value"];
          const metadata = names.map((colName) => ({ colName, type: { name: "NVarChar" } }));
          request.emit("columnMetadata", metadata);
          for (const row of rows) {
            request.emit("row", metadata.map((column) => ({ metadata: column, value: row[column.colName] })));
            if (request.cancelled) break;
          }
          if (request.cancelled) break;
        }
        const error = request.cancelled ? Object.assign(new Error("cancelled"), { code: "ECANCEL" }) : result.error;
        request.callback(error, result.affectedRows || 0);
      });
    }
    beginTransaction(cb) { calls.push(["begin"]); cb(); }
    commitTransaction(cb) { calls.push(["commit"]); cb(); }
    rollbackTransaction(cb) { calls.push(["rollback"]); cb(); }
  }
  const TYPES = Object.fromEntries(["Int", "BigInt", "Float", "Bit", "NVarChar", "VarBinary", "DateTime2"].map((name) => [name, name]));
  let tunnelClosed = 0;
  const core = load("mssql-connection.js", {
    "./drivers": { requireDriver: (id) => { assert.equal(id, "mssql"); return { Connection, Request, TYPES }; } },
    "./ssh-tunnel": { openTunnel: async (config) => { calls.push(["tunnel", config]); return { port: 40001, close: () => { tunnelClosed++; } }; } },
  });
  const adapter = load("mssql.js", { "./mssql-connection": core });
  return { core, adapter, calls, tunnelClosed: () => tunnelClosed };
}

test("SQL Server 默认 SQL 认证、TLS 校验、1433 端口；隧道保留原证书主机名", async () => {
  const f = fixture();
  const raw = await f.core.createRaw({ host: "db.test", user: "reader", password: "secret", database: "sales", ssh: { enabled: true } });
  assert.equal(raw.conn.config.server, "127.0.0.1");
  assert.equal(raw.conn.config.options.port, 40001);
  assert.equal(raw.conn.config.options.serverName, "db.test");
  assert.equal(raw.conn.config.options.encrypt, true);
  assert.equal(raw.conn.config.options.trustServerCertificate, false);
  assert.equal(raw.conn.config.authentication.options.password, "secret");
  assert.equal(f.calls[0][1].targetPort, 1433);
  await f.core.closeRaw(raw);
  assert.equal(f.tunnelClosed(), 1);
  const plain = await f.core.createRaw({ ssl: { enabled: false }, trustServerCertificate: true });
  assert.equal(plain.conn.config.options.encrypt, false);
  assert.equal(plain.conn.config.options.trustServerCertificate, true);
  assert.equal(plain.conn.config.options.database, "master");
  plain.conn.emit("databaseChange", "other");
  await f.adapter.listDatabases(plain);
  assert.equal(f.calls.at(-2)[1].sql, "USE [master]");
  assert.match(f.calls.at(-1)[1].sql, /sys.schemas/);
  const failed = fixture(undefined, new Error("login failed"));
  await assert.rejects(failed.core.createRaw({ ssh: { enabled: true } }), /login failed/);
  assert.equal(failed.tunnelClosed(), 1);
});

test("SQL Server 参数绑定、可序列化值、串行执行、超时与错误后继续", async () => {
  const f = fixture((request) => request.sql === "bad" ? { error: new Error("syntax") } : {
    rows: [{ id: 9007199254740993n, bytes: Buffer.from([1, 255]), date: new Date("2026-01-01Z"), empty: null }],
  });
  const raw = await f.core.createRaw({});
  const result = await f.core.run(raw, "SELECT @p1", ["中文'", 10, true, 2147483648], { timeoutMs: 1234 });
  assert.equal(result.rows[0].id, "9007199254740993");
  assert.equal(result.rows[0].bytes, "0x01ff");
  assert.equal(result.rows[0].date, "2026-01-01T00:00:00.000Z");
  const request = f.calls[1][1];
  assert.equal(request.timeout, 1234);
  assert.deepEqual(request.params.map((param) => param.type), ["NVarChar", "Int", "Bit", "BigInt"]);
  const bad = f.core.run(raw, "bad");
  const good = f.core.run(raw, "SELECT 2");
  await assert.rejects(bad, /syntax/);
  await good;
  assert.deepEqual(f.calls.slice(2).map((call) => call[1].sql), ["bad", "SELECT 2"]);
});

test("SQL Server 行上限只在只读查询取消，普通批处理执行完且多个结果集不混列", async () => {
  const f = fixture(() => ({ sets: [[{ a: 1 }, { a: 2 }, { a: 3 }], [{ b: "x" }]] }));
  const raw = await f.core.createRaw({});
  const result = await f.core.run(raw, "SELECT a; SELECT b", undefined, { maxRows: 2 });
  assert.equal(result.rows.length, 2);
  assert.equal(result.truncated, true);
  assert.equal(result.resultSets[1].rows[0].b, "x");
  assert.equal(f.calls[1][1].cancelled, undefined);
  const read = await f.core.runReadOnly(raw, "WITH x AS (SELECT 1 AS a) SELECT a FROM x ORDER BY a", { maxRows: 2 });
  assert.equal(read.rows.length, 2);
  assert.equal(f.calls[2][1].cancelled, true);
  await assert.rejects(async () => f.core.runReadOnly(raw, "SELECT 1; DELETE FROM t"), /一条 SQL/);
  assert.equal(f.calls.length, 3);
});

test("SQL Server 真取消、事务协议与 SHOWPLAN 失败时恢复会话状态", async () => {
  const f = fixture((request) => request.sql.includes("bad") ? { error: new Error("syntax") } : {});
  const raw = await f.core.createRaw({});
  await f.core.txBegin(raw);
  await f.core.txCommit(raw);
  await f.core.txBegin(raw);
  await f.core.txRollback(raw);
  assert.deepEqual(f.calls.slice(1).map((call) => call[0]), ["begin", "commit", "begin", "rollback"]);
  const pending = f.core.run(raw, "SELECT 1");
  await Promise.resolve();
  assert.equal(f.core.cancel(raw), true);
  await assert.rejects(pending, (error) => error.code === "ECANCEL");
  assert.equal(f.core.cancel(raw), false);
  const plan = f.core.explain(raw, "SELECT bad");
  const other = f.core.run(raw, "SELECT 2");
  await assert.rejects(plan, /syntax/);
  await other;
  assert.deepEqual(f.calls.slice(-4).map((call) => call[1].sql), ["SET SHOWPLAN_XML ON", "SELECT bad", "SET SHOWPLAN_XML OFF", "SELECT 2"]);
});

test("SQL Server 元数据、参数化分页及单行编辑使用 Schema 和正确的 T-SQL", async () => {
  const f = fixture((request) => {
    if (request.sql.includes("sys.schemas") && !request.sql.includes("JOIN")) return { rows: [{ name: "dbo" }, { name: "sales" }] };
    if (request.sql.includes("sys.columns c")) return { rows: [
      { name: "id", typeName: "int", nullable: false, isPk: true, identityColumn: true, seed: 1, increment: 1 },
      { name: "name", typeName: "nvarchar", maxLength: 80, nullable: true },
      { name: "version", typeName: "rowversion", generatedAlways: 0 },
    ] };
    if (request.sql.includes("COUNT_BIG")) return { rows: [{ n: "5" }] };
    if (request.sql.startsWith("SELECT *")) return { rows: [{ id: 1, name: "中文" }] };
    return { affectedRows: 1 };
  });
  const raw = await f.core.createRaw({});
  assert.deepEqual(Array.from((await f.adapter.listDatabases(raw)).schemas), ["dbo", "sales"]);
  const columns = await f.adapter.listColumns(raw, "sales", "items");
  assert.equal(columns[1].type, "nvarchar(40)");
  assert.equal(columns[0].extra, "identity");
  assert.equal(columns[2].generated, true);
  const page = await f.adapter.openTable(raw, { schema: "sa]les", table: "it]ems", offset: 0, limit: 10 });
  assert.equal(page.total, 5);
  assert.equal(page.pk[0], "id");
  const pageRequest = f.calls.find((call) => call[1]?.sql?.startsWith("SELECT *"))[1];
  assert.match(pageRequest.sql, /FROM \[sa\]\]les\]\.\[it\]\]ems\] ORDER BY \[id\] OFFSET @p1/);
  assert.deepEqual(pageRequest.params.map((param) => param.type), ["Int", "Int"]);
  await f.adapter.updateCell(raw, { schema: "sales", table: "items", column: "name", value: "a'", pk: ["id"], pkValues: { id: 1 } });
  const update = f.calls.at(-1)[1];
  assert.match(update.sql, /^UPDATE TOP \(1\) \[sales\]\.\[items\] SET \[name\] = @p1 WHERE \[id\] = @p2$/);
  assert.equal(update.params[0].value, "a'");
  await f.adapter.insertRow(raw, { table: "items", values: {} });
  assert.match(f.calls.at(-1)[1].sql, /INSERT INTO \[dbo\]\.\[items\] DEFAULT VALUES/);
  await f.adapter.deleteRow(raw, { table: "items", pk: [], snapshot: { name: null, id: 1 } });
  assert.match(f.calls.at(-1)[1].sql, /DELETE TOP \(1\).*\[name\] IS NULL AND \[id\] = @p1/);
  await assert.rejects(f.adapter.openTable(raw, { table: "items", where: "1=1; DELETE FROM items", offset: 0, limit: 10, readOnly: true }), /一条 SQL/);
  const view = fixture(() => ({ rows: [{ ddl: null, isView: 1 }] }));
  await assert.rejects(view.adapter.ddl(await view.core.createRaw({}), { table: "view" }), /VIEW DEFINITION/);
});

test("SQL Server 模型只读策略匹配 T-SQL 引号与序列、锁和远程访问边界", () => {
  for (const sql of ["SELECT [odd]];name] FROM [dbo].[items]", "SELECT 'a\\' AS v", "SELECT 1 /* outer /* nested */ comment */", "WITH x AS (SELECT 1 AS n) SELECT n FROM x UNION ALL SELECT 2", "SELECT (SELECT 1) AS n"]) {
    assert.equal(validateReadOnlySql(sql, "mssql"), sql);
  }
  for (const sql of [
    "SELECT NEXT VALUE FOR dbo.seq", "SELECT * FROM OPENROWSET('SQLNCLI', 'remote', 'SELECT 1')",
    "SELECT * FROM [OPENQUERY](server, 'SELECT 1')", "SELECT * FROM t WITH (UPDLOCK)",
    "SELECT 1 DBCC CHECKDB", "SELECT 1 WAITFOR DELAY '00:00:01'", "SELECT '\\'; DELETE FROM t -- 'escaped'",
    "SELECT 1 SELECT 2", "SELECT 1 PRINT 'second statement'", "SELECT 1 DECLARE @n int",
  ]) assert.throws(() => validateReadOnlySql(sql, "mssql"), /拒绝|不允许|一条 SQL/);
  assert.equal(publicSource({ id: "one", type: "mssql" }).defaultScope, "dbo");
  assert.equal(publicSource({ id: "one", type: "mssql" }).scopeKind, "schema");
});

test("SQL Server 面板和模型池按适配器路由，不使用 LIMIT 或不支持的只读事务语法", async (t) => {
  const f = fixture((request) => request.sql === "SELECT 1; SELECT 2" ? { sets: [
    Array.from({ length: 5 }, (_, n) => ({ n })), Array.from({ length: 5 }, (_, n) => ({ other: n })),
  ] } : { rows: [{ v: request.sql.includes("ProductVersion") ? "16.0" : "ok" }] });
  const db = load("index.js", { "./mssql": f.adapter });
  t.after(() => db.shutdown());
  const handlers = new Map();
  const source = { id: "sqlserver", type: "mssql", name: "SQL Server", database: "sales", readOnly: true };
  db.registerIpc({
    loadConfig: () => ({ dbSources: { sqlserver: source } }), saveConfig() {}, sendToRenderer() {},
    secretCodec: { encrypt: (value) => value, decrypt: (value) => value },
    ipc: { handle: (name, handler) => handlers.set(name, handler) },
  });
  const query = await handlers.get("db:query")({}, source.id, "SELECT 1", "sales", "dbo", 10, {});
  assert.equal(query.ok, true, query.error);
  assert.equal(query.rows[0].v, "ok");
  await db.startAgentBridge();
  const env = db.agentBridgeEnvironment();
  const response = await fetch(`${env.PI_DESKTOP_DATABASE_BRIDGE}/tool`, {
    method: "POST", headers: { authorization: `Bearer ${env.PI_DESKTOP_DATABASE_TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify({ action: "query", source: source.id, scope: "dbo", sql: "WITH x AS (SELECT 1 AS v) SELECT v FROM x ORDER BY v" }),
  });
  assert.equal((await response.json()).ok, true);
  for (const call of f.calls.filter((entry) => entry[1]?.sql)) assert.doesNotMatch(call[1].sql, /\bLIMIT\b|BEGIN TRANSACTION READ ONLY/);
  source.readOnly = false;
  const batch = await handlers.get("db:query")({}, source.id, "SELECT 1; SELECT 2", "sales", "dbo", 2, {});
  assert.equal(batch.ok, true, batch.error);
  assert.equal(batch.rows.length, 2);
  assert.equal(batch.resultSets[1].rows.length, 2);
  assert.equal(batch.resultSets[1].truncated, true);
});
