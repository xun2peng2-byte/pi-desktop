"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { pathToFileURL } = require("url");
const { bundledRuntimeDir } = require("./runtime-root");

const MAX_MODEL_COUNT = 2500;
const MAX_RESPONSE_BYTES = 12 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 15000;
// compat 必须带上：Anthropic 的 forceAdaptiveThinking 等兼容标记只存在于目录条目里，
// 丢了会让思考请求退回默认形态（更贵/更容易报错）。
const MODEL_FIELDS = [
  "name", "reasoning", "thinkingLevelMap", "input", "imageGeneration", "cost", "contextWindow", "maxTokens", "compat",
];
// 最佳候选缺这些字段时，可由同一模型的其它供应商条目补齐；思考映射、生图标记与 compat 按供应商语义不同，不跨条目混用。
const FALLBACK_FIELDS = new Set(["name", "reasoning", "input", "cost", "contextWindow", "maxTokens"]);

// models.dev：社区维护的开源模型元数据库（opencode 同款），覆盖内置目录之后发布的新模型。
const MODELS_DEV_URL = "https://models.dev/api.json";
const REMOTE_CATALOG_FILE = "models-dev-catalog.json";
const REMOTE_CATALOG_VERSION = 1;
const REMOTE_CATALOG_TTL_MS = 24 * 60 * 60 * 1000;
const REMOTE_CATALOG_RETRY_MS = 10 * 60 * 1000;
const REMOTE_CATALOG_TIMEOUT_MS = 20000;
const REMOTE_CATALOG_MAX_BYTES = 48 * 1024 * 1024;
const PI_THINKING_LEVELS = ["minimal", "low", "medium", "high", "xhigh", "max"];

const { withOpenCodeSessionHeaders } = require("./opencode-headers");
const { errorText } = require("./error-text");

function resolveConfigValue(value, env = process.env) {
  if (typeof value !== "string" || !value) return "";
  if (value.startsWith("!")) {
    throw new Error("自动获取模型暂不执行命令型密钥，请先改用环境变量或直接填写密钥");
  }
  const escaped = "\u0000PI_DOLLAR\u0000";
  const missing = new Set();
  const resolved = value
    .replace(/\$\$/g, escaped)
    .replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (_match, braced, plain) => {
      const name = braced || plain;
      if (!Object.prototype.hasOwnProperty.call(env, name)) {
        missing.add(name);
        return "";
      }
      return String(env[name]);
    })
    .replaceAll(escaped, "$");
  if (missing.size) throw new Error(`未设置环境变量：${[...missing].join(", ")}`);
  return resolved;
}

function normalizeBaseUrl(baseUrl) {
  const value = String(baseUrl || "").trim().replace(/\/+$/, "");
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error("Base URL 格式无效");
  }
  if (!/^https?:$/.test(url.protocol)) throw new Error("Base URL 仅支持 http:// 或 https://");
  return url.toString().replace(/\/$/, "");
}

const PROBE_TIMEOUT_MS = 8000;

/** 只填了域名时补协议：本机地址用 http，其余用 https。 */
function withUrlScheme(value) {
  const text = String(value || "").trim();
  if (!text || /^[a-z][a-z0-9+.-]*:\/\//i.test(text)) return text;
  return `${LOCAL_HOST.test(text) ? "http" : "https"}://${text}`;
}

/** 自动识别时的接口类型尝试顺序：地址里有线索的优先，其余按兼容面从广到窄。 */
function apiCandidates(baseUrl, preferred) {
  const lower = String(baseUrl || "").toLowerCase();
  const order = [];
  if (preferred) order.push(preferred);
  if (/generativelanguage\.googleapis\.com|\/v1beta(?:\/|$)/.test(lower)) order.push("google-generative-ai");
  if (/anthropic|claude/.test(lower)) order.push("anthropic-messages");
  order.push("openai-completions", "anthropic-messages", "google-generative-ai");
  return [...new Set(order)];
}

const KNOWN_COMPAT_SUFFIXES = [
  "/api/claudecode", "/api/anthropic", "/apps/anthropic", "/api/coding",
  "/claudecode", "/anthropic", "/step_plan", "/coding", "/claude",
];

function addDiscoveryUrl(urls, value) {
  if (!urls.includes(value)) urls.push(value);
}

function endsWithVersionSegment(base) {
  return /\/v\d+(?:beta)?$/i.test(new URL(base).pathname);
}

function discoveryUrls(baseUrl, api) {
  const base = normalizeBaseUrl(baseUrl);
  const urls = [];
  if (api === "google-generative-ai") {
    if (endsWithVersionSegment(base)) addDiscoveryUrl(urls, `${base}/models`);
    else addDiscoveryUrl(urls, `${base}/v1beta/models`);
    addDiscoveryUrl(urls, `${base}/v1/models`);
    addDiscoveryUrl(urls, `${base}/models`);
    return urls;
  }
  if (endsWithVersionSegment(base)) {
    addDiscoveryUrl(urls, `${base}/models`);
    if (!/\/v1$/i.test(new URL(base).pathname)) addDiscoveryUrl(urls, `${base}/v1/models`);
  } else {
    addDiscoveryUrl(urls, `${base}/v1/models`);
    addDiscoveryUrl(urls, `${base}/models`);
  }
  const suffix = KNOWN_COMPAT_SUFFIXES.find((value) => base.toLowerCase().endsWith(value));
  if (suffix) {
    const root = base.slice(0, -suffix.length).replace(/\/+$/, "");
    if (root) {
      addDiscoveryUrl(urls, `${root}/v1/models`);
      addDiscoveryUrl(urls, `${root}/models`);
    }
  }
  return urls;
}

function resolvedHeaders(config, env) {
  const headers = { accept: "application/json" };
  for (const [name, value] of Object.entries(config.headers || {})) {
    const resolved = resolveConfigValue(value, env);
    if (resolved) headers[name] = resolved;
  }
  const lowerNames = () => Object.keys(headers).map((name) => name.toLowerCase());
  const apiKey = resolveConfigValue(config.apiKey || "", env);
  if (apiKey && config.api === "anthropic-messages" && !lowerNames().includes("x-api-key")) {
    headers["x-api-key"] = apiKey;
  } else if (apiKey && config.api === "google-generative-ai" && !lowerNames().includes("x-goog-api-key")) {
    headers["x-goog-api-key"] = apiKey;
  } else if (apiKey && !lowerNames().includes("authorization")) {
    headers.authorization = `Bearer ${apiKey}`;
  }
  if (config.api === "anthropic-messages" && !lowerNames().includes("anthropic-version")) {
    headers["anthropic-version"] = "2023-06-01";
  }
  return headers;
}

async function responseJson(response) {
  const text = await response.text();
  if (Buffer.byteLength(text) > MAX_RESPONSE_BYTES) throw new Error("模型接口响应过大，已停止读取");
  if (!response.ok) {
    let detail = "";
    try {
      const parsed = JSON.parse(text);
      detail = parsed.error?.message || parsed.message || parsed.error || "";
    } catch {
      detail = text.replace(/\s+/g, " ").trim();
    }
    const suffix = detail ? `：${String(detail).slice(0, 240)}` : "";
    const error = new Error(`模型接口返回 HTTP ${response.status}${suffix}`);
    error.status = response.status;
    throw error;
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new Error("模型接口未返回有效 JSON");
  }
}

function positiveNumber(...values) {
  for (const value of values) {
    const number = Number(value);
    if (Number.isFinite(number) && number > 0) return number;
  }
  return undefined;
}

function costNumber(value) {
  if (value == null || value === "") return undefined;
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) return undefined;
  const perMillion = number < 0.01 && number !== 0 ? number * 1e6 : number;
  return Math.round(perMillion * 1e12) / 1e12;
}

