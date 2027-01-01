"use strict";

// 计划模式的判定逻辑（纯函数，可单测）：哪些工具调用会改动项目、哪些 bash 命令只是查看。
// 宁可误拦也不放过：拿不准的命令一律拦下，模型会在拦截原因里看到该怎么做。

const { READ_ACTIONS: REMOTE_PC_READ_ACTIONS } = require("./remote-pc-spec");

const PLAN_CUSTOM_TYPE = "pi-desktop-plan-mode";

// 会改动文件、远程主机，或能运行任意代码的工具：计划模式下一律拦截
const BLOCKED_TOOLS = new Set([
  "edit", "write", "apply_patch", "powershell", "generate_image", "ssh_exec", "ssh_transfer", "test_run", "test_cancel", "window_debug",
]);

// 浏览器只允许打开和查看页面；点击、输入、执行脚本，以及往项目里写截图 / 诊断 / 跟踪文件都留到执行阶段
const BROWSER_READ_ACTIONS = new Set(["open", "goto", "snapshot", "wait", "tabs", "select_tab", "console", "network", "close", "hover", "mouse_move"]);

// 只读的常用命令（参数再按下面的规则逐个检查）
const READ_COMMANDS = new Set([
  "cat", "head", "tail", "less", "more", "wc", "sort", "uniq", "cut", "tr", "nl", "column", "diff", "cmp", "comm",
  "stat", "file", "du", "df", "ls", "tree", "pwd", "echo", "printf", "which", "whereis", "type", "realpath", "readlink",
  "dirname", "basename", "date", "uname", "whoami", "id", "hostname", "ps", "grep", "egrep", "fgrep", "rg", "ag", "ack",
  "fd", "find", "jq", "yq", "sed", "awk", "gawk", "true", "false", "test", "[", "cd", "md5", "md5sum", "shasum",
  "sha1sum", "sha256sum", "cloc", "tokei", "hexdump", "xxd", "od", "strings", "git", "npm", "pnpm", "yarn", "curl", "wget",
  "node", "python", "python3", "go", "cargo", "rustc", "java", "ruby", "php", "deno", "bun",
]);

const GIT_READ = new Set([
  "status", "log", "diff", "show", "blame", "shortlog", "describe", "rev-parse", "rev-list", "ls-files", "ls-tree",
  "cat-file", "merge-base", "show-ref", "grep", "whatchanged", "count-objects", "for-each-ref", "name-rev", "cherry", "version", "help",
]);
const GIT_BRANCH_LIST_FLAGS = /^(-a|-r|-v|-vv|-l|--list|--all|--remotes|--verbose|--show-current|--merged|--no-merged|--contains|--no-contains|--sort=.*|--format=.*|--color.*|--no-color|--points-at)$/;
const PACKAGE_READ = {
  npm: new Set(["ls", "list", "la", "ll", "view", "v", "info", "show", "outdated", "why", "explain", "help", "search", "root", "prefix", "--version", "-v"]),
  pnpm: new Set(["ls", "list", "why", "outdated", "view", "info", "root", "--version", "-v"]),
  yarn: new Set(["list", "why", "info", "--version", "-v"]),
};
// 这些解释器 / 工具链只允许查版本：其他参数都可能执行任意代码
const VERSION_ONLY = new Set(["node", "python", "python3", "go", "cargo", "rustc", "java", "ruby", "php", "deno", "bun"]);
const VERSION_FLAGS = new Set(["--version", "-v", "-V", "version", "-version"]);

/**
 * 把一行 shell 命令切成若干段（按 && || ; | & 换行），每段是去掉引号后的参数列表。
 * 输出重定向到文件（> >>）记为 redirect；2>&1 和重定向到 /dev/null 不算写文件。
 * 命令替换 / 进程替换一律视为无法判断，返回 null。
 */
