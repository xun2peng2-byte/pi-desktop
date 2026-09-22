"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { EventEmitter } = require("node:events");
const { PassThrough } = require("node:stream");
const test = require("node:test");

const {
  buildRelease,
  buildRemoteCommand,
  buildSftpInvocation,
  buildSshInvocation,
  compareVersions,
  createDeployStage,
  mergeOnlinePlatforms,
  parseArgs,
  sshRuntimeFromEnvironment,
  uploadArchive,
} = require("../tools/publish-site");

const ROOT = path.join(__dirname, "..");
const ARCHIVE_SHA = "a".repeat(64);

test("release prepares generated assets before tests and stops on every failed gate", async () => {
  const options = { baseUrl: "https://example.test", notes: "test", updateOnly: true };
  const steps = [
    "tools/sync-remote-assets.js",
    ...(process.platform === "win32" ? ["tools/pi-offline-asset.js"] : []),
    "--test",
    "tools/pack.js",
    "prepare",
  ];
  for (const failure of [null, ...steps]) {
    const calls = [];
    const record = (step) => {
      calls.push(step);
      if (step === failure) throw new Error(`failed: ${step}`);
    };
    const result = buildRelease(options, { version: "1.5.20", name: "pi-desktop" }, {
      runCommand: (command, args) => {
        assert.equal(command, process.execPath);
        if (args[0] === "--test") assert.ok(args.includes(path.join("test", "persistent-shell.test.js")));
        record(args[0]);
      },
      prepare: () => record("prepare"),
    });
    if (failure) await assert.rejects(result, { message: `failed: ${failure}` });
    else await result;
    assert.deepEqual(calls, failure ? steps.slice(0, steps.indexOf(failure) + 1) : steps);
  }
});

function temporaryDirectory(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "pi-site-publish-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function uploadInvocation(archive, overrides = {}) {
  return {
    command: "ssh",
    args: ["root@example.test", "remote-command"],
    env: {},
    authType: "key",
    upload: {
      version: "1.5.8",
      size: fs.statSync(archive).size,
      sha256: ARCHIVE_SHA,
    },
    ...overrides,
  };
}

