"use strict";

const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const test = require("node:test");

const { runPycharmPlugin } = require("../src/main/pycharm-plugin-ipc");

function childProcess() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  return child;
}

test("PyCharm plugin IPC streams tool output and resolves successful actions", async () => {
  const child = childProcess();
  const output = [];
  const promise = runPycharmPlugin({
    action: "package",
    operationId: "pycharm-1",
    appRoot: "D:/app",
    resolveNode: () => "node.exe",
    sendToRenderer: (channel, payload) => output.push({ channel, payload }),
    spawn: (node, args, options) => {
      assert.equal(node, "node.exe");
      assert.match(args[0], /[\\/]app[\\/]tools[\\/]pycharm-plugin\.js$/);
      assert.equal(args[1], "package");
      assert.match(options.cwd, /[\\/]app$/);
      return child;
    },
  });
  child.stdout.emit("data", "first\nsecond");
  child.stderr.emit("data", "warning\n");
  child.stdout.emit("data", " line\n");
  child.emit("close", 0);

  assert.deepEqual(await promise, { operationId: "pycharm-1" });
  assert.deepEqual(output.map(({ payload }) => payload.line), ["first", "warning", "second line"]);
  assert.ok(output.every(({ channel, payload }) => channel === "pycharm-plugin:output" && payload.operationId === "pycharm-1"));
});

test("PyCharm plugin UI exposes package and import buttons", () => {
  const panel = require("node:fs").readFileSync("src/renderer/extension-manager.js", "utf8");
  const preload = require("node:fs").readFileSync("src/main/preload.js", "utf8");
  assert.match(panel, /id="em-pycharm-package"/);
  assert.match(panel, /id="em-pycharm-import"/);
  assert.match(panel, /runPycharmPlugin\("package"/);
  assert.match(panel, /runPycharmPlugin\("import"/);
  assert.match(preload, /pycharmPluginRun/);
  assert.match(preload, /onPycharmPluginOutput/);
});
