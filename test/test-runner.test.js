const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const ROOT = path.join(__dirname, "..");
const runner = require(path.join(ROOT, "src", "main", "extensions", "test-runner-core.js"));
const CANCELLATION_POLL_ATTEMPTS = 120;
const CANCELLATION_POLL_INTERVAL_MS = 50;

function writeFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-test-runner-fixture-"));
  fs.mkdirSync(path.join(dir, "tools"), { recursive: true });
  fs.writeFileSync(path.join(dir, "tools", "start.js"), [
    "const fs = require('node:fs');",
    "const net = require('node:net');",
    "const path = require('node:path');",
    "const userData = process.argv.find((value) => value.startsWith('--user-data-dir=')).slice(16);",
    "fs.mkdirSync(userData, { recursive: true });",
    "const config = JSON.parse(fs.readFileSync(path.join(userData, 'pi-desktop-config.json')));",
    "if (config.chatKernelMode !== 'pi') throw new Error('test run must not auto-discover subscription kernels');",
    "if (fs.existsSync(path.join(process.env.PI_CODING_AGENT_DIR, 'models.json')) && config.lastSelectedModel?.provider !== 'fixture') throw new Error('fixture was not selected');",
    "const server = net.createServer((socket) => { socket.on('error', () => {}); socket.end(); });",
    "server.listen(0, '127.0.0.1', () => {",
    "  fs.writeFileSync(path.join(userData, 'DevToolsActivePort'), `${server.address().port}\\nfake\\n`);",
    "});",
    "setInterval(() => {}, 1000);",
    "process.on('SIGTERM', () => server.close(() => process.exit(0)));",
  ].join("\n"));
  fs.writeFileSync(path.join(dir, "check.js"), [
    "const fs = require('node:fs');",
    "const net = require('node:net');",
    "const path = require('node:path');",
    "const [id, waitMs] = process.argv.slice(2);",
    "setTimeout(() => {",
    "  const result = { id, cdpPort: Number(process.env.CDP_PORT), root: process.env.PI_TEST_ROOT, agent: process.env.PI_CODING_AGENT_DIR, session: process.env.PI_CODING_AGENT_SESSION_DIR, home: process.env.HOME, userProfile: process.env.USERPROFILE, codex: process.env.CODEX_HOME, temp: process.env.TMP, artifacts: process.env.PI_TEST_ARTIFACT_DIR, hasModels: fs.existsSync(path.join(process.env.PI_CODING_AGENT_DIR, 'models.json')) };",
    "  const socket = net.createConnection(result.cdpPort, '127.0.0.1');",
    "  socket.once('connect', () => { fs.writeFileSync(path.join(process.env.PI_TEST_ARTIFACT_DIR, `${id}.json`), JSON.stringify(result)); socket.end(); process.exit(0); });",
    "  socket.once('error', (error) => { console.error(error.message); process.exit(1); });",
    `}, Number(waitMs));`,
  ].join("\n"));
  fs.writeFileSync(path.join(dir, "models.json"), '{"providers":{"fixture":{"models":[{"id":"local"}]}}}');
  return dir;
}

function nodeCommand(script, ...args) {
  const quote = (value) => JSON.stringify(value.replaceAll("\\", "/"));
  return [quote(process.execPath), quote(script), ...args.map(String).map(quote)].join(" ");
}

test("test runner isolates concurrent UI tasks and cancels only one task", async () => {
  const fixture = writeFixture();
  const tempBase = fs.mkdtempSync(path.join(os.tmpdir(), "pi-test-runner-root-"));
  const firstAbort = new AbortController();
  let firstReady;
  let secondReady;
  const firstReadyPromise = new Promise((resolve) => { firstReady = resolve; });
  const secondReadyPromise = new Promise((resolve) => { secondReady = resolve; });
  try {
    const first = runner.runIsolatedTest({
      cwd: fixture,
      command: nodeCommand(path.join(fixture, "check.js"), "first", 2500),
      ui: true,
      nodePath: process.execPath,
      tempBase,
      signal: firstAbort.signal,
      onReady: firstReady,
    });
    const second = runner.runIsolatedTest({
      cwd: fixture,
      command: nodeCommand(path.join(fixture, "check.js"), "second", 500),
      ui: true,
      nodePath: process.execPath,
      tempBase,
      modelsFile: "models.json",
      onReady: secondReady,
    });
    const [firstInfo, secondInfo] = await Promise.all([firstReadyPromise, secondReadyPromise]);
    firstAbort.abort();
    const [firstResult, secondResult] = await Promise.all([first, second]);

    assert.equal(firstResult.cancelled, true);
    assert.equal(secondResult.exitCode, 0);
    assert.notEqual(firstResult.cdpPort, secondResult.cdpPort);
    for (const key of ["root", "userData", "agentDir", "sessionDir", "home", "codexHome", "temp", "artifactDir"]) {
      assert.notEqual(firstInfo.isolation[key], secondInfo.isolation[key], key);
    }
    const secondOutput = JSON.parse(fs.readFileSync(path.join(secondResult.artifactDir, "second.json"), "utf8"));
    assert.equal(secondOutput.cdpPort, secondResult.cdpPort);
    assert.equal(secondOutput.artifacts, secondResult.artifactDir);
    assert.equal(secondOutput.hasModels, true);
    assert.equal(fs.existsSync(firstResult.isolation.root), false);
    assert.equal(fs.existsSync(secondResult.isolation.root), false);
  } finally {
    fs.rmSync(fixture, { recursive: true, force: true });
    fs.rmSync(tempBase, { recursive: true, force: true });
  }
});

