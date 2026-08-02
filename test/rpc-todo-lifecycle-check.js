// 行为级验证（手动运行，依赖真实模型）：任务生命周期规则是否让 agent
// 用一次 todo batch 原子完成一组变更，并在新需求里把清理和创建合并。
//
// 流程：
//   需求 1：让 agent 用一次 batch 建立并完成两个心算任务；
//   需求 2：再提一个新需求，确认一次 batch 的 operations 内先 clear、再 create。
//
// 运行：node test/rpc-todo-lifecycle-check.js   （需要可用的 provider 配置）
"use strict";

const { spawn } = require("child_process");
const path = require("path");
const { StringDecoder } = require("string_decoder");
const { buildRpcArgs } = require("../src/main/rpc-client");

const cli = path.join(__dirname, "..", "vendor", "pi", "dist", "cli.js");
const args = buildRpcArgs(cli);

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
/** @type {{phase:number, action:string, operations:any[]}[]} */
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
    } else if (msg.type === "tool_execution_start" && msg.toolName === "todo_batch") {
      const a = msg.args || {};
      todoActions.push({ phase, action: a.action, operations: Array.isArray(a.operations) ? a.operations : [] });
      const detail = a.action === "batch" ? ` ${a.operations?.length || 0} operations` : `${a.id ? " #" + a.id : ""}${a.subject ? " " + a.subject : ""}`;
      console.log(`[lc]   todo(${a.action})${detail}`);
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
  console.log("[lc] --- 需求 1：一次 batch 建立两个任务 ---");
  await send({
    type: "prompt",
    message:
      "需求：心算两道题并把答案告诉我：(a) 1+1，(b) 2+3。" +
      "请只调用一次 todo_batch，并使用 action=batch 在同一次调用里 clear 旧任务、创建两个任务且直接标记 completed，然后回答。",
  });
  await waitSettled();

  const phase1 = todoActions.filter((t) => t.phase === 1);
  const phase1Batch = phase1.find((t) => t.action === "batch" && t.operations.filter((op) => op.action === "create").length >= 2);
  console.log(`[lc] 需求 1 todo 调用数 ${phase1.length}`);
  if (!phase1Batch) throw new Error("需求 1 未用一次 batch 创建两个任务");

  phase = 2;
  settled = false;
  console.log("[lc] --- 需求 2：新需求，观察清理和创建是否同批提交 ---");
  await send({
    type: "prompt",
    message: "新需求：心算 5+5 并把答案告诉我。请只调用一次 todo_batch action=batch，在同一 operations 中先 clear 旧任务，再创建并完成这个新任务。",
  });
  await waitSettled();

  const phase2 = todoActions.filter((t) => t.phase === 2);
  const lifecycleBatch = phase2.find((call) => {
    if (call.action !== "batch") return false;
    const clearIndex = call.operations.findIndex((op) => op.action === "clear");
    const createIndex = call.operations.findIndex((op) => op.action === "create");
    return clearIndex >= 0 && createIndex > clearIndex;
  });
  console.log("[lc] 需求 2 阶段 todo 调用序列:", phase2.map((t) => `${t.action}(${t.operations.length})`).join(" → ") || "(无)");

  proc.kill();
  if (!lifecycleBatch || phase2.length !== 1) {
    console.error("[lc] FAIL：新需求没有用单次 batch 合并 clear 与 create");
    process.exit(1);
  }
  console.log("[lc] PASS：新需求通过一次原子 batch 先清理旧任务并创建新任务");
  process.exit(0);
})().catch((err) => {
  console.error("[lc] failed:", err.message);
  proc.kill();
  process.exit(1);
});
