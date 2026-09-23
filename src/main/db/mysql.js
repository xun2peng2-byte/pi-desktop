// MySQL / MariaDB 适配器（mysql2 驱动，支持 SSH 隧道）
"use strict";

const { requireDriver } = require("./drivers");
const { openTunnel } = require("./ssh-tunnel");

const CONNECT_TIMEOUT_MS = 15000;

/** TLS 配置：证书路径在连接时读取；prefer/require 不校验证书，verify-full 校验 CA 与主机名 */
function buildSsl(conf) {
  if (!conf || !conf.enabled) return undefined;
  const fs = require("fs");
  const read = (p) => {
    const target = String(p || "").trim();
    return target ? fs.readFileSync(target) : undefined;
  };
  const out = { rejectUnauthorized: conf.mode === "verify-full" };
  const ca = read(conf.caPath);
  if (ca) out.ca = ca;
  const cert = read(conf.certPath);
  if (cert) out.cert = cert;
  const key = read(conf.keyPath);
  if (key) out.key = key;
  return out;
}

function qi(name) {
  return "`" + String(name).replace(/`/g, "``") + "`";
}

function qualified(db, table) {
  return db ? `${qi(db)}.${qi(table)}` : qi(table);
}

/** config: { host, port, database, user, password, ssh? } → 内部连接（含隧道句柄） */
async function createRaw(config) {
  const mysql = requireDriver("mysql", "/promise"); // 用 promise API
  let host = config.host || "127.0.0.1";
  let port = Number(config.port) || 3306;
  let tunnel = null;
  if (config.ssh && config.ssh.enabled) {
    tunnel = await openTunnel({ ...config.ssh, targetHost: host, targetPort: port });
    host = "127.0.0.1";
    port = tunnel.port;
  }
  try {
    const conn = await mysql.createConnection({
      host,
      port,
      user: config.user || "",
      password: config.password || "",
      database: config.database || undefined,
      connectTimeout: CONNECT_TIMEOUT_MS,
      supportBigNumbers: true,
      bigNumberStrings: true, // BIGINT 超 JS 安全整数时按字符串返回，防精度丢失
      dateStrings: true, // 日期按服务器字符串返回，避免时区漂移
      multipleStatements: false,
      namedPlaceholders: false,
      ssl: buildSsl(config.ssl),
    });
    return { conn, tunnel };
  } catch (err) {
    if (tunnel) tunnel.close();
    throw err;
  }
}

function closeRaw(raw) {
  if (!raw) return;
  // 先 destroy 立即释放 socket（end() 在已断开的 socket 上可能挂起），end() 兜底
  try { raw.conn.destroy(); } catch { /* ignore */ }
  try { raw.conn.end(); } catch { /* ignore */ }
  if (raw.tunnel) raw.tunnel.close();
}

/** 注册驱动 error 监听：服务器/网络静默关闭空闲连接时触发；不监听可能 uncaught */
function attachErrorHandler(raw, cb) {
  if (raw && raw.conn && typeof raw.conn.on === "function") raw.conn.on("error", cb);
}

/** 空闲探活：COM_PING 比 SELECT 1 更轻量 */
async function ping(raw) {
  await raw.conn.ping();
}

/** 版本探测（连接池建连后调用） */
async function probeVersion(raw) {
  const r = await run(raw, "SELECT VERSION() AS v");
  return r.rows[0] ? String(r.rows[0].v) : "";
}

async function testConnection(config) {
  const started = Date.now();
  const raw = await createRaw(config);
  try {
    const [rows] = await raw.conn.query("SELECT VERSION() AS v");
    return { serverVersion: rows[0] ? String(rows[0].v) : "", latencyMs: Date.now() - started };
  } finally {
    closeRaw(raw);
  }
}

/** 统一查询出口：把 mysql2 的 [rows, fields] 归一为 { columns, rows, affectedRows } */
async function run(raw, sql, params, options = {}) {
  const statement = options.timeoutMs
    ? { sql, timeout: Math.max(1, Number(options.timeoutMs) || 30000) }
    : sql;
  const [result, fields] = await raw.conn.query(statement, params);
  if (Array.isArray(result)) {
    const columns = (fields || []).map((f) => ({ name: f.name, type: columnTypeName(f) }));
    return { columns, rows: result.map(normalizeRow) };
  }
  return {
    columns: [],
    rows: [],
    affectedRows: result.affectedRows != null ? result.affectedRows : 0,
    changedRows: result.changedRows != null ? result.changedRows : undefined,
  };
}

async function runReadOnly(raw, sql, options = {}) {
  return run(raw, sql, undefined, options);
}

let typeNameByCode = null; // mysql2.Types 的反查表（懒构建）

function columnTypeName(field) {
  if (!typeNameByCode) {
    typeNameByCode = new Map();
    const types = requireDriver("mysql").Types || {};
    for (const [name, code] of Object.entries(types)) typeNameByCode.set(code, name.toUpperCase());
  }
  return typeNameByCode.get(field.columnType) || String(field.columnType != null ? field.columnType : "");
}

/** Buffer / BigInt / Date 等类型归一为 IPC 可序列化值 */
function normalizeRow(row) {
  const out = {};
  for (const [k, v] of Object.entries(row)) out[k] = normalizeValue(v);
  return out;
}

function normalizeValue(v) {
  if (v === null || v === undefined) return null;
  if (Buffer.isBuffer(v)) return `0x${v.toString("hex").slice(0, 64)}${v.length > 32 ? "…" : ""} (${v.length}B)`;
  if (typeof v === "bigint") return v.toString();
  if (v instanceof Date) return v.toISOString();
  if (typeof v === "object") return JSON.stringify(v); // JSON 列被驱动解析为对象，回到文本展示
  return v;
}

// ---------------------------------------------------------------------------
// 元数据
// ---------------------------------------------------------------------------

async function listDatabases(raw) {
  const r = await run(
    raw,
    `SELECT SCHEMA_NAME AS name, '' AS comment FROM information_schema.SCHEMATA
     ORDER BY CASE WHEN SCHEMA_NAME IN ('mysql','sys','information_schema','performance_schema') THEN 1 ELSE 0 END, SCHEMA_NAME`
  );
  return r.rows;
}

async function listTables(raw, db) {
  const r = await run(
    raw,
    `SELECT TABLE_NAME AS name, TABLE_TYPE AS kind, TABLE_COMMENT AS comment, TABLE_ROWS AS rowEstimate
     FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? ORDER BY TABLE_TYPE, TABLE_NAME`,
    [db]
  );
  return r.rows.map((t) => ({
    name: t.name,
    kind: t.kind === "BASE TABLE" ? "table" : "view",
    comment: t.comment || "",
    rows: t.rowEstimate != null ? Number(t.rowEstimate) : null,
  }));
}

async function listColumns(raw, db, table) {
  const r = await run(
    raw,
    `SELECT COLUMN_NAME AS name, COLUMN_TYPE AS type, IS_NULLABLE AS nullable,
            COLUMN_KEY AS colKey, COLUMN_DEFAULT AS defaultValue, COLUMN_COMMENT AS comment, EXTRA AS extra
     FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION`,
    [db, table]
  );
  return r.rows.map((c) => ({
    name: c.name,
    type: c.type,
    nullable: c.nullable === "YES",
    isPk: c.colKey === "PRI",
    defaultValue: c.defaultValue !== null ? String(c.defaultValue) : null,
    comment: c.comment || "",
    extra: c.extra || "",
    // 生成列不能在 INSERT 中赋值（克隆行必须跳过）
    generated: /GENERATED|VIRTUAL|STORED/i.test(c.extra || ""),
  }));
}

// ---------------------------------------------------------------------------
// 数据浏览与编辑
// ---------------------------------------------------------------------------

/** 表的主键列（无主键返回空数组，编辑时退化为全列匹配） */
async function pkColumns(raw, db, table) {
  const cols = await listColumns(raw, db, table);
  return cols.filter((c) => c.isPk).map((c) => c.name);
}

async function openTable(raw, { db, table, where, orderBy, offset, limit, metadata = true }) {
  const from = `FROM ${qualified(db, table)}`;
  const whereSql = where && where.trim() ? ` WHERE ${where.trim()}` : "";
  const orderSql = orderBy && orderBy.length
    ? " ORDER BY " + orderBy.map((o) => `${qi(o.column)} ${o.dir === "desc" ? "DESC" : "ASC"}`).join(", ")
    : "";
  const dataSql = `SELECT * ${from}${whereSql}${orderSql} LIMIT ${Number(limit)} OFFSET ${Number(offset)}`;
  if (!metadata) {
    const data = await run(raw, dataSql);
    return { columns: data.columns, rows: data.rows, total: null, pk: [] };
  }
  const countSql = `SELECT COUNT(*) AS n ${from}${whereSql}`;
  const [data, count, pk] = await Promise.all([run(raw, dataSql), run(raw, countSql), pkColumns(raw, db, table)]);
  return { columns: data.columns, rows: data.rows, total: Number(count.rows[0] ? count.rows[0].n : 0), pk };
}

/** 按主键（或全列快照）构造 WHERE；返回 { clause, params } */
function rowMatcher(pk, pkValues, snapshot) {
  const usePk = pk.length && pkValues && pk.every((c) => pkValues[c] !== undefined);
  const source = usePk ? pick(pkValues, pk) : snapshot;
  const parts = [];
  const params = [];
  for (const [col, val] of Object.entries(source)) {
    if (val === null || val === undefined) parts.push(`${qi(col)} IS NULL`);
    else {
      parts.push(`${qi(col)} = ?`);
      params.push(val);
    }
  }
  return { clause: parts.join(" AND ") || "1=0", params };
}

function pick(obj, keys) {
  const out = {};
  for (const k of keys) out[k] = obj[k];
  return out;
}

async function updateCell(raw, { db, table, column, value, isNull, pk, pkValues, snapshot }) {
  const m = rowMatcher(pk, pkValues, snapshot);
  const setSql = isNull ? `${qi(column)} = NULL` : `${qi(column)} = ?`;
  const params = isNull ? m.params : [value, ...m.params];
  const r = await run(raw, `UPDATE ${qualified(db, table)} SET ${setSql} WHERE ${m.clause} LIMIT 1`, params);
  return { affectedRows: r.affectedRows };
}

async function insertRow(raw, { db, table, values }) {
  const cols = Object.keys(values);
  const sql = cols.length
    ? `INSERT INTO ${qualified(db, table)} (${cols.map(qi).join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`
    : `INSERT INTO ${qualified(db, table)} () VALUES ()`;
  const r = await run(raw, sql, cols.map((c) => (values[c] === undefined ? null : values[c])));
  return { affectedRows: r.affectedRows };
}

async function deleteRow(raw, { db, table, pk, pkValues, snapshot }) {
  const m = rowMatcher(pk, pkValues, snapshot);
  const r = await run(raw, `DELETE FROM ${qualified(db, table)} WHERE ${m.clause} LIMIT 1`, m.params);
  return { affectedRows: r.affectedRows };
}

async function ddl(raw, { db, table }) {
  const r = await run(raw, `SHOW CREATE TABLE ${qualified(db, table)}`);
  const row = r.rows[0] || {};
  return { ddl: row["Create Table"] || row["Create View"] || "" };
}

async function explain(raw, sql) {
  return run(raw, `EXPLAIN ${sql}`);
}

/** 切换会话当前库（连接级 USE；连接池共享同一连接，由调用方串行化） */
async function setDatabase(raw, db) {
  await raw.conn.query(`USE ${qi(db)}`);
}

// ---------------------------------------------------------------------------
// 事务（批量提交原子化）与外键（关联行跳转）
// ---------------------------------------------------------------------------

async function txBegin(raw) { await raw.conn.query("START TRANSACTION"); }
async function txCommit(raw) { await raw.conn.query("COMMIT"); }
async function txRollback(raw) { await raw.conn.query("ROLLBACK"); }

async function foreignKeys(raw, { db, table }) {
  const out = await run(
    raw,
    `SELECT kcu.COLUMN_NAME AS colName, kcu.REFERENCED_TABLE_SCHEMA AS refGroup,
            kcu.REFERENCED_TABLE_NAME AS refTable, kcu.REFERENCED_COLUMN_NAME AS refColumn,
            kcu.CONSTRAINT_NAME AS constraintName
     FROM information_schema.KEY_COLUMN_USAGE kcu
     WHERE kcu.TABLE_SCHEMA = ? AND kcu.TABLE_NAME = ? AND kcu.REFERENCED_TABLE_NAME IS NOT NULL
     ORDER BY kcu.CONSTRAINT_NAME, kcu.ORDINAL_POSITION`,
    [db, table]
  );
  const inbound = await run(
    raw,
    `SELECT kcu.TABLE_SCHEMA AS grp, kcu.TABLE_NAME AS tableName, kcu.COLUMN_NAME AS colName,
            kcu.REFERENCED_COLUMN_NAME AS refColumn, kcu.CONSTRAINT_NAME AS constraintName
     FROM information_schema.KEY_COLUMN_USAGE kcu
     WHERE kcu.REFERENCED_TABLE_SCHEMA = ? AND kcu.REFERENCED_TABLE_NAME = ?
     ORDER BY kcu.TABLE_NAME, kcu.CONSTRAINT_NAME`,
    [db, table]
  );
  return {
    out: out.rows.map((r) => ({ column: r.colName, refGroup: r.refGroup, refTable: r.refTable, refColumn: r.refColumn, constraint: r.constraintName })),
    in: inbound.rows.map((r) => ({ table: r.tableName, group: r.grp, column: r.colName, refColumn: r.refColumn, constraint: r.constraintName })),
  };
}

module.exports = {
  createRaw, closeRaw, attachErrorHandler, ping, probeVersion, testConnection, run, runReadOnly, setDatabase,
  listDatabases, listTables, listColumns, pkColumns, foreignKeys,
  openTable, updateCell, insertRow, deleteRow, ddl, explain,
  txBegin, txCommit, txRollback,
};
