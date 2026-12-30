// AntigravityAcpAdapter: speaks the official Agent Client Protocol (ACP v1)
// over stdio JSON-RPC with Google's unmodified `agy acp` binary, exposing the
// same adapter interface as PiAdapter so pi-desktop can act as a native ACP UI.
"use strict";

const { spawn } = require("child_process");
const crypto = require("crypto");
const EventEmitter = require("events");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { StringDecoder } = require("string_decoder");
const { errorText } = require("./error-text");

const ANTIGRAVITY_PROVIDER_ID = "antigravity-acp";
const ANTIGRAVITY_PROVIDER_NAME = "Google Antigravity (ACP)";
const ACP_PROTOCOL_VERSION = 1;
const ACP_STOPPED_CODE = "ACP_STOPPED";
const DEFAULT_CONTEXT_WINDOW = 1048576;
const INHERIT_ACP_MODE = "inherit";
const VALID_ACP_MODES = Object.freeze([INHERIT_ACP_MODE, "default", "accept-edits", "auto", "plan"]);
const REASONING_SUFFIX_PATTERN = /-(?:minimal|low|medium|high|xhigh|max)$/i;
const DATE_SUFFIX_PATTERN = /-(?:19|20)\d{2}(?:-\d{2}-\d{2}|\d{4})$/;
const SAFE_SESSION_ID_PATTERN = /^[A-Za-z0-9._-]+$/;
const BRAIN_TRANSCRIPT_POLL_MS = 500;
// Reference API list prices (USD / 1M tokens) for Antigravity ACP models so
// subscription/quota usage has meaningful cost estimates when models.json has
// no explicit override.
const ANTIGRAVITY_MODEL_PRICING = Object.freeze({
  "gemini-4-neon": Object.freeze({ input: 3, output: 15, cacheRead: 0.15, cacheWrite: 0 }),
  "gemini-4-carbon": Object.freeze({ input: 4, output: 20, cacheRead: 0.2, cacheWrite: 0 }),
  "gemini-4-argon": Object.freeze({ input: 4, output: 20, cacheRead: 0.2, cacheWrite: 0 }),
  "gemini-4-hydrogen": Object.freeze({ input: 1.5, output: 7.5, cacheRead: 0.075, cacheWrite: 1.875 }),
  "gemini-pro-orchestrator-neon": Object.freeze({ input: 3, output: 15, cacheRead: 0.15, cacheWrite: 0 }),
  "gemini-pro-orchestrator": Object.freeze({ input: 4, output: 20, cacheRead: 0.2, cacheWrite: 0 }),
  "gemini-pro-orchestrator-argon": Object.freeze({ input: 4, output: 20, cacheRead: 0.2, cacheWrite: 0 }),
  "claude-opus-5-5": Object.freeze({ input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 }),
  "claude-sonnet-5-5": Object.freeze({ input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 }),
  "claude-opus-5": Object.freeze({ input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 }),
  "claude-sonnet-5": Object.freeze({ input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 }),
  "claude-opus-4-6": Object.freeze({ input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 }),
  "claude-sonnet-4-6": Object.freeze({ input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 }),
  "claude-opus-4-5": Object.freeze({ input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 }),
  "claude-sonnet-4-5": Object.freeze({ input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 }),
  "gemini-3.1-pro": Object.freeze({ input: 2, output: 12, cacheRead: 0.2, cacheWrite: 0 }),
  "gemini-3-flash": Object.freeze({ input: 0.5, output: 3, cacheRead: 0.05, cacheWrite: 0 }),
  "gemini-2.5-pro": Object.freeze({ input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 0 }),
  "gemini-2.5-flash": Object.freeze({ input: 0.3, output: 2.5, cacheRead: 0.03, cacheWrite: 0 }),
});

function resolveAntigravityModelPricing(modelId) {
  if (typeof modelId !== "string" || !modelId.trim()) return null;
  const raw = modelId.trim().toLowerCase().replace(/^models\//, "");
  const base = raw.includes("/") ? raw.slice(raw.lastIndexOf("/") + 1) : raw;
  const normalized = base
    .replace(REASONING_SUFFIX_PATTERN, "")
    .replace(DATE_SUFFIX_PATTERN, "")
    .replace(/-preview(?:-customtools)?$/, "")
    .replace(/[._\s]+/g, "-");
  const candidates = [base, normalized];
  for (const key of candidates) {
    if (Object.prototype.hasOwnProperty.call(ANTIGRAVITY_MODEL_PRICING, key)) {
      return { ...ANTIGRAVITY_MODEL_PRICING[key] };
    }
  }
  // Prefix fallback for versioned variants (e.g. gemini-4-neon-exp, claude-opus-5-5-thinking)
  const keys = Object.keys(ANTIGRAVITY_MODEL_PRICING).sort((a, b) => b.length - a.length);
  for (const key of keys) {
    if (normalized.startsWith(`${key}-`)) return { ...ANTIGRAVITY_MODEL_PRICING[key] };
  }
  return null;
}

function calculateAcpUsageCost(usage, modelId) {
  const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
  if (!usage || typeof usage !== "object") return zero;
  const pricing = resolveAntigravityModelPricing(modelId);
  if (!pricing) return zero;
  const input = ((Number(usage.input) || 0) * pricing.input) / 1_000_000;
  const output = ((Number(usage.output) || 0) * pricing.output) / 1_000_000;
  const cacheRead = ((Number(usage.cacheRead) || 0) * pricing.cacheRead) / 1_000_000;
  const cacheWrite = ((Number(usage.cacheWrite) || 0) * pricing.cacheWrite) / 1_000_000;
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    total: input + output + cacheRead + cacheWrite,
  };
}

function createAcpStoppedError() {
  const error = new Error("Antigravity ACP 频道已停止");
  error.code = ACP_STOPPED_CODE;
  error.cancelled = true;
  return error;
}

function quoteWinCmdArg(value) {
  const text = String(value);
  return /^[\w\-.:/\\@=]+$/.test(text) ? text : `"${text.replace(/"/g, '""')}"`;
}

function spawnAgyBinary(spawnFn, binaryPath, args, options, platform = process.platform) {
  if (platform === "win32" && typeof binaryPath === "string" && /\.(?:cmd|bat)$/i.test(binaryPath)) {
    const commandLine = `"${[binaryPath, ...(args || [])].map(quoteWinCmdArg).join(" ")}"`;
    return spawnFn("cmd.exe", ["/d", "/s", "/c", commandLine], {
      ...options,
      windowsVerbatimArguments: true,
    });
  }
  return spawnFn(binaryPath, args, options);
}

function resolveAgyBinary({
  binaryPath = null,
  platform = process.platform,
  env = process.env,
  homeDir = os.homedir(),
  existsSync = fs.existsSync,
} = {}) {
  const candidates = [];
  if (typeof binaryPath === "string" && binaryPath.trim()) candidates.push(binaryPath.trim());
  if (typeof env?.PI_DESKTOP_AGY_PATH === "string" && env.PI_DESKTOP_AGY_PATH.trim()) {
    candidates.push(env.PI_DESKTOP_AGY_PATH.trim());
  }
  const names = platform === "win32" ? ["agy.exe", "agy.cmd", "agy"] : ["agy"];
  const pathEnv = String(env?.PATH || env?.Path || "");
  for (const dir of pathEnv.split(path.delimiter).filter(Boolean)) {
    for (const name of names) candidates.push(path.join(dir, name));
  }
  if (platform === "win32") {
    const localAppData = env?.LOCALAPPDATA || (homeDir ? path.join(homeDir, "AppData", "Local") : "");
    if (localAppData) {
      candidates.push(path.join(localAppData, "agy", "bin", "agy.exe"));
      candidates.push(path.join(localAppData, "Programs", "Antigravity", "bin", "agy.exe"));
      candidates.push(path.join(localAppData, "Programs", "Antigravity", "bin", "agy.cmd"));
    }
    if (homeDir) {
      candidates.push(path.join(homeDir, ".local", "bin", "agy.exe"));
      candidates.push(path.join(homeDir, ".antigravity", "bin", "agy.exe"));
    }
  } else {
    candidates.push("/opt/homebrew/bin/agy", "/usr/local/bin/agy", "/usr/bin/agy");
    if (homeDir) {
      candidates.push(path.join(homeDir, ".local", "bin", "agy"));
      candidates.push(path.join(homeDir, ".antigravity", "bin", "agy"));
    }
  }
  const seen = new Set();
  for (const candidate of candidates) {
    if (!candidate || seen.has(candidate)) continue;
    seen.add(candidate);
    try {
      if (existsSync(candidate)) return candidate;
    } catch {
      /* ignore inaccessible path */
    }
  }
  return null;
}

function encodeCwdDir(cwd) {
  const normalized = String(cwd || "default").replace(/^[/\\]+/, "").replace(/[/\\:]+/g, "-");
  return `--${normalized || "default"}--`;
}

function buildAcpSessionFilePath(sessionsRoot, cwd, acpSessionId, timestamp = new Date()) {
  const safeIso = timestamp.toISOString().replace(/[:.]/g, "-");
  const safeId = String(acpSessionId || crypto.randomUUID()).replace(/[^A-Za-z0-9_-]/g, "");
  return path.join(sessionsRoot, encodeCwdDir(cwd), `${safeIso}_${safeId}.jsonl`);
}

function addUsageToTotals(totals, usage, modelId = null) {
  if (!totals || !usage || typeof usage !== "object") return;
  const input = Number(usage.input) || 0;
  const output = Number(usage.output) || 0;
  const cacheRead = Number(usage.cacheRead) || 0;
  const cacheWrite = Number(usage.cacheWrite) || 0;
  const total = Number(usage.totalTokens ?? usage.total) || (input + output + cacheRead + cacheWrite);
  const existingCost = Number(usage.cost && usage.cost.total);
  const cost = Number.isFinite(existingCost) && existingCost > 0
    ? existingCost
    : calculateAcpUsageCost({ input, output, cacheRead, cacheWrite }, modelId).total;
  totals.input += input;
  totals.output += output;
  totals.cacheRead += cacheRead;
  totals.cacheWrite += cacheWrite;
  totals.total += total;
  totals.cost = (Number(totals.cost) || 0) + cost;
}

async function readAcpSessionHeader(filePath, io = fs) {
  if (!filePath) return null;
  let stream;
  try {
    stream = io.createReadStream(filePath, { encoding: "utf8" });
    const lines = require("node:readline").createInterface({ input: stream, crlfDelay: Infinity });
    let header = null;
    let lastEntryId = null;
    let sessionName = null;
    let lastModelId = null, lastThinking = null, beforeFast = null;
    let messageCount = 0;
    let userMessages = 0;
    let assistantMessages = 0;
    const usageTotals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, cost: 0 };
    for await (const line of lines) {
      if (!line.trim()) continue;
      if (!header) {
        header = JSON.parse(line);
        if (header?.type !== "session") return null;
        continue;
      }
      try {
        const entry = JSON.parse(line);
        if (entry && typeof entry.id === "string") lastEntryId = entry.id;
        if (entry && entry.type === "session_info" && typeof entry.name === "string") sessionName = entry.name;
        if (entry && entry.type === "model_change" && typeof (entry.modelId || entry.model) === "string") {
          lastModelId = entry.modelId || entry.model;
        }
        if (entry?.type === "thinking_level_change") lastThinking = entry.thinkingLevel;
        if (entry?.type === "acp_fast_mode") beforeFast = entry.previous || null;
        if (entry && entry.type === "message") {
          messageCount += 1;
          const role = entry.message && entry.message.role;
          if (role === "user") userMessages += 1;
          else if (role === "assistant") {
            assistantMessages += 1;
            if (entry.message.usage) addUsageToTotals(usageTotals, entry.message.usage, entry.message.model || lastModelId);
          }
        } else if (entry && entry.type === "usage" && entry.usage) {
          addUsageToTotals(usageTotals, entry.usage, entry.model || lastModelId);
        }
      } catch {
        /* ignore malformed line */
      }
    }
    return header && { header, lastEntryId, sessionName, messageCount, userMessages, assistantMessages, usageTotals, lastModelId, lastThinking, beforeFast };
  } catch {
    return null;
  } finally { stream?.destroy(); }
}

