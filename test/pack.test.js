"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const { copyPycharmPlugin } = require("../tools/pack");

test("packaging rejects a missing PyCharm plugin artifact with a build instruction", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-pack-pycharm-"));
  const previous = process.env.PI_DESKTOP_PYCHARM_PLUGIN;
  process.env.PI_DESKTOP_PYCHARM_PLUGIN = path.join(root, "missing.zip");
  t.after(() => {
    if (previous === undefined) delete process.env.PI_DESKTOP_PYCHARM_PLUGIN;
    else process.env.PI_DESKTOP_PYCHARM_PLUGIN = previous;
    fs.rmSync(root, { recursive: true, force: true });
  });

  assert.throws(() => copyPycharmPlugin(path.join(root, "app")), /pnpm run build:pycharm-plugin/);
});
