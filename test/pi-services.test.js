"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const test = require("node:test");
const { PiServices, validateMcp, readJson, writeJson } = require("../src/main/pi-services");
const { generateImage } = require("../src/main/image-generation");
const { spawnSync } = require("node:child_process");

test("原生 MCP 配置不执行插值、拒绝 SSE 与不明确的传输", () => {
  const config = { mcpServers: { demo: { command: "node", args: ["demo.js"], env: { KEY: "${SECRET}" }, exposure: "deferred" } } };
  assert.equal(validateMcp(config), config);
  for (const server of [{ type: "sse", url: "https://example.com" }, { command: "node", url: "https://example.com" }, { command: "node", args: "bad" }, { url: "file:///private" }, { command: "node", exposure: "anything" }]) {
    assert.throws(() => validateMcp({ mcpServers: { demo: server } }));
  }
});

test("MCP 预览不写入，保存备份，切换原生不删除旧包且可恢复", async (t) => {
  const root = fs.mkdtempSync(path.join(process.env.PI_TEST_ROOT || os.tmpdir(), "pi-services-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const services = new PiServices({ getAgentDir: () => root, getCwd: () => null, loadSdk: async () => ({}) });
  writeJson(path.join(root, "settings.json"), { packages: ["npm:pi-mcp-adapter", "npm:other"], theme: "dark" });
  writeJson(path.join(root, "mcp.json"), { mcpServers: { old: { command: "node" } }, autoEnableCodemode: false });
  const text = JSON.stringify({ mcpServers: { next: { url: "https://example.com/mcp" } } });
  await services.mcpSave({ scope: "global", text });
  assert.ok(readJson(path.join(root, "mcp.json")).mcpServers.old);
  await services.mcpSave({ scope: "global", text, apply: true });
  assert.equal(readJson(path.join(root, "mcp.json")).autoEnableCodemode, false);
  assert.ok(fs.readdirSync(root).some((name) => name.startsWith("mcp.json.backup-")));
  await services.configureBuiltin({ implementation: "native" });
  assert.deepEqual(readJson(path.join(root, "settings.json")).packages[0].extensions, []);
  await services.configureBuiltin({ implementation: "adapter" });
  assert.equal(readJson(path.join(root, "settings.json")).packages[0], "npm:pi-mcp-adapter");
  assert.equal(readJson(path.join(root, "settings.json")).theme, "dark");
  await assert.rejects(services.mcpRead("project"), /信任/);
  await assert.rejects(services.configureBuiltin({ toolExposure: { database: "anything" } }), /策略/);
});

test("原生生图报告 error 不落盘；成功校验格式并保留费用", async (t) => {
  const cwd = fs.mkdtempSync(path.join(process.env.PI_TEST_ROOT || os.tmpdir(), "pi-native-image-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const runtime = { getModelOfType: () => ({ provider: "openrouter", id: "image" }), generateImages: async () => ({ stopReason: "error", errorMessage: "denied" }) };
  const options = { cwd, path: "assets/image.png", imageModel: { provider: "openrouter", model: "image" }, loadModelRuntime: async () => runtime };
  await assert.rejects(generateImage("test", options), /denied/);
  assert.equal(fs.existsSync(path.join(cwd, "assets/image.png")), false);
  const data = Buffer.from("89504e470d0a1a0a", "hex").toString("base64");
  runtime.generateImages = async () => ({ stopReason: "stop", output: [{ type: "image", mimeType: "image/png", data }], usage: { cost: { total: 0.02 } } });
  const result = await generateImage("test", options);
  assert.equal(result.usage.cost.total, 0.02);
  assert.ok(fs.existsSync(result.path));
});

test("环境内信任助手使用公开 SDK，保存与清除决定", (t) => {
  const root = fs.mkdtempSync(path.join(process.env.PI_TEST_ROOT || os.tmpdir(), "pi-trust-helper-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cwd = path.join(root, "project"); fs.mkdirSync(path.join(cwd, ".pi"), { recursive: true });
  writeJson(path.join(cwd, ".pi", "mcp.json"), { mcpServers: {} });
  const helper = path.resolve("tools/pi-project-trust.mjs");
  const sdk = path.resolve("vendor/pi/dist/index.js");
  for (const [decision, trusted] of [[true, true], [null, false]]) {
    const result = spawnSync(process.execPath, [helper, sdk, path.join(root, "agent"), cwd, "set", JSON.stringify(decision)], { encoding: "utf8", windowsHide: true });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).trusted, trusted);
    assert.equal(JSON.parse(result.stdout).required, true);
  }
});

test("原生 MCP 嵌套调用同样要求确认，不信任只读提示", async () => {
  const { loadExtensions } = await import("../vendor/pi/dist/core/extensions/loader.js");
  const loaded = await loadExtensions([path.resolve("src/main/extensions/desktop-integration.ts")], process.cwd());
  assert.deepEqual(loaded.errors, []);
  const [guard] = loaded.extensions[0].handlers.get("tool_call");
  const event = { toolName: "mcp__demo__read", parentToolCallId: "code", input: {} };
  const ctx = { hasUI: true, ui: { confirm: async () => false } };
  assert.equal((await guard(event, ctx)).block, true);
  ctx.ui.confirm = async () => true;
  assert.equal(await guard(event, ctx), undefined);
});
