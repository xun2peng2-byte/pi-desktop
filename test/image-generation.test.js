"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { ImageGenerationBridge } = require("../src/main/image-generation-bridge");
const { findImageModel, imageEndpoint, imageRequestBody, outputPath } = require("../src/main/image-generation");

const TINY_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFElEQVR42mNkYGD4z8AwMDAxAAUADikBA0Yw9pAAAAAASUVORK5CYII=";
const PROVIDERS = {
  openai: {
    api: "openai-completions",
    baseUrl: "https://api.openai.com/v1",
    apiKey: "sk-image-test",
    models: [{ id: "gpt-image-1.5", imageGeneration: true }],
  },
};

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-desktop-image-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("image model selection and request body use the configured image model", () => {
  assert.deepEqual(findImageModel(PROVIDERS, { provider: "openai", model: "gpt-image-1.5" }), {
    providerId: "openai",
    modelId: "gpt-image-1.5",
    baseUrl: "https://api.openai.com/v1",
    apiKey: "sk-image-test",
    config: PROVIDERS.openai,
  });
  assert.equal(imageEndpoint("https://api.openai.com/v1"), "https://api.openai.com/v1/images/generations");
  assert.deepEqual(imageRequestBody({
    prompt: "a red fox",
    modelId: "gpt-image-1.5",
    outputFormat: "png",
  }), {
    model: "gpt-image-1.5",
    prompt: "a red fox",
    n: 1,
    size: "1024x1024",
    quality: "auto",
    background: "auto",
    output_format: "png",
  });
});

test("ImageGenerationBridge writes a generated image into the project", async (t) => {
  const cwd = tempDir(t);
  let requestSeen;
  const bridge = new ImageGenerationBridge({
    readModelsConfig: () => ({ providers: PROVIDERS, imageModel: { provider: "openai", model: "gpt-image-1.5" } }),
    fetch: async (url, options) => {
      requestSeen = { url, options };
      return { ok: true, status: 200, json: async () => ({ data: [{ b64_json: TINY_PNG }] }) };
    },
  });
  await bridge.startBridge();
  t.after(() => bridge.shutdown());
  const env = bridge.environment();
  const response = await fetch(`${env.PI_DESKTOP_IMAGE_BRIDGE}/generate`, {
    method: "POST",
    headers: { authorization: `Bearer ${env.PI_DESKTOP_IMAGE_TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify({ prompt: "a red fox", cwd, path: "public/assets/fox.png" }),
  });
  const result = await response.json();
  assert.equal(result.ok, true);
  assert.equal(result.path, path.join(cwd, "public", "assets", "fox.png"));
  assert.deepEqual(fs.readFileSync(result.path), Buffer.from(TINY_PNG, "base64"));
  assert.equal(JSON.parse(requestSeen.options.body).model, "gpt-image-1.5");
  assert.equal(requestSeen.options.headers.authorization, "Bearer sk-image-test");
  assert.equal(requestSeen.options.headers["content-type"], "application/json");
  assert.doesNotMatch(JSON.stringify(result), /sk-image-test/);
});

test("image output paths cannot escape the current project", (t) => {
  const cwd = tempDir(t);
  assert.equal(outputPath(cwd, "assets/hero", "png"), path.join(cwd, "assets", "hero.png"));
  assert.throws(() => outputPath(cwd, "../hero.png", "png"), /当前项目目录内/);
});

test("image tools extension loads through Pi", async () => {
  const { loadExtensions } = await import("../vendor/pi/dist/core/extensions/loader.js");
  const root = path.join(__dirname, "..");
  const loaded = await loadExtensions([path.join(root, "src", "main", "extensions", "image-tools.ts")], root);
  assert.deepEqual(loaded.errors, []);
  const definition = loaded.extensions[0].tools.get("generate_image").definition;
  assert.match(definition.description, /save it inside the current project/i);
  assert.match(JSON.stringify(definition.parameters), /outputFormat|prompt|path/);
});
