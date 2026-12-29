"use strict";

const { randomUUID } = require("node:crypto");
const fs = require("node:fs/promises");
const path = require("node:path");
const { scanLines } = require("./session-history");
const { buildAcpSessionFilePath } = require("./antigravity-acp-client");
const { CODEX } = require("./chat-kernels");

// A Pi-compatible local transcript for the sidebar, search, export and pagination.
// Only the thread ID is sent back on resume. Codex owns its actual context.
class CodexSession {
  constructor(root, cwd) {
    this.id = randomUUID();
    this.cwd = cwd;
    this.file = buildAcpSessionFilePath(root, cwd, this.id);
    this.threadId = null;
    this.accountKey = null;
    this.name = null;
    this.messageCount = this.userMessages = this.assistantMessages = 0;
    this.tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
    this.contextUsage = null;
    this.lastEntry = null;
    this.written = false;
    this.writes = Promise.resolve();
    this.writeError = null;
  }

  static async load(root, cwd, file) {
    const relative = path.relative(root, file);
    if (!relative || relative.startsWith("..") || path.isAbsolute(relative) || !file.endsWith(".jsonl")) {
      throw new Error("Codex 会话路径无效。");
    }
    const session = new CodexSession(root, cwd);
    session.file = file;
    await scanLines(file, (line, offset) => {
      if (!line.length) return;
      const entry = JSON.parse(line.toString("utf8"));
      if (!offset) {
        if (entry.type !== "session" || !entry.id || !entry.codex?.threadId || !entry.codex.accountKey) {
          throw new Error("无法识别此 Codex 会话。");
        }
        session.id = entry.id;
        session.threadId = entry.codex.threadId;
        session.desktopTools = entry.codex.desktopTools === 1;
        session.accountKey = entry.codex.accountKey;
        session.linked = entry.codex.linked === true;
        session.written = true;
        return;
      }
      if (entry.id) session.lastEntry = entry.id;
      if (entry.type === "session_info") session.name = entry.name;
      if (entry.type === "model_change") session.modelId = entry.modelId;
      if (entry.type === "thinking_level_change") session.thinkingLevel = entry.thinkingLevel;
      if (entry.type === "custom" && entry.customType === "pi-desktop:codex-fast" && typeof entry.data?.enabled === "boolean") {
        session.fastMode = entry.data.enabled;
      }
      if (entry.type === "custom" && entry.customType === "pi-desktop:codex-turn") session.lastTurnId = entry.data?.turnId;
      if (entry.type === "custom" && entry.customType === "pi-desktop:codex-tokens" && entry.data?.total >= 0) session.tokens = entry.data;
      if (entry.type === "message") session.count(entry.message);
    });
    if (!session.written) throw new Error("Codex 会话文件为空。");
    return session;
  }

  count(message) {
    this.messageCount++;
    if (message.role === "user") this.userMessages++;
    if (message.role === "assistant") this.assistantMessages++;
    if (message.usage) {
      for (const key of ["input", "output", "cacheRead", "cacheWrite"]) this.tokens[key] += Number(message.usage[key]) || 0;
      this.tokens.total += Number(message.usage.totalTokens) || 0;
    }
  }

  append(record) {
    if (this.writeError) return;
    const timestamp = new Date().toISOString();
    const lines = [];
    const initial = !this.written;
    const push = value => {
      const id = randomUUID();
      lines.push({ ...value, id, timestamp, parentId: this.lastEntry });
      this.lastEntry = id;
    };
    if (initial) {
      lines.push({ type: "session", version: 3, id: this.id, cwd: this.cwd, timestamp,
        codex: { threadId: this.threadId, ...(this.desktopTools && { desktopTools: 1 }), accountKey: this.accountKey, linked: this.linked } });
      push({ type: "model_change", provider: CODEX, modelId: this.modelId });
      push({ type: "thinking_level_change", thinkingLevel: this.thinkingLevel });
      if (typeof this.fastMode === "boolean") push({ type: "custom", customType: "pi-desktop:codex-fast", data: { enabled: this.fastMode } });
      if (this.name) push({ type: "session_info", name: this.name });
      this.written = true;
    }
    push(record);
    const text = lines.map(item => JSON.stringify(item) + "\n").join("");
    this.writes = this.writes.then(async () => {
      if (this.writeError) return;
      if (initial) await fs.mkdir(path.dirname(this.file), { recursive: true });
      await fs.appendFile(this.file, text, { flag: initial ? "wx" : "a", mode: 0o600 });
    }).catch(error => { this.writeError = error; });
  }

  message(message) {
    this.count(message);
    this.append({ type: "message", message });
  }

  completedTurn(turnId) {
    this.lastTurnId = turnId;
    this.append({ type: "custom", customType: "pi-desktop:codex-turn", data: { turnId } });
  }

  syncTokens(usage) {
    const raw = usage?.total;
    if (!raw || !this.written || !Number.isFinite(raw.totalTokens) || raw.totalTokens === this.tokens.total) return;
    const cacheRead = raw.cachedInputTokens || 0, cacheWrite = raw.cacheWriteInputTokens || 0;
    this.tokens = { input: Math.max(0, raw.inputTokens - cacheRead - cacheWrite), output: raw.outputTokens || 0,
      cacheRead, cacheWrite, total: raw.totalTokens };
    this.append({ type: "custom", customType: "pi-desktop:codex-tokens", data: this.tokens });
  }

  stats() {
    return { sessionId: this.id, sessionFile: this.file, totalMessages: this.messageCount,
      userMessages: this.userMessages, assistantMessages: this.assistantMessages, tokens: { ...this.tokens },
      contextUsage: this.contextUsage };
  }
}

module.exports = { CodexSession };
