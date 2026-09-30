"use strict";

const fs = require("fs");
const fsp = require("fs/promises");
const os = require("os");
const path = require("path");
const readline = require("readline");
const { resolveCodexHome } = require("./codex-import");
const { normalizeServiceTier } = require("./usage-records");

const CODEX_SESSIONS_DIR = "sessions";
const MAX_SESSION_DEPTH = 8;

function resolveCodexSessionsRoot(env = process.env, homeDir = os.homedir()) {
  return path.join(resolveCodexHome(env, homeDir), CODEX_SESSIONS_DIR);
}

async function findCodexSessionFiles(codexHomeOrSessionsRoot) {
  const root = codexHomeOrSessionsRoot
    ? path.basename(path.resolve(codexHomeOrSessionsRoot)) === CODEX_SESSIONS_DIR
      ? path.resolve(codexHomeOrSessionsRoot)
      : path.join(path.resolve(codexHomeOrSessionsRoot), CODEX_SESSIONS_DIR)
    : resolveCodexSessionsRoot();
  const files = [];

  async function walk(dir, depth) {
    if (depth > MAX_SESSION_DEPTH) return;
    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    await Promise.all(entries.map(async (entry) => {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(file, depth + 1);
      else if (entry.isFile() && entry.name.endsWith(".jsonl")) files.push(file);
    }));
  }

  await walk(root, 0);
  return files;
}

function finiteNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : 0;
}

function timestampMs(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  const parsed = Date.parse(value || "");
  return Number.isFinite(parsed) ? parsed : 0;
}

function normalizeUsage(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const cached = Math.max(0, finiteNumber(value.cached_input_tokens ?? value.cachedInputTokens
    ?? value.cache_read_input_tokens ?? value.cacheReadInputTokens ?? value.input_tokens_details?.cached_tokens));
  const inputTokens = Math.max(0, finiteNumber(value.input_tokens ?? value.inputTokens));
  const cacheWrite = Math.max(0, finiteNumber(value.cache_write_input_tokens ?? value.cacheWriteInputTokens
    ?? value.cache_creation_input_tokens));
  const input = Math.max(0, inputTokens - cached);
  const output = Math.max(0, finiteNumber(value.output_tokens ?? value.outputTokens));
  if (input === 0 && output === 0 && cached === 0 && cacheWrite === 0) return null;
  return {
    input,
    output,
    cacheRead: cached,
    cacheWrite,
    totalTokens: input + output + cached + cacheWrite,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

function sessionIdFromFile(file) {
  const name = path.basename(file, path.extname(file));
  const marker = name.lastIndexOf("-");
  return marker >= 0 && marker + 1 < name.length ? name.slice(marker + 1) : name;
}

function createParser(file) {
  return {
    file,
    cwd: null,
    sessionName: null,
    sessionId: sessionIdFromFile(file),
    provider: "openai-codex",
    model: "unknown",
    serviceTier: null,
    records: [],
    ordinal: 0,
  };
}

function parseCodexLine(parser, raw) {
  if (!raw || !raw.trim()) return;
  let entry;
  try {
    entry = JSON.parse(raw);
  } catch {
    return;
  }
  if (!entry || typeof entry !== "object") return;

  const payload = entry.payload && typeof entry.payload === "object" ? entry.payload : null;
  if (entry.type === "session_meta" && payload) {
    parser.cwd = typeof payload.cwd === "string" ? payload.cwd : parser.cwd;
    parser.sessionId = typeof payload.session_id === "string" && payload.session_id
      ? payload.session_id
      : parser.sessionId;
    parser.provider = typeof payload.model_provider === "string" && payload.model_provider
      ? payload.model_provider
      : parser.provider;
    return;
  }
  if (entry.type === "turn_context" && payload) {
    if (typeof payload.cwd === "string" && payload.cwd) parser.cwd = payload.cwd;
    if (typeof payload.model === "string" && payload.model) parser.model = payload.model;
    if (typeof payload.model_provider === "string" && payload.model_provider) parser.provider = payload.model_provider;
    // 缺少档位的旧回合保持未知，不能继承上一回合或当前 Fast 开关。
    parser.serviceTier = normalizeServiceTier(payload.service_tier ?? payload.serviceTier);
    return;
  }
  if (entry.type !== "event_msg" || !payload || payload.type !== "token_count") return;

  const info = payload.info && typeof payload.info === "object" ? payload.info : null;
  const usage = normalizeUsage(info && (info.last_token_usage || info.total_token_usage));
  if (!usage) return;
  const serviceTier = normalizeServiceTier(info.service_tier ?? payload.service_tier) || parser.serviceTier;
  if (serviceTier) usage.serviceTier = serviceTier;
  const timestamp = timestampMs(entry.timestamp) || timestampMs(payload.completed_at_ms);
  if (!timestamp) return;
  const ordinal = parser.ordinal++;
  parser.records.push({
    entryId: `${parser.sessionId}:${timestamp}:${ordinal}`,
    timestamp,
    provider: parser.provider || "openai-codex",
    model: parser.model || "unknown",
    usage,
    sourceType: "assistant",
    success: true,
    status: 200,
    stopReason: "stop",
    firstTokenMs: null,
    totalDurationMs: null,
    summary: null,
    tokensBefore: null,
  });
}

function finishParser(parser) {
  return {
    file: parser.file,
    cwd: parser.cwd,
    sessionName: parser.sessionName,
    kernel: "codex",
    records: parser.records,
  };
}

function parseCodexSessionLines(lines, file) {
  const parser = createParser(file);
  for (const line of lines) parseCodexLine(parser, line);
  return finishParser(parser);
}

async function parseCodexSessionFile(file) {
  const parser = createParser(file);
  const stream = fs.createReadStream(file, { encoding: "utf8" });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of rl) parseCodexLine(parser, line);
  } finally {
    rl.close();
    stream.destroy();
  }
  return finishParser(parser);
}

module.exports = {
  CODEX_SESSIONS_DIR,
  MAX_SESSION_DEPTH,
  findCodexSessionFiles,
  normalizeUsage,
  parseCodexSessionFile,
  parseCodexSessionLines,
  resolveCodexSessionsRoot,
  timestampMs,
};
