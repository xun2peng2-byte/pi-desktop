"use strict";

const connection = require("./mssql-connection");
const run = connection.runInDatabase;
const { quoteIdent } = require("./transfer");
const { validateReadOnlySql } = require("./agent-tools");
const qi = (name) => quoteIdent("mssql", name);
const qualified = (schema, table) => `${qi(schema || "dbo")}.${qi(table)}`;

async function probeVersion(raw) {
  const result = await run(raw, "SELECT CAST(SERVERPROPERTY('ProductVersion') AS nvarchar(128)) AS v");
  return result.rows[0].v;
}

async function testConnection(config) {
  const started = Date.now();
  const raw = await connection.createRaw(config);
  try { return { serverVersion: await probeVersion(raw), latencyMs: Date.now() - started }; }
  finally { await connection.closeRaw(raw); }
}

async function listDatabases(raw) {
  const result = await run(raw, `SELECT name FROM sys.schemas
    WHERE name NOT IN ('sys', 'INFORMATION_SCHEMA') AND schema_id < 16384 ORDER BY name`);
  return { schemas: result.rows.map((row) => row.name) };
}

async function listTables(raw, schema) {
  const result = await run(raw, `SELECT o.name, CASE o.type WHEN 'U' THEN 'table' ELSE 'view' END AS kind,
    COALESCE(CAST(ep.value AS nvarchar(4000)), '') AS comment,
    (SELECT SUM(p.rows) FROM sys.partitions p WHERE p.object_id = o.object_id AND p.index_id IN (0,1)) AS rows
    FROM sys.objects o JOIN sys.schemas s ON s.schema_id = o.schema_id
    LEFT JOIN sys.extended_properties ep ON ep.class = 1 AND ep.major_id = o.object_id
      AND ep.minor_id = 0 AND ep.name = 'MS_Description'
    WHERE s.name = @p1 AND o.type IN ('U','V') AND o.is_ms_shipped = 0 ORDER BY kind, o.name`, [schema || "dbo"]);
  return result.rows.map((row) => ({ ...row, rows: row.rows == null ? null : Number(row.rows) }));
}

const COLUMN_SQL = `SELECT c.name, t.name AS typeName, c.max_length AS maxLength, c.precision, c.scale,
  c.is_nullable AS nullable, c.is_identity AS identityColumn, c.is_computed AS computed,
  ic.seed_value AS seed, ic.increment_value AS increment, cc.definition AS expression,
  COLUMNPROPERTY(c.object_id, c.name, 'GeneratedAlwaysType') AS generatedAlways,
  COALESCE(CAST(ep.value AS nvarchar(4000)), '') AS comment, d.definition AS defaultValue,
  EXISTS_PK.isPk
  FROM sys.columns c JOIN sys.objects o ON o.object_id = c.object_id
  JOIN sys.schemas s ON s.schema_id = o.schema_id JOIN sys.types t ON t.user_type_id = c.user_type_id
  LEFT JOIN sys.default_constraints d ON d.object_id = c.default_object_id
  LEFT JOIN sys.identity_columns ic ON ic.object_id = c.object_id AND ic.column_id = c.column_id
  LEFT JOIN sys.computed_columns cc ON cc.object_id = c.object_id AND cc.column_id = c.column_id
  LEFT JOIN sys.extended_properties ep ON ep.class = 1 AND ep.major_id = c.object_id
    AND ep.minor_id = c.column_id AND ep.name = 'MS_Description'
  CROSS APPLY (SELECT CAST(CASE WHEN EXISTS (SELECT 1 FROM sys.index_columns k
    JOIN sys.indexes i ON i.object_id = k.object_id AND i.index_id = k.index_id
    WHERE k.object_id = c.object_id AND k.column_id = c.column_id AND i.is_primary_key = 1)
    THEN 1 ELSE 0 END AS bit) AS isPk) EXISTS_PK
  WHERE s.name = @p1 AND o.name = @p2 ORDER BY c.column_id`;

function columnType(column) {
  const name = column.typeName;
  if (/^(?:n?varchar|n?char|varbinary|binary)$/.test(name)) {
    const length = Number(column.maxLength);
    return `${name}(${length === -1 ? "max" : name.startsWith("n") ? length / 2 : length})`;
  }
  if (/^(?:decimal|numeric)$/.test(name)) return `${name}(${column.precision},${column.scale})`;
  if (/^(?:datetime2|datetimeoffset|time)$/.test(name)) return `${name}(${column.scale})`;
  return qi(name);
}

async function listColumns(raw, schema, table) {
  const result = await run(raw, COLUMN_SQL, [schema || "dbo", table]);
  return result.rows.map((column) => ({
    name: column.name, type: columnType(column), nullable: !!column.nullable, isPk: !!column.isPk,
    defaultValue: column.defaultValue, comment: column.comment,
    extra: column.identityColumn ? "identity" : "",
    generated: !!column.computed || !!column.generatedAlways || /^(?:timestamp|rowversion)$/.test(column.typeName),
    expression: column.expression, identity: column.identityColumn ? { seed: column.seed, increment: column.increment } : null,
  }));
}

async function pkColumns(raw, schema, table) {
  return (await listColumns(raw, schema, table)).filter((column) => column.isPk).map((column) => column.name);
}

