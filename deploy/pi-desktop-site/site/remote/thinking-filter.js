// 由 tools/sync-remote-assets.js 从 src/renderer/ 生成，请勿直接编辑。
// Remove reasoning emitted inline by providers as text tags.
// Incremental O(Δ) prefix caching avoids rescanning the full 0..N buffer on every streaming chunk.
"use strict";

const THINKING_TAG_NAMES = ["think", "thinking", "analysis", "reasoning", "thought"];
const THINKING_TAG_RE = /<\s*(\/?)\s*(think|thinking|analysis|reasoning|thought)(?=\s|\/?>)(?:[^>"']|"[^"]*"|'[^']*')*>/gi;

// DCP（dynamic-context-pruning）扩展注入的环境元数据：消息尾定位标签与系统提醒。
// 只做展示层过滤，不改动会话原文。
const DCP_TAG_RE = /<dcp-id>[\s\S]*?<\/dcp-id>|<dcp-system-reminder>[\s\S]*?<\/dcp-system-reminder>/g;
const DCP_OPEN_RE = /<dcp-(?:id|system-reminder)>/g;

function stripDcpTags(text) {
  if (text == null) return "";
  const str = String(text);
  return str.includes("<dcp-") ? str.replace(DCP_TAG_RE, "") : str;
}

function isThinkingTagNamePrefix(fragment) {
  const match = fragment.match(/^<\s*\/?\s*([a-z]+)/i);
  if (!match) return fragment === "<" || /^<\s*\/?\s*$/i.test(fragment);
  const name = match[1].toLowerCase();
  return THINKING_TAG_NAMES.some((tag) => tag.startsWith(name));
}

/** Return the start offset of an incomplete inline thinking tag, if any. */
function incompleteTagStart(text) {
  const start = text.lastIndexOf("<");
  if (start < 0 || text.indexOf(">", start) !== -1) return -1;
  const fragment = text.slice(start);
  if (!/^<\s*\/?\s*[a-z][^<>]*$/i.test(fragment) && !/^<\s*\/?\s*$/i.test(fragment)) return -1;
  return isThinkingTagNamePrefix(fragment) ? start : -1;
}

/**
 * Find the longest safe prefix offset in raw `str` that cannot be affected by future appended bytes
 * (i.e. stops before any unclosed `<dcp-...>` block or trailing incomplete `<...` tag).
 */
function safeRawPrefixEnd(str) {
  let limit = str.length;
  const lastLt = str.lastIndexOf("<");
  if (lastLt >= 0 && str.indexOf(">", lastLt) === -1) {
    limit = lastLt;
  }
  if (str.includes("<dcp-")) {
    DCP_OPEN_RE.lastIndex = 0;
    let m;
    while ((m = DCP_OPEN_RE.exec(str))) {
      const openTag = m[0];
      const closeTag = openTag === "<dcp-id>" ? "</dcp-id>" : "</dcp-system-reminder>";
      const closeIdx = str.indexOf(closeTag, m.index + openTag.length);
      if (closeIdx === -1) {
        if (m.index < limit) limit = m.index;
        break;
      }
      DCP_OPEN_RE.lastIndex = closeIdx + closeTag.length;
    }
  }
  return limit;
}

function stripThinkingRaw(text, state) {
  const cleaned = stripDcpTags(text);
  if (state.depth === 0 && !state.pending && !cleaned.includes("<")) return cleaned;
  const source = `${state.pending || ""}${cleaned}`;
  state.pending = "";

  const pendingStart = incompleteTagStart(source);
  const completeSource = pendingStart >= 0 ? source.slice(0, pendingStart) : source;
  if (pendingStart >= 0) state.pending = source.slice(pendingStart);

  let output = "";
  let cursor = 0;
  THINKING_TAG_RE.lastIndex = 0;
  let match;
  while ((match = THINKING_TAG_RE.exec(completeSource))) {
    if (state.depth === 0) output += completeSource.slice(cursor, match.index);
    cursor = match.index + match[0].length;

    if (/^<\s*\//.test(match[0])) {
      state.depth = Math.max(0, state.depth - 1);
    } else if (!/\/\s*>$/.test(match[0])) {
      state.depth += 1;
    }
  }

  if (state.depth === 0) output += completeSource.slice(cursor);
  return output;
}

// Small LRU cache of growing string prefixes so repeated streaming calls do O(Δ) work.
const PREFIX_CACHE_LIMIT = 16;
const PREFIX_CACHE_MIN_LEN = 256;
const prefixCache = [];

function findPrefixEntry(str, startDepth, startPending) {
  const len = str.length;
  for (let i = prefixCache.length - 1; i >= 0; i--) {
    const entry = prefixCache[i];
    if (entry.startDepth !== startDepth || entry.startPending !== startPending) continue;
    if (entry.srcLen > len) continue;
    if (entry.srcLen === len && entry.src === str) return { entry, index: i, exact: true };
    if (
      entry.safeSrcLen > 0 &&
      entry.safeSrcLen <= len &&
      str.charCodeAt(0) === entry.c0 &&
      str.charCodeAt(entry.safeSrcLen - 1) === entry.cSafeLast &&
      str.startsWith(entry.safeSrc)
    ) {
      return { entry, index: i, exact: false };
    }
  }
  return null;
}

function storePrefixEntry(entry, existingIndex = -1) {
  if (existingIndex >= 0) prefixCache.splice(existingIndex, 1);
  prefixCache.push(entry);
  if (prefixCache.length > PREFIX_CACHE_LIMIT) prefixCache.shift();
}

/**
 * Strip inline reasoning tags while carrying an open tag across text parts.
 * The state object is intentionally caller-owned so streamed text parts can be
 * sanitized in order without exposing a partial reasoning block.
 */
function stripThinking(text, state = { depth: 0, pending: "" }) {
  if (text == null) return "";
  const str = String(text);
  const startDepth = state.depth || 0;
  const startPending = state.pending || "";

  if (startDepth === 0 && !startPending && !str.includes("<")) return str;

  if (str.length >= PREFIX_CACHE_MIN_LEN) {
    const hit = findPrefixEntry(str, startDepth, startPending);
    if (hit) {
      const { entry, index, exact } = hit;
      if (exact) {
        state.depth = entry.endDepth;
        state.pending = entry.endPending;
        storePrefixEntry(entry, index);
        return entry.fullOut;
      }
      // Incremental O(Δ) resume from safe committed prefix.
      const tailRaw = str.slice(entry.safeSrcLen);
      const nextSafeEnd = safeRawPrefixEnd(str);
      const deltaState = { depth: entry.safeDepth, pending: entry.safePending };
      if (nextSafeEnd > entry.safeSrcLen) {
        const newlySafeRaw = str.slice(entry.safeSrcLen, nextSafeEnd);
        const newlySafeOut = stripThinkingRaw(newlySafeRaw, deltaState);
        const safeOut = entry.safeOut + newlySafeOut;
        const safeDepth = deltaState.depth;
        const safePending = deltaState.pending;
        const remRaw = str.slice(nextSafeEnd);
        const remOut = remRaw ? stripThinkingRaw(remRaw, deltaState) : "";
        const fullOut = safeOut + remOut;
        state.depth = deltaState.depth;
        state.pending = deltaState.pending;
        storePrefixEntry({
          startDepth,
          startPending,
          src: str,
          srcLen: str.length,
          safeSrc: str.slice(0, nextSafeEnd),
          safeSrcLen: nextSafeEnd,
          c0: str.charCodeAt(0),
          cSafeLast: str.charCodeAt(nextSafeEnd - 1),
          safeOut,
          safeDepth,
          safePending,
          fullOut,
          endDepth: state.depth,
          endPending: state.pending,
        }, index);
        return fullOut;
      }
      const remOut = stripThinkingRaw(tailRaw, deltaState);
      const fullOut = entry.safeOut + remOut;
      state.depth = deltaState.depth;
      state.pending = deltaState.pending;
      entry.src = str;
      entry.srcLen = str.length;
      entry.fullOut = fullOut;
      entry.endDepth = state.depth;
      entry.endPending = state.pending;
      storePrefixEntry(entry, index);
      return fullOut;
    }

    const safeEnd = safeRawPrefixEnd(str);
    const workState = { depth: startDepth, pending: startPending };
    const safeOut = safeEnd > 0 ? stripThinkingRaw(str.slice(0, safeEnd), workState) : "";
    const safeDepth = workState.depth;
    const safePending = workState.pending;
    const remOut = safeEnd < str.length ? stripThinkingRaw(str.slice(safeEnd), workState) : "";
    const fullOut = safeOut + remOut;
    state.depth = workState.depth;
    state.pending = workState.pending;
    if (safeEnd > 0) {
      storePrefixEntry({
        startDepth,
        startPending,
        src: str,
        srcLen: str.length,
        safeSrc: str.slice(0, safeEnd),
        safeSrcLen: safeEnd,
        c0: str.charCodeAt(0),
        cSafeLast: str.charCodeAt(safeEnd - 1),
        safeOut,
        safeDepth,
        safePending,
        fullOut,
        endDepth: state.depth,
        endPending: state.pending,
      });
    }
    return fullOut;
  }

  return stripThinkingRaw(str, state);
}

/** Create a dedicated stateful incremental filter for streaming a single text part. */
function createStreamFilter() {
  let lastSource = "";
  let safeSrcLen = 0;
  let safeOut = "";
  let safeDepth = 0;
  let safePending = "";
  let lastOut = "";
  return {
    reset() {
      lastSource = "";
      safeSrcLen = 0;
      safeOut = "";
      safeDepth = 0;
      safePending = "";
      lastOut = "";
    },
    process(text) {
      const str = text == null ? "" : String(text);
      if (str === lastSource) return lastOut;
      if (!str.startsWith(lastSource.slice(0, safeSrcLen))) this.reset();
      const nextSafeEnd = safeRawPrefixEnd(str);
      const st = { depth: safeDepth, pending: safePending };
      if (nextSafeEnd > safeSrcLen) {
        safeOut += stripThinkingRaw(str.slice(safeSrcLen, nextSafeEnd), st);
        safeSrcLen = nextSafeEnd;
        safeDepth = st.depth;
        safePending = st.pending;
      }
      const rem = str.slice(safeSrcLen);
      lastOut = rem ? safeOut + stripThinkingRaw(rem, st) : safeOut;
      lastSource = str;
      return lastOut;
    },
  };
}

/** Sanitize all text parts in order, preserving the original part boundaries. */
function stripThinkingParts(parts) {
  const state = { depth: 0, pending: "" };
  return (parts || []).map((part) => stripThinking(part, state));
}

/** Return the assistant text users can see and copy, preserving Markdown. */
function visibleMessageText(message) {
  const content = message && message.content;
  if (typeof content === "string") return stripThinking(content);
  if (!Array.isArray(content)) return "";
  const parts = content
    .filter((part) => part && part.type === "text")
    .map((part) => part.text || "");
  return stripThinkingParts(parts).reduce((text, part) => {
    if (!part) return text;
    if (!text || text.endsWith("\n") || part.startsWith("\n")) return text + part;
    return text + "\n" + part;
  }, "");
}

/**
 * Extract a concise single-line Codex-style headline from reasoning text.
 * Prefers the latest bold `**heading**` section marker; otherwise falls back to
 * the first/latest concise clause stripped of markdown syntax.
 */
function extractReasoningHeadline(text, { running = false, maxLength = 60 } = {}) {
  const source = stripDcpTags(text == null ? "" : String(text));
  if (!source.trim()) return "";
  const scan = running ? source.slice(-4000) : source.slice(0, 4000);
  const lines = scan.split(/\r?\n/);
  const boldLineRe = /^\s*\*\*([^*\r\n]{2,120})\*\*\s*$/;
  let pickedBold = "";
  for (let i = 0; i < lines.length; i++) {
    const match = boldLineRe.exec(lines[i]);
    if (!match) continue;
    const candidate = match[1].replace(/[`_~]/g, "").replace(/\s+/g, " ").trim();
    if (!candidate) continue;
    pickedBold = candidate;
    if (!running) break;
  }
  const clip = (value) => (value.length > maxLength ? `${value.slice(0, maxLength - 1)}…` : value);
  if (pickedBold) return clip(pickedBold);

  const cleanLine = (raw) => raw
    .replace(/^\s*(?:#{1,6}\s+|[-*+]\s+|\d+[.)]\s+|>\s+)/, "")
    .replace(/\*\*|__|`/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!running) {
    for (let i = 0; i < lines.length; i++) {
      const cleaned = cleanLine(lines[i]);
      if (cleaned) return clip(cleaned);
    }
    return "";
  }
  for (let i = lines.length - 1; i >= 0; i--) {
    const cleaned = cleanLine(lines[i]);
    if (cleaned) return clip(cleaned);
  }
  return "";
}

// Keep the browser global lexical scope collision-free: app.js also exposes a
// top-level `api` handle for the Electron preload bridge.
const thinkingFilterApi = {
  stripThinking,
  stripThinkingParts,
  visibleMessageText,
  stripDcpTags,
  createStreamFilter,
  extractReasoningHeadline,
};
if (typeof module !== "undefined" && module.exports) module.exports = thinkingFilterApi;
if (typeof window !== "undefined") window.PiThinkingFilter = thinkingFilterApi;

if (typeof window !== "undefined") window.PiRemoteThinkingFilter = thinkingFilterApi;