function parseAcpConfigState(payload = {}, previous = {}) {
  const configOptions = Array.isArray(payload.configOptions)
    ? payload.configOptions
    : Array.isArray(previous.configOptions)
      ? previous.configOptions
      : [];
  const rawModels = payload.models || previous.rawModels || null;
  const rawModes = payload.modes || previous.rawModes || null;
  const contextWindow = Number.isFinite(previous.contextWindow) && previous.contextWindow > 0
    ? previous.contextWindow
    : DEFAULT_CONTEXT_WINDOW;
  const supportsImage = previous.supportsImage !== false;

  const modelOption = configOptions.find((opt) => opt && (opt.id === "model" || opt.category === "model"));
  const thoughtOption = configOptions.find((opt) => opt && (opt.id === "thought_level" || opt.category === "thought_level"));
  const modeOption = configOptions.find((opt) => opt && (opt.id === "mode" || opt.category === "mode"));

  const availableRawIds = Array.isArray(rawModels?.availableModels)
    ? rawModels.availableModels.map((item) => String(item?.modelId || "")).filter(Boolean)
    : [];
  const hasThinkingVariant = (baseId) => {
    const prefix = `${baseId}-`;
    return availableRawIds.some((id) => id.startsWith(prefix) && REASONING_SUFFIX_PATTERN.test(id));
  };

  const thinkingLevels = Array.isArray(thoughtOption?.options) && thoughtOption.options.length
    ? thoughtOption.options.map((opt) => String(opt.value || "")).filter(Boolean)
    : [];
  const currentThinking = typeof thoughtOption?.currentValue === "string" && thoughtOption.currentValue
    ? thoughtOption.currentValue
    : thinkingLevels[0] || "off";

  let models = [];
  let currentModelId = null;
  if (modelOption && Array.isArray(modelOption.options) && modelOption.options.length) {
    currentModelId = typeof modelOption.currentValue === "string" ? modelOption.currentValue : modelOption.options[0].value;
    models = modelOption.options
      .filter((opt) => opt && opt.value)
      .map((opt) => {
        const id = String(opt.value);
        const reasoning = hasThinkingVariant(id) || (id === currentModelId && thinkingLevels.length > 0);
        return {
          provider: ANTIGRAVITY_PROVIDER_ID,
          id,
          name: String(opt.name || id),
          api: ANTIGRAVITY_PROVIDER_ID,
          reasoning,
          input: supportsImage ? ["text", "image"] : ["text"],
          contextWindow,
          cost: resolveAntigravityModelPricing(id) || { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        };
      });
  } else if (Array.isArray(rawModels?.availableModels) && rawModels.availableModels.length) {
    currentModelId = typeof rawModels.currentModelId === "string"
      ? rawModels.currentModelId
      : rawModels.availableModels[0].modelId;
    models = rawModels.availableModels
      .filter((item) => item && item.modelId)
      .map((item) => {
        const id = String(item.modelId);
        return {
          provider: ANTIGRAVITY_PROVIDER_ID,
          id,
          name: String(item.name || item.modelId),
          api: ANTIGRAVITY_PROVIDER_ID,
          reasoning: thinkingLevels.length > 0,
          input: supportsImage ? ["text", "image"] : ["text"],
          contextWindow,
          cost: resolveAntigravityModelPricing(id) || { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        };
      });
  }

  const modes = Array.isArray(modeOption?.options) && modeOption.options.length
    ? modeOption.options.map((opt) => ({
      id: String(opt.value || ""),
      name: String(opt.name || opt.value || ""),
      description: String(opt.description || ""),
    })).filter((opt) => opt.id)
    : Array.isArray(rawModes?.availableModes)
      ? rawModes.availableModes.map((opt) => ({
        id: String(opt.id || ""),
        name: String(opt.name || opt.id || ""),
        description: String(opt.description || ""),
      })).filter((opt) => opt.id)
      : [];
  const currentMode = typeof modeOption?.currentValue === "string" && modeOption.currentValue
    ? modeOption.currentValue
    : typeof rawModes?.currentModeId === "string" && rawModes.currentModeId
      ? rawModes.currentModeId
      : "default";

  const currentModel = models.find((item) => item.id === currentModelId) || models[0] || null;
  return {
    configOptions,
    rawModels,
    rawModes,
    models,
    currentModel,
    thinkingLevels: thinkingLevels.length ? thinkingLevels : ["off"],
    currentThinking: currentModel && currentModel.reasoning ? currentThinking : "off",
    modes,
    currentMode,
    contextWindow,
    supportsImage,
  };
}

function normalizeAcpToolCall(update = {}) {
  const rawName = String(update.name || update.kind || "tool");
  const rawArgs = (update.args && typeof update.args === "object" ? update.args : null)
    || (update.rawInput && typeof update.rawInput === "object" ? update.rawInput : null)
    || {};
  const firstPath = Array.isArray(update.locations) && update.locations[0] && update.locations[0].path
    ? update.locations[0].path
    : null;

  if (rawName === "read_file") {
    const filePath = rawArgs.Path || rawArgs.path || firstPath || "";
    const startLine = Number.isFinite(rawArgs.StartLine) ? rawArgs.StartLine : undefined;
    const endLine = Number.isFinite(rawArgs.EndLine) ? rawArgs.EndLine : undefined;
    const limit = startLine != null && endLine != null && endLine >= startLine ? endLine - startLine + 1 : undefined;
    return {
      toolName: "read",
      args: {
        ...rawArgs,
        ...(filePath ? { path: filePath } : {}),
        ...(startLine != null ? { offset: startLine } : {}),
        ...(limit != null ? { limit } : {}),
      },
    };
  }
  if (rawName === "write_file") {
    const filePath = rawArgs.Path || rawArgs.path || firstPath || "";
    const content = rawArgs.Content ?? rawArgs.content;
    return {
      toolName: "write",
      args: {
        ...rawArgs,
        ...(filePath ? { path: filePath } : {}),
        ...(typeof content === "string" ? { content } : {}),
      },
    };
  }
  if (rawName === "edit_file") {
    const filePath = rawArgs.Path || rawArgs.path || firstPath || "";
    const rawEdits = Array.isArray(rawArgs.Edits) ? rawArgs.Edits
      : Array.isArray(rawArgs.edits) ? rawArgs.edits : null;
    const edits = rawEdits
      ? rawEdits
        .filter((item) => item && typeof item === "object")
        .map((item) => {
          const oldText = typeof item.oldText === "string" ? item.oldText
            : typeof item.Target === "string" ? item.Target
              : typeof item.old_string === "string" ? item.old_string : undefined;
          const newText = typeof item.newText === "string" ? item.newText
            : typeof item.Replacement === "string" ? item.Replacement
              : typeof item.new_string === "string" ? item.new_string : undefined;
          return {
            ...item,
            ...(oldText !== undefined ? { oldText } : {}),
            ...(newText !== undefined ? { newText } : {}),
          };
        })
        .filter((item) => item.oldText !== undefined || item.newText !== undefined)
      : null;
    return {
      toolName: "edit",
      args: {
        ...rawArgs,
        ...(filePath ? { path: filePath } : {}),
        ...(typeof rawArgs.Target === "string" ? { oldText: rawArgs.Target } : {}),
        ...(typeof rawArgs.Replacement === "string" ? { newText: rawArgs.Replacement } : {}),
        ...(edits && edits.length ? { edits } : {}),
      },
    };
  }
  if (rawName === "run_command") {
    const command = rawArgs.CommandLine || rawArgs.command || update.title || "";
    return {
      toolName: "bash",
      args: {
        ...rawArgs,
        ...(command ? { command } : {}),
      },
    };
  }
  const desktopName = rawName.match(/^(?:mcp__|mcp_)?pi[-_]desktop[-_]session(?:__|[_./:])(artifact|draw_diagram|exit_plan_mode|window_debug|database|memory|browser|generate_image|describe_image|ssh_exec|ssh_list|ssh_transfer)$/i);
  if (desktopName) return { toolName: desktopName[1].toLowerCase(), args: { ...rawArgs } };
  const piWorkerMatch = rawName.match(/(?:^|[_/:.-])(pi_worker_(?:list_models|run|start|wait|status|message|abort))$/i);
  if (piWorkerMatch) {
    return { toolName: piWorkerMatch[1].toLowerCase(), args: { ...rawArgs } };
  }
  return { toolName: rawName, args: { ...rawArgs } };
}

function extractAcpToolResult(update = {}) {
  const textParts = [];
  const details = {};
  if (Array.isArray(update.content)) {
    for (const item of update.content) {
      if (!item || typeof item !== "object") continue;
      if (item.type === "content" && item.content && item.content.type === "text" && typeof item.content.text === "string") {
        textParts.push(item.content.text);
      } else if (item.type === "text" && typeof item.text === "string") {
        textParts.push(item.text);
      } else if (item.type === "diff") {
        const header = item.path ? `[diff] ${item.path}` : "[diff]";
        textParts.push(header);
        if (item.path) details.path = item.path;
        const patchText = typeof item.patch === "string" ? item.patch
          : typeof item.diff === "string" ? item.diff : "";
        if (patchText && !details.patch) details.patch = patchText;
      }
    }
  }
  if (!textParts.length && update.rawOutput != null) {
    if (typeof update.rawOutput === "string") textParts.push(update.rawOutput);
    else if (typeof update.rawOutput === "object") {
      if (typeof update.rawOutput.output === "string") textParts.push(update.rawOutput.output);
      else if (typeof update.rawOutput.text === "string") textParts.push(update.rawOutput.text);
      else {
        try { textParts.push(JSON.stringify(update.rawOutput, null, 2)); }
        catch { /* ignore non-serializable output */ }
      }
    }
  }
  if (!textParts.length && typeof update.title === "string" && update.title) {
    textParts.push(update.title);
  }
  const text = textParts.join("\n").trim();
  const workerIdMatch = text.match(/\bworkerId:\s*(w_[a-f0-9]+)\b/i);
  if (workerIdMatch && !details.workerId) details.workerId = workerIdMatch[1];
  const isError = update.status === "failed" || update.status === "error";
  if (isError && text) details.error = text;
  return {
    isError,
    result: {
      content: text ? [{ type: "text", text }] : [],
      ...(Object.keys(details).length ? { details } : {}),
    },
  };
}

function mapStopReason(stopReason) {
  switch (stopReason) {
    case "cancelled":
      return "aborted";
    case "max_tokens":
      return "length";
    case "end_turn":
    case "stop_sequence":
    case "refusal":
    default:
      return "stop";
  }
}

function mapAcpUsage(usage, modelId = null) {
  if (!usage || typeof usage !== "object") return null;
  const input = Number(usage.inputTokens ?? usage.input) || 0;
  const output = Number(usage.outputTokens ?? usage.output) || 0;
  const cacheRead = Number(usage.cachedReadTokens ?? usage.cacheReadTokens ?? usage.cacheRead) || 0;
  const cacheWrite = Number(usage.cachedWriteTokens ?? usage.cacheWriteTokens ?? usage.cacheWrite) || 0;
  const reasoning = Number(usage.thoughtTokens ?? usage.reasoningTokens ?? usage.reasoning) || 0;
  const totalTokens = Number(usage.totalTokens ?? usage.total) || (input + output + cacheRead + cacheWrite);
  const existingCost = usage.cost && typeof usage.cost === "object" && Number(usage.cost.total) > 0
    ? {
      input: Number(usage.cost.input) || 0,
      output: Number(usage.cost.output) || 0,
      cacheRead: Number(usage.cost.cacheRead) || 0,
      cacheWrite: Number(usage.cost.cacheWrite) || 0,
      total: Number(usage.cost.total) || 0,
    }
    : null;
  const cost = existingCost || calculateAcpUsageCost({ input, output, cacheRead, cacheWrite }, modelId);
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    ...(reasoning > 0 ? { reasoning } : {}),
    totalTokens,
    cost,
  };
}

function resolveAntigravityBrainTranscriptPath({
  sessionId,
  antigravityDataDir = null,
  homeDir = os.homedir(),
} = {}) {
  const sid = typeof sessionId === "string" ? sessionId.trim() : "";
  if (!sid || sid === "." || sid === ".." || !SAFE_SESSION_ID_PATTERN.test(sid)) return null;
  const baseDir = typeof antigravityDataDir === "string" && antigravityDataDir.trim()
    ? antigravityDataDir.trim()
    : (homeDir ? path.join(homeDir, ".gemini", "antigravity-cli") : "");
  if (!baseDir) return null;
  return path.join(baseDir, "brain", sid, ".system_generated", "logs", "transcript.jsonl");
}

function parseAcpStepModelInfo(rawModel, fallbackModelId = "", fallbackThinkingLevel = null) {
  const trimmed = typeof rawModel === "string" ? rawModel.trim() : "";
  const suffixMatch = trimmed.match(REASONING_SUFFIX_PATTERN);
  const inferredThinking = suffixMatch ? suffixMatch[0].slice(1).toLowerCase() : null;
  const strippedModel = suffixMatch ? trimmed.slice(0, -suffixMatch[0].length) : trimmed;
  const modelId = (typeof fallbackModelId === "string" && fallbackModelId.trim())
    ? fallbackModelId.trim()
    : (strippedModel || trimmed);
  const thinkingLevel = (typeof fallbackThinkingLevel === "string" && fallbackThinkingLevel.trim())
    ? fallbackThinkingLevel.trim()
    : inferredThinking;
  return { modelId, thinkingLevel };
}

function createEmptyRecordedUsage() {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: 0 };
}

function addUsageToStepAccumulator(acc, usage) {
  if (!acc || !usage || typeof usage !== "object") return;
  acc.input += Number(usage.input) || 0;
  acc.output += Number(usage.output) || 0;
  acc.cacheRead += Number(usage.cacheRead) || 0;
  acc.cacheWrite += Number(usage.cacheWrite) || 0;
  acc.reasoning += Number(usage.reasoning) || 0;
  acc.totalTokens += Number(usage.totalTokens ?? usage.total) || 0;
}

function subtractAcpUsage(totalUsage, recorded, modelId = null) {
  if (!totalUsage || typeof totalUsage !== "object") return null;
  const input = Math.max(0, (Number(totalUsage.input) || 0) - (Number(recorded?.input) || 0));
  const output = Math.max(0, (Number(totalUsage.output) || 0) - (Number(recorded?.output) || 0));
  const cacheRead = Math.max(0, (Number(totalUsage.cacheRead) || 0) - (Number(recorded?.cacheRead) || 0));
  const cacheWrite = Math.max(0, (Number(totalUsage.cacheWrite) || 0) - (Number(recorded?.cacheWrite) || 0));
  const totalTokens = input + output + cacheRead + cacheWrite;
  if (!(totalTokens > 0)) return null;
  const reasoning = Math.max(0, (Number(totalUsage.reasoning) || 0) - (Number(recorded?.reasoning) || 0));
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    ...(reasoning > 0 ? { reasoning } : {}),
    totalTokens,
    cost: calculateAcpUsageCost({ input, output, cacheRead, cacheWrite }, modelId),
  };
}

function sumPendingStepUsages(steps, modelId = null) {
  if (!Array.isArray(steps) || !steps.length) return null;
  let input = 0;
  let output = 0;
  let cacheRead = 0;
  let cacheWrite = 0;
  let reasoning = 0;
  for (const step of steps) {
    const u = step && step.usage;
    if (!u || typeof u !== "object") continue;
    input += Number(u.input) || 0;
    output += Number(u.output) || 0;
    cacheRead += Number(u.cacheRead) || 0;
    cacheWrite += Number(u.cacheWrite) || 0;
    reasoning += Number(u.reasoning) || 0;
  }
  const totalTokens = input + output + cacheRead + cacheWrite;
  if (!(totalTokens > 0)) return null;
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    ...(reasoning > 0 ? { reasoning } : {}),
    totalTokens,
    cost: calculateAcpUsageCost({ input, output, cacheRead, cacheWrite }, modelId),
  };
}

class AcpBrainTranscriptReader {
  constructor({ filePath, fsImpl = fs } = {}) {
    this.filePath = filePath || null;
    this.fs = fsImpl;
    this.byteOffset = 0;
    this.seenStepIndices = new Set();
    this.userInputCount = 0;
  }

