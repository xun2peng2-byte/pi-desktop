// 使用真实 UsageStore、临时会话与加密回包验证手机查询的数据边界与富化指标。
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { UsageStore } = require("../src/main/usage");
const { RemoteControlManager } = require("../src/main/remote-control");
const { readUsage } = require("../src/main/remote-usage");
const { createPairingSecret, importPairingKey, decryptPayload } = require("../src/main/remote-crypto");

const deviceId = "ph-usage-device";
const now = +new Date(2026, 0, 3, 15);
const request = {
  type: "command", file: "", deviceId, localId: "usage-1",
  command: { type: "usage_summary", range: "today", includeRequests: true, from: 1 },
};

/** 生成当地时间跨年的两条真实用量记录，测试结束后删除临时目录。 */
async function usageStore(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "pi-usage-remote-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const events = [{ type: "session", id: "session-private", cwd: "/private/project" }];
  for (const date of [new Date(2025, 11, 31, 14), new Date(2026, 0, 3, 9)]) {
    events.push({
      type: "message", id: String(+date), timestamp: date.toISOString(),
      message: {
        role: "assistant", provider: +date < +new Date(2026, 0, 1) ? "other" : "test",
        model: "vendor/model", timestamp: +date,
        content: [{ type: "text", text: "private" }], stopReason: "stop",
        usage: { input: 20, output: 4, cacheRead: 5, cacheWrite: 0, totalTokens: 29 },
      },
    });
  }
  await fs.writeFile(path.join(root, "private.jsonl"), events.map(row => JSON.stringify(row)).join("\n") + "\n");
  return new UsageStore({ getRoot: () => root, getProviderName: id => id === "test" ? "测试供应商" : "其他供应商" });
}

/** 注册一个设备并截获真实传输密文，返回管理器和解密函数。 */
async function paired(queryUsage) {
  const config = {};
  const messages = [];
  const manager = new RemoteControlManager({
    configStore: { read: () => config, update: write => write(config) }, now: () => now, queryUsage,
  });
  const key = await importPairingKey(createPairingSecret());
  manager.pairing = { key };
  manager.deviceRegistry.seen({ id: deviceId });
  manager.sockets.set("test", { readyState: 1, send: raw => messages.push(JSON.parse(raw).data) });
  const latest = async () => (await decryptPayload(key, messages.at(-1))).payload;
  return { manager, messages, latest };
}

