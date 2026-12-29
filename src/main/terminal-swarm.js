"use strict";

const childProcess = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { fileURLToPath } = require("node:url");
const { resolveAgyBinary } = require("./antigravity-acp-client");
const { registerResultHandler } = require("./ipc-result");

const EFFORT_LEVELS = Object.freeze(["low", "medium", "high", "xhigh", "max"]);
const VALID_EFFORTS = new Set(["none", ...EFFORT_LEVELS]);
const PERMISSION_MODES = Object.freeze(["default", "auto", "accept-edits", "plan", "skip-permissions"]);
const VALID_PERMISSION_MODES = new Set(PERMISSION_MODES);

const CONVERSATION_ID_RE = /^[a-zA-Z0-9_-]{4,128}$/;
const MEMBER_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const SAFE_MODEL_RE = /^[A-Za-z0-9._:/-]{1,128}$/;
const QUOTA_ALERT_RE = /RESOURCE_EXHAUSTED|quota|\b429\b|exhausted your capacity|rate.?limit/i;
const ROLE_WORKER_RE = /^(?:narrator|monitor)(?:-\d+)?$/;
const NAME_CHAR_RE = /[\p{L}\p{Nd}_-]/u;
const CHANNEL_NAME_RE = /^[a-z][a-z0-9-]{0,23}$/;
const RESERVED_CHANNELS = new Set(["main", "all", "here"]);
const TAG_RE = /\[(done|checkpoint|stall|quota)\]/gi;
const REF_RE = /(?:^|[^A-Za-z0-9_@#])#(\d+)(?![A-Za-z0-9_])/g;
const SCREENSHOT_RE = /^\s*Screenshot:\s*([^|\r\n]+?)(?:\s*\|\s*(.+?))?\s*$/gim;
const BACKGROUND_TASK_RE = /background task with task id: (\S+)/;
const TASKS_STOPPED_RE = /^\[Notice\] All your (?:subagents and )?background tasks have been stopped/;
const SYSTEM_MSG_TAG = "\n<SYSTEM_MESSAGE>\n";
const MESSAGE_ENVELOPE_RE = /^\[Message\] (?:timestamp=\S+ )?sender=(\S+) (?:priority=\S+ )?content=([\s\S]*)$/;
const PRESENCE_LOCK_RE = /^n.*[/\\]presence[/\\]([a-zA-Z0-9_-]+)\.lock$/;
const PRESENCE_LOCK_FILE_RE = /^([a-zA-Z0-9_-]{4,128})\.lock$/;
const PRESENCE_LOCK_TABULAR_RE = /[/\\]presence[/\\]([a-zA-Z0-9_-]{4,128})\.lock(?:\s|$)/;

const VALID_CLEANUP_MODES = new Set(["archive", "delete"]);
const VALID_MEMBER_ACTIONS = new Set(["switch-model", "kill", "nudge", "mention"]);
const VALID_STOP_MODES = new Set(["graceful", "cleanup"]);

const ANCHOR_CHECK_BYTES = 64;
const TRANSCRIPT_TAIL_BYTES = 64 * 1024;
const TRANSCRIPT_VIEW_TAIL_BYTES = 256 * 1024;
const PLAN_MAX_BYTES = 128 * 1024;
const SMALL_JSON_MAX_BYTES = 512 * 1024;
const STUCK_THRESHOLD_MS = 10 * 60 * 1000;
const TOOL_ERROR_SETTLE_MS = 60 * 1000;
const DEFAULT_POLL_INTERVAL_MS = 1200;
const ENV_CACHE_TTL_MS = 15 * 1000;
const PRESENCE_CACHE_TTL_MS = 1000;
const PTY_SUBMIT_DELAY_MS = 16;
const CMD_TIMEOUT_MS = 1500;
const SQLITE_TIMEOUT_MS = 2000;

const BOARD_ACTIVITY = Object.freeze({
  swarm_wait: "Waiting for posts",
  read_board: "Reading the board",
  post_message: "Posting to the board",
});

const FALLBACK_MODELS = Object.freeze([
  { id: "gemini-4-neon-high", name: "Gemini 4 Neon (High)", reasoning: true },
  { id: "gemini-4-carbon-high", name: "Gemini 4 Carbon (High)", reasoning: true },
  { id: "gemini-4-hydrogen-high", name: "Gemini 4 Hydrogen (High)", reasoning: true },
  { id: "gemini-pro-orchestrator", name: "Gemini Pro Orchestrator", reasoning: true },
  { id: "claude-opus-5-5-high", name: "Claude Opus 5.5 (High)", reasoning: true },
  { id: "claude-sonnet-5-5-high", name: "Claude Sonnet 5.5 (High)", reasoning: true },
]);

function safeStatSync(fsMod, filePath) {
  try {
    const stat = fsMod.statSync(filePath);
    return {
      exists: true,
      size: Number(stat.size) || 0,
      mtimeMs: Number(stat.mtimeMs) || 0,
      ino: Number(stat.ino) || 0,
      isFile: typeof stat.isFile === "function" ? stat.isFile() : true,
      isDirectory: typeof stat.isDirectory === "function" ? stat.isDirectory() : false,
    };
  } catch {
    return { exists: false, size: -1, mtimeMs: 0, ino: 0, isFile: false, isDirectory: false };
  }
}

function safeReaddirSync(fsMod, dirPath) {
  try {
    return fsMod.readdirSync(dirPath);
  } catch {
    return [];
  }
}

function unquoteArg(value) {
  if (typeof value !== "string") return value == null ? "" : String(value);
  const trimmed = value.trim();
  if (trimmed.length >= 2 && trimmed.startsWith("\"") && trimmed.endsWith("\"")) {
    try {
      return String(JSON.parse(trimmed));
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  return trimmed;
}

function oneLine(text, maxLen = 96) {
  const clean = String(text || "")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
  return clean.length > maxLen ? `${clean.slice(0, maxLen - 1).trimEnd()}…` : clean;
}

function parseTimestampMs(raw) {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return raw > 1e12 ? raw : raw * 1000;
  }
  if (typeof raw !== "string" || !raw.trim()) return null;
  const trimmed = raw.trim();
  const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(trimmed)
    ? trimmed.replace(" ", "T")
    : trimmed;
  const ms = Date.parse(normalized);
  return Number.isFinite(ms) ? ms : null;
}

function roleOfMember(name, member) {
  const raw = typeof member?.role === "string" ? member.role.trim() : "";
  if (raw && raw !== "worker") return raw;
  const match = /^(narrator|monitor)(?:-\d+)?$/.exec(String(name || ""));
  return match ? match[1] : (raw || "worker");
}

function isRoleWorker(name, member) {
  const role = roleOfMember(name, member);
  return Boolean((role && role !== "worker" && role !== "coordinator") || ROLE_WORKER_RE.test(String(name || "")));
}

function isCoordinatorAgent(name, rosterMembers = null) {
  const clean = String(name || "").trim();
  if (!clean) return false;
  if (clean.toLowerCase() === "coordinator") return true;
  if (rosterMembers && typeof rosterMembers === "object" && rosterMembers[clean]) {
    return roleOfMember(clean, rosterMembers[clean]) === "coordinator";
  }
  return false;
}

function isPathStrictlyInside(targetPath, baseDir, pathMod = path, platform = process.platform) {
  const resolvedBase = normalizePathForCompare(baseDir, pathMod, platform);
  const resolvedTarget = normalizePathForCompare(targetPath, pathMod, platform);
  if (!resolvedBase || !resolvedTarget || resolvedBase === resolvedTarget) return false;
  const rel = pathMod.relative(resolvedBase, resolvedTarget);
  return Boolean(rel && !rel.startsWith("..") && !pathMod.isAbsolute(rel));
}

function formatArchiveStamp(ms) {
  const d = new Date(Number.isFinite(ms) ? ms : Date.now());
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`;
}

function normalizePathForCompare(value, pathMod = path, platform = process.platform) {
  if (typeof value !== "string" || !value.trim()) return "";
  let clean = value.trim();
  if (/^file:\/\//i.test(clean)) {
    try {
      clean = fileURLToPath(clean);
    } catch {
      clean = clean.replace(/^file:\/\//i, "");
    }
  }
  const resolved = pathMod.resolve(clean);
  const trimmed = resolved.length > 1 ? resolved.replace(/[\\/]+$/, "") : resolved;
  return platform === "win32" ? trimmed.toLowerCase() : trimmed;
}

function parseWorkspaceUris(rawValue, pathMod = path, platform = process.platform) {
  if (!rawValue) return [];
  let list = [];
  if (Array.isArray(rawValue)) {
    list = rawValue;
  } else if (typeof rawValue === "string") {
    const trimmed = rawValue.trim();
    if (!trimmed) return [];
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) list = parsed;
      else if (typeof parsed === "string") list = [parsed];
    } catch {
      list = [trimmed];
    }
  }
  const seen = new Set();
  const out = [];
  for (const item of list) {
    if (typeof item !== "string" || !item.trim()) continue;
    let localPath = item.trim();
    if (/^file:\/\//i.test(localPath)) {
      try {
        localPath = fileURLToPath(localPath);
      } catch {
        continue;
      }
    }
    const key = normalizePathForCompare(localPath, pathMod, platform);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(localPath);
  }
  return out;
}

function parsePbtxtAnnotation(text) {
  if (typeof text !== "string" || !text.trim()) return { title: "", workspacePaths: [] };
  const titleMatch = /(?:^|\n)\s*title\s*:\s*"((?:\\.|[^"\\])*)"/.exec(text);
  let title = "";
  if (titleMatch) {
    try {
      title = JSON.parse(`"${titleMatch[1]}"`);
    } catch {
      title = titleMatch[1].replace(/\\"/g, "\"").replace(/\\\\/g, "\\");
    }
  }
  const uris = [];
  const uriRe = /(?:^|\n)\s*(?:workspace_uri|workspace_uris|root_uri)\s*:\s*"((?:\\.|[^"\\])*)"/g;
  let match;
  while ((match = uriRe.exec(text)) !== null) {
    try {
      uris.push(JSON.parse(`"${match[1]}"`));
    } catch {
      uris.push(match[1]);
    }
  }
  return { title: title.trim(), workspacePaths: parseWorkspaceUris(uris) };
}

function isPrecededByNameChar(text, index) {
  if (index <= 0) return false;
  const before = [...text.slice(Math.max(0, index - 2), index)].pop();
  return Boolean(before && (NAME_CHAR_RE.test(before) || before === "."));
}

function extractMessageMetadata(text, rosterNames = []) {
  const source = String(text || "");
  const canonicalByLower = new Map();
  for (const name of rosterNames) {
    canonicalByLower.set(String(name).toLowerCase(), String(name));
  }

  const mentions = [];
  const mentionSeen = new Set();
  const channelMentions = [];
  const channelSeen = new Set();
  let mentionAll = false;

  const pushMention = (token) => {
    const key = token.toLowerCase();
    if (mentionSeen.has(key)) return;
    mentionSeen.add(key);
    mentions.push(token);
  };

  for (let i = source.indexOf("@"); i >= 0; i = source.indexOf("@", i + 1)) {
    if (isPrecededByNameChar(source, i)) continue;
    if (source[i + 1] === "#") {
      let j = i + 2;
      while (j < source.length) {
        const ch = String.fromCodePoint(source.codePointAt(j));
        if (!NAME_CHAR_RE.test(ch)) break;
        j += ch.length;
      }
      const chan = source.slice(i + 2, j).toLowerCase();
      if (chan && (chan === "main" || (CHANNEL_NAME_RE.test(chan) && !RESERVED_CHANNELS.has(chan)))) {
        if (!channelSeen.has(chan)) {
          channelSeen.add(chan);
          channelMentions.push(chan);
        }
        pushMention(`#${chan}`);
      }
      continue;
    }

    let j = i + 1;
    while (j < source.length) {
      const ch = String.fromCodePoint(source.codePointAt(j));
      if (!NAME_CHAR_RE.test(ch)) break;
      j += ch.length;
    }
    const rawName = source.slice(i + 1, j);
    if (!rawName || !/^[A-Za-z0-9]/.test(rawName)) continue;
    const lower = rawName.toLowerCase();
    if (lower === "all") {
      mentionAll = true;
      pushMention("all");
      continue;
    }
    pushMention(canonicalByLower.get(lower) || rawName);
  }

  const refs = [];
  const refSeen = new Set();
  REF_RE.lastIndex = 0;
  let refMatch;
  while ((refMatch = REF_RE.exec(source)) !== null) {
    const num = Number(refMatch[1]);
    if (Number.isSafeInteger(num) && num > 0 && !refSeen.has(num)) {
      refSeen.add(num);
      refs.push(num);
    }
  }

  const tags = [];
  const tagSeen = new Set();
  TAG_RE.lastIndex = 0;
  let tagMatch;
  while ((tagMatch = TAG_RE.exec(source)) !== null) {
    const tag = tagMatch[1].toLowerCase();
    if (!tagSeen.has(tag)) {
      tagSeen.add(tag);
      tags.push(tag);
    }
  }

  const screenshots = [];
  const shotSeen = new Set();
  SCREENSHOT_RE.lastIndex = 0;
  let shotMatch;
  while ((shotMatch = SCREENSHOT_RE.exec(source)) !== null) {
    const imgPath = String(shotMatch[1] || "").trim();
    const caption = String(shotMatch[2] || "").trim();
    if (!imgPath || !(/^(\/|[A-Za-z]:[\\/])/.test(imgPath))) continue;
    if (shotSeen.has(imgPath)) continue;
    shotSeen.add(imgPath);
    screenshots.push({ path: imgPath, caption });
  }

  return { mentions, mentionAll, channelMentions, refs, tags, screenshots };
}

