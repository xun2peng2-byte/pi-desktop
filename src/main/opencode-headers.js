"use strict";

// ---------------------------------------------------------------------------
// OpenCode 会话请求头：opencode.ai 要求所有请求携带 x-opencode-session
// （同一会话用稳定 id，便于服务端做会话亲和/缓存优化；2026-09-06 起缺头可能报错）。
// 主对话链路已由 vendor/pi 自动发送（见 provider-attribution.js）；这里覆盖
// Electron 主进程的直连请求：识图、Key 校验、模型发现。
// ---------------------------------------------------------------------------

const crypto = require("crypto");

const OPENCODE_HOST = "opencode.ai";
const OPENCODE_SESSION_HEADER = "x-opencode-session";
const OPENCODE_CLIENT_HEADER = "x-opencode-client";
const OPENCODE_CLIENT_VALUE = "pi-desktop";
// 无会话上下文时的兜底（Key 校验/模型发现等非会话请求）：保证头存在即可。
const OPENCODE_FALLBACK_SESSION_ID = "pi-desktop";

function isOpenCodeUrl(url) {
  try {
    return new URL(String(url)).hostname === OPENCODE_HOST;
  } catch {
    return false;
  }
}

/**
 * 会话 id：优先用 pi 真实会话 id（与主对话链路一致），否则由会话文件路径
 * 哈希派生（同一会话稳定），都没有时用兜底常量（保证头存在）。
 */
function resolveOpenCodeSessionId({ sessionId, sessionKey } = {}) {
  const clean = typeof sessionId === "string" ? sessionId.trim() : "";
  if (clean) return clean;
  const key = typeof sessionKey === "string" ? sessionKey.trim() : "";
  if (key) return crypto.createHash("sha256").update(key).digest("hex").slice(0, 32);
  return OPENCODE_FALLBACK_SESSION_ID;
}

/**
 * 给发往 opencode.ai 的请求补会话头；非 opencode 地址原样返回。
 * 已有同名头（大小写不限，用户显式配置）时不覆盖。
 */
function withOpenCodeSessionHeaders(url, headers = {}, options = {}) {
  if (!isOpenCodeUrl(url)) return headers;
  const present = new Set(Object.keys(headers).map((name) => name.toLowerCase()));
  const out = { ...headers };
  if (!present.has(OPENCODE_SESSION_HEADER)) {
    out[OPENCODE_SESSION_HEADER] = resolveOpenCodeSessionId(options);
  }
  if (!present.has(OPENCODE_CLIENT_HEADER)) out[OPENCODE_CLIENT_HEADER] = OPENCODE_CLIENT_VALUE;
  return out;
}

module.exports = {
  OPENCODE_HOST,
  OPENCODE_SESSION_HEADER,
  OPENCODE_CLIENT_HEADER,
  OPENCODE_CLIENT_VALUE,
  isOpenCodeUrl,
  resolveOpenCodeSessionId,
  withOpenCodeSessionHeaders,
};
