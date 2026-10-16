"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { PiRpcClient } = require("../src/main/rpc-client");
const { SessionHistoryStore } = require("../src/main/session-history");

test("运行中在落盘后同步历史位置，重挂保留用户消息和工具记录", { timeout: 60000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(process.env.PI_TEST_ROOT || os.tmpdir(), "pi-running-history-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { loadExtensions } = await import("../vendor/pi/dist/core/extensions/loader.js");
  const { SessionManager } = await import("../vendor/pi/dist/core/session-manager.js");
  const loaded = await loadExtensions([path.resolve("src/main/extensions/desktop-integration.ts")], root);
  assert.deepEqual(loaded.errors, []);
  loaded.runtime.getActiveTools = () => [];
  const sessionManager = SessionManager.create(root, path.join(root, "sessions"));
  let integration;
  const ctx = { cwd: root, model: { api: "openai-completions" }, sessionManager,
    ui: { setStatus: (key, text) => { if (key === "pi-desktop:integration") integration = JSON.parse(text); } } };
  const emit = async (type, message) => {
    for (const handler of loaded.extensions[0].handlers.get(type) || []) await handler({ type, message }, ctx);
  };
  const append = async (message) => {
    await emit("message_end", message);
    return sessionManager.appendMessage(message);
  };
  const store = new SessionHistoryStore();
  const read = () => store.readInitialPage(sessionManager.getSessionFile(), { leafId: integration.leafId });
  sessionManager.appendModelChange("fixture", "fixture-model");
  await emit("session_start");
  const userId = await append({ role: "user", content: "发送后立即切换页面", timestamp: Date.now() });
  await emit("context"); // 真实 Pi 在用户消息 append 后、等待模型之前准备 context。
  assert.equal(integration.leafId, userId);
  assert.equal((await read()).messages.at(-1).content, "发送后立即切换页面");

  const assistantId = await append({ role: "assistant", content: [{ type: "toolCall", id: "call", name: "read", arguments: {} }], stopReason: "toolUse", timestamp: Date.now() });
  await emit("tool_execution_start");
  assert.equal(integration.leafId, assistantId);
  assert.equal((await read()).messages.at(-1).role, "assistant");
  const resultId = await append({ role: "toolResult", toolCallId: "call", toolName: "read", content: [{ type: "text", text: "done" }], timestamp: Date.now() });
  await emit("turn_end");
  assert.equal(integration.leafId, resultId);
  assert.equal((await read()).messages.at(-1).role, "toolResult");
});

test("结束后同步已落盘的叶子，首次重挂保留最终回答和虚拟模型路由", async (t) => {
  const root = fs.mkdtempSync(path.join(process.env.PI_TEST_ROOT || os.tmpdir(), "pi-final-answer-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { loadExtensions } = await import("../vendor/pi/dist/core/extensions/loader.js");
  const { SessionManager } = await import("../vendor/pi/dist/core/session-manager.js");
  const loaded = await loadExtensions([path.resolve("src/main/extensions/desktop-integration.ts")], root);
  assert.deepEqual(loaded.errors, []);
  loaded.runtime.getActiveTools = () => [];
  const sessionManager = SessionManager.create(root, path.join(root, "sessions"));
  const reports = [];
  const ctx = { cwd: root, model: { api: "pi-virtual" }, sessionManager,
    ui: { setStatus: (key, text) => { if (key === "pi-desktop:integration") reports.push(JSON.parse(text)); } } };
  const emit = async (type, message) => {
    for (const handler of loaded.extensions[0].handlers.get(type) || []) await handler({ type, message }, ctx);
  };
  sessionManager.appendMessage({ role: "user", content: "检查修改", timestamp: Date.now() });
  sessionManager.appendMessage({ role: "assistant", content: [{ type: "thinking", thinking: "检查文件中" }], stopReason: "stop", timestamp: Date.now() });
  const answer = { role: "assistant", content: [{ type: "text", text: "已修复并验证。" }], stopReason: "stop",
    provider: "fixture", model: "final-model", thinkingLevel: "high", timestamp: Date.now() };
  // Pi 1.0 先调 message_end 扩展，再 appendMessage；结束时必须重新取叶子。
  await emit("message_end", answer);
  const finalId = sessionManager.appendMessage(answer);
  await emit("agent_settled");
  const report = reports.at(-1);
  assert.equal(report.leafId, finalId);
  assert.deepEqual(report.routedModel, { provider: "fixture", id: "final-model", thinkingLevel: "high" });
  const page = await new SessionHistoryStore().readInitialPage(sessionManager.getSessionFile(), { leafId: report.leafId });
  assert.deepEqual(page.messages.at(-1).content, answer.content);

  // 显式切到旧分支仍遵循真实叶子，不能用「总取文件最后一条」掩盖同步问题。
  sessionManager.branch(page.messages[0].__historyEntryId);
  await emit("session_tree");
  const branch = await new SessionHistoryStore().readInitialPage(sessionManager.getSessionFile(), { leafId: reports.at(-1).leafId });
  assert.equal(branch.messages.length, 1);
  assert.equal(branch.messages[0].role, "user");
});

test("真实 RPC 扩展命令返回 handled 和有界分支元数据，不调用模型", async (t) => {
  const root = fs.mkdtempSync(path.join(process.env.PI_TEST_ROOT || os.tmpdir(), "pi-branch-rpc-"));
  const client = new PiRpcClient({ runtime: null });
  const events = [];
  client.on("event", (event) => events.push(event));
  t.after(async () => {
    const proc = client.proc;
    client.stop();
    if (proc && proc.exitCode == null) await new Promise((resolve) => proc.once("close", resolve));
    fs.rmSync(root, { recursive: true, force: true });
  });
  client.start({ cwd: root, cliPath: path.resolve("vendor/pi/dist/cli.js"), nodePath: process.execPath,
    env: { PI_CODING_AGENT_DIR: path.join(root, "agent"), PI_CODING_AGENT_SESSION_DIR: path.join(root, "sessions"), PI_OFFLINE: "1" } });
  const state = await client.sendCommand({ type: "get_state" }, { timeoutMs: 15000 });
  assert.equal(state.success, true);
  const result = await client.sendCommand({ type: "prompt", message: "/desktop-branches test 0" }, { timeoutMs: 15000 });
  assert.equal(result.success, true, result.error);
  assert.equal(result.data.disposition, "handled");
  const status = events.find((event) => event.statusKey === "pi-desktop:branch-page");
  assert.ok(status);
  const page = JSON.parse(status.statusText);
  assert.equal(page.token, "test");
  assert.ok(page.entries.length <= 40);
  assert.equal(events.some((event) => event.type === "agent_start"), false);
});
