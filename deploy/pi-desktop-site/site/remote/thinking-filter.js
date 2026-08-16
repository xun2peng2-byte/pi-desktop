"use strict";

(() => {
  const THINKING_TAG_NAMES = ["think", "thinking", "analysis", "reasoning", "thought"];
  const THINKING_TAG_RE = /<\s*(\/?)\s*(think|thinking|analysis|reasoning|thought)(?=\s|\/?>)(?:[^>"']|"[^"]*"|'[^']*')*>/gi;

  function isThinkingTagNamePrefix(fragment) {
    const match = fragment.match(/^<\s*\/?\s*([a-z]+)/i);
    if (!match) return fragment === "<" || /^<\s*\/?\s*$/i.test(fragment);
    return THINKING_TAG_NAMES.some((tag) => tag.startsWith(match[1].toLowerCase()));
  }

  function incompleteTagStart(text) {
    const start = text.lastIndexOf("<");
    if (start < 0 || text.indexOf(">", start) !== -1) return -1;
    const fragment = text.slice(start);
    if (!/^<\s*\/?\s*[a-z][^<>]*$/i.test(fragment) && !/^<\s*\/?\s*$/i.test(fragment)) return -1;
    return isThinkingTagNamePrefix(fragment) ? start : -1;
  }

  function stripThinking(text, state = { depth: 0, pending: "" }) {
    const source = `${state.pending || ""}${text == null ? "" : String(text)}`;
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
      if (/^<\s*\//.test(match[0])) state.depth = Math.max(0, state.depth - 1);
      else if (!/\/\s*>$/.test(match[0])) state.depth += 1;
    }
    if (state.depth === 0) output += completeSource.slice(cursor);
    return output;
  }

  function visibleMessageText(message) {
    const content = message && message.content;
    if (typeof content === "string") return stripThinking(content);
    if (!Array.isArray(content)) return "";
    const parts = content.filter((part) => part && part.type === "text").map((part) => part.text || "");
    const filterState = { depth: 0, pending: "" };
    return parts.reduce((text, part) => {
      const visible = stripThinking(part, filterState);
      if (!visible) return text;
      if (!text || text.endsWith("\n") || visible.startsWith("\n")) return text + visible;
      return text + "\n" + visible;
    }, "");
  }

  window.PiRemoteThinkingFilter = { visibleMessageText };
})();
