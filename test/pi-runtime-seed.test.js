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

test("Pi runtime carries npm-hoisted dependencies into the vendored copy", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-runtime-hoisted-"));
  const write = (file, content = "{}") => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  };
  try {
    const hoisted = path.join(root, "pi-runtime", "node_modules");
    const piDir = path.join(root, "pi");
    write(path.join(hoisted, "@earendil-works", "pi-coding-agent", "package.json"));
    write(path.join(hoisted, "@earendil-works", "pi-ai", "package.json"), '{"version":"1.0.4"}');
    write(path.join(hoisted, "chalk", "package.json"), '{"version":"6.0.0"}');
    write(path.join(hoisted, "yaml", "package.json"), '{"version":"hoisted"}');
    write(path.join(hoisted, ".bin", "pi"));
    write(path.join(hoisted, ".package-lock.json"));
    // shrinkwrap 嵌套进包目录的同名依赖是 pi 指定的版本，不能被顶层覆盖
    write(path.join(piDir, "node_modules", "yaml", "package.json"), '{"version":"nested"}');

    const runtime = require("../tools/pi-runtime");
    assert.deepEqual(runtime.copyHoistedDeps(hoisted, piDir).sort(), ["@earendil-works/pi-ai", "chalk"]);
    const read = (...parts) => JSON.parse(fs.readFileSync(path.join(piDir, "node_modules", ...parts, "package.json"), "utf8"));
    assert.equal(read("@earendil-works", "pi-ai").version, "1.0.4");
    assert.equal(read("chalk").version, "6.0.0");
    assert.equal(read("yaml").version, "nested");
    assert.equal(fs.existsSync(path.join(piDir, "node_modules", "@earendil-works", "pi-coding-agent")), false);
    assert.equal(fs.existsSync(path.join(piDir, "node_modules", ".bin")), false);
    assert.equal(fs.existsSync(path.join(piDir, "node_modules", ".package-lock.json")), false);
    assert.deepEqual(runtime.copyHoistedDeps(path.join(root, "missing"), piDir), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