test("手机用量走独立临时回包，只含当天汇总且禁用请求明细", async t => {
  const store = await usageStore(t);
  const queries = [];
  const { manager, latest } = await paired(filters => {
    queries.push(filters);
    return store.query(filters);
  });
  await manager.handlePayload(request);
  const payload = await latest();
  assert.deepEqual(queries, [{ from: +new Date(2026, 0, 3), to: +new Date(2026, 0, 4) - 1, includeRequests: false }]);
  assert.equal(payload.type, "command_result");
  assert.equal(payload.localId, request.localId);
  assert.equal(payload.deviceId, deviceId);
  assert.equal(payload.ephemeral, true);
  assert.equal(manager.outbox.length, 0);
  assert.equal(payload.response.success, true, manager.lastError);
  assert.doesNotMatch(JSON.stringify(payload), /private|sessionFile|rates|prices|filters/);
  const data = payload.response.data;
  assert.deepEqual(Object.keys(data).sort(), [
    "agents", "generatedAt", "hourly", "models", "modes", "period",
    "providers", "range", "sourceErrors", "summary", "trend",
  ]);
  assert.equal(data.period, "hour");
  assert.equal(data.summary.cacheRate, 20);
  assert.equal(data.summary.successRate, 100);
  assert.equal(data.summary.success, 1);
  assert.equal(data.summary.failed, 0);
  assert.equal(data.summary.sessions, 1);
  assert.equal(data.summary.activeDays, 1);
  assert.equal(data.summary.longestStreakDays, 1);
  assert.equal(data.summary.avgTokensPerRequest, 29);
  assert.equal(data.summary.avgOutputPerRequest, 4);
  assert.equal(data.summary.avgCostPerRequest, null);
  assert.equal(data.summary.outputInputRatio, 4 / 25);
  assert.equal(data.summary.avgGenerationTokensPerSecond, null);
  assert.equal(data.summary.avgTokensPerSecond, null);
  assert.equal(data.summary.tpsSamples, 0);
  assert.equal(data.summary.overallTpsSamples, 0);
  assert.deepEqual(data.summary.peakBucket, { label: "09:00", total: 29, requests: 1, cost: 0 });
  assert.deepEqual(data.summary.peakHour, { hour: 9, label: "09:00", total: 29, requests: 1 });

  const expectedRow = {
    total: 29, requests: 1, cost: 0, unpriced: 1,
    input: 20, output: 4, cacheRead: 5, cacheWrite: 0,
    cacheRate: 20, successRate: 100, fastRequests: 0,
    share: 100, costShare: 0,
    avgFirstTokenMs: null, avgTotalDurationMs: 0,
    avgTokensPerSecond: null, avgGenerationTokensPerSecond: null,
    peakTokensPerSecond: null, peakGenerationTokensPerSecond: null,
    tpsSamples: 0, overallTpsSamples: 0,
  };
  assert.deepEqual(data.agents, [{ name: "Pi", ...expectedRow }]);
  assert.deepEqual(data.providers, [{ name: "测试供应商", ...expectedRow }]);
  assert.deepEqual(data.models, [{ name: "vendor/model", ...expectedRow }]);
  assert.deepEqual(data.modes, [{ mode: "unknown", total: 29, requests: 1, cost: 0, unpriced: 1, share: 100 }]);
  assert.equal(data.trend.length, 16);
  assert.equal(data.trend.at(-1).label, "15:00");
  assert.deepEqual(data.trend[9], {
    label: "09:00", total: 29, input: 20, output: 4, cacheRead: 5, cacheWrite: 0,
    requests: 1, cost: 0, unpriced: 1, fastRequests: 0,
    avgTokensPerSecond: null, avgGenerationTokensPerSecond: null,
    tpsSamples: 0, overallTpsSamples: 0,
  });
  assert.deepEqual(data.trend[10], {
    label: "10:00", total: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0,
    requests: 0, cost: 0, unpriced: 0, fastRequests: 0,
    avgTokensPerSecond: null, avgGenerationTokensPerSecond: null,
    tpsSamples: 0, overallTpsSamples: 0,
  });
  assert.equal(data.hourly.length, 24);
  assert.deepEqual(data.hourly[9], { hour: 9, total: 29, requests: 1, cost: 0 });
  assert.deepEqual(data.hourly[10], { hour: 10, total: 0, requests: 0, cost: 0 });
});

