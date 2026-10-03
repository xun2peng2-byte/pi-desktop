"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { EventEmitter } = require("node:events");
const { PassThrough } = require("node:stream");
const test = require("node:test");

const {
  PUBLISH_TARGETS,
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

function aliyunConnection(overrides = {}) {
  return connection({ id: "aliyun-id", name: "阿里云服务器", host: "47.251.176.197", port: 22, username: "root", ...overrides });
}

function publisherOptions(overrides = {}) {
  const saved = [connection(), aliyunConnection()];
  return {
    listConnections: () => saved,
    resolveConnection: (id) => saved.find((item) => item.id === id) || null,
    knownHostsFile: () => "C:/state/known-hosts",
    sshRuntime: () => ({
      available: true,
      sshpassPath: "C:/runtime/sshpass.exe",
      sshPath: "C:/runtime/ssh.exe",
    }),
    sendToRenderer() {},
    fetchPublicRelease: async () => ({ version: "1.5.4", installers: true }),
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
  assert.equal(matchingReleaseTarget(aliyunConnection(), PUBLISH_TARGETS[1]), true);
  assert.equal(matchingReleaseTarget(aliyunConnection(), PUBLISH_TARGETS[0]), false);
  assert.equal(matchingReleaseTarget(aliyunConnection({ username: "ubuntu" }), PUBLISH_TARGETS[1]), false);
  const publisher = new SitePublisher(publisherOptions());
  assert.equal(stripTerminalControls("ok\u001b[31m failed"), "ok failed");
  assert.equal(publisher.sanitizeOutput("passphrase=key-secret", ["key-secret"]), "passphrase=[已隐藏]");
});

test("status repairs stale settings to the fixed release sites", async (t) => {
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
  assert.deepEqual(status.configuration, {
    targets: [{ id: "tjzx", connectionId: "cloud-id" }, { id: "aliyun", connectionId: "aliyun-id" }],
    selected: ["tjzx", "aliyun"],
  });
  assert.deepEqual(migrated, status.configuration);
  assert.deepEqual(status.targets.map((target) => [target.id, target.baseUrl, target.connectionId, target.publicVersion, target.fullDeploy]), [
    ["tjzx", "http://175.16.7.116:10987", "cloud-id", "1.5.4", false],
    ["aliyun", "https://routercode.top/pi-desktop", "aliyun-id", "1.5.4", false],
  ]);
  assert.deepEqual(status.connections[0], {
    id: "cloud-id",
    name: "核云",
    host: "175.16.7.116",
    port: 1022,
    username: "ubuntu",
    authType: "key",
    hasPassword: false,
    hasCredential: true,
  });
  assert.doesNotMatch(JSON.stringify(status), /"authType":"password"|keyPath/);
});

test("status uses the highest site version and marks a new site for a full deployment", async (t) => {
  const cwd = temporaryProject(t, "pi-desktop", "1.5.4");
  const publisher = new SitePublisher(publisherOptions({
    fetchPublicRelease: async (baseUrl) => baseUrl.includes("routercode")
      ? { version: null, installers: false }
      : { version: "1.5.9", installers: true },
  }));
  const status = await publisher.status(cwd);
  assert.equal(status.publicError, null);
  assert.equal(status.publicVersion, "1.5.9");
  assert.equal(status.suggestedVersion, "1.5.10");
  assert.deepEqual(status.targets.map((target) => [target.id, target.publicVersion, target.fullDeploy]), [
    ["tjzx", "1.5.9", false],
    ["aliyun", null, true],
  ]);

  const failing = new SitePublisher(publisherOptions({
    fetchPublicRelease: async (baseUrl) => {
      if (baseUrl.includes("routercode")) throw new Error("版本服务连接超时");
      return { version: "1.5.9", installers: true };
    },
  }));
  const failed = await failing.status(cwd);
  assert.equal(failed.publicError, "阿里云服务器：版本服务连接超时");
  await assert.rejects(failing.start(cwd, { version: "1.5.10", notes: "release" }), /阿里云服务器：版本服务连接超时/);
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
  assert.deepEqual(JSON.parse(calls[0].options.env.PI_SITE_TARGETS), [
    { id: "tjzx", identityFile: "", identityPassphrase: "" },
    { id: "aliyun", identityFile: "", identityPassphrase: "" },
  ]);
  assert.equal("PI_SITE_BASE_URL" in calls[0].options.env, false);
  assert.equal("PI_SITE_REMOTE_ROOT" in calls[0].options.env, false);
  assert.equal(calls[0].options.env.PI_SITE_SSH_AUTH, "key");
  assert.deepEqual(started.job.targets.map((target) => target.id), ["tjzx", "aliyun"]);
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
  const aliyun = aliyunConnection({ keyPath });
  const publisher = new SitePublisher(publisherOptions({
    listConnections: () => [saved, aliyun],
    resolveConnection: (id) => [saved, aliyun].find((item) => item.id === id) || null,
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
  assert.deepEqual(JSON.parse(calls[0].options.env.PI_SITE_TARGETS), [
    { id: "tjzx", identityFile: keyPath, identityPassphrase: "private-key-secret" },
    { id: "aliyun", identityFile: keyPath, identityPassphrase: "" },
  ]);
  assert.equal("PI_SITE_SSH_KEY" in calls[0].options.env, false);
  assert.equal("PI_SITE_SSH_KEY_PASSPHRASE" in calls[0].options.env, false);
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
  const passwordConnection = aliyunConnection({ authType: "password", password: "secret", hasPassword: true });
  const medicalCenter = connection();
  const publisher = new SitePublisher(publisherOptions({
    listConnections: () => [medicalCenter, passwordConnection],
    resolveConnection: (id) => [medicalCenter, passwordConnection].find((item) => item.id === id) || null,
    spawn() { spawned = true; return fakeChild(); },
  }));
  const status = await publisher.status(cwd);
  assert.deepEqual(status.connections.map((item) => item.id), ["cloud-id"]);
  assert.equal(status.configured, false);
  assert.match(status.configError, /阿里云服务器（root@47\.251\.176\.197:22）的密钥 SSH 连接/);
  await assert.rejects(
    publisher.configure(cwd, { baseUrl: "https://download.example.test", connectionId: passwordConnection.id }),
    /阿里云服务器/,
  );
  await assert.rejects(publisher.start(cwd, { version: "1.5.5", notes: "release" }), /阿里云服务器/);
  assert.equal(spawned, false);
});

test("publisher requires configuration before a direct start", async (t) => {
  const cwd = temporaryProject(t);
  let spawned = false;
  const custom = connection({ id: "custom", host: "deploy.example.test" });
  const publisher = new SitePublisher(publisherOptions({
    listConnections: () => [custom],
    resolveConnection: () => custom,
    loadPublishConfig: () => null,
    spawn() { spawned = true; return fakeChild(); },
  }));
  const status = await publisher.status(cwd);
  assert.equal(status.configured, false);
  // 线上版本只读公网地址，没有 SSH 连接也能显示，方便在表单里切换选择
  assert.deepEqual(status.targets.map((target) => [target.id, target.connectionId, target.publicVersion]), [
    ["tjzx", "", "1.5.4"],
    ["aliyun", "", "1.5.4"],
  ]);
  await assert.rejects(
    publisher.start(cwd, { version: "1.5.5", notes: "release" }),
    /未找到体检中心服务器.*阿里云服务器.*的密钥 SSH 连接/,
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
  const aliyun = aliyunConnection();
  const publisher = new SitePublisher(publisherOptions({
    listConnections: () => [custom, medicalCenter, aliyun],
    resolveConnection: (id) => [custom, medicalCenter, aliyun].find((item) => item.id === id) || null,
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
    targets: [{ id: "tjzx", connectionId: "cloud-id" }, { id: "aliyun", connectionId: "aliyun-id" }],
    selected: ["tjzx", "aliyun"],
  });

  const previous = process.env.PI_SITE_SSH_HOST;
  process.env.PI_SITE_SSH_HOST = "deploy.example.test";
  try {
    await publisher.start(cwd, { version: "1.5.5", notes: "custom release", connectionId: "ignored" });
  } finally {
    if (previous === undefined) delete process.env.PI_SITE_SSH_HOST;
    else process.env.PI_SITE_SSH_HOST = previous;
  }
  assert.equal(calls.length, 1);
  assert.deepEqual(JSON.parse(calls[0].options.env.PI_SITE_TARGETS).map((target) => target.id), ["tjzx", "aliyun"]);
  assert.equal("PI_SITE_SSH_HOST" in calls[0].options.env, false);
  child.emit("close", 0, null);
});

test("GUI can publish to one selected server and remembers the choice for one-click publishing", async (t) => {
  const cwd = temporaryProject(t);
  const calls = [];
  let savedConfig = null;
  const children = [];
  const publisher = new SitePublisher(publisherOptions({
    loadPublishConfig: () => savedConfig,
    savePublishConfig: (config) => { savedConfig = config; },
    spawn(command, args, options) {
      calls.push({ command, args, options });
      const child = fakeChild();
      children.push(child);
      return child;
    },
  }));

  const started = await publisher.start(cwd, { version: "1.5.5", notes: "只发阿里云", targets: ["aliyun"] });
  assert.deepEqual(JSON.parse(calls[0].options.env.PI_SITE_TARGETS).map((target) => target.id), ["aliyun"]);
  assert.deepEqual(started.job.targets.map((target) => target.name), ["阿里云服务器"]);
  assert.deepEqual(savedConfig.selected, ["aliyun"]);
  children[0].emit("close", 0, null);
  await new Promise((resolve) => setImmediate(resolve));

  const status = await publisher.status(cwd);
  assert.deepEqual(status.selected, ["aliyun"]);
  assert.deepEqual(status.targets.map((target) => [target.id, target.selected]), [["tjzx", false], ["aliyun", true]]);

  // 主按钮不带选择：沿用上次保存的服务器
  await publisher.start(cwd, { version: "1.5.6", notes: "一键发布" });
  assert.deepEqual(JSON.parse(calls[1].options.env.PI_SITE_TARGETS).map((target) => target.id), ["aliyun"]);
  children[1].emit("close", 0, null);
  await new Promise((resolve) => setImmediate(resolve));

  // 两台都选，按固定顺序传给发布脚本
  await publisher.start(cwd, { version: "1.5.7", notes: "两台", targets: ["aliyun", "tjzx"] });
  assert.deepEqual(JSON.parse(calls[2].options.env.PI_SITE_TARGETS).map((target) => target.id), ["tjzx", "aliyun"]);
  assert.deepEqual(savedConfig.selected, ["tjzx", "aliyun"]);
  children[2].emit("close", 0, null);
  await new Promise((resolve) => setImmediate(resolve));

  await assert.rejects(publisher.start(cwd, { version: "1.5.8", notes: "x", targets: [] }), /至少选择一台/);
  await assert.rejects(publisher.start(cwd, { version: "1.5.8", notes: "x", targets: ["other"] }), /未知的发布服务器：other/);
  await assert.rejects(publisher.start(cwd, { version: "1.5.8", notes: "x", targets: "tjzx" }), /选择无效/);
  assert.equal(calls.length, 3);
});

test("only selected servers need SSH connections, reachable versions, and a lower online version", async (t) => {
  const cwd = temporaryProject(t);
  const calls = [];
  let savedConfig = null;
  const medicalCenter = connection();
  const publisher = new SitePublisher(publisherOptions({
    loadPublishConfig: () => savedConfig,
    savePublishConfig: (config) => { savedConfig = config; },
    // 阿里云没有密钥连接，且线上版本读取失败
    listConnections: () => [medicalCenter],
    resolveConnection: (id) => id === medicalCenter.id ? medicalCenter : null,
    fetchPublicRelease: async (baseUrl) => {
      if (baseUrl.includes("routercode")) throw new Error("版本服务连接超时");
      return { version: "1.5.9", installers: true };
    },
    spawn(command, args, options) {
      calls.push({ command, args, options });
      return fakeChild();
    },
  }));

  const all = await publisher.status(cwd);
  assert.equal(all.configured, false);
  assert.equal(all.publicError, "阿里云服务器：版本服务连接超时");
  await assert.rejects(publisher.start(cwd, { version: "1.5.10", notes: "x" }), /阿里云服务器/);
  await assert.rejects(publisher.start(cwd, { version: "1.5.10", notes: "x", targets: ["aliyun"] }), /阿里云服务器/);
  await assert.rejects(publisher.start(cwd, { version: "1.5.9", notes: "x", targets: ["tjzx"] }), /必须高于体检中心服务器线上版本 1\.5\.9/);

  await publisher.start(cwd, { version: "1.5.10", notes: "只发体检中心", targets: ["tjzx"] });
  assert.deepEqual(JSON.parse(calls[0].options.env.PI_SITE_TARGETS).map((target) => target.id), ["tjzx"]);
  const status = await publisher.status(cwd);
  assert.equal(status.configured, true);
  assert.equal(status.publicError, null);
  assert.deepEqual(status.selected, ["tjzx"]);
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
  assert.match(publishTool, /process\.platform === "darwin" && full/);
  assert.doesNotMatch(publishTool, /runCommand\("node", \["tools\/pack\.js"/);
});
