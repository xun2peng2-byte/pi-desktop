"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { EventEmitter } = require("node:events");
const { PassThrough } = require("node:stream");
const test = require("node:test");

const http = require("node:http");

const {
  buildRelease,
  buildRemoteCommand,
  buildSftpInvocation,
  buildSshInvocation,
  compareVersions,
  createDeployStage,
  ensureNewerThanPublic,
  mergeOnlinePlatforms,
  parseArgs,
  planTargets,
  platformKey,
  readOnlineRelease,
  remoteDirectories,
  sftpUploadFiles,
  sshRuntimeFromEnvironment,
  updateManifestUrls,
  uploadArchive,
} = require("../tools/publish-site");
const { PUBLISH_TARGETS } = require("../tools/publish-targets");

const ROOT = path.join(__dirname, "..");
const ARCHIVE_SHA = "a".repeat(64);

test("release prepares generated assets before tests and stops on every failed gate", async () => {
  const options = { notes: "test", targets: [{ id: "custom", name: "测试站点", baseUrl: "https://example.test", siteDir: "/tmp/site", full: false }] };
  const steps = [
    "tools/pi-runtime-worker.js",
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
  assert.equal(options.targets.length, 1);
  const [target] = options.targets;
  assert.equal(target.id, "tjzx");
  assert.equal(target.host, "example.test");
  assert.equal(target.port, 2222);
  assert.equal(target.remoteRoot, "/opt/1panel/www/sites/175.16.7.116/index");
  assert.equal(target.verifyUrl, target.baseUrl);
  assert.equal(options.buildOnly, false);
  assert.equal(options.deployOnly, false);
  assert.throws(() => parseArgs([], {}), /notes/i);
  assert.throws(() => parseArgs(["--notes=x", "--build-only", "--deploy-only"], {}), /cannot be combined/);
  assert.throws(() => parseArgs(["--notes=x", "--port=0"], {}), /SSH port/);
  assert.throws(() => parseArgs(["--notes=x", "--remote-root=relative"], {}), /absolute/);
  assert.throws(() => parseArgs(["--notes=x", "--base-url=ftp://example.test"], {}), /HTTP/);
});

test("release targets default to every fixed site and accept GUI credentials", () => {
  const all = parseArgs(["--notes=x"], {});
  assert.deepEqual(all.targets.map((target) => target.id), PUBLISH_TARGETS.map((target) => target.id));
  assert.deepEqual(all.targets.map((target) => target.siteDir), PUBLISH_TARGETS.map((target) => path.join(ROOT, "release", "site", target.id)));
  const aliyun = parseArgs(["--notes=x", "--target", "aliyun"], {}).targets;
  assert.deepEqual(aliyun.map((target) => [target.id, target.baseUrl, target.remoteRoot, target.user, target.port]), [
    ["aliyun", "https://routercode.top/pi-desktop", "/opt/pi-desktop-site/index", "root", 22],
  ]);
  assert.throws(() => parseArgs(["--notes=x", "--target=missing"], {}), /Unknown publish target/);
  assert.throws(() => parseArgs(["--notes=x", "--target=tjzx,aliyun", "--host=example.test"], {}), /several --target/);
  assert.throws(() => parseArgs(["--notes=x", "--archive-deploy"], {}), /exactly one target/);

  const gui = parseArgs(["--notes=x", "--update-only"], {
    PI_SITE_TARGETS: JSON.stringify([
      { id: "tjzx", identityFile: "/keys/tjzx", identityPassphrase: "secret" },
      { id: "aliyun", identityFile: "/keys/aliyun" },
    ]),
    // GUI 会清掉单站点变量；即使残留也不能把固定站点改走
    PI_SITE_SSH_HOST: "attacker.example.test",
  });
  assert.equal(gui.updateOnly, true);
  assert.deepEqual(gui.targets.map((target) => [target.id, target.host, target.identityFile, target.identityPassphrase, target.keyAuth]), [
    ["tjzx", "175.16.7.116", "/keys/tjzx", "secret", true],
    ["aliyun", "47.251.176.197", "/keys/aliyun", "", true],
  ]);
  assert.throws(() => parseArgs(["--notes=x"], { PI_SITE_TARGETS: "[]" }), /non-empty/);
  assert.throws(() => parseArgs(["--notes=x"], { PI_SITE_TARGETS: "{" }), /JSON array/);
  assert.throws(() => parseArgs(["--notes=x"], { PI_SITE_TARGETS: JSON.stringify([{ id: "other" }]) }), /Unknown publish target/);
});

test("clients receive every fixed site as an update mirror", () => {
  const all = parseArgs(["--notes=x"], {}).targets;
  const expected = PUBLISH_TARGETS.map((target) => `${target.baseUrl}/update/darwin-arm64/latest.json`);
  assert.deepEqual(updateManifestUrls(all, "darwin-arm64"), expected);
  // 只发布阿里云时客户端仍保留体检中心为主站
  assert.deepEqual(updateManifestUrls(parseArgs(["--notes=x", "--target=aliyun"], {}).targets, "darwin-arm64"), expected);
  // 自定义站点（测试环境）不能把正式站点写进客户端
  const custom = parseArgs(["--notes=x", "--base-url=https://staging.example.test"], {}).targets;
  assert.deepEqual(updateManifestUrls(custom, "darwin-arm64"), ["https://staging.example.test/update/darwin-arm64/latest.json"]);
});

test("one build packs every mirror and prepares each site with its own URLs", async () => {
  const packs = [];
  const prepared = [];
  const targets = parseArgs(["--notes=x"], {}).targets.map((target, index) => ({ ...target, full: index === 1 }));
  await buildRelease({ notes: "双站点", skipTests: true, targets }, { version: "1.5.30", name: "pi-desktop" }, {
    runCommand: (_command, args) => { if (args[0] === "tools/pack.js") packs.push(args); },
    prepare: (options) => prepared.push(options),
    installer: () => {},
  });
  assert.equal(packs.length, 1);
  const key = platformKey();
  assert.ok(packs[0].includes(`--update-url=${PUBLISH_TARGETS[0].baseUrl}/update/${key}/latest.json`));
  assert.ok(packs[0].includes(`--update-mirror=${PUBLISH_TARGETS[1].baseUrl}/update/${key}/latest.json`));
  // 有站点需要整站时才打安装包
  assert.ok(packs[0].includes("--zip"));
  assert.deepEqual(prepared.map((item) => [item.baseUrl, item.outputRoot, item.updateOnly]), targets.map((target) => [target.baseUrl, target.siteDir, !target.full]));

  packs.length = 0;
  await buildRelease({ notes: "x", skipTests: true, targets: targets.map((target) => ({ ...target, full: false })) }, { version: "1.5.30", name: "pi-desktop" }, {
    runCommand: (_command, args) => { if (args[0] === "tools/pack.js") packs.push(args); },
    prepare: () => {},
  });
  assert.equal(packs[0].includes("--zip"), false);
  assert.equal(packs[0].includes("--dmg"), false);
});

test("update-only publication fully deploys a site that has no installers yet", () => {
  const key = platformKey();
  const options = parseArgs(["--notes=x", "--update-only"], {});
  const online = new Map([
    ["tjzx", { platforms: { [key]: { version: "1.5.20", downloads: [{ kind: "installer" }] } } }],
    ["aliyun", null],
  ]);
  assert.deepEqual(planTargets(options, online, key).map((target) => [target.id, target.full]), [["tjzx", false], ["aliyun", true]]);
  // 线上有版本但没有当前平台安装包（只推过更新包）同样要整站
  online.set("aliyun", { platforms: { [key]: { version: "1.5.20", downloads: [] } } });
  assert.equal(planTargets(options, online, key)[1].full, true);
  // 不带 --update-only 时全部整站
  assert.deepEqual(planTargets(parseArgs(["--notes=x"], {}), online, key).map((target) => target.full), [true, true]);

  ensureNewerThanPublic(options.targets, new Map([["tjzx", online.get("tjzx")], ["aliyun", null]]), "1.5.21");
  assert.throws(
    () => ensureNewerThanPublic(options.targets, new Map([["tjzx", null], ["aliyun", online.get("tjzx")]]), "1.5.20"),
    /阿里云服务器/,
  );
});

test("online release lookup treats only HTTP 404 as a new site", async (t) => {
  let status = 404;
  const server = http.createServer((_request, response) => {
    response.statusCode = status;
    response.end(status === 200 ? JSON.stringify({ product: "PI Desktop" }) : "missing");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const target = { name: "测试站点", verifyUrl: `http://127.0.0.1:${server.address().port}` };
  assert.equal(await readOnlineRelease(target), null);
  status = 200;
  assert.deepEqual(await readOnlineRelease(target), { product: "PI Desktop" });
  // 站点故障不能当成空站点，否则合并后的 release.json 会丢掉其他平台
  status = 502;
  await assert.rejects(readOnlineRelease(target), /测试站点.*HTTP 502/);
  await assert.rejects(readOnlineRelease({ name: "离线站点", verifyUrl: "http://127.0.0.1:1" }), /离线站点 版本信息读取失败/);
});

test("SFTP uploads create missing site directories before staged renames", async (t) => {
  const root = temporaryDirectory(t);
  const capture = path.join(root, "batch.txt");
  const invocation = {
    command: process.execPath,
    args: ["-e", `process.stdin.pipe(require("fs").createWriteStream(${JSON.stringify(capture)}, { flags: "a" }))`],
    env: {},
    marker: null,
    stagedUploads: false,
  };
  assert.deepEqual(remoteDirectories([["x", "/srv/site/update/k/latest.json"], ["y", "/srv/site/index.html"]], "/srv/site/"), [
    "/srv/site",
    "/srv/site/update",
    "/srv/site/update/k",
  ]);
  await sftpUploadFiles([[path.join(root, "latest.json"), "/srv/site/update/k/latest.json"]], invocation, { root: "/srv/site" });
  const batch = fs.readFileSync(capture, "utf8");
  assert.match(batch, /^-mkdir "\/srv\/site"\n-mkdir "\/srv\/site\/update"\n-mkdir "\/srv\/site\/update\/k"\nput /);
  assert.match(batch, /rename "\/srv\/site\/update\/k\/latest\.json\.part-\d+" "\/srv\/site\/update\/k\/latest\.json"\nexit\n$/);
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