function buildMentionEdges(messages, rosterMembers) {
  const rosterNames = Object.keys(rosterMembers || {}).filter(
    (name) => rosterMembers[name] && typeof rosterMembers[name] === "object"
  );
  const knownByLower = new Map(rosterNames.map((name) => [name.toLowerCase(), name]));
  const nonRoleMembers = rosterNames.filter((name) => !isRoleWorker(name, rosterMembers[name]));
  const allBroadcastPool = nonRoleMembers.length ? nonRoleMembers : rosterNames;

  const expandPrefixTargets = (tokenLower) => {
    const exact = knownByLower.get(tokenLower);
    if (exact) return [exact];
    const prefix = `${tokenLower}-`;
    const matched = [];
    for (const name of rosterNames) {
      const lower = name.toLowerCase();
      if (lower.startsWith(prefix) && /^\d+$/.test(lower.slice(prefix.length))) {
        matched.push(name);
      }
    }
    return matched;
  };

  const edgeMap = new Map();
  for (const msg of messages) {
    if (!msg || msg.control) continue;
    const from = knownByLower.get(String(msg.agent || "").toLowerCase());
    if (!from) continue;

    const directTargets = new Set();
    for (const token of msg.mentions || []) {
      if (!token || token === "all" || token.startsWith("#")) continue;
      for (const resolved of expandPrefixTargets(token.toLowerCase())) {
        if (resolved !== from) directTargets.add(resolved);
      }
    }

    const targets = new Set(directTargets);
    if (msg.mentionAll) {
      for (const candidate of allBroadcastPool) {
        if (candidate !== from) targets.add(candidate);
      }
    }

    for (const to of targets) {
      const key = `${from}\0${to}`;
      let edge = edgeMap.get(key);
      if (!edge) {
        edge = {
          from,
          to,
          count: 0,
          direct: 0,
          viaAll: 0,
          lastSeq: 0,
          lastTime: "",
        };
        edgeMap.set(key, edge);
      }
      edge.count += 1;
      if (directTargets.has(to)) edge.direct += 1;
      else edge.viaAll += 1;
      if (msg.seq >= edge.lastSeq) {
        edge.lastSeq = msg.seq;
        edge.lastTime = msg.time || edge.lastTime;
      }
    }
  }

  return [...edgeMap.values()].sort(
    (a, b) => (b.count - a.count)
      || (b.lastSeq - a.lastSeq)
      || a.from.localeCompare(b.from)
      || a.to.localeCompare(b.to)
  );
}

function buildChannelsRegistry(messages, channelsJson) {
  const byName = new Map();
  if (Array.isArray(channelsJson)) {
    for (const ch of channelsJson) {
      if (!ch || typeof ch !== "object" || typeof ch.name !== "string" || !ch.name.trim()) continue;
      const name = ch.name.trim();
      byName.set(name, {
        name,
        topic: typeof ch.topic === "string" ? ch.topic : "",
        createdBy: typeof ch.created_by === "string" ? ch.created_by : (typeof ch.createdBy === "string" ? ch.createdBy : ""),
        archived: Boolean(ch.archived),
      });
    }
  } else if (channelsJson && typeof channelsJson === "object" && Array.isArray(channelsJson.channels)) {
    for (const ch of channelsJson.channels) {
      if (!ch || typeof ch !== "object" || typeof ch.name !== "string" || !ch.name.trim()) continue;
      const name = ch.name.trim();
      byName.set(name, {
        name,
        topic: typeof ch.topic === "string" ? ch.topic : "",
        createdBy: typeof ch.created_by === "string" ? ch.created_by : (typeof ch.createdBy === "string" ? ch.createdBy : ""),
        archived: Boolean(ch.archived),
      });
    }
  }

  for (const msg of messages) {
    const ctrl = msg.control;
    if (!ctrl || typeof ctrl.channel !== "string" || !ctrl.channel.trim()) continue;
    const chName = ctrl.channel.trim();
    if (ctrl.op === "create" && !byName.has(chName)) {
      byName.set(chName, {
        name: chName,
        topic: typeof ctrl.topic === "string" ? ctrl.topic : "",
        createdBy: msg.agent || "",
        archived: false,
      });
    } else if (ctrl.op === "archive") {
      const existing = byName.get(chName) || { name: chName, topic: "", createdBy: "", archived: false };
      existing.archived = true;
      byName.set(chName, existing);
    }
  }

  return [...byName.values()];
}

function describeToolCall(toolCall) {
  const name = typeof toolCall?.name === "string" ? toolCall.name.trim() : "";
  if (!name) return "";
  if (BOARD_ACTIVITY[name]) return BOARD_ACTIVITY[name];
  const args = toolCall.args && typeof toolCall.args === "object" ? toolCall.args : {};
  const summary = unquoteArg(args.toolSummary) || unquoteArg(args.toolAction);
  if (summary) return oneLine(summary);
  const filePath = unquoteArg(args.Path || args.AbsolutePath || args.TargetFile || args.path);
  if (filePath) {
    const verb = { read_file: "Read", write_file: "Write", edit_file: "Edit" }[name];
    if (verb) return `${verb} ${path.basename(filePath)}`;
  }
  if (name === "run_command" && (args.CommandLine || args.command)) {
    return oneLine(`Run ${unquoteArg(args.CommandLine || args.command)}`, 64);
  }
  if ((name === "code_search" || name === "grep_search") && args.Query) {
    return oneLine(`Search ${unquoteArg(args.Query)}`);
  }
  if (name === "swarm" && args.action) {
    const target = unquoteArg(args.name);
    return oneLine(`swarm ${unquoteArg(args.action)}${target ? ` ${target}` : ""}`);
  }
  return name;
}

function extractThinkingHeading(thinking) {
  if (typeof thinking !== "string" || !thinking) return "";
  const matches = [...thinking.matchAll(/(?:^|\n)\s*\*\*([^*\n]{3,96})\*\*\s*(?=\n|$)/g)];
  return matches.length ? oneLine(matches[matches.length - 1][1]) : "";
}

function stopFromMessage(sender, content) {
  return {
    all: sender === "system" && TASKS_STOPPED_RE.test(content),
    taskId: sender && content.startsWith(`Task id "${sender}" `) ? sender : "",
  };
}

function stopFromSystemStep(stepContent) {
  let body = String(stepContent || "");
  if (body.startsWith("The following is a <SYSTEM_MESSAGE>")) {
    const idx = body.indexOf(SYSTEM_MSG_TAG);
    if (idx >= 0) body = body.slice(idx + SYSTEM_MSG_TAG.length);
  }
  const match = MESSAGE_ENVELOPE_RE.exec(body);
  return match ? stopFromMessage(match[1], match[2]) : null;
}

function detectBackgroundCommands(steps) {
  const running = new Map();
  let calls = [];
  let plannerIndex = NaN;
  let resultPos = 0;

  for (const step of steps) {
    const content = typeof step.content === "string" ? step.content : "";
    if (step.type === "PLANNER_RESPONSE") {
      calls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
      plannerIndex = Number.isInteger(step.step_index) ? step.step_index : NaN;
      resultPos = 0;
    } else if (step.type === "GENERIC") {
      const byIndex = Number.isInteger(step.step_index) && Number.isInteger(plannerIndex);
      const call = calls[byIndex ? step.step_index - plannerIndex - 1 : resultPos];
      resultPos += 1;
      if (call?.name === "manage_task" && step.status === "DONE" && unquoteArg(call.args?.Action) === "kill") {
        const killed = unquoteArg(call.args?.TaskId);
        for (const id of [...running.keys()]) {
          if (id === killed || id.endsWith(`/${killed}`)) running.delete(id);
        }
      }
      const taskId = step.status === "RUNNING" ? BACKGROUND_TASK_RE.exec(content)?.[1] : "";
      if (taskId && call?.name === "run_command" && unquoteArg(call.args?.IsDaemon) !== "true") {
        running.set(taskId, describeToolCall(call));
      }
    } else if (step.type === "SYSTEM_MESSAGE") {
      const stop = stopFromSystemStep(content);
      if (stop?.all) running.clear();
      if (stop?.taskId) running.delete(stop.taskId);
    }
  }
  return [...running.entries()];
}

function filterUndeliveredStoppedCommands(fsMod, pathMod, messagesDir, commands) {
  if (!commands.length || !messagesDir) return commands;
  const undeliveredDir = pathMod.join(messagesDir, "undelivered");
  const files = safeReaddirSync(fsMod, undeliveredDir);
  if (!files.length) return commands;
  const activeIds = new Set(commands.map(([id]) => id));
  for (const entry of files) {
    if (!entry || entry.startsWith(".") || entry.includes("/") || entry.includes("\\")) continue;
    const msgPath = pathMod.join(messagesDir, `${entry}.json`);
    try {
      const parsed = JSON.parse(fsMod.readFileSync(msgPath, "utf8"));
      if (!parsed || typeof parsed !== "object") continue;
      const stop = stopFromMessage(
        typeof parsed.sender === "string" ? parsed.sender : "",
        typeof parsed.content === "string" ? parsed.content : ""
      );
      if (stop.all) return [];
      if (stop.taskId) activeIds.delete(stop.taskId);
    } catch {
      // Ignore unreadable undelivered notice.
    }
  }
  return commands.filter(([id]) => activeIds.has(id));
}

function evaluateTurnEnded(steps) {
  const results = [];
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    const step = steps[i];
    if (step.type === "GENERIC") {
      results.unshift(step);
      continue;
    }
    if (step.type !== "PLANNER_RESPONSE") {
      return { ended: false, parkedOnWait: false, replied: false };
    }
    const calls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
    if (calls.length === 0) {
      const ended = results.length === 0;
      return { ended, parkedOnWait: false, replied: ended };
    }
    const waitIdx = calls.findIndex((c) => c?.name === "swarm_wait");
    const parked = waitIdx >= 0 && results.length >= calls.length && results[waitIdx]?.status === "DONE";
    return { ended: parked, parkedOnWait: parked, replied: false };
  }
  return { ended: false, parkedOnWait: false, replied: false };
}

function summarizeTranscriptLines(lines, { mtimeMs = 0, messagesDir = "", fsMod = fs, pathMod = path } = {}) {
  const steps = [];
  let tornTrailingLine = false;
  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i];
    if (!raw || !raw.trim()) continue;
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object") steps.push(parsed);
    } catch {
      if (i === lines.length - 1) tornTrailingLine = true;
    }
  }

  if (!steps.length) {
    return {
      hasSteps: false,
      stepCount: 0,
      activity: "",
      activityKind: "",
      turnEnded: false,
      parkedOnWait: false,
      replied: false,
      activeBgCommands: [],
      lastStep: null,
      lastStepTs: null,
      mtimeMs,
    };
  }

  const newest = steps[steps.length - 1];
  let stepCount = steps.length;
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    if (Number.isFinite(steps[i].step_index) && steps[i].step_index >= 0) {
      stepCount = Math.max(stepCount, Math.floor(steps[i].step_index) + 1 + (steps.length - 1 - i));
      break;
    }
  }

  const lastStep = {
    type: String(newest.type || ""),
    status: String(newest.status || ""),
    error: typeof newest.error === "string" && newest.error.trim()
      ? oneLine(newest.error, 240)
      : (newest.type === "ERROR_MESSAGE" || newest.status === "ERROR")
        ? oneLine(newest.content || newest.message || "", 240)
        : "",
  };
  const lastStepTs = parseTimestampMs(newest.created_at || newest.timestamp || newest.time);

  const turnInfo = tornTrailingLine
    ? { ended: false, parkedOnWait: false, replied: false }
    : evaluateTurnEnded(steps);

  let activity = "";
  let activityKind = "";
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    const step = steps[i];
    if (step.type === "USER_INPUT") break;
    if (step.type !== "PLANNER_RESPONSE") continue;
    const calls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
    if (calls.some((tc) => tc?.name === "swarm_wait")) {
      if (turnInfo.parkedOnWait) {
        activity = BOARD_ACTIVITY.swarm_wait;
        activityKind = "tool";
      }
      break;
    }
    const labeled = calls.filter((tc) => describeToolCall(tc)).pop();
    const label = labeled ? describeToolCall(labeled) : "";
    const heading = extractThinkingHeading(step.thinking);
    if (label) {
      activity = label;
      activityKind = "tool";
      break;
    }
    if (heading) {
      activity = heading;
      activityKind = "thinking";
      break;
    }
  }

  let activeBgCommands = [];
  if (turnInfo.ended && !turnInfo.replied) {
    const detected = detectBackgroundCommands(steps);
    activeBgCommands = filterUndeliveredStoppedCommands(fsMod, pathMod, messagesDir, detected);
    if (activeBgCommands.length) {
      activity = activeBgCommands[activeBgCommands.length - 1][1] || activity;
      activityKind = "tool";
    }
  }

  return {
    hasSteps: true,
    stepCount,
    activity,
    activityKind,
    turnEnded: turnInfo.ended && activeBgCommands.length === 0,
    parkedOnWait: turnInfo.parkedOnWait && activeBgCommands.length === 0,
    replied: turnInfo.replied,
    activeBgCommands,
    lastStep,
    lastStepTs,
    mtimeMs,
  };
}

function deriveMemberStateAndAlert(memberRaw, transcriptSummary, nowMs) {
  const phase = String(memberRaw?.phase || "").toUpperCase();
  const desired = String(memberRaw?.desired_state || "").toUpperCase();
  const wakeMode = String(memberRaw?.wake_mode || "").toLowerCase();

  if (memberRaw?.killed === true || phase === "KILLED" || desired === "KILLED") {
    return { state: "killed", alert: null };
  }

  let alert = null;
  const lastStep = transcriptSummary?.lastStep || null;
  const mtimeMs = Number(transcriptSummary?.mtimeMs) || 0;
  const since = transcriptSummary?.lastStepTs || mtimeMs || nowMs;

  if (lastStep) {
    const isModelError = lastStep.type === "ERROR_MESSAGE";
    const isSettledToolError = lastStep.status === "ERROR" && mtimeMs > 0 && (nowMs - mtimeMs) >= TOOL_ERROR_SETTLE_MS;
    if (isModelError || isSettledToolError) {
      const message = lastStep.error || (isModelError ? "Model error" : "Tool step failed");
      alert = {
        kind: QUOTA_ALERT_RE.test(message) ? "quota" : "error",
        message,
        since,
      };
    }
  }

  let state;
  if (phase === "STOPPED" || desired === "STOPPED") {
    state = "stopped";
  } else if (alert && (alert.kind === "quota" || alert.kind === "error")) {
    state = "stopped";
  } else if (transcriptSummary && transcriptSummary.hasSteps) {
    if (transcriptSummary.activeBgCommands.length > 0) {
      state = "working";
    } else if (transcriptSummary.turnEnded) {
      state = "waiting";
    } else {
      state = "working";
    }
  } else if (wakeMode === "mentions" || wakeMode === "anything") {
    state = "waiting";
  } else if (wakeMode === "working") {
    state = "working";
  } else {
    state = "stopped";
  }

  if (
    !alert
    && state === "working"
    && !(transcriptSummary?.activeBgCommands?.length)
    && mtimeMs > 0
    && (nowMs - mtimeMs) > STUCK_THRESHOLD_MS
  ) {
    alert = {
      kind: "stuck",
      message: "No transcript progress for over 10 minutes",
      since: mtimeMs,
    };
  }

  return { state, alert };
}

