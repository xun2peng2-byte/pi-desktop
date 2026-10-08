"use strict";

const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const path = require("node:path");
const { PassThrough } = require("node:stream");
const test = require("node:test");

const {
  PiMaintenanceRunner,
  RESULT_PREFIX,
  parseWorkerResult,
} = require("../src/main/pi-maintenance-runner");

function fakeChild() {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = () => {};
  return child;
}

function complete(child, result) {
  child.stdout.write(`${RESULT_PREFIX}${JSON.stringify({ ok: true, result })}\n`);
  child.stdout.end();
  child.emit("close", 0, null);
}

test("maintenance result parser ignores ordinary worker logs", () => {
  const output = `[pi-runtime] checking\n${RESULT_PREFIX}{"ok":true,"result":{"version":"1.2.3"}}\n`;
  assert.deepEqual(parseWorkerResult(output), { ok: true, result: { version: "1.2.3" } });
});

test("PiMaintenanceRunner executes work in a separate Node process", async () => {
  const calls = [];
  const child = fakeChild();
  const runner = new PiMaintenanceRunner({
    appRoot: "/app",
    resolveNode: () => "/runtime/node",
    spawnFn: (...args) => {
      calls.push(args);
      setImmediate(() => complete(child, { updated: true }));
      return child;
    },
  });

  assert.deepEqual(await runner.install(), { updated: true });
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], "/runtime/node");
  assert.deepEqual(calls[0][1], [path.join("/app", "tools", "pi-runtime-worker.js"), "install"]);
  assert.equal(calls[0][2].stdio[0], "ignore");
});

test("启动恢复只在独立 worker 中执行，不在 Electron 主线程拷贝或加载 SDK", async () => {
  const child = fakeChild();
  const runner = new PiMaintenanceRunner({
    appRoot: "/app", resolveNode: () => "/runtime/node",
    spawnFn: (_file, args) => {
      assert.equal(args[1], "prepare-startup");
      setImmediate(() => complete(child, { action: "repaired" }));
      return child;
    },
  });
  assert.deepEqual(await runner.prepareStartup(), { action: "repaired" });
});

test("PiMaintenanceRunner serializes mutating maintenance operations", async () => {
  const children = [];
  const starts = [];
  const runner = new PiMaintenanceRunner({
    appRoot: "/app",
    resolveNode: () => "/runtime/node",
    spawnFn: () => {
      const child = fakeChild();
      children.push(child);
      return child;
    },
  });

  const first = runner.ensureAndUpdate();
  const second = runner.install({ beforeStart: () => starts.push("install") });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(children.length, 1);
  assert.deepEqual(starts, []);
  complete(children[0], { health: {}, update: {} });
  await first;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(children.length, 2);
  assert.deepEqual(starts, ["install"]);
  complete(children[1], { updated: false });
  assert.deepEqual(await second, { updated: false });
});

test("PiMaintenanceRunner reports structured worker failures", async () => {
  const child = fakeChild();
  const runner = new PiMaintenanceRunner({
    appRoot: "/app",
    resolveNode: () => "/runtime/node",
    spawnFn: () => {
      setImmediate(() => {
        child.stdout.write(`${RESULT_PREFIX}${JSON.stringify({ ok: false, error: "install failed" })}\n`);
        child.emit("close", 1, null);
      });
      return child;
    },
  });

  await assert.rejects(runner.install(), /install failed/);
});
