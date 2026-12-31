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
    if (/no api key found|missing api key|no model selected/i.test(raw)) {
      return { text: "请先登录订阅账号或填写服务商提供的 API Key，然后重新发送。", action: "settings", label: "连接模型" };
    }
    if (/\b(?:429|rate.?limit|too many requests|quota exceeded)\b/i.test(raw)) {
      return { text: `请求过于频繁，请稍后继续。\n${raw}`, action: "continue", label: "继续" };
    }
    if (/\b(?:401|unauthori[sz]ed|invalid api.?key|authentication failed)\b/i.test(raw)) {
      return { text: `认证失败，请检查供应商凭据。\n${raw}`, action: "settings", label: "打开供应商设置" };
    }
    if (/\b(?:403|forbidden|insufficient_quota|insufficient balance|billing|余额不足|欠费)\b/i.test(raw)) {
      return { text: `账户权限或余额不足，请检查供应商配置。\n${raw}`, action: "settings", label: "打开供应商设置" };
    }
    if (/\b(?:404|model_not_found|model not found|not supported|unsupported model|does not support)\b|模型不可用|不支持/i.test(raw)) {
      return { text: `当前模型不可用或不支持该能力，请切换模型后重试。\n${raw}`, action: "model", label: "切换模型" };
    }
    if (/context (?:window|length)|context_length_exceeded|maximum context|上下文.*(?:超|满)/i.test(raw)) {
      return { text: `上下文已超限，压缩后可尝试继续。\n${raw}`, action: "compact", label: "压缩后继续" };
    }
    if (/\b(?:502|503|504|529|overloaded|service unavailable|bad gateway)\b|过载|繁忙/i.test(raw)) {
      return { text: `模型服务暂时繁忙，请稍后重试。\n${raw}`, action: "continue", label: "重试" };
    }
    if (/proxy|代理|cert|certificate|tls/i.test(raw)) {
      return { text: `代理或证书异常，请检查网络与系统代理设置。\n${raw}`, action: "general-settings", label: "打开网络设置" };
    }
    if (/network|fetch failed|econnreset|etimedout|enotfound|connection (?:error|refused)|timeout/i.test(raw)) {
      return { text: `网络连接异常，请检查网络后继续。\n${raw}`, action: "continue", label: "继续" };
    }
    return { text: raw, action: "continue", label: "继续" };
  }

  function presentation(value) {
    const raw = getAssistantErrorText({ errorMessage: value });
    const info = explain(raw);
    const known = info.text !== raw;
    return { ...info, text: known ? info.text.split("\n")[0] : raw.length > 100 || raw.includes("\n") ? "模型请求失败，请查看错误详情。" : raw,
      details: known || raw.length > 100 || raw.includes("\n") ? raw : "" };
  }

  return { getAssistantErrorText, explain, presentation };
});
