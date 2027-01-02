// 总 token 用量聚合（src/main/usage.js）单元测试：
// JSONL 解析、请求/压缩/分支摘要归类、模型时间线归属、首字/总耗时口径、
// 日期与 Provider/模型过滤、缓存率公式、实时事件与落盘去重、live 清理。
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fsp = require("fs/promises");
const os = require("os");
const path = require("path");
const {
  UsageStore,
  aggregateRecords,
  parseSessionLines,
  parseSessionFile,
  repriceUsage,
  recordKey,
  recordFingerprint,
  calculateTokensPerSecond,
  calculateOverallTokensPerSecond,
  TIMING_FILE_NAME,
  TIMING_SCHEMA_VERSION,
} = require("../src/main/usage");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// 固定时间线（真实格式：entry.timestamp 为 ISO，message.timestamp 为毫秒数）
// ---------------------------------------------------------------------------
const T0 = Date.parse("2026-07-23T09:00:00Z");
const T1 = T0 + 2000; // user / assistant #1 request start
const T2 = T0 + 10000; // assistant #1 persisted after 8000ms
const T3 = T0 + 12000; // toolResult persisted after 2000ms
const T4 = T0 + 20000; // assistant #2 persisted after 8000ms
const T5 = T0 + 30000; // compaction persisted (start is not recoverable)
const T6 = T0 + 5 * 60000; // branch_summary persisted (start is not recoverable)

const USAGE1 = {
  input: 100, output: 50, cacheRead: 50, cacheWrite: 10, totalTokens: 210,
  cost: { input: 1, output: 2, cacheRead: 0.5, cacheWrite: 0.2, total: 3.7 },
};
const USAGE_TOOL = {
  input: 60, output: 0, cacheRead: 20, cacheWrite: 0, totalTokens: 80,
  cost: { input: 0.6, output: 0, cacheRead: 0.2, cacheWrite: 0, total: 0.8 },
};
const USAGE2 = {
  input: 30, output: 70, cacheRead: 40, cacheWrite: 0, totalTokens: 140,
  cost: { input: 0.3, output: 2.1, cacheRead: 0.4, cacheWrite: 0, total: 2.8 },
};
const USAGE_COMPACTION = {
  input: 200, output: 30, cacheRead: 0, cacheWrite: 0, totalTokens: 230,
  cost: { input: 2, output: 0.9, cacheRead: 0, cacheWrite: 0, total: 2.9 },
};
const USAGE_BRANCH = {
  input: 80, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 100,
  cost: { input: 0.8, output: 0.6, cacheRead: 0, cacheWrite: 0, total: 1.4 },
};

function sessionEntry(cwd = "C:/proj") {
  return { type: "session", id: "s1", cwd, timestamp: "2026-07-23T09:00:00.000Z" };
}
function modelChange(provider, modelId) {
  return { type: "model_change", id: "m1", parentId: null, timestamp: "2026-07-23T09:00:01.000Z", provider, modelId };
}
function messageEntry(id, parentId, message, persistedAt = message.timestamp) {
  return { type: "message", id, parentId, timestamp: new Date(persistedAt).toISOString(), message };
}

/** 完整会话样例行（含一次工具循环、压缩、分支摘要） */
function sampleLines(cwd) {
  return [
    sessionEntry(cwd),
    modelChange("ctaigw", "kimi-k3"),
    messageEntry("e1", "m1", { role: "user", content: [{ type: "text", text: "hi" }], timestamp: T1 }),
    messageEntry("e2", "e1", {
      role: "assistant", content: [], provider: "ctaigw", model: "kimi-k3",
      usage: USAGE1, stopReason: "stop", timestamp: T1,
    }, T2),
    messageEntry("e3", "e2", {
      role: "toolResult", content: [], provider: "ctaigw", model: "kimi-k3",
      usage: USAGE_TOOL, isError: false, timestamp: T3,
    }),
    messageEntry("e4", "e3", {
      role: "assistant", content: [], provider: "ctaigw", model: "kimi-k3",
      usage: USAGE2, stopReason: "stop", timestamp: T3,
    }, T4),
    {
      type: "compaction", id: "c1", parentId: "e4", timestamp: new Date(T5).toISOString(),
      summary: "summarized", tokensBefore: 900, usage: USAGE_COMPACTION,
    },
    {
      type: "branch_summary", id: "b1", parentId: null, timestamp: new Date(T6).toISOString(),
      summary: "branch summary", usage: USAGE_BRANCH,
    },
  ];
}

