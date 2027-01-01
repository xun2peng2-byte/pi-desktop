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
const BRAIN_WATCH_DEBOUNCE_MS = 150;
const BRAIN_SYNC_MIN_INTERVAL_MS = 250;
const ABORT_WATCHDOG_MS = 1500;
const STEER_WATCHDOG_MS = 2000;
const DELTA_COALESCE_MS = 12;
const DELTA_COALESCE_MAX_CHARS = 2048;
const HEADER_FAST_READ_LIMIT = 4 * 1024 * 1024;
const HEADER_LARGE_LINE_THRESHOLD = 4096;
const HEADER_CACHE_LIMIT = 128;
const MAX_RETAINED_MESSAGES = 64;
const acpHeaderCache = new Map();
const META_NEEDLES = Object.freeze([
  Buffer.from('"session_info"'),
  Buffer.from('"model_change"'),
  Buffer.from('"thinking_level_change"'),
  Buffer.from('"swarm_mode_change"'),
  Buffer.from('"usage"'),
]);
const ACP_SWARM_TOOL_LABELS = Object.freeze({
  swarm: "蜂群调度",
  post_message: "蜂群发帖",
  read_board: "读取蜂群板",
  swarm_wait: "等待蜂群回复",
});
const ACP_SWARM_ACTIVE_HINT = "注意：当前运行在 pi-desktop ACP 聊天界面（非终端 TUI），请不要向用户输出 /swarm board 或 Alt+S 等终端快捷键提示。";
const ACP_SWARM_DISABLED_DIRECTIVE = "用户已关闭蜂群模式：本轮直接单代理完成，不要新增 swarm worker，不要继续派发蜂群任务。";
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

function applyParsedHeaderLine(lineText, state) {
  try {
    const entry = JSON.parse(lineText);
    if (entry && typeof entry.id === "string") state.lastEntryId = entry.id;
    if (entry && entry.type === "session_info" && typeof entry.name === "string") state.sessionName = entry.name;
    if (entry && entry.type === "model_change" && typeof (entry.modelId || entry.model) === "string") {
      state.lastModelId = entry.modelId || entry.model;
    }
    if (entry?.type === "thinking_level_change") state.lastThinking = entry.thinkingLevel;
    if (entry?.type === "swarm_mode_change" && typeof entry.enabled === "boolean") {
      state.lastSwarmMode = entry.enabled;
    }
    if (entry && entry.type === "message") {
      state.messageCount += 1;
      const role = entry.message && entry.message.role;
      if (role === "user") state.userMessages += 1;
      else if (role === "assistant") {
        state.assistantMessages += 1;
        if (entry.message.usage) addUsageToTotals(state.usageTotals, entry.message.usage, entry.message.model || state.lastModelId);
      }
    } else if (entry && entry.type === "usage" && entry.usage) {
      addUsageToTotals(state.usageTotals, entry.usage, entry.model || state.lastModelId);
    }
  } catch {
    /* ignore malformed line */
  }
}

function processHeaderLineBuffer(lineBuf, state) {
  if (!lineBuf.length) return true;
  let end = lineBuf.length;
  if (lineBuf[end - 1] === 13) end -= 1;
  let start = 0;
  while (start < end && (lineBuf[start] === 32 || lineBuf[start] === 9)) start += 1;
  if (start >= end) return true;
  const trimmed = start > 0 || end < lineBuf.length ? lineBuf.subarray(start, end) : lineBuf;
  if (!state.header) {
    state.header = JSON.parse(trimmed.toString("utf8"));
    return state.header?.type === "session";
  }
  // Skip full JSON.parse on huge non-meta/non-usage lines (e.g. base64 images or large toolResult dumps).
  if (trimmed.length > HEADER_LARGE_LINE_THRESHOLD && !META_NEEDLES.some((needle) => trimmed.includes(needle))) {
    const head = trimmed.subarray(0, Math.min(256, trimmed.length)).toString("utf8");
    const tail = trimmed.subarray(Math.max(0, trimmed.length - 256)).toString("utf8");
    const idMatch = tail.match(/"id"\s*:\s*"([^"]+)"/) || head.match(/"id"\s*:\s*"([^"]+)"/);
    if (idMatch) state.lastEntryId = idMatch[1];
    if (/"type"\s*:\s*"message"/.test(head)) {
      state.messageCount += 1;
      const roleMatch = head.match(/"role"\s*:\s*"(user|assistant|toolResult)"/);
      if (roleMatch) {
        if (roleMatch[1] === "user") state.userMessages += 1;
        else if (roleMatch[1] === "assistant") state.assistantMessages += 1;
      }
    }
    return true;
  }
  applyParsedHeaderLine(trimmed.toString("utf8"), state);
  return true;
}

function cloneHeaderState(state) {
  if (!state) return null;
  return {
    ...state,
    header: state.header ? { ...state.header, ...(state.header.acp ? { acp: { ...state.header.acp } } : {}) } : null,
    usageTotals: state.usageTotals ? { ...state.usageTotals } : { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, cost: 0 },
  };
}

function touchHeaderCache(filePath, entry) {
  acpHeaderCache.delete(filePath);
  acpHeaderCache.set(filePath, entry);
  while (acpHeaderCache.size > HEADER_CACHE_LIMIT) {
    acpHeaderCache.delete(acpHeaderCache.keys().next().value);
  }
}

function scanHeaderBuffer(buffer, state) {
  let cursor = 0;
  let lastCompleteEnd = 0;
  while (cursor < buffer.length) {
    const nl = buffer.indexOf(10, cursor);
    const lineEnd = nl === -1 ? buffer.length : nl;
    if (!processHeaderLineBuffer(buffer.subarray(cursor, lineEnd), state)) return { ok: false, lastCompleteEnd };
    if (nl === -1) break;
    lastCompleteEnd = nl + 1;
    cursor = nl + 1;
  }
  return { ok: true, lastCompleteEnd };
}

async function readAcpSessionHeader(filePath, io = fs) {
  if (!filePath) return null;
  const useCache = io === fs;
  const state = {
    header: null,
    lastEntryId: null,
    sessionName: null,
    lastModelId: null,
    lastThinking: null,
    lastSwarmMode: null,
    messageCount: 0,
    userMessages: 0,
    assistantMessages: 0,
    usageTotals: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, cost: 0 },
  };
  let stream;
  try {
    const fsp = io && io.promises;
    if (fsp && typeof fsp.stat === "function" && typeof fsp.readFile === "function") {
      const stat = await fsp.stat(filePath);
      if (useCache && stat && Number.isSafeInteger(stat.size)) {
        const cached = acpHeaderCache.get(filePath);
        if (cached && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) {
          touchHeaderCache(filePath, cached);
          return cloneHeaderState(cached.state);
        }
        // Incremental append-only scan when the file only grew since last read.
        if (
          cached && cached.state?.header && cached.scannedBytes > 0 && stat.size > cached.scannedBytes
          && (stat.size - cached.scannedBytes) <= HEADER_FAST_READ_LIMIT
          && typeof fsp.open === "function"
        ) {
          const deltaLen = stat.size - cached.scannedBytes;
          const handle = await fsp.open(filePath, "r");
          try {
            const deltaBuf = Buffer.allocUnsafe(deltaLen);
            let totalRead = 0;
            while (totalRead < deltaLen) {
              const { bytesRead } = await handle.read(deltaBuf, totalRead, deltaLen - totalRead, cached.scannedBytes + totalRead);
              if (bytesRead === 0) break;
              totalRead += bytesRead;
            }
            const nextState = cloneHeaderState(cached.state);
            const slice = totalRead === deltaLen ? deltaBuf : deltaBuf.subarray(0, totalRead);
            const res = scanHeaderBuffer(slice, nextState);
            if (res.ok && nextState.header) {
              const nextEntry = {
                size: stat.size,
                mtimeMs: stat.mtimeMs,
                scannedBytes: cached.scannedBytes + res.lastCompleteEnd,
                state: nextState,
              };
              touchHeaderCache(filePath, nextEntry);
              return cloneHeaderState(nextState);
            }
          } finally {
            await handle.close();
          }
        }
      }
      if (stat && Number.isSafeInteger(stat.size) && stat.size <= HEADER_FAST_READ_LIMIT) {
        const buffer = await fsp.readFile(filePath);
        const res = scanHeaderBuffer(buffer, state);
        if (!res.ok) return null;
        if (useCache && state.header) {
          touchHeaderCache(filePath, {
            size: stat.size,
            mtimeMs: stat.mtimeMs,
            scannedBytes: res.lastCompleteEnd,
            state: cloneHeaderState(state),
          });
        }
        return state.header && state;
      }
    }
    stream = io.createReadStream(filePath);
    const parts = [];
    let pendingLength = 0;
    let totalBytes = 0;
    let lastCompleteEnd = 0;
    for await (const rawChunk of stream) {
      const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(String(rawChunk), "utf8");
      let cursor = 0;
      let nl = chunk.indexOf(10, cursor);
      while (nl !== -1) {
        const seg = chunk.subarray(cursor, nl);
        const lineBuf = pendingLength ? Buffer.concat([...parts, seg], pendingLength + seg.length) : seg;
        parts.length = 0;
        pendingLength = 0;
        if (!processHeaderLineBuffer(lineBuf, state)) return null;
        cursor = nl + 1;
        lastCompleteEnd = totalBytes + cursor;
        nl = chunk.indexOf(10, cursor);
      }
      if (cursor < chunk.length) {
        const rem = chunk.subarray(cursor);
        parts.push(rem);
        pendingLength += rem.length;
      }
      totalBytes += chunk.length;
    }
    if (pendingLength) {
      if (!processHeaderLineBuffer(Buffer.concat(parts, pendingLength), state)) return null;
    }
    if (useCache && state.header && io.promises?.stat) {
      try {
        const stat = await io.promises.stat(filePath);
        if (stat && Number.isSafeInteger(stat.size)) {
          touchHeaderCache(filePath, {
            size: stat.size,
            mtimeMs: stat.mtimeMs,
            scannedBytes: lastCompleteEnd,
            state: cloneHeaderState(state),
          });
        }
      } catch { /* ignore stat failure */ }
    }
    return state.header && state;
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
  const resolvedThinkingLevels = thinkingLevels.length ? thinkingLevels : ["off"];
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
          ...(reasoning && thinkingLevels.length ? { levels: [...thinkingLevels] } : {}),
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
        const reasoning = thinkingLevels.length > 0;
        return {
          provider: ANTIGRAVITY_PROVIDER_ID,
          id,
          name: String(item.name || item.modelId),
          api: ANTIGRAVITY_PROVIDER_ID,
          reasoning,
          ...(reasoning ? { levels: [...thinkingLevels] } : {}),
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
    thinkingLevels: resolvedThinkingLevels,
    currentThinking: currentModel && currentModel.reasoning ? currentThinking : "off",
    modes,
    currentMode,
    acpMode: currentMode,
    acpModes: modes,
    selectionError: previous.selectionError || null,
    contextWindow,
    supportsImage,
  };
}

function sanitizeBriefText(value, limit = 120) {
  if (typeof value !== "string") return "";
  const cleaned = value
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\b(?:sk-[a-zA-Z0-9_-]{12,}|gh[pousr]_\w{12,}|eyJ[\w-]+\.[\w-]+\.[\w-]+)\b/g, "[redacted]")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.length > limit ? `${cleaned.slice(0, limit - 1)}…` : cleaned;
}

function conciseTargetPath(rawTarget, cwd) {
  const value = typeof rawTarget === "string" ? rawTarget.trim() : "";
  if (!value) return "";
  if (/^https?:\/\//i.test(value)) {
    try {
      const parsed = new URL(value);
      return sanitizeBriefText(parsed.host + (parsed.pathname && parsed.pathname !== "/" ? parsed.pathname : ""), 120);
    } catch {
      return sanitizeBriefText(value, 120);
    }
  }
  if (cwd && path.isAbsolute(value)) {
    const rel = path.relative(cwd, value);
    if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
      return sanitizeBriefText(rel.replace(/\\/g, "/"), 120);
    }
    return sanitizeBriefText(path.basename(value), 120);
  }
  return sanitizeBriefText(value.replace(/\\/g, "/"), 120);
}

function extractAcpLocations(update = {}) {
  if (!Array.isArray(update?.locations)) return [];
  const out = [];
  for (const loc of update.locations) {
    if (!loc || typeof loc !== "object") continue;
    const locPath = typeof loc.path === "string" && loc.path.trim() ? loc.path.trim() : "";
    if (!locPath) continue;
    const line = Number.isFinite(Number(loc.line)) && Number(loc.line) >= 0 ? Math.trunc(Number(loc.line)) : undefined;
    out.push({ path: locPath, ...(line !== undefined ? { line } : {}) });
  }
  return out;
}

