"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const source = fs.readFileSync(path.join(__dirname, "..", "src", "renderer", "extension-manager.js"), "utf8");

test("PyCharm build action refreshes plugin status before enabling import", () => {
  assert.match(source, /id=\"em-build-pycharm\"/);
  assert.match(source, /const result = await api\.buildPycharmPlugin\(\);/);
  assert.match(source, /toast\(`PyCharm 插件已构建：[\s\S]*?await renderExtensionManager\(\);/);
  assert.match(source, /id=\"em-import-pycharm\" \$\{artifact \? \"\" : \"disabled\"\}/);
  assert.match(source, /artifactBuiltAt/);
  assert.match(source, /最近构建于/);
});
