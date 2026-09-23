"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { EventEmitter } = require("node:events");
const { PassThrough } = require("node:stream");
const test = require("node:test");

const {
  RELEASE_REMOTE_ROOT,
  SitePublisher,
  atomicWriteReleaseMetadata,
  compareVersions,
  inspectProject,
  matchingReleaseTarget,
  nextPatch,
  normalizeBaseUrl,
  phaseForOutput,
  stripTerminalControls,
} = require("../src/main/site-publisher");

const ROOT = path.join(__dirname, "..");

function temporaryProject(t, packageName = "pi-desktop", version = "1.5.4") {
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-desktop-publisher-")));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  fs.mkdirSync(path.join(cwd, "tools"));
  fs.writeFileSync(path.join(cwd, "package.json"), `${JSON.stringify({ name: packageName, version }, null, 2)}\n`);
  fs.writeFileSync(path.join(cwd, "release-notes.js"), `"use strict";
  const releases = [
    { version: "${version}", date: "2026-01-01", title: "Existing", highlights: ["Existing"] },
];
module.exports = { currentVersion: releases[0].version, releases };
`);
  fs.writeFileSync(path.join(cwd, "tools", "publish-site.js"), "console.log('fixture');\n");
  return cwd;
}

function fakeChild(pid = 4242) {
  const child = new EventEmitter();
  child.pid = pid;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.killed = false;
  child.kill = () => { child.killed = true; };
  return child;
}

function connection(overrides = {}) {
  return {
    id: "cloud-id",
    name: "核云",
    host: "175.16.7.116",
    port: 1022,
    username: "ubuntu",
    password: "",
    hasPassword: false,
    authType: "key",
    keyPath: "",
    passphrase: "",
    hasPassphrase: false,
    ...overrides,
  };
}

function publisherOptions(overrides = {}) {
  const saved = connection();
  return {
    listConnections: () => [saved],
    resolveConnection: (id) => id === saved.id ? saved : null,
    knownHostsFile: () => "C:/state/known-hosts",
    sshRuntime: () => ({
      available: true,
      sshpassPath: "C:/runtime/sshpass.exe",
      sshPath: "C:/runtime/ssh.exe",
    }),
    sendToRenderer() {},
    fetchPublicVersion: async () => "1.5.4",
    nodeRuntime: () => ({ executable: "C:/runtime/node.exe", electronAsNode: false }),
    ...overrides,
  };
}

test("site publisher recognizes only the PI Desktop source repository", (t) => {
  const cwd = temporaryProject(t);
  const project = inspectProject(cwd);
  assert.equal(project.eligible, true);
  assert.equal(project.localVersion, "1.5.4");
  assert.equal(project.releaseNotesFile, path.join(cwd, "release-notes.js"));
  assert.equal(project.scriptFile, path.join(cwd, "tools", "publish-site.js"));

  const other = temporaryProject(t, "another-app");
  const invalid = inspectProject(other);
  assert.equal(invalid.eligible, false);
  assert.equal(invalid.reason, "当前仓库不是 PI Desktop");
  assert.equal(inspectProject(path.join(cwd, "missing")).eligible, false);
});

test("release versions use strict semantic ordering and patch suggestions", () => {
  assert.equal(compareVersions("1.5.5", "1.5.4"), 1);
  assert.equal(compareVersions("1.5.4", "1.5.4"), 0);
  assert.equal(nextPatch("1.5.4"), "1.5.5");
  assert.equal(compareVersions("1.6.0", "1.5.4"), 1);
  assert.throws(() => compareVersions("1.5", "1.5.0"), /x\.y\.z/);
  assert.equal(normalizeBaseUrl("https://download.example.test/"), "https://download.example.test");
  assert.throws(() => normalizeBaseUrl("file:///tmp/site"), /HTTP/);
  assert.throws(() => normalizeBaseUrl("https://user:secret@example.test"), /用户名或密码/);
  assert.equal(phaseForOutput("[site-publish] Building the update package"), "building");
});

