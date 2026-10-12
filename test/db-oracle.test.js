"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const read = (file) => fs.readFileSync(path.join(__dirname, "..", "src", file), "utf8");

function load(driver, openTunnel = async () => null, { platform = "win32", legacy = {} } = {}) {
  const module = { exports: {} };
  vm.runInNewContext(read("main/db/oracle.js"), {
    module, Buffer, Date, console, process: { platform },
    require: (id) => id === "./drivers" ? { requireDriver: () => driver }
      : id === "./oracle-legacy" ? {
        ...require("../src/main/db/oracle-legacy"), legacyRuntime: () => null, ...legacy,
      }
      : id === "./ssh-tunnel" ? { openTunnel } : require(id),
  });
  return module.exports;
}

function rows(data) {
  return { rows: data, metaData: Object.keys(data[0] || {}).map((name) => ({ name })) };
}

test("Oracle 默认保持 Thin，Thick 在建连前初始化且进程内只初始化一次", async () => {
  const calls = [];
  const driver = {
    thin: true,
    initOracleClient(options) { calls.push(["init", options.libDir]); this.thin = false; },
    async getConnection(options) { calls.push(["connect", options]); return {}; },
  };
  const oracle = load(driver);
  await oracle.createRaw({ host: "db.test", user: "u", password: "p", serviceName: "orcl" });
  assert.equal(calls.length, 1);
  assert.equal(calls[0][1].connectString, "db.test:1521/orcl?connect_timeout=15&transport_connect_timeout=15");
  assert.equal(calls[0][1].password, "p");
  const config = { oracleThick: true, oracleClientDir: " C:\\oracle\\instantclient_19 " };
  await oracle.createRaw(config);
  await oracle.createRaw(config);
  await oracle.createRaw({}); // 默认数据源可以复用已启用的 Thick 模式
  assert.deepEqual(calls.map(([name]) => name), ["connect", "init", "connect", "connect", "connect"]);
  assert.equal(calls[1][1], "C:\\oracle\\instantclient_19");
  await assert.rejects(oracle.createRaw({ ...config, oracleClientDir: "C:\\other" }), /更换目录请重启/);
});

test("客户端加载失败可修正后重试，Thin 已锁定时提示保存并重启", async () => {
  let connected = 0;
  let fail = "DPI-1047";
  const driver = {
    thin: true,
    initOracleClient() { if (fail) throw new Error(fail); this.thin = false; },
    async getConnection() { connected++; return {}; },
  };
  const oracle = load(driver);
  await assert.rejects(oracle.createRaw({ oracleThick: true }), /Instant Client 19 Basic.*DPI-1047/);
  fail = "NJS-118";
  await assert.rejects(oracle.createRaw({ oracleThick: true }), /已使用 Oracle Thin.*重启/);
  assert.equal(connected, 0);
  fail = "";
  await oracle.createRaw({ oracleThick: true });
  assert.equal(connected, 1);
});

test("Linux Thick 使用系统库搜索路径，不传 libDir", async () => {
  let options;
  const driver = {
    thin: true,
    initOracleClient(value) { options = value; this.thin = false; },
    async getConnection() { return {}; },
  };
  const oracle = load(driver, undefined, { platform: "linux" });
  await assert.rejects(oracle.createRaw({ oracleThick: true, oracleClientDir: "/opt/oracle" }), /系统库搜索路径/);
  await oracle.createRaw({ oracleThick: true });
  assert.deepEqual(Object.keys(options), []);
});

