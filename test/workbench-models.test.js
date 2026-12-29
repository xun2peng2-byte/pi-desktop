"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const os = require("node:os");
const model = require("../src/renderer/git-model");
const git = require("../src/main/git");
const { applyLines, restoreLines } = require("../src/main/git-patch");
const { repository } = require("./helpers/git-repository");
const grid = require("../src/renderer/db-grid-model");
const discovery = require("../src/main/db/discovery");
const { schemaObjects } = require("../src/main/db/schema-objects");
const pg = require("../src/main/db/postgres");
const { GenuiStateStore, changesToContext, problemsToContext } = require("../src/main/genui/state-store");

function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-data-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4 }));
  return dir;
}

test("Git diff parser pairs line changes, maintains EOF markers and refuses unsafe partial operations", () => {
  const text = [
    "diff --git a/a b/a", "index 12345..abcde 100644", "--- a/a", "+++ b/a", "@@ -1,3 +1,4 @@ hello",
    " before", "-red", "+blue", "+green", " after", "@@ -70 +71 @@ section", "-old", "+new", "\\ No newline at end of file",
    "diff --git a/b b/b", "Binary files a/b and b/b differ", "",
  ].join("\n");
  const { files } = model.parseUnifiedDiff(text);
  assert.equal(files.length, 2);
  assert.equal(model.lineOpsSupport(files[0]).ok, true);
  assert.equal(model.lineOpsSupport(files[1]).ok, false);
  assert.equal(model.lineOpsSupport(null).ok, false);
  assert.equal(model.lineOpsSupport({ combined: true }).ok, false);
  assert.deepEqual(model.hunkLineKeys(files[0], 0), ["0:1", "0:2", "0:3"]);
  assert.deepEqual(model.hunkLineKeys(files[0], 9), []);
  assert.equal(model.buildPartialPatch(files[0], () => false), null);
  const partial = model.buildPartialPatch(files[0], (h, i) => h === 0 && i === 3);
  assert.match(partial, /\n red\n\+green\n after/);
  assert.doesNotMatch(partial, /-old/);
  const reverse = model.buildPartialPatch(files[0], (h, i) => h === 0 && i === 2, { reverse: true });
  assert.match(reverse, /\n\+blue\n green/);
  const all = model.buildPartialPatch(files[0], () => true);
  assert.match(all, /No newline at end of file/);
  const rows = model.sideBySideRows(files[0].hunks[0]);
  assert.equal(rows.length, 4);
  assert.deepEqual(rows[2], { left: -1, right: 3 });
  assert.equal(model.changePairs(files[0].hunks[0]).get(2), 1);
  assert.equal(model.parseUnifiedDiff("").files.length, 0);
});

test("Git graph lanes survive pagination, merges and branch convergence", () => {
  const graph = new model.GraphLayout();
  const merge = graph.append({ hash: "a", parents: ["b", "c"] });
  assert.equal(merge.isMerge, true);
  assert.equal(merge.edges.filter(e => e.lower).length, 2);
  const middle = graph.append({ hash: "b", parents: ["d", "c"] });
  assert.equal(middle.isMerge, true);
  graph.append({ hash: "c", parents: ["d"] });
  const root = graph.append({ hash: "d", parents: [] });
  assert.equal(root.hasParent, false);
  assert.equal(root.edges.filter(e => !e.lower).length, 2);
  assert.equal(graph.append({ hash: "z" }).lane, 0);
  for (const [old, next] of [["let a = 1", "let a = 123"], ["total order count", "order lines count"],
    ["short", "short and longer"], ["x y z a b c", "a b c x z"]]) {
    const ranges = model.wordDiff(old, next);
    assert.ok(ranges && ranges.oldRanges.length + ranges.newRanges.length > 0);
  }
  assert.equal(model.wordDiff("same", "same"), null);
});

test("Git conflict resolution respects diff3, malformed markers, CRLF and UTF-8 BOM", () => {
  const input = "\uFEFFpre\r\n<<<<<<< ours\r\nleft\r\n||||||| base\r\noriginal\r\n=======\r\nright\r\n>>>>>>> theirs\r\nend";
  const result = model.parseConflictMarkers(input.split("\n"));
  assert.equal(result.reliable, true);
  assert.equal(result.blocks.length, 1);
  for (const [mode, text] of [["ours", "left"], ["theirs", "right"], ["both", "left\r\nright"]])
    assert.equal(model.resolveConflictBlock(input, 0, mode), "\uFEFFpre\r\n" + text + "\r\nend");
  assert.throws(() => model.resolveConflictBlock(input, 2, "ours"));
  assert.throws(() => model.resolveConflictBlock("<<<<<<< left\nx\n=======\ny", 0, "both"));
});

