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
  write(path.join(appDir, "tools", "pi-runtime-worker.js"));
  const sshRuntime = path.join(appDir, "runtime", "ssh", `${process.platform}-${process.arch}`);
  for (const executable of process.platform === "win32" ? ["sshpass.exe", "ssh.exe", "sftp.exe"] : ["sshpass"]) {
    write(path.join(sshRuntime, executable));
  }
  write(path.join(appDir, "assets", "pi-runtime-v0.1.0-win32-x64.tar.gz"));
  write(path.join(bundleRoot, "locales", "en-US.pak"));
  write(path.join(bundleRoot, "locales", "zh-CN.pak"));
  write(path.join(bundleRoot, "locales", "fr.pak"));
  t.after(() => fs.rmSync(bundleRoot, { recursive: true, force: true }));
  return { appDir, bundleRoot, ptyRoot, target };
}

test("package pruning keeps only current runtime artifacts", (t) => {
  const { appDir, bundleRoot, ptyRoot, target } = fixture(t);
  const report = prunePackagedBundle({ appDir, bundleRoot });

  assert.ok(report.removedBytes > 0);
  assert.ok(fs.existsSync(path.join(ptyRoot, "prebuilds", target, "pty.node")));
  assert.equal(fs.existsSync(path.join(ptyRoot, "prebuilds", target, "pty.pdb")), false);
  assert.equal(fs.existsSync(path.join(ptyRoot, "prebuilds", "other-arch")), false);
  assert.equal(fs.existsSync(path.join(ptyRoot, "src")), false);
  assert.equal(fs.existsSync(path.join(appDir, "vendor", "pi", "docs")), false);
  assert.equal(fs.existsSync(path.join(appDir, "vendor", "node", "win-x64", "node", "node_modules", "corepack")), false);
  assert.equal(fs.existsSync(path.join(appDir, "vendor", "node", "win-x64", "node", "node_modules", "npm", "index.js.map")), false);
  assert.equal(fs.existsSync(path.join(bundleRoot, "locales", "fr.pak")), false);
});

test("packaged bundle verification rejects duplicate offline Pi payloads", (t) => {
  const { appDir, bundleRoot } = fixture(t);
  prunePackagedBundle({ appDir, bundleRoot });
  assert.throws(() => verifyPackagedBundle({ appDir, bundleRoot }), /重复 Pi 离线包/);

  fs.rmSync(path.join(appDir, "assets", "pi-runtime-v0.1.0-win32-x64.tar.gz"));
  assert.equal(verifyPackagedBundle({ appDir, bundleRoot }), true);
});
