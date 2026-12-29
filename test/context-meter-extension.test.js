"use strict";

const assert = require("node:assert/strict");
const path = require("node:path");
const test = require("node:test");

const ROOT = path.join(__dirname, "..");
const CONTEXT_METER_PATH = path.join(ROOT, "src", "main", "extensions", "context-meter.ts");
const STATUS_KEY = "pi-desktop:context-breakdown";

/** 扩展在加载期只会调用 pi.on()，这里给出 commit() 需要的最小 runtime 桩 */
function stubRuntime(tools) {
  return {
    assertActive() {},
    flagValues: new Map(),
    refreshTools() {},
    getActiveTools: () => tools.active,
    getAllTools: () => tools.available,
  };
}

async function loadContextMeter(tools) {
  const { loadExtensions } = await import("../vendor/pi/dist/core/extensions/loader.js");
  const loaded = await loadExtensions([CONTEXT_METER_PATH], ROOT, undefined, stubRuntime(tools));
  assert.deepEqual(loaded.errors, []);
  return loaded.extensions[0];
}

function reportContext(usage, systemPrompt, statuses) {
  return { getContextUsage: () => usage, getSystemPrompt: () => systemPrompt, ui: { setStatus: (key, text) => statuses.push({ key, text }) } };
}

const TOOLS = {
  active: ["read", "bash"],
  available: [
    { name: "read", description: "Read a file", parameters: { type: "object", properties: {} } },
    { name: "bash", description: "Run a command", parameters: { type: "object" } },
    { name: "unused", description: "Not active", parameters: { type: "object" } },
  ],
};

test("context meter reports system/tools/messages composition summing to pi's total", async () => {
  const extension = await loadContextMeter(TOOLS);
  const handlers = extension.handlers.get("session_start") || [];
  assert.equal(handlers.length, 1, "session_start 必须注册上报处理器");

  const statuses = [];
  const systemPrompt = "s".repeat(4000);
  await handlers[0]({ type: "session_start" }, reportContext({ tokens: 120000, contextWindow: 1000000, percent: 12 }, systemPrompt, statuses));

  assert.equal(statuses.length, 1);
  assert.equal(statuses[0].key, STATUS_KEY);
  const breakdown = JSON.parse(statuses[0].text);
  assert.equal(breakdown.systemTokens, Math.ceil(systemPrompt.length / 4) + 4);
  assert.ok(breakdown.toolsTokens > 0, "启用工具必须计入工具定义");
  assert.equal(
    breakdown.systemTokens + breakdown.toolsTokens + breakdown.messageTokens,
    120000,
    "三段之和必须等于 pi 报告的真实占用总量",
  );
  assert.equal(JSON.parse(JSON.stringify(breakdown)).messageTokens, breakdown.messageTokens);

  // 系统提示词 + 工具定义超过总量时，对话消息不出现负数
  const tight = [];
  await handlers[0]({ type: "session_start" }, reportContext({ tokens: 10, contextWindow: 1000000, percent: 0 }, "x".repeat(40000), tight));
  assert.equal(JSON.parse(tight[0].text).messageTokens, 0);
});

test("context meter clears the composition when pi cannot report usage", async () => {
  const extension = await loadContextMeter(TOOLS);
  const handlers = extension.handlers.get("turn_end") || [];
  assert.equal(handlers.length, 1);

  const statuses = [];
  await handlers[0]({ type: "turn_end" }, reportContext({ tokens: null, contextWindow: 1000, percent: null }, "x", statuses));
  assert.deepEqual(statuses, [{ key: STATUS_KEY, text: undefined }]);
});

test("desktop RPC loads the context meter extension", () => {
  const { DESKTOP_EXTENSION_PATHS, buildRpcArgs } = require("../src/main/rpc-client");
  const bundle = DESKTOP_EXTENSION_PATHS.find(file => file.endsWith("desktop.ts"));
  assert.ok(bundle);
  assert.ok(require("node:fs").readFileSync(bundle, "utf8").includes(path.basename(CONTEXT_METER_PATH)));
  const args = buildRpcArgs("C:/pi/cli.js");
  assert.equal(args[args.indexOf(bundle) - 1], "--extension");
});
