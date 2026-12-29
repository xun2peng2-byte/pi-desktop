"use strict";

// Keep the high-risk paths under their own coverage gate so unrelated test
// additions cannot hide a regression in the kernel, data, or IPC boundaries.
const { spawnSync } = require("node:child_process");
const path = require("node:path");

const modules = [
  "agent-budget", "agent-coordinator", "antigravity-acp-client", "app-lifecycle", "automation",
  "chat-kernels", "checkpoint-files", "codex-adapter", "codex-requests", "codex-session", "codex-turn",
  "db/console-transactions", "db/schema-objects", "desktop-policy", "desktop-tools", "editor-language",
  "external-mcp", "git-inspect", "ipc-security", "memory-*", "pi-worker-bridge", "pi-worker-manager",
  "project-search", "remote-channels", "remote-control", "remote-crypto", "workspace-checkpoints",
];
const tests = [
  "antigravity-adapter", "app-lifecycle", "checkpoints", "channel-integration", "codex-adapter", "core-protection",
  "desktop-bridge", "ipc-security", "remote-e2e", "remote-multi-session", "session-controls", "workbench", "workbench-models",
];
const result = spawnSync(process.execPath, [
  "--experimental-test-coverage", "--test", "--test-concurrency=5",
  "--test-coverage-lines=75", "--test-coverage-branches=60", "--test-coverage-functions=70",
  ...modules.map(name => "--test-coverage-include=src/main/" + name + ".js"),
  ...tests.map(name => "test/" + name + ".test.js"),
], { cwd: path.join(__dirname, ".."), stdio: "inherit", windowsHide: true });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
