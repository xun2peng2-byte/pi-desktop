// Integration check for the desktop default tool policy and Windows Git Bash binding.
// Runs an isolated Pi RPC process, preserving no user extensions or settings.
//
// Run: node test/rpc-desktop-tools-check.js
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { StringDecoder } = require("node:string_decoder");
const { buildRpcArgs } = require("../src/main/rpc-client");
const { resolveGitBashPath } = require("../src/main/extensions/desktop-tools-core");

const ROOT = path.join(__dirname, "..");
const CLI = path.join(ROOT, "vendor", "pi", "dist", "cli.js");
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-desktop-tools-"));
const agentDir = path.join(tempDir, "agent");
const probePath = path.join(tempDir, "probe.ts");
fs.mkdirSync(agentDir, { recursive: true });
fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({
  shellPath: "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
}, null, 2));
fs.writeFileSync(probePath, `
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
export default function probe(pi: ExtensionAPI) {
  pi.registerTool({
    name: "desktop_probe_user_tool",
    label: "Probe",
    description: "Integration-test tool",
    parameters: Type.Object({}),
    async execute() { return { content: [{ type: "text" as const, text: "ok" }], details: {} }; },
  });
  pi.on("session_start", (_event, ctx) => {
    const bash = pi.getAllTools().find((tool) => tool.name === "bash");
    ctx.ui.setStatus("desktop-tools-probe", JSON.stringify({
      active: pi.getActiveTools(),
      bashSource: bash?.sourceInfo?.path,
    }));
  });
}
`, "utf8");

const args = buildRpcArgs(CLI);
args.push("--extension", probePath);
const proc = spawn(process.execPath, args, {
  cwd: ROOT,
  env: {
    ...process.env,
    PI_CODING_AGENT_DIR: agentDir,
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
let resolveProbe;
let rejectProbe;
const probeResult = new Promise((resolve, reject) => {
  resolveProbe = resolve;
  rejectProbe = reject;
});
const startupTimer = setTimeout(() => rejectProbe(new Error("timed out waiting for tool probe")), 120000);

function send(command) {
  const id = `desktop-tools-${nextId++}`;
  proc.stdin.write(JSON.stringify({ ...command, id }) + "\n");
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`timed out waiting for ${command.type}`));
    }, 120000);
    pending.set(id, {
      resolve(message) {
        clearTimeout(timer);
        resolve(message);
      },
    });
  });
}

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
    if (message.type === "response" && message.id && pending.has(message.id)) {
      pending.get(message.id).resolve(message);
      pending.delete(message.id);
    }
    if (message.type === "extension_ui_request" &&
        message.method === "setStatus" &&
        message.statusKey === "desktop-tools-probe") {
      clearTimeout(startupTimer);
      resolveProbe(JSON.parse(message.statusText));
    }
  }
});
proc.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
proc.once("error", rejectProbe);
proc.once("exit", (code, signal) => {
  if (code !== 0 && code !== null) {
    rejectProbe(new Error(`pi RPC exited code=${code} signal=${signal}\n${stderr}`));
  }
});

(async () => {
  const probe = await probeResult;
  for (const toolName of [
    "read", "bash", "edit", "write", "grep", "find", "ls", "todo_batch", "desktop_probe_user_tool",
  ]) {
    assert.ok(probe.active.includes(toolName), `missing active tool: ${toolName}`);
  }
  console.log("[desktop-tools] active:", probe.active.join(", "));

  if (process.platform === "win32") {
    const gitBashPath = resolveGitBashPath();
    assert.ok(gitBashPath, "Git for Windows is required for this integration check");
    assert.equal(path.basename(probe.bashSource || ""), "desktop-tools.ts");

    const response = await send({
      type: "bash",
      command: `printf '__PI_DESKTOP_GIT_BASH__%s|%s\\n' "$BASH_VERSION" "$OSTYPE"`,
      excludeFromContext: true,
    });
    assert.equal(response.success, true, response.error);
    assert.equal(response.data.exitCode, 0);
    assert.match(response.data.output, /__PI_DESKTOP_GIT_BASH__[^|]+\|msys/i);
    console.log("[desktop-tools] shell:", gitBashPath);
    console.log("[desktop-tools] bash output:", response.data.output.trim());
  }

  console.log("[desktop-tools] PASS");
})().catch((error) => {
  console.error("[desktop-tools] FAIL:", error.message);
  process.exitCode = 1;
}).finally(() => {
  clearTimeout(startupTimer);
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    fs.rmSync(tempDir, { recursive: true, force: true });
  };
  try { proc.stdin.end(); } catch {}
  if (proc.exitCode !== null) {
    cleanup();
    return;
  }
  proc.once("exit", cleanup);
  setTimeout(() => {
    try { proc.kill(); } catch {}
    cleanup();
  }, 2000);
});
