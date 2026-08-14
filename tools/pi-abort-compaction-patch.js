"use strict";

// pi 的 rpc-mode 没有暴露 abortCompaction（会话压缩进行中无法跳过）。
// 这里给 rpc-mode.js 增加 abort_compaction 命令，pi-desktop 在压缩提示条上
// 「跳过本次压缩」时调用，避免自动压缩静默杀死前缀缓存（DeepSeek 50× 价差）。
// 幂等文本替换；pi-runtime.js 每次安装/更新后重新应用，主进程启动时补一次。

const fs = require("fs");
const path = require("path");

const RPC_MODE_REL = path.join("dist", "modes", "rpc", "rpc-mode.js");

const ANCHOR = [
  '            case "abort_retry": {',
  "                session.abortRetry();",
  '                return success(id, "abort_retry");',
  "            }",
].join("\n");

const PATCHED = [
  '            case "abort_retry": {',
  "                session.abortRetry();",
  '                return success(id, "abort_retry");',
  "            }",
  '            case "abort_compaction": {',
  "                session.abortCompaction();",
  '                return success(id, "abort_compaction");',
  "            }",
].join("\n");

/** 对指定 pi 目录应用「abort_compaction RPC 命令」补丁；幂等。 */
function applyAbortCompactionPatch(piDir) {
  if (typeof piDir !== "string" || !piDir) return { ok: false, reason: "bad dir" };
  const file = path.join(piDir, RPC_MODE_REL);
  let source;
  try {
    source = fs.readFileSync(file, "utf8");
  } catch (error) {
    return { ok: false, reason: error && error.code === "ENOENT" ? "missing" : "read-failed" };
  }
  if (source.includes('case "abort_compaction":')) {
    return source.includes(ANCHOR) ? { ok: true, applied: false } : { ok: false, reason: "partial-format" };
  }
  if (!source.includes(ANCHOR)) return { ok: false, reason: "unexpected-format" };
  const patched = source.replace(ANCHOR, PATCHED);
  if (patched === source) return { ok: false, reason: "replace-noop" };
  try {
    fs.writeFileSync(file, patched);
  } catch (error) {
    return { ok: false, reason: "write-failed" };
  }
  return { ok: true, applied: true };
}

module.exports = { applyAbortCompactionPatch };
