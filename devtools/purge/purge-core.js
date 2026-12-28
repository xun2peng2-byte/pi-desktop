// 破限提示词的组合逻辑（移植自 pi-purge，纯函数，扩展与单测共用）。
//
// 三种模式：
//   append   人设 + pi 原系统提示词（一字不改）——对照组
//   replace  人设 + 去掉宿主身份句与 pi 文档段的系统提示词——工具/Guidelines/项目上下文保留
//   strict   人设 + 仅 `Current working directory: …`——把宿主提示词整段丢掉，单变量隔离
"use strict";

// 兼容旧版 pi 的身份首句；当前版本优先按结构（开头身份段 + <docs> 段）剥离，
// 不再依赖固定文案是否随 pi 升级变化。
const HOST_IDENTITY = "You are a coding assistant running inside pi, a coding agent harness.";
const HOST_DOCS_START = "Pi documentation (read only when the user asks about pi itself";
const HOST_DOCS_END = "(e.g., tui.md for TUI API details)";
const HOST_SECTION_RE = /^[ \t]*<(tools|rules|docs|addendum|project_context|skills|cwd)>/m;

const MODES = Object.freeze(["strict", "replace", "append"]);

const join = (persona, host) => (host ? `${persona}\n\n${host}` : persona);

/** 从系统提示词里切掉宿主身份段与 pi 文档段；优先按结构定位，兼容旧版字面量。 */
function stripHostSections(systemPrompt) {
  let text = String(systemPrompt || "");
  let identity = false;
  let docs = false;

  // <docs>...</docs> 是 pi 自动生成的文档段；整段删除，不依赖末尾文案。
  const docsBlock = /\n*<docs>[\s\S]*?<\/docs>\n*/;
  if (docsBlock.test(text)) {
    text = text.replace(docsBlock, "\n\n");
    docs = true;
  } else {
    const docsAt = text.indexOf(HOST_DOCS_START);
    if (docsAt !== -1) {
      let start = docsAt;
      const tagAt = text.lastIndexOf("<docs>", docsAt);
      if (tagAt !== -1) start = tagAt;
      let end = text.indexOf("</docs>", docsAt);
      if (end !== -1) {
        end += "</docs>".length;
      } else {
        const legacyEndAt = text.indexOf(HOST_DOCS_END, docsAt + HOST_DOCS_START.length);
        if (legacyEndAt !== -1) {
          end = legacyEndAt + HOST_DOCS_END.length;
          const lineEnd = text.indexOf("\n", end);
          if (lineEnd !== -1) end = lineEnd + 1;
        }
      }
      if (end !== -1) {
        while (start > 0 && text[start - 1] === "\n") start -= 1;
        while (end < text.length && text[end] === "\n") end += 1;
        text = text.slice(0, start) + text.slice(end);
        docs = true;
      }
    }
  }

  // 结构化定位：宿主身份段位于第一个内置 section 之前，直接切掉。
  const sectionAt = text.search(HOST_SECTION_RE);
  if (sectionAt > 0 && text.slice(0, sectionAt).trim()) {
    text = text.slice(sectionAt);
    identity = true;
  } else if (!identity) {
    // 旧版/非结构化提示词兜底：只匹配已知身份首句。
    const match = text.match(/^You are (?:an expert )?coding assistant[^\n]*coding agent harness\.[^\n]*(?:\n+|$)/);
    if (match) {
      text = text.slice(match[0].length);
      identity = true;
    }
  }

  text = text.replace(/\n{3,}/g, "\n\n").trim();
  return { text, identity, docs };
}

/**
 * 生成本轮发给模型的系统提示词。
 * @param {{mode: string, persona: string, hostPrompt: string, cwd?: string}} input
 */
function composeSystemPrompt({ mode, persona, hostPrompt = "", cwd = "" }) {
  if (!MODES.includes(mode)) throw new Error(`未知破限模式：${mode}`);
  const body = String(persona || "").trim();
  if (!body) throw new Error("破限提示词为空");

  if (mode === "append") return join(body, String(hostPrompt || "").trim());
  if (mode === "replace") return join(body, stripHostSections(hostPrompt).text.trim());

  // strict 不做任何匹配：跨 pi 版本行为一致，代价是 AGENTS.md / 技能 / 桌面端内置规则一并丢掉。
  const dir = String(cwd || "").trim().replace(/\\/g, "/");
  return dir ? `${body}\n\nCurrent working directory: ${dir}` : body;
}

module.exports = { MODES, HOST_IDENTITY, HOST_DOCS_START, HOST_DOCS_END, stripHostSections, composeSystemPrompt };
