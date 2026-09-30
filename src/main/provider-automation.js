"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { pathToFileURL } = require("url");

const MAX_MODEL_COUNT = 2500;
const MAX_RESPONSE_BYTES = 12 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 15000;
// compat 必须带上：Anthropic 的 forceAdaptiveThinking 等兼容标记只存在于目录条目里，
// 丢了会让思考请求退回默认形态（更贵/更容易报错）。
const MODEL_FIELDS = ["name", "reasoning", "thinkingLevelMap", "input", "cost", "contextWindow", "maxTokens", "compat"];

const { withOpenCodeSessionHeaders } = require("./opencode-headers");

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

function discoveryUrl(baseUrl, api) {
  return discoveryUrls(baseUrl, api)[0];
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

function providerHints(config, modelId) {
  const host = (() => {
    try { return new URL(config.baseUrl || "").hostname.toLowerCase(); } catch { return ""; }
  })();
  const id = normalizedModelId(modelId);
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
  if (config.api === "anthropic-messages") add("anthropic");
  if (config.api === "google-generative-ai") add("google");
  return hints;
}

function modelMatchScore(candidate, config, modelId) {
  const exactId = String(modelId).toLowerCase();
  const normalizedId = normalizedModelId(modelId);
  let score = String(candidate.id).toLowerCase() === exactId ? 100 : 0;
  if (normalizedModelId(candidate.id) === normalizedId) score += 45;
  const hints = providerHints(config, modelId);
  const hintIndex = hints.indexOf(candidate.provider);
  if (hintIndex >= 0) score += 40 - Math.min(hintIndex, 5) * 4;
  if (candidate.api === config.api) score += 12;
  return score;
}

function enrichFromCatalog(models, config, catalog, { overwrite = false } = {}) {
  const byExact = new Map();
  const byNormalized = new Map();
  for (const candidate of catalog || []) {
    const exact = String(candidate.id || "").toLowerCase();
    const normalized = normalizedModelId(candidate.id);
    if (!byExact.has(exact)) byExact.set(exact, []);
    if (!byNormalized.has(normalized)) byNormalized.set(normalized, []);
    byExact.get(exact).push(candidate);
    byNormalized.get(normalized).push(candidate);
  }
  let enrichedCount = 0;
  const result = models.map((source) => {
    const model = structuredClone(source);
    const candidates = byExact.get(String(model.id).toLowerCase()) || byNormalized.get(normalizedModelId(model.id)) || [];
    const match = [...candidates].sort((a, b) => modelMatchScore(b, config, model.id) - modelMatchScore(a, config, model.id))[0];
    if (match) {
      for (const field of MODEL_FIELDS) {
        if (match[field] === undefined || (!overwrite && model[field] !== undefined)) continue;
        model[field] = structuredClone(match[field]);
        enrichedCount += 1;
      }
    }
    if (model.reasoning === undefined && /(?:^|[-/:])(reasoner|reasoning|thinking|gpt-5|o[134])(?:[-/:.]|$)/i.test(model.id)) {
      model.reasoning = true;
      enrichedCount += 1;
    }
    return model;
  });
  return { models: result, enrichedCount };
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
    this.fetch = options.fetch || global.fetch;
    this.env = options.env || process.env;
    this.timeoutMs = options.timeoutMs || DEFAULT_TIMEOUT_MS;
    this.catalogLoader = options.catalogLoader || null;
    this.catalogFile = options.catalogFile || path.join(
      options.appRoot || path.join(__dirname, "..", ".."),
      "vendor", "pi", "node_modules", "@earendil-works", "pi-ai", "dist", "models.generated.js"
    );
    this.ccSwitchDbPath = options.ccSwitchDbPath;
    this.catalogPromise = null;
  }

  async loadCatalog() {
    if (!this.catalogPromise) {
      this.catalogPromise = (async () => {
        if (this.catalogLoader) return this.catalogLoader();
        const catalogEntry = path.join(path.dirname(this.catalogFile), "providers", "all.js");
        const module = await import(pathToFileURL(catalogEntry).href);
        return module.getAllBuiltinModels();
      })().catch((error) => {
        this.catalogPromise = null;
        throw error;
      });
    }
    return this.catalogPromise;
  }

  async enrichModels(config, models, options) {
    const catalog = await this.loadCatalog();
    return enrichFromCatalog(models, config, catalog, options);
  }

  async discoverModels(config) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    let payload;
    try {
      const urls = discoveryUrls(config.baseUrl, config.api);
      for (let index = 0; index < urls.length; index++) {
        const response = await this.fetch(urls[index], {
          method: "GET",
          headers: withOpenCodeSessionHeaders(urls[index], resolvedHeaders(config, this.env)),
          signal: controller.signal,
        });
        try {
          payload = await responseJson(response);
          break;
        } catch (error) {
          if (index === urls.length - 1 || ![404, 405].includes(error.status)) throw error;
        }
      }
    } catch (error) {
      if (error && error.name === "AbortError") throw new Error("获取模型超时，请检查 Base URL 或网络连接");
      throw error;
    } finally {
      clearTimeout(timer);
    }
    const discovered = normalizeDiscoveryPayload(payload);
    const enriched = await this.enrichModels(config, discovered);
    return { ...enriched, discoveredCount: discovered.length };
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
  applyCcSwitchPricing,
  checkOpenCodeGoKey,
  convertCcSwitchRows,
  discoveryUrl,
  discoveryUrls,
  enrichFromCatalog,
  normalizeDiscoveryPayload,
  parseTomlAssignments,
  readCcSwitchRows,
  resolveConfigValue,
  resolvedHeaders,
};
