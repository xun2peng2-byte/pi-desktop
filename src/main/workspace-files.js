"use strict";

const DEFAULT_LIMIT = 40;
const DEFAULT_CACHE_MS = 5000;
const MAX_FILES = 20000;
const SKIP_DIRS = new Set([".git", "node_modules", "dist", "build", "coverage", ".next", ".cache"]);
const BINARY_EXTENSIONS = new Set([
  "7z", "avi", "bmp", "class", "dll", "dmg", "doc", "docx", "exe", "gif", "gz", "ico", "jar",
  "jpeg", "jpg", "mkv", "mov", "mp3", "mp4", "pdf", "png", "ppt", "pptx", "rar", "so", "tar",
  "webm", "webp", "woff", "woff2", "xls", "xlsx", "zip",
]);

function normalizedRelative(value) {
  return String(value || "").replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+|\/+$/g, "");
}

function isSearchableFile(relativePath) {
  const relative = normalizedRelative(relativePath);
  if (!relative || /(^|\/)\.env(?:[./]|$)/i.test(relative)) return false;
  const extension = relative.includes(".") ? relative.split(".").pop().toLowerCase() : "";
  return !BINARY_EXTENSIONS.has(extension);
}

function fileEntries(files) {
  const output = [];
  const directories = new Set();
  for (const value of files) {
    const relative = normalizedRelative(value);
    if (!isSearchableFile(relative)) continue;
    output.push({ kind: "file", path: relative });
    const parts = relative.split("/");
    parts.pop();
    while (parts.length) {
      directories.add(parts.join("/"));
      parts.pop();
    }
  }
  for (const directory of directories) output.push({ kind: "directory", path: directory });
  return output;
}

async function walkFiles(fs, path, root) {
  const files = [];
  const pending = [root];
  while (pending.length && files.length < MAX_FILES) {
    const directory = pending.pop();
    let entries;
    try {
      entries = await fs.promises.readdir(directory, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.name === ".env" || entry.name.startsWith(".env.")) continue;
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) pending.push(absolute);
      } else if (entry.isFile() || entry.isSymbolicLink()) {
        files.push(path.relative(root, absolute));
        if (files.length >= MAX_FILES) break;
      }
    }
  }
  return files;
}

/** 小写路径与文件名随索引缓存一次，避免每次按键在排序比较器里重复计算 */
function indexEntries(entries, path) {
  return entries.map((entry) => ({
    ...entry,
    lowerPath: entry.path.toLocaleLowerCase(),
    lowerName: path.basename(entry.path).toLocaleLowerCase(),
  }));
}

function rank(entry, query) {
  if (!query) return entry.path.split("/").length * 10 + (entry.kind === "directory" ? 0 : 1);
  const name = entry.lowerName;
  if (name === query) return 0;
  if (name.startsWith(query)) return 1;
  if (name.includes(query)) return 2;
  if (entry.lowerPath.startsWith(query)) return 3;
  return 4;
}

function createWorkspaceEntrySearch({ fs, path, git, cacheMs = DEFAULT_CACHE_MS, limit = DEFAULT_LIMIT }) {
  const cache = new Map();

  async function load(cwd) {
    const root = path.resolve(cwd);
    const cached = cache.get(root);
    if (cached && Date.now() - cached.at < cacheMs) return cached.entries;
    if (cached && cached.promise) return cached.promise;

    const promise = (async () => {
      let files = [];
      if (git && typeof git.runGit === "function") {
        const result = await git.runGit(["ls-files", "--cached", "--others", "--exclude-standard", "-z", "--", "."], root);
        if (result.code === 0) files = result.stdout.split("\0").filter(Boolean);
      }
      if (!files.length) files = await walkFiles(fs, path, root);
      const entries = indexEntries(fileEntries(files), path);
      cache.set(root, { at: Date.now(), entries });
      return entries;
    })();
    cache.set(root, { at: 0, entries: [], promise });
    try {
      return await promise;
    } catch (error) {
      cache.delete(root);
      throw error;
    }
  }

  /** kind 为 "file" / "directory" 时只返回该类条目，避免另一类占满结果上限 */
  return async function searchWorkspaceEntries(cwd, query = "", kind = "") {
    const root = path.resolve(String(cwd || ""));
    const needle = String(query || "").trim().toLocaleLowerCase();
    const onlyKind = kind === "file" || kind === "directory" ? kind : "";
    const ranked = [];
    for (const entry of await load(root)) {
      if (onlyKind && entry.kind !== onlyKind) continue;
      if (!needle || entry.lowerPath.includes(needle)) ranked.push({ entry, score: rank(entry, needle) });
    }
    return ranked
      .sort((left, right) => left.score - right.score || left.entry.path.localeCompare(right.entry.path))
      .slice(0, limit)
      .map(({ entry }) => ({
        kind: entry.kind,
        target: path.resolve(root, entry.path),
        label: path.basename(entry.path),
        description: entry.path,
        cwd: root,
      }));
  };
}

module.exports = { walkFiles, createWorkspaceEntrySearch, fileEntries, isSearchableFile };
