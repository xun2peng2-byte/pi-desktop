"use strict";

// Pi 1.0.0 起 mcp-auth.json 的键从「URL」改为「命名空间|URL」，首次加载就把旧键搬走并删除；
// 0.99.x 只按 URL 查找。内核在两侧切换时在这里兜底，避免 MCP OAuth 服务全部掉登录：
//   - 新内核：首次运行前把含旧键的文件备份为 mcp-auth.json.pre-1.0.0（只备份一次）
//   - 旧内核：把「命名空间|URL」搬回 URL 键（同一 URL 只取第一个），写前先另存一份
// 只能在没有 Pi 进程运行时调用（启动时、内核更新的维护窗口内），不与 Pi 的文件锁竞争。

const fs = require("node:fs");
const path = require("node:path");
const { errorText } = require("./error-text");

const FILE = "mcp-auth.json";
const UPGRADE_BACKUP = `${FILE}.pre-1.0.0`;

function majorVersion(version) {
  const match = /^v?(\d+)\./.exec(String(version || ""));
  return match ? Number(match[1]) : null;
}

function readStates(file) {
  let text;
  try { text = fs.readFileSync(file, "utf8"); } catch (error) { if (error.code === "ENOENT") return null; throw error; }
  if (!text.trim()) return null;
  const states = JSON.parse(text);
  return states && typeof states === "object" && !Array.isArray(states) ? states : null;
}

function writeStates(file, states) {
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(states, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(temp, file);
}

/** 按 Pi 版本整理 mcp-auth.json；返回 { action }，失败不抛出（凭据兼容不能阻断启动）。 */
function prepareMcpAuthForPi(agentDir, piVersion) {
  const major = majorVersion(piVersion);
  if (!agentDir || major == null) return { action: "skipped" };
  const file = path.join(agentDir, FILE);
  try {
    const states = readStates(file);
    if (!states) return { action: "none" };
    const keys = Object.keys(states);
    if (major >= 1) {
      const backup = path.join(agentDir, UPGRADE_BACKUP);
      if (!keys.some((key) => !key.includes("|")) || fs.existsSync(backup)) return { action: "none" };
      fs.copyFileSync(file, backup);
      fs.chmodSync(backup, 0o600);
      return { action: "backup", backup };
    }
    let moved = 0;
    for (const key of keys) {
      const split = key.indexOf("|");
      if (split < 0) continue;
      const url = key.slice(split + 1);
      // 同 URL 的其余账号旧内核用不上，原样保留，回到新内核时仍按服务名命中。
      if (Object.hasOwn(states, url)) continue;
      states[url] = states[key];
      delete states[key];
      moved++;
    }
    if (!moved) return { action: "none" };
    fs.copyFileSync(file, path.join(agentDir, `${FILE}.pre-downgrade-${Date.now()}`));
    writeStates(file, states);
    return { action: "downgrade", moved };
  } catch (error) {
    return { action: "failed", reason: errorText(error) };
  }
}

module.exports = { prepareMcpAuthForPi, UPGRADE_BACKUP };
