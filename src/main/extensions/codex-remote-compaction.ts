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
const DEFAULT_BASE_URL = "https://chatgpt.com/backend-api";
const ALLOWED_TOOL_CALL_PROVIDERS = new Set(["openai", CODEX_PROVIDER, "opencode"]);

type JsonObject = Record<string, any>;

export interface RemoteCompactionDetails {
  kind: typeof REMOTE_COMPACTION_KIND;
  version: 1;
  provider: typeof CODEX_PROVIDER;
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
  if (value.provider !== CODEX_PROVIDER || typeof value.model !== "string" || !Array.isArray(value.output)) return false;
  return value.output.every(isObject) && value.output.some((item) => item.type === "compaction");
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

function previousCompaction(event: SessionBeforeCompactEvent): JsonObject | undefined {
  for (let index = event.branchEntries.length - 1; index >= 0; index -= 1) {
    const entry = event.branchEntries[index] as JsonObject;
    if (entry.type === "compaction") return entry;
  }
  return undefined;
}

function previousInput(event: SessionBeforeCompactEvent): JsonObject[] {
  const entry = previousCompaction(event);
  if (isRemoteCompactionDetails(entry?.details)) return entry.details.output;
  if (!event.preparation.previousSummary) return [];
  return [{
    role: "user",
    content: [{
      type: "input_text",
      text: `The conversation history before this point was compacted into the following summary:\n\n<summary>\n${event.preparation.previousSummary}\n</summary>`,
    }],
  }];
}

function buildInput(event: SessionBeforeCompactEvent, model: JsonObject): JsonObject[] {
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
  return [...previousInput(event), ...converted];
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

function findMagicCompaction(ctx: ExtensionContext): JsonObject | undefined {
  if (ctx.model?.provider !== CODEX_PROVIDER || ctx.model.api !== CODEX_API) return undefined;
  const branch = ctx.sessionManager.getBranch();
  for (let index = branch.length - 1; index >= 0; index -= 1) {
    const entry = branch[index];
    if (entry.type !== "compaction") continue;
    return entry.fromHook === true && (entry.details as JsonObject | undefined)?.source === "magic-context"
      ? entry as JsonObject
      : undefined;
  }
  return undefined;
}

function messagesBeforeMagicCompaction(ctx: ExtensionContext, compaction: JsonObject) {
  const entries = ctx.sessionManager.getBranch();
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  const parentEntries = buildContextEntries(entries, compaction.parentId, byId);
  const firstKeptIndex = parentEntries.findIndex((entry) => entry.id === compaction.firstKeptEntryId);
  if (firstKeptIndex < 0) throw new Error("Codex remote compaction boundary is missing from the session branch");
  return parentEntries.slice(0, firstKeptIndex).flatMap(sessionEntryToContextMessages);
}

async function replaceMagicCompaction(pi: ExtensionAPI, ctx: ExtensionContext, payload: JsonObject) {
  const compaction = findMagicCompaction(ctx);
  if (!compaction) return undefined;
  const event = {
    preparation: {
      firstKeptEntryId: compaction.firstKeptEntryId,
      messagesToSummarize: messagesBeforeMagicCompaction(ctx, compaction),
      turnPrefixMessages: [],
      isSplitTurn: false,
      tokensBefore: compaction.tokensBefore,
      previousSummary: undefined,
      fileOps: { read: new Set<string>(), edited: new Set<string>() },
    },
    branchEntries: ctx.sessionManager.getBranch(),
    signal: ctx.signal,
  } as unknown as SessionBeforeCompactEvent;
  const result = await compactWithCodex(pi, event, ctx);
  if (!result) return undefined;
  const input = payload.input as JsonObject[];
  const markerIndex = input.findIndex((item) => JSON.stringify(item).includes(compaction.summary));
  if (markerIndex < 0) throw new Error("Codex Magic Context compaction marker is missing from provider input");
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
    instructions: ctx.getSystemPrompt(),
    input: [...buildInput(event, model), { type: "compaction_trigger" }],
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
  const details: RemoteCompactionDetails = {
    kind: REMOTE_COMPACTION_KIND,
    version: 1,
    provider: CODEX_PROVIDER,
    model: model.id,
    output: result.output,
    ...fileDetails(event),
  };
  return {
    summary: REMOTE_COMPACTION_SUMMARY,
    firstKeptEntryId: event.preparation.firstKeptEntryId,
    tokensBefore: event.preparation.tokensBefore,
    usage: repriceUsage({ ...toUsage(result.usage), serviceTier: resolveServiceTier(result.serviceTier, body.service_tier || "default") }, model.cost, Date.now(), CODEX_PROVIDER),
    details,
  };
}

function firstRemoteCompaction(ctx: ExtensionContext): RemoteCompactionDetails | undefined {
  const first = ctx.sessionManager.buildContextEntries()[0] as JsonObject | undefined;
  return first?.type === "compaction" && isRemoteCompactionDetails(first.details) ? first.details : undefined;
}

export function replayRemoteCompaction(payload: unknown, ctx: ExtensionContext): unknown {
  if (ctx.model?.provider !== CODEX_PROVIDER || ctx.model.api !== CODEX_API || !isObject(payload) || !Array.isArray(payload.input)) return payload;
  const details = firstRemoteCompaction(ctx);
  if (!details) return payload;
  const markerIndex = payload.input.findIndex((item) => JSON.stringify(item).includes(REMOTE_COMPACTION_SUMMARY));
  if (markerIndex < 0) throw new Error("Codex compaction marker is missing from provider input");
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
          serviceTier: resolveServiceTier(responseTier, requestTier) }, model.cost, message.timestamp, CODEX_PROVIDER) };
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
    if (ctx.model?.provider !== CODEX_PROVIDER || ctx.model.api !== CODEX_API) return undefined;
    try {
      const compaction = await compactWithCodex(pi, event, ctx);
      return compaction ? { compaction } : undefined;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      ctx.ui.notify(message, "error");
      return { cancel: true };
    }
  });
  pi.on("before_provider_request", async (event, ctx) => {
    if (ctx.model?.provider !== CODEX_PROVIDER || ctx.model.api !== CODEX_API) return event.payload;
    if (!isObject(event.payload) || !Array.isArray(event.payload.input)) return event.payload;
    try {
      const replaced = await replaceMagicCompaction(pi, ctx, event.payload);
      return applyCodexFastMode((replaced || replayRemoteCompaction(event.payload, ctx)) as JsonObject);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      ctx.ui.notify(message, "error");
      ctx.abort();
      return event.payload;
    }
  });
}
