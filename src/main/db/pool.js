// 数据库连接守卫 —— 空闲探活 + 连接失效自动重连（无 Electron 依赖，可单测）
//
// 背景：MySQL wait_timeout / Oracle IDLE_TIME / 防火墙 idle timeout 会静默回收空闲连接，
// 池里仍标记 ready 的连接实际已是死 socket，继续查询即报"连接不可用/超时"。
// 这里统一提供三层防护：
//   1. 空闲探活：长时间未用的连接，执行前先 ping，失败即静默重连；
//   2. 失败自动重连：执行中连接失效（网络抖动、DBA kill、隧道断开）自动重连并重放一次；
//   3. 驱动 error 事件：pg/mysql2 空闲断连会触发 error 事件（不监听可能 uncaught 崩溃），
//      收到后立即把池条目标记失效，下次操作直接走重连。
"use strict";

const IDLE_PING_MS = 30000; // 空闲超过该时长，执行前先探活

/**
 * 连接失效错误分类：
 *  - "safe"   ：连接已确认死亡且请求未发出 → 重放安全（读/写皆可）
 *  - "unsafe" ：连接已死但请求可能已执行 → 只读可重放，写需人工重试（防重复执行副作用）
 *  - null     ：非连接类错误（SQL 语法错误等）→ 原样抛出
 */
function classifyConnError(err) {
  if (!err) return null;
  const code = String(err.code || err.errno || "");
  const msg = String(err.message || err || "");
  const text = `${code} ${msg}`;

  // ---- 请求未发出、连接已确认死亡：安全重放 ----
  // mysql2：enqueue 时发现连接已 fatal / 已 closed，命令根本没入队
  if (/PROTOCOL_ENQUEUE_AFTER_FATAL_ERROR|PROTOCOL_ENQUEUE_HANDSHAKE_AFTER_FATAL/.test(code)) return "safe";
  if (/cannot enqueue/i.test(msg)) return "safe";
  if (/^(ENOTOPEN|EINVALIDSTATE)$/.test(code)) return "safe"; // Tedious rejects before sending a request.
  // pg：连接已关闭且不可查询（请求未发出）
  if (/client was closed and is not queryable/i.test(msg)) return "safe";
  if (/connection (is|was) closed|in closed state/i.test(msg) && !/closed by remote/i.test(msg)) return "safe";

  // ---- 连接失效（请求可能已发出）：只读可重放，写不重放 ----
  if (/^(ECONNRESET|ECONNABORTED|EPIPE|ETIMEDOUT|ESOCKETTIMEDOUT|ERR_SOCKET_CLOSED|ECONNREFUSED|ENETUNREACH|EAI_AGAIN)$/.test(code)) {
    return "unsafe";
  }
  if (/PROTOCOL_CONNECTION_LOST|PROTOCOL_SEQUENCE_TIMEOUT|PROTOCOL_PACKETS_OUT_OF_ORDER/.test(code)) return "unsafe";
  if (code === "ESOCKET") return "unsafe";
  if (/ER_CONNECTION_|ER_QUERY_INTERRUPTED/.test(code)) return "unsafe";
  if (/connection (lost|terminated|reset|timed out)|socket hang up|closed by remote|read (ECONNRESET|ETIMEDOUT)/i.test(msg)) {
    return "unsafe";
  }
  // Oracle：end-of-file / not connected / lost contact / idle time exceeded
  if (/ORA-0311[345]|ORA-02396|ORA-12541|ORA-12537/.test(text)) return "unsafe";
  // oracledb / DPI 连接句柄失效
  if (/NJS-005|NJS-016|NJS-040|DPI-1080/.test(text)) return "unsafe";
  // ClickHouse / undici：fetch 层连接断开
  if (/fetch failed|terminated|network error|other side closed/i.test(msg)) return "unsafe";
  // 驱动在死连接上的内部异常兜底（如 mysql2 读取 null state）
  if (/cannot read propert/i.test(msg)) return "unsafe";
  return null;
}

