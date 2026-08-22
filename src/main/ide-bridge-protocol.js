"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { collectChangedFiles } = require("../renderer/turn-summary");

const PROTOCOL_VERSION = 1;
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const MAX_EVENT_QUEUE = 256;
const MAX_EVENT_QUEUE_BYTES = 1024 * 1024;
const MAX_NAVIGATION_QUEUE = 128;
const MAX_DIFF_BYTES = 64 * 1024;
const MAX_TOOL_TEXT = 12 * 1024;
const REDACTED_TOOL_VALUE = "[已隐藏]";
// The optional separator also matches camelCase names such as clientSecret and apiKey.
const SENSITIVE_KEY = /(password|passwd|passphrase|secret|token|authorization|auth[-_]?token|authToken|api[-_]?key|apiKey|access[-_]?token|accessToken|private[-_]?key|privateKey|client[-_]?secret|clientSecret|refresh[-_]?token|refreshToken|session[-_]?token|sessionToken|credential)/i;
const TOOL_OUTPUT_ASSIGNMENT = /(\b(?:password|passwd|passphrase|secret|token|authorization|auth[-_]?token|authToken|api[-_]?key|apiKey|access[-_]?token|accessToken|private[-_]?key|privateKey|client[-_]?secret|clientSecret|refresh[-_]?token|refreshToken|session[-_]?token|sessionToken|credential)\b\s*)([:=]\s*)(Bearer\s+)?("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s"'`,;}&\]]+)/gi;
const TOOL_OUTPUT_FLAG = /(--?(?:password|passwd|passphrase|secret|token|authorization|auth[-_]?token|authToken|api[-_]?key|apiKey|access[-_]?token|accessToken|private[-_]?key|privateKey|client[-_]?secret|clientSecret|refresh[-_]?token|refreshToken|session[-_]?token|sessionToken|credential)(?:=|\s+))(Bearer\s+)?("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s"'`,;}&\]]+)/gi;
const TOOL_OUTPUT_BEARER = /\b(Bearer\s+)([A-Za-z0-9._~+/=-]+)/gi;
const TOOL_OUTPUT_TOKEN = /\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9_]{16,}|glpat-[A-Za-z0-9_-]{16,}|xox[baprs]-[A-Za-z0-9-]{16,})\b/g;

function errorMessage(error) {
  return String(error && error.message ? error.message : error || "未知错误");
}

function truncateToolText(value) {
  const text = typeof value === "string" ? value : String(value ?? "");
  return text.length > MAX_TOOL_TEXT ? `${text.slice(0, MAX_TOOL_TEXT)}\n…（输出已截断）` : text;
}

function redactCapturedValue(value) {
  const quote = value && value[0];
  return quote === '"' || quote === "'" ? `${quote}${REDACTED_TOOL_VALUE}${quote}` : REDACTED_TOOL_VALUE;
}

function redactToolText(value) {
  return String(value ?? "")
    .replace(TOOL_OUTPUT_ASSIGNMENT, (_match, key, separator, scheme, captured) => `${key}${separator}${scheme || ""}${redactCapturedValue(captured)}`)
    .replace(TOOL_OUTPUT_FLAG, (_match, prefix, scheme, captured) => `${prefix}${scheme || ""}${redactCapturedValue(captured)}`)
    .replace(TOOL_OUTPUT_BEARER, (_match, prefix) => `${prefix}${REDACTED_TOOL_VALUE}`)
    .replace(TOOL_OUTPUT_TOKEN, REDACTED_TOOL_VALUE);
}

function safeToolValue(value, depth = 0) {
  if (value == null || typeof value === "boolean" || typeof value === "number") return value;
  if (typeof value === "string") return truncateToolText(redactToolText(value));
  if (depth >= 4) return "[已省略]";
  if (Array.isArray(value)) return value.slice(0, 80).map((item) => safeToolValue(item, depth + 1));
  if (typeof value === "object") {
    const output = {};
    for (const [key, item] of Object.entries(value).slice(0, 120)) {
      output[key] = SENSITIVE_KEY.test(key) ? "[已隐藏]" : safeToolValue(item, depth + 1);
    }
    return output;
  }
  return String(value);
}

function safeToolArgs(args) {
  const value = safeToolValue(args || {});
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function toolOutputText(result) {
  if (typeof result === "string") return result;
  if (!result || typeof result !== "object") return "";
  if (typeof result.output === "string") return result.output;
  if (typeof result.result === "string") return result.result;
  if (Array.isArray(result.content)) {
    return result.content
      .filter((part) => part && part.type === "text")
      .map((part) => part.text || "")
      .join("\n");
  }
  return "";
}

function safeToolOutput(result) {
  return truncateToolText(redactToolText(toolOutputText(result)));
}

function json(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(text),
    "Cache-Control": "no-store",
  });
  res.end(text);
}

function inside(root, target) {
  const relative = path.relative(root, target);
  return relative === "" || (relative && !relative.startsWith("..") && !path.isAbsolute(relative));
}

