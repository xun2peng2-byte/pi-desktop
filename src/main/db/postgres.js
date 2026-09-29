// PostgreSQL 适配器（pg 驱动，支持 SSH 隧道）
"use strict";

const { requireDriver } = require("./drivers");
const { openTunnel } = require("./ssh-tunnel");

const CONNECT_TIMEOUT_MS = 15000;
const STATEMENT_TIMEOUT_MS = 120000;

/** TLS 配置：与 MySQL 侧保持一致（prefer/require 不校验证书，verify-full 校验证书与主机名） */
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
  return '"' + String(name).replace(/"/g, '""') + '"';
}

function qualified(schema, table) {
  return schema ? `${qi(schema)}.${qi(table)}` : qi(table);
}

/** pg 类型 OID → 常用名（覆盖常见类型，未知显示 oid） */
const PG_TYPES = {
  16: "bool", 17: "bytea", 20: "int8", 21: "int2", 23: "int4", 25: "text", 26: "oid",
  114: "json", 700: "float4", 701: "float8", 1042: "bpchar", 1043: "varchar",
  1082: "date", 1083: "time", 1114: "timestamp", 1184: "timestamptz", 1700: "numeric",
  2950: "uuid", 3802: "jsonb", 1000: "bool[]", 1005: "int2[]", 1007: "int4[]",
  1009: "text[]", 1015: "varchar[]", 1016: "int8[]", 199: "json[]", 3807: "jsonb[]",
};

async function createRaw(config) {
  const { Client } = requireDriver("postgres");
  let host = config.host || "127.0.0.1";
  let port = Number(config.port) || 5432;
  let tunnel = null;
  if (config.ssh && config.ssh.enabled) {
    tunnel = await openTunnel({ ...config.ssh, targetHost: host, targetPort: port });
    host = "127.0.0.1";
    port = tunnel.port;
  }
  const client = new Client({
    host,
    port,
    user: config.user || "postgres",
    password: config.password || "",
    database: config.database || "postgres",
    connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
    statement_timeout: STATEMENT_TIMEOUT_MS,
    ssl: buildSsl(config.ssl),
  });
  try {
    await client.connect();
    return { conn: client, tunnel };
  } catch (err) {
    if (tunnel) tunnel.close();
    throw err;
  }
}

function closeRaw(raw) {
  if (!raw) return;
  let closing;
  try { closing = raw.conn.end(); } catch { /* ignore */ }
  if (raw.tunnel) raw.tunnel.close();
  return closing?.catch?.(() => {}); // 独占事务等待真正断线；共享池调用也不会留下未处理拒绝
}

/**
 * 注册驱动 error 监听。pg 客户端在连接被服务器/网络静默关闭时会 emit 'error'，
 * 若不监听会作为 uncaughtException 直接崩溃主进程（经典坑），必须注册。
 */
function attachErrorHandler(raw, cb) {
  if (raw && raw.conn && typeof raw.conn.on === "function") raw.conn.on("error", cb);
}

/** 空闲探活 */
async function ping(raw) {
  await raw.conn.query("SELECT 1");
}

/** 版本探测 */
async function probeVersion(raw) {
  const r = await raw.conn.query("SELECT version() AS v");
  const v = r.rows[0] ? String(r.rows[0].v) : "";
  return v.split(" ").slice(0, 2).join(" ");
}

async function testConnection(config) {
  const started = Date.now();
  const raw = await createRaw(config);
  try {
    const r = await raw.conn.query("SHOW server_version");
    return { serverVersion: r.rows[0] ? String(r.rows[0].server_version) : "", latencyMs: Date.now() - started };
  } finally {
    closeRaw(raw);
  }
}

function normalizeValue(v) {
  if (v === null || v === undefined) return null;
  if (Buffer.isBuffer(v)) return `0x${v.toString("hex").slice(0, 64)}${v.length > 32 ? "…" : ""} (${v.length}B)`;
  if (typeof v === "bigint") return v.toString();
  if (v instanceof Date) return v.toISOString();
  if (Array.isArray(v)) return JSON.stringify(v);
  if (typeof v === "object") return JSON.stringify(v);
  return v;
}

