import { readFileSync } from "node:fs";
import { normalizeServiceTier, repriceUsage, resolveServiceTier } from "../usage-records.js";
import {
  buildContextEntries,
  convertToLlm,
  sessionEntryToContextMessages,
} from "@earendil-works/pi-coding-agent";
import type {
  ExtensionAPI,
  ExtensionContext,
  SessionBeforeCompactEvent,
} from "@earendil-works/pi-coding-agent";
import {
  createAssistantMessageEventStream,
  streamSimpleOpenAICodexResponses as streamCodex,
  convertResponsesMessages,
  convertResponsesTools,
  normalizeContext,
} from "@earendil-works/pi-ai";

export const REMOTE_COMPACTION_KIND = "pi-desktop.codex-remote-compaction";
export const REMOTE_COMPACTION_SUMMARY = "[PI Desktop: OpenAI Codex remote compaction]";

const CODEX_PROVIDER = "openai-codex";
const CODEX_API = "openai-codex-responses";
const RESPONSES_API = "openai-responses";
const RESPONSES_COMPACTION_SUMMARY = "[PI Desktop: OpenAI Responses remote compaction]";
const DEFAULT_BASE_URL = "https://chatgpt.com/backend-api";
const ALLOWED_TOOL_CALL_PROVIDERS = new Set(["openai", CODEX_PROVIDER, "opencode"]);

type JsonObject = Record<string, any>;

export interface RemoteCompactionDetails {
  kind: typeof REMOTE_COMPACTION_KIND;
  version: 1;
  provider: string;
  api?: typeof CODEX_API | typeof RESPONSES_API;
  model: string;
  output: JsonObject[];
  readFiles: string[];
  modifiedFiles: string[];
}

function isObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// 每次请求读取已落盘的设置：Pi 频道无需重启，下一次请求即跟随 Fast 开关。
function applyCodexFastMode(payload: JsonObject): JsonObject {
  const file = process.env.PI_DESKTOP_CODEX_CONFIG_PATH;
  if (!file) return payload;
  let enabled = false;
  try {
    enabled = JSON.parse(readFileSync(file, "utf8")).codexFastMode === true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return enabled ? { ...payload, service_tier: "priority" } : payload;
}

export function isRemoteCompactionDetails(value: unknown): value is RemoteCompactionDetails {
  if (!isObject(value) || value.kind !== REMOTE_COMPACTION_KIND || value.version !== 1) return false;
  if (typeof value.provider !== "string" || typeof value.model !== "string" || !Array.isArray(value.output)) return false;
  if (value.api !== RESPONSES_API && (value.provider !== CODEX_PROVIDER || (value.api !== undefined && value.api !== CODEX_API))) return false;
  return value.output.every(isObject) && value.output.some((item) => item.type === "compaction");
}

function isCodexModel(model: ExtensionContext["model"]) {
  return model?.provider === CODEX_PROVIDER && model.api === CODEX_API;
}

function isResponsesGpt(model: ExtensionContext["model"]) {
  return model?.api === RESPONSES_API && /(?:^|\/)gpt-/i.test(model.id);
}

function checkpointMatches(details: unknown, model: JsonObject): details is RemoteCompactionDetails {
  return isRemoteCompactionDetails(details) && details.provider === model.provider
    && (details.api === RESPONSES_API ? model.api === RESPONSES_API && details.model === model.id : model.api === CODEX_API);
}

function resolveResponsesUrl(baseUrl?: string): string {
  const normalized = (baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, "");
  if (normalized.endsWith("/codex/responses")) return normalized;
  if (normalized.endsWith("/codex")) return `${normalized}/responses`;
  return `${normalized}/codex/responses`;
}

function extractAccountId(token: string): string {
  const payload = token.split(".")[1];
  if (!payload) throw new Error("Codex OAuth token is not a JWT");
  const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  const accountId = claims?.["https://api.openai.com/auth"]?.chatgpt_account_id;
  if (typeof accountId !== "string" || !accountId) throw new Error("Codex OAuth token has no account id");
  return accountId;
}

function activeCompaction(ctx: ExtensionContext) {
  const first = ctx.sessionManager.buildContextEntries()[0];
  return first?.type === "compaction" ? first : undefined;
}

function previousInput(summary: string | undefined, model: JsonObject, entry?: JsonObject): JsonObject[] {
  if (!summary) return [];
  const details = entry?.details;
  if (checkpointMatches(details, model)) return details.output;
  return [{
    role: "user",
    content: [{
      type: "input_text",
      text: `The conversation history before this point was compacted into the following summary:\n\n<summary>\n${summary}\n</summary>`,
    }],
  }];
}

function buildInput(event: SessionBeforeCompactEvent, model: JsonObject, previous?: JsonObject): JsonObject[] {
  const messages = convertToLlm([
    ...event.preparation.messagesToSummarize,
    ...event.preparation.turnPrefixMessages,
  ]);
  const converted = convertResponsesMessages(
    model,
    normalizeContext({ systemPrompt: "", messages }),
    ALLOWED_TOOL_CALL_PROVIDERS,
    { includeSystemPrompt: false },
  ) as JsonObject[];
  return [...previousInput(event.preparation.previousSummary, model, previous), ...converted];
}

function buildTools(pi: ExtensionAPI, model: JsonObject): JsonObject[] {
  const active = new Set(pi.getActiveTools());
  const tools = pi.getAllTools()
    .filter((tool) => active.has(tool.name))
    .map(({ name, description, parameters }) => ({ name, description, parameters }));
  return convertResponsesTools(tools as any, {
    strict: null,
    supportsStrictMode: model.compat?.supportsStrictMode ?? true,
    supportsOpenAIGrammarTools: model.compat?.supportsOpenAIGrammarTools ?? false,
  }) as JsonObject[];
}

function buildReasoning(pi: ExtensionAPI, model: JsonObject): JsonObject | undefined {
  const level = pi.getThinkingLevel();
  if (level === "off") return undefined;
  const effort = model.thinkingLevelMap?.[level] ?? level;
  return effort === null ? undefined : { effort, summary: "auto" };
}

function buildHeaders(apiKey: string, accountId: string, sessionId: string, extra?: JsonObject): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(extra || {})) {
    if (value !== null && value !== undefined) headers.set(name, String(value));
  }
  headers.set("Authorization", `Bearer ${apiKey}`);
  headers.set("chatgpt-account-id", accountId);
  headers.set("originator", "pi");
  headers.set("OpenAI-Beta", "responses=experimental");
  headers.set("x-codex-beta-features", "remote_compaction_v2");
  headers.set("accept", "text/event-stream");
  headers.set("content-type", "application/json");
  headers.set("session-id", sessionId);
  headers.set("x-client-request-id", sessionId);
  return headers;
}

