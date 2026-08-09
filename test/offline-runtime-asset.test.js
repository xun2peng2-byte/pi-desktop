"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const test = require("node:test");

const ROOT = path.join(__dirname, "..");

test("Windows development offline Pi asset matches the current bundled runtime", { skip: process.platform !== "win32" }, () => {
  const expectedVersion = require(path.join(ROOT, "vendor", "pi", "package.json")).version;
  const assets = fs
    .readdirSync(path.join(ROOT, "assets"))
    .filter((name) => /^pi-runtime-v.*-win32-x64\.tar\.gz$/.test(name));
  assert.deepEqual(assets, [`pi-runtime-v${expectedVersion}-win32-x64.tar.gz`]);

  const archive = path.join(ROOT, "assets", assets[0]);
  const systemTar = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe");
  const tar = fs.existsSync(systemTar) ? systemTar : "tar";
  const portableArchive = archive.replace(/\\/g, "/");
  const listing = spawnSync(tar, ["-tzf", portableArchive], {
    encoding: "utf8",
    timeout: 30000,
    maxBuffer: 16 * 1024 * 1024,
  });
  assert.equal(listing.status, 0, listing.error ? listing.error.message : listing.stderr);
  const entries = listing.stdout.split(/\r?\n/).filter(Boolean);
  assert.ok(entries.includes("pi-coding-agent/dist/cli.js"));
  assert.equal(entries.some((entry) => entry.endsWith(".map")), false);
  assert.equal(entries.some((entry) => entry.startsWith("pi-coding-agent/docs/")), false);
  assert.equal(entries.some((entry) => entry.startsWith("pi-coding-agent/examples/")), false);

  const manifest = spawnSync(tar, ["-xOf", portableArchive, "pi-coding-agent/package.json"], {
    encoding: "utf8",
    timeout: 30000,
  });
  assert.equal(manifest.status, 0, manifest.stderr);
  assert.equal(JSON.parse(manifest.stdout).version, expectedVersion);
});
