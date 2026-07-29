// 数据库管理器 —— 数据源持久化、连接池、IPC 注册、AI SQL 专用 pi 频道
"use strict";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { app, ipcMain, dialog } = require("electron");
const drivers = require("./drivers");
const mysql = require("./mysql");
const postgres = require("./postgres");
const sqlite = require("./sqlite");
const pglite = require("./pglite");
const oracle = require("./oracle");
const clickhouse = require("./clickhouse");
const { resolvePiCli } = require("../pi-path");
const { PiRpcClient } = require("../rpc-client");

const ADAPTERS = { mysql, postgres, sqlite, pglite, oracle, clickhouse };
// 按 db（库）定位对象的适配器；其余（pg/oracle）按 schema
const DB_SCOPED = new Set([mysql, sqlite, clickhouse]);
const AI_TIMEOUT_MS = 120000;
const MAX_ROWS_HARD_LIMIT = 10000;

// ---------------------------------------------------------------------------
// 数据源持久化（沿用应用 config 文件）
// ---------------------------------------------------------------------------

let loadConfigRef = null;
let saveConfigRef = null;

function loadSources() {
  const cfg = loadConfigRef();
  return cfg.dbSources && typeof cfg.dbSources === "object" ? cfg.dbSources : {};
}

function persistSources(sources) {
  const cfg = loadConfigRef();
  cfg.dbSources = sources;
  saveConfigRef(cfg);
}

function newId() {
  return crypto.randomBytes(6).toString("hex");
}

function decodePassword(src) {
  if (!src.passwordEnc) return "";
  try {
    return Buffer.from(src.passwordEnc, "base64").toString("utf8");
  } catch {
    return "";
  }
}

/** 序列化给渲染进程（密码不下发，只告知是否已保存） */
function toClient(src) {
  const { passwordEnc, ...rest } = src;
  return { ...rest, hasPassword: !!passwordEnc };
}

// ---------------------------------------------------------------------------
// 连接池：sourceId -> { adapter, raw, status, error, serverVersion, dbMeta }
// ---------------------------------------------------------------------------

const conns = new Map();

function connStatus(id) {
  const c = conns.get(id);
  if (!c) return { connected: false };
  return { connected: c.status === "ready", status: c.status, error: c.error || null, serverVersion: c.serverVersion || "" };
}

/** 连接配置（合并保存的密码；沙箱补数据目录） */
function effectiveConfig(src) {
  const cfg = { ...src, password: decodePassword(src) };
  if (src.ssh && src.ssh.enabled) cfg.ssh = { ...src.ssh };
  if (src.type === "pglite") cfg.filePath = path.join(app.getPath("userData"), "pglite", src.id);
  delete cfg.passwordEnc;
  return cfg;
}

async function connect(id) {
  const src = loadSources()[id];
  if (!src) throw new Error("数据源不存在");
  const adapter = ADAPTERS[src.type];
  if (!adapter) throw new Error(`未知数据源类型：${src.type}`);
  const existing = conns.get(id);
  if (existing && existing.status === "ready") return { already: true };

  conns.set(id, { adapter, raw: null, status: "connecting", error: null });
  try {
    const raw = await adapter.createRaw(effectiveConfig(src));
    const t = Date.now();
    const info = await probeVersion(adapter, raw);
    conns.set(id, {
      adapter, raw, status: "ready", error: null,
      serverVersion: info, connectedAt: Date.now(), latencyMs: Date.now() - t,
      // 会话级上下文：mysql 的默认库在建连时生效，其余视为未设置
      sessionDb: src.database || null, sessionSchema: null,
    });
    return { serverVersion: info };
  } catch (err) {
    conns.set(id, { adapter, raw: null, status: "error", error: err.message });
    throw err;
  }
}

