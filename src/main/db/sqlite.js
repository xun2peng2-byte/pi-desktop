// SQLite 适配器（Node 内置 node:sqlite，零安装）
"use strict";

const fs = require("fs");

function openDb(filePath) {
  const { DatabaseSync } = require("node:sqlite");
  if (!filePath) throw new Error("请填写 SQLite 数据库文件路径");
  if (!fs.existsSync(filePath)) throw new Error(`文件不存在：${filePath}`);
  return new DatabaseSync(filePath);
}

function qi(name) {
  return '"' + String(name).replace(/"/g, '""') + '"';
}

function normalizeValue(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === "bigint") return v.toString();
  if (v instanceof Uint8Array) return `0x${Buffer.from(v).toString("hex").slice(0, 64)}${v.length > 32 ? "…" : ""} (${v.length}B)`;
  return v;
}

async function createRaw(config) {
  return { conn: openDb(config.filePath), tunnel: null };
}

function closeRaw(raw) {
  if (!raw) return;
  try { raw.conn.close(); } catch { /* ignore */ }
}

async function testConnection(config) {
  const started = Date.now();
  const raw = await createRaw(config);
  try {
    const row = raw.conn.prepare("SELECT sqlite_version() AS v").get();
    return { serverVersion: `SQLite ${row ? row.v : ""}`, latencyMs: Date.now() - started };
  } finally {
    closeRaw(raw);
  }
}

/** 版本探测（本地文件无超时问题，但保持版本展示一致） */
async function probeVersion(raw) {
  const row = raw.conn.prepare("SELECT sqlite_version() AS v").get();
  return `SQLite ${row ? row.v : ""}`;
}

/** 统一查询出口；node:sqlite 全同步，包成 async 与其他适配器对齐 */
async function run(raw, sql, params, options = {}) {
  const trimmed = sql.trim();
  const verb = (trimmed.split(/\s/, 1)[0] || "").toUpperCase();
  const isSelect = /^(SELECT|WITH|PRAGMA|EXPLAIN|VALUES)$/i.test(verb);
  const stmt = raw.conn.prepare(trimmed.replace(/;\s*$/, ""));
  if (isSelect) {
    const rows = options.maxRows ? [] : stmt.all();
    if (options.maxRows) {
      for (const row of stmt.iterate()) {
        rows.push(row);
        if (rows.length >= options.maxRows) break;
      }
    }
    const decl = stmt.columns ? stmt.columns() : [];
    const columns = decl.length
      ? decl.map((c) => ({ name: c.name, type: c.type || "" }))
      : rows.length
        ? Object.keys(rows[0]).map((n) => ({ name: n, type: "" }))
        : [];
    return { columns, rows: rows.map((r) => mapRow(r)) };
  }
  const info = stmt.run();
  return { columns: [], rows: [], affectedRows: Number(info.changes) };
}

async function runReadOnly(raw, sql, options = {}) {
  return run(raw, sql, undefined, options);
}

function mapRow(row) {
  const out = {};
  for (const [k, v] of Object.entries(row)) out[k] = normalizeValue(v);
  return out;
}

// ---------------------------------------------------------------------------
// 元数据
// ---------------------------------------------------------------------------

async function listDatabases() {
  return [{ name: "main", comment: "" }];
}

async function listTables(raw) {
  const r = await run(
    raw,
    `SELECT name, type FROM sqlite_master
     WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%' ORDER BY type, name`
  );
  return r.rows.map((t) => ({ name: t.name, kind: t.type === "table" ? "table" : "view", comment: "", rows: null }));
}

async function listColumns(raw, _db, table) {
  // table_xinfo 能识到生成列（hidden 2=VIRTUAL / 3=STORED），旧版本回退 table_info
  const r = await run(raw, `PRAGMA table_xinfo(${qi(table)})`).catch(() => run(raw, `PRAGMA table_info(${qi(table)})`));
  return r.rows
    .filter((c) => c.hidden == null || c.hidden !== 1)
    .map((c) => ({
      name: c.name,
      type: c.type || "",
      nullable: !c.notnull,
      isPk: !!c.pk,
      defaultValue: c.dflt_value != null ? String(c.dflt_value) : null,
      comment: "",
      generated: c.hidden === 2 || c.hidden === 3,
    }));
}

// ---------------------------------------------------------------------------
// 数据浏览与编辑
// ---------------------------------------------------------------------------

async function pkColumns(raw, _db, table) {
  const cols = await listColumns(raw, _db, table);
  const pk = cols.filter((c) => c.isPk).map((c) => c.name);
  // 无声明主键的普通表用 rowid 兜底（PyCharm 同策略，保证可编辑）
  if (!pk.length) {
    const row = raw.conn.prepare(`SELECT 1 AS x FROM sqlite_master WHERE type='table' AND name=?`).get(table);
    if (row) return ["rowid"];
  }
  return pk;
}

