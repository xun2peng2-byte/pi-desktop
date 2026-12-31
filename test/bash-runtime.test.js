"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const bashRuntime = require("../src/main/bash-runtime");
const bundler = require("../tools/bash-runtime");

const PLATFORM = `${process.platform}-${process.arch}`;
const BASH_NAME = process.platform === "win32" ? "bash.exe" : "bash";

function makeRuntimeRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-bash-runtime-"));
  const bashDir = path.join(root, "runtime", "bash", PLATFORM, "usr", "bin");
  fs.mkdirSync(bashDir, { recursive: true });
  fs.writeFileSync(path.join(bashDir, BASH_NAME), "");
  fs.mkdirSync(path.join(root, "runtime", "bash", PLATFORM, "mingw64", "bin"), { recursive: true });
  return root;
}

test("没有内置运行时则明确报告不可用", () => {
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), "pi-bash-empty-"));
  const result = bashRuntime.resolveBashRuntime({ appRoot: empty, env: {} });
  assert.equal(result.available, false);
  assert.match(result.reason, /没有内置 bash 运行时/);
  fs.rmSync(empty, { recursive: true, force: true });
});

test("解析 runtime/ 下的打包形态", () => {
  const appRoot = makeRuntimeRoot();
  const expected = path.join(appRoot, "runtime", "bash", PLATFORM, "usr", "bin", BASH_NAME);
  const result = bashRuntime.resolveBashRuntime({ appRoot, env: {} });
  assert.equal(result.available, true);
  assert.equal(result.bashPath, expected);
  assert.equal(result.root, path.join(appRoot, "runtime", "bash", PLATFORM));
  assert.ok(result.pathEntries.includes(path.join(result.root, "mingw64", "bin")));
  fs.rmSync(appRoot, { recursive: true, force: true });
});

test("解析 vendor/ 下的开发形态", () => {
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-bash-vendor-"));
  const bashDir = path.join(appRoot, "vendor", "bash", PLATFORM, "usr", "bin");
  fs.mkdirSync(bashDir, { recursive: true });
  fs.writeFileSync(path.join(bashDir, BASH_NAME), "");
  const result = bashRuntime.resolveBashRuntime({ appRoot, env: {} });
  assert.equal(result.available, true);
  assert.match(result.bashPath, /vendor[\\/]bash/);
  fs.rmSync(appRoot, { recursive: true, force: true });
});

test("PI_DESKTOP_BASH_PATH 是最高优先级", () => {
  const explicit = path.join(os.tmpdir(), `pi-explicit-${process.pid}`, BASH_NAME);
  const appRoot = makeRuntimeRoot();
  const env = { PI_DESKTOP_BASH_PATH: explicit };
  const result = bashRuntime.resolveBashRuntime({
    appRoot,
    env,
    existsSync: (file) => file === explicit || fs.existsSync(file),
  });
  assert.equal(result.bashPath, explicit);
  fs.rmSync(appRoot, { recursive: true, force: true });
});

test("environment() 下发路径并把内置目录前置到 PATH", () => {
  const appRoot = makeRuntimeRoot();
  const key = process.platform === "win32" ? "Path" : "PATH";
  const env = { [key]: "C:\\existing" };
  const result = bashRuntime.environment({ appRoot, env });
  assert.equal(result[key].startsWith(result.PI_DESKTOP_BASH_ROOT), true);
  assert.equal(result[key].endsWith("C:\\existing"), true);
  assert.equal(result.PI_DESKTOP_BASH_PATH, path.join(result.PI_DESKTOP_BASH_ROOT, "usr", "bin", BASH_NAME));
  fs.rmSync(appRoot, { recursive: true, force: true });
});

test("environment() 不重复插入已在 PATH 里的目录", () => {
  const appRoot = makeRuntimeRoot();
  const root = path.join(appRoot, "runtime", "bash", PLATFORM);
  const entries = ["usr/bin", "mingw64/bin", "cmd"].map((dir) => path.join(root, ...dir.split("/")));
  const env = { PATH: [...entries, "/existing"].join(path.delimiter) };
  const result = bashRuntime.environment({ appRoot, env });
  assert.equal(result.PATH, undefined);
  assert.equal(result.PI_DESKTOP_BASH_ROOT, root);
  fs.rmSync(appRoot, { recursive: true, force: true });
});

test("PATH 去重跟随注入的 platform，而不是宿主平台", () => {
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-bash-platform-"));
  const root = path.join(appRoot, "runtime", "bash", "win32-x64");
  const bashDir = path.join(root, "usr", "bin");
  fs.mkdirSync(bashDir, { recursive: true });
  fs.writeFileSync(path.join(bashDir, "bash.exe"), "");
  // Windows 语义下大小写不敏感：这份 PATH 已经包含内置目录，不应再插一遍
  const env = {
    Path: ["usr/bin", "mingw64/bin", "cmd"]
      .map((dir) => path.join(root, ...dir.split("/")).toUpperCase())
      .join(path.delimiter),
  };

  const result = bashRuntime.environment({ appRoot, platform: "win32", arch: "x64", env });
  assert.equal(result.Path, undefined, "大小写不同也算已在 PATH 里");
  assert.equal(result.PI_DESKTOP_BASH_PATH, path.join(bashDir, "bash.exe"));
  fs.rmSync(appRoot, { recursive: true, force: true });
});

test("默认 platformDirName 与打包目录一致", () => {
  assert.equal(bashRuntime.platformDirName(), PLATFORM);
  assert.equal(bundler.platformDirName(), PLATFORM);
});

test("bundler 只在生成了运行时后才报告就绪", () => {
  const ready = bundler.isReady();
  assert.equal(typeof ready, "boolean");
  if (ready) {
    assert.ok(fs.existsSync(bundler.bashPath()));
    assert.ok(fs.existsSync(bundler.gitPath()));
  }
});

test("Windows 打包工具只补充进程 PATH，保留已安装工具的顺序", () => {
  const env = { Path: "C:\\Windows;D:\\Git\\cmd" };
  bashRuntime.appendToolPaths(env, ["d:\\git\\CMD", "D:\\软件 目录\\node", "D:\\软件 目录\\node"]);
  assert.deepEqual(env, { Path: "C:\\Windows;D:\\Git\\cmd;D:\\软件 目录\\node" });
});
