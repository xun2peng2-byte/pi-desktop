"use strict";

const { redactText } = require("./browser-diagnostics");
const { projectImage } = require("./remote-images");
const { SHELL_TOOLS, activityToolName, isLocalLookup } = require("../renderer/tool-visibility");

const { randomUUID } = require("node:crypto");
const MAX_SESSIONS = 12;
const MAX_ROWS = 128;
const MAX_LOG = 4096;
const COMMANDS = new Set([...SHELL_TOOLS, "test_run", "test_status", "test_cancel"]);
const BROWSER_LOGS = new Set(["console", "network", "diagnostics", "screenshot", "trace_stop"]);

function clean(value, limit) {
  if (typeof value !== "string" || !value) return "";
  // Keep bounded, plain text only. Avoid partial secrets at truncation boundaries.
  if (value.length > 64000) value = value.slice(-64000).replace(/^[^\n]*(\n|$)/, "");
  const safe = redactText(value
    .replace(/\u001b\[[0-9;?]*[a-zA-Z]/g, "")
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "")
    .replace(/-----BEGIN [^-\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-\n]*PRIVATE KEY-----|$)/g, "[已隐藏]")
    .replace(/(?:#pair=|[?&](?:token|key|code)=)[^\s"'&]+/gi, "[已隐藏]")
    .replace(/(?:authorization|set-cookie|cookie)\s*["']?\s*[:=]\s*[^\n]*/gi, "[已隐藏]")
    .replace(/(?:(?:password|passwd|token|secret|api[-_]?key|credential|signature|private[-_]?key)|--?(?:password|key))["']?[ \t]*(?:[:=][ \t]*|[ \t]+)[^\n]*/gi, "[已隐藏]")
    .replace(/\b(?:sk-[a-zA-Z0-9_-]{12,}|gh[pousr]_\w{12,}|eyJ[\w-]+\.[\w-]+\.[\w-]+)\b/g, "[已隐藏]"));
  return safe.length > limit ? "…\n" + safe.slice(-limit) : safe.trim();
}

function logText(result) {
  if (typeof result === "string") return clean(result, MAX_LOG);
  if (typeof result?.content === "string") return clean(result.content, MAX_LOG);
  if (!Array.isArray(result?.content)) return "";
  return clean(result.content.slice(-8).filter(item => item?.type === "text" && typeof item.text === "string")
    .map(item => item.text).join("\n"), MAX_LOG);
}

function commandLabel(name, args) {
  const item = { name, args };
  const tool = activityToolName(item);
  if (isLocalLookup(item)) return "";
  if (tool === "browser" || tool === "window_debug") {
    const target = tool === "browser" ? "浏览器" : "窗口";
    if (args?.action === "screenshot") return target + "截图";
    if (args?.action === "close") return "";
    return target + "操作";
  }
  if (!COMMANDS.has(tool)) return "";
  if (tool.startsWith("test_")) return "运行测试与检查";
  const cmd = String(args?.command || args?.cmd || args?.CommandLine || "").trim();
  if (/^(?:npm|pnpm|yarn|node|npx|bun|pytest|cargo|gradlew|\.?[\\/]*gradlew\.bat)\b.*\b(?:test\w*|pytest|lint\w*|check)\b/i.test(cmd)) return "运行测试与检查";
  if (/^(?:npm|pnpm|yarn|cargo|gradlew|\.?[\\/]*gradlew\.bat)\b.*\b(?:build\w*|assemble\w*|pack|release)\b/i.test(cmd)) return "编译与打包";
  if (/^git\s/i.test(cmd)) return "Git 操作";
  return tool === "powershell" || tool === "pwsh" ? "PowerShell" : "终端命令";
}

// Only opaque references travel with the transcript. The phone asks for
// sanitized details for the specific group the user expands.
class CommandDetails {
  constructor(now = Date.now) {
    this.now = now;
    this.sessions = new Map();
  }

  clear() { this.sessions.clear(); }

  remember(file, id, row) {
    const rows = this.sessions.get(file) || new Map();
    this.sessions.delete(file);
    this.sessions.set(file, rows);
    if (this.sessions.size > MAX_SESSIONS) this.sessions.delete(this.sessions.keys().next().value);
    rows.set(id, row);
    if (rows.size > MAX_ROWS) {
      let victim;
      for (const entry of rows) {
        if (!entry[1].running && (!victim || (entry[1].time || 0) < (victim[1].time || 0))) victim = entry;
      }
      rows.delete(victim ? victim[0] : rows.keys().next().value);
    }
  }

  backfillArgs(row, toolName, args) {
    if (!row || !args || typeof args !== "object") return false;
    const tool = activityToolName({ name: toolName || row.toolName });
    const shell = COMMANDS.has(tool);
    const nextLabel = commandLabel(toolName || row.toolName, args);
    const nextCommand = clean(shell ? args.command || args.cmd || args.CommandLine : args.action, 1024);
    let changed = false;
    if (nextCommand && nextCommand !== row.command) {
      row.command = nextCommand;
      changed = true;
    }
    if (nextLabel && nextLabel !== row.label) {
      row.label = nextLabel;
      changed = true;
    }
    if (!shell && args.action) {
      row.outputAllowed = tool === "browser" ? BROWSER_LOGS.has(args.action) && !args.includeBody : args.action !== "inspect";
      row.canPreview = args.action === "screenshot";
    }
    return changed;
  }

  start(file, id, name, args, time, completed) {
    const label = commandLabel(name, args);
    if (!label || !id || !file) return null;
    const tool = activityToolName({ name });
    const shell = COMMANDS.has(tool);
    const action = args?.action;
    const row = {
      ref: randomUUID(), label, toolName: name, time, running: !completed, revision: 0, failed: false,
      command: clean(shell ? args?.command || args?.cmd || args?.CommandLine : action, 1024),
      outputAllowed: shell || (tool === "browser" ? BROWSER_LOGS.has(action) && !args?.includeBody : action !== "inspect"),
      canPreview: !shell && action === "screenshot",
    };
    this.remember(file, id, row);
    return row;
  }

  finish(row, result, failed, cwd, time) {
    row.running = false;
    row.failed = !!failed;
    if (row.outputAllowed || (row.failed && row.canPreview)) row.output = logText(result) || row.output;
    if (row.canPreview && !row.failed) row.image = projectImage(cwd, result?.details?.artifactPath);
    if (typeof time === "number" && typeof row.time === "number" && time >= row.time) row.elapsed = time - row.time;
    row.revision++;
  }

  summary(row) {
    const { label, ref, failed, running, revision, stopped } = row;
    return { label, ref, failed, running, revision, stopped };
  }

  // Restore associations from history after a reconnect, without duplicating
  // completed records or exposing raw arguments in a phone's offline cache.
  history(file, cwd) {
    return (part, outcome, timestamp) => {
      let row = this.sessions.get(file)?.get(part.id);
      if (!row && outcome) {
        row = this.start(file, part.id, part.name, part.arguments || part.input, timestamp, true);
        if (row) this.finish(row, outcome, outcome.isError, cwd, outcome.timestamp);
      } else if (row?.running && outcome) this.finish(row, outcome, outcome.isError, cwd, outcome.timestamp);
      if (!row) return null;
      return this.summary(row);
    };
  }

  record(file, event, cwd) {
    const { type, toolCallId: id } = event;
    if (!file) return null;
    if (type === "agent_settled" || type === "__rpc_exit__" || type === "agent_end") {
      for (const row of this.sessions.get(file)?.values() || []) {
        if (!row.running) continue;
        row.stopped = true;
        this.finish(row, null, false, cwd, this.now());
      }
      return null;
    }
    if (!id) return null;
    let row = this.sessions.get(file)?.get(id);
    if (type === "tool_execution_start") {
      if (!row) row = this.start(file, id, event.toolName, event.args, this.now());
      return row && this.summary(row);
    }
    if (!row && type === "tool_execution_update" && event.args) {
      row = this.start(file, id, event.toolName, event.args, this.now());
      if (row) {
        const output = row.outputAllowed ? logText(event.partialResult) : "";
        if (output) row.output = output;
        return this.summary(row);
      }
    }
    if (!row?.running) return null;
    if (type === "tool_execution_end") {
      if (event.args) this.backfillArgs(row, event.toolName, event.args);
      this.finish(row, event.result, event.isError, cwd, this.now());
      return this.summary(row);
    }
    if (type !== "tool_execution_update") return null;
    const argsChanged = event.args ? this.backfillArgs(row, event.toolName, event.args) : false;
    let outputChanged = false;
    if (row.outputAllowed) {
      const now = this.now();
      if (argsChanged || row.lastUpdate == null || now - row.lastUpdate >= 500) {
        const output = logText(event.partialResult);
        if (output && output !== row.output) {
          row.output = output;
          row.lastUpdate = now;
          outputChanged = true;
        }
      }
    }
    if (!argsChanged && !outputChanged) return null;
    row.revision++;
    return this.summary(row);
  }

  read(file, refs) {
    if (!Array.isArray(refs) || !refs.length || refs.length > MAX_ROWS || refs.some(ref => typeof ref !== "string" || ref.length > 64)) {
      throw new TypeError("执行记录请求无效");
    }
    const wanted = new Set(refs);
    const entries = [];
    for (const row of this.sessions.get(file)?.values() || []) {
      if (!wanted.has(row.ref)) continue;
      const { ref, revision, command, output, elapsed, image } = row;
      entries.push({ ref, revision, command, output, elapsed, image });
    }
    return { entries };
  }
}

module.exports = { CommandDetails, commandLabel };
