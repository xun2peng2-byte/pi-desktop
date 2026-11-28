// 表结构补充元数据：索引（资源树、表设计器共用）
// 各适配器只暴露统一的 run(raw, sql, params) → { rows }，这里按方言写查询，返回
// [{ name, columns: [], unique, primary, constraint }]；constraint = 由约束自动建的索引（不能直接 DROP INDEX）。
"use strict";

function quoteSqlite(name) {
  return '"' + String(name).replace(/"/g, '""') + '"';
}

/** 把「每列一行」的结果按索引名归并（保持列顺序） */
function groupIndexRows(rows, pick) {
  const map = new Map();
  for (const row of rows) {
    const it = pick(row);
    if (!it || !it.name) continue;
    let entry = map.get(it.name);
    if (!entry) {
      entry = { name: it.name, columns: [], unique: !!it.unique, primary: !!it.primary, constraint: !!it.constraint };
      map.set(it.name, entry);
    }
    if (it.column != null && it.column !== "") entry.columns.push(String(it.column));
  }
  return [...map.values()];
}

async function sqliteIndexes(adapter, raw, table) {
  const list = await adapter.run(raw, `PRAGMA index_list(${quoteSqlite(table)})`);
  const out = [];
  for (const idx of list.rows) {
    const info = await adapter.run(raw, `PRAGMA index_info(${quoteSqlite(idx.name)})`);
    out.push({
      name: idx.name,
      columns: info.rows.sort((a, b) => Number(a.seqno) - Number(b.seqno)).map((r) => r.name).filter((n) => n != null),
      unique: !!Number(idx.unique),
      primary: idx.origin === "pk",
      // 'u' = UNIQUE 约束、'pk' = 主键：自动索引不能 DROP INDEX
      constraint: idx.origin === "u" || idx.origin === "pk",
    });
  }
  return out;
}

async function mysqlIndexes(adapter, raw, db, table) {
  const r = await adapter.run(
    raw,
    `SELECT INDEX_NAME AS name, NON_UNIQUE AS nonUnique, COLUMN_NAME AS col, SEQ_IN_INDEX AS seq
     FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?
     ORDER BY INDEX_NAME, SEQ_IN_INDEX`,
    [db, table]
  );
  return groupIndexRows(r.rows, (row) => ({
    name: row.name, column: row.col, unique: Number(row.nonUnique) === 0,
    primary: row.name === "PRIMARY", constraint: row.name === "PRIMARY",
  }));
}

async function postgresIndexes(adapter, raw, schema, table) {
  // indnkeyatts 在 PG 11 才有（INCLUDE 列不算键列）；旧版本退回 indnatts
  const query = (keyAtts) => adapter.run(
    raw,
    `SELECT i.relname AS name, ix.indisunique AS "unique", ix.indisprimary AS "primary",
            (con.oid IS NOT NULL) AS "constraint", k.n AS pos,
            pg_get_indexdef(ix.indexrelid, k.n, true) AS col
     FROM pg_index ix
     JOIN pg_class t ON t.oid = ix.indrelid
     JOIN pg_class i ON i.oid = ix.indexrelid
     JOIN pg_namespace n ON n.oid = t.relnamespace
     LEFT JOIN pg_constraint con ON con.conindid = ix.indexrelid AND con.contype IN ('p', 'u', 'x')
     CROSS JOIN LATERAL generate_series(1, ix.${keyAtts}) AS k(n)
     WHERE n.nspname = $1 AND t.relname = $2
     ORDER BY i.relname, k.n`,
    [schema || "public", table]
  );
  const r = await query("indnkeyatts").catch((error) => {
    if (/indnkeyatts/.test(String(error && error.message))) return query("indnatts");
    throw error;
  });
  return groupIndexRows(r.rows, (row) => ({
    name: row.name, column: row.col, unique: row.unique === true || row.unique === "t",
    primary: row.primary === true || row.primary === "t",
    constraint: row.constraint === true || row.constraint === "t",
  }));
}

async function mssqlIndexes(adapter, raw, schema, table) {
  const qualified = `[${String(schema || "dbo").replace(/]/g, "]]")}].[${String(table).replace(/]/g, "]]")}]`;
  const r = await adapter.run(
    raw,
    `SELECT i.name AS name, i.is_unique AS isUnique, i.is_primary_key AS isPrimary,
            i.is_unique_constraint AS isConstraint, c.name AS col, ic.key_ordinal AS pos
     FROM sys.indexes i
     JOIN sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id
     JOIN sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id
     WHERE i.object_id = OBJECT_ID(@p1) AND i.name IS NOT NULL AND ic.is_included_column = 0
     ORDER BY i.name, ic.key_ordinal`,
    [qualified]
  );
  return groupIndexRows(r.rows, (row) => ({
    name: row.name, column: row.col, unique: !!row.isUnique, primary: !!row.isPrimary,
    constraint: !!row.isPrimary || !!row.isConstraint,
  }));
}

async function oracleIndexes(adapter, raw, schema, table) {
  const r = await adapter.run(
    raw,
    `SELECT i.index_name AS "name", i.uniqueness AS "uniq", ic.column_name AS "col", ic.column_position AS "pos",
            (SELECT MAX(c.constraint_type) FROM all_constraints c
              WHERE c.owner = i.table_owner AND c.table_name = i.table_name AND c.index_name = i.index_name
                AND c.constraint_type IN ('P', 'U')) AS "ctype"
     FROM all_indexes i
     JOIN all_ind_columns ic ON ic.index_owner = i.owner AND ic.index_name = i.index_name
     WHERE i.table_owner = :1 AND i.table_name = :2
     ORDER BY i.index_name, ic.column_position`,
    [schema, table]
  );
  return groupIndexRows(r.rows, (row) => ({
    name: row.name, column: row.col, unique: row.uniq === "UNIQUE",
    primary: row.ctype === "P", constraint: row.ctype === "P" || row.ctype === "U",
  }));
}

/** type 为数据源类型；读不到时返回空数组（ClickHouse 等没有传统索引） */
async function listIndexes(type, adapter, raw, { db, schema, table }) {
  if (!table) return [];
  if (type === "sqlite") return sqliteIndexes(adapter, raw, table);
  if (type === "mysql") return mysqlIndexes(adapter, raw, db, table);
  if (type === "postgres" || type === "pglite") return postgresIndexes(adapter, raw, schema, table);
  if (type === "mssql") return mssqlIndexes(adapter, raw, schema, table);
  if (type === "oracle") return oracleIndexes(adapter, raw, schema, table);
  return [];
}

module.exports = { listIndexes, groupIndexRows };