test("test runner removes private environment values while preserving task paths", () => {
  const layout = runner.createLayout();
  try {
    const env = runner.buildTaskEnvironment({ OPENAI_API_KEY: "secret", PATH: "kept" }, layout);
    assert.equal(env.OPENAI_API_KEY, undefined);
    assert.equal(env.PATH, "kept");
    assert.equal(env.PI_CODING_AGENT_DIR, layout.agentDir);
    assert.equal(env.PI_CODING_AGENT_SESSION_DIR, layout.sessionDir);
    assert.equal(env.CODEX_HOME, layout.codexHome);
    assert.equal(env.PI_TEST_ARTIFACT_DIR, layout.artifactDir);
  } finally {
    fs.rmSync(layout.root, { recursive: true, force: true });
    fs.rmSync(layout.artifactDir, { recursive: true, force: true });
  }
});

test("test launcher keeps the Electron GUI visible on Windows", () => {
  const source = fs.readFileSync(path.join(ROOT, "tools", "start.js"), "utf8");
  assert.match(source, /windowsHide:\s*false/);
});

test("bundled extension registers the isolated test_run tool", async () => {
  const { loadExtensions } = await import("../vendor/pi/dist/core/extensions/loader.js");
  const extensionPath = path.join(ROOT, "src", "main", "extensions", "test-runner.ts");
  const loaded = await loadExtensions([extensionPath], ROOT);
  assert.deepEqual(loaded.errors, []);
  const definition = loaded.extensions[0].tools.get("test_run").definition;
  assert.match(JSON.stringify(definition.parameters), /timeoutSeconds/);
  assert.match(definition.description, /DevToolsActivePort/);
  assert.ok(loaded.extensions[0].tools.get("test_status"));
  assert.ok(loaded.extensions[0].tools.get("test_cancel"));
});

test("background test jobs can be queried and cancelled", async () => {
  const { loadExtensions } = await import("../vendor/pi/dist/core/extensions/loader.js");
  const extensionPath = path.join(ROOT, "src", "main", "extensions", "test-runner.ts");
  const loaded = await loadExtensions([extensionPath], ROOT);
  const tools = loaded.extensions[0].tools;
  const snapshots = [];
  const ctx = { ui: { setStatus(key, text) {
    assert.equal(key, "pi-desktop:test-jobs");
    snapshots.push(JSON.parse(text));
  } } };
  const started = await tools.get("test_run").definition.execute("job-1", {
    command: 'node -e "setTimeout(() => {}, 10000)"',
    background: true,
  }, undefined, undefined, ctx);
  const jobId = started.details.jobId;
  assert.equal(started.details.status, "running");
  assert.equal(snapshots[0][0].jobId, jobId);
  assert.equal(snapshots[0][0].command, 'node -e "setTimeout(() => {}, 10000)"');
  assert.ok(snapshots[0][0].startedAt > 0);
  const cancelled = await tools.get("test_cancel").definition.execute("cancel-1", { jobId });
  assert.equal(cancelled.details.status, "cancelling");
  assert.equal(snapshots.at(-1)[0].status, "cancelling");
  for (let attempt = 0; attempt < CANCELLATION_POLL_ATTEMPTS; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, CANCELLATION_POLL_INTERVAL_MS));
    const status = await tools.get("test_status").definition.execute("status-1", { jobId });
    if (status.details.status === "cancelled") {
      assert.deepEqual(snapshots.at(-1), []);
      fs.rmSync(status.details.result.artifactDir, { recursive: true, force: true });
      return;
    }
  }
  assert.fail("background test did not finish cancellation cleanup");
});
