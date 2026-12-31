"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFile } = require("child_process");
const { fileURLToPath } = require("url");

function isWindowsAbsolute(value) {
  return /^[A-Za-z]:[\\/]/.test(value) || /^\\\\/.test(value);
}

function isAbsolutePath(value) {
  return path.isAbsolute(value) || isWindowsAbsolute(value);
}

function pathApiFor(value) {
  return isWindowsAbsolute(value) ? path.win32 : path;
}

function normalizeAbsolutePath(value) {
  return pathApiFor(value).normalize(value);
}

function resolveFrom(base, value) {
  return pathApiFor(base).resolve(base, value);
}

function basenameOf(value) {
  return pathApiFor(value).basename(value);
}

function splitPathLocation(value) {
  const source = String(value || "").trim();
  let match = source.match(/^(.*)#L(\d+)(?:-L\d+)?$/i);
  if (match && match[1]) {
    return { path: match[1], line: Number(match[2]), column: null };
  }
  match = source.match(/^(.*?):(\d+)(?::(\d+))?$/);
  if (match && match[1]) {
    return {
      path: match[1],
      line: Number(match[2]),
      column: match[3] ? Number(match[3]) : null,
    };
  }
  return { path: source, line: null, column: null };
}

function cleanPathHint(value) {
  let hint = String(value || "").trim();
  if (!hint) return null;
  if (hint.startsWith("<") && hint.endsWith(">")) hint = hint.slice(1, -1).trim();
  hint = hint.replace(/[,.!?;\]\}，。！？；、]+$/u, "");
  if (/^file:\/\//i.test(hint)) {
    try {
      hint = fileURLToPath(hint);
    } catch {
      hint = decodeFileUrlFallback(hint);
    }
  }
  if (/^\/+[A-Za-z]:[\\/]/.test(hint)) {
    hint = hint.replace(/^\/+/, "");
  }
  hint = splitPathLocation(hint).path;
  return isAbsolutePath(hint) ? normalizeAbsolutePath(hint) : null;
}

