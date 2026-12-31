// 使用真实 UsageStore、临时会话与加密回包验证手机查询的数据边界。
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
  assert.deepEqual(Object.keys(data).sort(),
    ["agents", "generatedAt", "models", "providers", "range", "sourceErrors", "summary", "trend"]);
  assert.equal(data.summary.cacheRate, 20);
  assert.equal(data.summary.successRate, 100);
  assert.equal(data.summary.avgGenerationTokensPerSecond, null);
  assert.equal(data.summary.avgTokensPerSecond, null);
  const totals = { total: 29, requests: 1, cost: 0, unpriced: 1 };
  assert.deepEqual(data.agents, [{ name: "Pi", ...totals }]);
  assert.deepEqual(data.providers, [{ name: "测试供应商", ...totals }]);
  assert.deepEqual(data.models, [{ name: "vendor/model", ...totals }]);
  assert.equal(data.trend.length, 16);
  assert.equal(data.trend.at(-1).label, "15:00");
  assert.deepEqual(data.trend[9], { label: "09:00", total: 29 });
  assert.deepEqual(data.trend[10], { label: "10:00", total: 0 });
});

test("本机日历跨年查询补齐空桶，无记录时保留空趋势", async t => {
  const store = await usageStore(t);
  const query = filters => store.query(filters);
  const week = await readUsage(query, "7d", now);
  const month = await readUsage(query, "30d", now);
  const all = await readUsage(query, "all", now);
  assert.equal(week.summary.total, 58);
  assert.equal(week.providers.length, 2);
  assert.deepEqual(week.models, [{ name: "vendor/model", total: 58, requests: 2, cost: 0, unpriced: 2 }]);
  assert.equal(week.trend.length, 7);
  assert.equal(week.trend[0].label, "12/28");
  assert.equal(month.trend.length, 30);
  assert.equal(month.trend[0].label, "12/5");
  assert.deepEqual(all.trend, [{ label: "25/12", total: 29 }, { label: "26/01", total: 29 }]);
  const empty = await readUsage(query, "today", +new Date(2026, 0, 4));
  assert.deepEqual(empty.trend, []);
  assert.equal(empty.summary.requests, 0);
});

test("分离新版全程与生成速度，旧版速度只能用于生成指标", async t => {
  const store = await usageStore(t);
  const data = await store.query({ includeRequests: false });
  const load = extra => readUsage(() => ({ ...data, sourceErrors: ["OpenCode"], summary: extra }), "all", now);
  const { avgGenerationTokensPerSecond: _generation, ...legacy } = data.summary;
  const old = await load({ ...legacy, avgTokensPerSecond: 15 });
  assert.equal(old.summary.avgTokensPerSecond, null);
  assert.equal(old.summary.avgGenerationTokensPerSecond, 15);
  const current = await load({ ...legacy, avgTokensPerSecond: 12, avgGenerationTokensPerSecond: 15 });
  assert.equal(current.summary.avgTokensPerSecond, 12);
  assert.equal(current.summary.avgGenerationTokensPerSecond, 15);
  assert.deepEqual(current.sourceErrors, ["OpenCode"]);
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
