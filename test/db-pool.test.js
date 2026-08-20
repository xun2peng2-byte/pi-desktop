// 连接守卫（src/main/db/pool.js）单元测试：
// 空闲探活、连接失效自动重连、safe/unsafe 重放策略、markDead 事件路径、并发 connect 去重
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createPool, classifyConnError, isReadSql } = require("../src/main/db/pool");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// 模拟适配器：行为可编排，记录调用次数
// ---------------------------------------------------------------------------

class FakeAdapter {
  constructor() {
    this.created = 0;
    this.closed = 0;
    this.pings = 0;
    this.runs = 0;
    this.attachCb = null;
    this.createDelayMs = 0;
    this.createImpl = async () => ({ fake: ++this.created });
    this.pingImpl = async () => {};
    this.runImpl = async () => ({ columns: [], rows: [], affectedRows: 0 });
  }
  async createRaw() {
    if (this.createDelayMs) await sleep(this.createDelayMs);
    return this.createImpl();
  }
  closeRaw() {
    this.closed++;
  }
  attachErrorHandler(raw, cb) {
    this.attachCb = cb;
  }
  async probeVersion() {
    return "Fake 1.0";
  }
  async ping(raw) {
    this.pings++;
    return this.pingImpl(raw);
  }
  async run(raw, sql) {
    this.runs++;
    return this.runImpl(raw, sql);
  }
}

function makePool(adapter, idlePingMs) {
  return createPool({
    loadSources: () => ({ s1: { id: "s1", type: "fake", host: "h" } }),
    effectiveConfig: (src) => ({ ...src }),
    adapters: { fake: adapter },
    idlePingMs,
  });
}

const TASK = (sql) => (entry) => entry.adapter.run(entry.raw, sql);

// ---------------------------------------------------------------------------
// 纯函数
// ---------------------------------------------------------------------------

test("isReadSql 正确判定读写", () => {
  assert.equal(isReadSql("SELECT * FROM t"), true);
  assert.equal(isReadSql("  with x as (select 1) select * from x"), true);
  assert.equal(isReadSql("SHOW TABLES"), true);
  assert.equal(isReadSql("describe t"), true);
  assert.equal(isReadSql("EXPLAIN SELECT 1"), true);
  assert.equal(isReadSql("VALUES (1)"), true);
  assert.equal(isReadSql("PRAGMA table_info(t)"), true);
  assert.equal(isReadSql("USE mydb"), true);
  assert.equal(isReadSql("SET search_path TO a"), true);
  assert.equal(isReadSql("INSERT INTO t VALUES (1)"), false);
  assert.equal(isReadSql("update t set a=1"), false);
  assert.equal(isReadSql("DELETE FROM t"), false);
  assert.equal(isReadSql("ALTER TABLE t ADD c INT"), false);
  assert.equal(isReadSql(""), false);
});

test("classifyConnError：safe（请求未发出，可安全重放）", () => {
  assert.equal(classifyConnError({ code: "PROTOCOL_ENQUEUE_AFTER_FATAL_ERROR" }), "safe");
  assert.equal(classifyConnError({ code: "PROTOCOL_ENQUEUE_HANDSHAKE_AFTER_FATAL" }), "safe");
  assert.equal(classifyConnError(new Error("Cannot enqueue Query after fatal error")), "safe");
  assert.equal(classifyConnError(new Error("Client was closed and is not queryable")), "safe");
  assert.equal(classifyConnError(new Error("Can't add new command when connection is in closed state")), "safe");
});

test("classifyConnError：unsafe（连接已死但请求可能已执行）", () => {
  assert.equal(classifyConnError({ code: "ECONNRESET" }), "unsafe");
  assert.equal(classifyConnError({ code: "EPIPE" }), "unsafe");
  assert.equal(classifyConnError({ code: "ETIMEDOUT", message: "read ETIMEDOUT" }), "unsafe");
  assert.equal(classifyConnError({ code: "ECONNABORTED" }), "unsafe");
  assert.equal(classifyConnError({ code: "PROTOCOL_CONNECTION_LOST", message: "Connection lost: The server closed the connection." }), "unsafe");
  assert.equal(classifyConnError({ code: "PROTOCOL_SEQUENCE_TIMEOUT" }), "unsafe");
  assert.equal(classifyConnError(new Error("Connection terminated unexpectedly")), "unsafe");
  assert.equal(classifyConnError(new Error("socket hang up")), "unsafe");
  assert.equal(classifyConnError(new Error("ORA-03113: end-of-file on communication channel")), "unsafe");
  assert.equal(classifyConnError(new Error("ORA-03114: not connected to ORACLE")), "unsafe");
  assert.equal(classifyConnError(new Error("ORA-03135: connection lost contact")), "unsafe");
  assert.equal(classifyConnError(new Error("ORA-02396: exceeded maximum idle time")), "unsafe");
  assert.equal(classifyConnError(new Error("NJS-005: invalid connection")), "unsafe");
  assert.equal(classifyConnError(new Error("fetch failed")), "unsafe");
  assert.equal(classifyConnError(new Error("terminated")), "unsafe");
});

