"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const { connectLegacy, compatibilityCode } = require("../src/main/db/oracle-legacy");
const { encode, decode } = require("../src/main/db/oracle-ipc");

// 只替换数据库端：真实启动 worker 并经过 JSON IPC；不冒充真实 Oracle 连接测试。
function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(process.env.PI_TEST_ROOT || os.tmpdir(), "oracle-worker-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const driver = path.join(root, "driver.cjs");
  fs.writeFileSync(driver, `
    const assert = require('node:assert/strict');
    const db = module.exports = {
      NUMBER: 2010, CLOB: 2017, BLOB: 2019, OUT_FORMAT_OBJECT: 4002,
      oracleClientVersionString: '19.test',
      initOracleClient({ libDir }) { assert.equal(libDir, __dirname); },
      async getConnection(options) {
        assert.equal(options.password, 'ipc-only');
        assert.equal(process.env.PI_DESKTOP_DATABASE_TOKEN, undefined);
        if (options.user === 'invalid') throw Object.assign(new Error('ORA-01017'), { code: 'ORA-01017' });
        let committed = 0, rolledBack = 0, release;
        return {
          oracleServerVersionString: '11.2.test',
          async execute(sql, binds, options) {
            if (sql === 'EXIT') { console.error('worker crash evidence'); process.exit(7); }
            if (sql === 'WAIT') await new Promise(resolve => { release = resolve; });
            if (sql === 'ERROR') throw Object.assign(new Error('ORA-00942'), { errorNum: 942, offset: 3 });
            assert.deepEqual(db.fetchAsString, [db.NUMBER, db.CLOB]);
            assert.deepEqual(db.fetchAsBuffer, [db.BLOB]);
            return { metaData: [{ name: 'D', dbTypeName: 'DATE' }], rows: [{
              D: new Date(2026, 0, 1, 12, 34, 56), B: Buffer.from([1, 2]),
              N: '123456789012345678901234567890', C: '中文 CLOB',
              options, binds, timeout: this.callTimeout, committed, rolledBack,
            }] };
          },
          async commit() { committed++; }, async rollback() { rolledBack++; },
          async break() { release(); }, async close() {},
        };
      },
    };
  `);
  return { node: process.execPath, driver, libDir: root };
}

test("兼容 worker 保留日期/二进制/精度/中文、事务、超时及并发取消", async (t) => {
  const conn = await connectLegacy(fixture(t), { password: "ipc-only" });
  t.after(() => conn.close());
  assert.equal(conn.oracleClientVersionString, "19.test");
  await conn.commit();
  await conn.rollback();
  conn.callTimeout = 1234;
  const row = (await conn.execute("SELECT", ["binding"], { autoCommit: false, maxRows: 5 })).rows[0];
  assert.ok(row.D instanceof Date);
  assert.equal(row.D.getHours(), 12);
  assert.deepEqual(row.B, Buffer.from([1, 2]));
  assert.equal(row.N, "123456789012345678901234567890");
  assert.equal(row.C, "中文 CLOB");
  assert.deepEqual(row.binds, ["binding"]);
  assert.equal(row.options.maxRows, 5);
  assert.equal(row.options.autoCommit, false);
  assert.equal(row.timeout, 1234);
  assert.equal(row.committed, 1);
  assert.equal(row.rolledBack, 1);
  const waiting = conn.execute("WAIT");
  assert.equal(await conn.break(), true);
  await waiting;
  await assert.rejects(conn.execute("ERROR"), (error) => error.errorNum === 942 && error.offset === 3);
});

test("兼容 worker 建连失败或崩溃会拒绝调用，不挂起也不吞错", async (t) => {
  const runtime = fixture(t);
  await assert.rejects(connectLegacy(runtime, { password: "ipc-only", user: "invalid" }), /ORA-01017/);
  const conn = await connectLegacy(runtime, { password: "ipc-only" });
  await assert.rejects(conn.execute("EXIT"), (error) => error.code === "ECONNRESET" && /worker crash evidence/.test(error.message));
  await assert.rejects(conn.execute("SELECT"), /兼容进程退出/);
  await assert.rejects(conn.close(), /兼容进程退出/);
});

test("自动兼容只匹配指定错误；配置缺失不启用，配置损坏显式失败", (t) => {
  assert.equal(compatibilityCode(new Error("wrapped", { cause: new Error("DPI-1072") })), "DPI-1072");
  assert.equal(compatibilityCode(new Error("ORA-01017")), null);
  const runtime = fixture(t);
  const module = { exports: {} };
  const source = fs.readFileSync(path.join(__dirname, "../src/main/db/oracle-legacy.js"), "utf8");
  vm.runInNewContext(source, {
    module, require: (id) => id === "./drivers" ? { driversDir: () => runtime.libDir }
      : id === "./oracle-ipc" ? { encode, decode } : require(id),
  });
  assert.equal(module.exports.legacyRuntime(), null);
  const dir = path.join(runtime.libDir, "oracle-legacy");
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, "runtime.json"), JSON.stringify(runtime));
  assert.equal(module.exports.legacyRuntime().node, process.execPath);
  fs.writeFileSync(path.join(dir, "runtime.json"), JSON.stringify({ ...runtime, node: "relative" }));
  assert.throws(() => module.exports.legacyRuntime(), /配置无效：node/);
});

test("JSON IPC 保留绑定类型、undefined 和非有限数字，不把业务对象误识别为标签", () => {
  const input = {
    date: new Date(2026, 0, 1), bytes: Buffer.from([0, 255]), bigint: 123456789012345678901234567890n,
    absent: undefined, nan: NaN, positive: Infinity, negative: -Infinity,
    array: [null, undefined, true, "中文"], object: { kind: "date", value: "业务数据" },
  };
  assert.deepEqual(decode(JSON.parse(JSON.stringify(encode(input)))), input);
  assert.throws(() => decode({ kind: "unknown" }), /无效的 Oracle IPC/);
});