function normalizeRow(row) {
  const out = {};
  for (const [k, v] of Object.entries(row)) out[k] = normalizeValue(v);
  return out;
}

/** 统一查询出口 */
async function run(raw, sql, params, options = {}) {
  const query = options.timeoutMs
    ? { text: sql, values: params, query_timeout: Math.max(1, Number(options.timeoutMs) || 30000) }
    : sql;
  const r = options.timeoutMs ? await raw.conn.query(query) : await raw.conn.query(sql, params);
  if (r.fields && r.fields.length) {
    const columns = r.fields.map((f) => ({ name: f.name, type: PG_TYPES[f.dataTypeID] || String(f.dataTypeID) }));
    return { columns, rows: r.rows.map(normalizeRow) };
  }
  // node-pg 用 rowCount，PGlite 用 affectedRows，兼容两者
  const affected = r.rowCount != null ? r.rowCount : r.affectedRows != null ? r.affectedRows : 0;
  return { columns: [], rows: [], affectedRows: affected };
}

async function runReadOnly(raw, sql, options = {}) {
  return run(raw, sql, undefined, options);
}

// ---------------------------------------------------------------------------
// 元数据（PG 不能跨库查询：库列表仅作展示，树以当前库的 schema 展开）
// ---------------------------------------------------------------------------

async function listDatabases(raw) {
  const dbs = await run(
    raw,
    `SELECT datname AS name, COALESCE(obj_description(oid, 'pg_database'), '') AS comment
     FROM pg_database WHERE NOT datistemplate ORDER BY datname`
  );
  const schemas = await run(
    raw,
    `SELECT schema_name AS name FROM information_schema.schemata
     WHERE schema_name NOT LIKE 'pg_%' AND schema_name <> 'information_schema' ORDER BY schema_name`
  );
  return { databases: dbs.rows, schemas: schemas.rows.map((s) => s.name) };
}

async function listTables(raw, schema) {
  const r = await run(
    raw,
    `SELECT c.relname AS name,
            CASE c.relkind WHEN 'r' THEN 'table' WHEN 'p' THEN 'table' ELSE 'view' END AS kind,
            COALESCE(obj_description(c.oid, 'pg_class'), '') AS comment,
            c.reltuples::bigint AS rows
     FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = $1 AND c.relkind IN ('r','p','v','m')
     ORDER BY kind, c.relname`,
    [schema]
  );
  return r.rows.map((t) => ({
    name: t.name,
    kind: t.kind,
    comment: t.comment,
    // reltuples 未经 ANALYZE 为 -1，视为未知
    rows: t.rows != null && Number(t.rows) >= 0 ? Number(t.rows) : null,
  }));
}

async function listColumns(raw, schema, table) {
  const r = await run(
    raw,
    `SELECT a.attname AS name,
            pg_catalog.format_type(a.atttypid, a.atttypmod) AS type,
            NOT a.attnotnull AS nullable,
            EXISTS (
              SELECT 1 FROM pg_constraint con
              WHERE con.conrelid = a.attrelid AND con.contype = 'p' AND a.attnum = ANY(con.conkey)
            ) AS "isPk",
            a.attgenerated AS generated,
            pg_get_expr(d.adbin, d.adrelid) AS "defaultValue",
            COALESCE(col_description(a.attrelid, a.attnum), '') AS comment
     FROM pg_attribute a
     JOIN pg_class c ON c.oid = a.attrelid
     JOIN pg_namespace n ON n.oid = c.relnamespace
     LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
     WHERE n.nspname = $1 AND c.relname = $2 AND a.attnum > 0 AND NOT a.attisdropped
     ORDER BY a.attnum`,
    [schema, table]
  );
  return r.rows.map((c) => ({
    name: c.name,
    type: c.type,
    nullable: !!c.nullable,
    isPk: !!c.isPk,
    defaultValue: c.defaultValue != null ? String(c.defaultValue) : null,
    comment: c.comment || "",
    generated: c.generated != null && c.generated !== "",
  }));
}