test("staging, unstaging and discarding a hunk verify its fingerprint and allow exactly one undo", async t => {
  const { local } = repository(t);
  const file = "partial.txt";
  const disk = path.join(local, file);
  fs.writeFileSync(disk, "before\n");
  assert.equal((await git.runGit(["add", file], local)).code, 0);
  assert.equal((await git.runGit(["commit", "-m", "base"], local)).code, 0);
  fs.writeFileSync(disk, "after\n");
  const patch = async action => {
    const diff = await git.diff(local, { file, staged: action === "unstage" });
    assert.ok(diff.lineOps, diff.error);
    return applyLines(local, { file, action, fingerprint: diff.fingerprint, hunks: [0] });
  };
  assert.ok((await applyLines(local, { file, action: "stage", fingerprint: "stale" })).stale);
  assert.ok((await patch("stage")).ok);
  assert.ok((await patch("unstage")).ok);
  const discarded = await patch("discard");
  assert.equal(fs.readFileSync(disk, "utf8"), "before\n");
  assert.ok((await restoreLines(local, discarded.backup)).ok);
  assert.equal(fs.readFileSync(disk, "utf8"), "after\n");
  assert.equal((await restoreLines(local, discarded.backup)).ok, false);
});

test("SQL grid completion distinguishes predicates, delimiters, identifiers, values and quoted literals", () => {
  const tab = { columns: [{ name: "order_id", type: "BIGINT", comment: "订单号" }, { name: "state", type: "TEXT" }] };
  for (const [sql, mode, label] of [
    ["ord", "column", "order_id"], ["订单", "column", "order_id"], ["order_id ", "operator", "="],
    ["state is ", "is_rhs", "NULL"], ["state is not ", "is_not_rhs", "NULL"],
    ["state not ", "not_op", "IN"], ["state in ('a','b') a", "logic", "AND"],
    ["(order_id >= 3 OR ", "column", "state"], ["order_id between 1 and 4 and ", "column", "state"],
    ["order_id = 1 o", "logic", "OR"], ["state = 'can''t' and ", "column", "order_id"],
  ]) {
    const ctx = grid.whereContext(tab, sql);
    assert.equal(ctx?.mode, mode, sql);
    assert.ok(grid.whereItems(tab, ctx).some(item => item.label === label), sql);
  }
  for (const sql of ["order_id >= ", "state = 'unfinished", "order_id between 1 and ", "state IN (", "state in ('a', "])
    assert.equal(grid.whereContext(tab, sql), null, sql);
  assert.equal(grid.whereContext(tab, "order_id = ", null, { manual: true }).mode, "column");
  assert.equal(grid.whereContext(tab, "state", null, { afterAccept: true }).mode, "operator");
  for (const sql of ['"state" <> 1', "`state` = 1.5", "[order_id] != -1", "state = 'a''b'"]) {
    assert.equal(grid.tokenizeWherePrefix(sql).inQuote, false);
  }
});