test("本机日历跨年查询补齐空桶，无记录时保留空趋势与空小时分布", async t => {
  const store = await usageStore(t);
  const query = filters => store.query(filters);
  const week = await readUsage(query, "7d", now);
  const month = await readUsage(query, "30d", now);
  const all = await readUsage(query, "all", now);
  assert.equal(week.period, "day");
  assert.equal(week.summary.total, 58);
  assert.equal(week.summary.activeDays, 2);
  assert.equal(week.summary.longestStreakDays, 1);
  assert.equal(week.summary.sessions, 1);
  assert.equal(week.providers.length, 2);
  assert.equal(week.models.length, 1);
  assert.equal(week.models[0].name, "vendor/model");
  assert.equal(week.models[0].total, 58);
  assert.equal(week.models[0].requests, 2);
  assert.equal(week.models[0].unpriced, 2);
  assert.equal(week.models[0].share, 100);
  assert.equal(week.trend.length, 7);
  assert.equal(week.trend[0].label, "12/28");
  assert.equal(month.trend.length, 30);
  assert.equal(month.trend[0].label, "12/5");
  assert.equal(all.period, "month");
  assert.deepEqual(all.trend.map(b => ({ label: b.label, total: b.total })), [
    { label: "25/12", total: 29 },
    { label: "26/01", total: 29 },
  ]);
  const empty = await readUsage(query, "today", +new Date(2026, 0, 4));
  assert.equal(empty.period, "hour");
  assert.deepEqual(empty.trend, []);
  assert.deepEqual(empty.hourly, []);
  assert.equal(empty.summary.requests, 0);
  assert.equal(empty.summary.sessions, 0);
  assert.equal(empty.summary.activeDays, 0);
  assert.equal(empty.summary.longestStreakDays, 0);
  assert.equal(empty.summary.avgTokensPerRequest, 0);
  assert.equal(empty.summary.avgCostPerRequest, null);
  assert.equal(empty.summary.outputInputRatio, null);
  assert.equal(empty.summary.peakBucket, null);
  assert.equal(empty.summary.peakHour, null);
});