test("classifyConnError：非连接类错误返回 null（不重连）", () => {
  assert.equal(classifyConnError(new Error("You have an error in your SQL syntax near 'foo'")), null);
  assert.equal(classifyConnError(new Error("Unknown column 'x' in 'field list'")), null);
  assert.equal(classifyConnError({ code: "ER_PARSE_ERROR", message: "syntax error" }), null);
  assert.equal(classifyConnError({ code: "ER_ACCESS_DENIED_ERROR", message: "Access denied for user" }), null);
  assert.equal(classifyConnError({ code: "ER_NO_SUCH_TABLE", message: "Table 'a.b' doesn't exist" }), null);
  assert.equal(classifyConnError(null), null);
  assert.equal(classifyConnError(undefined), null);
});

// ---------------------------------------------------------------------------
// 池行为
// ---------------------------------------------------------------------------

test("正常查询：只执行一次，不重连", async () => {
  const a = new FakeAdapter();
  const pool = makePool(a);
  const r = await pool.withRaw("s1", "read", TASK("SELECT 1"));
  assert.deepEqual(r, { columns: [], rows: [], affectedRows: 0 });
  assert.equal(a.created, 1);
  assert.equal(a.runs, 1);
  assert.equal(a.pings, 0);
});

test("空闲探活：超过阈值且 ping 失败 → 静默重连后执行", async () => {
  const a = new FakeAdapter();
  const pool = makePool(a, 1); // 1ms 即触发探活
  await pool.withRaw("s1", "read", TASK("SELECT 1"));
  a.pingImpl = async () => {
    throw new Error("Connection lost: The server closed the connection.");
  };
  await sleep(10); // 超过空闲阈值
  const r = await pool.withRaw("s1", "read", TASK("SELECT 2"));
  assert.deepEqual(r.rows, []);
  assert.equal(a.created, 2, "应自动重连");
  assert.equal(a.pings, 1);
  assert.equal(a.runs, 2);
  assert.ok(a.closed >= 1, "旧连接应被关闭");
});

test("空闲探活：ping 成功 → 不重连直接执行", async () => {
  const a = new FakeAdapter();
  const pool = makePool(a, 1);
  await pool.withRaw("s1", "read", TASK("SELECT 1"));
  await sleep(10);
  await pool.withRaw("s1", "read", TASK("SELECT 2"));
  assert.equal(a.created, 1, "ping 正常不应重连");
  assert.equal(a.pings, 1);
  assert.equal(a.runs, 2);
});

test("safe 错误：read 模式自动重连并重放一次", async () => {
  const a = new FakeAdapter();
  const pool = makePool(a);
  let n = 0;
  a.runImpl = async () => {
    n++;
    if (n === 1) throw { code: "PROTOCOL_ENQUEUE_AFTER_FATAL_ERROR" };
    return { columns: [], rows: [{ ok: 1 }] };
  };
  const r = await pool.withRaw("s1", "read", TASK("SELECT 1"));
  assert.deepEqual(r.rows, [{ ok: 1 }]);
  assert.equal(a.created, 2, "应重连");
  assert.equal(a.runs, 2, "应重放一次");
});

test("safe 错误：write 模式同样安全重放", async () => {
  const a = new FakeAdapter();
  const pool = makePool(a);
  let n = 0;
  a.runImpl = async () => {
    n++;
    if (n === 1) throw new Error("Client was closed and is not queryable");
    return { columns: [], rows: [], affectedRows: 1 };
  };
  const r = await pool.withRaw("s1", "write", TASK("INSERT INTO t VALUES (1)"));
  assert.equal(r.affectedRows, 1);
  assert.equal(a.created, 2);
  assert.equal(a.runs, 2);
});

test("unsafe 错误：read 模式自动重连并重放", async () => {
  const a = new FakeAdapter();
  const pool = makePool(a);
  let n = 0;
  a.runImpl = async () => {
    n++;
    if (n === 1) throw { code: "ECONNRESET" };
    return { columns: [], rows: [{ ok: 1 }] };
  };
  const r = await pool.withRaw("s1", "read", TASK("SELECT * FROM t"));
  assert.deepEqual(r.rows, [{ ok: 1 }]);
  assert.equal(a.created, 2);
  assert.equal(a.runs, 2);
});

test("unsafe 错误：write 模式不重放，提示重试（防重复执行）", async () => {
  const a = new FakeAdapter();
  const pool = makePool(a);
  a.runImpl = async () => {
    throw { code: "ETIMEDOUT", message: "read ETIMEDOUT" };
  };
  await assert.rejects(
    pool.withRaw("s1", "write", TASK("UPDATE t SET a=1")),
    /已自动重新连接；为避免重复执行，请再次运行/
  );
  assert.equal(a.runs, 1, "写操作不得重放");
  assert.equal(a.created, 2, "但应已重连，用户重试即可成功");

  // 重试一次：此时连接已恢复，直接成功
  a.runImpl = async () => ({ columns: [], rows: [], affectedRows: 1 });
  const r = await pool.withRaw("s1", "write", TASK("UPDATE t SET a=1"));
  assert.equal(r.affectedRows, 1);
  assert.equal(a.runs, 2);
});

