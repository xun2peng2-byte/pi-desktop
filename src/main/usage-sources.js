"use strict";

// Read local agent usage only. Conversation text, tool payloads and credentials
// never enter the usage store. External sessions never enter Pi's session list.
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const readline = require("node:readline");
const { findSessionFiles, mapConcurrent } = require("./session-files");
const { compactSession, normalizeServiceTier, resolveServiceTier } = require("./usage-records");
const { ANTIGRAVITY_PROVIDER_ID, parseAcpStepModelInfo } = require("./antigravity-acp-client");

const AGENTS = { pi: "Pi", codex: "Codex", claude: "Claude Code", gemini: "Gemini CLI", opencode: "OpenCode", acp: "Antigravity" };
const count = (value) => Number.isSafeInteger(value) && value >= 0 ? value : 0;
const time = (value) => typeof value === "number" ? value : Date.parse(value);
const label = (value) => typeof value === "string" && value.trim() ? value.trim().slice(0, 150) : null;

function agentRoots(home = os.homedir(), env = process.env) {
  const codex = env.CODEX_HOME || path.join(home, ".codex");
  return {
    codex: [path.join(codex, "sessions"), path.join(codex, "archived_sessions")],
    claude: path.join(env.CLAUDE_CONFIG_DIR || path.join(home, ".claude"), "projects"),
    gemini: path.join(home, ".gemini", "tmp"),
    opencode: path.join(env.XDG_DATA_HOME || path.join(home, ".local", "share"), "opencode", "opencode.db"),
    acp: path.join(home, ".gemini", "antigravity-cli", "brain"),
  };
}

function record(entryId, timestamp, provider, model, usage, extra = {}) {
  const at = time(timestamp);
  if (!Number.isFinite(at) || at <= 0 || !(usage.input + usage.output + usage.cacheRead + usage.cacheWrite)) return null;
  return {
    entryId: String(entryId), timestamp: at, provider: label(provider) || "unknown", model: label(model) || "unknown",
    usage, sourceType: "assistant", status: 200, success: true, ...extra,
  };
}

function counters(raw) {
  if (!raw || typeof raw !== "object") return null;
  return [
    count(raw.input_tokens), count(raw.cached_input_tokens ?? raw.input_tokens_details?.cached_tokens),
    count(raw.cache_write_input_tokens), count(raw.output_tokens),
  ];
}

