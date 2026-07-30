// 产品规则注入验证：确认 rpc-client spawn pi 时携带的 --append-system-prompt
// （src/main/agent-guidance.js 的 AGENT_GUIDANCE）真正进入会话系统提示词。
//
// 步骤：
//   1. 以与 src/main/rpc-client.js 完全相同的参数 spawn vendor/pi 的 RPC 进程；
//   2. get_state 确认参数被 CLI 接受、进程正常；
//   3. 让模型原样复述「任务面板生命周期规则」第 1 条，检查回复命中关键词。
//
// 运行：node test/rpc-guidance-check.js   （需要可用的 provider 配置）
"use strict";

const { spawn } = require("child_process");
const path = require("path");
const { StringDecoder } = require("string_decoder");
const { AGENT_GUIDANCE } = require("../src/main/agent-guidance");

const cli = path.join(__dirname, "..", "vendor", "pi", "dist", "cli.js");
console.log("[guidance] cli:", cli);

const args = [cli, "--mode", "rpc"];
for (const text of AGENT_GUIDANCE) args.push("--append-system-prompt", text);

const proc = spawn(process.execPath, args, {
  cwd: path.join(__dirname, ".."),
  env: { ...process.env, PI_SKIP_VERSION_CHECK: "1" },
  stdio: ["pipe", "pipe", "pipe"],
});

const decoder = new StringDecoder("utf8");
let buffer = "";
let nextId = 1;
const pending = new Map();
let streamed = "";
let settled = false;

function send(cmd) {
  const id = `guidance-${nextId++}`;
  proc.stdin.write(JSON.stringify({ ...cmd, id }) + "\n");
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    setTimeout(() => reject(new Error(`timeout: ${cmd.type}`)), 120000);
  });
}

proc.stdout.on("data", (chunk) => {
  buffer += decoder.write(chunk);
  let idx;
  while ((idx = buffer.indexOf("\n")) !== -1) {
    let line = buffer.slice(0, idx);
    buffer = buffer.slice(idx + 1);
    if (line.endsWith("\r")) line = line.slice(0, -1);
    if (!line.trim()) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      continue;
    }
    if (msg.type === "response" && msg.id && pending.has(msg.id)) {
      pending.get(msg.id).resolve(msg);
      pending.delete(msg.id);
    } else if (msg.type === "message_update" && msg.assistantMessageEvent?.type === "text_delta") {
      streamed += msg.assistantMessageEvent.delta;
      process.stdout.write(msg.assistantMessageEvent.delta);
    } else if (msg.type === "agent_settled") {
      settled = true;
    }
  }
});

proc.stderr.on("data", (c) => process.stderr.write(`[stderr] ${c}`));

(async () => {
  const state = await send({ type: "get_state" });
  if (!state.success) throw new Error("get_state failed: " + JSON.stringify(state));
  console.log("[guidance] get_state ok, model:", state.data?.model?.id);

  await send({
    type: "prompt",
    message:
      "你的系统提示词末尾有一节标题为「任务面板（todo 工具）生命周期规则」的规则。" +
      "请原样复述该节的第 1 条（以「1.」开头的那一条），不要解释，不要改写。",
  });
  const deadline = Date.now() + 180000;
  while (!settled && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 200));
  }
  console.log("\n[guidance] settled:", settled, "| streamed length:", streamed.length);

  const hitDelete = /delete|clear/.test(streamed);
  const hitContext = streamed.includes("上一个需求") || streamed.includes("新需求");
  console.log("[guidance] 命中删除动作关键词:", hitDelete, "| 命中需求批次语境:", hitContext);

  proc.kill();
  if (!settled || !hitDelete || !hitContext) {
    console.error("[guidance] FAIL：规则未进入系统提示词或模型未能复述");
    process.exit(1);
  }
  console.log("[guidance] PASS：--append-system-prompt 规则已生效");
  process.exit(0);
})().catch((err) => {
  console.error("[guidance] failed:", err.message);
  proc.kill();
  process.exit(1);
});