const SAMPLE_JSONL = () => sampleLines().map((e) => JSON.stringify(e)).join("\n") + "\n";

async function tmpRoot() {
  return fsp.mkdtemp(path.join(os.tmpdir(), "usage-test-"));
}

function makeStore(root) {
  return new UsageStore({
    getRoot: () => root,
    getProviderName: (p) => ({ ctaigw: "智算网关" }[p] || p),
  });
}

test("用量筛选同时保留当前供应商和已删除供应商的历史数据", async () => {
  const root = await tmpRoot();
  try {
    await fsp.writeFile(path.join(root, "s1.jsonl"), SAMPLE_JSONL());
    let current = ["ctaigw", "new-provider"];
    const store = new UsageStore({
      getRoot: () => root,
      getCurrentProviders: () => current,
      getProviderName: (id) => id === "ctaigw" ? "智算网关" : id,
    });
    const first = await store.query();
    assert.deepEqual(first.filters.providers, [
      { id: "ctaigw", name: "智算网关" },
      { id: "new-provider", name: "new-provider" },
    ]);
    current = ["new-provider"];
    const afterDelete = await store.query();
    assert.deepEqual(afterDelete.filters.providers, first.filters.providers);
    assert.deepEqual(afterDelete.filters.models, first.filters.models);
    assert.equal(afterDelete.summary.requests, first.summary.requests);
    assert.equal(afterDelete.providers[0].provider, "ctaigw");
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// parseSessionLines：解析、归类、时间线归属、首字/总耗时
// ---------------------------------------------------------------------------
test("parseSessionLines 归类消息/工具/压缩/分支摘要并按时间线归属模型", () => {
  const { records } = parseSessionLines(SAMPLE_JSONL().split("\n"), "F:/s.jsonl");
  assert.equal(records.length, 5);

  const [r1, r2, r3, r4, r5] = records;
  assert.equal(r1.sourceType, "assistant");
  assert.equal(r1.provider, "ctaigw");
  assert.equal(r1.model, "kimi-k3");
  assert.equal(r1.timestamp, T1);
  assert.equal(r1.firstTokenMs, null); // JSONL 不保存流增量，历史首字不可回溯
  assert.equal(r1.totalDurationMs, T2 - T1);
  assert.equal(r1.latencyMs, T2 - T1); // 旧字段兼容映射为总耗时
  assert.equal(r1.usage.cacheRead, 50);
  assert.equal(r1.usage.cost.total, 3.7);
  assert.equal(r1.cwd, "C:/proj");

  assert.equal(r2.sourceType, "tool");
  assert.equal(r2.success, true);
  assert.equal(r2.firstTokenMs, null);
  assert.equal(r2.totalDurationMs, T3 - T2); // 工具耗时由相邻持久化时间推导

  assert.equal(r3.sourceType, "assistant");
  assert.equal(r3.totalDurationMs, T4 - T3);
  assert.equal(r3.success, true);

  assert.equal(r4.sourceType, "compaction");
  assert.equal(r4.summary, "summarized");
  assert.equal(r4.tokensBefore, 900);
  assert.equal(r4.totalDurationMs, null);

  assert.equal(r5.sourceType, "branchSummary");
  assert.equal(r5.totalDurationMs, null);
});

test("parseSessionFile 流式解析与内存行解析结果一致", async () => {
  const root = await tmpRoot();
  const file = path.join(root, "stream.jsonl");
  await fsp.writeFile(file, SAMPLE_JSONL());

  const streamed = await parseSessionFile(file);
  const inMemory = parseSessionLines(SAMPLE_JSONL().split("\n"), file);
  assert.deepEqual(streamed, inMemory);

  await fsp.rm(root, { recursive: true, force: true });
});

test("assistant 无显式模型时按 model_change 时间线归属", () => {
  const lines = [
    sessionEntry(),
    modelChange("ctaigw", "kimi-k3"),
    messageEntry("e1", "m1", { role: "user", content: [{ type: "text", text: "x" }], timestamp: T1 }),
    messageEntry("e2", "e1", { role: "assistant", content: [], usage: USAGE1, stopReason: "stop", timestamp: T2 }),
    { type: "model_change", id: "m2", parentId: "e2", timestamp: new Date(T3).toISOString(), provider: "openai", modelId: "gpt-5" },
    messageEntry("e4", "m2", { role: "user", content: [{ type: "text", text: "y" }], timestamp: T4 }),
    messageEntry("e5", "e4", { role: "assistant", content: [], usage: USAGE2, stopReason: "stop", timestamp: T4 + 1000 }),
  ];
  const { records } = parseSessionLines(lines.map((e) => JSON.stringify(e)), "F:/t.jsonl");
  assert.equal(records.length, 2);
  assert.equal(records[0].model, "kimi-k3");
  assert.equal(records[0].provider, "ctaigw");
  assert.equal(records[1].model, "gpt-5");
  assert.equal(records[1].provider, "openai");
});

test("thinking_level_change 按时间线归属思考强度", async () => {
  const thinking = (id, parentId, at, thinkingLevel) => ({
    type: "thinking_level_change", id, parentId, timestamp: new Date(at).toISOString(), thinkingLevel,
  });
  const lines = [
    sessionEntry(),
    modelChange("ctaigw", "kimi-k3"),
    thinking("t1", "m1", T1, "low"),
    messageEntry("e1", "t1", { role: "user", content: [{ type: "text", text: "x" }], timestamp: T1 }),
    messageEntry("e2", "e1", {
      role: "assistant", content: [], provider: "ctaigw", model: "kimi-k3",
      usage: USAGE1, stopReason: "stop", timestamp: T1,
    }, T2),
    thinking("t2", "e2", T3, "max"),
    messageEntry("e3", "t2", { role: "user", content: [{ type: "text", text: "y" }], timestamp: T3 }),
    messageEntry("e4", "e3", {
      role: "assistant", content: [], provider: "ctaigw", model: "kimi-k3",
      usage: USAGE2, stopReason: "stop", timestamp: T3,
    }, T4),
  ];
  const { records } = parseSessionLines(lines.map((e) => JSON.stringify(e)), "F:/t.jsonl");
  assert.equal(records.length, 2);
  assert.equal(records[0].thinkingLevel, "low");
  assert.equal(records[1].thinkingLevel, "max");

  // query 经 compact 往返后仍保留思考强度
  const root = await tmpRoot();
  await fsp.writeFile(path.join(root, "s1.jsonl"), lines.map((e) => JSON.stringify(e)).join("\n") + "\n");
  const result = await makeStore(root).query({});
  assert.equal(result.requests.length, 2);
  assert.equal(result.requests[1].thinkingLevel, "low");
  assert.equal(result.requests[0].thinkingLevel, "max");
  await fsp.rm(root, { recursive: true, force: true });
});

test("工具请求失败计为未成功", () => {
  const lines = [
    sessionEntry(),
    modelChange("ctaigw", "kimi-k3"),
    messageEntry("e1", "m1", { role: "user", content: [{ type: "text", text: "x" }], timestamp: T1 }),
    messageEntry("e2", "e1", {
      role: "toolResult", content: [], provider: "ctaigw", model: "kimi-k3",
      usage: USAGE_TOOL, isError: true, timestamp: T2,
    }),
  ];
  const { records } = parseSessionLines(lines.map((e) => JSON.stringify(e)), "F:/t.jsonl");
  assert.equal(records.length, 1);
  assert.equal(records[0].success, false);
  assert.equal(records[0].stopReason, "error");
});

// ---------------------------------------------------------------------------
// aggregateRecords：日期/模型过滤、分组、比率
// ---------------------------------------------------------------------------
test("aggregateRecords 汇总总数与缓存率", () => {
  const { records } = parseSessionLines(SAMPLE_JSONL().split("\n"), "F:/s.jsonl");
  const result = aggregateRecords(records, {});

  assert.equal(result.summary.requests, 5);
  assert.equal(result.summary.success, 5);
  assert.equal(result.summary.input, 470);
  assert.equal(result.summary.output, 170);
  assert.equal(result.summary.cacheRead, 110);
  assert.equal(result.summary.cacheWrite, 10);
  assert.equal(result.summary.total, 760);
  assert.equal(result.summary.cost, 11.6);
  // 缓存率 = cacheRead / (input + cacheRead + cacheWrite)
  assert.ok(Math.abs(result.summary.cacheRate - (110 / 590) * 100) < 1e-9);
  assert.equal(result.summary.successRate, 100);
  assert.equal(result.summary.firstTokenSamples, 0);
  assert.equal(result.summary.avgFirstTokenMs, null);
  assert.equal(result.summary.totalDurationSamples, 3);
  assert.equal(result.summary.avgTotalDurationMs, (8000 + 2000 + 8000) / 3);
  assert.equal(result.summary.tpsSamples, 0);
  assert.equal(result.summary.avgTokensPerSecond, null);
  assert.equal(result.summary.avgLatencyMs, result.summary.avgTotalDurationMs);

  // Provider / 模型分组
  assert.equal(result.providers.length, 1);
  assert.equal(result.providers[0].provider, "ctaigw");
  assert.equal(result.providers[0].requests, 5);
  assert.equal(result.models.length, 1);
  assert.equal(result.models[0].model, "kimi-k3");

  // 请求明细按时间倒序
  assert.equal(result.requests.length, 5);
  assert.equal(result.requests[0].sourceType, "branchSummary");
  assert.equal(result.requests[4].sourceType, "assistant");
});

test("repriceUsage uses the complete current model price", () => {
  const repriced = repriceUsage(USAGE1, { input: 5, output: 30, cacheRead: 0.5, cacheWrite: 6.25 });
  assert.deepEqual(repriced.cost, {
    input: 0.0005,
    output: 0.0015,
    cacheRead: 0.000025,
    cacheWrite: 0.0000625,
    total: 0.0020875,
  });

  assert.deepEqual(repriceUsage(USAGE1, { input: 5, output: 30 }).cost, USAGE1.cost);
  assert.deepEqual(repriceUsage(USAGE1, { input: 5, output: 30, cacheRead: -1, cacheWrite: 0 }).cost, USAGE1.cost);
});

test("aggregateRecords 支持日期与模型过滤", () => {
  const { records } = parseSessionLines(SAMPLE_JSONL().split("\n"), "F:/s.jsonl");

  const branchOnly = aggregateRecords(records, { from: T6, to: T6 });
  assert.equal(branchOnly.summary.requests, 1);
  assert.equal(branchOnly.summary.input, 80);

  const early = aggregateRecords(records, { from: 0, to: T4 });
  assert.equal(early.summary.requests, 3); // e2 / e3 / e4
  assert.equal(early.summary.total, 210 + 80 + 140);

  const byModel = aggregateRecords(records, { model: "ctaigw/kimi-k3" });
  assert.equal(byModel.summary.requests, 5);

  const byProvider = aggregateRecords(records, { provider: "ctaigw" });
  assert.equal(byProvider.summary.requests, 5);

  const none = aggregateRecords(records, { provider: "openai" });
  assert.equal(none.summary.requests, 0);
  assert.equal(none.providers.length, 0);
});

// ---------------------------------------------------------------------------
// UsageStore：落盘扫描 + 实时事件去重
// ---------------------------------------------------------------------------
test("UsageStore.query 聚合落盘会话并提供 providerName", async () => {
  const root = await tmpRoot();
  const sub = path.join(root, "proj-A");
  await fsp.mkdir(sub, { recursive: true });
  await fsp.writeFile(path.join(sub, "s1.jsonl"), SAMPLE_JSONL());

  const store = makeStore(root);
  const result = await store.query({});
  assert.equal(result.summary.requests, 5);
  assert.equal(result.summary.total, 760);
  assert.equal(result.providers[0].providerName, "智算网关");
  assert.equal(result.requests[0].providerName, "智算网关");
  assert.equal(result.filters.providers.length, 1);
  assert.equal(result.filters.providers[0].name, "智算网关");
  assert.equal(result.filters.models[0].model, "kimi-k3");

  await fsp.rm(root, { recursive: true, force: true });
});

test("UsageStore keeps compact history records and can omit request details", async () => {
  const root = await tmpRoot();
  await fsp.writeFile(path.join(root, "s1.jsonl"), SAMPLE_JSONL());

  const store = makeStore(root);
  const result = await store.query({ includeRequests: false, limit: 50 });
  assert.equal(result.summary.requests, 5);
  assert.equal(result.totalRequests, 5);
  assert.deepEqual(result.requests, []);

  const cached = [...store.cache.values()][0].data;
  assert.ok(cached.records.every(Array.isArray));
  assert.equal(cached.records.length, 5);
  assert.equal(JSON.stringify(cached).includes("summarized"), false);
  assert.equal(cached.file, path.join(root, "s1.jsonl"));
  assert.equal(cached.records.some((record) => record.includes(cached.file)), false);

  await fsp.rm(root, { recursive: true, force: true });
});

test("UsageStore.query applies current pricing again without rescanning session files", async () => {
  const root = await tmpRoot();
  await fsp.writeFile(path.join(root, "s1.jsonl"), SAMPLE_JSONL());
  let pricing = { input: 5, output: 30, cacheRead: 0.5, cacheWrite: 0 };
  let pricingLookups = 0;
  const store = new UsageStore({
    getRoot: () => root,
    getModelPricing: (provider, model) => {
      pricingLookups += 1;
      assert.equal(`${provider}/${model}`, "ctaigw/kimi-k3");
      return pricing;
    },
  });

  let result = await store.query({});
  const firstExpected = (470 * 5 + 170 * 30 + 110 * 0.5) / 1_000_000;
  assert.ok(Math.abs(result.summary.cost - firstExpected) < 1e-12);
  assert.equal(pricingLookups, 1);

  pricing = { ...pricing, cacheRead: 1 };
  result = await store.query({});
  const secondExpected = (470 * 5 + 170 * 30 + 110) / 1_000_000;
  assert.ok(Math.abs(result.summary.cost - secondExpected) < 1e-12);
  assert.equal(pricingLookups, 2);

  await fsp.rm(root, { recursive: true, force: true });
});

test("UsageStore.query 在单次查询内复用 providerName", async () => {
  const root = await tmpRoot();
  await fsp.writeFile(path.join(root, "s1.jsonl"), SAMPLE_JSONL());
  let lookups = 0;
  const store = new UsageStore({
    getRoot: () => root,
    getProviderName: (provider) => {
      lookups++;
      return provider;
    },
  });

  const result = await store.query({});
  assert.equal(result.summary.requests, 5);
  assert.equal(lookups, 1);

  await fsp.rm(root, { recursive: true, force: true });
});

test("实时 message_end 事件先于落盘可见，落盘后不重复计数", async () => {
  const root = await tmpRoot();
  const file = path.join(root, "s1.jsonl");
  await fsp.writeFile(file, SAMPLE_JSONL());

  const store = makeStore(root);
  const before = await store.query({});
  assert.equal(before.summary.requests, 5);

  // 1) 实时事件：新请求尚未落盘 → 立即可见
  const liveMsg = {
    role: "assistant", content: [], provider: "ctaigw", model: "kimi-k3",
    usage: { input: 12, output: 8, cacheRead: 4, cacheWrite: 0, totalTokens: 24, cost: { total: 0.4 } },
    stopReason: "stop", timestamp: T6 + 1000,
  };
  store.observeEvent(file, { type: "message_end", message: liveMsg });
  let result = await store.query({});
  assert.equal(result.summary.requests, 6);
  assert.equal(result.summary.input, 470 + 12);
  assert.equal(result.requests[0].sourceType, "assistant");
  assert.equal(result.requests[0].timestamp, T6 + 1000);

  // 2) 落盘同一条消息 → 扫描识别出同一语义记录，不翻倍
  await sleep(10); // 确保 mtime 变化
  const appended = messageEntry("e9", "b1", liveMsg);
  await fsp.appendFile(file, JSON.stringify(appended) + "\n");
  result = await store.query({});
  assert.equal(result.summary.requests, 6);
  assert.equal(result.summary.input, 470 + 12);

  await fsp.rm(root, { recursive: true, force: true });
});

test("实时流事件采集首字/总耗时并在重启后从侧车恢复", async () => {
  const root = await tmpRoot();
  const file = path.join(root, "s1.jsonl");
  const requestAt = T6 + 10000;
  const firstResponseAt = requestAt + 200;
  const firstContentAt = requestAt + 1930;
  const completedAt = requestAt + 24410;
  const initial = [
    sessionEntry(),
    modelChange("ctaigw", "kimi-k3"),
    messageEntry("e1", "m1", { role: "user", content: [{ type: "text", text: "x" }], timestamp: requestAt - 100 }),
  ];
  await fsp.writeFile(file, initial.map((entry) => JSON.stringify(entry)).join("\n") + "\n");

  const message = {
    role: "assistant",
    content: [{ type: "text", text: "done" }],
    provider: "ctaigw",
    model: "kimi-k3",
    usage: USAGE1,
    stopReason: "stop",
    timestamp: requestAt,
  };
  const store = makeStore(root);
  store.observeEvent(file, {
    type: "message_start",
    message: { ...message, content: [], stopReason: "pending" },
    observedAt: firstResponseAt,
  });
  store.observeEvent(file, {
    type: "message_update",
    assistantMessageEvent: { type: "thinking_delta", delta: "x" },
    observedAt: firstContentAt,
  });
  store.observeEvent(file, { type: "message_end", message, observedAt: completedAt });

  let result = await store.query({});
  assert.equal(result.summary.requests, 1);
  assert.equal(result.requests[0].firstTokenMs, 200);
  assert.equal(result.requests[0].totalDurationMs, 24410);
  assert.ok(Math.abs(result.requests[0].tokensPerSecond - (50 * 1000) / (24410 - 200)) < 1e-12);
  assert.equal(result.summary.avgFirstTokenMs, 200);
  assert.equal(result.summary.avgTotalDurationMs, 24410);
  assert.equal(result.summary.tpsSamples, 1);
  assert.equal(result.summary.avgTokensPerSecond, result.requests[0].tokensPerSecond);
  assert.ok((await fsp.stat(path.join(root, TIMING_FILE_NAME))).size > 0);

  await fsp.appendFile(file, `${JSON.stringify(messageEntry("e2", "e1", message, completedAt))}\n`);
  const restored = makeStore(root);
  result = await restored.query({});
  assert.equal(result.summary.requests, 1); // 侧车文件不会被当成会话重复扫描
  assert.equal(result.requests[0].firstTokenMs, 200);
  assert.equal(result.requests[0].totalDurationMs, 24410);
  assert.equal(result.requests[0].tokensPerSecond, result.summary.avgTokensPerSecond);

  await fsp.rm(root, { recursive: true, force: true });
});

test("无 message_start 时不把总耗时伪造成首字", async () => {
  const root = await tmpRoot();
  const file = path.join(root, "s1.jsonl");
  await fsp.writeFile(file, `${JSON.stringify(sessionEntry())}\n`);
  const startedAt = T6 + 1000;
  const message = {
    role: "assistant", content: [{ type: "text", text: "done" }], provider: "ctaigw", model: "kimi-k3",
    usage: USAGE1, stopReason: "stop", timestamp: startedAt,
  };
  const store = makeStore(root);
  store.observeEvent(file, { type: "message_end", message, observedAt: startedAt + 5000 });

  const result = await store.query({});
  assert.equal(result.requests[0].firstTokenMs, null);
  assert.equal(result.requests[0].totalDurationMs, 5000);
  assert.equal(result.requests[0].tokensPerSecond, null);

  await fsp.rm(root, { recursive: true, force: true });
});

test("旧侧车丢弃旧口径首字并保留当前口径样本", async () => {
  const root = await tmpRoot();
  const file = path.join(root, "s1.jsonl");
  await fsp.writeFile(file, SAMPLE_JSONL());
  const parsed = await parseSessionFile(file);
  const [legacy, current] = parsed.records.filter((record) => record.sourceType === "assistant");
  await fsp.writeFile(path.join(root, TIMING_FILE_NAME), [
    JSON.stringify({ version: 2, key: recordFingerprint(legacy), firstTokenMs: 1000, totalDurationMs: 8000 }),
    JSON.stringify({ version: TIMING_SCHEMA_VERSION, key: recordFingerprint(current), firstTokenMs: 1000, totalDurationMs: 8000 }),
  ].join("\n") + "\n");

  const result = await makeStore(root).query({});
  const legacyResult = result.requests.find((record) => record.id === legacy.id);
  const currentResult = result.requests.find((record) => record.id === current.id);
  assert.equal(legacyResult.firstTokenMs, null);
  assert.equal(legacyResult.totalDurationMs, 8000);
  assert.equal(legacyResult.tokensPerSecond, null);
  assert.equal(currentResult.firstTokenMs, 1000);
  assert.equal(currentResult.tokensPerSecond, 10);

  await fsp.rm(root, { recursive: true, force: true });
});

test("TPS 使用首响应后的生成阶段并拒绝无效时序", () => {
  assert.equal(calculateTokensPerSecond(100, 1000, 3000), 50);
  assert.equal(calculateTokensPerSecond(100, null, 3000), null);
  assert.equal(calculateTokensPerSecond(100, 3000, 3000), null);
  assert.equal(calculateTokensPerSecond(0, 1000, 3000), null);
  assert.equal(TIMING_SCHEMA_VERSION, 3);
});

test("compaction_end 与 session_tree 实时事件按指纹与落盘记录去重", async () => {
  const root = await tmpRoot();
  const file = path.join(root, "s1.jsonl");
  await fsp.writeFile(file, SAMPLE_JSONL());

  const store = makeStore(root);
  const before = await store.query({});
  assert.equal(before.summary.requests, 5);

  // compaction_end：内容与磁盘 compaction 相同 → 不重复
  store.observeEvent(file, {
    type: "compaction_end", result: { summary: "summarized", tokensBefore: 900, usage: USAGE_COMPACTION }, aborted: false,
  });
  // session_tree：内容与磁盘 branch_summary 相同 → 不重复
  store.observeEvent(file, {
    type: "session_tree",
    summaryEntry: { type: "branch_summary", id: "b1", timestamp: new Date(T6).toISOString(), summary: "branch summary", usage: USAGE_BRANCH },
  });
  let result = await store.query({});
  assert.equal(result.summary.requests, 5);
  assert.equal(result.summary.input, 470);

  // 全新的分支摘要事件 → 计入
  store.observeEvent(file, {
    type: "session_tree",
    summaryEntry: {
      type: "branch_summary", id: "b2", timestamp: new Date(T6 + 2000).toISOString(),
      summary: "another branch", usage: { input: 5, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 10, cost: { total: 0.1 } },
    },
  });
  result = await store.query({});
  assert.equal(result.summary.requests, 6);
  assert.equal(result.summary.input, 475);
  assert.equal(result.requests[0].sourceType, "branchSummary");

  await fsp.rm(root, { recursive: true, force: true });
});

test("指纹仅匹配相同时间戳/内容的请求，不同请求不误去重", async () => {
  const root = await tmpRoot();
  const file = path.join(root, "s1.jsonl");
  await fsp.writeFile(file, SAMPLE_JSONL());

  const store = makeStore(root);
  // 相同 usage 但时间戳不同 → 两条独立请求（与磁盘 e2 的 T2 也不同）
  store.observeEvent(file, {
    type: "message_end",
    message: { role: "assistant", content: [], provider: "ctaigw", model: "kimi-k3", usage: USAGE1, stopReason: "stop", timestamp: T2 + 3000 },
  });
  store.observeEvent(file, {
    type: "message_end",
    message: { role: "assistant", content: [], provider: "ctaigw", model: "kimi-k3", usage: USAGE1, stopReason: "stop", timestamp: T2 + 5000 },
  });
  const result = await store.query({});
  assert.equal(result.summary.requests, 7); // 磁盘 5 + 两个新时间戳
  assert.equal(result.summary.input, 470 + 200);

  await fsp.rm(root, { recursive: true, force: true });
});

test("live 记录在落盘后从内存清理，长窗口不累积", async () => {
  const root = await tmpRoot();
  const file = path.join(root, "s1.jsonl");
  await fsp.writeFile(file, SAMPLE_JSONL());

  const store = makeStore(root);
  store.observeEvent(file, {
    type: "message_end",
    message: { role: "assistant", content: [], provider: "ctaigw", model: "kimi-k3", usage: USAGE1, stopReason: "stop", timestamp: T2 + 3000 },
  });
  let result = await store.query({});
  assert.equal(result.summary.requests, 6);
  assert.equal(store.live.size, 1);

  // 落盘后查询 → live 清掉
  await sleep(10);
  const appended = messageEntry("eX", "b1", {
    role: "assistant", content: [], provider: "ctaigw", model: "kimi-k3",
    usage: USAGE1, stopReason: "stop", timestamp: T2 + 3000,
  });
  await fsp.appendFile(file, JSON.stringify(appended) + "\n");
  result = await store.query({});
  assert.equal(result.summary.requests, 6);
  assert.equal(store.live.size, 0);

  await fsp.rm(root, { recursive: true, force: true });
});

test("会话文件删除后缓存同步清理", async () => {
  const root = await tmpRoot();
  const file = path.join(root, "s1.jsonl");
  await fsp.writeFile(file, SAMPLE_JSONL());

  const store = makeStore(root);
  assert.equal((await store.query({})).summary.requests, 5);
  assert.equal(store.cache.size, 1);

  await fsp.rm(file);
  const result = await store.query({});
  assert.equal(result.summary.requests, 0);
  assert.equal(store.cache.size, 0);

  await fsp.rm(root, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// 指纹 / 键
// ---------------------------------------------------------------------------
test("recordKey 优先 entryId，否则用指纹", () => {
  const key = recordKey({ file: "F:/s.jsonl", entryId: "abc" });
  assert.equal(key, "F:/s.jsonl:abc");
  const fp1 = recordFingerprint({ file: "F:/s.jsonl", timestamp: 1000, sourceType: "assistant", provider: "p", model: "m", usage: USAGE1 });
  const fp2 = recordFingerprint({ file: "F:/s.jsonl", timestamp: 1001, sourceType: "assistant", provider: "p", model: "m", usage: USAGE1 });
  assert.notEqual(fp1, fp2);
  assert.equal(recordFingerprint({ file: "F:/s.jsonl", timestamp: 1000, sourceType: "assistant", provider: "p", model: "m", usage: USAGE1 }), fp1);
});

test("损坏行与无 usage 消息被跳过", () => {
  const lines = [
    sessionEntry(),
    "{broken json",
    messageEntry("e1", "m1", { role: "user", content: [{ type: "text", text: "x" }], timestamp: T1 }),
    messageEntry("e2", "e1", { role: "assistant", content: [], usage: undefined, stopReason: "stop", timestamp: T2 }),
    "",
  ].map((e) => (typeof e === "string" ? e : JSON.stringify(e)));
  const { records } = parseSessionLines(lines, "F:/s.jsonl");
  assert.equal(records.length, 0);
});

test("全程 TPS 仅统计正输出且正耗时的请求，拒绝 0 耗时与缺耗时", () => {
  assert.equal(calculateOverallTokensPerSecond(120, 4000), 30);
  assert.equal(calculateOverallTokensPerSecond(120, 0), null);
  assert.equal(calculateOverallTokensPerSecond(120, -10), null);
  assert.equal(calculateOverallTokensPerSecond(120, null), null);
  assert.equal(calculateOverallTokensPerSecond(0, 4000), null);
});