/** 保留 cost 上的峰谷扩展字段（offPeak/peakHours/tz），供自动填写与导入时原样带回 */
function costExtensions(source) {
  const extensions = {};
  if (source.offPeak && typeof source.offPeak === "object") extensions.offPeak = structuredClone(source.offPeak);
  if (typeof source.peakHours === "string" && source.peakHours.trim()) extensions.peakHours = source.peakHours.trim();
  if (typeof source.tz === "string" && source.tz.trim()) extensions.tz = source.tz.trim();
  return extensions;
}

function modelCost(entry) {
  if (entry.cost && typeof entry.cost === "object") {
    const direct = {
      input: costNumber(entry.cost.input) ?? 0,
      output: costNumber(entry.cost.output) ?? 0,
      cacheRead: costNumber(entry.cost.cacheRead ?? entry.cost.cache_read) ?? 0,
      cacheWrite: costNumber(entry.cost.cacheWrite ?? entry.cost.cache_write) ?? 0,
    };
    if (Object.values(direct).some((value) => value > 0)) return { ...direct, ...costExtensions(entry.cost) };
  }
  const pricing = entry.pricing && typeof entry.pricing === "object" ? entry.pricing : {};
  const cost = {
    input: costNumber(pricing.prompt ?? pricing.input) ?? 0,
    output: costNumber(pricing.completion ?? pricing.output) ?? 0,
    cacheRead: costNumber(pricing.input_cache_read ?? pricing.cache_read) ?? 0,
    cacheWrite: costNumber(pricing.input_cache_write ?? pricing.cache_write) ?? 0,
  };
  return Object.values(cost).some((value) => value > 0) ? cost : undefined;
}

