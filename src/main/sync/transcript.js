// 会话在网络上使用可移植的 Pi 记录。文件名、工作目录和外部 CLI 身份不取自远端。
"use strict";

const { createHash, randomUUID } = require("node:crypto");
const CONTENT = new Set(["message", "custom_message", "branch_summary", "compaction"]);
const FLAGS = new Set(["normal", "pinned", "archived"]);
const PI_VERSION = 3;
const digest = value => createHash("sha256").update(value).digest("hex");
const chatKey = id => "chat-" + digest(id);

/** 检查会话 ID，确保在 Pi 文件头中保持单行且可以跨设备稳定寻址。 */
function sessionId(value) {
  if (typeof value !== "string" || !value.trim() || /[\u0000-\u001f]/.test(value)) throw new Error("会话编号无效");
  return value;
}

/** 验证 JSONL 条目，不让第二个会话头、空行或损坏的消息进入可恢复记录。 */
function validEntry(entry) {
  if (!entry || typeof entry.type !== "string" || !entry.type || entry.type === "session") return false;
  if (entry.type === "message") return typeof entry.message?.role === "string";
  return true;
}

/** 规范化两端数据。只从已识别的顶层字段构建本机记录。 */
function transcript(data) {
  const id = sessionId(data.id);
  if (!Array.isArray(data.entries) || !data.entries.every(validEntry)) throw new Error("会话条目无效 " + id);
  if (!FLAGS.has(data.flag) || !Number.isFinite(data.modified) || !Number.isFinite(new Date(data.modified).getTime())) {
    throw new Error("会话状态或时间无效 " + id);
  }
  if (typeof data.timestamp !== "string" || !Number.isFinite(Date.parse(data.timestamp))) throw new Error("会话创建时间无效 " + id);
  return { id, timestamp: data.timestamp, entries: data.entries, flag: data.flag, modified: data.modified };
}

/** 将磁盘 JSONL 解析成可移植内容，空会话不会被传播；不完整写入会明确报错。 */
function parseChat(text, flag, modified) {
  const [line, ...lines] = text.split(/\r?\n/).filter(Boolean);
  if (!line) return null;
  const head = JSON.parse(line);
  if (head.type !== "session") throw new Error("会话缺少有效文件头");
  const entries = lines.map(value => JSON.parse(value));
  if (!entries.some(entry => CONTENT.has(entry.type))) return null;
  const data = transcript({ id: head.id, timestamp: head.timestamp, entries, flag, modified });
  return { data, head };
}

/** 校验远端会话与清单键一致；忽略传入的本机路径和内核元数据。 */
function remoteChat(key, source) {
  const data = transcript(source);
  if (key !== chatKey(data.id) || !data.entries.some(entry => CONTENT.has(entry.type))) {
    throw new Error("远端会话与清单不一致");
  }
  return data;
}

/** 生成 Pi JSONL。新副本总是落在本机的无项目目录，已有 Pi 会话沿用本机工作目录。 */
function serializeChat(data, cwd) {
  const header = { type: "session", version: PI_VERSION, id: data.id, timestamp: data.timestamp, cwd };
  return [header, ...data.entries].map(value => JSON.stringify(value) + "\n").join("");
}

/** 冲突副本有独立会话 ID 和醒目的自定义名称，保留原来的消息树。 */
function conflictCopy(data) {
  const name = data.entries.findLast(item => item.type === "session_info" && item.name)?.name;
  const info = {
    type: "session_info", id: randomUUID(), parentId: data.entries.at(-1).id ?? null,
    name: (name || "会话") + "（同步冲突副本）", timestamp: new Date().toISOString(),
  };
  return { ...data, id: randomUUID(), entries: [...data.entries, info] };
}

/** 排除各平台精度不同的本机文件时间，保留置顶与归档状态参与版本比较。 */
function dataHash(data) {
  if (data === null) return null;
  return digest(JSON.stringify(data.entries ? { ...data, modified: undefined } : data));
}

module.exports = { chatKey, parseChat, remoteChat, serializeChat, conflictCopy, dataHash };
