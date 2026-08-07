"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const { normalizeBaseUrl, prepareRelease } = require("../deploy/pi-desktop-site/prepare-release");

const ROOT = path.join(__dirname, "..");

function temporaryDirectory(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "pi-desktop-site-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function sha256(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

test("download site exposes the release and updater routes", () => {
  const nginx = fs.readFileSync(path.join(ROOT, "deploy", "pi-desktop-site", "nginx.conf"), "utf8");
  const html = fs.readFileSync(path.join(ROOT, "deploy", "pi-desktop-site", "site", "index.html"), "utf8");

  assert.match(nginx, /location = \/api\/v1\/release/);
  assert.match(nginx, /location = \/update\/latest\.json/);
  assert.match(nginx, /location \^~ \/downloads\//);
  assert.match(nginx, /Content-Security-Policy/);
  assert.match(nginx, /location = \/update\/latest\.json \{[\s\S]*?expires -1;/);
  assert.match(nginx, /location \^~ \/update\/ \{[\s\S]*?expires max;/);
  assert.match(html, /<h1>PI Desktop<\/h1>/);
  assert.match(html, /data-download-kind="installer"/);
  assert.match(html, /data-download-kind="portable"/);
  assert.match(html, /id="changelog"/);
  assert.match(html, /data-changelog/);
  assert.match(html, /src="\/release-notes\.js"/);
  assert.match(html, /数据库工作台/);
  assert.doesNotMatch(html, /https?:\/\/(?:unpkg|cdn|cdnjs)/i);
});

test("release preparation creates compatible immutable manifests", async (t) => {
  const root = temporaryDirectory(t);
  const source = path.join(root, "source");
  const output = path.join(root, "output");
  const version = "1.5.2";
  const updateBytes = Buffer.from("fake update package");
  const portableBytes = Buffer.from("fake portable package");
  const installerBytes = Buffer.from("fake installer package");

  fs.mkdirSync(path.join(source, "update"), { recursive: true });
  fs.mkdirSync(path.join(source, "installer"), { recursive: true });
  fs.writeFileSync(path.join(source, "update", `app-${version}.zip`), updateBytes);
  fs.writeFileSync(
    path.join(source, "update", "latest.json"),
    JSON.stringify({ version, url: "old/app.zip", notes: "旧说明", publishedAt: "2026-08-05T00:00:00.000Z" }),
  );
  fs.writeFileSync(path.join(source, `pi-desktop-${process.platform}-${process.arch}.zip`), portableBytes);
  fs.writeFileSync(path.join(source, "installer", `pi-desktop-setup-${version}.exe`), installerBytes);

  const result = await prepareRelease({
    version,
    baseUrl: "http://154.217.241.240/",
    notes: "公开发布",
    sourceRoot: source,
    outputRoot: output,
  });
  const latest = JSON.parse(fs.readFileSync(path.join(output, "update", "latest.json"), "utf8"));
  const release = JSON.parse(fs.readFileSync(path.join(output, "release.json"), "utf8"));

  assert.equal(result.baseUrl, "http://154.217.241.240");
  assert.equal(latest.version, version);
  assert.equal(latest.url, `http://154.217.241.240/update/app-${version}.zip`);
  assert.equal(latest.sha256, sha256(updateBytes));
  assert.equal(latest.notes, "公开发布");
  assert.equal(release.product, "PI Desktop");
  assert.equal(release.downloads.length, 2);
  assert.equal(release.downloads[0].kind, "installer");
  assert.equal(release.downloads[0].sha256, sha256(installerBytes));
  assert.equal(release.downloads[1].kind, "portable");
  assert.equal(release.downloads[1].sha256, sha256(portableBytes));
  assert.equal(release.update.manifestUrl, "http://154.217.241.240/update/latest.json");
  assert.equal(fs.readFileSync(path.join(output, "downloads", `pi-desktop-setup-${version}.exe`), "utf8"), installerBytes.toString());
});

test("release base URL accepts only HTTP services", () => {
  assert.equal(normalizeBaseUrl("https://download.example.com/pi/"), "https://download.example.com/pi");
  assert.throws(() => normalizeBaseUrl("file:///tmp/release"), /http/);
});