test("非连接类错误：原样抛出，不重连不重放", async () => {
  const a = new FakeAdapter();
  const pool = makePool(a);
  a.runImpl = async () => {
    throw new Error("You have an error in your SQL syntax near 'foo'");
  };
  await assert.rejects(pool.withRaw("s1", "read", TASK("SELEC * FROM t")), /SQL syntax/);
  assert.equal(a.created, 1, "不应重连");
  assert.equal(a.runs, 1, "不应重放");
});

test("取消查询：不按连接失效策略重连或重放", async () => {
  const a = new FakeAdapter();
  const pool = makePool(a);
  let cancelled = false;
  const running = pool.withRaw(
    "s1",
    "read",
    async () => {
      await sleep(5);
      throw { code: "ECONNRESET" };
    },
    { isCancelled: () => cancelled }
  );
  cancelled = true;
  await assert.rejects(running, /查询已取消/);
  assert.equal(a.runs, 0, "取消回调不应伪造重试");
  assert.equal(a.created, 1, "取消请求不应触发连接重建");
  assert.equal(a.closed, 0, "取消请求不应断开整个数据源连接");
});

test("取消查询不会影响同源的另一个请求", async () => {
  const a = new FakeAdapter();
  const pool = makePool(a);
  let firstCancelled = false;
  const first = pool.withRaw(
    "s1",
    "read",
    async () => {
      await sleep(5);
      throw new Error("first query stopped");
    },
    { isCancelled: () => firstCancelled }
  );
  const second = pool.withRaw("s1", "read", TASK("SELECT 2"), { isCancelled: () => false });
  firstCancelled = true;
  await assert.rejects(first, /查询已取消/);
  const result = await second;
  assert.deepEqual(result.rows, []);
  assert.equal(a.created, 1, "同源后续请求应复用连接");
});

test("重放二次仍失败：抛出真实错误，不无限重试", async () => {
  const a = new FakeAdapter();
  const pool = makePool(a);
  a.runImpl = async () => {
    throw { code: "PROTOCOL_ENQUEUE_AFTER_FATAL_ERROR" };
  };
  await assert.rejects(pool.withRaw("s1", "read", TASK("SELECT 1")), (err) => err.code === "PROTOCOL_ENQUEUE_AFTER_FATAL_ERROR");
  assert.equal(a.runs, 2, "重放一次即止");
  assert.equal(a.created, 2);
});

test("markDead：驱动 error 事件把池条目标记失效，下次操作自动重连", async () => {
  const a = new FakeAdapter();
  const pool = makePool(a);
  await pool.withRaw("s1", "read", TASK("SELECT 1"));
  assert.equal(a.created, 1);

  // 模拟服务器静默回收空闲连接：驱动触发 error 事件
  assert.ok(a.attachCb, "驱动应注册 error 监听");
  a.attachCb(new Error("Connection terminated unexpectedly"));

  const st = pool.status("s1");
  assert.equal(st.connected, false);
  assert.equal(st.status, "error");

  // 下次操作无需人工断开：自动重连后成功
  const r = await pool.withRaw("s1", "read", TASK("SELECT 2"));
  assert.equal(r.rows.length, 0);
  assert.equal(a.created, 2);
  assert.equal(pool.status("s1").connected, true);
});

test("markDead 不误伤重连后的新连接（旧事件引用检查）", async () => {
  const a = new FakeAdapter();
  const pool = makePool(a);
  await pool.withRaw("s1", "read", TASK("SELECT 1"));
  const firstCb = a.attachCb; // 第一次连接时驱动注册的 error 回调（闭包持有旧 raw）
  assert.ok(firstCb);

  await pool.disconnect("s1");
  await pool.withRaw("s1", "read", TASK("SELECT 2"));
  const newRaw = a.created;
  assert.notEqual(newRaw, 1, "应已建立新连接");

  // 旧连接的迟到 error 事件：不应把新连接标记失效
  firstCb(new Error("late error"));
  assert.equal(pool.status("s1").connected, true, "新连接不应被旧事件误杀");
});

test("并发 connect 去重：同一数据源同时连接只建一条", async () => {
  const a = new FakeAdapter();
  a.createDelayMs = 30;
  const pool = makePool(a);
  const [r1, r2] = await Promise.all([pool.connect("s1"), pool.connect("s1")]);
  assert.ok(r1.ok === undefined || r1.already === true);
  assert.equal(a.created, 1, "并发 connect 只应建立一条连接");
  assert.equal(pool.status("s1").connected, true);
});

test("断连后 requireConn 自动重建", async () => {
  const a = new FakeAdapter();
  const pool = makePool(a);
  await pool.connect("s1");
  await pool.disconnect("s1");
  assert.equal(pool.status("s1").connected, false);
  await pool.withRaw("s1", "read", TASK("SELECT 1"));
  assert.equal(a.created, 2);
  assert.equal(pool.status("s1").connected, true);
});
