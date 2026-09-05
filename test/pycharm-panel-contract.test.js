"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const pluginRoot = path.join(__dirname, "..", "pycharm-plugin", "src", "main", "kotlin", "com", "pi", "review");
const read = (relativePath) => fs.readFileSync(path.join(pluginRoot, relativePath), "utf8");

test("PyCharm plugin keeps the current package layout", () => {
  const files = [
    "actions/PiActions.kt",
    "core/PiRpcClient.kt",
    "model/PiEventReducer.kt",
    "service/PiSessionService.kt",
    "ui/PiPanel.kt",
  ];
  for (const file of files) assert.ok(fs.existsSync(path.join(pluginRoot, file)), file);
});

test("PyCharm actions route editor context through the panel", () => {
  const actions = read("actions/PiActions.kt");
  assert.match(actions, /PiToolWindow\.show/);
  assert.match(actions, /panel\.attachContext/);
  assert.match(actions, /panel\.runWithContext/);
  assert.match(actions, /PiPrompts::reviewSelection/);
});

test("PyCharm RPC and session service own the integration boundary", () => {
  const rpc = read("core/PiRpcClient.kt");
  const service = read("service/PiSessionService.kt");
  assert.match(rpc, /pending/);
  assert.match(rpc, /onEvent/);
  assert.match(service, /PiRpcClient/);
  assert.match(service, /switchSession/);
});

test("PyCharm panel stays on the native UI path", () => {
  const panel = read("ui/PiPanel.kt");
  assert.match(panel, /SwingUtilities\.invokeLater/);
  assert.match(panel, /PiSessionCatalog/);
  assert.match(panel, /FileEditorManager|OpenFileDescriptor/);
  assert.doesNotMatch(panel, /IdeBridge|quickPrompt/);
});

test("PyCharm build targets the current plugin package", () => {
  const build = fs.readFileSync(path.join(__dirname, "..", "pycharm-plugin", "build.gradle.kts"), "utf8");
  assert.match(build, /group = "com\.pi\.jetbrains"/);
  assert.match(build, /sinceBuild = "262"/);
});
