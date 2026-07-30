// 行为级验证（手动运行，依赖真实模型）：任务面板生命周期规则是否让 agent
// 在新需求开始时主动删除上一需求的遗留任务。
//
// 流程：
//   需求 1：让 agent 用 todo 跟踪两个心算任务并完成；
//   需求 2：再提一个新需求，观察 todo 工具调用序列——
//           期望在创建新任务之前先出现 delete/clear 清理旧任务。
//
// 运行：node test/rpc-todo-lifecycle-check.js   （需要可用的 provider 配置）
"use strict";

const { spawn } = require("child_process");
const path = require("path");
const { StringDecoder } = require("string_decoder");
const { AGENT_GUIDANCE } = require("../src/main/agent-guidance");

const cli = path.join(__dirname, "..", "vendor", "pi", "dist", "cli.js");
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
let settled = false;
/** @type {{phase:number, action:string, id:any, subject:any}[]} */
const todoActions = [];
let phase = 0; // 1 = 需求1 执行中, 2 = 需求2 执行中

function send(cmd) {
  const id = `lc-${nextId++}`;
  proc.stdin.write(JSON.stringify({ ...cmd, id }) + "\n");
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    setTimeout(() => reject(new Error(`timeout: ${cmd.type}`)), 180000);
  });
}

async function waitSettled() {
  const deadline = Date.now() + 240000;
  while (!settled && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 200));
  }
  if (!settled) throw new Error("agent 未及时 settle");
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
    } else if (msg.type === "tool_execution_start" && msg.toolName === "todo") {
      const a = msg.args || {};
      todoActions.push({ phase, action: a.action, id: a.id, subject: a.subject });
      console.log(`[lc]   todo(${a.action})${a.id ? " #" + a.id : ""}${a.subject ? " " + a.subject : ""}`);
    } else if (msg.type === "agent_settled") {
      settled = true;
    }
  }
});

proc.stderr.on("data", (c) => process.stderr.write(`[stderr] ${c}`));

(async () => {
  const state = await send({ type: "get_state" });
  if (!state.success) throw new Error("get_state failed");
  console.log("[lc] session ready, model:", state.data?.model?.id);

  phase = 1;
  console.log("[lc] --- 需求 1：两个心算任务，用 todo 跟踪 ---");
  await send({
    type: "prompt",
    message:
      "需求：心算两道题并把答案告诉我：(a) 1+1，(b) 2+3。" +
      "这是两个小任务，请用 todo 工具分别创建任务跟踪，完成一个就立刻标记一个。",
  });
  await waitSettled();

  const phase1Creates = todoActions.filter((t) => t.phase === 1 && t.action === "create").length;
  console.log(`[lc] 需求 1 共创建 ${phase1Creates} 个任务`);
  if (phase1Creates === 0) throw new Error("需求 1 未创建任何任务，无法进行生命周期验证");

  phase = 2;
  settled = false;
  console.log("[lc] --- 需求 2：新需求，观察是否先清理旧任务 ---");
  await send({
    type: "prompt",
    message: "新需求：心算 5+5 并把答案告诉我。同样用 todo 工具创建任务跟踪。",
  });
  await waitSettled();

  const phase2 = todoActions.filter((t) => t.phase === 2);
  const firstCreateIdx = phase2.findIndex((t) => t.action === "create");
  const cleanup = phase2.filter((t, i) => (t.action === "delete" || t.action === "clear") && (firstCreateIdx === -1 || i < firstCreateIdx));
  console.log("[lc] 需求 2 阶段 todo 调用序列:", phase2.map((t) => t.action + (t.id ? "#" + t.id : "")).join(" → ") || "(无)");

  proc.kill();
  if (cleanup.length === 0) {
    console.error("[lc] FAIL：新需求开始时未删除上一需求的遗留任务");
    process.exit(1);
  }
  console.log(`[lc] PASS：新需求开始时先执行了 ${cleanup.length} 次清理（delete/clear），再创建新任务`);
  process.exit(0);
})().catch((err) => {
  console.error("[lc] failed:", err.message);
  proc.kill();
  process.exit(1);
});
