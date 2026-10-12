"use strict";

// 可选真实只读检查：通过 test_run 运行；密文由 Electron safeStorage 内部解密，不输出凭据。
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const electron = require("electron");

function prepareDrivers(userData, configFile) {
  const installed = path.join(path.dirname(configFile), "db-drivers");
  const drivers = path.join(userData, "db-drivers");
  fs.mkdirSync(path.join(drivers, "node_modules"), { recursive: true });
  fs.symlinkSync(path.join(installed, "node_modules/oracledb"), path.join(drivers, "node_modules/oracledb"), "dir");
  fs.mkdirSync(path.join(drivers, "oracle-legacy"));
  fs.copyFileSync(path.join(installed, "oracle-legacy/runtime.json"), path.join(drivers, "oracle-legacy/runtime.json"));
}

async function check() {
  const { app, safeStorage } = electron;
  app.setName("pi-desktop");
  const userData = path.join(process.env.PI_TEST_ROOT, `oracle-live-${process.pid}`);
  fs.mkdirSync(userData);
  app.setPath("userData", userData);
  app.dock?.hide();
  prepareDrivers(userData, process.env.PI_ORACLE_CONFIG);
  await app.whenReady();
  assert.ok(safeStorage.isEncryptionAvailable(), "系统凭据服务不可用");
  const config = JSON.parse(fs.readFileSync(process.env.PI_ORACLE_CONFIG, "utf8"));
  const source = config.dbSources[process.env.PI_ORACLE_SOURCE];
  assert.equal(source?.type, "oracle");
  const { effectiveSource } = require("../src/main/db/source-secrets");
  const connection = effectiveSource(source, {
    decrypt: (value) => safeStorage.decryptString(Buffer.from(value, "base64")),
  });
  if (process.env.PI_ORACLE_MODE === "thin") connection.oracleThick = false;
  if (process.env.PI_ORACLE_MODE === "high") {
    connection.oracleThick = true;
    connection.oracleClientDir = process.env.PI_ORACLE_HIGH_CLIENT;
  }
  const oracle = require("../src/main/db/oracle");
  const raw = await oracle.createRaw(connection);
  try {
    await checkQueries(oracle, raw);
    console.log(JSON.stringify({ mode: process.env.PI_ORACLE_MODE || "saved", client: raw.conn.oracleClientVersionString,
      server: raw.conn.oracleServerVersionString, readOnlyCheck: "passed" }));
  } finally { await oracle.closeRaw(raw); }
  app.quit();
}

async function checkQueries(oracle, raw) {
  assert.match(raw.conn.oracleClientVersionString, /^19\./);
  const version = await oracle.runReadOnly(raw, 'SELECT banner AS "version" FROM v$version WHERE ROWNUM = 1', { timeoutMs: 15000 });
  assert.equal(version.rows.length, 1);
  const sample = await oracle.runReadOnly(raw, `SELECT TO_NUMBER('123456789012345678901234567890') AS "n",
    TO_DATE('2026-01-01 12:34:56','YYYY-MM-DD HH24:MI:SS') AS "d", TO_CLOB('中文') AS "c" FROM DUAL`, { timeoutMs: 15000 });
  assert.deepEqual(sample.rows[0], { n: "123456789012345678901234567890", d: "2026-01-01 12:34:56", c: "中文" });
  assert.ok((await oracle.listDatabases(raw)).schemas.length > 0);
}

assert.ok(process.env.PI_TEST_ROOT && process.env.PI_TEST_ARTIFACT_DIR, "必须通过 test_run 运行");
assert.ok(process.env.PI_ORACLE_CONFIG && process.env.PI_ORACLE_SOURCE, "需指定保存配置路径和数据源 ID，不接受明文密码");
if (typeof electron === "string") {
  const { spawn } = require("node:child_process");
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(process.env.PI_ORACLE_ELECTRON || electron, [__filename], { env, stdio: "inherit" });
  child.on("error", (error) => { console.error(error.message); process.exitCode = 1; });
  child.on("exit", (code) => { process.exitCode = code ?? 1; });
} else {
  check().catch((error) => { console.error(error.message); electron.app.exit(1); });
}
