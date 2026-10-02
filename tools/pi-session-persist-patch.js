"use strict";

// pi 默认要等到首条助手消息才把会话文件落盘，用户消息只缓存在内存里
// （进程关闭/崩溃即丢失，且会话列表磁盘扫描看不到）。这里把
// SessionManager._persist 的「无助手消息就延迟写」守卫放宽为
// 「无任何消息（user 或 assistant）才延迟写」：
//   - 用户回车发送 → appendMessage(user) → 立即建文件写入（发送即落盘）
//   - pi 进程冷启动写入的 model_change / thinking_level_change 等元数据
//     条目不再建文件——否则频道池每起一个 pi 进程（含 agent_start 时的
//     备用频道）都会在磁盘上留下一个没有任何消息的「空会话」文件，
//     会话列表里表现为凭空多出的"新会话"。
//
// 该补丁是幂等文本替换；pi-runtime.js 在每次安装/更新后重新应用，
// 主进程启动时对已存在的运行时也补一次，避免背景更新覆盖后回退。

const fs = require("fs");
const path = require("path");

const SESSION_MANAGER_REL = path.join("dist", "core", "session-manager.js");

const DEFER_BLOCK = [
  '        const hasAssistant = this.fileEntries.some((e) => e.type === "message" && e.message.role === "assistant");',
  "        if (!hasAssistant) {",
  "            if (this.flushed) {",
  "                appendFileSync(this.sessionFile, `${JSON.stringify(entry)}\\n`);",
  "            }",
  "            else {",
  "                // Mark as not flushed so when assistant arrives, all entries get written",
  "                this.flushed = false;",
  "            }",
  "            return;",
  "        }",
  "        if (!this.flushed) {",
].join("\n");

// 目标形态：会话里有任何消息（user/assistant）才允许落盘；纯元数据延迟。
const PATCHED_BLOCK = [
  '        const hasContent = this.fileEntries.some((e) => e.type === "message" && (e.message.role === "user" || e.message.role === "assistant"));',
  "        if (!hasContent) {",
  "            if (this.flushed) {",
  "                appendFileSync(this.sessionFile, `${JSON.stringify(entry)}\\n`);",
  "            }",
  "            return;",
  "        }",
  "        if (!this.flushed) {",
].join("\n");

// 旧版补丁（完全去掉守卫）的输出形态：_persist 里只剩裸 flush 分支，
// 冷启动元数据也会建文件——检测到时升级替换为本版守卫。
const PERSIST_GUARD = ["        if (!this.persist || !this.sessionFile)", "            return;", ""].join("\n");
const OLD_PATCHED_ANCHOR = PERSIST_GUARD + "        if (!this.flushed) {";

// 上游原生修复的形态：首次 flush 前检查是否已有 user/assistant 消息。
const NATIVE_GUARD = [
  "        if (!this.flushed) {",
  "            if (!this._hasConversation())",
  "                return;",
].join("\n");

/** 对指定 pi 目录应用「发送即落盘」补丁；幂等（含旧版输出自动升级）。 */
function applySessionPersistPatch(piDir) {
  if (typeof piDir !== "string" || !piDir) return { ok: false, reason: "bad dir" };
  const file = path.join(piDir, SESSION_MANAGER_REL);
  let source;
  try {
    source = fs.readFileSync(file, "utf8");
  } catch (error) {
    return { ok: false, reason: error && error.code === "ENOENT" ? "missing" : "read-failed" };
  }
  if (source.includes(PATCHED_BLOCK)) return { ok: true, applied: false };
  // 0.99.1 起上游 _persist 自带同语义守卫：按特征而非版本号识别，不再修改上游；
  // 候选行为自检验证实际落盘契约。
  if (source.includes(NATIVE_GUARD)) return { ok: true, applied: false, native: true };
  let patched = null;
  if (source.includes(DEFER_BLOCK)) {
    patched = source.replace(DEFER_BLOCK, PATCHED_BLOCK);
  } else if (source.includes(OLD_PATCHED_ANCHOR)) {
    patched = source.replace(OLD_PATCHED_ANCHOR, PERSIST_GUARD + PATCHED_BLOCK);
  }
  if (!patched || patched === source) return { ok: false, reason: "unexpected-format" };
  try {
    fs.writeFileSync(file, patched);
  } catch (error) {
    return { ok: false, reason: "write-failed" };
  }
  return { ok: true, applied: true };
}

module.exports = { applySessionPersistPatch };