test("one-click metadata update bumps package.json and prepends release notes once", (t) => {
  const cwd = temporaryProject(t);
  const packageFile = path.join(cwd, "package.json");
  const notesFile = path.join(cwd, "release-notes.js");
  atomicWriteReleaseMetadata(packageFile, notesFile, "1.5.5", "新增一键发布；固定体检中心目标", "2026-09-21");
  atomicWriteReleaseMetadata(packageFile, notesFile, "1.5.5", "不应覆盖", "2026-09-22");
  assert.equal(JSON.parse(fs.readFileSync(packageFile, "utf8")).version, "1.5.5");
  const source = fs.readFileSync(notesFile, "utf8");
  assert.equal((source.match(/version: "1\.5\.5"/g) || []).length, 1);
  assert.match(source, /date: "2026-09-21"/);
  assert.match(source, /"新增一键发布"/);
  assert.match(source, /"固定体检中心目标"/);
  assert.doesNotMatch(source, /不应覆盖/);
});

test("release target matching is exact and output secrets are redacted", () => {
  assert.equal(matchingReleaseTarget(connection()), true);
  assert.equal(matchingReleaseTarget(connection({ host: "example.test" })), false);
  assert.equal(matchingReleaseTarget(connection({ port: 2222 })), false);
  const publisher = new SitePublisher(publisherOptions());
  assert.equal(stripTerminalControls("ok\u001b[31m failed"), "ok failed");
  assert.equal(publisher.sanitizeOutput("passphrase=key-secret", ["key-secret"]), "passphrase=[已隐藏]");
});

test("status repairs stale settings to the fixed medical-center target", async (t) => {
  const cwd = temporaryProject(t);
  let migrated = null;
  const publisher = new SitePublisher(publisherOptions({
    loadPublishConfig: () => ({ baseUrl: "http://154.217.241.240", connectionId: "deleted-id" }),
    savePublishConfig: (config) => { migrated = config; },
  }));
  const status = await publisher.status(cwd);
  assert.equal(status.eligible, true);
  assert.equal(status.configured, true);
  assert.equal(status.publicVersion, "1.5.4");
  assert.equal(status.suggestedVersion, "1.5.5");
  assert.deepEqual(status.configuration, { baseUrl: "http://175.16.7.116:10987", connectionId: "cloud-id" });
  assert.deepEqual(migrated, status.configuration);
  assert.deepEqual(status.connections, [{
    id: "cloud-id",
    name: "核云",
    host: "175.16.7.116",
    port: 1022,
    username: "ubuntu",
    authType: "key",
    hasPassword: false,
    hasCredential: true,
  }]);
  assert.doesNotMatch(JSON.stringify(status), /"authType":"password"|keyPath/);
});

test("one GUI start creates one key-authenticated publisher process and updates the version", async (t) => {
  const cwd = temporaryProject(t);
  const child = fakeChild();
  const calls = [];
  const events = [];
  const publisher = new SitePublisher(publisherOptions({
    spawn(command, args, options) {
      calls.push({ command, args, options });
      return child;
    },
    sendToRenderer: (channel, payload) => events.push([channel, payload]),
  }));

  const started = await publisher.start(cwd, {
    version: "1.5.5",
    notes: "一键发布回归",
    connectionId: "cloud-id",
  });
  assert.equal(started.started, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].command, "C:/runtime/node.exe");
  assert.deepEqual(calls[0].args, [path.join(cwd, "tools", "publish-site.js"), "--notes=一键发布回归", "--update-only"]);
  assert.equal(calls[0].options.shell, false);
  assert.equal(calls[0].options.env.PI_SITE_BASE_URL, "http://175.16.7.116:10987");
  assert.equal(calls[0].options.env.PI_SITE_REMOTE_ROOT, RELEASE_REMOTE_ROOT);
  assert.equal(calls[0].options.env.PI_SITE_SSH_AUTH, "key");
  assert.equal("PI_SITE_SSH_PASSWORD" in calls[0].options.env, false);
  assert.equal(calls[0].options.env.PI_SITE_SSHPASS_PATH, "C:/runtime/sshpass.exe");
  assert.equal(calls[0].options.env.PI_SITE_SSH_PATH, "C:/runtime/ssh.exe");
  assert.equal("ELECTRON_RUN_AS_NODE" in calls[0].options.env, false);
  assert.equal(JSON.parse(fs.readFileSync(path.join(cwd, "package.json"), "utf8")).version, "1.5.5");
  assert.match(fs.readFileSync(path.join(cwd, "release-notes.js"), "utf8"), /version: "1\.5\.5"/);

  const duplicate = await publisher.start(cwd, {
    version: "1.5.5",
    notes: "不会重复启动",
    connectionId: "cloud-id",
  });
  assert.equal(duplicate.started, false);
  assert.equal(calls.length, 1);

  child.stdout.write("[site-publish] Running unit tests\n");
  child.stdout.write("[site-publish] Opening resumable SSH upload\n");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(publisher.active.phase, "uploading");

  child.emit("close", 0, null);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(publisher.active, null);
  assert.equal(publisher.last.state, "succeeded");
  assert.equal(publisher.last.phase, "completed");
  assert.equal(events.at(-1)[1].type, "finished");
});