async function parseCompactionResponse(response: Response) {
  const text = await response.text();
  if (!response.ok) throw new Error(`Codex remote compaction failed (${response.status}): ${text}`);
  const output: JsonObject[] = [];
  let usage: JsonObject | undefined;
  let serviceTier: string | null = null;
  let completed = false;
  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith("data:")) continue;
    const data = line.slice(5).trim();
    if (!data || data === "[DONE]") continue;
    let event: JsonObject;
    try {
      event = JSON.parse(data) as JsonObject;
    } catch {
      throw new Error("Codex remote compaction returned invalid SSE JSON");
    }
    if (event.type === "error" || event.type === "response.failed") {
      throw new Error(`Codex remote compaction failed: ${event.error?.message || event.response?.error?.message || data}`);
    }
    if (event.type === "response.output_item.done" && isObject(event.item)) output.push(event.item);
    if (event.type === "response.completed" || event.type === "response.done") {
      completed = true;
      usage = event.response?.usage;
      serviceTier = normalizeServiceTier(event.response?.service_tier);
    }
  }
  if (!completed) throw new Error("Codex remote compaction stream ended before completion");
  if (output.length !== 1 || output[0].type !== "compaction") {
    throw new Error("Codex remote compaction returned no compaction item");
  }
  return { output, usage, serviceTier };
}

