"use strict";

// Electron 和独立 Node 的 V8 二进制序列化版本不同；所有对象加标签避免与数据库值碰撞。
function encode(value) {
  if (value === undefined) return { kind: "undefined" };
  if (value instanceof Date) return { kind: "date", value: value.toISOString() };
  if (Buffer.isBuffer(value)) return { kind: "buffer", value: value.toString("base64") };
  if (typeof value === "bigint") return { kind: "bigint", value: String(value) };
  if (typeof value === "number" && !Number.isFinite(value)) return { kind: "number", value: String(value) };
  if (Array.isArray(value)) return value.map(encode);
  if (value && typeof value === "object") return { kind: "object", value: Object.entries(value).map(([key, item]) => [key, encode(item)]) };
  return value;
}

function decode(value) {
  if (Array.isArray(value)) return value.map(decode);
  if (!value || typeof value !== "object") return value;
  switch (value.kind) {
    case "undefined": return undefined;
    case "date": return new Date(value.value);
    case "buffer": return Buffer.from(value.value, "base64");
    case "bigint": return BigInt(value.value);
    case "number": return Number(value.value);
    case "object": return Object.fromEntries(value.value.map(([key, item]) => [key, decode(item)]));
    default: throw new Error("无效的 Oracle IPC 数据类型");
  }
}

module.exports = { encode, decode };
