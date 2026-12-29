"use strict";

const assert = require("node:assert/strict");
const path = require("node:path");
const test = require("node:test");
const {
  DatabaseAgentBridge,
  buildAgentScopeCatalog,
  capQueryResult,
  createDatabaseAgentService,
  validateReadOnlySql,
} = require("../src/main/db/agent-tools");

const ROOT = path.join(__dirname, "..");
const EXTENSION_PATH = path.join(ROOT, "src", "main", "extensions", "database-tools.ts");

test("database agent SQL policy accepts one read query and ignores literals/comments", () => {
  assert.equal(validateReadOnlySql("SELECT id FROM users WHERE note = 'DROP TABLE x; password=secret';"), "SELECT id FROM users WHERE note = 'DROP TABLE x; password=secret'");
  assert.equal(validateReadOnlySql("/* DELETE FROM hidden */ WITH x AS (SELECT 1 AS n) SELECT n FROM x"), "/* DELETE FROM hidden */ WITH x AS (SELECT 1 AS n) SELECT n FROM x");
  assert.equal(validateReadOnlySql("SELECT \"UPDATE\", `DELETE` FROM users"), "SELECT \"UPDATE\", `DELETE` FROM users");
  assert.equal(validateReadOnlySql("SHOW TABLES"), "SHOW TABLES");
  assert.equal(validateReadOnlySql("EXPLAIN SELECT * FROM users"), "EXPLAIN SELECT * FROM users");
  assert.equal(validateReadOnlySql("# metadata\nSELECT 1", "mysql"), "# metadata\nSELECT 1");
  assert.equal(validateReadOnlySql("SELECT $tag$; DELETE is text$tag$", "postgres"), "SELECT $tag$; DELETE is text$tag$");
  assert.equal(validateReadOnlySql("SELECT 1 /* outer /* nested */ comment */", "postgres"), "SELECT 1 /* outer /* nested */ comment */");
});

test("database agent SQL policy rejects writes, multiple statements, locks and external functions", () => {
  const rejected = [
    "UPDATE users SET admin = 1",
    "SELECT 1; DELETE FROM users",
    "WITH changed AS (DELETE FROM users RETURNING *) SELECT * FROM changed",
    "SELECT * INTO OUTFILE '/tmp/users' FROM users",
    "SELECT * FROM users FOR UPDATE",
    "SELECT pg_read_file('/etc/passwd')",
    "SELECT load_file('/etc/passwd')",
    "SELECT load_extension('/tmp/unsafe')",
    "SELECT pg_sleep(30)",
    "SELECT dblink_exec('remote', 'DELETE FROM users')",
    "SELECT pg_catalog.\"pg_read_file\"('/etc/passwd')",
    "SELECT \"dblink_exec\"('remote', 'DELETE FROM users')",
    "SELECT \"pg_sleep\"(30)",
    "SELECT dbms_lock.sleep(30) FROM dual",
    "SELECT * FROM url('https://example.com')",
    "SELECT '{}'::jsonb #> '{}'; DELETE FROM users",
    "PRAGMA writable_schema = ON",
    "/* unterminated",
  ];
  for (const sql of rejected) assert.throws(() => validateReadOnlySql(sql), /SQL|只允许|拒绝|不允许|未闭合/);
  assert.throws(
    () => validateReadOnlySql("SELECT 1 /*!50000; DELETE FROM users */", "mysql"),
    /可执行注释/,
  );
  assert.throws(
    () => validateReadOnlySql("SELECT 1 /* outer /* nested */; DELETE FROM users */", "mysql"),
    /一条 SQL|拒绝/,
  );
});

test("database agent service resolves saved sources without exposing credentials", async () => {
  const calls = [];
  const sources = {
    primary: {
      id: "primary",
      name: "Production",
      type: "postgres",
      host: "db.internal",
      user: "reporter",
      passwordEnc: "db-secret",
      activeGroups: ["sales"],
      ssh: { enabled: true, password: "ssh-secret", keyPath: "C:/secret/id_rsa" },
    },
  };
  const service = createDatabaseAgentService({
    loadSources: () => sources,
    getStatus: () => ({ connected: true, error: "password=db-secret" }),
    async describe(source, ref) {
      calls.push(["schema", source.id, ref]);
      return { context: "Schema sales: orders(id bigint)", references: [{ label: source.name }] };
    },
    async query(source, request) {
      calls.push(["query", source.id, request]);
      return {
        columns: [{ name: "id", type: "bigint" }],
        rows: Array.from({ length: request.maxRows }, (_, index) => ({ id: index + 1 })),
      };
    },
  });

  const listed = await service.execute({ action: "list" });
  assert.equal(listed.sources.length, 1);
  assert.deepEqual(listed.sources[0], {
    id: "primary",
    name: "Production",
    type: "postgres",
    scopeKind: "schema",
    defaultScope: "public",
    visibleScopes: ["sales"],
    connection: "connected",
    permission: "readonly", permissionOrigin: "default",
  });
  assert.doesNotMatch(JSON.stringify(listed), /db-secret|ssh-secret|id_rsa|db\.internal|reporter/);

  const schema = await service.execute({ action: "schema", source: "production", scope: "sales", table: "orders" });
  assert.match(schema.context, /orders/);
  assert.deepEqual(calls[0], ["schema", "primary", {
    sourceId: "primary",
    kind: "table",
    group: "sales",
    groupKind: "schema",
    table: "orders",
  }]);

  const queried = await service.execute({ action: "query", source: "primary", sql: "SELECT id FROM orders", maxRows: 500 });
  assert.equal(calls[1][2].maxRows, 201);
  assert.equal(queried.returnedRows, 200);
  assert.equal(queried.truncated, true);
  assert.equal(Buffer.byteLength(JSON.stringify(queried), "utf8") < 50 * 1024, true);

  await assert.rejects(
    service.execute({ action: "query", source: "primary", sql: "DELETE FROM orders" }),
    /只允许|拒绝/,
  );
  assert.equal(calls.length, 2, "rejected SQL must not reach the connection layer");
});

