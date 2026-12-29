"use strict";

// Return definitions as text only. These are never included in the table
// synchronization plan, which has different transactional and drop semantics.
async function schemaObjects({ adapter, raw, type }, { db, schema, object } = {}) {
  const run = async (sql, params = []) => {
    const exec = type === "mssql" ? adapter.runInDatabase : adapter.run;
    return (await exec(raw, sql, params, { maxRows: 2001, timeoutMs: 30000 })).rows;
  };
  // Avoid hundreds of SHOW CREATE / GET_DDL requests on a large schema.
  // Read individual definitions on demand where the catalog is incomplete.
  const readOne = async ({ kind, name }) => {
    if (typeof name !== "string" || !name || name.length > 1024 || name.includes("\0")) throw new Error("对象名称无效");
    if (type === "mysql" && ["procedure", "function"].includes(kind)) {
      const quote = name => "\`" + String(name).replace(/\`/g, "\`\`") + "\`";
      const rows = await run("SHOW CREATE " + kind.toUpperCase() + " " + quote(db) + "." + quote(name));
      return rows[0]?.["Create Procedure"] || rows[0]?.["Create Function"] || null;
    }
    if (type === "oracle" && ["view", "trigger", "procedure", "function"].includes(kind)) {
      const rows = await run('SELECT DBMS_METADATA.GET_DDL(:kind,:name,:owner) AS "ddl" FROM DUAL',
        [kind.toUpperCase(), name, schema]);
      return rows[0]?.ddl || null;
    }
    if (type === "clickhouse" && kind === "view") return (await adapter.ddl(raw, { db, table: name })).ddl;
    throw new Error("无效的对象类型");
  };
  if (object) {
    const ddl = await readOne(object);
    if (ddl && Buffer.byteLength(ddl) > 8 * 1024 * 1024) throw new Error("定义超过 8 MiB，请在控制台查看");
    return { objects: [{ kind: object.kind, name: object.name, ddl }], truncated: false };
  }
  let rows;
  if (type === "sqlite") {
    rows = await run("SELECT type AS kind, name, sql AS ddl FROM sqlite_master WHERE type IN ('trigger','view') AND name NOT LIKE 'sqlite_%' ORDER BY name");
  } else if (type === "postgres" || type === "pglite") {
    rows = await run(`SELECT CASE WHEN c.relkind = 'm' THEN 'materialized view' ELSE 'view' END AS kind,
        c.relname::text AS name, pg_get_viewdef(c.oid, true) AS ddl
      FROM pg_class c JOIN pg_namespace ns ON ns.oid=c.relnamespace
      WHERE ns.nspname=$1 AND c.relkind IN ('v','m')
      UNION ALL
      SELECT 'trigger', c.relname || '.' || t.tgname, pg_get_triggerdef(t.oid,true)
      FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace ns ON ns.oid=c.relnamespace
      WHERE ns.nspname=$1 AND NOT t.tgisinternal
      UNION ALL
      SELECT CASE WHEN p.prokind='p' THEN 'procedure' ELSE 'function' END,
        p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')', pg_get_functiondef(p.oid)
      FROM pg_proc p JOIN pg_namespace ns ON ns.oid=p.pronamespace
      WHERE ns.nspname=$1 AND p.prokind IN ('p','f') LIMIT 2001`, [schema || "public"]);
  } else if (type === "mysql") {
    rows = await run(`SELECT 'view' AS kind, TABLE_NAME AS name, VIEW_DEFINITION AS ddl FROM information_schema.VIEWS WHERE TABLE_SCHEMA=?
      UNION ALL SELECT 'trigger', TRIGGER_NAME, CONCAT(ACTION_TIMING,' ',EVENT_MANIPULATION,' ON ',EVENT_OBJECT_TABLE,' ',ACTION_STATEMENT)
        FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA=?
      UNION ALL SELECT LOWER(ROUTINE_TYPE), ROUTINE_NAME, NULL FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA=? LIMIT 2001`,
      [db, db, db]);
    for (const item of rows) {
      if (item.kind === "procedure" || item.kind === "function") item.deferred = true;
    }
  } else if (type === "mssql") {
    rows = await run(`SELECT TOP (2001) CASE WHEN o.type='V' THEN 'view' WHEN o.type='TR' THEN 'trigger'
        WHEN o.type='P' THEN 'procedure' ELSE 'function' END AS kind, o.name, m.definition AS ddl
      FROM sys.objects o LEFT JOIN sys.sql_modules m ON o.object_id=m.object_id
      WHERE o.schema_id=SCHEMA_ID(@p1) AND o.type IN ('V','TR','P','FN','TF','IF') AND o.is_ms_shipped=0`, [schema || "dbo"]);
  } else if (type === "oracle") {
    const objects = await run(`SELECT LOWER(object_type) AS "kind", object_name AS "name"
      FROM all_objects WHERE owner=:s AND object_type IN ('VIEW','TRIGGER','PROCEDURE','FUNCTION') AND ROWNUM <= 2001`, [schema]);
    rows = objects.map(item => ({ ...item, deferred: true }));
  } else if (type === "clickhouse") {
    const tables = await adapter.listTables(raw, db);
    rows = tables.filter(t => t.kind === "view").slice(0, 2001).map(t => ({ kind: "view", name: t.name, deferred: true }));
  } else throw new Error("此数据源暂未提供对象定义");
  let bytes = 0;
  const eager = rows.filter(item => item.deferred).length <= 8;
  const objects = [];
  for (const row of rows) {
    if (row.deferred && eager) {
      row.ddl = await readOne(row).catch(() => null);
      row.deferred = false;
    }
    const ddl = row.deferred || row.ddl == null ? null : String(row.ddl);
    if (objects.length >= 2000 || (bytes += Buffer.byteLength(ddl || "")) > 8 * 1024 * 1024) break;
    objects.push({ kind: row.kind, name: row.name, ddl, ...(row.deferred && { deferred: true }) });
  }
  return { objects, truncated: objects.length < rows.length };
}

module.exports = { schemaObjects };
