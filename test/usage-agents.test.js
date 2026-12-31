"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const os = require("node:os");
const fs = require("node:fs");
const { UsageStore, repriceUsage } = require("../src/main/usage");
const { resolveServiceTier, usageShape } = require("../src/main/usage-records");
const { quoteUsage } = require("../src/main/usage-pricing");
const { agentRoots } = require("../src/main/usage-sources");

const model = "gpt-6.3-astra";
const start = new Date(2026, 11, 26, 0).getTime();
const timestamp = (offset) => new Date(start + offset).toISOString();
const nearly = (a, b) => assert.ok(Math.abs(a - b) < 1e-10, a + " != " + b);

function fixture(t, config = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pi-agent-usage-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const roots = agentRoots(home, {});
  const pi = path.join(home, "pi");
  const store = new UsageStore({ getRoot: () => pi, agentRoots: roots, nativeParser: null, ...config });
  function write(file, entries) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, entries.map((e) => JSON.stringify(e)).join("\n") + "\n");
    return file;
  }
  const rollout = (entries) => write(path.join(roots.codex[0], "2026/12/26/rollout-a.jsonl"), entries);
  return { roots, pi, write, store, rollout };
}

const event = (ms, type, data) => ({ timestamp: timestamp(ms), type: "event_msg", payload: { type, ...data } });
const settings = (ms, tier) => event(ms, "thread_settings_applied", { thread_settings: { model, service_tier: tier } });
const tokens = { input_tokens: 127361, cached_input_tokens: 125223, output_tokens: 726, reasoning_output_tokens: 290 };
const snapshot = (ms, seq, extra = {}) => event(ms, "token_count", {
  info: {
    last_token_usage: tokens, total_token_usage: { input_tokens: tokens.input_tokens * seq, output_tokens: tokens.output_tokens * seq },
    ...extra,
  },
});

test("Codex: deduplicate repeated snapshots, match response events, prefer actual tier after fallback", async (t) => {
  const { store, rollout, write, roots } = fixture(t);
  const rows = [
    settings(1, "default"), snapshot(100, 1), snapshot(200, 1), settings(300, "priority"),
    event(400, "task_started"), event(700, "item_completed", { started_at_ms: start + 500, item: { type: "Reasoning" } }),
    { type: "token_usage_record", timestamp: timestamp(1500), payload: { response_id: "r2", model, usage: tokens } },
    snapshot(1600, 2), snapshot(2000, 3, { response: { service_tier: "default" } }),
  ];
  const file = rollout(rows);
  write(path.join(roots.codex[1], "rollout-copy.jsonl"), rows);
  fs.appendFileSync(file, '{"partial":');
  const data = await store.query({ from: start, to: start + 86399999, limit: 1 });
  assert.equal(data.requests.length, 1);
  assert.equal(data.summary.requests, 3);
  assert.equal(data.summary.fastRequests, 1);
  assert.equal(data.summary.total, 128087 * 3);
  assert.equal(data.summary.input, 2138 * 3);
  assert.equal(data.requests[0].pricing.mode, "standard");
  assert.equal(data.requests[0].usage.tierSource, "response");
  assert.equal(data.period, "hour");
  assert.equal(data.trend[0].fastTokens, 128087);
  nearly(data.summary.cost, 4 * (2138 * 8 + 726 * 40 + 125223 * 0.4) / 1e6);
  const fast = await store.query({ mode: "fast", agent: "codex" });
  assert.equal(fast.requests.length, 1);
  assert.equal(fast.requests[0].tokensPerSecond, 726);
  assert.equal(fast.requests[0].usage.tierSource, "settings");
  assert.equal(fast.prices[0].rates.input, 16);
  nearly(fast.summary.cost, fast.requests[0].usage.cost.total);
  nearly(fast.summary.cost, data.summary.fastCost);
  assert.equal((await store.query({ mode: "standard", offset: 1 })).requests.length, 1);
  assert.equal((await store.query({ agent: "pi" })).totalRequests, 0);
  assert.equal(resolveServiceTier("default", "priority"), "default");
});

