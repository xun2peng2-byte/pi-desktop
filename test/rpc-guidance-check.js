// 产品规则与批量任务扩展启动验证：确认 rpc-client 的完整参数可以启动真实
// pi RPC 进程，并且 --append-system-prompt / todo_batch 扩展 / legacy todo 排除参数齐全。
//
// 步骤：
//   1. 以与 src/main/rpc-client.js 完全相同的参数 spawn vendor/pi 的 RPC 进程；
//   2. get_state 确认全量用户扩展环境下无工具冲突且进程正常；
//   3. 静态核对产品规则、批量扩展和排除参数均来自同一个 buildRpcArgs。
//
// 运行：node test/rpc-guidance-check.js   （需要可用的 provider 配置）
"use strict";

const { spawn } = require("child_process");
const path = require("path");
const { StringDecoder } = require("string_decoder");
const { AGENT_GUIDANCE } = require("../src/main/agent-guidance");
const { DESKTOP_EXTENSION_PATHS, buildRpcArgs } = require("../src/main/rpc-client");

const cli = path.join(__dirname, "..", "vendor", "pi", "dist", "cli.js");
console.log("[guidance] cli:", cli);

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
    }
  }
});

proc.stderr.on("data", (c) => process.stderr.write(`[stderr] ${c}`));

(async () => {
  const state = await send({ type: "get_state" });
  if (!state.success) throw new Error("get_state failed: " + JSON.stringify(state));
  console.log("[guidance] get_state ok, model:", state.data?.model?.id);

  const extensionPairs = DESKTOP_EXTENSION_PATHS.every((extensionPath) => {
    const index = args.indexOf(extensionPath);
    return index > 0 && args[index - 1] === "--extension";
  });
  const guidancePairs = AGENT_GUIDANCE.every((text) => {
    const index = args.indexOf(text);
    return index > 0 && args[index - 1] === "--append-system-prompt";
  });
  const excludeIndex = args.indexOf("--exclude-tools");
  const excludesLegacyTodo = excludeIndex > 0 && args[excludeIndex + 1] === "todo";

  proc.kill();
  if (!extensionPairs || !guidancePairs || !excludesLegacyTodo) {
    console.error("[guidance] FAIL：RPC 参数缺少批量扩展、产品规则或旧工具排除项");
    process.exit(1);
  }
  console.log("[guidance] PASS：真实 RPC 启动成功，批量扩展与产品规则参数完整");
  process.exit(0);
})().catch((err) => {
  console.error("[guidance] failed:", err.message);
  proc.kill();
  process.exit(1);
});
