"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const { pathToFileURL } = require("node:url");
const { applyMinimaxM4Patch } = require("../tools/pi-minimax-m4-patch");

const ROOT = path.join(__dirname, "..");
const PI_DIR = path.join(ROOT, "vendor/pi");
const DATA_DIR = path.join(PI_DIR, "node_modules/@earendil-works/pi-ai/dist/providers/data");
const TIMEOUT_MS = 60000;

function readCatalog(file) {
  return JSON.parse(fs.readFileSync(path.join(DATA_DIR, file), "utf8"))["anthropic-messages"]["chat:MiniMax-M4"];
}

test("内置 MiniMax 目录包含 M4 与官方规格", () => {
  for (const file of ["minimax.json", "minimax-cn.json"]) {
    const model = readCatalog(file);
    assert.equal(model.id, "MiniMax-M4", file);
    assert.equal(model.api, "anthropic-messages", file);
    assert.equal(model.contextWindow, 1000000, file);
    assert.equal(model.maxTokens, 262144, file);
    assert.deepEqual(model.input, ["text", "image"], file);
    assert.equal(model.reasoning, true, file);
    assert.equal(model.cost.input, file === "minimax.json" ? 0.8 : 0.7491, file);
    assert.equal(model.cost.output, file === "minimax.json" ? 3.1 : 2.9963, file);
    assert.equal(model.cost.cacheRead, file === "minimax.json" ? 0.05 : 0.0449, file);
    // MiniMax 思考无法关闭：off 必须是 null，否则 pi 会发 thinking: disabled 并拿到 400。
    assert.equal(model.thinkingLevelMap.off, null, file);
    assert.equal(model.thinkingLevelMap.max, "max", file);
    assert.equal(model.compat.forceAdaptiveThinking, true, file);
  }
});

test("补丁幂等且不改变已打补丁的目录", () => {
  const before = fs.readFileSync(path.join(DATA_DIR, "minimax.json"), "utf8");
  assert.deepEqual(applyMinimaxM4Patch(PI_DIR), { ok: true, applied: false });
  assert.equal(fs.readFileSync(path.join(DATA_DIR, "minimax.json"), "utf8"), before);
});

test("MiniMax-M4 请求带 output_config.effort", { timeout: TIMEOUT_MS }, async () => {
  const { MINIMAX_MODELS } = await import(
    pathToFileURL(path.join(PI_DIR, "node_modules/@earendil-works/pi-ai/dist/providers/minimax.models.js")).href
  );
  const { streamSimple } = await import(
    pathToFileURL(path.join(PI_DIR, "node_modules/@earendil-works/pi-ai/dist/api/anthropic-messages.js")).href
  );
  const model = MINIMAX_MODELS["MiniMax-M4"];

  const capture = async (reasoning) => {
    const stop = "test: payload captured before network";
    let payload;
    const stream = streamSimple(
      model,
      { messages: [{ role: "user", content: "Test input", timestamp: 0 }] },
      {
        apiKey: "unused-test-key",
        reasoning,
        onPayload(body) {
          payload = body;
          throw new Error(stop);
        },
        fetch() {
          throw new Error("Unexpected network request");
        },
      }
    );
    const result = await stream.result();
    assert.match(result.errorMessage, new RegExp(stop));
    assert.ok(payload);
    return payload;
  };

  for (const level of ["low", "medium", "high", "xhigh", "max"]) {
    const payload = await capture(level);
    assert.equal(payload.output_config.effort, level);
    assert.equal(payload.thinking.type, "adaptive");
  }

  // off 不可用：关掉思考时不发送 thinking.disabled（MiniMax 直接 400）。
  const offPayload = await capture(undefined);
  assert.equal(offPayload.thinking, undefined);
});
