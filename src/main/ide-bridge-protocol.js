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

function errorMessage(error) {
  return String(error && error.message ? error.message : error || "未知错误");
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
  sameToken,
  validProjectRoot,
};
