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

test("usage summary labels the current Codex Fast setting without marking historical rows", async () => {
  const publicApi = "return { init, openContext, closeContext, onUsageUpdated, contextActiveTab, refresh };";
  const instrumented = source.replace(publicApi, "return { renderSummary, refreshCodexStatus, setContext: (value) => { ctx = value; }, up };");
  assert.notEqual(instrumented, source, "usage panel public API marker changed");
  const sandbox = { window: {}, document: { getElementById: () => null }, escapeHtml: String, fmtTokens: String };
  vm.runInNewContext(instrumented, sandbox, { filename: "usage-panel.js" });
  const { renderSummary, refreshCodexStatus, setContext, up } = sandbox.window.UsagePanel;
  const errors = [];
  let status = { ok: true, connected: false, fastMode: true };
  setContext({ api: { getCodexAccountStatus: async () => status }, toast: (message) => errors.push(message) });
  up.open = true;

  assert.doesNotMatch(renderSummary(), /Fast 已开启/);
  await refreshCodexStatus();
  assert.doesNotMatch(renderSummary(), /Fast 已开启/);
  status = { ok: true, connected: true, fastMode: true };
  await refreshCodexStatus();
  assert.match(renderSummary(), /Codex 官方订阅 · Fast 已开启/);
  assert.match(renderSummary(), /历史请求不一定使用 Fast/);
  status = { ok: true, connected: true, fastMode: false };
  await refreshCodexStatus();
  assert.doesNotMatch(renderSummary(), /Fast 已开启/);
  status = { ok: false, error: "读取失败" };
  await refreshCodexStatus();
  assert.deepEqual(errors, ["读取失败"]);
  assert.match(styles, /\.usage-fast-badge\s*\{/);
});

test("Fast 成本标记来自每次请求而不是当前开关，并说明订阅折算口径", () => {
  const instrumented = source.replace("return { init, openContext, closeContext, onUsageUpdated, contextActiveTab, refresh };", "return { renderRequests, renderSummary, up };");
  const sandbox = { window: {}, escapeHtml: String, fmtTokens: String };
  vm.runInNewContext(instrumented, sandbox);
  const { renderRequests, renderSummary, up } = sandbox.window.UsagePanel;
  const row = { model: "gpt-6.1-sol", provider: "openai-codex", timestamp: Date.now(), success: true, usage: { serviceTier: "priority" } };
  up.data = { requests: [row, { ...row, usage: {} }, { ...row, provider: "openai" }], totalRequests: 3 };
  up.codexFast = false;
  assert.equal((renderRequests().match(/Fast ×2\.5/g) || []).length, 1);
  assert.match(renderSummary(), /订阅套餐额度 ×2\.5 折算，非实际美元扣费/);
  up.codexFast = true;
  assert.equal((renderRequests().match(/Fast ×2\.5/g) || []).length, 1);
});
