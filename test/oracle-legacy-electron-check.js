"use strict";

// test_run 后端检查：真实 Electron 主进程 -> 指定版本 Node，数据库端使用标明的测试替身。
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const electron = require("electron");

async function check() {
  const { app } = electron;
  app.setPath("userData", path.join(process.env.PI_TEST_ROOT, "electron-oracle"));
  app.dock?.hide();
  await app.whenReady();
  const driver = path.join(process.env.PI_TEST_ROOT, "oracle-driver-fixture.cjs");
  fs.writeFileSync(driver, `module.exports = {
    initOracleClient() {}, NUMBER: 2010, CLOB: 2017, BLOB: 2019, OUT_FORMAT_OBJECT: 4002,
    oracleClientVersionString: '19.fixture',
    async getConnection() { return {
      oracleServerVersionString: '11.fixture',
      async execute(sql, binds) {
        require('node:assert/strict').ok(binds[0] instanceof Date);
        require('node:assert/strict').ok(Buffer.isBuffer(binds[1]));
        return { metaData: [{name:'D',dbTypeName:'DATE'}], rows: [{
        D: new Date(2026,0,1,12,34,56), B: Buffer.from([1,2]), N:'123456789012345678901234567890', C:'中文',
      }] }; }, async close() {},
    }; },
  };`);
  const { connectLegacy } = require("../src/main/db/oracle-legacy");
  console.log("Electron parent:", JSON.stringify(process.versions));
  const conn = await connectLegacy({ node: process.env.PI_ORACLE_NODE, driver, libDir: process.env.PI_TEST_ROOT }, {});
  try {
    const row = (await conn.execute("fixture", [new Date(), Buffer.from([1, 2])])).rows[0];
    assert.ok(row.D instanceof Date);
    assert.equal(row.D.getHours(), 12);
    assert.deepEqual(row.B, Buffer.from([1, 2]));
    assert.equal(row.N, "123456789012345678901234567890");
    assert.equal(row.C, "中文");
    console.log("Electron → 兼容 Node IPC 检查通过（数据库端为测试替身）");
  } finally { await conn.close(); }
  app.quit();
}

assert.ok(process.env.PI_TEST_ROOT && process.env.PI_TEST_ARTIFACT_DIR && process.env.PI_ORACLE_NODE, "通过 test_run 指定 PI_ORACLE_NODE");
if (typeof electron === "string") {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = require("node:child_process").spawn(process.env.PI_ORACLE_ELECTRON || electron, [__filename], { env, stdio: "inherit" });
  child.on("error", (error) => { console.error(error); process.exitCode = 1; });
  child.on("exit", (code) => { process.exitCode = code ?? 1; });
} else check().catch((error) => { console.error(error); electron.app.exit(1); });
