"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const test = require("node:test");

const { copyRuntimeDependencies, verifyPackagedPiRuntime } = require("../tools/pack");
const { pruneRuntimeDependencies, prunePiSeed } = require("../tools/package-prune");

function assertQrRuntime(modules, appDir) {
  const qr = spawnSync(
    process.execPath,
    ["-e", "require(process.argv[1]).toDataURL('https://example.test',{margin:4,width:320}).then((value)=>process.exit(value.startsWith('data:image/png;base64,')?0:1))", path.join(modules, "qrcode")],
    { cwd: appDir, env: process.env, encoding: "utf8", timeout: 10000 }
  );
  assert.equal(qr.status, 0, qr.stderr || `QR runtime smoke exited ${qr.status}`);
}

test("pack copies and executes the pruned native PTY runtime", (t) => {
  const appDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-pack-deps-"));
  t.after(() => fs.rmSync(appDir, { recursive: true, force: true }));

  copyRuntimeDependencies(appDir);
  pruneRuntimeDependencies(appDir);

  const modules = path.join(appDir, "node_modules");
  assert.ok(fs.existsSync(path.join(modules, "@xterm", "xterm", "lib", "xterm.js")));
  assert.ok(fs.existsSync(path.join(modules, "@xterm", "xterm", "css", "xterm.css")));
  assert.ok(fs.existsSync(path.join(modules, "@xterm", "addon-fit", "lib", "addon-fit.js")));
  assert.ok(fs.existsSync(path.join(modules, "node-pty", "lib", "index.js")));
  assert.ok(fs.existsSync(path.join(modules, "qrcode", "lib", "core", "qrcode.js")));

  const nativeRoot = path.join(modules, "node-pty", "prebuilds", `${process.platform}-${process.arch}`);
  assert.ok(fs.existsSync(nativeRoot), `missing native PTY directory: ${nativeRoot}`);
  assert.ok(fs.readdirSync(nativeRoot, { recursive: true }).some((file) => String(file).endsWith(".node")));
  const otherPrebuilds = fs.readdirSync(path.join(modules, "node-pty", "prebuilds"));
  assert.deepEqual(otherPrebuilds, [`${process.platform}-${process.arch}`]);
  assert.equal(
    fs.readdirSync(modules, { recursive: true }).some((file) => String(file).endsWith(".pdb")),
    false
  );
  assert.ok(fs.existsSync(path.join(modules, "node-pty", "THIRD_PARTY_LICENSES", "winpty-LICENSE")));

  const shell = process.platform === "win32" ? process.env.ComSpec || "cmd.exe" : "/bin/sh";
  const args = process.platform === "win32" ? ["/d", "/s", "/c", "echo prune-ok"] : ["-c", "echo prune-ok"];
  const script = [
    "const pty=require(process.argv[1]);",
    "const shell=process.argv[2];",
    "const args=JSON.parse(process.argv[3]);",
    "const terminal=pty.spawn(shell,args,{cwd:process.cwd(),env:process.env,cols:80,rows:24});",
    "terminal.onData((chunk)=>process.stdout.write(chunk));",
    "terminal.onExit(()=>process.exit(0));",
    "setTimeout(()=>process.exit(2),8000);",
  ].join("");
  const smoke = spawnSync(
    process.execPath,
    ["-e", script, path.join(modules, "node-pty"), shell, JSON.stringify(args)],
    { cwd: appDir, env: process.env, encoding: "utf8", timeout: 10000 }
  );
  assert.equal(smoke.status, 0, smoke.stderr || `PTY smoke exited ${smoke.status}`);
  assert.match(smoke.stdout, /prune-ok/);

  assertQrRuntime(modules, appDir);
});

test("pack validates a standalone Pi seed and rejects a missing cross-spawn dependency", (t) => {
  const appDir = fs.mkdtempSync(path.join(process.env.PI_TEST_ROOT || os.tmpdir(), "pi-pack-rpc-"));
  t.after(() => fs.rmSync(appDir, { recursive: true, force: true }));
  const root = path.join(__dirname, "..");
  for (const relative of ["vendor/pi", "src", "tools"]) {
    fs.cpSync(path.join(root, relative), path.join(appDir, relative), { recursive: true, dereference: true });
  }
  copyRuntimeDependencies(appDir);
  prunePiSeed(appDir);
  const nodeExe = require("../tools/node-runtime").resolveNodeForSpawn();
  verifyPackagedPiRuntime(appDir, nodeExe);
  fs.rmSync(path.join(appDir, "vendor", "pi", "node_modules", "cross-spawn"), { recursive: true, force: true });
  assert.throws(() => verifyPackagedPiRuntime(appDir, nodeExe), /包内 Pi RPC 启动校验失败/);
});
