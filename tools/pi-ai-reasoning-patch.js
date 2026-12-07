"use strict";

// pi-ai 目前把带 thinking 的 assistant 消息（含 reasoning_content）原样回传。
// DeepSeek 契约（deepseek-harness spec/01_reasoning_content.md）：
//   - 同一轮 tool-loop 内 MUST 回传 reasoning_content（缺了会 400）；
//   - 一旦新 user turn 到达，SHOULD 剥离它——服务端不再要求，且该字段
//     采样时非确定，留着会破坏前缀字节相等性、杀死 prefix cache（50× 价差）。
// 这里在 openai-completions.js 的 messages 转换循环里：
//   - 遇到新 user 消息时，清掉 params 里已 push 的 assistant 消息的
//     reasoning_content/reasoning/reasoning_text；
//   - 跨轮后的 assistant 消息不再回填 thinking 签名（requiresReasoning-
//     ContentOnAssistantMessages 兜底仍会补确定性的空字符串，不触发 400）。
// 补丁是幂等文本替换；pi-runtime.js 每次安装/更新后重新应用，主进程启动时
// 对已存在的运行时也补一次，避免背景更新覆盖后回退。

const fs = require("fs");
const path = require("path");

const OPENAI_COMPLETIONS_REL = path.join("node_modules", "@earendil-works", "pi-ai", "dist", "api", "openai-completions.js");

const LOOP_FORMS = [
  {
    from: [
      "    let lastRole = null;",
      "    let systemIndex = 0;",
      "    for (let i = 0; i < transformedMessages.length; i++) {",
      "        const msg = transformedMessages[i];",
    ].join("\n"),
    to: [
      "    let lastRole = null;",
      "    let systemIndex = 0;",
      "    let seenUserTurn = false;",
      '    const stripReasoning = model.provider === "deepseek" || model.compat?.thinkingFormat === "deepseek";',
      '    const lastUserIndex = transformedMessages.findLastIndex((message) => message.role === "user");',
      "    for (let i = 0; i < transformedMessages.length; i++) {",
      "        const msg = transformedMessages[i];",
    ].join("\n"),
  },
  {
    from: [
      "    let lastRole = null;",
      "    for (let i = 0; i < transformedMessages.length; i++) {",
      "        const msg = transformedMessages[i];",
    ].join("\n"),
    to: [
      "    let lastRole = null;",
      "    let seenUserTurn = false;",
      '    const stripReasoning = model.provider === "deepseek" || model.compat?.thinkingFormat === "deepseek";',
      '    const lastUserIndex = transformedMessages.findLastIndex((message) => message.role === "user");',
      "    for (let i = 0; i < transformedMessages.length; i++) {",
      "        const msg = transformedMessages[i];",
    ].join("\n"),
  },
];

const USER_ANCHORS = [
  '        if (msg.role === "user") {',
  '        else if (msg.role === "user") {',
];

function patchedUserBlock(anchor) {
  return [
    anchor,
    "            // New user turn: strip reasoning_content from prior assistant messages.",
    "            // DeepSeek only requires it within the same tool loop; keeping it bloats",
    "            // the prefix and breaks byte-for-byte cache equality (non-deterministic).",
    "            if (!seenUserTurn && stripReasoning && i === lastUserIndex) {",
    "                seenUserTurn = true;",
    "                for (const prior of params) {",
    '                    if (prior && prior.role === "assistant") {',
    "                        delete prior.reasoning_content;",
    "                        delete prior.reasoning;",
    "                        delete prior.reasoning_text;",
    "                    }",
    "                }",
    "            }",
  ].join("\n");
}

// pi-ai 0.85 起 thinkingSignature 多了一层 isOpenAICompletionsReasoningField 判定，
// 旧版是裸的 signature.length > 0；两个版本各自一组（原文, 打完）字串，逐字替换。
const SIGNATURE_FORMS = [
  {
    from: [
      "                        if (field) {",
      '                            assistantMsg[field] = nonEmptyThinkingBlocks.map((block) => block.thinking).join("\\n");',
    ].join("\n"),
    to: [
      "                        if (field && (!stripReasoning || i > lastUserIndex)) {",
      '                            assistantMsg[field] = nonEmptyThinkingBlocks.map((block) => block.thinking).join("\\n");',
    ].join("\n"),
  },
  {
    from: "                    if (signature && isOpenAICompletionsReasoningField(signature)) {",
    to: "                    if (signature && isOpenAICompletionsReasoningField(signature) && (!stripReasoning || i > lastUserIndex)) {",
  },
  {
    from: "                    if (signature && signature.length > 0) {",
    to: "                    if (signature && signature.length > 0 && (!stripReasoning || i > lastUserIndex)) {",
  },
];

function patchSignatureGate(source) {
  if (SIGNATURE_FORMS.some((form) => source.includes(form.to))) return source;
  const form = SIGNATURE_FORMS.find((candidate) => source.includes(candidate.from));
  return form ? source.replace(form.from, form.to) : null;
}

/** 对指定 pi 目录应用「reasoning_content 跨轮剥离」补丁；幂等。 */
function applyReasoningPatch(piDir) {
  if (typeof piDir !== "string" || !piDir) return { ok: false, reason: "bad dir" };
  const file = path.join(piDir, OPENAI_COMPLETIONS_REL);
  let source;
  try {
    source = fs.readFileSync(file, "utf8");
  } catch (error) {
    return { ok: false, reason: error && error.code === "ENOENT" ? "missing" : "read-failed" };
  }
  if (source.includes("let seenUserTurn = false;") && !source.includes("const lastUserIndex =")) {
    source = source.replace("    let seenUserTurn = false;\n", "");
    for (const anchor of USER_ANCHORS) {
      const oldBlock = patchedUserBlock(anchor).replace("if (!seenUserTurn && stripReasoning && i === lastUserIndex)", "if (!seenUserTurn)");
      source = source.replace(oldBlock, anchor);
    }
    source = source.replace(" && !seenUserTurn", "");
  }
  const hasStrip = source.includes("delete prior.reasoning_content;");
  const hasGate = SIGNATURE_FORMS.some((form) => source.includes(form.to));
  const hasFlag = source.includes("let seenUserTurn = false;");
  if (hasFlag || hasStrip || hasGate) {
    return hasFlag && hasStrip && hasGate ? { ok: true, applied: false } : { ok: false, reason: "partial-format" };
  }
  const loopForm = LOOP_FORMS.find((form) => source.includes(form.from));
  const userAnchor = USER_ANCHORS.find((anchor) => source.includes(anchor));
  if (!loopForm || !userAnchor) {
    return { ok: false, reason: "unexpected-format" };
  }
  const gated = patchSignatureGate(source);
  if (!gated) return { ok: false, reason: "unexpected-format" };
  const patched = gated
    .replace(loopForm.from, loopForm.to)
    .replace(userAnchor, patchedUserBlock(userAnchor));
  if (patched === source) return { ok: false, reason: "replace-noop" };
  try {
    fs.writeFileSync(file, patched);
  } catch (error) {
    return { ok: false, reason: "write-failed" };
  }
  return { ok: true, applied: true };
}

module.exports = { applyReasoningPatch };
