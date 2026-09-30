"use strict";

// 契约：中转网关以 400 `unknown field "summary"` 拒收 `reasoning.summary` 时，
// pi-ai 必须去掉该字段重发一次，并在本进程内记住该端点（被拒的那次实测最慢二十多秒，
// 不能每轮都付）；配置里标了 compat.supportsReasoningSummary === false 的模型一律不发。

const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const os = require("node:os");
const test = require("node:test");
const { pathToFileURL } = require("node:url");

const PI_DIR = fs.mkdtempSync(path.join(process.env.PI_TEST_ARTIFACT_DIR || os.tmpdir(), "pi-summary-runtime-"));
fs.cpSync(path.join(__dirname, "..", "vendor", "pi"), PI_DIR, { recursive: true, verbatimSymlinks: true });
test.after(() => fs.rmSync(PI_DIR, { recursive: true, force: true }));
const RESPONSES_MODULE = path.join(PI_DIR, "node_modules", "@earendil-works", "pi-ai", "dist", "api", "openai-responses.js");

const { applyResponsesSummaryPatch } = require("../tools/pi-responses-summary-patch");

function testModel(overrides = {}) {
  return {
    id: "gateway-model",
    name: "Gateway Model",
    api: "openai-responses",
    provider: "test-gateway",
    baseUrl: "https://gateway.test/v1",
    reasoning: true,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128000,
    maxTokens: 4096,
    ...overrides,
  };
}

function testContext() {
  return {
    systemPrompt: "test",
    messages: [{ role: "user", content: [{ type: "text", text: "hi" }], timestamp: Date.now() }],
    tools: [],
  };
}

function errorResponse(message) {
  return new Response(JSON.stringify({ error: { message, type: "BadRequest", code: "InvalidParameter" } }), {
    status: 400,
    headers: { "content-type": "application/json" },
  });
}

/** 每次请求都记录请求体，按 responses 数组依次应答（最后一条重复使用）。 */
function recordingFetch(responses) {
  const bodies = [];
  const fetch = async (_url, init) => {
    bodies.push(JSON.parse(init.body));
    return responses[Math.min(bodies.length - 1, responses.length - 1)]();
  };
  return { bodies, fetch };
}

async function runStream(fetch, model = testModel()) {
  const { stream } = await import(pathToFileURL(RESPONSES_MODULE).href);
  return stream(model, testContext(), {
    apiKey: "test-key",
    reasoningEffort: "high",
    maxRetries: 0,
    fetch,
  }).result();
}

test("patch applies to the vendored pi-ai runtime and is idempotent", () => {
  const first = applyResponsesSummaryPatch(PI_DIR);
  assert.equal(first.ok, true, JSON.stringify(first));
  const second = applyResponsesSummaryPatch(PI_DIR);
  assert.deepEqual(second, { ok: true, applied: false });
  assert.deepEqual(applyResponsesSummaryPatch(""), { ok: false, reason: "bad dir" });
  assert.deepEqual(applyResponsesSummaryPatch(path.join(PI_DIR, "nope")), { ok: false, reason: "missing" });
});

test("a gateway that rejects reasoning.summary gets one retry without it, then stops sending it", async () => {
  assert.equal(applyResponsesSummaryPatch(PI_DIR).ok, true);
  const model = testModel({ id: "rejecting-model" });
  const { bodies, fetch } = recordingFetch([
    () => errorResponse('json: unknown field "summary" Request id: 0217test'),
    () => errorResponse("boom"),
  ]);

  const result = await runStream(fetch, model);

  assert.equal(bodies.length, 2, "第一次被拒后必须重发一次");
  assert.equal(bodies[0].reasoning.summary, "auto");
  assert.equal("summary" in bodies[1].reasoning, false, "重发时必须去掉 summary");
  assert.equal(bodies[1].reasoning.effort, bodies[0].reasoning.effort, "其余参数不动");
  assert.equal(result.stopReason, "error");
  assert.match(result.errorMessage, /boom/);

  // 同一端点的后续请求不再试探，直接不带 summary，省掉那次慢速 400。
  const next = recordingFetch([() => errorResponse("boom")]);
  await runStream(next.fetch, model);
  assert.equal(next.bodies.length, 1, "被拒过的端点不再重试试探");
  assert.equal("summary" in next.bodies[0].reasoning, false);
});

test("compat.supportsReasoningSummary === false never sends the field", async () => {
  assert.equal(applyResponsesSummaryPatch(PI_DIR).ok, true);
  const model = testModel({ id: "configured-model", compat: { supportsReasoningSummary: false } });
  const { bodies, fetch } = recordingFetch([() => errorResponse("boom")]);

  await runStream(fetch, model);

  assert.equal(bodies.length, 1);
  assert.equal(bodies[0].reasoning.effort, "high");
  assert.equal("summary" in bodies[0].reasoning, false, "配置关掉后一次都不发");
});

test("unrelated 400s are not retried", async () => {
  assert.equal(applyResponsesSummaryPatch(PI_DIR).ok, true);
  const model = testModel({ id: "other-model" });
  const { bodies, fetch } = recordingFetch([() => errorResponse("model not found")]);

  const result = await runStream(fetch, model);

  assert.equal(bodies.length, 1, "与 summary 无关的 400 不降级重试");
  assert.equal(result.stopReason, "error");
  assert.match(result.errorMessage, /model not found/);
});