function splitCommand(command) {
  const text = String(command || "");
  if (/`|\$\(|<\(|>\(/.test(text)) return null;
  const segments = [];
  let tokens = [];
  let current = "";
  let hasToken = false;
  let quote = null;
  let redirect = false;
  const pushToken = () => {
    if (hasToken) tokens.push(current);
    current = "";
    hasToken = false;
  };
  const pushSegment = () => {
    pushToken();
    if (tokens.length) segments.push(tokens);
    tokens = [];
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (c === quote) quote = null;
      else if (c === "\\" && quote === '"' && i + 1 < text.length) current += text[++i];
      else current += c;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      hasToken = true;
      continue;
    }
    if (c === "\\") {
      if (i + 1 < text.length) {
        current += text[++i];
        hasToken = true;
      }
      continue;
    }
    if (c === ">" || (c === "&" && text[i + 1] === ">")) {
      // 前面紧挨着的文件描述符数字（2>）不是参数
      if (/^\d$/.test(current)) {
        current = "";
        hasToken = false;
      }
      let j = c === "&" ? i + 2 : i + 1;
      if (text[j] === ">") j++;
      if (text[j] === "&" && /\d/.test(text[j + 1] || "")) {
        i = j + 1; // 2>&1：只是合并输出
        continue;
      }
      while (text[j] === " " || text[j] === "\t") j++;
      if (text.startsWith("/dev/null", j) && !/[^\s;&|]/.test(text[j + 9] || " ")) {
        pushToken();
        i = j + 8;
        continue;
      }
      redirect = true;
      pushToken();
      i = j - 1;
      continue;
    }
    if (c === "<") {
      pushToken();
      continue;
    }
    if (c === " " || c === "\t") {
      pushToken();
      continue;
    }
    if (c === "\n" || c === ";" || c === "|" || c === "&") {
      pushSegment();
      if ((c === "|" || c === "&") && text[i + 1] === c) i++;
      continue;
    }
    current += c;
    hasToken = true;
  }
  if (quote) return null;
  pushSegment();
  return { segments, redirect };
}

const optionArgs = (args) => args.filter((arg) => !arg.startsWith("-"));
const hasFlag = (args, pattern) => args.some((arg) => pattern.test(arg));

/** 单段命令是否只读；不是时返回原因。 */
function segmentProblem(tokens) {
  let args = tokens.slice();
  // 前置的环境变量赋值（FOO=1 cmd）不影响判断
  while (args.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(args[0])) args.shift();
  if (!args.length) return null;
  const name = args[0].replace(/^.*[\\/]/, "");
  const rest = args.slice(1);
  if (!READ_COMMANDS.has(name)) return `${name} 不在只读命令白名单里`;
  if (VERSION_ONLY.has(name)) return rest.length === 1 && VERSION_FLAGS.has(rest[0]) ? null : `${name} 只允许查看版本`;
  switch (name) {
    case "find":
      return hasFlag(rest, /^-(exec|execdir|ok|okdir|delete|fprint|fprint0|fprintf|fls)$/) ? "find 不能执行命令或删除 / 写文件" : null;
    case "fd":
      return hasFlag(rest, /^(-x|-X|--exec|--exec-batch)$/) ? "fd 不能执行命令" : null;
    case "rg":
      return hasFlag(rest, /^--pre(=|$)/) ? "rg --pre 会执行命令" : null;
    case "sort":
    case "tree":
      return hasFlag(rest, /^(-o|--output)(=|$)/) ? `${name} 不能写文件` : null;
    case "uniq":
      return optionArgs(rest).length > 1 ? "uniq 带输出文件参数时会写文件" : null;
    case "yq":
      return hasFlag(rest, /^(-i|--inplace)$/) ? "yq -i 会改写文件" : null;
    case "sed":
      if (hasFlag(rest, /^(-i|--in-place)/) || hasFlag(rest, /^-[a-zA-Z]*i/)) return "sed -i 会改写文件";
      return optionArgs(rest).some((arg) => /(^|[/;{}\s])[wWe](\s|$)/.test(arg)) ? "sed 脚本里的 w / e 命令会写文件或执行命令" : null;
    case "awk":
    case "gawk":
      return rest.some((arg) => /system|getline|[>|]/.test(arg)) ? "awk 脚本不能执行命令或写文件" : null;
    case "curl":
      return hasFlag(rest, /^(-o|-O|--output|--remote-name|-T|--upload-file|-d|--data.*|-F|--form.*|-X|--request|-K|--config)(=|$)/) || hasFlag(rest, /^-[a-zA-Z]*[oOTdFXK]/)
        ? "curl 只能发 GET 请求并输出到终端"
        : null;
    case "wget": {
      const toStdout = rest.some((arg, index) => arg === "-O-" || arg === "--output-document=-" || /^-[a-zA-Z]*O-$/.test(arg) || ((arg === "-O" || /^-[a-zA-Z]*O$/.test(arg)) && rest[index + 1] === "-"));
      return toStdout ? null : "wget 只能用 -O - 输出到终端";
    }
    case "git":
      return gitProblem(rest);
    case "npm":
    case "pnpm":
    case "yarn": {
      const sub = rest.find((arg) => !arg.startsWith("-") || VERSION_FLAGS.has(arg));
      if (name === "npm" && sub === "audit") return rest.includes("fix") ? "npm audit fix 会改依赖" : null;
      return sub && PACKAGE_READ[name].has(sub) ? null : `${name} ${sub || ""} 会改动依赖或执行脚本`.replace(/\s+/g, " ");
    }
    default:
      return null;
  }
}

function gitProblem(args) {
  let index = 0;
  // 全局选项：-c 能改 pager / alias 从而执行任意命令，直接拒绝
  while (index < args.length && args[index].startsWith("-")) {
    const option = args[index];
    if (option === "-c" || option.startsWith("--config-env") || option.startsWith("--exec-path")) return "git -c 可能执行任意命令";
    index += option === "-C" || option === "--git-dir" || option === "--work-tree" ? 2 : 1;
  }
  const sub = args[index];
  const rest = args.slice(index + 1);
  if (!sub) return null;
  if (hasFlag(rest, /^--output(=|$)/) || hasFlag(rest, /^--ext-diff$/)) return "git 不能写文件或调用外部程序";
  if (GIT_READ.has(sub)) return null;
  if (sub === "branch") return rest.every((arg) => GIT_BRANCH_LIST_FLAGS.test(arg)) ? null : "git branch 只能列出分支";
  if (sub === "tag") return !rest.length || (hasFlag(rest, /^(-l|--list)$/) && !hasFlag(rest, /^(-d|--delete|-a|--annotate|-s|--sign|-f|--force|-m|--message.*|-F|--file.*)$/)) ? null : "git tag 只能列出标签";
  if (sub === "remote") return !rest.length || rest.every((arg) => arg === "-v" || arg === "--verbose") || rest[0] === "show" || rest[0] === "get-url" ? null : "git remote 只能查看";
  if (sub === "config") return hasFlag(rest, /^(--get|--get-all|--get-regexp|--list|-l)$/) && !hasFlag(rest, /^--(unset|add|replace|rename|remove)/) ? null : "git config 只能读取";
  if (sub === "stash") return rest[0] === "list" || rest[0] === "show" ? null : "git stash 只能查看";
  if (sub === "worktree") return rest[0] === "list" ? null : "git worktree 只能查看";
  return `git ${sub} 会改动仓库`;
}

/** bash 命令是否只读：返回 null 表示放行，否则返回原因。 */
function bashProblem(command) {
  const parsed = splitCommand(command);
  if (!parsed) return "命令里有命令替换或未闭合的引号，无法确认它只读";
  if (parsed.redirect) return "命令会把输出写进文件";
  if (!parsed.segments.length) return "空命令";
  for (const segment of parsed.segments) {
    const problem = segmentProblem(segment);
    if (problem) return problem;
  }
  return null;
}

/**
 * 计划模式下这次工具调用要不要拦：返回拦截原因（给模型看），放行时返回 null。
 * 不在名单里的工具（read / grep / find / ls / artifact / database 只读查询 / MCP 等）照常可用。
 */
function planBlockReason(toolName, input) {
  const args = input && typeof input === "object" ? input : {};
  let problem = null;
  if (BLOCKED_TOOLS.has(toolName)) problem = `${toolName} 会改动文件或运行代码`;
  else if (toolName === "bash") problem = bashProblem(args.command);
  else if (toolName === "browser" && !BROWSER_READ_ACTIONS.has(args.action)) problem = `浏览器 ${args.action || ""} 操作会改动页面或写文件`.replace(/\s+/g, " ");
  else if (toolName === "database" && args.action === "execute") problem = "数据库 execute 会修改数据";
  else if (toolName === "remote_pc" && !REMOTE_PC_READ_ACTIONS.includes(args.action)) problem = "remote_pc 会让其他电脑执行任务";
  if (!problem) return null;
  return `计划模式：这次调用被拦截（${problem}）。计划模式下只调研、不改动——可以读文件、搜索、运行只读命令（cat/ls/rg/git status/log/diff 等）。` +
    "把要做的改动写进方案，用 exit_plan_mode 提交；用户批准后计划模式会关闭，再动手。";
}

// 计划模式下给模型的说明（以隐藏消息注入；模型自己进入计划模式时作为 enter_plan_mode 的结果返回）
const PLAN_INSTRUCTION = [
  "【计划模式】用户开启了计划模式：先调研、出方案，用户批准之前不要做任何改动。",
  "- 只用只读的方式了解情况：读文件、搜索代码、运行只读命令（cat、ls、rg、git status/log/diff 等）、查资料。修改文件、安装依赖、运行测试、提交代码的调用都会被拦截。",
  "- 需求有歧义时，先在聊天里问一两个具体问题，得到回答再出方案。",
  "- 方案准备好后调用 exit_plan_mode，把完整方案（Markdown）放进 plan 参数：目标、关键发现、要改的文件和具体改法（按步骤）、风险与验证方式。具体到可以直接照做；拿不准的地方写成待确认问题。不要在聊天里重复方案内容。",
  "- 用户批准后计划模式自动关闭，你接着在同一轮里按方案实施；用户要求修改时，按反馈调整后再次调用 exit_plan_mode。",
  "- 如果用户只是提问或闲聊，直接回答，不必出方案。",
].join("\n");

// 方案审批：exit_plan_mode 通过扩展 UI 的 select 请求等待用户决定，桌面端认出这个标题后在聊天里的方案卡片上作答
const PLAN_REVIEW_TITLE = "pi-desktop:plan-review";
// 桌面端不认识这个请求时（例如旧版本）退化为普通选择框的选项
const PLAN_REVIEW_OPTIONS = ["按方案执行", "继续完善方案"];

/** 解析用户的审批结果：桌面端回 JSON；退化的选择框回选项文字；取消 / 中断为 undefined。 */
function parsePlanDecision(raw) {
  if (typeof raw !== "string" || !raw) return { decision: "cancel" };
  if (raw === PLAN_REVIEW_OPTIONS[0]) return { decision: "approve" };
  if (raw === PLAN_REVIEW_OPTIONS[1]) return { decision: "revise", feedback: "" };
  try {
    const data = JSON.parse(raw);
    if (data && data.decision === "approve") return { decision: "approve", plan: typeof data.plan === "string" ? data.plan : "" };
    if (data && data.decision === "revise") return { decision: "revise", feedback: typeof data.feedback === "string" ? data.feedback.trim() : "" };
  } catch {
    // 不是 JSON：按取消处理
  }
  return { decision: "cancel" };
}

function approvedText(editedPlan) {
  const head = "用户批准了方案，计划模式已关闭，现在可以修改文件了。按方案开始实施：用 todo_batch 跟踪步骤，完成后简要汇报改了什么、怎么验证的。";
  return editedPlan ? `${head}\n\n用户在批准前修改了方案，以下面这版为准：\n\n${editedPlan}` : head;
}

function reviseText(feedback) {
  return (feedback ? `用户希望继续完善方案：\n${feedback}\n\n` : "用户希望继续完善方案，但没有写具体意见：先问清楚要改哪里。\n\n") +
    "仍在计划模式（只读）。按反馈调整后，再次调用 exit_plan_mode 提交完整的新方案。";
}

const CANCEL_TEXT = "用户没有批准这个方案。停下来，不要开始实施，等待用户的下一条消息。";

module.exports = {
  BLOCKED_TOOLS,
  BROWSER_READ_ACTIONS,
  CANCEL_TEXT,
  PLAN_CUSTOM_TYPE,
  PLAN_INSTRUCTION,
  PLAN_REVIEW_OPTIONS,
  PLAN_REVIEW_TITLE,
  approvedText,
  bashProblem,
  parsePlanDecision,
  planBlockReason,
  reviseText,
  splitCommand,
};
