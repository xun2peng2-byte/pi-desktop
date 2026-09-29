// ClickHouse 适配器（@clickhouse/client，HTTP 协议）
// OLAP 特性：UPDATE/DELETE 是重量级异步 mutation，网格编辑禁用（只读 + 允许 INSERT），
// 数据修改引导用户走 SQL 控制台执行 ALTER ... UPDATE/DELETE。
"use strict";

const { requireDriver } = require("./drivers");
const { openTunnel } = require("./ssh-tunnel");

const DEFAULT_PORT = 8123;
const HTTPS_PORT = 8443;

function qi(name) {
  return "`" + String(name).replace(/`/g, "``") + "`";
}

function qualified(db, table) {
  return db ? `${qi(db)}.${qi(table)}` : qi(table);
}

async function createRaw(config) {
  const hostname = config.host || "127.0.0.1";
  const secure = config.ssl?.enabled === true;
  if (secure && (config.ssl.caPath || config.ssl.certPath || config.ssl.keyPath || config.ssh?.enabled)) {
    throw new Error("ClickHouse HTTPS 使用系统信任的证书；自定义证书与同时启用 SSH 隧道暂不支持");
  }
  if (!secure && !config.ssh?.enabled && config.allowInsecureHttp !== true && !/^(?:localhost|127\.\d+\.\d+\.\d+|\[?::1\]?)$/i.test(hostname)) {
    throw new Error("远程 ClickHouse 请启用 HTTPS 或 SSH 隧道；如需明文 HTTP 直连，请勾选「允许明文 HTTP 直连」");
  }
  const { createClient } = requireDriver("clickhouse");
  const tunnel = config.ssh?.enabled
    ? await openTunnel({ ...config.ssh, targetHost: hostname, targetPort: Number(config.port) || DEFAULT_PORT })
    : null;
  const host = tunnel ? "127.0.0.1" : hostname === "::1" ? "[::1]" : hostname;
  const url = `${secure ? "https" : "http"}://${host}:${tunnel?.port || Number(config.port) || (secure ? HTTPS_PORT : DEFAULT_PORT)}`;
  try {
    const conn = createClient({
      url,
      username: config.user || "default",
      password: config.password || "",
      database: config.database || "default",
      request_timeout: 15000,
    });
    // KILL QUERY opens a second client through the same URL/tunnel.
    return { conn, tunnel, url, config: { ...config } };
  } catch (error) {
    tunnel?.close();
    throw error;
  }
}

function closeRaw(raw) {
  if (!raw) return;
  try { raw.conn.close(); } catch { /* ignore */ }
  raw.tunnel?.close();
}

/** 空闲探活：HTTP 协议下轻量 SELECT 1 */
async function ping(raw) {
  await run(raw, "SELECT 1");
}

/** 版本探测 */
async function probeVersion(raw) {
  const r = await run(raw, "SELECT version() AS v");
  const v = r.rows[0] ? String(r.rows[0].v) : "";
  return v.split(" ").slice(0, 2).join(" ");
}

async function testConnection(config) {
  const started = Date.now();
  const raw = await createRaw(config);
  try {
    const r = await raw.conn.query({ query: "SELECT version() AS v", format: "JSON" });
    const data = await r.json();
    return { serverVersion: data.data[0] ? String(data.data[0].v) : "", latencyMs: Date.now() - started };
  } finally {
    closeRaw(raw);
  }
}

const SELECT_LIKE = /^(SELECT|WITH|SHOW|DESCRIBE|DESC|EXPLAIN|EXISTS|WATCH)/i;

async function queryRows(raw, sql, clickhouseSettings) {
  const request = { query: sql, format: "JSON" };
  if (clickhouseSettings) request.clickhouse_settings = clickhouseSettings;
  const response = await raw.conn.query(request);
  const data = await response.json();
  const columns = (data.meta || []).map((meta) => ({ name: meta.name, type: meta.type || "" }));
  return { columns, rows: data.data || [] };
}

/** 统一查询出口：SELECT 系走 JSON 格式，其余走 command */
async function run(raw, sql, params, options = {}) {
  const trimmed = sql.trim().replace(/;\s*$/, "");
  const timeoutSeconds = options.timeoutMs ? Math.max(1, Math.ceil(Number(options.timeoutMs) / 1000)) : 0;
  const settings = {};
  if (timeoutSeconds) settings.max_execution_time = timeoutSeconds;
  if (options.queryId) settings.query_id = String(options.queryId);
  if (SELECT_LIKE.test(trimmed) && options.maxRows) {
    settings.max_result_rows = Math.max(1, Number(options.maxRows));
    settings.result_overflow_mode = "break";
  }
  const applied = Object.keys(settings).length ? settings : undefined;
  raw.lastQueryId = options.queryId || null;
  try {
    if (SELECT_LIKE.test(trimmed)) return await queryRows(raw, trimmed, applied);
    const request = { query: trimmed };
    if (applied) request.clickhouse_settings = applied;
    await raw.conn.command(request);
    return { columns: [], rows: [], affectedRows: 0 }; // CH 不返回影响行数
  } finally {
    raw.lastQueryId = null;
  }
}

/** 通过另一个客户端向服务器发 KILL QUERY（HTTP 协议下关客户端不会中止查询） */
async function cancel(raw) {
  const id = raw && raw.lastQueryId;
  if (!id || !raw.config) return false;
  const { createClient } = requireDriver("clickhouse");
  const killer = createClient({
    url: raw.url,
    username: raw.config.user || "default",
    password: raw.config.password || "",
    request_timeout: 5000,
  });
  try {
    await killer.command({ query: `KILL QUERY WHERE query_id = ${chString(id)} SYNC` });
    return true;
  } catch {
    return false;
  } finally {
    try { killer.close(); } catch { /* ignore */ }
  }
}

async function runReadOnly(raw, sql, options = {}) {
  const timeoutSeconds = Math.max(1, Math.ceil((Number(options.timeoutMs) || 30000) / 1000));
  const maxRows = Math.max(1, Math.min(10001, Number(options.maxRows) || 201));
  return queryRows(raw, sql.trim().replace(/;\s*$/, ""), {
    readonly: 2,
    max_execution_time: timeoutSeconds,
    max_result_rows: maxRows,
    result_overflow_mode: "break",
  });
}

// ---------------------------------------------------------------------------
// 元数据（database ≈ schema；system.* 沉底）
// ---------------------------------------------------------------------------

async function listDatabases(raw) {
  const r = await run(
    raw,
    `SELECT name FROM system.databases
     WHERE name NOT IN ('system', 'INFORMATION_SCHEMA', 'information_schema')
     ORDER BY name`
  );
  return [{ name: "default", comment: "" }, ...r.rows.filter((d) => d.name !== "default").map((d) => ({ name: d.name, comment: "" }))];
}

async function listTables(raw, db) {
  const r = await run(
    raw,
    `SELECT name, engine, total_rows, comment FROM system.tables WHERE database = ${chString(db)} ORDER BY name`
  ).catch(() => run(raw, `SELECT name, engine, total_rows FROM system.tables WHERE database = ${chString(db)} ORDER BY name`));
  return r.rows.map((t) => ({
    name: t.name,
    kind: /View/i.test(t.engine || "") ? "view" : "table",
    comment: t.comment || "",
    rows: t.total_rows != null ? Number(t.total_rows) : null,
  }));
}

async function listColumns(raw, db, table) {
  const r = await run(
    raw,
    `SELECT name, type, default_expression AS defaultValue, default_kind, comment,
            is_in_primary_key AS isPk
     FROM system.columns WHERE database = ${chString(db)} AND table = ${chString(table)}
     ORDER BY position`
  ).catch(() =>
    run(raw, `SELECT name, type, '' AS defaultValue, '' AS default_kind, '' AS comment, 0 AS isPk FROM system.columns WHERE database = ${chString(db)} AND table = ${chString(table)} ORDER BY position`)
  );
  return r.rows.map((c) => ({
    name: c.name,
    type: c.type,
    nullable: /Nullable\(/.test(c.type),
    isPk: Number(c.isPk) === 1,
    defaultValue: c.defaultValue ? String(c.defaultValue) : null,
    comment: c.comment || "",
    generated: /MATERIALIZED|ALIAS/i.test(c.default_kind || ""),
  }));
}

/** CH 参数化要求类型标注且走 query_params；元数据查询直接安全字面量（单引号转义） */
function chString(s) {
  return "'" + String(s).replace(/\\/g, "\\\\").replace(/'/g, "\\'") + "'";
}

function chLiteral(v) {
  if (v === null || v === undefined) return "NULL";
  if (typeof v === "number") return String(v);
  if (typeof v === "boolean") return v ? "1" : "0";
  return chString(v);
}

// ---------------------------------------------------------------------------
// 数据浏览（只读）与插入
// ---------------------------------------------------------------------------

async function pkColumns(raw, db, table) {
  const cols = await listColumns(raw, db, table);
  return cols.filter((c) => c.isPk).map((c) => c.name);
}

async function openTable(raw, { db, table, where, orderBy, offset, limit, metadata = true, readOnly = false }) {
  const from = `FROM ${qualified(db, table)}`;
  const whereSql = where && where.trim() ? ` WHERE ${where.trim()}` : "";
  const orderSql = orderBy && orderBy.length
    ? " ORDER BY " + orderBy.map((o) => `${qi(o.column)} ${o.dir === "desc" ? "DESC" : "ASC"}`).join(", ")
    : "";
  const read = readOnly ? (sql, maxRows) => runReadOnly(raw, sql, { maxRows }) : (sql) => run(raw, sql);
  const data = await read(`SELECT * ${from}${whereSql}${orderSql} LIMIT ${Number(limit)} OFFSET ${Number(offset)}`, Number(limit));
  if (!metadata) return { columns: data.columns, rows: data.rows, total: null, pk: [] };
  const count = await read(`SELECT count() AS n ${from}${whereSql}`, 1);
  const pk = await pkColumns(raw, db, table);
  return { columns: data.columns, rows: data.rows, total: Number(count.rows[0] ? count.rows[0].n : 0), pk };
}

const MUTATION_GUIDE = "ClickHouse 是 OLAP 数据库，行级修改请用 SQL 控制台执行 ALTER TABLE … UPDATE/DELETE（mutation）";

async function updateCell() {
  throw new Error(MUTATION_GUIDE);
}

async function deleteRow() {
  throw new Error(MUTATION_GUIDE);
}

/** INSERT 是 CH 的常规操作：JSONEachRow 批量友好 */
async function insertRow(raw, { db, table, values }) {
  await raw.conn.insert({
    table: qualified(db, table),
    values: [values],
    format: "JSONEachRow",
  });
  return { affectedRows: 1 };
}

async function ddl(raw, { db, table }) {
  const r = await run(raw, `SHOW CREATE TABLE ${qualified(db, table)}`);
  const row = r.rows[0] || {};
  return { ddl: String(row.statement || row["SHOW CREATE TABLE"] || Object.values(row)[0] || "") };
}

async function explain(raw, sql, readOnly = false) {
  return readOnly ? runReadOnly(raw, `EXPLAIN PLAN ${sql}`) : run(raw, `EXPLAIN PLAN ${sql}`);
}

/** ClickHouse 无外键，保持接口一致 */
async function foreignKeys() {
  return { out: [], in: [] };
}

module.exports = {
  createRaw, closeRaw, ping, probeVersion, testConnection, run, runReadOnly, cancel,
  listDatabases, listTables, listColumns, pkColumns, foreignKeys,
  openTable, updateCell, insertRow, deleteRow, ddl, explain,
};