test("GUI publisher passes saved private-key authentication without exposing its passphrase", async (t) => {
  const cwd = temporaryProject(t);
  const keyPath = path.join(cwd, "release-key");
  fs.writeFileSync(keyPath, "fixture");
  const child = fakeChild();
  const calls = [];
  const events = [];
  const saved = connection({
    password: "",
    hasPassword: false,
    authType: "key",
    keyPath,
    passphrase: "private-key-secret",
    hasPassphrase: true,
  });
  const publisher = new SitePublisher(publisherOptions({
    listConnections: () => [saved],
    resolveConnection: () => saved,
    spawn(command, args, options) {
      calls.push({ command, args, options });
      return child;
    },
    sendToRenderer: (channel, payload) => events.push([channel, payload]),
  }));
  const status = await publisher.status(cwd);
  assert.equal(status.connections[0].authType, "key");
  assert.equal(status.connections[0].hasCredential, true);
  assert.doesNotMatch(JSON.stringify(status), /private-key-secret|release-key/);

  await publisher.start(cwd, { version: "1.5.5", notes: "key release", connectionId: saved.id });
  assert.equal(calls[0].options.env.PI_SITE_SSH_AUTH, "key");
  assert.equal(calls[0].options.env.PI_SITE_SSH_KEY, keyPath);
  assert.equal(calls[0].options.env.PI_SITE_SSH_KEY_PASSPHRASE, "private-key-secret");
  assert.equal("PI_SITE_SSH_PASSWORD" in calls[0].options.env, false);
  assert.doesNotMatch(JSON.stringify(calls[0].args), /private-key-secret/);
  child.stdout.write("passphrase=private-key-secret\n");
  await new Promise((resolve) => setImmediate(resolve));
  assert.doesNotMatch(JSON.stringify(events), /private-key-secret/);
  assert.match(JSON.stringify(events), /已隐藏/);
  child.emit("close", 0, null);
});

test("publisher rejects password authentication while saving configuration", async (t) => {
  const cwd = temporaryProject(t);
  let spawned = false;
  const passwordConnection = connection({ authType: "password", password: "secret", hasPassword: true });
  const publisher = new SitePublisher(publisherOptions({
    listConnections: () => [passwordConnection],
    resolveConnection: () => passwordConnection,
    spawn() { spawned = true; return fakeChild(); },
  }));
  const status = await publisher.status(cwd);
  assert.deepEqual(status.connections, []);
  await assert.rejects(
    publisher.configure(cwd, { baseUrl: "https://download.example.test", connectionId: passwordConnection.id }),
    /未找到体检中心服务器的密钥 SSH 连接/,
  );
  assert.equal(spawned, false);
});

test("publisher requires configuration before a direct start", async (t) => {
  const cwd = temporaryProject(t);
  let spawned = false;
  let fetched = false;
  const custom = connection({ id: "custom", host: "deploy.example.test" });
  const publisher = new SitePublisher(publisherOptions({
    listConnections: () => [custom],
    resolveConnection: () => custom,
    loadPublishConfig: () => null,
    fetchPublicVersion: async () => { fetched = true; return "1.5.4"; },
    spawn() { spawned = true; return fakeChild(); },
  }));
  const status = await publisher.status(cwd);
  assert.equal(status.configured, false);
  assert.equal(fetched, false);
  await assert.rejects(
    publisher.start(cwd, { version: "1.5.5", notes: "release" }),
    /未找到体检中心服务器的密钥 SSH 连接/,
  );
  assert.equal(spawned, false);
  assert.equal(JSON.parse(fs.readFileSync(path.join(cwd, "package.json"), "utf8")).version, "1.5.4");
});

