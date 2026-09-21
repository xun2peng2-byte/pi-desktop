"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const catalog = require("../release-notes");
const packageJson = require("../package.json");

const ROOT = path.join(__dirname, "..");

test("release notes cover every formal PI Desktop version in newest-first order", () => {
  const versions = catalog.releases.map((release) => release.version);
  assert.equal(versions[0], packageJson.version);
  assert.equal(new Set(versions).size, versions.length);
  assert.equal(versions.at(-1), "1.0.0");
  for (let index = 1; index < versions.length; index += 1) {
    assert.equal(catalog.compareVersions(versions[index - 1], versions[index]), 1);
  }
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