test("旧版/旧口令错误给出兼容指引，普通错误保留原样，失败释放 SSH 隧道", async () => {
  let closed = 0;
  let error;
  const oracle = load({ async getConnection(config) {
    assert.match(config.connectString, /^127\.0\.0\.1:41234\//);
    throw error;
  } }, async (config) => {
    assert.equal(config.targetHost, "db.test");
    assert.equal(config.targetPort, 1521);
    return { port: 41234, close: () => { closed++; } };
  });
  for (const code of ["NJS-138", "NJS-116", "ORA-01017"]) {
    error = Object.assign(new Error(code), { code });
    await assert.rejects(oracle.createRaw({ host: "db.test", ssh: { enabled: true } }), (actual) => {
      if (code === "ORA-01017") assert.equal(actual, error);
      else { assert.match(actual.message, /兼容旧版 Oracle/); assert.equal(actual.cause, error); }
      return true;
    });
  }
  assert.equal(closed, 3);
});

test("只在兼容错误时自动切换，尊重关闭选项，切换失败仍释放隧道", async () => {
  const runtime = { libDir: "client19" };
  let error;
  let fallbackFailure = false;
  let switched = 0;
  let closed = 0;
  const oracle = load({ getConnection: async () => { throw error; } },
    async () => ({ port: 41234, close: () => { closed++; } }), { legacy: {
      legacyRuntime: () => runtime,
      connectLegacy: async (actual, options) => {
        assert.equal(actual, runtime);
        assert.match(options.connectString, /^127\.0\.0\.1:41234\//);
        assert.equal(options.password, "secret");
        switched++;
        if (fallbackFailure) throw new Error("ORA-01017");
        return { close: async () => {} };
      },
    } });
  const config = { ssh: { enabled: true }, password: "secret" };
  for (const code of ["NJS-138", "NJS-116", "ORA-03134", "DPI-1047", "NJS-118"]) {
    error = new Error("wrapped", { cause: new Error(code) });
    await oracle.closeRaw(await oracle.createRaw(config));
  }
  assert.equal(switched, 5);
  for (const code of ["ORA-01017", "ECONNREFUSED"]) {
    error = new Error(code);
    await assert.rejects(oracle.createRaw(config), (actual) => actual === error);
  }
  error = new Error("ORA-03134");
  await assert.rejects(oracle.createRaw({ ...config, oracleAutoLegacy: false }), /ORA-03134/);
  assert.equal(switched, 5);
  fallbackFailure = true;
  await assert.rejects(oracle.createRaw(config), /原错误 ORA-03134.*ORA-01017/);
  assert.equal(closed, 9);
});

test("版本探测与连接测试不依赖 12c 语法，版本查询失败时使用 DB_NAME", async () => {
  let denyVersion = false;
  let closed = 0;
  const conn = {
    async execute(sql) {
      assert.doesNotMatch(sql, /FETCH|CON_NAME/);
      if (sql.includes("v$version")) {
        if (denyVersion) throw new Error("ORA-00942");
        assert.match(sql, /ROWNUM = 1/);
        return rows([{ v: "Oracle Database 11g Enterprise Edition Release 11.2.0.4.0" }]);
      }
      assert.match(sql, /DB_NAME/);
      return rows([{ V: "USER@ORCL" }]);
    },
    async close() { await Promise.resolve(); closed++; },
  };
  const oracle = load({ getConnection: async () => conn });
  assert.match(await oracle.probeVersion({ conn, oracledb: {} }), /Oracle/);
  assert.match((await oracle.testConnection({})).serverVersion, /11\.2/);
  denyVersion = true;
  assert.equal((await oracle.testConnection({})).serverVersion, "USER@ORCL");
  assert.equal(closed, 2);
  await oracle.closeRaw({ conn: { close: async () => { throw new Error("closed"); } }, tunnel: { close() { closed++; } } });
  assert.equal(closed, 3);
});

test("11g 分页保留筛选/排序，隐藏内部行号且不吞掉用户同名列", async () => {
  const oracle = load({});
  let queries = 0;
  const raw = { oracledb: {}, conn: { async execute(sql) {
    queries++;
    assert.doesNotMatch(sql, /OFFSET|FETCH/);
    assert.match(sql, /FROM "APP"\."ITEMS" WHERE "ID" > 0 ORDER BY "ID" DESC/);
    const alias = /ROWNUM AS "([^"]+)"/.exec(sql)?.[1];
    if (alias) {
      assert.ok(alias.length <= 30);
      assert.match(sql, /ROWNUM <= 6\) WHERE ".+" > 4$/);
    } else assert.match(sql, /ROWNUM <= 2$/);
    return rows([{ ID: 5, __PI_ROWNUM__: "user data", ...(alias ? { [alias]: 5 } : {}) }]);
  } } };
  for (const offset of [0, 4]) {
    const page = await oracle.openTable(raw, {
      schema: "APP", table: "ITEMS", where: '"ID" > 0', orderBy: [{ column: "ID", dir: "desc" }],
      offset, limit: 2, metadata: false,
    });
    assert.deepEqual(Array.from(page.columns, (c) => c.name), ["ID", "__PI_ROWNUM__"]);
    assert.deepEqual(Object.keys(page.rows[0]), ["ID", "__PI_ROWNUM__"]);
    assert.equal(page.rows[0].__PI_ROWNUM__, "user data");
    assert.equal(page.total, null);
  }
  await assert.rejects(oracle.openTable(raw, { table: "ITEMS", offset: Infinity, limit: 1 }), /分页参数无效/);
  assert.equal(queries, 2);
});

