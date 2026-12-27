"use strict";

const fsp = require("fs/promises");
const path = require("path");
const MAX_DIRECTORY_DEPTH = 3;

async function findSessionFiles(root) {
  const files = [];
  async function walk(dir, depth) {
    if (depth > MAX_DIRECTORY_DEPTH) return;
    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    const subdirs = [];
    for (const entry of entries) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) subdirs.push(walk(file, depth + 1));
      else if (entry.isFile() && entry.name.endsWith(".jsonl")) files.push(file);
    }
    await Promise.all(subdirs);
  }
  await walk(root, 0);
  return files;
}

// Match the same entries as findSessionFiles without walking the entire tree
// for every remote preview and every 128 KiB download chunk.
async function isListedSessionFile(root, file) {
  if (typeof file !== "string" || !file.endsWith(".jsonl")) return false;
  const relative = path.relative(root, file);
  const parts = relative.split(path.sep);
  if (parts.length > MAX_DIRECTORY_DEPTH + 1 || parts[0] === ".." || path.isAbsolute(relative)
      || path.join(root, relative) !== file) return false;
  let current = root;
  for (const part of parts) {
    current = path.join(current, part);
    const entry = await fsp.lstat(current).catch(() => null);
    if (current === file) return !!entry?.isFile();
    if (!entry?.isDirectory()) return false;
  }
  return false;
}

async function mapConcurrent(items, mapper) {
  const results = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const index = next++;
      results[index] = await mapper(items[index]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(8, items.length) }, worker));
  return results;
}

module.exports = { findSessionFiles, isListedSessionFile, mapConcurrent };