async function probeVersion(adapter, raw) {
  try {
    if (adapter === mysql) {
      const r = await adapter.run(raw, "SELECT VERSION() AS v");
      return r.rows[0] ? String(r.rows[0].v) : "";
    }
    if (adapter === oracle) {
      const r = await adapter.run(raw, 'SELECT banner AS "v" FROM v$version FETCH FIRST 1 ROWS ONLY');
      const v = r.rows[0] ? String(r.rows[0].v ?? "") : "";
      return v.replace(/^Oracle Database \w+ /, "Oracle ").split(" ").slice(0, 2).join(" ");
    }
    const r = await adapter.run(raw, "SELECT version() AS v");
    const v = r.rows[0] ? String(r.rows[0].v) : "";
    return v.split(" ").slice(0, 2).join(" ");
  } catch {
    return "";
  }
}

async function disconnect(id) {
  const c = conns.get(id);
  if (c && c.raw) c.adapter.closeRaw(c.raw);
  conns.delete(id);
  return { ok: true };
}

/** 取已就绪连接；未连接时自动重连一次 */
async function requireConn(id) {
  const c = conns.get(id);
  if (c && c.status === "ready" && c.raw) return c;
  await connect(id);
  const again = conns.get(id);
  if (!again || again.status !== "ready") throw new Error((again && again.error) || "连接失败");
  return again;
}

// ---- 控制台会话上下文（USE / search_path / current_schema） ----
// 连接池里同一数据源只有一条连接，控制台的库/schema 是会话级状态：
// 执行前按需切换并记住当前值，同一连接串行执行防并发交叉。
const queryQueues = new Map(); // sourceId -> Promise

function enqueueQuery(id, task) {
  const prev = queryQueues.get(id) || Promise.resolve();
  const run = () => task();
  const next = prev.then(run, run);
  queryQueues.set(
    id,
    next.catch(() => {})
  );
  return next;
}

/** 把连接会话切到目标库 / schema（幂等：已是目标值则跳过） */
async function applySessionScope(entry, db, schema) {
  const { adapter, raw } = entry;
  if (adapter === mysql && db && entry.sessionDb !== db) {
    await adapter.setDatabase(raw, db);
    entry.sessionDb = db;
  } else if ((adapter === postgres || adapter === pglite) && schema && entry.sessionSchema !== schema) {
    await adapter.setSearchPath(raw, schema);
    entry.sessionSchema = schema;
  } else if (adapter === oracle && schema && entry.sessionSchema !== schema) {
    await adapter.setCurrentSchema(raw, schema);
    entry.sessionSchema = schema;
  }
}

// ---------------------------------------------------------------------------
// AI SQL：专用 pi RPC 频道（独立于聊天会话，不污染对话）
// ---------------------------------------------------------------------------

let aiChannel = null; // { client, busy }

function extractAssistantText(message) {
  if (!message || !Array.isArray(message.content)) return "";
  return message.content.filter((p) => p && p.type === "text").map((p) => p.text || "").join("");
}

async function ensureAiClient() {
  if (aiChannel && aiChannel.client.running) return aiChannel;
  const cliPath = resolvePiCli();
  if (!cliPath) throw new Error("找不到 pi CLI，无法使用 AI 生成 SQL");
  const client = new PiRpcClient();
  client.start({ cwd: app.getPath("userData"), cliPath });
  const res = await client.sendCommand({ type: "get_state" }, { timeoutMs: 30000 });
  if (!res.success) {
    client.stop();
    throw new Error(res.error || "pi 启动失败");
  }
  aiChannel = { client };
  return aiChannel;
}

function aiSql({ question, dialect, database, schemaText, errorSql, errorMessage }) {
  return ensureAiClient().then(({ client }) => {
    const prompt = buildAiPrompt({ question, dialect, database, schemaText, errorSql, errorMessage });
    return new Promise((resolve, reject) => {
      let text = "";
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error("AI 生成超时（120s）"));
      }, AI_TIMEOUT_MS);
      const onEvent = (msg) => {
        if (msg.type === "message_end" && msg.message && msg.message.role === "assistant") {
          text += extractAssistantText(msg.message);
        } else if (msg.type === "agent_end") {
          cleanup();
          resolve({ raw: text, sql: extractSql(text) });
        }
      };
      const cleanup = () => {
        clearTimeout(timer);
        client.off("event", onEvent);
      };
      client.on("event", onEvent);
      client.sendCommand({ type: "prompt", message: prompt }).catch((err) => {
        cleanup();
        reject(new Error(err.message || "AI 请求发送失败"));
      });
    });
  });
}

