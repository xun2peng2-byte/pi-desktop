"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { install } = require("../devtools/main");
const { buildScriptBundle } = require("../tools/renderer-bundle");
test("development workbench refuses packaged startup", () => {
  assert.throws(() => install({ app: { isPackaged: true } }), /源码环境/);
});
test("renderer manifest compiles as one production script", () => {
  const dir = require("node:path").resolve(__dirname, "../src/renderer");
  const { source, files } = buildScriptBundle(dir);
  assert.equal(new Set(files).size, files.length);
  assert.doesNotThrow(() => new (require("node:vm").Script)(source));
});