function projectPath(root, value) {
  if (typeof root !== "string" || !root.trim()) throw new TypeError("项目目录无效");
  if (typeof value !== "string" || !value.trim()) throw new TypeError("文件路径无效");
  const projectRoot = fs.realpathSync(path.resolve(root));
  const targetPath = path.resolve(projectRoot, value);
  const target = fs.existsSync(targetPath) ? fs.realpathSync(targetPath) : targetPath;
  if (!inside(projectRoot, target)) throw new TypeError("文件路径必须位于项目目录内");
  return { projectRoot, target, relativePath: path.relative(projectRoot, target).replace(/\\/g, "/") };
}

function validProjectRoot(root) {
  if (typeof root !== "string" || !root.trim()) throw new TypeError("项目目录无效");
  const resolved = fs.realpathSync(path.resolve(root));
  const stat = fs.statSync(resolved);
  if (!stat.isDirectory()) throw new TypeError("项目目录不是文件夹");
  return resolved;
}

function samePath(left, right, fsImpl = fs) {
  const normalize = (value) => {
    const resolved = path.resolve(String(value)).replace(/[\\/]+$/, "");
    let canonical = resolved;
    try { canonical = fsImpl.realpathSync(resolved); } catch { /* 目标可能是尚未落盘的新会话。 */ }
    return process.platform === "win32" ? canonical.toLowerCase() : canonical;
  };
  return normalize(left) === normalize(right);
}

function navigationPayload(input) {
  const projectRoot = validProjectRoot(input && input.projectRoot);
  const file = projectPath(projectRoot, input && (input.filePath || input.path));
  const line = Number(input && (input.line || input.startLine || 1));
  const endLine = Number(input && (input.endLine || line));
  if (!Number.isInteger(line) || line < 1 || !Number.isInteger(endLine) || endLine < line) {
    throw new TypeError("代码行号无效");
  }
  return {
    id: crypto.randomUUID(),
    projectRoot,
    filePath: file.target,
    relativePath: file.relativePath,
    line,
    endLine,
    column: Number.isInteger(input && input.column) && input.column >= 1 ? input.column : 1,
    reason: typeof (input && input.reason) === "string" ? input.reason : "",
  };
}

async function readBody(req) {
  const length = Number(req.headers["content-length"] || 0);
  if (length > MAX_BODY_BYTES) throw new Error("请求内容过大");
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > MAX_BODY_BYTES) throw new Error("请求内容过大");
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new Error("请求 JSON 无效");
  }
}

function sameToken(expected, actual) {
  if (typeof actual !== "string") return false;
  const left = Buffer.from(expected);
  const right = Buffer.from(actual);
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function eventPath(root) {
  const value = root ? `?projectRoot=${encodeURIComponent(root)}` : "";
  return `/v1/events${value}`;
}

function truncateUtf8(value, maxBytes) {
  let low = 0;
  let high = Math.min(value.length, maxBytes) + 1;
  while (low + 1 < high) {
    const middle = Math.floor((low + high) / 2);
    if (Buffer.byteLength(value.slice(0, middle), "utf8") <= maxBytes) low = middle;
    else high = middle;
  }
  return value.slice(0, low);
}

function trimChanges(files) {
  let remaining = MAX_DIFF_BYTES;
  return files.map((file) => {
    const diffs = Array.isArray(file && file.diffs) ? file.diffs.filter(Boolean) : [];
    const output = { path: file.path, status: file.status, add: file.add, del: file.del };
    if (file.fromPath) output.fromPath = file.fromPath;
    const chunks = [];
    let truncated = false;
    for (const diff of diffs) {
      const separator = chunks.length ? "\n" : "";
      const separatorBytes = Buffer.byteLength(separator, "utf8");
      if (remaining <= separatorBytes) {
        truncated = true;
        break;
      }
      const available = remaining - separatorBytes;
      const chunk = Buffer.byteLength(diff, "utf8") <= available ? diff : truncateUtf8(diff, available);
      chunks.push(separator + chunk);
      remaining -= Buffer.byteLength(separator + chunk, "utf8");
      if (chunk.length !== diff.length) {
        truncated = true;
        break;
      }
    }
    if (chunks.length) output.diff = chunks.join("");
    if (truncated) {
      output.truncated = true;
    }
    return output;
  });
}

function collectToolChanges(event, tool) {
  return trimChanges(collectChangedFiles([{
    kind: "tool",
    name: tool.name || event.toolName,
    status: event.isError ? "error" : "done",
    args: tool.args,
    details: event.result && event.result.details,
  }]));
}

module.exports = {
  MAX_EVENT_QUEUE,
  MAX_EVENT_QUEUE_BYTES,
  MAX_NAVIGATION_QUEUE,
  PROTOCOL_VERSION,
  collectToolChanges,
  errorMessage,
  eventPath,
  json,
  navigationPayload,
  projectPath,
  readBody,
  safeToolArgs,
  safeToolOutput,
  samePath,
  sameToken,
  validProjectRoot,
};
