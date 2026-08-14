"use strict";

// 契约探针（live，可选）：DeepSeek reasoning_content 生命周期契约。
// 运行：DEEPSEEK_API_KEY=... MODEL=deepseek-v4-pro node tools/contract-probes/probe-reasoning-live.js
// 需要真实 API key（有成本，量极小：2 次最小请求）。无 key 时跳过。
//
// 验证两条（deepseek-harness spec/01_reasoning_content.md）：
//   1. 同一 tool-loop 内 MUST 回传 reasoning_content（缺了 400）；
//   2. 新 user turn 后不携带 reasoning_content 不应 400（跨轮不要求）。

const assert = require("assert");

const API_KEY = process.env.DEEPSEEK_API_KEY;
const MODEL = process.env.MODEL || "deepseek-v4-pro";
const BASE = "https://api.deepseek.com";

if (!API_KEY) {
  console.log("跳过：未设置 DEEPSEEK_API_KEY（live 探针需真实 key，按需运行）");
  process.exit(0);
}

async function chat(messages, { tools = null, thinking = true } = {}) {
  const body = {
    model: MODEL,
    messages,
    max_tokens: 32,
    thinking: thinking ? { type: "enabled" } : { type: "disabled" },
  };
  if (tools) body.tools = tools;
  const res = await fetch(`${BASE}/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${API_KEY}` },
    body: JSON.stringify(body),
  });
  const json = await res.json();
  return { status: res.status, json };
}

async function main() {
  const toolDef = [{
    type: "function",
    function: { name: "echo", description: "回显", parameters: { type: "object", properties: { text: { type: "string" } } } },
  }];

  // 1) 触发一次带 tool_call 的回复，拿回 assistant 消息（含 reasoning_content）。
  const first = await chat([{ role: "user", content: "调用 echo，text 填 hello" }], { tools: toolDef });
  assert.strictEqual(first.status, 200, `首轮失败: ${JSON.stringify(first.json)}`);
  const assistant = first.json.choices[0].message;
  const toolCall = (assistant.tool_calls || [])[0];
  assert.ok(toolCall, "模型未发起 tool_call，无法验证回传契约（可重试）");
  assert.ok(assistant.reasoning_content !== undefined, "thinking 模式应返回 reasoning_content");

  const toolResult = { role: "tool", tool_call_id: toolCall.id, content: "hello" };

  // 2) 同一轮：保留 reasoning_content 回传 → 必须 200（MUST）。
  const loopOk = await chat([
    { role: "user", content: "调用 echo，text 填 hello" },
    { ...assistant },
    toolResult,
  ], { tools: toolDef });
  assert.strictEqual(loopOk.status, 200, `同轮回传被拒: ${JSON.stringify(loopOk.json)}`);
  console.log("ok - 同轮 tool-loop 回传 reasoning_content：200");

  // 3) 跨轮：新 user 消息后剥离 reasoning_content → 必须 200（SHOULD 且服务端不要求）。
  const crossTurn = await chat([
    { role: "user", content: "调用 echo，text 填 hello" },
    { ...assistant, reasoning_content: undefined },
    toolResult,
    { role: "user", content: "继续" },
  ], { tools: toolDef });
  assert.strictEqual(crossTurn.status, 200, `跨轮剥离被拒: ${JSON.stringify(crossTurn.json)}`);
  console.log("ok - 跨轮剥离 reasoning_content：200");

  console.log("live 契约探针通过");
}

main().catch((error) => {
  console.error("FAIL:", error && error.message);
  process.exit(1);
});
