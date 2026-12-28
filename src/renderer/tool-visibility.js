"use strict";

// 只过滤对话里的例行查阅。工具状态、结果和审阅栏仍使用完整记录。
const LOOKUP_TOOLS = new Set([
  "read", "read_file", "read_text_file", "read_multiple_files", "read_many_files",
  "read_image", "read_media_file", "view_image", "describe_image", "get_file_info",
  "ls", "list_dir", "list_files", "list_directory", "list_directory_with_sizes", "directory_tree",
  "grep", "glob", "find", "search", "search_files", "search_code", "file_search",
]);
const SHELL_TOOLS = new Set(["bash", "pwsh", "powershell", "shell", "exec", "exec_command"]);

function activityToolName(item) {
  return String(item.name || "").toLowerCase().split(/[./]|__/).pop();
}

function isLocalLookup(item) {
  const name = activityToolName(item);
  if (LOOKUP_TOOLS.has(name)) return true;
  if (name === "artifact" || name === "draw_diagram") return item.args?.action === "read";
  if (!SHELL_TOOLS.has(name)) return false;
  // 只识别简单查阅命令。重定向、命令组合、执行外部程序的选项等保留命令摘要。
  const command = item.args?.command ?? item.args?.cmd;
  if (typeof command !== "string" || /[\r\n;<>&$\x60(){}]|\s--pre(?:=|\s)/.test(command)) return false;
  const [first, ...pipes] = command.trim().split("|");
  return /^(?:cat|head|tail|ls|dir|type|rg|grep|findstr|git\s+(?:grep|ls-files)|get-content|get-childitem|select-string)(?:\s|$)/i.test(first)
    && pipes.every((part) => /^\s*(?:head|tail|grep|rg|select-object|select-string|measure-object)(?:\s|$)/i.test(part));
}

if (typeof module !== "undefined") module.exports = { SHELL_TOOLS, activityToolName, isLocalLookup };
