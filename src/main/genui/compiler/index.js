"use strict";

// DIL 编译器：把模型在 ```dil 代码块里写的「智能界面」源码编译成沙箱可执行的程序。
// 移植自 Disdjj/intelligent-ui-demo（MIT，见 ../LICENSE.intelligent-ui-demo）。
//
//   source ─ parser ──► AST + 恢复诊断（从不抛错：流式输入几乎总是写到一半）
//            ├ repair      未声明的受控状态、```html 围栏
//            ├ markdown    正文 → title / text / list 元素
//            ├ statements  {@body} → 带语义键 / 保护罩的语句
//            ├ codegen     元素树 → __dil.jsx(...) + 常量池
//            └ fallback    沙箱不可用时的静态 Markdown
//
// 产物形如：
//   function __dilSafe(evaluate,failureValue,site){try{return evaluate()}catch(error){…DIL.fault(error,site);return failureValue}}
//   DIL.render(__dil.jsx(()=>{
//     const __dilConstants=DIL.useConstants();
//     const [tab,setTab] = DIL.useState("overview",{key:"tab"});
//     return __dil.jsx("box",{gap:2},__dilConstants["0"], …);
//   },{"key":"body:0"}));
//
// 保护罩吞掉的错误不会静默消失：沙箱按 site 编号记下来（DIL.fault），宿主再用结果里的 sites 表
// 换成「第几行、哪段代码」，显示给用户，并交给模型修复。

const { parse } = require("./parser");
const { createGenerator } = require("./codegen");
const { splitStatements, rewriteStatement, stateKeysOf } = require("./statements");
const { toFallback, tidyFallback } = require("./fallback");
const { lowerMarkdown } = require("./markdown");
const { repairUndeclaredState, findFences } = require("./repair");
const { lineCol } = require("./scanner");
const { isStatement, isProgram } = require("./validate");
const { describeDiagnostic, snippetOf } = require("./messages");

const PROTOCOL_VERSION = 1;
const SAFE_PRELUDE = "function __dilSafe(evaluate,failureValue,site){try{return evaluate()}catch(error){if(DIL.fault)DIL.fault(error,site);return failureValue}}";
// sites 表的上限：每个保护罩一项，失控的源码不该把表撑到比程序本身还大。
const MAX_SITES = 2000;
// 单个界面的源码上限：提示词要求 8KB 以内，这里给足余量，只防失控输出拖垮编译与 IPC。
const MAX_SOURCE_CHARS = 200 * 1024;

/** 诊断的一行摘要：`clean`，或 `code×n`。 */
function summarize(diagnostics) {
  if (!diagnostics.length) return "clean";
  const counts = new Map();
  for (const d of diagnostics) counts.set(d.code, (counts.get(d.code) || 0) + 1);
  return [...counts].map(([k, v]) => `${k}×${v}`).join(" ");
}

function compile(input) {
  const started = Date.now();
  let source = typeof input === "string" ? input : "";
  const diagnostics = [];
  if (source.length > MAX_SOURCE_CHARS) {
    source = source.slice(0, MAX_SOURCE_CHARS);
    diagnostics.push({ code: "source_truncated", action: "truncated", line: 1, column: 1 });
  }
  const { nodes, diagnostics: parseDiagnostics } = parse(source);
  diagnostics.push(...parseDiagnostics);
  const sites = [];
  const site = (pos, label, kind) => {
    if (sites.length >= MAX_SITES) return -1;
    sites.push({ ...lineCol(source, pos), kind, snippet: snippetOf(label) });
    return sites.length - 1;
  };
  const lowered = lowerMarkdown(nodes);
  const { tree, constants, components, shimSources, invalid } = createGenerator({ site }).generate(lowered);
  const declared = nodes.filter((n) => n.type === "stmt").flatMap((n) => splitStatements(n.code).map((code) => ({ code, pos: n.pos })));
  const implicit = repairUndeclaredState(nodes, declared.map((s) => s.code).filter((c) => isStatement(rewriteStatement(c))));
  // 解析不了的语句直接丢弃（它声明的名字交给隐式状态修复或元素级保护罩），而不是让整个程序失败。
  const dropped = [];
  const valid = declared.filter(({ code, pos }) => {
    if (isStatement(rewriteStatement(code))) return true;
    dropped.push({ code: "invalid_statement", action: "dropped", pos, snippet: code.slice(0, 80) });
    return false;
  });
  const statements = [...implicit.statements.map((code) => ({ code, pos: null })), ...valid];
  for (const r of [...implicit.repairs, ...findFences(nodes), ...dropped, ...invalid]) {
    const { pos, ...rest } = r;
    diagnostics.push({ ...rest, ...lineCol(source, pos) });
  }

  const body = [
    "const __dilConstants=DIL.useConstants();",
    ...statements.map((s) => `${rewriteStatement(s.code, s.pos == null ? undefined : () => site(s.pos, s.code, "statement"))};`),
    `return ${tree};`,
  ].join("\n");

  const fallbackMarkdown = tidyFallback(toFallback(nodes));
  let code = [SAFE_PRELUDE, ...shimSources, `DIL.render(__dil.jsx(()=>{\n${body}\n},{"key":"body:0"}));`].join("\n\n");
  // 最后一道保险：每个片段都校验过，拼起来仍不能解析时退回纯文本，而不是交出一段会抛错的程序。
  if (!isProgram(code)) {
    diagnostics.push({ code: "invalid_program", action: "fallback", line: 1, column: 1 });
    code = `${SAFE_PRELUDE}\n\nDIL.render(__dil.jsx(()=>__dil.jsx("text",null,${JSON.stringify(fallbackMarkdown)}),{"key":"body:0"}));`;
  }

  return {
    ok: diagnostics.length === 0,
    protocolVersion: PROTOCOL_VERSION,
    sourceLength: source.length,
    code,
    constants,
    requiredComponents: components,
    stateKeys: stateKeysOf(statements.map((s) => s.code)),
    fallbackMarkdown,
    diagnostics: diagnostics.map(describeDiagnostic),
    diagnosticSummary: summarize(diagnostics),
    sites,
    durationMs: Date.now() - started,
  };
}

module.exports = { compile, parse, PROTOCOL_VERSION, MAX_SOURCE_CHARS };