function codexParser() {
  let model, provider = "openai", effort, tier, previous, previousKey, forkAt;
  let started, first, responseRecord;
  const byResponse = new Map();
  const parse = (row) => {
    const data = row.payload;
    if (!data) return;
    if (row.type === "session_meta") {
      provider = label(data.model_provider) || "openai";
      if (data.forked_from_id) forkAt = time(data.timestamp);
    }
    if (row.type === "turn_context" || (row.type === "event_msg" && data.type === "thread_settings_applied")) {
      const cfg = data.thread_settings || data;
      if (cfg.model && model && model !== cfg.model) tier = null;
      model = label(cfg.model) || model;
      effort = label(cfg.effort || cfg.model_reasoning_effort || cfg.reasoning_effort) || effort;
      if (Object.hasOwn(cfg, "service_tier")) tier = normalizeServiceTier(cfg.service_tier);
    }
    if (row.type === "event_msg" && ["task_started", "user_message"].includes(data.type)) {
      started = time(row.timestamp);
      first = responseRecord = null;
    }
    if (row.type === "event_msg" && data.type === "item_completed"
      && ["Reasoning", "AgentMessage"].includes(data.item?.type) && data.started_at_ms >= started) {
      first ??= data.started_at_ms;
    }
    if (row.type === "token_usage_record" && data.usage) {
      const at = time(row.timestamp);
      const actualTier = normalizeServiceTier(data.service_tier || data.usage.service_tier);
      const [input, read, write, output] = counters(data.usage) || [];
      const id = label(data.response_id) || [row.timestamp, input, read, write, output].join(":");
      const timed = first >= started && first < at && at - started < 3600000;
      responseRecord = record(id, at, provider, data.model || model, {
        input: Math.max(0, input - read - write), output, cacheRead: read, cacheWrite: write,
        serviceTier: resolveServiceTier(actualTier, tier), tierSource: actualTier ? "response" : tier ? "settings" : null,
      }, { thinkingLevel: effort, firstTokenMs: timed ? first - started : null, totalDurationMs: timed ? at - started : null });
      if (responseRecord && !(forkAt && at < forkAt)) byResponse.set(id, responseRecord);
      first = null;
      started = at;
      return;
    }
    if (row.type !== "event_msg" || data.type !== "token_count" || !data.info) return;
    const info = data.info;
    const total = counters(info.total_token_usage);
    const last = counters(info.last_token_usage);
    if (!total && !last) return;
    const signature = total?.join(",");
    // Rate-limit notices and tool events often repeat the previous cumulative
    // snapshot. Never sum cumulative totals as if they were new requests.
    if (signature && signature === previousKey) return;
    const delta = last || total.map((n, i) => Math.max(0, n - (previous?.[i] || 0)));
    if (total) {
      previous = total;
      previousKey = signature;
    }
    if (forkAt && time(row.timestamp) < forkAt) return;
    const [input, read, write, output] = delta;
    // Pair the event carrying the row timestamp with the matching response.
    // Both describe the same tokens. Legacy logs may have only one of them.
    const paired = responseRecord;
    responseRecord = null;
    started = time(row.timestamp);
    first = null;
    if (paired && paired.usage.input + read + write === input && paired.usage.output === output
      && paired.usage.cacheRead === read && paired.usage.cacheWrite === write) {
      byResponse.delete(paired.entryId);
      const actualTier = normalizeServiceTier(info.response?.service_tier || info.last_token_usage?.service_tier || info.service_tier || data.service_tier);
      if (actualTier) Object.assign(paired.usage, { serviceTier: actualTier, tierSource: "response" });
      return { ...paired, timestamp: started };
    }
    const response = normalizeServiceTier(info.response?.service_tier || info.last_token_usage?.service_tier || info.service_tier || data.service_tier);
    const serviceTier = resolveServiceTier(response, tier);
    const modelId = info.model || info.model_name || data.model || model;
    return record([row.timestamp, ...delta].join(":"), row.timestamp, provider, modelId, {
      input: Math.max(0, input - read - write), output, cacheRead: read, cacheWrite: write,
      serviceTier, tierSource: response ? "response" : tier ? "settings" : null,
    }, { thinkingLevel: effort });
  };
  parse.unpaired = byResponse;
  return parse;
}

function claudeRecord(row) {
  const m = row.message;
  const u = m?.usage;
  if (row.type !== "assistant" || !u || !m.model || m.model === "<synthetic>") return;
  // Anthropic service_tier=priority refers to capacity. Only speed=fast
  // identifies the separately priced Fast mode.
  const speed = normalizeServiceTier(u.speed || m.speed);
  const tier = speed || (u.service_tier === "standard" ? "standard" : null);
  return record(m.id ? [m.id, row.requestId].join(":") : row.uuid || row.timestamp,
    row.timestamp, "anthropic", m.model, {
      input: count(u.input_tokens), output: count(u.output_tokens), cacheRead: count(u.cache_read_input_tokens),
      cacheWrite: count(u.cache_creation_input_tokens), cacheWrite1h: count(u.cache_creation?.ephemeral_1h_input_tokens),
      serviceTier: tier, tierSource: tier ? "response" : null,
    });
}

function geminiRecord(row) {
  const m = row.message || row;
  const u = m.tokens;
  if (m.type !== "gemini" || !u) return;
  return record(m.id || m.timestamp, m.timestamp, "google", m.model, {
    input: Math.max(0, count(u.input) - count(u.cached)) + count(u.tool),
    output: count(u.output) + count(u.thoughts), cacheRead: count(u.cached), cacheWrite: 0,
  });
}

function antigravitySessionId(file) {
  const logsDir = path.dirname(file);
  const sysDir = path.dirname(logsDir);
  if (path.basename(logsDir) === "logs" && path.basename(sysDir) === ".system_generated") {
    const id = path.basename(path.dirname(sysDir));
    if (id && id !== "." && id !== "..") return id;
  }
  return null;
}

