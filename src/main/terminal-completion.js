"use strict";

// 终端补全引擎：按 Fig 规则（assets/terminal-specs）解析光标前的命令行，给出子命令、选项、参数候选。
// 规则是 ES 模块且带函数（生成器要执行 git branch 之类再解析输出），所以放在主进程按需 import。
// 自动弹出时只运行只读本机状态的生成器；会求值项目文件（make -qp 解析 Makefile）或联网
// （yarn 查 npms.io）的留到用户手动呼出时再跑，和按 Tab 让 shell 自己补全是同一个风险级别。

const { execFile } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const nodePath = require("node:path");
const { pathToFileURL } = require("node:url");
const { TerminalPathIndex, pathDirectories } = require("./terminal-path");

const SPEC_DIR = nodePath.join(__dirname, "..", "..", "assets", "terminal-specs");
const MAX_LINE = 4096;
const MAX_PATH_ENV = 32768;
const MAX_ITEMS = 60;
const MAX_DIR_ENTRIES = 2000;
const MAX_OUTPUT = 1024 * 1024;
const AUTO_TIMEOUT_MS = 1500;
const MANUAL_TIMEOUT_MS = 5000;
const CACHE_TTL_MS = 5000;
const MAX_CACHE_ENTRIES = 200;
const MAX_HISTORY_ITEMS = 3;
const HISTORY_SLOT = 3;
const DEFAULT_PRIORITY = 50;
const SPEC_COMMAND_PRIORITY = 55;
const PATH_COMMAND_PRIORITY = 42;
const MAX_PATH_DIRS = 80;
const WIN_EXEC_EXT_RE = /\.(?:exe|cmd|bat|com|ps1)$/i;
const UNSAFE_COMMAND_CHARS = /[\s\p{Cc}]/u;
const POWERSHELL_COMMAND_RE = /^[\p{L}\p{N}_][\p{L}\p{N}_.+-]*$/u;
const EXTRA_COMMANDS = [
  { name: "agy", description: "Antigravity AI 编码助手 CLI" },
  { name: "claude", description: "Claude Code AI 编程 CLI" },
  { name: "codex", description: "OpenAI Codex CLI" },
  { name: "pi", description: "Pi 编码智能体 CLI" },
  { name: "uv", description: "高速 Python 包与项目管理工具" },
  { name: "uvx", description: "运行 Python 工具包命令" },
  { name: "ruff", description: "高速 Python 代码检查与格式化工具" },
  { name: "pytest", description: "Python 单元测试框架" },
  { name: "clear", description: "清空终端屏幕内容" },
  { name: "pwd", description: "显示当前工作目录路径" },
  { name: "history", description: "显示或管理命令历史记录" },
  { name: "source", description: "在当前 Shell 中加载并执行脚本" },
  { name: "alias", description: "定义或显示 Shell 命令别名" },
  { name: "unalias", description: "移除已定义的命令别名" },
  { name: "which", description: "定位可执行命令的完整路径" },
  { name: "type", description: "查看命令类型与定义来源" },
  { name: "jobs", description: "列出当前会话的后台任务" },
  { name: "fg", description: "将后台任务切换到前台继续运行" },
  { name: "bg", description: "让暂停的任务在后台继续运行" },
  { name: "exit", description: "退出当前终端 Shell 会话" },
];
const SPEC_NAME_RE = /^[\w@+-][\w@.+-]*(?:\/[\w@+-][\w@.+-]*)*$/;
// 自动补全时允许执行的程序：只读本机状态，不会加载当前目录里的配置或代码。
const AUTO_SAFE_COMMANDS = new Set(["git", "ls", "cat", "head", "ps", "docker", "podman", "brew", "pip", "pip3", "conda", "tmux", "launchctl", "defaults", "systemctl"]);
// bash -c 脚本里出现在命令位置也无妨的 shell 关键字与内建命令。
const SHELL_WORDS = new Set(["until", "while", "if", "then", "else", "elif", "fi", "for", "in", "do", "done", "case", "esac", "[[", "]]", "[", "]", "!", "{", "}",
  "test", "true", "false", "echo", "printf", "cd", "pwd", "export", "local", "read", "set", "shift", "return", "exit", "basename", "dirname", "sed", "grep", "awk", "cut", "tr", "sort", "uniq", "wc"]);
