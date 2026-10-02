"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const test = require("node:test");

const ROOT = path.join(__dirname, "..");
// 与 pi-path 一致：PI_CLI_PATH 指定时冒烟候选内核，否则测内置副本。
const CLI = process.env.PI_CLI_PATH || path.join(ROOT, "vendor", "pi", "dist", "cli.js");
const SMOKE_TIMEOUT_MS = 15_000;

test("bundled Pi accepts a real RPC get_state command", async (t) => {
  const testRoot = process.env.PI_TEST_ROOT || os.tmpdir();
  const agentDir = fs.mkdtempSync(path.join(testRoot, "pi-rpc-smoke-"));

  const child = spawn(process.execPath, [CLI, "--mode", "rpc", "--no-extensions", "--no-approve"], {
    cwd: ROOT,
    env: { ...process.env, PI_CODING_AGENT_DIR: agentDir },
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  const startedAt = Date.now();
  t.after(async () => {
    if (child.exitCode === null) {
      await new Promise((resolve) => {
        child.once("exit", resolve);
        child.kill();
      });
    }
    fs.rmSync(agentDir, { recursive: true, force: true });
  });

  const response = await new Promise((resolve, reject) => {
    let buffer = "";
    let stderr = "";
    const timer = setTimeout(() => reject(new Error(`Pi RPC smoke timeout: ${stderr}`)), SMOKE_TIMEOUT_MS);
    const finish = (error, value) => {
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(value);
    };
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", (error) => finish(error));
    child.on("exit", (code) => {
      if (code !== null && code !== 0) finish(new Error(`Pi RPC exited with ${code}: ${stderr}`));
    });
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      buffer += chunk;
      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        const line = buffer.slice(0, newline).replace(/\r$/, "");
        buffer = buffer.slice(newline + 1);
        if (line) {
          const value = JSON.parse(line);
          if (value.type === "response" && value.id === "rpc-smoke") finish(null, value);
        }
        newline = buffer.indexOf("\n");
      }
    });
    child.stdin.end('{"id":"rpc-smoke","type":"get_state"}\n');
  });

  assert.equal(response.type, "response");
  assert.equal(response.success, true);
  assert.equal(response.command, "get_state");
  // 只报「灾难性变慢」：整个套件并行跑几十个文件（还有嵌套 Electron），冷编译缓存下
  // 1.1s 的握手会被拉到 3s 以上，卡在 3s 上去掉的是测试稳定性而不是回归信号。
  assert.ok(Date.now() - startedAt < 10_000, "Pi RPC cold handshake exceeded 10 seconds");
});

