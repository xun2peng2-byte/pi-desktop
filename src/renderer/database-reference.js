"use strict";

(function initDatabaseReference(root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.DatabaseReference = api;
})(typeof window !== "undefined" ? window : globalThis, () => {
  const OPEN = "<pi-desktop-database-context>";
  const CLOSE = "</pi-desktop-database-context>";
  const META_PREFIX = "<!--pi-desktop-database-refs:";
  const BLOCK_RE = /<pi-desktop-database-context>\s*<!--pi-desktop-database-refs:([^\r\n]*?)-->[\s\S]*?<\/pi-desktop-database-context>/g;

  function safeReferences(references) {
    if (!Array.isArray(references)) return [];
    return references.slice(0, 5).map((ref) => {
      const safe = {
        sourceId: String((ref && ref.sourceId) || "").slice(0, 100),
        label: String((ref && ref.label) || "未命名数据源").slice(0, 200),
        type: String((ref && ref.type) || "").slice(0, 80),
        scopeLabel: String((ref && ref.scopeLabel) || "当前可见结构").slice(0, 240),
      };
      if (ref && ["source", "db", "schema", "table"].includes(ref.kind)) safe.kind = ref.kind;
      if (ref && ref.group) safe.group = String(ref.group).slice(0, 180);
      if (ref && ref.groupKind) safe.groupKind = ref.groupKind === "schema" ? "schema" : "db";
      if (ref && ref.table) safe.table = String(ref.table).slice(0, 180);
      return safe;
    });
  }

  function append(text, references, context) {
    const refs = safeReferences(references);
    if (!refs.length) return String(text || "");
    const encoded = encodeURIComponent(JSON.stringify(refs));
    const envelope = [
      OPEN,
      `${META_PREFIX}${encoded}-->`,
      String(context || "数据库结构上下文不可用"),
      CLOSE,
    ].join("\n");
    return String(text || "").trim() ? `${String(text).trim()}\n\n${envelope}` : envelope;
  }

  function parse(text) {
    const references = [];
    const visibleText = String(text || "").replace(BLOCK_RE, (_block, encoded) => {
      try {
        references.push(...safeReferences(JSON.parse(decodeURIComponent(encoded))));
      } catch {
        // Malformed metadata remains hidden with its machine context.
      }
      return "";
    }).replace(/\n{3,}/g, "\n\n").trim();
    return { text: visibleText, references };
  }

  return { append, parse, safeReferences };
});
