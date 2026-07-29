// 自动续跑判定：识别「模型/网关假装结束」的伪收尾。
//
// 背景：某些网关（ctaigw 电信网关为代表）对 openai-completions 请求偶发返回
// Responses API 格式转换来的结果（responseId 以 resp_ 开头），转换过程会丢失
// 工具调用——模型实际输出了 tool_call，传到 pi 时只剩一句「我先来了解一下…」
// 甚至完全为空。pi 内核看到 stopReason=stop 且无工具调用，认为任务正常完成，
// 于是 agent_settled，用户看到的就是「对话毫无预兆地中断」。
//
// 本模块是纯判定逻辑（无依赖、可单测）：输入一次 agent_end 的 messages，
// 判断这是不是一次「伪结束」。触发后主进程会自动补发一条续跑 prompt。
"use strict";

/** 连续自动续跑上限：超过后放弃（网关持续异常时避免死循环刷 API）。 */
const MAX_CONSECUTIVE = 2;

/** 自动续跑 prompt 的统一前缀；渲染进程据此把它渲染成系统提示而非用户气泡。 */
const NOTICE_PREFIX = "（系统自动发送：";

const CONTINUE_PROMPTS = {
  empty:
    NOTICE_PREFIX +
    "你的上一条回复内容完全为空，可能是网络波动导致输出丢失。请继续完成刚才的工作，直接调用工具执行，不要只回复文字。）",
  preamble:
    NOTICE_PREFIX +
    "你的上一条回复只描述了计划就中断了（工具调用可能在网关传输中丢失）。请立即开始实际执行，直接调用工具，不要再只描述计划。）",
  retry:
    NOTICE_PREFIX +
    "回复再次中断。请直接调用工具开始执行，全程不要只输出文字计划；如果上一条回复实际已完成，请明确说明「任务已完成」并总结结果。）",
};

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

/**
 * 判定一次 agent_end 是否为伪结束。
 * @param {object[]} messages agent_end 事件携带的本轮全部消息
 * @returns {{trigger: boolean, reason?: "empty"|"preamble"}}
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

  // 只兜底「干净停止」：error/aborted/length 都有各自的既有处理或用户意图
  if (lastAssistant.stopReason !== "stop") return { trigger: false };
  // 最后一条带工具调用 = 正常工作流，绝不干预
  if (hasToolCall(lastAssistant)) return { trigger: false };

  // A. 完全空响应：几乎必然是传输/转换丢内容，无误判风险
  if (isEmptyAssistant(lastAssistant)) return { trigger: true, reason: "empty" };

  // B. 前言型伪结束：整轮零工具调用 + 短文本 + 宣告要做某事 + 无结论措辞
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
 * @param {"empty"|"preamble"} reason
 * @param {number} attempt 已连续续跑次数（本次为第 attempt+1 次）
 */
function continuePrompt(reason, attempt) {
  if (attempt >= 1) return CONTINUE_PROMPTS.retry;
  return CONTINUE_PROMPTS[reason] || CONTINUE_PROMPTS.preamble;
}

module.exports = {
  MAX_CONSECUTIVE,
  NOTICE_PREFIX,
  CONTINUE_PROMPTS,
  detectPrematureEnd,
  continuePrompt,
};
