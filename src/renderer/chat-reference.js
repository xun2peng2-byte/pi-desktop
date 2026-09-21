"use strict";

(function initChatReference(root, factory) {
  const referenceApi = factory();
  if (typeof module === "object" && module.exports) module.exports = referenceApi;
  if (root) root.ChatReference = referenceApi;
})(typeof window !== "undefined" ? window : globalThis, () => {
  const OPEN = "<pi-desktop-chat-references>";
  const CLOSE = "</pi-desktop-chat-references>";
  const META_PREFIX = "<!--pi-desktop-chat-refs:";
  const BLOCK_RE = /<pi-desktop-chat-references>\s*<!--pi-desktop-chat-refs:([^\r\n]*?)-->[\s\S]*?<\/pi-desktop-chat-references>/g;
  const MARKER_RE = /<\/?pi-desktop-chat-references(?:\s[^>]*)?>/gi;
  const SKILL_BLOCK_RE = /^\s*<skill name="([^"\r\n]+)" location="([^"\r\n]*)">\r?\n[\s\S]*?\r?\n<\/skill>\s*/;

  function safeReferences(references) {
    if (!Array.isArray(references)) return [];
    return references.slice(0, 5).map((reference) => ({
      kind: reference && ["session", "project", "skill", "file", "directory"].includes(reference.kind) ? reference.kind : "session",
      target: String((reference && reference.target) || "").slice(0, 1200),
      label: String((reference && reference.label) || "未命名引用").slice(0, 200),
      cwd: String((reference && reference.cwd) || "").slice(0, 1200),
    })).filter((reference) => reference.target);
  }

  function uniqueReferences(references) {
    const seen = new Set();
    return safeReferences(references).filter((reference) => {
      const key = `${reference.kind}\u0000${reference.target}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    }).slice(0, 5);
  }

  function append(text, references, context) {
    const refs = safeReferences(references);
    if (!refs.length) return String(text || "");
    const encoded = encodeURIComponent(JSON.stringify(refs));
    const safeContext = String(context || "引用上下文不可用").replace(MARKER_RE, "[引用标记已省略]");
    const envelope = [OPEN, `${META_PREFIX}${encoded}-->`, safeContext, CLOSE].join("\n");
    return String(text || "").trim() ? `${String(text).trim()}\n\n${envelope}` : envelope;
  }

  function parse(text) {
    const references = [];
    const withoutSkill = String(text || "").replace(SKILL_BLOCK_RE, (_block, name, location) => {
      references.push({ kind: "skill", target: `skill:${name}`, label: name, cwd: location });
      return "";
    });
    const visibleText = withoutSkill.replace(BLOCK_RE, (_block, encoded) => {
      try {
        references.push(...safeReferences(JSON.parse(decodeURIComponent(encoded))));
      } catch {
        // Malformed metadata remains hidden with its machine context.
      }
      return "";
    }).replace(/\n{3,}/g, "\n\n").trim();
    return { text: visibleText, references: uniqueReferences(references) };
  }

  function invokeSkill(text, references) {
    const skill = safeReferences(references).find((reference) => reference.kind === "skill");
    if (!skill || !/^skill:[^\s]{1,200}$/.test(skill.target)) return String(text || "");
    const body = String(text || "").trim();
    return `/${skill.target}${body ? ` ${body}` : ""}`;
  }

  return { append, invokeSkill, parse, safeReferences };
});
