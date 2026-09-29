"use strict";

const assert = require("node:assert/strict");
const path = require("node:path");
const test = require("node:test");
const { effectiveSource, mergeSourceSecrets, migrateSources, toClientSource } = require("../src/main/db/source-secrets");
const { pgliteDirectory } = require("../src/main/db/source-storage");

const codec = {
  encrypt: (value) => `enc:${value}`,
  decrypt: (value) => value.slice(4),
};

test("database credentials migrate to encrypted fields and stay out of renderer DTOs", () => {
  const migrated = migrateSources({ one: {
    id: "012345abcdef",
    passwordEnc: Buffer.from("db-secret").toString("base64"),
    ssh: { enabled: true, password: "ssh-secret", passphrase: "key-secret", keyPath: "/key" },
  } }, codec);
  assert.equal(migrated.changed, true);
  const source = migrated.sources.one;
  assert.equal(source.passwordSecret, "enc:db-secret");
  assert.equal(source.ssh.passwordSecret, "enc:ssh-secret");
  assert.doesNotMatch(JSON.stringify(source), /"password"|"passphrase"/);
  const client = toClientSource(source);
  assert.equal(client.hasPassword, true);
  assert.equal(client.ssh.hasPassword, true);
  assert.equal(client.ssh.hasPassphrase, true);
  assert.doesNotMatch(JSON.stringify(client), /db-secret|ssh-secret|key-secret|passwordSecret|passphraseSecret/);
  assert.equal(effectiveSource(source, codec).ssh.password, "ssh-secret");
});

test("database source saves encrypt new secrets and preserves omitted secrets", () => {
  const previous = { passwordSecret: "enc:old", ssh: { authType: "password", passwordSecret: "enc:ssh-old" } };
  const preserved = mergeSourceSecrets({ ...previous }, { ssh: { authType: "password" } }, previous, codec);
  assert.equal(preserved.passwordSecret, "enc:old");
  assert.equal(preserved.ssh.passwordSecret, "enc:ssh-old");
  const updated = mergeSourceSecrets({ ...previous }, { password: "new", ssh: { authType: "password", password: "ssh-new" } }, previous, codec);
  assert.equal(updated.passwordSecret, "enc:new");
  assert.equal(updated.ssh.passwordSecret, "enc:ssh-new");
});

test("PGlite storage rejects untrusted source IDs and stays below its root", () => {
  const root = path.resolve("user-data");
  assert.equal(pgliteDirectory(path, root, { id: "012345abcdef", type: "pglite" }), path.join(root, "pglite", "012345abcdef"));
  assert.throws(() => pgliteDirectory(path, root, { id: "../..", type: "pglite" }), /ID 无效/);
  assert.equal(pgliteDirectory(path, root, { id: "../..", type: "postgres" }), null);
});

test("ClickHouse requires opt-in for remote HTTP and keeps HTTP/HTTPS/SSH endpoints on cancellation", async (t) => {
  const drivers = require("../src/main/db/drivers");
  const ssh = require("../src/main/db/ssh-tunnel");
  const originalDriver = drivers.requireDriver;
  const originalTunnel = ssh.openTunnel;
  const clients = [];
  let tunnelClosed = false;
  drivers.requireDriver = () => ({ createClient: (options) => {
    clients.push(options);
    return { close() {}, command: async () => {} };
  } });
  ssh.openTunnel = async () => ({ port: 34567, close: () => { tunnelClosed = true; } });
  t.after(() => { drivers.requireDriver = originalDriver; ssh.openTunnel = originalTunnel; });
  const clickhouse = require("../src/main/db/clickhouse");
  await assert.rejects(clickhouse.createRaw({ host: "db.example", password: "secret" }), /允许明文 HTTP 直连/);
  await assert.rejects(clickhouse.createRaw({ host: "db.example", allowInsecureHttp: "true" }), /允许明文 HTTP 直连/);
  const direct = await clickhouse.createRaw({ host: "db.example", port: 8124, password: "secret", allowInsecureHttp: true });
  assert.equal(clients[0].url, "http://db.example:8124");
  assert.equal(clients[0].password, "secret");
  direct.lastQueryId = "query-http";
  assert.equal(await clickhouse.cancel(direct), true);
  assert.equal(clients[1].url, clients[0].url);
  clickhouse.closeRaw(direct);
  const https = await clickhouse.createRaw({ host: "db.example", ssl: { enabled: true }, password: "secret" });
  assert.equal(clients[2].url, "https://db.example:8443");
  https.lastQueryId = "query-1";
  assert.equal(await clickhouse.cancel(https), true);
  assert.equal(clients[3].url, clients[2].url);
  clickhouse.closeRaw(https);
  const tunneled = await clickhouse.createRaw({ host: "db.example", ssh: { enabled: true } });
  assert.equal(clients[4].url, "http://127.0.0.1:34567");
  clickhouse.closeRaw(tunneled);
  assert.equal(tunnelClosed, true);
});

test("read-only ClickHouse table browsing and EXPLAIN set server-side readonly", async () => {
  const clickhouse = require("../src/main/db/clickhouse");
  const requests = [];
  const raw = { conn: { query: async (request) => {
    requests.push(request);
    return { json: async () => ({ meta: [], data: [] }) };
  } } };
  await clickhouse.openTable(raw, { db: "default", table: "items", offset: 0, limit: 500, metadata: false, readOnly: true });
  await clickhouse.explain(raw, "SELECT 1", true);
  assert.equal(requests.length, 2);
  assert.deepEqual(requests.map((request) => request.clickhouse_settings.readonly), [2, 2]);
  assert.equal(requests[0].clickhouse_settings.max_result_rows, 500);
});