test("site publisher parses a guarded single-target release configuration", () => {
  const options = parseArgs(["--notes", "provider dropdown", "--host=example.test", "--port=2222"], {});
  assert.equal(options.notes, "provider dropdown");
  assert.equal(options.host, "example.test");
  assert.equal(options.port, 2222);
  assert.equal(options.remoteRoot, "/opt/1panel/www/sites/175.16.7.116/index");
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

test("site deployment rejects password authentication", () => {
  const runtime = { path: "C:/runtime/sshpass.exe", sshPath: "C:/runtime/ssh.exe" };
  const config = {
    host: "154.217.241.240",
    user: "root",
    port: 22,
    knownHostsFile: "C:/state/known-hosts",
    identityFile: "",
    version: "1.5.4",
    archiveSize: 1024,
    archiveSha256: ARCHIVE_SHA,
  };
  assert.throws(() => buildSshInvocation(config, runtime), /requires SSH key or SSH Agent/);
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
    archiveSize: 1024,
    archiveSha256: ARCHIVE_SHA,
  };
  const direct = buildSshInvocation(base, runtime);
  assert.equal(direct.command, runtime.sshPath);
  assert.ok(direct.args.includes("PreferredAuthentications=publickey"));
  assert.ok(direct.args.includes("BatchMode=yes"));
  assert.ok(direct.args.includes("C:/Users/tester/.ssh/id_ed25519"));
  assert.ok(direct.args.includes("NumberOfPasswordPrompts=0"));
  assert.equal(direct.authType, "key");
  assert.deepEqual(direct.upload, { version: "1.5.4", size: 1024, sha256: ARCHIVE_SHA });

  const protectedKey = buildSshInvocation({ ...base, identityPassphrase: "key-secret" }, runtime);
  assert.equal(protectedKey.command, runtime.path);
  assert.deepEqual(protectedKey.args.slice(0, 4), ["-P", "Enter passphrase for key", "-e", runtime.sshPath]);
  assert.ok(protectedKey.args.includes("NumberOfPasswordPrompts=1"));
  assert.deepEqual(protectedKey.env, { SSHPASS: "key-secret" });
  assert.doesNotMatch(JSON.stringify(protectedKey.args), /key-secret/);

  const agent = buildSshInvocation({ ...base, identityFile: "" }, runtime);
  assert.equal(agent.command, runtime.sshPath);
  assert.equal(agent.args.includes("IdentitiesOnly=yes"), false);
});

test("update-only SFTP publication uses the bundled sftp with batch rename", () => {
  const runtime = { path: "C:/runtime/sshpass.exe", sshPath: "C:/runtime/ssh.exe", sftpPath: "C:/runtime/sftp.exe" };
  const base = {
    host: "154.217.241.240",
    user: "root",
    port: 22,
    knownHostsFile: "C:/state/known-hosts",
    identityFile: "C:/Users/tester/.ssh/id_ed25519",
    keyAuth: true,
  };
  const direct = buildSftpInvocation(base, runtime);
  assert.equal(direct.command, runtime.sftpPath);
  assert.equal(direct.marker, null);
  assert.ok(direct.args.includes("-b"));
  assert.ok(direct.args.includes("-"));
  assert.ok(direct.args.includes("-P"));
  assert.ok(direct.args.includes("PreferredAuthentications=publickey"));
  assert.ok(direct.args.includes("C:/Users/tester/.ssh/id_ed25519"));
  assert.ok(direct.args.includes("NumberOfPasswordPrompts=0"));
  assert.ok(direct.args.includes("-b"));
  assert.ok(direct.args.includes("BatchMode=yes"));
  assert.deepEqual(direct.args.slice(-1), ["root@154.217.241.240"]);

  const protectedKey = buildSftpInvocation({ ...base, identityPassphrase: "key-secret" }, runtime);
  const protectedArgs = protectedKey.args.join(" ");
  assert.equal(protectedKey.command, runtime.path);
  assert.deepEqual(protectedKey.args.slice(0, 3), ["-P", "Enter passphrase for key", "-e"]);
  assert.match(protectedArgs, /NumberOfPasswordPrompts=1/);
  assert.equal(protectedKey.args.includes("-b"), false);
  assert.match(protectedArgs, /BatchMode=no/);
  assert.equal(protectedKey.stagedUploads, true);
  assert.deepEqual(protectedKey.env, { SSHPASS: "key-secret" });
  assert.doesNotMatch(JSON.stringify(protectedKey.args), /key-secret/);
  // Windows 版 sshpass 在 sftp 退出后不回收，这里包一层 cmd.exe 带回完成标记。
  if (process.platform === "win32") {
    assert.deepEqual(protectedKey.args.slice(3, 5), ["cmd.exe", "/c"]);
    assert.match(protectedKey.args[5], /&& echo PI_SFTP_DONE:0 \|\| echo PI_SFTP_DONE:1$/);
    assert.match(protectedKey.args[5], /-o BatchMode=no/);
    assert.equal(protectedKey.marker, "PI_SFTP_DONE:");
  } else {
    assert.equal(protectedKey.args[3], runtime.sftpPath);
    assert.equal(protectedKey.marker, null);
  }

  assert.throws(() => buildSftpInvocation(base, { path: "C:/runtime/sshpass.exe", sshPath: "C:/runtime/ssh.exe" }), /SFTP runtime is unavailable/);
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
    sftpPath: "",
  });
  assert.equal(sshRuntimeFromEnvironment({}), null);
  assert.throws(() => sshRuntimeFromEnvironment({ PI_SITE_SSHPASS_PATH: sshpass }), /provided together/);
  assert.throws(() => sshRuntimeFromEnvironment({ PI_SITE_SSHPASS_PATH: "sshpass", PI_SITE_SSH_PATH: "ssh" }), /absolute/);
});

