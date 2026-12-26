import { repriceUsage, resolveServiceTier } from "../usage-records.js";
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
  convertResponsesMessages,
  normalizeContext,
} from "@earendil-works/pi-ai";

export const REMOTE_COMPACTION_KIND = "pi-desktop.codex-remote-compaction";
const RESPONSES_API = "openai-responses";
const RESPONSES_COMPACTION_SUMMARY = "[PI Desktop: OpenAI Responses remote compaction]";
const ALLOWED_TOOL_CALL_PROVIDERS = new Set(["openai", "opencode"]);

type JsonObject = Record<string, any>;

export interface RemoteCompactionDetails {
  kind: typeof REMOTE_COMPACTION_KIND;
  version: 1;
  provider: string;
  api: typeof RESPONSES_API;
  model: string;
  output: JsonObject[];
  readFiles: string[];
  modifiedFiles: string[];
}

function isObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasEncryptedCompaction(output: unknown): boolean {
  return Array.isArray(output) && output.every(isObject) && output.some((item) =>
    item.type === "compaction" && typeof item.encrypted_content === "string" && item.encrypted_content.trim().length > 0);
}

export function isRemoteCompactionDetails(value: unknown): value is RemoteCompactionDetails {
  if (!isObject(value) || value.kind !== REMOTE_COMPACTION_KIND || value.version !== 1) return false;
  if (typeof value.provider !== "string" || typeof value.model !== "string" || !Array.isArray(value.output)) return false;
  if (value.api !== RESPONSES_API) return false;
  return hasEncryptedCompaction(value.output);
}

function isResponsesGpt(model: ExtensionContext["model"]) {
  return model?.provider !== "pi-chatgpt" && model?.api === RESPONSES_API && /(?:^|\/)gpt-/i.test(model.id);
}

function checkpointMatches(details: unknown, model: JsonObject): details is RemoteCompactionDetails {
  return isRemoteCompactionDetails(details) && details.provider === model.provider
    && details.model === model.id;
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

async function replaceMagicCompaction(ctx: ExtensionContext, payload: JsonObject) {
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
  const result = await compactWithResponses(event, ctx, previous);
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
  if (!hasEncryptedCompaction(result?.output)) {
    throw new Error("OpenAI Responses compaction returned no encrypted compaction item");
  }
  return createCompaction(event, model, { output: result.output, usage: result.usage, serviceTier: result.service_tier });
}

function createCompaction(event: SessionBeforeCompactEvent, model: JsonObject, result: JsonObject) {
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
    summary: RESPONSES_COMPACTION_SUMMARY,
    firstKeptEntryId: event.preparation.firstKeptEntryId,
    tokensBefore: event.preparation.tokensBefore,
    usage: repriceUsage({ ...toUsage(result.usage), serviceTier: resolveServiceTier(result.serviceTier, "default"),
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

export default function responsesCompactionExtension(pi: ExtensionAPI) {
  pi.on("session_before_compact", async (event, ctx) => {
    if (!isResponsesGpt(ctx.model)) return undefined;
    try {
      const compaction = await compactWithResponses(event, ctx, activeCompaction(ctx));
      return compaction ? { compaction } : undefined;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      ctx.ui.notify(message, "error");
      return { cancel: true };
    }
  });
  pi.on("before_provider_request", async (event, ctx) => {
    if (!isResponsesGpt(ctx.model)) return event.payload;
    if (!isObject(event.payload) || !Array.isArray(event.payload.input)) return event.payload;
    try {
      const replaced = await replaceMagicCompaction(ctx, event.payload);
      const payload = replaced || replayRemoteCompaction(event.payload, ctx);
      return payload;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      ctx.ui.notify(message, "error");
      ctx.abort();
      return event.payload;
    }
  });
}
