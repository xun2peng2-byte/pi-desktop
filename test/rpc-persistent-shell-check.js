// End-to-end check: bundled bash runtime + persistent shell.
//
// Drives an isolated Pi RPC process exactly like the desktop does (same
// --extension set, same environment injection from getRpcEnvironment), then
// runs bash commands through the RPC `bash` command and asserts that
//   - the bundled runtime is what the shell resolves (PATH injection worked)
//   - consecutive commands reuse one shell process (persistent shell active)
//
// Run: node test/rpc-persistent-shell-check.js
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { StringDecoder } = require("node:string_decoder");
const { buildRpcArgs } = require("../src/main/rpc-client");
const bashRuntime = require("../src/main/bash-runtime");

const ROOT = path.join(__dirname, "..");
const CLI = path.join(ROOT, "vendor", "pi", "dist", "cli.js");
const RPC_TIMEOUT_MS = 60_000;

const runtime = bashRuntime.resolveBashRuntime({ appRoot: ROOT });
if (!runtime.available) {
  process.stdout.write(`[persistent-shell] SKIP: ${runtime.reason}\n`);
  process.exit(0);
}

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-persistent-shell-"));
const proc = spawn(process.execPath, buildRpcArgs(CLI), {
  cwd: ROOT,
  env: {
    ...process.env,
    ...bashRuntime.environment({ appRoot: ROOT }),
    PI_CODING_AGENT_DIR: path.join(tempDir, "agent"),
    PI_SKIP_VERSION_CHECK: "1",
  },
  stdio: ["pipe", "pipe", "pipe"],
  windowsHide: true,
});

const decoder = new StringDecoder("utf8");
let buffer = "";
let stderr = "";
let nextId = 1;
const pending = new Map();

proc.stdout.on("data", (chunk) => {
  buffer += decoder.write(chunk);
  let newline;
  while ((newline = buffer.indexOf("\n")) !== -1) {
    let line = buffer.slice(0, newline);
    buffer = buffer.slice(newline + 1);
    if (line.endsWith("\r")) line = line.slice(0, -1);
    if (!line.trim()) continue;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      continue;
    }
    const waiter = message.type === "response" && message.id ? pending.get(message.id) : null;
    if (!waiter) continue;
    pending.delete(message.id);
    clearTimeout(waiter.timer);
    waiter.resolve(message);
  }
});
proc.stderr.on("data", (chunk) => { stderr += chunk.toString(); });

function send(command) {
  const id = `persistent-shell-${nextId++}`;
  proc.stdin.write(`${JSON.stringify({ ...command, id })}\n`);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`等待 ${command.type} 超时\n${stderr}`));
    }, RPC_TIMEOUT_MS);
    pending.set(id, { resolve, timer });
  });
}

async function bash(command) {
  const response = await send({ type: "bash", command, excludeFromContext: true });
  assert.equal(response.success, true, response.error);
  assert.equal(response.data.exitCode, 0, response.data.output);
  return response.data.output.trim();
}

(async () => {
  const version = await bash("echo $BASH_VERSION");
  assert.match(version, /^5\./, `bash 版本异常：${version}`);
  process.stdout.write(`[persistent-shell] bash: ${version} (${runtime.bashPath})\n`);

  const git = await bash("git --version");
  // 内置 PortableGit 2.55 系列；系统 Git 通常落后于此
  assert.match(git, /^git version 2\.55\./, `shell 里的 git 不是内置版本：${git}`);
  process.stdout.write(`[persistent-shell] git: ${git}\n`);

  const first = await bash("echo $$");
  const second = await bash("echo $$");
  assert.equal(first, second, `两次命令用了不同的 shell 进程：${first} vs ${second}`);
  process.stdout.write(`[persistent-shell] reused pid: ${first}\n`);

  // 非零退出码被 pi 上报为失败（与 bash 工具上层行为一致），shell 因此退出后必须能重建
  const failure = await send({ type: "bash", command: "exit 7", excludeFromContext: true });
  assert.equal(failure.success, false, `预期非零退出码上报为失败：${JSON.stringify(failure)}`);
  assert.match(String(failure.error || ""), /code 7/);
  process.stdout.write(`[persistent-shell] exit 7 -> ${String(failure.error).split("\n")[0]}\n`);
  const recovered = await bash("echo recovered");
  assert.equal(recovered, "recovered", "shell 退出后未能重建");
  process.stdout.write("[persistent-shell] exit code passthrough + recovery ok\n");

  process.stdout.write("[persistent-shell] PASS\n");
})().catch((error) => {
  process.stderr.write(`[persistent-shell] FAIL: ${error.message}\n`);
  process.exitCode = 1;
}).finally(() => {
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    fs.rmSync(tempDir, { recursive: true, force: true });
  };
  try { proc.stdin.end(); } catch { /* already closed */ }
  if (proc.exitCode !== null) {
    cleanup();
    return;
  }
  proc.once("exit", cleanup);
  setTimeout(() => {
    try { proc.kill(); } catch { /* already gone */ }
    cleanup();
  }, 3000);
});
