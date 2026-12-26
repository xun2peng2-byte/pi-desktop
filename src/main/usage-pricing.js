"use strict";

const { COST_KEYS, selectRates } = require("../renderer/provider-cost");

// Public API list prices in USD per million tokens. Subscription quotas are
// deliberately excluded. https://developers.openai.com/api/docs/pricing
// https://platform.claude.com/docs/en/about-claude/pricing
const prices = new Map();
function register(ids, input, output, cacheRead, cacheWrite, options = {}) {
  for (const id of ids.split(" ")) prices.set(id, { rates: { input, output, cacheRead, cacheWrite }, ...options });
}
const openAI = { fast: 2, longThreshold: 272000 };
register("gpt-6.3-astra gpt-6.2-astra", 8, 40, 0.4, 10, openAI);
register("gpt-6.2-sol gpt-6.1-sol", 2, 10, 0.1, 2.5, openAI);
register("gpt-6-astra", 10, 50, 1, 12.5, openAI);
register("gpt-6-sol", 2, 10, 0.2, 2.5, openAI);
register("gpt-5.6 gpt-5.6-sol", 4, 20, 0.4, 5, openAI);
register("gpt-5.6-terra", 2, 12, 0.2, 2.5, openAI);
register("gpt-5.6-luna", 0.2, 1.2, 0.02, 0.25, openAI);
// https://openai.com/api-fast-mode/ — Fast excludes long context for GPT-5.5.
register("gpt-5.5", 5, 30, 0.5, 0, { fast: 2.5, longThreshold: 272000, shortFastOnly: true });
register("gpt-5.4", 2.5, 15, 0.25, 0, { ...openAI, shortFastOnly: true });
register("gpt-5.4-mini", 0.75, 4.5, 0.075, 0, { fast: 2 });
// https://docs.z.ai/guides/overview/pricing
register("glm-5.1 glm-5.2 glm-5.3 glm-5.4", 1.4, 4.4, 0.26, 0);
register("gpt-6.1-terra", 1, 5, 0.05, 1.25, openAI);
register("gpt-6-luna", 0.1, 0.5, 0.01, 0.125, openAI);
register("claude-opus-5-6 claude-opus-5-5", 4, 20, 0.2, 5, { fast: 2 });
register("claude-sonnet-5-6 claude-sonnet-5-5", 2, 10, 0.1, 2.5);
register("claude-sonnet-4-5 claude-sonnet-4-6", 3, 15, 0.3, 3.75);
register("claude-opus-4-5 claude-opus-4-6 claude-opus-4-7 claude-opus-4-8", 5, 25, 0.5, 6.25);

function serviceMode(tier) {
  if (tier === "priority" || tier === "fast") return "fast";
  if (tier === "default" || tier === "standard") return "standard";
  return tier === "flex" || tier === "ultrafast" ? "other" : "unknown";
}

function requestMode(provider, usage) {
  // The legacy ChatGPT backend did not reliably echo the routed tier (openai/codex#14204).
  if (provider === "openai-codex" && usage.requestedServiceTier === "priority" && usage.serviceTier === "default") return "unknown";
  return serviceMode(usage.serviceTier);
}

function modelName(model) {
  return String(model || "").toLowerCase().split("/").pop().replace(/-(?:\d{8}|\d{4}-\d{2}-\d{2})$/, "");
}

function costMultiplier(provider, serviceTier, model) {
  if (serviceMode(serviceTier) !== "fast") return 1;
  const spec = prices.get(modelName(model));
  if (spec) return spec.fast || null;
  // Earlier Pi integrations only supplied a provider. Keep their API estimate
  // distinct from subscription credit consumption.
  return !model && provider === "openai-codex" ? 2 : null;
}

function quoteUsage(usage, provider, model, pricing, timestamp, overrides) {
  const id = modelName(model);
  const spec = prices.get(id);
  const mode = requestMode(provider, usage);
  const configured = selectRates(pricing, timestamp);
  const prompt = usage.input + usage.cacheRead + usage.cacheWrite;
  const longContext = !!spec?.longThreshold && prompt > spec.longThreshold;
  const override = overrides?.get(JSON.stringify([provider, model, mode, longContext]));
  const base = override || configured || spec?.rates;
  const multiplier = override ? 1 : costMultiplier(provider, usage.serviceTier, model);
  const recorded = usage.cost || {};
  const provided = recorded.totalFromProvider === true;
  const unsupported = !override && (mode === "other" || (mode === "fast" && longContext && spec?.shortFastOnly));
  if (provided || !base || !multiplier || unsupported) {
    return { source: provided || recorded.total > 0 ? "recorded" : "missing", cost: recorded, mode,
      multiplier: null, longContext };
  }
  const rates = {};
  const cost = {};
  const hourWrite = Math.max(0, Math.min(usage.cacheWrite, usage.cacheWrite1h || 0));
  for (const key of COST_KEYS) {
    const contextFactor = !override && longContext ? (key === "output" ? 1.5 : 2) : 1;
    rates[key] = base[key] * multiplier * contextFactor;
    // Claude 1h writes cost 2x input, compared to 1.25x for the default 5m.
    const tokens = key === "cacheWrite" ? usage.cacheWrite + hourWrite * 0.6 : usage[key];
    cost[key] = tokens * rates[key] / 1e6;
  }
  cost.total = COST_KEYS.reduce((sum, key) => sum + cost[key], 0);
  return { source: override ? "manual" : configured ? "configured" : "catalog", rates, cost, multiplier, longContext, mode };
}

module.exports = { serviceMode, requestMode, quoteUsage, costMultiplier };