function toUsage(raw: JsonObject | undefined) {
  const cached = raw?.input_tokens_details?.cached_tokens || 0;
  const cacheWrite = raw?.input_tokens_details?.cache_write_tokens || 0;
  return {
    input: Math.max(0, (raw?.input_tokens || 0) - cached - cacheWrite),
    output: raw?.output_tokens || 0,
    cacheRead: cached,
    cacheWrite,
    reasoning: raw?.output_tokens_details?.reasoning_tokens || 0,
    totalTokens: raw?.total_tokens || 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

function fileDetails(event: SessionBeforeCompactEvent) {
  const fileOps = event.preparation.fileOps as unknown as { read?: Set<string>; edited?: Set<string> };
  return {
    readFiles: [...(fileOps.read || [])],
    modifiedFiles: [...(fileOps.edited || [])],
  };
}

function entriesBeforeMagicCompaction(ctx: ExtensionContext, compaction: JsonObject) {
  const entries = ctx.sessionManager.getBranch();
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  const parentEntries = buildContextEntries(entries, compaction.parentId, byId);
  const firstKeptIndex = compaction.firstKeptEntryId === compaction.id
    ? parentEntries.length
    : parentEntries.findIndex((entry) => entry.id === compaction.firstKeptEntryId);
  if (firstKeptIndex < 0) throw new Error("Remote compaction boundary is missing from the session branch");
  return parentEntries.slice(0, firstKeptIndex);
}

async function replaceMagicCompaction(pi: ExtensionAPI, ctx: ExtensionContext, payload: JsonObject) {
  const compaction = activeCompaction(ctx);
  if (!compaction?.fromHook || (compaction.details as JsonObject | undefined)?.source !== "magic-context") return undefined;
  const summarized = entriesBeforeMagicCompaction(ctx, compaction);
  const first = summarized[0];
  const previous = first?.type === "compaction" ? first : undefined;
  const event = {
    preparation: {
      firstKeptEntryId: compaction.firstKeptEntryId,
      messagesToSummarize: (previous ? summarized.slice(1) : summarized).flatMap(sessionEntryToContextMessages),
      turnPrefixMessages: [],
      isSplitTurn: false,
      tokensBefore: compaction.tokensBefore,
      previousSummary: previous?.summary,
      fileOps: { read: new Set<string>(), edited: new Set<string>() },
    },
    branchEntries: ctx.sessionManager.getBranch(),
    signal: ctx.signal,
  } as unknown as SessionBeforeCompactEvent;
  const result = await compactRemotely(pi, event, ctx, previous);
  if (!result) return undefined;
  const input = payload.input as JsonObject[];
  const markerIndex = input.findIndex((item) => JSON.stringify(item).includes(compaction.summary));
  if (markerIndex < 0) throw new Error("Magic Context compaction marker is missing from provider input");
  const nextPayload = {
    ...payload,
    input: input.flatMap((item, index) => index === markerIndex ? result.details.output : [item]),
  };
  ctx.sessionManager.appendCompaction(
    result.summary,
    result.firstKeptEntryId,
    result.tokensBefore,
    result.details,
    false,
    result.usage,
  );
  return nextPayload;
}

export async function compactWithCodex(
  pi: ExtensionAPI,
  event: SessionBeforeCompactEvent,
  ctx: ExtensionContext,
  previous?: JsonObject,
) {
  const model = ctx.model as JsonObject | undefined;
  if (!model || model.provider !== CODEX_PROVIDER || model.api !== CODEX_API) return undefined;

  const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model as any);
  if (!auth.ok || !auth.apiKey) throw new Error(auth.ok ? "Codex OAuth credential is empty" : auth.error);
  const sessionId = ctx.sessionManager.getSessionId();
  const body = applyCodexFastMode({
    model: model.id,
    store: false,
    stream: true,
    instructions: compactionInstructions(event, ctx),
    input: [...buildInput(event, model, previous), { type: "compaction_trigger" }],
    tools: buildTools(pi, model),
    tool_choice: "auto",
    parallel_tool_calls: true,
    reasoning: buildReasoning(pi, model),
    prompt_cache_key: sessionId,
    text: { verbosity: "low" },
    include: ["reasoning.encrypted_content"],
  });
  const response = await fetch(resolveResponsesUrl(auth.baseUrl || model.baseUrl), {
    method: "POST",
    headers: buildHeaders(auth.apiKey, extractAccountId(auth.apiKey), sessionId, auth.headers as JsonObject),
    body: JSON.stringify(body),
    signal: event.signal,
  });
  const result = await parseCompactionResponse(response);
  return createCompaction(event, model, result, body.service_tier);
}

function compactionInstructions(event: SessionBeforeCompactEvent, ctx: ExtensionContext) {
  return [ctx.getSystemPrompt(), event.customInstructions].filter(Boolean).join("\n\n");
}

async function compactWithResponses(event: SessionBeforeCompactEvent, ctx: ExtensionContext, previous?: JsonObject) {
  const model = ctx.model!;
  const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
  if (!auth.ok) throw new Error(auth.error);
  const url = new URL(auth.baseUrl || model.baseUrl);
  const path = url.pathname.replace(/\/+$/, "");
  url.pathname = `${path.endsWith("/responses") ? path : `${path}/responses`}/compact`;
  const headers = new Headers({ ...model.headers, ...auth.headers });
  if (auth.apiKey && !headers.has("authorization")) headers.set("Authorization", `Bearer ${auth.apiKey}`);
  headers.set("content-type", "application/json");
  headers.set("accept", "application/json");
  const response = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify({ model: model.id, instructions: compactionInstructions(event, ctx), input: buildInput(event, model, previous) }),
    signal: event.signal,
  });
  if (!response.ok) throw new Error(`OpenAI Responses compaction failed (${response.status}): ${await response.text()}`);
  const result = await response.json() as JsonObject;
  if (!Array.isArray(result?.output) || !result.output.every(isObject) || !result.output.some((item: JsonObject) =>
    item.type === "compaction" && typeof item.encrypted_content === "string" && item.encrypted_content.length > 0)) {
    throw new Error("OpenAI Responses compaction returned no encrypted compaction item");
  }
  return createCompaction(event, model, { output: result.output, usage: result.usage, serviceTier: result.service_tier });
}