test("remote bootstrap resumes a checksum-bound archive without opening an upload port", () => {
  const command = buildRemoteCommand("1.5.4", 1024, ARCHIVE_SHA);
  assert.match(command, /mktemp -d \/opt\/pi-desktop-incoming/);
  assert.match(command, /cleanup\(\).*trap cleanup EXIT HUP INT TERM/);
  assert.match(command, /PI_DESKTOP_UPLOAD_READY/);
  assert.match(command, /head -c/);
  assert.match(command, /sha256sum/);
  assert.match(command, /pi-desktop-upload/);
  assert.match(command, /tar --warning=no-timestamp -xf \"\$archive\"/);
  assert.match(command, /deploy-release\.sh/);
  assert.doesNotMatch(command, /bash -c|'"'"'/);
  assert.doesNotMatch(command, /curl|18081|systemd-run/);
});

test("deployment stage includes the site, release data, and managed server config", (t) => {
  const root = temporaryDirectory(t);
  const site = path.join(root, "source-site");
  const releases = path.join(root, "source-releases");
  const script = path.join(root, "deploy-release.sh");
  const compose = path.join(root, "compose.yaml");
  const nginx = path.join(root, "nginx.conf");
  const remoteRelay = path.join(root, "remote-relay");
  const releaseNotes = path.join(root, "release-notes.js");
  const stage = path.join(root, "stage");
  fs.mkdirSync(site);
  fs.mkdirSync(releases);
  fs.mkdirSync(remoteRelay);
  fs.writeFileSync(path.join(site, "index.html"), "PI Desktop");
  fs.writeFileSync(path.join(releases, "release.json"), "{}");
  fs.writeFileSync(script, "#!/bin/sh\n");
  fs.writeFileSync(compose, "services: {}\n");
  fs.writeFileSync(nginx, "server {}\n");
  fs.writeFileSync(path.join(remoteRelay, "server.js"), "// relay\n");
  fs.writeFileSync(releaseNotes, "window.PI_RELEASE_NOTES = {};\n");

  createDeployStage({
    stageRoot: stage,
    siteRoot: site,
    releaseRoot: releases,
    deployScript: script,
    composeFile: compose,
    nginxConfig: nginx,
    remoteRelayRoot: remoteRelay,
    releaseNotesFile: releaseNotes,
  });
  assert.equal(fs.readFileSync(path.join(stage, "site", "index.html"), "utf8"), "PI Desktop");
  assert.equal(fs.readFileSync(path.join(stage, "site", "release-notes.js"), "utf8"), "window.PI_RELEASE_NOTES = {};\n");
  assert.equal(fs.readFileSync(path.join(stage, "releases", "release.json"), "utf8"), "{}");
  assert.ok(fs.existsSync(path.join(stage, "deploy-release.sh")));
  assert.equal(fs.readFileSync(path.join(stage, "remote-relay", "server.js"), "utf8"), "// relay\n");
  assert.deepEqual(fs.readdirSync(stage).sort(), ["compose.yaml", "deploy-release.sh", "nginx.conf", "releases", "remote-relay", "site"]);
});

test("SSH authentication failures are never retried", async (t) => {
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
    setImmediate(() => {
      child.stderr.write("root@example.test: Permission denied (publickey).\n");
      child.emit("close", 255);
    });
    return child;
  };

  await assert.rejects(
    uploadArchive(archive, uploadInvocation(archive), fakeSpawn, { retryDelaysMs: [0] }),
    /Permission denied/,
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
    setImmediate(() => {
      child.stdout.write(`[site-upload] PI_DESKTOP_UPLOAD_READY offset=0 size=${fs.statSync(archive).size}\n`);
      child.stderr.write("remote receive blocked");
    });
    return child;
  };

  await assert.rejects(
    uploadArchive(
      archive,
      uploadInvocation(archive),
      fakeSpawn,
      { idleWarningMs: 15, idleTimeoutMs: 40, maxAttempts: 1 },
    ),
    /upload stalled.*remote receive blocked/is,
  );
  assert.equal(attempts, 1);
  assert.equal(terminations, 1);
});

test("recoverable SSH backpressure can exceed the warning threshold without aborting", async (t) => {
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
    setImmediate(() => child.stdout.write(
      `[site-upload] PI_DESKTOP_UPLOAD_READY offset=0 size=${fs.statSync(archive).size}\n`,
    ));
    setTimeout(() => child.stdin.resume(), 70);
    child.stdin.on("finish", () => setImmediate(() => {
      child.stdout.write("[site-deploy] PI_DESKTOP_DEPLOY_OK version=1.5.8\n");
      child.emit("close", 0);
    }));
    return child;
  };

  await uploadArchive(
    archive,
    uploadInvocation(archive),
    fakeSpawn,
    { idleWarningMs: 25, idleTimeoutMs: 150 },
  );
  assert.equal(attempts, 1);
  assert.equal(terminations, 0);
});

test("a reset SSH connection resumes from the remote byte offset", async (t) => {
  const root = temporaryDirectory(t);
  const archive = path.join(root, "release.tar");
  const contents = Buffer.alloc(3 * 1024 * 1024, 0x5a);
  fs.writeFileSync(archive, contents);
  let attempts = 0;
  let terminations = 0;
  let remoteBytes = Buffer.alloc(0);
  const fakeSpawn = () => {
    attempts += 1;
    const attempt = attempts;
    const child = new EventEmitter();
    child.stdin = new PassThrough({ highWaterMark: 1 });
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdout.resume();
    child.stderr.resume();
    child.kill = () => { terminations += 1; };
    setImmediate(() => child.stdout.write(
      `[site-upload] PI_DESKTOP_UPLOAD_READY offset=${remoteBytes.length} size=${contents.length}\n`,
    ));
    if (attempt === 1) {
      child.stdin.once("data", (chunk) => {
        remoteBytes = Buffer.concat([remoteBytes, chunk]);
        child.stdin.pause();
        child.stderr.write(
          "Read from remote host example.test: Connection timed out\n" +
          "client_loop: send disconnect: Connection reset\n",
        );
      });
    } else {
      child.stdin.on("data", (chunk) => { remoteBytes = Buffer.concat([remoteBytes, chunk]); });
      child.stdin.on("finish", () => setImmediate(() => {
        child.stdout.write("[site-deploy] PI_DESKTOP_DEPLOY_OK version=1.5.8\n");
        child.emit("close", 0);
      }));
    }
    return child;
  };

  await uploadArchive(archive, uploadInvocation(archive), fakeSpawn, {
    terminalErrorGraceMs: 0,
    retryDelaysMs: [0],
    completionGraceMs: 100,
  });
  assert.equal(attempts, 2);
  assert.equal(terminations, 1);
  assert.deepEqual(remoteBytes, contents);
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
    child.kill = () => { terminations += 1; };
    setImmediate(() => child.stdout.write(
      `[site-upload] PI_DESKTOP_UPLOAD_READY offset=${fs.statSync(archive).size} size=${fs.statSync(archive).size}\n`,
    ));
    child.stdin.on("finish", () => {
      child.stdout.write("[site-deploy] PI_DESKTOP_DEPLOY_");
      setImmediate(() => child.stdout.write("OK version=1.5.5\n"));
    });
    return child;
  };

  await uploadArchive(
    archive,
    uploadInvocation(archive),
    fakeSpawn,
    { idleTimeoutMs: 1000, completionGraceMs: 20 },
  );
  assert.equal(attempts, 1);
  assert.equal(terminations, 1);
});