/**
 * 连接池：sourceId -> { adapter, raw, status, error, serverVersion, lastUsedAt, sessionDb, sessionSchema }
 * 会话级上下文（sessionDb/sessionSchema）由调用方在 withRaw 的 task 内按需切换。
 */
function createPool({ loadSources, effectiveConfig, adapters, idlePingMs }) {
  const conns = new Map();
  const pendingConnects = new Map(); // id -> Promise：并发 connect 去重
  const connectGen = new Map(); // id -> number：断开/重连代次，防止在途建连覆盖或泄漏连接
  const IDLE_PING = idlePingMs || IDLE_PING_MS;

  const bumpGen = (id) => {
    const next = (connectGen.get(id) || 0) + 1;
    connectGen.set(id, next);
    return next;
  };

  function status(id) {
    const c = conns.get(id);
    if (!c) return { connected: false };
    return {
      connected: c.status === "ready",
      status: c.status,
      error: c.error || null,
      serverVersion: c.serverVersion || "",
    };
  }

  function loadSource(id) {
    const sources = loadSources();
    const src = sources && sources[id];
    if (!src) throw new Error("数据源不存在");
    return src;
  }

  async function connect(id) {
    const existing = conns.get(id);
    if (existing && existing.status === "ready") return { already: true };
    if (pendingConnects.has(id)) return pendingConnects.get(id); // 并发去重
    const p = doConnect(id);
    pendingConnects.set(id, p);
    try {
      return await p;
    } finally {
      if (pendingConnects.get(id) === p) pendingConnects.delete(id);
    }
  }

  async function doConnect(id) {
    const gen = connectGen.get(id) || 0;
    const src = loadSource(id);
    const adapter = adapters[src.type];
    if (!adapter) throw new Error(`未知数据源类型：${src.type}`);
    conns.set(id, { type: src.type, adapter, raw: null, status: "connecting", error: null });
    let raw;
    try {
      raw = await adapter.createRaw(effectiveConfig(src));
      if ((connectGen.get(id) || 0) !== gen) {
        try { adapter.closeRaw(raw); } catch { /* ignore */ }
        raw = null;
        throw new Error("连接已取消");
      }
      // 驱动级 error 监听：连接被服务器/网络静默关闭时立即标记失效（pg 不监听会 uncaught 崩溃）
      if (adapter.attachErrorHandler) {
        adapter.attachErrorHandler(raw, (err) => markDead(id, raw, err));
      }
      const t = Date.now();
      const info = await probeVersion(adapter, raw);
      if ((connectGen.get(id) || 0) !== gen) {
        try { adapter.closeRaw(raw); } catch { /* ignore */ }
        raw = null;
        throw new Error("连接已取消");
      }
      conns.set(id, {
        type: src.type,
        adapter,
        raw,
        status: "ready",
        error: null,
        serverVersion: info,
        connectedAt: Date.now(),
        lastUsedAt: Date.now(),
        latencyMs: Date.now() - t,
        // 会话级上下文：mysql 的默认库在建连时生效，其余视为未设置
        sessionDb: src.database || null,
        sessionSchema: null,
      });
      return { serverVersion: info };
    } catch (err) {
      if (raw) {
        try { adapter.closeRaw(raw); } catch { /* ignore */ }
      }
      if ((connectGen.get(id) || 0) === gen) {
        conns.set(id, { type: src.type, adapter, raw: null, status: "error", error: err.message });
      }
      throw err;
    }
  }

  /** 驱动报连接错误（空闲断连等）→ 立即标记失效并释放，防止 uncaught 崩溃 + 下次操作直接重连 */
  function markDead(id, raw, err) {
    const c = conns.get(id);
    if (!c || c.raw !== raw) return; // 条目已被替换（重连过），旧事件不误伤新连接
    try {
      c.adapter.closeRaw(raw);
    } catch { /* ignore */ }
    conns.set(id, {
      type: c.type,
      adapter: c.adapter,
      raw: null,
      status: "error",
      error: (err && err.message) || "连接已断开",
    });
  }

  async function disconnect(id) {
    bumpGen(id);
    pendingConnects.delete(id);
    const c = conns.get(id);
    if (c && c.raw) {
      try { c.adapter.closeRaw(c.raw); } catch { /* ignore */ }
    }
    conns.delete(id);
    return { ok: true };
  }

  /** 取已就绪连接；未连接/已失效时自动重连一次 */
  async function requireConn(id) {
    const c = conns.get(id);
    if (c && c.status === "ready" && c.raw) return c;
    await connect(id);
    const again = conns.get(id);
    if (!again || again.status !== "ready") throw new Error((again && again.error) || "连接失败");
    return again;
  }

  /** 关闭旧连接并重建（失败抛错） */
  async function reconnect(id) {
    bumpGen(id);
    pendingConnects.delete(id);
    const c = conns.get(id);
    if (c && c.raw) {
      try { c.adapter.closeRaw(c.raw); } catch { /* ignore */ }
    }
    conns.delete(id);
    await connect(id);
    const fresh = conns.get(id);
    if (!fresh || fresh.status !== "ready") throw new Error((fresh && fresh.error) || "重连失败");
    return fresh;
  }

  /**
   * 带守卫的执行入口：空闲探活 → 执行 → 连接失效自动重连（只读或 safe 错误重放一次）。
   * mode: "read" | "write"
   */
  async function withRaw(id, mode, task, options = {}) {
    let entry = await requireConn(id);

    // 1) 空闲探活：服务器 wait_timeout / 防火墙可能已回收空闲连接
    if (entry.adapter.ping && Date.now() - (entry.lastUsedAt || 0) > IDLE_PING) {
      try {
        await entry.adapter.ping(entry.raw);
      } catch {
        entry = await reconnect(id);
      }
    }

    // 2) 执行
    try {
      const result = await task(entry);
      const cur = conns.get(id);
      if (cur && cur.raw === entry.raw) cur.lastUsedAt = Date.now();
      return result;
    } catch (err) {
      if (options.isCancelled && options.isCancelled()) {
        throw new Error("查询已取消");
      }
      const cls = classifyConnError(err);
      if (!cls) throw err; // 普通 SQL 错误，原样抛出

      if (cls === "unsafe" && mode === "write") {
        // 写操作不确定服务器是否已执行：重连但不重放，提示用户重试一次
        await reconnect(id);
        throw new Error(
          `数据库连接已断开（${String((err && err.message) || "").slice(0, 120)}），` +
            "已自动重新连接；为避免重复执行，请再次运行该语句。"
        );
      }

      // 3) 只读，或 safe 的写：重连后重放一次（二次失败原样抛出，不再重试）
      await reconnect(id);
      const fresh = conns.get(id);
      if (!fresh || fresh.status !== "ready") throw new Error((fresh && fresh.error) || "重连失败");
      const result = await task(fresh);
      const cur = conns.get(id);
      if (cur && cur.raw === fresh.raw) cur.lastUsedAt = Date.now();
      return result;
    }
  }

  function shutdown() {
    for (const [id] of conns) {
      try { disconnect(id); } catch { /* ignore */ }
    }
  }

  return { status, connect, disconnect, requireConn, withRaw, shutdown };
}

/** 建连后的版本探测（失败不阻断连接，返回空串） */
async function probeVersion(adapter, raw) {
  try {
    if (adapter.probeVersion) return await adapter.probeVersion(raw);
    const r = await adapter.run(raw, "SELECT version() AS v");
    const v = r.rows[0] ? String(r.rows[0].v) : "";
    return v.split(" ").slice(0, 2).join(" ");
  } catch {
    return "";
  }
}

module.exports = { createPool, classifyConnError, IDLE_PING_MS };