function readExactSync(fsMod, fd, length, position) {
  if (length <= 0) return Buffer.alloc(0);
  const buf = Buffer.allocUnsafe(length);
  let total = 0;
  while (total < length) {
    const n = fsMod.readSync(fd, buf, total, length - total, position + total);
    if (n <= 0) return null;
    total += n;
  }
  return buf;
}

function readTailBufferSync(fsMod, filePath, maxBytes) {
  const stat = safeStatSync(fsMod, filePath);
  if (!stat.exists || !stat.isFile || stat.size < 0) return null;

  const canLowLevel = typeof fsMod.openSync === "function"
    && typeof fsMod.readSync === "function"
    && typeof fsMod.closeSync === "function";

  if (canLowLevel && stat.size > maxBytes) {
    let fd = -1;
    try {
      fd = fsMod.openSync(filePath, "r");
      const startPos = stat.size - maxBytes;
      const buf = readExactSync(fsMod, fd, maxBytes, startPos);
      if (!buf) return null;
      return { buf, truncated: true, stat };
    } catch {
      return null;
    } finally {
      if (fd >= 0) {
        try {
          fsMod.closeSync(fd);
        } catch {
          // Ignore close failure.
        }
      }
    }
  }

  try {
    const raw = fsMod.readFileSync(filePath);
    const full = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw || ""), "utf8");
    if (full.length > maxBytes) {
      return { buf: full.subarray(full.length - maxBytes), truncated: true, stat };
    }
    return { buf: full, truncated: false, stat };
  } catch {
    return null;
  }
}

function splitTailLines(buf, truncated) {
  let slice = buf;
  if (truncated) {
    const firstNl = buf.indexOf(0x0a);
    if (firstNl >= 0) slice = buf.subarray(firstNl + 1);
  }
  return slice.toString("utf8").split(/\r?\n/).filter((line) => line.trim().length > 0);
}

function shellQuotePosix(value) {
  const clean = String(value ?? "").replace(/\0/g, "");
  if (!clean) return "''";
  if (/^[A-Za-z0-9_./:@%+=,-]+$/.test(clean)) return clean;
  return `'${clean.replace(/'/g, "'\\''")}'`;
}

function shellQuoteWindowsPowerShell(value) {
  const clean = String(value ?? "").replace(/\0/g, "");
  if (!clean) return "''";
  if (/^[A-Za-z0-9_./:\\-]+$/.test(clean)) return clean;
  return `'${clean.replace(/'/g, "''")}'`;
}

function shellQuoteWindowsCmd(value) {
  const clean = String(value ?? "").replace(/[\0\r\n]/g, " ");
  if (!clean) return "\"\"";
  return `"${clean.replace(/"/g, "\"\"").replace(/%/g, "%%")}"`;
}

function quoteShellArg(value, { platform = process.platform, shell = "" } = {}) {
  if (platform === "win32") {
    return shell === "cmd" ? shellQuoteWindowsCmd(value) : shellQuoteWindowsPowerShell(value);
  }
  return shellQuotePosix(value);
}

function sanitizePromptLine(text) {
  return String(text ?? "").replace(/\0/g, "").replace(/[\r\n]+/g, " ").replace(/\s+/g, " ").trim();
}

function buildSwarmSlashCommand({ prompt = "", presetHints = null } = {}) {
  const basePrompt = sanitizePromptLine(prompt);
  let hintsText = "";
  if (Array.isArray(presetHints)) {
    hintsText = presetHints.map((item) => sanitizePromptLine(item)).filter(Boolean).join("; ");
  } else if (typeof presetHints === "string") {
    hintsText = sanitizePromptLine(presetHints);
  }

  let body = basePrompt;
  if (hintsText) {
    body = body ? `${body} (${hintsText})` : hintsText;
  }
  if (!body) return "/swarm";
  if (/^\/swarm(?:\s|$)/i.test(body)) return body;
  return `/swarm ${body}`;
}

function buildLaunchCommand({
  prompt = "",
  model = "",
  effort = "",
  permissionMode = "",
  addDirs = [],
  mode = "",
  presetHints = null,
  binary = "agy",
  platform = process.platform,
  shell = "",
} = {}) {
  const bin = typeof binary === "string" && binary.trim() ? binary.trim() : "agy";
  const args = [];

  const cleanModel = typeof model === "string" ? model.trim() : "";
  if (cleanModel) {
    if (!SAFE_MODEL_RE.test(cleanModel)) {
      throw new Error(`Invalid model identifier: ${cleanModel}`);
    }
    args.push("--model", cleanModel);
  }

  const cleanEffort = typeof effort === "string" ? effort.trim().toLowerCase() : "";
  if (cleanEffort) {
    if (!VALID_EFFORTS.has(cleanEffort)) {
      throw new Error(`Unsupported effort level: ${cleanEffort}`);
    }
    args.push("--effort", cleanEffort);
  }

  const effectivePermission = String(permissionMode || mode || "").trim().toLowerCase();
  if (effectivePermission && effectivePermission !== "default") {
    if (!VALID_PERMISSION_MODES.has(effectivePermission)) {
      throw new Error(`Unsupported permission mode: ${effectivePermission}`);
    }
    if (effectivePermission === "skip-permissions") {
      args.push("--dangerously-skip-permissions");
    } else {
      args.push("--mode", effectivePermission);
    }
  }

  const dirs = Array.isArray(addDirs) ? addDirs : (typeof addDirs === "string" ? [addDirs] : []);
  for (const rawDir of dirs) {
    const dir = typeof rawDir === "string" ? rawDir.replace(/[\0\r\n]/g, "").trim() : "";
    if (!dir) continue;
    args.push("--add-dir", dir);
  }

  const slashCommand = buildSwarmSlashCommand({ prompt, presetHints });
  args.push("-i", slashCommand);

  const quoteOpts = { platform, shell };
  const commandParts = [
    quoteShellArg(bin, quoteOpts),
    ...args.map((arg) => quoteShellArg(arg, quoteOpts)),
  ];

  return {
    ok: true,
    binary: bin,
    args,
    slashCommand,
    command: commandParts.join(" "),
  };
}

function buildResumeCommand({
  conversationId = "",
  binary = "agy",
  platform = process.platform,
  shell = "",
} = {}) {
  const id = typeof conversationId === "string" ? conversationId.trim() : "";
  if (!CONVERSATION_ID_RE.test(id)) {
    throw new Error(`Invalid conversation ID: ${id || "(empty)"}`);
  }
  const bin = typeof binary === "string" && binary.trim() ? binary.trim() : "agy";
  const quoteOpts = { platform, shell };
  const args = ["-r", id];
  return {
    ok: true,
    binary: bin,
    conversationId: id,
    args,
    command: `${quoteShellArg(bin, quoteOpts)} -r ${id}`,
  };
}

function normalizeMemberName(raw) {
  const clean = typeof raw === "string" ? raw.trim().replace(/^@+/, "") : "";
  if (!MEMBER_NAME_RE.test(clean)) {
    throw new Error(`Invalid member name: ${raw || "(empty)"}`);
  }
  return clean;
}

function buildMemberActionPrompt({ action = "", memberName = "", model = "", text = "" } = {}) {
  const cleanAction = typeof action === "string" ? action.trim().toLowerCase() : "";
  if (!VALID_MEMBER_ACTIONS.has(cleanAction)) {
    throw new Error(`Unsupported member action: ${action || "(empty)"}`);
  }
  const member = normalizeMemberName(memberName);
  const cleanModel = typeof model === "string" ? model.trim() : "";
  if (cleanModel && !SAFE_MODEL_RE.test(cleanModel)) {
    throw new Error(`Invalid model identifier: ${cleanModel}`);
  }
  const cleanText = sanitizePromptLine(text).slice(0, 2000);

  if (cleanAction === "switch-model") {
    if (cleanModel) {
      return `请执行 swarm{action:"model", name:"${member}", model:"${cleanModel}"} 切换 ${member} 的模型并恢复其未完成任务，完成后在消息板同步状态。`;
    }
    return `请先执行 swarm{action:"models"} 查看可用模型，再调用 swarm{action:"model", name:"${member}", model:"<备选模型>"} 为 ${member} 切换模型并恢复执行。`;
  }
  if (cleanAction === "kill") {
    if (member.toLowerCase() === "coordinator") {
      throw new Error("Cannot kill coordinator; use stopSwarm instead");
    }
    return `请确认 @${member} 的工作成果已合入或不再需要后，执行 swarm{action:"kill", name:"${member}"} 移除该成员并在消息板同步最新状态。`;
  }
  if (cleanAction === "nudge") {
    if (cleanText) {
      return `请检查 @${member} 当前进度并催办：${cleanText}`;
    }
    return `请检查 @${member} 当前停滞或阻塞原因，必要时在消息板直接点名解阻、调整分工或调用 swarm{action:"model"} 切换模型使其继续推进。`;
  }
  const escaped = member.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const body = cleanText.replace(new RegExp(`^@${escaped}\\s*`, "i"), "").trim();
  return `@${member} ${body || "请同步最新进展。"}`;
}

function buildStopSwarmPrompt() {
  return "请核对所有蜂群成员交付结果与验证状态，确认验收通过后调用 swarm{action:\"kill\"} 清理已结束的 worker 及监控角色（如 @monitor/@narrator），并在消息板发布最终 [done] 汇总收尾。";
}

function defaultRootsForHome(homeDir, pathMod = path) {
  if (!homeDir) return [];
  return [
    pathMod.join(homeDir, ".gemini", "antigravity-cli"),
    pathMod.join(homeDir, ".gemini", "antigravity"),
  ];
}

function parsePsProcessTable(stdout) {
  const childrenByParent = new Map();
  const parentByPid = new Map();
  const commByPid = new Map();
  for (const line of String(stdout || "").split(/\r?\n/)) {
    const match = /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    const ppid = Number(match[2]);
    const comm = match[3].trim();
    if (!Number.isInteger(pid) || pid <= 0) continue;
    commByPid.set(pid, comm);
    if (Number.isInteger(ppid) && ppid >= 0) parentByPid.set(pid, ppid);
    if (!childrenByParent.has(ppid)) childrenByParent.set(ppid, []);
    childrenByParent.get(ppid).push(pid);
  }
  return { childrenByParent, parentByPid, commByPid };
}

function collectDescendantPids(rootPid, childrenByParent, commByPid) {
  const visited = new Set([rootPid]);
  const queue = [rootPid];
  const agyPids = [];
  const otherPids = [];

  while (queue.length > 0) {
    const cur = queue.shift();
    const children = childrenByParent.get(cur) || [];
    for (const child of children) {
      if (visited.has(child)) continue;
      visited.add(child);
      queue.push(child);
      const comm = String(commByPid.get(child) || "").toLowerCase();
      if (comm.includes("agy") || comm.includes("antigravity")) agyPids.push(child);
      else otherPids.push(child);
    }
  }
  return [...agyPids, ...otherPids];
}

function parseLsofPresenceLockDetails(stdout) {
  const convIds = [];
  const seen = new Set();
  const pidsByConvId = new Map();
  let currentPid = null;

  const record = (id, pid) => {
    if (!CONVERSATION_ID_RE.test(id)) return;
    if (!seen.has(id)) {
      seen.add(id);
      convIds.push(id);
    }
    if (Number.isInteger(pid) && pid > 0) {
      let set = pidsByConvId.get(id);
      if (!set) {
        set = new Set();
        pidsByConvId.set(id, set);
      }
      set.add(pid);
    }
  };

  for (const rawLine of String(stdout || "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/^p\d+$/.test(line)) {
      const parsedPid = Number(line.slice(1));
      currentPid = Number.isInteger(parsedPid) && parsedPid > 0 ? parsedPid : null;
      continue;
    }
    const fieldMatch = PRESENCE_LOCK_RE.exec(line);
    if (fieldMatch) {
      record(fieldMatch[1], currentPid);
      continue;
    }
    const tabMatch = PRESENCE_LOCK_TABULAR_RE.exec(line);
    if (tabMatch) {
      const cols = line.split(/\s+/);
      const maybePid = Number(cols[1]);
      record(tabMatch[1], Number.isInteger(maybePid) && maybePid > 0 ? maybePid : null);
    }
  }

  const normalizedPids = new Map();
  for (const [id, set] of pidsByConvId.entries()) {
    normalizedPids.set(id, [...set]);
  }
  return { convIds, pidsByConvId: normalizedPids };
}

function parseLsofPresenceLocks(stdout) {
  return parseLsofPresenceLockDetails(stdout).convIds;
}

