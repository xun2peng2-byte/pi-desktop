"use strict";

const { encode, decode } = require("./oracle-ipc");

let driver;
let conn;

async function connect(runtime, options) {
  driver = require(runtime.driver);
  driver.initOracleClient({ libDir: runtime.libDir });
  // 在转换为 JS Number 之前保留 NUMBER 的精度；LOB 在此进程内物化后再通过 IPC 传递。
  driver.fetchAsString = [driver.NUMBER, driver.CLOB];
  driver.fetchAsBuffer = [driver.BLOB];
  conn = await driver.getConnection(options);
  return {
    oracleServerVersionString: conn.oracleServerVersionString,
    oracleClientVersionString: driver.oracleClientVersionString,
    thin: false,
  };
}

async function execute(sql, binds, { callTimeout, ...options }) {
  conn.callTimeout = callTimeout;
  const result = await conn.execute(sql, binds, { ...options, outFormat: driver.OUT_FORMAT_OBJECT });
  return {
    rows: result.rows, rowsAffected: result.rowsAffected,
    metaData: result.metaData?.map(({ name, dbTypeName }) => ({ name, dbTypeName })),
  };
}

const methods = {
  connect, execute,
  commit: () => conn.commit(),
  rollback: () => conn.rollback(),
  break: async () => { await conn.break(); return true; },
  close: () => conn.close(),
};

process.on("message", async ({ id, method, args }) => {
  try {
    if (!Object.hasOwn(methods, method) || !Array.isArray(args)) throw new Error("无效的 Oracle 兼容进程请求");
    const result = await methods[method](...decode(args));
    process.send({ id, result: encode(result) });
  } catch (error) {
    const { message, code, errorNum, offset, isRecoverable } = error;
    process.send({ id, error: { message, code, errorNum, offset, isRecoverable } });
  }
});

// 主进程退出时操作系统关闭数据库 socket，未提交事务由服务器回滚，不留下孤儿进程。
process.on("disconnect", () => process.exit(0));
