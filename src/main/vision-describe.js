"use strict";

// ---------------------------------------------------------------------------
// 识图回退：当会话所选模型没有 image 输入能力时，用配置的识图模型
// （默认 opencode/mimo-v2.5，可在供应商管理页自选）识别图片，把描述文本
// 交给原模型。纯逻辑模块（无 Electron 依赖，可单测）；HTTP 由调用方注入 fetch。
// ---------------------------------------------------------------------------

const { withOpenCodeSessionHeaders } = require("./opencode-headers");

const VISION_PROVIDER_IDS = ["opencode", "opencode-go"]; // 供应商优先顺序（含 family）
const VISION_MODEL_ID = "mimo-v2.5";

// 识图请求单飞串行化：opencode 网关对同 key 并发请求会严重变慢/拒绝（实测单请求
// 4-7s，并发时可达 80s+ 甚至 HTTP 400），所有调用方（IPC 回退 + agent 工具）共用同一队列。
let visionQueue = Promise.resolve();

/**
 * 定位识图供应商与模型。返回 { providerId, modelId, baseUrl, apiKey } 或 null。
 * 优先用户配置的 visionModel { provider, model }（校验供应商、模型与 image 输入，
 * 配置无效时返回 null 不自动换模型）；未配置时默认 opencode/opencode-go 供应商的 mimo-v2.5。
 */
function findVisionModel(providers, visionModel) {
  const entries = Object.entries(providers || {});
  if (visionModel && visionModel.provider && visionModel.model) {
    const target = entries.find(
      ([key, config]) =>
        key === visionModel.provider ||
        (config && typeof config.family === "string" && config.family === visionModel.provider)
    );
    const config = target && target[1];
    const model = config && Array.isArray(config.models)
      ? config.models.find((m) => m && m.id === visionModel.model)
      : null;
    if (model && Array.isArray(model.input) && model.input.includes("image")) {
      const baseUrl = String(config.baseUrl || config.baseURL || "").trim().replace(/\/+$/, "");
      const apiKey = String(config.apiKey || "").trim();
      if (baseUrl && apiKey) {
        return { providerId: target[0], modelId: String(model.id), baseUrl, apiKey };
      }
    }
    return null;
  }
  const ordered = [
    ...VISION_PROVIDER_IDS.map((id) => entries.find(([key, config]) => key === id)),
    ...entries.filter(([key, config]) => config && typeof config.family === "string" && VISION_PROVIDER_IDS.includes(config.family)),
  ].filter(Boolean);
  for (const [providerId, config] of ordered) {
    const baseUrl = String(config.baseUrl || config.baseURL || "").trim().replace(/\/+$/, "");
    const apiKey = String(config.apiKey || "").trim();
    if (baseUrl && apiKey) return { providerId, modelId: VISION_MODEL_ID, baseUrl, apiKey };
  }
  return null;
}

/** 构造 chat/completions 请求体：文本 + base64 图片 */
function buildChatBody(text, images, modelId) {
  const content = [{ type: "text", text: visionPrompt(text) }];
  for (const image of images || []) {
    if (!image || typeof image.data !== "string" || !image.data) continue;
    content.push({
      type: "image_url",
      image_url: { url: `data:${image.mimeType || "image/png"};base64,${image.data}` },
    });
  }
  return {
    model: String(modelId || VISION_MODEL_ID),
    messages: [{ role: "user", content }],
    max_tokens: 8192,
  };
}

/** 识图指令：要求模型完整描述图片并回答与图片相关的问题（供无视觉模型接力） */
function visionPrompt(text) {
  const question = String(text || "").trim();
  return (
    (question ? `用户问题：${question}\n\n` : "") +
    "请仔细查看上面附带的图片，完整描述图片内容（场景、文字、界面元素、数据、图表、报错信息等所有可见细节），" +
    "并尽量回答用户问题中与图片相关的部分。你的回复将作为图片的替代描述提供给一个不支持图片输入的模型。"
  );
}

