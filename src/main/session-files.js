"use strict";

const fsp = require("fs/promises");
const path = require("path");

async function findSessionFiles(root) {
  const files = [];
  async function walk(dir, depth) {
    if (depth > 3) return;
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

module.exports = { findSessionFiles, mapConcurrent };
