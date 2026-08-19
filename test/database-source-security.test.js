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