function antigravityParser(sessionId) {
  const prefix = sessionId || "";
  return (row) => {
    if (row.type !== "PLANNER_RESPONSE") return;
    const input = count(row.input_tokens);
    const output = count(row.output_tokens);
    const cacheRead = count(row.cache_read_tokens);
    const cacheWrite = count(row.cache_write_tokens);
    if (!(input + output + cacheRead + cacheWrite)) return;
    const { modelId, thinkingLevel } = parseAcpStepModelInfo(row.model);
    const status = typeof row.status === "string" ? row.status.trim().toUpperCase() : "DONE";
    const stopReason = status === "ERROR" ? "error" : status === "CANCELED" || status === "CANCELLED" ? "aborted" : "stop";
    const success = stopReason === "stop";
    const step = Number.isSafeInteger(row.step_index) && row.step_index >= 0 ? row.step_index : null;
    const rawId = step != null
      ? String(step)
      : label(row.response_id) || [row.created_at, input, output, cacheRead, cacheWrite].join(":");
    return record(prefix ? `${prefix}:${rawId}` : rawId, row.created_at, ANTIGRAVITY_PROVIDER_ID, modelId || row.model, {
      input, output, cacheRead, cacheWrite,
    }, {
      success, status: success ? 200 : 500, stopReason,
      ...(thinkingLevel ? { thinkingLevel } : {}),
    });
  };
}

async function parseAgentFile(agent, file) {
  const rows = new Map();
  const acpSessionId = agent === "acp" ? antigravitySessionId(file) : null;
  const parse = agent === "codex" ? codexParser()
    : agent === "claude" ? claudeRecord
      : agent === "acp" ? antigravityParser(acpSessionId || file)
        : geminiRecord;
  const accept = (value) => {
    if (!value || typeof value !== "object") return;
    const r = parse(value);
    if (!r) return;
    // Claude streams several parts for the same message with cumulative usage.
    const prior = rows.get(r.entryId);
    if (!prior || r.usage.output >= prior.usage.output) rows.set(r.entryId, r);
  };
  if (file.endsWith(".json")) {
    const json = JSON.parse(await fsp.readFile(file, "utf8"));
    if (Array.isArray(json.messages)) json.messages.forEach(accept);
  } else {
    const lines = readline.createInterface({ input: fs.createReadStream(file, { encoding: "utf8" }), crlfDelay: Infinity });
    for await (const line of lines) {
      if (agent === "codex" && !/"(?:session_meta|turn_context|thread_settings_applied|token_count|token_usage_record|item_completed|task_started|user_message)"/.test(line)) continue;
      if (agent === "claude" && !line.includes('"usage"')) continue;
      if (agent === "acp" && !line.includes('"PLANNER_RESPONSE"')) continue;
      let json;
      try { json = JSON.parse(line); } catch { continue; } // partial final line while streaming
      accept(json);
    }
  }
  const records = rows.size || !parse.unpaired ? rows : parse.unpaired;
  return compactSession({
    agent,
    file,
    ...(acpSessionId ? { acpSessionId } : {}),
    records: [...records.values()],
  });
}

async function acpFiles(root) {
  const sessions = await fsp.readdir(root, { withFileTypes: true }).catch(() => []);
  const files = await mapConcurrent(sessions.filter((s) => s.isDirectory()), async (session) => {
    const logs = path.join(root, session.name, ".system_generated", "logs");
    const entries = await fsp.readdir(logs, { withFileTypes: true }).catch(() => []);
    const names = new Set(entries.filter((e) => e.isFile()).map((e) => e.name));
    if (names.has("transcript.jsonl")) return path.join(logs, "transcript.jsonl");
    if (names.has("transcript_full.jsonl")) return path.join(logs, "transcript_full.jsonl");
    return null;
  });
  return files.filter(Boolean);
}

