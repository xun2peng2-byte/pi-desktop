"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const db = require("../src/main/db");

const codec = {
  encrypt: (value) => `enc:${value}`,
  decrypt: (value) => value.slice(4),
};

function fixture(initialSources) {
  const handlers = new Map();
  const writes = [];
  const disconnects = [];
  const removals = [];
  const testedConnections = [];
  let config = { dbSources: structuredClone(initialSources) };
  const pool = {
    status: () => ({ connected: false }),
    disconnect: async (id) => disconnects.push(`ui:${id}`),
  };
  const agentPool = {
    disconnect: async (id) => disconnects.push(`agent:${id}`),
  };
  db.registerIpc({
    loadConfig: () => structuredClone(config),
    saveConfig: (next) => {
      config = structuredClone(next);
      writes.push(structuredClone(next));
    },
    sendToRenderer() {},
    secretCodec: codec,
    ipc: { handle: (channel, handler) => handlers.set(channel, handler) },
    electronApp: { getPath: () => path.resolve("user-data") },
    fileSystem: { rmSync: (target, options) => removals.push([target, options]) },
    connectionPool: pool,
    agentConnectionPool: agentPool,
    adapters: {
      postgres: { testConnection: async (source) => { testedConnections.push(source); return { serverVersion: "test" }; } },
    },
  });
  return { handlers, writes, disconnects, removals, testedConnections, config: () => config };
}

test("database source IPC migrates legacy credentials and never returns them", async () => {
  const id = "012345abcdef";
  const f = fixture({
    [id]: {
      id, name: "Legacy", type: "postgres",
      passwordEnc: Buffer.from("db-secret").toString("base64"),
      ssh: { enabled: true, authType: "password", password: "ssh-secret", passphrase: "key-secret" },
    },
  });
  const result = await f.handlers.get("db:listSources")({});
  assert.equal(result.ok, true);
  assert.equal(f.writes.length, 1);
  assert.equal(f.config().dbSources[id].passwordSecret, "enc:db-secret");
  assert.equal(f.config().dbSources[id].ssh.passwordSecret, "enc:ssh-secret");
  assert.equal("passwordEnc" in f.config().dbSources[id], false);
  assert.equal("password" in f.config().dbSources[id].ssh, false);
  assert.equal("passphrase" in f.config().dbSources[id].ssh, false);
  assert.equal(result.sources[0].hasPassword, true);
  assert.equal(result.sources[0].ssh.hasPassword, true);
  assert.doesNotMatch(JSON.stringify(result), /db-secret|ssh-secret|key-secret|Secret/);
});

test("database source IPC preserves, replaces and clears encrypted passwords", async () => {
  const id = "012345abcdef";
  const f = fixture({ [id]: { id, name: "Saved", type: "postgres", passwordSecret: "enc:old" } });
  await f.handlers.get("db:saveSource")({}, { id, name: "Kept", type: "postgres" }, id);
  assert.equal(f.config().dbSources[id].passwordSecret, "enc:old");
  await f.handlers.get("db:saveSource")({}, { id, name: "Changed", type: "postgres", password: "new" }, id);
  assert.equal(f.config().dbSources[id].passwordSecret, "enc:new");
  await f.handlers.get("db:saveSource")({}, { id, name: "Cleared", type: "postgres", password: "" }, id);
  assert.equal("passwordSecret" in f.config().dbSources[id], false);
  assert.deepEqual(f.disconnects, [
    `ui:${id}`, `agent:${id}`, `ui:${id}`, `agent:${id}`, `ui:${id}`, `agent:${id}`,
  ]);
});

test("database source IPC test connection uses saved secrets when form fields stay blank", async () => {
  const id = "012345abcdef";
  const f = fixture({
    [id]: {
      id, name: "Saved", type: "postgres", passwordSecret: "enc:db-secret",
      ssh: { enabled: true, authType: "password", passwordSecret: "enc:ssh-secret" },
    },
  });
  const result = await f.handlers.get("db:testConnection")({}, {
    id, name: "Saved", type: "postgres", host: "database.test",
    ssh: { enabled: true, authType: "password", host: "tunnel.test" },
  });
  assert.equal(result.ok, true);
  assert.equal(f.testedConnections.length, 1);
  assert.equal(f.testedConnections[0].password, "db-secret");
  assert.equal(f.testedConnections[0].ssh.password, "ssh-secret");
  assert.equal(f.testedConnections[0].host, "database.test");
  assert.equal(f.testedConnections[0].ssh.host, "tunnel.test");
  assert.doesNotMatch(JSON.stringify(result), /db-secret|ssh-secret/);
});

