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

const LOOP_ANCHOR = [
  "    let lastRole = null;",
  "    for (let i = 0; i < transformedMessages.length; i++) {",
  "        const msg = transformedMessages[i];",
].join("\n");

const LOOP_PATCHED = [
  "    let lastRole = null;",
  "    let seenUserTurn = false;",
  "    for (let i = 0; i < transformedMessages.length; i++) {",
  "        const msg = transformedMessages[i];",
].join("\n");

const USER_ANCHOR = [
  '        if (msg.role === "user") {',
].join("\n");

const USER_PATCHED = [
  '        if (msg.role === "user") {',
  "            // New user turn: strip reasoning_content from prior assistant messages.",
  "            // DeepSeek only requires it within the same tool loop; keeping it bloats",
  "            // the prefix and breaks byte-for-byte cache equality (non-deterministic).",
  "            if (!seenUserTurn) {",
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

const SIGNATURE_ANCHOR = [
  "                    if (signature && signature.length > 0) {",
  '                        assistantMsg[signature] = nonEmptyThinkingBlocks.map((block) => block.thinking).join("\\n");',
  "                    }",
].join("\n");

const SIGNATURE_PATCHED = [
  "                    if (signature && signature.length > 0 && !seenUserTurn) {",
  '                        assistantMsg[signature] = nonEmptyThinkingBlocks.map((block) => block.thinking).join("\\n");',
  "                    }",
].join("\n");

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
  const hasStrip = source.includes("delete prior.reasoning_content;");
  const hasGate = source.includes("signature.length > 0 && !seenUserTurn");
  const hasFlag = source.includes("let seenUserTurn = false;");
  if (hasFlag || hasStrip || hasGate) {
    return hasFlag && hasStrip && hasGate ? { ok: true, applied: false } : { ok: false, reason: "partial-format" };
  }
  if (!source.includes(LOOP_ANCHOR) || !source.includes(USER_ANCHOR) || !source.includes(SIGNATURE_ANCHOR)) {
    return { ok: false, reason: "unexpected-format" };
  }
  const patched = source
    .replace(LOOP_ANCHOR, LOOP_PATCHED)
    .replace(USER_ANCHOR, USER_PATCHED)
    .replace(SIGNATURE_ANCHOR, SIGNATURE_PATCHED);
  if (patched === source) return { ok: false, reason: "replace-noop" };
  try {
    fs.writeFileSync(file, patched);
  } catch (error) {
    return { ok: false, reason: "write-failed" };
  }
  return { ok: true, applied: true };
}

module.exports = { applyReasoningPatch };