test("server deploy script validates checksums, locks releases, and rolls back failed switches", () => {
  const script = fs.readFileSync(path.join(ROOT, "deploy", "pi-desktop-site", "deploy-release.sh"), "utf8");
  assert.doesNotMatch(script, /\r/, "deploy script must use Unix line endings");
  assert.match(script, /flock -n/);
  assert.match(script, /sha256/);
  assert.match(script, /cp -a/);
  assert.doesNotMatch(script, /cp -al/);
  assert.match(script, /Release retention kept/);
  assert.match(script, /compose\.yaml\|nginx\.conf/);
  assert.match(script, /rollback_on_exit/);
  const previousMove = script.indexOf('mv "$CURRENT" "$PREVIOUS"');
  const switchedMarker = script.indexOf("SWITCHED=1", previousMove);
  const currentMove = script.indexOf('mv "$NEXT" "$CURRENT"', switchedMarker);
  assert.ok(previousMove >= 0 && previousMove < switchedMarker && switchedMarker < currentMove);
  assert.match(script, /docker compose up -d --force-recreate/);
  assert.match(script, /PI_DESKTOP_DEPLOY_OK/);
  assert.doesNotMatch(script, /18081|ufw allow|systemd-run/);
});

test("platform release entries merge without dropping the other platform", () => {
  const local = {
    schemaVersion: 2,
    product: "PI Desktop",
    version: "1.5.15",
    notes: "macOS 更新",
    platforms: {
      "darwin-arm64": { key: "darwin-arm64", version: "1.5.15", downloads: [], update: { manifestUrl: "http://example.test/m" } },
    },
  };
  const online = {
    schemaVersion: 2,
    product: "PI Desktop",
    version: "1.5.14",
    platforms: {
      "darwin-arm64": { key: "darwin-arm64", version: "1.5.12", downloads: [{ kind: "dmg", url: "http://example.test/a.dmg" }] },
      "win32-x64": { key: "win32-x64", version: "1.5.14", downloads: [{ kind: "installer", url: "http://example.test/setup.exe" }] },
    },
  };
  const merged = mergeOnlinePlatforms(local, online, "darwin-arm64");
  assert.equal(merged.version, "1.5.15");
  assert.equal(merged.platforms["darwin-arm64"].version, "1.5.15");
  // 只推更新包（本地 downloads 为空）时沿用线上安装包，并且不动另一个平台
  assert.deepEqual(merged.platforms["darwin-arm64"].downloads, online.platforms["darwin-arm64"].downloads);
  assert.equal(merged.platforms["win32-x64"].version, "1.5.14");
  // 整站发布（本地带新安装包）时不能退回线上旧安装包
  const full = mergeOnlinePlatforms(
    { ...local, platforms: { "darwin-arm64": { key: "darwin-arm64", version: "1.5.15", downloads: [{ kind: "dmg", url: "http://example.test/new.dmg" }] } } },
    online,
    "darwin-arm64"
  );
  assert.deepEqual(full.platforms["darwin-arm64"].downloads, [{ kind: "dmg", url: "http://example.test/new.dmg" }]);
  assert.equal(full.platforms["win32-x64"].version, "1.5.14");
  // 首次建站（线上为空）时保留本地下载条目
  const fresh = mergeOnlinePlatforms({ ...local, platforms: { "darwin-arm64": { key: "darwin-arm64", downloads: [{ kind: "dmg" }] } } }, null, "darwin-arm64");
  assert.deepEqual(fresh.platforms["darwin-arm64"].downloads, [{ kind: "dmg" }]);
});