test("database source IPC rejects unknown IDs before destructive side effects", async () => {
  const f = fixture({});
  for (const id of ["unknown", "../.."] ) {
    const result = await f.handlers.get("db:deleteSource")({}, id);
    assert.equal(result.ok, false);
    assert.match(result.error, /不存在/);
  }
  assert.deepEqual(f.disconnects, []);
  assert.deepEqual(f.removals, []);
  assert.equal(f.writes.length, 0);
});

test("database source IPC removes only the fixed PGlite child directory", async () => {
  const postgresId = "111111111111";
  const pgliteId = "222222222222";
  const f = fixture({
    [postgresId]: { id: postgresId, name: "PG", type: "postgres" },
    [pgliteId]: { id: pgliteId, name: "Local", type: "pglite" },
  });
  assert.equal((await f.handlers.get("db:deleteSource")({}, postgresId)).ok, true);
  assert.deepEqual(f.removals, []);
  assert.equal((await f.handlers.get("db:deleteSource")({}, pgliteId)).ok, true);
  assert.deepEqual(f.removals, [[
    path.resolve("user-data", "pglite", pgliteId),
    { recursive: true, force: true },
  ]]);
  assert.deepEqual(f.config().dbSources, {});
});

test("database source IPC keeps PGlite configuration when directory removal fails", async () => {
  const id = "222222222222";
  const f = fixture({ [id]: { id, name: "Local", type: "pglite" } });
  f.removals.push = () => { throw new Error("disk busy"); };
  const result = await f.handlers.get("db:deleteSource")({}, id);
  assert.equal(result.ok, false);
  assert.match(result.error, /disk busy/);
  assert.equal(f.config().dbSources[id].name, "Local");
  assert.equal(f.writes.length, 0);
});

test("read-only SQLite console rejects writes and leaves data unchanged", async (t) => {
  const root = fs.mkdtempSync(path.join(process.env.PI_TEST_ROOT || os.tmpdir(), "readonly-db-"));
  t.after(() => { db.shutdown(); fs.rmSync(root, { recursive: true, force: true }); });
  const filePath = path.join(root, "readonly.sqlite");
  const { DatabaseSync } = require("node:sqlite");
  const connection = new DatabaseSync(filePath);
  connection.exec("CREATE TABLE items (id INTEGER PRIMARY KEY)");
  connection.close();
  const id = "012345abcdef";
  const f = fixture({ [id]: { id, type: "sqlite", name: "Protected", filePath, readOnly: true } });
  const query = (sql) => f.handlers.get("db:query")({}, id, sql, null, null, 50, {});
  const sqlite = require("../src/main/db/sqlite");
  const originalOpen = sqlite.openTable;
  const states = [];
  sqlite.openTable = async (raw, request) => {
    states.push(raw.conn.prepare("PRAGMA query_only").get().query_only);
    return originalOpen(raw, request);
  };
  t.after(() => { sqlite.openTable = originalOpen; });
  assert.equal((await query("SELECT * FROM items")).ok, true);
  for (const sql of ["PRAGMA user_version = 5", "WITH changed AS (UPDATE items SET id = 2 RETURNING *) SELECT * FROM changed", "SELECT 1; DROP TABLE items"]) {
    assert.equal((await query(sql)).ok, false, sql);
  }
  const page = await f.handlers.get("db:openTable")({}, id, { table: "items", offset: 0, limit: 10 });
  assert.equal(page.ok, true, page.error);
  assert.deepEqual(states, [1]);
  assert.equal((await f.handlers.get("db:explain")({}, id, "DELETE FROM items", null, null)).ok, false);
  assert.equal((await query("SELECT * FROM items")).rows.length, 0);
});
