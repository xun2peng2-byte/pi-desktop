"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const { detectDelimiter, createRowMapper, parseDelimited, parseDelimitedStream, toCsv, toInsertSql, sqlLiteral } = require("../src/main/db/transfer");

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

test("分块 CSV 解析跨越引号、换行和 UTF-8 文本时与原解析器一致", async () => {
  for (const input of [
    '\uFEFFid,note\r\n1,"a,""b""\n中文"\r\n2,ok\r\n',
    'id\tname\n1\t"a\nb"\n2\tend',
    'id;name\n1;"say ""hi"""\n\n2;end',
    'id,name\n1,a\n',
  ]) {
    for (const size of [1, 2, 3, 7]) {
      const chunks = Array.from({ length: Math.ceil(input.length / size) }, (_, i) => input.slice(i * size, (i + 1) * size));
      const actual = [];
      for await (const row of parseDelimitedStream(chunks)) actual.push(row);
      assert.deepEqual(actual, parseDelimited(input), `chunk size ${size}`);
    }
  }
});

test("表头匹配列名时按名字映射，空值写 NULL", () => {
  const parsed = parseDelimited("NAME,note\nAlice,\nBob,hi");
  const mapper = createRowMapper(["id", "name", "note"], parsed[0]);
  const { headerUsed, mapped } = mapper;
  const rows = parsed.slice(1).map(mapper.map);
  assert.equal(headerUsed, true);
  assert.deepEqual(mapped, ["name", "note"]);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].name, "Alice");
  assert.equal(rows[0].note, null);
  assert.equal(rows[1].note, "hi");
});

test("没有表头时按列顺序映射", () => {
  const parsed = parseDelimited("7,Ann\n8,Ben");
  const mapper = createRowMapper(["id", "name"], parsed[0]);
  const { headerUsed } = mapper;
  const rows = parsed.map(mapper.map);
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
  assert.equal(toInsertSql("mssql", "[dbo].[items]", ["na]me"], [{ "na]me": "中文'" }]), "INSERT INTO [dbo].[items] ([na]]me]) VALUES (N'中文''');");
});

test("导出按页写入，满页后空页不会破坏 JSON，也不会执行重复 COUNT", async () => {
  const source = fs.readFileSync(path.join(__dirname, "../src/main/db/index.js"), "utf8").replace(/\r\n/g, "\n");
  const start = source.indexOf("function exportChunk(");
  const end = source.indexOf("\n/** CSV / TSV 导入", start);
  const calls = [];
  const chunks = [];
  const rows = Array.from({ length: 1000 }, (_, id) => ({ id, name: "a,\nb" }));
  const context = {
    EXPORT_PAGE_SIZE: 1000, EXPORT_MAX_ROWS: 200000, toCsv, toInsertSql,
    qualifiedTableFor: () => "`items`",
    enqueueQuery: async (_, task) => task(),
    pool: { withRaw: async (_, __, task) => task({ adapter: {
      openTable: async (_, request) => {
        calls.push(request);
        return { columns: [{ name: "id" }, { name: "name" }], rows: rows.slice(request.offset, request.offset + request.limit) };
      },
    }, raw: {} }) },
  };
  const exportRows = vm.runInNewContext(`${source.slice(start, end)}; exportRows`, context);
  const file = { writeFile: async (chunk) => chunks.push(chunk) };
  assert.equal((await exportRows("source", { table: "items" }, { source: { type: "mysql" }, format: "json", file })).rows, 1000);
  assert.deepEqual(JSON.parse(chunks.join("")), rows);
  assert.deepEqual(calls.map((call) => call.metadata), [false, false]);
  calls.length = 0;
  chunks.length = 0;
  await exportRows("source", { table: "items" }, { source: { type: "mysql" }, format: "csv", file });
  assert.equal(chunks.join("").split('"a,\nb"').length - 1, 1000);
});

test("SQLite 查询用迭代器截断而非先取出所有行", async () => {
  const { DatabaseSync } = require("node:sqlite");
  const sqlite = require("../src/main/db/sqlite");
  const conn = new DatabaseSync(":memory:");
  try {
    conn.exec("CREATE TABLE t (n INTEGER); WITH RECURSIVE x(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM x WHERE n<200) INSERT INTO t SELECT n FROM x");
    const result = await sqlite.run({ conn }, "SELECT n FROM t ORDER BY n", undefined, { maxRows: 11 });
    assert.equal(result.rows.length, 11);
    assert.equal(result.rows[10].n, 11);
  } finally {
    conn.close();
  }
});

test("CSV 逐行导入在超限或单行失败时回滚，不保存半批记录", async (t) => {
  const { DatabaseSync } = require("node:sqlite");
  const source = fs.readFileSync(path.join(__dirname, "../src/main/db/index.js"), "utf8").replace(/\r\n/g, "\n");
  const tx = source.slice(source.indexOf("async function inTransaction("), source.indexOf("\n/**\n * 批量更改原子化"));
  const importer = source.slice(source.indexOf("async function importMappedRows("), source.indexOf("\n// ---- 控制台会话上下文", source.indexOf("async function importMappedRows(")));
  const dir = fs.mkdtempSync(path.join(process.env.PI_TEST_ROOT || os.tmpdir(), "db-csv-stream-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "import.csv");
  const conn = new DatabaseSync(":memory:");
  t.after(() => conn.close());
  conn.exec("CREATE TABLE items (name TEXT PRIMARY KEY, note TEXT)");
  const sqlite = require("../src/main/db/sqlite");
  const entry = { raw: { conn }, adapter: sqlite };
  const importRows = vm.runInNewContext(`${tx}; ${importer}; importRows`, {
    fs, Buffer, TextDecoder, parseDelimitedStream, createRowMapper: require("../src/main/db/transfer").createRowMapper, IMPORT_MAX_ROWS: 2,
  });
  const req = { table: "items", columns: ["name", "note"] };
  fs.writeFileSync(file, 'name,note\nA,"line1\nline2"\nB,ok\nC,over-limit\n');
  await assert.rejects(importRows(entry, req, file), /最多导入 2 行/);
  assert.equal(conn.prepare("SELECT COUNT(*) AS n FROM items").get().n, 0);
  fs.writeFileSync(file, "name,note\nA,first\nA,duplicate\n");
  await assert.rejects(importRows(entry, req, file), /UNIQUE/);
  assert.equal(conn.prepare("SELECT COUNT(*) AS n FROM items").get().n, 0);
  fs.writeFileSync(file, 'name,note\nA,"line1\nline2"\nB,ok\n');
  const result = await importRows(entry, req, file);
  assert.equal(result.imported, 2);
  assert.equal(conn.prepare("SELECT note FROM items WHERE name = 'A'").get().note, "line1\nline2");

  let writes = 0;
  const withoutTx = { raw: {}, adapter: { insertRow: async () => { writes++; return { affectedRows: 1 }; } } };
  await assert.rejects(importRows(withoutTx, req, file), /不支持事务/);
  assert.equal(writes, 0);
  fs.writeFileSync(file, "name,note\nC,single\n");
  assert.equal((await importRows(withoutTx, req, file)).imported, 1);
  assert.equal(writes, 1);
  fs.writeFileSync(file, "D,no header\n");
  assert.equal((await importRows(entry, req, file)).headerUsed, false);
  assert.equal(conn.prepare("SELECT note FROM items WHERE name = 'D'").get().note, "no header");
});
