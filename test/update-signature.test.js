"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const updater = require("../src/main/updater");
const { canonicalJson, signManifest, verifyManifest } = require("../src/main/update-signature");
const { loadUpdateSigningKey } = require("../tools/update-signing-key");

const KEYS = crypto.generateKeyPairSync("ed25519");

function manifest(url) {
  return {
    version: "9.9.9",
    platform: process.platform,
    arch: process.arch,
    packageType: "app-files",
    url,
    notes: "signed",
    publishedAt: "2026-08-05T00:00:00.000Z",
    sha256: "a".repeat(64),
    size: 123,
  };
}

async function serve(getValue) {
  const server = http.createServer((_request, response) => {
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify(getValue(server)));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return server;
}

async function check(t, getValue) {
  const server = await serve(getValue);
  t.after(() => server.close());
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-update-signature-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const manifestUrl = `http://127.0.0.1:${server.address().port}/latest.json`;
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ version: "1.0.0" }));
  fs.writeFileSync(path.join(root, "update.json"), JSON.stringify({ manifestUrl }));
  const status = await updater.checkForUpdates(root, { currentVersion: "1.0.0", updatePublicKey: KEYS.publicKey });
  return { status, manifestUrl };
}

test("update manifests use deterministic Ed25519 signatures", () => {
  const signed = signManifest(manifest("https://download.example/app.zip"), KEYS.privateKey);
  assert.equal(verifyManifest(signed, KEYS.publicKey), signed);
  assert.equal(canonicalJson({ z: 1, a: [true, "x"] }), '{"a":[true,"x"],"z":1}');
  assert.throws(() => verifyManifest({ ...signed, size: 124 }, KEYS.publicKey), /签名无效/);
  assert.throws(() => signManifest({ ...signed, sha256: "" }, KEYS.privateKey), /SHA-256/);
});

test("updater accepts only signed same-origin package metadata", async (t) => {
  const valid = await check(t, (server) => signManifest(
    manifest(`http://127.0.0.1:${server.address().port}/app.zip`), KEYS.privateKey
  ));
  assert.equal(valid.status.error, null);
  assert.equal(valid.status.behind, 1);
  assert.equal(valid.status.manifestVerified, true);
  assert.equal(valid.status.sha256, "a".repeat(64));
});

test("updater rejects tampered and cross-origin manifests", async (t) => {
  const tampered = await check(t, (server) => ({
    ...signManifest(manifest(`http://127.0.0.1:${server.address().port}/app.zip`), KEYS.privateKey),
    notes: "tampered",
  }));
  assert.match(tampered.status.error, /签名无效/);

  const crossOrigin = await check(t, () => signManifest(
    manifest("http://127.0.0.1:1/app.zip"), KEYS.privateKey
  ));
  assert.match(crossOrigin.status.error, /不同源/);
});

test("updater rejects signed manifests for another platform or architecture", async (t) => {
  const wrongPlatform = await check(t, (server) => signManifest({
    ...manifest(`http://127.0.0.1:${server.address().port}/app.zip`),
    platform: process.platform === "win32" ? "darwin" : "win32",
  }, KEYS.privateKey));
  assert.match(wrongPlatform.status.error, /平台不匹配/);

  const wrongArch = await check(t, (server) => signManifest({
    ...manifest(`http://127.0.0.1:${server.address().port}/app.zip`),
    arch: process.arch === "x64" ? "arm64" : "x64",
  }, KEYS.privateKey));
  assert.match(wrongArch.status.error, /架构不匹配/);
});

test("updater checks every mirror and picks the highest signed version", async (t) => {
  const versions = { primary: "9.9.9", mirror: "9.9.10" };
  const servers = {};
  for (const name of ["primary", "mirror"]) {
    servers[name] = await serve((server) => signManifest({
      ...manifest(`http://127.0.0.1:${server.address().port}/app.zip`),
      version: versions[name],
    }, KEYS.privateKey));
    t.after(() => servers[name].close());
  }
  const url = (name) => `http://127.0.0.1:${servers[name].address().port}/latest.json`;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-update-mirrors-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ version: "1.0.0" }));
  const writeConfig = (manifestUrl, mirrors) => fs.writeFileSync(path.join(root, "update.json"), JSON.stringify({ manifestUrl, mirrors }));
  const check = () => updater.checkForUpdates(root, { currentVersion: "1.0.0", updatePublicKey: KEYS.publicKey });

  writeConfig(url("primary"), [url("mirror")]);
  let status = await check();
  assert.equal(status.error, null);
  assert.equal(status.latestVersion, "9.9.10");
  assert.equal(status.manifestUrl, url("mirror"));
  assert.equal(new URL(status.url).origin, new URL(url("mirror")).origin);

  // 同版本优先主站
  versions.mirror = "9.9.9";
  status = await check();
  assert.equal(status.manifestUrl, url("primary"));

  // 主站不可达时用镜像站
  writeConfig("http://127.0.0.1:1/latest.json", [url("mirror")]);
  status = await check();
  assert.equal(status.error, null);
  assert.equal(status.manifestUrl, url("mirror"));

  // 全部不可达时报告主站错误
  writeConfig("http://127.0.0.1:1/latest.json", ["http://127.0.0.1:2/latest.json"]);
  status = await check();
  assert.match(status.error, /获取更新信息失败/);
  assert.equal(status.detail, "http://127.0.0.1:1/latest.json");
});

test("release signing key must match the client public key", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-update-key-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, "private.pem");
  fs.writeFileSync(file, KEYS.privateKey.export({ format: "pem", type: "pkcs8" }));
  assert.match(loadUpdateSigningKey({ file, publicKey: KEYS.publicKey }), /BEGIN PRIVATE KEY/);
  const other = crypto.generateKeyPairSync("ed25519");
  assert.throws(() => loadUpdateSigningKey({ file, publicKey: other.publicKey }), /不匹配/);
});

test("update download stops when the signed size is exceeded", async (t) => {
  const server = http.createServer((_request, response) => response.end("oversized"));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-update-size-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const result = await updater.applyUpdate(root, {
    mode: "http",
    latestVersion: "9.9.9",
    url: `http://127.0.0.1:${server.address().port}/app.zip`,
    sha256: "a".repeat(64),
    size: 3,
    manifestVerified: true,
  }, { stagingRoot: path.join(root, "staging"), platform: "win32" });
  assert.equal(result.ok, false);
  assert.match(result.error, /Content-Length|超过清单声明大小/);
  assert.equal(fs.existsSync(path.join(root, "staging", "update.zip")), false);
});
