"use strict";

const fs = require("node:fs");
const path = require("node:path");

const PATH_SCAN_TTL_MS = 30000;
const MAX_CACHED_DIRS = 160;
const SKIP_ERRORS = new Set(["ENOENT", "EACCES", "EPERM", "ENOTDIR", "ELOOP"]);

// 相对项和 POSIX 的空项均相对于当前 Shell，不能按 Electron 的工作目录解释。
function pathDirectories(rawPath, cwd, platform) {
  if (!rawPath) return [];
  const win = platform === "win32";
  const paths = win ? path.win32 : path.posix;
  const dirs = new Map();
  for (const part of rawPath.split(paths.delimiter)) {
    const value = win ? part.trim().replace(/^"|"$/g, "") : part;
    if (win && !value) continue;
    const dir = paths.resolve(cwd, value);
    dirs.set(win ? dir.toLowerCase() : dir, dir);
  }
  return [...dirs.values()];
}

/** 补全与命令校验共享目录读取。仅对匹配输入的文件检查执行权限，同一轮扫描内复用结果。 */
class TerminalPathIndex {
  constructor({ fsModule = fs, platform = process.platform, now = Date.now } = {}) {
    this.fs = fsModule;
    this.platform = platform;
    this.now = now;
    this.cache = new Map();
  }

  async readDirectory(dir) {
    try {
      const entries = await this.fs.promises.readdir(dir, { withFileTypes: true });
      return entries.filter((entry) => entry.isFile() || entry.isSymbolicLink());
    } catch (error) {
      if (SKIP_ERRORS.has(error.code)) return [];
      throw error;
    }
  }

  directory(dir) {
    const cached = this.cache.get(dir);
    if (cached && this.now() - cached.time < PATH_SCAN_TTL_MS) return cached;
    const data = { time: this.now(), entries: this.readDirectory(dir), checks: new Map() };
    this.cache.set(dir, data);
    if (this.cache.size > MAX_CACHED_DIRS) this.cache.delete(this.cache.keys().next().value);
    return data;
  }

  async executable(dir, entry) {
    const file = path.join(dir, entry.name);
    try {
      if (entry.isSymbolicLink() && !(await this.fs.promises.stat(file)).isFile()) return false;
      if (this.platform !== "win32") await this.fs.promises.access(file, fs.constants.X_OK);
      return true;
    } catch (error) {
      if (SKIP_ERRORS.has(error.code)) return false;
      throw error;
    }
  }

  async matchingNames(dirs, matches) {
    const lists = await Promise.all(dirs.map(async (dir) => {
      const { entries, checks } = this.directory(dir);
      const matching = (await entries).filter((entry) => matches(entry.name));
      const valid = await Promise.all(matching.map((entry) => {
        if (!checks.has(entry.name)) checks.set(entry.name, this.executable(dir, entry));
        return checks.get(entry.name);
      }));
      return matching.filter((_, index) => valid[index]).map((entry) => entry.name);
    }));
    return lists.flat();
  }
}

module.exports = { TerminalPathIndex, pathDirectories };
