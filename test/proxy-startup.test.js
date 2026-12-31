"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { applyProcessProxy, clearProcessProxy } = require("../src/main/system-proxy");
const { createStartupState, startAppLifecycle } = require("../src/main/app-lifecycle");

test("Node preloads the proxy once from a path with spaces and backslashes", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "PI Desktop "));
  // On POSIX include a literal backslash so the Node option parser is still exercised.
  const preloadPath = path.join(dir, process.platform === "win32" ? "system-proxy.js" : "src\\system-proxy.js");
  const original = process.env.NODE_OPTIONS;
  t.after(() => {
    clearProcessProxy();
    if (original === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = original;
    fs.rmSync(preloadPath, { force: true });
    fs.rmdirSync(dir);
  });
  fs.writeFileSync(preloadPath, `require(${JSON.stringify(require.resolve("../src/main/system-proxy"))});`);
  process.env.NODE_OPTIONS = "--no-warnings";
  applyProcessProxy("http://127.0.0.1:7890", { preloadPath });
  const options = process.env.NODE_OPTIONS;
  applyProcessProxy("http://127.0.0.1:7890", { preloadPath });
  assert.equal(process.env.NODE_OPTIONS, options);
  assert.match(options, /^--no-warnings --require /);
  const child = spawnSync(process.execPath, ["-e", "console.log(globalThis.fetch.__piDesktopProxy)"], {
    encoding: "utf8", windowsHide: true, timeout: 10000,
  });
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stdout.trim(), "true");
  clearProcessProxy();
  assert.equal(process.env.NODE_OPTIONS, "--no-warnings");
});

for (const count of [0, 2]) {
  test(`startup failure reports only the ${count} pending sessions`, async () => {
    const startup = createStartupState();
    const sessions = Array.from({ length: count }, (_, index) => ({ cwd: "work", file: `${index}.jsonl` }));
    const recovery = await new Promise((resolve) => {
      startAppLifecycle({
        app: { whenReady: () => Promise.resolve(), on() {} },
        startup, silentTest: true, processRef: { env: {}, platform: "win32" },
        createWindow() {}, configureSystemProxy() {}, resolveStartupCwd() {}, smokeLog() {},
        restartRecoveryStore: { take: () => sessions },
        preparePiRuntime: async () => { throw new Error("runtime unavailable"); },
        sendToRenderer: (_channel, event) => resolve(event),
      });
    });
    assert.match(startup.startupWarnings[0], /runtime unavailable/);
    assert.deepEqual(recovery.restored, []);
    assert.deepEqual(recovery.failed.map(({ file }) => file), sessions.map(({ file }) => file));
  });
}
