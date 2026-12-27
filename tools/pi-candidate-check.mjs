import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { nodeVersionSupported } = require("./pi-compatibility.js");
const { DESKTOP_EXTENSION_PATHS } = require("../src/main/rpc-client.js");
const [piDir, temp] = process.argv.slice(2);
assert.ok(nodeVersionSupported(process.versions.node), "Pi 需要 Node.js >=22.19.0");

async function checkExtensions() {
  const { loadExtensions } = await import(pathToFileURL(path.join(piDir, "dist/core/extensions/loader.js")));
  const loaded = await loadExtensions(DESKTOP_EXTENSION_PATHS, temp);
  assert.deepEqual(loaded.errors, [], "桌面扩展加载失败");
  assert.equal(loaded.extensions.length, DESKTOP_EXTENSION_PATHS.length);
  const { SessionManager, buildSessionProjection } = await import(pathToFileURL(path.join(piDir, "dist/index.js")));
  const manager = SessionManager.create(temp, path.join(temp, "sessions"));
  manager.appendMessage({ role: "user", content: "candidate persistence check", timestamp: Date.now() });
  assert.ok(fs.existsSync(manager.getSessionFile()), "首次用户消息必须立即落盘");
  const entry = manager.getBranch().find((item) => item.type === "message");
  manager.appendContextEdit(entry.id, null);
  assert.equal(buildSessionProjection(manager.getBranch()).messages.some((message) => message.role === "user"), false);
  return loaded.extensions.length;
}

async function checkRpc() {
  const child = spawn(process.execPath, [path.join(piDir, "dist/cli.js"), "--mode", "rpc", "--no-extensions", "--no-approve"], {
    cwd: temp, env: { ...process.env, PI_CODING_AGENT_SESSION_DIR: path.join(temp, "rpc-sessions") }, stdio: ["pipe", "pipe", "pipe"], windowsHide: true,
  });
  let buffer = "", stderr = "";
  const timer = setTimeout(() => child.kill(), 15000);
  try {
    await new Promise((resolve, reject) => {
      child.stderr.on("data", (chunk) => { stderr += chunk; });
      child.on("error", reject);
      child.on("exit", () => reject(new Error(`RPC 自检提前退出：${stderr}`)));
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk) => {
        buffer += chunk;
        let end;
        while ((end = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
          if (!line.trim()) continue;
          const record = JSON.parse(line);
          if (record.id === "candidate" && record.type === "response") {
            if (!record.success) reject(new Error(record.error)); else resolve();
          }
        }
      });
      child.stdin.write(JSON.stringify({ id: "candidate", type: "get_state" }) + "\n");
    });
  } finally { clearTimeout(timer); child.stdin.end(); child.kill(); }
}

// RPC 握手使用独立会话目录，可与扩展、落盘检查并行完成。
const [extensions] = await Promise.all([checkExtensions(), checkRpc()]);
console.log(JSON.stringify({ node: process.versions.node, extensions, rpc: true, persistence: true, contextEdit: true }));
