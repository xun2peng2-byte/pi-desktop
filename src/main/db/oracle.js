// Oracle 适配器（默认 Thin；版本不兼容时可自动使用已安装的隔离 Client 19）
"use strict";

const { randomBytes } = require("crypto");
const { requireDriver } = require("./drivers");
const { openTunnel } = require("./ssh-tunnel");
const { legacyRuntime, connectLegacy, compatibilityCode } = require("./oracle-legacy");

const CONNECT_TIMEOUT_SEC = 15;
let thickClientDir; // node-oracledb 模式是进程级的，不能为不同数据源切换客户端目录

function qi(name) {
  return '"' + String(name).replace(/"/g, '""') + '"';
}

function qualified(schema, table) {
  return schema ? `${qi(schema)}.${qi(table)}` : qi(table);
}

function initializeClient(oracledb, config) {
  if (config.oracleThick) {
    const dir = String(config.oracleClientDir || "").trim();
    if (dir && process.platform === "linux") throw new Error("Linux 请在启动软件前将 Oracle Instant Client 加入系统库搜索路径，不要填写客户端目录");
    if (thickClientDir !== undefined && thickClientDir !== dir) {
      throw new Error("Oracle Thick 模式已使用其他客户端目录；更换目录请重启软件");
    }
    if (oracledb.thin) {
      try {
        oracledb.initOracleClient(dir ? { libDir: dir } : {});
      } catch (err) {
        if (/NJS-118/.test(`${err.code} ${err.message}`)) {
          throw new Error("当前进程已使用 Oracle Thin 模式；请保存兼容模式配置，重启软件后先连接此数据源", { cause: err });
        }
        throw new Error(`启用 Oracle Thick 模式失败。Oracle 11.2 请安装与软件架构一致的 Instant Client 19 Basic 包并填写解压目录；Windows 还需对应的 VC++ 运行库。${err.message}`, { cause: err });
      }
      thickClientDir = dir;
    }
  }
}

async function connectClient(config, options) {
  const oracledb = requireDriver("oracle");
  try {
    initializeClient(oracledb, config);
    return { conn: await oracledb.getConnection(options), oracledb };
  } catch (error) {
    const code = compatibilityCode(error);
    const runtime = config.oracleAutoLegacy !== false && code ? legacyRuntime() : null;
    if (!runtime) throw error;
    console.warn(`[oracle] ${code}，自动切换至隔离的 Instant Client 19 兼容进程`);
    try {
      return { conn: await connectLegacy(runtime, options), oracledb };
    } catch (legacyError) {
      throw new Error(`Oracle 自动兼容切换失败（原错误 ${code}）：${legacyError.message}`, { cause: legacyError });
    }
  }
}

/** config: { host, port, serviceName, user, password, oracleThick?, oracleClientDir?, oracleAutoLegacy?, ssh? } */
async function createRaw(config) {
  let host = config.host || "127.0.0.1";
  let port = Number(config.port) || 1521;
  let tunnel = null;
  if (config.ssh && config.ssh.enabled) {
    tunnel = await openTunnel({ ...config.ssh, targetHost: host, targetPort: port });
    host = "127.0.0.1";
    port = tunnel.port;
  }
  const service = config.serviceName || "ORCL";
  try {
    const client = await connectClient(config, {
      user: config.user || "",
      password: config.password || "",
      // Easy Connect Plus 超时参数同时适用于 Thin 和 Instant Client 19+。
      connectString: `${host}:${port}/${service}?connect_timeout=${CONNECT_TIMEOUT_SEC}&transport_connect_timeout=${CONNECT_TIMEOUT_SEC}`,
    });
    return { ...client, tunnel };
  } catch (err) {
    if (tunnel) tunnel.close();
    if (/NJS-138|NJS-116/.test(`${err.code} ${err.message}`)) {
      throw new Error(`${err.message}\n请启用「自动使用已安装的旧版客户端」并安装兼容运行时，或勾选「兼容旧版 Oracle」手动配置 Instant Client（11.2 使用 19 Basic 包）。`, { cause: err });
    }
    throw err;
  }
}

async function closeRaw(raw) {
  if (!raw) return;
  try { await raw.conn.close(); } catch { /* ignore */ }
  if (raw.tunnel) raw.tunnel.close();
}

/** 空闲探活（Oracle 无轻量 ping，用 SELECT 1 FROM DUAL） */
async function ping(raw) {
  await raw.conn.execute("SELECT 1 FROM DUAL");
}

/** 版本探测（保持原管理器的展示逻辑） */
async function probeVersion(raw) {
  const r = await execute(raw, 'SELECT banner AS "v" FROM v$version WHERE ROWNUM = 1');
  const v = r.rows[0] ? String(r.rows[0].v ?? "") : "";
  return v.replace(/^Oracle Database \w+ /, "Oracle ").split(" ").slice(0, 2).join(" ");
}

async function testConnection(config) {
  const started = Date.now();
  const raw = await createRaw(config);
  try {
    const r = await execute(raw, "SELECT banner AS v FROM v$version WHERE ROWNUM = 1").catch(() =>
      execute(raw, "SELECT USER || '@' || SYS_CONTEXT('USERENV','DB_NAME') AS v FROM DUAL")
    );
    return { serverVersion: r.rows[0] ? String(r.rows[0].V || r.rows[0].v || "") : "", latencyMs: Date.now() - started };
  } finally {
    await closeRaw(raw);
  }
}

async function normalizeValue(v) {
  if (v === null || v === undefined) return null;
  if (Buffer.isBuffer(v)) return `0x${v.toString("hex").slice(0, 64)}${v.length > 32 ? "…" : ""} (${v.length}B)`;
  if (typeof v === "bigint") return v.toString();
  if (v instanceof Date) {
    const pad = (n, length = 2) => String(n).padStart(length, "0");
    return `${v.getFullYear()}-${pad(v.getMonth() + 1)}-${pad(v.getDate())} ${pad(v.getHours())}:${pad(v.getMinutes())}:${pad(v.getSeconds())}${v.getMilliseconds() ? `.${pad(v.getMilliseconds(), 3)}` : ""}`;
  }
  if (v && typeof v.getData === "function") return normalizeValue(await v.getData());
  if (typeof v === "object") return JSON.stringify(v); // LOB 句柄等兜底
  return v;
}

/** 统一查询出口：oracledb execute → { columns, rows, affectedRows } */
async function execute(raw, sql, binds = [], executionOptions = {}) {
  // autoCommit：oracledb 默认手动提交，网格编辑期望即改即生效
  const opts = { outFormat: raw.oracledb.OUT_FORMAT_OBJECT, maxRows: executionOptions.maxRows || 10000, autoCommit: !raw.inTx };
  // 所有 NUMBER 都按十进制字符串取回：驱动先转 JS Number 后无法恢复长主键的精度。
  const numberType = raw.oracledb.DB_TYPE_NUMBER || raw.oracledb.NUMBER;
  if (numberType) opts.fetchAsString = [numberType];
  const previousCallTimeout = raw.conn.callTimeout;
  if (executionOptions.timeoutMs) raw.conn.callTimeout = Math.max(1, Number(executionOptions.timeoutMs) || 30000);
  let r;
  try {
    r = await raw.conn.execute(sql, binds, opts);
  } finally {
    if (executionOptions.timeoutMs) raw.conn.callTimeout = previousCallTimeout;
  }
  if (r.metaData && r.metaData.length) {
    const columns = r.metaData.map((m) => ({ name: m.name, type: m.dbTypeName || "" }));
    const rows = await Promise.all((r.rows || []).map(async (row) => {
      const out = {};
      for (const [k, v] of Object.entries(row)) out[k] = await normalizeValue(v);
      return out;
    }));
    return { columns, rows };
  }
  return { columns: [], rows: [], affectedRows: r.rowsAffected != null ? r.rowsAffected : 0 };
}

const run = execute;

async function runReadOnly(raw, sql, options = {}) {
  return execute(raw, sql, [], options);
}

// ---------------------------------------------------------------------------
// 元数据（Oracle 以 schema（用户）组织；系统 schema 沉底）
// ---------------------------------------------------------------------------

async function listDatabases(raw) {
  const cur = await execute(raw, "SELECT SYS_CONTEXT('USERENV','SESSION_USER') AS u FROM DUAL");
  const me = cur.rows[0] ? cur.rows[0].U || cur.rows[0].u : null;
  const r = await execute(
    raw,
    `SELECT username AS name FROM all_users
     WHERE oracle_maintained = 'N' OR username = :me
     ORDER BY CASE WHEN username = :me THEN 0 ELSE 1 END, username ASC`,
    [me, me]
  ).catch(() =>
    execute(raw, `SELECT username AS name FROM all_users ORDER BY username`)
  );
  return { databases: me ? [{ name: me, comment: "当前用户" }] : [], schemas: r.rows.map((s) => s.NAME ?? s.name) };
}

async function listTables(raw, schema) {
  const r = await execute(
    raw,
    `SELECT t.table_name AS "name", 'table' AS "kind", c.comments AS "comment", t.num_rows AS "rows"
     FROM all_tables t
     LEFT JOIN all_tab_comments c ON c.owner = t.owner AND c.table_name = t.table_name
     WHERE t.owner = :s
     UNION ALL
     SELECT v.view_name AS "name", 'view' AS "kind", c.comments AS "comment", NULL AS "rows"
     FROM all_views v
     LEFT JOIN all_tab_comments c ON c.owner = v.owner AND c.table_name = v.view_name
     WHERE v.owner = :s
     ORDER BY 2, 1`,
    [schema, schema]
  );
  return r.rows.map((t) => ({
    name: t.NAME ?? t.name,
    kind: (t.KIND ?? t.kind),
    comment: (t.COMMENT ?? t.comment) || "",
    rows: (t.rows != null ? Number(t.rows) : null),
  }));
}

async function listColumns(raw, schema, table) {
  const r = await execute(
    raw,
    `SELECT col.column_name AS "name",
            col.data_type ||
              CASE WHEN col.data_type IN ('VARCHAR2','CHAR','NVARCHAR2','NCHAR') THEN '(' || col.char_length || ')'
                   WHEN col.data_type = 'NUMBER' AND col.data_precision IS NOT NULL THEN '(' || col.data_precision || NVL2(col.data_scale, ',' || col.data_scale, '') || ')'
                   ELSE '' END AS "type",
            col.nullable AS "nullable",
            CASE WHEN pk.column_name IS NOT NULL THEN 1 ELSE 0 END AS "isPk",
            cm.comments AS "comment"
     FROM all_tab_columns col
     LEFT JOIN all_col_comments cm ON cm.owner = col.owner AND cm.table_name = col.table_name AND cm.column_name = col.column_name
     LEFT JOIN (
       SELECT acc.column_name
       FROM all_constraints ac JOIN all_cons_columns acc
         ON acc.owner = ac.owner AND acc.constraint_name = ac.constraint_name AND acc.table_name = ac.table_name
       WHERE ac.constraint_type = 'P' AND ac.owner = :s AND ac.table_name = :t
     ) pk ON pk.column_name = col.column_name
     WHERE col.owner = :s AND col.table_name = :t
     ORDER BY col.column_id`,
    [schema, table, schema, table]
  );
  return r.rows.map((c) => ({
    name: c.NAME ?? c.name,
    type: c.TYPE ?? c.type,
    nullable: (c.NULLABLE ?? c.nullable) === "Y",
    isPk: Number(c.isPk) === 1,
    defaultValue: null, // DATA_DEFAULT 是 LONG，驱动兼容性差，省略
    comment: (c.comment) || "",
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
  const start = Number(offset ?? 0);
  const size = Number(limit ?? 500);
  if (!Number.isSafeInteger(start) || start < 0 || !Number.isSafeInteger(size) || size < 1 || !Number.isSafeInteger(start + size)) {
    throw new Error("Oracle 分页参数无效");
  }
  const rowNumber = `__PI_PAGE_${randomBytes(6).toString("hex")}`;
  const inner = `SELECT * ${from}${whereSql}${orderSql}`;
  const dataSql = start
    ? `SELECT * FROM (SELECT "PI_PAGE".*, ROWNUM AS "${rowNumber}" FROM (${inner}) "PI_PAGE" WHERE ROWNUM <= ${start + size}) WHERE "${rowNumber}" > ${start}`
    : `SELECT * FROM (${inner}) WHERE ROWNUM <= ${size}`;
  const countSql = `SELECT COUNT(*) AS n ${from}${whereSql}`;
  const data = await execute(raw, dataSql);
  if (start) {
    data.columns = data.columns.filter((c) => c.name !== rowNumber);
    for (const row of data.rows) delete row[rowNumber];
  }
  if (!metadata) return { columns: data.columns, rows: data.rows, total: null, pk: [] };
  const count = await execute(raw, countSql);
  const pk = await pkColumns(raw, schema, table);
  const n = count.rows[0] ? count.rows[0].N ?? count.rows[0].n : 0;
  return { columns: data.columns, rows: data.rows, total: Number(n), pk };
}

function rowMatcher(pk, pkValues, snapshot, startIdx) {
  const usePk = pk.length && pkValues && pk.every((c) => pkValues[c] !== undefined);
  const source = usePk ? pick(pkValues, pk) : snapshot;
  const parts = [];
  const binds = [];
  let i = startIdx;
  for (const [col, val] of Object.entries(source)) {
    if (val === null || val === undefined) parts.push(`${qi(col)} IS NULL`);
    else {
      parts.push(`${qi(col)} = :${i++}`);
      binds.push(val);
    }
  }
  return { clause: parts.join(" AND ") || "1=0", binds, nextIdx: i };
}

function pick(obj, keys) {
  const out = {};
  for (const k of keys) out[k] = obj[k];
  return out;
}

async function updateCell(raw, { schema, table, column, value, isNull, pk, pkValues, snapshot }) {
  const setSql = isNull ? `${qi(column)} = NULL` : `${qi(column)} = :1`;
  const m = rowMatcher(pk, pkValues, snapshot, isNull ? 1 : 2);
  const binds = isNull ? m.binds : [value, ...m.binds];
  const r = await execute(raw, `UPDATE ${qualified(schema, table)} SET ${setSql} WHERE ${m.clause} AND ROWNUM <= 1`, binds);
  return { affectedRows: r.affectedRows };
}

async function insertRow(raw, { schema, table, values }) {
  const cols = Object.keys(values);
  const sql = cols.length
    ? `INSERT INTO ${qualified(schema, table)} (${cols.map(qi).join(", ")}) VALUES (${cols.map((_, i) => `:${i + 1}`).join(", ")})`
    : `INSERT INTO ${qualified(schema, table)} DEFAULT VALUES`;
  const r = await execute(raw, sql, cols.map((c) => (values[c] === undefined ? null : values[c])));
  return { affectedRows: r.affectedRows };
}

async function deleteRow(raw, { schema, table, pk, pkValues, snapshot }) {
  const m = rowMatcher(pk, pkValues, snapshot, 1);
  const r = await execute(raw, `DELETE FROM ${qualified(schema, table)} WHERE ${m.clause} AND ROWNUM <= 1`, m.binds);
  return { affectedRows: r.affectedRows };
}

/** 优先 DBMS_METADATA；无权限时按目录拼建表语句 */
async function ddl(raw, { schema, table }) {
  const r = await execute(raw, `SELECT DBMS_METADATA.GET_DDL('TABLE', :t, :s) AS ddl FROM DUAL`, [table, schema]).catch(() => null);
  if (r && r.rows[0] && r.rows[0].ddl) return { ddl: String(r.rows[0].ddl) };
  const cols = await listColumns(raw, schema, table);
  const lines = cols.map((c) => {
    let line = `  ${qi(c.name)} ${c.type}`;
    if (!c.nullable) line += " NOT NULL";
    return line + (c.comment ? ` -- ${c.comment}` : "");
  });
  const pk = cols.filter((c) => c.isPk).map((c) => qi(c.name));
  if (pk.length) lines.push(`  PRIMARY KEY (${pk.join(", ")})`);
  return { ddl: `CREATE TABLE ${qualified(schema, table)} (\n${lines.join(",\n")}\n);` };
}

async function explain(raw, sql) {
  await execute(raw, `EXPLAIN PLAN FOR ${sql}`);
  return execute(raw, `SELECT plan_table_output AS "Plan" FROM TABLE(DBMS_XPLAN.DISPLAY())`);
}

/** 切换会话当前 schema（连接级 ALTER SESSION；由调用方串行化） */
async function setCurrentSchema(raw, schema) {
  await execute(raw, `ALTER SESSION SET CURRENT_SCHEMA = ${qi(schema)}`);
}

// ---------------------------------------------------------------------------
// 事务（批量提交原子化）与外键（关联行跳转）
// ---------------------------------------------------------------------------

async function txBegin(raw) { raw.inTx = true; }
async function txCommit(raw) {
  try { await raw.conn.commit(); } finally { raw.inTx = false; }
}
async function txRollback(raw) {
  try { await raw.conn.rollback(); } finally { raw.inTx = false; }
}

/** node-oracledb 的 Connection.break 会向服务器发 OCIBreak 中止当前语句 */
async function cancel(raw) {
  try {
    return !!(await raw.conn.break());
  } catch {
    return false;
  }
}

async function foreignKeys(raw, { schema, table }) {
  const out = await execute(
    raw,
    `SELECT c.constraint_name AS "constraintName", cc.column_name AS "column",
            rc.owner AS "refGroup", rc.table_name AS "refTable", rcc.column_name AS "refColumn"
     FROM all_constraints c
     JOIN all_cons_columns cc ON cc.owner = c.owner AND cc.constraint_name = c.constraint_name
     JOIN all_constraints rc ON rc.owner = c.r_owner AND rc.constraint_name = c.r_constraint_name
     JOIN all_cons_columns rcc ON rcc.owner = rc.owner AND rcc.constraint_name = rc.constraint_name
     WHERE c.constraint_type = 'R' AND c.owner = :1 AND c.table_name = :2
     ORDER BY c.constraint_name`,
    [schema, table]
  );
  const inbound = await execute(
    raw,
    `SELECT c.constraint_name AS "constraintName", c.owner AS "group", c.table_name AS "table",
            cc.column_name AS "column", rcc.column_name AS "refColumn"
     FROM all_constraints c
     JOIN all_cons_columns cc ON cc.owner = c.owner AND cc.constraint_name = c.constraint_name
     JOIN all_constraints rc ON rc.owner = c.r_owner AND rc.constraint_name = c.r_constraint_name
     JOIN all_cons_columns rcc ON rcc.owner = rc.owner AND rcc.constraint_name = rc.constraint_name
     WHERE c.constraint_type = 'R' AND rc.owner = :1 AND rc.table_name = :2
     ORDER BY c.table_name, c.constraint_name`,
    [schema, table]
  );
  return {
    out: out.rows.map((r) => ({ column: r.column, refGroup: r.refGroup, refTable: r.refTable, refColumn: r.refColumn, constraint: r.constraintName })),
    in: inbound.rows.map((r) => ({ table: r.table, group: r.group, column: r.column, refColumn: r.refColumn, constraint: r.constraintName })),
  };
}

module.exports = {
  createRaw, closeRaw, ping, probeVersion, testConnection, run, runReadOnly, setCurrentSchema, cancel,
  listDatabases, listTables, listColumns, pkColumns, foreignKeys,
  openTable, updateCell, insertRow, deleteRow, ddl, explain,
  txBegin, txCommit, txRollback,
};
