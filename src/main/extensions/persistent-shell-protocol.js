// 持久 shell 的命令协议。
//
// 长驻 `bash -s` 从 stdin 逐条读命令执行。因为管道无法告诉调用方「命令跑完了」，
// 每条命令后追加一行哨兵，携带序号与退出码，写回 stdout。
//
// 为什么不用独立的 fd 3：Windows + MSYS2 的 fd 表只覆盖 0/1/2，node spawn 建立的
// 额外 pipe 不进入 MSYS 的 fd 映射，`>&3` 实测直接报 Bad file descriptor。
//
// 所以哨兵走 stdout，靠「整行以 <nonce>:<seq>:<rc> 结尾」识别，并把它从输出流里
// 剥离。命令自身的重定向（`cmd > file`）只作用于那一行，不影响紧随其后的哨兵语句。
"use strict";

const NONCE_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";
const NONCE_LENGTH = 10;

function createNonce(random = Math.random) {
  let value = "";
  for (let index = 0; index < NONCE_LENGTH; index += 1) {
    value += NONCE_ALPHABET[Math.floor(random() * NONCE_ALPHABET.length)];
  }
  return value;
}

/** Windows 路径转 MSYS 可接受的 POSIX 形式：D:\a\b → D:/a/b，\\srv\share → //srv/share */
function toPosixPath(value) {
  return String(value || "").replace(/\\/g, "/");
}

/** 单引号包裹，内部单引号按 POSIX 规则断开拼接 */
function quoteShellArg(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

const SENTINEL_PRINTF = (nonce, seq) => `printf '%s:%s:%d\\n' '${nonce}' '${seq}' "$__pi_rc"`;

/**
 * 构造写入 shell stdin 的一批内容。
 * 哨兵必须在命令之后的独立语句里，才能拿到 `$?` 且不被命令的重定向带走。
 * cwd 切换失败必须说出来并让本次命令失败：静默跳过的话命令会跑在上一个目录里，
 * 结果看起来还是成功的（项目被删/外接盘未挂载时最坑）。
 */
function buildCommandBatch({ nonce, seq, command, cwd }) {
  const target = quoteShellArg(toPosixPath(cwd));
  return `${[
    "__pi_cd=0",
    `cd -- ${target} 2>/dev/null || __pi_cd=1`,
    'if [ "$__pi_cd" = 1 ]; then',
    `  printf 'pi-desktop: 无法进入工作目录 %s\\n' ${target} >&2`,
    "  __pi_rc=1",
    "else",
    command,
    "  __pi_rc=$?",
    "fi",
    SENTINEL_PRINTF(nonce, seq),
  ].join("\n")}\n`;
}

/**
 * 流式扫描 stdout：可识别的哨兵行被扣下交给 onSentinel，其余原样交给 onOutput。
 * 用行尾匹配而非行首，因此命令末尾没有换行时（printf 'x'）也能正确拆分。
 */
function createSentinelScanner({ nonce, onOutput, onSentinel }) {
  const pattern = new RegExp(`^(.*?)${nonce}:(\\d+):(\\d+)$`);
  let buffer = "";

  function handleLine(line) {
    const match = pattern.exec(line);
    if (!match) {
      onOutput(`${line}\n`);
      return;
    }
    if (match[1]) onOutput(match[1]);
    onSentinel(Number(match[2]), Number(match[3]));
  }

  return {
    push(chunk) {
      buffer += chunk;
      let index;
      while ((index = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, index).replace(/\r$/, "");
        buffer = buffer.slice(index + 1);
        handleLine(line);
      }
    },
    /** shell 退出时把没有换行结尾的残余输出交出去 */
    flush() {
      if (!buffer) return;
      const rest = buffer;
      buffer = "";
      onOutput(rest);
    },
  };
}

module.exports = { buildCommandBatch, createNonce, createSentinelScanner, toPosixPath };