test("完整计算全程与生成 TPS、中位数、峰值、多供应商模型合并及按桶趋势", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "pi-usage-tps-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const store = new UsageStore({
    getRoot: () => root,
    getProviderName: id => ({ p1: "主供应商", p2: "备供应商" }[id] || id),
    getModelPricing: () => ({ input: 10, output: 30, cacheRead: 1, cacheWrite: 5 }),
  });

  const day1 = +new Date(2026, 0, 1, 10, 0, 0);
  const day2 = +new Date(2026, 0, 2, 14, 0, 0);
  const day3 = +new Date(2026, 0, 3, 14, 30, 0);
  const file1 = path.join(root, "s1.jsonl");
  const file2 = path.join(root, "s2.jsonl");

  // 请求 1 (day1, p1, gpt-5.4, 有首字 500ms + 总耗时 2500ms):
  //   output=100 -> genTPS = 100/2s = 50, overallTPS = 100/2.5s = 40
  store.observeEvent(file1, {
    type: "message_end",
    firstTokenMs: 500,
    totalDurationMs: 2500,
    message: {
      id: "r1", role: "assistant", provider: "p1", model: "gpt-5.4",
      timestamp: day1, stopReason: "stop",
      usage: { input: 200, output: 100, cacheRead: 600, cacheWrite: 200, totalTokens: 1100, serviceTier: "fast", tierSource: "response" },
    },
  });
  // 请求 2 (day2, p2, gpt-5.4, 有首字 1000ms + 总耗时 5000ms):
  //   output=400 -> genTPS = 400/4s = 100, overallTPS = 400/5s = 80
  store.observeEvent(file2, {
    type: "message_end",
    firstTokenMs: 1000,
    totalDurationMs: 5000,
    message: {
      id: "r2", role: "assistant", provider: "p2", model: "gpt-5.4",
      timestamp: day2, stopReason: "stop",
      usage: { input: 100, output: 400, cacheRead: 300, cacheWrite: 0, totalTokens: 800, serviceTier: "standard", tierSource: "response" },
    },
  });
  // 请求 3 (day3, p1, fast-model, 无首字 + 总耗时 2000ms):
  //   output=200 -> genTPS = null, overallTPS = 200/2s = 100
  store.observeEvent(file2, {
    type: "message_end",
    firstTokenMs: null,
    totalDurationMs: 2000,
    message: {
      id: "r3", role: "assistant", provider: "p1", model: "fast-model",
      timestamp: day3, stopReason: "stop",
      usage: { input: 50, output: 200, cacheRead: 50, cacheWrite: 0, totalTokens: 300 },
    },
  });
  // 请求 4 (day3, p1, fast-model, 边界: 0 耗时 + 失败请求): 必须被排除出 TPS 样本
  store.observeEvent(file2, {
    type: "message_end",
    firstTokenMs: 0,
    totalDurationMs: 0,
    message: {
      id: "r4", role: "assistant", provider: "p1", model: "fast-model",
      timestamp: day3 + 1000, stopReason: "error",
      usage: { input: 10, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 10 },
    },
  });

  const week = await readUsage(filters => store.query(filters), "7d", now);
  const s = week.summary;
  assert.equal(s.requests, 4);
  assert.equal(s.success, 3);
  assert.equal(s.failed, 1);
  assert.equal(s.successRate, 75);
  assert.equal(s.sessions, 2);
  assert.equal(s.activeDays, 3);
  assert.equal(s.longestStreakDays, 3);
  assert.equal(s.fastRequests, 1);
  assert.equal(s.fastTokens, 1100);
  assert.ok(s.fastCost > 0);
  // 缓存命中率: cacheRead = 950, billableInput = 360 + 950 + 200 = 1510
  assert.ok(Math.abs(s.cacheRate - (950 / 1510) * 100) < 1e-9);
  assert.ok(Math.abs(s.outputInputRatio - 700 / 1510) < 1e-9);
  assert.equal(s.avgTokensPerRequest, 2210 / 4);
  assert.equal(s.avgOutputPerRequest, 700 / 4);
  assert.ok(s.avgCostPerRequest > 0);

  // Generation TPS: (100 + 400) * 1000 / (2000 + 4000) = 500000 / 6000
  assert.equal(s.tpsSamples, 2);
  assert.equal(s.tpsOutputTokens, 500);
  assert.equal(s.tpsDurationMs, 6000);
  assert.ok(Math.abs(s.avgGenerationTokensPerSecond - 500000 / 6000) < 1e-9);
  assert.equal(s.medianGenerationTokensPerSecond, 75); // median([50, 100])
  assert.equal(s.peakGenerationTokensPerSecond, 100);

  // Overall TPS: (100 + 400 + 200) * 1000 / (2500 + 5000 + 2000) = 700000 / 9500
  assert.equal(s.overallTpsSamples, 3);
  assert.equal(s.overallTpsOutputTokens, 700);
  assert.equal(s.overallTpsDurationMs, 9500);
  assert.ok(Math.abs(s.avgTokensPerSecond - 700000 / 9500) < 1e-9);
  assert.equal(s.medianTokensPerSecond, 80); // median([40, 80, 100])
  assert.equal(s.peakTokensPerSecond, 100);

  // 同名模型跨供应商合并，应保持精确加权 TPS、首字耗时与缓存率
  const shared = week.models.find(m => m.name === "gpt-5.4");
  assert.ok(shared);
  assert.equal(shared.total, 1900);
  assert.equal(shared.requests, 2);
  assert.equal(shared.input, 300);
  assert.equal(shared.output, 500);
  assert.equal(shared.cacheRead, 900);
  assert.equal(shared.cacheWrite, 200);
  assert.ok(Math.abs(shared.cacheRate - (900 / 1400) * 100) < 1e-9);
  assert.equal(shared.avgFirstTokenMs, 750);
  assert.equal(shared.avgTotalDurationMs, 3750);
  assert.ok(Math.abs(shared.avgGenerationTokensPerSecond - 500000 / 6000) < 1e-9);
  assert.ok(Math.abs(shared.avgTokensPerSecond - 500000 / 7500) < 1e-9);
  assert.equal(shared.peakGenerationTokensPerSecond, 100);
  assert.equal(shared.peakTokensPerSecond, 80);
  assert.equal(shared.tpsSamples, 2);
  assert.equal(shared.overallTpsSamples, 2);
  assert.ok(Math.abs(shared.share - (1900 / 2210) * 100) < 1e-9);

  // fast-model 无首字：只有 overall TPS，生成 TPS 为 null
  const fastModel = week.models.find(m => m.name === "fast-model");
  assert.ok(fastModel);
  assert.equal(fastModel.avgGenerationTokensPerSecond, null);
  assert.equal(fastModel.avgTokensPerSecond, 100);
  assert.equal(fastModel.tpsSamples, 0);
  assert.equal(fastModel.overallTpsSamples, 1);
  assert.equal(fastModel.successRate, 50);

  // 趋势按日带 TPS 与费用
  const jan1 = week.trend.find(b => b.label === "1/1");
  const jan2 = week.trend.find(b => b.label === "1/2");
  const jan3 = week.trend.find(b => b.label === "1/3");
  assert.equal(jan1.avgGenerationTokensPerSecond, 50);
  assert.equal(jan1.avgTokensPerSecond, 40);
  assert.equal(jan2.avgGenerationTokensPerSecond, 100);
  assert.equal(jan3.avgGenerationTokensPerSecond, null);
  assert.equal(jan3.avgTokensPerSecond, 100);
  assert.equal(s.peakBucket.label, "1/1");
  assert.equal(s.peakHour.hour, 14);
  assert.equal(s.peakHour.label, "14:00");
  assert.equal(s.peakHour.total, 1110);
});

