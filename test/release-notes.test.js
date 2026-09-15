"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const catalog = require("../release-notes");
const packageJson = require("../package.json");

const ROOT = path.join(__dirname, "..");

test("release notes cover every formal PI Desktop version in newest-first order", () => {
  const expected = [
    "1.5.18", "1.5.17", "1.5.16", "1.5.15", "1.5.14", "1.5.13", "1.5.12", "1.5.11", "1.5.10", "1.5.9", "1.5.8", "1.5.7", "1.5.6", "1.5.5", "1.5.4", "1.5.3", "1.5.2", "1.5.1", "1.5.0",
    "1.4.9", "1.4.8", "1.4.7", "1.4.6", "1.4.5", "1.4.4", "1.4.3", "1.4.2", "1.4.1", "1.4.0",
    "1.3.0", "1.2.0", "1.1.0", "1.0.0",
  ];
  assert.deepEqual(catalog.releases.map((release) => release.version), expected);
  assert.equal(catalog.currentVersion, packageJson.version);
  for (const release of catalog.releases) {
    assert.match(release.date, /^\d{4}-\d{2}-\d{2}$/);
    assert.ok(release.title.trim());
    assert.ok(release.highlights.length > 0);
    assert.ok(release.highlights.every((item) => item.trim()));
  }
});

test("unseen release selection shows the current release once and catches up skipped versions", () => {
  assert.deepEqual(catalog.unseenSince("", "1.5.14").map((release) => release.version), ["1.5.14"]);
  assert.deepEqual(catalog.unseenSince("1.5.8", "1.5.14").map((release) => release.version), ["1.5.14", "1.5.13", "1.5.12", "1.5.11", "1.5.10", "1.5.9"]);
  assert.deepEqual(catalog.unseenSince("1.5.14", "1.5.14"), []);
  assert.deepEqual(catalog.unseenSince("1.6.0", "1.5.14"), []);
});

test("application and website both load the shared release notes catalog", () => {
  const renderer = fs.readFileSync(path.join(ROOT, "src", "renderer", "index.html"), "utf8");
  const rendererManifest = fs.readFileSync(path.join(ROOT, "src", "renderer", "renderer-script-manifest.js"), "utf8");
  const website = fs.readFileSync(path.join(ROOT, "deploy", "pi-desktop-site", "site", "index.html"), "utf8");
  const pack = fs.readFileSync(path.join(ROOT, "tools", "pack.js"), "utf8");
  const publish = fs.readFileSync(path.join(ROOT, "tools", "publish-site.js"), "utf8");

  assert.match(renderer, /<script src="renderer-script-manifest\.js"><\/script>/);
  assert.match(rendererManifest, /"\.\.\/\.\.\/release-notes\.js"/);
  assert.match(website, /<script src="\/release-notes\.js" defer><\/script>/);
  assert.match(website, /data-changelog/);
  assert.match(pack, /release-notes\.js/);
  assert.match(publish, /site", "release-notes\.js/);
});
