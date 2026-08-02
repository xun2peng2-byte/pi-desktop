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

  return { getAssistantErrorText };
});
