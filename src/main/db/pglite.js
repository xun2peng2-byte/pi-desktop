// PGlite 沙箱适配器 —— 应用内置 PostgreSQL（WASM），数据落盘 userData，无需外部服务
"use strict";

const fs = require("fs");
const { requireDriver } = require("./drivers");

function qi(name) {
  return '"' + String(name).replace(/"/g, '""') + '"';
}

function qualified(schema, table) {
  return schema ? `${qi(schema)}.${qi(table)}` : qi(table);
}

/** config.filePath 为数据目录（由管理器保证唯一） */
async function createRaw(config) {
  const { PGlite } = requireDriver("pglite");
  if (!config.filePath) throw new Error("缺少沙箱数据目录");
  fs.mkdirSync(config.filePath, { recursive: true });
  const db = new PGlite(config.filePath);
  await db.waitReady;
  return { conn: db, tunnel: null };
}

function closeRaw(raw) {
  if (!raw) return;
  try { raw.conn.close(); } catch { /* ignore */ }
}

async function testConnection(config) {
  const started = Date.now();
  const raw = await createRaw(config);
  try {
    const r = await raw.conn.query("SELECT version() AS v");
    return { serverVersion: r.rows[0] ? String(r.rows[0].v).split(" ")[1] || "PGlite" : "PGlite", latencyMs: Date.now() - started };
  } finally {
    closeRaw(raw);
  }
}

function normalizeRow(row) {
  const out = {};
  for (const [k, v] of Object.entries(row)) {
    if (v === null || v === undefined) out[k] = null;
    else if (typeof v === "bigint") out[k] = v.toString();
    else if (v instanceof Date) out[k] = v.toISOString();
    else if (typeof v === "object") out[k] = JSON.stringify(v);
    else out[k] = v;
  }
  return out;
}

async function run(raw, sql, params, options = {}) {
  const r = await raw.conn.query(sql, params);
  const columns = (r.fields || []).map((f) => ({ name: f.name, type: f.dataTypeID != null ? String(f.dataTypeID) : "" }));
  if (columns.length) return { columns, rows: (r.rows || []).map(normalizeRow) };
  return { columns: [], rows: [], affectedRows: r.affectedRows != null ? r.affectedRows : 0 };
}

async function runReadOnly(raw, sql) {
  return run(raw, sql);
}

// PGlite 的 SQL 方言与 PostgreSQL 一致，直接复用其元数据 / 编辑实现，
// 仅把连接调用约定（client.query → db.query）对齐即可。
function asPgCompatible(raw) {
  return { conn: { query: (sql, params) => raw.conn.query(sql, params) }, tunnel: null };
}

let pg = null;
function pgAdapter() {
  if (!pg) pg = require("./postgres");
  return pg;
}

async function listDatabases(raw) {
  const schemas = await run(
    raw,
    `SELECT schema_name AS name FROM information_schema.schemata
     WHERE schema_name NOT LIKE 'pg_%' AND schema_name <> 'information_schema' ORDER BY schema_name`
  );
  return { databases: [{ name: "pglite", comment: "内置沙箱" }], schemas: schemas.rows.map((s) => s.name) };
}

function delegate(name) {
  return (raw, ...args) => pgAdapter()[name](asPgCompatible(raw), ...args);
}

module.exports = {
  createRaw, closeRaw, testConnection, run, runReadOnly, listDatabases,
  setSearchPath: delegate("setSearchPath"),
  listTables: delegate("listTables"),
  listColumns: delegate("listColumns"),
  pkColumns: delegate("pkColumns"),
  foreignKeys: delegate("foreignKeys"),
  openTable: delegate("openTable"),
  updateCell: delegate("updateCell"),
  insertRow: delegate("insertRow"),
  deleteRow: delegate("deleteRow"),
  ddl: delegate("ddl"),
  explain: delegate("explain"),
  txBegin: delegate("txBegin"),
  txCommit: delegate("txCommit"),
  txRollback: delegate("txRollback"),
};