function compactRemotely(pi: ExtensionAPI, event: SessionBeforeCompactEvent, ctx: ExtensionContext, previous?: JsonObject) {
  return isResponsesGpt(ctx.model) ? compactWithResponses(event, ctx, previous) : compactWithCodex(pi, event, ctx, previous);
}

function createCompaction(event: SessionBeforeCompactEvent, model: JsonObject, result: JsonObject, requestTier?: string) {
  const details: RemoteCompactionDetails = {
    kind: REMOTE_COMPACTION_KIND,
    version: 1,
    provider: model.provider,
    api: model.api,
    model: model.id,
    output: result.output,
    ...fileDetails(event),
  };
  return {
    summary: model.api === RESPONSES_API ? RESPONSES_COMPACTION_SUMMARY : REMOTE_COMPACTION_SUMMARY,
    firstKeptEntryId: event.preparation.firstKeptEntryId,
    tokensBefore: event.preparation.tokensBefore,
    usage: repriceUsage({ ...toUsage(result.usage), serviceTier: resolveServiceTier(result.serviceTier, requestTier || "default"),
      tierSource: result.serviceTier ? "response" : "settings" }, model.cost, Date.now(), model.provider, model.id),
    details,
  };
}

export function replayRemoteCompaction(payload: unknown, ctx: ExtensionContext): unknown {
  if (!ctx.model || !isObject(payload) || !Array.isArray(payload.input)) return payload;
  const entry = activeCompaction(ctx);
  const details = entry?.details;
  if (!entry || !checkpointMatches(details, ctx.model)) return payload;
  const markerIndex = payload.input.findIndex((item) => JSON.stringify(item).includes(entry.summary));
  if (markerIndex < 0) throw new Error("Remote compaction marker is missing from provider input");
  return {
    ...payload,
    input: payload.input.flatMap((item, index) => index === markerIndex ? details.output : [item]),
  };
}

// 每个流独立保存档位：后台缓存预热/嵌套请求不能串改前台请求的计费状态。
export function streamCodexSubscription(...[model, context, options]: Parameters<typeof streamCodex>) {
  const output = createAssistantMessageEventStream();
  let requestTier: string | null = null;
  let responseTier: string | null = null;
  const upstream = streamCodex(model, context, {
    ...options,
    onPayload: async (payload, requestModel) => {
      const replaced = await options?.onPayload?.(payload, requestModel);
      const body = (replaced ?? payload) as JsonObject;
      requestTier = normalizeServiceTier(body.service_tier) || "default";
      return body;
    },
    onProviderStreamEvent: async (data, requestModel) => {
      if (isObject(data)) responseTier = normalizeServiceTier(data.response?.service_tier) || responseTier;
      await options?.onProviderStreamEvent?.(data, requestModel);
    },
  });
  void (async () => {
    for await (const event of upstream) {
      if (event.type === "done" || event.type === "error") {
        const message = event.type === "done" ? event.message : event.error;
        message.usage = { ...message.usage, ...repriceUsage({ ...message.usage,
          serviceTier: resolveServiceTier(responseTier, requestTier),
          tierSource: responseTier ? "response" : "settings" }, model.cost, message.timestamp, CODEX_PROVIDER, model.id) };
      }
      output.push(event);
    }
    output.end();
  })();
  return output;
}

export default function codexRemoteCompactionExtension(pi: ExtensionAPI) {
  pi.registerProvider(CODEX_PROVIDER, {
    api: CODEX_API,
    streamSimple: (model, context, options) => streamCodexSubscription(model as any, context, options),
  });
  pi.on("session_before_compact", async (event, ctx) => {
    if (!isCodexModel(ctx.model) && !isResponsesGpt(ctx.model)) return undefined;
    try {
      const compaction = await compactRemotely(pi, event, ctx, activeCompaction(ctx));
      return compaction ? { compaction } : undefined;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      ctx.ui.notify(message, "error");
      return { cancel: true };
    }
  });
  pi.on("before_provider_request", async (event, ctx) => {
    const codex = isCodexModel(ctx.model);
    if (!codex && !isResponsesGpt(ctx.model)) return event.payload;
    if (!isObject(event.payload) || !Array.isArray(event.payload.input)) return event.payload;
    try {
      const replaced = await replaceMagicCompaction(pi, ctx, event.payload);
      const payload = replaced || replayRemoteCompaction(event.payload, ctx);
      return codex ? applyCodexFastMode(payload as JsonObject) : payload;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      ctx.ui.notify(message, "error");
      ctx.abort();
      return event.payload;
    }
  });
}