test("stale custom settings cannot redirect the fixed publication target", async (t) => {
  const cwd = temporaryProject(t);
  const child = fakeChild();
  const calls = [];
  let savedConfig = null;
  const custom = connection({
    id: "custom",
    name: "自定义发布机",
    host: "deploy.example.test",
    port: 2222,
    username: "release",
  });
  const medicalCenter = connection();
  const publisher = new SitePublisher(publisherOptions({
    listConnections: () => [custom, medicalCenter],
    resolveConnection: (id) => id === medicalCenter.id ? medicalCenter : id === custom.id ? custom : null,
    loadPublishConfig: () => savedConfig || ({ baseUrl: "https://download.example.test", connectionId: custom.id }),
    savePublishConfig: (config) => { savedConfig = config; },
    spawn(command, args, options) {
      calls.push({ command, args, options });
      return child;
    },
  }));

  const configured = await publisher.configure(cwd);
  assert.equal(configured.configured, true);
  assert.deepEqual(savedConfig, {
    baseUrl: "http://175.16.7.116:10987",
    connectionId: "cloud-id",
  });

  await publisher.start(cwd, { version: "1.5.5", notes: "custom release", connectionId: "ignored" });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].options.env.PI_SITE_BASE_URL, "http://175.16.7.116:10987");
  assert.equal(calls[0].options.env.PI_SITE_SSH_HOST, "175.16.7.116");
  assert.equal(calls[0].options.env.PI_SITE_SSH_PORT, "1022");
  assert.equal(calls[0].options.env.PI_SITE_SSH_USER, "ubuntu");
  assert.equal(calls[0].options.env.PI_SITE_REMOTE_ROOT, RELEASE_REMOTE_ROOT);
  child.emit("close", 0, null);
});

test("publisher does not retry failed child processes and supports one tree cancellation", async (t) => {
  const cwd = temporaryProject(t);
  const child = fakeChild();
  let spawns = 0;
  let kills = 0;
  const publisher = new SitePublisher(publisherOptions({
    spawn() { spawns += 1; return child; },
    killTree(proc) { kills += 1; proc.kill(); },
  }));
  const started = await publisher.start(cwd, { version: "1.5.5", notes: "release", connectionId: "cloud-id" });
  const cancelled = publisher.cancel(started.job.id);
  assert.equal(cancelled.job.phase, "cancelling");
  assert.equal(kills, 1);
  child.emit("close", null, "SIGTERM");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(spawns, 1);
  assert.equal(publisher.last.state, "cancelled");
});

test("GUI publication wiring is development-only and portable Node is reused", () => {
  const main = fs.readFileSync(path.join(ROOT, "src", "main", "main.js"), "utf8");
  const preload = fs.readFileSync(path.join(ROOT, "src", "main", "preload.js"), "utf8");
  const gitIpc = fs.readFileSync(path.join(ROOT, "src", "main", "git-ipc.js"), "utf8");
  const panel = fs.readFileSync(path.join(ROOT, "src", "renderer", "git-panel.js"), "utf8");
  const publishTool = fs.readFileSync(path.join(ROOT, "tools", "publish-site.js"), "utf8");
  assert.match(main, /app\.isPackaged \? null : require\("\.\/site-publisher"\)/);
  assert.match(main, /new SitePublisher/);
  assert.match(main, /loadPublishConfig/);
  assert.match(preload, /gitSitePublishConfigure/);
  assert.match(preload, /gitSitePublishStart/);
  assert.match(preload, /onGitSitePublishEvent/);
  assert.match(gitIpc, /gitproj:sitePublishConfigure/);
  assert.match(gitIpc, /gitproj:sitePublishStart/);
  assert.match(panel, /sitePublishUi\.buttonHtml/);
  assert.match(publishTool, /runCommand\(process\.execPath, \["--test"/);
  assert.match(publishTool, /process\.platform === "darwin" && !options\.updateOnly/);
  assert.doesNotMatch(publishTool, /runCommand\("node", \["tools\/pack\.js"/);
});
