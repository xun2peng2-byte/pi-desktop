"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { UsageStore } = require("../src/main/usage");
const { repriceUsage, resolveServiceTier } = require("../src/main/usage-records");
const { parseCodexSessionLines } = require("../src/main/codex-usage");

const pricing = { input: 5, output: 20, cacheRead: 0.5, cacheWrite: 1 };
const usage = { input: 100, output: 50, cacheRead: 40, cacheWrite: 0, totalTokens: 190 };
const baseCost = 0.00152;
const start = Date.parse("2026-09-26T00:00:00Z");

test("订阅 Fast 仅对官方请求折算 ×2.5，重新定价不重复乘倍数", () => {
  const fast = { ...usage, serviceTier: "priority" };
  const priced = repriceUsage(fast, pricing, start, "openai-codex");
  assert.ok(Math.abs(priced.cost.total - baseCost * 2.5) < 1e-12);
  assert.equal(repriceUsage(priced, pricing, start, "openai-codex").cost.total, priced.cost.total);
  assert.equal(repriceUsage({ ...fast, serviceTier: "fast" }, pricing, start, "openai-codex").cost.total, priced.cost.total);
  for (const serviceTier of [undefined, "default", "standard", "invalid"]) {
    assert.equal(repriceUsage({ ...usage, serviceTier }, pricing, start, "openai-codex").cost.total, baseCost);
  }
  for (const provider of ["openai", "custom", "anthropic"]) {
    assert.equal(repriceUsage(fast, pricing, start, provider).cost.total, baseCost);
  }
  assert.equal(resolveServiceTier("default", "priority"), "priority");
  assert.equal(resolveServiceTier("standard", "priority"), "standard");
  assert.equal(resolveServiceTier(undefined, "priority"), "priority");
  assert.equal(resolveServiceTier(undefined, null), null);
});

test("Fast 的实时、落盘、缓存、重启与汇总成本保持一致，未知旧请求不加价", async (t) => {
  const root = await fs.mkdtemp(path.join(process.env.PI_TEST_ROOT || os.tmpdir(), "codex-fast-billing-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const file = path.join(root, "session.jsonl");
  const createStore = () => new UsageStore({ getRoot: () => root, getModelPricing: () => pricing, nativeParser: null });
  const store = createStore();
  const messages = ["priority", "default", undefined].map((serviceTier, index) => ({
    role: "assistant", provider: "openai-codex", model: "gpt-6.1-sol", timestamp: start + index,
    usage: { ...usage, ...(serviceTier ? { serviceTier } : {}) }, stopReason: "stop", content: [],
  }));
  for (const message of messages) store.observeEvent(file, { type: "message_end", message });
  const verify = (result) => {
    assert.equal(result.summary.requests, 3);
    assert.ok(Math.abs(result.summary.cost - baseCost * 4.5) < 1e-12);
    assert.equal(result.providers[0].cost, result.summary.cost);
    assert.equal(result.models[0].cost, result.summary.cost);
    assert.ok(Math.abs(result.requests.find((row) => row.timestamp === start).usage.cost.total - baseCost * 2.5) < 1e-12);
    assert.equal(result.summary.total, 190 * 3, "原始 Token 数不乘额度倍数");
  };
  verify(await store.query());
  await fs.writeFile(file, messages.map((message, index) => JSON.stringify({
    type: "message", id: `a${index}`, timestamp: new Date(message.timestamp).toISOString(), message,
  })).join("\n") + "\n");
  verify(await store.query());
  verify(await store.query());
  verify(await createStore().query());
  const summaryOnly = await createStore().query({ includeRequests: false });
  assert.ok(Math.abs(summaryOnly.summary.cost - baseCost * 4.5) < 1e-12);
});

test("本机 Codex 从回合读取 Fast 档位，缺字段的旧回合不继承 Fast", () => {
  const context = (tier) => ({ type: "turn_context", payload: { model: "gpt-6.1-sol", model_provider: "openai-codex", ...tier } });
  const count = (index) => ({ type: "event_msg", timestamp: start + index, payload: {
    type: "token_count", info: { last_token_usage: { input_tokens: 100, output_tokens: 50, cached_input_tokens: 40 } },
  } });
  const { records } = parseCodexSessionLines([
    context({ service_tier: "fast" }), count(1),
    context({ serviceTier: "default" }), count(2), context({}), count(3),
  ].map(JSON.stringify), "codex.jsonl");
  assert.deepEqual(records.map((row) => row.usage.serviceTier), ["fast", "default", undefined]);
});
