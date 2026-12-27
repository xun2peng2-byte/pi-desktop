// 由 tools/sync-remote-assets.js 从 src/renderer/ 生成，请勿直接编辑。
// Remove reasoning emitted inline by providers as text tags.
"use strict";

const THINKING_TAG_NAMES = ["think", "thinking", "analysis", "reasoning", "thought"];
const THINKING_TAG_RE = /<\s*(\/?)\s*(think|thinking|analysis|reasoning|thought)(?=\s|\/?>)(?:[^>"']|"[^"]*"|'[^']*')*>/gi;

// DCP（dynamic-context-pruning）扩展注入的环境元数据：消息尾定位标签与系统提醒。
// 只做展示层过滤，不改动会话原文。
const DCP_TAG_RE = /<dcp-id>[\s\S]*?<\/dcp-id>|<dcp-system-reminder>[\s\S]*?<\/dcp-system-reminder>/g;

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
 * Strip inline reasoning tags while carrying an open tag across text parts.
 * The state object is intentionally caller-owned so streamed text parts can be
 * sanitized in order without exposing a partial reasoning block.
 */
function stripThinking(text, state = { depth: 0, pending: "" }) {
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

// Keep the browser global lexical scope collision-free: app.js also exposes a
// top-level `api` handle for the Electron preload bridge.
const thinkingFilterApi = { stripThinking, stripThinkingParts, visibleMessageText, stripDcpTags };
if (typeof module !== "undefined" && module.exports) module.exports = thinkingFilterApi;
if (typeof window !== "undefined") window.PiThinkingFilter = thinkingFilterApi;

if (typeof window !== "undefined") window.PiRemoteThinkingFilter = thinkingFilterApi;
