"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const source = fs.readFileSync(path.join(__dirname, "..", "src", "renderer", "db-sql.js"), "utf8");
const sandbox = {};
sandbox.window = sandbox;
vm.runInNewContext(source, sandbox, { filename: "db-sql.js" });
const DbSql = sandbox.DbSql;

test("T-SQL 批处理保留变量、临时表和分号，只按 GO 拆分", () => {
  const sql = "DECLARE @n int = 1; SELECT @n;\nGO -- next\nSELECT * FROM #temp; SELECT N'a\\';\nGO\nSELECT [semi;name]]x];";
  const parts = DbSql.splitStatements(sql, "mssql");
  assert.equal(parts.length, 3);
  assert.equal(parts[0].text, "DECLARE @n int = 1; SELECT @n;");
  assert.match(parts[1].text, /#temp/);
  assert.equal(DbSql.statementAt(sql, sql.length, "mssql").text, "SELECT [semi;name]]x];");
  const nested = "SELECT 1; /* outer /* inner */\nGO\n*/ SELECT 2;";
  assert.equal(DbSql.splitStatements(nested, "mssql").length, 1);
  assert.equal(DbSql.dangerousStatement("SELECT 1; DELETE FROM t", "mssql"), "T-SQL 写入 / 执行批处理");
  assert.equal(DbSql.dangerousStatement("SELECT 'DELETE' AS [UPDATE]", "mssql"), "");
  assert.equal(DbSql.keywordsFor("mssql").has("TOP"), true);
  assert.match(DbSql.format("select [order]]name], #temp from [dbo].[items] where note = 'a\\'", "mssql"), /\[order\]\]name\]/);
  assert.match(DbSql.highlight("SELECT #temp, [order]", "mssql"), /sql-id/);
  assert.match(DbSql.format("select N'中文', 0x01ff", "mssql"), /N'中文', 0x01ff/);
  assert.equal(DbSql.splitStatements("SELECT 1 /* comment ' /* nested */\nGO\n*/; SELECT 2", "mssql").length, 1);
});

test("别名补全解析回真实表名", () => {
  const sql = "SELECT u. FROM users u";
  const ctx = DbSql.completionContext(sql, sql.indexOf(".") + 1);
  assert.equal(ctx.mode, "column");
  assert.equal(ctx.table, "users");
});

test("别名后继续输入时保留前缀并解析表", () => {
  const sql = "SELECT * FROM users u WHERE u.na";
  const ctx = DbSql.completionContext(sql, sql.length);
  assert.equal(ctx.mode, "column");
  assert.equal(ctx.table, "users");
  assert.equal(ctx.prefix, "na");
});

test("JOIN 中的别名同样可解析（大小写不敏感）", () => {
  const sql = "SELECT O. FROM orders o JOIN users U ON U.id = O.uid";
  const ctx = DbSql.completionContext(sql, sql.indexOf(".") + 1);
  assert.equal(ctx.table, "orders");
  const second = sql.lastIndexOf("O.") + 2;
  assert.equal(DbSql.completionContext(sql, second).table, "orders");
});

test("db.table. 前缀按表模式处理，未知前缀回退到通用补全", () => {
  const sql = "SELECT shop. FROM shop.items";
  const ctx = DbSql.completionContext(sql, sql.indexOf(".") + 1);
  assert.equal(ctx.mode, "table");
  const unknown = "SELECT nope. FROM users";
  assert.equal(DbSql.completionContext(unknown, unknown.indexOf(".") + 1).mode, "any");
});

test("PostgreSQL dollar-quoted 字符串不会被拆成多条语句", () => {
  const parts = DbSql.splitStatements("SELECT $$a;b$$;\nSELECT 1;");
  assert.equal(parts.length, 2);
  assert.match(parts[0].text, /\$\$a;b\$\$/);
  const tagged = DbSql.splitStatements("SELECT $tag$x;y$tag$;");
  assert.equal(tagged.length, 1);
});

test("Oracle 匿名块、嵌套 BEGIN 与存储过程不会被内部分号切碎", () => {
  const parts = DbSql.splitStatements("BEGIN\n  IF 1=1 THEN\n    BEGIN NULL; END;\n  END IF;\nEND;\n/\nSELECT 1 FROM DUAL;", "oracle");
  assert.equal(parts.length, 2);
  assert.match(parts[0].text, /^BEGIN[\s\S]*END;$/);
  assert.equal(parts[1].text, "SELECT 1 FROM DUAL");
  const procedure = DbSql.splitStatements("CREATE OR REPLACE PROCEDURE P AS BEGIN NULL; END;\n/", "oracle");
  assert.equal(procedure.length, 1);
  assert.match(procedure[0].text, /NULL; END;$/);
  const expression = DbSql.splitStatements("BEGIN x := CASE WHEN 1=1 THEN 1 ELSE 0 END; NULL; END; SELECT 2 FROM DUAL;", "oracle");
  assert.equal(expression.length, 2);
  assert.match(expression[0].text, /NULL; END;$/);
});

test("危险 SQL 提醒不把子查询的 WHERE 或字符串注释误当主语句 WHERE", () => {
  assert.equal(DbSql.dangerousStatement("UPDATE users SET name='WHERE'"), "UPDATE（无 WHERE）");
  assert.equal(DbSql.dangerousStatement("DELETE FROM users -- WHERE x=1"), "DELETE（无 WHERE）");
  assert.equal(DbSql.dangerousStatement("UPDATE users SET flag=(SELECT 1 WHERE 1=1)"), "UPDATE（无 WHERE）");
  assert.equal(DbSql.dangerousStatement("DELETE FROM users WHERE id=1"), "");
  assert.equal(DbSql.dangerousStatement("DROP TABLE users"), "DROP");
  assert.equal(DbSql.dangerousStatement("TRUNCATE TABLE users"), "TRUNCATE");
});

test("高亮不吞掉 dollar-quoted 内容", () => {
  const html = DbSql.highlight("SELECT $$a;b$$", "postgres");
  assert.match(html, /\$\$a;b\$\$/);
});

test("格式化保留注释并仍分隔子句", () => {
  const out = DbSql.format("SELECT 1 -- 保留我\nFROM t WHERE id = 1", "postgres");
  assert.match(out, /-- 保留我/);
  assert.match(out, /\nFROM /);
  assert.match(out, /\nWHERE /);
  const onlyComment = DbSql.format("-- 只有注释", "mysql");
  assert.equal(onlyComment, "-- 只有注释");
  const block = DbSql.format("SELECT /* 块注释 */ 1", "mysql");
  assert.match(block, /\/\* 块注释 \*\//);
});
