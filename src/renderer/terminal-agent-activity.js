"use strict";

(function (root) {
  function create({ tokenizeShell, WRAPPER_COMMANDS, stripAnsi }) {
    const TEMPLATE_PARAM_RE = /\{\{\s*([A-Za-z0-9_.-]+)(?::([^}]*))?\s*\}\}/g;
    let splitSeq = 0;

    function createLeaf(paneId, sessionId) {
      return { type: "leaf", paneId, sessionId };
    }

    function splitLeaf(tree, targetPaneId, direction, newPaneId, newSessionId) {
      if (!tree) return createLeaf(newPaneId, newSessionId);
      if (tree.type === "leaf") {
        if (tree.paneId !== targetPaneId) return tree;
        splitSeq += 1;
        return {
          type: "split",
          id: `sp_${splitSeq}`,
          direction: direction === "vertical" ? "vertical" : "horizontal",
          ratio: 0.5,
          first: tree,
          second: createLeaf(newPaneId, newSessionId),
        };
      }
      const nextFirst = splitLeaf(tree.first, targetPaneId, direction, newPaneId, newSessionId);
      if (nextFirst !== tree.first) return { ...tree, first: nextFirst };
      const nextSecond = splitLeaf(tree.second, targetPaneId, direction, newPaneId, newSessionId);
      if (nextSecond !== tree.second) return { ...tree, second: nextSecond };
      return tree;
    }

    function removeLeaf(tree, targetPaneId) {
      if (!tree) return null;
      if (tree.type === "leaf") {
        return tree.paneId === targetPaneId ? null : tree;
      }
      const first = removeLeaf(tree.first, targetPaneId);
      const second = removeLeaf(tree.second, targetPaneId);
      if (!first && !second) return null;
      if (!first) return second;
      if (!second) return first;
      if (first === tree.first && second === tree.second) return tree;
      return { ...tree, first, second };
    }

    function setSplitRatio(tree, splitId, ratio) {
      const clamped = Math.max(0.18, Math.min(0.82, Number(ratio) || 0.5));
      if (!tree || tree.type === "leaf") return tree;
      if (tree.id === splitId) return { ...tree, ratio: Number(clamped.toFixed(4)) };
      const first = setSplitRatio(tree.first, splitId, clamped);
      if (first !== tree.first) return { ...tree, first };
      const second = setSplitRatio(tree.second, splitId, clamped);
      if (second !== tree.second) return { ...tree, second };
      return tree;
    }

    function collectPanes(tree, out = []) {
      if (!tree) return out;
      if (tree.type === "leaf") {
        out.push({ paneId: tree.paneId, sessionId: tree.sessionId });
        return out;
      }
      collectPanes(tree.first, out);
      collectPanes(tree.second, out);
      return out;
    }

    // ---------------------------------------------------------------------------
    // 6. 工作流模板参数解析与填充
    // ---------------------------------------------------------------------------

    function parseTemplateParams(command) {
      const params = [];
      const seen = new Set();
      for (const match of String(command || "").matchAll(TEMPLATE_PARAM_RE)) {
        const name = match[1].trim();
        if (!name || seen.has(name)) continue;
        seen.add(name);
        params.push({ name, defaultValue: typeof match[2] === "string" ? match[2] : "" });
      }
      return params;
    }

    function fillTemplate(command, values = {}) {
      return String(command || "").replace(TEMPLATE_PARAM_RE, (_full, name, fallback) => {
        const key = String(name || "").trim();
        const val = values && Object.hasOwn(values, key) ? values[key] : undefined;
        if (val !== undefined && val !== null && String(val).length > 0) return String(val);
        return typeof fallback === "string" ? fallback : "";
      });
    }

    const ALWAYS_TUI_COMMANDS = new Set([
      "vim", "nvim", "vi", "nano", "emacs", "micro", "hx", "helix", "less", "more", "man",
      "top", "htop", "btop", "glances", "lazygit", "lazydocker", "tig", "fzf", "ranger", "yazi", "mc", "k9s", "tmux", "screen",
    ]);
    const CLI_AGENT_COMMANDS = new Set([
      "agy", "claude", "codex", "gemini", "pi", "opencode", "aider", "goose", "amp", "droid", "auggie", "kimi",
    ]);
    const REPL_COMMANDS = new Set([
      "python", "python3", "py", "ipython", "node", "deno", "irb", "ghci", "lua",
      "psql", "mysql", "sqlite3", "redis-cli", "mongosh", "pgcli", "mycli",
      "ssh", "sftp", "telnet", "wsl", "bash", "zsh", "sh", "fish", "pwsh", "powershell", "cmd",
    ]);
    const QUICK_INFO_FLAGS = new Set(["-v", "-V", "--version", "-h", "--help", "help", "version"]);

    function commandHead(command) {
      const tokens = tokenizeShell(command);
      let idx = 0;
      while (idx < tokens.length && (tokens[idx].type === "env" || WRAPPER_COMMANDS.has(tokens[idx].text.toLowerCase()))) {
        idx += 1;
      }
      const tok = tokens[idx];
      if (!tok || tok.type === "operator" || tok.type === "comment") return { base: "", args: [] };
      const base = tok.text.replace(/^["']|["']$/g, "").replace(/\\/g, "/").split("/").pop().replace(/\.(?:exe|cmd|bat)$/i, "").toLowerCase();
      const args = [];
      for (const token of tokens.slice(idx + 1)) {
        if (token.type === "operator" || token.type === "comment") break;
        args.push(token.text);
      }
      return { base, args };
    }

    const MAX_AUTO_TITLE = 36;
    const MAX_PROMPT_PREFIX = 256;
    function cleanTitleText(text) {
      const clean = stripAnsi(text).replace(/[\u0080-\u009f\u202a-\u202e\u2066-\u2069]/g, "").replace(/\s+/g, " ").trim();
      if (/(?:password|token|api[_-]?key|secret|密码)(?:\s*[:=：]|\s+\S)|\b(?:sk-|gh[pousr]_|bearer\s)|^[\w-]{32,}$/i.test(clean)) return "";
      return clean;
    }

    function shortTitle(text) {
      return Array.from(cleanTitleText(text)).slice(0, MAX_AUTO_TITLE).join("");
    }

    function shellCommandTitle(command) {
      const { base, args } = commandHead(command);
      if (/^(?:cd|chdir|pushd|popd|pwd|ls|ll|dir|set-location|\(命令\))$/.test(base)) return "";
      // 只带常见工具的子命令，避免直接展示环境变量、连接串或其余参数。
      if (!/^(?:git|npm|pnpm|yarn|bun|cargo|go|docker|kubectl|make)$/.test(base)) return shortTitle(base);
      const parts = [base];
      for (const arg of args.slice(0, /^(?:run|compose|worktree)$/.test(args[0]) ? 2 : 1)) {
        if (!/^[\w][\w.:/-]*$/.test(arg)) break;
        parts.push(arg);
      }
      return shortTitle(parts.join(" "));
    }

    function isAgentCommand(command) {
      return CLI_AGENT_COMMANDS.has(commandHead(command).base);
    }

    /**
     * 判断命令是否为交互式 TUI / CLI Agent / REPL（如 agy / claude / vim / python / ssh / npm init）：
     * 命中时直接无缝切入块内 xterm.js 实时终端画布，退出后自动回到命令块视图。
     */
    function isInteractiveCommand(command) {
      const clean = String(command || "").trim();
      if (!clean || clean.includes("\n")) return false;
      const tokens = tokenizeShell(clean);
      if (!tokens.length) return false;
      // 跳过前置环境变量赋值与 sudo/env 等包装器
      let cmdIdx = 0;
      while (cmdIdx < tokens.length && (tokens[cmdIdx].type === "env" || WRAPPER_COMMANDS.has(tokens[cmdIdx].text.toLowerCase()))) {
        cmdIdx += 1;
      }
      const cmdTok = tokens[cmdIdx];
      if (!cmdTok) return false;
      const base = cmdTok.text.replace(/^["']|["']$/g, "").replace(/\\/g, "/").split("/").pop().replace(/\.(?:exe|cmd|bat)$/i, "").toLowerCase();
      const rest = tokens.slice(cmdIdx + 1).map((t) => t.text);
      const hasPipeOrRedirect = tokens.some((t) => t.type === "operator" && (t.text === "|" || t.text === ">" || t.text === ">>"));
      if (hasPipeOrRedirect) return false;

      if (rest.length === 1 && QUICK_INFO_FLAGS.has(rest[0])) return false;
      if (ALWAYS_TUI_COMMANDS.has(base)) return true;
      if (CLI_AGENT_COMMANDS.has(base)) {
        if (rest.some((a) => QUICK_INFO_FLAGS.has(a))) return false;
        return true;
      }
      if (REPL_COMMANDS.has(base)) {
        if (base === "ssh" || base === "sftp" || base === "telnet") return true;
        if (base === "wsl") return !rest.some((a) => a === "-e" || a === "--exec" || a === "-l" || a === "--list");
        if (base === "python" || base === "python3" || base === "py" || base === "node" || base === "deno") {
          return rest.length === 0;
        }
        if (base === "bash" || base === "zsh" || base === "sh" || base === "fish") {
          return !rest.some((a) => a === "-c" || a === "-lc" || (!a.startsWith("-") && a.includes(".")));
        }
        if (base === "pwsh" || base === "powershell") {
          return !rest.some((a) => /^-c(?:ommand)?$/i.test(a) || /^-f(?:ile)?$/i.test(a));
        }
        if (base === "cmd") return !rest.some((a) => /^\/c$/i.test(a));
        return !rest.some((a) => a === "-c" || a === "-e" || a === "-f" || a === "--eval");
      }
      if ((base === "docker" || base === "podman" || base === "kubectl") && (rest[0] === "exec" || rest[0] === "run" || rest[0] === "attach")) {
        return rest.some((a) => a === "-it" || a === "-ti" || a === "-t" || a === "--tty");
      }
      if ((base === "npm" || base === "pnpm" || base === "yarn") && (rest[0] === "init" || rest[0] === "create")) {
        return !rest.includes("-y") && !rest.includes("--yes");
      }
      if (base === "git") {
        if (rest[0] === "add" && rest.some((a) => a === "-p" || a === "--patch" || a === "-i")) return true;
        if (rest[0] === "rebase" && rest.some((a) => a === "-i" || a === "--interactive")) return true;
        if (rest[0] === "commit" && !rest.some((a) => a === "-m" || a === "--message" || a === "-F" || a === "--no-edit" || a === "--amend")) return true;
      }
      return false;
    }

    // 块模式启动交互式 CLI（如 agy / claude / vim）时的无损启动门控：
    // 跨分片匹配 OSC 133;C 以剥离 shell 回显；若在收到 133;C 前已出现终端能力探测
    // （OSC 10/11 配色查询、DA1/XTVERSION、DECRQM/?2026、切 Alt-Screen 等）或超时/超限，
    // 立即放行并完整吐出缓冲数据，绝不吞掉 CLI 首帧与能力探测包。
    const LIVE_OSC_133_C_RE = /\x1b\]133;C(?:\x07|\x1b\\)/;
    const LIVE_TUI_PROBE_RE = /\x1b\]1[012];\?|\x1b\[\?(?:1049|1047|47|2026|1000|1002|1003|1006|2004)[hl$]|\x1b\[\?\d+\$p|\x1b\[(?:0?c|>0?[cq]|\?u)/;
    const MAX_LIVE_START_BUF = 4096;

    function createLiveStartGate() {
      let done = false;
      let buf = "";
      return {
        isPending() {
          return !done;
        },
        feed(chunk) {
          const text = typeof chunk === "string" ? chunk : "";
          if (done) return { done: true, output: text };
          if (!text) return { done: false, output: "" };
          buf += text;
          const match = LIVE_OSC_133_C_RE.exec(buf);
          if (match) {
            done = true;
            const output = buf.slice(match.index + match[0].length);
            buf = "";
            return { done: true, output };
          }
          if (LIVE_TUI_PROBE_RE.test(buf) || buf.length >= MAX_LIVE_START_BUF) {
            done = true;
            const output = buf;
            buf = "";
            return { done: true, output };
          }
          return { done: false, output: "" };
        },
        flush() {
          if (done) return "";
          done = true;
          const output = buf;
          buf = "";
          return output;
        },
      };
    }

    // ---------------------------------------------------------------------------
    // 6.5 自然语言 / AI 终端工作目录切换意图与确认提取
    // ---------------------------------------------------------------------------

    const NL_DIR_NEGATION_RE = /(?:不要|别|不用|无需|不必|不要再|取消|撤销|don'?t|do\s+not|never)\s*(?:切换|切到|切回|改到|改为|进入|switch|change|cd)/i;
    const NL_DIR_CN_VERB_RE = /(?:切换到|切换至|切换为|切到|切回|切换|转到|换到|改到|改为|进入|跳转到|移到|定位到)/;
    const NL_DIR_EN_VERB_RE = /\b(?:switch(?:\s+(?:over|back))?|change|move|go|jump|enter|cd|set)\b/i;
    const NL_DIR_NOUN_RE = /(?:工作目录|工作区|工作目标|项目目录|目标项目|目标目录|当前目录|前端项目|后端项目|子项目|项目|工程|仓库|目录|文件夹|路径|\bproject\b|\bworkspace\b|\bworking\s+dir(?:ectory)?\b|\bdirectory\b|\bfolder\b|\brepo(?:sitory)?\b|\bcwd\b|\bdir\b|\bpath\b)/i;
    const NL_DIR_NON_TARGET_RE = /(?:分支|\bbranch\b|模型|\bmodel\b|主题|\btheme\b|模式|\bmode\b|账号|\baccount\b|代理|\bproxy\b|标签|\btab\b|窗口|\bwindow\b|语言|\blanguage\b|数据库|\bdatabase\b|\bschema\b|数据表|端口|\bport\b|版本|\bversion\b|权限|\bpermission\b|通道|\bchannel\b|字体|\bfont\b|配色|\bcolor\b|布局|\blayout\b|视图|\bview\b)/i;
    const NL_DIR_SHELL_CMD_RE = /^(?:git|nvm|fnm|conda|pyenv|rbenv|kubectl|docker|npm|pnpm|yarn|pip|cargo|go|python|node|sudo)\s+/i;

    const NL_DIR_EXPLICIT_PATH_RE = /(?:[A-Za-z]:[\\/][^\s"'`<>|，。；：！？（）()【】\[\]]+|\\\\[^\s"'`<>|，。；：！？（）()【】\[\]]+|(?:~|\.\.?)(?:[\\/][^\s"'`<>|，。；：！？（）()【】\[\]]+)+|(?<![A-Za-z0-9:/.])\/(?:[A-Za-z0-9._\-\u4e00-\u9fa5]+\/)+[A-Za-z0-9._\-\u4e00-\u9fa5]*)/g;

    const NL_DIR_CN_TARGET_RE = /(?:切换(?:工作(?:目录|目标|区)|当前(?:工作)?目录|目标(?:项目|目录)|前端项目|后端项目|项目|目录)?(?:到|至|为)|切到|切回|进入|转到|换到|改到|改为|跳转到|移到|定位到)\s*(?:目标|当前|前端|后端|子|新|另一个)?\s*(?:工作目录|工作区|项目目录|目录|项目|仓库|工程|文件夹)?\s*[：:「『"'`]?([^\s"'`「」『』《》()（）\[\]【】，。；：！？,]+(?:[\\/][^\s"'`「」『』《》()（）\[\]【】，。；：！？,]+)*)/;
    const NL_DIR_EN_TARGET_RE = /\b(?:switch(?:\s+(?:over|back))?|change|move|go|jump|enter|cd|set)(?:\s+(?:the\s+)?(?:current\s+)?(?:working\s+dir(?:ectory)?|workspace|target\s+project|project|dir(?:ectory)?|folder|repo(?:sitory)?|cwd))?\s+(?:to|into|in)\s+(?:the\s+)?(?:project\s+|workspace\s+|working\s+dir(?:ectory)?\s+|dir(?:ectory)?\s+|folder\s+|repo(?:sitory)?\s+)?[`"']?([^\s`"'，。；：！？,]+)/i;

    const AGENT_DIR_CONFIRM_CN_RE = /(?:已|已经|现已|成功|当前)(?:为你|帮你)?(?:将)?(?:工作(?:目标|目录|区)|当前(?:工作)?目录|目标(?:项目|目录)|项目|目录)?(?:已)?(?:切换|切|改|调整|定位|设定)(?:工作(?:目标|目录|区)|目标(?:项目|目录))?(?:到|至|为)|(?:当前(?:工作)?目录|工作(?:目标|目录|区))\s*(?:已|已经|现)?(?:切换(?:到|至|为)|改为|设(?:定)?为|位于)/;
    const AGENT_DIR_CONFIRM_EN_RE = /\b(?:switched|changed|moved|set)\s+(?:the\s+)?(?:current\s+)?(?:working\s+dir(?:ectory)?|workspace|work(?:ing)?\s+target|target\s+project|project|cwd)\s+to\b|\b(?:now\s+working\s+in|working\s+directory\s+(?:is\s+now|has\s+been\s+(?:changed|switched)\s+to|set\s+to))\b/i;

    function escapeRegExpLiteral(str) {
      return String(str || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    }

    function cleanDirCandidate(raw) {
      let s = String(raw || "").trim()
        .replace(/^[`"'“‘「『《(（\[【]+/, "")
        .replace(/[`"'”’」』》)）\]】.,;:!?，。；：！？]+$/, "")
        .trim();
      if (!s || s.length > 512) return "";
      // 去掉中文口语后缀（仅对非路径的裸名生效）
      if (!s.includes("/") && !s.includes("\\")) {
        s = s.replace(/(?:这个|那个)?(?:目录|项目|文件夹|工作区|仓库|里边|里面|里|中|下|去|吧|了|呢|啊|呀)+$/, "").trim();
      }
      return s;
    }

    function extractExplicitPaths(text) {
      const out = [];
      const src = String(text || "");
      NL_DIR_EXPLICIT_PATH_RE.lastIndex = 0;
      let m;
      while ((m = NL_DIR_EXPLICIT_PATH_RE.exec(src)) !== null) {
        const cleaned = cleanDirCandidate(m[0]);
        if (!cleaned) continue;
        if (/^https?:\/\//i.test(cleaned) || /^pi:\/\//i.test(cleaned)) continue;
        if (!out.includes(cleaned)) out.push(cleaned);
      }
      return out;
    }

    function matchKnownProjectPaths(text, knownProjects = []) {
      if (!text || !Array.isArray(knownProjects) || !knownProjects.length) return [];
      const entries = [];
      for (const raw of knownProjects) {
        if (typeof raw !== "string" || !raw.trim()) continue;
        const full = raw.trim();
        const base = full.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || "";
        if (!base || base.length < 2) continue;
        entries.push({ full, base });
      }
      entries.sort((a, b) => b.base.length - a.base.length);

      const matched = [];
      const lowerText = text.toLowerCase();
      for (const item of entries) {
        const lowerBase = item.base.toLowerCase();
        if (!lowerText.includes(lowerBase)) continue;
        const isAscii = /^[A-Za-z0-9._-]+$/.test(item.base);
        if (isAscii) {
          // 允许紧跟在中文字符后面（如“切换到前端项目Web_Cloud_Smart_Healthcare”），但不匹配更长英文标识符的片段
          const re = new RegExp(`(?<![A-Za-z0-9_-])${escapeRegExpLiteral(item.base)}(?![A-Za-z0-9_-])`, "i");
          if (!re.test(text)) continue;
        }
        if (!matched.includes(item.full)) matched.push(item.full);
      }
      return matched;
    }

    /**
     * 识别终端中的自然语言工作目录/项目切换意图并提取候选目标（路径或项目名）。
     * 返回 null 表示非切换目录意图；返回 { intent: true, candidates: string[] } 表示命中。
     */
    function extractNaturalLanguageDirSwitch(rawText, knownProjects = []) {
      const text = String(rawText || "").trim();
      if (!text || text.length > 500) return null;
      if (text.startsWith("/") || NL_DIR_SHELL_CMD_RE.test(text)) return null;

      const clauses = text.split(/[，。；;\n]+/).map((c) => c.trim()).filter(Boolean);
      for (const clause of clauses) {
        if (NL_DIR_NEGATION_RE.test(clause)) continue;
        const hasCnVerb = NL_DIR_CN_VERB_RE.test(clause);
        const hasEnVerb = NL_DIR_EN_VERB_RE.test(clause);
        if (!hasCnVerb && !hasEnVerb) continue;

        const explicitPaths = extractExplicitPaths(clause);
        const knownMatches = matchKnownProjectPaths(clause, knownProjects);
        const hasDirNoun = NL_DIR_NOUN_RE.test(clause);
        const hasNonTarget = NL_DIR_NON_TARGET_RE.test(clause);

        // 明确提到分支/模型/主题等非目录目标且无目录词与显式路径时直接排除
        if (hasNonTarget && !hasDirNoun && !explicitPaths.length && !knownMatches.length) {
          continue;
        }
        // 既没有目录/项目词，也没有显式路径或已知项目名时，避免误触发（如“进入登录页面”“切换到下一行”）
        if (!hasDirNoun && !explicitPaths.length && !knownMatches.length) {
          continue;
        }

        const candidates = [];
        const pushCandidate = (v) => {
          const clean = cleanDirCandidate(v);
          if (!clean || clean.length < 2) return;
          if (NL_DIR_NON_TARGET_RE.test(clean) && !clean.includes("/") && !clean.includes("\\")) return;
          if (!candidates.includes(clean)) candidates.push(clean);
        };

        for (const p of explicitPaths) pushCandidate(p);
        for (const p of knownMatches) pushCandidate(p);

        const cnMatch = NL_DIR_CN_TARGET_RE.exec(clause);
        if (cnMatch && cnMatch[1]) pushCandidate(cnMatch[1]);
        const enMatch = NL_DIR_EN_TARGET_RE.exec(clause);
        if (enMatch && enMatch[1]) pushCandidate(enMatch[1]);

        return { intent: true, candidates };
      }
      return null;
    }

    /**
     * 从 CLI Agent 视口最近文本中提取明确的“已切换工作目录/项目”确认路径。
     * 自底向上扫描，优先返回最新一条确认中的路径或已知工作区候选。
     */
    function extractAgentDirSwitchConfirmation(lines, knownProjects = []) {
      if (!Array.isArray(lines) || !lines.length) return [];
      const cleaned = lines.map((line) => stripAnsi(String(line || "")).trim()).filter(Boolean);
      for (let i = cleaned.length - 1; i >= 0; i -= 1) {
        const line = cleaned[i];
        // 跳过用户提示行、思考行、命令日志行与 TUI 状态栏
        if (/^(?:>|❯|\$|PS\s|•\s*(?:READY|WORKING|Ran\b|Explored\b)|○\s*Thought\b|ctx\s)/i.test(line)) continue;
        const cnMatch = AGENT_DIR_CONFIRM_CN_RE.exec(line);
        const enMatch = cnMatch ? null : AGENT_DIR_CONFIRM_EN_RE.exec(line);
        const hit = cnMatch || enMatch;
        if (!hit) continue;

        let tail = line.slice(hit.index + hit[0].length);
        // 兼容窄屏折行：若下一行是普通续行（非新段落/列表项/提示符），拼接后提取路径
        const next = cleaned[i + 1] || "";
        if (next && !/^(?:>|❯|\$|•|○|-|\*|\d+\.|ctx\s|\[)/i.test(next)) {
          tail = `${tail}${/[\\/]$/.test(tail) ? "" : " "}${next}`;
        }

        const candidates = [];
        for (const p of extractExplicitPaths(tail)) {
          if (!candidates.includes(p)) candidates.push(p);
        }
        for (const p of matchKnownProjectPaths(tail, knownProjects)) {
          if (!candidates.includes(p)) candidates.push(p);
        }
        if (candidates.length) return candidates;
      }
      return [];
    }

    // ---------------------------------------------------------------------------
    // 7. 交互式 CLI Agent 会话活跃状态追踪（LIVE 徽标精确判定）
    // ---------------------------------------------------------------------------
    // 交互式 Agent CLI（agy / claude / codex / gemini / pi 等）在单轮对话结束后
    // 仍驻留在前台等待用户输入，shell 不会发出 OSC 133;D。此状态机综合 4 层信号
    // 判定当前会话是否仍在继续（思考 / 流式输出 / 执行工具）还是已结束等待输入：
    //   1. OSC 9;4 终端进度协议（1/3=活跃，0/2/4=空闲）
    //   2. OSC 0/2 窗口标题状态（盲文旋转符/Working vs Ready/✳/◇/✋）
    //   3. 终端底栏与输入区视口快照（● WORKING / esc to interrupt vs ● READY / 静态正文）
    //   4. 用户输入相关性与流式输出静默超时（抑制按键回显、resize/focus 重绘与空闲状态栏刷新）

    const AGENT_NON_PROMPT_VALUE_FLAGS = new Set([
      "--model", "--provider", "--cwd", "--dir", "--workdir", "--profile",
      "--session", "--session-id", "--resume", "-r", "--sandbox",
      "--approval-mode", "--permission-mode", "--config", "--output-format",
      "--input-format", "--max-turns", "--budget", "-c", "--add-dir",
      "--api-key", "--token", "--password", "--image", "--cd", "--thinking",
      "--effort", "--mode", "--project", "--conversation", "--agent", "--settings", "--log-file",
      "--print-timeout", "--json-schema", "--system-prompt", "--append-system-prompt",
    ]);
    const CODEX_VALUE_FLAGS = new Set(["-m", "-p", "-i", "-s", "-a"]);
    const AGENT_PROMPT_VALUE_FLAGS = new Set(["-p", "--prompt", "--print", "-m", "--message"]);

    function agentOption(args, names) {
      const option = args.findIndex((arg) => names.includes(arg.split("=", 1)[0]));
      if (option < 0) return "";
      const flag = args[option];
      const value = flag.includes("=") ? flag.slice(flag.indexOf("=") + 1) : args[option + 1];
      return value?.replace(/^(["'])(.*)\1$/, "$2") || "";
    }

    function agentTitleRequest({ base, args }, task) {
      const modelFlags = base === "codex" || base === "gemini" ? ["--model", "-m"] : ["--model"];
      const model = agentOption(args, modelFlags);
      const provider = base === "pi" && model && !model.includes("/") ? agentOption(args, ["--provider"]) : "";
      return { agent: base, model: provider ? `${provider}/${model}` : model, task };
    }

    function initialAgentPrompt({ base, args: rest }) {
      if (!CLI_AGENT_COMMANDS.has(base)) return "";
      for (let i = 0; i < rest.length; i += 1) {
        const arg = rest[i];
        if (!arg) continue;
        if (arg === "--") return rest[i + 1] || "";
        if (arg.startsWith("-")) {
          const eq = arg.indexOf("=");
          const flagName = (eq >= 0 ? arg.slice(0, eq) : arg).toLowerCase();
          if ((base === "codex" && CODEX_VALUE_FLAGS.has(flagName)) || (base === "gemini" && flagName === "-m")) {
            if (eq < 0) i += 1;
            continue;
          }
          if (AGENT_PROMPT_VALUE_FLAGS.has(flagName) || flagName === "--prompt-interactive" || (base === "agy" && flagName === "-i")) {
            if (eq < 0 && rest[i + 1]?.startsWith("-")) continue;
            return eq >= 0 ? arg.slice(eq + 1) : rest[i + 1] || "";
          }
          if (eq < 0 && AGENT_NON_PROMPT_VALUE_FLAGS.has(flagName)) {
            i += 1; // 跳过该选项对应的参数值
          }
          continue;
        }
        const words = [arg];
        while (rest[i + 1] && !rest[i + 1].startsWith("-")) words.push(rest[++i]);
        return words.join(" ");
      }
      return "";
    }

    function hasInitialAgentPrompt(command) {
      return !!initialAgentPrompt(commandHead(command));
    }

    function agentTask(prompt) {
      const text = prompt.replace(/^(["'])([\s\S]*)\1$/, "$2").trim();
      if (/^(?:\/|(?:resume|login|auth)(?:\s|$)|(?:y|n|yes|no|ok|continue|\d+)$)/i.test(text)) return "";
      return cleanTitleText(text.split(/\r?\n/, 1)[0].slice(0, MAX_PROMPT_PREFIX));
    }

    const VIEWPORT_DIVIDER_RE = /^\s*[╭╰┌└├]?[─━═-]{10,}[╮╯┐┘┤]?\s*$/;
    const VIEWPORT_PROMPT_RE = /^\s*(?:│\s*)?[>❯›»](?:\s|$)/;
    const VIEWPORT_PROSE_GUARD_RE = /^\s*(?:[-*+]\s|\d+\.\s)/;
    const VIEWPORT_FOOTER_BUSY_RE = /(?:^|[\s┌│├[])(?:[●◉•◆✦⚡⏳🔄⠋-⣿]\s*)?(?:WORKING|THINKING|RUNNING|STREAMING|GENERATING|EXECUTING|BUSY|RESPONDING|TOOL(?:\s+CALL)?)(?=\s*(?:[/|│•·\]]|$))|(?:^|[\s┌│├[])(?:[●◉•◆✦⚡⏳🔄⠋-⣿]\s*)?(?:思考中|运行中|生成中|执行中|处理中|忙碌)(?=\s*(?:[/|│•·\]]|$))/u;
    const VIEWPORT_FOOTER_IDLE_RE = /(?:^|[\s┌│├[])(?:[●○◉◦•◆◇✓✔]\s*)?(?:READY|IDLE|WAITING)(?=\s*(?:[/|│•·\]]|$))|(?:^|[\s┌│├[])[●○◉◦•◆◇✓✔]\s*(?:Ready|Idle|Waiting)\b(?=\s*(?:[/|│•·\]]|$))|(?:^|[\s┌│├[])\d+%\s+(?:ready|idle|waiting)\b(?=\s*(?:[/|│•·\]]|$))|(?:^|[\s┌│├[])(?:[●○◉◦•◆◇✓✔]\s*)?(?:就绪|空闲|待命|等待输入)(?=\s*(?:[/|│•·\]]|$))/u;
    const VIEWPORT_INTERRUPT_HINT_RE = /(?:^|[\s(·•|])(?:press\s+)?(?:esc|escape|ctrl\+c)\s+(?:to\s+)?(?:interrupt|cancel|stop|abort)\b|按\s*Esc\s*(?:中断|取消|停止)/i;
    const VIEWPORT_SPINNER_BUSY_RE = /^\s*[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]\s+\S|^\s*[◐◓◑◒✦✢✶✻✽•●○]\s+(?:Thinking|Working|Running|Streaming|Generating|Executing|Searching|Reading|Writing|Editing|Calling|Planning|Reasoning|Analyzing|Compacting|Connecting|Waiting\s+for)\b.*(?:\.\.\.|…|\(\d+[sm]|\d+\.\d+s|esc\s+to)/iu;

    const TITLE_BUSY_RE = /[\u2801-\u28ff]|^\s*[✦⚡⏳🔄◐◓◑◒]|\b(?:working|thinking|running|streaming|generating|executing|responding|busy)\b|(?:思考中|运行中|生成中|处理中|执行中)/iu;
    const TITLE_IDLE_RE = /^\s*[◇✳✓✔✋🔔⏸]|\b(?:ready|idle|done|waiting|completed|finished)\b|(?:就绪|空闲|已完成|等待输入)/iu;

    const TERM_AUTO_REPLY_RE = /^(?:\x1b\[[IO]|\x1b\[<[\d;]+[Mm]|\x1b\[M[\s\S]{3}|\x1b\[\d+;\d+;\d+M|\x1b\[\d+;\d+R|\x1b\[[?>=]?[\d;]*c|\x1bP>\|[\s\S]*?\x1b\\|\x1b\[\?\d+;\d+\$y|\x1b\]1[012];[\s\S]*?(?:\x07|\x1b\\)|\x1b\[\?\d+u)+$/;
    const TERM_UI_EVENT_RE = /\x1b\[[IO]|\x1b\[<[\d;]+[Mm]|\x1b\[M[\s\S]{3}|\x1b\[\d+;\d+;\d+M/;

    function classifyAgentViewport(lines) {
      const clean = (Array.isArray(lines) ? lines : [])
        .map((line) => String(line || "").replace(/\s+$/g, ""))
        .filter((line) => line.trim().length > 0);
      if (!clean.length) {
        return { state: "unknown", hasInputChrome: false, contentFingerprint: "" };
      }

      const searchFrom = Math.max(0, clean.length - 8);
      const dividerIndices = [];
      for (let i = searchFrom; i < clean.length; i += 1) {
        if (VIEWPORT_DIVIDER_RE.test(clean[i])) dividerIndices.push(i);
      }

      let footerLines = [];
      let inputTopIdx = Math.max(0, clean.length - 3);
      const hasInputChrome = dividerIndices.length > 0;

      if (dividerIndices.length >= 2) {
        const lastDiv = dividerIndices[dividerIndices.length - 1];
        const prevDiv = dividerIndices[dividerIndices.length - 2];
        if (lastDiv - prevDiv <= 5) {
          inputTopIdx = prevDiv;
          footerLines = clean.slice(lastDiv + 1);
        } else {
          footerLines = clean.slice(lastDiv + 1);
          inputTopIdx = lastDiv > 0 && VIEWPORT_PROMPT_RE.test(clean[lastDiv - 1]) ? lastDiv - 1 : lastDiv;
        }
      } else if (dividerIndices.length === 1) {
        const div = dividerIndices[0];
        if (div + 1 < clean.length && VIEWPORT_PROMPT_RE.test(clean[div + 1])) {
          inputTopIdx = div;
          footerLines = clean.slice(div + 2);
        } else {
          footerLines = clean.slice(div + 1);
          inputTopIdx = div > 0 && VIEWPORT_PROMPT_RE.test(clean[div - 1]) ? div - 1 : div;
        }
      } else {
        let promptIdx = -1;
        for (let i = clean.length - 1; i >= Math.max(0, clean.length - 4); i -= 1) {
          if (VIEWPORT_PROMPT_RE.test(clean[i])) {
            promptIdx = i;
            break;
          }
        }
        if (promptIdx >= 0) {
          inputTopIdx = promptIdx;
          footerLines = clean.slice(promptIdx + 1);
        } else {
          footerLines = clean.slice(-3);
        }
      }

      const aboveInputLines = clean.slice(Math.max(0, inputTopIdx - 2), inputTopIdx);
      const contentFingerprint = hasInputChrome ? clean.slice(0, inputTopIdx).join("\n") : "";

      const footerBusy = footerLines.some((line) => (
        VIEWPORT_FOOTER_BUSY_RE.test(line)
        || VIEWPORT_INTERRUPT_HINT_RE.test(line)
        || VIEWPORT_SPINNER_BUSY_RE.test(line)
      ));
      const aboveBusy = aboveInputLines.some((line) => {
        if (VIEWPORT_SPINNER_BUSY_RE.test(line)) return true;
        if (VIEWPORT_PROSE_GUARD_RE.test(line) || line.includes("`")) return false;
        return line.length <= 120 && VIEWPORT_INTERRUPT_HINT_RE.test(line);
      });
      if (footerBusy || aboveBusy) {
        return { state: "busy", hasInputChrome, contentFingerprint };
      }

      const footerIdle = footerLines.some((line) => VIEWPORT_FOOTER_IDLE_RE.test(line));
      if (footerIdle) {
        return { state: "idle", hasInputChrome, contentFingerprint };
      }

      return { state: "unknown", hasInputChrome, contentFingerprint };
    }

    function classifyAgentTitle(title) {
      const clean = String(title || "").trim();
      if (!clean) return "neutral";
      if (TITLE_BUSY_RE.test(clean)) return "busy";
      if (TITLE_IDLE_RE.test(clean)) return "idle";
      return "neutral";
    }

    function createAgentActivityTracker(options = {}) {
      const nowFn = typeof options.now === "function" ? options.now : () => Date.now();
      const onChange = typeof options.onChange === "function" ? options.onChange : () => {};
      const onPromptSubmit = typeof options.onPromptSubmit === "function" ? options.onPromptSubmit : null;
      const bootGraceMs = Number.isFinite(options.bootGraceMs) ? options.bootGraceMs : 2500;
      const echoSuppressMs = Number.isFinite(options.echoSuppressMs) ? options.echoSuppressMs : 450;
      const uiRepaintSuppressMs = Number.isFinite(options.uiRepaintSuppressMs) ? options.uiRepaintSuppressMs : 500;
      const postSubmitWindowMs = Number.isFinite(options.postSubmitWindowMs) ? options.postSubmitWindowMs : 6000;
      const submitPendingMs = Number.isFinite(options.submitPendingMs) ? options.submitPendingMs : 2500;
      const initialPromptGraceMs = Number.isFinite(options.initialPromptGraceMs) ? options.initialPromptGraceMs : 4500;
      const idleTimeoutMs = Number.isFinite(options.idleTimeoutMs) ? options.idleTimeoutMs : 3200;
      const readyIdleMs = Number.isFinite(options.readyIdleMs) ? options.readyIdleMs : 1100;
      const bellIdleMs = Number.isFinite(options.bellIdleMs) ? options.bellIdleMs : 900;
      const notifyIdleMs = Number.isFinite(options.notifyIdleMs) ? options.notifyIdleMs : 400;
      const unpromptedWindowMs = Number.isFinite(options.unpromptedWindowMs) ? options.unpromptedWindowMs : 2000;
      const unpromptedMinChunks = Number.isFinite(options.unpromptedMinChunks) ? options.unpromptedMinChunks : 4;
      const unpromptedMinChars = Number.isFinite(options.unpromptedMinChars) ? options.unpromptedMinChars : 80;

      const head = commandHead(options.command);
      const prompt = initialAgentPrompt(head);
      // sudo 和登录流程可能先读取隐藏输入，此时只用程序上报的标题。
      let allowInputTitle = !/(?:^|\s)sudo\s/i.test(options.command) && !/^(?:login|auth)(?:\s|$)/i.test(prompt);
      const initialPrompt = !!prompt;
      let promptTitle = "";
      function notePrompt(text) {
        if (promptTitle || !options.onPromptTitle) return;
        const task = agentTask(text);
        if (!task) return;
        promptTitle = shortTitle(task);
        options.onPromptTitle(promptTitle, agentTitleRequest(head, task));
      }
      if (initialPrompt) {
        notePrompt(prompt);
        if (onPromptSubmit) onPromptSubmit(prompt);
      }
      const startedAt = nowFn();

      let busy = initialPrompt;
      let oscPending = "";

      let protocolState = "unknown"; // "unknown" | "busy" | "idle"
      let protocolUpdatedAt = 0;

      let titleState = "unknown"; // "unknown" | "busy" | "idle"
      let titleUpdatedAt = 0;
      let seenBusyTitle = false;

      let viewportState = "unknown"; // "unknown" | "busy" | "idle"
      let viewportHasChrome = false;
      let lastContentFingerprint = null;
      let lastContentChangeAt = 0;
      let contentChangedSinceSubmit = false;

      let notifiedAt = 0;
      let notifiedKind = ""; // "bell" | "notify"

      let lastTypingAt = 0;
      let suppressOutputUntil = 0;
      let typedBuf = "";
      let lastSubmitAt = 0;
      let submitPendingUntil = 0;
      let postSubmitChunks = 0;
      let postSubmitChars = 0;
      let postSubmitFirstAt = 0;

      let lastSubstantiveOutputAt = initialPrompt ? startedAt : 0;
      const recentChunks = []; // [{ ts, chars }]

      function setBusy(next) {
        const flag = !!next;
        if (busy === flag) return false;
        busy = flag;
        onChange(busy);
        return true;
      }

      function applyTitle(rawTitle, ts) {
        const kind = classifyAgentTitle(rawTitle);
        if (kind === "busy") {
          seenBusyTitle = true;
          titleState = "busy";
          titleUpdatedAt = ts;
        } else if (kind === "idle") {
          titleState = "idle";
          titleUpdatedAt = ts;
        } else if (seenBusyTitle) {
          titleState = "idle";
          titleUpdatedAt = ts;
        }
      }

      function parseControlSignals(rawChunk, ts) {
        const data = oscPending + rawChunk;
        oscPending = "";
        const len = data.length;
        let i = 0;
        let sawBell = false;

        while (i < len) {
          const ch = data.charCodeAt(i);
          if (ch === 0x07) {
            sawBell = true;
            i += 1;
            continue;
          }
          if (ch !== 0x1b) {
            i += 1;
            continue;
          }
          if (i + 1 >= len) {
            oscPending = data.slice(i);
            break;
          }
          if (data[i + 1] !== "]") {
            i += 2;
            continue;
          }
          let end = -1;
          let termLen = 0;
          for (let j = i + 2; j < len; j += 1) {
            const c = data.charCodeAt(j);
            if (c === 0x07) {
              end = j;
              termLen = 1;
              break;
            }
            if (c === 0x1b && j + 1 < len && data[j + 1] === "\\") {
              end = j;
              termLen = 2;
              break;
            }
          }
          if (end < 0) {
            if (len - i <= 2048) {
              oscPending = data.slice(i);
              break;
            }
            i += 2;
            continue;
          }
          const content = data.slice(i + 2, end);
          const semi = content.indexOf(";");
          const code = Number(semi < 0 ? content : content.slice(0, semi));
          const body = semi < 0 ? "" : content.slice(semi + 1);
          if (code === 9) {
            const prog = /^4;(\d)(?:;\d*)?$/.exec(body.trim());
            if (prog) {
              const st = Number(prog[1]);
              protocolState = (st === 1 || st === 3) ? "busy" : "idle";
              protocolUpdatedAt = ts;
              if (protocolState === "idle") submitPendingUntil = 0;
            } else if (body.trim()) {
              notifiedAt = ts;
              notifiedKind = "notify";
              submitPendingUntil = 0;
            }
          } else if (code === 0 || code === 2) {
            applyTitle(body, ts);
            if (titleState === "idle") submitPendingUntil = 0;
          } else if (code === 777 || code === 99) {
            notifiedAt = ts;
            notifiedKind = "notify";
            submitPendingUntil = 0;
          }
          i = end + termLen;
        }

        if (sawBell) {
          notifiedAt = ts;
          if (notifiedKind !== "notify") notifiedKind = "bell";
        }
      }

      function activeOutputTimestamp(ts) {
        if (viewportHasChrome && viewportState === "idle" && lastContentChangeAt > 0) {
          if (lastSubmitAt > 0 && ts - lastSubmitAt < 1500) {
            return Math.max(lastContentChangeAt, lastSubstantiveOutputAt);
          }
          return lastContentChangeAt;
        }
        return lastSubstantiveOutputAt;
      }

      function currentIdleThreshold(activeAt) {
        if (notifiedAt >= activeAt && notifiedAt > 0) {
          return notifiedKind === "notify" ? notifyIdleMs : bellIdleMs;
        }
        if (viewportState === "idle") return readyIdleMs;
        return idleTimeoutMs;
      }

      function evaluate(ts = nowFn()) {
        // 1. 显式 OSC 9;4 进度协议（最高优先级）
        if (protocolState === "busy") return setBusy(true);
        if (protocolState === "idle") {
          const resumedAfterClear = viewportState === "busy"
            || (lastSubmitAt > protocolUpdatedAt
              && lastSubstantiveOutputAt > lastSubmitAt
              && (postSubmitChunks >= 2 || postSubmitChars >= 32)
              && ts - activeOutputTimestamp(ts) < idleTimeoutMs);
          if (!resumedAfterClear) return setBusy(false);
          protocolState = "unknown";
        }

        // 2. 显式 OSC 0/2 标题状态
        if (titleState === "busy") return setBusy(true);
        if (titleState === "idle") {
          const resumedAfterIdleTitle = viewportState === "busy"
            || (lastSubmitAt > titleUpdatedAt
              && lastSubstantiveOutputAt > lastSubmitAt
              && (postSubmitChunks >= 2 || postSubmitChars >= 32)
              && ts - activeOutputTimestamp(ts) < idleTimeoutMs);
          if (!resumedAfterIdleTitle) return setBusy(false);
          titleState = "unknown";
        }

        // 3. 视口明确处于运行态（esc to interrupt / ● WORKING / 活动旋转符）
        if (viewportState === "busy") return setBusy(true);

        // 4. 初始带 prompt 启动宽限期内保持活跃直到首包到达或超期
        if (initialPrompt && lastSubstantiveOutputAt <= startedAt && ts - startedAt < initialPromptGraceMs) {
          return setBusy(true);
        }

        // 5. 提交非斜杠消息后的短暂等待窗口（等待模型首包）
        if (ts < submitPendingUntil) {
          return setBusy(true);
        }

        const activeAt = activeOutputTimestamp(ts);
        const threshold = currentIdleThreshold(activeAt);

        if (busy) {
          if (activeAt > 0 && ts - activeAt < threshold) return false;
          return setBusy(false);
        }

        return false;
      }

      function onOutput(rawChunk, ts = nowFn()) {
        if (typeof rawChunk !== "string" || !rawChunk) return busy;
        parseControlSignals(rawChunk, ts);

        const visibleText = stripAnsi(rawChunk).replace(/\s+/g, "");
        const visibleChars = visibleText.length;

        if (visibleChars > 0) {
          const inBootGrace = !initialPrompt && lastSubmitAt === 0 && (ts - startedAt < bootGraceMs);
          const inUiSuppress = ts < suppressOutputUntil;
          const inEchoSuppress = !busy && lastTypingAt > lastSubmitAt && (ts - lastTypingAt < echoSuppressMs);

          if (!inUiSuppress && !inEchoSuppress) {
            lastSubstantiveOutputAt = ts;
            if (notifiedAt > 0 && ts - notifiedAt > 200) {
              // 通知之后又出现新的持续输出，清除旧通知标记
              if (busy || (lastSubmitAt > notifiedAt)) notifiedKind = "";
            }

            if (!busy && !inBootGrace) {
              if (lastSubmitAt > 0 && ts - lastSubmitAt <= postSubmitWindowMs) {
                postSubmitChunks += 1;
                postSubmitChars += visibleChars;
                if (!postSubmitFirstAt) postSubmitFirstAt = ts;
                const multiChunkSpan = postSubmitChunks >= 2 && (ts - postSubmitFirstAt >= 120);
                const richReply = postSubmitChars >= 32;
                const allowedByViewport = viewportState !== "idle" || !viewportHasChrome || contentChangedSinceSubmit;
                if ((multiChunkSpan || richReply) && allowedByViewport) {
                  setBusy(true);
                }
              } else {
                recentChunks.push({ ts, chars: visibleChars });
                while (recentChunks.length && ts - recentChunks[0].ts > unpromptedWindowMs) {
                  recentChunks.shift();
                }
                const totalChars = recentChunks.reduce((acc, item) => acc + item.chars, 0);
                const contentRecentlyChanged = lastContentChangeAt > 0 && ts - lastContentChangeAt <= unpromptedWindowMs;
                const idleBlocked = viewportState === "idle" && viewportHasChrome && !contentRecentlyChanged;
                if (!idleBlocked && recentChunks.length >= unpromptedMinChunks && totalChars >= unpromptedMinChars) {
                  setBusy(true);
                }
              }
            }
          }
        }

        evaluate(ts);
        return busy;
      }

      function onUserInput(data, ts = nowFn()) {
        if (typeof data !== "string" || !data) return busy;

        // 忽略 xterm 自动回复与焦点/鼠标协议序列
        if (TERM_AUTO_REPLY_RE.test(data)) {
          if (TERM_UI_EVENT_RE.test(data) && !busy) {
            suppressOutputUntil = Math.max(suppressOutputUntil, ts + uiRepaintSuppressMs);
          }
          return busy;
        }

        // Ctrl+C / Escape / Ctrl+K 清空输入缓冲，避免残余快捷键字符永久锁死前缀
        if (data === "\x03") {
          typedBuf = "";
          submitPendingUntil = 0;
          return busy;
        }
        if (data === "\x1b" || data === "\x0b") {
          typedBuf = "";
          return busy;
        }
        if (data === "\x17") {
          typedBuf = typedBuf.replace(/\S+\s*$/, "");
          return busy;
        }

        // 剥离括号粘贴内部换行，仅将粘贴块外部的回车或 Kitty Enter 视为真正提交
        let hasSubmit = false;
        let inlineText = "";
        let cursor = 0;
        while (cursor < data.length) {
          const pasteStart = data.indexOf("\x1b[200~", cursor);
          if (pasteStart >= 0) {
            const before = data.slice(cursor, pasteStart);
            if (before.includes("\r") || /\x1b\[13(?:;1)?u/.test(before)) hasSubmit = true;
            inlineText += before;
            const pasteEnd = data.indexOf("\x1b[201~", pasteStart + 6);
            if (pasteEnd >= 0) {
              inlineText += data.slice(pasteStart + 6, pasteEnd);
              cursor = pasteEnd + 6;
            } else {
              inlineText += data.slice(pasteStart + 6);
              cursor = data.length;
            }
          } else {
            const tail = data.slice(cursor);
            // 排除 Alt+Enter (\x1b\r) 与 Shift+Enter (\x1b[13;2u) 等多行换行键
            const cleanedTail = tail.replace(/\x1b\r/g, "").replace(/\x1b\[13;[2-9]\d*u/g, "");
            if (cleanedTail.includes("\r") || /\x1b\[13(?:;1)?u/.test(cleanedTail)) {
              hasSubmit = true;
            }
            inlineText += cleanedTail;
            break;
          }
        }

        const printable = stripAnsi(inlineText.replace(/\r\n?/g, "\n")).replace(/[\x00-\x09\x0b-\x1f\x7f]/g, "");
        if (printable) {
          // 长时间未提交后再键入视为新一轮输入，避免历史快捷键/放弃草稿永久锁死 256 字符前缀
          if (lastTypingAt > 0 && ts - lastTypingAt > 15000 && !hasSubmit) {
            typedBuf = "";
          }
          typedBuf = (typedBuf + printable).slice(0, MAX_PROMPT_PREFIX);
        } else if (data === "\x7f" || data === "\x08") {
          typedBuf = typedBuf.slice(0, -1);
        } else if (data === "\x15") {
          typedBuf = "";
        }

        if (hasSubmit) {
          const trimmed = typedBuf.trim();
          typedBuf = "";
          lastSubmitAt = ts;
          postSubmitChunks = 0;
          postSubmitChars = 0;
          postSubmitFirstAt = 0;
          contentChangedSinceSubmit = false;
          recentChunks.length = 0;

          const isSlashCmd = trimmed.startsWith("/");
          if (/^\/(?:login|auth|api-key)(?:\s|$)/i.test(trimmed)) allowInputTitle = false;
          if (trimmed.length > 0 && !isSlashCmd) {
            if (allowInputTitle) notePrompt(trimmed);
            if (onPromptSubmit) onPromptSubmit(trimmed);
            submitPendingUntil = ts + submitPendingMs;
            if (protocolState === "idle") protocolState = "unknown";
            if (titleState === "idle") titleState = "unknown";
            setBusy(true);
          } else {
            submitPendingUntil = 0;
          }
          return busy;
        }

        lastTypingAt = ts;
        return busy;
      }

      function onViewportSnapshot(lines, ts = nowFn()) {
        const info = classifyAgentViewport(lines);
        const prevState = viewportState;
        viewportState = info.state;
        viewportHasChrome = info.hasInputChrome;

        if (info.hasInputChrome) {
          if (lastContentFingerprint === null) {
            lastContentFingerprint = info.contentFingerprint;
            if (busy) lastContentChangeAt = ts;
          } else if (info.contentFingerprint !== lastContentFingerprint) {
            lastContentFingerprint = info.contentFingerprint;
            if (busy || ts >= suppressOutputUntil) {
              lastContentChangeAt = ts;
              if (lastSubmitAt > 0 && ts - lastSubmitAt <= postSubmitWindowMs) {
                contentChangedSinceSubmit = true;
              }
            }
          }
        }

        if (prevState === "busy" && viewportState === "idle") {
          submitPendingUntil = 0;
        }

        evaluate(ts);
        return busy;
      }

      function onResize(ts = nowFn()) {
        if (!busy) {
          suppressOutputUntil = Math.max(suppressOutputUntil, ts + uiRepaintSuppressMs);
        }
        return busy;
      }

      function onTitleChange(title, ts = nowFn()) {
        applyTitle(title, ts);
        if (titleState === "idle") submitPendingUntil = 0;
        evaluate(ts);
        return busy;
      }

      function onBell(ts = nowFn()) {
        notifiedAt = ts;
        if (notifiedKind !== "notify") notifiedKind = "bell";
        evaluate(ts);
        return busy;
      }

      function tick(ts = nowFn()) {
        evaluate(ts);
        return busy;
      }

      function getNextTimeoutMs(ts = nowFn()) {
        if (!busy) return null;
        if (protocolState === "busy" || titleState === "busy" || viewportState === "busy") {
          return null;
        }
        const deadlines = [];
        if (initialPrompt && lastSubstantiveOutputAt <= startedAt) {
          deadlines.push(startedAt + initialPromptGraceMs);
        }
        if (submitPendingUntil > ts) {
          deadlines.push(submitPendingUntil);
        }
        const activeAt = activeOutputTimestamp(ts);
        if (activeAt > 0) {
          deadlines.push(activeAt + currentIdleThreshold(activeAt));
        }
        if (!deadlines.length) return 50;
        const target = Math.max(...deadlines);
        return Math.max(50, target - ts + 20);
      }

      return {
        isBusy: () => busy,
        hasInitialPrompt: () => initialPrompt,
        onOutput,
        onUserInput,
        onViewportSnapshot,
        onResize,
        onTitleChange,
        onBell,
        tick,
        getNextTimeoutMs,
        snapshot: () => ({
          busy,
          protocolState,
          titleState,
          viewportState,
          viewportHasChrome,
        }),
      };
    }

    return { createLeaf, splitLeaf, removeLeaf, setSplitRatio, collectPanes, parseTemplateParams, fillTemplate, commandHead, shortTitle, shellCommandTitle, isAgentCommand, isInteractiveCommand, createLiveStartGate, extractNaturalLanguageDirSwitch, extractAgentDirSwitchConfirmation, hasInitialAgentPrompt, classifyAgentViewport, classifyAgentTitle, createAgentActivityTracker };
  }
  const api = { create };
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.TerminalAgentActivity = api;
})(typeof window !== "undefined" ? window : globalThis);
