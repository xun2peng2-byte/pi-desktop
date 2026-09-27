"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { randomUUID } = require("node:crypto");
const { snapshot, snapshots, proposal, sourcePath, applyChanges, restoreChanges, inspectPE } = require("../devtools/workspace");
const { Workbench, runStep } = require("../devtools/core");
const { EvidenceStore } = require("../devtools/store");
const { generate } = require("../devtools/agent");
const { SeepIntegration } = require("../devtools/seep");
const { removeDevelopmentWorkbench } = require("../tools/pack");
const { verifyNoWorkbench, verifyPackagedBundle } = require("../tools/package-prune");

function fixture(t, cleanup = true) {
  const root = fs.mkdtempSync(path.join(process.env.PI_TEST_ROOT || os.tmpdir(), "dev-workbench-"));
  fs.mkdirSync(path.join(root, "src"));
  fs.writeFileSync(path.join(root, "src/example.js"), "\ufeffconst value = 1;\r\n");
  if (cleanup) t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  return root;
}
function setup(t, options = {}) {
  const root = fixture(t, false);
  const store = new EvidenceStore(path.join(root, "evidence"));
  const steps = [];
  const manager = new Workbench({ root, store,
    generate: async ({ files }) => proposal({ summary: "change", changes: [{ path: "src/example.js", content: "const value = 2;\n" }] }, files),
    execute: async ({ step }) => { steps.push(step); return { exitCode: 0, output: "passed", artifactDir: root }; },
    ...options });
  t.after(async () => { await manager.stop(); store.close(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }); });
  return { root, store, manager, steps };
}
const ai = { mode: "ai", pack: true, paths: ["src/example.js"], prompt: "change", provider: "fixture", model: "fixture" };

test("source boundary rejects traversal, devices, secrets, links and oversized context", (t) => {
  const root = fixture(t);
  for (const name of ["../README.md", "/etc/passwd", "src/../README.md", "src/CON.js", "src/x:stream.js", "src/.env.json", "src/a\\b.js", "src/node_modules/a.js", "vendor/a.js"]) {
    assert.throws(() => sourcePath(root, name));
  }
  fs.linkSync(path.join(root, "src/example.js"), path.join(root, "src/hardlink.js"));
  assert.throws(() => snapshot(root, "src/hardlink.js"), /链接/);
  fs.unlinkSync(path.join(root, "src/hardlink.js"));
  assert.throws(() => snapshots(root, ["src/example.js", "src/EXAMPLE.js"]), /重复/);
  fs.writeFileSync(path.join(root, "src/huge.js"), Buffer.alloc(256 * 1024 + 1));
  assert.throws(() => snapshot(root, "src/huge.js"), /过大/);
  const files = snapshots(root, ["src/example.js"]);
  assert.throws(() => proposal({ summary: "x", changes: [{ path: "src/elsewhere.js", content: "x" }] }, files), /未授权/);
});

test("transaction preflight prevents stale overwrite; restore preserves BOM and refuses later edits", (t) => {
  const root = fixture(t);
  const files = snapshots(root, ["src/example.js", "src/new.js"]);
  const p = proposal({ summary: "x", changes: [{ path: files[0].path, content: "updated" }, { path: files[1].path, content: "new" }] }, files);
  fs.writeFileSync(path.join(root, files[0].path), "external change");
  assert.throws(() => applyChanges(root, p.changes, root), /文件已变化/);
  assert.equal(fs.existsSync(path.join(root, "src/new.js")), false);
  fs.writeFileSync(path.join(root, files[0].path), files[0].content);
  applyChanges(root, p.changes, root);
  fs.writeFileSync(path.join(root, "src/new.js"), "later edit");
  assert.throws(() => restoreChanges(root, p.changes), /后续修改/);
  assert.equal(fs.readFileSync(path.join(root, files[0].path), "utf8"), "updated");
  fs.writeFileSync(path.join(root, "src/new.js"), "new");
  restoreChanges(root, p.changes);
  assert.equal(snapshot(root, files[0].path).hash, files[0].hash);
  assert.equal(fs.existsSync(path.join(root, "src/new.js")), false);
});

test("AI result stays read-only until approval and pipeline runs all gates in order", async (t) => {
  const { root, store, manager, steps } = setup(t);
  const before = snapshot(root, ai.paths[0]);
  const run = manager.start(ai);
  assert.throws(() => manager.approve(run.id), /失效/);
  assert.throws(() => manager.start(ai), /已有任务/);
  await manager.pending;
  assert.equal(run.state, "awaiting_approval");
  assert.equal(snapshot(root, ai.paths[0]).hash, before.hash);
  manager.approve(run.id);
  assert.throws(() => manager.approve(run.id), /失效/);
  await manager.pending;
  assert.equal(run.state, "succeeded");
  assert.deepEqual(steps, ["lint", "test", "build", "pack"]);
  assert.ok(store.get(run.id).applied);
  assert.ok(fs.existsSync(path.join(store.runDir(run.id), "transaction.json")));
  manager.restore(run.id);
  assert.equal(snapshot(root, ai.paths[0]).hash, before.hash);
});

