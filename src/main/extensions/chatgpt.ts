import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { builtinProviders, getBuiltinModel } from "@earendil-works/pi-ai/providers/all";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { createChatGPTStore, PROVIDER, RESOURCE, toModel } from "../chatgpt-account.js";
import { normalizeServiceTier, repriceUsage, resolveServiceTier } from "../usage-records.js";

type Json = Record<string, any>;

// https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations
function subscriptionPayload(raw: Json, model: string, tier: string | null) {
  if (!Array.isArray(raw.input)) throw new Error("ChatGPT 请求缺少对话内容。");
  const body: Json = { ...raw, model, stream: true, store: false };
  for (const key of ["background", "conversation", "max_output_tokens", "max_tool_calls", "metadata", "moderation",
    "multi_agent", "prompt", "prompt_cache_retention", "prompt_cache_options", "previous_response_id", "safety_identifier",
    "temperature", "top_logprobs", "top_p", "truncation", "user", "service_tier"]) delete body[key];
  body.input = raw.input.map((item: Json) => item.role === "system" ? { ...item, role: "developer" } : item);
  if (body.tools?.length) {
    body.input.unshift({ type: "additional_tools", role: "developer", tools: body.tools });
    delete body.tools;
  }
  if (tier) body.service_tier = tier;
  return body;
}

export default function chatGPT(pi: ExtensionAPI) {
  const providers = builtinProviders();
  // Disable the obsolete client only in the desktop runtime. Leave Pi CLI credentials intact.
  const legacy = providers.find(p => p.id === "openai-codex");
  if (legacy) pi.registerProvider({ ...legacy, auth: {}, getModels: () => [], getAllModels: () => [] });
  const openai = providers.find(p => p.id === "openai");
  if (!openai) throw new Error("请更新 Pi 内核以使用 ChatGPT。");
  const db = createChatGPTStore(getAgentDir());
  const current = db.current();
  if (!current) return;
  const accountId = current.id;
  const models = current.models.map((r: Json) => toModel(r, getBuiltinModel("openai", r.id)));
  // No credential is embedded in a model, settings, runtime options, or a renderer-facing event.
  function stream(run: typeof openai.streamSimple, model: any, context: any, options: Json = {}) {
    const output = createAssistantMessageEventStream();
    void (async () => {
      try {
        const account = await db.access(options.signal, accountId);
        const row = account.models.find((r: Json) => r.id === model.id);
        if (!row) throw new Error("当前 ChatGPT 账号未提供此模型，请刷新后重新选择。");
        const tier = account.fast ? row.fastTier : null;
        const requestModel = { ...toModel(row, getBuiltinModel("openai", row.id)), provider: "openai" };
        const transcript = { ...context, messages: context.messages.map((m: Json) =>
          m.role === "assistant" && m.provider === PROVIDER ? { ...m, provider: "openai" } : m) };
        let returned: string | null = null;
        const upstream = run(requestModel, transcript, {
          ...options, apiKey: account.tokens.access, headers: undefined,
          onPayload: async (payload, m) => subscriptionPayload(await options.onPayload?.(payload, m) ?? payload, model.id, tier),
          onProviderStreamEvent: async (event: any, m) => {
            if (["response.completed", "response.done", "response.incomplete", "response.failed"].includes(event.type)) {
              returned = normalizeServiceTier(event.response?.service_tier);
            }
            await options.onProviderStreamEvent?.(event, m);
          },
        });
        for await (const event of upstream) {
          const message = event.type === "done" ? event.message : event.type === "error" ? event.error : event.partial;
          if (message) message.provider = PROVIDER;
          if (event.type === "done" || event.type === "error") {
            const requested = tier || "default";
            message.usage = { ...message.usage, ...repriceUsage({ ...message.usage,
              requestedServiceTier: requested, serviceTier: resolveServiceTier(returned, requested),
              tierSource: returned ? "response" : "settings" }, model.cost, message.timestamp, PROVIDER, model.id) };
          }
          output.push(event);
        }
      } catch (e) {
        output.push({ type: "error", reason: options.signal?.aborted ? "aborted" : "error", error: {
          role: "assistant", provider: PROVIDER, model: model.id, api: model.api, content: [],
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          stopReason: options.signal?.aborted ? "aborted" : "error", timestamp: Date.now(),
          errorMessage: e instanceof Error ? e.message : "ChatGPT 请求失败",
        } });
      } finally { output.end(); }
    })();
    return output;
  }
  pi.registerProvider({
    id: PROVIDER, name: "ChatGPT", baseUrl: RESOURCE,
    auth: { apiKey: { name: "ChatGPT", resolve: async () => db.status().active === accountId
      ? { auth: { baseUrl: RESOURCE }, source: "ChatGPT" } : undefined } },
    getModels: () => models, getAllModels: () => models,
    streamSimple: (m, c, o) => stream(openai.streamSimple, m, c, o),
    stream: (m, c, o) => stream(openai.stream, m, c, o),
  });
}
