"use strict";

// 终端补全的历史来源：直接读 shell 自己的历史文件（路径由 shell 集成上报），不另存一份命令记录 ——
// 历史里常有 token、密码之类，多存一处就多一处泄露。zsh 默认退出时才写文件，本次运行里在终端执行过的
// 命令另记在内存里，应用退出即丢弃。

const fs = require("node:fs");
const nodePath = require("node:path");

const MAX_FILE_BYTES = 50 * 1024 * 1024;
const TAIL_BYTES = 2 * 1024 * 1024;
const MAX_ENTRIES = 10000;
const MAX_REMEMBERED = 500;
const MAX_COMMAND = 2000;
const USAGE_DEPTH = 4;
const ZSH_META = 0x83;

/** zsh 把 0x80 以上的部分字节写成「0x83 + (字节 ^ 32)」，还原后才是 UTF-8 文本。 */
function unmetafy(buffer) {
  if (!buffer.includes(ZSH_META)) return buffer;
  const output = Buffer.alloc(buffer.length);
  let length = 0;
  for (let i = 0; i < buffer.length; i += 1) {
    output[length] = buffer[i] === ZSH_META && i + 1 < buffer.length ? buffer[++i] ^ 32 : buffer[i];
    length += 1;
  }
  return output.subarray(0, length);
}

/** 解析历史文件，按时间顺序返回命令。zsh 扩展格式带 ": 时间:耗时;" 前缀，多行命令以反斜杠续行；bash 的时间戳单独占一行。 */
function parseHistory(buffer, shell) {
  const text = (shell === "zsh" ? unmetafy(buffer) : buffer).toString("utf8");
  const lines = text.split("\n");
  const commands = [];
  for (let i = 0; i < lines.length; i += 1) {
    let line = lines[i];
    if (shell === "bash" && /^#\d+$/.test(line)) continue;
    if (shell === "zsh") {
      line = line.replace(/^: \d+:\d+;/, "");
      while (line.endsWith("\\") && i + 1 < lines.length) line = `${line.slice(0, -1)}\n${lines[++i]}`;
    }
    const command = line.trim();
    if (command && command.length <= MAX_COMMAND) commands.push(command);
  }
  return commands;
}

/** 按词前缀统计用过多少次：git、git checkout、git checkout main…… 补全排序时常用的排前面。 */
function usageKeys(command) {
  const keys = [];
  for (const segment of command.split(/&&|\|\||[;|\n]/)) {
    const words = segment.trim().split(/\s+/).filter(Boolean);
    while (words.length && /^[A-Za-z_]\w*=/.test(words[0])) words.shift();
    for (let i = 1; i <= Math.min(words.length, USAGE_DEPTH); i += 1) keys.push(words.slice(0, i).join(" "));
  }
  return keys;
}

class TerminalHistory {
  constructor({ fsModule = fs } = {}) {
    this.fs = fsModule;
    this.files = new Map();
    this.remembered = [];
    this.revision = 0;
    this.summary = null;
  }

  /** 用户在内置终端里按回车执行的命令；以空格开头的按 shell 惯例不记。 */
  remember(command) {
    if (typeof command !== "string" || /^\s/.test(command)) return;
    const value = command.trim();
    if (!value || value.length > MAX_COMMAND) return;
    this.remembered.push(value);
    if (this.remembered.length > MAX_REMEMBERED) this.remembered.shift();
    this.revision += 1;
  }

  /** 去重后的历史（最近的在前，带次数）与词前缀用量；文件没变就复用上次的解析结果。 */
  async load(file, shell) {
    const fromFile = await this.readFile(file, shell === "zsh" ? "zsh" : "bash");
    // 每敲一个字都会来查一次；文件和内存记录都没变时直接复用上次的统计。
    if (this.summary && this.summary.fromFile === fromFile && this.summary.revision === this.revision) return this.summary.value;
    const all = [...fromFile, ...this.remembered];
    const stats = new Map();
    all.forEach((command, index) => {
      const entry = stats.get(command);
      if (entry) {
        entry.count += 1;
        entry.last = index;
      } else stats.set(command, { command, count: 1, last: index });
    });
    const usage = new Map();
    for (const { command, count } of stats.values()) {
      for (const key of usageKeys(command)) usage.set(key, (usage.get(key) || 0) + count);
    }
    const entries = [...stats.values()].sort((a, b) => b.last - a.last);
    this.summary = { fromFile, revision: this.revision, value: { entries, usage } };
    return this.summary.value;
  }

  async readFile(file, shell) {
    if (typeof file !== "string" || !nodePath.isAbsolute(file)) return [];
    let stat;
    try {
      stat = await this.fs.promises.stat(file);
    } catch {
      return [];
    }
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) return [];
    const key = `${shell}\0${file}`;
    const cached = this.files.get(key);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached.commands;
    let commands = [];
    let handle;
    try {
      handle = await this.fs.promises.open(file, "r");
      const length = Math.min(stat.size, TAIL_BYTES);
      const buffer = Buffer.alloc(length);
      await handle.read(buffer, 0, length, stat.size - length);
      // 从文件中间开始读时，第一行多半是半截命令，丢掉。
      const start = length < stat.size ? buffer.indexOf(10) + 1 : 0;
      commands = parseHistory(buffer.subarray(start), shell).slice(-MAX_ENTRIES);
    } catch {
      commands = [];
    } finally {
      await handle?.close();
    }
    this.files.set(key, { mtimeMs: stat.mtimeMs, size: stat.size, commands });
    return commands;
  }
}

module.exports = { TerminalHistory, parseHistory, unmetafy, usageKeys };