test("database agent scope catalog ignores the database panel visibility filter", () => {
  const context = buildAgentScopeCatalog({
    id: "mysql",
    name: "192Mysql",
    type: "mysql",
    activeGroups: ["bi_service"],
  }, [
    { name: "bi_service" },
    { name: "cprs_service" },
    { name: "mysql" },
  ]);

  assert.match(context, /scopeKind: database/);
  assert.match(context, /- bi_service/);
  assert.match(context, /- cprs_service/);
  assert.match(context, /exact target database as scope/);
});

test("database query result caps columns, cell size and total bytes", () => {
  const raw = {
    columns: Array.from({ length: 100 }, (_, index) => ({ name: `column_${index}`, type: "text" })),
    rows: Array.from({ length: 20 }, () => Object.fromEntries(
      Array.from({ length: 100 }, (_, index) => [`column_${index}`, "x".repeat(10000)]),
    )),
  };
  const result = capQueryResult(raw, 20);
  assert.equal(result.columns.length, 80);
  assert.equal(result.truncated, true);
  assert.ok(result.rows.length >= 1);
  assert.ok(Buffer.byteLength(JSON.stringify(result), "utf8") <= 45 * 1024);
});

test("database bridge requires its random bearer token", async (t) => {
  const bridge = new DatabaseAgentBridge({
    execute: async (request) => {
      if (request.action === "error") throw new Error("password=bridge-secret key C:/secret/id_rsa");
      return { action: request.action, sources: [{ id: "one", name: "Local" }] };
    },
    getSecrets: () => ["bridge-secret", "C:/secret/id_rsa"],
  });
  await bridge.start();
  t.after(() => bridge.shutdown());
  const environment = bridge.environment();

  const denied = await fetch(`${environment.PI_DESKTOP_DATABASE_BRIDGE}/tool`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ action: "list" }),
  });
  assert.equal(denied.status, 404);

  const allowed = await fetch(`${environment.PI_DESKTOP_DATABASE_BRIDGE}/tool`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${environment.PI_DESKTOP_DATABASE_TOKEN}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ action: "list" }),
  });
  const result = await allowed.json();
  assert.equal(result.ok, true);
  assert.equal(result.sources[0].name, "Local");

  const failed = await fetch(`${environment.PI_DESKTOP_DATABASE_BRIDGE}/tool`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${environment.PI_DESKTOP_DATABASE_TOKEN}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ action: "error" }),
  });
  const failure = await failed.json();
  assert.equal(failed.status, 400);
  assert.doesNotMatch(JSON.stringify(failure), /bridge-secret|id_rsa/);
  assert.match(failure.error, /REDACTED/);
});

test("database extension loads through Pi with automatic-use guidance and no credential parameters", async () => {
  const { loadExtensions } = await import("../vendor/pi/dist/core/extensions/loader.js");
  const loaded = await loadExtensions([EXTENSION_PATH], ROOT);
  assert.deepEqual(loaded.errors, []);
  const registered = loaded.extensions[0].tools.get("database");
  assert.ok(registered);
  const definition = registered.definition;
  const schema = JSON.stringify(definition.parameters);
  assert.match(schema, /list|schema|query/);
  assert.match(schema, /maxRows/);
  assert.doesNotMatch(schema, /password|credential|host|port/i);
  assert.ok(definition.promptGuidelines.some((line) => /automatically/.test(line)));
  assert.ok(definition.promptGuidelines.some((line) => /visibleScopes.*UI filter/.test(line)));
  assert.ok(definition.promptGuidelines.some((line) => /earlier request or conversation/.test(line)));
  assert.ok(definition.promptGuidelines.some((line) => /readonly sources reject every write/.test(line)));
  assert.ok(definition.promptGuidelines.some((line) => /never rewrite.*bypass/.test(line)));
});