test("Codex: accept counter-only history, per-response-only files and unknown tiers without reading current settings", async (t) => {
  const { store, rollout, roots, write } = fixture(t);
  const file = rollout([
    { type: "turn_context", timestamp: timestamp(1), payload: { model } },
    event(2, "token_count", { info: { total_token_usage: { input_tokens: 100, output_tokens: 10 } } }),
    event(3, "token_count", { info: { total_token_usage: { input_tokens: 201, output_tokens: 20 } } }),
  ]);
  const before = await store.query({ mode: "unknown" });
  assert.equal(before.summary.input, 201);
  assert.equal(before.summary.fastRequests, 0);
  assert.equal(before.summary.requests, 2);
  write(path.join(roots.codex[0], "rollout-new.jsonl"), [{
    type: "token_usage_record", timestamp: timestamp(12), payload: { model, response_id: "abc", usage: tokens, service_tier: "fast" },
  }]);
  fs.appendFileSync(file, JSON.stringify(snapshot(23, 5)) + "\n");
  const after = await store.query({});
  assert.equal(after.summary.fastRequests, 1);
  assert.equal(after.summary.requests, 4);
  assert.deepEqual(after.sourceErrors, []);
});

test("API rate card: 272k boundary includes cached input, Fast applies once, long output uses 1.5x", () => {
  const calc = (input, serviceTier) => quoteUsage(usageShape({ input, output: 5000, cacheRead: 271000, serviceTier }), "openai", "codex/" + model);
  const short = calc(1000, "priority");
  assert.deepEqual(short.rates, { input: 16, output: 80, cacheRead: 0.8, cacheWrite: 20 });
  assert.equal(short.longContext, false);
  const long = calc(1001, "fast");
  assert.deepEqual(long.rates, { input: 32, output: 120, cacheRead: 1.6, cacheWrite: 40 });
  nearly(long.cost.total, calc(1001, "default").cost.total * 2);
  const pi = repriceUsage({ input: 1000, output: 5000, cacheRead: 271000, serviceTier: "fast", cost: { total: short.cost.total } },
    { input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10 }, start, "openai-codex", model);
  nearly(pi.cost.total, short.cost.total);
});

test("Manual final rates affect exactly one provider, mode and context band without another Fast premium", async (t) => {
  const { store, rollout } = fixture(t);
  rollout([settings(1, "default"), snapshot(2, 1), settings(3, "fast"), snapshot(4, 2)]);
  const rate = { provider: "openai", model, mode: "fast", longContext: false,
    rates: { input: 32, output: 80, cacheRead: 0.8, cacheWrite: 20 } };
  const base = await store.query();
  const custom = await store.query({ rates: [rate] });
  nearly(custom.summary.cost - base.summary.cost, 2138 * 16 / 1e6);
  assert.equal(custom.requests[0].pricing.source, "manual");
  assert.equal(custom.requests[1].pricing.source, "catalog");
  assert.equal((await store.query({ rates: [{ ...rate, longContext: true }] })).summary.cost, base.summary.cost);
  assert.equal((await store.query({ rates: [{ ...rate, provider: "else" }] })).summary.cost, base.summary.cost);
  assert.equal((await store.query({ rates: [{ ...rate, rates: { input: -1 } }] })).summary.cost, base.summary.cost);
  assert.equal((await store.query()).summary.cost, base.summary.cost);
});

test("Claude: streamed fragments share one request, cache TTL and Fast mode change rates", async (t) => {
  const { store, roots, write } = fixture(t);
  const part = (n) => ({ type: "assistant", timestamp: timestamp(n), requestId: "req1", message: {
    id: "msg1", model: "claude-opus-5-5", usage: {
      speed: "fast", service_tier: "standard", input_tokens: 100, output_tokens: n,
      cache_read_input_tokens: 50, cache_creation_input_tokens: 200,
      cache_creation: { ephemeral_1h_input_tokens: 150, ephemeral_5m_input_tokens: 50 },
    },
  } });
  write(path.join(roots.claude, "project/a/subagents/leaf.jsonl"), [part(7), part(9)]);
  const { summary, requests } = await store.query({ agent: "claude" });
  assert.equal(summary.requests, 1);
  assert.equal(summary.total, 359);
  nearly(summary.cost, (100 * 8 + 9 * 40 + 50 * 0.4 + 150 * 16 + 50 * 10) / 1e6);
  assert.equal(requests[0].usage.cacheWrite1h, 150);
});

