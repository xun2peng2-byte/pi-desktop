"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { EventEmitter } = require("node:events");
const { PassThrough } = require("node:stream");
const test = require("node:test");

const {
  buildRemoteCommand,
  buildSshInvocation,
  compareVersions,
  createDeployStage,
  parseArgs,
  sshRuntimeFromEnvironment,
  uploadArchive,
} = require("../tools/publish-site");

const ROOT = path.join(__dirname, "..");

function temporaryDirectory(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "pi-site-publish-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

test("site publisher parses a guarded single-target release configuration", () => {
  const options = parseArgs(["--notes", "provider dropdown", "--host=example.test", "--port=2222"], {});
  assert.equal(options.notes, "provider dropdown");
  assert.equal(options.host, "example.test");
  assert.equal(options.port, 2222);
  assert.equal(options.buildOnly, false);
  assert.equal(options.deployOnly, false);
  assert.throws(() => parseArgs([], {}), /notes/i);
  assert.throws(() => parseArgs(["--notes=x", "--build-only", "--deploy-only"], {}), /cannot be combined/);
});

test("semantic release ordering prevents immutable version replacement", () => {
  assert.equal(compareVersions("1.5.4", "1.5.3"), 1);
  assert.equal(compareVersions("1.5.3", "1.5.3"), 0);
  assert.equal(compareVersions("1.4.9", "1.5.0"), -1);
  assert.throws(() => compareVersions("1.5", "1.5.0"), /semantic version/);
});

test("password deployment uses one prompt and never exposes the password in arguments", () => {
  const runtime = { path: "C:/runtime/sshpass.exe", sshPath: "C:/runtime/ssh.exe" };
  const config = {
    host: "154.217.241.240",
    user: "root",
    port: 22,
    knownHostsFile: "C:/state/known-hosts",
    identityFile: "",
    version: "1.5.4",
  };
  const invocation = buildSshInvocation(config, runtime, "release-secret");
  assert.equal(invocation.command, runtime.path);
  assert.deepEqual(invocation.args.slice(0, 2), ["-e", runtime.sshPath]);
  assert.equal(invocation.args.filter((value) => value === "root@154.217.241.240").length, 1);
  assert.ok(invocation.args.includes("NumberOfPasswordPrompts=1"));
  assert.ok(invocation.args.includes("ConnectionAttempts=1"));
  assert.equal(invocation.env.SSHPASS, "release-secret");
  assert.doesNotMatch(JSON.stringify(invocation.args), /release-secret/);
});

test("private-key deployment supports direct, agent, and passphrase-protected authentication", () => {
  const runtime = { path: "C:/runtime/sshpass.exe", sshPath: "C:/runtime/ssh.exe" };
  const base = {
    host: "154.217.241.240",
    user: "root",
    port: 22,
    knownHostsFile: "C:/state/known-hosts",
    identityFile: "C:/Users/tester/.ssh/id_ed25519",
    keyAuth: true,
    version: "1.5.4",
  };
  const direct = buildSshInvocation(base, runtime, "");
  assert.equal(direct.command, runtime.sshPath);
  assert.ok(direct.args.includes("PreferredAuthentications=publickey"));
  assert.ok(direct.args.includes("BatchMode=yes"));
  assert.ok(direct.args.includes("C:/Users/tester/.ssh/id_ed25519"));

  const protectedKey = buildSshInvocation({ ...base, identityPassphrase: "key-secret" }, runtime, "");
  assert.equal(protectedKey.command, runtime.path);
  assert.deepEqual(protectedKey.args.slice(0, 4), ["-P", "Enter passphrase for key", "-e", runtime.sshPath]);
  assert.deepEqual(protectedKey.env, { SSHPASS: "key-secret" });
  assert.doesNotMatch(JSON.stringify(protectedKey.args), /key-secret/);

  const agent = buildSshInvocation({ ...base, identityFile: "" }, runtime, "");
  assert.equal(agent.command, runtime.sshPath);
  assert.equal(agent.args.includes("IdentitiesOnly=yes"), false);
});

test("GUI can reuse the desktop's verified SSH runtime without another download", (t) => {
  const root = temporaryDirectory(t);
  const sshpass = path.join(root, "sshpass.exe");
  const ssh = path.join(root, "ssh.exe");
  fs.writeFileSync(sshpass, "runtime");
  fs.writeFileSync(ssh, "runtime");
  assert.deepEqual(sshRuntimeFromEnvironment({ PI_SITE_SSHPASS_PATH: sshpass, PI_SITE_SSH_PATH: ssh }), {
    available: true,
    path: sshpass,
    sshPath: ssh,
  });
  assert.equal(sshRuntimeFromEnvironment({}), null);
  assert.throws(() => sshRuntimeFromEnvironment({ PI_SITE_SSHPASS_PATH: sshpass }), /provided together/);
  assert.throws(() => sshRuntimeFromEnvironment({ PI_SITE_SSHPASS_PATH: "sshpass", PI_SITE_SSH_PATH: "ssh" }), /absolute/);
});

test("remote bootstrap streams one archive over SSH without opening an upload port", () => {
  const command = buildRemoteCommand("1.5.4");
  assert.match(command, /mktemp -d \/opt\/pi-desktop-incoming/);
  assert.match(command, /cleanup\(\).*trap cleanup EXIT HUP INT TERM/);
  assert.match(command, /tar --warning=no-timestamp -xf -/);
  assert.match(command, /deploy-release\.sh/);
  assert.doesNotMatch(command, /bash -c|'"'"'/);
  assert.doesNotMatch(command, /curl|18081|systemd-run/);
});

test("deployment stage contains only site, release data, and the server deploy script", (t) => {
  const root = temporaryDirectory(t);
  const site = path.join(root, "source-site");
  const releases = path.join(root, "source-releases");
  const script = path.join(root, "deploy-release.sh");
  const stage = path.join(root, "stage");
  fs.mkdirSync(site);
  fs.mkdirSync(releases);
  fs.writeFileSync(path.join(site, "index.html"), "PI Desktop");
  fs.writeFileSync(path.join(releases, "release.json"), "{}");
  fs.writeFileSync(script, "#!/bin/sh\n");

  createDeployStage({ stageRoot: stage, siteRoot: site, releaseRoot: releases, deployScript: script });
  assert.equal(fs.readFileSync(path.join(stage, "site", "index.html"), "utf8"), "PI Desktop");
  assert.equal(fs.readFileSync(path.join(stage, "releases", "release.json"), "utf8"), "{}");
  assert.ok(fs.existsSync(path.join(stage, "deploy-release.sh")));
  assert.deepEqual(fs.readdirSync(stage).sort(), ["deploy-release.sh", "releases", "site"]);
});

test("SSH upload failure performs exactly one connection attempt", async (t) => {
  const root = temporaryDirectory(t);
  const archive = path.join(root, "release.tar");
  fs.writeFileSync(archive, "archive bytes");
  let attempts = 0;
  const fakeSpawn = () => {
    attempts += 1;
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdout.resume();
    child.stderr.resume();
    child.stdin.resume();
    child.stdin.on("finish", () => setImmediate(() => child.emit("close", 255)));
    return child;
  };

  await assert.rejects(
    uploadArchive(archive, { command: "sshpass", args: ["-e", "ssh"], env: { SSHPASS: "secret" } }, fakeSpawn),
    /no automatic retry/,
  );
  assert.equal(attempts, 1);
});

test("stalled SSH upload terminates once and reports the remote bootstrap error", async (t) => {
  const root = temporaryDirectory(t);
  const archive = path.join(root, "release.tar");
  fs.writeFileSync(archive, Buffer.alloc(2 * 1024 * 1024));
  let attempts = 0;
  let terminations = 0;
  const fakeSpawn = () => {
    attempts += 1;
    const child = new EventEmitter();
    child.stdin = new PassThrough({ highWaterMark: 1 });
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdout.resume();
    child.stderr.resume();
    child.kill = () => { terminations += 1; };
    setImmediate(() => child.stderr.write("trap: usage: trap [-lp]"));
    return child;
  };

  await assert.rejects(
    uploadArchive(
      archive,
      { command: "sshpass", args: ["-e", "ssh"], env: { SSHPASS: "secret" } },
      fakeSpawn,
      { idleTimeoutMs: 40 },
    ),
    /upload stalled.*trap: usage.*no automatic retry/is,
  );
  assert.equal(attempts, 1);
  assert.equal(terminations, 1);
});

test("a verified deploy marker settles a Windows SSH wrapper that does not exit", async (t) => {
  const root = temporaryDirectory(t);
  const archive = path.join(root, "release.tar");
  fs.writeFileSync(archive, "archive bytes");
  let attempts = 0;
  let terminations = 0;
  const fakeSpawn = () => {
    attempts += 1;
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdout.resume();
    child.stderr.resume();
    child.stdin.resume();
    child.kill = () => { terminations += 1; };
    child.stdin.on("finish", () => {
      child.stdout.write("[site-deploy] PI_DESKTOP_DEPLOY_");
      setImmediate(() => child.stdout.write("OK version=1.5.5\n"));
    });
    return child;
  };

  await uploadArchive(
    archive,
    { command: "sshpass", args: ["-e", "ssh"], env: { SSHPASS: "secret" } },
    fakeSpawn,
    { idleTimeoutMs: 1000, completionGraceMs: 20 },
  );
  assert.equal(attempts, 1);
  assert.equal(terminations, 1);
});

test("server deploy script validates checksums, locks releases, and rolls back failed switches", () => {
  const script = fs.readFileSync(path.join(ROOT, "deploy", "pi-desktop-site", "deploy-release.sh"), "utf8");
  assert.match(script, /flock -n/);
  assert.match(script, /sha256/);
  assert.match(script, /cp -al/);
  assert.match(script, /rollback_on_exit/);
  const previousMove = script.indexOf('mv "$CURRENT" "$PREVIOUS"');
  const switchedMarker = script.indexOf("SWITCHED=1", previousMove);
  const currentMove = script.indexOf('mv "$NEXT" "$CURRENT"', switchedMarker);
  assert.ok(previousMove >= 0 && previousMove < switchedMarker && switchedMarker < currentMove);
  assert.match(script, /docker compose up -d --force-recreate/);
  assert.match(script, /PI_DESKTOP_DEPLOY_OK/);
  assert.doesNotMatch(script, /18081|ufw allow|systemd-run/);
});