async function openTable(raw, { schema, table, where, orderBy, offset, limit, metadata = true, readOnly }) {
  const from = `FROM ${qualified(schema, table)}${where?.trim() ? ` WHERE ${where.trim()}` : ""}`;
  const pk = metadata ? await pkColumns(raw, schema, table) : [];
  const order = orderBy?.length ? orderBy.map((item) => `${qi(item.column)} ${item.dir === "desc" ? "DESC" : "ASC"}`)
    : pk.map(qi);
  // ponytail: 无主键的表使用任意顺序分页；需要稳定顺序时在网格选择排序列。
  const sql = `SELECT * ${from} ORDER BY ${order.join(", ") || "(SELECT NULL)"} OFFSET @p1 ROWS FETCH NEXT @p2 ROWS ONLY`;
  const params = [Number(offset), Number(limit)];
  const query = (text, values) => run(raw, readOnly ? validateReadOnlySql(text, "mssql") : text, values);
  const data = await query(sql, params);
  if (!metadata) return { ...data, total: null, pk };
  const count = await query(`SELECT COUNT_BIG(*) AS n ${from}`);
  return { ...data, total: Number(count.rows[0].n), pk };
}

function rowMatcher({ pk, pkValues, snapshot }, params) {
  const usePk = pk?.length && pkValues && pk.every((column) => pkValues[column] !== undefined);
  const values = usePk ? Object.fromEntries(pk.map((column) => [column, pkValues[column]])) : snapshot;
  if (!values || !Object.keys(values).length) throw new Error("缺少目标行主键或快照");
  const parameters = [...params];
  const clause = Object.entries(values).map(([column, value]) => {
    if (value == null) return `${qi(column)} IS NULL`;
    parameters.push(value);
    return `${qi(column)} = @p${parameters.length}`;
  }).join(" AND ");
  return { clause, params: parameters };
}

async function updateCell(raw, request) {
  const { schema, table, column, value, isNull } = request;
  const match = rowMatcher(request, isNull ? [] : [value]);
  return run(raw, `UPDATE TOP (1) ${qualified(schema, table)} SET ${qi(column)} = ${isNull ? "NULL" : "@p1"} WHERE ${match.clause}`, match.params);
}

async function insertRow(raw, { schema, table, values }) {
  const columns = Object.keys(values);
  const sql = columns.length ? `(${columns.map(qi).join(", ")}) VALUES (${columns.map((_, index) => `@p${index + 1}`).join(", ")})` : "DEFAULT VALUES";
  return run(raw, `INSERT INTO ${qualified(schema, table)} ${sql}`, columns.map((column) => values[column]));
}

async function deleteRow(raw, request) {
  const match = rowMatcher(request, []);
  return run(raw, `DELETE TOP (1) FROM ${qualified(request.schema, request.table)} WHERE ${match.clause}`, match.params);
}

const FK_SQL = `SELECT fk.name AS constraintName, s.name AS [group], t.name AS [table], c.name AS [column],
  rs.name AS refGroup, rt.name AS refTable, rc.name AS refColumn
  FROM sys.foreign_keys fk JOIN sys.foreign_key_columns f ON f.constraint_object_id = fk.object_id
  JOIN sys.tables t ON t.object_id = f.parent_object_id JOIN sys.schemas s ON s.schema_id = t.schema_id
  JOIN sys.columns c ON c.object_id = t.object_id AND c.column_id = f.parent_column_id
  JOIN sys.tables rt ON rt.object_id = f.referenced_object_id JOIN sys.schemas rs ON rs.schema_id = rt.schema_id
  JOIN sys.columns rc ON rc.object_id = rt.object_id AND rc.column_id = f.referenced_column_id`;

async function foreignKeys(raw, { schema, table }) {
  const params = [schema || "dbo", table];
  const out = await run(raw, `${FK_SQL} WHERE s.name = @p1 AND t.name = @p2 ORDER BY fk.name, f.constraint_column_id`, params);
  const inbound = await run(raw, `${FK_SQL} WHERE rs.name = @p1 AND rt.name = @p2 ORDER BY fk.name, f.constraint_column_id`, params);
  const map = (row) => ({ ...row, constraint: row.constraintName });
  return { out: out.rows.map(map), in: inbound.rows.map(map) };
}

async function ddl(raw, { schema, table }) {
  const definition = await run(raw, "SELECT OBJECT_DEFINITION(OBJECT_ID(@p1)) AS ddl, OBJECTPROPERTY(OBJECT_ID(@p1), 'IsView') AS isView", [qualified(schema, table)]);
  if (definition.rows[0]?.ddl) return { ddl: definition.rows[0].ddl };
  if (definition.rows[0]?.isView) throw new Error("视图定义不可读，请检查 VIEW DEFINITION 权限或视图是否加密");
  const columns = await listColumns(raw, schema, table);
  if (!columns.length) throw new Error("对象不存在或无权读取定义");
  const lines = columns.map((column) => {
    if (column.expression) return `  ${qi(column.name)} AS ${column.expression}`;
    const identity = column.identity ? ` IDENTITY(${column.identity.seed},${column.identity.increment})` : "";
    const defaultSql = column.defaultValue ? ` DEFAULT ${column.defaultValue}` : "";
    return `  ${qi(column.name)} ${column.type}${identity}${column.nullable ? " NULL" : " NOT NULL"}${defaultSql}`;
  });
  const pk = columns.filter((column) => column.isPk).map((column) => qi(column.name));
  if (pk.length) lines.push(`  PRIMARY KEY (${pk.join(", ")})`);
  return { ddl: `-- 列与主键定义；不含索引、外键、CHECK 或时态表选项。\nCREATE TABLE ${qualified(schema, table)} (\n${lines.join(",\n")}\n);` };
}

module.exports = {
  ...connection, probeVersion, testConnection, listDatabases, listTables, listColumns, pkColumns,
  openTable, updateCell, insertRow, deleteRow, foreignKeys, ddl,
  ping: (raw) => run(raw, "SELECT 1"),
  setDatabase: (raw, db) => connection.run(raw, `USE ${qi(db)}`),
};
