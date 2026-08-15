// 自动恢复判定：识别「模型/网关假装结束」以及 Responses SSE 被截断。
//
// 背景一：某些网关（ctaigw 电信网关为代表）对 openai-completions 请求偶发返回
// Responses API 格式转换来的结果（responseId 以 resp_ 开头），转换过程会丢失
// 工具调用——模型实际输出了 tool_call，传到 pi 时只剩一句「我先来了解一下…」
// 甚至完全为空。pi 内核看到 stopReason=stop 且无工具调用，认为任务正常完成。
//
// 背景二：Responses SSE 被截断时，网关可能返回 stream_read_error，也可能留下
// 未闭合 data 行并触发 Unexpected end of JSON input。Pi 的重试分类器漏掉了这两个
// 同源错误，导致传输故障直接结束会话。
//
// 本模块是纯判定逻辑（无依赖、可单测）：输入一次 agent_end 的 messages，
// 判断桌面端是否需要补发一条隐藏的恢复 prompt。
"use strict";

/** 连续自动续跑上限：超过后放弃（网关持续异常时避免死循环刷 API）。 */
const MAX_CONSECUTIVE = 2;

/**
 * 自动重试 prompt 的内部标记。它会写入 Pi 会话上下文，但渲染进程必须隐藏，
 * 避免把传输层恢复动作伪装成用户消息或系统提示。
 */
const NOTICE_PREFIX = "[[pi-desktop:auto-retry]]";

const RESTART_NOTICE_PREFIX = "[[pi-desktop:restart-recovery]]";

/** 兼容 1.4.4 已经写入历史会话的旧标记。 */
const LEGACY_NOTICE_PREFIX = "（系统自动发送：";

const CONTINUE_PROMPTS = {
  empty:
    NOTICE_PREFIX +
    " The previous provider response lost its content. Retry the interrupted turn now and continue the work. Do not merely restate the plan.",
  preamble:
    NOTICE_PREFIX +
    " The previous provider response lost the action after its preamble. Retry the interrupted turn now and perform the promised work.",
  stream:
    NOTICE_PREFIX +
    " The previous OpenAI Responses stream was interrupted upstream. Retry the interrupted turn now and continue the unfinished work.",
  retry:
    NOTICE_PREFIX +
    " The provider response was interrupted again. Retry the same turn and continue from the unfinished work.",
};

const RESTART_CONTINUE_PROMPT =
  RESTART_NOTICE_PREFIX +
  " The desktop application restarted while this session was running. Continue the interrupted task from the current session state. Do not repeat completed work; inspect the current state and proceed.";

/**
 * 「只说不做」的前言特征：短、宣告接下来要做某事。
 * 只在整轮零工具调用时启用——已经干过活之后的短文本通常是正常收尾。
 */
