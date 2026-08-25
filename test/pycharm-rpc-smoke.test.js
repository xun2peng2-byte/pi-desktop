"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const test = require("node:test");

const ROOT = path.join(__dirname, "..");
const CLI = path.join(ROOT, "vendor", "pi", "dist", "cli.js");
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
  assert.ok(Date.now() - startedAt < 3000, "Pi RPC cold handshake exceeded 3 seconds");
});

