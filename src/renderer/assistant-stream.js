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
      // 工具参数是逐段到达的 JSON 文本：原样累积，需要实时显示的地方（Artifact 面板）再宽松解析。
      case "toolcall_delta": {
        const part = Number.isInteger(index) && Array.isArray(message.content) ? message.content[index] : null;
        if (part && part.type === "toolCall" && typeof event.delta === "string") part.partialJson = (part.partialJson || "") + event.delta;
        break;
      }
      case "toolcall_checkpoint": {
        const part = Number.isInteger(index) && Array.isArray(message.content) ? message.content[index] : null;
        if (part && part.type === "toolCall" && typeof event.json === "string") part.partialJson = event.json;
        break;
      }
      case "toolcall_end":
        if (event.toolCall && Number.isInteger(index) && index >= 0) {
          if (!Array.isArray(message.content)) message.content = [];
          message.content[index] = event.toolCall;
        }
        break;
      case "image": {
        const img = event.image && typeof event.image === "object"
          ? { type: "image", ...event.image }
          : (typeof event.data === "string" && event.data
            ? { type: "image", data: event.data, mimeType: event.mimeType || "image/png" }
            : null);
        if (img && img.data) {
          if (!Array.isArray(message.content)) message.content = [];
          if (Number.isInteger(index) && index >= 0) message.content[index] = img;
          else message.content.push(img);
        }
        break;
      }
      default:
        break;
    }
    return message;
  }

  function applyBatch(message, events) {
    if (!message || !Array.isArray(events)) return message;
    for (let i = 0; i < events.length; i++) apply(message, events[i]);
    return message;
  }

  return { apply, applyBatch };
});