function synthesizeUnifiedDiff(filePath, oldText, newText) {
  const hasOld = typeof oldText === "string";
  const hasNew = typeof newText === "string";
  if (!hasOld && !hasNew) return "";
  const label = typeof filePath === "string" && filePath.trim() ? filePath.trim().replace(/\\/g, "/") : "file";
  const splitLines = (text) => {
    if (!text) return [];
    const normalized = text.replace(/\r\n/g, "\n");
    const lines = normalized.split("\n");
    if (lines.length && lines[lines.length - 1] === "") lines.pop();
    return lines;
  };
  const oldLines = hasOld ? splitLines(oldText) : [];
  const newLines = hasNew ? splitLines(newText) : [];
  if (oldLines.length === newLines.length && oldLines.every((line, i) => line === newLines[i])) {
    return "";
  }
  let prefix = 0;
  const minLen = Math.min(oldLines.length, newLines.length);
  while (prefix < minLen && oldLines[prefix] === newLines[prefix]) prefix += 1;
  let suffix = 0;
  while (
    suffix < (minLen - prefix)
    && oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  const ctx = 3;
  const ctxBeforeStart = Math.max(0, prefix - ctx);
  const oldMidEnd = oldLines.length - suffix;
  const newMidEnd = newLines.length - suffix;
  const ctxAfterEndOld = Math.min(oldLines.length, oldMidEnd + ctx);
  const oldStart = oldLines.length === 0 ? 0 : ctxBeforeStart + 1;
  const newStart = newLines.length === 0 ? 0 : ctxBeforeStart + 1;
  const maxChangedLines = 400;
  const removed = oldLines.slice(prefix, oldMidEnd);
  const added = newLines.slice(prefix, newMidEnd);
  const beforeCtx = oldLines.slice(ctxBeforeStart, prefix);
  const afterCtx = oldLines.slice(oldMidEnd, ctxAfterEndOld);
  const oldCount = beforeCtx.length + removed.length + afterCtx.length;
  const newCount = beforeCtx.length + added.length + afterCtx.length;
  const lines = [
    `--- ${hasOld ? `a/${label}` : "/dev/null"}`,
    `+++ ${hasNew ? `b/${label}` : "/dev/null"}`,
    `@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`,
  ];
  for (const line of beforeCtx) lines.push(` ${line}`);
  const truncOld = removed.length > maxChangedLines;
  for (const line of (truncOld ? removed.slice(0, maxChangedLines) : removed)) lines.push(`-${line}`);
  if (truncOld) lines.push(`-... (${removed.length - maxChangedLines} more lines omitted)`);
  const truncNew = added.length > maxChangedLines;
  for (const line of (truncNew ? added.slice(0, maxChangedLines) : added)) lines.push(`+${line}`);
  if (truncNew) lines.push(`+... (${added.length - maxChangedLines} more lines omitted)`);
  for (const line of afterCtx) lines.push(` ${line}`);
  return lines.join("\n");
}

function classifyAcpToolMeta(toolName, args = {}, update = {}, cwd = "") {
  const lower = String(toolName || "").toLowerCase();
  const locations = extractAcpLocations(update);
  if (Object.prototype.hasOwnProperty.call(ACP_SWARM_TOOL_LABELS, lower)) {
    const label = ACP_SWARM_TOOL_LABELS[lower];
    const swarmKind = lower === "read_board" ? "read" : "execute";
    let swarmTarget = "";
    if (lower === "swarm") {
      swarmTarget = sanitizeBriefText([args.action, args.name || args.title].filter(Boolean).join(" "), 120);
    } else if (lower === "post_message") {
      swarmTarget = sanitizeBriefText(String(args.text || ""), 80);
    } else if (lower === "read_board") {
      swarmTarget = args.status
        ? "status"
        : (args.since != null
          ? `since #${args.since}`
          : (Array.isArray(args.seqs) && args.seqs.length ? `#${args.seqs.join(",")}` : ""));
    } else if (lower === "swarm_wait") {
      swarmTarget = args.mentions_only === false ? "all" : "";
    }
    const swarmTitle = sanitizeBriefText(swarmTarget ? `${label} · ${swarmTarget}` : label, 120);
    return { title: swarmTitle, kind: swarmKind, target: swarmTarget, ...(locations.length ? { locations } : {}) };
  }
  const rawKind = String(update?.kind || "").toLowerCase();
  let kind = "other";
  if (["read", "ls", "view_file", "view_file_outline", "view_code_item", "list_dir", "list_directory"].includes(lower) || rawKind === "read") {
    kind = "read";
  } else if (["grep", "find", "grep_search", "find_by_name", "glob", "search", "search_files", "search_code"].includes(lower) || rawKind === "search") {
    kind = "search";
  } else if (["write", "edit", "apply_patch", "artifact", "draw_diagram", "write_to_file", "replace_file_content", "multi_replace_file_content"].includes(lower) || ["edit", "write", "delete", "move"].includes(rawKind)) {
    kind = "edit";
  } else if (["bash", "run_command", "command_status", "send_command_input", "ssh_exec", "ssh_transfer", "database", "window_debug", "remote_pc"].includes(lower) || lower.startsWith("pi_worker_") || rawKind === "execute") {
    kind = "execute";
  } else if (["search_web", "read_url", "read_url_content", "browser", "fetch"].includes(lower) || lower.startsWith("browser_") || rawKind === "fetch") {
    kind = "fetch";
  } else if (rawKind === "think") {
    kind = "think";
  }

  const firstLocation = locations[0]?.path || "";
  const rawTarget = args.path || args.file_path || args.Path || args.TargetFile || args.AbsolutePath || args.DirectoryPath
    || args.SearchPath || args.Url || args.url || args.query || args.Query || args.pattern || args.Pattern
    || args.command || args.CommandLine || args.connection || args.source || firstLocation || "";
  const target = kind === "execute" && (args.command || args.CommandLine)
    ? sanitizeBriefText(String(args.command || args.CommandLine), 120)
    : conciseTargetPath(String(rawTarget || ""), cwd);
  const title = sanitizeBriefText(typeof update?.title === "string" && update.title.trim()
    ? update.title
    : (target ? `${toolName} ${target}` : toolName), 120);
  return {
    title,
    kind,
    ...(rawKind ? { rawKind } : {}),
    target,
    ...(locations.length ? { locations } : {}),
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

  if (["read_file", "view_file", "view_file_outline", "view_code_item"].includes(rawName)) {
    const filePath = rawArgs.Path || rawArgs.path || rawArgs.AbsolutePath || rawArgs.File || firstPath || "";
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
  if (rawName === "write_file" || rawName === "write_to_file") {
    const filePath = rawArgs.Path || rawArgs.path || rawArgs.TargetFile || firstPath || "";
    const content = rawArgs.Content ?? rawArgs.CodeContent ?? rawArgs.content;
    return {
      toolName: "write",
      args: {
        ...rawArgs,
        ...(filePath ? { path: filePath } : {}),
        ...(typeof content === "string" ? { content } : {}),
      },
    };
  }
  if (["edit_file", "replace_file_content", "multi_replace_file_content"].includes(rawName)) {
    const filePath = rawArgs.Path || rawArgs.path || rawArgs.TargetFile || firstPath || "";
    const rawEdits = Array.isArray(rawArgs.Edits) ? rawArgs.Edits
      : Array.isArray(rawArgs.edits) ? rawArgs.edits
        : Array.isArray(rawArgs.ReplacementChunks) ? rawArgs.ReplacementChunks : null;
    const edits = rawEdits
      ? rawEdits
        .filter((item) => item && typeof item === "object")
        .map((item) => {
          const oldText = typeof item.oldText === "string" ? item.oldText
            : typeof item.Target === "string" ? item.Target
              : typeof item.TargetContent === "string" ? item.TargetContent
                : typeof item.old_string === "string" ? item.old_string : undefined;
          const newText = typeof item.newText === "string" ? item.newText
            : typeof item.Replacement === "string" ? item.Replacement
              : typeof item.ReplacementContent === "string" ? item.ReplacementContent
                : typeof item.new_string === "string" ? item.new_string : undefined;
          return {
            ...item,
            ...(oldText !== undefined ? { oldText } : {}),
            ...(newText !== undefined ? { newText } : {}),
          };
        })
        .filter((item) => item.oldText !== undefined || item.newText !== undefined)
      : null;
    const singleOld = typeof rawArgs.Target === "string" ? rawArgs.Target
      : typeof rawArgs.TargetContent === "string" ? rawArgs.TargetContent : undefined;
    const singleNew = typeof rawArgs.Replacement === "string" ? rawArgs.Replacement
      : typeof rawArgs.ReplacementContent === "string" ? rawArgs.ReplacementContent : undefined;
    return {
      toolName: "edit",
      args: {
        ...rawArgs,
        ...(filePath ? { path: filePath } : {}),
        ...(singleOld !== undefined ? { oldText: singleOld } : {}),
        ...(singleNew !== undefined ? { newText: singleNew } : {}),
        ...(edits && edits.length ? { edits } : {}),
      },
    };
  }
  if (["run_command", "command_status", "send_command_input"].includes(rawName)) {
    const command = rawArgs.CommandLine || rawArgs.command || update.title || "";
    return {
      toolName: "bash",
      args: {
        ...rawArgs,
        ...(command ? { command } : {}),
      },
    };
  }
  if (rawName === "grep_search") {
    const query = rawArgs.Query || rawArgs.query || "";
    const searchPath = rawArgs.SearchPath || rawArgs.path || firstPath || "";
    return {
      toolName: "grep",
      args: { ...rawArgs, ...(query ? { query } : {}), ...(searchPath ? { path: searchPath } : {}) },
    };
  }
  if (rawName === "find_by_name") {
    const pattern = rawArgs.Pattern || rawArgs.pattern || "";
    const searchPath = rawArgs.SearchDirectory || rawArgs.path || firstPath || "";
    return {
      toolName: "find",
      args: { ...rawArgs, ...(pattern ? { pattern } : {}), ...(searchPath ? { path: searchPath } : {}) },
    };
  }
  if (rawName === "list_dir" || rawName === "list_directory") {
    const dirPath = rawArgs.DirectoryPath || rawArgs.Path || rawArgs.path || firstPath || "";
    return {
      toolName: "ls",
      args: { ...rawArgs, ...(dirPath ? { path: dirPath } : {}) },
    };
  }
  if (rawName === "search_web") {
    const query = rawArgs.query || rawArgs.Query || "";
    return { toolName: "search_web", args: { ...rawArgs, ...(query ? { query } : {}) } };
  }
  if (rawName === "read_url_content") {
    const url = rawArgs.Url || rawArgs.url || "";
    return { toolName: "read_url", args: { ...rawArgs, ...(url ? { url } : {}) } };
  }
  const desktopName = rawName.match(/^(?:mcp__|mcp_)?pi[-_]desktop[-_]session(?:__|[_./:])(artifact|draw_diagram|exit_plan_mode|window_debug|database|memory|browser|generate_image|describe_image|ssh_exec|ssh_list|ssh_transfer|remote_pc)$/i);
  if (desktopName) return { toolName: desktopName[1].toLowerCase(), args: { ...rawArgs } };
  const piWorkerMatch = rawName.match(/(?:^|[_/:.-])(pi_worker_(?:list_models|run|start|wait|status|message|abort))$/i);
  if (piWorkerMatch) {
    return { toolName: piWorkerMatch[1].toLowerCase(), args: { ...rawArgs } };
  }
  return { toolName: rawName, args: { ...rawArgs } };
}

function extractAcpToolResult(update = {}) {
  const textParts = [];
  const imageParts = [];
  const diffs = [];
  const terminals = [];
  const resources = [];
  const details = {};
  if (Array.isArray(update.content)) {
    for (const item of update.content) {
      if (!item || typeof item !== "object") continue;
      if (item.type === "content" && item.content && item.content.type === "text" && typeof item.content.text === "string") {
        textParts.push(item.content.text);
      } else if (item.type === "content" && item.content && item.content.type === "image" && typeof item.content.data === "string" && item.content.data) {
        imageParts.push({ type: "image", data: item.content.data, mimeType: item.content.mimeType || "image/png" });
      } else if (item.type === "content" && item.content && item.content.type === "resource_link" && item.content.uri) {
        const res = {
          uri: String(item.content.uri),
          ...(item.content.name ? { name: String(item.content.name) } : {}),
          ...(item.content.mimeType ? { mimeType: String(item.content.mimeType) } : {}),
        };
        resources.push(res);
      } else if (item.type === "content" && item.content && item.content.type === "resource" && item.content.resource) {
        const r = item.content.resource;
        if (r.uri) {
          resources.push({
            uri: String(r.uri),
            ...(r.mimeType ? { mimeType: String(r.mimeType) } : {}),
          });
        }
        if (typeof r.text === "string" && r.text) textParts.push(r.text);
      } else if (item.type === "image" && typeof item.data === "string" && item.data) {
        imageParts.push({ type: "image", data: item.data, mimeType: item.mimeType || "image/png" });
      } else if (item.type === "text" && typeof item.text === "string") {
        textParts.push(item.text);
      } else if (item.type === "resource_link" && item.uri) {
        resources.push({
          uri: String(item.uri),
          ...(item.name ? { name: String(item.name) } : {}),
          ...(item.mimeType ? { mimeType: String(item.mimeType) } : {}),
        });
      } else if (item.type === "resource" && item.resource) {
        const r = item.resource;
        if (r.uri) resources.push({ uri: String(r.uri), ...(r.mimeType ? { mimeType: String(r.mimeType) } : {}) });
        if (typeof r.text === "string" && r.text) textParts.push(r.text);
      } else if (item.type === "terminal") {
        const terminalId = typeof item.terminalId === "string" ? item.terminalId : "";
        if (terminalId) {
          terminals.push({
            terminalId,
            ...(typeof item.output === "string" ? { output: item.output } : {}),
          });
        }
        if (typeof item.output === "string" && item.output) textParts.push(item.output);
      } else if (item.type === "diff") {
        const diffPath = typeof item.path === "string" ? item.path : "";
        const header = diffPath ? `[diff] ${diffPath}` : "[diff]";
        textParts.push(header);
        if (diffPath && !details.path) details.path = diffPath;
        const explicitPatch = typeof item.patch === "string" && item.patch ? item.patch
          : (typeof item.diff === "string" && item.diff ? item.diff : "");
        const hasOld = typeof item.oldText === "string";
        const hasNew = typeof item.newText === "string";
        const patchText = explicitPatch || ((hasOld || hasNew) ? synthesizeUnifiedDiff(diffPath, item.oldText, item.newText) : "");
        if (patchText && !details.patch) details.patch = patchText;
        diffs.push({
          ...(diffPath ? { path: diffPath } : {}),
          ...(hasOld ? { oldText: item.oldText } : {}),
          ...(hasNew ? { newText: item.newText } : {}),
          ...(patchText ? { patch: patchText } : {}),
        });
      }
    }
  }
  if (diffs.length) details.diffs = diffs;
  if (terminals.length) details.terminals = terminals;
  if (resources.length) details.resources = resources;
  let exitCode;
  if (update.rawOutput && typeof update.rawOutput === "object") {
    const rawCode = update.rawOutput.exitCode ?? update.rawOutput.exit_code ?? update.rawOutput.exitStatus ?? update.rawOutput.code;
    if (typeof rawCode === "number" && Number.isInteger(rawCode)) exitCode = rawCode;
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
  const content = [
    ...(text ? [{ type: "text", text }] : []),
    ...imageParts,
  ];
  return {
    isError,
    result: {
      content,
      ...(exitCode !== undefined ? { exitCode } : {}),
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

function resolveAntigravitySwarmMembersPath({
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
  return path.join(baseDir, "brain", sid, ".system_generated", "swarm", "members.json");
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

  async fastForwardAsync() {
    await this.readNewEventsAsync();
  }
}

function formatPermissionPrompt(params = {}) {
  const toolCall = params.toolCall || {};
  const title = toolCall.title ? `Antigravity 权限确认 · ${toolCall.title}` : "Antigravity 权限确认";
  const detailLines = [];
  if (toolCall.kind) detailLines.push(`操作类型：${toolCall.kind}`);
  if (toolCall.name) detailLines.push(`工具：${toolCall.name}`);
  const rawInput = toolCall.rawInput || toolCall.args;
  const locations = extractAcpLocations(toolCall);
  let command = "";
  let targetPath = "";
  let diff = null;
  if (rawInput && typeof rawInput === "object") {
    command = String(rawInput.CommandLine || rawInput.command || "");
    targetPath = String(rawInput.Path || rawInput.path || rawInput.TargetFile || rawInput.file_path || locations[0]?.path || "");
    if (command) detailLines.push(`命令：${command}`);
    else if (targetPath) detailLines.push(`路径：${targetPath}`);
    const oldText = typeof rawInput.oldText === "string" ? rawInput.oldText
      : typeof rawInput.Target === "string" ? rawInput.Target
        : typeof rawInput.TargetContent === "string" ? rawInput.TargetContent : undefined;
    const newText = typeof rawInput.newText === "string" ? rawInput.newText
      : typeof rawInput.Replacement === "string" ? rawInput.Replacement
        : typeof rawInput.ReplacementContent === "string" ? rawInput.ReplacementContent : undefined;
    if (oldText !== undefined || newText !== undefined) {
      const patch = synthesizeUnifiedDiff(targetPath, oldText, newText);
      diff = { ...(targetPath ? { path: targetPath } : {}), ...(oldText !== undefined ? { oldText } : {}), ...(newText !== undefined ? { newText } : {}), ...(patch ? { patch } : {}) };
    }
  } else if (locations[0]?.path) {
    targetPath = locations[0].path;
    detailLines.push(`路径：${targetPath}`);
  }
  if (!diff && Array.isArray(toolCall.content)) {
    const diffItem = toolCall.content.find((item) => item && item.type === "diff");
    if (diffItem) {
      const diffPath = typeof diffItem.path === "string" ? diffItem.path : targetPath;
      const patch = typeof diffItem.patch === "string" && diffItem.patch ? diffItem.patch
        : (typeof diffItem.diff === "string" && diffItem.diff ? diffItem.diff
          : synthesizeUnifiedDiff(diffPath, diffItem.oldText, diffItem.newText));
      diff = {
        ...(diffPath ? { path: diffPath } : {}),
        ...(typeof diffItem.oldText === "string" ? { oldText: diffItem.oldText } : {}),
        ...(typeof diffItem.newText === "string" ? { newText: diffItem.newText } : {}),
        ...(patch ? { patch } : {}),
      };
    }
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
    acpPermission: {
      toolCall: {
        ...(toolCall.toolCallId ? { toolCallId: String(toolCall.toolCallId) } : {}),
        ...(toolCall.name ? { name: String(toolCall.name) } : {}),
        ...(toolCall.title ? { title: String(toolCall.title) } : {}),
        ...(toolCall.kind ? { kind: String(toolCall.kind) } : {}),
        ...(command ? { command } : {}),
        ...(targetPath ? { path: targetPath } : {}),
        ...(locations.length ? { locations } : {}),
        ...(rawInput && typeof rawInput === "object" ? { rawInput } : {}),
        ...(diff ? { diff } : {}),
      },
      options,
    },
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

  appendSwarmModeChange(enabled) {
    if (typeof enabled !== "boolean") return null;
    return this.append({
      type: "swarm_mode_change",
      enabled,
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
    abortWatchdogMs = ABORT_WATCHDOG_MS,
    steerWatchdogMs = STEER_WATCHDOG_MS,
    deltaCoalesceMs = DELTA_COALESCE_MS,
    detachIdleOnCrash = false,
    getSessionConfig = null,
    desktop = null,
    acpHost = null,
    antigravityAcp = null,
    lazyOpen = !!acpHost,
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
    this.acpHost = acpHost || null;
    this.antigravityAcp = antigravityAcp || null;
    this.lazyOpen = !!lazyOpen;
    this.detachIdleOnCrash = !!detachIdleOnCrash;
    this.isFullAccess = isFullAccess;
    this.pendingSteers = [];
    this.getSessionConfig = typeof getSessionConfig === "function" ? getSessionConfig : null;
    this.transcriptPollMs = Number.isFinite(Number(transcriptPollMs))
      ? Math.max(0, Number(transcriptPollMs))
      : BRAIN_TRANSCRIPT_POLL_MS;
    this.abortWatchdogMs = Number.isFinite(Number(abortWatchdogMs)) && Number(abortWatchdogMs) > 0
      ? Number(abortWatchdogMs)
      : ABORT_WATCHDOG_MS;
    this.steerWatchdogMs = Number.isFinite(Number(steerWatchdogMs)) && Number(steerWatchdogMs) > 0
      ? Number(steerWatchdogMs)
      : STEER_WATCHDOG_MS;
    this.deltaCoalesceMs = Number.isFinite(Number(deltaCoalesceMs)) && Number(deltaCoalesceMs) >= 0
      ? Number(deltaCoalesceMs)
      : DELTA_COALESCE_MS;

    this.proc = null;
    this.stoppedProc = null;
    this.conn = null;
    this.started = false;
    this.remoteSessionReady = false;
    this._remoteSessionPromise = null;
    this._promptPreparing = false;
    this._resumingSteer = false;
    this._prepareAbortSeq = 0;
    this._openEpoch = 0;
    this._pendingResumeFile = null;
    this._pendingResumeParsed = null;
    this._initialModelAttempted = null;
    this._desiredInitialModelId = null;
    this._desiredInitialThinking = null;
    this._lazyModelOverride = false;
    this._lazyThinkingOverride = false;
    this.swarmMode = false;
    this._lazySwarmModeOverride = false;
    this._abortWatchdog = null;
    this._steerWatchdog = null;
    this._pendingDelta = null;
    this._brainWatcher = null;
    this._brainWatchDebounce = null;
    this._lastBrainSyncAt = 0;
    this._brainSynced = false;
    this._swarmToolSeen = false;
    this._configApplySeq = 0;
    this._lastAppliedConfigSeq = 0;
    this.currentPlan = null;
    this._memoryEvictedCount = 0;
    this._memoryEvictedUsers = 0;
    this._memoryEvictedAssistants = 0;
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
    return this.acpHost ? this.started : !!this.proc;
  }

  get busy() {
    return !!(this.streaming || this._promptPreparing || this._resumingSteer);
  }

  getLiveTurnSnapshot() {
    const turn = this.activeTurn;
    if (!this.streaming || !turn) return null;
    const assistantMessage = turn.assistant
      ? {
        ...turn.assistant,
        content: Array.isArray(turn.assistant.content)
          ? turn.assistant.content.map((part) => (part && typeof part === "object" ? structuredClone(part) : part))
          : [],
      }
      : null;
    const activeTools = [];
    if (turn.tools instanceof Map) {
      for (const rec of turn.tools.values()) {
        if (!rec || rec.finished) continue;
        activeTools.push({
          toolCallId: rec.toolCallId,
          toolName: rec.toolName,
          args: rec.args && typeof rec.args === "object" ? structuredClone(rec.args) : {},
          partialResult: rec.partialResult ? structuredClone(rec.partialResult) : null,
          ...(rec.meta ? {
            title: rec.meta.title,
            kind: rec.meta.kind,
            ...(rec.meta.rawKind ? { rawKind: rec.meta.rawKind } : {}),
            target: rec.meta.target,
            ...(Array.isArray(rec.meta.locations) && rec.meta.locations.length ? { locations: rec.meta.locations.map((l) => ({ ...l })) } : {}),
          } : {}),
          ...(rec.status ? { status: rec.status } : {}),
          startedAt: Number.isFinite(rec.startedAt) ? rec.startedAt : (turn.stepStartedAt || turn.startedAt || Date.now()),
        });
      }
    }
    const phase = this.pendingPermissions.size > 0
      ? "waiting"
      : activeTools.length > 0
        ? "tool"
        : turn.assistant && turn.textIndex >= 0
          ? "responding"
          : "thinking";
    const plan = Array.isArray(turn.plan)
      ? turn.plan.map((item) => ({ ...item }))
      : (Array.isArray(this.currentPlan) ? this.currentPlan.map((item) => ({ ...item })) : null);
    return { phase, assistantMessage, activeTools, ...(plan ? { plan } : {}) };
  }

  _pushMessage(message) {
    this.messages.push(message);
    if (this.transcript?.headerWritten && this.messages.length > MAX_RETAINED_MESSAGES) {
      const evicted = this.messages.shift();
      this._memoryEvictedCount += 1;
      if (evicted?.role === "user") this._memoryEvictedUsers += 1;
      else if (evicted?.role === "assistant") this._memoryEvictedAssistants += 1;
    }
  }

  _resetMessageCounters() {
    this.messages = [];
    this.messageCountSeed = 0;
    this.userMessageCountSeed = 0;
    this.assistantMessageCountSeed = 0;
    this._memoryEvictedCount = 0;
    this._memoryEvictedUsers = 0;
    this._memoryEvictedAssistants = 0;
  }

  _clearAbortWatchdog() {
    if (!this._abortWatchdog) return;
    clearTimeout(this._abortWatchdog);
    this._abortWatchdog = null;
  }

  _clearSteerWatchdog() {
    if (!this._steerWatchdog) return;
    clearTimeout(this._steerWatchdog);
    this._steerWatchdog = null;
  }

  _clearPendingDelta() {
    if (!this._pendingDelta) return;
    if (this._pendingDelta.timer) clearTimeout(this._pendingDelta.timer);
    this._pendingDelta = null;
  }

  _flushPendingDelta() {
    const pending = this._pendingDelta;
    if (!pending) return;
    if (pending.timer) clearTimeout(pending.timer);
    this._pendingDelta = null;
    if (!pending.delta) return;
    this.emit("event", {
      type: "message_update",
      assistantMessageEvent: {
        type: pending.type,
        contentIndex: pending.contentIndex,
        delta: pending.delta,
      },
    });
  }

  _queueDelta(type, contentIndex, text) {
    if (!text) return;
    const turn = this.activeTurn;
    const firstSet = turn
      ? (type === "thinking_delta" ? turn.flushedFirstThinking : turn.flushedFirstText)
      : null;
    // Zero-TTFT guarantee: first delta of every thinking or text block flushes synchronously at 0ms.
    if (!firstSet || !firstSet.has(contentIndex) || !(this.deltaCoalesceMs > 0)) {
      if (this._pendingDelta) this._flushPendingDelta();
      if (firstSet) firstSet.add(contentIndex);
      this.emit("event", {
        type: "message_update",
        assistantMessageEvent: { type, contentIndex, delta: text },
      });
      return;
    }
    if (this._pendingDelta && this._pendingDelta.type === type && this._pendingDelta.contentIndex === contentIndex) {
      this._pendingDelta.delta += text;
      if (this._pendingDelta.delta.length >= DELTA_COALESCE_MAX_CHARS) {
        this._flushPendingDelta();
      }
      return;
    }
    if (this._pendingDelta) this._flushPendingDelta();
    if (text.length >= DELTA_COALESCE_MAX_CHARS) {
      this.emit("event", {
        type: "message_update",
        assistantMessageEvent: { type, contentIndex, delta: text },
      });
      return;
    }
    const timer = setTimeout(() => this._flushPendingDelta(), this.deltaCoalesceMs);
    if (typeof timer.unref === "function") timer.unref();
    this._pendingDelta = { type, contentIndex, delta: text, timer };
  }

  _closeOpenThinkingBlock(turn = this.activeTurn) {
    if (!turn || !turn.assistant || turn.thinkingIndex < 0) return;
    this._flushPendingDelta();
    const idx = turn.thinkingIndex;
    const part = turn.assistant.content[idx];
    turn.thinkingIndex = -1;
    this.emit("event", {
      type: "message_update",
      assistantMessageEvent: {
        type: "thinking_end",
        contentIndex: idx,
        content: typeof part?.thinking === "string" ? part.thinking : "",
      },
    });
  }

  _closeOpenTextBlock(turn = this.activeTurn) {
    if (!turn || !turn.assistant || turn.textIndex < 0) return;
    this._flushPendingDelta();
    const idx = turn.textIndex;
    const part = turn.assistant.content[idx];
    turn.textIndex = -1;
    this.emit("event", {
      type: "message_update",
      assistantMessageEvent: {
        type: "text_end",
        contentIndex: idx,
        content: typeof part?.text === "string" ? part.text : "",
      },
    });
  }

  _emitAcpPhase(phase, detail = null) {
    if (!phase) return;
    this.emit("event", {
      type: "acp_phase",
      phase,
      ...(detail ? { detail } : {}),
    });
  }

  _buildLiveTotalsSnapshot() {
    const modelId = this.acpState.currentModel?.id || "";
    const inFlight = this.activeTurn && this.activeTurn.brainStepsSynced > 0
      ? sumPendingStepUsages(this.activeTurn.pendingSteps, modelId)
      : this._fallbackStepUsage(this.activeTurn, modelId);
    const input = this.usageTotals.input + (inFlight ? inFlight.input : 0);
    const output = this.usageTotals.output + (inFlight ? inFlight.output : 0);
    const cacheRead = this.usageTotals.cacheRead + (inFlight ? inFlight.cacheRead : 0);
    const cacheWrite = this.usageTotals.cacheWrite + (inFlight ? inFlight.cacheWrite : 0);
    const total = this.usageTotals.total + (inFlight ? inFlight.totalTokens : 0);
    const cost = (Number(this.usageTotals.cost) || 0) + (inFlight && inFlight.cost ? Number(inFlight.cost.total) || 0 : 0);
    return { input, output, cacheRead, cacheWrite, total, cost };
  }

  _emitSessionMetaUpdate(patch = {}) {
    if (!this.sessionFile) return;
    this.emit("event", {
      type: "session_meta_update",
      file: this.sessionFile,
      ...patch,
    });
  }

  _hasActiveSwarmOnDisk() {
    const membersPath = resolveAntigravitySwarmMembersPath({
      sessionId: this.sessionId,
      antigravityDataDir: this.antigravityDataDir,
    });
    if (!membersPath) return false;
    try {
      return typeof this.fs?.existsSync === "function" && this.fs.existsSync(membersPath);
    } catch {
      return false;
    }
  }

  async _checkActiveSwarmOnDiskAsync() {
    const membersPath = resolveAntigravitySwarmMembersPath({
      sessionId: this.sessionId,
      antigravityDataDir: this.antigravityDataDir,
    });
    if (!membersPath) return false;
    const fsp = this.fs && this.fs.promises;
    if (fsp && typeof fsp.access === "function") {
      try {
        await fsp.access(membersPath);
        return true;
      } catch {
        return false;
      }
    }
    return this._hasActiveSwarmOnDisk();
  }

  _cachedCatalogState({ initialModelId = null, initialThinkingLevel = null, mode = null } = {}) {
    const snap = typeof this.antigravityAcp?.cachedSnapshot === "function"
      ? this.antigravityAcp.cachedSnapshot()
      : null;
    const rawModels = Array.isArray(snap?.models) && snap.models.length
      ? snap.models
      : (typeof this.antigravityAcp?.cachedModels === "function" ? this.antigravityAcp.cachedModels() : []);
    if (!rawModels.length) return null;
    const cachedThinkingLevels = Array.isArray(snap?.thinkingLevels) && snap.thinkingLevels.length
      ? snap.thinkingLevels
      : (typeof this.antigravityAcp?.cachedThinkingLevels === "function" ? this.antigravityAcp.cachedThinkingLevels() : []);
    const derivedLevels = cachedThinkingLevels.length
      ? cachedThinkingLevels
      : (rawModels.find((m) => Array.isArray(m?.levels) && m.levels.length)?.levels || []);
    const thinkingLevels = derivedLevels.length ? [...new Set(derivedLevels)] : ["off"];
    const models = rawModels.map((item) => {
      const levels = Array.isArray(item.levels) && item.levels.length
        ? [...item.levels]
        : (item.reasoning === true && derivedLevels.length ? [...derivedLevels] : null);
      return {
        provider: ANTIGRAVITY_PROVIDER_ID,
        api: ANTIGRAVITY_PROVIDER_ID,
        input: ["text", "image"],
        contextWindow: DEFAULT_CONTEXT_WINDOW,
        ...item,
        ...(levels ? { levels } : {}),
      };
    });
    const modes = Array.isArray(snap?.modes) && snap.modes.length
      ? snap.modes.map((m) => ({ ...m }))
      : (typeof this.antigravityAcp?.cachedModes === "function" ? this.antigravityAcp.cachedModes() : []);
    const currentModel = (initialModelId && models.find((m) => m.id === initialModelId)) || models[0] || null;
    const modelLevels = Array.isArray(currentModel?.levels) && currentModel.levels.length ? currentModel.levels : thinkingLevels;
    const resolvedLevels = currentModel?.reasoning ? modelLevels : ["off"];
    const currentThinking = currentModel?.reasoning
      ? (initialThinkingLevel && resolvedLevels.includes(initialThinkingLevel)
        ? initialThinkingLevel
        : resolvedLevels[0] || "off")
      : "off";
    const effectiveMode = mode && mode !== INHERIT_ACP_MODE
      ? mode
      : (this.preferredMode && this.preferredMode !== INHERIT_ACP_MODE ? this.preferredMode : (modes[0]?.id || "default"));
    return {
      configOptions: this.acpState?.configOptions || [],
      rawModels: this.acpState?.rawModels || null,
      rawModes: this.acpState?.rawModes || null,
      models,
      currentModel,
      thinkingLevels: resolvedLevels,
      currentThinking,
      modes,
      currentMode: effectiveMode,
      acpMode: effectiveMode,
      acpModes: modes,
      selectionError: null,
      contextWindow: currentModel?.contextWindow || DEFAULT_CONTEXT_WINDOW,
      supportsImage: true,
    };
  }

  async prepareServer({ eagerSession = false } = {}) {
    if (!this.started || !this.acpHost) return;
    await this._ensureHostConnection();
    if ((this._pendingResumeFile || eagerSession) && !this.remoteSessionReady && this.started) {
      this._ensureRemoteSession().catch(() => { /* surfaced when user sends a command */ });
    }
  }

  async _ensureHostConnection() {
    if (!this.acpHost) return null;
    if (this.conn && this.conn.running) return this.conn;
    if (this._hostConnectPromise) return this._hostConnectPromise;
    const conn = this.acpHost.connection();
    this.conn = conn;
    conn.on("notification", (method, params) => {
      if (this.conn !== conn) return;
      if (method === "session/update" && params) this._handleSessionUpdate(params);
    });
    conn.on("request", (msg) => {
      if (this.conn !== conn) return;
      this._handleServerRequest(msg);
    });
    conn.on("stderr", (text) => {
      if (this.conn !== conn) return;
      this.stderrTail.push(text);
      if (this.stderrTail.length > 50) this.stderrTail.shift();
      this.emit("stderr", text);
    });
    conn.on("spawn_error", (err) => {
      if (this.conn !== conn) return;
      this.emit("spawn_error", err);
    });
    conn.on("exit", (info) => {
      if (this.conn !== conn) return;
      const wasBusy = !!(this.streaming || this._promptPreparing || this._resumingSteer || this.pending.size > 0);
      this.conn = null;
      this._hostConnectPromise = null;
      this.remoteSessionReady = false;
      this._remoteSessionPromise = null;
      this._clearAbortWatchdog();
      this._clearSteerWatchdog();
      this._clearPendingDelta();
      this._stopBrainTranscriptPolling();
      // Idle channel on unexpected host crash: detach silently so next prompt reconnects cleanly without killing open tabs.
      if (this.detachIdleOnCrash && !wasBusy && !info?.intentional && info?.reason !== "dispose" && this.started) {
        if (this.transcript?.headerWritten && this.sessionFile) {
          this._pendingResumeFile = this.sessionFile;
          this._pendingResumeParsed = null;
        }
        return;
      }
      this._flushInterruptedTurnUsage();
      this.streaming = false;
      this._promptPreparing = false;
      this._resumingSteer = false;
      this.activeTurn = null;
      this.pendingSteers = [];
      this.pendingPermissions.clear();
      this._rejectAll(new Error(`agy acp exited (code=${info?.code}, signal=${info?.signal})\n${info?.stderr || ""}`));
      if (!info?.intentional) {
        this.started = false;
        this.emit("exit", info || { intentional: false });
      }
    });
    this._hostConnectPromise = conn.start().then(() => {
      if (this.conn !== conn || !this.started) {
        conn.stop({ closeSession: false });
        throw createAcpStoppedError();
      }
      this.agentInfo = conn.agentInfo || this.agentInfo;
      this.agentCapabilities = conn.agentCapabilities || this.agentCapabilities || {};
      return conn;
    }).catch((error) => {
      if (this.conn === conn) this.conn = null;
      conn.stop({ closeSession: false });
      throw error;
    }).finally(() => {
      this._hostConnectPromise = null;
    });
    return this._hostConnectPromise;
  }

  async open({ cwd, initialModelId = null, initialThinkingLevel = null, resumeSessionFile = null } = {}) {
    this._openEpoch += 1;
    const epoch = this._openEpoch;
    this.prePlanMode = null;
    this.remoteSessionReady = false;
    this._remoteSessionPromise = null;
    this._promptPreparing = false;
    this._pendingResumeFile = null;
    this._pendingResumeParsed = null;
    this._initialModelAttempted = initialModelId || null;
    this._desiredInitialModelId = initialModelId || null;
    this._desiredInitialThinking = initialThinkingLevel || null;
    this._lazyModelOverride = false;
    this._lazyThinkingOverride = false;
    this.swarmMode = false;
    this._lazySwarmModeOverride = false;

    if (resumeSessionFile) {
      await this.transcript?.flush();
      if (epoch !== this._openEpoch) return;
      const parsed = await readAcpSessionHeader(resumeSessionFile, this.fs);
      if (epoch !== this._openEpoch) return;
      const acpSessionId = parsed?.header?.acp?.sessionId;
      if (!acpSessionId) {
        throw new Error("所选会话不是有效的 Antigravity ACP 会话");
      }
      const targetCwd = parsed.header.cwd || cwd || this.cwd;
      this.sessionId = acpSessionId;
      this.sessionFile = resumeSessionFile;
      this.sessionName = parsed.sessionName || null;
      this.swarmMode = parsed.lastSwarmMode === true;
      this._resetMessageCounters();
      this.usageTotals = parsed.usageTotals
        ? { cost: 0, ...parsed.usageTotals }
        : { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, cost: 0 };
      this.messageCountSeed = parsed.messageCount || 0;
      this.userMessageCountSeed = parsed.userMessages || 0;
      this.assistantMessageCountSeed = parsed.assistantMessages || 0;
      const savedPerm = this.permissionStore?.load().acpSessionPermissions?.[this._permissionKey()];
      this.hasSessionPermission = VALID_ACP_MODES.includes(savedPerm) && savedPerm !== INHERIT_ACP_MODE;
      this.preferredMode = this.hasSessionPermission ? savedPerm : this.defaultPermission;
      const cached = this._cachedCatalogState({
        initialModelId: parsed.lastModelId || initialModelId,
        initialThinkingLevel: parsed.lastThinking || initialThinkingLevel,
        mode: this.preferredMode,
      });
      if (cached) {
        this.acpState = cached;
        this.agentInfo = this.agentInfo || (this.antigravityAcp?.cachedSnapshot?.()?.version
          ? { version: this.antigravityAcp.cachedSnapshot().version }
          : null);
      }
      this.transcript = new AcpTranscriptMirror({
        filePath: resumeSessionFile,
        cwd: targetCwd,
        acpSessionId,
        fsImpl: this.fs,
      });
      this.transcript.attachExisting({
        filePath: resumeSessionFile,
        cwd: targetCwd,
        acpSessionId,
        lastEntryId: parsed.lastEntryId,
      });
      this._pendingResumeFile = resumeSessionFile;
      this._pendingResumeParsed = parsed;
      this._initBrainReader({ fastForward: false });
      if (cached) {
        // Warm the shared host and pre-load session/load in background without blocking history render.
        this.prepareServer().catch(() => { /* surfaced on next RPC if fatal */ });
        return;
      }
      await this._ensureRemoteSession();
      return;
    }

    await this.transcript?.flush();
    if (epoch !== this._openEpoch) return;
    const cached = this._cachedCatalogState({ initialModelId, initialThinkingLevel, mode: this.preferredMode });
    if (cached && this.lazyOpen) {
      const localId = crypto.randomUUID();
      this.sessionId = null;
      this.preferredMode = this.defaultPermission;
      this.hasSessionPermission = false;
      this.sessionName = null;
      this._resetMessageCounters();
      this.usageTotals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, cost: 0 };
      this.contextUsage = { tokens: 0, contextWindow: cached.contextWindow, percent: 0 };
      this.acpState = cached;
      this.initialServerMode = cached.currentMode || "default";
      this.agentInfo = this.agentInfo || (this.antigravityAcp?.cachedSnapshot?.()?.version
        ? { version: this.antigravityAcp.cachedSnapshot().version }
        : null);
      this.sessionFile = this.sessionsRoot
        ? buildAcpSessionFilePath(this.sessionsRoot, cwd || this.cwd, localId)
        : `acp-${localId}.jsonl`;
      this.transcript = new AcpTranscriptMirror({
        filePath: this.sessionsRoot ? this.sessionFile : null,
        cwd: cwd || this.cwd,
        acpSessionId: null,
        fsImpl: this.fs,
      });
      return;
    }
    await this._ensureRemoteSession({ initialModelId, initialThinkingLevel });
  }

  async _applyInitialConfigOptions({ desiredMode = null, desiredModelId = null, desiredThinking = null, strictMode = false, validateModel = false } = {}) {
    const parallel = [];
    const needMode = !!(desiredMode && desiredMode !== INHERIT_ACP_MODE && this.acpState.currentMode !== desiredMode);
    const needModel = !!(
      desiredModelId
      && this.acpState.currentModel?.id !== desiredModelId
      && (!validateModel || this.acpState.models.some((m) => m.id === desiredModelId))
    );
    if (needMode) {
      parallel.push(this._applyConfigOption("mode", desiredMode).catch((err) => {
        if (strictMode) throw err;
      }));
    }
    if (needModel) {
      parallel.push(this._applyConfigOption("model", desiredModelId).catch(() => { /* ignore invalid saved model */ }));
    }
    if (parallel.length) await Promise.all(parallel);
    if (strictMode && desiredMode && desiredMode !== INHERIT_ACP_MODE && this.acpState.currentMode !== desiredMode) {
      throw new Error("ACP 会话权限未恢复，已停止发送");
    }
    const targetThinking = this._lazyThinkingOverride ? (this._desiredInitialThinking || desiredThinking) : desiredThinking;
    if (
      targetThinking
      && targetThinking !== "off"
      && this.acpState.thinkingLevels.includes(targetThinking)
      && this.acpState.currentThinking !== targetThinking
    ) {
      await this._applyConfigOption("thought_level", targetThinking).catch(() => { /* ignore unsupported level */ });
    }
  }

  async _ensureRemoteSession({ initialModelId = null, initialThinkingLevel = null } = {}) {
    if (this.remoteSessionReady && this.sessionId && (this.acpHost ? this.conn?.running : this.proc)) {
      return;
    }
    if (this._remoteSessionPromise) return this._remoteSessionPromise;
    const epoch = this._openEpoch;
    const isStale = () => epoch !== this._openEpoch || (this.acpHost && !this.started);
    const task = (async () => {
      await Promise.all([
        this.acpHost ? this._ensureHostConnection() : Promise.resolve(),
        this.desktop && !this.desktopEndpoint
          ? this.desktop.attach().then((ep) => { this.desktopEndpoint = ep; })
          : Promise.resolve(),
      ]);
      if (isStale()) return;
      const supportsImage = this.agentCapabilities?.promptCapabilities?.image !== false;
      this.acpState = { ...this.acpState, supportsImage };

      if (this._pendingResumeFile) {
        const filePath = this._pendingResumeFile;
        const parsed = this._pendingResumeParsed;
        const desiredModelId = (this._lazyModelOverride ? this.acpState.currentModel?.id : null)
          || parsed?.lastModelId || this.acpState.currentModel?.id || null;
        const desiredThinking = (this._lazyThinkingOverride ? this.acpState.currentThinking : null)
          || parsed?.lastThinking || this.acpState.currentThinking || null;
        const desiredMode = this.preferredMode;
        const desiredSwarmMode = this._lazySwarmModeOverride
          ? this.swarmMode
          : (typeof parsed?.lastSwarmMode === "boolean" ? parsed.lastSwarmMode : this.swarmMode);
        const loaded = await this._loadExistingSessionFile(filePath, {
          parsed, desiredModelId, desiredThinking, desiredMode, desiredSwarmMode, isStale,
        });
        if (!loaded || isStale()) return;
        this._pendingResumeFile = null;
        this._pendingResumeParsed = null;
        this.remoteSessionReady = true;
        this._syncLiveCatalogSnapshot();
        return;
      }

      const preserveSessionFile = this.sessionFile;
      const preserveName = this.sessionName;
      const preserveSwarmMode = !!(preserveSessionFile && this.swarmMode);
      const opened = await this._openNewSession(this.cwd, {
        preserveSessionFile, preserveName, preserveSwarmMode, isStale,
      });
      if (!opened || isStale()) return;
      // Re-read latest desired values after session/new in case user adjusted controls during cold startup.
      const desiredModelId = (this._lazyModelOverride ? this._desiredInitialModelId : null)
        || initialModelId || this._desiredInitialModelId || this.acpState.currentModel?.id || null;
      const desiredThinking = (this._lazyThinkingOverride ? this._desiredInitialThinking : null)
        || initialThinkingLevel || this._desiredInitialThinking || this.acpState.currentThinking || null;
      const desiredMode = this.preferredMode;
      await this._applyInitialConfigOptions({ desiredMode, desiredModelId, desiredThinking });
      if (isStale()) return;
      if (this._pendingPermissionToSave && this.sessionId) {
        const toSave = this._pendingPermissionToSave;
        this._pendingPermissionToSave = null;
        await this._savePermission(toSave, this.initialServerMode || "default").catch(() => { /* ignore */ });
      }
      if (isStale()) return;
      this.remoteSessionReady = true;
      this._syncLiveCatalogSnapshot();
    })().finally(() => {
      if (this._remoteSessionPromise === task) this._remoteSessionPromise = null;
    });
    this._remoteSessionPromise = task;
    return task;
  }

  _syncLiveCatalogSnapshot() {
    if (!this.remoteSessionReady || typeof this.antigravityAcp?.recordRuntimeSnapshot !== "function") return;
    if (!Array.isArray(this.acpState?.models) || !this.acpState.models.length) return;
    try {
      this.antigravityAcp.recordRuntimeSnapshot({
        version: this.agentInfo?.version || null,
        models: this.acpState.models,
        modes: Array.isArray(this.acpState.modes) && this.acpState.modes.length ? this.acpState.modes : null,
        thinkingLevels: Array.isArray(this.acpState.thinkingLevels) && this.acpState.thinkingLevels.length ? this.acpState.thinkingLevels : null,
      });
    } catch { /* ignore snapshot sync error */ }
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

    if (this.acpHost) {
      this.stop();
      this.cwd = cwd;
      this.stderrTail = [];
      if (binaryPath) this.binaryPath = binaryPath;
      if (sessionsRoot) this.sessionsRoot = sessionsRoot;
      if (VALID_ACP_MODES.includes(permissionMode)) this.defaultPermission = this.preferredMode = permissionMode;
      this.started = true;
      this.readyPromise = this.open({ cwd, initialModelId, initialThinkingLevel, resumeSessionFile });
      this.readyPromise.catch(() => { /* surfaced to sendCommand callers */ });
      return;
    }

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
    this._initialModelAttempted = initialModelId || null;
    this._desiredInitialModelId = initialModelId || null;
    this._desiredInitialThinking = initialThinkingLevel || null;
    this._lazyModelOverride = false;
    this._lazyThinkingOverride = false;
    this.swarmMode = false;
    this._lazySwarmModeOverride = false;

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
      this._clearAbortWatchdog();
      this._stopBrainTranscriptPolling();
      if (isCurrent) this._flushInterruptedTurnUsage();
      if (isCurrent) this.proc = null;
      if (wasStopped) this.stoppedProc = null;
      this.remoteSessionReady = false;
      this.streaming = false;
      this._promptPreparing = false;
      this.activeTurn = null;
      this.pendingSteers = [];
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
    const [initRes, endpoint] = await Promise.all([
      this._rpcRequest("initialize", {
        protocolVersion: ACP_PROTOCOL_VERSION,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
        },
        clientInfo: { name: "pi-desktop", version: this.clientVersion },
      }, 30000),
      this.desktop ? this.desktop.attach() : Promise.resolve(null),
    ]);

    this.agentInfo = initRes?.agentInfo || null;
    this.agentCapabilities = initRes?.agentCapabilities || {};
    if (endpoint) this.desktopEndpoint = endpoint;
    const supportsImage = this.agentCapabilities?.promptCapabilities?.image !== false;
    this.acpState = parseAcpConfigState({}, { supportsImage });

    if (resumeSessionFile) {
      await this._loadExistingSessionFile(resumeSessionFile);
      this.remoteSessionReady = true;
      return;
    }

    await this._openNewSession(cwd);
    this.remoteSessionReady = true;
    await this._applyInitialConfigOptions({
      desiredMode: this.preferredMode,
      desiredModelId: initialModelId,
      desiredThinking: initialThinkingLevel,
    });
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

  async _openNewSession(cwd, { preserveSessionFile = null, preserveName = null, preserveSwarmMode = false, isStale = null } = {}) {
    await this.transcript?.flush();
    if (isStale && isStale()) return false;
    this.prePlanMode = null;
    const result = await this._rpcRequest("session/new", {
      cwd,
      ...this._buildSessionConfigParams(),
    }, 30000);
    if (isStale && isStale()) {
      const staleId = result?.sessionId;
      if (staleId) {
        if (this.acpHost && this.conn?.closeSessionAsync) {
          this.conn.closeSessionAsync(staleId);
          if (this.sessionId && this.sessionId !== staleId && this.remoteSessionReady) {
            try { this.conn.bind(this.sessionId); } catch { /* ignore */ }
          }
        } else {
          this._rpcRequest("session/close", { sessionId: staleId }, 3000).catch(() => { /* ignore */ });
        }
      }
      return false;
    }
    this.sessionId = result.sessionId;
    if (!preserveSessionFile) {
      this.preferredMode = this.defaultPermission;
      this.hasSessionPermission = false;
    }
    this.swarmMode = preserveSessionFile ? !!preserveSwarmMode : false;
    this._lazySwarmModeOverride = false;
    this.sessionName = preserveName || null;
    this._resetMessageCounters();
    this.usageTotals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, cost: 0 };
    this.contextUsage = { tokens: 0, contextWindow: this.acpState.contextWindow, percent: 0 };
    this.acpState = parseAcpConfigState(result, this.acpState);
    this.initialServerMode = this.acpState.currentMode || "default";
    this.sessionFile = preserveSessionFile
      || (this.sessionsRoot
        ? buildAcpSessionFilePath(this.sessionsRoot, cwd, this.sessionId)
        : `acp-${this.sessionId}.jsonl`);
    this.transcript = new AcpTranscriptMirror({
      filePath: this.sessionsRoot ? this.sessionFile : null,
      cwd,
      acpSessionId: this.sessionId,
      fsImpl: this.fs,
    });
    this._initBrainReader({ fastForward: false });
    return true;
  }

  _permissionKey() {
    return crypto.createHash("sha256").update(JSON.stringify([this.cwd, this.sessionFile, this.sessionId])).digest("hex");
  }

  async _restorePermission({ overrideMode = null } = {}) {
    const saved = this.permissionStore?.load().acpSessionPermissions?.[this._permissionKey()];
    this.hasSessionPermission = VALID_ACP_MODES.includes(saved) && saved !== INHERIT_ACP_MODE;
    this.preferredMode = overrideMode && VALID_ACP_MODES.includes(overrideMode)
      ? overrideMode
      : (this.hasSessionPermission ? saved : this.defaultPermission);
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
      if (this.remoteSessionReady && this.acpState.currentMode !== previous) await this._applyConfigOption("mode", previous);
      throw error;
    }
  }

  async _loadExistingSessionFile(filePath, { parsed: preParsed = null, desiredModelId = null, desiredThinking = null, desiredMode = null, desiredSwarmMode = null, isStale = null } = {}) {
    await this.transcript?.flush();
    if (isStale && isStale()) return false;
    this.prePlanMode = null;
    const parsed = preParsed || await readAcpSessionHeader(filePath, this.fs);
    if (isStale && isStale()) return false;
    const acpSessionId = parsed?.header?.acp?.sessionId;
    if (!acpSessionId) {
      throw new Error("所选会话不是有效的 Antigravity ACP 会话");
    }
    const targetCwd = parsed.header.cwd || this.cwd;
    this.replayingHistory = true;
    this.conn?.setReplaying?.(acpSessionId, true);
    try {
      const result = await this._rpcRequest("session/load", {
        sessionId: acpSessionId,
        cwd: targetCwd,
        ...this._buildSessionConfigParams(),
      }, 30000);
      if (isStale && isStale()) {
        const staleId = result?.sessionId || acpSessionId;
        if (staleId && staleId !== this.sessionId) {
          if (this.acpHost && this.conn?.closeSessionAsync) {
            this.conn.closeSessionAsync(staleId);
            if (this.sessionId && this.remoteSessionReady) {
              try { this.conn.bind(this.sessionId); } catch { /* ignore */ }
            }
          } else {
            this._rpcRequest("session/close", { sessionId: staleId }, 3000).catch(() => { /* ignore */ });
          }
        }
        return false;
      }
      this.sessionId = result?.sessionId || acpSessionId;
      this.sessionFile = filePath;
      this.sessionName = this.sessionName || parsed.sessionName || null;
      this.swarmMode = typeof desiredSwarmMode === "boolean"
        ? desiredSwarmMode
        : (parsed.lastSwarmMode === true);
      this._lazySwarmModeOverride = false;
      this._resetMessageCounters();
      this.usageTotals = parsed.usageTotals
        ? { cost: 0, ...parsed.usageTotals }
        : { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, cost: 0 };
      this.acpState = parseAcpConfigState(result || {}, this.acpState);
      this.initialServerMode = this.acpState.currentMode || "default";
      const savedPerm = this.permissionStore?.load().acpSessionPermissions?.[this._permissionKey()];
      this.hasSessionPermission = VALID_ACP_MODES.includes(savedPerm) && savedPerm !== INHERIT_ACP_MODE;
      this.preferredMode = desiredMode && VALID_ACP_MODES.includes(desiredMode)
        ? desiredMode
        : (this.hasSessionPermission ? savedPerm : this.defaultPermission);
      this.transcript = null;
      const targetModel = desiredModelId || parsed.lastModelId;
      const targetThinking = desiredThinking || parsed.lastThinking;
      await this._applyInitialConfigOptions({
        desiredMode: this.preferredMode,
        desiredModelId: targetModel,
        desiredThinking: targetThinking,
        strictMode: true,
        validateModel: true,
      });
      if (isStale && isStale()) return false;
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
      return true;
    } finally {
      this.conn?.setReplaying?.(acpSessionId, false);
      this.replayingHistory = false;
    }
  }

  _initBrainReader({ fastForward = false } = {}) {
    this._stopBrainTranscriptPolling();
    this._skipBrainStepsUntilUserInput = false;
    this._brainSynced = !fastForward;
    this._lastBrainSyncAt = 0;
    const transcriptPath = resolveAntigravityBrainTranscriptPath({
      sessionId: this.sessionId,
      antigravityDataDir: this.antigravityDataDir,
    });
    this.brainReader = transcriptPath
      ? new AcpBrainTranscriptReader({ filePath: transcriptPath, fsImpl: this.fs })
      : null;
    if (fastForward && this.brainReader) {
      void this.brainReader.fastForwardAsync()
        .then(() => { this._brainSynced = true; })
        .catch(() => { /* ignore */ });
    }
  }

  _tryAttachBrainWatcher() {
    if (this._brainWatcher || !this.brainReader?.filePath || typeof this.fs.watch !== "function") {
      return !!this._brainWatcher;
    }
    try {
      const dir = path.dirname(this.brainReader.filePath);
      const base = path.basename(this.brainReader.filePath);
      if (typeof this.fs.existsSync === "function" && this.fs.existsSync(dir)) {
        this._brainWatcher = this.fs.watch(dir, (_eventType, filename) => {
          if (filename && String(filename) !== base) return;
          if (this._brainWatchDebounce) return;
          this._brainWatchDebounce = setTimeout(() => {
            this._brainWatchDebounce = null;
            void this._syncBrainTranscriptStepsAsync(Date.now());
          }, BRAIN_WATCH_DEBOUNCE_MS);
          if (typeof this._brainWatchDebounce.unref === "function") this._brainWatchDebounce.unref();
        });
        if (typeof this._brainWatcher.unref === "function") this._brainWatcher.unref();
        this._brainWatcher.on?.("error", () => {
          try { this._brainWatcher?.close?.(); } catch { /* ignore */ }
          this._brainWatcher = null;
        });
        return true;
      }
    } catch {
      this._brainWatcher = null;
    }
    return false;
  }

  _startBrainTranscriptPolling() {
    this._stopBrainTranscriptPolling();
    if (!this.brainReader || !(this.transcriptPollMs > 0)) return;
    const watched = this._tryAttachBrainWatcher();
    const intervalMs = watched ? Math.max(this.transcriptPollMs, 2000) : this.transcriptPollMs;
    this._brainPollIntervalMs = intervalMs;
    this.brainPollTimer = setInterval(() => {
      void this._syncBrainTranscriptStepsAsync(Date.now());
    }, intervalMs);
    if (typeof this.brainPollTimer.unref === "function") this.brainPollTimer.unref();
  }

  _stopBrainTranscriptPolling() {
    if (this._brainWatchDebounce) {
      clearTimeout(this._brainWatchDebounce);
      this._brainWatchDebounce = null;
    }
    if (this._brainWatcher) {
      try { this._brainWatcher.close(); } catch { /* ignore */ }
      this._brainWatcher = null;
    }
    if (!this.brainPollTimer) return;
    clearInterval(this.brainPollTimer);
    this.brainPollTimer = null;
  }

  async _syncBrainTranscriptStepsAsync(observedAt = Date.now(), { throttled = false } = {}) {
    const turn = this.activeTurn;
    if (!turn || turn.usageRecorded || !this.brainReader || this.replayingHistory) return 0;
    if (throttled && this._lastBrainSyncAt && (observedAt - this._lastBrainSyncAt) < BRAIN_SYNC_MIN_INTERVAL_MS) {
      return 0;
    }
    this._lastBrainSyncAt = observedAt;
    const prev = this._brainPollTail || Promise.resolve();
    const task = prev.catch(() => 0).then(async () => {
      if (this.activeTurn !== turn || turn.usageRecorded || !this.brainReader || this.replayingHistory) return 0;
      try {
        const events = await this.brainReader.readNewEventsAsync();
        this._brainSynced = true;
        // Dynamically upgrade from 500ms polling to fs.watch + 2000ms fallback once logs dir appears.
        if (this.brainReader.byteOffset > 0 && !this._brainWatcher && this.brainPollTimer && this._tryAttachBrainWatcher()) {
          const slower = Math.max(this.transcriptPollMs, 2000);
          if (this._brainPollIntervalMs !== slower) {
            clearInterval(this.brainPollTimer);
            this._brainPollIntervalMs = slower;
            this.brainPollTimer = setInterval(() => {
              void this._syncBrainTranscriptStepsAsync(Date.now());
            }, slower);
            if (typeof this.brainPollTimer.unref === "function") this.brainPollTimer.unref();
          }
        }
        if (!events.length || this.activeTurn !== turn || turn.usageRecorded || this.replayingHistory) return 0;
        return this._applyBrainTranscriptEvents(turn, events, observedAt);
      } catch {
        return 0;
      }
    });
    this._brainPollTail = task;
    return task.finally(() => {
      if (this._brainPollTail === task) this._brainPollTail = null;
    });
  }

  _resolveConfigOptionId(categoryOrId) {
    const options = Array.isArray(this.acpState?.configOptions) ? this.acpState.configOptions : [];
    const match = options.find((opt) => opt && (opt.id === categoryOrId || opt.category === categoryOrId));
    return (match && typeof match.id === "string" && match.id) ? match.id : categoryOrId;
  }

  async _applyConfigOption(configId, value) {
    if (!this.sessionId) throw new Error("Antigravity ACP 会话尚未建立");
    const resolvedConfigId = this._resolveConfigOptionId(configId);
    const reqSeq = ++this._configApplySeq;
    const prevModelId = this.acpState.currentModel?.id || null;
    const prevThinking = this.acpState.currentThinking || null;
    const result = await this._rpcRequest("session/set_config_option", {
      sessionId: this.sessionId,
      configId: resolvedConfigId,
      value,
    }, 30000);
    if (result && Array.isArray(result.configOptions) && reqSeq >= this._lastAppliedConfigSeq) {
      this._lastAppliedConfigSeq = reqSeq;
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
    if (this.acpHost) {
      if (!this.conn || !this.conn.running) return Promise.reject(new Error("Antigravity ACP 进程未运行"));
      const id = this.nextRpcId++;
      const promise = this.conn.request(method, params, timeoutMs);
      this.pending.set(id, { resolve() {}, reject() {} });
      return promise.finally(() => {
        this.pending.delete(id);
      });
    }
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
    if (this.acpHost) {
      if (!this.conn || !this.conn.running) return Promise.reject(new Error("Antigravity ACP 进程未运行"));
      return this.conn.notify(method, params);
    }
    return this._writeJsonLine({ jsonrpc: "2.0", method, params });
  }

  _rpcRespond(id, result) {
    if (this.acpHost) {
      if (!this.conn || !this.conn.running) return Promise.reject(new Error("Antigravity ACP 进程未运行"));
      return this.conn.respond(id, result);
    }
    return this._writeJsonLine({ jsonrpc: "2.0", id, result });
  }

  _rpcRespondError(id, code, message) {
    if (this.acpHost) {
      if (!this.conn || !this.conn.running) return Promise.reject(new Error("Antigravity ACP 进程未运行"));
      return this.conn.respondError(id, code, message);
    }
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
      this._flushPendingDelta();
      this.emit("event", {
        type: "extension_ui_request",
        id: uiId,
        method: "select",
        title: formatted.title,
        message: formatted.message,
        options: formatted.options.map((item) => item.label),
        acpPermission: formatted.acpPermission,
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
    const totals = this._buildLiveTotalsSnapshot();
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
      contextUsage: { ...this.contextUsage },
      totals,
      sessionTokens: totals.total,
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
    const totals = this._buildLiveTotalsSnapshot();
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
      contextUsage: { ...this.contextUsage },
      totals,
      sessionTokens: totals.total,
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
    this.activeTurn.flushedFirstThinking = new Set();
    this.activeTurn.flushedFirstText = new Set();
    this.emit("event", { type: "message_start", message: { ...message, content: [] } });
    if (capturedFirstToken && this.activeTurn.provisionalEmitted && this.activeTurn.brainStepsSynced === 0) {
      this._emitProvisionalUsage(this.activeTurn, now);
    }
    return message;
  }

  _finalizeAssistantMessage(stopReason = "stop", usage = null, errorMessage = null, { replacesTurnId = null, endedAt = Date.now(), stepTiming = null, markTurnRecorded = false } = {}) {
    const turn = this.activeTurn;
    if (!turn || !turn.assistant) return null;
    this._closeOpenThinkingBlock(turn);
    this._closeOpenTextBlock(turn);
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
    this._pushMessage(message);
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
            .map((item) => {
              const inputHint = typeof item.input?.hint === "string" && item.input.hint.trim()
                ? item.input.hint.trim()
                : undefined;
              return {
                name: String(item.name),
                description: String(item.description || ""),
                ...(inputHint ? { inputHint } : {}),
                source: "extension",
              };
            });
          this.emit("session_updated");
          if (!this.replayingHistory) {
            this.emit("event", {
              type: "acp_commands_update",
              commands: this.commands,
            });
          }
        }
        return;

      case "config_option_update":
        if (Array.isArray(update.configOptions)) {
          this.acpState = parseAcpConfigState({ configOptions: update.configOptions }, this.acpState);
          this.emit("session_updated");
          if (!this.replayingHistory) {
            this._emitSessionMetaUpdate({
              backend: ANTIGRAVITY_PROVIDER_ID,
              acpMode: this.acpState.currentMode,
              acpModes: this.acpState.modes,
              model: this.acpState.currentModel,
              thinkingLevel: this.acpState.currentThinking,
              thinkingLevels: this.acpState.thinkingLevels,
              configOptions: this.acpState.configOptions,
            });
          }
        }
        return;

      case "current_mode_update":
        if (typeof update.currentModeId === "string" && update.currentModeId) {
          this.acpState = { ...this.acpState, currentMode: update.currentModeId, acpMode: update.currentModeId };
          this.emit("session_updated");
          if (!this.replayingHistory) {
            this._emitSessionMetaUpdate({
              backend: ANTIGRAVITY_PROVIDER_ID,
              acpMode: update.currentModeId,
              acpModes: this.acpState.modes,
              model: this.acpState.currentModel,
              thinkingLevel: this.acpState.currentThinking,
              thinkingLevels: this.acpState.thinkingLevels,
              configOptions: this.acpState.configOptions,
            });
          }
        }
        return;

      case "session_info_update":
        if (typeof update.title === "string" && update.title.trim()) {
          const title = update.title.trim();
          if (this.sessionName !== title) {
            this.sessionName = title;
            if (!this.replayingHistory && this.transcript?.headerWritten) {
              this.transcript.appendSessionInfo(title);
              void this.transcript.flush().catch(() => { /* ignore flush error */ });
            }
            this.emit("session_updated");
            if (!this.replayingHistory) {
              this._emitSessionMetaUpdate({ name: title, title, sessionName: title });
            }
          }
        }
        return;

      case "plan": {
        if (this.replayingHistory) return;
        const rawEntries = Array.isArray(update.entries) ? update.entries : [];
        const entries = rawEntries
          .filter((item) => item && typeof item.content === "string" && item.content.trim())
          .map((item) => {
            const rawPriority = String(item.priority || "medium").toLowerCase();
            const priority = ["high", "medium", "low"].includes(rawPriority) ? rawPriority : "medium";
            const rawStatus = String(item.status || "pending").toLowerCase();
            const status = ["pending", "in_progress", "completed"].includes(rawStatus) ? rawStatus : "pending";
            return { content: item.content.trim(), priority, status };
          });
        this.currentPlan = entries;
        if (this.activeTurn) this.activeTurn.plan = entries;
        this._flushPendingDelta();
        this.emit("event", { type: "acp_plan_update", entries });
        return;
      }

      case "usage_update": {
        const used = Number(update.used) || 0;
        const size = Number(update.size) || this.acpState.contextWindow || DEFAULT_CONTEXT_WINDOW;
        this.acpState = { ...this.acpState, contextWindow: size };
        this.contextUsage = {
          tokens: used,
          contextWindow: size,
          percent: size > 0 ? Math.min(100, Math.round((used / size) * 1000) / 10) : 0,
        };
        const rawCost = update.cost && typeof update.cost === "object" && Number.isFinite(Number(update.cost.amount))
          ? { amount: Number(update.cost.amount), currency: String(update.cost.currency || "USD") }
          : null;
        if (!this.replayingHistory) {
          const totals = this._buildLiveTotalsSnapshot();
          this.emit("event", {
            type: "acp_context_usage",
            contextUsage: { ...this.contextUsage },
            totals,
            sessionTokens: totals.total,
            ...(rawCost ? { cost: rawCost } : {}),
          });
          if (this.activeTurn) {
            const now = Date.now();
            void this._syncBrainTranscriptStepsAsync(now, { throttled: true });
            if (used > 0) {
              this.activeTurn.stepUsages.push({ used, timestamp: now });
              if (this.activeTurn.brainStepsSynced === 0) {
                this._emitProvisionalUsage(this.activeTurn, now);
              }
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
      this._closeOpenTextBlock(this.activeTurn);
      if (this.activeTurn.thinkingIndex < 0) {
        this.activeTurn.thinkingIndex = message.content.length;
        message.content.push({ type: "thinking", thinking: "" });
        this._flushPendingDelta();
        this.emit("event", {
          type: "message_update",
          assistantMessageEvent: { type: "thinking_start", contentIndex: this.activeTurn.thinkingIndex },
        });
      }
      message.content[this.activeTurn.thinkingIndex].thinking += text;
      this._queueDelta("thinking_delta", this.activeTurn.thinkingIndex, text);
      return;
    }

    if (update.sessionUpdate === "agent_message_chunk") {
      const contentBlock = update.content;
      if (contentBlock && contentBlock.type === "image" && typeof contentBlock.data === "string" && contentBlock.data) {
        const message = this._ensureAssistantMessage();
        this._closeOpenThinkingBlock(this.activeTurn);
        this._closeOpenTextBlock(this.activeTurn);
        const image = { type: "image", data: contentBlock.data, mimeType: contentBlock.mimeType || "image/png" };
        const contentIndex = message.content.length;
        message.content.push(image);
        this.emit("event", {
          type: "message_update",
          assistantMessageEvent: { type: "image", contentIndex, image },
        });
        return;
      }
      let text = "";
      if (contentBlock && contentBlock.type === "text") {
        text = String(contentBlock.text || "");
      } else if (contentBlock && contentBlock.type === "resource_link" && contentBlock.uri) {
        const label = contentBlock.title || contentBlock.name || contentBlock.uri;
        text = `[${label}](${contentBlock.uri})`;
      } else if (contentBlock && contentBlock.type === "resource" && contentBlock.resource) {
        if (typeof contentBlock.resource.text === "string" && contentBlock.resource.text) {
          text = contentBlock.resource.text;
        } else if (contentBlock.resource.uri) {
          text = String(contentBlock.resource.uri);
        }
      }
      if (!text) return;
      const message = this._ensureAssistantMessage();
      this._closeOpenThinkingBlock(this.activeTurn);
      if (this.activeTurn.textIndex < 0) {
        this.activeTurn.textIndex = message.content.length;
        message.content.push({ type: "text", text: "" });
        this._flushPendingDelta();
        this.emit("event", {
          type: "message_update",
          assistantMessageEvent: { type: "text_start", contentIndex: this.activeTurn.textIndex },
        });
      }
      message.content[this.activeTurn.textIndex].text += text;
      this._queueDelta("text_delta", this.activeTurn.textIndex, text);
      return;
    }

    if (update.sessionUpdate === "tool_call") {
      const toolCallId = String(update.toolCallId || `acp-tool-${Date.now()}`);
      const rawName = String(update.name || update.kind || "tool");
      const { toolName, args } = normalizeAcpToolCall(update);
      if (Object.prototype.hasOwnProperty.call(ACP_SWARM_TOOL_LABELS, String(toolName || "").toLowerCase())) {
        this._swarmToolSeen = true;
      }
      const meta = classifyAcpToolMeta(toolName, args, update, this.cwd);
      const status = typeof update.status === "string" && update.status ? update.status : "pending";
      const message = this._ensureAssistantMessage();
      this._closeOpenThinkingBlock(this.activeTurn);
      this._closeOpenTextBlock(this.activeTurn);
      const toolCall = { type: "toolCall", id: toolCallId, name: toolName, arguments: args };
      const contentIndex = message.content.length;
      message.content.push(toolCall);
      this.activeTurn.tools.set(toolCallId, {
        toolCallId,
        rawName,
        toolName,
        args,
        meta,
        status,
        contentIndex,
        toolCall,
        started: true,
        finished: false,
        partialResult: null,
        startedAt: Date.now(),
      });
      this.emit("event", {
        type: "message_update",
        assistantMessageEvent: { type: "toolcall_start", contentIndex, id: toolCallId, toolName },
      });
      this.emit("event", {
        type: "message_update",
        assistantMessageEvent: { type: "toolcall_end", contentIndex, toolCall },
      });
      this.emit("event", { type: "tool_execution_start", toolCallId, toolName, args, status, ...meta });
      void this._syncBrainTranscriptStepsAsync(Date.now(), { throttled: true });
      return;
    }

    if (update.sessionUpdate === "tool_call_update") {
      const toolCallId = String(update.toolCallId || "");
      if (!toolCallId) return;
      this._flushPendingDelta();
      let record = this.activeTurn.tools.get(toolCallId);
      const incomingLocations = extractAcpLocations(update);
      const hasUpdateArgs = (update.args && typeof update.args === "object" && Object.keys(update.args).length > 0)
        || (update.rawInput && typeof update.rawInput === "object" && Object.keys(update.rawInput).length > 0)
        || incomingLocations.length > 0;
      const normalized = normalizeAcpToolCall(
        record && !update.name ? { ...update, name: record.rawName } : update,
      );
      if (!record) {
        const message = this._ensureAssistantMessage();
        this._closeOpenThinkingBlock(this.activeTurn);
        this._closeOpenTextBlock(this.activeTurn);
        const toolCall = { type: "toolCall", id: toolCallId, name: normalized.toolName, arguments: normalized.args };
        const contentIndex = message.content.length;
        message.content.push(toolCall);
        const meta = classifyAcpToolMeta(normalized.toolName, normalized.args, update, this.cwd);
        const status = typeof update.status === "string" && update.status ? update.status : "in_progress";
        record = {
          toolCallId,
          rawName: String(update.name || update.kind || "tool"),
          toolName: normalized.toolName,
          args: normalized.args,
          meta,
          status,
          contentIndex,
          toolCall,
          started: true,
          finished: false,
          partialResult: null,
          startedAt: Date.now(),
        };
        this.activeTurn.tools.set(toolCallId, record);
        this.emit("event", {
          type: "message_update",
          assistantMessageEvent: { type: "toolcall_end", contentIndex, toolCall },
        });
        this.emit("event", { type: "tool_execution_start", toolCallId, toolName: record.toolName, args: record.args, status, ...meta });
      } else if (hasUpdateArgs || update.title || update.kind || update.status) {
        const mergedArgs = hasUpdateArgs ? { ...record.args, ...normalized.args } : record.args;
        const mergedLocations = incomingLocations.length ? incomingLocations : (record.meta?.locations || []);
        record.args = mergedArgs;
        if (record.toolCall) record.toolCall.arguments = mergedArgs;
        if (typeof update.status === "string" && update.status) record.status = update.status;
        record.meta = classifyAcpToolMeta(record.toolName, mergedArgs, {
          ...update,
          title: update.title || record.meta?.title,
          kind: update.kind || record.meta?.rawKind || record.meta?.kind,
          locations: mergedLocations,
        }, this.cwd);
        // Re-emit toolcall_end when late args populate Artifact / Plan / previously empty tool calls.
        if (hasUpdateArgs && record.toolCall && Number.isInteger(record.contentIndex)
          && ["artifact", "draw_diagram", "exit_plan_mode"].includes(record.toolName)) {
          this.emit("event", {
            type: "message_update",
            assistantMessageEvent: { type: "toolcall_end", contentIndex: record.contentIndex, toolCall: record.toolCall },
          });
        }
      }
      const { result, isError } = extractAcpToolResult(update);
      if (!isError && ["draw_diagram", "artifact", "exit_plan_mode"].includes(record.toolName)) {
        try {
          const value = JSON.parse(result.content[0]?.text || "{}");
          if (value?.details) result.details = value.details;
        } catch { /* The ACP server can return a plain-text description. */ }
      }
      const toolMeta = record.meta || classifyAcpToolMeta(record.toolName, record.args, update, this.cwd);
      const status = typeof update.status === "string" && update.status ? update.status : (record.status || "in_progress");
      if (update.status === "completed" || update.status === "failed" || update.status === "error") {
        if (record.finished) return;
        record.finished = true;
        record.status = status;
        const completedAt = Date.now();
        void this._syncBrainTranscriptStepsAsync(completedAt, { throttled: true });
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
          args: record.args,
          status,
          result,
          isError,
          ...toolMeta,
        });
        const toolResultMsg = {
          role: "toolResult",
          toolCallId,
          toolName: record.toolName,
          content: result.content,
          ...(result.exitCode !== undefined ? { exitCode: result.exitCode } : {}),
          ...(result.details ? { details: result.details } : {}),
          isError,
          timestamp: Date.now(),
        };
        this._pushMessage(toolResultMsg);
        this.transcript?.appendMessage(toolResultMsg);
        this.activeTurn.messages.push(toolResultMsg);
        this.activeTurn.stepStartedAt = Date.now();
        this.activeTurn.stepFirstTokenAt = null;
        this.emit("event", { type: "message_end", message: toolResultMsg });
      } else {
        record.partialResult = result;
        this.emit("event", {
          type: "tool_execution_update",
          toolCallId,
          toolName: record.toolName,
          args: record.args,
          status,
          partialResult: result,
          ...toolMeta,
        });
      }
    }
  }

  async _prepareDesktopPrompt(cmd) {
    const prepSeq = this._prepareAbortSeq;
    const isCancelled = () => prepSeq !== this._prepareAbortSeq || !this.running;
    const cancelledResponse = () => ({ type: "response", command: "prompt", success: false, cancelled: true, error: "发送已取消" });
    this._promptPreparing = true;
    try {
      const requestedThinking = typeof cmd?.thinkingLevel === "string" && cmd.thinkingLevel.trim()
        ? cmd.thinkingLevel.trim()
        : null;
      if (requestedThinking && !this.remoteSessionReady && (this.acpHost || this.lazyOpen)) {
        this._desiredInitialThinking = requestedThinking;
        this._lazyThinkingOverride = true;
      }
      if (this.acpHost || this.lazyOpen) {
        const needsRemote = !(this.remoteSessionReady && this.sessionId && (this.acpHost ? this.conn?.running : this.proc));
        if (needsRemote) {
          const isResume = !!this._pendingResumeFile;
          const phase = isResume ? "loading_session" : "connecting";
          const detail = isResume ? "正在恢复会话上下文" : "正在连接 Antigravity";
          this._emitAcpPhase(phase, detail);
          try {
            await this._ensureRemoteSession();
          } finally {
            if (this.running) this._emitAcpPhase("ready");
          }
        } else {
          await this._ensureRemoteSession();
        }
      }
      if (isCancelled()) return cancelledResponse();
      const plan = this.desktop?.isPlan();
      if (!plan && this.prePlanMode) {
        if (this.acpState.currentMode === "plan") await this._applyConfigOption("mode", this.prePlanMode);
        this.prePlanMode = null;
        if (isCancelled()) return cancelledResponse();
      }
      if (!plan && this.preferredMode && this.preferredMode !== INHERIT_ACP_MODE && this.acpState.currentMode !== this.preferredMode)
        throw new Error("ACP 权限与会话设置不一致，请重新选择权限后再发送。");
      if (plan && this.desktop && this.acpState.currentMode !== "plan") {
        this.prePlanMode = this.acpState.currentMode;
        await this._applyConfigOption("mode", "plan");
        if (this.acpState.currentMode !== "plan") throw new Error("当前 ACP 服务未启用只读计划模式");
        if (isCancelled()) return cancelledResponse();
      }
      const needThinkingApply = !!(
        requestedThinking
        && requestedThinking !== "off"
        && this.acpState.thinkingLevels.includes(requestedThinking)
        && this.acpState.currentThinking !== requestedThinking
      );
      const thinkingTask = needThinkingApply
        ? this._applyConfigOption("thought_level", requestedThinking).catch(() => { /* ignore unsupported level */ })
        : Promise.resolve();
      const skipFastForward = !this.brainReader
        || (this._brainSynced && this.messages.length === 0 && !this.messageCountSeed && this.brainReader.byteOffset === 0);
      const fastForward = skipFastForward
        ? Promise.resolve()
        : this.brainReader.fastForwardAsync().then(() => { this._brainSynced = true; }).catch(() => { /* ignore */ });
      const swarmTask = this._checkActiveSwarmOnDiskAsync();
      const contextTask = this.desktop
        ? this.desktop.context(cmd.message, this.commands)
        : Promise.resolve("");
      const [desktopContext, , , hasActiveSwarm] = await Promise.all([
        contextTask,
        fastForward,
        thinkingTask,
        swarmTask,
      ]);
      if (isCancelled()) return cancelledResponse();
      return this._startPromptTurn({
        ...cmd,
        ...(this.desktop ? { desktopContext } : {}),
        __hasActiveSwarm: hasActiveSwarm,
      });
    } finally {
      this._promptPreparing = false;
    }
  }

  async _resumeSteer() {
    if (!this.pendingSteers.length || !this.running) return false;
    const prepSeq = this._prepareAbortSeq;
    const items = this.pendingSteers.splice(0);
    const lastClientMsgId = [...items].reverse().find((item) => item.clientMsgId)?.clientMsgId || null;
    this._resumingSteer = true;
    try {
      if (prepSeq !== this._prepareAbortSeq || !this.running) return false;
      const response = await this._prepareDesktopPrompt({
        message: items.map(item => item.message).join("\n"),
        images: items.flatMap(item => item.images || []),
        ...(lastClientMsgId ? { clientMsgId: lastClientMsgId } : {}),
        continued: true,
      });
      return !!response?.success;
    } finally {
      this._resumingSteer = false;
    }
  }

  _startPromptTurn(cmd) {
    if (this.streaming) {
      return { type: "response", command: "prompt", success: false, error: "当前 Antigravity 会话正在执行，请等待完成或先中断" };
    }
    const text = typeof cmd.message === "string" ? cmd.message : "";
    const images = Array.isArray(cmd.images) ? cmd.images : [];
    const clientMsgId = typeof cmd.clientMsgId === "string" && cmd.clientMsgId.trim()
      ? cmd.clientMsgId.trim()
      : (typeof cmd.__clientMessageId === "string" && cmd.__clientMessageId.trim() ? cmd.__clientMessageId.trim() : null);

    const userContent = [];
    if (text) userContent.push({ type: "text", text });
    for (const img of images) {
      if (img && typeof img.data === "string" && img.data) {
        userContent.push({ type: "image", data: img.data, mimeType: img.mimeType || "image/png" });
      }
    }
    if (!userContent.length) {
      return { type: "response", command: "prompt", success: false, error: "消息内容不能为空" };
    }

    const trimmedText = text.trim();
    const isExplicitSwarmCommand = /^\/swarm(?:\s|$)/i.test(trimmedText);
    const autoEnabledSwarm = isExplicitSwarmCommand && !this.swarmMode;
    if (autoEnabledSwarm) {
      this.swarmMode = true;
      this._lazySwarmModeOverride = false;
    }
    const hasActiveSwarm = typeof cmd.__hasActiveSwarm === "boolean"
      ? cmd.__hasActiveSwarm
      : this._hasActiveSwarmOnDisk();
    const effectiveText = this.swarmMode && trimmedText && !trimmedText.startsWith("/") && !hasActiveSwarm
      ? `/swarm ${text}`
      : (isExplicitSwarmCommand ? trimmedText : text);

    const contextParts = [];
    if (typeof cmd.desktopContext === "string" && cmd.desktopContext.trim()) {
      contextParts.push(cmd.desktopContext);
    }
    if (this.swarmMode) {
      contextParts.push(ACP_SWARM_ACTIVE_HINT);
    } else if (hasActiveSwarm) {
      contextParts.push(ACP_SWARM_DISABLED_DIRECTIVE);
    }
    const effectiveContext = contextParts.join("\n\n");

    const promptBlocks = [];
    if (effectiveText) promptBlocks.push({ type: "text", text: effectiveText });
    if (effectiveContext) promptBlocks.push({ type: "text", text: effectiveContext });
    for (const img of images) {
      if (img && typeof img.data === "string" && img.data) {
        promptBlocks.push({
          type: "image",
          data: img.data,
          mimeType: img.mimeType || "image/png",
        });
      }
    }

    const userMessage = {
      role: "user",
      content: userContent.length === 1 && userContent[0].type === "text" ? text : userContent,
      timestamp: Date.now(),
      ...(clientMsgId ? { clientMsgId } : {}),
    };

    if (!cmd.continued) this.currentPlan = null;
    const turnStartedAt = Date.now();
    this.streaming = true;
    const turnRef = {
      id: makeEntryId(),
      startedAt: turnStartedAt,
      stepStartedAt: turnStartedAt,
      firstTokenAt: null,
      stepFirstTokenAt: null,
      assistant: null,
      thinkingIndex: -1,
      textIndex: -1,
      flushedFirstThinking: new Set(),
      flushedFirstText: new Set(),
      plan: this.currentPlan,
      tools: new Map(),
      messages: [userMessage],
      stepUsages: [],
      pendingSteps: [],
      brainStepsSynced: 0,
      recordedUsage: createEmptyRecordedUsage(),
      waitingForTurnUserInput: !!this._skipBrainStepsUntilUserInput,
      provisionalEmitted: false,
      usageRecorded: false,
      cancelled: false,
      forceSettled: false,
    };
    this.activeTurn = turnRef;

    // Emit local start/user boundaries first (strict ordering even on sync PassThrough mocks),
    // then dispatch session/prompt to stdin IMMEDIATELY before disk/transcript/watcher work.
    this.emit("event", cmd.continued ? { type: "agent_start", continued: true } : { type: "agent_start" });
    this.emit("event", { type: "message_start", message: userMessage, ...(clientMsgId ? { clientMsgId } : {}) });
    this.emit("event", { type: "message_end", message: userMessage, ...(clientMsgId ? { clientMsgId } : {}) });

    const promptRpc = this._rpcRequest("session/prompt", {
      sessionId: this.sessionId,
      prompt: promptBlocks,
    });

    const hadHeader = !!(this.transcript && this.transcript.headerWritten);
    this._pushMessage(userMessage);
    if (!hadHeader && this.transcript) {
      if (this.sessionId && !this.transcript.acpSessionId) this.transcript.acpSessionId = this.sessionId;
      if (this.sessionName) this.transcript.appendSessionInfo(this.sessionName);
      if (this.acpState.currentModel?.id) {
        this.transcript.appendModelChange(ANTIGRAVITY_PROVIDER_ID, this.acpState.currentModel.id);
      }
      const initialThinking = this._activeThinkingLevel();
      if (initialThinking) {
        this.transcript.appendThinkingLevelChange(initialThinking);
      }
      if (this.swarmMode) {
        this.transcript.appendSwarmModeChange(true);
      }
    } else if (hadHeader && autoEnabledSwarm && this.transcript) {
      this.transcript.appendSwarmModeChange(true);
    }
    this.transcript?.appendMessage(userMessage);
    if (autoEnabledSwarm) {
      this.emit("session_updated");
      this._emitSessionMetaUpdate({
        backend: ANTIGRAVITY_PROVIDER_ID,
        swarmMode: true,
      });
    }
    this._startBrainTranscriptPolling();

    promptRpc.then(async (result) => {
      if (turnRef.forceSettled || this.activeTurn !== turnRef) return;
      this._clearAbortWatchdog();
      this._clearSteerWatchdog();
      this._flushPendingDelta();
      this._stopBrainTranscriptPolling();
      const turn = this.activeTurn;
      const endedAt = Date.now();
      const modelId = this.acpState.currentModel?.id || "";
      const stopReason = mapStopReason(result?.stopReason);
      const wasAborted = stopReason === "aborted" || !!turn?.cancelled;
      const rpcUsage = mapAcpUsage(result?.usage, modelId);
      if (turn) await this._syncBrainTranscriptStepsAsync(endedAt);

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
      try {
        if (await this._resumeSteer()) return;
      } catch (steerError) {
        const steerErrMsg = errorText(steerError);
        const thinkingLevel = this._activeThinkingLevel();
        const errAssistant = {
          role: "assistant",
          content: [],
          api: ANTIGRAVITY_PROVIDER_ID,
          provider: ANTIGRAVITY_PROVIDER_ID,
          model: modelId,
          ...(thinkingLevel ? { thinkingLevel } : {}),
          stopReason: "error",
          errorMessage: steerErrMsg,
          timestamp: Date.now(),
        };
        turnMessages.push(errAssistant);
        this.emit("event", { type: "message_start", message: errAssistant });
        this.emit("event", { type: "message_end", message: errAssistant });
        this.emit("event", { type: "agent_end", messages: turnMessages, error: steerErrMsg });
        this.emit("event", { type: "agent_settled", error: steerErrMsg });
        return;
      }
      this.emit("event", { type: "agent_end", messages: turnMessages });
      this.emit("event", { type: "agent_settled", ...(wasAborted ? { aborted: true } : {}) });
    }).catch(async (error) => {
      if (turnRef.forceSettled || this.activeTurn !== turnRef) return;
      this._clearAbortWatchdog();
      this._clearSteerWatchdog();
      this._flushPendingDelta();
      this._stopBrainTranscriptPolling();
      if (!this.running) return;
      const turn = this.activeTurn;
      const endedAt = Date.now();
      const modelId = this.acpState.currentModel?.id || "";
      const errMsg = errorText(error);
      if (turn) await this._syncBrainTranscriptStepsAsync(endedAt);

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
            this._pushMessage(errAssistant);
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
      try {
        if (await this._resumeSteer()) return;
      } catch (steerError) {
        const steerErrMsg = errorText(steerError);
        const thinkingLevel = this._activeThinkingLevel();
        const errAssistant = {
          role: "assistant",
          content: [],
          api: ANTIGRAVITY_PROVIDER_ID,
          provider: ANTIGRAVITY_PROVIDER_ID,
          model: modelId,
          ...(thinkingLevel ? { thinkingLevel } : {}),
          stopReason: "error",
          errorMessage: steerErrMsg,
          timestamp: Date.now(),
        };
        turnMessages.push(errAssistant);
        this.emit("event", { type: "message_start", message: errAssistant });
        this.emit("event", { type: "message_end", message: errAssistant });
        this.emit("event", { type: "agent_end", messages: turnMessages, error: steerErrMsg });
        this.emit("event", { type: "agent_settled", error: steerErrMsg });
        return;
      }
      this.emit("event", { type: "agent_end", messages: turnMessages, error: errMsg });
      this.emit("event", { type: "agent_settled", error: errMsg, ...(turn?.cancelled ? { aborted: true } : {}) });
    });

    return { type: "response", command: "prompt", success: true };
  }

  _forceAbortSettle({ forSteer = false } = {}) {
    this._clearAbortWatchdog();
    this._clearSteerWatchdog();
    this._flushPendingDelta();
    const turn = this.activeTurn;
    if (!turn || !this.streaming) return;
    turn.forceSettled = true;
    turn.cancelled = true;
    this._stopBrainTranscriptPolling();
    if (turn.assistant) {
      this._finalizeAssistantMessage("aborted", null, null, { endedAt: Date.now() });
    }
    this._flushInterruptedTurnUsage();
    const turnMessages = turn.messages || [];
    this.activeTurn = null;
    this.streaming = false;
    const queuedSteers = forSteer && this.pendingSteers.length > 0;
    if (!queuedSteers) this.pendingSteers = [];
    this.pendingPermissions.clear();
    // If the session hung on a shared host, detach & close it so the next prompt cleanly recovers.
    if (this.acpHost && this.sessionId) {
      const hungId = this.sessionId;
      this.conn?.closeSessionAsync?.(hungId);
      this.remoteSessionReady = false;
      this.pending.clear();
      if (this.transcript?.headerWritten && this.sessionFile) {
        this._pendingResumeFile = this.sessionFile;
        this._pendingResumeParsed = null;
      }
    } else {
      this.pending.clear();
    }
    this.transcript?.flushSync?.();
    if (queuedSteers) {
      this._resumeSteer().then((resumed) => {
        if (!resumed) {
          this.emit("event", { type: "agent_end", messages: turnMessages });
          this.emit("event", { type: "agent_settled", aborted: true });
        }
      }).catch((steerError) => {
        const steerErrMsg = errorText(steerError);
        this.emit("event", { type: "agent_end", messages: turnMessages, error: steerErrMsg });
        this.emit("event", { type: "agent_settled", error: steerErrMsg });
      });
      return;
    }
    this.emit("event", { type: "agent_end", messages: turnMessages });
    this.emit("event", { type: "agent_settled", aborted: true });
  }

  prompt(text, opts = {}) {
    return this.sendCommand({ type: "prompt", message: text, ...opts });
  }

  steer(text, opts = {}) {
    return this.sendCommand({ type: "steer", message: text, ...opts });
  }

  abort() {
    return this.sendCommand({ type: "abort" });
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
    if (!this.running) throw new Error("Antigravity ACP 进程未运行");
    if (cmd && cmd.type === "extension_ui_response") {
      return this._handleExtensionUiResponse(cmd);
    }
    if (this.readyPromise) {
      await this.readyPromise;
    }

    switch (cmd?.type) {
      case "get_state": {
        const messageCount = Math.max(this.messages.length + this._memoryEvictedCount, this.messageCountSeed || 0);
        return {
          type: "response",
          command: "get_state",
          success: true,
          data: {
            sessionFile: this.sessionFile,
            sessionId: this.sessionId,
            sessionName: this.sessionName,
            model: this.acpState.currentModel,
            thinkingLevel: this.acpState.currentThinking,
            isStreaming: this.streaming,
            isCompacting: false,
            autoCompactionEnabled: false,
            messageCount,
            backend: ANTIGRAVITY_PROVIDER_ID,
            acpMode: this.acpState.currentMode,
            acpModes: this.acpState.modes,
            configOptions: this.acpState.configOptions,
            agentCapabilities: this.agentCapabilities || {},
            swarmMode: !!this.swarmMode,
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
        const memUser = this.messages.filter((m) => m && m.role === "user").length + this._memoryEvictedUsers;
        const memAssistant = this.messages.filter((m) => m && m.role === "assistant").length + this._memoryEvictedAssistants;
        return {
          type: "response",
          command: "get_session_stats",
          success: true,
          data: {
            sessionId: this.sessionId,
            sessionFile: this.sessionFile,
            totalMessages: (this.messageCountSeed || 0) + this.messages.length + this._memoryEvictedCount,
            userMessages: (this.userMessageCountSeed || 0) + memUser,
            assistantMessages: (this.assistantMessageCountSeed || 0) + memAssistant,
            tokens,
            cost,
            contextUsage: { ...this.contextUsage },
          },
        };
      }

      case "set_model": {
        const modelId = String(cmd.modelId || "").trim();
        if (!modelId) return { type: "response", command: "set_model", success: false, error: "缺少模型 ID" };
        if (this._remoteSessionPromise && (this._pendingResumeFile || this.acpHost?.isRunning())) {
          await this._remoteSessionPromise.catch(() => { /* fallback to lazy state if background load failed */ });
        }
        if (!this.remoteSessionReady && (this.acpHost || this.lazyOpen)) {
          const matched = this.acpState.models.find((m) => m.id === modelId);
          if (!matched) return { type: "response", command: "set_model", success: false, error: `模型不可用：${modelId}` };
          const nextLevels = matched.reasoning
            ? (Array.isArray(matched.levels) && matched.levels.length ? [...matched.levels] : this.acpState.thinkingLevels)
            : ["off"];
          const nextThinking = matched.reasoning
            ? (nextLevels.includes(this.acpState.currentThinking) ? this.acpState.currentThinking : nextLevels[0] || "off")
            : "off";
          this.acpState = {
            ...this.acpState,
            currentModel: matched,
            thinkingLevels: nextLevels,
            currentThinking: nextThinking,
          };
          this._lazyModelOverride = true;
          this._desiredInitialModelId = modelId;
          if (this.transcript?.headerWritten) this.transcript.appendModelChange(ANTIGRAVITY_PROVIDER_ID, modelId);
          return { type: "response", command: "set_model", success: true, data: matched };
        }
        await this._applyConfigOption("model", modelId);
        return {
          type: "response",
          command: "set_model",
          success: true,
          data: this.acpState.currentModel || { provider: ANTIGRAVITY_PROVIDER_ID, id: modelId, name: modelId, reasoning: true },
        };
      }

      case "set_thinking_level": {
        if (this._remoteSessionPromise && (this._pendingResumeFile || this.acpHost?.isRunning())) {
          await this._remoteSessionPromise.catch(() => { /* fallback to lazy state if background load failed */ });
        }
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
        if (!this.remoteSessionReady && (this.acpHost || this.lazyOpen)) {
          this.acpState = { ...this.acpState, currentThinking: target };
          this._lazyThinkingOverride = true;
          this._desiredInitialThinking = target;
          if (this.transcript?.headerWritten) this.transcript.appendThinkingLevelChange(target);
          return { type: "response", command: "set_thinking_level", success: true, data: { level: target } };
        }
        await this._applyConfigOption("thought_level", target);
        return {
          type: "response",
          command: "set_thinking_level",
          success: true,
          data: { level: this.acpState.currentThinking },
        };
      }

      case "set_acp_config_option": {
        const configId = String(cmd.configId || "").trim();
        const value = cmd.value;
        if (!configId || value === undefined) {
          return { type: "response", command: "set_acp_config_option", success: false, error: "缺少 ACP 配置项参数" };
        }
        if (this.acpHost || this.lazyOpen) {
          await this._ensureRemoteSession();
        }
        await this._applyConfigOption(configId, value);
        return {
          type: "response",
          command: "set_acp_config_option",
          success: true,
          data: {
            configId,
            value,
            configOptions: this.acpState.configOptions,
            model: this.acpState.currentModel,
            thinkingLevel: this.acpState.currentThinking,
            acpMode: this.acpState.currentMode,
          },
        };
      }

      case "set_acp_mode": {
        const mode = String(cmd.mode || "").trim();
        if (!VALID_ACP_MODES.includes(mode)) {
          return { type: "response", command: "set_acp_mode", success: false, error: `不支持的 ACP 权限模式：${mode}` };
        }
        if (this._remoteSessionPromise && (this._pendingResumeFile || this.acpHost?.isRunning())) {
          await this._remoteSessionPromise.catch(() => { /* fallback to lazy state if background load failed */ });
        }
        const previous = this.acpState.currentMode;
        if (!this.remoteSessionReady && (this.acpHost || this.lazyOpen)) {
          const effectiveMode = mode === INHERIT_ACP_MODE ? (this.initialServerMode || "default") : mode;
          this.acpState = { ...this.acpState, currentMode: effectiveMode, acpMode: effectiveMode };
          if (!cmd.fromDefaults) {
            if (this.sessionId) await this._savePermission(mode, previous);
            else this._pendingPermissionToSave = mode;
          }
          this.preferredMode = mode;
          return {
            type: "response",
            command: "set_acp_mode",
            success: true,
            data: mode === INHERIT_ACP_MODE
              ? { mode: INHERIT_ACP_MODE, effectiveMode }
              : { mode: effectiveMode },
          };
        }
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

      case "set_acp_swarm_mode": {
        if (typeof cmd.enabled !== "boolean") {
          return { type: "response", command: "set_acp_swarm_mode", success: false, error: "蜂群模式参数无效" };
        }
        if (this.busy) {
          return { type: "response", command: "set_acp_swarm_mode", success: false, error: "请等本轮完成后再切换蜂群模式" };
        }
        if (this._remoteSessionPromise) {
          await this._remoteSessionPromise.catch(() => { /* fallback to lazy state if background load failed */ });
        }
        const nextEnabled = cmd.enabled;
        const changed = this.swarmMode !== nextEnabled;
        this.swarmMode = nextEnabled;
        if (!this.remoteSessionReady && (this.acpHost || this.lazyOpen)) {
          this._lazySwarmModeOverride = true;
        }
        if (changed && this.transcript?.headerWritten) {
          this.transcript.appendSwarmModeChange(this.swarmMode);
          await this.transcript.flush();
        }
        if (changed) this.emit("session_updated");
        return {
          type: "response",
          command: "set_acp_swarm_mode",
          success: true,
          data: { swarmMode: this.swarmMode },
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
        this.currentPlan = null;
        if (previousId && this.remoteSessionReady) {
          if (this.acpHost && this.conn?.closeSessionAsync) {
            this.conn.closeSessionAsync(previousId);
          } else {
            this._rpcRequest("session/close", { sessionId: previousId }, 5000).catch(() => { /* ignore close error */ });
          }
        }
        if (this.acpHost || this.lazyOpen) {
          await this.open({
            cwd: this.cwd,
            initialModelId: this.acpState.currentModel?.id || null,
            initialThinkingLevel: this.acpState.currentThinking || null,
          });
          return { type: "response", command: "new_session", success: true, data: { cancelled: false } };
        }
        this.messageCountSeed = 0;
        await this._openNewSession(this.cwd);
        if (this.preferredMode && this.preferredMode !== INHERIT_ACP_MODE && this.acpState.currentMode !== this.preferredMode) {
          await this._applyConfigOption("mode", this.preferredMode);
        }
        return { type: "response", command: "new_session", success: true, data: { cancelled: false } };
      }

      case "sync_acp_orchestration": {
        if (this.streaming) {
          return { type: "response", command: "sync_acp_orchestration", success: false, busy: true };
        }
        if (!this.remoteSessionReady && (this.acpHost || this.lazyOpen)) {
          this.emit("session_updated");
          return {
            type: "response",
            command: "sync_acp_orchestration",
            success: true,
            data: { sessionFile: this.sessionFile, sessionId: this.sessionId, preservedHistory: (this.messageCountSeed || 0) > 0 },
          };
        }
        if (!this.sessionId) {
          return { type: "response", command: "sync_acp_orchestration", success: false, busy: true };
        }
        const savedModelId = this.acpState.currentModel?.id || null;
        const savedThinking = this.acpState.currentThinking || null;
        const savedMode = this.preferredMode && this.preferredMode !== INHERIT_ACP_MODE
          ? this.preferredMode
          : null;
        const savedSwarmMode = !!this.swarmMode;
        const hasHistory = this.messages.length > 0 || this._memoryEvictedCount > 0 || (this.messageCountSeed || 0) > 0;
        const savedMessages = [...this.messages];
        const previousId = this.sessionId;
        const previousFile = this.sessionFile;
        await this._rpcRequest("session/close", { sessionId: previousId }, 10000).catch(() => { /* ignore close error */ });
        if (hasHistory && previousFile && this.transcript?.headerWritten) {
          await this._loadExistingSessionFile(previousFile, { desiredSwarmMode: savedSwarmMode });
          if (!this.messages.length && savedMessages.length) {
            this.messages = savedMessages;
            this.messageCountSeed = Math.max(0, this.messageCountSeed - savedMessages.length);
            this.userMessageCountSeed = Math.max(0, this.userMessageCountSeed - savedMessages.filter(m => m.role === "user").length);
            this.assistantMessageCountSeed = Math.max(0, this.assistantMessageCountSeed - savedMessages.filter(m => m.role === "assistant").length);
          }
        } else {
          this.messageCountSeed = 0;
          await this._openNewSession(this.cwd);
          this.swarmMode = savedSwarmMode;
        }
        await this._applyInitialConfigOptions({
          desiredMode: savedMode,
          desiredModelId: savedModelId,
          desiredThinking: savedThinking,
        });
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
        this.currentPlan = null;
        if (previousId && this.remoteSessionReady) {
          if (this.acpHost && this.conn?.closeSessionAsync) {
            this.conn.closeSessionAsync(previousId);
          } else {
            this._rpcRequest("session/close", { sessionId: previousId }, 5000).catch(() => { /* ignore close error */ });
          }
        }
        if (this.acpHost || this.lazyOpen) {
          await this.open({ cwd: this.cwd, resumeSessionFile: targetFile });
          return { type: "response", command: "switch_session", success: true, data: { cancelled: false } };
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
          if (this.pendingSteers.length === 1) {
            this._clearSteerWatchdog();
            this._steerWatchdog = setTimeout(() => this._forceAbortSettle({ forSteer: true }), this.steerWatchdogMs);
            if (this.sessionId) {
              await this._rpcNotify("session/cancel", { sessionId: this.sessionId });
            }
          }
          return { type: "response", command: cmd.type, success: true, data: { disposition: "interrupt-and-resume" } };
        } catch (error) {
          this._clearSteerWatchdog();
          this.pendingSteers = [];
          throw error;
        }
      }

      case "abort": {
        this._prepareAbortSeq += 1;
        this._clearSteerWatchdog();
        this._flushPendingDelta();
        if (this.activeTurn) this.activeTurn.cancelled = true;
        this.pendingSteers = [];
        for (const [uiId, pending] of this.pendingPermissions.entries()) {
          this.pendingPermissions.delete(uiId);
          this._rpcRespond(pending.rpcId, { outcome: { outcome: "cancelled" } }).catch(() => { /* ignore */ });
        }
        if (this.streaming && this.activeTurn) {
          this._clearAbortWatchdog();
          this._abortWatchdog = setTimeout(() => this._forceAbortSettle(), this.abortWatchdogMs);
        }
        if (this.sessionId && (this.acpHost ? this.conn?.running : this.proc)) {
          await this._rpcNotify("session/cancel", { sessionId: this.sessionId }).catch(() => { /* ignore */ });
        }
        return { type: "response", command: "abort", success: true };
      }

      case "compact":
        return this._prepareDesktopPrompt({ message: "/compact" });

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
    this._prepareAbortSeq += 1;
    this._openEpoch += 1;
    this.pendingSteers = [];
    this._clearAbortWatchdog();
    this._clearSteerWatchdog();
    this._clearPendingDelta();
    this._stopBrainTranscriptPolling();
    this.remoteSessionReady = false;
    this._remoteSessionPromise = null;
    this._promptPreparing = false;
    this._resumingSteer = false;
    this._pendingResumeFile = null;
    this._pendingResumeParsed = null;

    if (this.acpHost) {
      if (!this.started && !this.conn) return;
      this._flushInterruptedTurnUsage();
      this.transcript?.flushSync?.();
      this.started = false;
      this.streaming = false;
      this.activeTurn = null;
      this.pendingPermissions.clear();
      const conn = this.conn;
      this.conn = null;
      this._hostConnectPromise = null;
      conn?.stop({ closeSession: true });
      this._rejectAll(createAcpStoppedError());
      this.emit("exit", { code: 0, signal: null, stderr: "", intentional: true });
      return;
    }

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
  resolveAntigravitySwarmMembersPath,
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
  classifyAcpToolMeta,
  extractAcpLocations,
  extractAcpToolResult,
  synthesizeUnifiedDiff,
  formatPermissionPrompt,
};
