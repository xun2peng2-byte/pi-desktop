"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const {
  prunePackagedBundle,
  verifyPackagedBundle,
} = require("../tools/package-prune");
const {
  nativeUsageParserDir,
  nativeUsageParserPath,
  verifyNativeUsageParserBundle,
} = require("../src/main/usage-native");

function write(file, contents = "x") {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, contents);
}

function fixture(t) {
  const bundleRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-package-prune-"));
  const appDir = path.join(bundleRoot, "resources", "app");
  const ptyRoot = path.join(appDir, "node_modules", "node-pty");
  const target = `${process.platform}-${process.arch}`;
  write(path.join(ptyRoot, "lib", "index.js"));
  write(path.join(ptyRoot, "prebuilds", target, "pty.node"));
  write(path.join(ptyRoot, "prebuilds", target, "pty.pdb"), "debug");
  write(path.join(ptyRoot, "prebuilds", "other-arch", "pty.node"));
  write(path.join(ptyRoot, "src", "unixTerminal.ts"));
  write(path.join(appDir, "node_modules", "@xterm", "xterm", "lib", "xterm.js"));
  write(path.join(appDir, "node_modules", "@xterm", "xterm", "lib", "xterm.js.map"));
  write(path.join(appDir, "vendor", "pi", "dist", "cli.js"));
  write(path.join(appDir, "vendor", "pi", "dist", "cli.js.map"));
  write(path.join(appDir, "vendor", "pi", "docs", "api.md"));
  write(path.join(appDir, "vendor", "pi", "examples", "sample.js"));
  write(path.join(appDir, "vendor", "node", "win-x64", "node", "node.exe"));
  write(path.join(appDir, "vendor", "node", "win-x64", "node", "node_modules", "npm", "index.js.map"));
  write(path.join(appDir, "vendor", "node", "win-x64", "node", "node_modules", "corepack", "dist.js"));
  write(path.join(appDir, "vendor", "node", "win-x64", "node", "lib", "node_modules", "corepack", "dist", "corepack.js"));
  fs.mkdirSync(path.join(appDir, "vendor", "node", "win-x64", "node", "bin"), { recursive: true });
  write(path.join(appDir, "vendor", "node", "win-x64", "node", "bin", "corepack"), "shim");
  write(path.join(appDir, "vendor", "node", "win-x64", "node", "include", "node", "v8.h"));
  write(path.join(appDir, "vendor", "node", "win-x64", "node", "share", "doc", "node", "README.md"));
  write(path.join(appDir, "vendor", "node", "win-x64", "node", "CHANGELOG.md"));
  write(path.join(appDir, "vendor", "node", "win-x64", "node", "lib", "node_modules", "npm", "bin", "npm-cli.js"));
  write(path.join(appDir, "tools", "pi-runtime-worker.js"));
  const sshRuntime = path.join(appDir, "runtime", "ssh", `${process.platform}-${process.arch}`);
  for (const executable of process.platform === "win32" ? ["sshpass.exe", "ssh.exe", "sftp.exe"] : ["sshpass"]) {
    write(path.join(sshRuntime, executable));
  }
  write(path.join(appDir, "assets", "pi-runtime-v0.1.0-win32-x64.tar.gz"));
  const localeRoot = process.platform === "darwin"
    ? path.join(bundleRoot, "Contents", "Frameworks", "Electron Framework.framework", "Versions", "A", "Resources")
    : path.join(bundleRoot, "locales");
  const localeNames = process.platform === "darwin"
    ? ["en.lproj", "zh_CN.lproj", "fr.lproj"]
    : ["en-US.pak", "zh-CN.pak", "fr.pak"];
  for (const name of localeNames) write(path.join(localeRoot, name));
  t.after(() => fs.rmSync(bundleRoot, { recursive: true, force: true }));
  return { appDir, bundleRoot, localeNames, localeRoot, ptyRoot, target };
}

test("package pruning keeps only current runtime artifacts", (t) => {
  const { appDir, bundleRoot, localeNames, localeRoot, ptyRoot, target } = fixture(t);
  const report = prunePackagedBundle({ appDir, bundleRoot });

  assert.ok(report.removedBytes > 0);
  assert.ok(fs.existsSync(path.join(ptyRoot, "prebuilds", target, "pty.node")));
  assert.equal(fs.existsSync(path.join(ptyRoot, "prebuilds", target, "pty.pdb")), false);
  assert.equal(fs.existsSync(path.join(ptyRoot, "prebuilds", "other-arch")), false);
  assert.equal(fs.existsSync(path.join(ptyRoot, "src")), false);
  assert.equal(fs.existsSync(path.join(appDir, "vendor", "pi", "docs")), false);
  assert.equal(fs.existsSync(path.join(appDir, "vendor", "node", "win-x64", "node", "node_modules", "corepack")), false);
  assert.throws(
    () => fs.lstatSync(path.join(appDir, "vendor", "node", "win-x64", "node", "bin", "corepack")),
    (error) => error.code === "ENOENT",
  );
  assert.equal(fs.existsSync(path.join(appDir, "vendor", "node", "win-x64", "node", "node_modules", "npm", "index.js.map")), false);
  assert.equal(fs.existsSync(path.join(appDir, "vendor", "node", "win-x64", "node", "include")), false);
  assert.equal(fs.existsSync(path.join(appDir, "vendor", "node", "win-x64", "node", "share")), false);
  assert.equal(fs.existsSync(path.join(appDir, "vendor", "node", "win-x64", "node", "CHANGELOG.md")), false);
  assert.equal(
    fs.existsSync(path.join(appDir, "vendor", "node", "win-x64", "node", "lib", "node_modules", "npm", "bin", "npm-cli.js")),
    true,
    "npm 本体要留给 pi 运行时更新"
  );
  assert.equal(fs.existsSync(path.join(localeRoot, localeNames[2])), false);
});