// ---------------------------------------------------------------------------
// 数据浏览与编辑
// ---------------------------------------------------------------------------

async function pkColumns(raw, schema, table) {
  const cols = await listColumns(raw, schema, table);
  return cols.filter((c) => c.isPk).map((c) => c.name);
}

async function openTable(raw, { schema, table, where, orderBy, offset, limit, metadata = true }) {
  const from = `FROM ${qualified(schema, table)}`;
  const whereSql = where && where.trim() ? ` WHERE ${where.trim()}` : "";
  const orderSql = orderBy && orderBy.length
    ? " ORDER BY " + orderBy.map((o) => `${qi(o.column)} ${o.dir === "desc" ? "DESC" : "ASC"}`).join(", ")
    : "";
  const dataSql = `SELECT * ${from}${whereSql}${orderSql} LIMIT ${Number(limit)} OFFSET ${Number(offset)}`;
  const countSql = `SELECT COUNT(*)::bigint AS n ${from}${whereSql}`;
  // pg 单连接不支持并行查询（pg@9 起报错），串行执行
  const data = await run(raw, dataSql);
  if (!metadata) return { columns: data.columns, rows: data.rows, total: null, pk: [] };
  const count = await run(raw, countSql);
  const pk = await pkColumns(raw, schema, table);
  return { columns: data.columns, rows: data.rows, total: Number(count.rows[0] ? count.rows[0].n : 0), pk };
}

function rowMatcher(pk, pkValues, snapshot, startIdx) {
  const usePk = pk.length && pkValues && pk.every((c) => pkValues[c] !== undefined);
  const source = usePk ? pick(pkValues, pk) : snapshot;
  const parts = [];
  const params = [];
  let i = startIdx;
  for (const [col, val] of Object.entries(source)) {
    if (val === null || val === undefined) parts.push(`${qi(col)} IS NULL`);
    else {
      parts.push(`${qi(col)} = $${i++}`);
      params.push(val);
    }
  }
  return { clause: parts.join(" AND ") || "1=0", params, nextIdx: i };
}

function pick(obj, keys) {
  const out = {};
  for (const k of keys) out[k] = obj[k];
  return out;
}

async function updateCell(raw, { schema, table, column, value, isNull, pk, pkValues, snapshot }) {
  const setSql = isNull ? `${qi(column)} = NULL` : `${qi(column)} = $1`;
  const m = rowMatcher(pk, pkValues, snapshot, isNull ? 1 : 2);
  const params = isNull ? m.params : [value, ...m.params];
  const r = await run(raw, `UPDATE ${qualified(schema, table)} SET ${setSql} WHERE ${m.clause}`, params);
  return { affectedRows: r.affectedRows };
}

async function insertRow(raw, { schema, table, values }) {
  const cols = Object.keys(values);
  const sql = cols.length
    ? `INSERT INTO ${qualified(schema, table)} (${cols.map(qi).join(", ")}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(", ")})`
    : `INSERT INTO ${qualified(schema, table)} DEFAULT VALUES`;
  const r = await run(raw, sql, cols.map((c) => (values[c] === undefined ? null : values[c])));
  return { affectedRows: r.affectedRows };
}

async function deleteRow(raw, { schema, table, pk, pkValues, snapshot }) {
  const m = rowMatcher(pk, pkValues, snapshot, 1);
  const r = await run(raw, `DELETE FROM ${qualified(schema, table)} WHERE ${m.clause}`, m.params);
  return { affectedRows: r.affectedRows };
}