  _readDeltaBuffer() {
    if (!this.filePath) return null;
    try {
      let size = null;
      if (typeof this.fs.statSync === "function") {
        const stat = this.fs.statSync(this.filePath);
        size = stat && Number.isFinite(stat.size) ? stat.size : 0;
        if (size < this.byteOffset) this.byteOffset = 0;
        if (size <= this.byteOffset) return null;
      }
      if (
        size != null
        && typeof this.fs.openSync === "function"
        && typeof this.fs.readSync === "function"
        && typeof this.fs.closeSync === "function"
      ) {
        const length = size - this.byteOffset;
        const buf = Buffer.allocUnsafe(length);
        const fd = this.fs.openSync(this.filePath, "r");
        let bytesRead = 0;
        try {
          bytesRead = this.fs.readSync(fd, buf, 0, length, this.byteOffset);
        } finally {
          this.fs.closeSync(fd);
        }
        return bytesRead > 0 ? buf.subarray(0, bytesRead) : null;
      }
      if (typeof this.fs.existsSync === "function" && !this.fs.existsSync(this.filePath)) return null;
      const raw = this.fs.readFileSync(this.filePath);
      const fullBuf = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw || ""), "utf8");
      if (fullBuf.length < this.byteOffset) this.byteOffset = 0;
      if (fullBuf.length <= this.byteOffset) return null;
      return fullBuf.subarray(this.byteOffset);
    } catch {
      return null;
    }
  }

  async _readDeltaBufferAsync() {
    if (!this.filePath) return null;
    const fsp = this.fs && this.fs.promises;
    if (!fsp || typeof fsp.stat !== "function" || typeof fsp.open !== "function") {
      return this._readDeltaBuffer();
    }
    try {
      const stat = await fsp.stat(this.filePath);
      const size = stat && Number.isFinite(stat.size) ? stat.size : 0;
      if (size < this.byteOffset) this.byteOffset = 0;
      if (size <= this.byteOffset) return null;
      const length = size - this.byteOffset;
      const buf = Buffer.allocUnsafe(length);
      const handle = await fsp.open(this.filePath, "r");
      let bytesRead = 0;
      try {
        ({ bytesRead } = await handle.read(buf, 0, length, this.byteOffset));
      } finally {
        await handle.close();
      }
      return bytesRead > 0 ? buf.subarray(0, bytesRead) : null;
    } catch {
      return null;
    }
  }

  _parseDeltaEvents(delta) {
    if (!delta || !delta.length) return [];
    const lastNewline = delta.lastIndexOf(0x0a);
    if (lastNewline < 0) return [];
    const completeChunk = delta.subarray(0, lastNewline + 1);
    this.byteOffset += completeChunk.length;
    const text = completeChunk.toString("utf8");
    const events = [];
    for (const rawLine of text.split(/\r?\n/)) {
      if (!rawLine.trim()) continue;
      let entry;
      try {
        entry = JSON.parse(rawLine);
      } catch {
        continue;
      }
      if (!entry || typeof entry !== "object") continue;
      const createdAtMs = Date.parse(entry.created_at || "");
      const validCreatedAt = Number.isFinite(createdAtMs) ? createdAtMs : null;
      const rawStepIndex = entry.step_index;
      const stepIndex = rawStepIndex != null && Number.isFinite(Number(rawStepIndex)) ? Number(rawStepIndex) : null;
      if (entry.type === "USER_INPUT") {
        this.userInputCount += 1;
        events.push({
          kind: "user_input",
          stepIndex,
          createdAtMs: validCreatedAt,
          userInputCount: this.userInputCount,
        });
        continue;
      }
      if (entry.type !== "PLANNER_RESPONSE") continue;
      if (stepIndex != null && this.seenStepIndices.has(stepIndex)) continue;
      if (stepIndex != null) this.seenStepIndices.add(stepIndex);
      const input = Number(entry.input_tokens) || 0;
      const output = Number(entry.output_tokens) || 0;
      const cacheRead = Number(entry.cache_read_tokens) || 0;
      const cacheWrite = Number(entry.cache_write_tokens) || 0;
      const reasoning = Number(entry.thought_tokens ?? entry.reasoning_tokens) || 0;
      const totalTokens = input + output + cacheRead + cacheWrite;
      if (!(totalTokens > 0)) continue;
      events.push({
        kind: "planner_response",
        stepIndex,
        status: String(entry.status || "DONE").toUpperCase(),
        error: typeof entry.error === "string" && entry.error.trim() ? entry.error.trim() : null,
        model: typeof entry.model === "string" ? entry.model : "",
        createdAtMs: validCreatedAt,
        toolCallCount: Array.isArray(entry.tool_calls) ? entry.tool_calls.length : 0,
        rawUsage: {
          inputTokens: input,
          outputTokens: output,
          cachedReadTokens: cacheRead,
          cachedWriteTokens: cacheWrite,
          ...(reasoning > 0 ? { thoughtTokens: reasoning } : {}),
          totalTokens,
        },
      });
    }
    return events;
  }

  readNewEvents() {
    return this._parseDeltaEvents(this._readDeltaBuffer());
  }

  async readNewEventsAsync() {
    return this._parseDeltaEvents(await this._readDeltaBufferAsync());
  }

  fastForward() {
    this.readNewEvents();
  }
}

function formatPermissionPrompt(params = {}) {
  const toolCall = params.toolCall || {};
  const title = toolCall.title ? `Antigravity 权限确认 · ${toolCall.title}` : "Antigravity 权限确认";
  const detailLines = [];
  if (toolCall.kind) detailLines.push(`操作类型：${toolCall.kind}`);
  if (toolCall.name) detailLines.push(`工具：${toolCall.name}`);
  const rawInput = toolCall.rawInput || toolCall.args;
  if (rawInput && typeof rawInput === "object") {
    const command = rawInput.CommandLine || rawInput.command;
    const targetPath = rawInput.Path || rawInput.path;
    if (command) detailLines.push(`命令：${command}`);
    else if (targetPath) detailLines.push(`路径：${targetPath}`);
  }
  const rawOptions = Array.isArray(params.options) ? params.options : [];
  const options = rawOptions.map((opt, index) => ({
    optionId: String(opt?.optionId || `opt-${index}`),
    label: String(opt?.name || opt?.optionId || `选项 ${index + 1}`),
    kind: String(opt?.kind || ""),
  }));
  return {
    title,
    message: detailLines.join("\n") || "Antigravity 请求执行此操作，请选择处理方式。",
    options,
  };
}

function makeEntryId() {
  return crypto.randomBytes(4).toString("hex");
}

class AcpTranscriptMirror {
  constructor({ filePath, cwd, acpSessionId, fsImpl = fs } = {}) {
    this.fs = fsImpl;
    this.filePath = filePath || null;
    this.cwd = cwd || "";
    this.acpSessionId = acpSessionId || null;
    this.headerWritten = false;
    this.lastEntryId = null;
    this._dirCreated = false;
    this._writeQueue = Promise.resolve();
    this._pendingLines = [];
  }

  attachExisting({ filePath, cwd, acpSessionId, lastEntryId }) {
    this.filePath = filePath;
    this.cwd = cwd || this.cwd;
    this.acpSessionId = acpSessionId;
    this.headerWritten = true;
    this._dirCreated = true;
    this.lastEntryId = lastEntryId || null;
  }

  _buildHeaderLine() {
    const header = {
      type: "session",
      version: 3,
      id: this.acpSessionId || makeEntryId(),
      timestamp: new Date().toISOString(),
      cwd: this.cwd,
      acp: { backend: ANTIGRAVITY_PROVIDER_ID, sessionId: this.acpSessionId },
    };
    return `${JSON.stringify(header)}\n`;
  }

  _enqueueLine(line) {
    const fsp = this.fs && this.fs.promises;
    if (!fsp || typeof fsp.appendFile !== "function" || typeof fsp.mkdir !== "function") {
      try {
        if (!this._dirCreated) {
          this.fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
          this._dirCreated = true;
        }
        this.fs.appendFileSync(this.filePath, line, "utf8");
      } catch {
        /* ignore mirror write errors */
      }
      return;
    }
    this._pendingLines.push(line);
    const targetFile = this.filePath;
    this._writeQueue = this._writeQueue.then(async () => {
      if (!this._pendingLines.length) return;
      const chunk = this._pendingLines.join("");
      this._pendingLines.length = 0;
      try {
        if (!this._dirCreated) {
          await fsp.mkdir(path.dirname(targetFile), { recursive: true });
          this._dirCreated = true;
        }
        await fsp.appendFile(targetFile, chunk, "utf8");
      } catch {
        /* ignore mirror write errors */
      }
    });
  }

  flush() {
    return this._writeQueue;
  }

  flushSync() {
    if (!this.filePath || !this._pendingLines.length) return;
    const chunk = this._pendingLines.join("");
    this._pendingLines.length = 0;
    try {
      if (!this._dirCreated) {
        this.fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
        this._dirCreated = true;
      }
      this.fs.appendFileSync(this.filePath, chunk, "utf8");
    } catch {
      /* ignore mirror write errors */
    }
  }

  ensureHeader() {
    if (this.headerWritten || !this.filePath) return;
    this.headerWritten = true;
    this._enqueueLine(this._buildHeaderLine());
  }

  append(record) {
    if (!this.filePath) return null;
    this.ensureHeader();
    const id = makeEntryId();
    const entry = {
      ...record,
      id,
      parentId: this.lastEntryId,
      timestamp: record.timestamp || new Date().toISOString(),
    };
    this.lastEntryId = id;
    this._enqueueLine(`${JSON.stringify(entry)}\n`);
    return entry;
  }

  appendMessage(message, timestamp = null) {
    return this.append({ type: "message", message, ...(timestamp ? { timestamp } : {}) });
  }

  appendSessionInfo(name) {
    return this.append({ type: "session_info", name: String(name || "") });
  }

  appendModelChange(provider, modelId) {
    if (!provider && !modelId) return null;
    return this.append({
      type: "model_change",
      provider: provider || ANTIGRAVITY_PROVIDER_ID,
      modelId: modelId || "",
    });
  }

  appendThinkingLevelChange(thinkingLevel) {
    if (typeof thinkingLevel !== "string" || !thinkingLevel.trim()) return null;
    return this.append({
      type: "thinking_level_change",
      thinkingLevel: thinkingLevel.trim(),
    });
  }

  appendUsage({ provider, model, usage, kind = "acp_turn", thinkingLevel = null, timestamp = null, firstTokenMs = null, totalDurationMs = null, stopReason = null } = {}) {
    if (!usage || typeof usage !== "object") return null;
    const timingFields = {};
    if (Number.isFinite(firstTokenMs) && firstTokenMs >= 0) timingFields.firstTokenMs = firstTokenMs;
    if (Number.isFinite(totalDurationMs) && totalDurationMs >= 0) timingFields.totalDurationMs = totalDurationMs;
    return this.append({
      type: "usage",
      provider: provider || ANTIGRAVITY_PROVIDER_ID,
      model: model || "",
      kind,
      ...(typeof stopReason === "string" && stopReason.trim() ? { stopReason: stopReason.trim() } : {}),
      ...(typeof thinkingLevel === "string" && thinkingLevel.trim() ? { thinkingLevel: thinkingLevel.trim() } : {}),
      ...timingFields,
      usage,
      ...(timestamp ? { timestamp } : {}),
    });
  }
}

class AntigravityAcpAdapter extends EventEmitter {
  constructor({
    spawnFn = spawn,
    fsImpl = fs,
    sessionsRoot = null,
    binaryPath = null,
    permissionMode = INHERIT_ACP_MODE,
    permissionStore = null,
    clientVersion = "1.0.0",
    antigravityDataDir = null,
    transcriptPollMs = BRAIN_TRANSCRIPT_POLL_MS,
    getSessionConfig = null,
    desktop = null,
    isFullAccess = () => desktop?.fullAccess === true,
  } = {}) {
    super();
    this.spawnFn = spawnFn;
    this.fs = fsImpl;
    this.sessionsRoot = sessionsRoot;
    this.binaryPath = binaryPath;
    this.preferredMode = VALID_ACP_MODES.includes(permissionMode) ? permissionMode : INHERIT_ACP_MODE;
    this.permissionStore = permissionStore;
    this.defaultPermission = this.preferredMode;
    this.initialServerMode = null;
    this.clientVersion = clientVersion;
    this.antigravityDataDir = antigravityDataDir;
    this.desktop = desktop;
    this.isFullAccess = isFullAccess;
    this.pendingSteers = [];
    this.getSessionConfig = typeof getSessionConfig === "function" ? getSessionConfig : null;
    this.transcriptPollMs = Number.isFinite(Number(transcriptPollMs))
      ? Math.max(0, Number(transcriptPollMs))
      : BRAIN_TRANSCRIPT_POLL_MS;

    this.proc = null;
    this.stoppedProc = null;
    this.pending = new Map();
    this.pendingPermissions = new Map();
    this.nextRpcId = 1;
    this.cwd = null;
    this.stderrTail = [];

    this.readyPromise = null;
    this.agentInfo = null;
    this.agentCapabilities = null;
    this.sessionId = null;
    this.sessionFile = null;
    this.sessionName = null;
    this.transcript = null;
    this.brainReader = null;
    this.brainPollTimer = null;
    this._skipBrainStepsUntilUserInput = false;
    this.messages = [];
    this.commands = [];
    this.acpState = parseAcpConfigState({});
    this.usageTotals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, cost: 0 };
    this.contextUsage = { tokens: 0, contextWindow: DEFAULT_CONTEXT_WINDOW, percent: 0 };