test("分离新版全程与生成速度，兼容旧版仅返回生成速度的精简载荷", async t => {
  const store = await usageStore(t);
  const data = await store.query({ includeRequests: false });
  const load = extra => readUsage(() => ({
    ...data,
    modes: undefined,
    hourly: undefined,
    sourceErrors: ["OpenCode"],
    summary: extra,
  }), "all", now);
  const {
    avgGenerationTokensPerSecond: _generation,
    avgOverallTokensPerSecond: _overall,
    medianOverallTokensPerSecond: _medOverall,
    peakOverallTokensPerSecond: _peakOverall,
    ...legacy
  } = data.summary;
  const old = await load({ ...legacy, avgTokensPerSecond: 15, peakTokensPerSecond: 30, medianTokensPerSecond: 14 });
  assert.equal(old.summary.avgTokensPerSecond, null);
  assert.equal(old.summary.avgGenerationTokensPerSecond, 15);
  assert.equal(old.summary.peakTokensPerSecond, null);
  assert.equal(old.summary.peakGenerationTokensPerSecond, 30);
  assert.equal(old.summary.medianTokensPerSecond, null);
  assert.equal(old.summary.medianGenerationTokensPerSecond, 14);
  assert.deepEqual(old.modes, []);
  assert.deepEqual(old.hourly, []);

  const current = await load({ ...legacy, avgTokensPerSecond: 12, avgGenerationTokensPerSecond: 15 });
  assert.equal(current.summary.avgTokensPerSecond, 12);
  assert.equal(current.summary.avgGenerationTokensPerSecond, 15);
  assert.deepEqual(current.sourceErrors, ["OpenCode"]);
});

test("超长分组与趋势列表按上限截断但保留全局汇总和峰值", async () => {
  const models = Array.from({ length: 40 }, (_, i) => ({
    provider: "p",
    model: `model-${String(i).padStart(2, "0")}`,
    total: (40 - i) * 100,
    requests: 1,
    cost: 0.01,
    unpriced: 0,
    input: (40 - i) * 80,
    output: (40 - i) * 20,
    cacheRead: 0,
    cacheWrite: 0,
    success: 1,
    successRate: 100,
    cacheRate: 0,
  }));
  const startMonth = new Date(2019, 0, 1);
  const trend = Array.from({ length: 72 }, (_, i) => {
    const d = new Date(startMonth.getFullYear(), startMonth.getMonth() + i, 1);
    return {
      timestamp: +d,
      total: i === 0 ? 999999 : 100,
      requests: 1,
      cost: 0.1,
      unpriced: 0,
    };
  });
  const endNow = +new Date(2024, 11, 15, 12);
  const result = await readUsage(() => ({
    generatedAt: endNow,
    period: "month",
    summary: {
      total: 82000, requests: 40, cost: 0.4, unpriced: 0,
      input: 65600, output: 16400, cacheRead: 0, cacheWrite: 0,
      cacheRate: 0, successRate: 100,
      avgFirstTokenMs: null, avgTotalDurationMs: null, avgTokensPerSecond: null,
    },
    agents: [],
    providers: [],
    models,
    modes: [{ mode: "standard", total: 82000, requests: 40, cost: 0.4, unpriced: 0 }],
    trend,
    hourly: [],
    sourceErrors: [],
  }), "all", endNow);

  assert.equal(result.models.length, 30);
  assert.equal(result.models[0].name, "model-00");
  assert.equal(result.summary.total, 82000);
  assert.equal(result.trend.length, 60);
  assert.equal(result.trend.at(-1).label, "24/12");
  // 峰值统计基于截断前全量趋势，保留历史最高月
  assert.deepEqual(result.summary.peakBucket, { label: "19/01", total: 999999, requests: 1, cost: 0.1 });
});