class TerminalSwarmService {
  constructor({
    roots = null,
    fsModule = fs,
    pathModule = path,
    execFile = childProcess.execFile,
    terminalManager = null,
    antigravityService = null,
    resolveAgyBinaryFn = resolveAgyBinary,
    platform = process.platform,
    homeDir = os.homedir(),
    now = () => Date.now(),
    pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
    presenceCacheTtlMs = PRESENCE_CACHE_TTL_MS,
    ptySubmitDelayMs = PTY_SUBMIT_DELAY_MS,
  } = {}) {
    this.fs = fsModule;
    this.path = pathModule;
    this.execFile = execFile;
    this.terminalManager = terminalManager;
    this.antigravityService = antigravityService;
    this.resolveAgyBinaryFn = resolveAgyBinaryFn;
    this.platform = platform;
    this.homeDir = homeDir;
    this.now = now;
    this.pollIntervalMs = Math.max(200, Number(pollIntervalMs) || DEFAULT_POLL_INTERVAL_MS);
    this.presenceCacheTtlMs = Math.max(0, Number.isFinite(Number(presenceCacheTtlMs)) ? Number(presenceCacheTtlMs) : PRESENCE_CACHE_TTL_MS);
    this.ptySubmitDelayMs = Math.max(0, Number.isFinite(Number(ptySubmitDelayMs)) ? Number(ptySubmitDelayMs) : PTY_SUBMIT_DELAY_MS);
    this.explicitRoots = Array.isArray(roots) ? roots.filter((r) => typeof r === "string" && r.trim()) : null;

    this.jsonCache = new Map();
    this.boardCache = new Map();
    this.transcriptCache = new Map();
    this.annotationCache = new Map();
    this.sqliteCache = new Map();
    this.presenceCache = new Map();
    this.psCache = null;
    this.envCache = null;
    this.watchers = new Map();
    this.destroyBound = new Set();
    this._cleanupQueue = Promise.resolve();
  }

  getRoots() {
    const candidates = this.explicitRoots || defaultRootsForHome(this.homeDir, this.path);
    const seen = new Set();
    const active = [];
    for (const dir of candidates) {
      const resolved = this.path.resolve(dir);
      if (seen.has(resolved)) continue;
      seen.add(resolved);
      const stat = safeStatSync(this.fs, resolved);
      if (stat.exists && stat.isDirectory) active.push(resolved);
    }
    return active;
  }

  _execFileAsync(file, args, options = {}) {
    return new Promise((resolve) => {
      if (typeof this.execFile !== "function") {
        resolve({ ok: false, stdout: "", stderr: "" });
        return;
      }
      try {
        this.execFile(
          file,
          args,
          { encoding: "utf8", timeout: CMD_TIMEOUT_MS, windowsHide: true, ...options },
          (error, stdout, stderr) => {
            if (error) {
              resolve({ ok: false, stdout: String(stdout || ""), stderr: String(stderr || ""), error });
              return;
            }
            resolve({ ok: true, stdout: String(stdout || ""), stderr: String(stderr || "") });
          }
        );
      } catch (error) {
        resolve({ ok: false, stdout: "", stderr: "", error });
      }
    });
  }

  _readJsonCached(filePath, maxBytes = SMALL_JSON_MAX_BYTES) {
    const stat = safeStatSync(this.fs, filePath);
    if (!stat.exists || !stat.isFile || stat.size < 0 || stat.size > maxBytes) {
      this.jsonCache.delete(filePath);
      return { value: null, stat };
    }
    const key = `${stat.mtimeMs}:${stat.size}:${stat.ino}`;
    const hit = this.jsonCache.get(filePath);
    if (hit && hit.key === key) {
      return { value: hit.value, stat };
    }
    let parsed = null;
    try {
      const text = this.fs.readFileSync(filePath, "utf8");
      const raw = JSON.parse(text);
      if (raw && typeof raw === "object") parsed = raw;
    } catch {
      parsed = null;
    }
    this.jsonCache.set(filePath, { key, value: parsed });
    if (this.jsonCache.size > 512) this.jsonCache.delete(this.jsonCache.keys().next().value);
    return { value: parsed, stat };
  }

  _readAnnotationCached(rootDir, convId) {
    const filePath = this.path.join(rootDir, "annotations", `${convId}.pbtxt`);
    const stat = safeStatSync(this.fs, filePath);
    if (!stat.exists || !stat.isFile || stat.size > SMALL_JSON_MAX_BYTES) {
      this.annotationCache.delete(filePath);
      return { title: "", workspacePaths: [] };
    }
    const key = `${stat.mtimeMs}:${stat.size}:${stat.ino}`;
    const hit = this.annotationCache.get(filePath);
    if (hit && hit.key === key) return hit.value;
    let value = { title: "", workspacePaths: [] };
    try {
      value = parsePbtxtAnnotation(this.fs.readFileSync(filePath, "utf8"));
    } catch {
      value = { title: "", workspacePaths: [] };
    }
    this.annotationCache.set(filePath, { key, value });
    if (this.annotationCache.size > 512) this.annotationCache.delete(this.annotationCache.keys().next().value);
    return value;
  }

  async _loadConversationSummariesForRoot(rootDir) {
    const dbPath = this.path.join(rootDir, "conversation_summaries.db");
    const stat = safeStatSync(this.fs, dbPath);
    if (!stat.exists || !stat.isFile) {
      this.sqliteCache.delete(dbPath);
      return new Map();
    }
    const key = `${stat.mtimeMs}:${stat.size}:${stat.ino}`;
    const hit = this.sqliteCache.get(dbPath);
    if (hit && hit.key === key) return hit.map;

    const query = "SELECT conversation_id, title, workspace_uris, status, last_modified_time FROM conversation_summaries;";
    const res = await this._execFileAsync("sqlite3", ["-json", dbPath, query], {
      timeout: SQLITE_TIMEOUT_MS,
      maxBuffer: 4 * 1024 * 1024,
    });
    const map = new Map();
    if (res.ok && res.stdout.trim()) {
      try {
        const rows = JSON.parse(res.stdout);
        if (Array.isArray(rows)) {
          for (const row of rows) {
            if (!row || typeof row.conversation_id !== "string" || !row.conversation_id) continue;
            map.set(row.conversation_id, {
              title: typeof row.title === "string" ? row.title.trim() : "",
              workspacePaths: parseWorkspaceUris(row.workspace_uris, this.path, this.platform),
              status: typeof row.status === "string" ? row.status : "",
              lastModifiedTime: parseTimestampMs(row.last_modified_time),
            });
          }
        }
      } catch {
        // Gracefully ignore unparseable sqlite3 output.
      }
    }
    this.sqliteCache.set(dbPath, { key, map });
    return map;
  }

