"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

test("Pi runtime restores a corrupt writable copy from the packaged seed", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-runtime-seed-"));
  const bundledRoot = path.join(root, "bundled");
  const runtimeRoot = path.join(root, "runtime");
  const seed = path.join(bundledRoot, "vendor", "pi");
  fs.mkdirSync(path.join(seed, "dist"), { recursive: true });
  fs.writeFileSync(path.join(seed, "dist", "cli.js"), "console.log('seed')");
  fs.writeFileSync(path.join(seed, "package.json"), JSON.stringify({ version: "9.9.9" }));
  fs.mkdirSync(path.join(runtimeRoot, "vendor", "pi"), { recursive: true });
  fs.writeFileSync(path.join(runtimeRoot, "vendor", "pi", "broken.txt"), "broken");

  const previousRuntimeRoot = process.env.PI_DESKTOP_RUNTIME_ROOT;
  const previousBundledRoot = process.env.PI_DESKTOP_BUNDLED_ROOT;
  process.env.PI_DESKTOP_RUNTIME_ROOT = runtimeRoot;
  process.env.PI_DESKTOP_BUNDLED_ROOT = bundledRoot;
  const runtimePath = require.resolve("../tools/pi-runtime");
  const nodeRuntimePath = require.resolve("../tools/node-runtime");
  delete require.cache[runtimePath];
  delete require.cache[nodeRuntimePath];
  const runtime = require(runtimePath);

  t.after(() => {
    if (previousRuntimeRoot === undefined) delete process.env.PI_DESKTOP_RUNTIME_ROOT;
    else process.env.PI_DESKTOP_RUNTIME_ROOT = previousRuntimeRoot;
    if (previousBundledRoot === undefined) delete process.env.PI_DESKTOP_BUNDLED_ROOT;
    else process.env.PI_DESKTOP_BUNDLED_ROOT = previousBundledRoot;
    delete require.cache[runtimePath];
    delete require.cache[nodeRuntimePath];
    fs.rmSync(root, { recursive: true, force: true });
  });

  const result = runtime.installFromBundledSeed("0.0.0", { validate() {} });
  assert.deepEqual(result, {
    updated: true,
    version: "9.9.9",
    source: "bundled-seed",
    previous: "0.0.0",
  });
  assert.equal(fs.existsSync(path.join(runtimeRoot, "vendor", "pi", "broken.txt")), false);
  assert.equal(fs.readFileSync(path.join(runtimeRoot, "vendor", "pi", "dist", "cli.js"), "utf8"), "console.log('seed')");
});