function extractChatPathHints(contextText) {
  const source = String(contextText || "").slice(0, 100000);
  const hints = [];
  const seen = new Set();
  const add = (value) => {
    if (hints.length >= 64) return;
    const hint = cleanPathHint(value);
    if (!hint) return;
    const key = process.platform === "win32" ? hint.toLowerCase() : hint;
    if (seen.has(key)) return;
    seen.add(key);
    hints.push(hint);
  };

  for (const match of source.matchAll(/[`'"]([^`'"\r\n]+)[`'"]/g)) add(match[1]);
  for (const match of source.matchAll(/\]\(([^)\r\n]+)\)/g)) add(match[1]);
  for (const match of source.matchAll(/(?:^|[\s(])((?:[A-Za-z]:[\\/]|\\\\)[^\s`'"]+)/gm)) add(match[1]);

  for (const line of source.split(/\r?\n/)) {
    let candidate = line.trim().replace(/^[-*+]\s+/, "").trim();
    candidate = candidate.replace(/^`+|`+$/g, "").trim();
    add(candidate);
  }
  return hints;
}

function decodeFileUrlFallback(rawUrl) {
  let stripped = rawUrl.replace(/^file:\/\/(?:localhost)?/i, "");
  if (/^\/+[A-Za-z]:[\\/]/.test(stripped)) {
    stripped = stripped.replace(/^\/+/, "");
  }
  try {
    return decodeURIComponent(stripped);
  } catch {
    return stripped;
  }
}

function resolveChatPath(input, cwd) {
  if (typeof input !== "string" || !input.trim()) return null;
  let value = input.trim();
  if (/^file:\/\//i.test(value)) {
    try {
      value = fileURLToPath(value);
    } catch {
      value = decodeFileUrlFallback(value);
    }
  }
  if (/^\/+[A-Za-z]:[\\/]/.test(value)) {
    value = value.replace(/^\/+/, "");
  }
  if (/^~[\\/]/.test(value)) {
    value = path.join(os.homedir(), value.slice(2));
  }
  if (isAbsolutePath(value)) return normalizeAbsolutePath(value);
  if (typeof cwd === "string" && cwd && isAbsolutePath(cwd)) return resolveFrom(cwd, value);
  return null;
}

function statPath(value) {
  if (!value) return null;
  try {
    return fs.statSync(value);
  } catch {
    return null;
  }
}

function resultFor(resolved, stat, extra = {}) {
  return {
    resolved,
    exists: !!stat,
    isDir: !!(stat && stat.isDirectory()),
    ...extra,
  };
}

// 模型常把长路径截断成 `.../hash/文件名.docx`（或 …/）：按路径后缀在常见根目录和
// Spotlight 里找唯一真实文件。ponytail: 后缀搜索仅 macOS 走 Spotlight，其他平台只拼常见根目录。
const ELLIPSIS_PREFIX_RE = /^(?:\.{3}|\u2026)[\\/]+/;
const SPOTLIGHT_TIMEOUT_MS = 4000;

function suffixSearchRoots(cwd) {
  const home = os.homedir();
  const roots = [cwd, home, path.join(home, "Downloads"), path.join(home, "Desktop"), path.join(home, "Documents"), os.tmpdir()];
  return [...new Set(roots.filter((root) => typeof root === "string" && isAbsolutePath(root)))];
}

// 异步执行：Spotlight 最长要等 SPOTLIGHT_TIMEOUT_MS，同步调用会冻结主进程的全部 IPC 与流式事件。
function mdfind(args) {
  return new Promise((resolve) => {
    execFile("mdfind", args, { encoding: "utf8", timeout: SPOTLIGHT_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 }, (error, out) => {
      resolve(error ? [] : out.split("\n").map((line) => line.trim()).filter(Boolean));
    });
  });
}

// mdfind -name 对含括号/空格的名字会分词、漏掉精确目标；glob 查询也只支持首尾通配，
// 所以两种查询都只作为候选来源，最终由调用方按路径段精确过滤。
async function spotlightBasenameSearch(basename) {
  if (!basename) return [];
  const query = `kMDItemFSName == '*${basename.replace(/'/g, "\\'")}'c`;
  return mdfind([query]);
}

// 截断路径的中间段（如微信附件的 32 位 hash 目录名）往往唯一且 ASCII 安全，
// 用它定位父目录再拼接剩余段，比直接查长文件名可靠。
async function spotlightDirAnchorSearch(segments) {
  if (segments.length < 2) return [];
  const anchor = segments[0];
  const rest = segments.slice(1);
  const found = [];
  for (const hit of await mdfind(["-name", anchor])) {
    if (basenameOf(hit) !== anchor) continue;
    const stat = statPath(hit);
    if (!stat || !stat.isDirectory()) continue;
    const candidate = path.join(hit, ...rest);
    if (statPath(candidate)) found.push(normalizeAbsolutePath(candidate));
  }
  return found;
}

async function findByPathSuffix(remainder, cwd) {
  const segments = String(remainder || "").split(/[\\/]+/).filter(Boolean);
  if (!segments.length) return [];
  const local = segments.join(path.sep);
  const found = new Set();
  for (const root of suffixSearchRoots(cwd)) {
    const candidate = path.join(root, local);
    if (statPath(candidate)) found.add(normalizeAbsolutePath(candidate));
  }
  if (process.platform === "darwin") {
    const [basenameHits, anchorHits] = await Promise.all([
      spotlightBasenameSearch(segments[segments.length - 1]),
      spotlightDirAnchorSearch(segments),
    ]);
    for (const hit of basenameHits) {
      const parts = hit.split(path.sep);
      const offset = parts.length - segments.length;
      if (offset >= 0 && segments.every((seg, i) => parts[offset + i] === seg)) found.add(hit);
    }
    for (const hit of anchorHits) found.add(hit);
  }
  return [...found];
}

async function resolveChatFile(input, cwd, contextText) {
  const value = typeof input === "string" ? input.trim() : "";
  // fileURLToPath 会丢掉片段。带 #L 的文件 URL 先分离行号，普通文件仍优先精确匹配原名。
  const literal = /^file:\/\//i.test(value) ? null : resolveChatPath(value, cwd);
  const literalStat = statPath(literal);
  const location = literalStat ? { path: value, line: null, column: null } : splitPathLocation(value);
  let pathValue = location.path;
  let direct = literalStat ? literal : resolveChatPath(pathValue, cwd);
  let directStat = literalStat || statPath(direct);
  const locationInfo = { line: location.line, column: location.column };
  // 部分终端会对已编码的 file URL 再编码。仅在原路径不存在时尝试一次，
  // 并拒绝解码出目录分隔符，避免改变路径结构。
  if (!directStat && direct && /^file:\/\//i.test(pathValue) && /%[0-9a-f]{2}/i.test(direct) && !/%(?:2f|5c|00)/i.test(direct)) {
    try {
      const decoded = decodeURIComponent(direct);
      if (!decoded.split(/[\\/]/).includes("..") && statPath(decoded)) {
        direct = decoded;
        directStat = statPath(direct);
      }
    } catch { /* 保留原始路径 */ }
  }
  if (!directStat && !/^file:\/\//i.test(pathValue) && /%[0-9a-f]{2}/i.test(pathValue)) {
    try {
      const decoded = decodeURIComponent(pathValue);
      if (!/^[\\/]{2}/.test(decoded) && isAbsolutePath(decoded) === isAbsolutePath(pathValue)) {
        pathValue = decoded;
        direct = resolveChatPath(decoded, cwd);
        directStat = statPath(direct);
      }
    } catch {
      // 非法百分号序列按原路径处理。
    }
  }
  if (!pathValue || isAbsolutePath(pathValue) || /^file:\/\//i.test(pathValue)) {
    return resultFor(direct, directStat, locationInfo);
  }

  const matches = new Map();
  const addMatch = (candidate, candidateStat) => {
    if (!candidate || !candidateStat) return;
    const normalized = normalizeAbsolutePath(candidate);
    const key = process.platform === "win32" ? normalized.toLowerCase() : normalized;
    matches.set(key, { resolved: normalized, stat: candidateStat });
  };
  addMatch(direct, directStat);

  for (const hint of extractChatPathHints(contextText)) {
    const hintStat = statPath(hint);
    if (!hintStat) continue;
    let candidate = null;
    if (hintStat.isDirectory()) candidate = resolveFrom(hint, pathValue);
    else if (basenameOf(hint) === basenameOf(pathValue)) candidate = hint;
    addMatch(candidate, statPath(candidate));
  }

  if (matches.size === 1) {
    const match = matches.values().next().value;
    return resultFor(match.resolved, match.stat, locationInfo);
  }
  if (matches.size > 1) return resultFor(null, null, { ambiguous: true, ...locationInfo });

  if (ELLIPSIS_PREFIX_RE.test(pathValue)) {
    const found = await findByPathSuffix(pathValue.replace(ELLIPSIS_PREFIX_RE, ""), cwd);
    if (found.length === 1) return resultFor(found[0], statPath(found[0]), locationInfo);
    if (found.length > 1) return resultFor(null, null, { ambiguous: true, ...locationInfo });
  }
  return resultFor(direct, null, locationInfo);
}

module.exports = {
  extractChatPathHints,
  findByPathSuffix,
  resolveChatFile,
  resolveChatPath,
  splitPathLocation,
};