test("拒绝非法数值、非法模式、非法小时和含路径的分组名", async () => {
  const base = {
    generatedAt: now,
    period: "hour",
    summary: {
      total: 10, requests: 1, cost: 0, unpriced: 1,
      input: 10, output: 0, cacheRead: 0, cacheWrite: 0,
      cacheRate: 0, successRate: 100,
      avgFirstTokenMs: null, avgTotalDurationMs: null, avgTokensPerSecond: null,
    },
    agents: [], providers: [], models: [], modes: [], trend: [], hourly: [], sourceErrors: [],
  };
  await assert.rejects(readUsage(() => ({ ...base, summary: { ...base.summary, total: -1 } }), "today", now));
  await assert.rejects(readUsage(() => ({ ...base, period: "week" }), "today", now));
  await assert.rejects(readUsage(() => ({ ...base, modes: [{ mode: "turbo", total: 10, requests: 1, cost: 0, unpriced: 0 }] }), "today", now));
  await assert.rejects(readUsage(() => ({ ...base, hourly: [{ hour: 24, total: 10, requests: 1, cost: 0 }] }), "today", now));
  await assert.rejects(readUsage(() => ({
    ...base,
    providers: [{ providerName: "C:\\secret\\path", total: 10, requests: 1, cost: 0, unpriced: 0 }],
  }), "today", now));
});

test("拒绝其他设备、指定会话及无效范围，不向手机暴露本机异常", async () => {
  const calls = [];
  const { manager, latest, messages } = await paired(filters => {
    calls.push(filters);
    throw new Error("/private/token.jsonl");
  });
  await manager.handlePayload({ ...request, deviceId: "ph-unregistered" });
  assert.equal(messages.length, 0);
  await manager.handlePayload({ ...request, file: "test.jsonl" });
  assert.equal((await latest()).response.success, false);
  await manager.handlePayload({ ...request, command: { ...request.command, range: "__proto__" } });
  assert.equal((await latest()).response.success, false);
  assert.equal(calls.length, 0);
  await manager.handlePayload(request);
  assert.equal(calls.length, 1);
  assert.match(manager.lastError, /private/);
  const { response } = await latest();
  assert.equal(response.success, false);
  assert.doesNotMatch(response.error, /private/);
  assert.equal(manager.outbox.length, 0);
});

test("扫描期间撤销设备或切换配对，结果不发送", async t => {
  const store = await usageStore(t);
  const { manager, messages } = await paired(filters => store.query(filters));
  const nextKey = await importPairingKey(createPairingSecret());
  const first = manager.handlePayload(request);
  manager.pairing = { key: nextKey };
  await first;
  const second = manager.handlePayload(request);
  manager.deviceRegistry.revoke(deviceId);
  await second;
  assert.equal(messages.length, 0);
  assert.equal(manager.outbox.length, 0);
});
