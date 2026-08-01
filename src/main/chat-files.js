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
  const direct = resolveChatPath(input, cwd);
  const directStat = statPath(direct);
  if (!value || isAbsolutePath(value) || /^file:\/\//i.test(value)) {
    return resultFor(direct, directStat);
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
    if (hintStat.isDirectory()) candidate = resolveFrom(hint, value);
    else if (basenameOf(hint) === basenameOf(value)) candidate = hint;
    addMatch(candidate, statPath(candidate));
  }

  if (matches.size === 1) {
    const match = matches.values().next().value;
    return resultFor(match.resolved, match.stat);
  }
  if (matches.size > 1) return resultFor(null, null, { ambiguous: true });
  return resultFor(direct, null);
}

module.exports = {
  extractChatPathHints,
  resolveChatFile,
  resolveChatPath,
};
