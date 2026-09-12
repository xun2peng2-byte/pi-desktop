"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const { runtimeRootForInstallation } = require("../src/main/runtime-root");

test("packaged runtimes are stable per installation and isolated between installations", () => {
  const userData = path.join(path.parse(process.cwd()).root, "users", "tester", "pi-desktop");
  const firstApp = path.join(path.parse(process.cwd()).root, "apps", "PI Desktop 1", "resources", "app");
  const secondApp = path.join(path.parse(process.cwd()).root, "apps", "PI Desktop 2", "resources", "app");
  const first = runtimeRootForInstallation(userData, firstApp);

  assert.equal(first, runtimeRootForInstallation(userData, path.join(firstApp, ".")));
  assert.notEqual(first, runtimeRootForInstallation(userData, secondApp));
  assert.equal(path.dirname(first), path.join(userData, "runtimes"));
  assert.match(path.basename(first), /^[a-f0-9]{16}$/);
  assert.equal(
    runtimeRootForInstallation(userData, firstApp, "win32"),
    runtimeRootForInstallation(userData, firstApp.toUpperCase(), "win32")
  );
});

test("packaged startup uses the installation runtime for Pi and a version-keyed compile cache", () => {
  const main = fs.readFileSync(path.join(__dirname, "..", "src", "main", "main.js"), "utf8");

  assert.match(main, /PI_DESKTOP_RUNTIME_ROOT \|\|= runtimeRootForInstallation\(app\.getPath\("userData"\), APP_ROOT\)/);
  // 编译缓存按「Node 版本 + pi 版本」共享（不跟安装路径走），旧目录启动后台回收。
  assert.match(main, /process\.env\.NODE_COMPILE_CACHE = resolveCompileCachePath\(\{/);
  assert.match(main, /pruneCompileCaches\(\{/);
  assert.doesNotMatch(main, /PI_DESKTOP_RUNTIME_ROOT \|\| app\.getPath\("userData"\)\n\s*\),\n\s*"compile-cache"/);
});
