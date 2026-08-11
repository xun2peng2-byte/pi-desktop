"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const root = path.join(__dirname, "..");
const source = fs.readFileSync(path.join(root, "src", "renderer", "usage-panel.js"), "utf8");
const styles = fs.readFileSync(path.join(root, "src", "renderer", "styles-usage.css"), "utf8");

function loadLatencyPair() {
  const publicApi = "return { init, openContext, closeContext, onUsageUpdated, contextActiveTab, refresh };";
  const instrumented = source.replace(publicApi, "return { latencyPair };");
  assert.notEqual(instrumented, source, "usage panel public API marker changed");
  const sandbox = { window: {}, escapeHtml: String, fmtTokens: String };
  vm.runInNewContext(instrumented, sandbox, { filename: "usage-panel.js" });
  return sandbox.window.UsagePanel.latencyPair;
}

test("first-token latency uses warning colors above 5s and 10s", () => {
  const latencyPair = loadLatencyPair();

  assert.match(latencyPair(5000, 12000, 20), /class="usage-first-token">5\.00s/);
  assert.match(latencyPair(5001, 12000, 20), /class="usage-first-token warn">5\.00s/);
  assert.match(latencyPair(10000, 12000, 20), /class="usage-first-token warn">10\.00s/);
  assert.match(latencyPair(10001, 12000, 20), /class="usage-first-token danger">10\.00s/);
  assert.match(styles, /\.usage-first-token\.warn\s*\{ color: var\(--yellow\); \}/);
  assert.match(styles, /\.usage-first-token\.danger\s*\{ color: var\(--red\); \}/);
});
