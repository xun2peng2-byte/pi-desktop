"use strict";

(function initAssistantStream(root, factory) {
  const api = factory();
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  if (root) root.AssistantStream = api;
})(typeof window !== "undefined" ? window : null, function createAssistantStream() {
  function contentPart(message, contentIndex, type, valueKey) {
    if (!message || !Number.isInteger(contentIndex) || contentIndex < 0) return null;
    if (!Array.isArray(message.content)) message.content = [];
    let part = message.content[contentIndex];
    if (!part || part.type !== type) {
      part = { type, [valueKey]: "" };
      message.content[contentIndex] = part;
    }
    return part;
  }

  function apply(message, event) {
    if (!message || !event) return message;
    const index = event.contentIndex;

    switch (event.type) {
      case "text_start":
        contentPart(message, index, "text", "text");
        break;
      case "text_delta": {
        const part = contentPart(message, index, "text", "text");
        if (part && typeof event.delta === "string") part.text += event.delta;
        break;
      }
      case "text_end": {
        const part = contentPart(message, index, "text", "text");
        if (part && typeof event.content === "string") part.text = event.content;
        if (part && event.contentSignature !== undefined) part.textSignature = event.contentSignature;
        break;
      }
      case "thinking_start":
        contentPart(message, index, "thinking", "thinking");
        break;
      case "thinking_delta": {
        const part = contentPart(message, index, "thinking", "thinking");
        if (part && typeof event.delta === "string") part.thinking += event.delta;
        break;
      }
      case "thinking_end": {
        const part = contentPart(message, index, "thinking", "thinking");
        if (part && typeof event.content === "string") part.thinking = event.content;
        if (part && event.contentSignature !== undefined) part.thinkingSignature = event.contentSignature;
        if (part && event.redacted !== undefined) part.redacted = event.redacted;
        break;
      }
      case "toolcall_start":
        if (Number.isInteger(index) && index >= 0) {
          if (!Array.isArray(message.content)) message.content = [];
          message.content[index] = {
            type: "toolCall",
            id: event.id || "",
            name: event.toolName || "",
            arguments: {},
          };
        }
        break;
      case "toolcall_end":
        if (event.toolCall && Number.isInteger(index) && index >= 0) {
          if (!Array.isArray(message.content)) message.content = [];
          message.content[index] = event.toolCall;
        }
        break;
      default:
        break;
    }
    return message;
  }

  return { apply };
});