function buildAiPrompt({ question, dialect, database, schemaText, errorSql, errorMessage }) {
  const lines = [
    `你是一个 ${dialect} SQL 专家。数据库：${database}。`,
    "",
    "相关表结构：",
    schemaText || "（未提供）",
    "",
  ];
  if (errorSql) {
    lines.push(`以下 SQL 执行报错：`, "```sql", errorSql, "```", `错误信息：${errorMessage}`, "", "请修复该 SQL。");
  } else {
    lines.push(`需求：${question}`);
  }
  lines.push("", "要求：只输出一条可直接执行的 SQL，用 ```sql 代码块包裹，不要解释，不要调用任何工具。");
  return lines.join("\n");
}

function extractSql(text) {
  const m = /```(?:sql)?\s*\n([\s\S]*?)```/i.exec(text || "");
  return (m ? m[1] : text || "").trim().replace(/;+\s*$/, "");
}

// ---------------------------------------------------------------------------
// IPC
// ---------------------------------------------------------------------------

function ok(data) {
  return { ok: true, ...data };
}

function fail(err) {
  const out = { ok: false, error: String((err && err.message) || err) };
  if (err && err.code === "DRIVER_MISSING") {
    out.driverMissing = true;
    out.driverId = err.driverId;
  }
  return out;
}

