"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { signManifest, verifyManifest } = require("../src/main/update-signature");
const { sha256File } = require("../deploy/pi-desktop-site/prepare-release");
const { runtimeRootForInstallation } = require("../src/main/runtime-root");

assert.ok(process.env.PI_TEST_ROOT && process.env.PI_TEST_ARTIFACT_DIR, "必须通过 test_run 隔离运行");
assert.equal(process.platform, "win32");

async function main() {
  const root = process.env.PI_TEST_ROOT;
  const payload = path.join(root, "payload");
  fs.mkdirSync(payload, { recursive: true });
  const oldArchive = path.resolve(process.env.UPGRADE_BASELINE || ".tmp-release/baseline-1.5.23/portable.zip");
  const extracted = spawnSync("C:/Windows/System32/tar.exe", ["-xf", oldArchive.replace(/\\/g, "/"), "-C", payload.replace(/\\/g, "/")], { encoding: "utf8", windowsHide: true });
  assert.equal(extracted.status, 0, extracted.stderr);
  const bundleRoot = path.join(payload, "pi-desktop-win32-x64");
  const app = path.join(bundleRoot, "resources", "app");
  const legacyPi = path.join(app, "vendor", "pi");
  fs.rmSync(path.join(legacyPi, "node_modules", "cross-spawn"), { recursive: true, force: true });
  fs.rmSync(path.join(app, "vendor", "node"), { recursive: true, force: true });
  const userData = path.join(root, "packaged-user-data");
  // Electron 在 Windows 上可能保留 8.3 路径，两个等价路径下都预置损坏副本。
  for (const writable of new Set([runtimeRootForInstallation(userData, app), runtimeRootForInstallation(userData, fs.realpathSync.native(app))])) {
    fs.cpSync(legacyPi, path.join(writable, "vendor", "pi"), { recursive: true, dereference: true });
    fs.mkdirSync(path.join(writable, "vendor", "node"));
    fs.writeFileSync(path.join(writable, "vendor", "node", "version.txt"), "../broken");
  }
  const preserved = [
    [path.join(userData, "keep.txt"), "saved app data"],
    [path.join(process.env.PI_CODING_AGENT_DIR, "auth.json"), "{}"],
    [path.join(process.env.PI_CODING_AGENT_SESSION_DIR, "fixture-project", "saved.jsonl"), [
      JSON.stringify({ type: "session", version: 3, id: "fixture", timestamp: "2026-10-08T00:00:00Z", cwd: "C:/fixture" }),
      JSON.stringify({ type: "message", id: "u1", parentId: null, timestamp: "2026-10-08T00:00:00Z", message: { role: "user", content: "keep my session", timestamp: Date.now() } }), "",
    ].join("\n")],
  ];
  for (const [file, value] of preserved) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, value); }
  const expectedFiles = path.join(root, "preserved-files.json");
  fs.writeFileSync(expectedFiles, JSON.stringify(preserved));

  // 必须使用上一版正式包里的旧更新器，不能只证明新版更新器可以更新自己。
  const updater = process.env.UPGRADE_USE_NEW_UPDATER === "1" ? require("../src/main/updater") : require(path.join(app, "src", "main", "updater.js"));
  const oldVersion = JSON.parse(fs.readFileSync(path.join(app, "package.json"), "utf8")).version;
  assert.equal(oldVersion, "1.5.23");
  const latest = JSON.parse(fs.readFileSync("release/update/latest.json", "utf8"));
  verifyManifest(latest);
  const updateFile = path.resolve("release/update", `app-${latest.version}.zip`);
  assert.equal(await sha256File(updateFile), latest.sha256);
  const keys = crypto.generateKeyPairSync("ed25519");
  let manifest;
  const server = http.createServer((request, response) => {
    if (request.url === "/latest.json") { response.setHeader("Content-Type", "application/json"); response.end(JSON.stringify(manifest)); }
    else if (request.url === "/app.zip") { response.setHeader("Content-Length", fs.statSync(updateFile).size); fs.createReadStream(updateFile).pipe(response); }
    else { response.statusCode = 404; response.end(); }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  manifest = signManifest({ ...latest, url: `${base}/app.zip` }, keys.privateKey);
  fs.writeFileSync(path.join(app, "update.json"), JSON.stringify({ manifestUrl: `${base}/latest.json` }));
  const dummy = path.join(root, "no-launch.bat");
  fs.writeFileSync(dummy, "@echo off\r\nexit /b 0\r\n");
  try {
    const status = await updater.checkForUpdates(app, { currentVersion: oldVersion, updatePublicKey: keys.publicKey });
    assert.equal(status.error, null);
    assert.equal(status.manifestVerified, true);
    const result = await updater.applyUpdate(app, status, { stagingRoot: path.join(root, "upgrade"), exePath: dummy, pid: "999999", syncHelper: true });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(JSON.parse(fs.readFileSync(path.join(app, "package.json"), "utf8")).version, latest.version);
    assert.equal(fs.existsSync(path.join(legacyPi, "node_modules", "cross-spawn")), false, "旧 vendor 应仍然损坏，不能借用它通过验收");
    assert.ok(fs.existsSync(path.join(app, "runtime", "pi", "node_modules", "cross-spawn", "package.json")));
    assert.ok(fs.existsSync(path.join(app, "runtime", "node", "version.txt")));
    fs.writeFileSync(path.join(process.env.PI_TEST_ARTIFACT_DIR, "legacy-upgrade.json"), JSON.stringify({ oldVersion, newVersion: latest.version, legacyVendorStillBroken: true, completeRuntimeInstalled: true, steps: result.steps }, null, 2));
    console.log(`旧版 ${oldVersion} 更新器成功安装 ${latest.version} 完整运行时；即将验证缺少系统 Node 的真实 exe 启动和离线恢复。`);
  } finally { await new Promise((resolve) => server.close(resolve)); }
  process.env.PACKAGED_APP = bundleRoot;
  process.env.PACKAGED_EXPECT_REPAIR = "1";
  process.env.PACKAGED_EXPECT_FILES = expectedFiles;
  require("./packaged-startup-check");
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
