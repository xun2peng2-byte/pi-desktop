"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const cache = require("../tools/runtime-health-cache");

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-runtime-health-"));
  const stamp = path.join(dir, "health.json");
  const runtime = path.join(dir, "node.exe");
  const cli = path.join(dir, "cli.js");
  fs.writeFileSync(runtime, "runtime-v1");
  fs.writeFileSync(cli, "cli-v1");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { stamp, files: [runtime, cli], runtime, cli };
}

test("runtime health cache accepts only a fresh unchanged fingerprint", (t) => {
  const { stamp, files } = fixture(t);
  const now = 1_000_000;

  assert.equal(cache.write(stamp, files, now), true);
  assert.equal(cache.isFresh(stamp, files, 60_000, now + 59_999), true);
  assert.equal(cache.isFresh(stamp, files, 60_000, now + 60_001), false);
  assert.equal(cache.isFresh(stamp, files, 60_000, now - 1), false);
});

test("runtime health cache misses when a tracked file changes", (t) => {
  const { stamp, files, cli } = fixture(t);
  const now = Date.now();
  cache.write(stamp, files, now);

  fs.appendFileSync(cli, "-changed");
  assert.equal(cache.isFresh(stamp, files, 60_000, now + 1), false);
});

test("runtime health cache treats corrupt or incomplete state as a miss", (t) => {
  const { stamp, files } = fixture(t);

  assert.equal(cache.isFresh(stamp, files, 60_000), false);
  fs.writeFileSync(stamp, "{not-json");
  assert.equal(cache.isFresh(stamp, files, 60_000), false);
  fs.writeFileSync(stamp, JSON.stringify({ checkedAt: Date.now() }));
  assert.equal(cache.isFresh(stamp, files, 60_000), false);
});

test("application startup keeps validation cached and starts the window before background services", () => {
  const root = path.join(__dirname, "..");
  const launcher = fs.readFileSync(path.join(root, "tools", "start.js"), "utf8");
  const lifecycle = fs.readFileSync(path.join(root, "src", "main", "app-lifecycle.js"), "utf8");

  assert.match(launcher, /ensureHealthyVendored\(\{ useCachedCheck: true \}\)/);
  assert.ok(lifecycle.indexOf("createWindow()") < lifecycle.indexOf("await preparePiRuntime()"));
  assert.ok(lifecycle.indexOf("await preparePiRuntime()") < lifecycle.indexOf("await startAgentBridges()"));
  assert.ok(lifecycle.indexOf("await startAgentBridges()") < lifecycle.indexOf("prepareProject(startupCwd)"));
  assert.match(lifecycle, /startupWarmup\.then\(\(\) => setTimeout\(\(\) => \{[\s\S]*piMaintenance\.ensureAndUpdate\(\)/);
  assert.doesNotMatch(lifecycle, /require\([^\n]*pi-runtime\.js[^\n]*\)[\s\S]{0,200}ensureHealthyVendored/);
});

test("CDP automation is silent unless a visible window is requested", () => {
  const root = path.join(__dirname, "..");
  const main = fs.readFileSync(path.join(root, "src", "main", "main.js"), "utf8");
  const lifecycle = fs.readFileSync(path.join(root, "src", "main", "app-lifecycle.js"), "utf8");
  const source = `${main}\n${lifecycle}`;

  assert.match(source, /--remote-debugging-port/);
  assert.match(source, /--show-window/);
  assert.match(source, /show: !SILENT_TEST/);
  assert.match(source, /app\.setActivationPolicy\("accessory"\)/);
  assert.match(source, /processRef\.platform === "darwin" && silentTest\) app\.hide\(\)/);
});