test("failed gate blocks build/pack and leaves evidence; no automatic rollback", async (t) => {
  const calls = [];
  const { manager, store } = setup(t, { execute: async ({ step }) => { calls.push(step); return { exitCode: step === "test" ? 1 : 0, output: "fixture failure" }; } });
  const run = manager.start(ai);
  await manager.pending;
  manager.approve(run.id);
  await manager.pending;
  assert.equal(run.state, "failed");
  assert.deepEqual(calls, ["lint", "test"]);
  assert.equal(store.get(run.id).steps[1].output, "fixture failure");
  assert.equal(run.applied, true);
  assert.equal(run.steps[2].state, "pending");
});

test("cancel during planning ignores late proposal; expiry and concurrent sessions reject approval", async (t) => {
  let resolve;
  const { manager, root } = setup(t, { generate: () => new Promise((r) => { resolve = r; }) });
  const run = manager.start(ai);
  await Promise.resolve();
  manager.cancel(run.id);
  resolve({ summary: "late", changes: [] });
  await manager.pending;
  assert.equal(run.state, "cancelled");
  assert.equal(snapshot(root, ai.paths[0]).content, "\ufeffconst value = 1;\r\n");
  const next = manager.start({ mode: "checks", pack: false });
  manager.idle = () => false;
  assert.throws(() => manager.approve(next.id), /会话/);
  manager.idle = () => true;
  next.expiresAt = 0;
  assert.throws(() => manager.approve(next.id), /失效/);
  manager.cancel(next.id);
});

test("cancel running command aborts signal and stops subsequent steps", async (t) => {
  const { manager } = setup(t, { execute: ({ signal }) => new Promise((resolve) => signal.addEventListener("abort", () => resolve({ exitCode: null, cancelled: true }), { once: true })) });
  const run = manager.start({ mode: "checks", pack: false });
  manager.approve(run.id);
  await Promise.resolve();
  manager.cancel(run.id);
  await manager.pending;
  assert.equal(run.state, "cancelled");
  assert.equal(run.steps[1].state, "pending");
  await assert.rejects(() => runStep({ step: "publish" }), /未知/);
});

test("source edits during verification invalidate the result before the next gate", async (t) => {
  const { manager, root } = setup(t, { execute: async ({ root }) => {
    fs.writeFileSync(path.join(root, "src/example.js"), "external edit during checks");
    return { exitCode: 0 };
  } });
  const run = manager.start(ai);
  await manager.pending;
  manager.approve(run.id);
  await manager.pending;
  assert.equal(run.state, "failed");
  assert.match(run.error, /源码已变化/);
  assert.equal(run.steps[1].state, "pending");
  assert.equal(snapshot(root, ai.paths[0]).content, "external edit during checks");
});

test("model adapter validates JSON and never enables tools (mock completion only)", async (t) => {
  const root = fixture(t);
  const files = snapshots(root, ["src/example.js"]);
  const options = { prompt: "implement", files, model: { maxTokens: 20000 } };
  const runtime = { completeSimple: async (_model, context, settings) => {
    assert.equal(context.tools, undefined);
    assert.equal(settings.maxTokens, 16384);
    assert.match(context.messages[0].content, /example.js/);
    return { stopReason: "stop", content: [{ type: "text", text: '```json\n{"summary":"ok","changes":[]}\n```' }] };
  } };
  assert.equal((await generate({ ...options, runtime })).summary, "ok");
  runtime.completeSimple = async () => ({ stopReason: "length", content: [] });
  await assert.rejects(() => generate({ ...options, runtime }), /未完整/);
  runtime.completeSimple = async () => ({ stopReason: "stop", content: [{ type: "text", text: "not JSON" }] });
  await assert.rejects(() => generate({ ...options, runtime }), /JSON/);
});

