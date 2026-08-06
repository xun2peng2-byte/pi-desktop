"use strict";

const fs = require("fs");
const path = require("path");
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
      return null;
    }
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

function resolveChatPath(input, cwd) {
  if (typeof input !== "string" || !input.trim()) return null;
  let value = input.trim();
  if (/^file:\/\//i.test(value)) {
    try {
      value = fileURLToPath(value);
    } catch {
      return null;
    }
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

function resolveChatFile(input, cwd, contextText) {
  const value = typeof input === "string" ? input.trim() : "";
  const literal = resolveChatPath(value, cwd);
  const literalStat = statPath(literal);
  const location = literalStat ? { path: value, line: null, column: null } : splitPathLocation(value);
  const pathValue = location.path;
  const direct = literalStat ? literal : resolveChatPath(pathValue, cwd);
  const directStat = literalStat || statPath(direct);
  const locationInfo = { line: location.line, column: location.column };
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
  return resultFor(direct, null, locationInfo);
}

module.exports = {
  extractChatPathHints,
  resolveChatFile,
  resolveChatPath,
  splitPathLocation,
};