    this.replayingHistory = false;
    this.streaming = false;
    this.activeTurn = null;
  }

  get running() {
    return !!this.proc;
  }

  start({
    cwd,
    env: extraEnv = {},
    binaryPath = this.binaryPath,
    sessionsRoot = this.sessionsRoot,
    permissionMode = this.preferredMode,
    initialModelId = null,
    initialThinkingLevel = null,
    resumeSessionFile = null,
  } = {}) {
    if (cwd && !this.fs.existsSync(cwd)) throw new Error(`项目目录不存在：${cwd}`);
    const resolvedBinary = resolveAgyBinary({ binaryPath, existsSync: this.fs.existsSync });
    if (!resolvedBinary) {
      throw new Error("未找到 Google Antigravity CLI（agy），请先安装官方 Antigravity CLI 后重试。");
    }

    this.stop();
    this.cwd = cwd;
    this.stderrTail = [];
    this.binaryPath = resolvedBinary;
    if (sessionsRoot) this.sessionsRoot = sessionsRoot;
    if (VALID_ACP_MODES.includes(permissionMode)) this.defaultPermission = this.preferredMode = permissionMode;

    const env = { ...process.env, ...(extraEnv || {}) };
    this.proc = require("./agent-budget").agentBudget.spawn("antigravity", () => spawnAgyBinary(this.spawnFn, resolvedBinary, ["acp"], {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    }));

    const proc = this.proc;
    proc.stdin?.on?.("error", () => {});
    const decoder = new StringDecoder("utf8");
    let buffer = "";

    proc.stdout.on("data", (chunk) => {
      if (this.proc !== proc) return;
      const text = decoder.write(chunk);
      let start = 0;
      let idx;
      while ((idx = text.indexOf("\n", start)) !== -1) {
        let line = buffer + text.slice(start, idx);
        buffer = "";
        start = idx + 1;
        if (line.endsWith("\r")) line = line.slice(0, -1);
        if (!line.trim()) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        this._dispatchRpc(msg);
      }
      buffer += text.slice(start);
    });

    proc.stderr.on("data", (chunk) => {
      if (this.proc !== proc) return;
      const text = chunk.toString();
      this.stderrTail.push(text);
      if (this.stderrTail.length > 50) this.stderrTail.shift();
      this.emit("stderr", text);
    });

    proc.on("error", (err) => {
      if (this.proc !== proc) return;
      this.emit("spawn_error", err);
      this._rejectAll(err);
    });

    proc.on("exit", (code, signal) => {
      const stderr = this.stderrTail.join("");
      const isCurrent = this.proc === proc;
      const wasStopped = this.stoppedProc === proc;
      if (!isCurrent && !wasStopped) return;
      if (!isCurrent && this.proc) { this.stoppedProc = null; return; }
      this._stopBrainTranscriptPolling();
      if (isCurrent) this._flushInterruptedTurnUsage();
      if (isCurrent) this.proc = null;
      if (wasStopped) this.stoppedProc = null;
      this.streaming = false;
      this.activeTurn = null;
      this.pendingPermissions.clear();
      if (isCurrent) this._rejectAll(new Error(`agy acp exited (code=${code}, signal=${signal})\n${stderr}`));
      this.emit("exit", { code, signal, stderr, intentional: wasStopped });
    });

    proc.on("close", () => {
      buffer += decoder.end();
    });

    this.readyPromise = this._bootstrap({
      cwd,
      initialModelId,
      initialThinkingLevel,
      resumeSessionFile,
    });
    // Prevent unhandledRejection when caller hasn't awaited sendCommand yet.
    this.readyPromise.catch(() => { /* surfaced to sendCommand callers */ });
  }

  async _bootstrap({ cwd, initialModelId, initialThinkingLevel, resumeSessionFile }) {
    const initRes = await this._rpcRequest("initialize", {
      protocolVersion: ACP_PROTOCOL_VERSION,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
      },
      clientInfo: { name: "pi-desktop", version: this.clientVersion },
    }, 30000);

    this.agentInfo = initRes?.agentInfo || null;
    this.agentCapabilities = initRes?.agentCapabilities || {};
    if (this.desktop) this.desktopEndpoint = await this.desktop.attach();
    const supportsImage = this.agentCapabilities?.promptCapabilities?.image !== false;
    this.acpState = parseAcpConfigState({}, { supportsImage });

    if (resumeSessionFile) {
      await this._loadExistingSessionFile(resumeSessionFile);
    } else {
      await this._openNewSession(cwd);
    }

    if (this.preferredMode && this.preferredMode !== INHERIT_ACP_MODE && this.acpState.currentMode !== this.preferredMode) {
      await this._applyConfigOption("mode", this.preferredMode);
    }
    if (initialModelId && this.acpState.currentModel?.id !== initialModelId) {
      await this._applyConfigOption("model", initialModelId).catch(() => { /* ignore invalid saved model */ });
    }
    if (initialThinkingLevel && initialThinkingLevel !== "off" && this.acpState.thinkingLevels.includes(initialThinkingLevel)) {
      await this._applyConfigOption("thought_level", initialThinkingLevel).catch(() => { /* ignore unsupported level */ });
    }
  }

  _buildSessionConfigParams() {
    const cfg = typeof this.getSessionConfig === "function" ? (this.getSessionConfig() || {}) : {};
    const mcpServers = Array.isArray(cfg.mcpServers) ? [...cfg.mcpServers] : [];
    if (this.desktopEndpoint) mcpServers.push(this.desktopEndpoint);
    const append = [cfg.systemPromptAppend, this.desktop?.guidance()].filter(Boolean).join("\n");
    const supportsAppend = this.agentCapabilities?._meta?.antigravity?.systemPrompt?.append !== false;
    const params = { mcpServers };
    if (append && supportsAppend) {
      params._meta = { antigravity: { systemPrompt: { append } } };
    }
    return params;
  }

  async _openNewSession(cwd) {
    await this.transcript?.flush();
    this.beforeFast = this.prePlanMode = null;
    const result = await this._rpcRequest("session/new", {
      cwd,
      ...this._buildSessionConfigParams(),
    }, 30000);
    this.sessionId = result.sessionId;
    this.preferredMode = this.defaultPermission;
    this.hasSessionPermission = false;
    this.sessionName = null;
    this.messages = [];
    this.messageCountSeed = 0;
    this.userMessageCountSeed = 0;
    this.assistantMessageCountSeed = 0;
    this.usageTotals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, cost: 0 };
    this.contextUsage = { tokens: 0, contextWindow: this.acpState.contextWindow, percent: 0 };
    this.acpState = parseAcpConfigState(result, this.acpState);
    this.initialServerMode = this.acpState.currentMode || "default";
    this.sessionFile = this.sessionsRoot
      ? buildAcpSessionFilePath(this.sessionsRoot, cwd, this.sessionId)
      : `acp-${this.sessionId}.jsonl`;
    this.transcript = new AcpTranscriptMirror({
      filePath: this.sessionsRoot ? this.sessionFile : null,
      cwd,
      acpSessionId: this.sessionId,
      fsImpl: this.fs,
    });
    this._initBrainReader({ fastForward: false });
  }

  _permissionKey() {
    return crypto.createHash("sha256").update(JSON.stringify([this.cwd, this.sessionFile, this.sessionId])).digest("hex");
  }

  async _restorePermission() {
    const saved = this.permissionStore?.load().acpSessionPermissions?.[this._permissionKey()];
    this.hasSessionPermission = VALID_ACP_MODES.includes(saved) && saved !== INHERIT_ACP_MODE;
    this.preferredMode = this.hasSessionPermission ? saved : this.defaultPermission;
    const expected = this.preferredMode;
    if (expected && expected !== INHERIT_ACP_MODE && this.acpState.currentMode !== expected) {
      await this._applyConfigOption("mode", expected);
      if (expected !== this.acpState.currentMode) throw new Error("ACP 会话权限未恢复，已停止发送");
    }
  }

  async _savePermission(mode, previous) {
    try {
      const key = this._permissionKey();
      this.permissionStore?.update(config => {
        if (mode === INHERIT_ACP_MODE) delete config.acpSessionPermissions?.[key];
        else (config.acpSessionPermissions ??= {})[key] = mode;
      });
      this.hasSessionPermission = mode !== INHERIT_ACP_MODE;
    } catch (error) {
      if (this.acpState.currentMode !== previous) await this._applyConfigOption("mode", previous);
      throw error;
    }
  }

  async _loadExistingSessionFile(filePath) {
    await this.transcript?.flush();
    this.beforeFast = this.prePlanMode = null;
    const parsed = await readAcpSessionHeader(filePath, this.fs);
    const acpSessionId = parsed?.header?.acp?.sessionId;
    if (!acpSessionId) {
      throw new Error("所选会话不是有效的 Antigravity ACP 会话");
    }
    const targetCwd = parsed.header.cwd || this.cwd;
    this.replayingHistory = true;
    try {
      const result = await this._rpcRequest("session/load", {
        sessionId: acpSessionId,
        cwd: targetCwd,
        ...this._buildSessionConfigParams(),
      }, 30000);
      this.sessionId = result?.sessionId || acpSessionId;
      this.sessionFile = filePath;
      this.sessionName = parsed.sessionName || null;
      this.messages = [];
      this.usageTotals = parsed.usageTotals
        ? { cost: 0, ...parsed.usageTotals }
        : { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, cost: 0 };
      this.acpState = parseAcpConfigState(result || {}, this.acpState);
      this.initialServerMode = this.acpState.currentMode || "default";
      await this._restorePermission();
      this.transcript = null;
      if (parsed.lastModelId && this.acpState.currentModel?.id !== parsed.lastModelId && this.acpState.models.some(m => m.id === parsed.lastModelId))
        await this._applyConfigOption("model", parsed.lastModelId);
      if (parsed.lastThinking && this.acpState.currentThinking !== parsed.lastThinking && this.acpState.thinkingLevels.includes(parsed.lastThinking))
        await this._applyConfigOption("thought_level", parsed.lastThinking);
      if (this.acpState.thinkingLevels.includes(parsed.beforeFast) && this.acpState.currentThinking === this.acpState.thinkingLevels[0])
        this.beforeFast = parsed.beforeFast;
      this.transcript = new AcpTranscriptMirror({
        filePath,
        cwd: targetCwd,
        acpSessionId: this.sessionId,
        fsImpl: this.fs,
      });
      this.transcript.attachExisting({
        filePath,
        cwd: targetCwd,
        acpSessionId: this.sessionId,
        lastEntryId: parsed.lastEntryId,
      });
      this.messageCountSeed = parsed.messageCount || 0;
      this.userMessageCountSeed = parsed.userMessages || 0;
      this.assistantMessageCountSeed = parsed.assistantMessages || 0;
      this._initBrainReader({ fastForward: true });
    } finally {
      this.replayingHistory = false;
    }
  }

  _initBrainReader({ fastForward = false } = {}) {
    this._stopBrainTranscriptPolling();
    this._skipBrainStepsUntilUserInput = false;
    const transcriptPath = resolveAntigravityBrainTranscriptPath({
      sessionId: this.sessionId,
      antigravityDataDir: this.antigravityDataDir,
    });
    this.brainReader = transcriptPath
      ? new AcpBrainTranscriptReader({ filePath: transcriptPath, fsImpl: this.fs })
      : null;
    if (fastForward && this.brainReader) {
      this.brainReader.fastForward();
    }
  }

  _startBrainTranscriptPolling() {
    this._stopBrainTranscriptPolling();
    if (!this.brainReader || !(this.transcriptPollMs > 0)) return;
    this.brainPollTimer = setInterval(() => {
      this._syncBrainTranscriptStepsAsync(Date.now());
    }, this.transcriptPollMs);
    if (typeof this.brainPollTimer.unref === "function") this.brainPollTimer.unref();
  }

  _stopBrainTranscriptPolling() {
    if (!this.brainPollTimer) return;
    clearInterval(this.brainPollTimer);
    this.brainPollTimer = null;
  }

  async _syncBrainTranscriptStepsAsync(observedAt = Date.now()) {
    if (this._brainPollInFlight) return 0;
    const turn = this.activeTurn;
    if (!turn || turn.usageRecorded || !this.brainReader || this.replayingHistory) return 0;
    const reader = this.brainReader;
    this._brainPollInFlight = true;
    try {
      const events = await reader.readNewEventsAsync();
      if (!events.length || this.activeTurn !== turn || turn.usageRecorded || this.replayingHistory) return 0;
      return this._applyBrainTranscriptEvents(turn, events, observedAt);
    } catch {
      return 0;
    } finally {
      this._brainPollInFlight = false;
    }
  }

  _resolveConfigOptionId(categoryOrId) {
    const options = Array.isArray(this.acpState?.configOptions) ? this.acpState.configOptions : [];
    const match = options.find((opt) => opt && (opt.id === categoryOrId || opt.category === categoryOrId));
    return (match && typeof match.id === "string" && match.id) ? match.id : categoryOrId;
  }

  async _applyConfigOption(configId, value) {
    if (!this.sessionId) throw new Error("Antigravity ACP 会话尚未建立");
    const resolvedConfigId = this._resolveConfigOptionId(configId);
    const prevModelId = this.acpState.currentModel?.id || null;
    const prevThinking = this.acpState.currentThinking || null;
    const result = await this._rpcRequest("session/set_config_option", {
      sessionId: this.sessionId,
      configId: resolvedConfigId,
      value,
    }, 30000);
    if (result && Array.isArray(result.configOptions)) {
      this.acpState = parseAcpConfigState(result, this.acpState);
      if (this.transcript?.headerWritten) {
        const nextModelId = this.acpState.currentModel?.id || null;
        const nextThinking = this.acpState.currentThinking || null;
        if (nextModelId && nextModelId !== prevModelId) {
          this.transcript.appendModelChange(ANTIGRAVITY_PROVIDER_ID, nextModelId);
        }
        if (nextThinking && nextThinking !== prevThinking) {
          this.transcript.appendThinkingLevelChange(nextThinking);
        }
      }
    }
    return result;
  }

  _writeJsonLine(obj) {
    if (!this.proc || !this.proc.stdin || this.proc.stdin.destroyed) {
      return Promise.reject(new Error("Antigravity ACP 进程未运行"));
    }
    let line;
    try {
      line = `${JSON.stringify(obj)}\n`;
    } catch (error) {
      return Promise.reject(error);
    }
    return new Promise((resolve, reject) => {
      this.proc.stdin.write(line, (err) => {
        if (err) reject(err);
        else resolve();
      });
    });
  }

  _rpcRequest(method, params, timeoutMs = 0) {
    if (!this.proc) return Promise.reject(new Error("Antigravity ACP 进程未运行"));
    const id = this.nextRpcId++;
    const payload = { jsonrpc: "2.0", id, method, params };
    return new Promise((resolve, reject) => {
      let timer = null;
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          this.pending.delete(id);
          reject(new Error(`timeout waiting for ACP ${method}`));
        }, timeoutMs);
      }
      this.pending.set(id, {
        resolve: (result) => {
          if (timer) clearTimeout(timer);
          resolve(result);
        },
        reject: (err) => {
          if (timer) clearTimeout(timer);
          reject(err);
        },
      });
      this._writeJsonLine(payload).catch((err) => {
        if (timer) clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      });
    });
  }

  _rpcNotify(method, params) {
    return this._writeJsonLine({ jsonrpc: "2.0", method, params });
  }

  _rpcRespond(id, result) {
    return this._writeJsonLine({ jsonrpc: "2.0", id, result });
  }

  _rpcRespondError(id, code, message) {
    return this._writeJsonLine({ jsonrpc: "2.0", id, error: { code, message } });
  }

  _dispatchRpc(msg) {
    if (!msg || typeof msg !== "object") return;
    if (msg.id != null && !msg.method) {
      const pending = this.pending.get(msg.id);
      if (!pending) return;
      this.pending.delete(msg.id);
      if (msg.error) {
        const err = new Error(msg.error.message || `ACP error (${msg.error.code})`);
        err.code = msg.error.code;
        err.data = msg.error.data;
        pending.reject(err);
      } else {
        pending.resolve(msg.result);
      }
      return;
    }
    if (msg.method && msg.id != null) {
      this._handleServerRequest(msg);
      return;
    }
    if (msg.method === "session/update" && msg.params) {
      this._handleSessionUpdate(msg.params);
    }
  }

  _handleServerRequest(msg) {
    if (msg.method === "session/request_permission") {
      const formatted = formatPermissionPrompt(msg.params);
      // 只选择协议标明的单次允许。避免写入 ACP 自己的永久授权，关闭开关即可恢复。
      const once = Array.isArray(msg.params?.options) && msg.params.options.find(option =>
        option?.kind === "allow_once" && typeof option.optionId === "string" && option.optionId);
      if (once && this.activeTurn && !this.activeTurn.cancelled && !this.pendingSteers.length &&
          msg.params.sessionId === this.sessionId && this.acpState.currentMode !== "plan" && this.isFullAccess()) {
        this._rpcRespond(msg.id, { outcome: { outcome: "selected", optionId: once.optionId } }).catch(() => {});
        return;
      }
      if (!formatted.options.length) {
        this._rpcRespond(msg.id, { outcome: { outcome: "cancelled" } }).catch(() => { /* ignore */ });
        return;
      }
      const uiId = `acp-perm-${msg.id}`;
      this.pendingPermissions.set(uiId, { rpcId: msg.id, options: formatted.options });
      this.emit("event", {
        type: "extension_ui_request",
        id: uiId,
        method: "select",
        title: formatted.title,
        message: formatted.message,
        options: formatted.options.map((item) => item.label),
      });
      return;
    }
    this._rpcRespondError(msg.id, -32601, `Method not supported by pi-desktop ACP client: ${msg.method}`)
      .catch(() => { /* ignore */ });
  }

  _activeThinkingLevel() {
    const level = this.acpState && this.acpState.currentThinking;
    return typeof level === "string" && level.trim() ? level.trim() : null;
  }

  _turnTiming(turn, endedAt = Date.now()) {
    if (!turn || !Number.isFinite(turn.startedAt)) return { firstTokenMs: null, totalDurationMs: null };
    const end = Number.isFinite(endedAt) ? Math.max(turn.startedAt, endedAt) : Date.now();
    const firstTokenMs = Number.isFinite(turn.firstTokenAt)
      ? Math.max(0, turn.firstTokenAt - turn.startedAt)
      : null;
    const totalDurationMs = Math.max(0, end - turn.startedAt);
    return { firstTokenMs, totalDurationMs };
  }

  _fallbackStepUsage(turn, modelId = this.acpState.currentModel?.id || "") {
    if (!turn || !Array.isArray(turn.stepUsages) || !turn.stepUsages.length) return null;
    const totalTokens = turn.stepUsages.reduce((sum, item) => sum + (Number(item?.used) || 0), 0);
    if (!(totalTokens > 0)) return null;
    const base = {
      input: totalTokens,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens,
    };
    return {
      ...base,
      cost: calculateAcpUsageCost(base, modelId),
    };
  }

  _emitProvisionalUsage(turn, observedAt = Date.now()) {
    if (!turn || turn.usageRecorded || turn.brainStepsSynced > 0) return;
    const model = this.acpState.currentModel?.id || "";
    const liveUsage = this._fallbackStepUsage(turn, model);
    if (!liveUsage) return;
    const timing = this._turnTiming(turn, observedAt);
    turn.provisionalEmitted = true;
    this.emit("event", {
      type: "acp_usage_progress",
      turnId: turn.id,
      timestamp: turn.startedAt,
      observedAt,
      firstTokenMs: timing.firstTokenMs,
      totalDurationMs: timing.totalDurationMs,
      provider: ANTIGRAVITY_PROVIDER_ID,
      model,
      thinkingLevel: this._activeThinkingLevel(),
      stepCount: turn.stepUsages.length,
      usage: liveUsage,
    });
  }

  _emitPendingStepsProvisionalUsage(turn, observedAt = Date.now()) {
    if (!turn || turn.usageRecorded) return;
    const model = this.acpState.currentModel?.id || "";
    const pendingUsage = sumPendingStepUsages(turn.pendingSteps, model);
    if (!pendingUsage) {
      if (turn.provisionalEmitted) {
        turn.provisionalEmitted = false;
        this.emit("event", { type: "acp_usage_clear", turnId: turn.id });
      }
      return;
    }
    const firstStep = turn.pendingSteps[0];
    const lastStep = turn.pendingSteps[turn.pendingSteps.length - 1];
    const startedAt = firstStep.startedAt || turn.stepStartedAt || turn.startedAt || observedAt;
    const endedAt = Math.max(startedAt, lastStep.endedAt || observedAt);
    turn.provisionalEmitted = true;
    this.emit("event", {
      type: "acp_usage_progress",
      turnId: turn.id,
      timestamp: startedAt,
      observedAt: endedAt,
      firstTokenMs: firstStep.firstTokenMs,
      totalDurationMs: Math.max(0, endedAt - startedAt),
      provider: ANTIGRAVITY_PROVIDER_ID,
      model: firstStep.modelId || model,
      thinkingLevel: firstStep.thinkingLevel || this._activeThinkingLevel(),
      stepCount: turn.pendingSteps.length,
      usage: pendingUsage,
    });
  }

  _recordDetachedStepUsage(turn, step, kind = "acp_step", stopReason = "stop", { replacesTurnId = null } = {}) {
    if (!turn || !step || !step.usage) return null;
    const model = step.modelId || this.acpState.currentModel?.id || "";
    const thinkingLevel = step.thinkingLevel || this._activeThinkingLevel();
    const startedAt = step.startedAt || turn.stepStartedAt || turn.startedAt || Date.now();
    const endedAt = Math.max(startedAt, step.endedAt || Date.now());
    const firstTokenMs = Number.isFinite(step.firstTokenMs) && step.firstTokenMs >= 0 ? step.firstTokenMs : null;
    const totalDurationMs = Number.isFinite(step.totalDurationMs) && step.totalDurationMs >= 0
      ? step.totalDurationMs
      : Math.max(0, endedAt - startedAt);
    const timestamp = new Date(startedAt).toISOString();
    addUsageToTotals(this.usageTotals, step.usage, model);
    addUsageToStepAccumulator(turn.recordedUsage, step.usage);
    const entry = this.transcript?.appendUsage({
      provider: ANTIGRAVITY_PROVIDER_ID,
      model,
      usage: step.usage,
      kind,
      stopReason,
      thinkingLevel,
      timestamp,
      firstTokenMs,
      totalDurationMs,
    }) || {
      type: "usage",
      id: makeEntryId(),
      timestamp,
      provider: ANTIGRAVITY_PROVIDER_ID,
      model,
      kind,
      stopReason,
      ...(thinkingLevel ? { thinkingLevel } : {}),
      ...(firstTokenMs != null ? { firstTokenMs } : {}),
      ...(totalDurationMs != null ? { totalDurationMs } : {}),
      usage: step.usage,
    };
    if (replacesTurnId) turn.provisionalEmitted = false;
    this.emit("event", {
      type: "entry_appended",
      entry,
      observedAt: endedAt,
      firstTokenMs,
      totalDurationMs,
      ...(replacesTurnId ? { replacesTurnId } : {}),
    });
    return entry;
  }

  _buildStepTiming(turn, startedAt, endedAt, firstTokenAt = null) {
    const start = Number.isFinite(startedAt) ? startedAt : (turn.stepStartedAt || turn.startedAt || endedAt);
    const end = Number.isFinite(endedAt) ? Math.max(start, endedAt) : Date.now();
    const firstTokenMs = Number.isFinite(firstTokenAt) && firstTokenAt >= start && firstTokenAt <= end
      ? firstTokenAt - start
      : null;
    return {
      startedAt: start,
      endedAt: end,
      firstTokenMs,
      totalDurationMs: Math.max(0, end - start),
    };
  }

  _syncBrainTranscriptSteps(observedAt = Date.now()) {
    const turn = this.activeTurn;
    if (!turn || turn.usageRecorded || !this.brainReader || this.replayingHistory) return 0;
    const events = this.brainReader.readNewEvents();
    if (!events.length) return 0;
    return this._applyBrainTranscriptEvents(turn, events, observedAt);
  }

  _applyBrainTranscriptEvents(turn, events, observedAt = Date.now()) {
    const currentModelId = this.acpState.currentModel?.id || "";
    const currentThinking = this._activeThinkingLevel();
    let added = 0;

    for (const ev of events) {
      if (ev.kind === "user_input") {
        turn.waitingForTurnUserInput = false;
        this._skipBrainStepsUntilUserInput = false;
        continue;
      }
      if (ev.kind !== "planner_response") continue;
      if (turn.waitingForTurnUserInput) continue;

      const { modelId, thinkingLevel } = parseAcpStepModelInfo(ev.model, currentModelId, currentThinking);
      const usage = mapAcpUsage(ev.rawUsage, modelId);
      if (!usage) continue;

      const isCurrentStep = turn.pendingSteps.length === 0;
      const useTrackedStart = isCurrentStep
        && Number.isFinite(turn.stepStartedAt)
        && (!ev.createdAtMs || Math.abs(turn.stepStartedAt - ev.createdAtMs) <= 15000);
      const rawStart = useTrackedStart
        ? Math.min(turn.stepStartedAt, observedAt)
        : Math.min(ev.createdAtMs || turn.stepStartedAt || turn.startedAt || observedAt, observedAt);
      const stepTiming = this._buildStepTiming(
        turn,
        rawStart,
        observedAt,
        isCurrentStep ? turn.stepFirstTokenAt : null,
      );
      const stepRecord = {
        stepIndex: ev.stepIndex,
        status: ev.status,
        error: ev.error,
        modelId,
        thinkingLevel,
        usage,
        ...stepTiming,
      };
      turn.brainStepsSynced += 1;
      added += 1;

      if (ev.status === "ERROR") {
        this._recordDetachedStepUsage(turn, stepRecord, "acp_step_error", "error");
        continue;
      }
      if (ev.status !== "CANCELED" && !turn.assistant) {
        this._recordDetachedStepUsage(turn, stepRecord, "acp_step", "stop");
        continue;
      }
      while (turn.pendingSteps.length > 0) {
        const older = turn.pendingSteps.shift();
        this._recordDetachedStepUsage(turn, older, older.status === "CANCELED" ? "acp_cancelled" : "acp_step", older.status === "CANCELED" ? "aborted" : "stop");
      }
      turn.pendingSteps.push(stepRecord);
      turn.stepFirstTokenAt = null;
    }

    if (turn.brainStepsSynced > 0) {
      this._emitPendingStepsProvisionalUsage(turn, observedAt);
    }
    return added;
  }

  _recordDetachedTurnUsage(turn, usage, kind = "acp_turn", { endedAt = Date.now(), stopReason = null, stepTiming = null } = {}) {
    if (!turn || !usage) return null;
    turn.usageRecorded = true;
    const thinkingLevel = this._activeThinkingLevel();
    const model = this.acpState.currentModel?.id || "";
    const timing = stepTiming
      ? { firstTokenMs: stepTiming.firstTokenMs, totalDurationMs: stepTiming.totalDurationMs }
      : this._turnTiming(turn, endedAt);
    const recordStart = stepTiming ? stepTiming.startedAt : (turn.startedAt || endedAt);
    const resolvedStopReason = stopReason || (kind === "acp_cancelled" ? "aborted" : (kind === "acp_step_error" ? "error" : "stop"));
    const timestamp = new Date(recordStart).toISOString();
    const entry = this.transcript?.appendUsage({
      provider: ANTIGRAVITY_PROVIDER_ID,
      model,
      usage,
      kind,
      stopReason: resolvedStopReason,
      thinkingLevel,
      timestamp,
      firstTokenMs: timing.firstTokenMs,
      totalDurationMs: timing.totalDurationMs,
    }) || {
      type: "usage",
      id: makeEntryId(),
      timestamp,
      provider: ANTIGRAVITY_PROVIDER_ID,
      model,
      kind,
      stopReason: resolvedStopReason,
      ...(thinkingLevel ? { thinkingLevel } : {}),
      ...(timing.firstTokenMs != null ? { firstTokenMs: timing.firstTokenMs } : {}),
      ...(timing.totalDurationMs != null ? { totalDurationMs: timing.totalDurationMs } : {}),
      usage,
    };
    turn.provisionalEmitted = false;
    this.emit("event", {
      type: "entry_appended",
      entry,
      observedAt: endedAt,
      firstTokenMs: timing.firstTokenMs,
      totalDurationMs: timing.totalDurationMs,
      replacesTurnId: turn.id,
    });
    return entry;
  }

  _flushInterruptedTurnUsage() {
    this._stopBrainTranscriptPolling();
    const turn = this.activeTurn;
    if (!turn || turn.usageRecorded) return;
    const endedAt = Date.now();
    this._syncBrainTranscriptSteps(endedAt);
    if (turn.brainStepsSynced > 0) {
      while (turn.pendingSteps.length > 0) {
        const step = turn.pendingSteps.shift();
        const isLast = turn.pendingSteps.length === 0;
        const kind = step.status === "CANCELED" ? "acp_cancelled" : "acp_interrupted";
        const stopReason = step.status === "CANCELED" ? "aborted" : "stop";
        this._recordDetachedStepUsage(turn, step, kind, stopReason, { replacesTurnId: isLast ? turn.id : null });
      }
      turn.usageRecorded = true;
      if (turn.provisionalEmitted) {
        turn.provisionalEmitted = false;
        this.emit("event", { type: "acp_usage_clear", turnId: turn.id });
      }
      return;
    }
    const model = this.acpState.currentModel?.id || "";
    const fallbackUsage = this._fallbackStepUsage(turn, model);
    if (fallbackUsage) {
      addUsageToTotals(this.usageTotals, fallbackUsage, model);
      this._recordDetachedTurnUsage(turn, fallbackUsage, "acp_interrupted", { endedAt });
    } else if (turn.provisionalEmitted) {
      turn.usageRecorded = true;
      turn.provisionalEmitted = false;
      this.emit("event", { type: "acp_usage_clear", turnId: turn.id });
    }
  }

  _ensureAssistantMessage() {
    if (!this.activeTurn) return null;
    if (this.activeTurn.assistant) return this.activeTurn.assistant;
    const now = Date.now();
    const capturedFirstToken = this.activeTurn.firstTokenAt == null;
    if (capturedFirstToken) {
      this.activeTurn.firstTokenAt = Math.max(this.activeTurn.startedAt || now, now);
    }
    if (this.activeTurn.stepFirstTokenAt == null) {
      this.activeTurn.stepFirstTokenAt = Math.max(this.activeTurn.stepStartedAt || now, now);
    }
    const thinkingLevel = this._activeThinkingLevel();
    const message = {
      role: "assistant",
      content: [],
      api: ANTIGRAVITY_PROVIDER_ID,
      provider: ANTIGRAVITY_PROVIDER_ID,
      model: this.acpState.currentModel?.id || "",
      ...(thinkingLevel ? { thinkingLevel } : {}),
      timestamp: this.activeTurn.stepStartedAt || now,
    };
    this.activeTurn.assistant = message;
    this.activeTurn.thinkingIndex = -1;
    this.activeTurn.textIndex = -1;
    this.emit("event", { type: "message_start", message: { ...message, content: [] } });
    if (capturedFirstToken && this.activeTurn.provisionalEmitted && this.activeTurn.brainStepsSynced === 0) {
      this._emitProvisionalUsage(this.activeTurn, now);
    }
    return message;
  }

  _finalizeAssistantMessage(stopReason = "stop", usage = null, errorMessage = null, { replacesTurnId = null, endedAt = Date.now(), stepTiming = null, markTurnRecorded = false } = {}) {
    const turn = this.activeTurn;
    if (!turn || !turn.assistant) return null;
    const message = turn.assistant;
    turn.assistant = null;
    turn.thinkingIndex = -1;
    turn.textIndex = -1;
    message.stopReason = stopReason;
    if (!message.thinkingLevel) {
      const thinkingLevel = this._activeThinkingLevel();
      if (thinkingLevel) message.thinkingLevel = thinkingLevel;
    }
    let timing = null;
    let persistedEndedAt = endedAt;
    if (usage) {
      message.usage = usage;
      if (markTurnRecorded || !stepTiming) turn.usageRecorded = true;
      if (stepTiming) {
        timing = {
          firstTokenMs: stepTiming.firstTokenMs ?? null,
          totalDurationMs: stepTiming.totalDurationMs ?? null,
        };
        persistedEndedAt = stepTiming.endedAt || endedAt;
        message.timestamp = stepTiming.startedAt || message.timestamp || persistedEndedAt;
      } else {
        timing = this._turnTiming(turn, endedAt);
        // Cumulative turn usage covers the whole prompt turn (from turn.startedAt
        // to endedAt), so align timestamp & entry persistence time to the turn
        // window instead of only the final post-tool step.
        message.timestamp = turn.startedAt || message.timestamp || endedAt;
      }
      if (timing.firstTokenMs != null || timing.totalDurationMs != null) {
        message.acpTiming = {
          ...(timing.firstTokenMs != null ? { firstTokenMs: timing.firstTokenMs } : {}),
          ...(timing.totalDurationMs != null ? { totalDurationMs: timing.totalDurationMs } : {}),
        };
      }
    }
    if (errorMessage) message.errorMessage = errorMessage;
    message.timestamp = message.timestamp || persistedEndedAt;
    this.messages.push(message);
    this.transcript?.appendMessage(message, usage ? new Date(persistedEndedAt).toISOString() : null);
    turn.messages.push(message);
    if (replacesTurnId) turn.provisionalEmitted = false;
    this.emit("event", {
      type: "message_end",
      message,
      ...(usage ? { observedAt: persistedEndedAt } : {}),
      ...(timing ? { firstTokenMs: timing.firstTokenMs, totalDurationMs: timing.totalDurationMs } : {}),
      ...(replacesTurnId ? { replacesTurnId } : {}),
    });
    return message;
  }

  _handleSessionUpdate(params) {
    const update = params && params.update;
    if (!update || typeof update !== "object") return;
    if (params.sessionId && this.sessionId && params.sessionId !== this.sessionId) return;

    switch (update.sessionUpdate) {
      case "available_commands_update":
        if (Array.isArray(update.availableCommands)) {
          this.commands = update.availableCommands
            .filter((item) => item && item.name)
            .map((item) => ({
              name: String(item.name),
              description: String(item.description || ""),
              source: "extension",
            }));
          this.emit("session_updated");
        }
        return;

      case "config_option_update":
        if (Array.isArray(update.configOptions)) {
          this.acpState = parseAcpConfigState({ configOptions: update.configOptions }, this.acpState);
          this.emit("session_updated");
        }
        return;

      case "current_mode_update":
        if (typeof update.currentModeId === "string" && update.currentModeId) {
          this.acpState = { ...this.acpState, currentMode: update.currentModeId };
          this.emit("session_updated");
        }
        return;

      case "session_info_update":
        if (typeof update.title === "string" && update.title.trim()) {
          const title = update.title.trim();
          if (this.sessionName !== title) {
            this.sessionName = title;
            if (!this.replayingHistory && this.transcript?.headerWritten) {
              this.transcript.appendSessionInfo(title);
            }
            this.emit("session_updated");
          }
        }
        return;

      case "usage_update": {
        const used = Number(update.used) || 0;
        const size = Number(update.size) || this.acpState.contextWindow || DEFAULT_CONTEXT_WINDOW;
        this.acpState = { ...this.acpState, contextWindow: size };
        this.contextUsage = {
          tokens: used,
          contextWindow: size,
          percent: size > 0 ? Math.min(100, Math.round((used / size) * 1000) / 10) : 0,
        };
        if (!this.replayingHistory && this.activeTurn) {
          const now = Date.now();
          this._syncBrainTranscriptSteps(now);
          if (used > 0) {
            this.activeTurn.stepUsages.push({ used, timestamp: now });
            if (this.activeTurn.brainStepsSynced === 0) {
              this._emitProvisionalUsage(this.activeTurn, now);
            }
          }
        }
        return;
      }

      default:
        break;
    }

    if (this.replayingHistory || !this.activeTurn) return;

    if (update.sessionUpdate === "agent_thought_chunk") {
      const text = update.content && update.content.type === "text" ? String(update.content.text || "") : "";
      if (!text) return;
      const message = this._ensureAssistantMessage();
      if (this.activeTurn.thinkingIndex < 0) {
        this.activeTurn.thinkingIndex = message.content.length;
        message.content.push({ type: "thinking", thinking: "" });
        this.emit("event", {
          type: "message_update",
          assistantMessageEvent: { type: "thinking_start", contentIndex: this.activeTurn.thinkingIndex },
        });
      }
      message.content[this.activeTurn.thinkingIndex].thinking += text;
      this.emit("event", {
        type: "message_update",
        assistantMessageEvent: {
          type: "thinking_delta",
          contentIndex: this.activeTurn.thinkingIndex,
          delta: text,
        },
      });
      return;
    }

    if (update.sessionUpdate === "agent_message_chunk") {
      const text = update.content && update.content.type === "text" ? String(update.content.text || "") : "";
      if (!text) return;
      const message = this._ensureAssistantMessage();
      if (this.activeTurn.textIndex < 0) {
        this.activeTurn.textIndex = message.content.length;
        message.content.push({ type: "text", text: "" });
        this.emit("event", {
          type: "message_update",
          assistantMessageEvent: { type: "text_start", contentIndex: this.activeTurn.textIndex },
        });
      }
      message.content[this.activeTurn.textIndex].text += text;
      this.emit("event", {
        type: "message_update",
        assistantMessageEvent: {
          type: "text_delta",
          contentIndex: this.activeTurn.textIndex,
          delta: text,
        },
      });
      return;
    }

    if (update.sessionUpdate === "tool_call") {
      const toolCallId = String(update.toolCallId || `acp-tool-${Date.now()}`);
      const rawName = String(update.name || update.kind || "tool");
      const { toolName, args } = normalizeAcpToolCall(update);
      const message = this._ensureAssistantMessage();
      const toolCall = { type: "toolCall", id: toolCallId, name: toolName, arguments: args };
      const contentIndex = message.content.length;
      message.content.push(toolCall);
      this.activeTurn.tools.set(toolCallId, { toolCallId, rawName, toolName, args, toolCall, started: true, finished: false });
      this.emit("event", {
        type: "message_update",
        assistantMessageEvent: { type: "toolcall_start", contentIndex, id: toolCallId, toolName },
      });
      this.emit("event", {
        type: "message_update",
        assistantMessageEvent: { type: "toolcall_end", contentIndex, toolCall },
      });
      this.emit("event", { type: "tool_execution_start", toolCallId, toolName, args });
      this._syncBrainTranscriptSteps(Date.now());
      return;
    }

    if (update.sessionUpdate === "tool_call_update") {
      const toolCallId = String(update.toolCallId || "");
      if (!toolCallId) return;
      let record = this.activeTurn.tools.get(toolCallId);
      const hasUpdateArgs = (update.args && typeof update.args === "object" && Object.keys(update.args).length > 0)
        || (update.rawInput && typeof update.rawInput === "object" && Object.keys(update.rawInput).length > 0)
        || (Array.isArray(update.locations) && update.locations.length > 0);
      const normalized = normalizeAcpToolCall(
        record && !update.name ? { ...update, name: record.rawName } : update,
      );
      if (!record) {
        const message = this._ensureAssistantMessage();
        const toolCall = { type: "toolCall", id: toolCallId, name: normalized.toolName, arguments: normalized.args };
        const contentIndex = message.content.length;
        message.content.push(toolCall);
        record = {
          toolCallId,
          rawName: String(update.name || update.kind || "tool"),
          toolName: normalized.toolName,
          args: normalized.args,
          toolCall,
          started: true,
          finished: false,
        };
        this.activeTurn.tools.set(toolCallId, record);
        this.emit("event", {
          type: "message_update",
          assistantMessageEvent: { type: "toolcall_end", contentIndex, toolCall },
        });
        this.emit("event", { type: "tool_execution_start", toolCallId, toolName: record.toolName, args: record.args });
      } else if (hasUpdateArgs) {
        const mergedArgs = { ...record.args, ...normalized.args };
        record.args = mergedArgs;
        if (record.toolCall) record.toolCall.arguments = mergedArgs;
      }
      const { result, isError } = extractAcpToolResult(update);
      if (!isError && ["draw_diagram", "artifact", "exit_plan_mode"].includes(record.toolName)) {
        try {
          const value = JSON.parse(result.content[0]?.text || "{}");
          if (value?.details) result.details = value.details;
        } catch { /* The ACP server can return a plain-text description. */ }
      }
      if (update.status === "completed" || update.status === "failed" || update.status === "error") {
        if (record.finished) return;
        record.finished = true;
        const completedAt = Date.now();
        this._syncBrainTranscriptSteps(completedAt);
        const turn = this.activeTurn;
        const pendingStep = turn && turn.assistant && turn.pendingSteps.length > 0
          ? turn.pendingSteps.shift()
          : null;
        if (pendingStep) {
          addUsageToTotals(this.usageTotals, pendingStep.usage, pendingStep.modelId || this.acpState.currentModel?.id || "");
          addUsageToStepAccumulator(turn.recordedUsage, pendingStep.usage);
          this._finalizeAssistantMessage("toolUse", pendingStep.usage, null, {
            replacesTurnId: turn.id,
            endedAt: pendingStep.endedAt,
            stepTiming: pendingStep,
          });
          if (turn.pendingSteps.length > 0) {
            this._emitPendingStepsProvisionalUsage(turn, completedAt);
          }
        } else {
          this._finalizeAssistantMessage("toolUse");
        }
        this.emit("event", {
          type: "tool_execution_end",
          toolCallId,
          toolName: record.toolName,
          result,
          isError,
        });
        const toolResultMsg = {
          role: "toolResult",
          toolCallId,
          toolName: record.toolName,
          content: result.content,
          ...(result.details ? { details: result.details } : {}),
          isError,
          timestamp: Date.now(),
        };
        this.messages.push(toolResultMsg);
        this.transcript?.appendMessage(toolResultMsg);
        this.activeTurn.messages.push(toolResultMsg);
        this.activeTurn.stepStartedAt = Date.now();
        this.activeTurn.stepFirstTokenAt = null;
        this.emit("event", { type: "message_end", message: toolResultMsg });
      } else {
        this.emit("event", {
          type: "tool_execution_update",
          toolCallId,
          toolName: record.toolName,
          args: record.args,
          partialResult: result,
        });
      }
    }
  }

  async _prepareDesktopPrompt(cmd) {
    const plan = this.desktop?.isPlan();
    if (!plan && this.prePlanMode) {
      if (this.acpState.currentMode === "plan") await this._applyConfigOption("mode", this.prePlanMode);
      this.prePlanMode = null;
    }
    if (!plan && this.preferredMode && this.preferredMode !== INHERIT_ACP_MODE && this.acpState.currentMode !== this.preferredMode)
      throw new Error("ACP 权限与会话设置不一致，请重新选择权限后再发送。");
    if (!this.desktop) return this._startPromptTurn(cmd);
    if (plan && this.acpState.currentMode !== "plan") {
      this.prePlanMode = this.acpState.currentMode;
      await this._applyConfigOption("mode", "plan");
      if (this.acpState.currentMode !== "plan") throw new Error("当前 ACP 服务未启用只读计划模式");
    }
    const desktopContext = await this.desktop.context(cmd.message, this.commands);
    return this._startPromptTurn({ ...cmd, desktopContext });
  }

  async _resumeSteer() {
    if (!this.pendingSteers.length || !this.proc) return false;
    const items = this.pendingSteers.splice(0);
    const response = this._startPromptTurn({
      message: items.map(item => item.message).join("\n"),
      images: items.flatMap(item => item.images || []), continued: true,
    });
    return response.success;
  }

  async _setFast(cmd) {
    const state = this.acpState;
    if (this.streaming || !state.currentModel || state.currentModel.id !== cmd.modelId || typeof cmd.enabled !== "boolean" ||
        state.thinkingLevels.length < 2) throw new Error("当前 ACP 模型无法切换快速思考");
    const target = cmd.enabled ? state.thinkingLevels[0] : this.beforeFast || state.thinkingLevels[1];
    const previous = this.beforeFast || state.currentThinking;
    await this._applyConfigOption("thought_level", target);
    if (this.acpState.currentThinking !== target) throw new Error("ACP 未应用指定的思考强度");
    this.beforeFast = cmd.enabled ? previous : null;
    if (this.transcript?.headerWritten) this.transcript.append({ type: "acp_fast_mode", previous: this.beforeFast });
    return { type: "response", command: cmd.type, success: true,
      data: { fastMode: !!this.beforeFast, thinkingLevel: this.acpState.currentThinking } };
  }

  _startPromptTurn(cmd) {
    if (this.streaming) {
      return { type: "response", command: "prompt", success: false, error: "当前 Antigravity 会话正在执行，请等待完成或先中断" };
    }
    const text = typeof cmd.message === "string" ? cmd.message : "";
    const images = Array.isArray(cmd.images) ? cmd.images : [];
    const promptBlocks = [];
    if (cmd.desktopContext) promptBlocks.push({ type: "text", text: cmd.desktopContext });
    if (text) promptBlocks.push({ type: "text", text });
    for (const img of images) {
      if (img && typeof img.data === "string" && img.data) {
        promptBlocks.push({
          type: "image",
          data: img.data,
          mimeType: img.mimeType || "image/png",
        });
      }
    }
    if (!promptBlocks.length) {
      return { type: "response", command: "prompt", success: false, error: "消息内容不能为空" };
    }

    const userContent = [];
    if (text) userContent.push({ type: "text", text });
    for (const img of images) {
      if (img && typeof img.data === "string" && img.data) {
        userContent.push({ type: "image", data: img.data, mimeType: img.mimeType || "image/png" });
      }
    }
    const userMessage = {
      role: "user",
      content: userContent.length === 1 && userContent[0].type === "text" ? text : userContent,
      timestamp: Date.now(),
    };

    const turnStartedAt = Date.now();
    this.brainReader?.fastForward();
    this.streaming = true;
    this.activeTurn = {
      id: makeEntryId(),
      startedAt: turnStartedAt,
      stepStartedAt: turnStartedAt,
      firstTokenAt: null,
      stepFirstTokenAt: null,
      assistant: null,
      thinkingIndex: -1,
      textIndex: -1,
      tools: new Map(),
      messages: [userMessage],
      stepUsages: [],
      pendingSteps: [],
      brainStepsSynced: 0,
      recordedUsage: createEmptyRecordedUsage(),
      waitingForTurnUserInput: !!this._skipBrainStepsUntilUserInput,
      provisionalEmitted: false,
      usageRecorded: false,
    };

    const hadHeader = !!(this.transcript && this.transcript.headerWritten);
    this.messages.push(userMessage);
    if (!hadHeader && this.transcript) {
      if (this.sessionName) this.transcript.appendSessionInfo(this.sessionName);
      if (this.beforeFast) this.transcript.append({ type: "acp_fast_mode", previous: this.beforeFast });
      if (this.acpState.currentModel?.id) {
        this.transcript.appendModelChange(ANTIGRAVITY_PROVIDER_ID, this.acpState.currentModel.id);
      }
      const initialThinking = this._activeThinkingLevel();
      if (initialThinking) {
        this.transcript.appendThinkingLevelChange(initialThinking);
      }
    }
    this.transcript?.appendMessage(userMessage);
    this._startBrainTranscriptPolling();

    if (!cmd.continued) this.emit("event", { type: "agent_start" });
    this.emit("event", { type: "message_start", message: userMessage });
    this.emit("event", { type: "message_end", message: userMessage });

    this._rpcRequest("session/prompt", {
      sessionId: this.sessionId,
      prompt: promptBlocks,
    }).then(async (result) => {
      this._stopBrainTranscriptPolling();
      const turn = this.activeTurn;
      const endedAt = Date.now();
      const modelId = this.acpState.currentModel?.id || "";
      const stopReason = mapStopReason(result?.stopReason);
      const rpcUsage = mapAcpUsage(result?.usage, modelId);
      if (turn) this._syncBrainTranscriptSteps(endedAt);

      if (turn && turn.brainStepsSynced > 0) {
        while (turn.pendingSteps.length > 1) {
          const older = turn.pendingSteps.shift();
          this._recordDetachedStepUsage(turn, older, older.status === "CANCELED" ? "acp_cancelled" : "acp_step", older.status === "CANCELED" ? "aborted" : "stop");
        }
        const pendingLast = turn.pendingSteps.shift() || null;
        if (pendingLast && turn.assistant) {
          addUsageToTotals(this.usageTotals, pendingLast.usage, pendingLast.modelId || modelId);
          addUsageToStepAccumulator(turn.recordedUsage, pendingLast.usage);
          this._finalizeAssistantMessage(stopReason, pendingLast.usage, null, {
            replacesTurnId: turn.id,
            endedAt: pendingLast.endedAt,
            stepTiming: pendingLast,
          });
        } else if (pendingLast) {
          const kind = stopReason === "aborted" || pendingLast.status === "CANCELED" ? "acp_cancelled" : "acp_step";
          this._recordDetachedStepUsage(turn, pendingLast, kind, stopReason === "aborted" ? "aborted" : "stop", { replacesTurnId: turn.id });
        }

        const remainder = rpcUsage ? subtractAcpUsage(rpcUsage, turn.recordedUsage, modelId) : null;
        if (remainder) {
          addUsageToTotals(this.usageTotals, remainder, modelId);
          addUsageToStepAccumulator(turn.recordedUsage, remainder);
          this._skipBrainStepsUntilUserInput = true;
          const remainderTiming = this._buildStepTiming(turn, turn.stepStartedAt || turn.startedAt || endedAt, endedAt, turn.stepFirstTokenAt);
          if (turn.assistant) {
            this._finalizeAssistantMessage(stopReason, remainder, null, {
              replacesTurnId: turn.id,
              endedAt,
              stepTiming: remainderTiming,
              markTurnRecorded: true,
            });
          } else {
            this._recordDetachedTurnUsage(turn, remainder, stopReason === "aborted" ? "acp_cancelled" : "acp_turn_reconcile", {
              endedAt,
              stopReason,
              stepTiming: remainderTiming,
            });
          }
        } else {
          if (turn.assistant) {
            this._finalizeAssistantMessage(stopReason, null, null, { endedAt });
          }
          turn.usageRecorded = true;
          if (turn.provisionalEmitted) {
            turn.provisionalEmitted = false;
            this.emit("event", { type: "acp_usage_clear", turnId: turn.id });
          }
        }
      } else {
        const usage = rpcUsage || this._fallbackStepUsage(turn, modelId);
        if (usage) {
          addUsageToTotals(this.usageTotals, usage, modelId);
        }
        if (turn && turn.assistant) {
          this._finalizeAssistantMessage(stopReason, usage, null, { replacesTurnId: turn.id, endedAt, markTurnRecorded: true });
        } else if (turn && usage) {
          this._recordDetachedTurnUsage(turn, usage, stopReason === "aborted" ? "acp_cancelled" : "acp_turn", { endedAt, stopReason });
        } else if (turn && turn.provisionalEmitted) {
          turn.usageRecorded = true;
          turn.provisionalEmitted = false;
          this.emit("event", { type: "acp_usage_clear", turnId: turn.id });
        }
      }
      const turnMessages = turn ? turn.messages : [];
      this.activeTurn = null;
      this.streaming = false;
      await this.transcript?.flush();
      if (await this._resumeSteer()) return;
      this.emit("event", { type: "agent_end", messages: turnMessages });
      this.emit("event", { type: "agent_settled" });
    }).catch(async (error) => {
      this._stopBrainTranscriptPolling();
      if (!this.proc) return;
      const turn = this.activeTurn;
      const endedAt = Date.now();
      const modelId = this.acpState.currentModel?.id || "";
      const errMsg = errorText(error);
      if (turn) this._syncBrainTranscriptSteps(endedAt);

      if (turn && turn.brainStepsSynced > 0) {
        while (turn.pendingSteps.length > 1) {
          const older = turn.pendingSteps.shift();
          this._recordDetachedStepUsage(turn, older, older.status === "CANCELED" ? "acp_cancelled" : "acp_step", older.status === "CANCELED" ? "aborted" : "stop");
        }
        const pendingLast = turn.pendingSteps.shift() || null;
        if (turn.assistant) {
          if (pendingLast) {
            addUsageToTotals(this.usageTotals, pendingLast.usage, pendingLast.modelId || modelId);
            addUsageToStepAccumulator(turn.recordedUsage, pendingLast.usage);
          }
          this._finalizeAssistantMessage("error", pendingLast ? pendingLast.usage : null, errMsg, {
            replacesTurnId: turn.provisionalEmitted ? turn.id : null,
            endedAt: pendingLast ? pendingLast.endedAt : endedAt,
            stepTiming: pendingLast || null,
            markTurnRecorded: true,
          });
        } else {
          if (pendingLast) {
            this._recordDetachedStepUsage(turn, pendingLast, "acp_step_error", "error", { replacesTurnId: turn.id });
          }
          const thinkingLevel = this._activeThinkingLevel();
          const errAssistant = {
            role: "assistant",
            content: [],
            api: ANTIGRAVITY_PROVIDER_ID,
            provider: ANTIGRAVITY_PROVIDER_ID,
            model: modelId,
            ...(thinkingLevel ? { thinkingLevel } : {}),
            stopReason: "error",
            errorMessage: errMsg,
            timestamp: turn.stepStartedAt || turn.startedAt || endedAt,
          };
          turn.messages.push(errAssistant);
          turn.usageRecorded = true;
          this.emit("event", { type: "message_start", message: errAssistant });
          this.emit("event", {
            type: "message_end",
            message: errAssistant,
            ...(turn.provisionalEmitted ? { replacesTurnId: turn.id } : {}),
          });
          turn.provisionalEmitted = false;
        }
      } else {
        const fallbackUsage = this._fallbackStepUsage(turn, modelId);
        if (fallbackUsage) {
          addUsageToTotals(this.usageTotals, fallbackUsage, modelId);
        }
        if (turn && turn.assistant) {
          this._finalizeAssistantMessage("error", fallbackUsage, errMsg, { replacesTurnId: turn.id, endedAt, markTurnRecorded: true });
        } else if (turn) {
          const thinkingLevel = this._activeThinkingLevel();
          const timing = fallbackUsage ? this._turnTiming(turn, endedAt) : null;
          const errAssistant = {
            role: "assistant",
            content: [],
            api: ANTIGRAVITY_PROVIDER_ID,
            provider: ANTIGRAVITY_PROVIDER_ID,
            model: modelId,
            ...(thinkingLevel ? { thinkingLevel } : {}),
            stopReason: "error",
            errorMessage: errMsg,
            ...(fallbackUsage ? { usage: fallbackUsage } : {}),
            ...(timing && (timing.firstTokenMs != null || timing.totalDurationMs != null)
              ? {
                acpTiming: {
                  ...(timing.firstTokenMs != null ? { firstTokenMs: timing.firstTokenMs } : {}),
                  ...(timing.totalDurationMs != null ? { totalDurationMs: timing.totalDurationMs } : {}),
                },
              }
              : {}),
            timestamp: fallbackUsage ? (turn.startedAt || endedAt) : (turn.stepStartedAt || turn.startedAt || endedAt),
          };
          turn.messages.push(errAssistant);
          if (fallbackUsage) {
            turn.usageRecorded = true;
            this.messages.push(errAssistant);
            this.transcript?.appendMessage(errAssistant, new Date(endedAt).toISOString());
          }
          this.emit("event", { type: "message_start", message: errAssistant });
          this.emit("event", {
            type: "message_end",
            message: errAssistant,
            ...(fallbackUsage ? { observedAt: endedAt } : {}),
            ...(timing ? { firstTokenMs: timing.firstTokenMs, totalDurationMs: timing.totalDurationMs } : {}),
            ...(turn.provisionalEmitted ? { replacesTurnId: turn.id } : {}),
          });
          turn.provisionalEmitted = false;
        }
      }
      const turnMessages = turn ? turn.messages : [];
      this.activeTurn = null;
      this.streaming = false;
      await this.transcript?.flush();
      if (await this._resumeSteer()) return;
      this.emit("event", { type: "agent_end", messages: turnMessages, error: errMsg });
      this.emit("event", { type: "agent_settled", error: errMsg });
    });

    return { type: "response", command: "prompt", success: true };
  }

  _handleExtensionUiResponse(cmd) {
    const id = cmd && cmd.id;
    const pending = id ? this.pendingPermissions.get(id) : null;
    if (!pending) {
      return Promise.resolve({ type: "response", command: "extension_ui_response", success: true });
    }
    this.pendingPermissions.delete(id);
    let outcome = { outcome: "cancelled" };
    if (!cmd.cancelled && typeof cmd.value === "string") {
      const match = pending.options.find((item) => item.label === cmd.value || item.optionId === cmd.value);
      if (match) outcome = { outcome: "selected", optionId: match.optionId };
    }
    return this._rpcRespond(pending.rpcId, { outcome })
      .then(() => ({ type: "response", command: "extension_ui_response", success: true }));
  }

  async sendCommand(cmd, { timeoutMs = 0 } = {}) {
    if (!this.proc) throw new Error("Antigravity ACP 进程未运行");
    if (cmd && cmd.type === "extension_ui_response") {
      return this._handleExtensionUiResponse(cmd);
    }
    if (this.readyPromise) {
      await this.readyPromise;
    }

    switch (cmd?.type) {
      case "get_state": {
        const messageCount = Math.max(this.messages.length, this.messageCountSeed || 0);
        return {
          type: "response",
          command: "get_state",
          success: true,
          data: {
            sessionFile: this.sessionFile,
            sessionId: this.sessionId,
            sessionName: this.sessionName,
            model: this.acpState.thinkingLevels.length > 1 && this.acpState.currentModel
              ? { ...this.acpState.currentModel, fastTier: "low-thinking" } : this.acpState.currentModel,
            fastMode: !!this.beforeFast,
            thinkingLevel: this.acpState.currentThinking,
            isStreaming: this.streaming,
            isCompacting: false,
            autoCompactionEnabled: false,
            messageCount,
            backend: ANTIGRAVITY_PROVIDER_ID,
            acpMode: this.acpState.currentMode,
            acpModes: this.acpState.modes,
            agentVersion: this.agentInfo?.version || null,
          },
        };
      }

      case "get_available_models":
        return {
          type: "response",
          command: "get_available_models",
          success: true,
          data: { models: this.acpState.models },
        };

      case "get_available_thinking_levels":
        return {
          type: "response",
          command: "get_available_thinking_levels",
          success: true,
          data: {
            levels: this.acpState.thinkingLevels,
            currentLevel: this.acpState.currentThinking,
          },
        };

      case "get_commands":
        return {
          type: "response",
          command: "get_commands",
          success: true,
          data: { commands: await this.desktop?.commands(this.commands, cmd.refresh === true) || this.commands },
        };

      case "get_messages":
        return {
          type: "response",
          command: "get_messages",
          success: true,
          data: { messages: this.messages },
        };

      case "get_session_stats": {
        const modelId = this.acpState.currentModel?.id || "";
        const inFlight = this.activeTurn && this.activeTurn.brainStepsSynced > 0
          ? sumPendingStepUsages(this.activeTurn.pendingSteps, modelId)
          : this._fallbackStepUsage(this.activeTurn, modelId);
        const tokens = inFlight
          ? {
            input: this.usageTotals.input + inFlight.input,
            output: this.usageTotals.output + inFlight.output,
            cacheRead: this.usageTotals.cacheRead + inFlight.cacheRead,
            cacheWrite: this.usageTotals.cacheWrite + inFlight.cacheWrite,
            total: this.usageTotals.total + inFlight.totalTokens,
          }
          : {
            input: this.usageTotals.input,
            output: this.usageTotals.output,
            cacheRead: this.usageTotals.cacheRead,
            cacheWrite: this.usageTotals.cacheWrite,
            total: this.usageTotals.total,
          };
        const cost = (Number(this.usageTotals.cost) || 0) + (inFlight && inFlight.cost ? Number(inFlight.cost.total) || 0 : 0);
        const memUser = this.messages.filter((m) => m && m.role === "user").length;
        const memAssistant = this.messages.filter((m) => m && m.role === "assistant").length;
        return {
          type: "response",
          command: "get_session_stats",
          success: true,
          data: {
            sessionId: this.sessionId,
            sessionFile: this.sessionFile,
            totalMessages: (this.messageCountSeed || 0) + this.messages.length,
            userMessages: (this.userMessageCountSeed || 0) + memUser,
            assistantMessages: (this.assistantMessageCountSeed || 0) + memAssistant,
            tokens,
            cost,
            contextUsage: { ...this.contextUsage },
          },
        };
      }

      case "set_model": {
        if (this.beforeFast && this.transcript?.headerWritten) this.transcript.append({ type: "acp_fast_mode", previous: null });
        this.beforeFast = null;
        const modelId = String(cmd.modelId || "").trim();
        if (!modelId) return { type: "response", command: "set_model", success: false, error: "缺少模型 ID" };
        await this._applyConfigOption("model", modelId);
        return {
          type: "response",
          command: "set_model",
          success: true,
          data: this.acpState.currentModel || { provider: ANTIGRAVITY_PROVIDER_ID, id: modelId, name: modelId, reasoning: true },
        };
      }

      case "set_fast_mode": return this._setFast(cmd);
      case "set_thinking_level": {
        if (this.beforeFast && this.transcript?.headerWritten) this.transcript.append({ type: "acp_fast_mode", previous: null });
        this.beforeFast = null;
        const requested = String(cmd.level || "").trim();
        if (!this.acpState.thinkingLevels.length || this.acpState.thinkingLevels[0] === "off") {
          return { type: "response", command: "set_thinking_level", success: true, data: { level: "off" } };
        }
        const target = this.acpState.thinkingLevels.includes(requested)
          ? requested
          : requested === "minimal"
            ? this.acpState.thinkingLevels[0]
            : requested === "max"
              ? this.acpState.thinkingLevels[this.acpState.thinkingLevels.length - 1]
              : this.acpState.currentThinking;
        await this._applyConfigOption("thought_level", target);
        return {
          type: "response",
          command: "set_thinking_level",
          success: true,
          data: { level: this.acpState.currentThinking },
        };
      }

      case "set_acp_mode": {
        const mode = String(cmd.mode || "").trim();
        if (!VALID_ACP_MODES.includes(mode)) {
          return { type: "response", command: "set_acp_mode", success: false, error: `不支持的 ACP 权限模式：${mode}` };
        }
        const previous = this.acpState.currentMode;
        if (mode === INHERIT_ACP_MODE) {
          const serverDefaultMode = this.initialServerMode || "default";
          if (this.acpState.currentMode !== serverDefaultMode) {
            await this._applyConfigOption("mode", serverDefaultMode);
          }
          if (this.acpState.currentMode !== serverDefaultMode) throw new Error("未恢复 ACP 默认权限");
          if (!cmd.fromDefaults) await this._savePermission(mode, previous);
          this.preferredMode = INHERIT_ACP_MODE;
          return {
            type: "response",
            command: "set_acp_mode",
            success: true,
            data: { mode: INHERIT_ACP_MODE, effectiveMode: this.acpState.currentMode },
          };
        }
        await this._applyConfigOption("mode", mode);
        if (this.acpState.currentMode !== mode) throw new Error("ACP 未应用指定权限");
        if (!cmd.fromDefaults) await this._savePermission(mode, previous);
        this.preferredMode = this.acpState.currentMode;
        return {
          type: "response",
          command: "set_acp_mode",
          success: true,
          data: { mode: this.acpState.currentMode },
        };
      }

      case "set_session_name": {
        const name = String(cmd.name || "").trim();
        this.sessionName = name || null;
        if (this.transcript?.headerWritten) this.transcript.appendSessionInfo(name);
        return { type: "response", command: "set_session_name", success: true, data: { name: this.sessionName } };
      }

      case "new_session": {
        const previousId = this.sessionId;
        if (previousId) {
          await this._rpcRequest("session/close", { sessionId: previousId }, 10000).catch(() => { /* ignore close error */ });
        }
        this.messageCountSeed = 0;
        await this._openNewSession(this.cwd);
        if (this.preferredMode && this.preferredMode !== INHERIT_ACP_MODE && this.acpState.currentMode !== this.preferredMode) {
          await this._applyConfigOption("mode", this.preferredMode);
        }
        return { type: "response", command: "new_session", success: true, data: { cancelled: false } };
      }

      case "sync_acp_orchestration": {
        if (this.streaming || !this.sessionId) {
          return { type: "response", command: "sync_acp_orchestration", success: false, busy: true };
        }
        const savedModelId = this.acpState.currentModel?.id || null;
        const savedThinking = this.acpState.currentThinking || null;
        const savedMode = this.preferredMode && this.preferredMode !== INHERIT_ACP_MODE
          ? this.preferredMode
          : null;
        const hasHistory = this.messages.length > 0 || (this.messageCountSeed || 0) > 0;
        const savedMessages = [...this.messages];
        const previousId = this.sessionId;
        const previousFile = this.sessionFile;
        await this._rpcRequest("session/close", { sessionId: previousId }, 10000).catch(() => { /* ignore close error */ });
        if (hasHistory && previousFile && this.transcript?.headerWritten) {
          await this._loadExistingSessionFile(previousFile);
          if (!this.messages.length && savedMessages.length) {
            this.messages = savedMessages;
            this.messageCountSeed = Math.max(0, this.messageCountSeed - savedMessages.length);
            this.userMessageCountSeed = Math.max(0, this.userMessageCountSeed - savedMessages.filter(m => m.role === "user").length);
            this.assistantMessageCountSeed = Math.max(0, this.assistantMessageCountSeed - savedMessages.filter(m => m.role === "assistant").length);
          }
        } else {
          this.messageCountSeed = 0;
          await this._openNewSession(this.cwd);
        }
        if (savedMode && this.acpState.currentMode !== savedMode) {
          await this._applyConfigOption("mode", savedMode).catch(() => { /* ignore */ });
        }
        if (savedModelId && this.acpState.currentModel?.id !== savedModelId) {
          await this._applyConfigOption("model", savedModelId).catch(() => { /* ignore */ });
        }
        if (savedThinking && savedThinking !== "off" && this.acpState.thinkingLevels.includes(savedThinking) && this.acpState.currentThinking !== savedThinking) {
          await this._applyConfigOption("thought_level", savedThinking).catch(() => { /* ignore */ });
        }
        this.emit("session_updated");
        return {
          type: "response",
          command: "sync_acp_orchestration",
          success: true,
          data: { sessionFile: this.sessionFile, sessionId: this.sessionId, preservedHistory: hasHistory },
        };
      }

      case "switch_session": {
        const targetFile = String(cmd.sessionPath || "").trim();
        if (!targetFile) return { type: "response", command: "switch_session", success: false, error: "缺少目标会话路径" };
        const previousId = this.sessionId;
        if (previousId) {
          await this._rpcRequest("session/close", { sessionId: previousId }, 10000).catch(() => { /* ignore close error */ });
        }
        await this._loadExistingSessionFile(targetFile);
        return { type: "response", command: "switch_session", success: true, data: { cancelled: false } };
      }

      case "prompt":
        return this._prepareDesktopPrompt(cmd);
      case "steer": {
        if (!this.streaming || !cmd.message || this.pendingSteers.length >= 8) throw new Error("当前无法补充本轮消息");
        this.pendingSteers.push(cmd);
        try {
          if (this.pendingSteers.length === 1) await this._rpcNotify("session/cancel", { sessionId: this.sessionId });
          return { type: "response", command: cmd.type, success: true, data: { disposition: "interrupt-and-resume" } };
        } catch (error) { this.pendingSteers = []; throw error; }
      }

      case "abort": {
        if (this.activeTurn) this.activeTurn.cancelled = true;
        this.pendingSteers = [];
        for (const [uiId, pending] of this.pendingPermissions.entries()) {
          this.pendingPermissions.delete(uiId);
          this._rpcRespond(pending.rpcId, { outcome: { outcome: "cancelled" } }).catch(() => { /* ignore */ });
        }
        if (this.sessionId) {
          await this._rpcNotify("session/cancel", { sessionId: this.sessionId }).catch(() => { /* ignore */ });
        }
        return { type: "response", command: "abort", success: true };
      }

      case "compact":
        return this._startPromptTurn({ message: "/compact" });

      case "get_fork_messages":
      case "fork":
        return {
          type: "response",
          command: cmd.type,
          success: false,
          error: "Antigravity ACP 会话由官方运行时托管历史，暂不支持消息分支",
        };

      default:
        return {
          type: "response",
          command: cmd?.type || "unknown",
          success: false,
          error: `Antigravity ACP 暂不支持命令：${cmd?.type || "unknown"}`,
        };
    }
  }

  _rejectAll(err) {
    for (const { reject } of this.pending.values()) reject(err);
    this.pending.clear();
  }

  stop() {
    this.pendingSteers = [];
    this._stopBrainTranscriptPolling();
    if (!this.proc) return;
    this._flushInterruptedTurnUsage();
    this.transcript?.flushSync?.();
    const proc = this.proc;
    this.proc = null;
    this.stoppedProc = proc;
    this.streaming = false;
    this.activeTurn = null;
    this.pendingPermissions.clear();
    try { proc.stdin.end(); } catch { /* ignore */ }
    try { proc.kill(); } catch { /* ignore */ }
    this._rejectAll(createAcpStoppedError());
  }
}

module.exports = {
  ANTIGRAVITY_PROVIDER_ID,
  ANTIGRAVITY_PROVIDER_NAME,
  ACP_PROTOCOL_VERSION,
  ACP_STOPPED_CODE,
  INHERIT_ACP_MODE,
  VALID_ACP_MODES,
  ANTIGRAVITY_MODEL_PRICING,
  resolveAntigravityModelPricing,
  calculateAcpUsageCost,
  mapAcpUsage,
  resolveAntigravityBrainTranscriptPath,
  parseAcpStepModelInfo,
  subtractAcpUsage,
  sumPendingStepUsages,
  AcpBrainTranscriptReader,
  AntigravityAcpAdapter,
  AcpTranscriptMirror,
  resolveAgyBinary,
  spawnAgyBinary,
  buildAcpSessionFilePath,
  readAcpSessionHeader,
  parseAcpConfigState,
  normalizeAcpToolCall,
  extractAcpToolResult,
  formatPermissionPrompt,
};
