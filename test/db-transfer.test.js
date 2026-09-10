"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { detectDelimiter, mapRows, parseDelimited, toCsv, toInsertSql, sqlLiteral } = require("../src/main/db/transfer");

test("分隔符按首行自动推断（TSV / CSV）", () => {
  assert.equal(detectDelimiter("id\tname\tnote\n1\ta\tb"), "\t");
  assert.equal(detectDelimiter("id,name,note\n1,a,b"), ",");
  assert.equal(detectDelimiter("single"), ",");
});

test("CSV 解析处理引号、转义引号与字段内换行", () => {
  const rows = parseDelimited('id,name\n1,"a,b"\n2,"say ""hi""\nline2"');
  assert.equal(rows.length, 3);
  assert.deepEqual(rows[1], ["1", "a,b"]);
  assert.deepEqual(rows[2], ["2", 'say "hi"\nline2']);
});

test("表头匹配列名时按名字映射，空值写 NULL", () => {
  const parsed = parseDelimited("NAME,note\nAlice,\nBob,hi");
  const { rows, headerUsed, mapped } = mapRows(["id", "name", "note"], parsed);
  assert.equal(headerUsed, true);
  assert.deepEqual(mapped, ["name", "note"]);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].name, "Alice");
  assert.equal(rows[0].note, null);
  assert.equal(rows[1].note, "hi");
});

test("没有表头时按列顺序映射", () => {
  const { rows, headerUsed } = mapRows(["id", "name"], parseDelimited("7,Ann\n8,Ben"));
  assert.equal(headerUsed, false);
  assert.deepEqual(rows, [{ id: "7", name: "Ann" }, { id: "8", name: "Ben" }]);
});

test("CSV 导出对逗号、引号与换行加引号", () => {
  const out = toCsv(["a", "b"], [{ a: 'x,"y"', b: "line\nbreak" }]);
  assert.equal(out, 'a,b\n"x,""y""","line\nbreak"');
});

test("INSERT 生成按方言转义（MySQL 反斜杠、标识符引号）", () => {
  assert.equal(sqlLiteral("mysql", "a\\b'c"), "'a\\\\b''c'");
  assert.equal(sqlLiteral("postgres", "a\\b'c"), "'a\\b''c'");
  assert.equal(sqlLiteral("mysql", null), "NULL");
  const sql = toInsertSql("mysql", "`db`.`t`", ["id", "name"], [{ id: 1, name: "A" }]);
  assert.equal(sql, "INSERT INTO `db`.`t` (`id`, `name`) VALUES (1, 'A');");
  const pg = toInsertSql("postgres", '"public"."t"', ["id"], [{ id: null }]);
  assert.equal(pg, 'INSERT INTO "public"."t" ("id") VALUES (NULL);');
});