test("packaged bundle verification rejects duplicate offline Pi payloads", (t) => {
  const { appDir, bundleRoot } = fixture(t);
  prunePackagedBundle({ appDir, bundleRoot });
  assert.throws(() => verifyPackagedBundle({ appDir, bundleRoot }), /重复 Pi 离线包/);

  fs.rmSync(path.join(appDir, "assets", "pi-runtime-v0.1.0-win32-x64.tar.gz"));
  assert.equal(verifyPackagedBundle({ appDir, bundleRoot }), true);
});

test("packaged bundle verification rejects the development publisher", (t) => {
  const { appDir, bundleRoot } = fixture(t);
  prunePackagedBundle({ appDir, bundleRoot });
  fs.rmSync(path.join(appDir, "assets", "pi-runtime-v0.1.0-win32-x64.tar.gz"));
  write(path.join(appDir, "src", "main", "site-publisher.js"));

  assert.throws(() => verifyPackagedBundle({ appDir, bundleRoot }), /开发版发布文件/);
});

test("packaged verification allows missing Rust worker but rejects partial worker directories", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-native-package-"));
  const appDir = path.join(root, "resources", "app");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  assert.deepEqual(verifyNativeUsageParserBundle({ appRoot: appDir }), { available: false, missing: true });
  fs.mkdirSync(nativeUsageParserDir(appDir), { recursive: true });
  fs.writeFileSync(nativeUsageParserPath(appDir), "partial");
  assert.throws(() => verifyNativeUsageParserBundle({ appRoot: appDir }), /SOURCE\.json/);
});

test("pi 依赖里的类型声明与包文档一并裁剪", (t) => {
  const { appDir } = fixture(t);
  write(path.join(appDir, "vendor", "pi", "node_modules", "openai", "index.d.ts"));
  write(path.join(appDir, "vendor", "pi", "node_modules", "openai", "index.d.mts"));
  write(path.join(appDir, "vendor", "pi", "node_modules", "openai", "index.js"));
  write(path.join(appDir, "vendor", "pi", "node_modules", "openai", "README.md"));
  write(path.join(appDir, "vendor", "pi", "node_modules", "openai", "CHANGELOG.md"));
  write(path.join(appDir, "vendor", "pi", "node_modules", "openai", "LICENSE"));
  write(path.join(appDir, "vendor", "pi", "node_modules", "openai", "src", "index.ts"));

  prunePackagedBundle({ appDir, bundleRoot: path.dirname(appDir) });

  const openai = path.join(appDir, "vendor", "pi", "node_modules", "openai");
  assert.equal(fs.existsSync(path.join(openai, "index.d.ts")), false);
  assert.equal(fs.existsSync(path.join(openai, "index.d.mts")), false);
  assert.equal(fs.existsSync(path.join(openai, "README.md")), false);
  assert.equal(fs.existsSync(path.join(openai, "CHANGELOG.md")), false);
  assert.equal(fs.existsSync(path.join(openai, "index.js")), true);
  assert.equal(fs.existsSync(path.join(openai, "LICENSE")), true);
  assert.equal(fs.existsSync(path.join(openai, "src", "index.ts")), true, "运行时代码不动");
});

test("新版 runtime/pi 与 runtime/node 执行同样的裁剪与内容验收", (t) => {
  const { appDir, bundleRoot } = fixture(t);
  for (const name of ["pi", "node"]) {
    fs.renameSync(path.join(appDir, "vendor", name), path.join(appDir, "runtime", name));
  }
  prunePackagedBundle({ appDir, bundleRoot });
  fs.rmSync(path.join(appDir, "assets", "pi-runtime-v0.1.0-win32-x64.tar.gz"));
  assert.equal(fs.existsSync(path.join(appDir, "runtime", "pi", "dist", "cli.js")), true);
  assert.equal(fs.existsSync(path.join(appDir, "runtime", "pi", "docs")), false);
  assert.equal(verifyPackagedBundle({ appDir, bundleRoot }), true);
});