/** 视图直接给定义；表按目录拼出建表语句（列 / 约束 / 索引） */
async function ddl(raw, { schema, table }) {
  const view = await run(raw, `SELECT pg_get_viewdef($1::regclass, true) AS ddl`, [`${schema}.${table}`]).catch(() => null);
  if (view && view.rows[0] && view.rows[0].ddl) {
    return { ddl: `CREATE OR REPLACE VIEW ${qualified(schema, table)} AS\n${view.rows[0].ddl}` };
  }
  const cols = await listColumns(raw, schema, table);
  const lines = cols.map((c) => {
    let line = `  ${qi(c.name)} ${c.type}`;
    if (c.defaultValue != null) line += ` DEFAULT ${c.defaultValue}`;
    if (!c.nullable) line += " NOT NULL";
    return line + (c.comment ? ` -- ${c.comment}` : "");
  });
  const pk = cols.filter((c) => c.isPk).map((c) => qi(c.name));
  if (pk.length) lines.push(`  PRIMARY KEY (${pk.join(", ")})`);
  const indexes = await run(
    raw,
    `SELECT indexdef FROM pg_indexes WHERE schemaname = $1 AND tablename = $2 ORDER BY indexname`,
    [schema, table]
  ).catch(() => ({ rows: [] }));
  const idxSql = indexes.rows.map((r2) => String(r2.indexdef) + ";").join("\n");
  return { ddl: `CREATE TABLE ${qualified(schema, table)} (\n${lines.join(",\n")}\n);${idxSql ? "\n\n" + idxSql : ""}` };
}

async function explain(raw, sql) {
  return run(raw, `EXPLAIN (FORMAT TEXT) ${sql}`);
}

/** 切换会话 search_path（连接级；连接池共享同一连接，由调用方串行化） */
async function setSearchPath(raw, schema) {
  await raw.conn.query(`SET search_path TO ${qi(schema)}`);
}

// ---------------------------------------------------------------------------
// 事务（批量提交原子化）与外键（关联行跳转）
// ---------------------------------------------------------------------------

async function txBegin(raw) { await raw.conn.query("BEGIN"); }
async function txCommit(raw) { await raw.conn.query("COMMIT"); }
async function txRollback(raw) { await raw.conn.query("ROLLBACK"); }

const FK_JOINS = `
  FROM pg_constraint con
  JOIN pg_class cls ON cls.oid = con.conrelid
  JOIN pg_namespace nsp ON nsp.oid = cls.relnamespace
  JOIN pg_class cls2 ON cls2.oid = con.confrelid
  JOIN pg_namespace nsp2 ON nsp2.oid = cls2.relnamespace
  JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
  JOIN pg_attribute att2 ON att2.attrelid = con.confrelid AND att2.attnum = ANY (con.confkey)`;

async function foreignKeys(raw, { schema, table }) {
  const out = await run(
    raw,
    `SELECT con.conname AS "constraintName", att.attname AS "column",
            nsp2.nspname AS "refGroup", cls2.relname AS "refTable", att2.attname AS "refColumn"${FK_JOINS}
     WHERE con.contype = 'f' AND nsp.nspname = $1 AND cls.relname = $2
     ORDER BY con.conname`,
    [schema, table]
  );
  const inbound = await run(
    raw,
    `SELECT con.conname AS "constraintName", att.attname AS "column",
            nsp.nspname AS "group", cls.relname AS "table", att2.attname AS "refColumn"${FK_JOINS}
     WHERE con.contype = 'f' AND nsp2.nspname = $1 AND cls2.relname = $2
     ORDER BY con.conname`,
    [schema, table]
  );
  return {
    out: out.rows.map((r) => ({ column: r.column, refGroup: r.refGroup, refTable: r.refTable, refColumn: r.refColumn, constraint: r.constraintName })),
    in: inbound.rows.map((r) => ({ table: r.table, group: r.group, column: r.column, refColumn: r.refColumn, constraint: r.constraintName })),
  };
}

module.exports = {
  createRaw, closeRaw, attachErrorHandler, ping, probeVersion, testConnection, run, runReadOnly, setSearchPath,
  listDatabases, listTables, listColumns, pkColumns, foreignKeys,
  openTable, updateCell, insertRow, deleteRow, ddl, explain,
  txBegin, txCommit, txRollback,
};
