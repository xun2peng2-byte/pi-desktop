"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");

const metrics = require("../src/renderer/run-metrics.js");

test("紧凑计数与 dsh 一致：百位以上不再保留小数", () => {
  assert.equal(metrics.formatTokens(517), "517");
  assert.equal(metrics.formatTokens(12600), "12.6K");
  assert.equal(metrics.formatTokens(99999), "100K");
  assert.equal(metrics.formatTokens(1498000), "1.5M");
  assert.equal(metrics.formatExactTokens(1498000), "1,498,000");
  assert.equal(metrics.formatSpeed(295.4), "295");
  assert.equal(metrics.formatSpeed(9.44), "9.4");
});

test("缓存命中率不把未完全命中说成 100%", () => {
  assert.equal(metrics.formatCacheHit(1240000, 1480000), "84");
  assert.equal(metrics.formatCacheHit(1000, 1000), "100");
  assert.equal(metrics.formatCacheHit(0, 0), null);
  assert.equal(metrics.formatCacheHit(9999, 10000), "99.9");
});

test("按步累加：速度只算首个增量之后，TTFT 单独累计", () => {
  const one = metrics.addStep(null, { outputTokens: 100, startedAt: 1000, firstDeltaAt: 2000, endedAt: 6000 });
  assert.deepEqual(one, { llmMs: 5000, decodeMs: 4000, decodeTokens: 100, ttftMs: 1000, ttftSteps: 1 });
  const two = metrics.addStep(one, { outputTokens: 300, startedAt: 10000, firstDeltaAt: 11000, endedAt: 13000 });
  assert.deepEqual(two, { llmMs: 8000, decodeMs: 6000, decodeTokens: 400, ttftMs: 2000, ttftSteps: 2 });
  // 纯工具调用的一步：没有增量，只累计模型用时
  const tool = metrics.addStep(two, { outputTokens: 0, startedAt: 14000, firstDeltaAt: null, endedAt: 17000 });
  assert.deepEqual(tool, { llmMs: 11000, decodeMs: 6000, decodeTokens: 400, ttftMs: 2000, ttftSteps: 2 });
  assert.equal(metrics.addStep(null, { endedAt: 0 }), null);
});

test("汇总：内核不上报 tokens 时退回块汇总，速度为整段会话口径", () => {
  const summary = metrics.summarize({
    stats: { tokens: {}, contextUsage: { tokens: 54000, contextWindow: 750000, percent: 7.2 }, userMessages: 2, assistantMessages: 3 },
    blocks: [
      { kind: "assistant", usage: { input: 100, output: 50, cacheRead: 900, cacheWrite: 0 } },
    ],
    timing: { llmMs: 41000, decodeMs: 41000, decodeTokens: 12300, ttftMs: 2000, ttftSteps: 1 },
  });
  assert.equal(summary.turns, 2);
  assert.equal(summary.steps, 3);
  assert.deepEqual(summary.tokens, { input: 100, output: 50, cacheRead: 900, cacheWrite: 0, total: 1050 });
  assert.equal(summary.cacheHit, "90");
  assert.equal(Math.round(summary.speed.tps), 300);
  assert.equal(summary.contextPercent, 7);
});

test("单步速率记录与尖峰保护：支持历史曲线与模型 ID 保留", () => {
  const step1 = metrics.recordStepRate(null, {
    outputTokens: 500,
    startedAt: 1000,
    firstDeltaAt: 2000,
    endedAt: 7000,
    modelId: "gemini-4-neon-high",
  });
  assert.equal(Math.round(step1.tps), 100);
  assert.equal(step1.modelId, "gemini-4-neon-high");
  assert.deepEqual(step1.history.map((v) => Math.round(v)), [100]);

  // 极短解码窗口（<250ms）退回整步耗时，防止虚假超高 TPS 尖峰
  const step2 = metrics.recordStepRate(step1, {
    outputTokens: 400,
    firstTokenMs: 7500,
    totalDurationMs: 7650,
    modelId: "gemini-4-neon-high",
  });
  assert.ok(step2.tps > 50 && step2.tps < 55);
  assert.equal(step2.history.length, 2);
});

test("汇总与 chipHtml：外显实时 TPS、真实模型 ID 与迷你折线", () => {
  const lastStep = { tps: 182.4, outputTokens: 912, ttftMs: 1200, modelId: "gemini-4-neon-high", history: [95, 140, 182.4] };
  const summary = metrics.summarize({
    stats: { tokens: { input: 1000, output: 912, cacheRead: 4000, cacheWrite: 0, total: 5912 }, contextUsage: { tokens: 5000, contextWindow: 100000, percent: 5 }, userMessages: 1, assistantMessages: 1 },
    blocks: [],
    timing: { llmMs: 6200, decodeMs: 5000, decodeTokens: 912, ttftMs: 1200, ttftSteps: 1 },
    model: { provider: "antigravity-acp", id: "auto", name: "自动选择" },
    lastStep,
    liveRate: { tps: 165.2, streaming: true },
  });
  assert.equal(summary.actualModelId, "gemini-4-neon-high");
  assert.equal(metrics.summarize({ model: { id: lastStep.modelId }, lastStep }).actualModelId, "");
  assert.equal(summary.displaySpeed.live, true);
  assert.equal(Math.round(summary.displaySpeed.tps), 165);

  const html = metrics.chipHtml(summary, null);
  assert.match(html, /~165 tok\/s/);
  assert.match(html, /cm-live-dot/);
  assert.match(html, /gemini-4-neon-high/);
  assert.match(html, /cm-sparkline/);
});

test("getTurnTelemetry: 工具轮次不用整轮挂钟时间算虚假 TPS，优先用 llmDurationMs", () => {
  const toolTurnNoLlm = metrics.getTurnTelemetry({
    kind: "turnActions",
    statsBlock: {
      startedAt: 1000,
      endedAt: 61000,
      hasTools: true,
      outputTokens: 600,
      totalTokens: 1600,
    },
  });
  assert.equal(toolTurnNoLlm.durationMs, 60000);
  assert.equal(toolTurnNoLlm.tokPerSec, null);

  const toolTurnWithLlm = metrics.getTurnTelemetry({
    kind: "turnActions",
    statsBlock: {
      startedAt: 1000,
      endedAt: 61000,
      hasTools: true,
      llmDurationMs: 4000,
      firstTokenMs: 1000,
      outputTokens: 300,
      totalTokens: 1300,
    },
  });
  assert.equal(Math.round(toolTurnWithLlm.tokPerSec), 100);
});
