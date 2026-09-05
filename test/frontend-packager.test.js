"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const zlib = require("node:zlib");
const { EventEmitter } = require("node:events");
const { PassThrough } = require("node:stream");
const test = require("node:test");

const { createZipFromDirectory } = require("../src/main/zip-directory");
const {
  FrontendPackager,
  inspectFrontendProject,
  replaceArtifact,
} = require("../src/main/frontend-packager");

function tempDirectory(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "pi-frontend-pack-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function projectFixture(t, scripts = { build: "vite build" }) {
  const cwd = tempDirectory(t);
  fs.writeFileSync(path.join(cwd, "package.json"), `${JSON.stringify({ name: "frontend-fixture", scripts }, null, 2)}\n`);
  return cwd;
}

function fakeChild() {
  const child = new EventEmitter();
  child.pid = 4821;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  return child;
}

async function waitFor(check, timeoutMs = 3000) {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > timeoutMs) throw new Error("waitFor timed out");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function readZipEntries(file) {
  const archive = fs.readFileSync(file);
  const entries = new Map();
  let offset = 0;
  while (offset + 46 <= archive.length && archive.readUInt32LE(offset) !== 0x02014b50) offset += 1;
  while (offset + 46 <= archive.length && archive.readUInt32LE(offset) === 0x02014b50) {
    const method = archive.readUInt16LE(offset + 10);
    const compressedSize = archive.readUInt32LE(offset + 20);
    const nameLength = archive.readUInt16LE(offset + 28);
    const extraLength = archive.readUInt16LE(offset + 30);
    const commentLength = archive.readUInt16LE(offset + 32);
    const localOffset = archive.readUInt32LE(offset + 42);
    const name = archive.subarray(offset + 46, offset + 46 + nameLength).toString("utf8");
    if (!name.endsWith("/")) {
      assert.equal(archive.readUInt32LE(localOffset), 0x04034b50);
      const localNameLength = archive.readUInt16LE(localOffset + 26);
      const localExtraLength = archive.readUInt16LE(localOffset + 28);
      const dataOffset = localOffset + 30 + localNameLength + localExtraLength;
      const compressed = archive.subarray(dataOffset, dataOffset + compressedSize);
      entries.set(name, method === 8 ? zlib.inflateRawSync(compressed) : Buffer.from(compressed));
    }
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

test("frontend project inspection requires a root build script", (t) => {
  const eligible = projectFixture(t);
  assert.deepEqual(
    { eligible: inspectFrontendProject(eligible).eligible, command: inspectFrontendProject(eligible).commandLabel },
    { eligible: true, command: "npm run build" }
  );
  const missingBuild = projectFixture(t, { test: "node test.js" });
  assert.equal(inspectFrontendProject(missingBuild).eligible, false);
  assert.match(inspectFrontendProject(missingBuild).reason, /没有 build 脚本/);
  assert.equal(inspectFrontendProject(path.join(eligible, "missing")).eligible, false);
});

test("ZIP writer includes nested and hidden dist files with readable content", async (t) => {
  const cwd = tempDirectory(t);
  const dist = path.join(cwd, "dist");
  fs.mkdirSync(path.join(dist, "assets"), { recursive: true });
  fs.mkdirSync(path.join(dist, "empty"));
  fs.writeFileSync(path.join(dist, "index.html"), "<h1>PI</h1>\n");
  fs.writeFileSync(path.join(dist, ".headers"), "/assets/* cache\n");
  fs.writeFileSync(path.join(dist, "assets", "app.js"), "console.log('ok');\n");
  const archive = path.join(cwd, "dist.zip");

  const result = await createZipFromDirectory(dist, archive);
  assert.equal(result.entries, 5);
  assert.ok(result.bytes > 100);
  const entries = readZipEntries(archive);
  assert.equal(entries.get("index.html").toString(), "<h1>PI</h1>\n");
  assert.equal(entries.get(".headers").toString(), "/assets/* cache\n");
  assert.equal(entries.get("assets/app.js").toString(), "console.log('ok');\n");
});

test("successful build packages dist once and replaces the previous artifact", async (t) => {
  const cwd = projectFixture(t);
  const dist = path.join(cwd, "dist");
  fs.mkdirSync(dist);
  fs.writeFileSync(path.join(dist, "index.html"), "new build");
  fs.writeFileSync(path.join(cwd, "dist.zip"), "old artifact");
  const child = fakeChild();
  const spawns = [];
  const events = [];
  const packager = new FrontendPackager({
    npmRuntime: () => ({ executable: "C:/runtime/node.exe", args: ["C:/runtime/npm-cli.js", "run", "build"] }),
    spawn(command, args, options) {
      spawns.push({ command, args, options });
      return child;
    },
    sendToRenderer: (channel, payload) => events.push([channel, payload]),
  });

  const started = await packager.start(cwd);
  const duplicate = await packager.start(cwd);
  assert.equal(started.started, true);
  assert.equal(duplicate.started, false);
  assert.equal(spawns.length, 1);
  assert.equal(spawns[0].command, "C:/runtime/node.exe");
  assert.deepEqual(spawns[0].args, ["C:/runtime/npm-cli.js", "run", "build"]);
  assert.equal(path.basename(spawns[0].options.cwd), path.basename(cwd));
  assert.ok(fs.existsSync(path.join(spawns[0].options.cwd, "package.json")));
  assert.equal(spawns[0].options.shell, false);

  child.stdout.write("vite v7 building for production...\n");
  child.emit("close", 0);
  await waitFor(() => packager.last && packager.last.state === "succeeded");
  assert.notEqual(fs.readFileSync(path.join(cwd, "dist.zip"), "utf8"), "old artifact");
  assert.equal(readZipEntries(path.join(cwd, "dist.zip")).get("index.html").toString(), "new build");
  assert.equal(packager.active, null);
  assert.equal(path.basename(packager.last.artifact), "dist.zip");
  assert.ok(events.some(([, event]) => event.type === "output" && event.phase === "packaging"));
  assert.equal(events.at(-1)[1].type, "finished");
});

test("failed build keeps the previous dist.zip and never starts compression", async (t) => {
  const cwd = projectFixture(t);
  fs.mkdirSync(path.join(cwd, "dist"));
  fs.writeFileSync(path.join(cwd, "dist.zip"), "known good artifact");
  const child = fakeChild();
  let compressed = false;
  const packager = new FrontendPackager({
    npmRuntime: () => ({ executable: "node", args: ["npm-cli.js", "run", "build"] }),
    spawn: () => child,
    zipDirectory: async () => { compressed = true; },
  });

  await packager.start(cwd);
  child.stderr.write("build failed\n");
  child.emit("close", 2);
  await waitFor(() => packager.last && packager.last.state === "failed");
  assert.equal(compressed, false);
  assert.equal(fs.readFileSync(path.join(cwd, "dist.zip"), "utf8"), "known good artifact");
  assert.match(packager.last.error, /退出码 2/);
});

test("cancelling a build kills its process once and preserves dist.zip", async (t) => {
  const cwd = projectFixture(t);
  fs.writeFileSync(path.join(cwd, "dist.zip"), "previous artifact");
  const child = fakeChild();
  let kills = 0;
  const packager = new FrontendPackager({
    npmRuntime: () => ({ executable: "node", args: ["npm-cli.js", "run", "build"] }),
    spawn: () => child,
    killTree: () => { kills += 1; },
  });

  const started = await packager.start(cwd);
  assert.equal(packager.cancel(started.job.id).cancelled, true);
  assert.equal(packager.cancel(started.job.id).cancelled, true);
  assert.equal(kills, 1);
  child.emit("close", null);
  await waitFor(() => packager.last && packager.last.state === "cancelled");
  assert.equal(fs.readFileSync(path.join(cwd, "dist.zip"), "utf8"), "previous artifact");
});

test("artifact replacement rolls the old file back when publishing fails", async (t) => {
  const cwd = tempDirectory(t);
  const artifact = path.join(cwd, "dist.zip");
  const temp = path.join(cwd, "new.zip");
  fs.writeFileSync(artifact, "old");
  fs.writeFileSync(temp, "new");
  const originalRename = fs.promises.rename;
  let calls = 0;
  fs.promises.rename = async (...args) => {
    calls += 1;
    if (calls === 2) throw new Error("publish denied");
    return originalRename(...args);
  };
  t.after(() => { fs.promises.rename = originalRename; });

  await assert.rejects(replaceArtifact(temp, artifact), /publish denied/);
  assert.equal(fs.readFileSync(artifact, "utf8"), "old");
});

test("frontend packaging IPC and renderer wiring remain connected", () => {
  const root = path.join(__dirname, "..");
  const main = fs.readFileSync(path.join(root, "src/main/main.js"), "utf8");
  const lifecycle = fs.readFileSync(path.join(root, "src/main/app-lifecycle.js"), "utf8");
  const appSource = `${main}\n${lifecycle}`;
  const preload = fs.readFileSync(path.join(root, "src/main/preload.js"), "utf8");
  const ipc = fs.readFileSync(path.join(root, "src/main/git-ipc.js"), "utf8");
  const panel = fs.readFileSync(path.join(root, "src/renderer/git-panel.js"), "utf8");
  const lazyPanels = fs.readFileSync(path.join(root, "src/renderer/lazy-panels.js"), "utf8");
  assert.match(appSource, /new FrontendPackager/);
  assert.match(appSource, /frontendPackager\.shutdown/);
  assert.match(preload, /gitFrontendPackStart/);
  assert.match(preload, /onGitFrontendPackEvent/);
  assert.match(ipc, /gitproj:frontendPackStart/);
  assert.match(panel, /frontendPackUi\.buttonHtml/);
  assert.match(lazyPanels, /frontend-pack-ui\.js/);
});