  _parseBoardLines(text) {
    const out = [];
    for (const line of String(text || "").split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) out.push(parsed);
      } catch {
        // Ignore torn or corrupt NDJSON lines.
      }
    }
    return out;
  }

  _readBoardIncremental(filePath) {
    const stat = safeStatSync(this.fs, filePath);
    if (!stat.exists || !stat.isFile || stat.size < 0) {
      this.boardCache.delete(filePath);
      return { rawMessages: [], stat };
    }
    const hit = this.boardCache.get(filePath);
    if (hit && hit.size === stat.size && hit.mtimeMs === stat.mtimeMs && hit.ino === stat.ino) {
      return { rawMessages: hit.messages, stat };
    }

    const canLowLevel = typeof this.fs.openSync === "function"
      && typeof this.fs.readSync === "function"
      && typeof this.fs.closeSync === "function";

    if (canLowLevel && hit && hit.readOffset > 0 && hit.ino === stat.ino && stat.size >= hit.size) {
      let fd = -1;
      try {
        fd = this.fs.openSync(filePath, "r");
        let valid = true;
        if (hit.headAnchor.length > 0) {
          const head = readExactSync(this.fs, fd, hit.headAnchor.length, 0);
          if (!head || !head.equals(hit.headAnchor)) valid = false;
        }
        if (valid && hit.tailAnchor.length > 0) {
          const tail = readExactSync(this.fs, fd, hit.tailAnchor.length, hit.readOffset - hit.tailAnchor.length);
          if (!tail || !tail.equals(hit.tailAnchor)) valid = false;
        }
        if (valid) {
          const delta = readExactSync(this.fs, fd, stat.size - hit.readOffset, hit.readOffset);
          if (delta && (hit.remBuf.length === 0 || (delta.length >= hit.remBuf.length && delta.subarray(0, hit.remBuf.length).equals(hit.remBuf)))) {
            const lastNl = delta.lastIndexOf(0x0a);
            let readOffset = hit.readOffset;
            let headAnchor = hit.headAnchor;
            let tailAnchor = hit.tailAnchor;
            let addedComplete = [];
            if (lastNl >= 0) {
              const completeLen = lastNl + 1;
              const completeBuf = delta.subarray(0, completeLen);
              addedComplete = this._parseBoardLines(completeBuf.toString("utf8"));
              readOffset = hit.readOffset + completeLen;
              if (completeLen >= ANCHOR_CHECK_BYTES) {
                tailAnchor = Buffer.from(delta.subarray(completeLen - ANCHOR_CHECK_BYTES, completeLen));
              } else {
                const combinedTail = Buffer.concat([hit.tailAnchor, completeBuf]);
                tailAnchor = Buffer.from(combinedTail.subarray(Math.max(0, combinedTail.length - ANCHOR_CHECK_BYTES)));
              }
              if (headAnchor.length < ANCHOR_CHECK_BYTES) {
                const combinedHead = Buffer.concat([headAnchor, completeBuf]);
                headAnchor = Buffer.from(combinedHead.subarray(0, Math.min(ANCHOR_CHECK_BYTES, combinedHead.length)));
              }
            }
            const remBuf = Buffer.from(delta.subarray(lastNl + 1));
            const completeMessages = addedComplete.length
              ? hit.completeMessages.concat(addedComplete)
              : hit.completeMessages;
            const remMessages = remBuf.length ? this._parseBoardLines(remBuf.toString("utf8")) : [];
            const messages = remMessages.length ? completeMessages.concat(remMessages) : completeMessages;
            this.boardCache.set(filePath, {
              size: stat.size,
              mtimeMs: stat.mtimeMs,
              ino: stat.ino,
              readOffset,
              headAnchor,
              tailAnchor,
              remBuf,
              completeMessages,
              messages,
            });
            return { rawMessages: messages, stat };
          }
        }
      } catch {
        // Fall through to full read.
      } finally {
        if (fd >= 0) {
          try {
            this.fs.closeSync(fd);
          } catch {
            // Ignore close failure.
          }
        }
      }
    }

    try {
      const raw = this.fs.readFileSync(filePath);
      const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw || ""), "utf8");
      const lastNl = buf.lastIndexOf(0x0a);
      const readOffset = lastNl >= 0 ? lastNl + 1 : 0;
      const completeBuf = lastNl >= 0 ? buf.subarray(0, readOffset) : null;
      const remBuf = Buffer.from(buf.subarray(readOffset));
      const completeMessages = completeBuf ? this._parseBoardLines(completeBuf.toString("utf8")) : [];
      const remMessages = remBuf.length ? this._parseBoardLines(remBuf.toString("utf8")) : [];
      const messages = remMessages.length ? completeMessages.concat(remMessages) : completeMessages;
      this.boardCache.set(filePath, {
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        ino: stat.ino,
        readOffset,
        headAnchor: Buffer.from(buf.subarray(0, Math.min(ANCHOR_CHECK_BYTES, readOffset))),
        tailAnchor: Buffer.from(buf.subarray(Math.max(0, readOffset - ANCHOR_CHECK_BYTES), readOffset)),
        remBuf,
        completeMessages,
        messages,
      });
      if (this.boardCache.size > 128) this.boardCache.delete(this.boardCache.keys().next().value);
      return { rawMessages: messages, stat };
    } catch {
      this.boardCache.delete(filePath);
      return { rawMessages: [], stat };
    }
  }

  _summarizeMemberTranscript(rootDir, convId) {
    if (!convId || !CONVERSATION_ID_RE.test(convId)) return null;
    const filePath = this.path.join(rootDir, "brain", convId, ".system_generated", "logs", "transcript.jsonl");
    const stat = safeStatSync(this.fs, filePath);
    if (!stat.exists || !stat.isFile) {
      this.transcriptCache.delete(filePath);
      return null;
    }
    const messagesDir = this.path.join(rootDir, "brain", convId, ".system_generated", "messages");
    const undeliveredCount = safeReaddirSync(this.fs, this.path.join(messagesDir, "undelivered")).length;
    const key = `${stat.mtimeMs}:${stat.size}:${stat.ino}:${undeliveredCount}`;
    const hit = this.transcriptCache.get(filePath);
    if (hit && hit.key === key) return hit.summary;

    const tail = readTailBufferSync(this.fs, filePath, TRANSCRIPT_TAIL_BYTES);
    if (!tail) return null;
    const lines = splitTailLines(tail.buf, tail.truncated);
    const summary = summarizeTranscriptLines(lines, {
      mtimeMs: stat.mtimeMs,
      messagesDir,
      fsMod: this.fs,
      pathMod: this.path,
    });
    this.transcriptCache.set(filePath, { key, summary });
    if (this.transcriptCache.size > 512) this.transcriptCache.delete(this.transcriptCache.keys().next().value);
    return summary;
  }

  _discoverSwarmDirs() {
    const discovered = [];
    const seen = new Set();

    for (const rootDir of this.getRoots()) {
      const brainDir = this.path.join(rootDir, "brain");
      const entries = safeReaddirSync(this.fs, brainDir);
      for (const convId of entries) {
        if (!CONVERSATION_ID_RE.test(convId) || seen.has(convId)) continue;
        const swarmDir = this.path.join(brainDir, convId, ".system_generated", "swarm");
        const hasMembers = safeStatSync(this.fs, this.path.join(swarmDir, "members.json")).exists;
        const hasAnchor = safeStatSync(this.fs, this.path.join(swarmDir, "swarm.json")).exists;
        if (!hasMembers && !hasAnchor) continue;
        seen.add(convId);
        discovered.push({ rootDir, id: convId, swarmDir });
      }
    }
    return discovered;
  }

  async _getPsProcessTable({ forceRefresh = false } = {}) {
    if (this.platform === "win32") {
      return { childrenByParent: new Map(), parentByPid: new Map(), commByPid: new Map() };
    }
    const nowMs = this.now();
    if (!forceRefresh && this.psCache && (nowMs - this.psCache.at) < this.presenceCacheTtlMs) {
      return this.psCache.table;
    }
    const psRes = await this._execFileAsync("ps", ["-eo", "pid=,ppid=,comm="], { timeout: CMD_TIMEOUT_MS });
    const table = psRes.ok && psRes.stdout.trim()
      ? parsePsProcessTable(psRes.stdout)
      : { childrenByParent: new Map(), parentByPid: new Map(), commByPid: new Map() };
    this.psCache = { at: nowMs, table };
    return table;
  }

  async _getPresenceStateForRoot(rootDir, { forceRefresh = false } = {}) {
    const nowMs = this.now();
    const hit = this.presenceCache.get(rootDir);
    if (!forceRefresh && hit && (nowMs - hit.at) < this.presenceCacheTtlMs) {
      return hit.state;
    }

    const presenceDir = this.path.join(rootDir, "presence");
    const presenceStat = safeStatSync(this.fs, presenceDir);
    const presenceExists = presenceStat.exists && presenceStat.isDirectory;
    const existingLockIds = new Set();
    if (presenceExists) {
      for (const entry of safeReaddirSync(this.fs, presenceDir)) {
        const match = PRESENCE_LOCK_FILE_RE.exec(entry);
        if (match) existingLockIds.add(match[1]);
      }
    }

    let lsofAvailable = false;
    let liveIds = new Set();
    let pidsByConvId = new Map();

    if (this.platform !== "win32" && presenceExists) {
      const lsofRes = await this._execFileAsync("lsof", ["-Fpn", "+D", presenceDir], {
        timeout: CMD_TIMEOUT_MS,
        maxBuffer: 2 * 1024 * 1024,
      });
      const noOpenFiles = !lsofRes.ok
        && (lsofRes.error?.code === 1 || lsofRes.error?.status === 1)
        && !lsofRes.stderr.trim();
      if (lsofRes.ok || noOpenFiles) {
        lsofAvailable = true;
        const details = parseLsofPresenceLockDetails(lsofRes.stdout);
        liveIds = new Set(details.convIds);
        pidsByConvId = details.pidsByConvId;
      } else if (lsofRes.stdout && lsofRes.stdout.trim()) {
        const details = parseLsofPresenceLockDetails(lsofRes.stdout);
        if (details.convIds.length > 0) {
          lsofAvailable = true;
          liveIds = new Set(details.convIds);
          pidsByConvId = details.pidsByConvId;
        }
      }
    }

    const state = {
      presenceDir,
      presenceExists,
      existingLockIds,
      liveIds,
      pidsByConvId,
      lsofAvailable,
    };
    this.presenceCache.set(rootDir, { at: nowMs, state });
    return state;
  }

  async _resolveBoundTerminalMap(presenceByRoot, { forceRefresh = false } = {}) {
    const result = new Map();
    if (this.platform === "win32" || !this.terminalManager?.sessions || typeof this.terminalManager.sessions.entries !== "function") {
      return result;
    }

    const terminalIdByPid = new Map();
    for (const [terminalId, session] of this.terminalManager.sessions.entries()) {
      if (!session || session.closed) continue;
      const pid = Number(session.terminal?.pid ?? session.pid);
      if (Number.isInteger(pid) && pid > 0) {
        terminalIdByPid.set(pid, terminalId);
      }
    }
    if (!terminalIdByPid.size) return result;

    let hasAnyLockPid = false;
    for (const presence of presenceByRoot.values()) {
      if (presence.pidsByConvId && presence.pidsByConvId.size > 0) {
        hasAnyLockPid = true;
        break;
      }
    }
    if (!hasAnyLockPid) return result;

    const { parentByPid } = await this._getPsProcessTable({ forceRefresh });
    for (const presence of presenceByRoot.values()) {
      for (const [convId, pids] of presence.pidsByConvId.entries()) {
        if (result.has(convId)) continue;
        for (const startPid of pids) {
          let cur = startPid;
          const visited = new Set();
          let depth = 0;
          while (Number.isInteger(cur) && cur > 0 && depth < 32 && !visited.has(cur)) {
            visited.add(cur);
            if (terminalIdByPid.has(cur)) {
              result.set(convId, terminalIdByPid.get(cur));
              break;
            }
            cur = parentByPid.get(cur);
            depth += 1;
          }
          if (result.has(convId)) break;
        }
      }
    }
    return result;
  }

  _evictCachesForSwarm(rootDir, swarmDir) {
    this.presenceCache.delete(rootDir);
    this.psCache = null;
    const prefix = normalizePathForCompare(swarmDir, this.path, this.platform);
    const matchesPrefix = (key) => {
      const normKey = normalizePathForCompare(key, this.path, this.platform);
      return Boolean(prefix && normKey && (normKey === prefix || normKey.startsWith(`${prefix}${this.path.sep}`) || normKey.startsWith(`${prefix}/`)));
    };
    for (const key of [...this.jsonCache.keys()]) {
      if (matchesPrefix(key)) this.jsonCache.delete(key);
    }
    for (const key of [...this.boardCache.keys()]) {
      if (matchesPrefix(key)) this.boardCache.delete(key);
    }
    const brainPrefix = normalizePathForCompare(this.path.join(rootDir, "brain"), this.path, this.platform);
    for (const key of [...this.transcriptCache.keys()]) {
      const normKey = normalizePathForCompare(key, this.path, this.platform);
      if (brainPrefix && normKey.startsWith(brainPrefix)) this.transcriptCache.delete(key);
    }
  }

  _assertPathWithin(targetPath, baseDir, label, { allowMissing = false } = {}) {
    if (!isPathStrictlyInside(targetPath, baseDir, this.path, this.platform)) {
      throw new Error(`Unsafe ${label} path outside allowed root`);
    }
    if (typeof this.fs.lstatSync === "function") {
      try {
        const lstat = this.fs.lstatSync(targetPath);
        if (typeof lstat.isSymbolicLink === "function" && lstat.isSymbolicLink()) {
          throw new Error(`Refusing to operate on symlinked ${label}`);
        }
      } catch (err) {
        if (err && err.code !== "ENOENT") throw err;
      }
    }
    if (typeof this.fs.realpathSync === "function") {
      let realBase = "";
      try {
        realBase = this.fs.realpathSync(baseDir);
      } catch {
        throw new Error(`Allowed base directory missing for ${label}`);
      }
      if (allowMissing) {
        const parentDir = this.path.dirname(targetPath);
        let realParent = "";
        try {
          realParent = this.fs.realpathSync(parentDir);
        } catch {
          throw new Error(`Target parent missing for ${label}`);
        }
        const normBase = normalizePathForCompare(realBase, this.path, this.platform);
        const normParent = normalizePathForCompare(realParent, this.path, this.platform);
        if (normParent !== normBase && !isPathStrictlyInside(realParent, realBase, this.path, this.platform)) {
          throw new Error(`Unsafe ${label} parent outside allowed root`);
        }
      } else {
        let realTarget = "";
        try {
          realTarget = this.fs.realpathSync(targetPath);
        } catch {
          return;
        }
        if (!isPathStrictlyInside(realTarget, realBase, this.path, this.platform)) {
          throw new Error(`Unsafe ${label} realpath outside allowed root`);
        }
      }
    }
  }

  async _buildSwarmSnapshotRecord({ rootDir, id, swarmDir }, summariesMap, { presenceState = null, boundTerminalByConvId = null } = {}) {
    const nowMs = this.now();
    const anchorRead = this._readJsonCached(this.path.join(swarmDir, "swarm.json"));
    const membersRead = this._readJsonCached(this.path.join(swarmDir, "members.json"));
    const planRead = this._readJsonCached(this.path.join(swarmDir, "plan.json"), PLAN_MAX_BYTES);
    const channelsRead = this._readJsonCached(this.path.join(swarmDir, "channels.json"));
    const boardRead = this._readBoardIncremental(this.path.join(swarmDir, "board.jsonl"));

    const anchor = anchorRead.value || {};
    const roster = membersRead.value || {};
    const rosterMembers = roster.members && typeof roster.members === "object" && !Array.isArray(roster.members)
      ? roster.members
      : {};
    const rosterNames = Object.keys(rosterMembers).filter(
      (name) => rosterMembers[name] && typeof rosterMembers[name] === "object"
    );

    const planRaw = planRead.value && !Array.isArray(planRead.value) ? planRead.value : null;
    const plan = planRaw
      ? {
        goal: planRaw.goal && typeof planRaw.goal === "object"
          ? {
            title: typeof planRaw.goal.title === "string" ? planRaw.goal.title.trim() : "",
            line: typeof planRaw.goal.line === "string" ? planRaw.goal.line.trim() : "",
          }
          : { title: "", line: "" },
        tasks: planRaw.tasks && typeof planRaw.tasks === "object" && !Array.isArray(planRaw.tasks)
          ? { ...planRaw.tasks }
          : {},
        threads: Array.isArray(planRaw.threads)
          ? planRaw.threads
            .filter((t) => t && typeof t === "object")
            .map((t, index) => ({
              id: typeof t.id === "string" && t.id ? t.id : `t-${index + 1}`,
              title: typeof t.title === "string" ? t.title : "",
              goal: typeof t.goal === "string" ? t.goal : "",
              tasks: Array.isArray(t.tasks) ? t.tasks.map((item) => String(item)) : [],
            }))
          : [],
      }
      : null;

    const messages = [];
    const postStats = new Map();
    const allScreenshots = [];
    let headSeq = 0;

    for (let i = 0; i < boardRead.rawMessages.length; i += 1) {
      const raw = boardRead.rawMessages[i];
      const seq = Number.isFinite(Number(raw.seq)) && Number(raw.seq) > 0 ? Math.floor(Number(raw.seq)) : (i + 1);
      if (seq > headSeq) headSeq = seq;
      const agent = typeof raw.agent === "string" ? raw.agent : "";
      const text = typeof raw.text === "string" ? raw.text : "";
      const time = typeof raw.time === "string" ? raw.time : "";
      const ts = parseTimestampMs(time);
      const control = raw.control && typeof raw.control === "object" && !Array.isArray(raw.control)
        ? raw.control
        : null;
      const channel = typeof raw.channel === "string" && raw.channel.trim() ? raw.channel.trim() : "main";
      const kind = typeof raw.kind === "string" && raw.kind.trim()
        ? raw.kind.trim()
        : (control ? "control" : "post");
      const meta = control
        ? { mentions: [], mentionAll: false, channelMentions: [], refs: [], tags: [], screenshots: [] }
        : extractMessageMetadata(text, rosterNames);

      const entry = {
        seq,
        agent,
        text,
        time,
        ts,
        kind,
        channel,
        control,
        mentions: meta.mentions,
        mentionAll: meta.mentionAll,
        channelMentions: meta.channelMentions,
        refs: meta.refs,
        tags: meta.tags,
        screenshots: meta.screenshots,
      };
      messages.push(entry);

      if (!control && agent) {
        const prev = postStats.get(agent) || { postCount: 0, lastPostSeq: 0, lastPostTime: "" };
        postStats.set(agent, {
          postCount: prev.postCount + 1,
          lastPostSeq: seq,
          lastPostTime: time || prev.lastPostTime,
        });
      }
      for (const shot of meta.screenshots) {
        allScreenshots.push({ seq, agent, time, path: shot.path, caption: shot.caption });
      }
    }

    const channels = buildChannelsRegistry(messages, channelsRead.value);
    const edges = buildMentionEdges(messages, rosterMembers);
    const nonControlMessages = messages.filter((m) => !m.control);

    let lastCoordDoneSeq = null;
    for (const msg of nonControlMessages) {
      if (isCoordinatorAgent(msg.agent, rosterMembers) && msg.tags.includes("done")) {
        if (lastCoordDoneSeq === null || msg.seq > lastCoordDoneSeq) {
          lastCoordDoneSeq = msg.seq;
        }
      }
    }
    let hasDonePost = false;
    let doneSeq = null;
    if (lastCoordDoneSeq !== null) {
      const progressedAfterDone = nonControlMessages.some((msg) => {
        if (msg.seq <= lastCoordDoneSeq) return false;
        if (isCoordinatorAgent(msg.agent, rosterMembers)) {
          return msg.kind === "brief";
        }
        return Boolean(msg.agent) && !isRoleWorker(msg.agent, rosterMembers[msg.agent]);
      });
      if (!progressedAfterDone) {
        hasDonePost = true;
        doneSeq = lastCoordDoneSeq;
      }
    }

    let updatedAt = Math.max(
      anchorRead.stat.mtimeMs || 0,
      membersRead.stat.mtimeMs || 0,
      planRead.stat.mtimeMs || 0,
      boardRead.stat.mtimeMs || 0
    );

    const members = rosterNames.map((name) => {
      const m = rosterMembers[name];
      const conversationId = typeof m.conversation_id === "string" ? m.conversation_id : "";
      const transcript = this._summarizeMemberTranscript(rootDir, conversationId);
      if (transcript && transcript.mtimeMs > updatedAt) updatedAt = transcript.mtimeMs;

      const { state, alert } = deriveMemberStateAndAlert(m, transcript, nowMs);

      const lastReadSeq = Number.isFinite(Number(m.last_read_seq)) ? Math.max(0, Math.floor(Number(m.last_read_seq))) : 0;
      const memberChannels = Array.isArray(m.channels) ? m.channels.map(String) : [];
      const seesAllChannels = memberChannels.includes("*")
        || ["coordinator", "narrator", "monitor"].includes(roleOfMember(name, m));
      const unreadCount = nonControlMessages.reduce((acc, msg) => {
        if (msg.seq <= lastReadSeq || msg.agent === name) return acc;
        if (msg.channel === "main" || seesAllChannels || memberChannels.includes(msg.channel)) return acc + 1;
        if (msg.mentionAll || msg.mentions.some((t) => t.toLowerCase() === name.toLowerCase())) return acc + 1;
        return acc;
      }, 0);

      const pStat = postStats.get(name) || { postCount: 0, lastPostSeq: 0, lastPostTime: "" };
      return {
        name,
        conversationId,
        role: roleOfMember(name, m),
        model: typeof m.model === "string" ? m.model : (typeof m.applied_model === "string" ? m.applied_model : ""),
        desiredModel: typeof m.desired_model === "string" ? m.desired_model : "",
        appliedModel: typeof m.applied_model === "string" ? m.applied_model : "",
        workspaceMode: typeof m.workspace_mode === "string" ? m.workspace_mode : "inherit",
        workspace: typeof m.workspace === "string" ? m.workspace : "",
        wakeMode: typeof m.wake_mode === "string" ? m.wake_mode : "",
        state,
        killed: state === "killed",
        activity: state === "killed" ? "" : (transcript?.activity || ""),
        activityKind: state === "killed" ? "" : (transcript?.activityKind || ""),
        stepCount: transcript?.stepCount || 0,
        postCount: pStat.postCount,
        unreadCount: state === "killed" ? 0 : unreadCount,
        lastReadSeq,
        waitSince: Number.isFinite(Number(m.wait_since)) ? Number(m.wait_since) : 0,
        lastPostSeq: pStat.lastPostSeq,
        lastPostTime: pStat.lastPostTime,
        transcriptMtime: transcript?.mtimeMs || 0,
        alert,
        task: plan && typeof plan.tasks?.[name] === "string" ? plan.tasks[name] : "",
        channels: memberChannels,
      };
    });

    members.sort((a, b) =>
      (a.role === "coordinator" ? 0 : 1) - (b.role === "coordinator" ? 0 : 1)
      || a.name.localeCompare(b.name)
    );

    const swarmId = typeof anchor.swarm_id === "string" && anchor.swarm_id ? anchor.swarm_id : id;
    const swarmConvIds = [];
    const seenConvIds = new Set();
    const addConvId = (candidate) => {
      if (typeof candidate !== "string") return;
      const clean = candidate.trim();
      if (!CONVERSATION_ID_RE.test(clean) || seenConvIds.has(clean)) return;
      seenConvIds.add(clean);
      swarmConvIds.push(clean);
    };
    addConvId(id);
    addConvId(swarmId);
    for (const member of members) addConvId(member.conversationId);

    const liveIds = presenceState?.liveIds || new Set();
    const existingLockIds = presenceState?.existingLockIds || new Set();
    const lsofAvailable = Boolean(presenceState?.lsofAvailable);

    const hasLiveProcess = swarmConvIds.some((cid) => liveIds.has(cid));
    const staleLocks = lsofAvailable
      ? swarmConvIds.filter((cid) => existingLockIds.has(cid) && !liveIds.has(cid))
      : [];

    let boundTerminalId = null;
    if (boundTerminalByConvId && boundTerminalByConvId.size > 0) {
      for (const cid of swarmConvIds) {
        if (boundTerminalByConvId.has(cid)) {
          boundTerminalId = boundTerminalByConvId.get(cid);
          break;
        }
      }
    }

    const workingCount = members.filter((m) => m.state === "working").length;
    const waitingCount = members.filter((m) => m.state === "waiting").length;
    const stoppedCount = members.filter((m) => m.state === "stopped").length;
    const killedCount = members.filter((m) => m.state === "killed").length;

    const activeWorkerCount = members.filter(
      (m) => m.role !== "coordinator"
        && !isRoleWorker(m.name, rosterMembers[m.name])
        && (m.state === "working" || m.state === "waiting")
    ).length;

    const lingeringRoleWorkers = members
      .filter(
        (m) => isRoleWorker(m.name, rosterMembers[m.name])
          && m.state !== "killed"
          && activeWorkerCount === 0
          && (hasDonePost || !hasLiveProcess)
      )
      .map((m) => m.name);

    let lifecycle = "active";
    if (hasDonePost && activeWorkerCount === 0) {
      lifecycle = "finished";
    } else if (!hasLiveProcess) {
      if (lsofAvailable) {
        lifecycle = "stale";
      } else if ((workingCount === 0 && waitingCount === 0) || (activeWorkerCount === 0 && lingeringRoleWorkers.length > 0)) {
        lifecycle = "stale";
      }
    }

    if (lifecycle !== "active") {
      for (const member of members) {
        if (isRoleWorker(member.name, rosterMembers[member.name]) && member.alert?.kind === "stuck") {
          member.alert = null;
        }
      }
    }

    const alerts = [];
    for (const member of members) {
      if (member.alert) {
        alerts.push({
          member: member.name,
          conversationId: member.conversationId,
          kind: member.alert.kind,
          message: member.alert.message,
          since: member.alert.since,
        });
      }
    }

    const active = lifecycle === "active" && (workingCount > 0 || waitingCount > 0);
    const cleanable = !hasLiveProcess && (lifecycle !== "active" || lingeringRoleWorkers.length > 0 || staleLocks.length > 0);
    let cleanableReason = "";
    if (cleanable) {
      if (lifecycle === "finished" && lingeringRoleWorkers.length > 0) {
        cleanableReason = "finished_lingering_role";
      } else if (lifecycle === "finished") {
        cleanableReason = "finished";
      } else if (staleLocks.length > 0) {
        cleanableReason = "stale_lock";
      } else {
        cleanableReason = "stale";
      }
    }

    const annotation = this._readAnnotationCached(rootDir, id);
    const dbSummary = summariesMap?.get(id) || null;
    const title = (typeof roster.title === "string" && roster.title.trim())
      || (plan?.goal?.title || "")
      || annotation.title
      || dbSummary?.title
      || `Swarm ${id.slice(0, 8)}`;

    const workspacePaths = [];
    const seenWs = new Set();
    const addWs = (candidate) => {
      const norm = normalizePathForCompare(candidate, this.path, this.platform);
      if (!norm || seenWs.has(norm)) return;
      seenWs.add(norm);
      workspacePaths.push(candidate);
    };
    for (const p of dbSummary?.workspacePaths || []) addWs(p);
    for (const p of annotation.workspacePaths || []) addWs(p);
    for (const member of members) {
      if (member.workspace) addWs(member.workspace);
    }

    const sigInput = JSON.stringify({
      id,
      title,
      headSeq,
      msgLen: messages.length,
      boardMtime: boardRead.stat.mtimeMs,
      boardSize: boardRead.stat.size,
      membersMtime: membersRead.stat.mtimeMs,
      planMtime: planRead.stat.mtimeMs,
      lifecycle,
      hasLiveProcess,
      hasDonePost,
      doneSeq,
      lingeringRoleWorkers,
      staleLocks,
      cleanable,
      cleanableReason,
      boundTerminalId,
      members: members.map((m) => [m.name, m.state, m.activity, m.stepCount, m.postCount, m.unreadCount, m.model, m.alert?.kind || "", m.alert?.message || ""]),
    });
    const signature = crypto.createHash("sha1").update(sigInput).digest("hex");

    const summary = {
      id,
      swarmId,
      title,
      rootDir,
      createdAt: typeof anchor.created_at === "string" ? anchor.created_at : null,
      updatedAt,
      active,
      lifecycle,
      hasLiveProcess,
      hasDonePost,
      doneSeq,
      lingeringRoleWorkers,
      staleLocks,
      cleanable,
      cleanableReason,
      boundTerminalId,
      memberCount: members.length,
      workingCount,
      waitingCount,
      stoppedCount,
      killedCount,
      alertCount: alerts.length,
      messageCount: nonControlMessages.length,
      headSeq,
      workspacePaths,
      goalTitle: plan?.goal?.title || "",
    };

    const snapshot = {
      id,
      swarmId: summary.swarmId,
      title,
      rootDir,
      swarmDir,
      createdAt: summary.createdAt,
      updatedAt,
      active,
      lifecycle,
      hasLiveProcess,
      hasDonePost,
      doneSeq,
      lingeringRoleWorkers,
      staleLocks,
      cleanable,
      cleanableReason,
      boundTerminalId,
      workspacePaths,
      headSeq,
      plan,
      channels,
      members,
      messages,
      edges,
      alerts,
      screenshots: allScreenshots,
      signature,
    };

    return { summary, snapshot };
  }

  async _scanAll({ forcePresenceRefresh = false } = {}) {
    const entries = this._discoverSwarmDirs();
    if (!entries.length) return [];

    const roots = [...new Set(entries.map((entry) => entry.rootDir))];
    const dbByRoot = new Map();
    const presenceByRoot = new Map();
    await Promise.all(roots.map(async (rootDir) => {
      const [dbMap, presenceState] = await Promise.all([
        this._loadConversationSummariesForRoot(rootDir),
        this._getPresenceStateForRoot(rootDir, { forceRefresh: forcePresenceRefresh }),
      ]);
      dbByRoot.set(rootDir, dbMap);
      presenceByRoot.set(rootDir, presenceState);
    }));

    const boundTerminalByConvId = await this._resolveBoundTerminalMap(presenceByRoot, {
      forceRefresh: forcePresenceRefresh,
    });

    const records = await Promise.all(
      entries.map((entry) =>
        this._buildSwarmSnapshotRecord(entry, dbByRoot.get(entry.rootDir), {
          presenceState: presenceByRoot.get(entry.rootDir),
          boundTerminalByConvId,
        })
      )
    );
    records.sort((a, b) =>
      (Number(b.summary.active) - Number(a.summary.active))
      || (b.summary.updatedAt - a.summary.updatedAt)
      || a.summary.id.localeCompare(b.summary.id)
    );
    return records;
  }

  async coordinationRecords() {
    return (await this._scanAll()).filter(r => r.summary?.boundTerminalId && r.summary.hasLiveProcess);
  }

  async listSwarms() {
    const records = await this._scanAll();
    return records.map((r) => r.summary);
  }

  async getSnapshot(swarmId) {
    const target = typeof swarmId === "string" ? swarmId.trim() : "";
    if (!target) return null;
    const records = await this._scanAll();
    const match = records.find((r) => r.summary.id === target || r.summary.swarmId === target);
    return match ? match.snapshot : null;
  }

  async getTranscript({ conversationId = "", limit = 80 } = {}) {
    const id = typeof conversationId === "string" ? conversationId.trim() : "";
    if (!CONVERSATION_ID_RE.test(id)) {
      throw new Error(`Invalid conversation ID: ${id || "(empty)"}`);
    }
    const maxItems = Math.max(1, Math.min(200, Math.floor(Number(limit) || 80)));

    let foundPath = null;
    for (const rootDir of this.getRoots()) {
      const candidate = this.path.join(rootDir, "brain", id, ".system_generated", "logs", "transcript.jsonl");
      if (safeStatSync(this.fs, candidate).isFile) {
        foundPath = candidate;
        break;
      }
    }
    if (!foundPath) {
      return { conversationId: id, exists: false, entries: [], totalLines: 0 };
    }

    const tail = readTailBufferSync(this.fs, foundPath, TRANSCRIPT_VIEW_TAIL_BYTES);
    if (!tail) {
      return { conversationId: id, exists: false, entries: [], totalLines: 0 };
    }
    const lines = splitTailLines(tail.buf, tail.truncated);
    const parsedEntries = [];
    for (const line of lines) {
      let step;
      try {
        step = JSON.parse(line);
      } catch {
        continue;
      }
      if (!step || typeof step !== "object") continue;
      const toolCalls = Array.isArray(step.tool_calls)
        ? step.tool_calls.map((tc) => ({
          name: typeof tc?.name === "string" ? tc.name : "",
          summary: describeToolCall(tc),
        }))
        : [];
      parsedEntries.push({
        stepIndex: Number.isFinite(Number(step.step_index)) ? Number(step.step_index) : null,
        type: String(step.type || ""),
        status: String(step.status || ""),
        createdAt: typeof step.created_at === "string" ? step.created_at : null,
        thinking: typeof step.thinking === "string" ? step.thinking.slice(0, 2000) : "",
        content: typeof step.content === "string" ? step.content.slice(0, 2000) : "",
        error: typeof step.error === "string" ? step.error.slice(0, 1000) : "",
        toolCalls,
      });
    }

    const sliced = parsedEntries.slice(-maxItems);
    return {
      conversationId: id,
      exists: true,
      truncated: tail.truncated || parsedEntries.length > sliced.length,
      mtimeMs: tail.stat.mtimeMs,
      totalLines: parsedEntries.length,
      entries: sliced,
    };
  }

  _getTerminalSessionPid(terminalId) {
    if (!terminalId || !this.terminalManager) return null;
    if (typeof this.terminalManager.getSessionPid === "function") {
      const pid = Number(this.terminalManager.getSessionPid(terminalId));
      return Number.isInteger(pid) && pid > 0 ? pid : null;
    }
    const session = this.terminalManager.sessions && typeof this.terminalManager.sessions.get === "function"
      ? this.terminalManager.sessions.get(terminalId)
      : null;
    if (!session || session.closed) return null;
    const pid = Number(session.terminal?.pid ?? session.pid);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  }

  _getTerminalSessionCwd(terminalId) {
    if (!terminalId || !this.terminalManager) return "";
    const session = this.terminalManager.sessions && typeof this.terminalManager.sessions.get === "function"
      ? this.terminalManager.sessions.get(terminalId)
      : null;
    return session && !session.closed && typeof session.cwd === "string" ? session.cwd : "";
  }

  async _resolvePresenceConvIdsForPid(ptyPid) {
    if (!Number.isInteger(ptyPid) || ptyPid <= 0 || this.platform === "win32") return [];
    const psRes = await this._execFileAsync("ps", ["-eo", "pid=,ppid=,comm="], { timeout: CMD_TIMEOUT_MS });
    if (!psRes.ok || !psRes.stdout.trim()) return [];
    const { childrenByParent, commByPid } = parsePsProcessTable(psRes.stdout);
    const descendants = collectDescendantPids(ptyPid, childrenByParent, commByPid);
    const candidatePids = descendants.length ? descendants : [ptyPid];
    const pidArg = candidatePids.slice(0, 32).join(",");

    const lsofRes = await this._execFileAsync("lsof", ["-Fn", "-p", pidArg], { timeout: CMD_TIMEOUT_MS });
    if (!lsofRes.ok || !lsofRes.stdout.trim()) return [];
    return parseLsofPresenceLocks(lsofRes.stdout);
  }

  async resolveBinding({ terminalId = "", cwd = "", swarmId = "" } = {}, records = null) {
    const allRecords = Array.isArray(records) ? records : await this._scanAll();
    if (!allRecords.length) {
      return { boundSwarmId: null, bindingSource: "none", snapshot: null };
    }

    const explicit = typeof swarmId === "string" ? swarmId.trim() : "";
    if (explicit) {
      const manual = allRecords.find((r) => r.summary.id === explicit || r.summary.swarmId === explicit);
      if (manual) {
        return { boundSwarmId: manual.summary.id, bindingSource: "manual", snapshot: manual.snapshot };
      }
    }

    const ptyPid = this._getTerminalSessionPid(terminalId);
    if (ptyPid) {
      const lockConvIds = await this._resolvePresenceConvIdsForPid(ptyPid);
      for (const convId of lockConvIds) {
        const matched = allRecords.find(
          (r) => r.summary.id === convId
            || r.summary.swarmId === convId
            || r.snapshot.members.some((m) => m.conversationId === convId)
        );
        if (matched) {
          return {
            boundSwarmId: matched.summary.id,
            bindingSource: "pid",
            matchedConversationId: convId,
            snapshot: matched.snapshot,
          };
        }
      }
    }

    const effectiveCwd = (typeof cwd === "string" && cwd.trim()) || this._getTerminalSessionCwd(terminalId);
    const normCwd = normalizePathForCompare(effectiveCwd, this.path, this.platform);
    if (normCwd) {
      let best = null;
      let bestScore = -1;
      for (const rec of allRecords) {
        for (const ws of rec.summary.workspacePaths) {
          const normWs = normalizePathForCompare(ws, this.path, this.platform);
          if (!normWs) continue;
          let score = -1;
          if (normCwd === normWs) {
            score = 10000 + normWs.length;
          } else if (normCwd.startsWith(`${normWs}${this.path.sep}`) || normCwd.startsWith(`${normWs}/`)) {
            score = 5000 + normWs.length;
          } else if (normWs.startsWith(`${normCwd}${this.path.sep}`) || normWs.startsWith(`${normCwd}/`)) {
            score = 1000 + normCwd.length;
          }
          if (score > 0 && rec.summary.active) score += 200;
          if (score > bestScore) {
            bestScore = score;
            best = rec;
          }
        }
      }
      if (best) {
        return { boundSwarmId: best.summary.id, bindingSource: "cwd", snapshot: best.snapshot };
      }
    }

    const recent = allRecords[0];
    return {
      boundSwarmId: recent.summary.id,
      bindingSource: "recent",
      snapshot: recent.snapshot,
    };
  }

  async getEnvironment({ refresh = false } = {}) {
    const nowMs = this.now();
    if (!refresh && this.envCache && (nowMs - this.envCache.at) < ENV_CACHE_TTL_MS) {
      return this.envCache.value;
    }

    let agyPath = null;
    try {
      if (this.antigravityService && typeof this.antigravityService.resolveBinary === "function") {
        agyPath = this.antigravityService.resolveBinary();
      } else {
        agyPath = this.resolveAgyBinaryFn({ platform: this.platform, homeDir: this.homeDir });
      }
    } catch {
      agyPath = null;
    }

    const withTimeout = (promise, ms) => {
      let timer = null;
      return Promise.race([
        Promise.resolve(promise),
        new Promise((resolve) => {
          timer = setTimeout(() => resolve(null), ms);
          if (typeof timer.unref === "function") timer.unref();
        }),
      ]).finally(() => {
        if (timer) clearTimeout(timer);
      });
    };

    let status = null;
    let usage = null;
    if (this.antigravityService) {
      try {
        if (typeof this.antigravityService.status === "function") {
          status = await withTimeout(
            this.antigravityService.status({ refresh: !!refresh, allowStale: !refresh }),
            2500
          );
        }
      } catch {
        status = null;
      }

      try {
        if (refresh && typeof this.antigravityService.usage === "function") {
          usage = await withTimeout(
            this.antigravityService.usage({ refresh: false, allowStale: true }),
            2500
          );
        } else if (typeof this.antigravityService.peekUsage === "function") {
          usage = this.antigravityService.peekUsage();
        }
      } catch {
        usage = null;
      }
    }

    if (!agyPath && status?.binaryPath) agyPath = status.binaryPath;
    const rawModels = Array.isArray(status?.models) && status.models.length
      ? status.models
      : (this.antigravityService && typeof this.antigravityService.cachedModels === "function"
        ? this.antigravityService.cachedModels()
        : []);

    const models = rawModels.length
      ? rawModels
        .filter((item) => item && typeof item.id === "string" && item.id)
        .map((item) => ({
          id: item.id,
          name: typeof item.name === "string" && item.name ? item.name : item.id,
          reasoning: Boolean(item.reasoning),
        }))
      : (agyPath ? FALLBACK_MODELS.map((m) => ({ ...m })) : []);

    const result = {
      ok: true,
      agyAvailable: Boolean(agyPath),
      agyPath: agyPath || null,
      version: status?.version || null,
      connected: Boolean(status?.connected),
      models,
      defaultModel: models[0]?.id || null,
      effortLevels: [...EFFORT_LEVELS],
      permissionModes: [...PERMISSION_MODES],
      usage: usage || null,
    };

    this.envCache = { at: nowMs, value: result };
    return result;
  }

  buildLaunchCommand(options = {}) {
    return buildLaunchCommand({
      ...options,
      platform: options.platform || this.platform,
    });
  }

  buildResumeCommand(options = {}) {
    return buildResumeCommand({
      ...options,
      platform: options.platform || this.platform,
    });
  }

  async _buildWatchPayload(target, { forcePresenceRefresh = false } = {}) {
    const records = await this._scanAll({ forcePresenceRefresh });
    const list = records.map((r) => r.summary);
    const cleanableCount = list.filter((item) => item.cleanable).length;
    const binding = await this.resolveBinding(target, records);
    const payload = {
      list,
      cleanableCount,
      boundSwarmId: binding.boundSwarmId,
      bindingSource: binding.bindingSource,
      snapshot: binding.snapshot,
    };
    const sigBase = JSON.stringify({
      boundSwarmId: payload.boundSwarmId,
      bindingSource: payload.bindingSource,
      cleanableCount,
      snapshotSig: payload.snapshot?.signature || "",
      list: list.map((item) => [
        item.id,
        item.title,
        item.updatedAt,
        item.active,
        item.lifecycle,
        item.hasLiveProcess,
        item.hasDonePost,
        item.doneSeq,
        item.cleanable,
        item.cleanableReason,
        item.boundTerminalId,
        item.lingeringRoleWorkers,
        item.staleLocks,
        item.workingCount,
        item.waitingCount,
        item.stoppedCount,
        item.killedCount,
        item.alertCount,
        item.headSeq,
      ]),
    });
    const signature = crypto.createHash("sha1").update(sigBase).digest("hex");
    return { payload, signature };
  }

  _bindSenderDestroyed(sender) {
    if (!sender || typeof sender.id !== "number" || typeof sender.once !== "function") return;
    if (this.destroyBound.has(sender.id)) return;
    this.destroyBound.add(sender.id);
    sender.once("destroyed", () => {
      this.unwatch(sender);
      this.destroyBound.delete(sender.id);
    });
  }

  async _pollWatcher(watcherId, { forcePresenceRefresh = false } = {}) {
    const entry = this.watchers.get(watcherId);
    if (!entry || entry.stopped) return;
    if (entry.inFlight) {
      if (forcePresenceRefresh) entry.pendingPush = true;
      return;
    }
    const sender = entry.sender;
    if (!sender || (typeof sender.isDestroyed === "function" && sender.isDestroyed())) {
      this.unwatch(sender || watcherId);
      return;
    }

    entry.inFlight = true;
    const pollGen = entry.generation;
    try {
      const { payload, signature } = await this._buildWatchPayload(entry.target, { forcePresenceRefresh });
      if (entry.stopped || !this.watchers.has(watcherId) || entry.generation !== pollGen) return;
      if (signature !== entry.lastSignature) {
        entry.lastSignature = signature;
        if (typeof sender.isDestroyed !== "function" || !sender.isDestroyed()) {
          sender.send("terminalSwarm:update", payload);
        }
      }
    } catch {
      // Never crash background watch polling.
    } finally {
      entry.inFlight = false;
      if (entry.pendingPush && !entry.stopped && this.watchers.has(watcherId)) {
        entry.pendingPush = false;
        this._pollWatcher(watcherId, { forcePresenceRefresh: true });
      }
    }
  }

  async _pushUpdateToAllWatchers({ forcePresenceRefresh = false } = {}) {
    const ids = [...this.watchers.keys()];
    if (!ids.length) return;
    await Promise.all(ids.map((watcherId) => this._pollWatcher(watcherId, { forcePresenceRefresh })));
  }

  _enqueueCleanup(fn) {
    const prev = this._cleanupQueue || Promise.resolve();
    const run = prev.catch(() => {}).then(() => fn());
    this._cleanupQueue = run.catch(() => {});
    return run;
  }

  async _cleanupSingleSwarm(record, { mode = "archive", removeLocks = true } = {}) {
    const { rootDir, id, swarmId } = record.summary;
    const { swarmDir, members } = record.snapshot;
    const brainDir = this.path.join(rootDir, "brain");
    const presenceDir = this.path.join(rootDir, "presence");

    this._assertPathWithin(swarmDir, brainDir, "swarm directory");

    const swarmConvIds = [];
    const seen = new Set();
    const pushConvId = (candidate) => {
      if (typeof candidate !== "string") return;
      const clean = candidate.trim();
      if (!CONVERSATION_ID_RE.test(clean) || seen.has(clean)) return;
      seen.add(clean);
      swarmConvIds.push(clean);
    };
    pushConvId(id);
    pushConvId(swarmId);
    for (const m of members || []) pushConvId(m.conversationId);

    // Re-verify lsof immediately before modifying any lock or directory.
    const freshPresence = await this._getPresenceStateForRoot(rootDir, { forceRefresh: true });
    const hasLiveLock = swarmConvIds.some((cid) => freshPresence.liveIds.has(cid));
    const existingSwarmLocks = swarmConvIds.filter((cid) => freshPresence.existingLockIds.has(cid));
    const unverifiedPosixLock = this.platform !== "win32"
      && existingSwarmLocks.length > 0
      && !freshPresence.lsofAvailable;

    if (hasLiveLock || unverifiedPosixLock) {
      return {
        swarmId: id,
        skippedLive: true,
        cleanedLocks: [],
        reconciledMembers: [],
        archivedPath: null,
      };
    }

    const cleanedLocks = [];
    if (removeLocks !== false && freshPresence.presenceExists) {
      for (const cid of existingSwarmLocks) {
        const lockPath = this.path.join(presenceDir, `${cid}.lock`);
        this._assertPathWithin(lockPath, presenceDir, "presence lock");
        try {
          if (safeStatSync(this.fs, lockPath).isFile) {
            this.fs.unlinkSync(lockPath);
            cleanedLocks.push(cid);
          }
        } catch {
          // Ignore races where lock disappeared concurrently.
        }
      }
    }

    if (!safeStatSync(this.fs, swarmDir).exists) {
      this._evictCachesForSwarm(rootDir, swarmDir);
      return {
        swarmId: id,
        skippedLive: false,
        alreadyGone: true,
        cleanedLocks,
        reconciledMembers: [],
        archivedPath: null,
      };
    }

    const reconciledMembers = [];
    const membersPath = this.path.join(swarmDir, "members.json");
    if (safeStatSync(this.fs, membersPath).isFile) {
      this._assertPathWithin(membersPath, swarmDir, "members.json");
      try {
        const raw = JSON.parse(this.fs.readFileSync(membersPath, "utf8"));
        if (raw && typeof raw === "object" && raw.members && typeof raw.members === "object" && !Array.isArray(raw.members)) {
          for (const [name, memberObj] of Object.entries(raw.members)) {
            if (!memberObj || typeof memberObj !== "object") continue;
            const role = roleOfMember(name, memberObj);
            const phase = String(memberObj.phase || "").toUpperCase();
            const desired = String(memberObj.desired_state || "").toUpperCase();
            if (role === "coordinator") {
              if (phase !== "STOPPED" || desired !== "STOPPED" || String(memberObj.wake_mode || "").toLowerCase() !== "stopped") {
                memberObj.phase = "STOPPED";
                memberObj.desired_state = "STOPPED";
                memberObj.wake_mode = "stopped";
                reconciledMembers.push(name);
              }
            } else if (!(memberObj.killed === true || phase === "KILLED" || desired === "KILLED")) {
              memberObj.killed = true;
              memberObj.phase = "KILLED";
              memberObj.desired_state = "KILLED";
              memberObj.wake_mode = "stopped";
              reconciledMembers.push(name);
            }
          }
          if (reconciledMembers.length > 0 && mode === "archive") {
            this.fs.writeFileSync(membersPath, `${JSON.stringify(raw, null, 2)}\n`, "utf8");
          }
        }
      } catch {
        // Proceed with archive/delete even if members.json is corrupt or vanished.
      }
    }

    let archivedPath = null;
    let alreadyGone = false;
    if (mode === "archive") {
      if (!safeStatSync(this.fs, swarmDir).exists) {
        alreadyGone = true;
      } else {
        const sysGenDir = this.path.dirname(swarmDir);
        let candidate = this.path.join(sysGenDir, "swarm.archived");
        if (safeStatSync(this.fs, candidate).exists) {
          const stamp = formatArchiveStamp(this.now());
          candidate = this.path.join(sysGenDir, `swarm.archived.${stamp}`);
          let counter = 1;
          while (safeStatSync(this.fs, candidate).exists) {
            candidate = this.path.join(sysGenDir, `swarm.archived.${stamp}-${counter}`);
            counter += 1;
          }
        }
        this._assertPathWithin(candidate, brainDir, "archive destination", { allowMissing: true });
        try {
          this.fs.renameSync(swarmDir, candidate);
          archivedPath = candidate;
        } catch (err) {
          if (err && err.code === "ENOENT") {
            alreadyGone = true;
          } else {
            throw err;
          }
        }
      }
    } else if (mode === "delete") {
      try {
        this.fs.rmSync(swarmDir, { recursive: true, force: true });
      } catch (err) {
        if (err && err.code === "ENOENT") {
          alreadyGone = true;
        } else {
          throw err;
        }
      }
    }

    this._evictCachesForSwarm(rootDir, swarmDir);
    return {
      swarmId: id,
      skippedLive: false,
      ...(alreadyGone ? { alreadyGone: true } : {}),
      cleanedLocks,
      reconciledMembers,
      archivedPath,
    };
  }

  async cleanupSwarm({ swarmId = "", mode = "archive", removeLocks = true } = {}) {
    const cleanId = typeof swarmId === "string" ? swarmId.trim() : "";
    if (!CONVERSATION_ID_RE.test(cleanId)) {
      throw new Error(`Invalid swarm ID: ${swarmId || "(empty)"}`);
    }
    const cleanMode = typeof mode === "string" && mode.trim() ? mode.trim().toLowerCase() : "archive";
    if (!VALID_CLEANUP_MODES.has(cleanMode)) {
      throw new Error(`Unsupported cleanup mode: ${mode}`);
    }

    return this._enqueueCleanup(async () => {
      const records = await this._scanAll({ forcePresenceRefresh: true });
      const match = records.find((r) => r.summary.id === cleanId || r.summary.swarmId === cleanId);
      if (!match) {
        throw new Error(`Swarm not found: ${cleanId}`);
      }

      const res = await this._cleanupSingleSwarm(match, {
        mode: cleanMode,
        removeLocks: removeLocks !== false,
      });

      if (res.skippedLive) {
        return {
          ok: true,
          ...res,
          cleanableCount: records.filter((r) => r.summary.cleanable).length,
        };
      }

      const refreshed = await this._scanAll({ forcePresenceRefresh: true });
      const cleanableCount = refreshed.filter((r) => r.summary.cleanable).length;
      await this._pushUpdateToAllWatchers({ forcePresenceRefresh: false });

      return {
        ok: true,
        ...res,
        cleanableCount,
      };
    });
  }

  async cleanupStale({ dryRun = false, mode = "archive", excludeSwarmIds = [] } = {}) {
    const cleanMode = typeof mode === "string" && mode.trim() ? mode.trim().toLowerCase() : "archive";
    if (!VALID_CLEANUP_MODES.has(cleanMode)) {
      throw new Error(`Unsupported cleanup mode: ${mode}`);
    }
    if (excludeSwarmIds != null && !Array.isArray(excludeSwarmIds)) {
      throw new Error("excludeSwarmIds must be an array");
    }
    const excludeSet = new Set();
    for (const rawId of excludeSwarmIds || []) {
      const cleanId = typeof rawId === "string" ? rawId.trim() : "";
      if (!CONVERSATION_ID_RE.test(cleanId)) {
        throw new Error(`Invalid excluded swarm ID: ${rawId || "(empty)"}`);
      }
      excludeSet.add(cleanId);
    }

    const isDryRun = Boolean(dryRun);
    return this._enqueueCleanup(async () => {
      const records = await this._scanAll({ forcePresenceRefresh: true });
      const cleaned = [];
      const skipped = [];

      for (const rec of records) {
        const { id, swarmId, title, cleanable, cleanableReason, hasLiveProcess, staleLocks } = rec.summary;
        if (excludeSet.has(id) || excludeSet.has(swarmId)) {
          skipped.push({ id, reason: "excluded" });
          continue;
        }
        if (hasLiveProcess) {
          skipped.push({ id, reason: "live_process" });
          continue;
        }
        if (!cleanable) {
          continue;
        }

        if (isDryRun) {
          cleaned.push({
            id,
            title,
            reason: cleanableReason || "stale",
            cleanedLocks: [...staleLocks],
          });
          continue;
        }

        const res = await this._cleanupSingleSwarm(rec, { mode: cleanMode, removeLocks: true });
        if (res.skippedLive) {
          skipped.push({ id, reason: "live_process" });
        } else if (res.alreadyGone && res.cleanedLocks.length === 0) {
          skipped.push({ id, reason: "already_cleaned" });
        } else {
          cleaned.push({
            id,
            title,
            reason: cleanableReason || "stale",
            cleanedLocks: res.cleanedLocks,
          });
        }
      }

      let cleanableCount;
      if (isDryRun) {
        cleanableCount = records.filter((r) => r.summary.cleanable).length;
      } else {
        const refreshed = await this._scanAll({ forcePresenceRefresh: true });
        cleanableCount = refreshed.filter((r) => r.summary.cleanable).length;
        if (cleaned.length > 0 || skipped.some((s) => s.reason === "already_cleaned")) {
          await this._pushUpdateToAllWatchers({ forcePresenceRefresh: false });
        }
      }

      return {
        ok: true,
        dryRun: isDryRun,
        cleaned,
        skipped,
        cleanableCount,
      };
    });
  }

  async _dispatchPromptToTerminal(terminalId, prompt, sender = null) {
    const cleanTerminalId = typeof terminalId === "string" ? terminalId.trim() : "";
    if (!cleanTerminalId || !this.terminalManager) {
      return { dispatched: false, terminalId: null };
    }
    const cleanPrompt = sanitizePromptLine(prompt);
    if (!cleanPrompt) {
      return { dispatched: false, terminalId: null };
    }

    const hasSessionsMap = this.terminalManager.sessions && typeof this.terminalManager.sessions.get === "function";
    if (hasSessionsMap) {
      const session = this.terminalManager.sessions.get(cleanTerminalId);
      if (!session || session.closed) {
        return { dispatched: false, terminalId: null };
      }
      if (sender && typeof sender.id === "number" && session.ownerId != null && session.ownerId !== sender.id) {
        return { dispatched: false, terminalId: null };
      }
      const canWriteViaManager = Boolean(sender && typeof this.terminalManager.write === "function");
      const canWriteDirect = Boolean(session.terminal && typeof session.terminal.write === "function");
      if (!canWriteViaManager && !canWriteDirect) {
        return { dispatched: false, terminalId: null };
      }
      const writeChunk = (chunk) => {
        if (canWriteViaManager) {
          this.terminalManager.write(sender, cleanTerminalId, chunk);
        } else {
          session.terminal.write(chunk);
        }
      };
      try {
        writeChunk(cleanPrompt);
        if (this.ptySubmitDelayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, this.ptySubmitDelayMs));
        }
        if (!session.closed) {
          writeChunk("\r");
        }
        return { dispatched: true, terminalId: cleanTerminalId };
      } catch {
        return { dispatched: false, terminalId: null };
      }
    }

    if (typeof this.terminalManager.write === "function") {
      try {
        this.terminalManager.write(sender, cleanTerminalId, cleanPrompt);
        if (this.ptySubmitDelayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, this.ptySubmitDelayMs));
        }
        this.terminalManager.write(sender, cleanTerminalId, "\r");
        return { dispatched: true, terminalId: cleanTerminalId };
      } catch {
        return { dispatched: false, terminalId: null };
      }
    }

    return { dispatched: false, terminalId: null };
  }

  async _resolveTargetTerminalIdForSwarm(swarmId, explicitTerminalId = "") {
    const explicit = typeof explicitTerminalId === "string" ? explicitTerminalId.trim() : "";
    if (explicit) return explicit;
    const records = await this._scanAll();
    const match = records.find((r) => r.summary.id === swarmId || r.summary.swarmId === swarmId);
    return match?.summary?.boundTerminalId || "";
  }

  async memberAction({ swarmId = "", memberName = "", action = "", model = "", text = "", terminalId = "" } = {}, sender = null) {
    const cleanSwarmId = typeof swarmId === "string" ? swarmId.trim() : "";
    if (!CONVERSATION_ID_RE.test(cleanSwarmId)) {
      throw new Error(`Invalid swarm ID: ${swarmId || "(empty)"}`);
    }
    const cleanAction = typeof action === "string" ? action.trim().toLowerCase() : "";
    const cleanMember = normalizeMemberName(memberName);
    const prompt = buildMemberActionPrompt({
      action: cleanAction,
      memberName: cleanMember,
      model,
      text,
    });

    const targetTerminalId = await this._resolveTargetTerminalIdForSwarm(cleanSwarmId, terminalId);
    const dispatchRes = await this._dispatchPromptToTerminal(targetTerminalId, prompt, sender);

    return {
      ok: true,
      swarmId: cleanSwarmId,
      memberName: cleanMember,
      action: cleanAction,
      prompt,
      dispatched: dispatchRes.dispatched,
      terminalId: dispatchRes.terminalId,
    };
  }

  async stopSwarm({ swarmId = "", mode = "graceful", terminalId = "" } = {}, sender = null) {
    const cleanSwarmId = typeof swarmId === "string" ? swarmId.trim() : "";
    if (!CONVERSATION_ID_RE.test(cleanSwarmId)) {
      throw new Error(`Invalid swarm ID: ${swarmId || "(empty)"}`);
    }
    const cleanMode = typeof mode === "string" && mode.trim() ? mode.trim().toLowerCase() : "graceful";
    if (!VALID_STOP_MODES.has(cleanMode)) {
      throw new Error(`Unsupported stop mode: ${mode}`);
    }

    if (cleanMode === "cleanup") {
      const cleanup = await this.cleanupSwarm({ swarmId: cleanSwarmId, mode: "archive", removeLocks: true });
      return {
        ok: true,
        swarmId: cleanup.swarmId,
        mode: "cleanup",
        cleanup,
      };
    }

    const prompt = buildStopSwarmPrompt();
    const targetTerminalId = await this._resolveTargetTerminalIdForSwarm(cleanSwarmId, terminalId);
    const dispatchRes = await this._dispatchPromptToTerminal(targetTerminalId, prompt, sender);

    return {
      ok: true,
      swarmId: cleanSwarmId,
      mode: "graceful",
      prompt,
      dispatched: dispatchRes.dispatched,
      terminalId: dispatchRes.terminalId,
    };
  }

  async watch(sender, target = {}) {
    if (!sender || typeof sender.id !== "number") {
      throw new TypeError("Invalid IPC sender for terminalSwarm:watch");
    }
    const watcherId = sender.id;
    const cleanTarget = {
      terminalId: typeof target?.terminalId === "string" ? target.terminalId : "",
      cwd: typeof target?.cwd === "string" ? target.cwd : "",
      swarmId: typeof target?.swarmId === "string" ? target.swarmId : "",
    };

    let entry = this.watchers.get(watcherId);
    if (entry) {
      entry.target = cleanTarget;
      entry.sender = sender;
      entry.stopped = false;
      entry.generation += 1;
    } else {
      entry = {
        sender,
        target: cleanTarget,
        lastSignature: "",
        generation: 1,
        inFlight: false,
        stopped: false,
        timer: null,
      };
      this.watchers.set(watcherId, entry);
      this._bindSenderDestroyed(sender);
      entry.timer = setInterval(() => {
        this._pollWatcher(watcherId);
      }, this.pollIntervalMs);
      if (typeof entry.timer.unref === "function") entry.timer.unref();
    }

    const watchGen = entry.generation;
    const { payload, signature } = await this._buildWatchPayload(cleanTarget);
    if (!entry.stopped && this.watchers.get(watcherId) === entry && entry.generation === watchGen) {
      entry.lastSignature = signature;
    }
    return payload;
  }

  unwatch(senderOrId) {
    const watcherId = typeof senderOrId === "number" ? senderOrId : senderOrId?.id;
    if (typeof watcherId !== "number") return { unwatched: false };
    const entry = this.watchers.get(watcherId);
    if (!entry) return { unwatched: false };
    entry.stopped = true;
    if (entry.timer) {
      clearInterval(entry.timer);
      entry.timer = null;
    }
    this.watchers.delete(watcherId);
    return { unwatched: true };
  }

  shutdown() {
    for (const watcherId of [...this.watchers.keys()]) {
      this.unwatch(watcherId);
    }
    this.destroyBound.clear();
  }

  registerIpc(ipcMain) {
    registerResultHandler(ipcMain, "terminalSwarm:getEnvironment", (_event, options) =>
      this.getEnvironment(options && typeof options === "object" ? options : {})
    );
    registerResultHandler(ipcMain, "terminalSwarm:list", async () => {
      const swarms = await this.listSwarms();
      return {
        swarms,
        cleanableCount: swarms.filter((s) => s.cleanable).length,
      };
    });
    registerResultHandler(ipcMain, "terminalSwarm:getSnapshot", async (_event, payload) => {
      const id = typeof payload === "string" ? payload : payload?.swarmId;
      return { snapshot: await this.getSnapshot(id) };
    });
    registerResultHandler(ipcMain, "terminalSwarm:getTranscript", (_event, payload) =>
      this.getTranscript(payload && typeof payload === "object" ? payload : {})
    );
    registerResultHandler(ipcMain, "terminalSwarm:watch", (event, payload) =>
      this.watch(event.sender, payload && typeof payload === "object" ? payload : {})
    );
    registerResultHandler(ipcMain, "terminalSwarm:unwatch", (event) =>
      this.unwatch(event.sender)
    );
    registerResultHandler(ipcMain, "terminalSwarm:buildLaunchCommand", (_event, payload) =>
      this.buildLaunchCommand(payload && typeof payload === "object" ? payload : {})
    );
    registerResultHandler(ipcMain, "terminalSwarm:buildResumeCommand", (_event, payload) =>
      this.buildResumeCommand(payload && typeof payload === "object" ? payload : {})
    );
    registerResultHandler(ipcMain, "terminalSwarm:cleanupSwarm", (_event, payload) =>
      this.cleanupSwarm(payload && typeof payload === "object" ? payload : {})
    );
    registerResultHandler(ipcMain, "terminalSwarm:cleanupStale", (_event, payload) =>
      this.cleanupStale(payload && typeof payload === "object" ? payload : {})
    );
    registerResultHandler(ipcMain, "terminalSwarm:memberAction", (event, payload) =>
      this.memberAction(payload && typeof payload === "object" ? payload : {}, event?.sender || null)
    );
    registerResultHandler(ipcMain, "terminalSwarm:stopSwarm", (event, payload) =>
      this.stopSwarm(payload && typeof payload === "object" ? payload : {}, event?.sender || null)
    );
  }
}

module.exports = {
  TerminalSwarmService,
  EFFORT_LEVELS,
  PERMISSION_MODES,
  QUOTA_ALERT_RE,
  CONVERSATION_ID_RE,
  MEMBER_NAME_RE,
  SAFE_MODEL_RE,
  extractMessageMetadata,
  buildMentionEdges,
  summarizeTranscriptLines,
  deriveMemberStateAndAlert,
  parsePbtxtAnnotation,
  parseWorkspaceUris,
  parsePsProcessTable,
  collectDescendantPids,
  parseLsofPresenceLocks,
  parseLsofPresenceLockDetails,
  isPathStrictlyInside,
  quoteShellArg,
  buildSwarmSlashCommand,
  buildLaunchCommand,
  buildResumeCommand,
  buildMemberActionPrompt,
  buildStopSwarmPrompt,
};
