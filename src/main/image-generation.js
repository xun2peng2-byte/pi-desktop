"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { resolvedHeaders } = require("./provider-automation");
const { withOpenCodeSessionHeaders } = require("./opencode-headers");

const DEFAULT_IMAGE_MODEL = "gpt-image-1.5";
const DEFAULT_SIZE = "1024x1024";
const DEFAULT_QUALITY = "auto";
const DEFAULT_BACKGROUND = "auto";
const OUTPUT_FORMATS = Object.freeze({ png: "image/png", webp: "image/webp", jpeg: "image/jpeg" });
const KNOWN_IMAGE_PROVIDERS = new Set(["openai", "openai-api", "openai-responses"]);

function providerConfig(providers, requested) {
  return Object.entries(providers || {}).find(([id, config]) =>
    id === requested || (config && config.family === requested)
  );
}

function candidateImageModel(config, providerId, requestedModel) {
  const modelId = requestedModel || config.imageModel || DEFAULT_IMAGE_MODEL;
  const models = Array.isArray(config.models) ? config.models : [];
  const model = models.find((entry) => entry && entry.id === modelId);
  if (requestedModel && models.length && !model) return null;
  if (!requestedModel && models.length && !model && !config.imageGeneration) return null;
  return {
    providerId,
    modelId,
    baseUrl: String(config.baseUrl || config.baseURL || "").trim().replace(/\/+$/, ""),
    apiKey: String(config.apiKey || "").trim(),
    config,
  };
}

function findImageModel(providers, imageModel, env = process.env) {
  const entries = Object.entries(providers || {});
  const configured = imageModel && imageModel.provider && imageModel.model
    ? providerConfig(providers, imageModel.provider)
    : null;
  if (imageModel && imageModel.provider && imageModel.model) {
    if (!configured) return null;
    const selected = candidateImageModel(configured[1], configured[0], imageModel.model);
    return selected && selected.baseUrl && selected.apiKey ? selected : null;
  }

  const envProvider = String(env.PI_DESKTOP_IMAGE_PROVIDER || "").trim();
  const envModel = String(env.PI_DESKTOP_IMAGE_MODEL || "").trim() || DEFAULT_IMAGE_MODEL;
  if (envProvider) {
    const target = providerConfig(providers, envProvider);
    if (!target) return null;
    const selected = candidateImageModel(target[1], target[0], envModel);
    return selected && selected.baseUrl && selected.apiKey ? selected : null;
  }

  for (const [id, config] of entries) {
    if (!KNOWN_IMAGE_PROVIDERS.has(id) && config?.imageGeneration !== true) continue;
    const selected = candidateImageModel(config || {}, id);
    if (selected && selected.baseUrl && selected.apiKey) return selected;
  }
  return null;
}

function imageEndpoint(baseUrl) {
  return `${String(baseUrl || "").replace(/\/(?:chat\/completions|responses)$/i, "")}/images/generations`;
}

function imageRequestBody({ prompt, modelId, size, quality, background, outputFormat }) {
  const body = {
    model: modelId,
    prompt: String(prompt || "").trim(),
    n: 1,
    size: size || DEFAULT_SIZE,
    quality: quality || DEFAULT_QUALITY,
    background: background || DEFAULT_BACKGROUND,
    output_format: outputFormat || "png",
  };
  return body;
}

function validateImageBytes(bytes, format) {
  if (!Buffer.isBuffer(bytes) || bytes.length === 0) throw new Error("生图接口返回了空图片");
  const valid = format === "png"
    ? bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))
    : format === "jpeg"
      ? bytes.subarray(0, 2).equals(Buffer.from("ffd8", "hex"))
      : bytes.subarray(0, 4).toString() === "RIFF" && bytes.subarray(8, 12).toString() === "WEBP";
  if (!valid) throw new Error(`生图接口返回的内容不是有效的 ${format} 图片`);
  return bytes;
}

