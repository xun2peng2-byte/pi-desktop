"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const MAX_INLINE_BYTES = 50 * 1024;
const MAX_INLINE_LINES = 2000;

function inside(base, target) {
  const relative = path.relative(base, target);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function resolveArtifactPath(cwd, requestedPath, extension) {
  const base = fs.realpathSync(cwd);
  const name = requestedPath || `.pi/browser-artifacts/${crypto.randomUUID()}${extension}`;
  const target = path.resolve(base, name);
  if (!inside(base, target)) throw new Error("浏览器 artifact 路径必须位于当前项目目录内");
  // Check existing ancestors before mkdir/write, including Windows junctions.
  let ancestor = target;
  while (!fs.lstatSync(ancestor, { throwIfNoEntry: false })) ancestor = path.dirname(ancestor);
  if (!inside(base, fs.realpathSync(ancestor))) throw new Error("浏览器 artifact 符号链接不能指向项目目录外");
  fs.mkdirSync(path.dirname(target), { recursive: true });
  return target;
}

function saveJson(cwd, value, requestedPath) {
  const target = resolveArtifactPath(cwd, requestedPath, ".json");
  fs.writeFileSync(target, JSON.stringify(value, null, 2), "utf8");
  return target;
}

function diagnosticResult(cwd, value) {
  const text = JSON.stringify(value, null, 2);
  const count = Array.isArray(value) ? value.length : 1;
  if (Buffer.byteLength(text) <= MAX_INLINE_BYTES && text.split("\n").length <= MAX_INLINE_LINES) return { text, count };
  const target = saveJson(cwd, value);
  return { text: `诊断输出超过 50KB 或 2000 行，完整内容已保存：${target}。请用 read 分页查看。`, count, path: target };
}

module.exports = { resolveArtifactPath, saveJson, diagnosticResult };
