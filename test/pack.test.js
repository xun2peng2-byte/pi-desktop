"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const { removeDevelopmentPublisher, run } = require("../tools/pack");

test("pack removes the development-only PI Desktop publisher", (t) => {
  const appDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-pack-dev-publisher-"));
  t.after(() => fs.rmSync(appDir, { recursive: true, force: true }));
  const files = [
    "src/main/site-publisher.js",
    "src/renderer/site-publish-ui.js",
    "tools/publish-site.js",
    "tools/publish-targets.js",
    "tools/site-upload.js",
  ];
  for (const relative of files) {
    const file = path.join(appDir, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "development only\n");
  }
  const lazyPanelsFile = path.join(appDir, "src", "renderer", "lazy-panels.js");
  fs.writeFileSync(lazyPanelsFile, '[\n  "site-publish-ui.js",\n  "git-panel.js",\n]\n');
  fs.writeFileSync(path.join(appDir, "package.json"), JSON.stringify({
    scripts: { "publish:site": "site", "publish:update": "update", start: "start" },
  }));

  removeDevelopmentPublisher(appDir);

  for (const relative of files) assert.equal(fs.existsSync(path.join(appDir, relative)), false);
  assert.equal(fs.readFileSync(lazyPanelsFile, "utf8").includes("site-publish-ui.js"), false);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(appDir, "package.json"), "utf8")).scripts, { start: "start" });
});

test("pack runs a Windows batch file from a special-character path", { skip: process.platform !== "win32" }, (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-pack-gradle-"));
  const gradleDir = path.join(root, "100%TOOLS%! amp& (gradle shim)");
  const gradle = path.join(gradleDir, "gradle.cmd");
  fs.mkdirSync(gradleDir);
  const marker = path.join(root, "ran.txt");
  const injected = path.join(root, "injected.txt");
  const previousMarker = process.env.PI_PACK_TEST_MARKER;
  fs.writeFileSync(gradle, `@echo ok>"${marker}"\r\n@exit /b 0\r\n`);
  process.env.PI_PACK_TEST_MARKER = injected;
  t.after(() => {
    if (previousMarker === undefined) delete process.env.PI_PACK_TEST_MARKER;
    else process.env.PI_PACK_TEST_MARKER = previousMarker;
    fs.rmSync(root, { recursive: true, force: true });
  });

  run(gradle, ["argument & type nul > %PI_PACK_TEST_MARKER% (special)"], "测试 Windows 批处理");
  assert.equal(fs.existsSync(marker), true);
  assert.equal(fs.existsSync(injected), false);
});

test("pack resolves a bare Windows batch command through PATH", { skip: process.platform !== "win32" }, (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-pack-gradle-path-"));
  const gradle = path.join(root, "gradle.cmd");
  const marker = path.join(root, "ran.txt");
  const previousPath = process.env.PATH;
  fs.writeFileSync(gradle, `@echo ok>"${marker}"\r\n@exit /b 0\r\n`);
  process.env.PATH = `${root};${previousPath || ""}`;
  t.after(() => {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    fs.rmSync(root, { recursive: true, force: true });
  });

  run("gradle.cmd", [], "测试 PATH 中的 Windows 批处理");
  assert.equal(fs.existsSync(marker), true);
});