function normalizeDiscoveredModel(entry) {
  if (typeof entry === "string") entry = { id: entry };
  if (!entry || typeof entry !== "object") return null;
  const rawId = entry.id || entry.model || entry.name;
  if (typeof rawId !== "string" || !rawId.trim()) return null;
  const id = rawId.trim().replace(/^models\//, "");
  const model = { id };
  const name = entry.displayName || entry.display_name || entry.label || (entry.id ? entry.name : "");
  if (typeof name === "string" && name.trim() && name.trim() !== id) model.name = name.trim();
  const contextWindow = positiveNumber(
    entry.contextWindow,
    entry.context_window,
    entry.context_length,
    entry.inputTokenLimit,
    entry.max_context_length
  );
  const maxTokens = positiveNumber(
    entry.maxTokens,
    entry.max_tokens,
    entry.max_output_tokens,
    entry.outputTokenLimit,
    entry.top_provider?.max_completion_tokens
  );
  if (contextWindow) model.contextWindow = contextWindow;
  if (maxTokens) model.maxTokens = maxTokens;
  if (entry.reasoning === true || entry.supports_reasoning === true) model.reasoning = true;
  if (entry.thinkingLevelMap && typeof entry.thinkingLevelMap === "object") {
    model.thinkingLevelMap = structuredClone(entry.thinkingLevelMap);
  }
  const modalities = entry.input || entry.input_modalities || entry.architecture?.input_modalities;
  if (Array.isArray(modalities) && modalities.some((item) => /image/i.test(String(item)))) {
    model.input = ["text", "image"];
  }
  const cost = modelCost(entry);
  if (cost) model.cost = cost;
  return model;
}

function normalizeDiscoveryPayload(payload) {
  let entries = payload?.data ?? payload?.models ?? payload;
  if (entries && !Array.isArray(entries) && typeof entries === "object") entries = Object.values(entries);
  if (!Array.isArray(entries)) throw new Error("无法识别模型接口响应格式");
  const models = [];
  const seen = new Set();
  for (const entry of entries.slice(0, MAX_MODEL_COUNT)) {
    const model = normalizeDiscoveredModel(entry);
    if (!model || seen.has(model.id)) continue;
    seen.add(model.id);
    models.push(model);
  }
  if (!models.length) throw new Error("模型接口返回成功，但没有可识别的模型");
  return models;
}

function normalizedModelId(id) {
  return String(id || "")
    .trim()
    .toLowerCase()
    .replace(/^models\//, "")
    .replace(/-(?:19|20)\d{6}$/, "")
    .replace(/-(?:19|20)\d{2}-\d{2}-\d{2}$/, "");
}

/**
 * 同一模型在不同目录里的 ID 写法各异（moonshot/kimi-k3.1-pro、Kimi-K3.1-Pro、claude-sonnet-4.6 vs 4-6），
 * 逐级放宽：exact → 去日期 → 去厂商前缀 → 分隔符无关。
 */
function modelIdKeys(id) {
  const exact = String(id || "").trim().toLowerCase();
  const normalized = normalizedModelId(id);
  const base = normalized.slice(normalized.lastIndexOf("/") + 1);
  return { exact, normalized, base, loose: base.replace(/[._\s]+/g, "-") };
}

function hostOf(value) {
  try { return new URL(String(value || "")).hostname.toLowerCase(); } catch { return ""; }
}

const LOCAL_HOST = /^(?:localhost|127\.|0\.0\.0\.0$|\[?::1\]?$)/;

/** 用户 Base URL 与目录条目的官方接口同域：最可靠的「就是这家供应商」信号 */
function sameHost(a, b) {
  if (!a || !b || LOCAL_HOST.test(a) || LOCAL_HOST.test(b)) return false;
  return a === b || a.endsWith(`.${b}`) || b.endsWith(`.${a}`);
}

function providerHints(config, modelId) {
  const host = hostOf(config.baseUrl);
  const id = modelIdKeys(modelId).base;
  const hints = [];
  const add = (...values) => values.forEach((value) => value && !hints.includes(value) && hints.push(value));
  if (/openrouter/.test(host)) add("openrouter");
  if (/anthropic/.test(host)) add("anthropic");
  if (/openai/.test(host)) add("openai", "openai-codex");
  if (/google|generativelanguage/.test(host)) add("google");
  for (const provider of ["deepseek", "groq", "fireworks", "together", "mistral", "cerebras", "nvidia", "minimax", "moonshotai", "xai", "zai"]) {
    if (host.includes(provider)) add(provider);
  }
  if (/^claude[-/:]/.test(id)) add("anthropic");
  else if (/^(gemini|gemma)[-/:]/.test(id)) add("google");
  else if (/^(gpt|chatgpt|o[134])[-/:.]/.test(id)) add("openai", "openai-codex");
  else if (/^deepseek[-/:]/.test(id)) add("deepseek");
  else if (/^grok[-/:]/.test(id)) add("xai");
  else if (/^(mistral|codestral)[-/:]/.test(id)) add("mistral");
  else if (/^kimi[-/:]/.test(id)) add("moonshotai", "moonshotai-cn");
  else if (/^glm[-/:]/.test(id)) add("zai", "zhipuai");
  else if (/^(qwen|qwq)/.test(id)) add("alibaba", "alibaba-cn");
  else if (/^minimax[-/:]/.test(id)) add("minimax", "minimax-cn");
  else if (/^mimo[-/:]/.test(id)) add("xiaomi");
  if (config.api === "anthropic-messages") add("anthropic");
  if (config.api === "google-generative-ai") add("google");
  return hints;
}

const squash = (value) => String(value || "").toLowerCase().replace(/[^a-z0-9]/g, "");

/** models.dev 的 canonical_model_id 前缀即模型出品方（moonshotai/kimi-k3.1-pro → moonshotai），取多数票 */
function modelCreator(items) {
  const votes = new Map();
  for (const { candidate } of items) {
    const prefix = typeof candidate.canonicalId === "string" ? candidate.canonicalId.split("/")[0] : "";
    if (squash(prefix).length >= 3) votes.set(squash(prefix), (votes.get(squash(prefix)) || 0) + 1);
  }
  return [...votes].sort((a, b) => b[1] - a[1])[0]?.[0] || "";
}

const catalogIndexes = new WeakMap();

function catalogIndex(catalog) {
  let index = catalogIndexes.get(catalog);
  if (index) return index;
  index = { base: new Map(), loose: new Map() };
  for (const candidate of catalog) {
    if (!candidate || typeof candidate.id !== "string" || !candidate.id.trim()) continue;
    const item = { candidate, keys: modelIdKeys(candidate.id), host: hostOf(candidate.baseUrl) };
    for (const kind of ["base", "loose"]) {
      if (!index[kind].has(item.keys[kind])) index[kind].set(item.keys[kind], []);
      index[kind].get(item.keys[kind]).push(item);
    }
  }
  catalogIndexes.set(catalog, index);
  return index;
}

function scoreCandidate(item, target, context) {
  const { candidate, keys } = item;
  let score = 10;
  if (keys.exact === target.exact) score = 50;
  else if (keys.normalized === target.normalized) score = 40;
  else if (keys.base === target.base) score = 30;
  const hostMatch = Boolean(context.host && sameHost(item.host, context.host));
  if (hostMatch) score += 100;
  const hintIndex = context.hints.indexOf(candidate.provider);
  if (hintIndex >= 0) score += 40 - Math.min(hintIndex, 5) * 4;
  const provider = squash(candidate.provider);
  const isCreator = Boolean(context.creator && provider.startsWith(context.creator));
  if (isCreator) score += provider === context.creator ? 45 : 40;
  if (candidate.api && candidate.api === context.api) score += 12;
  if (candidate.source !== "models.dev") score += 6; // 内置目录经 pi 校验（compat/思考映射），同分优先
  if (candidate.deprecated) score -= 10;
  // trusted：与用户同域或模型出品方本家，其 compat 才可借用（聚合商的 thinkingFormat 等不能套到别家）
  return { score, trusted: hostMatch || hintIndex >= 0 || isCreator };
}

function rankCandidates(catalog, config, modelId) {
  const index = catalogIndex(catalog);
  const target = modelIdKeys(modelId);
  const items = index.base.get(target.base) || index.loose.get(target.loose) || [];
  if (!items.length) return [];
  const context = {
    host: hostOf(config.baseUrl),
    hints: providerHints(config, modelId),
    creator: modelCreator(items),
    api: config.api,
  };
  return items
    .map((item, order) => ({ ...item, order, ...scoreCandidate(item, target, context) }))
    .sort((a, b) => b.score - a.score || a.order - b.order);
}

function pickCatalogFields(ranked, config) {
  const best = ranked[0].candidate;
  const picked = {};
  for (const field of MODEL_FIELDS) {
    if (field === "compat") continue;
    let value = best[field];
    if (value === undefined && FALLBACK_FIELDS.has(field)) {
      value = ranked.find(({ candidate }) => candidate[field] !== undefined)?.candidate[field];
    }
    if (value !== undefined) picked[field] = value;
  }
  if (picked.reasoning === false) delete picked.thinkingLevelMap;
  // compat 只对同一种 API 协议有意义，跨协议（如 openai-completions 的 thinkingFormat）套用只会出错
  const compatSource = ranked.find((item, index) =>
    item.candidate.compat && item.candidate.api && item.candidate.api === config.api && (index === 0 || item.trusted)
  );
  if (compatSource) picked.compat = compatSource.candidate.compat;
  return picked;
}

function enrichFromCatalog(models, config, catalog, { overwrite = false } = {}) {
  let enrichedCount = 0;
  const matches = [];
  const result = models.map((source) => {
    const model = structuredClone(source);
    const ranked = rankCandidates(catalog || [], config || {}, model.id);
    const best = ranked[0]?.candidate;
    matches.push(best ? { id: best.id, provider: best.provider || "", source: best.source || "bundled" } : null);
    if (best) {
      for (const [field, value] of Object.entries(pickCatalogFields(ranked, config || {}))) {
        if (!overwrite && model[field] !== undefined) continue;
        model[field] = structuredClone(value);
        enrichedCount += 1;
      }
    }
    if (model.reasoning === undefined && /(?:^|[-/:])(reasoner|reasoning|thinking|gpt-5|o[134])(?:[-/:.]|$)/i.test(model.id)) {
      model.reasoning = true;
      enrichedCount += 1;
    }
    return model;
  });
  return { models: result, enrichedCount, matches };
}

function perMillionPrice(value) {
  const number = Number(value);
  return value != null && value !== "" && Number.isFinite(number) && number >= 0
    ? Math.round(number * 1e12) / 1e12
    : undefined;
}

/**
 * models.dev reasoning_options → pi thinkingLevelMap。
 * pi 语义：null = 该级别不可用；xhigh/max 必须显式映射才开放；off 未映射时由 pi 用自身思考格式关闭。
 */
function thinkingMapFromOptions(options) {
  if (!Array.isArray(options)) return undefined;
  const effort = options.find((option) => option && option.type === "effort" && Array.isArray(option.values) && option.values.length);
  if (!effort) return undefined;
  const values = new Set(effort.values.map((value) => String(value).toLowerCase()));
  const map = {};
  if (values.has("none")) map.off = "none";
  else if (values.has("off")) map.off = "off";
  else if (!options.some((option) => option && option.type === "toggle")) map.off = null; // 常开推理，无法关闭
  for (const level of PI_THINKING_LEVELS) map[level] = values.has(level) ? level : null;
  return map;
}

function modelsDevCandidate(provider, baseUrl, key, entry) {
  if (!entry || typeof entry !== "object") return null;
  const id = String(entry.id || key || "").trim();
  if (!id) return null;
  const candidate = { id, provider, source: "models.dev" };
  if (baseUrl) candidate.baseUrl = baseUrl;
  if (typeof entry.canonical_model_id === "string" && entry.canonical_model_id) candidate.canonicalId = entry.canonical_model_id;
  if (entry.status === "deprecated") candidate.deprecated = true;
  const name = typeof entry.name === "string" ? entry.name.trim() : "";
  if (name && name !== id) candidate.name = name;
  if (typeof entry.reasoning === "boolean") candidate.reasoning = entry.reasoning;
  if (candidate.reasoning) {
    const map = thinkingMapFromOptions(entry.reasoning_options);
    if (map) candidate.thinkingLevelMap = map;
  }
  const inputs = entry.modalities?.input;
  if (Array.isArray(inputs)) candidate.input = inputs.some((item) => /image/i.test(String(item))) ? ["text", "image"] : ["text"];
  const outputs = entry.modalities?.output;
  if (Array.isArray(outputs) && outputs.some((item) => /image/i.test(String(item)))) candidate.imageGeneration = true;
  if (entry.cost && typeof entry.cost === "object") {
    const cost = {
      input: perMillionPrice(entry.cost.input),
      output: perMillionPrice(entry.cost.output),
      cacheRead: perMillionPrice(entry.cost.cache_read) ?? 0,
      cacheWrite: perMillionPrice(entry.cost.cache_write) ?? 0,
    };
    if (cost.input !== undefined && cost.output !== undefined) candidate.cost = cost;
  }
  const contextWindow = positiveNumber(entry.limit?.context);
  const maxTokens = positiveNumber(entry.limit?.output);
  if (contextWindow) candidate.contextWindow = contextWindow;
  if (maxTokens) candidate.maxTokens = maxTokens;
  return candidate;
}

/** models.dev api.json（{ provider: { api, models: { id: entry } } }）→ 与内置目录同形的候选列表 */
function modelsDevCatalog(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw new Error("models.dev 数据格式无效");
  const catalog = [];
  for (const [providerKey, provider] of Object.entries(payload)) {
    if (!provider || typeof provider !== "object" || !provider.models || typeof provider.models !== "object") continue;
    const providerId = String(provider.id || providerKey);
    const baseUrl = typeof provider.api === "string" ? provider.api : "";
    for (const [modelKey, entry] of Object.entries(provider.models)) {
      const candidate = modelsDevCandidate(providerId, baseUrl, modelKey, entry);
      if (candidate) catalog.push(candidate);
    }
  }
  if (!catalog.length) throw new Error("models.dev 数据中没有可识别的模型");
  return catalog;
}

/** 内置生图模型（type: "image" / output 含 image）补上应用侧的 imageGeneration 标记 */
function withImageGenerationFlag(entry) {
  if (!entry || entry.imageGeneration !== undefined) return entry;
  const output = Array.isArray(entry.output) ? entry.output : [];
  return entry.type === "image" || output.includes("image") ? { ...entry, imageGeneration: true } : entry;
}

function parseTomlScalar(raw) {
  const value = raw.trim();
  if (value.startsWith('"') && value.endsWith('"')) {
    try { return JSON.parse(value); } catch { return value.slice(1, -1); }
  }
  if (value.startsWith("'") && value.endsWith("'")) return value.slice(1, -1);
  if (/^(true|false)$/i.test(value)) return value.toLowerCase() === "true";
  if (/^[+-]?[\d_]+(?:\.[\d_]+)?$/.test(value)) return Number(value.replaceAll("_", ""));
  return value;
}

function parseTomlAssignments(text) {
  const root = {};
  const sections = new Map();
  let target = root;
  for (const rawLine of String(text || "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const section = /^\[([^\]]+)\]$/.exec(line);
    if (section) {
      const name = section[1].trim();
      if (!sections.has(name)) sections.set(name, {});
      target = sections.get(name);
      continue;
    }
    const assignment = /^([A-Za-z0-9_.-]+)\s*=\s*(.+)$/.exec(line);
    if (assignment) target[assignment[1]] = parseTomlScalar(assignment[2]);
  }
  return { root, sections };
}

function slug(value) {
  const result = String(value || "")
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 72);
  return result || "provider";
}

function uniqueModels(values) {
  const seen = new Set();
  return values
    .map((value) => String(value || "").trim().replace(/^models\//, ""))
    .filter((value) => value && !seen.has(value) && seen.add(value))
    .map((id) => ({ id }));
}

function configuredModels(value) {
  const entries = Array.isArray(value)
    ? value.map((item) => [typeof item === "string" ? item : item?.id, item])
    : Object.entries(value && typeof value === "object" ? value : {});
  const seen = new Set();
  const models = [];
  for (const [rawId, rawConfig] of entries.slice(0, MAX_MODEL_COUNT)) {
    const id = String(rawId || "").trim().replace(/^models\//, "");
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const config = rawConfig && typeof rawConfig === "object" ? rawConfig : {};
    const model = { id };
    if (typeof config.name === "string" && config.name.trim()) model.name = config.name.trim();
    const contextWindow = positiveNumber(config.contextWindow, config.contextLimit, config.limit?.context);
    const maxTokens = positiveNumber(config.maxTokens, config.outputLimit, config.limit?.output);
    if (contextWindow) model.contextWindow = contextWindow;
    if (maxTokens) model.maxTokens = maxTokens;
    if (config.reasoning === true || (config.variants && Object.keys(config.variants).length)) model.reasoning = true;
    const modalities = config.input || config.modalities?.input;
    if (Array.isArray(modalities) && modalities.some((item) => /image/i.test(String(item)))) {
      model.input = ["text", "image"];
    }
    if (config.thinkingLevelMap && typeof config.thinkingLevelMap === "object") {
      model.thinkingLevelMap = structuredClone(config.thinkingLevelMap);
    }
    const cost = modelCost(config);
    if (cost) model.cost = cost;
    models.push(model);
  }
  return models;
}

function stringHeaders(value) {
  return Object.fromEntries(
    Object.entries(value && typeof value === "object" ? value : {})
      .filter(([name, headerValue]) => name.trim() && typeof headerValue === "string")
  );
}

function ccProviderName(row) {
  return String(row.name || row.id || "Provider");
}

function ccProviderMeta(row) {
  if (row.meta && typeof row.meta === "object") return row.meta;
  try { return JSON.parse(row.meta || "{}"); } catch { return {}; }
}

function convertCodexRow(row, settings) {
  const parsed = parseTomlAssignments(settings.config);
  const providerName = String(parsed.root.model_provider || "");
  const section = parsed.sections.get(`model_providers.${providerName}`) || {};
  const baseUrl = section.base_url;
  const models = uniqueModels([parsed.root.model]);
  if (!baseUrl || !models.length) return null;
  const contextWindow = positiveNumber(parsed.root.model_context_window);
  if (contextWindow) models[0].contextWindow = contextWindow;
  return {
    id: `ccswitch-codex-${slug(row.id)}`,
    config: {
      name: ccProviderName(row),
      baseUrl: String(baseUrl),
      api: String(section.wire_api || "").toLowerCase() === "responses" ? "openai-responses" : "openai-completions",
      apiKey: settings.auth?.OPENAI_API_KEY || "",
      models,
    },
  };
}

function convertClaudeRow(row, settings) {
  const env = settings.env && typeof settings.env === "object" ? settings.env : {};
  const meta = ccProviderMeta(row);
  if (["codex_oauth", "github_copilot", "xai_oauth"].includes(meta.providerType)) return null;
  const models = uniqueModels([
    settings.model,
    env.ANTHROPIC_MODEL,
    env.ANTHROPIC_DEFAULT_HAIKU_MODEL,
    env.ANTHROPIC_DEFAULT_SONNET_MODEL,
    env.ANTHROPIC_DEFAULT_OPUS_MODEL,
    env.CLAUDE_CODE_SUBAGENT_MODEL,
  ]);
  const baseUrl = env.ANTHROPIC_BASE_URL;
  if (!baseUrl || !models.length) return null;
  const api = {
    openai_chat: "openai-completions",
    openai_responses: "openai-responses",
  }[meta.apiFormat] || "anthropic-messages";
  return {
    id: `ccswitch-claude-${slug(row.id)}`,
    config: {
      name: ccProviderName(row),
      baseUrl: String(baseUrl),
      api,
      apiKey: env.ANTHROPIC_AUTH_TOKEN || env.ANTHROPIC_API_KEY || "",
      models,
    },
  };
}

function convertGeminiRow(row, settings) {
  const env = settings.env && typeof settings.env === "object" ? settings.env : {};
  const config = settings.config && typeof settings.config === "object" ? settings.config : {};
  const models = uniqueModels([settings.model, env.GEMINI_MODEL, env.GOOGLE_MODEL, config.model]);
  const baseUrl = env.GOOGLE_GEMINI_BASE_URL || env.GEMINI_BASE_URL || env.GOOGLE_API_BASE_URL;
  if (!baseUrl || !models.length) return null;
  return {
    id: `ccswitch-gemini-${slug(row.id)}`,
    config: {
      name: ccProviderName(row),
      baseUrl: String(baseUrl),
      api: "google-generative-ai",
      apiKey: env.GEMINI_API_KEY || env.GOOGLE_API_KEY || "",
      models,
    },
  };
}

function convertOpenCodeRow(row, settings) {
  const options = settings.options && typeof settings.options === "object" ? settings.options : {};
  const api = {
    "@ai-sdk/openai": "openai-responses",
    "@ai-sdk/openai-compatible": "openai-completions",
    "@ai-sdk/anthropic": "anthropic-messages",
    "@ai-sdk/google": "google-generative-ai",
  }[String(settings.npm || "")];
  const baseUrl = options.baseURL || options.baseUrl;
  if (!api || !baseUrl) return null;
  const config = {
    name: ccProviderName(row),
    baseUrl: String(baseUrl),
    api,
    apiKey: typeof options.apiKey === "string" ? options.apiKey : "",
    models: configuredModels(settings.models),
  };
  const headers = stringHeaders(options.headers);
  if (Object.keys(headers).length) config.headers = headers;
  return { id: `ccswitch-opencode-${slug(row.id)}`, config };
}

function convertOpenClawRow(row, settings) {
  const baseUrl = settings.baseUrl || settings.baseURL;
  const allowedApis = new Set(["openai-completions", "openai-responses", "anthropic-messages", "google-generative-ai"]);
  if (!baseUrl || !allowedApis.has(settings.api)) return null;
  const config = {
    name: ccProviderName(row),
    baseUrl: String(baseUrl),
    api: settings.api,
    apiKey: typeof settings.apiKey === "string" ? settings.apiKey : "",
    models: configuredModels(settings.models),
  };
  const headers = stringHeaders(settings.headers);
  if (Object.keys(headers).length) config.headers = headers;
  return { id: `ccswitch-openclaw-${slug(row.id)}`, config };
}

function convertCcSwitchRows(rows) {
  const converted = [];
  for (const row of rows || []) {
    let settings;
    try { settings = JSON.parse(row.settings_config); } catch { continue; }
    let item = null;
    if (row.app_type === "codex") item = convertCodexRow(row, settings);
    else if (row.app_type === "claude") item = convertClaudeRow(row, settings);
    else if (row.app_type === "gemini") item = convertGeminiRow(row, settings);
    else if (row.app_type === "opencode") item = convertOpenCodeRow(row, settings);
    else if (row.app_type === "openclaw") item = convertOpenClawRow(row, settings);
    if (item) {
      const multiplier = Number(row.cost_multiplier);
      item.agent = row.app_type;
      item.costMultiplier = Number.isFinite(multiplier) && multiplier > 0 ? multiplier : 1;
      converted.push(item);
    }
  }
  return converted;
}

function applyCcSwitchPricing(models, pricingRows, multiplier = 1) {
  const exact = new Map();
  const normalized = new Map();
  for (const row of pricingRows || []) {
    const id = String(row.model_id || "").toLowerCase();
    if (!id) continue;
    exact.set(id, row);
    if (!normalized.has(normalizedModelId(id))) normalized.set(normalizedModelId(id), row);
  }
  return models.map((source) => {
    const model = structuredClone(source);
    const row = exact.get(String(model.id).toLowerCase()) || normalized.get(normalizedModelId(model.id));
    if (!row) return model;
    if (!model.name && row.display_name && row.display_name !== model.id) model.name = String(row.display_name);
    if (!model.cost) {
      const values = [
        row.input_cost_per_million,
        row.output_cost_per_million,
        row.cache_read_cost_per_million,
        row.cache_creation_cost_per_million,
      ].map((value) => costNumber(value));
      if (values.every((value) => value !== undefined)) {
        const scaled = values.map((value) => Math.round(value * multiplier * 1e12) / 1e12);
        model.cost = { input: scaled[0], output: scaled[1], cacheRead: scaled[2], cacheWrite: scaled[3] };
      }
    }
    return model;
  });
}

function defaultCcSwitchPath() {
  return process.env.CC_SWITCH_DB_PATH || path.join(os.homedir(), ".cc-switch", "cc-switch.db");
}

function readCcSwitchRows(dbPath = defaultCcSwitchPath()) {
  if (!fs.existsSync(dbPath)) return { found: false, path: dbPath, rows: [] };
  let DatabaseSync;
  try {
    ({ DatabaseSync } = require("node:sqlite"));
  } catch {
    throw new Error("当前运行时不支持读取 CC Switch 数据库");
  }
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'providers'").get();
    if (!exists) throw new Error("CC Switch 数据库中没有 providers 表");
    const columns = new Set(db.prepare("PRAGMA table_info(providers)").all().map((column) => column.name));
    const metaSelect = columns.has("meta") ? "meta" : "'{}' AS meta";
    const multiplierSelect = columns.has("cost_multiplier") ? "cost_multiplier" : "'1' AS cost_multiplier";
    const rows = db.prepare(
      `SELECT id, app_type, name, settings_config, ${metaSelect}, ${multiplierSelect} FROM providers WHERE app_type IN ('claude', 'codex', 'gemini', 'opencode', 'openclaw') ORDER BY app_type, id`
    ).all();
    const pricingColumns = new Set(db.prepare("PRAGMA table_info(model_pricing)").all().map((column) => column.name));
    const requiredPricingColumns = [
      "model_id", "display_name", "input_cost_per_million", "output_cost_per_million",
      "cache_read_cost_per_million", "cache_creation_cost_per_million",
    ];
    const pricing = requiredPricingColumns.every((column) => pricingColumns.has(column))
      ? db.prepare(
        "SELECT model_id, display_name, input_cost_per_million, output_cost_per_million, cache_read_cost_per_million, cache_creation_cost_per_million FROM model_pricing LIMIT 10000"
      ).all()
      : [];
    return { found: true, path: dbPath, rows, pricing };
  } finally {
    db.close();
  }
}

const OPENCODE_GO = {
  providerId: "opencode-go",
  name: "OpenCode Go",
  authUrl: "https://opencode.ai/auth",
  baseUrl: "https://opencode.ai/zen/go/v1",
  validationModel: "deepseek-v4-flash",
};

/**
 * 校验 OpenCode Go API Key：发一次 1-token 的最小 chat 请求。
 * 返回 { valid, status, detail, unreachable }；网络不可达时 valid=false 且 unreachable=true（不阻断保存）。
 */
async function checkOpenCodeGoKey(apiKey, { fetch, timeoutMs } = {}) {
  const request = fetch || global.fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs || 15000);
  try {
    const response = await request(`${OPENCODE_GO.baseUrl}/chat/completions`, {
      method: "POST",
      headers: withOpenCodeSessionHeaders(`${OPENCODE_GO.baseUrl}/chat/completions`, {
        "content-type": "application/json",
        authorization: `Bearer ${String(apiKey || "").trim()}`,
      }),
      body: JSON.stringify({
        model: OPENCODE_GO.validationModel,
        messages: [{ role: "user", content: "ping" }],
        max_tokens: 1,
      }),
      signal: controller.signal,
    });
    if (response.ok) return { valid: true };
    let detail = "";
    try {
      const parsed = JSON.parse(await response.text());
      detail = parsed?.error?.message || parsed?.message || "";
    } catch {
      /* 非 JSON 错误体忽略 */
    }
    return { valid: false, status: response.status, detail: String(detail || "").slice(0, 240) };
  } catch (error) {
    return {
      valid: false,
      unreachable: true,
      detail: error && error.name === "AbortError" ? "连接超时" : String((error && error.message) || error),
    };
  } finally {
    clearTimeout(timer);
  }
}

class ProviderAutomation {
  constructor(options = {}) {
    this.fetchImpl = options.fetch || null;
    this.env = options.env || process.env;
    this.timeoutMs = options.timeoutMs || DEFAULT_TIMEOUT_MS;
    this.catalogLoader = options.catalogLoader || null;
    this.catalogFile = options.catalogFile || path.join(
      bundledRuntimeDir(options.appRoot || path.join(__dirname, "..", ".."), "pi"),
      "node_modules", "@earendil-works", "pi-ai", "dist", "models.generated.js"
    );
    this.ccSwitchDbPath = options.ccSwitchDbPath;
    this.catalogPromise = null;
    // remoteCatalogLoader：false 关闭在线目录；函数则替代默认的 models.dev 下载（测试用）
    this.remoteCatalogLoader = options.remoteCatalogLoader ?? null;
    this.remoteCatalogUrl = options.remoteCatalogUrl || MODELS_DEV_URL;
    this.remoteTimeoutMs = options.remoteTimeoutMs || REMOTE_CATALOG_TIMEOUT_MS;
    this.cacheDir = options.cacheDir || "";
    this.now = options.now || Date.now;
    this.remoteCatalog = null;
    this.remoteCacheLoaded = false;
    this.remotePromise = null;
    this.remoteFailedAt = -Infinity;
    this.remoteError = "";
    this.mergedCatalog = null;
  }

  // 惰性取全局 fetch：系统代理在 app ready 后才替换 globalThis.fetch，构造时捕获会永远直连
  get fetch() {
    return this.fetchImpl || globalThis.fetch;
  }

  async loadCatalog() {
    if (!this.catalogPromise) {
      this.catalogPromise = (async () => {
        if (this.catalogLoader) return (await this.catalogLoader()).map(withImageGenerationFlag);
        const catalogEntry = path.join(path.dirname(this.catalogFile), "providers", "all.js");
        const module = await import(pathToFileURL(catalogEntry).href);
        // 新版 pi-ai 的 getAllBuiltinModels(provider) 不传参返回空数组，必须逐供应商展开
        const providers = typeof module.getBuiltinProviders === "function" ? module.getBuiltinProviders() : [];
        const models = providers.length
          ? providers.flatMap((provider) => module.getAllBuiltinModels(provider))
          : module.getAllBuiltinModels();
        return models.map(withImageGenerationFlag);
      })().catch((error) => {
        this.catalogPromise = null;
        throw error;
      });
    }
    return this.catalogPromise;
  }

  remoteCachePath() {
    return this.cacheDir ? path.join(this.cacheDir, REMOTE_CATALOG_FILE) : "";
  }

  async readRemoteCache() {
    const file = this.remoteCachePath();
    if (!file) return null;
    try {
      const data = JSON.parse(await fs.promises.readFile(file, "utf8"));
      if (data?.version !== REMOTE_CATALOG_VERSION || data.url !== this.remoteCatalogUrl) return null;
      if (!Number.isFinite(data.fetchedAt) || !Array.isArray(data.catalog) || !data.catalog.length) return null;
      return { fetchedAt: data.fetchedAt, catalog: data.catalog };
    } catch {
      return null;
    }
  }

  async writeRemoteCache(entry) {
    const file = this.remoteCachePath();
    if (!file) return;
    const temp = `${file}.${process.pid}.tmp`;
    try {
      await fs.promises.mkdir(path.dirname(file), { recursive: true });
      const body = { version: REMOTE_CATALOG_VERSION, url: this.remoteCatalogUrl, ...entry };
      await fs.promises.writeFile(temp, JSON.stringify(body));
      await fs.promises.rename(temp, file);
    } catch {
      await fs.promises.rm(temp, { force: true }).catch(() => {});
    }
  }

  async downloadModelsDev() {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.remoteTimeoutMs);
    try {
      const response = await this.fetch(this.remoteCatalogUrl, {
        method: "GET",
        headers: { accept: "application/json" },
        signal: controller.signal,
      });
      if (!response.ok) throw new Error(`models.dev 返回 HTTP ${response.status}`);
      const text = await response.text();
      if (Buffer.byteLength(text) > REMOTE_CATALOG_MAX_BYTES) throw new Error("models.dev 数据过大，已停止读取");
      return modelsDevCatalog(JSON.parse(text));
    } catch (error) {
      if (error && error.name === "AbortError") throw new Error("获取 models.dev 模型库超时");
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  refreshRemoteCatalog() {
    if (this.remotePromise) return this.remotePromise;
    // 失败后退避一段时间，避免离线时每次点击都卡满超时
    if (this.now() - this.remoteFailedAt < REMOTE_CATALOG_RETRY_MS) {
      return Promise.resolve(this.remoteCatalog?.catalog || []);
    }
    this.remotePromise = (async () => {
      try {
        const catalog = this.remoteCatalogLoader ? await this.remoteCatalogLoader() : await this.downloadModelsDev();
        if (!Array.isArray(catalog) || !catalog.length) throw new Error("在线模型库为空");
        this.remoteCatalog = { fetchedAt: this.now(), catalog };
        this.remoteError = "";
        await this.writeRemoteCache(this.remoteCatalog);
      } catch (error) {
        this.remoteFailedAt = this.now();
        this.remoteError = errorText(error);
      } finally {
        this.remotePromise = null;
      }
      return this.remoteCatalog?.catalog || [];
    })();
    return this.remotePromise;
  }

  /** 在线目录：24h 内用缓存；过期先用旧缓存并后台刷新；无缓存才等待下载。永不抛错。 */
  async loadRemoteCatalog() {
    if (this.remoteCatalogLoader === false) return [];
    if (!this.remoteCacheLoaded) {
      this.remoteCacheLoaded = true;
      this.remoteCatalog = this.remoteCatalog || await this.readRemoteCache();
    }
    const cached = this.remoteCatalog;
    if (cached && this.now() - cached.fetchedAt < REMOTE_CATALOG_TTL_MS) return cached.catalog;
    const refresh = this.refreshRemoteCatalog();
    return cached ? cached.catalog : refresh;
  }

  async enrichModels(config, models, options) {
    let bundledError = null;
    const [bundled, remote] = await Promise.all([
      this.loadCatalog().catch((error) => {
        bundledError = error;
        return [];
      }),
      this.loadRemoteCatalog(),
    ]);
    if (bundledError && !remote.length) throw bundledError;
    const merged = this.mergedCatalog;
    if (!merged || merged.bundled !== bundled || merged.remote !== remote) {
      this.mergedCatalog = { bundled, remote, catalog: bundled.concat(remote) };
    }
    const result = enrichFromCatalog(models, config, this.mergedCatalog.catalog, options);
    if (!remote.length && this.remoteError) result.catalogWarning = `models.dev 在线模型库不可用：${this.remoteError}`;
    return result;
  }

  /** 依次请求候选的模型列表地址，返回第一个成功的 JSON；404/405 换下一个地址。 */
  async fetchModelsPayload(config, timeoutMs = this.timeoutMs) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const urls = discoveryUrls(config.baseUrl, config.api);
      for (let index = 0; index < urls.length; index++) {
        const response = await this.fetch(urls[index], {
          method: "GET",
          headers: withOpenCodeSessionHeaders(urls[index], resolvedHeaders(config, this.env)),
          signal: controller.signal,
        });
        try {
          return await responseJson(response);
        } catch (error) {
          if (index === urls.length - 1 || ![404, 405].includes(error.status)) throw error;
        }
      }
      throw new Error("没有可用的模型列表地址");
    } catch (error) {
      if (error && error.name === "AbortError") {
        const timeout = new Error("获取模型超时，请检查 Base URL 或网络连接");
        timeout.timeout = true;
        throw timeout;
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  async discoverModels(config) {
    const discovered = normalizeDiscoveryPayload(await this.fetchModelsPayload(config));
    const enriched = await this.enrichModels(config, discovered);
    return { ...enriched, discoveredCount: discovered.length };
  }

  /**
   * 只给地址和 Key 时自动识别接口类型：按地址线索排出候选，逐个获取模型列表，第一个成功的就是答案。
   * 网络不通时不再换类型重试（每种都会同样超时）；全部失败时优先报告鉴权错误。
   */
  async detectProvider(config) {
    const baseUrl = normalizeBaseUrl(withUrlScheme(config.baseUrl));
    let authError = null;
    let lastError = null;
    for (const api of apiCandidates(baseUrl, config.api)) {
      try {
        const result = await this.discoverModels({ ...config, baseUrl, api });
        return { ...result, api, baseUrl };
      } catch (error) {
        if (!error || !error.status) throw error;
        if ([401, 403].includes(error.status)) authError = authError || error;
        lastError = error;
      }
    }
    if (authError) throw new Error(`API Key 无效或没有权限（HTTP ${authError.status}）`);
    throw lastError || new Error("无法识别接口类型");
  }

  /** 轻量连通性检测：只请求模型列表并计数，不补全元数据。永不抛错。 */
  async probeProvider(config) {
    const started = Date.now();
    try {
      const models = normalizeDiscoveryPayload(await this.fetchModelsPayload(config, PROBE_TIMEOUT_MS));
      return { state: "ok", latencyMs: Date.now() - started, modelCount: models.length };
    } catch (error) {
      const status = error && error.status;
      const detail = errorText(error).slice(0, 240);
      if (status === 401 || status === 403) return { state: "auth", status, error: detail };
      if (status === 404 || status === 405) return { state: "unknown", status, error: "该接口不提供模型列表，无法自动检测" };
      if (status) return { state: "error", status, error: detail };
      if (/环境变量|命令型密钥|Base URL/.test(detail)) return { state: "skipped", error: detail };
      return { state: "offline", error: error && error.timeout ? "连接超时" : detail };
    }
  }

  scanCcSwitch() {
    const source = readCcSwitchRows(this.ccSwitchDbPath || defaultCcSwitchPath());
    if (!source.found) return { found: false, candidates: [], skipped: 0, path: source.path };
    const converted = convertCcSwitchRows(source.rows);
    return {
      found: true,
      candidates: converted.map((item) => ({
        id: item.id,
        agent: item.agent,
        name: item.config.name,
        baseUrl: item.config.baseUrl,
        modelCount: item.config.models.length,
      })),
      skipped: source.rows.length - converted.length,
      path: source.path,
    };
  }

  async importCcSwitch(modelsStore, selectedIds) {
    if (selectedIds !== undefined && !Array.isArray(selectedIds)) throw new TypeError("CC Switch 导入项格式无效");
    const source = readCcSwitchRows(this.ccSwitchDbPath || defaultCcSwitchPath());
    if (!source.found) return { found: false, imported: 0, skipped: 0, names: [], path: source.path };
    const allConverted = convertCcSwitchRows(source.rows);
    const selected = selectedIds === undefined ? null : new Set(selectedIds.filter((id) => typeof id === "string"));
    const converted = selected ? allConverted.filter((item) => selected.has(item.id)) : allConverted;
    const providers = {};
    for (const item of converted) {
      const pricedModels = applyCcSwitchPricing(item.config.models, source.pricing, item.costMultiplier);
      const enriched = await this.enrichModels(item.config, pricedModels);
      providers[item.id] = { ...item.config, models: enriched.models };
    }
    if (Object.keys(providers).length) modelsStore.saveProviders(providers);
    return {
      found: true,
      imported: Object.keys(providers).length,
      skipped: source.rows.length - allConverted.length,
      names: Object.values(providers).map((provider) => provider.name),
      path: source.path,
    };
  }
}

module.exports = {
  OPENCODE_GO,
  ProviderAutomation,
  apiCandidates,
  applyCcSwitchPricing,
  checkOpenCodeGoKey,
  convertCcSwitchRows,
  discoveryUrls,
  enrichFromCatalog,
  modelsDevCatalog,
  normalizeDiscoveryPayload,
  parseTomlAssignments,
  readCcSwitchRows,
  resolveConfigValue,
  resolvedHeaders,
  thinkingMapFromOptions,
  withUrlScheme,
};