test("11g schema 列表回退旧目录，数据页仍返回总数和主键", async () => {
  const oracle = load({});
  const raw = { oracledb: {}, conn: { async execute(sql) {
    if (sql.includes("oracle_maintained")) throw new Error("ORA-00904");
    if (sql.includes("SESSION_USER")) return rows([{ U: "APP" }]);
    if (sql.includes("all_users")) return rows([{ NAME: "APP" }]);
    if (sql.includes("COUNT(*)")) return rows([{ N: 7 }]);
    if (sql.includes("all_tab_columns")) return rows([{ name: "ID", type: "NUMBER", nullable: "N", isPk: 1 }]);
    return rows([{ ID: 1 }]);
  } } };
  assert.deepEqual(Array.from((await oracle.listDatabases(raw)).schemas), ["APP"]);
  const page = await oracle.openTable(raw, { schema: "APP", table: "ITEMS", offset: 0, limit: 2 });
  assert.equal(page.total, 7);
  assert.deepEqual(Array.from(page.pk), ["ID"]);
});

test("AI 只读查询的 Oracle 限行 SQL 也兼容 11g", () => {
  const source = read("main/db/index.js");
  const start = source.indexOf("function limitedAgentSql(");
  const end = source.indexOf("\nfunction boundedConsoleSql", start);
  const oracle = {};
  const limit = vm.runInNewContext(`${source.slice(start, end)}; limitedAgentSql`, { oracle, mssql: {} });
  assert.equal(limit(oracle, "SELECT * FROM items ORDER BY id", 5), 'SELECT * FROM (SELECT * FROM items ORDER BY id) "PI_DATABASE_TOOL" WHERE ROWNUM <= 5');
});

test("Oracle DATE 保持本地墙钟时间、NUMBER 不丢精度、CLOB 可读", async () => {
  const oracle = load({});
  let options;
  const raw = { oracledb: { OUT_FORMAT_OBJECT: 4002, DB_TYPE_NUMBER: 2010 }, conn: {
    async execute(_sql, _binds, opts) {
      options = opts;
      return rows([{ D: new Date(2026, 0, 1, 12, 34, 56), N: "123456789012345678901234567890", C: { getData: async () => "完整的中文 CLOB" } }]);
    },
  } };
  const result = await oracle.run(raw, "SELECT D, N, C FROM T");
  assert.deepEqual(Array.from(options.fetchAsString), [2010]);
  assert.equal(result.rows[0].D, "2026-01-01 12:34:56");
  assert.equal(result.rows[0].N, "123456789012345678901234567890");
  assert.equal(result.rows[0].C, "完整的中文 CLOB");
});
