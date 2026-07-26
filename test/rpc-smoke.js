// Smoke test for the RPC backend path (no Electron required).
// Spawns `node <pi>/dist/cli.js --mode rpc`, queries state, sends a tiny
// prompt and waits for the agent to settle.
"use strict";

const { spawn } = require("child_process");
const { execSync } = require("child_process");
const path = require("path");
const { StringDecoder } = require("string_decoder");

function resolveCli() {
  const root = execSync("npm root -g", { encoding: "utf8" }).trim();
  return path.join(root, "@earendil-works", "pi-coding-agent", "dist", "cli.js");
}

const cli = resolveCli();
console.log("[smoke] cli:", cli);

const proc = spawn(process.execPath, [cli, "--mode", "rpc"], {
  cwd: path.join(__dirname, ".."),
  env: { ...process.env, PI_SKIP_VERSION_CHECK: "1" },
  stdio: ["pipe", "pipe", "pipe"],
});

const decoder = new StringDecoder("utf8");
let buffer = "";
let nextId = 1;
const pending = new Map();

function send(cmd) {
  const id = `smoke-${nextId++}`;
  proc.stdin.write(JSON.stringify({ ...cmd, id }) + "\n");
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    setTimeout(() => reject(new Error(`timeout: ${cmd.type}`)), 90000);
  });
}

let streamed = "";
let settled = false;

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
  console.log("[smoke] get_state success:", state.success, "model:", state.data?.model?.id);

  await send({ type: "prompt", message: "Reply with exactly one word: ok" });
  const deadline = Date.now() + 120000;
  while (!settled && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 200));
  }
  console.log("\n[smoke] settled:", settled, "| streamed length:", streamed.length);
  proc.kill();
  process.exit(settled ? 0 : 1);
})().catch((err) => {
  console.error("[smoke] failed:", err.message);
  proc.kill();
  process.exit(1);
});