/** 从 chat/completions 响应中提取纯文本描述（兼容 content 为字符串或 parts 数组） */
function extractDescription(json) {
  const choice = json && Array.isArray(json.choices) && json.choices[0];
  const content = choice && choice.message && choice.message.content;
  if (typeof content === "string") return content.trim();
  if (Array.isArray(content)) {
    return content
      .filter((part) => part && typeof part === "object" && typeof part.text === "string")
      .map((part) => part.text)
      .join("")
      .trim();
  }
  return "";
}

/** 流式消费 SSE chat/completions 响应；增量逐段回调 onDelta，返回完整描述文本。 */
async function consumeStream(response, onDelta) {
  const reader = response.body && typeof response.body.getReader === "function" ? response.body.getReader() : null;
  if (!reader) {
    // 无流式通道（如非 undici 实现）：降级为一次性读完后整体回调
    const json = await response.json();
    const full = extractDescription(json);
    if (full) onDelta(full);
    return full;
  }
  const decoder = new TextDecoder("utf8");
  let buffer = "";
  let full = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let idx;
      while ((idx = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (!line.startsWith("data:")) continue;
        const data = line.slice(5).trim();
        if (data === "[DONE]") return full;
        let chunk;
        try {
          chunk = JSON.parse(data);
        } catch {
          continue;
        }
        const delta = chunk && chunk.choices && chunk.choices[0] && chunk.choices[0].delta;
        const piece = delta && typeof delta.content === "string" ? delta.content : "";
        if (piece) {
          full += piece;
          onDelta(piece);
        }
      }
    }
  } finally {
    if (typeof reader.releaseLock === "function") reader.releaseLock();
  }
  return full;
}

/**
 * 调用配置的识图模型描述图片（失败自动重试一次，网关偶发抖动/空响应自愈）。
 * 传入 onDelta 时走流式（SSE），增量逐段回调；否则等完整响应。
 * 成功：{ ok: true, description, providerId, modelId }；
 * 失败：{ ok: false, error }（网络/解析失败均视为失败，由调用方决定回退策略）。
 */
async function describeImages(text, images, { providers, visionModel, fetch, timeoutMs, onDelta, sessionId, sessionKey } = {}) {
  const provider = findVisionModel(providers, visionModel);
  if (!provider) {
    return { ok: false, error: "未找到 opencode 供应商配置（需要 baseUrl 与 API Key）" };
  }
  // 排队：前一个识图请求完成后才发起，避免网关并发变慢/拒绝
  const previous = visionQueue;
  let release;
  visionQueue = new Promise((resolve) => {
    release = resolve;
  });
  await previous;
  try {
    return await describeImagesNow(text, images, provider, { fetch, timeoutMs, onDelta, sessionId, sessionKey });
  } finally {
    release();
  }
}

async function describeImagesNow(text, images, provider, { fetch, timeoutMs, onDelta, sessionId, sessionKey } = {}) {
  const request = fetch || global.fetch;
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  let lastError = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt) await sleep(1000);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs || 45000);
    try {
      const body = buildChatBody(text, images, provider.modelId);
      if (typeof onDelta === "function") body.stream = true;
      const response = await request(`${provider.baseUrl}/chat/completions`, {
        method: "POST",
        headers: withOpenCodeSessionHeaders(`${provider.baseUrl}/chat/completions`, {
          "content-type": "application/json",
          authorization: `Bearer ${provider.apiKey}`,
        }, { sessionId, sessionKey }),
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (!response.ok) {
        lastError = `识图接口返回 HTTP ${response.status}`;
        continue;
      }
      let description;
      if (typeof onDelta === "function") {
        description = await consumeStream(response, onDelta);
      } else {
        description = extractDescription(await response.json());
      }
      if (!description) {
        lastError = "识图模型没有返回描述文本";
        continue;
      }
      return { ok: true, description, providerId: provider.providerId, modelId: provider.modelId };
    } catch (error) {
      lastError = error && error.name === "AbortError" ? "识图请求超时" : String((error && error.message) || error);
    } finally {
      clearTimeout(timer);
    }
  }
  return { ok: false, error: lastError };
}

module.exports = { findVisionModel, buildChatBody, extractDescription, describeImages, visionPrompt, VISION_MODEL_ID };
