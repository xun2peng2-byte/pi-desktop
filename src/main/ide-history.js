"use strict";

const { safeToolArgs, safeToolOutput } = require("./ide-bridge-protocol");

function normalizeHistoryMessage(message) {
  if (!message) return [];
  if (message.role === "toolResult") {
    return [{
      role: "tool_end", type: "tool_end", toolCallId: message.toolCallId || null,
      toolName: message.toolName || "tool", name: message.toolName || "tool", args: {},
      output: safeToolOutput(message), isError: !!message.isError, collapsed: true, completed: true,
      timestamp: message.timestamp || null,
    }];
  }
  if (message.role === "bashExecution") {
    return [{
      role: "tool_end", type: "tool_end", toolCallId: message.toolCallId || null,
      toolName: "bash", name: "bash", args: safeToolArgs({ command: message.command || "" }),
      output: safeToolOutput(message.output || ""),
      isError: !!message.cancelled || (message.exitCode != null && message.exitCode !== 0),
      collapsed: true, completed: true, timestamp: message.timestamp || null,
    }];
  }
  if (message.role === "assistant") {
    const calls = Array.isArray(message.content) ? message.content.filter((part) => part && part.type === "toolCall") : [];
    const output = calls.map((call) => ({
      role: "tool_start", type: "tool_start", toolCallId: call.id || null,
      toolName: call.name || "tool", name: call.name || "tool",
      args: safeToolArgs(call.arguments || call.args || {}), output: "", isError: false,
      collapsed: true, completed: false, timestamp: message.timestamp || null,
    }));
    const text = Array.isArray(message.content)
      ? message.content.filter((part) => part && part.type === "text").map((part) => part.text || "").join("\n")
      : typeof message.content === "string" ? message.content : "";
    if (text.trim()) output.push({ role: "assistant", type: "assistant", text, timestamp: message.timestamp || null });
    return output;
  }
  if (!["user", "compactionSummary", "branchSummary"].includes(message.role)) return [];
  const content = Array.isArray(message.content)
    ? message.content.filter((part) => part && part.type === "text").map((part) => part.text || "").join("\n")
    : typeof message.content === "string" ? message.content : "";
  const text = message.role === "compactionSummary" || message.role === "branchSummary"
    ? String(message.summary || "") : content;
  if (!text.trim()) return [];
  return [{
    role: message.role === "user" ? "user" : "summary",
    type: message.role === "user" ? "user" : "summary", text,
    timestamp: message.timestamp || null,
  }];
}

function ideHistoryMessages(messages) {
  const source = Array.isArray(messages) ? messages.flatMap(normalizeHistoryMessage) : normalizeHistoryMessage(messages);
  const output = [];
  const byId = new Map();
  const pending = [];
  for (const item of source) {
    if (item.role === "tool_start") {
      const paired = {
        ...item,
        role: "tool",
        type: "tool",
        completed: false,
        toolStart: true,
        toolEnd: false,
      };
      output.push(paired);
      pending.push(paired);
      if (paired.toolCallId) byId.set(paired.toolCallId, paired);
      continue;
    }
    if (item.role === "tool_end") {
      const paired = (item.toolCallId && byId.get(item.toolCallId))
        || pending.slice().reverse().find((candidate) => !candidate.completed);
      if (paired) {
        paired.toolEnd = true;
        paired.completed = true;
        paired.output = item.output || paired.output || "";
        paired.isError = !!item.isError;
        if (!paired.toolCallId && item.toolCallId) paired.toolCallId = item.toolCallId;
        if ((!paired.toolName || paired.toolName === "tool") && item.toolName) {
          paired.toolName = item.toolName;
          paired.name = item.name || item.toolName;
        }
      } else {
        output.push({
          ...item,
          role: "tool",
          type: "tool",
          completed: true,
          toolStart: false,
          toolEnd: true,
        });
      }
      continue;
    }
    output.push(item);
  }
  return output;
}

module.exports = { ideHistoryMessages, normalizeHistoryMessage };