test("旧版 Codex 请求 priority 而回传 default 时保留原始字段，实际档位未知", async (t) => {
  const { store, write, pi } = fixture(t);
  write(path.join(pi, "tiers.jsonl"), ["default", "priority"].map((serviceTier, i) => ({
    type: "message", id: "tier-" + i, timestamp: timestamp(i),
    message: { role: "assistant", provider: "openai-codex", model, timestamp: start + i,
      usage: { input: 100, output: 50, requestedServiceTier: "priority", serviceTier, tierSource: "response" } },
  })));
  const all = await store.query({ agent: "pi" });
  assert.equal(all.summary.fastRequests, 1);
  assert.equal((await store.query({ agent: "pi", mode: "standard" })).requests.length, 0);
  const normal = await store.query({ agent: "pi", mode: "unknown" });
  const [record] = normal.requests;
  assert.equal(record.usage.requestedServiceTier, "priority");
  assert.equal(record.usage.serviceTier, "default");
  assert.equal(record.usage.tierSource, "response");
  assert.equal(record.pricing.mode, "unknown");
  assert.equal(quoteUsage(record.usage, "pi-chatgpt", model).mode, "standard");
  assert.equal(record.pricing.multiplier, 1);
  nearly(normal.summary.cost, (100 * 8 + 50 * 40) / 1e6);
});

test("Pi, Gemini and Codex: filters compose, unpriced rows stay visible, summaries ignore pagination", async (t) => {
  const { store, pi, write, rollout, roots } = fixture(t, {
    getCurrentProviders: () => ["custom"],
    getModelPricing: (p) => p === "custom" ? { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 } : null,
  });
  write(path.join(pi, "a.jsonl"), [{ type: "message", id: "pi1", timestamp: timestamp(1234),
    message: { role: "assistant", provider: "custom", model: "codex/" + model, timestamp: start + 1234,
      usage: { input: 500, output: 20, cacheRead: 2500, serviceTier: "priority" } } }]);
  write(path.join(roots.gemini, "abc/chats/session-1.json"), [{ messages: [
    { id: "g1", timestamp: timestamp(2000), type: "gemini", model: "unknown-model", tokens: { input: 500, cached: 300, output: 20, thoughts: 80 } },
  ] }]);
  rollout([settings(1, "priority"), snapshot(3, 1)]);
  const all = await store.query({ limit: 1 });
  assert.equal(all.summary.requests, 3);
  assert.equal(all.summary.unpriced, 1);
  assert.equal(all.summary.fastRequests, 2);
  assert.equal(all.agents.length, 3);
  assert.equal(all.requests[0].pricing.source, "missing");
  assert.equal(all.requests[0].usage.totalTokens, 600);
  assert.ok(all.filters.providers.some((p) => p.id === "openai"));
  const result = await store.query({ agent: "pi", provider: "custom", mode: "fast", model: "custom/codex/" + model });
  assert.equal(result.summary.requests, 1);
  nearly(result.summary.cost, (500 * 4 + 20 * 20 + 2500 * 0.2) * 2 / 1e6);
  nearly(result.summary.cost, result.models[0].cost);
  const base = await store.query({ includeRequests: false });
  nearly(base.summary.cost, all.summary.cost);
  assert.equal(base.requests.length, 0);
});

test("OpenCode: read only persisted assistant messages, honor logged costs, isolate malformed databases", async (t) => {
  const { DatabaseSync } = require("node:sqlite");
  const { store, roots, rollout } = fixture(t);
  fs.mkdirSync(path.dirname(roots.opencode), { recursive: true });
  const db = new DatabaseSync(roots.opencode);
  db.exec("CREATE TABLE message(id TEXT, session_id TEXT, time_created INTEGER, data TEXT)");
  db.prepare("INSERT INTO message VALUES('m', 's', ?, ?)").run(start, JSON.stringify({
    role: "assistant", modelID: model, providerID: "openai", tokens: { input: 123, output: 20, reasoning: 7, cache: { read: 50 } }, cost: 1.25,
  }));
  db.close();
  const data = await store.query({ agent: "opencode" });
  assert.equal(data.summary.total, 200);
  assert.equal(data.summary.cost, 1.25);
  assert.equal(data.requests[0].pricing.source, "recorded");
  fs.writeFileSync(roots.opencode, "broken");
  rollout([settings(0, "default"), snapshot(10, 1)]);
  const after = await store.query();
  assert.deepEqual(after.sourceErrors, ["OpenCode"]);
  assert.equal(after.summary.requests, 1);
});