test("database discovery scans local config fixtures, remaps compose aliases, de-duplicates and skips placeholders", t => {
  const root = temp(t);
  const write = (file, text) => {
    const target = path.join(root, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, text);
  };
  write(".env", [
    "# ignored", "export DB_HOST=db", "DB_PORT=5432", "DB_CONNECTION=pgsql", "DB_DATABASE=orders", "DB_USERNAME=demo",
    "DB_PASSWORD=changeme", 'DATABASE_URL="postgresql://demo@db:5432/orders"', "MYSQL_HOST=db2", "MYSQL_DATABASE=order_test",
    "POSTGRES_HOST=analytics", "POSTGRES_DB=metrics", "POSTGRES_USER=sample", "DB_FORWARD=15432",
  ].join("\n"));
  write(".env.example", "DATABASE_URL=mysql://root:your_password@localhost:3307/other\n");
  write("compose.yaml", [
    "services:", "  db:", "    image: postgres:16", '    ports: ["15432:5432"]', "    environment:", "      POSTGRES_USER: demo",
    "      POSTGRES_DB: orders", "  db2:", "    image: mariadb:11", '    ports: ["127.0.0.1:3308:3306"]',
    "    environment: [MYSQL_DATABASE=order_test]", "  db3:", "    image: clickhouse/clickhouse-server", '    ports: ["18123:8123"]',
    "  db4:", "    image: mcr.microsoft.com/mssql/server", "    ports:", "      - target: 1433", "        published: 11433",
    "  cache:", "    image: redis", "  unexposed:", "    image: postgres",
  ].join("\n"));
  write("prisma/schema.prisma", 'datasource main {\n  provider = "sqlite"\n  url = "file:dev.db"\n}');
  write("prisma/dev.db", "SQLite format 3\0");
  write("fake.sqlite", "not sqlite");
  write("config/database.yml", "development:\n  adapter: mysql2\n  host: rails\n  database: sample");
  write("application.properties", "spring.datasource.url=jdbc:postgresql://spring:5432/invoice\nspring.datasource.username=test");
  write("application.yml", "spring:\n  datasource:\n    url: jdbc:mysql://spring2:3306/billing");
  const results = discovery.discoverProjects([root, root, path.join(root, "nowhere")]);
  assert.ok(results.some(r => r.type === "postgres" && r.port === 15432 && r.host === "127.0.0.1"));
  assert.ok(results.some(r => r.type === "sqlite" && r.filePath.endsWith("dev.db")));
  assert.ok(results.some(r => r.database === "invoice"));
  assert.ok(results.some(r => r.host === "rails"));
  assert.ok(results.every(r => !r.hasPassword && !r.filePath?.includes("fake.sqlite")));
  assert.equal(discovery.parseConnectionUrl("jdbc:oracle:thin:@//fixture:1521/ORCL").serviceName, "ORCL");
  assert.equal(discovery.parseConnectionUrl("jdbc:sqlserver://fixture;databaseName=report;user=test").database, "report");
  assert.equal(discovery.parseConnectionUrl("sqlite::memory:", root), null);
  assert.equal(discovery.parseConnectionUrl("unknown://fixture"), null);
  assert.equal(discovery.expandVars("${MISSING:-default}/$HOST", discovery.parseEnv("HOST=machine # comment")), "default/machine");
  assert.equal(discovery.candidatesFromCompose("invalid: [", new Map()).candidates.length, 0);
});

test("PostgreSQL schema, editable result and transaction SQL use driver parameters", async () => {
  const calls = [];
  const row = { name: "id", type: "integer", kind: "table", isPk: true, generated: "", nullable: false,
    rows: 2, n: 2, refColumn: "id", column: "user_id", refTable: "users", constraintName: "orders_user" };
  const raw = { conn: { query: async (statement, args) => {
    const sql = statement.text || statement;
    calls.push({ sql, args: args || statement.values });
    if (/^(?:UPDATE|DELETE|INSERT)/.test(sql)) return { rowCount: 1 };
    return { fields: [{ name: "id", dataTypeID: 23 }], rows: [row] };
  } } };
  const scope = { schema: "public", table: "orders" };
  assert.equal((await pg.listTables(raw, "public"))[0].rows, 2);
  assert.equal((await pg.listColumns(raw, "public", "orders"))[0].isPk, true);
  await pg.listDatabases(raw);
  const page = await pg.openTable(raw, { ...scope, orderBy: [{ column: "id", dir: "desc" }], where: "id > 0", limit: 10, offset: 0 });
  assert.deepEqual(page.pk, ["id"]);
  assert.equal(page.total, 2);
  assert.equal((await pg.foreignKeys(raw, scope)).out[0].refTable, "users");
  assert.match((await pg.ddl(raw, scope)).ddl, /CREATE TABLE/);
  await pg.txBegin(raw);
  const key = { pk: ["id"], pkValues: { id: 1 } };
  assert.equal((await pg.updateCell(raw, { ...scope, ...key, column: "status", value: "ready" })).affectedRows, 1);
  assert.deepEqual(calls.at(-1).args, ["ready", 1]);
  await pg.insertRow(raw, { ...scope, values: { status: "ready" } });
  assert.ok(!calls.at(-1).sql.includes("ready"));
  await pg.deleteRow(raw, { ...scope, pk: [], snapshot: { status: null } });
  assert.match(calls.at(-1).sql, /IS NULL/);
  await pg.txRollback(raw);
  await pg.txBegin(raw);
  await pg.txCommit(raw);
  await pg.setSearchPath(raw, "public");
  await pg.explain(raw, "SELECT 1");
  assert.equal(calls.at(-1).sql.includes("EXPLAIN"), true);
});

