// 端到端基准：持久 shell vs 每条命令一个 shell。
//
// 走完整 Pi RPC 链路（和桌面端一致），因此数字包含 IPC 与输出处理开销，
// 比裸 spawn 对比更接近用户实际感受。
//
// Run: node test/rpc-shell-benchmark.js [轮数]
"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { StringDecoder } = require("node:string_decoder");
const { buildRpcArgs } = require("../src/main/rpc-client");
const bashRuntime = require("../src/main/bash-runtime");

const ROOT = path.join(__dirname, "..");
const CLI = path.join(ROOT, "vendor", "pi", "dist", "cli.js");
const ROUNDS = Number.parseInt(process.argv[2] || "30", 10);
const COMMANDS = ["true", "echo hi", "ls", "git status --porcelain"];

function startSession(extraEnv) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-shell-bench-"));
  const proc = spawn(process.execPath, buildRpcArgs(CLI), {
    cwd: ROOT,
    env: {
      ...process.env,
      ...bashRuntime.environment({ appRoot: ROOT }),
      ...extraEnv,
      PI_CODING_AGENT_DIR: path.join(tempDir, "agent"),
      PI_SKIP_VERSION_CHECK: "1",
    },
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  const decoder = new StringDecoder("utf8");
  const pending = new Map();
  let buffer = "";
  let nextId = 1;
  proc.stdout.on("data", (chunk) => {
    buffer += decoder.write(chunk);
    let newline;
    while ((newline = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, newline).replace(/\r$/, "");
      buffer = buffer.slice(newline + 1);
      if (!line.trim()) continue;
      let message;
      try { message = JSON.parse(line); } catch { continue; }
      const waiter = message.type === "response" && message.id ? pending.get(message.id) : null;
      if (!waiter) continue;
      pending.delete(message.id);
      waiter(message);
    }
  });
  proc.stderr.resume();
  return {
    async run(command) {
      const id = `bench-${nextId++}`;
      proc.stdin.write(`${JSON.stringify({ type: "bash", command, excludeFromContext: true, id })}\n`);
      await new Promise((resolve) => pending.set(id, resolve));
    },
    stop() {
      try { proc.stdin.end(); } catch { /* already closed */ }
      try { proc.kill(); } catch { /* already gone */ }
      fs.rmSync(tempDir, { recursive: true, force: true });
    },
  };
}

async function measure(extraEnv) {
  const session = startSession(extraEnv);
  try {
    await session.run("echo warmup"); // 让 extension 完成注册与自检
    const results = [];
    for (const command of COMMANDS) {
      const started = process.hrtime.bigint();
      for (let index = 0; index < ROUNDS; index += 1) await session.run(command);
      results.push([command, Number(process.hrtime.bigint() - started) / 1e6 / ROUNDS]);
    }
    return results;
  } finally {
    session.stop();
  }
}

(async () => {
  if (!bashRuntime.resolveBashRuntime({ appRoot: ROOT }).available) {
    process.stdout.write("SKIP: 没有内置 bash 运行时\n");
    return;
  }
  process.stdout.write(`每档 ${ROUNDS} 条命令，单位 ms/条\n`);
  process.stdout.write("-".repeat(64) + "\n");
  const persistent = await measure({});
  const legacy = await measure({ PI_DESKTOP_DISABLE_PERSISTENT_SHELL: "1" });
  process.stdout.write("命令".padEnd(26) + "独立 shell".padStart(10) + "持久".padStart(10) + "提速".padStart(10) + "\n");
  for (let index = 0; index < COMMANDS.length; index += 1) {
    const [command, legacyMs] = legacy[index];
    const persistentMs = persistent[index][1];
    process.stdout.write(
      command.padEnd(26) +
      legacyMs.toFixed(1).padStart(10) +
      persistentMs.toFixed(1).padStart(10) +
      `${(legacyMs / persistentMs).toFixed(2)}x`.padStart(10) + "\n"
    );
  }
})();
