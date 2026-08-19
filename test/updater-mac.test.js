"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const test = require("node:test");

const updater = require("../src/main/updater");

function makeBundle(root, version, marker) {
  const bundle = path.join(root, "PI Desktop.app");
  const app = path.join(bundle, "Contents", "Resources", "app");
  const macos = path.join(bundle, "Contents", "MacOS");
  fs.mkdirSync(app, { recursive: true });
  fs.mkdirSync(macos, { recursive: true });
  fs.writeFileSync(path.join(app, "package.json"), JSON.stringify({ name: "pi-desktop", version }));
  fs.writeFileSync(path.join(app, "marker.txt"), marker);
  fs.writeFileSync(path.join(macos, "PI Desktop"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  fs.writeFileSync(path.join(bundle, "Contents", "Info.plist"), `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>com.cortexkit.pi-desktop</string>
<key>CFBundleExecutable</key><string>PI Desktop</string>
<key>CFBundlePackageType</key><string>APPL</string>
</dict></plist>\n`);
  const signed = spawnSync("/usr/bin/codesign", ["--force", "--deep", "--sign", "-", bundle], { encoding: "utf8" });
  if (signed.status !== 0) throw new Error(signed.stderr || "codesign failed");
  return bundle;
}

function zipBundle(bundle, zip) {
  const result = spawnSync("/usr/bin/ditto", ["-c", "-k", "--keepParent", bundle, zip], { encoding: "utf8" });
  if (result.status !== 0) throw new Error(result.stderr || "ditto failed");
}

function sha256(file) {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function serveFile(file) {
  const server = http.createServer((_request, response) => response.end(fs.readFileSync(file)));
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

test("macOS installed app update verifies and atomically replaces the complete bundle", {
  skip: process.platform !== "darwin" || process.env.PI_MAC_TEST_TEAM_SIGNED !== "1",
}, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-desktop-mac-update-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const installed = makeBundle(path.join(root, "installed"), "1.0.0", "old");
  const replacement = makeBundle(path.join(root, "replacement"), "2.0.0", "new");
  const archive = path.join(root, "app-2.0.0.zip");
  zipBundle(replacement, archive);
  const server = await serveFile(archive);
  t.after(() => server.close());
  const status = {
    mode: "http",
    latestVersion: "2.0.0",
    url: `http://127.0.0.1:${server.address().port}/app.zip`,
    size: fs.statSync(archive).size,
    sha256: sha256(archive),
    packageType: "app-bundle",
    bundleName: "PI Desktop.app",
    manifestVerified: true,
  };
  const appPath = path.join(installed, "Contents", "Resources", "app");
  const result = await updater.applyUpdate(appPath, status, {
    platform: "darwin",
    bundlePath: installed,
    stagingRoot: path.join(root, "staging"),
    pid: "999999",
    syncHelper: true,
  });
  assert.equal(result.ok, true, result.error);
  assert.equal(fs.readFileSync(path.join(appPath, "marker.txt"), "utf8"), "new");
  assert.equal(JSON.parse(fs.readFileSync(path.join(appPath, "package.json"), "utf8")).version, "2.0.0");
  assert.equal(fs.existsSync(`${installed}.backup-999999`), false);
});

test("macOS installed app update rejects a package with the wrong checksum", { skip: process.platform !== "darwin" }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-desktop-mac-update-hash-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const installed = makeBundle(path.join(root, "installed"), "1.0.0", "old");
  const replacement = makeBundle(path.join(root, "replacement"), "2.0.0", "new");
  const archive = path.join(root, "app.zip");
  zipBundle(replacement, archive);
  const server = await serveFile(archive);
  t.after(() => server.close());
  const result = await updater.applyUpdate(path.join(installed, "Contents", "Resources", "app"), {
    mode: "http", latestVersion: "2.0.0", url: `http://127.0.0.1:${server.address().port}/app.zip`,
    size: fs.statSync(archive).size, sha256: "0".repeat(64), packageType: "app-bundle",
    bundleName: "PI Desktop.app", manifestVerified: true,
  }, { platform: "darwin", bundlePath: installed, stagingRoot: path.join(root, "staging") });
  assert.equal(result.ok, false);
  assert.match(result.error, /SHA-256/);
  assert.equal(fs.readFileSync(path.join(installed, "Contents", "Resources", "app", "marker.txt"), "utf8"), "old");
});

function macRunner({ installedTeam = "TEAM123456", updateTeam = installedTeam, assessmentStatus = 0 } = {}) {
  return (command, args) => {
    if (command.endsWith("spctl")) return { status: assessmentStatus, stderr: assessmentStatus ? "rejected" : "accepted" };
    if (args[0] === "--verify") return { status: 0, stderr: "" };
    const team = args.at(-1) === "/installed" ? installedTeam : updateTeam;
    const teamLine = team ? `TeamIdentifier=${team}\n` : "TeamIdentifier=not set\n";
    return { status: 0, stderr: `Identifier=com.cortexkit.pi-desktop\n${teamLine}` };
  };
}

test("macOS update publisher identity requires the same non-empty team", () => {
  assert.doesNotThrow(() => updater.validateMacPublisher("/installed", "/update", macRunner()));
  assert.throws(
    () => updater.validateMacPublisher("/installed", "/update", macRunner({ updateTeam: "OTHER12345" })),
    /发布团队不匹配/
  );
  assert.throws(
    () => updater.validateMacPublisher("/installed", "/update", macRunner({ updateTeam: "" })),
    /缺少 TeamIdentifier/
  );
  assert.throws(
    () => updater.validateMacPublisher("/installed", "/update", macRunner({ assessmentStatus: 1 })),
    /Gatekeeper\/公证/
  );
});