test("schema-object comparisons use read-only definitions for every supported dialect", async () => {
  for (const type of ["mysql", "postgres", "pglite", "oracle", "mssql", "clickhouse"]) {
    const run = async (_raw, sql) => {
      assert.match(sql, /^(SELECT|SHOW CREATE)/);
      if (sql.includes("DBMS_METADATA")) return { rows: [{ ddl: "CREATE PROCEDURE p" }] };
      if (sql.startsWith("SHOW CREATE")) return { rows: [{ "Create Procedure": "CREATE PROCEDURE p" }] };
      return { rows: [{ kind: "procedure", name: "p", ddl: "CREATE PROCEDURE p" }] };
    };
    const adapter = { run, runInDatabase: run, listTables: async () => [{ name: "v", kind: "view" }],
      ddl: async () => ({ ddl: "CREATE VIEW v" }) };
    const { objects } = await schemaObjects({ type, raw: {}, adapter }, { schema: "app", db: "test" });
    assert.match(objects[0].ddl, /^CREATE/);
  }
});

test("interactive UI snapshots, diagnostics and edits are delivered once per session", t => {
  const root = temp(t);
  const store = new GenuiStateStore({ root });
  const file = "example.jsonl";
  const values = { key: "counter", label: "Quantity", state: { count: 2 } };
  assert.equal(store.save(file, { ...values, state: { count: 1 }, reason: "initial" }).modified, false);
  assert.equal(store.save(file, values).modified, true);
  assert.equal(new GenuiStateStore({ root }).list(file).counter.state.count, 2);
  assert.match(changesToContext(store.takeChanges(file)), /Quantity/);
  assert.equal(store.takeChanges(file).length, 0);
  store.reportProblems(file, { key: "counter", label: "Quantity", problems: [{ message: "unexpected input", severity: "warning" }] });
  assert.match(problemsToContext(store.takeProblems(file)), /unexpected input/);
  assert.equal(store.takeProblems(file).length, 0);
  assert.throws(() => store.save(file, { ...values, key: "../unsafe" }));
  assert.throws(() => store.save(file, { ...values, state: { data: "x".repeat(20000) } }));
  store.remove(file);
  assert.deepEqual(store.list(file), {});
});

test("large database catalogs load definitions on demand, with bounded and quoted requests", async () => {
  const queries = [];
  const name = "team" + String.fromCharCode(96) + "proc";
  const mysql = { type: "mysql", raw: {}, adapter: { run: async (_, sql, params) => {
    queries.push({ sql, params });
    if (sql.startsWith("SHOW CREATE")) return { rows: [{ "Create Procedure": "CREATE PROCEDURE p" }] };
    return { rows: Array.from({ length: 100 }, (_, i) => ({ name: i ? "p" + i : name, kind: "procedure", ddl: "body only" })) };
  } } };
  const result = await schemaObjects(mysql, { db: "demo" });
  assert.equal(queries.length, 1);
  assert.equal(result.objects.length, 100);
  assert.equal(result.objects[0].deferred, true);
  assert.equal(result.objects[0].ddl, null);
  const detail = await schemaObjects(mysql, { db: "demo", object: { kind: "procedure", name } });
  assert.equal(detail.objects[0].ddl, "CREATE PROCEDURE p");
  assert.ok(queries[1].sql.includes("team" + String.fromCharCode(96, 96) + "proc"));
  await assert.rejects(schemaObjects(mysql, { db: "demo", object: { kind: "table", name: "unrelated" } }), /类型/);
  await assert.rejects(schemaObjects(mysql, { db: "demo", object: { kind: "function", name: "" } }), /名称/);
  const clickhouse = { type: "clickhouse", adapter: {
    listTables: () => Array.from({ length: 3000 }, (_, i) => ({ name: "v" + i, kind: "view" })),
    ddl: () => { throw Error("unexpected eager lookup"); },
  } };
  const views = await schemaObjects(clickhouse, { db: "data" });
  assert.equal(views.truncated, true);
  assert.equal(views.objects.length, 2000);
  assert.ok(views.objects.every(row => row.deferred));
});