async function openTable(raw, { table, where, orderBy, offset, limit, metadata = true }) {
  const from = `FROM ${qi(table)}`;
  const whereSql = where && where.trim() ? ` WHERE ${where.trim()}` : "";
  const orderSql = orderBy && orderBy.length
    ? " ORDER BY " + orderBy.map((o) => `${qi(o.column)} ${o.dir === "desc" ? "DESC" : "ASC"}`).join(", ")
    : "";
  const dataPromise = run(raw, `SELECT rowid AS __rowid__, * ${from}${whereSql}${orderSql} LIMIT ${Number(limit)} OFFSET ${Number(offset)}`).catch(() =>
    run(raw, `SELECT * ${from}${whereSql}${orderSql} LIMIT ${Number(limit)} OFFSET ${Number(offset)}`)
  );
  if (!metadata) {
    const data = await dataPromise;
    return { columns: data.columns, rows: data.rows, total: null, pk: [] };
  }
  const [data, count, pk] = await Promise.all([dataPromise, run(raw, `SELECT COUNT(*) AS n ${from}${whereSql}`), pkColumns(raw, null, table)]);
  return { columns: data.columns, rows: data.rows, total: Number(count.rows[0] ? count.rows[0].n : 0), pk };
}

function rowMatcher(pk, pkValues, snapshot) {
  const usePk = pk.length && pkValues && pk.every((c) => pkValues[c] !== undefined && pkValues[c] !== null);
  const source = usePk ? pick(pkValues, pk) : snapshot;
  const parts = [];
  const params = [];
  for (const [col, val] of Object.entries(source)) {
    const keyCol = col === "rowid" ? "rowid" : qi(col);
    if (val === null || val === undefined) parts.push(`${keyCol} IS NULL`);
    else {
      parts.push(`${keyCol} = ?`);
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

function bindRun(raw, sql, params) {
  const stmt = raw.conn.prepare(sql);
  const info = stmt.run(...params.map((p) => (p === undefined ? null : p)));
  return { affectedRows: Number(info.changes) };
}

async function updateCell(raw, { table, column, value, isNull, pk, pkValues, snapshot }) {
  const m = rowMatcher(pk, pkValues, snapshot);
  const setSql = isNull ? `${qi(column)} = NULL` : `${qi(column)} = ?`;
  return bindRun(raw, `UPDATE ${qi(table)} SET ${setSql} WHERE ${m.clause}`, isNull ? m.params : [value, ...m.params]);
}

async function insertRow(raw, { table, values }) {
  const cols = Object.keys(values);
  const sql = cols.length
    ? `INSERT INTO ${qi(table)} (${cols.map(qi).join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`
    : `INSERT INTO ${qi(table)} DEFAULT VALUES`;
  return bindRun(raw, sql, cols.map((c) => values[c]));
}

async function deleteRow(raw, { table, pk, pkValues, snapshot }) {
  const m = rowMatcher(pk, pkValues, snapshot);
  return bindRun(raw, `DELETE FROM ${qi(table)} WHERE ${m.clause}`, m.params);
}

async function ddl(raw, { table }) {
  const rows = raw.conn.prepare(`SELECT sql FROM sqlite_master WHERE name = ? AND sql IS NOT NULL`).all(table);
  return { ddl: rows[0] ? String(rows[0].sql) : "" };
}

async function explain(raw, sql) {
  return run(raw, `EXPLAIN QUERY PLAN ${sql}`);
}

// ---------------------------------------------------------------------------
// 事务（批量提交原子化）与外键（关联行跳转）
// ---------------------------------------------------------------------------

async function txBegin(raw) { raw.conn.exec("BEGIN"); }
async function txCommit(raw) { raw.conn.exec("COMMIT"); }
async function txRollback(raw) { raw.conn.exec("ROLLBACK"); }

async function foreignKeys(raw, { table }) {
  const list = raw.conn.prepare(`PRAGMA foreign_key_list(${qi(table)})`).all();
  const out = list.map((r) => ({
    column: r.from,
    refGroup: "main",
    refTable: r.table,
    refColumn: r.to,
    constraint: `fk_${r.id}`,
  }));
  // SQLite 没有反向系统表，需扫描全部表；上限 400 张，避免大库卡顿
  const tables = raw.conn
    .prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' LIMIT 400`)
    .all();
  const inbound = [];
  for (const t of tables) {
    if (t.name === table) continue;
    let refs = [];
    try {
      refs = raw.conn.prepare(`PRAGMA foreign_key_list(${qi(t.name)})`).all();
    } catch {
      continue;
    }
    for (const r of refs) {
      if (r.table !== table) continue;
      inbound.push({ table: t.name, group: "main", column: r.from, refColumn: r.to, constraint: `fk_${r.id}` });
    }
  }
  return { out, in: inbound };
}

module.exports = {
  createRaw, closeRaw, probeVersion, testConnection, run, runReadOnly,
  listDatabases, listTables, listColumns, pkColumns, foreignKeys,
  openTable, updateCell, insertRow, deleteRow, ddl, explain,
  txBegin, txCommit, txRollback,
};