async function imageResponseBytes(json, request, format) {
  const item = json && Array.isArray(json.data) ? json.data[0] : null;
  if (item && typeof item.b64_json === "string" && item.b64_json) {
    return validateImageBytes(Buffer.from(item.b64_json, "base64"), format);
  }
  if (item && typeof item.url === "string" && item.url) {
    const response = await request(item.url);
    if (!response.ok) throw new Error(`生成图片下载失败（HTTP ${response.status}）`);
    return validateImageBytes(Buffer.from(await response.arrayBuffer()), format);
  }
  throw new Error("生图接口没有返回图片数据");
}

function outputPath(cwd, requested, format) {
  const base = path.resolve(cwd);
  const raw = requested || `.pi/image-artifacts/generated-${Date.now()}.${format}`;
  const target = path.resolve(base, raw);
  if (target !== base && !target.startsWith(`${base}${path.sep}`)) throw new Error("图片输出路径必须位于当前项目目录内");
  if (path.extname(target)) return target;
  return `${target}.${format}`;
}

async function generateImage(prompt, options = {}) {
  const text = String(prompt || "").trim();
  if (!text) throw new Error("生图 prompt 不能为空");
  const selected = options.imageModel;
  if (selected?.provider === "openrouter" && options.loadModelRuntime) {
    const runtime = await options.loadModelRuntime();
    const model = runtime.getModelOfType("image", selected.provider, selected.model);
    if (!model) throw new Error("所选原生生图模型不存在，请刷新模型目录");
    const result = await runtime.generateImages(model, { input: [{ type: "text", text }] }, { signal: AbortSignal.timeout(options.timeoutMs || 120000) });
    if (result.stopReason !== "stop") throw new Error(result.errorMessage || "原生生图失败或已取消");
    const image = result.output.find((block) => block.type === "image");
    if (!image) throw new Error("原生生图未返回图片");
    const format = Object.keys(OUTPUT_FORMATS).find((key) => OUTPUT_FORMATS[key] === image.mimeType);
    if (!format) throw new Error(`原生生图返回不支持的格式：${image.mimeType}`);
    const bytes = validateImageBytes(Buffer.from(image.data, "base64"), format);
    const target = outputPath(options.cwd || process.cwd(), options.path, format);
    fs.mkdirSync(path.dirname(target), { recursive: true }); fs.writeFileSync(target, bytes);
    return { path: target, data: bytes.toString("base64"), mimeType: image.mimeType, providerId: model.provider, modelId: model.id, bytes: bytes.length, usage: result.usage };
  }
  const env = options.env || process.env;
  const provider = findImageModel(options.providers, options.imageModel, env);
  if (!provider) throw new Error("未找到生图模型配置；请在供应商管理器中标记模型为「支持生图」并选择它");
  const format = String(options.outputFormat || "png").toLowerCase();
  if (!OUTPUT_FORMATS[format]) throw new Error(`不支持的图片格式：${format}`);
  const endpoint = imageEndpoint(provider.baseUrl);
  const headers = withOpenCodeSessionHeaders(endpoint, {
    ...resolvedHeaders(provider.config, env),
    "content-type": "application/json",
  }, {
    sessionId: options.sessionId,
    sessionKey: options.sessionKey,
  });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs || 120000);
  const request = options.fetch || global.fetch;
  try {
    const response = await request(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify(imageRequestBody({
        prompt: text,
        modelId: provider.modelId,
        size: options.size,
        quality: options.quality,
        background: options.background,
        outputFormat: format,
      })),
      signal: controller.signal,
    });
    if (!response.ok) {
      const detail = (await response.text()).slice(0, 1000);
      throw new Error(`生图接口返回 HTTP ${response.status}${detail ? `：${detail}` : ""}`);
    }
    const bytes = await imageResponseBytes(await response.json(), request, format);
    const target = outputPath(options.cwd || process.cwd(), options.path, format);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, bytes);
    return {
      path: target,
      data: bytes.toString("base64"),
      mimeType: OUTPUT_FORMATS[format],
      providerId: provider.providerId,
      modelId: provider.modelId,
      bytes: bytes.length,
    };
  } catch (error) {
    if (error && error.name === "AbortError") throw new Error("生图请求超时");
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

module.exports = {
  DEFAULT_IMAGE_MODEL,
  OUTPUT_FORMATS,
  findImageModel,
  imageEndpoint,
  imageRequestBody,
  outputPath,
  generateImage,
};
