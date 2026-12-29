"use strict";

const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const appDeps = require("../tools/app-deps");

function makeApp({ dependencies = {}, devDependencies = {}, lockfile = "", installedLockfile = null } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-app-deps-"));
  fs.writeFileSync(
    path.join(root, "package.json"),
    JSON.stringify({ name: "app", dependencies, devDependencies }, null, 2)
  );
  if (lockfile) fs.writeFileSync(path.join(root, "pnpm-lock.yaml"), lockfile);
  if (installedLockfile !== null) {
    fs.mkdirSync(path.join(root, "node_modules", ".pnpm"), { recursive: true });
    fs.writeFileSync(path.join(root, "node_modules", ".pnpm", "lock.yaml"), installedLockfile);
  }
  return root;
}

function installPackage(root, name) {
  const dir = path.join(root, "node_modules", ...name.split("/"));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name, version: "1.0.0" }));
}

function fakeSpawn({ code = 0, stderr = "", failWith = null, hang = false, onCall } = {}) {
  return (command, options) => {
    if (onCall) onCall(command, options);
    const proc = new EventEmitter();
    proc.stdout = new EventEmitter();
    proc.stderr = new EventEmitter();
    proc.kill = () => {};
    if (!hang) {
      setImmediate(() => {
        if (failWith) return proc.emit("error", new Error(failWith));
        if (stderr) proc.stderr.emit("data", stderr);
        proc.emit("exit", code);
      });
    }
    return proc;
  };
}

test("缺失的直接依赖会被识别（含 scoped 与 devDependencies）", () => {
  const root = makeApp({ dependencies: { "@xterm/xterm": "6.0.0", qrcode: "1.5.4" }, devDependencies: { eslint: "9.0.0" } });
  assert.deepEqual(appDeps.missingPackages(root), ["@xterm/xterm", "qrcode", "eslint"]);

  installPackage(root, "@xterm/xterm");
  installPackage(root, "qrcode");
  installPackage(root, "eslint");
  assert.deepEqual(appDeps.missingPackages(root), []);
  assert.equal(appDeps.dependenciesOutOfDate(root), null);
});

test("缺依赖时给出可读原因，新增依赖后同一目录转为最新", () => {
  const root = makeApp({ dependencies: { "node-pty": "1.1.0" } });
  assert.match(appDeps.dependenciesOutOfDate(root), /缺少依赖：node-pty/);
  installPackage(root, "node-pty");
  assert.equal(appDeps.dependenciesOutOfDate(root), null);
});

test("pnpm 记录的 lockfile 与项目不一致才算变化，CRLF 差异不算", () => {
  const same = makeApp({ lockfile: "lockfileVersion: '9.0'\nimporters:\n  .: {}\n", installedLockfile: "lockfileVersion: '9.0'\r\nimporters:\r\n  .: {}\r\n" });
  assert.equal(appDeps.lockfileChanged(same), false);
  assert.equal(appDeps.dependenciesOutOfDate(same), null);

  const changed = makeApp({ lockfile: "lockfileVersion: '9.0'\n", installedLockfile: "lockfileVersion: '9.0'\n  extra: 1\n" });
  assert.equal(appDeps.lockfileChanged(changed), true);
  assert.match(appDeps.dependenciesOutOfDate(changed), /pnpm-lock\.yaml/);

  const noRecord = makeApp({ lockfile: "lockfileVersion: '9.0'\n" });
  assert.equal(appDeps.lockfileChanged(noRecord), false);
});

test("包管理器按 lockfile 选择，安装命令与工作目录正确", async () => {
  const pnpmRoot = makeApp({ lockfile: "lockfileVersion: '9.0'\n" });
  assert.equal(appDeps.packageManager(pnpmRoot), "pnpm");
  const npmRoot = makeApp({});
  assert.equal(appDeps.packageManager(npmRoot), "npm");

  const calls = [];
  const result = await appDeps.installDependencies(pnpmRoot, {
    stdio: "pipe",
    spawn: fakeSpawn({ onCall: (command, options) => calls.push({ command, cwd: options.cwd }) }),
  });
  assert.deepEqual(result, { ok: true, command: "pnpm install", error: null });
  assert.deepEqual(calls, [{ command: "pnpm install", cwd: pnpmRoot }]);
});

test("安装失败返回最后一行输出，异常与超时也有可读错误", async () => {
  const root = makeApp({ lockfile: "lockfileVersion: '9.0'\n" });

  const failed = await appDeps.installDependencies(root, {
    stdio: "pipe",
    spawn: fakeSpawn({ code: 1, stderr: "ERR_PNPM_FETCH_404\nNo matching version found" }),
  });
  assert.equal(failed.ok, false);
  assert.equal(failed.error, "No matching version found");

  const crashed = await appDeps.installDependencies(root, {
    stdio: "pipe",
    spawn: fakeSpawn({ failWith: "spawn pnpm ENOENT" }),
  });
  assert.equal(crashed.ok, false);
  assert.match(crashed.error, /ENOENT/);

  const hung = await appDeps.installDependencies(root, { stdio: "pipe", timeoutMs: 20, spawn: fakeSpawn({ hang: true }) });
  assert.equal(hung.ok, false);
  assert.match(hung.error, /安装超时/);
});

test("没有 package.json 时不误报", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-app-deps-"));
  assert.deepEqual(appDeps.missingPackages(root), []);
  assert.equal(appDeps.dependenciesOutOfDate(root), null);
});
