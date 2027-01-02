"use strict";

// 识别只读探索工具与简单查阅命令，供对话步骤聚合（正在探索 / 已探索）与审阅过滤共用。
const READ_LOOKUP_TOOLS = new Set([
  "read", "read_file", "read_text_file", "read_multiple_files", "read_many_files",
  "read_image", "read_media_file", "view_image", "view_file", "view_file_outline",
  "view_code_item", "describe_image", "get_file_info",
]);
const LIST_LOOKUP_TOOLS = new Set([
  "ls", "list_dir", "list_files", "list_directory", "list_directory_with_sizes", "directory_tree",
]);
const SEARCH_LOOKUP_TOOLS = new Set([
  "grep", "grep_search", "glob", "find", "find_by_name", "search", "search_files", "search_code", "file_search",
]);
const WEB_SEARCH_TOOLS = new Set(["web_search", "search_web"]);
const LOOKUP_TOOLS = new Set([...READ_LOOKUP_TOOLS, ...LIST_LOOKUP_TOOLS, ...SEARCH_LOOKUP_TOOLS]);
const SHELL_TOOLS = new Set(["bash", "pwsh", "powershell", "shell", "exec", "exec_command", "run_command"]);

function activityToolName(item) {
  return String(item?.name || "").toLowerCase().split(/[./]|__/).pop();
}

function classifyShellLookup(command) {
  if (typeof command !== "string" || /[\r\n;<>&$\x60(){}]|\s--pre(?:=|\s)/.test(command)) return null;
  const trimmed = command.trim();
  if (!trimmed) return null;
  const [first, ...pipes] = trimmed.split("|");
  if (!pipes.every((part) => /^\s*(?:head|tail|grep|rg|select-object|select-string|measure-object|wc|sort|uniq)(?:\s|$)/i.test(part))) {
    return null;
  }
  if (/^(?:cat|head|tail|type|get-content)(?:\s|$)/i.test(first)) return "file";
  if (/^(?:ls|dir|git\s+ls-files|get-childitem)(?:\s|$)/i.test(first)) return "list";
  if (/^(?:rg|grep|findstr|git\s+(?:grep|status|diff|log)|select-string)(?:\s|$)/i.test(first)) return "search";
  return null;
}

function isLocalLookup(item) {
  const name = activityToolName(item);
  if (LOOKUP_TOOLS.has(name)) return true;
  if (name === "artifact" || name === "draw_diagram") return item?.args?.action === "read";
  if (!SHELL_TOOLS.has(name)) return false;
  // 只识别简单查阅命令。重定向、命令组合、执行外部程序的选项等保留命令摘要。
  const command = item?.args?.command ?? item?.args?.cmd ?? item?.args?.CommandLine;
  return classifyShellLookup(command) !== null;
}

/**
 * 判断工具是否属于只读探索步骤并返回聚合桶："file" | "search" | "list" | null。
 * 连续的探索调用将合并为单行「正在探索 / 已探索 N 个文件、M 次搜索」。
 */
function classifyExplorationBucket(item) {
  if (!item) return null;
  const name = activityToolName(item);
  if (READ_LOOKUP_TOOLS.has(name)) return "file";
  if (LIST_LOOKUP_TOOLS.has(name)) return "list";
  if (SEARCH_LOOKUP_TOOLS.has(name) || WEB_SEARCH_TOOLS.has(name)) return "search";
  if (name === "artifact" || name === "draw_diagram") return item.args?.action === "read" ? "file" : null;
  if (SHELL_TOOLS.has(name)) {
    const command = item.args?.command ?? item.args?.cmd ?? item.args?.CommandLine;
    return classifyShellLookup(command);
  }
  return null;
}

if (typeof module !== "undefined") {
  module.exports = { SHELL_TOOLS, LOOKUP_TOOLS, activityToolName, isLocalLookup, classifyExplorationBucket };
}