const SHELLS = new Set(["sh", "bash", "zsh"]);
const SKIPPED = Object.freeze({ stdout: "", stderr: "", status: 1 });

function names(entry) {
  if (!entry) return [];
  const value = Array.isArray(entry.name) ? entry.name : [entry.name];
  return value.filter((name) => typeof name === "string" && name);
}

function list(value) {
  if (value == null) return [];
  return Array.isArray(value) ? value : [value];
}

function codePoints(text) {
  return Array.from(String(text)).length;
}

/**
 * 只取光标所在的最后一段命令（管道、&&、;、$( 之后），去掉开头的 VAR=value。
 * 返回已输完的词与正在输入的词；raw 保留引号与转义，用来算要删掉多少个字符。
 */
function tokenize(line) {
  const segments = [[]];
  let current = null;
  let quote = "";
  let redirect = false;
  const push = () => {
    if (!current) return;
    current.redirect = redirect;
    redirect = false;
    segments[segments.length - 1].push(current);
    current = null;
  };
  const split = () => {
    push();
    redirect = false;
    segments.push([]);
  };
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote) {
      current.raw += ch;
      if (ch === quote) quote = "";
      else if (ch === "\\" && quote === "\"" && i + 1 < line.length) {
        current.text += line[i + 1];
        current.raw += line[i + 1];
        i += 1;
      } else current.text += ch;
      continue;
    }
    if (/\s/.test(ch)) {
      push();
      continue;
    }
    if (ch === "|" || ch === "&" || ch === ";" || ch === "(" || ch === ")" || ch === "`") {
      split();
      if ((ch === "|" || ch === "&") && line[i + 1] === ch) i += 1;
      continue;
    }
    if (ch === "$" && line[i + 1] === "(") {
      split();
      i += 1;
      continue;
    }
    if (ch === ">" || ch === "<") {
      // 2>file、&>file 前面的 fd 不是参数；>&1 之类的复制 fd 后面没有文件名。
      if (current && /^\d*$/.test(current.raw)) current = null;
      push();
      while (line[i + 1] === ">" || line[i + 1] === "<" || line[i + 1] === "|") i += 1;
      if (line[i + 1] === "&") {
        i += 1;
        while (/[\d-]/.test(line[i + 1] || "")) i += 1;
        continue;
      }
      redirect = true;
      continue;
    }
    if (ch === "#" && !current) {
      // 注释之后不再补全。
      return null;
    }
    if (!current) current = { text: "", raw: "", quote: "" };
    if (ch === "\\" && i + 1 < line.length) {
      current.text += line[i + 1];
      current.raw += ch + line[i + 1];
      i += 1;
      continue;
    }
    if (ch === "'" || ch === "\"") {
      quote = ch;
      if (!current.raw) current.quote = ch;
      current.raw += ch;
      continue;
    }
    current.text += ch;
    current.raw += ch;
  }
  const typing = current || { text: "", raw: "", quote: "", redirect };
  if (current) {
    current.redirect = redirect;
  }
  const tokens = segments[segments.length - 1];
  while (tokens.length && !tokens[0].redirect && /^[A-Za-z_]\w*=/.test(tokens[0].raw)) tokens.shift();
  if (!tokens.length && /^[A-Za-z_]\w*=/.test(typing.raw) && !typing.redirect) return { tokens: [], current: { ...typing, assignment: true } };
  return { tokens, current: typing };
}

function matchScore(candidate, term, strategy) {
  if (!term) return 1;
  if (candidate.startsWith(term)) return 4;
  const lower = candidate.toLowerCase();
  const query = term.toLowerCase();
  if (lower.startsWith(query)) return 3;
  // 规则标了 fuzzy 的（如 npm 脚本名）也认中间连续出现，排在前缀匹配之后。
  if (strategy === "fuzzy" && lower.includes(query)) return 2;
  return 0;
}

