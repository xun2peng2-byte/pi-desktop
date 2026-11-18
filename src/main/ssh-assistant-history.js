"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const SESSION_FILENAME = /^[0-9a-f]{20}\.jsonl$/;
const TITLE_READ_BYTES = 64 * 1024;
const MAX_TITLE_CHARS = 120;
const MAX_RESULT_CHARS = 30000;

function historyDirectory(root, connection) {
  const identity = [connection.id, connection.host, connection.port, connection.username, connection.jumpHostId || ""];
  const key = crypto.createHash("sha256").update(JSON.stringify(identity)).digest("hex");
  return path.join(root, key);
}

function extractText(message) {
  if (typeof message?.content === "string") return message.content;
  if (!Array.isArray(message?.content)) return "";
  return message.content.filter((part) => part?.type === "text").map((part) => part.text || "").join("");
}

function titleFromFile(file) {
  const buffer = Buffer.alloc(TITLE_READ_BYTES);
  const fd = fs.openSync(file, "r");
  try {
    const bytes = fs.readSync(fd, buffer);
    for (const line of buffer.toString("utf8", 0, bytes).split("\n").slice(0, -1)) {
      const { message } = JSON.parse(line);
      if (message?.role === "user") return extractText(message).split("\n")[0].slice(0, MAX_TITLE_CHARS);
    }
    return "";
  } finally {
    fs.closeSync(fd);
  }
}

function listConversations(directory, activeFiles) {
  let entries;
  try {
    entries = fs.readdirSync(directory, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
  const conversations = [];
  for (const entry of entries) {
    if (!entry.isFile() || !SESSION_FILENAME.test(entry.name)) continue;
    const file = path.join(directory, entry.name);
    if (activeFiles.has(file)) continue;
    const { size, mtimeMs } = fs.statSync(file);
    if (size) conversations.push({ id: entry.name, file, updatedAt: mtimeMs });
  }
  return conversations.sort((a, b) => b.updatedAt - a.updatedAt);
}

function toolEndEvent({ toolCallId, toolName, isError, result }) {
  const content = Array.isArray(result?.content) ? result.content : [];
  const output = content.filter((part) => part?.type === "text").map((part) => part.text || "").join("\n");
  return {
    type: "tool_end",
    toolCallId,
    toolName,
    isError: !!isError,
    text: output.length > MAX_RESULT_CHARS ? `${output.slice(0, MAX_RESULT_CHARS)}\n…` : output,
    details: result?.details || null,
  };
}

function readConversation(file) {
  const events = [];
  // Pi 按行追加。进程退出时最后一行可能尚未写完。
  const lines = fs.readFileSync(file, "utf8").split("\n").slice(0, -1);
  for (const line of lines) {
    const { message } = JSON.parse(line);
    if (message?.role === "user") {
      events.push({ type: "user", text: extractText(message) });
    } else if (message?.role === "assistant") {
      if (message.errorMessage && message.stopReason !== "aborted") events.push({ type: "error", error: message.errorMessage });
      events.push({ type: "message_end", text: extractText(message) });
      for (const call of message.content.filter((part) => part.type === "toolCall")) {
        events.push({ type: "tool_start", toolCallId: call.id, toolName: call.name, args: call.arguments });
      }
    } else if (message?.role === "toolResult") {
      events.push(toolEndEvent({ ...message, result: message }));
    }
  }
  events.push({ type: "busy", busy: false });
  return events;
}

function prepareConversation(file) {
  // 空文件由 Pi 初始化。这样第一条用户消息在等待回复时也会写入。
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.closeSync(fs.openSync(file, "a", 0o600));
}

module.exports = { historyDirectory, titleFromFile, listConversations, extractText, toolEndEvent, readConversation, prepareConversation };
