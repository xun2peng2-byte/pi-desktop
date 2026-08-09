"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const { copyRuntimeDependencies } = require("../tools/pack");

test("pack copies terminal browser assets and native PTY runtime", (t) => {
  const appDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-pack-deps-"));
  t.after(() => fs.rmSync(appDir, { recursive: true, force: true }));

  copyRuntimeDependencies(appDir);

  const modules = path.join(appDir, "node_modules");
  assert.ok(fs.existsSync(path.join(modules, "@xterm", "xterm", "lib", "xterm.js")));
  assert.ok(fs.existsSync(path.join(modules, "@xterm", "xterm", "css", "xterm.css")));
  assert.ok(fs.existsSync(path.join(modules, "@xterm", "addon-fit", "lib", "addon-fit.js")));
  assert.ok(fs.existsSync(path.join(modules, "node-pty", "lib", "index.js")));

  const nativeRoot = path.join(modules, "node-pty", "prebuilds", `${process.platform}-${process.arch}`);
  assert.ok(fs.existsSync(nativeRoot), `missing native PTY directory: ${nativeRoot}`);
  assert.ok(fs.readdirSync(nativeRoot, { recursive: true }).some((file) => String(file).endsWith(".node")));
});