async function geminiFiles(root) {
  const projects = await fsp.readdir(root, { withFileTypes: true }).catch(() => []);
  const files = await mapConcurrent(projects.filter((p) => p.isDirectory()), async (project) => {
    const chats = path.join(root, project.name, "chats");
    const entries = await fsp.readdir(chats, { withFileTypes: true }).catch(() => []);
    return entries.filter((e) => e.isFile() && /^session-.*\.jsonl?$/.test(e.name)).map((e) => path.join(chats, e.name));
  });
  return files.flat();
}

function openCodeSessions(file) {
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(file, { readOnly: true });
  const sessions = new Map();
  try {
    // Project just the numeric counters and identifiers, never message content.
    const rows = db.prepare(`SELECT id,session_id,time_created,
      data->>'$.providerID' provider, data->>'$.modelID' model, data->>'$.tokens' tokens,
      data->>'$.cost' cost, data->>'$.time.completed' completed, data->>'$.error.name' error,
      data->>'$.serviceTier' tier
      FROM message WHERE json_valid(data) AND data->>'$.role'='assistant' AND json_type(data,'$.tokens')='object'`);
    for (const row of rows.iterate()) {
      const u = JSON.parse(row.tokens);
      const tier = normalizeServiceTier(row.tier);
      const r = record(row.id, row.time_created, row.provider, row.model, {
        input: count(u.input), output: count(u.output) + count(u.reasoning),
        cacheRead: count(u.cache?.read), cacheWrite: count(u.cache?.write),
        cost: { total: countCost(row.cost), totalFromProvider: row.cost > 0 || (row.cost === 0 && row.model?.endsWith("-free")) },
        serviceTier: tier, tierSource: tier ? "log" : null,
      }, { success: !row.error, status: row.error ? 500 : 200,
        totalDurationMs: row.completed >= row.time_created ? row.completed - row.time_created : null });
      if (!r) continue;
      if (!sessions.has(row.session_id)) sessions.set(row.session_id, []);
      sessions.get(row.session_id).push(r);
    }
    return [...sessions].map(([id, records]) => compactSession({ agent: "opencode", file: file + "#" + id, records }));
  } finally {
    db.close();
  }
}

function countCost(n) {
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

class AgentUsageSources {
  constructor(roots) {
    this.roots = roots;
    this.cache = new Map();
    this.errors = [];
  }

  async scan() {
    if (!this.roots) return [];
    if (!this.pending) this.pending = this.read().finally(() => { this.pending = null; });
    return this.pending;
  }

  async read() {
    const { codex, claude, gemini, opencode, acp } = this.roots;
    const jobs = [];
    const collect = (agent, files) => files.forEach((file) => jobs.push({ agent, file }));
    await Promise.all([
      ...(codex || []).map(async (root) => collect("codex", (await findSessionFiles(root)).filter((f) => path.basename(f).startsWith("rollout-")))),
      claude && findSessionFiles(claude).then((files) => collect("claude", files)),
      gemini && geminiFiles(gemini).then((files) => collect("gemini", files)),
      acp && acpFiles(acp).then((files) => collect("acp", files)),
    ]);
    if (opencode) collect("opencode", [opencode]);
    const seen = new Set(jobs.map((job) => job.file));
    for (const file of this.cache.keys()) if (!seen.has(file)) this.cache.delete(file);
    const errors = new Set();
    const entries = await mapConcurrent(jobs, async ({ agent, file }) => {
      try {
        const stat = await fsp.stat(file);
        const wal = agent === "opencode" ? await fsp.stat(file + "-wal").catch(() => null) : null;
        const key = [stat.mtimeMs, stat.size, wal?.mtimeMs, wal?.size].join(":");
        const hit = this.cache.get(file);
        if (hit?.key === key) return hit.sessions;
        const sessions = agent === "opencode" ? openCodeSessions(file) : [await parseAgentFile(agent, file)];
        this.cache.set(file, { key, sessions });
        return sessions;
      } catch (e) {
        if (e.code !== "ENOENT") errors.add(agent);
        return [];
      }
    });
    this.errors = [...errors];
    return entries.flat();
  }
}

module.exports = { AGENTS, AgentUsageSources, agentRoots, parseAgentFile };
