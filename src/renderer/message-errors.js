"use strict";

(function exposeMessageErrors(root, factory) {
  const api = factory();
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  if (root) root.PiMessageErrors = api;
})(typeof window !== "undefined" ? window : globalThis, () => {
  function getAssistantErrorText(message) {
    const value = message && message.errorMessage;
    if (typeof value === "string" && value.trim()) return value.trim();
    if (value && typeof value.message === "string" && value.message.trim()) return value.message.trim();
    return "未知错误";
  }

  function explain(value) {
    const raw = getAssistantErrorText({ errorMessage: value });
    if (/\b(?:429|rate.?limit|too many requests|quota exceeded)\b/i.test(raw)) {
      return { text: `请求过于频繁，请稍后继续。\n${raw}`, action: "continue", label: "继续" };
    }
    if (/\b(?:401|unauthori[sz]ed|invalid api.?key|authentication failed)\b/i.test(raw)) {
      return { text: `认证失败，请检查供应商凭据。\n${raw}`, action: "settings", label: "打开供应商设置" };
    }
    if (/context (?:window|length)|context_length_exceeded|maximum context|上下文.*(?:超|满)/i.test(raw)) {
      return { text: `上下文已超限，压缩后可尝试继续。\n${raw}`, action: "compact", label: "压缩后继续" };
    }
    if (/network|fetch failed|econnreset|etimedout|enotfound|connection (?:error|refused)|timeout/i.test(raw)) {
      return { text: `网络连接异常，请检查网络后继续。\n${raw}`, action: "continue", label: "继续" };
    }
    return { text: raw, action: "continue", label: "继续" };
  }

  return { getAssistantErrorText, explain };
});