function registerIpc({ loadConfig, saveConfig, sendToRenderer }) {
  loadConfigRef = loadConfig;
  saveConfigRef = saveConfig;

  const handle = (channel, fn) => {
    ipcMain.handle(channel, async (_e, ...args) => {
      try {
        return ok(await fn(...args));
      } catch (err) {
        return fail(err);
      }
    });
  };

  // ---- 数据源 CRUD ----
  handle("db:listSources", () => {
    const sources = loadSources();
    const list = Object.values(sources).map((s) => ({ ...toClient(s), runtime: connStatus(s.id) }));
    return { sources: list, drivers: drivers.statusAll() };
  });

  handle("db:saveSource", (source, prevId) => {
    const sources = loadSources();
    const id = source.id || prevId || newId();
    const prev = sources[id];
    const record = {
      ...prev,
      ...source,
      id,
      createdAt: (prev && prev.createdAt) || Date.now(),
    };
    // 密码语义：undefined 保持原值；空串清除；否则更新（base64 混淆存储）
    if (source.password === undefined) record.passwordEnc = prev ? prev.passwordEnc : undefined;
    else if (source.password === "") delete record.passwordEnc;
    else record.passwordEnc = Buffer.from(String(source.password), "utf8").toString("base64");
    delete record.password;
    // 关键字段变化 → 旧连接作废
    sources[id] = record;
    persistSources(sources);
    disconnect(id);
    return { source: { ...toClient(record), runtime: connStatus(id) } };
  });

  // 激活的库 / schema 子集（可见性过滤）：null = 全部；数组 = 白名单。仅改配置，不断开连接。
  handle("db:setActiveGroups", (id, groups) => {
    const sources = loadSources();
    const prev = sources[id];
    if (!prev) throw new Error("数据源不存在");
    const record = { ...prev };
    if (Array.isArray(groups)) record.activeGroups = groups.map(String);
    else delete record.activeGroups;
    sources[id] = record;
    persistSources(sources);
    return { source: { ...toClient(record), runtime: connStatus(id) } };
  });

  handle("db:deleteSource", async (id) => {
    await disconnect(id);
    const sources = loadSources();
    delete sources[id];
    persistSources(sources);
    if (id) {
      const dir = path.join(app.getPath("userData"), "pglite", id);
      fs.rmSync(dir, { recursive: true, force: true });
    }
    return {};
  });

  // ---- 驱动 ----
  handle("db:driverStatus", () => ({ drivers: drivers.statusAll() }));
  handle("db:installDriver", (id, opId) =>
    drivers.install(id, opId, (payload) => sendToRenderer(payload.channel, payload))
  );

  // ---- 连接 ----
  handle("db:testConnection", async (source) => {
    const adapter = ADAPTERS[source.type];
    if (!adapter) throw new Error(`未知数据源类型：${source.type}`);
    const merged = { ...source };
    if (merged.password === undefined && merged.id) {
      merged.password = decodePassword(loadSources()[merged.id] || {});
    }
    if (merged.type === "pglite") merged.filePath = path.join(app.getPath("userData"), "pglite", merged.id || "test");
    return adapter.testConnection(merged);
  });

  handle("db:connect", (id) => connect(id));
  handle("db:disconnect", (id) => disconnect(id));

  // ---- 元数据 ----
  handle("db:listDatabases", async (id) => {
    const { adapter, raw } = await requireConn(id);
    return { data: await adapter.listDatabases(raw) };
  });

  handle("db:listTables", async (id, db, schema) => {
    const { adapter, raw } = await requireConn(id);
    const arg = DB_SCOPED.has(adapter) ? db : schema;
    return { tables: await adapter.listTables(raw, arg) };
  });

  handle("db:listColumns", async (id, db, schema, table) => {
    const { adapter, raw } = await requireConn(id);
    // 各适配器签名不同：mysql/clickhouse(raw, db, table) / sqlite(raw, _, table) / pg+oracle(raw, schema, table)
    const columns = DB_SCOPED.has(adapter)
      ? await adapter.listColumns(raw, adapter === sqlite ? null : db, table)
      : await adapter.listColumns(raw, schema, table);
    return { columns };
  });

  // ---- 数据 ----
  handle("db:openTable", async (id, req) => {
    const { adapter, raw } = await requireConn(id);
    req.limit = Math.min(Number(req.limit) || 500, MAX_ROWS_HARD_LIMIT);
    return { data: await adapter.openTable(raw, req) };
  });

  handle("db:query", async (id, sql, db, schema, maxRows) => {
    const entry = await requireConn(id);
    const r = await enqueueQuery(id, async () => {
      await applySessionScope(entry, db, schema);
      return entry.adapter.run(entry.raw, sql);
    });
    const limit = Math.min(Number(maxRows) || 1000, MAX_ROWS_HARD_LIMIT);
    if (r.rows.length > limit) {
      return { ...r, rows: r.rows.slice(0, limit), truncated: true };
    }
    return r;
  });

  handle("db:explain", async (id, sql, db, schema) => {
    const entry = await requireConn(id);
    const data = await enqueueQuery(id, async () => {
      await applySessionScope(entry, db, schema);
      return entry.adapter.explain(entry.raw, sql);
    });
    return { data };
  });

  handle("db:updateCell", async (id, req) => {
    const { adapter, raw } = await requireConn(id);
    return adapter.updateCell(raw, req);
  });

  handle("db:insertRow", async (id, req) => {
    const { adapter, raw } = await requireConn(id);
    return adapter.insertRow(raw, req);
  });

  handle("db:deleteRow", async (id, req) => {
    const { adapter, raw } = await requireConn(id);
    return adapter.deleteRow(raw, req);
  });

  handle("db:ddl", async (id, req) => {
    const { adapter, raw } = await requireConn(id);
    return adapter.ddl(raw, req);
  });

  // ---- AI SQL ----
  handle("db:aiSql", (req) => aiSql(req || {}));

  // ---- 导出（内容在渲染进程生成，这里负责保存对话框 + 写盘） ----
  handle("db:saveExport", async ({ content, defaultName, filters }) => {
    const win = require("electron").BrowserWindow.getAllWindows()[0];
    const r = await dialog.showSaveDialog(win, { defaultPath: defaultName, filters });
    if (r.canceled || !r.filePath) return { canceled: true };
    fs.writeFileSync(r.filePath, content, "utf8");
    return { filePath: r.filePath };
  });
}

function shutdown() {
  for (const [id] of conns) {
    try {
      disconnect(id);
    } catch { /* ignore */ }
  }
  if (aiChannel) {
    try { aiChannel.client.stop(); } catch { /* ignore */ }
    aiChannel = null;
  }
}

module.exports = { registerIpc, shutdown };
