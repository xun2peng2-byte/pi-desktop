"use strict";

// DeepSeek Harness 的 ACP 协议层：只做值解析，不含会话运行时。
// 逐会话的事件映射在 dsh-adapter.js，这里保持纯函数（可单测、无进程状态）。

function rpcError(error) {
  const message = error && (error.message || (error.data && error.data.message)) || "dsh 请求失败";
  const result = new Error(String(message));
  if (error && error.code != null) result.code = error.code;
  return result;
}

function bodyText(content) {
  if (!content) return "";
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map(bodyText).join("");
  if (typeof content.text === "string") return content.text;
  if (content.content) return bodyText(content.content);
  return "";
}

function contentText(content) {
  if (!content) return "";
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map(contentText).filter(Boolean).join("\n");
  if (content.type === "text" && typeof content.text === "string") return content.text;
  if (content.content) return contentText(content.content);
  return "";
}

function contentImages(content) {
  if (!content) return [];
  if (Array.isArray(content)) return content.flatMap(contentImages);
  if (content.type === "image") return [{ type: "image", data: content.data, mimeType: content.mimeType }];
  return content.content ? contentImages(content.content) : [];
}

const IMAGE_MEDIA_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

function promptImages(images) {
  if (images == null) return [];
  if (!Array.isArray(images)) throw new TypeError("DSH 图片附件必须是数组");
  return images.map((image) => {
    const inline = typeof image?.data === "string" && image.data.match(/^data:([^;]+);base64,(.*)$/);
    const data = inline ? inline[2] : image?.data;
    const mimeType = inline ? inline[1] : image?.mimeType;
    if (!IMAGE_MEDIA_TYPES.has(mimeType)) throw new TypeError("DSH 图片附件需要 PNG、JPEG、WebP 或 GIF");
    if (typeof data !== "string" || !data || Buffer.from(data, "base64").toString("base64") !== data) {
      throw new TypeError("DSH 图片附件需要有效的 base64 数据");
    }
    return { type: "image", data, mimeType };
  });
}

function toolCallDescription(toolCall) {
  if (!toolCall || typeof toolCall !== "object") return "DeepSeek Harness 想要执行一个工作区操作。";
  const title = String(toolCall.title || toolCall.kind || "工具");
  const input = toolCall.rawInput && typeof toolCall.rawInput === "object" ? toolCall.rawInput : null;
  const command = input && typeof input.command === "string" ? input.command : "";
  const target = input && typeof input.path === "string" ? input.path : "";
  const detail = command || target;
  return detail ? `DeepSeek Harness 想要执行 ${title}：\n\n${detail}` : `DeepSeek Harness 想要执行 ${title}。`;
}

function findToolCall(messages, toolCallId) {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (!message || message.role !== "assistant" || !Array.isArray(message.content)) continue;
    const part = message.content.find((item) => item && item.type === "toolCall" && item.id === toolCallId);
    if (part) return part;
  }
  return null;
}

function messageTextValue(message) {
  const content = message && message.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.filter((part) => part && part.type === "text").map((part) => part.text || "").join("\n");
  return "";
}

function parseModelValue(value) {
  const raw = String(value || "").trim();
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed) || parsed.length < 2) return null;
    return { provider: String(parsed[0]), id: String(parsed[1]), name: String(parsed[1]), reasoning: true };
  } catch {
    // 有些配置只给模型名
    return { provider: "", id: raw, name: raw, reasoning: true };
  }
}

function normalizeModelSelection(model) {
  const provider = typeof model.provider === "string" ? model.provider : "";
  return {
    id: String(model.id),
    name: String(model.name || model.id),
    provider,
    reasoning: model.reasoning !== false,
  };
}

function optionEntries(option) {
  const entries = [];
  for (const item of Array.isArray(option && option.options) ? option.options : []) {
    if (!item || typeof item !== "object") continue;
    if (Array.isArray(item.options)) {
      // 分组形式：group 是 provider id，name 是给人看的分组名（如 deepseek-official / DeepSeek）
      const group = String(item.group || item.name || "");
      const groupName = String(item.name || group);
      for (const child of item.options) {
        entries.push({ group, groupName, value: String(child.value || ""), name: String(child.name || child.value || "") });
      }
    } else if (item.value != null) {
      entries.push({ group: "", groupName: "", value: String(item.value), name: String(item.name || item.value) });
    }
  }
  return entries;
}

function modelOptionToModels(option) {
  const models = [];
  for (const entry of optionEntries(option)) {
    const parsed = parseModelValue(entry.value);
    if (!parsed) continue;
    models.push({
      id: parsed.id,
      name: entry.name || parsed.name,
      provider: entry.group || parsed.provider,
      providerName: entry.groupName || "",
      reasoning: true,
    });
  }
  return models;
}

module.exports = {
  rpcError,
  bodyText,
  contentText,
  contentImages,
  promptImages,
  toolCallDescription,
  findToolCall,
  messageTextValue,
  parseModelValue,
  normalizeModelSelection,
  optionEntries,
  modelOptionToModels,
};
