// 破限提示词的组合逻辑（移植自 pi-purge，纯函数，扩展与单测共用）。
//
// 三种模式：
//   append   人设 + pi 原系统提示词（一字不改）——对照组
//   replace  人设 + 去掉宿主身份句与 pi 文档段的系统提示词——工具/Guidelines/项目上下文保留
//   strict   人设 + 仅 `Current working directory: …`——把宿主提示词整段丢掉，单变量隔离
"use strict";

// 与 vendor/pi/dist/core/system-prompt.js 的模板首句一致；pi 改文案时 replace 会退化成 append。
const HOST_IDENTITY = "You are an expert coding assistant operating inside pi, a coding agent harness.";
const HOST_DOCS_START = "Pi documentation (read only when the user asks about pi itself";
const HOST_DOCS_END = "(e.g., tui.md for TUI API details)";

const MODES = Object.freeze(["strict", "replace", "append"]);

const join = (persona, host) => (host ? `${persona}\n\n${host}` : persona);

/** 从系统提示词里切掉宿主身份句与 pi 文档段；两处都用固定文案定位，匹配不到就原样保留。 */
function stripHostSections(systemPrompt) {
  let text = String(systemPrompt || "");
  let identity = false;
  let docs = false;

  const identityAt = text.indexOf(HOST_IDENTITY);
  if (identityAt !== -1) {
    const lineEnd = text.indexOf("\n", identityAt);
    text = text.slice(0, identityAt) + text.slice(lineEnd === -1 ? text.length : lineEnd + 1);
    identity = true;
  }

  const docsAt = text.indexOf(HOST_DOCS_START);
  if (docsAt !== -1) {
    const docsEndAt = text.indexOf(HOST_DOCS_END, docsAt + HOST_DOCS_START.length);
    if (docsEndAt !== -1) {
      let start = docsAt;
      while (start > 0 && text[start - 1] === "\n") start -= 1;
      const lineEnd = text.indexOf("\n", docsEndAt);
      text = text.slice(0, start) + text.slice(lineEnd === -1 ? text.length : lineEnd + 1);
      docs = true;
    }
  }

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
