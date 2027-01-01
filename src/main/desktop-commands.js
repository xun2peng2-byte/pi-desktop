"use strict";

const fs = require("node:fs/promises");
const path = require("node:path");

const CACHE_TTL_MS = 30000;
let cache;
let refreshInflight = null;

function refreshDesktopCommands() {
  if (refreshInflight) return refreshInflight;
  refreshInflight = (async () => {
    const { resources } = await require("./resource-scan").scanResources();
    const commands = [];
    for (const type of ["skills", "prompts"]) {
      for (const item of resources[type] || []) {
        if (!item.enabled || item.missing || !item.path || !item.name || item.size > 128 * 1024) continue;
        const source = type === "skills" ? "skill" : "prompt";
        const name = (source === "skill" ? "skill:" : "") + item.name;
        if (/[\s/\\]/.test(name) || commands.some(c => c.name === name)) continue;
        commands.push({ name, source, description: item.desc || "", sourceInfo: { path: item.path } });
      }
    }
    cache = { time: Date.now(), commands };
    return commands;
  })().finally(() => {
    refreshInflight = null;
  });
  return refreshInflight;
}

async function desktopCommands(refresh = false) {
  if (!refresh && cache) {
    if (Date.now() - cache.time < CACHE_TTL_MS) return cache.commands;
    // Stale-while-revalidate: serve cached commands immediately and refresh in background.
    refreshDesktopCommands().catch(() => { /* ignore background scan failure */ });
    return cache.commands;
  }
  return refreshDesktopCommands();
}

async function commandContext(message, native = []) {
  const match = /^\/([^\s]+)(?:\s+([\s\S]*))?$/u.exec(String(message || "").trim());
  if (!match || native.some(c => c.name === match[1])) return "";
  const cmd = (await desktopCommands()).find(c => c.name === match[1]);
  if (!cmd) return "";
  const file = cmd.sourceInfo.path;
  const stat = await fs.stat(file);
  if (!stat.isFile() || stat.size > 128 * 1024) throw new Error("命令内容无效或超过 128 KiB");
  const source = (await fs.readFile(file, "utf8")).replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "");
  const args = match[2] || "";
  return cmd.source === "skill" ? "本轮用户指定的技能，资源根目录 " + path.dirname(file) + "\n" + source
    : "本轮用户指定的提示词模板\n" + source.replace(/\$ARGUMENTS|\$(\d+)/g, (_, n) => n ? args.split(/\s+/)[Number(n) - 1] || "" : args);
}

module.exports = { desktopCommands, commandContext };
