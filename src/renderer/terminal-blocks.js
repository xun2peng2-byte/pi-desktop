"use strict";

// Warp 风格终端核心逻辑引擎（UMD，渲染层与 Node 单测共用）：
// 1. 2D VT100 单元网格引擎（TerminalBlockGrid，借鉴 Warp crates/warp_terminal/src/model/blockgrid.rs）：
//    完整处理 Windows ConPTY / xterm 光标定位、行内擦除、进度条覆写、16/256/真彩 SGR、OSC 8 链接与尾空行裁切
// 2. OSC 133（A/B/C/D）+ OSC 6973（Cwd/GitBranch/Path/Histfile/Cmd）+ Alt-Screen 跨分片状态机与 Block 流管理
// 3. 块内行级过滤引擎（filterBlockLines，借鉴 Warp app/src/terminal/block_filter.rs：正则/大小写/反转/上下文行）
// 4. Shell 词法分词与自然语言意图分类器（tokenizeShell / classifyInput，借鉴 Warp input_classifier & decorations）
// 5. 分屏二叉树布局引擎 & 工作流 {{param:default}} 模板填充

(function initTerminalBlocks(root, factory) {
  const xtermHelpers = (root && root.TerminalXterm)
    || (typeof module === "object" && module && typeof module.require === "function" ? module.require("./terminal-xterm") : null);
  const api = factory(xtermHelpers);
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.TerminalBlocks = api;
})(typeof window !== "undefined" ? window : globalThis, (TerminalXtermHelper) => {
  const MAX_BLOCKS_PER_PANE = 200;
  const MAX_RAW_OUTPUT_CHARS = 512 * 1024;
  const MAX_GRID_ROWS = 4000;
  const MAX_PENDING_BYTES = 16 * 1024;

  const IMAGE_EXT_RE = /\.(?:png|jpe?g|gif|webp|bmp|ico|svg|avif)(?:$|[?#])/i;
  const OSC8_FILE_RE = /\x1b\]8;[^;\x07\x1b]*;(file:\/\/[^\x07\x1b]+)(?:\x07|\x1b\\)/gi;
  const TUI_BORDER_TRIM_RE = /^[\s\u2500-\u257f|]+|[\s\u2500-\u257f|]+$/g;
  const WIDE_CHAR_RE = /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6\u{1f300}-\u{1faff}]/u;
  const CJK_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]/;

  // 借鉴 Warp app/src/terminal/input/decorations.rs: INVALID_SYMBOLS_COMMAND_ERROR_UNDERLINING
  const INVALID_CMD_UNDERLINE_CHARS = new Set([
    "~", "`", "#", "$", "&", "*", "(", ")", "\\", "|", "[", "]", "{", "}", ";", "'", "\"", "<", ">", "?", "!", ",",
  ]);

  const WRAPPER_COMMANDS = new Set(["sudo", "env", "time", "nohup", "command", "builtin", "exec", "npx", "pnpx", "bunx"]);
  const COMMON_SHELL_COMMANDS = new Set([
    "cd", "ls", "ll", "la", "dir", "pwd", "echo", "printf", "cat", "head", "tail", "less", "more", "grep", "rg",
    "ag", "fd", "find", "sed", "awk", "cut", "sort", "uniq", "wc", "tr", "tee", "xargs", "cp", "mv", "rm", "del",
    "mkdir", "md", "rmdir", "rd", "touch", "ln", "chmod", "chown", "stat", "file", "du", "df", "ps", "top", "htop",
    "kill", "pkill", "lsof", "netstat", "ss", "ping", "curl", "wget", "http", "ssh", "scp", "rsync", "sftp", "tar",
    "zip", "unzip", "gzip", "gunzip", "git", "gh", "svn", "node", "npm", "npx", "pnpm", "pnpx", "yarn", "bun", "deno",
    "python", "python3", "py", "pip", "pip3", "uv", "poetry", "conda", "pytest", "go", "cargo", "rustc", "rustup",
    "java", "javac", "mvn", "gradle", "dotnet", "gcc", "g++", "clang", "make", "cmake", "ninja", "docker",
    "docker-compose", "podman", "kubectl", "helm", "terraform", "aws", "gcloud", "az", "brew", "apt", "apt-get",
    "yum", "dnf", "pacman", "winget", "choco", "scoop", "systemctl", "service", "journalctl", "vim", "nvim", "vi",
    "nano", "code", "open", "start", "explorer", "clear", "cls", "exit", "history", "alias", "export", "set",
    "unset", "env", "source", "which", "where", "type", "man", "help", "whoami", "hostname", "uname", "date",
    "uptime", "tree", "jq", "yq", "sqlite3", "psql", "mysql", "redis-cli", "mongosh", "ffmpeg", "convert",
    "powershell", "pwsh", "cmd", "wsl", "bash", "zsh", "sh", "fish", "tmux", "screen",
  ]);
  const NL_ENGLISH_WORDS = new Set([
    "a", "an", "all", "and", "any", "are", "as", "at", "be", "between", "big", "biggest", "by", "can", "change",
    "check", "clean", "commit", "commits", "compress", "convert", "copy", "could", "count", "create", "current",
    "delete", "directory", "disk", "do", "does", "download", "each", "empty", "error", "errors", "every", "explain",
    "extract", "file", "files", "find", "fix", "folder", "folders", "for", "from", "get", "give", "help", "how",
    "i", "if", "in", "install", "into", "is", "it", "kill", "large", "larger", "last", "latest", "line", "lines",
    "list", "local", "log", "logs", "make", "many", "me", "memory", "modified", "more", "most", "move", "my", "name",
    "new", "not", "of", "on", "only", "open", "or", "output", "package", "path", "please", "port", "ports", "print",
    "process", "processes", "project", "recent", "recursive", "recursively", "remove", "rename", "replace", "restart",
    "run", "running", "search", "server", "show", "size", "smaller", "sort", "space", "start", "status", "stop",
    "string", "tell", "text", "than", "that", "the", "this", "to", "today", "top", "undo", "update", "usage", "use",
    "using", "what", "when", "where", "which", "who", "why", "with", "without", "word", "would",
  ]);
  const NL_STARTERS = new Set([
    "how", "what", "why", "when", "where", "can", "could", "please", "help", "explain", "show", "tell", "give", "list",
  ]);

  const ANSI_256_BASE = [
    "#1e1e1e", "#e06c75", "#98c379", "#e5c07b", "#61afef", "#c678dd", "#56b6c2", "#dcdfe4",
    "#5c6370", "#ff7b86", "#a9dc76", "#ffd866", "#78dce8", "#ab9df2", "#66d9ef", "#ffffff",
  ];

  const HTML_ESC_RE = /[&<>"']/;
  const LINK_TRIGGER_RE = /[\\/:]/;

  function escapeHtmlText(text) {
    const str = String(text || "");
    if (!HTML_ESC_RE.test(str)) return str;
    return str
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function escapeRegExp(text) {
    return String(text || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }

  function color256(code) {
    const idx = Number(code);
    if (!Number.isInteger(idx) || idx < 0 || idx > 255) return "";
    if (idx < 16) return `var(--tw-ansi-${idx}, ${ANSI_256_BASE[idx]})`;
    if (idx >= 232) {
      const gray = 8 + (idx - 232) * 10;
      return `rgb(${gray},${gray},${gray})`;
    }
    const n = idx - 16;
    const levels = [0, 95, 135, 175, 215, 255];
    const r = levels[Math.floor(n / 36)];
    const g = levels[Math.floor((n % 36) / 6)];
    const b = levels[n % 6];
    return `rgb(${r},${g},${b})`;
  }

  function defaultSgr() {
    return { fg: "", bg: "", bold: false, dim: false, italic: false, underline: false, inverse: false, strike: false };
  }

  function styleFromSgr(sgr) {
    const styles = [];
    const classes = [];
    const fg = sgr.inverse ? sgr.bg : sgr.fg;
    const bg = sgr.inverse ? sgr.fg : sgr.bg;
    if (fg) styles.push(`color:${fg}`);
    if (bg) styles.push(`background:${bg}`);
    if (sgr.inverse && !fg && !bg) classes.push("tw-sgr-inv");
    if (sgr.bold) classes.push("tw-sgr-b");
    if (sgr.dim) classes.push("tw-sgr-d");
    if (sgr.italic) classes.push("tw-sgr-i");
    if (sgr.underline) classes.push("tw-sgr-u");
    if (sgr.strike) classes.push("tw-sgr-s");
    return { cls: classes.join(" "), style: styles.join(";") };
  }

  function applySgrParams(sgr, rawParams) {
    const parts = rawParams === "" ? [0] : rawParams.split(";").map((v) => (v === "" ? 0 : Number(v)));
    for (let i = 0; i < parts.length; i += 1) {
      const code = parts[i];
      if (!Number.isFinite(code)) continue;
      if (code === 0) {
        sgr.fg = "";
        sgr.bg = "";
        sgr.bold = false;
        sgr.dim = false;
        sgr.italic = false;
        sgr.underline = false;
        sgr.inverse = false;
        sgr.strike = false;
      } else if (code === 1) sgr.bold = true;
      else if (code === 2) sgr.dim = true;
      else if (code === 3) sgr.italic = true;
      else if (code === 4) sgr.underline = true;
      else if (code === 7) sgr.inverse = true;
      else if (code === 9) sgr.strike = true;
      else if (code === 22) { sgr.bold = false; sgr.dim = false; }
      else if (code === 23) sgr.italic = false;
      else if (code === 24) sgr.underline = false;
      else if (code === 27) sgr.inverse = false;
      else if (code === 29) sgr.strike = false;
      else if (code === 39) sgr.fg = "";
      else if (code === 49) sgr.bg = "";
      else if (code >= 30 && code <= 37) sgr.fg = color256(code - 30);
      else if (code >= 90 && code <= 97) sgr.fg = color256(code - 90 + 8);
      else if (code >= 40 && code <= 47) sgr.bg = color256(code - 40);
      else if (code >= 100 && code <= 107) sgr.bg = color256(code - 100 + 8);
      else if ((code === 38 || code === 48) && i + 1 < parts.length) {
        const mode = parts[i + 1];
        let color = "";
        if (mode === 5 && i + 2 < parts.length) {
          color = color256(parts[i + 2]);
          i += 2;
        } else if (mode === 2 && i + 4 < parts.length) {
          const r = Math.max(0, Math.min(255, Math.round(parts[i + 2] || 0)));
          const g = Math.max(0, Math.min(255, Math.round(parts[i + 3] || 0)));
          const b = Math.max(0, Math.min(255, Math.round(parts[i + 4] || 0)));
          color = `rgb(${r},${g},${b})`;
          i += 4;
        }
        if (color) {
          if (code === 38) sgr.fg = color;
          else sgr.bg = color;
        }
      }
    }
  }

  /** 将包含 \r 覆写（如进度条）的终端行规范化为最终展示文本。 */
  function resolveCarriageReturns(text) {
    const normalized = String(text || "").replace(/\r\n/g, "\n");
    if (!normalized.includes("\r")) return normalized;
    return normalized
      .split("\n")
      .map((line) => {
        if (!line.includes("\r")) return line;
        const segments = line.split("\r");
        let lastNonEmpty = "";
        for (const seg of segments) {
          if (seg.length) lastNonEmpty = seg;
        }
        return lastNonEmpty;
      })
      .join("\n");
  }

  /** 去除所有 ANSI/OSC/CSI 控制序列并规范化换行，用于复制、搜索和 AI 诊断。 */
  function resolveBackspaces(text) {
    if (!text || !text.includes("\b")) return text;
    const out = [];
    for (const ch of text) {
      if (ch === "\b") {
        if (out.length && out[out.length - 1] !== "\n" && out[out.length - 1] !== "\r") {
          out.pop();
        }
      } else {
        out.push(ch);
      }
    }
    return out.join("");
  }

  function stripAnsi(raw) {
    const cleaned = String(raw || "")
      .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
      .replace(/\x1b[PX^_][\s\S]*?(?:\x1b\\|\x07)/g, "")
      .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
      .replace(/\x1b[\x20-\x2f]*[\x30-\x7e]/g, "")
      .replace(/[\x00-\x07\x0b\x0c\x0e-\x1f\x7f]/g, "");
    return resolveCarriageReturns(resolveBackspaces(cleaned));
  }

  /**
   * 还原 shell 行编辑器（ZLE / readline / zsh-autosuggestions / 历史召回）在 133;B..133;C 之间
   * 产生的原始回显，处理退格、回车、相对光标移动与行擦除，避免把重绘字符拼成错误命令名（如 agy -> aagy）。
   */
  function resolveTypedInput(raw) {
    const src = String(raw || "");
    if (!src) return "";
    const lines = [[]];
    let row = lines[0];
    let cx = 0;
    const len = src.length;
    let i = 0;

    while (i < len) {
      const ch = src.charCodeAt(i);
      if (ch === 0x1b) {
        if (i + 1 >= len) break;
        const next = src[i + 1];
        if (next === "]") {
          let end = -1;
          let termLen = 0;
          for (let j = i + 2; j < len; j += 1) {
            const c = src.charCodeAt(j);
            if (c === 0x07) { end = j; termLen = 1; break; }
            if (c === 0x1b && j + 1 < len && src[j + 1] === "\\") { end = j; termLen = 2; break; }
          }
          i = end < 0 ? len : end + termLen;
          continue;
        }
        if (next === "P" || next === "X" || next === "^" || next === "_") {
          const st = src.indexOf("\x1b\\", i + 2);
          const bel = src.indexOf("\x07", i + 2);
          const end = st >= 0 && (bel < 0 || st < bel) ? st + 2 : (bel >= 0 ? bel + 1 : len);
          i = end;
          continue;
        }
        if (next === "[") {
          let end = -1;
          for (let j = i + 2; j < len; j += 1) {
            const c = src.charCodeAt(j);
            if (c >= 0x40 && c <= 0x7e) { end = j; break; }
            if (j - i > 64) break;
          }
          if (end < 0) { i += 2; continue; }
          const params = src.slice(i + 2, end);
          const finalChar = src[end];
          if (!params.startsWith("?")) {
            const firstNum = params === "" ? 0 : Number(params.split(";")[0]);
            const n = Number.isFinite(firstNum) && firstNum > 0 ? firstNum : 1;
            if (finalChar === "D") {
              cx = Math.max(0, cx - n);
            } else if (finalChar === "C") {
              cx = Math.min(4096, cx + n);
            } else if (finalChar === "K") {
              const mode = Number.isFinite(firstNum) ? firstNum : 0;
              if (mode === 0) row.length = Math.min(row.length, cx);
              else if (mode === 1) {
                for (let k = 0; k < Math.min(row.length, cx + 1); k += 1) row[k] = " ";
              } else if (mode === 2) {
                row.length = 0;
                cx = 0;
              }
            } else if (finalChar === "P") {
              if (cx < row.length) row.splice(cx, n);
            } else if (finalChar === "@") {
              while (row.length < cx) row.push(" ");
              row.splice(cx, 0, ...new Array(Math.min(n, 256)).fill(" "));
            } else if (finalChar === "X") {
              for (let k = 0; k < Math.min(n, 256); k += 1) {
                if (cx + k < row.length) row[cx + k] = " ";
              }
            }
          }
          i = end + 1;
          continue;
        }
        i += 2;
        continue;
      }

      if (ch === 0x08) { // BS
        if (cx > 0) cx -= 1;
        i += 1;
        continue;
      }
      if (ch === 0x0d) { // CR
        cx = 0;
        i += 1;
        continue;
      }
      if (ch === 0x0a) { // LF
        row = [];
        lines.push(row);
        cx = 0;
        i += 1;
        continue;
      }
      if (ch < 0x20 || ch === 0x7f) {
        i += 1;
        continue;
      }

      const cp = src.codePointAt(i);
      const charLen = cp > 0xffff ? 2 : 1;
      while (row.length < cx) row.push(" ");
      row[cx] = charLen === 2 ? src.slice(i, i + 2) : src[i];
      cx += 1;
      i += charLen;
    }

    const nonEmpty = lines
      .map((chars) => chars.join("").trim())
      .filter(Boolean);
    return nonEmpty.length ? nonEmpty[nonEmpty.length - 1] : "";
  }

  function isImageFilePath(value) {
    const clean = String(value || "").trim().replace(/[.,;:!?)\]}'"，。！？；：、]+$/, "");
    if (!clean) return false;
    const withoutLine = clean.replace(/#L\d+(?:-L\d+)?$/i, "").replace(/:\d+(?::\d+)?$/, "");
    return IMAGE_EXT_RE.test(withoutLine);
  }

  function splitTrailingLocation(rawValue) {
    if (TerminalXtermHelper && typeof TerminalXtermHelper.splitTrailingLocation === "function") {
      return TerminalXtermHelper.splitTrailingLocation(rawValue);
    }
    return { value: String(rawValue || ""), line: null };
  }

  /** 识别纯文本中的 URL、file:// URI 与本地文件路径（含中文引号/括号文件名与 :line:col / #Lline）。 */
  function detectOutputLinks(text) {
    if (TerminalXtermHelper && typeof TerminalXtermHelper.detectOutputLinks === "function") {
      return TerminalXtermHelper.detectOutputLinks(text);
    }
    return [];
  }

  /**
   * 从终端原始/纯文本输出中提取所有本地文件路径（含 OSC 8 file://、普通路径与 TUI 框内硬折行长路径）。
   */
  function extractOutputPaths(rawText) {
    const raw = String(rawText || "");
    if (!raw) return [];
    const results = [];
    const seen = new Set();
    const push = (candidate) => {
      const clean = String(candidate || "").trim().replace(/[.,;:!?)\]}'"，。！？；：、]+$/, "");
      if (!clean) return;
      const { value } = splitTrailingLocation(clean);
      if (!value) return;
      const key = value.toLowerCase();
      if (seen.has(key)) return;
      seen.add(key);
      results.push(value);
    };

    // 1. 提取原始输出中的 OSC 8 file:// 超链接
    OSC8_FILE_RE.lastIndex = 0;
    let om;
    while ((om = OSC8_FILE_RE.exec(raw)) !== null) {
      push(om[1]);
    }

    // 2. 剥离 ANSI 控制序列，按行提取及尝试拼接 TUI 框内硬折行的长路径
    const plain = stripAnsi(raw);
    const lines = plain.split("\n").map((line) => line.replace(TUI_BORDER_TRIM_RE, ""));
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (!line) continue;
      for (const span of detectOutputLinks(line)) {
        if (span.kind === "file") push(span.value);
      }
      // 检测行尾未闭合的路径前缀，向后续 1~3 行尝试拼接（适配 agy / Codex / Ink 边框内长路径断行）
      const startHit = TerminalXtermHelper && typeof TerminalXtermHelper.matchWrappedPathStart === "function"
        ? TerminalXtermHelper.matchWrappedPathStart(line)
        : null;
      if (startHit && startHit.text) {
        const alreadyComplete = detectOutputLinks(startHit.text).some((s) => s.kind === "file" && s.end === startHit.text.length);
        if (!alreadyComplete) {
          let joined = startHit.text;
          for (let k = 1; k <= 3 && i + k < lines.length; k += 1) {
            const nextLine = lines[i + k];
            if (!nextLine) break;
            const contMatch = /^([^\s"'<>`)\]\u2500-\u257f]+)/.exec(nextLine);
            if (!contMatch || !contMatch[1]) break;
            joined += contMatch[1];
            const stitched = detectOutputLinks(joined).filter((s) => s.kind === "file");
            if (stitched.length) {
              for (const span of stitched) push(span.value);
              break;
            }
            // 若续行中间出现了空格，说明路径已结束
            if (contMatch[1].length < nextLine.length) break;
          }
        }
      }
    }
    return results;
  }

  /**
   * 从终端原始/纯文本输出中提取本地图片路径（支持 OSC 8 file://、普通路径以及 TUI 折行被拆断的长路径）。
   */
  function extractImagePaths(rawText) {
    return extractOutputPaths(rawText).filter((p) => isImageFilePath(p));
  }

  function highlightPlainHtml(plain, highlightRe) {
    if (!highlightRe || !plain) return escapeHtmlText(plain);
    highlightRe.lastIndex = 0;
    let out = "";
    let last = 0;
    let m;
    while ((m = highlightRe.exec(plain)) !== null) {
      if (!m[0]) {
        highlightRe.lastIndex += 1;
        continue;
      }
      if (m.index > last) out += escapeHtmlText(plain.slice(last, m.index));
      out += `<mark class="tw-find-hit">${escapeHtmlText(m[0])}</mark>`;
      last = m.index + m[0].length;
    }
    if (last < plain.length) out += escapeHtmlText(plain.slice(last));
    return out;
  }

  function decoratePlainChunk(chunk, { highlightRe = null, detectLinks = true } = {}) {
    if (!chunk) return "";
    if (!detectLinks || !LINK_TRIGGER_RE.test(chunk)) return highlightPlainHtml(chunk, highlightRe);
    const links = detectOutputLinks(chunk);
    if (!links.length) return highlightPlainHtml(chunk, highlightRe);
    let out = "";
    let last = 0;
    for (const span of links) {
      if (span.start < last) continue;
      if (span.start > last) out += highlightPlainHtml(chunk.slice(last, span.start), highlightRe);
      const inner = highlightPlainHtml(chunk.slice(span.start, span.end), highlightRe);
      if (span.kind === "url") {
        out += `<a class="tw-link" href="#" data-tw-url="${escapeHtmlText(span.value)}">${inner}</a>`;
      } else {
        const lineAttr = span.line ? ` data-tw-line="${span.line}"` : "";
        out += `<a class="tw-file-link" href="#" data-tw-file="${escapeHtmlText(span.value)}"${lineAttr} title="点击侧栏预览，Ctrl+点击直接打开">${inner}</a>`;
      }
      last = span.end;
    }
    if (last < chunk.length) out += highlightPlainHtml(chunk.slice(last), highlightRe);
    return out;
  }

  // ---------------------------------------------------------------------------
  // 1. 2D VT100 块级终端网格引擎（TerminalBlockGrid）
  // ---------------------------------------------------------------------------

  function makeGridRow() {
    return { ch: [], s: [], w: [] };
  }

  class TerminalBlockGrid {
    constructor({ cols = 120, screenRows = 32, maxRows = MAX_GRID_ROWS } = {}) {
      this.cols = Math.max(20, Math.min(500, Math.floor(cols) || 120));
      this.screenRows = Math.max(4, Math.min(200, Math.floor(screenRows) || 32));
      this.maxRows = maxRows;
      this.reset();
    }

    reset() {
      this.rows = [makeGridRow()];
      this.cx = 0;
      this.cy = 0;
      this.wrapPending = false;
      this.savedCursor = { cx: 0, cy: 0 };
      this.cursorVisible = true;
      this.appCursorMode = false;
      this.sgr = defaultSgr();
      this.oscUrl = "";
      this.styles = [{ cls: "", style: "", url: "", hasBg: false }];
      this.styleMap = new Map([["||", 0]]);
      this.styleId = 0;
      this.pendingEsc = "";
      this.hasContent = false;
      this.cupRowOffset = null;
      this.version = (this.version || 0) + 1;
    }

    setDimensions(cols, screenRows) {
      const nextCols = Math.max(20, Math.min(500, Math.floor(cols) || this.cols));
      const nextRows = Math.max(4, Math.min(200, Math.floor(screenRows) || this.screenRows));
      this.cols = nextCols;
      this.screenRows = nextRows;
    }

    _syncStyleId() {
      const { cls, style } = styleFromSgr(this.sgr);
      const url = this.oscUrl || "";
      const key = `${cls}|${style}|${url}`;
      let id = this.styleMap.get(key);
      if (id === undefined) {
        id = this.styles.length;
        this.styles.push({ cls, style, url, hasBg: style.includes("background:") });
        this.styleMap.set(key, id);
      }
      this.styleId = id;
    }

    _ensureRow(y) {
      const target = Math.max(0, y);
      while (this.rows.length <= target) {
        this.rows.push(makeGridRow());
      }
      if (this.rows.length > this.maxRows) {
        const drop = this.rows.length - this.maxRows;
        this.rows.splice(0, drop);
        this.cy = Math.max(0, this.cy - drop);
        this.savedCursor.cy = Math.max(0, this.savedCursor.cy - drop);
      }
      return this.rows[Math.min(target, this.rows.length - 1)];
    }

    _putChar(ch, isAscii = false) {
      const width = isAscii ? 1 : (WIDE_CHAR_RE.test(ch) ? 2 : 1);
      if (this.wrapPending || this.cx + width > this.cols) {
        this.cx = 0;
        this.cy += 1;
        this.wrapPending = false;
      }
      const row = this._ensureRow(this.cy);
      const cx = this.cx;
      const sid = this.styleId;
      row.ch[cx] = ch;
      row.s[cx] = sid;
      row.w[cx] = width;
      if (width === 2 && cx + 1 < this.cols) {
        row.ch[cx + 1] = "";
        row.s[cx + 1] = sid;
        row.w[cx + 1] = 0;
      }
      if (!this.hasContent && (isAscii ? ch !== " " : ch.trim().length > 0)) this.hasContent = true;
      this.cx = cx + width;
      if (this.cx >= this.cols) {
        this.cx = this.cols - 1;
        this.wrapPending = true;
      }
    }

    _clearLine(mode) {
      const row = this._ensureRow(this.cy);
      if (mode === 0) {
        const nextLen = Math.min(row.ch.length, this.cx);
        row.ch.length = nextLen;
        row.s.length = nextLen;
        row.w.length = nextLen;
      } else if (mode === 1) {
        const limit = Math.min(row.ch.length, this.cx + 1);
        for (let x = 0; x < limit; x += 1) {
          row.ch[x] = undefined;
          row.s[x] = 0;
          row.w[x] = undefined;
        }
      } else if (mode === 2) {
        row.ch.length = 0;
        row.s.length = 0;
        row.w.length = 0;
      }
    }

    _clearDisplay(mode) {
      if (mode === 0) {
        this._clearLine(0);
        if (this.cy + 1 < this.rows.length) this.rows.length = this.cy + 1;
      } else if (mode === 1) {
        for (let y = 0; y < this.cy; y += 1) this.rows[y] = makeGridRow();
        this._clearLine(1);
      } else if (mode === 2 || mode === 3) {
        this.rows = [makeGridRow()];
        this.cx = 0;
        this.cy = 0;
        this.wrapPending = false;
        this.cupRowOffset = null;
      }
    }

    _handleCsi(params, finalChar) {
      if (params.startsWith("?")) {
        const modes = params.slice(1).split(";");
        if (finalChar === "h" || finalChar === "l") {
          const on = finalChar === "h";
          for (const m of modes) {
            if (m === "25") this.cursorVisible = on;
            else if (m === "1") this.appCursorMode = on;
          }
        }
        return;
      }

      if (finalChar === "m") {
        applySgrParams(this.sgr, params);
        this._syncStyleId();
        return;
      }

      const nums = params === "" ? [] : params.split(";").map((p) => (p === "" ? 0 : Number(p)));
      const n1 = (def = 1) => (nums[0] && Number.isFinite(nums[0]) ? nums[0] : def);
      const n2 = (def = 1) => (nums[1] && Number.isFinite(nums[1]) ? nums[1] : def);

      if (finalChar === "A") { // CUU
        this.cy = Math.max(0, this.cy - n1(1));
        this.wrapPending = false;
      } else if (finalChar === "B") { // CUD
        this.cy = Math.min(this.maxRows - 1, this.cy + n1(1));
        this._ensureRow(this.cy);
        this.wrapPending = false;
      } else if (finalChar === "C") { // CUF — 关键修复 Windows ConPTY 用光标右移代替空格
        this.cx = Math.min(this.cols - 1, this.cx + n1(1));
        this.wrapPending = false;
      } else if (finalChar === "D") { // CUB
        this.cx = Math.max(0, this.cx - n1(1));
        this.wrapPending = false;
      } else if (finalChar === "E") { // CNL
        this.cy = Math.min(this.maxRows - 1, this.cy + n1(1));
        this.cx = 0;
        this._ensureRow(this.cy);
        this.wrapPending = false;
      } else if (finalChar === "F") { // CPL
        this.cy = Math.max(0, this.cy - n1(1));
        this.cx = 0;
        this.wrapPending = false;
      } else if (finalChar === "G" || finalChar === "`") { // CHA
        this.cx = Math.max(0, Math.min(this.cols - 1, n1(1) - 1));
        this.wrapPending = false;
      } else if (finalChar === "d") { // VPA
        const rawRow = n1(1) - 1;
        if (!this.hasContent && this.cupRowOffset === null && rawRow > 0) this.cupRowOffset = rawRow;
        const base = Math.max(0, this.rows.length - this.screenRows);
        const mapped = this.cupRowOffset !== null ? Math.max(0, rawRow - this.cupRowOffset) : (base + rawRow);
        this.cy = Math.min(this.maxRows - 1, mapped);
        this._ensureRow(this.cy);
        this.wrapPending = false;
      } else if (finalChar === "H" || finalChar === "f") { // CUP / HVP
        const rawRow = n1(1) - 1;
        const rawCol = n2(1) - 1;
        // 首次输出前若 ConPTY 直接定位到屏幕中间行（如 ESC[15;1H），映射回块内第 0 行避免顶部大片空白
        if (!this.hasContent && this.cupRowOffset === null && rawRow > 0) {
          this.cupRowOffset = rawRow;
        }
        const base = Math.max(0, this.rows.length - this.screenRows);
        const mappedRow = this.cupRowOffset !== null
          ? Math.max(0, rawRow - this.cupRowOffset)
          : (base + rawRow);
        this.cy = Math.min(this.maxRows - 1, mappedRow);
        this.cx = Math.max(0, Math.min(this.cols - 1, rawCol));
        this._ensureRow(this.cy);
        this.wrapPending = false;
      } else if (finalChar === "K") { // EL
        this._clearLine(nums[0] || 0);
      } else if (finalChar === "J") { // ED
        this._clearDisplay(nums[0] || 0);
      } else if (finalChar === "X") { // ECH
        const row = this._ensureRow(this.cy);
        const count = n1(1);
        for (let x = this.cx; x < Math.min(this.cols, this.cx + count); x += 1) {
          row.ch[x] = undefined;
          row.s[x] = 0;
          row.w[x] = undefined;
        }
      } else if (finalChar === "P") { // DCH
        const row = this._ensureRow(this.cy);
        if (this.cx < row.ch.length) {
          const del = n1(1);
          row.ch.splice(this.cx, del);
          row.s.splice(this.cx, del);
          row.w.splice(this.cx, del);
        }
      } else if (finalChar === "@") { // ICH
        const row = this._ensureRow(this.cy);
        const count = Math.min(this.cols - this.cx, n1(1));
        row.ch.splice(this.cx, 0, ...new Array(count));
        row.s.splice(this.cx, 0, ...new Array(count).fill(0));
        row.w.splice(this.cx, 0, ...new Array(count));
        if (row.ch.length > this.cols) {
          row.ch.length = this.cols;
          row.s.length = this.cols;
          row.w.length = this.cols;
        }
      } else if (finalChar === "L") { // IL
        const count = Math.min(50, n1(1));
        for (let k = 0; k < count; k += 1) this.rows.splice(this.cy, 0, makeGridRow());
        if (this.rows.length > this.maxRows) this.rows.length = this.maxRows;
      } else if (finalChar === "M") { // DL
        this.rows.splice(this.cy, Math.min(50, n1(1)));
        if (!this.rows.length) this.rows.push(makeGridRow());
      } else if (finalChar === "s") {
        this.savedCursor = { cx: this.cx, cy: this.cy };
      } else if (finalChar === "u") {
        this.cx = this.savedCursor.cx;
        this.cy = this.savedCursor.cy;
        this._ensureRow(this.cy);
      }
    }

    write(rawChunk) {
      if (typeof rawChunk !== "string" || !rawChunk) return;
      const data = this.pendingEsc + rawChunk;
      this.pendingEsc = "";
      const len = data.length;
      let i = 0;

      while (i < len) {
        const code = data.charCodeAt(i);
        // 高频可见 ASCII 快速路径：避免 codePointAt、正则测宽与逐字符函数调用开销
        if (code >= 0x20 && code <= 0x7e) {
          if (this.wrapPending || this.cx + 1 > this.cols) {
            this.cx = 0;
            this.cy += 1;
            this.wrapPending = false;
          }
          const row = this._ensureRow(this.cy);
          const chArr = row.ch;
          const sArr = row.s;
          const wArr = row.w;
          const sid = this.styleId;
          const cols = this.cols;
          let cx = this.cx;
          let hasContent = this.hasContent;
          while (i < len) {
            const c = data.charCodeAt(i);
            if (c < 0x20 || c > 0x7e) break;
            chArr[cx] = data[i];
            sArr[cx] = sid;
            wArr[cx] = 1;
            if (!hasContent && c !== 0x20) hasContent = true;
            i += 1;
            cx += 1;
            if (cx >= cols) {
              this.cx = cols - 1;
              this.wrapPending = true;
              break;
            }
          }
          if (!this.wrapPending) this.cx = cx;
          this.hasContent = hasContent;
          continue;
        }
        const cp = code >= 0xd800 && code <= 0xdbff ? data.codePointAt(i) : code;
        const charLen = cp > 0xffff ? 2 : 1;

        if (cp === 0x1b) {
          if (i + 1 >= len) {
            this.pendingEsc = data.slice(i);
            break;
          }
          const next = data[i + 1];
          if (next === "[") {
            let end = -1;
            for (let j = i + 2; j < len; j += 1) {
              const c = data.charCodeAt(j);
              if (c >= 0x40 && c <= 0x7e) { end = j; break; }
              if (j - i > 64) break;
            }
            if (end < 0) {
              if (len - i <= 64) { this.pendingEsc = data.slice(i); break; }
              i += 1;
              continue;
            }
            this._handleCsi(data.slice(i + 2, end), data[end]);
            i = end + 1;
            continue;
          }
          if (next === "]") {
            let end = -1;
            let termLen = 0;
            for (let j = i + 2; j < len; j += 1) {
              const c = data.charCodeAt(j);
              if (c === 0x07) { end = j; termLen = 1; break; }
              if (c === 0x1b && j + 1 < len && data[j + 1] === "\\") { end = j; termLen = 2; break; }
            }
            if (end < 0) {
              if (len - i <= MAX_PENDING_BYTES) { this.pendingEsc = data.slice(i); break; }
              i += 1;
              continue;
            }
            const osc = data.slice(i + 2, end);
            // OSC 8 超链接：8;params;url（支持 http(s):// 与本地 file:// 链接）
            if (osc.startsWith("8;")) {
              const secondSemi = osc.indexOf(";", 2);
              const url = secondSemi >= 0 ? osc.slice(secondSemi + 1).trim() : "";
              this.oscUrl = /^(?:https?|file):\/\//i.test(url) ? url : "";
              this._syncStyleId();
            }
            i = end + termLen;
            continue;
          }
          if (next === "P" || next === "X" || next === "^" || next === "_") {
            const st = data.indexOf("\x1b\\", i + 2);
            const bel = data.indexOf("\x07", i + 2);
            const end = st >= 0 && (bel < 0 || st < bel) ? st + 2 : (bel >= 0 ? bel + 1 : -1);
            if (end < 0) {
              if (len - i <= MAX_PENDING_BYTES) { this.pendingEsc = data.slice(i); break; }
              i += 2;
              continue;
            }
            i = end;
            continue;
          }
          if (next === "7") {
            this.savedCursor = { cx: this.cx, cy: this.cy };
            i += 2;
            continue;
          }
          if (next === "8") {
            this.cx = this.savedCursor.cx;
            this.cy = this.savedCursor.cy;
            this._ensureRow(this.cy);
            i += 2;
            continue;
          }
          if (next === "(" || next === ")" || next === "*" || next === "+") {
            if (i + 2 >= len) { this.pendingEsc = data.slice(i); break; }
            i += 3;
            continue;
          }
          i += 2;
          continue;
        }

        if (cp === 0x0a) { // LF
          this.cy += 1;
          this.cx = 0;
          this.wrapPending = false;
          this._ensureRow(this.cy);
          i += 1;
          continue;
        }
        if (cp === 0x0d) { // CR
          this.cx = 0;
          this.wrapPending = false;
          i += 1;
          continue;
        }
        if (cp === 0x08) { // BS
          if (this.cx > 0) this.cx -= 1;
          this.wrapPending = false;
          i += 1;
          continue;
        }
        if (cp === 0x09) { // TAB (8-column stop)
          const nextTab = Math.min(this.cols - 1, (Math.floor(this.cx / 8) + 1) * 8);
          this.cx = nextTab;
          this.wrapPending = false;
          i += 1;
          continue;
        }
        if (cp < 0x20 || cp === 0x7f) {
          i += 1;
          continue;
        }

        this._putChar(charLen === 2 ? data.slice(i, i + 2) : data[i], false);
        i += charLen;
      }

      this.version += 1;
    }

    _rowPlain(row) {
      if (!row || !row.ch.length) return "";
      const chArr = row.ch;
      const wArr = row.w;
      let end = chArr.length - 1;
      while (end >= 0) {
        const w = wArr[end];
        if (w === 0) break;
        const c = chArr[end];
        if (c && c !== " ") break;
        end -= 1;
      }
      if (end < 0) return "";
      let text = "";
      for (let x = 0; x <= end; x += 1) {
        if (wArr[x] === 0) continue;
        text += chArr[x] || " ";
      }
      return text;
    }

    _trimmedBounds(includeCursorRow = false) {
      let first = 0;
      let last = this.rows.length - 1;
      while (first <= last && !this._rowPlain(this.rows[first])) first += 1;
      while (last >= first && !this._rowPlain(this.rows[last])) last -= 1;
      if (includeCursorRow) {
        if (first > last) {
          first = Math.min(this.cy, this.rows.length - 1);
          last = first;
        } else if (this.cy > last) {
          last = Math.min(this.cy, this.rows.length - 1);
        }
      }
      return { first, last };
    }

    /** 去掉首行与命令文本完全相同的回显行（用于 ConPTY / 传统 shell）。 */
    trimEchoedFirstLine(command) {
      const cleanCmd = String(command || "").trim();
      if (!cleanCmd) return false;
      const firstCmd = cleanCmd.split(/\r?\n/)[0].trim();
      if (!firstCmd) return false;
      const { first, last } = this._trimmedBounds(false);
      if (first > last) return false;
      const plain = this._rowPlain(this.rows[first]).trim();
      if (
        plain === firstCmd
        || (plain.endsWith(firstCmd) && /^(?:PS [^>]*>|[$%#>])\s*/.test(plain.slice(0, -firstCmd.length)))
      ) {
        this.rows.splice(0, first + 1);
        if (!this.rows.length) this.rows.push(makeGridRow());
        this.cy = Math.max(0, this.cy - (first + 1));
        this.version += 1;
        return true;
      }
      return false;
    }

    getPlainLines({ includeCursorRow = false } = {}) {
      const { first, last } = this._trimmedBounds(includeCursorRow);
      if (first > last) return [];
      const out = [];
      for (let y = first; y <= last; y += 1) {
        out.push(this._rowPlain(this.rows[y]));
      }
      return out;
    }

    toPlainText() {
      return this.getPlainLines({ includeCursorRow: false }).join("\n");
    }

    _renderRowHtml(rowIndex, { highlightRe = null, showCursor = false, detectLinks = true } = {}) {
      const row = this.rows[rowIndex] || makeGridRow();
      const chArr = row.ch;
      const sArr = row.s;
      const wArr = row.w;
      const isCursorRow = showCursor && this.cursorVisible && rowIndex === this.cy;
      let end = chArr.length - 1;
      while (end >= 0) {
        if (wArr[end] === 0) break;
        const c = chArr[end];
        if (c && c !== " ") break;
        const sid = sArr[end];
        if (sid && this.styles[sid]?.hasBg) break;
        end -= 1;
      }
      if (isCursorRow && this.cx > end) end = this.cx;
      if (end < 0) return isCursorRow ? '<span class="tw-live-cursor">&nbsp;</span>' : "";

      let html = "";
      let runText = "";
      let runStyleId = 0;

      const flushRun = () => {
        if (!runText) return;
        const st = this.styles[runStyleId] || this.styles[0];
        const inner = st.url
          ? (/^file:\/\//i.test(st.url)
            ? `<a class="tw-file-link" href="#" data-tw-file="${escapeHtmlText(st.url)}" title="点击侧栏预览，Ctrl+点击直接打开">${highlightPlainHtml(runText, highlightRe)}</a>`
            : `<a class="tw-link" href="#" data-tw-url="${escapeHtmlText(st.url)}">${highlightPlainHtml(runText, highlightRe)}</a>`)
          : decoratePlainChunk(runText, { highlightRe, detectLinks });
        if (!st.cls && !st.style) {
          html += inner;
        } else {
          const attrCls = st.cls ? ` class="${st.cls}"` : "";
          const attrStyle = st.style ? ` style="${st.style}"` : "";
          html += `<span${attrCls}${attrStyle}>${inner}</span>`;
        }
        runText = "";
      };

      for (let x = 0; x <= end; x += 1) {
        if (wArr[x] === 0) continue;
        const ch = chArr[x] || " ";
        const sid = sArr[x] || 0;
        if (isCursorRow && x === this.cx) {
          flushRun();
          const st = this.styles[sid] || this.styles[0];
          const attrStyle = st.style ? ` style="${st.style}"` : "";
          const curCh = ch === " " ? "&nbsp;" : escapeHtmlText(ch);
          html += `<span class="tw-live-cursor${st.cls ? ` ${st.cls}` : ""}"${attrStyle}>${curCh}</span>`;
          runStyleId = sid;
          continue;
        }
        if (sid !== runStyleId) {
          flushRun();
          runStyleId = sid;
        }
        runText += ch;
      }
      flushRun();
      return html;
    }

    toHtmlLines({ highlightQuery = "", highlightRegex = false, caseSensitive = false, showCursor = false, detectLinks = true } = {}) {
      const { first, last } = this._trimmedBounds(showCursor);
      if (first > last) {
        return showCursor && this.cursorVisible
          ? [{ rowIndex: this.cy, plain: "", html: '<span class="tw-live-cursor">&nbsp;</span>' }]
          : [];
      }
      let highlightRe = null;
      if (highlightQuery) {
        try {
          const src = highlightRegex ? highlightQuery : escapeRegExp(highlightQuery);
          highlightRe = new RegExp(src, caseSensitive ? "g" : "gi");
        } catch {
          highlightRe = null;
        }
      }
      const lines = [];
      for (let y = first; y <= last; y += 1) {
        lines.push({
          rowIndex: y,
          plain: this._rowPlain(this.rows[y]),
          html: this._renderRowHtml(y, { highlightRe, showCursor, detectLinks }),
        });
      }
      return lines;
    }

    toHtml(opts = {}) {
      return this.toHtmlLines(opts).map((line) => line.html).join("\n");
    }
  }

  /** 将 ANSI 文本安全转换为带样式与可点击链接的 HTML（基于 TerminalBlockGrid，兼容旧调用）。 */
  function ansiToHtml(raw, opts = {}) {
    const grid = new TerminalBlockGrid({ cols: opts.cols || 500, screenRows: 200 });
    grid.write(String(raw || ""));
    return grid.toHtml(opts);
  }

  /** 若块输出首行只是 shell 回显的用户命令本身，去掉这行避免与块头部重复展示。 */
  function trimEchoedCommand(rawOutput, command) {
    const cleanCmd = String(command || "").trim();
    if (!cleanCmd || !rawOutput) return rawOutput;
    const firstLineCmd = cleanCmd.split(/\r?\n/)[0].trim();
    if (!firstLineCmd) return rawOutput;
    const nl = rawOutput.indexOf("\n");
    const firstLineRaw = nl >= 0 ? rawOutput.slice(0, nl) : rawOutput;
    const firstLinePlain = stripAnsi(firstLineRaw).trim();
    if (
      firstLinePlain === firstLineCmd
      || (firstLinePlain.endsWith(firstLineCmd) && /^(?:PS [^>]*>|[$%#>])\s*/.test(firstLinePlain.slice(0, -firstLineCmd.length)))
    ) {
      return nl >= 0 ? rawOutput.slice(nl + 1) : "";
    }
    return rawOutput;
  }

  // ---------------------------------------------------------------------------
  // 2. 块内行级过滤引擎（借鉴 Warp app/src/terminal/block_filter.rs）
  // ---------------------------------------------------------------------------

  function filterBlockLines(lines, filter = {}) {
    const list = Array.isArray(lines) ? lines : [];
    const query = String(filter.query || "");
    const useRegex = !!filter.regex;
    const caseSensitive = !!filter.caseSensitive;
    const invert = !!filter.invert;
    const contextLines = Math.max(0, Math.min(20, Math.floor(Number(filter.contextLines) || 0)));

    if (!query) {
      return {
        totalLines: list.length,
        matchCount: list.length,
        error: "",
        items: list.map((_, index) => ({ type: "line", index, matched: false })),
      };
    }

    let tester;
    if (useRegex) {
      try {
        const re = new RegExp(query, caseSensitive ? "" : "i");
        tester = (line) => re.test(line);
      } catch (err) {
        return {
          totalLines: list.length,
          matchCount: 0,
          error: `正则表达式无效：${err.message || err}`,
          items: [],
        };
      }
    } else {
      const needle = caseSensitive ? query : query.toLowerCase();
      tester = (line) => (caseSensitive ? line : line.toLowerCase()).includes(needle);
    }

    const matchedSet = new Set();
    for (let i = 0; i < list.length; i += 1) {
      const plain = typeof list[i] === "string" ? list[i] : String(list[i]?.plain || "");
      const hit = tester(plain);
      if (invert ? !hit : hit) matchedSet.add(i);
    }

    const visibleSet = new Set();
    for (const idx of matchedSet) {
      const from = Math.max(0, idx - contextLines);
      const to = Math.min(list.length - 1, idx + contextLines);
      for (let j = from; j <= to; j += 1) visibleSet.add(j);
    }

    const sorted = [...visibleSet].sort((a, b) => a - b);
    const items = [];
    let prev = -1;
    for (const idx of sorted) {
      if (prev >= 0 && idx > prev + 1) {
        items.push({ type: "gap", hiddenCount: idx - prev - 1 });
      }
      items.push({ type: "line", index: idx, matched: matchedSet.has(idx) });
      prev = idx;
    }

    return {
      totalLines: list.length,
      matchCount: matchedSet.size,
      error: "",
      items,
    };
  }

  // ---------------------------------------------------------------------------
  // 3. Shell 词法分词与 Universal Input 自然语言分类器
  // ---------------------------------------------------------------------------

  function isValidCommandForErrorUnderline(word) {
    const clean = String(word || "");
    if (!clean) return false;
    for (const ch of clean) {
      if (INVALID_CMD_UNDERLINE_CHARS.has(ch)) return false;
    }
    return true;
  }

  function looksLikePath(token) {
    if (!token || token.startsWith("-")) return false;
    const clean = token.replace(/^["']|["']$/g, "");
    if (!clean) return false;
    return clean.startsWith("./")
      || clean.startsWith("../")
      || clean.startsWith(".\\")
      || clean.startsWith("..\\")
      || clean.startsWith("~/")
      || clean.startsWith("~\\")
      || clean.startsWith("/")
      || /^[A-Za-z]:[\\/]/.test(clean)
      || (clean.includes("/") && !/^https?:\/\//i.test(clean))
      || (clean.includes("\\") && !clean.startsWith("\\"))
      || /^[A-Za-z0-9_.-]+\.[A-Za-z0-9]{1,8}$/.test(clean);
  }

  /** 将 Shell 输入分词为语法着色 token 列表，用于 CodeMirror 6 实时着色与校验。 */
  function tokenizeShell(input) {
    const src = String(input || "");
    const tokens = [];
    const len = src.length;
    let i = 0;
    let expectCommand = true;

    while (i < len) {
      const ch = src[i];
      if (ch === " " || ch === "\t" || ch === "\r") {
        i += 1;
        continue;
      }
      if (ch === "\n") {
        expectCommand = true;
        i += 1;
        continue;
      }
      // 注释
      if (ch === "#") {
        let end = src.indexOf("\n", i);
        if (end < 0) end = len;
        tokens.push({ type: "comment", from: i, to: end, text: src.slice(i, end), commandPos: false, checkPath: false });
        i = end;
        continue;
      }
      // 运算符与重定向
      if (ch === "|" || ch === "&" || ch === ";" || ch === ">" || ch === "<") {
        let end = i + 1;
        if ((ch === "|" || ch === "&" || ch === ">" || ch === "<") && src[end] === ch) end += 1;
        if (ch === ">" && src[end] === "&") {
          end += 1;
          while (end < len && /[\d-]/.test(src[end])) end += 1;
        }
        const op = src.slice(i, end);
        tokens.push({ type: "operator", from: i, to: end, text: op, commandPos: false, checkPath: false });
        if (op === "|" || op === "||" || op === "&&" || op === ";") expectCommand = true;
        i = end;
        continue;
      }
      // 2>&1 / 2>file
      if (/\d/.test(ch) && (src[i + 1] === ">" || src[i + 1] === "<")) {
        let end = i + 2;
        if (src[end] === ">" || src[end] === "&") {
          end += 1;
          while (end < len && /[\d-]/.test(src[end])) end += 1;
        }
        tokens.push({ type: "operator", from: i, to: end, text: src.slice(i, end), commandPos: false, checkPath: false });
        i = end;
        continue;
      }
      // 引号字符串
      if (ch === "'" || ch === "\"" || ch === "`") {
        const q = ch;
        let end = i + 1;
        while (end < len) {
          if (src[end] === "\\" && q !== "'" && end + 1 < len) { end += 2; continue; }
          if (src[end] === q) { end += 1; break; }
          end += 1;
        }
        const text = src.slice(i, end);
        tokens.push({ type: "string", from: i, to: end, text, commandPos: false, checkPath: looksLikePath(text) });
        expectCommand = false;
        i = end;
        continue;
      }
      // 变量 ($VAR / ${VAR} / $env:PATH)
      if (ch === "$" && src[i + 1] !== "(") {
        let end = i + 1;
        if (src[end] === "{") {
          while (end < len && src[end] !== "}") end += 1;
          if (end < len) end += 1;
        } else {
          while (end < len && /[A-Za-z0-9_:]/.test(src[end])) end += 1;
        }
        if (end > i + 1) {
          tokens.push({ type: "variable", from: i, to: end, text: src.slice(i, end), commandPos: false, checkPath: false });
          expectCommand = false;
          i = end;
          continue;
        }
      }
      // 普通词
      let end = i;
      let inQuote = "";
      while (end < len) {
        const c = src[end];
        if (inQuote) {
          if (c === "\\" && inQuote !== "'" && end + 1 < len) { end += 2; continue; }
          if (c === inQuote) inQuote = "";
          end += 1;
          continue;
        }
        if (/\s/.test(c) || c === "|" || c === "&" || c === ";" || c === ">" || c === "<") break;
        if (c === "'" || c === "\"") { inQuote = c; end += 1; continue; }
        if (c === "\\" && end + 1 < len) { end += 2; continue; }
        end += 1;
      }
      const text = src.slice(i, end);
      if (!text) { i += 1; continue; }

      if (expectCommand && /^[A-Za-z_]\w*=/.test(text)) {
        tokens.push({ type: "env", from: i, to: end, text, commandPos: false, checkPath: false });
      } else if (expectCommand) {
        tokens.push({
          type: "command",
          from: i,
          to: end,
          text,
          commandPos: true,
          checkPath: looksLikePath(text),
        });
        expectCommand = WRAPPER_COMMANDS.has(text.toLowerCase());
      } else if (text.startsWith("-") && text.length > 1) {
        tokens.push({ type: "flag", from: i, to: end, text, commandPos: false, checkPath: false });
      } else if (/^\d+(?:\.\d+)?$/.test(text)) {
        tokens.push({ type: "number", from: i, to: end, text, commandPos: false, checkPath: false });
      } else {
        const isPath = looksLikePath(text);
        tokens.push({ type: isPath ? "path" : "arg", from: i, to: end, text, commandPos: false, checkPath: isPath });
      }
      i = end;
    }
    return tokens;
  }

  /**
   * 借鉴 Warp crates/input_classifier/src/heuristic_classifier/mod.rs：
   * 根据输入内容自动判断属于 Shell 命令还是自然语言（AI）意图，避免误判常见命令与带引号的中文参数。
   */
  function classifyInput(rawText, { firstCommandValid = null } = {}) {
    const text = String(rawText || "").trim();
    if (!text) return { type: "shell", reason: "empty" };
    if (/^[#＃]\s+/.test(text)) return { type: "ai", reason: "hash_prefix" };
    if (text.includes("\n")) return { type: "shell", reason: "multiline" };

    const tokens = tokenizeShell(text);
    if (!tokens.length) return { type: "shell", reason: "empty" };
    const first = tokens[0];

    // 显式 Shell 语法（管道/重定向/变量/赋值/路径可执行/已知或校验通过的命令）直接判定为 Shell
    if (first.type === "env" || first.type === "variable") return { type: "shell", reason: "shell_syntax" };
    if (tokens.some((t) => t.type === "operator" || t.type === "flag")) return { type: "shell", reason: "shell_operator_or_flag" };
    if (first.text.startsWith("./") || first.text.startsWith("../") || first.text.startsWith("/") || first.text.startsWith("~/") || /^[A-Za-z]:\\/.test(first.text)) {
      return { type: "shell", reason: "explicit_path" };
    }
    const firstLower = first.text.toLowerCase();
    const firstIsKnown = firstCommandValid === true || COMMON_SHELL_COMMANDS.has(firstLower);
    if (firstIsKnown) return { type: "shell", reason: "known_command" };

    // 中文/日文/韩文自然语言（且首个词不是已存在命令）直接识别为 AI
    if (CJK_RE.test(first.text) || (firstCommandValid !== true && CJK_RE.test(text) && !tokens.some((t) => t.type === "string"))) {
      return { type: "ai", reason: "cjk_natural_language" };
    }

    // 英文自然语言启发式（与 Warp heuristic_classifier 保持一致：>=2 词、高自然语言占比、以问句/祈使词开头或问号结尾）
    const words = text.replace(/[?!.,]+$/, "").split(/\s+/).filter(Boolean);
    if (words.length < 2) return { type: "shell", reason: "single_token" };
    const lowerWords = words.map((w) => w.toLowerCase());
    if (text.endsWith("?") && NL_STARTERS.has(lowerWords[0])) {
      return { type: "ai", reason: "english_question" };
    }
    const nlHits = lowerWords.filter((w) => NL_ENGLISH_WORDS.has(w)).length;
    const ratio = nlHits / lowerWords.length;
    if (words.length >= 3 && (ratio >= 0.6 || (NL_STARTERS.has(lowerWords[0]) && ratio >= 0.5))) {
      return { type: "ai", reason: "english_nl_ratio" };
    }
    if (words.length === 2 && NL_STARTERS.has(lowerWords[0]) && NL_ENGLISH_WORDS.has(lowerWords[1])) {
      return { type: "ai", reason: "english_nl_pair" };
    }
    return { type: "shell", reason: "default_shell" };
  }

  // ---------------------------------------------------------------------------
  // 4. Block 流状态机（TerminalBlockStream）
  // ---------------------------------------------------------------------------

  let blockSeq = 0;
  function nextBlockId() {
    blockSeq += 1;
    return `blk_${Date.now().toString(36)}_${blockSeq}`;
  }

  class TerminalBlockStream {
    constructor({
      cwd = "",
      shell = "",
      cols = 120,
      screenRows = 32,
      hasIntegration = false,
      now = () => Date.now(),
      onUpdate = () => {},
      onAltScreen = () => {},
      onMeta = () => {},
    } = {}) {
      this.cwd = cwd;
      this.gitBranch = "";
      this.path = "";
      this.histfile = "";
      this.shell = shell;
      this.windowTitle = "";
      this.cols = cols;
      this.screenRows = screenRows;
      this.hasIntegration = !!hasIntegration;
      this.now = now;
      this.onUpdate = onUpdate;
      this.onAltScreen = onAltScreen;
      this.onMeta = onMeta;

      this.phase = "boot"; // boot | prompt | input | running
      this.inAltScreen = false;
      this.inTuiMode = false;
      this.livePassthrough = false;
      this.lastExitCode = null;
      this.blocks = [];
      this.activeBlock = null;
      this.pendingSubmittedCommand = null;
      this.pendingShellCmd = "";
      this.pendingShellExecCmd = "";
      this.suppressNextCommandBlock = false;
      this.typedInputBuf = "";
      this.pendingEsc = "";
      this.suppressUntilC = false;
      this.echoTrimmed = false;
    }

    setDimensions(cols, screenRows) {
      this.cols = Math.max(20, Math.min(500, Math.floor(cols) || this.cols));
      this.screenRows = Math.max(4, Math.min(200, Math.floor(screenRows) || this.screenRows));
      if (this.activeBlock && this.activeBlock.grid) {
        this.activeBlock.grid.setDimensions(this.cols, this.screenRows);
      }
    }

    /** 实时 xterm 画布接管渲染时（agy/claude/vim/classic）跳过隐藏块网格解析，保留 OSC 元数据追踪。 */
    setLivePassthrough(enabled) {
      this.livePassthrough = !!enabled;
    }

    get autoTitle() {
      const block = this.activeBlock || this.blocks.at(-1);
      return block?.promptTitle || block?.windowTitle || block?.commandTitle || (!this.hasIntegration && this.windowTitle) || "";
    }

    /** 通过 Warp 底部输入编辑器提交一条命令时调用，立即创建运行态 Block。 */
    beginSubmittedCommand(command) {
      const text = String(command || "").trim();
      if (!text) return null;
      if (this.activeBlock && this.activeBlock.status === "running") {
        this._finalizeActiveBlock(0, { inferred: true });
      }
      const block = this._createBlock({ command: text, status: "running" });
      this.activeBlock = block;
      this.pendingSubmittedCommand = text;
      this.pendingShellCmd = "";
      this.pendingShellExecCmd = "";
      this.echoTrimmed = false;
      this.suppressUntilC = false;
      this.phase = "running";
      this.onUpdate({ type: "block_started", block });
      return block;
    }

    /** 标记当前运行中 Block 为手动中断（Ctrl+C）。 */
    markInterrupted() {
      if (this.activeBlock && this.activeBlock.status === "running" && !this.hasIntegration) {
        this._finalizeActiveBlock(130, { interrupted: true });
      }
    }

    /** 无 OSC 133 集成的 shell（如 CMD / SSH）在输出静默一段时间后自动结束运行态。 */
    markIdleFallback() {
      if (this.hasIntegration) return false;
      if (this.activeBlock && this.activeBlock.status === "running") {
        this._finalizeActiveBlock(0, { inferred: true });
        return true;
      }
      return false;
    }

    /** 清空全部命令块（clear / cls / Ctrl+L）。 */
    clearBlocks({ suppressNextCommand = false } = {}) {
      const running = !suppressNextCommand && this.activeBlock && this.activeBlock.status === "running"
        ? this.activeBlock
        : null;
      this.blocks = running ? [running] : [];
      if (!running) {
        this.activeBlock = null;
        this.pendingSubmittedCommand = null;
      }
      if (suppressNextCommand) {
        this.suppressNextCommandBlock = true;
        this.suppressUntilC = true;
      }
      this.onUpdate({ type: "cleared" });
    }

    /** 删除单个已完成的命令块。 */
    removeBlock(blockId) {
      const idx = this.blocks.findIndex((b) => b.id === blockId);
      if (idx < 0) return false;
      if (this.blocks[idx] === this.activeBlock && this.activeBlock.status === "running") return false;
      this.blocks.splice(idx, 1);
      this.onUpdate({ type: "block_removed", blockId });
      return true;
    }

    _createBlock({ command = "", execCommand = "", status = "running", isBanner = false } = {}) {
      const ts = this.now();
      const grid = new TerminalBlockGrid({ cols: this.cols, screenRows: this.screenRows });
      const block = {
        id: nextBlockId(),
        command,
        execCommand,
        commandTitle: isBanner ? "" : shellCommandTitle(command),
        cwd: this.cwd,
        gitBranch: this.gitBranch,
        shell: this.shell,
        startedAt: ts,
        endedAt: status === "running" ? null : ts,
        durationMs: 0,
        exitCode: null,
        status,
        grid,
        rawOutput: "",
        collapsed: false,
        bookmarked: false,
        filterOpen: false,
        filter: { query: "", regex: false, caseSensitive: false, invert: false, contextLines: 0 },
        aiDiagnosis: null,
        isBanner,
      };
      // 懒计算 + 版本缓存 plainOutput：流式输出期间不再每块 O(rows*cols) 全量扫描网格，彻底消除 O(N²) 卡顿
      let plainCache = "";
      let plainVersion = grid.version;
      Object.defineProperty(block, "plainOutput", {
        enumerable: true,
        configurable: true,
        get() {
          if (plainVersion !== grid.version) {
            plainCache = grid.toPlainText();
            plainVersion = grid.version;
          }
          return plainCache;
        },
        set(value) {
          plainCache = value == null ? "" : String(value);
          plainVersion = grid.version;
        },
      });
      this.blocks.push(block);
      while (this.blocks.length > MAX_BLOCKS_PER_PANE) {
        const victim = this.blocks[0];
        if (victim === this.activeBlock) break;
        this.blocks.shift();
      }
      return block;
    }

    _finalizeActiveBlock(exitCode, { interrupted = false, inferred = false } = {}) {
      const block = this.activeBlock;
      if (!block) return;
      const endedAt = this.now();
      block.endedAt = endedAt;
      block.durationMs = Math.max(0, endedAt - (block.startedAt || endedAt));
      if (exitCode !== null && exitCode !== undefined && Number.isFinite(Number(exitCode))) {
        block.exitCode = Number(exitCode);
        this.lastExitCode = block.exitCode;
      }
      // 借鉴 Warp has_block_failed：POSIX Ctrl+C (130) / SIGPIPE (141) 与 Windows STATUS_CONTROL_C_EXIT (0xC000013A) 均记为 interrupted
      if (
        interrupted
        || block.exitCode === 130
        || block.exitCode === 141
        || block.exitCode === -1073741510
        || block.exitCode === 3221225786
      ) {
        block.status = "interrupted";
      } else if (block.exitCode !== null && block.exitCode !== 0) {
        block.status = "error";
      } else {
        block.status = "success";
      }
      block.inferred = inferred;
      if (!this.echoTrimmed && block.command) {
        block.grid.trimEchoedFirstLine(block.command);
      }
      block.rawOutput = trimEchoedCommand(block.rawOutput, block.command);
      block.plainOutput = block.grid.toPlainText();
      this.activeBlock = null;
      this.pendingSubmittedCommand = null;
      this.pendingShellCmd = "";
      this.pendingShellExecCmd = "";
      this.onUpdate({ type: "block_finished", block });
      this.onMeta(this.snapshotMeta());
    }

    _appendOutput(chunk) {
      if (!chunk) return;
      if (this.inAltScreen) return;
      if (this.phase === "prompt") return;
      if (this.phase === "input") {
        this.typedInputBuf += chunk;
        if (this.typedInputBuf.length > 4096) this.typedInputBuf = this.typedInputBuf.slice(-4096);
        return;
      }
      if (this.livePassthrough) return;
      if (this.suppressUntilC) return;

      if (!this.activeBlock) {
        const plain = stripAnsi(chunk).trim();
        if (!plain) return;
        if (this.blocks.length && this.blocks[this.blocks.length - 1].isBanner && this.phase === "boot") {
          this.activeBlock = this.blocks[this.blocks.length - 1];
        } else {
          this.activeBlock = this._createBlock({
            command: this.phase === "boot" ? `${this.shell || "终端"} 会话已就绪` : "(终端输出)",
            status: this.phase === "boot" ? "success" : "running",
            isBanner: this.phase === "boot",
          });
        }
      }

      const block = this.activeBlock;
      block.grid.write(chunk);

      let next = block.rawOutput + chunk;
      if (!this.echoTrimmed && block.command && next.includes("\n")) {
        next = trimEchoedCommand(next, block.command);
        block.grid.trimEchoedFirstLine(block.command);
        this.echoTrimmed = true;
      }
      if (next.length > MAX_RAW_OUTPUT_CHARS) {
        next = `${next.slice(-MAX_RAW_OUTPUT_CHARS)}`;
      }
      block.rawOutput = next;
      this.onUpdate({ type: "block_output", block });
    }

    _handleWindowTitle(body) {
      // 按 OSC 到达顺序关联命令，避免 xterm 异步写入时把上个进程的标题交给下个进程。
      if (this.hasIntegration && !this.activeBlock) return;
      const target = this.activeBlock || this;
      if (target.promptTitle) return;
      const title = shortTitle(body.replace(/^[\s\u2801-\u28ff◇✳✓✔✦⚡⏳🔄◐◓◑◒]+/u, ""));
      if (!title || title === target.windowTitle || classifyAgentTitle(title) !== "neutral") return;
      target.windowTitle = title;
      this.onUpdate({ type: "title_changed" });
    }

    _handleOsc(code, body) {
      if (code === 133) {
        this.hasIntegration = true;
        const parts = body.split(";");
        const mark = parts[0];
        if (mark === "A") {
          if (this.activeBlock && this.activeBlock.status === "running") {
            this._finalizeActiveBlock(this.lastExitCode ?? 0, { inferred: true });
          } else if (this.activeBlock && this.activeBlock.isBanner) {
            this.activeBlock.endedAt = this.now();
            this.activeBlock = null;
          }
          this.phase = "prompt";
          this.typedInputBuf = "";
          this.pendingShellCmd = "";
          this.pendingShellExecCmd = "";
          this.suppressUntilC = true;
        } else if (mark === "B") {
          this.phase = "input";
          this.typedInputBuf = "";
          this.pendingShellCmd = "";
          this.pendingShellExecCmd = "";
          this.suppressUntilC = true;
        } else if (mark === "C") {
          this.phase = "running";
          this.suppressUntilC = false;
          if (this.suppressNextCommandBlock) {
            this.suppressNextCommandBlock = false;
            this.suppressUntilC = true;
            this.typedInputBuf = "";
            this.pendingShellCmd = "";
            this.pendingShellExecCmd = "";
            return;
          }
          if (!this.activeBlock) {
            const guessed = this.pendingShellCmd
              || resolveTypedInput(this.typedInputBuf)
              || stripAnsi(this.typedInputBuf).trim().split(/\r?\n/).pop()
              || "(命令)";
            if (/^(?:clear|cls|clear-host)\s*$/i.test(guessed)) {
              this.clearBlocks();
              this.suppressUntilC = true;
              this.typedInputBuf = "";
              this.pendingShellCmd = "";
              this.pendingShellExecCmd = "";
              return;
            }
            this.activeBlock = this._createBlock({
              command: guessed,
              execCommand: this.pendingShellExecCmd,
              status: "running",
            });
            this.echoTrimmed = false;
            this.onUpdate({ type: "block_started", block: this.activeBlock });
          } else {
            if (this.pendingShellExecCmd && !this.activeBlock.execCommand) {
              this.activeBlock.execCommand = this.pendingShellExecCmd;
              this.onUpdate({ type: "block_exec_cmd", block: this.activeBlock });
            }
            if (this.pendingSubmittedCommand && (this.activeBlock.rawOutput || this.activeBlock.grid.hasContent)) {
              // 在收到 133;C（命令真正开始执行）前到达的所有输出均为 shell/PSReadLine 行编辑回显，统一清空后再承接真实输出
              this.activeBlock.rawOutput = "";
              this.activeBlock.plainOutput = "";
              this.activeBlock.grid.reset();
              this.echoTrimmed = false;
            }
          }
          this.typedInputBuf = "";
          this.pendingShellCmd = "";
          this.pendingShellExecCmd = "";
        } else if (mark === "D") {
          const rawCode = parts[1];
          const codeNum = rawCode !== undefined && rawCode !== "" && Number.isFinite(Number(rawCode))
            ? Number(rawCode)
            : 0;
          if (this.inTuiMode) this._setTuiMode(false);
          if (this.activeBlock) {
            this._finalizeActiveBlock(codeNum);
          } else {
            this.lastExitCode = codeNum;
            this.onMeta(this.snapshotMeta());
          }
          this.phase = "prompt";
          this.suppressUntilC = true;
        }
        return;
      }

      if (code === 6973) {
        const sep = body.indexOf(";");
        const key = sep < 0 ? body : body.slice(0, sep);
        const value = sep < 0 ? "" : body.slice(sep + 1);
        let changed = false;
        if (key === "Cwd" && value && value !== this.cwd) {
          this.cwd = value;
          this.gitBranch = "";
          changed = true;
        } else if (key === "GitBranch" && value !== this.gitBranch) {
          this.gitBranch = value;
          changed = true;
        } else if (key === "Path" && value !== this.path) {
          this.path = value;
          changed = true;
        } else if (key === "Histfile" && value !== this.histfile) {
          this.histfile = value;
          changed = true;
        } else if (key === "Cmd" && value) {
          this.pendingShellCmd = value.trim();
        } else if (key === "ExecCmd" && value) {
          this.pendingShellExecCmd = value.trim();
        }
        if (changed) this.onMeta(this.snapshotMeta());
      }
    }

    _setAltScreen(enabled) {
      if (this.inAltScreen === enabled) return;
      this.inAltScreen = enabled;
      this.onAltScreen(enabled);
    }

    _setTuiMode(enabled) {
      if (this.inTuiMode === enabled) return;
      this.inTuiMode = enabled;
      this.onAltScreen(this.inAltScreen || this.inTuiMode);
    }

    /** 外部同步当前窗格工作目录（如自然语言/AI 切换项目后），清空旧分支并通知元数据刷新。 */
    setCwd(nextCwd) {
      const value = typeof nextCwd === "string" ? nextCwd.trim() : "";
      if (!value || value === this.cwd) return false;
      this.cwd = value;
      this.gitBranch = "";
      this.onMeta(this.snapshotMeta());
      return true;
    }

    snapshotMeta() {
      return {
        cwd: this.cwd,
        gitBranch: this.gitBranch,
        path: this.path,
        histfile: this.histfile,
        shell: this.shell,
        hasIntegration: this.hasIntegration,
        inAltScreen: this.inAltScreen,
        inTuiMode: this.inTuiMode,
        lastExitCode: this.lastExitCode,
        phase: this.phase,
        isRunning: !!(this.activeBlock && this.activeBlock.status === "running"),
        appCursorMode: !!(this.activeBlock && this.activeBlock.grid && this.activeBlock.grid.appCursorMode),
      };
    }

    /** 喂入一段原始 PTY 输出（自动处理跨分片的 OSC/CSI 边界）。 */
    feed(rawChunk) {
      if (typeof rawChunk !== "string" || !rawChunk) return;
      if (!this.pendingEsc && !rawChunk.includes("\x1b")) {
        if (!this.livePassthrough || this.phase === "input") this._appendOutput(rawChunk);
        return;
      }
      const data = this.pendingEsc + rawChunk;
      this.pendingEsc = "";

      let outBuf = "";
      let i = 0;
      const len = data.length;

      const flushOut = () => {
        if (outBuf) {
          this._appendOutput(outBuf);
          outBuf = "";
        }
      };

      while (i < len) {
        const ch = data.charCodeAt(i);
        if (ch !== 0x1b) {
          const nextEsc = data.indexOf("\x1b", i + 1);
          const spanEnd = nextEsc < 0 ? len : nextEsc;
          if (!this.livePassthrough || this.phase === "input") {
            outBuf += data.slice(i, spanEnd);
          }
          i = spanEnd;
          continue;
        }

        if (i + 1 >= len) {
          this.pendingEsc = data.slice(i);
          break;
        }

        const next = data[i + 1];

        // OSC: ESC ] <code> ; <body...> (BEL | ESC \)
        if (next === "]") {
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
            if (len - i <= MAX_PENDING_BYTES) {
              this.pendingEsc = data.slice(i);
              break;
            }
            i += 1;
            continue;
          }
          const oscContent = data.slice(i + 2, end);
          const semi = oscContent.indexOf(";");
          const code = Number(semi < 0 ? oscContent : oscContent.slice(0, semi));
          const body = semi < 0 ? "" : oscContent.slice(semi + 1);
          if (code === 133 || code === 6973) {
            flushOut();
            this._handleOsc(code, body);
          } else if (code === 0 || code === 2) {
            this._handleWindowTitle(body);
          } else if (code === 8) {
            // OSC 8 超链接透传给 BlockGrid
            if (!this.livePassthrough || this.phase === "input") {
              outBuf += data.slice(i, end + termLen);
            }
          }
          i = end + termLen;
          continue;
        }

        // CSI: ESC [ ... finalByte (0x40..0x7E)
        if (next === "[") {
          let end = -1;
          for (let j = i + 2; j < len; j += 1) {
            const c = data.charCodeAt(j);
            if (c >= 0x40 && c <= 0x7e) {
              end = j;
              break;
            }
            if (j - i > 64) break;
          }
          if (end < 0) {
            if (len - i <= 64) {
              this.pendingEsc = data.slice(i);
              break;
            }
            outBuf += data[i];
            i += 1;
            continue;
          }
          const seq = data.slice(i, end + 1);
          const params = data.slice(i + 2, end);
          const finalChar = data[end];

          // Alternate Screen Buffer 或鼠标追踪进入 / 退出（vim / less / htop / agy / claude / fzf 等实时 TUI）
          if (params.startsWith("?") && (finalChar === "h" || finalChar === "l")) {
            const modes = params.slice(1).split(";");
            if (modes.some((m) => m === "1049" || m === "1047" || m === "47")) {
              flushOut();
              this._setAltScreen(finalChar === "h");
              i = end + 1;
              continue;
            }
            if (this.phase === "running" && modes.some((m) => m === "1000" || m === "1002" || m === "1003" || m === "1006")) {
              flushOut();
              this._setTuiMode(finalChar === "h");
              i = end + 1;
              continue;
            }
          }

          // 清屏命令 (clear / cls / Clear-Host)
          if (finalChar === "J" && (params === "2" || params === "3" || params === "" || params === "0")) {
            if (this.phase === "running" && this.activeBlock && /^(?:clear|cls|clear-host)\b/i.test(this.activeBlock.command)) {
              flushOut();
              this.clearBlocks({ suppressNextCommand: false });
              i = end + 1;
              continue;
            }
          }

          // 将全部 VT100 CSI 序列原样交给 BlockGrid 解释执行（完整保留光标定位、擦除、颜色、进度条）
          if (!this.livePassthrough || this.phase === "input") {
            outBuf += seq;
          }
          i = end + 1;
          continue;
        }

        // ESC 7 / 8 等保留给 BlockGrid
        if ((next === "7" || next === "8") && (!this.livePassthrough || this.phase === "input")) {
          outBuf += data.slice(i, i + 2);
        }
        i += 2;
      }

      flushOut();
    }
  }

  // ---------------------------------------------------------------------------
  // 5. 分屏二叉树布局引擎（Warp Split Panes）
  // ---------------------------------------------------------------------------

  const activity = globalThis.TerminalAgentActivity || module.require("./terminal-agent-activity");
  const { createLeaf, splitLeaf, removeLeaf, setSplitRatio, collectPanes, parseTemplateParams, fillTemplate, commandHead, shortTitle, shellCommandTitle, isAgentCommand, isInteractiveCommand, createLiveStartGate, extractNaturalLanguageDirSwitch, extractAgentDirSwitchConfirmation, hasInitialAgentPrompt, classifyAgentViewport, classifyAgentTitle, createAgentActivityTracker } = activity.create({ tokenizeShell, WRAPPER_COMMANDS, stripAnsi });

  return {
    TerminalBlockGrid,
    TerminalBlockStream,
    ansiToHtml,
    stripAnsi,
    resolveTypedInput,
    resolveCarriageReturns,
    trimEchoedCommand,
    escapeHtmlText,
    detectOutputLinks,
    isImageFilePath,
    extractOutputPaths,
    extractImagePaths,
    filterBlockLines,
    tokenizeShell,
    classifyInput,
    isValidCommandForErrorUnderline,
    isInteractiveCommand,
    commandHead,
    isAgentCommand,
    hasInitialAgentPrompt,
    classifyAgentViewport,
    createAgentActivityTracker,
    extractNaturalLanguageDirSwitch,
    extractAgentDirSwitchConfirmation,
    createLiveStartGate,
    layout: {
      createLeaf,
      splitLeaf,
      removeLeaf,
      setSplitRatio,
      collectPanes,
    },
    parseTemplateParams,
    fillTemplate,
  };
});
