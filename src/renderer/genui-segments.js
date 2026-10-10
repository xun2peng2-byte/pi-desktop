"use strict";

// 把助手回答拆成「普通 Markdown」与「```dil 智能界面」两类片段。
// 按行扫描围栏：其他语言代码块里出现的 ```dil 字样不会被误认；未闭合的 dil 围栏（仍在流式输出）同样算一个界面。
(function initGenuiSegments(root, factory) {
  const api = factory();
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  if (root) root.GenuiSegments = api;
})(typeof window !== "undefined" ? window : null, function createGenuiSegments() {
  const LANGUAGES = new Set(["dil", "genui", "intelligent-ui"]);
  const OPEN = /^ {0,3}(`{3,}|~{3,})[ \t]*([^\s`]*)[^`\n]*$/;

  function closes(line, fence) {
    const match = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
    return !!match && match[1][0] === fence[0] && match[1].length >= fence.length;
  }

  /** 快速判断：没有 dil 围栏的回答走原来的 Markdown 渲染。 */
  function hasBlocks(text) {
    return typeof text === "string" && /(^|\n) {0,3}(`{3,}|~{3,})[ \t]*(dil|genui|intelligent-ui)\b/i.test(text) && split(text).some((s) => s.kind === "dil");
  }

  /** → [{ kind: "md", text }, { kind: "dil", source, closed }]，顺序与原文一致。 */
  function split(text) {
    const lines = String(text || "").split("\n");
    const out = [];
    let md = [];
    let fence = null;
    let dil = null;
    const flushMd = () => {
      const value = md.join("\n");
      if (value.trim()) out.push({ kind: "md", text: value.replace(/^\n+|\s+$/g, "") });
      md = [];
    };
    for (const line of lines) {
      if (dil) {
        if (closes(line, dil.fence)) {
          out.push({ kind: "dil", source: dil.lines.join("\n"), closed: true });
          dil = null;
        } else dil.lines.push(line);
        continue;
      }
      if (fence) {
        if (closes(line, fence)) fence = null;
        md.push(line);
        continue;
      }
      const open = OPEN.exec(line);
      if (open && LANGUAGES.has(open[2].toLowerCase())) {
        flushMd();
        dil = { fence: open[1], lines: [] };
        continue;
      }
      if (open) fence = open[1];
      md.push(line);
    }
    if (dil) out.push({ kind: "dil", source: dil.lines.join("\n"), closed: false });
    flushMd();
    return out;
  }

  /** 摘要用的纯文本：界面源码换成一个标签（取界面里第一个 <title>），通知与会话列表不显示 DIL 源码。 */
  function plainText(text) {
    if (!hasBlocks(text)) return typeof text === "string" ? text : "";
    return split(text).map((segment) => {
      if (segment.kind === "md") return segment.text;
      const title = /<title\b[^>]*>([^<{]{1,60})<\/title>/.exec(segment.source);
      return title ? `［交互界面：${title[1].trim()}］` : "［交互界面］";
    }).join("\n\n");
  }

  return { split, hasBlocks, plainText, LANGUAGES };
});
