"use strict";

// 远程会话索引：把「桌面当前视图」升级成「整台机器的会话清单」。
// 手机据此看到全部项目/会话的实时状态（运行中、待确认、空闲），
// 而不再只是桌面正在显示的那一个会话。
const path = require("node:path");
const { plainText } = require("../renderer/genui-segments");
const { stripThinking } = require("../renderer/thinking-filter");

const PREVIEW_CHARS = 140;
const MAX_TRACKED = 512;
const STATE_ORDER = { attention: 0, running: 1, error: 2, idle: 3 };

function fileKey(file) {
  if (typeof file !== "string" || !file) return "";
  if (process.platform === "win32" && (file.includes("\\") || file.includes("/") || /^[a-zA-Z]:/.test(file))) {
    return path.resolve(file).toLowerCase();
  }
  return file;
}

function buildFileSet(list) {
  const exact = new Set();
  const normalized = new Set();
  if (Array.isArray(list)) {
    for (const item of list) {
      if (typeof item !== "string" || !item) continue;
      exact.add(item);
      normalized.add(fileKey(item));
    }
  }
  return {
    has(file) {
      return !!(file && (exact.has(file) || normalized.has(fileKey(file))));
    },
  };
}

function textOfMessage(message) {
  if (!message || typeof message !== "object") return "";
  if (typeof message.content === "string") return message.content;
  if (!Array.isArray(message.content)) return "";
  if (message.content.length === 1 && message.content[0]?.type === "text" && typeof message.content[0].text === "string") {
    return message.content[0].text;
  }
  return message.content
    .filter((part) => part && part.type === "text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("\n");
}

function preview(value) {
  // 智能界面的 DIL 源码换成标签，会话清单只显示文字摘要（同步剥离内联思考与 DCP 标签）
  const cleaned = stripThinking(String(value || ""));
  const text = String(plainText(cleaned)).replace(/\s+/g, " ").trim();
  return text.length > PREVIEW_CHARS ? `${text.slice(0, PREVIEW_CHARS)}…` : text;
}

function projectName(cwd) {
  const parts = String(cwd || "").split(/[\\/]/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : String(cwd || "");
}

/** 会话可见状态：待确认 > 运行中 > 出错 > 空闲。 */
function stateOf(entry) {
  if (entry.attention) return "attention";
  if (entry.running) return "running";
  if (entry.error) return "error";
  return "idle";
}

class RemoteSessionIndex {
  constructor({ now = Date.now } = {}) {
    this.now = now;
    this.entries = new Map();
    this.revision = 0;
  }

  entry(file) {
    let value = this.entries.get(file);
    if (!value) {
      value = { file, running: false, attention: false, error: "", preview: "", updatedAt: 0 };
      this.entries.set(file, value);
      this.trim();
    }
    return value;
  }

  trim() {
    if (this.entries.size <= MAX_TRACKED) return;
    const stale = [...this.entries.values()]
      .filter((entry) => !entry.running && !entry.attention)
      .sort((left, right) => left.updatedAt - right.updatedAt);
    for (const entry of stale) {
      if (this.entries.size <= MAX_TRACKED) break;
      this.entries.delete(entry.file);
    }
  }

  touch(entry) {
    entry.updatedAt = this.now();
    this.revision += 1;
  }

  /** 吸收一条频道事件，返回索引是否发生了对手机可见的变化。 */
  ingest(file, event) {
    if (typeof file !== "string" || !file || !event || typeof event.type !== "string") return false;
    const entry = this.entry(file);
    const before = stateOf(entry);
    const beforePreview = entry.preview;
    if (event.type === "agent_start" || event.type === "prompt_sent") {
      entry.running = true;
      entry.error = "";
    }
    if (event.type === "agent_settled" || event.type === "__rpc_exit__") {
      entry.running = false;
      entry.commands = null;
    }
    if (event.type === "extension_ui_request" && event.id) entry.attention = true;
    if (event.type === "auto_retry_failed") entry.error = "自动继续失败";
    if (event.type === "message_end" || event.type === "message_start" || event.type === "message_update") {
      if (event.type === "message_update" && event.assistantMessageEvent
          && !["text_delta", "text_end"].includes(event.assistantMessageEvent.type)) return false;
      const source = textOfMessage(event.message);
      if (!source || (event.type === "message_update" && beforePreview.length === PREVIEW_CHARS + 1
        && source.startsWith(beforePreview.slice(0, PREVIEW_CHARS)) && source.length > PREVIEW_CHARS)) return false;
      const text = preview(source);
      if (text && !/\[\[pi-desktop:(?:auto-retry|restart-recovery)\]\]/.test(text)) entry.preview = text;
    }
    const changed = before !== stateOf(entry) || beforePreview !== entry.preview;
    if (changed || event.type === "agent_start" || event.type === "agent_settled") this.touch(entry);
    return changed;
  }

  /** 待确认由桌面的 pendingUi 真值决定，避免手机批准后状态残留。 */
  syncAttention(pendingByFile) {
    let changed = false;
    const wanted = new Set();
    for (const [file, requests] of pendingByFile) {
      if (requests && requests.length) wanted.add(file);
    }
    for (const file of wanted) {
      const entry = this.entry(file);
      if (!entry.attention) {
        entry.attention = true;
        this.touch(entry);
        changed = true;
      }
    }
    for (const entry of this.entries.values()) {
      if (entry.attention && !wanted.has(entry.file)) {
        entry.attention = false;
        this.touch(entry);
        changed = true;
      }
    }
    return changed;
  }

  forget(file) {
    if (!this.entries.delete(file)) return false;
    this.revision += 1;
    return true;
  }

  updateMeta(file, { title, backend } = {}) {
    if (typeof file !== "string" || !file) return false;
    const entry = this.entry(file);
    let changed = false;
    if (typeof title === "string" && title.trim() && entry.title !== title.trim()) {
      entry.title = title.trim();
      changed = true;
    }
    if (typeof backend === "string" && backend && entry.backend !== backend) {
      entry.backend = backend;
      changed = true;
    }
    if (changed) this.touch(entry);
    return changed;
  }

  /** 合并磁盘会话列表与内存频道状态，产出手机端会话清单。 */
  build({ navigation, channels = [], activeFile = "", subscriptions = [] } = {}) {
    const sessions = Array.isArray(navigation && navigation.sessions) ? navigation.sessions : [];
    const projects = Array.isArray(navigation && navigation.projects) ? navigation.projects : [];
    const pinnedSet = buildFileSet(navigation && navigation.pinned);
    const archivedSet = buildFileSet(navigation && navigation.archived);
    const loaded = new Map();
    for (const channel of channels) {
      if (channel && typeof channel.file === "string" && channel.file) loaded.set(channel.file, channel);
    }
    const watching = new Set(subscriptions);
    const known = new Map();
    for (const session of sessions) {
      if (!session || typeof session.file !== "string" || !session.file) continue;
      known.set(session.file, {
        file: session.file,
        cwd: session.cwd || "",
        project: projectName(session.cwd),
        backend: session.backend,
        title: session.name || session.title || "",
        mtime: Number.isFinite(session.mtime) ? session.mtime : 0,
        pinned: session.pinned === true || pinnedSet.has(session.file),
        archived: session.archived === true || archivedSet.has(session.file),
      });
    }
    // 只在内存里存在（刚建、尚未落盘）的频道也要出现在手机清单里。
    for (const [file, channel] of loaded) {
      if (known.has(file)) continue;
      known.set(file, {
        file,
        cwd: channel.cwd || "",
        project: projectName(channel.cwd),
        title: channel.title || "",
        mtime: 0,
        pinned: pinnedSet.has(file),
        archived: archivedSet.has(file),
      });
    }
    // A speculative start is not a conversation, even when a kernel wrote its header to disk.
    for (const [file, channel] of loaded) {
      if (channel.prepared && !channel.busy && !channel.pendingUi) known.delete(file);
    }
    const items = [];
    for (const session of known.values()) {
      const entry = this.entries.get(session.file);
      const channel = loaded.get(session.file);
      const running = !!(entry && entry.running) || !!(channel && channel.busy);
      const attention = !!(entry && entry.attention) || !!(channel && channel.pendingUi);
      const archived = session.archived === true;
      // 归档会话默认不进入手机清单，避免与桌面侧栏错位；但正在运行或待确认的任务保持可见。
      if (archived && !running && !attention) continue;
      const merged = {
        file: session.file,
        cwd: session.cwd,
        project: session.project,
        title: (entry && entry.title) || session.title,
        backend: channel?.backend || (entry && entry.backend) || session.backend || "pi",
        mtime: session.mtime,
        pinned: session.pinned === true,
        ...(archived ? { archived: true } : {}),
        running,
        attention,
        error: entry ? entry.error : "",
        preview: entry ? entry.preview : "",
        loaded: !!channel,
        active: session.file === activeFile,
        watching: watching.has(session.file),
        updatedAt: Math.max(entry ? entry.updatedAt : 0, session.mtime || 0),
      };
      merged.state = stateOf({ running, attention, error: merged.error });
      items.push(merged);
    }
    items.sort((left, right) => {
      const rank = STATE_ORDER[left.state] - STATE_ORDER[right.state];
      if (rank !== 0) return rank;
      const pinRank = (right.pinned ? 1 : 0) - (left.pinned ? 1 : 0);
      if (pinRank !== 0) return pinRank;
      return (right.updatedAt || 0) - (left.updatedAt || 0);
    });
    return { revision: this.revision, projects, activeFile, sessions: items };
  }
}

function sessionEqual(a, b) {
  if (!a || !b) return false;
  return a.file === b.file
    && a.cwd === b.cwd
    && a.project === b.project
    && a.backend === b.backend
    && a.title === b.title
    && a.state === b.state
    && !!a.pinned === !!b.pinned
    && !!a.archived === !!b.archived
    && a.running === b.running
    && a.attention === b.attention
    && a.error === b.error
    && a.preview === b.preview
    && a.loaded === b.loaded
    && a.active === b.active
    && a.watching === b.watching
    && a.updatedAt === b.updatedAt
    && a.mtime === b.mtime;
}

function arraysEqual(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function diffSessionIndex(previous, next) {
  if (!previous || !next) return { changed: true, delta: null };
  const prevByFile = new Map((previous.sessions || []).map((s) => [s.file, s]));
  const nextByFile = new Map((next.sessions || []).map((s) => [s.file, s]));
  const upserts = [];
  const removed = [];
  for (const [file, item] of nextByFile) {
    const prior = prevByFile.get(file);
    if (!prior || !sessionEqual(prior, item)) upserts.push(item);
  }
  for (const file of prevByFile.keys()) {
    if (!nextByFile.has(file)) removed.push(file);
  }
  const projectsChanged = !arraysEqual(previous.projects, next.projects);
  const activeChanged = previous.activeFile !== next.activeFile;
  const changed = upserts.length > 0 || removed.length > 0 || projectsChanged || activeChanged;
  return {
    changed,
    delta: {
      revision: next.revision,
      upserts,
      removed,
      activeFile: next.activeFile,
      ...(projectsChanged ? { projects: next.projects } : {}),
    },
  };
}

module.exports = { RemoteSessionIndex, diffSessionIndex, projectName, preview, textOfMessage };