test("fixed command runner uses the selected Node and an isolated test environment", async (t) => {
  const root = fixture(t);
  fs.mkdirSync(path.join(root, "devtools"));
  fs.writeFileSync(path.join(root, "devtools/check.js"), "console.log(JSON.stringify({step:process.argv[2],isolated:!!process.env.PI_TEST_ROOT,node:process.execPath}));");
  const result = await runStep({ root, step: "lint", nodePath: process.execPath, onOutput: () => {} });
  t.after(() => fs.rmSync(result.artifactDir, { recursive: true, force: true }));
  assert.equal(result.exitCode, 0);
  assert.match(result.output, /\"step\":\"lint\",\"isolated\":true/);
  assert.ok(result.output.includes(JSON.stringify(process.execPath)));
});

test("PE worker records identity without pretending behavior is verified", (t) => {
  const root = fixture(t);
  const binary = Buffer.alloc(256);
  binary.writeUInt16LE(0x5a4d, 0); binary.writeUInt32LE(64, 0x3c);
  binary.writeUInt32LE(0x4550, 64); binary.writeUInt16LE(0x8664, 68); binary.writeUInt16LE(1, 70);
  binary.write(".text", 88); binary.writeUInt32LE(0x1000, 100);
  binary.writeUInt32LE(16, 104); binary.writeUInt32LE(160, 108);
  const file = path.join(root, "fixture.exe"); fs.writeFileSync(file, binary);
  const profile = inspectPE(file);
  assert.equal(profile.status, "fingerprint-only");
  assert.equal(profile.behaviorVerified, false);
  assert.equal(profile.sections[0].rva, 0x1000);
  binary.writeUInt32LE(300, 108); fs.writeFileSync(file, binary);
  assert.throws(() => inspectPE(file), /超出/);
});

test("Seep local project supports knowledge search and explicit MCP tool calls", async (t) => {
  const root = fixture(t);
  const project = path.join(root, "seep-project");
  const server = path.join(project, "Tool/mcp/seep_mcp_server.py");
  const kb = path.join(project, "Tool/mcp/Tool/reverselab/kb");
  fs.mkdirSync(path.dirname(server), { recursive: true });
  fs.mkdirSync(kb, { recursive: true });
  fs.writeFileSync(path.join(kb, "audit.md"), "# Client authority\nCWE-602 local authorization check.\n");
  fs.writeFileSync(server, `const readline = require('node:readline');
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line);
  if (message.id === undefined) return;
  const result = message.method === 'tools/list'
    ? { tools: [{ name: 'seep_status', description: 'Status', inputSchema: { type: 'object' } }] }
    : message.method === 'tools/call'
      ? { content: [{ type: 'text', text: message.params.name }] }
      : { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'fixture', version: '1' } };
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }) + '\\n');
});`);
  const seep = new SeepIntegration(path.join(root, "state"));
  assert.equal(seep.status().installed, false);
  assert.throws(() => seep.connect(root), /不是完整/);
  seep.connect(project);
  seep.setPython(process.execPath);
  assert.equal(seep.status().installed, true);
  assert.equal(seep.search("CWE-602")[0].path, "audit.md");
  assert.match(seep.read("audit.md").content, /authorization check/);
  assert.throws(() => seep.read("../secret.md"), /路径无效/);
  assert.equal((await seep.tools())[0].name, "seep_status");
  assert.equal((await seep.call({ name: "seep_status", args: {} })).content[0].text, "seep_status");
  await assert.rejects(() => seep.call({ name: "seep_missing", args: {} }), /未提供/);
  assert.equal(new SeepIntegration(path.join(root, "state")).status().installed, true);
});

test("SQLite recovers interrupted leases without automatic resumption", (t) => {
  const root = fixture(t);
  let store = new EvidenceStore(root);
  const id = randomUUID();
  store.save({ id, state: "running", changes: [] });
  store.close();
  store = new EvidenceStore(root);
  assert.equal(store.get(id).state, "interrupted");
  store.profile({ sha256: "a", status: "fingerprint-only" });
  assert.equal(store.profiles()[0].status, "fingerprint-only");
  store.close();
});

test("production staging removes entry, bridge, UI and fails closed on leaks", (t) => {
  const stage = fixture(t);
  const root = path.resolve(__dirname, "..");
  for (const file of ["src/main/main.js", "src/main/preload.js", "src/renderer/bootstrap.js", "package.json"]) {
    const destination = path.join(stage, file); fs.mkdirSync(path.dirname(destination), { recursive: true }); fs.copyFileSync(path.join(root, file), destination);
  }
  fs.mkdirSync(path.join(stage, "devtools"));
  assert.throws(() => verifyNoWorkbench(stage), /工作台/);
  removeDevelopmentWorkbench(stage);
  assert.equal(verifyNoWorkbench(stage), true);
  for (const file of ["src/main/main.js", "src/main/preload.js", "src/renderer/bootstrap.js"]) new vm.Script(fs.readFileSync(path.join(stage, file), "utf8"));
  const scripts = JSON.parse(fs.readFileSync(path.join(stage, "package.json"), "utf8")).scripts;
  assert.equal(scripts["test:devtools"], undefined);
  assert.equal(scripts.workbench, undefined);
  fs.writeFileSync(path.join(stage, "src/renderer/renderer.bundle.js"), "window.piDevtools = {};");
  assert.throws(() => verifyPackagedBundle({ appDir: stage, bundleRoot: stage }), /工作台/);
});

test("workbench startup is independent from dev reload and Chromium DevTools", () => {
  const source = fs.readFileSync(path.resolve(__dirname, "../src/main/main.js"), "utf8");
  assert.match(source, /DEV_WORKBENCH\s*=\s*!app\.isPackaged\s*&&\s*\(DEV\s*\|\|\s*process\.argv\.includes\("--workbench"\)\)/);
  assert.match(source, /if \(DEV && !SILENT_TEST\) target\.webContents\.openDevTools/);
  assert.match(source, /const devReloader = DEV && !SILENT_TEST/);
  assert.doesNotMatch(source, /const devReloader = DEV_WORKBENCH|if \(DEV_WORKBENCH[^\n]*openDevTools/);
});
