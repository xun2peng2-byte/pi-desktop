"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const health = require("../tools/runtime-health-cache");
const { includeAppDependency, includeNodeFile, includePiFile, pruneElectronLocales } = require("../tools/package-prune");

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(process.env.PI_TEST_ROOT || os.tmpdir(), "pi-package-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("runtime readiness expires with the clock, changes inside dependencies and a missing manifest", t => {
  const root = fixture(t);
  const modules = path.join(root, "node_modules");
  const dir = path.join(modules, "pi", "dist");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "index.js");
  const manifest = path.join(root, "package.json");
  const stamp = path.join(root, "cache", "check.json");
  const inputs = [modules, manifest];
  fs.writeFileSync(file, "v1");
  fs.writeFileSync(manifest, "{}");
  assert.equal(health.isFresh(stamp, inputs, 1000, 1), false);
  assert.equal(health.write(stamp, inputs, 100), true);
  assert.equal(health.isFresh(stamp, inputs, 1000, 99), false);
  assert.equal(health.isFresh(stamp, inputs, 1000, 150), true);
  assert.equal(health.isFresh(stamp, inputs, 1000, 1101), false);
  fs.writeFileSync(file, "v2");
  fs.utimesSync(file, 50, 50);
  assert.equal(health.isFresh(stamp, inputs, 1000, 200), false);
  assert.equal(health.write(stamp, inputs, 200), true);
  fs.unlinkSync(manifest);
  assert.equal(health.isFresh(stamp, inputs, 1000, 201), false);
});

test("pack filters remove non-target binaries and development files without removing the runtime", () => {
  const target = process.platform + "-" + process.arch;
  assert.equal(includeAppDependency("node-pty/prebuilds/" + target, target), true);
  assert.equal(includeAppDependency("node-pty/prebuilds/other", "other"), false);
  assert.equal(includeAppDependency("@xterm/xterm/src", "src"), false);
  assert.equal(includeAppDependency("@xterm/xterm/lib/xterm.js", "xterm.js"), true);
  assert.equal(includePiFile("docs", "docs"), false);
  assert.equal(includePiFile("node_modules/pi/dist/index.d.ts", "index.d.ts"), false);
  assert.equal(includePiFile("node_modules/pi/dist/index.js", "index.js"), true);
  assert.equal(includePiFile("node_modules/pi/LICENSE", "LICENSE"), true);
  assert.equal(includeNodeFile("include", "include"), false);
  assert.equal(includeNodeFile("bin/node", "node"), true);
  assert.equal(includeNodeFile("node_modules/npm/bin/npm-cli.js", "npm-cli.js"), true);
});

test("macOS and Windows retain both UI languages and non-locale framework resources", t => {
  const root = fixture(t);
  const mac = path.join(root, "Contents/Frameworks/Electron Framework.framework/Versions/A/Resources");
  const win = path.join(root, "locales");
  fs.mkdirSync(win);
  fs.mkdirSync(mac, { recursive: true });
  for (const name of ["zh_CN.lproj", "en.lproj", "fr.lproj"]) fs.mkdirSync(path.join(mac, name));
  fs.writeFileSync(path.join(mac, "resources.pak"), "");
  for (const name of ["en-US.pak", "zh-CN.pak", "fr.pak"]) fs.writeFileSync(path.join(win, name), "");
  pruneElectronLocales(root, { platform: "darwin" });
  pruneElectronLocales(root, { platform: "win32" });
  assert.deepEqual(fs.readdirSync(mac).sort(), ["en.lproj", "resources.pak", "zh_CN.lproj"]);
  assert.deepEqual(fs.readdirSync(win).sort(), ["en-US.pak", "zh-CN.pak"]);
});

test("pack combines desktop tool factories while keeping the provider, SSH and shared JS files", t => {
  const root = fixture(t);
  const dir = path.join(root, "src/main/extensions");
  fs.cpSync(path.resolve(__dirname, "../src/main/extensions"), dir, { recursive: true });
  require("../tools/pack").bundleDesktopTools(root);
  const packed = fs.readFileSync(path.join(dir, "desktop.ts"), "utf8");
  assert.match(packed, /desktop-branches/);
  assert.match(packed, /tool-policy\.js/);
  assert.equal(fs.existsSync(path.join(dir, "tool-policy.js")), true);
  assert.equal(fs.existsSync(path.join(dir, "desktop-integration.ts")), false);
  assert.equal(fs.existsSync(path.join(dir, "chatgpt.ts")), true);
  assert.equal(fs.existsSync(path.join(dir, "ssh-assistant-tools.ts")), true);
});

test("portable Git uses identical bytes after parallel first launch, warm launch and repair",
  { skip: process.platform !== "win32" }, async t => {
    const { archiveBash } = require("../tools/bash-runtime");
    const { prepareBash } = require("../tools/prepare-bash");
    const root = fixture(t);
    const source = path.join(root, "source");
    const runtime = path.join(root, "runtime");
    const profile = path.join(root, "profile");
    fs.mkdirSync(runtime);
    const bytes = Buffer.alloc(100000, 33);
    for (const name of ["usr/bin/bash.exe", "usr/bin/sh.exe", "mingw64/bin/git.exe", "SOURCE.json"]) {
      const file = path.join(source, name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, name.includes("usr/") ? bytes : name);
    }
    const archive = path.join(runtime, "git-bash.tar.zst");
    const bash = await archiveBash(source, archive);
    assert.equal(bash.files, 4);
    assert.equal(bash.links.length, 1);
    fs.writeFileSync(path.join(runtime, "bundle.json"), JSON.stringify({ bash }));
    const open = () => prepareBash(root, profile);
    const [a, b] = await Promise.all([open(), open()]);
    assert.equal(a, b);
    const sh = path.join(path.dirname(a), "sh.exe");
    assert.deepEqual(fs.readFileSync(sh), bytes);
    fs.unlinkSync(sh);
    assert.equal(await open(), a);
    assert.deepEqual(fs.readFileSync(sh), bytes);
    assert.deepEqual(fs.readdirSync(path.join(profile, "bash")), [path.basename(path.resolve(a, "../../.."))]);
    fs.appendFileSync(archive, "corrupted");
    assert.equal(await open(), a);
    await assert.rejects(prepareBash(root, path.join(root, "new-profile")), /校验失败/);
  });
