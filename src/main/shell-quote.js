// shell 回退路径的参数引用。
//
// ENOENT 回退（Windows 上 git 只有 cmd shim 时）会把 args 交给 shell 重新解析，
// 于是分支名、文件路径、提交信息里的 `& ; | < >` 会变成 shell 语法 —— 一条
// `git checkout` 就能被升级成任意命令执行。这里给每个参数加引号再交出去。
//
// POSIX 的 sh 可以完全安全地引用（单引号里没有转义）。
// cmd.exe 无法完整引用（%VAR% 仍会展开、引号规则畸形），所以遇到元字符宁可
// 明确报错，也不静默执行一个语义不同的命令。
"use strict";

const CMD_METACHARACTERS = /["%!^&|<>()]/;

function shellQuoteArg(value, platform = process.platform) {
  const text = String(value);
  if (platform === "win32") {
    if (CMD_METACHARACTERS.test(text)) {
      throw new Error(`参数含 cmd 元字符，拒绝经 shell 执行：${text}`);
    }
    return /\s/.test(text) ? `"${text}"` : text;
  }
  return `'${text.replace(/'/g, "'\\''")}'`;
}

/** 把整组参数逐个引用；任何参数无法安全传递时抛错。 */
function shellQuoteArgs(args, platform = process.platform) {
  return args.map((arg) => shellQuoteArg(arg, platform));
}

module.exports = { shellQuoteArg, shellQuoteArgs };
