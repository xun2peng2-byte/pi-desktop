"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const { VisionBridge } = require("../src/main/vision-bridge");

const PROVIDERS = {
  opencode: {
    baseUrl: "https://opencode.ai/zen/go/v1",
    apiKey: "sk-test",
    models: [{ id: "mimo-v2-omni", input: ["text", "image"] }],
  },
};

const TINY_PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFElEQVR42mNkYGD4z8AwMDAxAAUADikBA0Yw9pAAAAAASUVORK5CYII=";

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-desktop-vision-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function jsonResponse(status, body) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

test("VisionBridge serves /describe and resolves an image through the configured vision model", async (t) => {
  const dir = tempDir(t);
  const imagePath = path.join(dir, "shot.png");
  fs.writeFileSync(imagePath, Buffer.from(TINY_PNG_BASE64, "base64"));

  let requestSeen;
  const bridge = new VisionBridge({
    readModelsConfig: () => ({ providers: PROVIDERS, visionModel: null }),
    fetch: async (url, options) => {
      requestSeen = { url, options };
      return jsonResponse(200, { choices: [{ message: { content: "界面里有一个红色按钮。" } }] });
    },
  });
  await bridge.startBridge();
  t.after(() => bridge.shutdown());

  const env = bridge.environment();
  const response = await fetch(`${env.PI_DESKTOP_VISION_BRIDGE}/describe`, {
    method: "POST",
    headers: { authorization: `Bearer ${env.PI_DESKTOP_VISION_TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify({ path: imagePath, question: "这个界面有什么问题？" }),
  });
  const result = await response.json();
  assert.equal(result.ok, true);
  assert.equal(result.description, "界面里有一个红色按钮。");
  assert.equal(result.modelId, "mimo-v2.5");
  assert.equal(result.providerId, "opencode");
  assert.ok(requestSeen.url.startsWith("https://opencode.ai/zen/go/v1/chat/completions"));
  const body = JSON.parse(requestSeen.options.body);
  assert.match(body.messages[0].content[0].text, /用户问题：这个界面有什么问题/);
  assert.equal(body.messages[0].content[1].image_url.url, `data:image/png;base64,${TINY_PNG_BASE64}`);
});

test("VisionBridge forwards the agent session id as the opencode session header", async (t) => {
  const dir = tempDir(t);
  const imagePath = path.join(dir, "shot.png");
  fs.writeFileSync(imagePath, Buffer.from(TINY_PNG_BASE64, "base64"));

  let requestSeen;
  const bridge = new VisionBridge({
    readModelsConfig: () => ({ providers: PROVIDERS, visionModel: null }),
    fetch: async (url, options) => {
      requestSeen = { url, options };
      return jsonResponse(200, { choices: [{ message: { content: "ok" } }] });
    },
  });
  await bridge.startBridge();
  t.after(() => bridge.shutdown());
  const env = bridge.environment();

  const post = (body) => fetch(`${env.PI_DESKTOP_VISION_BRIDGE}/describe`, {
    method: "POST",
    headers: { authorization: `Bearer ${env.PI_DESKTOP_VISION_TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  await post({ path: imagePath, sessionId: "pi-agent-session-1" });
  assert.equal(requestSeen.options.headers["x-opencode-session"], "pi-agent-session-1");
  await post({ path: imagePath });
  assert.equal(requestSeen.options.headers["x-opencode-session"], "pi-desktop", "无会话时用兜底 id，保证头存在");
});

test("VisionBridge rejects bad tokens, missing paths and unsupported files", async (t) => {
  const dir = tempDir(t);
  const bridge = new VisionBridge({ readModelsConfig: () => ({ providers: {}, visionModel: null }) });
  await bridge.startBridge();
  t.after(() => bridge.shutdown());
  const env = bridge.environment();

  const badAuth = await fetch(`${env.PI_DESKTOP_VISION_BRIDGE}/describe`, {
    method: "POST",
    headers: { authorization: "Bearer wrong", "content-type": "application/json" },
    body: JSON.stringify({ path: "x.png" }),
  });
  assert.equal(badAuth.status, 404);

  const noPath = await fetch(`${env.PI_DESKTOP_VISION_BRIDGE}/describe`, {
    method: "POST",
    headers: { authorization: `Bearer ${env.PI_DESKTOP_VISION_TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify({}),
  });
  const noPathResult = await noPath.json();
  assert.equal(noPathResult.ok, false);
  assert.match(noPathResult.error, /缺少图片路径/);

  const txt = path.join(dir, "note.txt");
  fs.writeFileSync(txt, "hello");
  const badExt = await fetch(`${env.PI_DESKTOP_VISION_BRIDGE}/describe`, {
    method: "POST",
    headers: { authorization: `Bearer ${env.PI_DESKTOP_VISION_TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify({ path: txt }),
  });
  const badExtResult = await badExt.json();
  assert.equal(badExtResult.ok, false);
  assert.match(badExtResult.error, /不支持的文件类型/);

  const missing = await fetch(`${env.PI_DESKTOP_VISION_BRIDGE}/describe`, {
    method: "POST",
    headers: { authorization: `Bearer ${env.PI_DESKTOP_VISION_TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify({ path: path.join(dir, "nope.png") }),
  });
  const missingResult = await missing.json();
  assert.equal(missingResult.ok, false);
});

test("VisionBridge surfaces vision model failures as a 400 response", async (t) => {
  const dir = tempDir(t);
  const imagePath = path.join(dir, "shot.png");
  fs.writeFileSync(imagePath, Buffer.from(TINY_PNG_BASE64, "base64"));
  const bridge = new VisionBridge({
    readModelsConfig: () => ({ providers: {}, visionModel: null }),
    fetch: async () => {
      throw new Error("getaddrinfo ENOTFOUND opencode.ai");
    },
  });
  await bridge.startBridge();
  t.after(() => bridge.shutdown());
  const env = bridge.environment();

  const response = await fetch(`${env.PI_DESKTOP_VISION_BRIDGE}/describe`, {
    method: "POST",
    headers: { authorization: `Bearer ${env.PI_DESKTOP_VISION_TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify({ path: imagePath }),
  });
  assert.equal(response.status, 400);
  const result = await response.json();
  assert.equal(result.ok, false);
  assert.match(result.error, /未找到 opencode 供应商配置/);
});

test("describe_image is active only for models without image input", async () => {
  const root = path.join(__dirname, "..");
  const extensionPath = path.join(root, "src", "main", "extensions", "vision-tools.ts");
  const { createExtensionRuntime, loadExtensions } = await import("../vendor/pi/dist/core/extensions/loader.js");
  const runtime = createExtensionRuntime();
  let activeTools = ["read", "describe_image", "custom_tool"];
  runtime.getActiveTools = () => [...activeTools];
  runtime.setActiveTools = (names) => { activeTools = [...names]; };

  const loaded = await loadExtensions([extensionPath], root, undefined, runtime);
  assert.deepEqual(loaded.errors, []);
  const extension = loaded.extensions[0];
  const sessionStart = extension.handlers.get("session_start")[0];
  const modelSelect = extension.handlers.get("model_select")[0];

  await sessionStart({}, { model: { input: ["text", "image"] } });
  assert.deepEqual(activeTools, ["read", "custom_tool"], "图像模型启动时禁用识图工具");

  activeTools = ["read", "custom_tool"];
  await sessionStart({}, { model: { input: ["text"] } });
  assert.deepEqual(activeTools, ["read", "custom_tool", "describe_image"], "文本模型启动时启用识图工具");

  await modelSelect({ model: { input: ["text", "image"] } });
  assert.deepEqual(activeTools, ["read", "custom_tool"], "切换到图像模型时禁用识图工具");

  await modelSelect({ model: { input: ["text"] } });
  assert.deepEqual(activeTools, ["read", "custom_tool", "describe_image"], "切换回文本模型时启用识图工具");
});

test("describe_image extension loads through Pi and bridges to the vision model", async (t) => {
  const dir = tempDir(t);
  const imagePath = path.join(dir, "shot.png");
  fs.writeFileSync(imagePath, Buffer.from(TINY_PNG_BASE64, "base64"));

  const bridge = new VisionBridge({
    readModelsConfig: () => ({ providers: PROVIDERS, visionModel: null }),
    fetch: async () => jsonResponse(200, { choices: [{ message: { content: "这是一张黑色小图。" } }] }),
  });
  await bridge.startBridge();
  t.after(() => bridge.shutdown());
  const env = bridge.environment();

  const previousBridge = process.env.PI_DESKTOP_VISION_BRIDGE;
  const previousToken = process.env.PI_DESKTOP_VISION_TOKEN;
  process.env.PI_DESKTOP_VISION_BRIDGE = env.PI_DESKTOP_VISION_BRIDGE;
  process.env.PI_DESKTOP_VISION_TOKEN = env.PI_DESKTOP_VISION_TOKEN;
  try {
    const root = path.join(__dirname, "..");
    const { loadExtensions } = await import("../vendor/pi/dist/core/extensions/loader.js");
    const loaded = await loadExtensions([path.join(root, "src", "main", "extensions", "vision-tools.ts")], root);
    assert.deepEqual(loaded.errors, []);
    const tool = loaded.extensions[0].tools.get("describe_image").definition;
    assert.match(tool.description, /describe|understand an image/i);
    assert.deepEqual(Object.keys(tool.parameters.properties).sort(), ["path", "question"]);
    const toolResult = await tool.execute(
      "vision-tool-call",
      { path: imagePath, question: "是什么颜色？" },
      new AbortController().signal,
    );
    assert.equal(toolResult.content[0].text, "这是一张黑色小图。");
    assert.equal(toolResult.details.model, "mimo-v2.5");
    assert.equal(toolResult.details.provider, "opencode");
  } finally {
    if (previousBridge === undefined) delete process.env.PI_DESKTOP_VISION_BRIDGE;
    else process.env.PI_DESKTOP_VISION_BRIDGE = previousBridge;
    if (previousToken === undefined) delete process.env.PI_DESKTOP_VISION_TOKEN;
    else process.env.PI_DESKTOP_VISION_TOKEN = previousToken;
  }
});

test("describe_image forwards the pi session id so vision shares the conversation session", async (t) => {
  const dir = tempDir(t);
  const imagePath = path.join(dir, "shot.png");
  fs.writeFileSync(imagePath, Buffer.from(TINY_PNG_BASE64, "base64"));

  let opencodeHeaders;
  const bridge = new VisionBridge({
    readModelsConfig: () => ({ providers: PROVIDERS, visionModel: null }),
    fetch: async (_url, options) => {
      opencodeHeaders = options.headers;
      return jsonResponse(200, { choices: [{ message: { content: "ok" } }] });
    },
  });
  await bridge.startBridge();
  t.after(() => bridge.shutdown());
  const env = bridge.environment();
  const previousBridge = process.env.PI_DESKTOP_VISION_BRIDGE;
  const previousToken = process.env.PI_DESKTOP_VISION_TOKEN;
  process.env.PI_DESKTOP_VISION_BRIDGE = env.PI_DESKTOP_VISION_BRIDGE;
  process.env.PI_DESKTOP_VISION_TOKEN = env.PI_DESKTOP_VISION_TOKEN;
  try {
    const root = path.join(__dirname, "..");
    const { loadExtensions } = await import("../vendor/pi/dist/core/extensions/loader.js");
    const loaded = await loadExtensions([path.join(root, "src", "main", "extensions", "vision-tools.ts")], root);
    assert.deepEqual(loaded.errors, []);
    const tool = loaded.extensions[0].tools.get("describe_image").definition;
    await tool.execute(
      "vision-tool-call",
      { path: imagePath },
      new AbortController().signal,
      undefined,
      { sessionManager: { getSessionId: () => "pi-agent-session-9" } }
    );
    assert.equal(opencodeHeaders["x-opencode-session"], "pi-agent-session-9");
  } finally {
    if (previousBridge === undefined) delete process.env.PI_DESKTOP_VISION_BRIDGE;
    else process.env.PI_DESKTOP_VISION_BRIDGE = previousBridge;
    if (previousToken === undefined) delete process.env.PI_DESKTOP_VISION_TOKEN;
    else process.env.PI_DESKTOP_VISION_TOKEN = previousToken;
  }
});
