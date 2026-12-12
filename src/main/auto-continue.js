// 只对空响应和明确的 Responses 读流失败自动续跑，不按回答措辞猜测意图。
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

const RECOVERABLE_RESPONSES_STREAM_RE = /(?:^|:\s*)(?:stream_read_error|unexpected end of json input)$/i;

/** 工具调用、图片、组件等结构化内容也是有效响应。 */
function isEmptyAssistant({ content }) {
  if (typeof content === "string") return !content.trim();
  if (content == null) return true;
  return Array.isArray(content) && content.every((part) => {
    if (!part) return true;
    if (part.type === "text") return !String(part.text ?? "").trim();
    if (part.type === "thinking") return !part.redacted && !String(part.thinking ?? "").trim();
    return false;
  });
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
 * @returns {{trigger: boolean, reason?: "empty"|"stream"}}
 */
function detectPrematureEnd(messages) {
  if (!Array.isArray(messages)) return { trigger: false };
  const last = messages.findLast((message) => message?.role === "assistant");
  if (isRecoverableStreamError(last)) return { trigger: true, reason: "stream" };
  if (last?.stopReason === "stop" && isEmptyAssistant(last)) return { trigger: true, reason: "empty" };
  return { trigger: false };
}

/**
 * 取本次应发送的续跑 prompt。
 * @param {"empty"|"stream"} reason
 * @param {number} attempt 已连续续跑次数（本次为第 attempt+1 次）
 */
function continuePrompt(reason, attempt) {
  if (attempt >= 1) return CONTINUE_PROMPTS.retry;
  return CONTINUE_PROMPTS[reason];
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