/** 一个条目有多个名字（-m / --message）时只出一行，显示和输入最匹配的那个。 */
function bestName(entry, query, strategy) {
  let best = null;
  let bestScore = 0;
  for (const name of names(entry)) {
    const score = matchScore(name, query, strategy);
    if (score > bestScore) {
      best = name;
      bestScore = score;
    }
  }
  return best;
}

function escapeWord(text, quote) {
  if (quote) return text;
  return text.replace(/([\s\\'"$`!&|;<>(){}[\]*?#])/g, "\\$1");
}

function pathCommandName(filename, { win, shell }) {
  if (filename.startsWith(".") || UNSAFE_COMMAND_CHARS.test(filename)) return "";
  if (win && !WIN_EXEC_EXT_RE.test(filename)) return "";
  const name = win ? filename.replace(WIN_EXEC_EXT_RE, "") : filename;
  // PowerShell 的命令位置不支持 POSIX 反斜杠转义，仅提供可直接输入的命令名。
  if (shell === "powershell" && !POWERSHELL_COMMAND_RE.test(name)) return "";
  return name;
}

function separatorOf(option) {
  if (option.requiresSeparator === true || option.requiresEquals === true) return "=";
  return typeof option.requiresSeparator === "string" ? option.requiresSeparator : "";
}

function autoSafe(command, args) {
  const name = nodePath.basename(command).replace(/\.exe$/i, "");
  if (AUTO_SAFE_COMMANDS.has(name)) return true;
  if (!SHELLS.has(name)) return false;
  const index = args.indexOf("-c");
  if (index < 0 || typeof args[index + 1] !== "string") return false;
  const pieces = args[index + 1].split(/;|&&|\|\||\||\$\(|`|\(|\bdo\b|\bthen\b|\belse\b|\n/);
  return pieces.every((piece) => {
    const words = piece.trim().split(/\s+/).filter((word) => word && !/^[A-Za-z_]\w*=/.test(word));
    return !words.length || SHELL_WORDS.has(words[0]) || AUTO_SAFE_COMMANDS.has(words[0]);
  });
}

class SpecStore {
  constructor(dir = SPEC_DIR) {
    this.dir = dir;
    this.modules = new Map();
    this.index = null;
  }

  commands() {
    if (!this.index) {
      try {
        const parsed = JSON.parse(fs.readFileSync(nodePath.join(this.dir, "index.json"), "utf8"));
        this.index = Array.isArray(parsed.commands) ? parsed.commands : [];
      } catch {
        this.index = [];
      }
    }
    return this.index;
  }

  load(name) {
    if (typeof name !== "string" || !SPEC_NAME_RE.test(name) || name.split("/").includes("..")) return Promise.resolve(null);
    if (!this.modules.has(name)) {
      const file = nodePath.join(this.dir, `${name}.mjs`);
      this.modules.set(name, fs.promises.access(file)
        .then(() => import(pathToFileURL(file).href))
        .then((module) => {
          const spec = module.default;
          if (typeof spec === "function") return spec();
          return spec && typeof spec === "object" ? spec : null;
        })
        .catch(() => null));
    }
    return this.modules.get(name);
  }
}

class TerminalCompletion {
  constructor({ specs = new SpecStore(), history = null, env = process.env, homeDir = os.homedir(), run = execFile, now = Date.now, pathIndex = new TerminalPathIndex({ now }) } = {}) {
    this.specs = specs;
    this.history = history;
    this.env = env;
    this.homeDir = homeDir;
    this.run = run;
    this.now = now;
    this.cache = new Map();
    this.pathIndex = pathIndex;
  }

  /**
   * request: { line: 光标前文本, cwd, path: shell 上报的 PATH, histfile, shell, manual: 是否手动呼出 }
   * 返回候选列表，以及历史里最近一条以当前输入开头的命令剩下的部分（ghost，用作行内灰色预测）。
   */
  async complete(request = {}) {
    const line = typeof request.line === "string" ? request.line : "";
    if (!line.trim() && !request.manual) return { items: [], ghost: "" };
    if (line.length > MAX_LINE) return { items: [], ghost: "" };
    const parsed = tokenize(line);
    if (!parsed || parsed.current.assignment) return { items: [], ghost: "" };
    const context = {
      cwd: this.resolveCwd(request.cwd),
      shell: request.shell,
      path: typeof request.path === "string" && request.path.length <= MAX_PATH_ENV ? request.path : this.env.PATH || "",
      manual: request.manual === true,
      current: parsed.current,
      tokens: [...parsed.tokens.map((token) => token.text), parsed.current.text],
    };
    let items;
    if (parsed.current.redirect) items = await this.pathItems(parsed.current, false, context);
    else if (!parsed.tokens.length) items = await this.commandItems(parsed.current, context);
    else items = await this.specItems(parsed.tokens, parsed.current, context);
    let ghost = "";
    if (this.history && line.trim()) {
      const history = await this.history.load(request.histfile, request.shell);
      const prefix = parsed.tokens.map((token) => token.text);
      for (const item of items) item.usage = history.usage.get([...prefix, item.match || item.label].join(" ")) || 0;
      const matches = history.entries.filter((entry) => entry.command.length > line.length && entry.command.startsWith(line) && !entry.command.includes("\n"));
      ghost = matches.length ? matches[0].command.slice(line.length) : "";
      const frequent = [...matches].sort((a, b) => b.count - a.count || b.last - a.last).slice(0, MAX_HISTORY_ITEMS);
      items.push(...frequent.map((entry) => ({
        label: entry.command,
        insert: entry.command,
        term: line,
        match: entry.command,
        query: line,
        description: entry.count > 1 ? `用过 ${entry.count} 次` : "",
        kind: "history",
      })));
    }
    return { items: rank(items, parsed.current), ghost };
  }

  remember(command) {
    if (this.history) this.history.remember(command);
  }

  resolveCwd(value) {
    if (typeof value === "string" && nodePath.isAbsolute(value)) {
      try {
        if (fs.statSync(value).isDirectory()) return value;
      } catch {
        // Fall back to the home directory below.
      }
    }
    return this.homeDir;
  }

  async commandItems(current, context) {
    if (current.text.includes("/")) return this.pathItems(current, false, context);
    if (!current.text && !context.manual) return [];
    const seen = new Set();
    const items = [];
    const win = this.pathIndex.platform === "win32";
    const key = (name) => win ? name.toLowerCase() : name;
    const add = (command, priority) => {
      if (typeof command?.name !== "string" || !command.name) return;
      const { name, word = name, description = "" } = command;
      if (seen.has(key(name))) return;
      seen.add(key(name));
      items.push({ label: name, insert: `${word} `, term: current.raw, description, kind: "command", priority });
    };
    for (const command of this.specs.commands()) add(command, SPEC_COMMAND_PRIORITY);
    for (const command of EXTRA_COMMANDS) add(command, DEFAULT_PRIORITY);
    if (!current.text || !context.path) return items;
    const dirs = pathDirectories(context.path, context.cwd, this.pathIndex.platform).slice(0, MAX_PATH_DIRS);
    const options = { win, shell: context.shell };
    const files = await this.pathIndex.matchingNames(dirs, (file) => {
      const name = pathCommandName(file, options);
      return name && !seen.has(key(name)) && matchScore(name, current.text) > 0;
    });
    for (const file of files) {
      const name = pathCommandName(file, options);
      // 替换范围包含开头引号，按未引用的 Shell 词转义，并阻止命令位置的赋值和展开。
      const word = escapeWord(name, "").replace(/[=~^]/g, "\\$&");
      add({ name, word }, PATH_COMMAND_PRIORITY);
    }
    return items;
  }

  async specItems(tokens, current, context) {
    const spec = await this.specs.load(tokens[0].text);
    if (!spec) return (context.manual || current.text.includes("/")) ? this.pathItems(current, false, context) : [];
    const state = await this.walk(spec, tokens.slice(1));
    if (!state) return [];
    if (state.command) return this.specItems(state.command, current, context);
    if (state.redirect) return this.pathItems(current, false, context);
    return this.collect(state, current, context);
  }

  /** 沿已输完的词走规则：子命令、选项（含选项参数）、位置参数；遇到 isCommand（sudo git …）换成新命令。 */
  async walk(spec, tokens) {
    const state = { node: spec, persistent: [], pending: [], argIndex: 0, consumed: 0, afterDashDash: false, used: new Set() };
    state.persistent = persistentOptions([], spec);
    for (let i = 0; i < tokens.length; i += 1) {
      const token = tokens[i];
      if (token.redirect) continue;
      const text = token.text;
      if (state.pending.length) {
        const arg = state.pending[0];
        if (!(arg.isOptional || arg.isVariadic) || !text.startsWith("-")) {
          if (!arg.isVariadic) state.pending.shift();
          continue;
        }
        state.pending = [];
      }
      if (!state.afterDashDash && text === "--") {
        state.afterDashDash = true;
        continue;
      }
      if (!state.afterDashDash && text.length > 1 && text.startsWith("-")) {
        this.consumeOption(state, text);
        continue;
      }
      const subcommand = state.consumed === 0 ? findByName(state.node.subcommands, text) : null;
      if (subcommand) {
        state.node = await this.expand(subcommand);
        state.persistent = persistentOptions(state.persistent, state.node);
        state.argIndex = 0;
        state.consumed = 0;
        state.used = new Set();
        continue;
      }
      const arg = list(state.node.args)[state.argIndex];
      if (arg && arg.isCommand) return { command: tokens.slice(i) };
      if (arg && typeof arg.loadSpec === "string") {
        const loaded = await this.specs.load(arg.loadSpec);
        if (loaded) return this.walk(loaded, tokens.slice(i + 1));
      }
      state.consumed += 1;
      if (arg && !arg.isVariadic) state.argIndex += 1;
    }
    return state;
  }

  consumeOption(state, text) {
    const options = [...list(state.node.options), ...state.persistent];
    let option = findByName(options, text);
    let inline = false;
    if (!option) {
      for (const candidate of options) {
        const separator = separatorOf(candidate) || "=";
        const name = names(candidate).find((alias) => text.startsWith(`${alias}${separator}`));
        if (name) {
          option = candidate;
          inline = true;
          break;
        }
      }
    }
    if (!option && /^-[^-]{2,}$/.test(text) && !(state.node.parserDirectives && state.node.parserDirectives.flagsArePosixNoncompliant)) {
      // -abc 是 -a -b -c 的合写；只有最后一个可以带参数。
      const flags = [...text.slice(1)].map((ch) => findByName(options, `-${ch}`));
      if (flags.every(Boolean)) {
        for (const flag of flags) state.used.add(flag);
        option = flags[flags.length - 1];
      }
    }
    if (!option) return;
    state.used.add(option);
    if (!inline) state.pending = list(option.args).filter((arg) => arg && typeof arg === "object");
  }

  async expand(subcommand) {
    if (typeof subcommand.loadSpec !== "string") return subcommand;
    const loaded = await this.specs.load(subcommand.loadSpec);
    return loaded ? { ...loaded, name: subcommand.name } : subcommand;
  }

  async collect(state, current, context) {
    const items = [];
    const optionArg = state.pending[0];
    if (optionArg) {
      items.push(...await this.argItems(optionArg, current, context));
      if (!optionArg.isOptional) return items;
    }
    if (!state.afterDashDash && current.text.startsWith("-")) {
      const seen = new Set();
      for (const option of [...list(state.node.options), ...state.persistent]) {
        if (!option || option.hidden || seen.has(option)) continue;
        seen.add(option);
        if (state.used.has(option) && !option.isRepeatable) continue;
        const name = bestName(option, current.text);
        if (name) items.push(entryItem(option, name, current, "option", separatorOf(option) || " "));
      }
      return items;
    }
    if (state.consumed === 0) {
      for (const subcommand of list(state.node.subcommands)) {
        if (!subcommand || subcommand.hidden) continue;
        const name = bestName(subcommand, current.text);
        if (name) items.push(entryItem(subcommand, name, current, "subcommand", " "));
      }
      for (const suggestion of list(state.node.additionalSuggestions)) items.push(...suggestionItems([suggestion], current, "subcommand"));
    }
    const arg = list(state.node.args)[state.argIndex];
    if (arg) items.push(...await this.argItems(arg, current, context));
    return items;
  }

  async argItems(arg, current, context) {
    if (!arg || typeof arg !== "object") return [];
    if (arg.isCommand) return this.commandItems(current, context);
    const items = [...suggestionItems(list(arg.suggestions), current, "arg", arg.filterStrategy)];
    const templates = new Set(list(arg.template));
    if (arg.isScript) templates.add("filepaths");
    for (const generator of list(arg.generators)) {
      if (!generator || typeof generator !== "object") continue;
      if (generator.template) {
        for (const template of list(generator.template)) templates.add(template);
        continue;
      }
      items.push(...await this.generatorItems(generator, current, context, arg.filterStrategy));
    }
    if (templates.has("filepaths")) items.push(...await this.pathItems(current, false, context));
    else if (templates.has("folders")) items.push(...await this.pathItems(current, true, context));
    return items;
  }

  async generatorItems(generator, current, context, filterStrategy) {
    const term = queryTerm(generator, current);
    const execute = this.executor(context);
    let suggestions;
    try {
      const work = (async () => {
        if (typeof generator.custom === "function") {
          return generator.custom(context.tokens, execute, {
            currentWorkingDirectory: context.cwd,
            currentProcess: "",
            sshPrefix: "",
            environmentVariables: { ...this.env, PATH: context.path },
            searchTerm: term.text,
            isDangerous: false,
          });
        }
        const script = typeof generator.script === "function" ? generator.script(context.tokens) : generator.script;
        if (!script) return [];
        const output = Array.isArray(script)
          ? await execute({ command: String(script[0]), args: script.slice(1).map(String) })
          : await execute({ command: "bash", args: ["-c", String(script)] });
        if (typeof generator.postProcess === "function") return generator.postProcess(output.stdout, context.tokens);
        return output.stdout.split(generator.splitOn || "\n").filter((name) => name.trim()).map((name) => ({ name }));
      })();
      suggestions = await withTimeout(work, context.manual ? MANUAL_TIMEOUT_MS : AUTO_TIMEOUT_MS);
    } catch {
      return [];
    }
    return suggestionItems(list(suggestions), { ...current, text: term.text, raw: term.raw }, "arg", filterStrategy, true);
  }

  /** 给规则用的 executeCommand：只在会话目录里执行、带超时和输出上限，几秒内同样的调用复用结果。 */
  executor(context) {
    return async ({ command, args = [], cwd, env } = {}) => {
      if (typeof command !== "string" || !command) return SKIPPED;
      const argv = Array.isArray(args) ? args.map(String) : [];
      if (!context.manual && !autoSafe(command, argv)) return SKIPPED;
      const directory = typeof cwd === "string" && nodePath.isAbsolute(cwd) ? cwd : context.cwd;
      const key = JSON.stringify([directory, context.path, command, argv]);
      const cached = this.cache.get(key);
      if (cached && this.now() - cached.time < CACHE_TTL_MS) return cached.result;
      const result = new Promise((resolve) => {
        this.run(command, argv, {
          cwd: directory,
          env: { ...this.env, ...(env && typeof env === "object" ? env : {}), PATH: context.path, GIT_TERMINAL_PROMPT: "0", PAGER: "cat", NO_COLOR: "1" },
          timeout: context.manual ? MANUAL_TIMEOUT_MS : AUTO_TIMEOUT_MS,
          maxBuffer: MAX_OUTPUT,
          encoding: "utf8",
          windowsHide: true,
        }, (error, stdout, stderr) => {
          // Fig 的运行时会去掉输出末尾的换行，不少规则的 postProcess 依赖这一点（末尾空行会让解析抛错）。
          resolve({ stdout: String(stdout || "").trimEnd(), stderr: String(stderr || ""), status: error ? (typeof error.code === "number" ? error.code : 1) : 0 });
        });
      });
      this.cache.set(key, { time: this.now(), result });
      if (this.cache.size > MAX_CACHE_ENTRIES) this.cache.delete(this.cache.keys().next().value);
      return result;
    };
  }

  /** 路径补全：只列光标所在那一级目录，名字以已输入部分开头；目录补 /，文件补空格。 */
  async pathItems(current, foldersOnly, context) {
    const raw = openRaw(current);
    const slash = raw.lastIndexOf("/");
    const rawBase = raw.slice(slash + 1);
    const text = current.text;
    const textSlash = text.lastIndexOf("/");
    const dirPart = textSlash >= 0 ? text.slice(0, textSlash + 1) : "";
    const base = text.slice(textSlash + 1);
    let directory = dirPart || ".";
    if (directory.startsWith("~/")) directory = nodePath.join(this.homeDir, directory.slice(2));
    directory = nodePath.resolve(context.cwd, directory);
    let entries;
    try {
      entries = await fs.promises.readdir(directory, { withFileTypes: true });
    } catch {
      return [];
    }
    const items = [];
    for (const entry of entries.slice(0, MAX_DIR_ENTRIES)) {
      if (entry.name.startsWith(".") && !base.startsWith(".")) continue;
      if (matchScore(entry.name, base) === 0) continue;
      let isDirectory = entry.isDirectory();
      if (entry.isSymbolicLink()) {
        try {
          isDirectory = (await fs.promises.stat(nodePath.join(directory, entry.name))).isDirectory();
        } catch {
          isDirectory = false;
        }
      }
      if (foldersOnly && !isDirectory) continue;
      items.push({
        label: isDirectory ? `${entry.name}/` : entry.name,
        insert: finishWord(entry.name, current, isDirectory),
        term: rawBase,
        match: entry.name,
        query: base,
        description: "",
        kind: isDirectory ? "folder" : "file",
      });
    }
    return items;
  }
}

function persistentOptions(inherited, node) {
  return [...inherited, ...list(node.options).filter((option) => option && option.isPersistent)];
}

function findByName(entries, text) {
  return list(entries).find((entry) => entry && names(entry).includes(text)) || null;
}

/** 生成器可以只拿词的一部分做查询（如 getQueryTerm: "/" 只看最后一个 / 之后），采纳时也只替换这部分。 */
function queryTerm(generator, current) {
  const separator = generator.getQueryTerm;
  if (typeof separator === "string" && separator) {
    return { text: current.text.slice(current.text.lastIndexOf(separator) + 1), raw: current.raw.slice(current.raw.lastIndexOf(separator) + 1) };
  }
  if (typeof separator === "function") {
    try {
      const text = String(separator(current.text));
      if (current.raw.endsWith(text)) return { text, raw: text };
    } catch {
      // Keep the whole token as the query.
    }
  }
  return { text: current.text, raw: openRaw(current) };
}

/** 词以引号开头时，开头的引号留着不删，补上的值写在引号里面。 */
function openRaw(current) {
  return current.quote && current.raw.startsWith(current.quote) ? current.raw.slice(1) : current.raw;
}

/** 值后面接什么：目录接 /；在引号里先把引号闭合再接空格。 */
function finishWord(name, current, folder) {
  if (folder) return `${escapeWord(name, current.quote)}${name.endsWith("/") ? "" : "/"}`;
  return `${escapeWord(name, current.quote)}${current.quote || ""} `;
}

function entryItem(entry, name, current, kind, suffix) {
  const insertValue = typeof entry.insertValue === "string" ? entry.insertValue : "";
  return {
    label: name,
    aliases: names(entry).filter((alias) => alias !== name),
    insert: insertValue || `${name}${suffix}`,
    term: current.raw,
    match: name,
    query: current.text,
    description: typeof entry.description === "string" ? entry.description : "",
    kind,
    priority: typeof entry.priority === "number" ? entry.priority : DEFAULT_PRIORITY,
  };
}

function suggestionItems(suggestions, current, kind, filterStrategy, generated = false) {
  const items = [];
  for (const suggestion of suggestions) {
    const entry = typeof suggestion === "string" ? { name: suggestion } : suggestion;
    if (!entry || typeof entry !== "object" || entry.hidden) continue;
    const type = entry.type === "folder" || entry.type === "file" ? entry.type : kind;
    const name = bestName(entry, current.text, filterStrategy);
    if (name) {
      items.push({
        label: typeof entry.displayName === "string" && entry.displayName ? entry.displayName : name,
        insert: typeof entry.insertValue === "string" ? entry.insertValue : finishWord(name, current, type === "folder"),
        term: openRaw(current),
        match: name,
        query: current.text,
        description: typeof entry.description === "string" ? entry.description : "",
        kind: type,
        priority: typeof entry.priority === "number" ? entry.priority : DEFAULT_PRIORITY,
        filterStrategy,
        generated,
      });
    }
  }
  return items;
}

/** 过滤、排序、去重，并把 insert 里的 {cursor} 换成采纳后光标要回退的字符数。 */
function rank(items, current) {
  const scored = [];
  items.forEach((item, index) => {
    const query = typeof item.query === "string" ? item.query : current.text;
    const score = matchScore(item.match || item.label, query, item.filterStrategy);
    if (score === 0) return;
    // 已经完整输入的名字不必再提示；目录例外，采纳后还能补上 /。
    if ((item.match || item.label) === query && item.kind !== "folder") return;
    scored.push({ item, score, index });
  });
  scored.sort((a, b) => b.score - a.score
    || (b.item.usage || 0) - (a.item.usage || 0)
    || (b.item.priority ?? DEFAULT_PRIORITY) - (a.item.priority ?? DEFAULT_PRIORITY)
    || a.index - b.index);
  // 历史命令排在前几个规则候选之后：既不挤掉最可能的子命令，也不会被几十个选项压到列表底部。
  const others = scored.filter(({ item }) => item.kind !== "history");
  const ordered = [...others.slice(0, HISTORY_SLOT), ...scored.filter(({ item }) => item.kind === "history"), ...others.slice(HISTORY_SLOT)];
  const seen = new Set();
  const result = [];
  for (const { item } of ordered) {
    const key = `${item.kind}\0${item.label}\0${item.insert}`;
    if (seen.has(key)) continue;
    seen.add(key);
    let insert = item.insert;
    let cursorBack = 0;
    const marker = insert.indexOf("{cursor}");
    if (marker >= 0) {
      cursorBack = codePoints(insert.slice(marker + "{cursor}".length));
      insert = insert.replace("{cursor}", "");
    }
    result.push({
      label: item.label,
      aliases: item.aliases && item.aliases.length ? item.aliases : undefined,
      insert,
      replace: codePoints(item.term),
      cursorBack,
      description: item.description.slice(0, 500),
      kind: item.kind,
    });
    if (result.length >= MAX_ITEMS) break;
  }
  return result;
}

function withTimeout(promise, ms) {
  let timer;
  return Promise.race([
    Promise.resolve(promise).finally(() => clearTimeout(timer)),
    new Promise((resolve) => { timer = setTimeout(() => resolve([]), ms); }),
  ]);
}

module.exports = { TerminalCompletion, SpecStore, tokenize, autoSafe, matchScore, escapeWord, rank, SPEC_DIR };