const PREAMBLE_RE =
  /(我先|让我|我来|接下来|首先|先来看|先看看|先了解|先检查|先分析|先排查|先梳理|开始|看一下|看看|了解|查看|检查|分析|探索|排查|梳理|let me|i(?:'ll| will| am going to)|first\b|next\b)/i;

/** 结论性措辞：命中即视为正常收尾，前言判定不生效。 */
const CONCLUSION_RE =
  /(完成|已完成|改完|做完|修复|搞定|无需|不需要|总结|结论|综上|以上就是|完毕|已验证|已通过|如果|如有|欢迎|可以了|done\b|completed|finished|summary|in conclusion)/i;

/** 前言上限长度：超过即认为是有实质内容的回答，不干预。 */
const PREAMBLE_MAX_LEN = 80;
const RECOVERABLE_RESPONSES_STREAM_RE = /(?:^|:\s*)(?:stream_read_error|unexpected end of json input)$/i;

// 注意：结尾带问号的短文本是在向用户提问（如「我先确认一下：要 A 还是 B？」），
// 此时停下来是正确行为，绝不能自动续跑。

/** 提取 assistant 消息的纯文本（拼接所有 text part）。 */
function textOf(msg) {
  let out = "";
  for (const part of (msg && msg.content) || []) {
    if (part && part.type === "text" && typeof part.text === "string") out += part.text;
  }
  return out;
}

/** 消息是否带工具调用。 */
function hasToolCall(msg) {
  return ((msg && msg.content) || []).some((p) => p && p.type === "toolCall");
}

/** Responses API 风格 ID 经 Chat Completions 兼容层返回，是本次网关异常的高置信信号。 */
function hasResponsesId(msg) {
  return !!(msg && typeof msg.responseId === "string" && msg.responseId.startsWith("resp_"));
}

/** 消息是否完全无内容（无文本/无思考/无工具调用）。 */
function isEmptyAssistant(msg) {
  const parts = (msg && msg.content) || [];
  if (parts.length === 0) return true;
  return !parts.some(
    (p) =>
      p &&
      ((p.type === "text" && typeof p.text === "string" && p.text.trim()) ||
        (p.type === "thinking" && typeof p.thinking === "string" && p.thinking.trim()) ||
        p.type === "toolCall")
  );
}

/** 只识别 Responses 上游明确报告的读流失败或其截断 JSON 表现。 */
function isRecoverableStreamError(message) {
  if (!message || message.stopReason !== "error") return false;
  if (message.api !== "openai-responses" && message.api !== "azure-openai-responses") return false;
  const value = message.errorMessage;
  const text = typeof value === "string" ? value : value && typeof value.message === "string" ? value.message : "";
  return RECOVERABLE_RESPONSES_STREAM_RE.test(text.trim());
}

/**
 * 判定一次 agent_end 是否需要桌面端自动恢复。
 * @param {object[]} messages agent_end 事件携带的本轮全部消息
 * @returns {{trigger: boolean, reason?: "empty"|"preamble"|"stream"}}
 */
function detectPrematureEnd(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return { trigger: false };

  let lastAssistant = null;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i] && messages[i].role === "assistant") {
      lastAssistant = messages[i];
      break;
    }
  }
  if (!lastAssistant) return { trigger: false };

  // Pi 自身会重试部分传输错误；桌面端只对 Responses API 上这两个高置信错误补齐恢复。
  if (lastAssistant.stopReason === "error") {
    return isRecoverableStreamError(lastAssistant)
      ? { trigger: true, reason: "stream" }
      : { trigger: false };
  }

  // aborted/length 都有明确语义，不自动干预；下面只处理「干净停止」。
  if (lastAssistant.stopReason !== "stop") return { trigger: false };
  // 最后一条带工具调用 = 正常工作流，绝不干预
  if (hasToolCall(lastAssistant)) return { trigger: false };

  // A. 完全空响应：几乎必然是传输/转换丢内容，无误判风险
  if (isEmptyAssistant(lastAssistant)) return { trigger: true, reason: "empty" };

  // B. 前言型伪结束：只在 resp_ 异常路由上启用，避免对正常短回复做语言学猜测。
  if (!hasResponsesId(lastAssistant)) return { trigger: false };

  // 整轮零工具调用 + 短文本 + 宣告要做某事 + 无结论措辞
  const runHasToolCalls = messages.some(
    (m) => m && (m.role === "toolResult" || (m.role === "assistant" && hasToolCall(m)))
  );
  if (runHasToolCalls) return { trigger: false };

  const text = textOf(lastAssistant).trim();
  if (!text || text.length > PREAMBLE_MAX_LEN) return { trigger: false };
  if (/[？?]\s*$/.test(text)) return { trigger: false }; // 在向用户提问澄清，等用户回答
  if (CONCLUSION_RE.test(text)) return { trigger: false };
  if (PREAMBLE_RE.test(text)) return { trigger: true, reason: "preamble" };

  return { trigger: false };
}

/**
 * 取本次应发送的续跑 prompt。
 * @param {"empty"|"preamble"|"stream"} reason
 * @param {number} attempt 已连续续跑次数（本次为第 attempt+1 次）
 */
function continuePrompt(reason, attempt) {
  if (attempt >= 1) return CONTINUE_PROMPTS.retry;
  return CONTINUE_PROMPTS[reason] || CONTINUE_PROMPTS.preamble;
}

function restartContinuePrompt() {
  return RESTART_CONTINUE_PROMPT;
}

/** 只有确实还有额度时才通知渲染层隐藏当前错误。 */
function canScheduleRecovery(verdict, attemptCount, maxAttempts = MAX_CONSECUTIVE) {
  return !!(verdict && verdict.trigger) && attemptCount < maxAttempts;
}

module.exports = {
  MAX_CONSECUTIVE,
  NOTICE_PREFIX,
  RESTART_NOTICE_PREFIX,
  LEGACY_NOTICE_PREFIX,
  CONTINUE_PROMPTS,
  RESTART_CONTINUE_PROMPT,
  isRecoverableStreamError,
  detectPrematureEnd,
  continuePrompt,
  restartContinuePrompt,
  canScheduleRecovery,
};
