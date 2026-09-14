"use strict";

// DeepSeek Harness 的 ACP 协议层：只做值解析与一次性会话列表探测，不含会话运行时。
// 逐会话的事件映射在 dsh-adapter.js，这里保持纯函数（可单测、无进程状态）。

const { spawn } = require("child_process");
const fs = require("fs");
const { StringDecoder } = require("string_decoder");
const { buildKernelLaunch, DSH_ACP_PROTOCOL_VERSION } = require("./agent-kernels");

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

/**
 * 独立探测：起一个临时 dsh ACP 进程列出该目录下的会话。
 * 用于把「在 dsh web 端建的会话」并进桌面端索引（它们没有本地历史镜像）。
 */
async function listDshSessions({ executable, cwd, env, timeoutMs = 15000, spawnFn = spawn, fsImpl = fs, platform = process.platform } = {}) {
  if (!executable) throw new Error("DeepSeek Harness CLI 路径为空");
  const launch = buildKernelLaunch({ id: "dsh", path: executable }, { platform, fsImpl });
  const proc = spawnFn(launch.executable, launch.args, {
    cwd,
    env: { ...process.env, ...(env || {}) },
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
    shell: false,
    windowsVerbatimArguments: launch.windowsVerbatimArguments === true,
  });
  const pending = new Map();
  const decoder = new StringDecoder("utf8");
  let buffer = "";
  let nextId = 1;
  proc.stdout.on("data", (chunk) => {
    buffer += decoder.write(chunk);
    let index;
    while ((index = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (!line) continue;
      let message;
      try { message = JSON.parse(line); } catch { continue; }
      const item = message.id != null ? pending.get(String(message.id)) : null;
      if (!item) continue;
      pending.delete(String(message.id));
      if (item.timer) clearTimeout(item.timer);
      if (message.error) item.reject(rpcError(message.error));
      else item.resolve(message.result || {});
    }
  });
  const call = (method, params) => new Promise((resolve, reject) => {
    const id = String(nextId++);
    const timer = setTimeout(() => {
      if (!pending.delete(id)) return;
      reject(new Error(`等待 dsh ${method} 响应超时`));
    }, timeoutMs);
    pending.set(id, { resolve, reject, timer });
    proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
  try {
    await call("initialize", {
      protocolVersion: DSH_ACP_PROTOCOL_VERSION,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
      clientInfo: { name: "PI Desktop", title: "PI Desktop", version: "1.5.16" },
    });
    const result = await call("session/list", cwd ? { cwd } : {});
    return (Array.isArray(result.sessions) ? result.sessions : []).map((session) => ({
      id: String(session.sessionId || session.id || ""),
      cwd: typeof session.cwd === "string" ? session.cwd : cwd || "",
      title: typeof session.title === "string" ? session.title : null,
      timestamp: typeof session.updatedAt === "string" ? session.updatedAt : null,
      mtime: Date.parse(session.updatedAt || "") || null,
    })).filter((session) => session.id);
  } finally {
    for (const item of pending.values()) {
      if (item.timer) clearTimeout(item.timer);
      item.reject(new Error("dsh session/list 已结束"));
    }
    pending.clear();
    try { proc.stdin.end(); } catch { /* ignore */ }
    try { proc.kill(); } catch { /* ignore */ }
  }
}


module.exports = {
  rpcError,
  bodyText,
  contentText,
  toolCallDescription,
  findToolCall,
  messageTextValue,
  parseModelValue,
  normalizeModelSelection,
  optionEntries,
  modelOptionToModels,
  listDshSessions,
};
