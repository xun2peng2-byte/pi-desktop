"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const { pathToFileURL } = require("node:url");
const { SessionHistoryStore } = require("../src/main/session-history");

async function measure() {
  const root = fs.mkdtempSync(path.join(process.env.PI_TEST_ROOT || os.tmpdir(), "pi-perf-"));
  try {
    const started = performance.now();
    const child = spawn(process.execPath, [path.resolve("vendor/pi/dist/cli.js"), "--mode", "rpc", "--no-extensions", "--no-approve"], {
      cwd: root, env: { ...process.env, HOME: root, USERPROFILE: root, PI_CODING_AGENT_DIR: path.join(root, "agent"), PI_CODING_AGENT_SESSION_DIR: path.join(root, "sessions") },
      stdio: ["pipe", "pipe", "pipe"], windowsHide: true,
    });
    const timer = setTimeout(() => child.kill(), 15000);
    let stderr = "";
    let handshakeMs;
    let channelRssBytes = null;
    try {
      await new Promise((resolve, reject) => {
        let buffer = "";
        child.on("error", reject); child.on("exit", () => reject(new Error(`RPC 退出：${stderr}`)));
        child.stderr.on("data", (chunk) => { stderr += chunk; });
        child.stdout.on("data", (chunk) => {
          buffer += chunk;
          let newline;
          while ((newline = buffer.indexOf("\n")) >= 0) {
            const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1);
            if (!line.trim()) continue;
            const record = JSON.parse(line);
            if (record.id === "perf" && record.type === "response") {
              if (!record.success) reject(new Error(record.error));
              else { handshakeMs = performance.now() - started; resolve(); }
            }
          }
        });
        child.stdin.write('{"id":"perf","type":"get_state"}\n');
      });
      const memory = process.platform === "win32"
        ? spawnSync("powershell.exe", ["-NoProfile", "-Command", `(Get-Process -Id ${child.pid}).WorkingSet64`], { encoding: "utf8", windowsHide: true, timeout: 5000 })
        : spawnSync("ps", ["-o", "rss=", "-p", String(child.pid)], { encoding: "utf8", timeout: 5000 });
      if (!memory.error && memory.status === 0 && Number(memory.stdout.trim()) > 0) channelRssBytes = Number(memory.stdout.trim()) * (process.platform === "win32" ? 1 : 1024);
    } finally { clearTimeout(timer); child.stdin.end(); child.kill(); }
    const file = path.join(root, "long.jsonl");
    const entries = Array.from({ length: 2000 }, (_, index) => ({ type: "message", id: String(index), parentId: index ? String(index - 1) : null,
      timestamp: new Date().toISOString(), message: { role: index % 2 ? "assistant" : "user", content: "x".repeat(200), timestamp: Date.now() } }));
    fs.writeFileSync(file, entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
    const store = new SessionHistoryStore();
    const coldAt = performance.now(); await store.readInitialPage(file); const historyColdMs = performance.now() - coldAt;
    const warmAt = performance.now(); await store.readInitialPage(file); const historyWarmMs = performance.now() - warmAt;
    const catalogAt = performance.now();
    const { ModelRuntime } = await import(pathToFileURL(path.resolve("vendor/pi/dist/index.js")));
    const runtime = await ModelRuntime.create({ authPath: path.join(root, "auth.json"), modelsPath: null, refreshOnCreate: false });
    const modelCatalogMs = performance.now() - catalogAt;
    const result = { node: process.versions.node, platform: process.platform, handshakeMs, historyColdMs, historyWarmMs, modelCatalogMs,
      channelRssBytes, hostRssBytes: process.memoryUsage().rss, messages: 2000, catalogModels: runtime.getAllModels().length };
    if (process.env.PI_TEST_ARTIFACT_DIR) fs.writeFileSync(path.join(process.env.PI_TEST_ARTIFACT_DIR, "pi-performance.json"), JSON.stringify(result, null, 2));
    console.log(JSON.stringify(result, null, 2));
    return result;
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}
if (require.main === module) measure().catch((error) => { console.error(error); process.exitCode = 1; });
module.exports = { measure };
