"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const test = require("node:test");

const { resolveSshRuntime } = require("../src/main/ssh-manager");
const sshRuntime = require("../tools/ssh-runtime");

test("bundled Windows SSH runtime is checksum-verified and executable", { skip: process.platform !== "win32" || process.arch !== "x64" }, async () => {
  const prepared = await sshRuntime.ensureSshpass();
  assert.equal(prepared.available, true);
  const sshpassVersion = spawnSync(prepared.path, ["-V"], {
    env: { ...process.env, PATH: "" },
    encoding: "utf8",
    windowsHide: true,
  });
  assert.equal(sshpassVersion.status, 0, sshpassVersion.stderr);
  assert.match(sshpassVersion.stdout, /sshpass 1\.10/);
  const sshVersion = spawnSync(prepared.sshPath, ["-V"], {
    env: { ...process.env, PATH: "" },
    encoding: "utf8",
    windowsHide: true,
  });
  assert.equal(sshVersion.status, 0, sshVersion.stderr);
  assert.match(`${sshVersion.stdout}${sshVersion.stderr}`, /OpenSSH_for_Windows/);
  const sftpVersion = spawnSync(prepared.sftpPath, ["-V"], {
    env: { ...process.env, PATH: "" },
    encoding: "utf8",
    windowsHide: true,
  });
  assert.notEqual(sftpVersion.status, null, sftpVersion.stderr);
  assert.match(`${sftpVersion.stdout}${sftpVersion.stderr}`, /OpenSSH_for_Windows/);
});

test("runtime resolver prefers the self-contained sshpass and OpenSSH pair", { skip: process.platform !== "win32" || process.arch !== "x64" }, async () => {
  await sshRuntime.ensureSshpass();
  const runtime = resolveSshRuntime({ appRoot: require("node:path").join(__dirname, "..") });
  assert.equal(runtime.available, true);
  assert.match(runtime.sshpassPath, /vendor[\\/]ssh[\\/]win32-x64[\\/]sshpass\.exe$/i);
  assert.match(runtime.sshPath, /vendor[\\/]ssh[\\/]win32-x64[\\/]ssh\.exe$/i);
  assert.match(runtime.sftpPath, /vendor[\\/]ssh[\\/]win32-x64[\\/]sftp\.exe$/i);
  assert.equal(runtime.sftpAvailable, true);
  assert.deepEqual(runtime.pathEntries, [require("node:path").dirname(runtime.sshPath)]);
});
