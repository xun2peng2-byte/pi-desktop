"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const { validateMcp, PiServices, writeJson } = require("../src/main/pi-services");
const { prepareMcpAuthForPi, UPGRADE_BACKUP } = require("../src/main/mcp-auth-compat");
const { applySessionPersistPatch } = require("../tools/pi-session-persist-patch");

function tempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(process.env.PI_TEST_ROOT || os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("MCP 服务名按 Pi 1.0 命名空间判冲突，含另一范围的服务", () => {
  assert.throws(() => validateMcp({ mcpServers: { "my-server": { command: "a" }, my_server: { command: "b" } } }), /仅 - \/ _ 不同/);
  assert.throws(() => validateMcp({ mcpServers: { my_server: { command: "a" } } }, { otherNames: ["my-server"] }), /my-server/);
  // 同名覆盖另一范围是允许的（项目配置覆盖全局）。
  assert.ok(validateMcp({ mcpServers: { "my-server": { command: "a" } } }, { scope: "project", otherNames: ["my-server"] }));
});

test("MCP auth.provider 只允许全局、https 或本机 http；新字段做类型校验", () => {
  const remote = { url: "https://mcp.example.com/mcp", auth: { provider: "radius" }, description: "Radius", oauth: { clientName: "Pi" } };
  assert.ok(validateMcp({ mcpServers: { radius: remote } }));
  assert.throws(() => validateMcp({ mcpServers: { radius: remote } }, { scope: "project" }), /全局/);
  assert.throws(() => validateMcp({ mcpServers: { radius: { ...remote, url: "http://mcp.example.com/mcp" } } }), /https/);
  assert.ok(validateMcp({ mcpServers: { local: { url: "http://127.0.0.1:9000/mcp", auth: { provider: "radius" } } } }));
  assert.throws(() => validateMcp({ mcpServers: { radius: { ...remote, auth: {} } } }), /provider/);
  assert.throws(() => validateMcp({ mcpServers: { s: { command: "a", auth: { provider: "x" } } } }), /HTTP/);
  assert.throws(() => validateMcp({ mcpServers: { s: { command: "a", description: 1 } } }), /description/);
  assert.throws(() => validateMcp({ mcpServers: { s: { url: "https://a.example/mcp", oauth: { clientName: " " } } } }), /clientName/);
  assert.throws(() => validateMcp({ mcpServers: { s: { url: "https://a.example/mcp", oauth: { authServerMetadataUrl: "http://a.example/.well-known" } } } }), /authServerMetadataUrl/);
  assert.throws(() => validateMcp({ mcpServers: {}, autoEnableCodemode: "yes" }), /autoEnableCodemode/);
  // codemode-deferred 仍是合法的旧别名。
  assert.ok(validateMcp({ mcpServers: { s: { command: "a", exposure: "codemode-deferred" } } }));
});

test("保存项目 MCP 时与全局服务做命名空间冲突检查", async (t) => {
  const root = tempDir(t, "pi-mcp-scope-");
  const cwd = path.join(root, "project");
  fs.mkdirSync(cwd);
  writeJson(path.join(root, "mcp.json"), { mcpServers: { "my-server": { command: "a" } } });
  const services = new PiServices({ getAgentDir: () => root, getCwd: () => cwd, loadSdk: async () => ({}) });
  services.trust = async () => ({ cwd, trusted: true });
  await assert.rejects(services.mcpSave({ scope: "project", text: JSON.stringify({ mcpServers: { my_server: { command: "b" } } }) }), /my-server/);
  const preview = await services.mcpSave({ scope: "project", text: JSON.stringify({ mcpServers: { other: { command: "b" } } }) });
  assert.deepEqual(preview.servers, ["other"]);
});

test("新内核首次运行前备份旧格式 mcp-auth.json，只备份一次", (t) => {
  const dir = tempDir(t, "pi-mcp-auth-up-");
  const file = path.join(dir, "mcp-auth.json");
  fs.writeFileSync(file, JSON.stringify({ "https://a.example/mcp": { tokens: { access_token: "a" } } }));
  assert.equal(prepareMcpAuthForPi(dir, "1.0.0").action, "backup");
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, UPGRADE_BACKUP), "utf8")), JSON.parse(fs.readFileSync(file, "utf8")));
  assert.equal(prepareMcpAuthForPi(dir, "1.0.0").action, "none");
  assert.equal(prepareMcpAuthForPi(path.join(dir, "missing"), "1.0.0").action, "none");
});

test("退回旧内核时把 命名空间|URL 搬回 URL 键，同 URL 的其余账号保留", (t) => {
  const dir = tempDir(t, "pi-mcp-auth-down-");
  const file = path.join(dir, "mcp-auth.json");
  fs.writeFileSync(file, JSON.stringify({
    "mcp__work|https://a.example/mcp": { tokens: { access_token: "work" } },
    "mcp__home|https://a.example/mcp": { tokens: { access_token: "home" } },
    "mcp__b|https://b.example/mcp": { tokens: { access_token: "b" } },
  }));
  const result = prepareMcpAuthForPi(dir, "0.99.1");
  assert.equal(result.action, "downgrade");
  assert.equal(result.moved, 2);
  const states = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(states["https://a.example/mcp"].tokens.access_token, "work");
  assert.equal(states["mcp__home|https://a.example/mcp"].tokens.access_token, "home");
  assert.equal(states["https://b.example/mcp"].tokens.access_token, "b");
  assert.ok(fs.readdirSync(dir).some((name) => name.startsWith("mcp-auth.json.pre-downgrade-")));
  assert.equal(prepareMcpAuthForPi(dir, "0.99.1").action, "none");
  fs.writeFileSync(file, "{broken");
  assert.equal(prepareMcpAuthForPi(dir, "0.99.1").action, "failed");
});

test("session persist 补丁按特征识别上游原生修复，不依赖版本号", (t) => {
  const dir = tempDir(t, "pi-persist-native-");
  const file = path.join(dir, "dist", "core", "session-manager.js");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ version: "9.9.9" }));
  const source = [
    "    _persist(entry) {",
    "        if (!this.persist || !this.sessionFile)",
    "            return;",
    "        if (!this.flushed) {",
    "            if (!this._hasConversation())",
    "                return;",
    "        }",
    "    }",
  ].join("\n");
  fs.writeFileSync(file, source);
  assert.deepEqual(applySessionPersistPatch(dir), { ok: true, applied: false, native: true });
  assert.equal(fs.readFileSync(file, "utf8"), source);
});

test("工具结果图片只接受常见位图与合法 base64，并限制数量", () => {
  const source = fs.readFileSync(path.join(__dirname, "..", "src", "renderer", "chat-blocks.js"), "utf8").replace(/\r\n/g, "\n");
  const start = source.indexOf("const TOOL_IMAGE_TYPES");
  const end = source.indexOf("\n}\n", start) + 3;
  const context = {};
  vm.runInNewContext(`${source.slice(start, end)}\nthis.resultImages = resultImages;`, context);
  const png = { type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" };
  const content = [{ type: "text", text: "ok" }, png, { type: "image", mimeType: "image/svg+xml", data: "PHN2Zz4=" },
    { type: "image", mimeType: "image/png", data: "\" onerror=\"x" }, png, png, png, png];
  const images = context.resultImages({ content });
  assert.equal(images.length, 4);
  assert.ok(images.every((image) => image.mimeType === "image/png" && image.data === png.data));
  assert.equal(context.resultImages(null).length, 0);
});
