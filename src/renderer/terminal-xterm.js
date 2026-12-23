"use strict";

// xterm.js 6.0 通用运行时保护与 ConPTY 缩放过渡缓冲（UMD，供终端工作区、快捷终端面板、SSH 工作区与 Node 单测共用）：
// 1. 修复 @xterm/xterm@6.0.0 在 CSI 3 J / RIS / terminal.clear() / resize 后未复位 bufferService.isUserScrolling
//    以及 Viewport._latestYDisp 缓存过期，导致后续 /new、清屏或新输出时视口永久锁死在旧内容处的缺陷；
// 2. 统一处理 Windows ConPTY resize 过渡期原子缓冲与 DEC 2026 同步包裹，避免中间错位重绘撕裂画面。

((root, factory) => {
  const api = factory();
  if (typeof module === "object" && module && module.exports) module.exports = api;
  if (root) root.TerminalXterm = api;
})(typeof window !== "undefined" ? window : globalThis, () => {
  const SYNC_BEGIN = "\x1b[?2026h";
  const SYNC_END = "\x1b[?2026l";
  const SYNC_TOGGLE_RE = /\x1b\[\?2026[hl]/g;

  const OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
  const DCS_STR_RE = /\x1b[PX^_][\s\S]*?(?:\x1b\\|\x07)/g;
  const CSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]/g;
  const ESC_SHORT_RE = /\x1b[()*+#].|\x1b[@-Z\\-_=>78]/g;
  const CTRL_CHAR_RE = /[\x00-\x1f\x7f]/g;

  // xterm 自动回复（DA1/DA2/XTVERSION/DSR/DECRPM/OSC 10-12/Kitty 键盘）与焦点/鼠标报告，不视为用户键入。
  const TERM_AUTO_REPLY_RE = /^(?:\x1b\[[IO]|\x1b\[<[\d;]+[Mm]|\x1b\[M[\s\S]{3}|\x1b\[\d+;\d+;\d+M|\x1b\[\d+;\d+R|\x1b\[[?>=]?[\d;]*c|\x1bP>\|[\s\S]*?\x1b\\|\x1b\[\?\d+;\d+\$y|\x1b\]1[012];[\s\S]*?(?:\x07|\x1b\\)|\x1b\[\?\d+u)+$/;
  const KITTY_ENTER_RE = /\x1b\[13(?:;\d+)?u/;
  const UI_REPORT_RE = /^(?:\x1b\[[IO]|\x1b\[<\d+;\d+;\d+[Mm]|\x1b\[M[\s\S]{3}|\x1b\[\d+;\d+;\d+M)+$/;

  const CLEAR_PATTERNS = [
    "\x1b[2J",
    "\x1b[3J",
    "\x1bc",
    "\x1b[H\x1b[0J",
    "\x1b[H\x1b[J",
    "\x1b[1;1H\x1b[0J",
    "\x1b[1;1H\x1b[J",
  ];

  const DEFAULT_CONPTY_HOLD_MS = 220;
  const DEFAULT_CONPTY_CLEAR_SETTLE_MS = 24;
  const DEFAULT_CONPTY_SYNC_SETTLE_MS = 56;
  const DEFAULT_CONPTY_HOLD_MAX_BYTES = 128 * 1024;
  const DEFAULT_SUBMIT_CLEAR_WINDOW_MS = 3000;
  const DEFAULT_MAX_LINK_ROWS = 40;

  // 终端输出链接识别（支持 URL、file:// URI、Windows/POSIX/~/相对路径、行号锚点，以及中文文件名常见的成对引号与括号）。
  // 每个字符在 [PATH_PLAIN] 与各成对定界分支之间严格互斥，避免正则回溯爆炸。
  const URL_RE = /\bhttps?:\/\/[^\s"'<>`)\]]+|\b(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]):\d{2,5}(?!\d)(?:\/[^\s"'<>`)\]]*)?/gi;
  const PAIR_INNER_STOP = "\\s\"'<>|`*?:\\\\/\\u2500-\\u257f，。！？；：";
  const PATH_PAIR = [
    `“[^”${PAIR_INNER_STOP}]+”`,
    `‘[^’${PAIR_INNER_STOP}]+’`,
    `（[^）${PAIR_INNER_STOP}]+）`,
    `【[^】${PAIR_INNER_STOP}]+】`,
    `《[^》${PAIR_INNER_STOP}]+》`,
    `「[^」${PAIR_INNER_STOP}]+」`,
    `『[^』${PAIR_INNER_STOP}]+』`,
    `\\([^)${PAIR_INNER_STOP}]+\\)`,
  ].join("|");
  const PATH_PLAIN = "[^\\s\"'<>|`*?:\\\\/\\u2500-\\u257f，。！？；：、（）【】《》「」『』“”‘’()\\[\\]{}]";
  const PATH_SEG = `(?:${PATH_PLAIN}|${PATH_PAIR})+`;
  const FILE_URI_PLAIN = "[^\\s\"'<>`\\\\/\\u2500-\\u257f，。！？；：、（）【】《》「」『』“”‘’()\\[\\]{}]";
  const FILE_URI_SEG = `(?:${FILE_URI_PLAIN}|${PATH_PAIR})+`;
  const FILE_URI_RE = new RegExp(`\\bfile:\\/\\/(?:localhost)?\\/(?:${FILE_URI_SEG}(?:\\/${FILE_URI_SEG})*)`, "gi");
  const FILE_LINK_RE = new RegExp(
    `(?:(?:[A-Za-z]:[\\\\/]|\\.\\.?[\\\\/]|\\/|~\\/)(?:${PATH_SEG}[\\\\/])*|(?:${PATH_SEG}[\\\\/])+)${PATH_SEG}\\.[A-Za-z0-9]{1,10}(?:(?::(\\d{1,6})(?::(\\d{1,6}))?)|(?:#L(\\d{1,6})(?:-L\\d{1,6})?))?`,
    "g",
  );
  const WRAPPED_BOUNDARY_RE = /(?:^|[\s([{"'`=：，。！？；、（【《「『“‘])((?:file:\/\/\/|file:\/\/localhost\/|[A-Za-z]:[\\/]|\/|~\/|\.\.?[\\/])[^\s"'<>`)\]\u2500-\u257f，。！？；：、]*)$/i;
  const WRAPPED_GLUED_DRIVE_RE = /([A-Z]:[\\/][^\\/\s"'<>`)\]\u2500-\u257f，。！？；：、][^\s"'<>`)\]\u2500-\u257f，。！？；：、]*)$/;
  const TRAILING_PROSE_PUNCT_RE = /[.,;:!?)\]}'"，。！？；：、]+$/;
  const TRAILING_CN_NOTE_AFTER_EXT_RE = /(\.[A-Za-z0-9]{1,10})(?:(?:（[^）]*）|【[^】]*】|《[^》]*》|「[^」]*」|『[^』]*』))+$/;

  function detectIsMac(override) {
    if (typeof override === "boolean") return override;
    if (typeof PiPlatform !== "undefined" && typeof PiPlatform.isMac === "boolean") return PiPlatform.isMac;
    if (typeof navigator !== "undefined" && typeof navigator.userAgent === "string") {
      return /Macintosh|Mac OS X/i.test(navigator.userAgent);
    }
    return !!(globalThis.process && globalThis.process.platform === "darwin");
  }

  /** 判断是否为直接打开文件的平台修饰键点击：macOS Command+点击，Windows/Linux Ctrl+点击。 */
  function isDirectOpenClick(event, { isMac } = {}) {
    if (!event) return false;
    return detectIsMac(isMac) ? !!(event.metaKey && !event.ctrlKey) : !!(event.ctrlKey && !event.metaKey);
  }

  /** 过滤右键/中键及普通左键拖选文本，确保点击与 Ctrl/⌘+点击行为准确。 */
  function shouldActivateLinkClick(event, terminal, options = {}) {
    if (event && typeof event.button === "number" && event.button !== 0) return false;
    if (terminal && typeof terminal.hasSelection === "function" && terminal.hasSelection() && !isDirectOpenClick(event, options)) {
      return false;
    }
    return true;
  }

  function splitTrailingLocation(rawValue) {
    const src = String(rawValue || "");
    const hashMatch = src.match(/^(.*?)#L(\d{1,6})(?:-L\d{1,6})?$/i);
    if (hashMatch && hashMatch[1]) {
      return { value: hashMatch[1], line: Number(hashMatch[2]) };
    }
    const colonMatch = src.match(/^(.*?):(\d{1,6})(?::(\d{1,6}))?$/);
    if (colonMatch && colonMatch[1] && !/^[A-Za-z]$/.test(colonMatch[1])) {
      return { value: colonMatch[1], line: Number(colonMatch[2]) };
    }
    return { value: src, line: null };
  }

  /** 校验并归类 OSC 8 / 终端超链接：仅放行 http(s)、本机端口与本地文件/file://，拒绝危险自定义协议。 */
  function classifyTerminalUri(rawUri) {
    const uri = String(rawUri || "").trim();
    if (!uri) return null;
    if (/^https?:\/\//i.test(uri)) return { kind: "url", value: uri, line: null };
    if (/^(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]):\d{2,5}(?:\/|$)/i.test(uri)) {
      return { kind: "url", value: `http://${uri}`, line: null };
    }
    if (/^file:\/\//i.test(uri) || /^[A-Za-z]:[\\/]/.test(uri) || uri.startsWith("/") || uri.startsWith("~/")) {
      const { value, line } = splitTrailingLocation(uri);
      return { kind: "file", value, line };
    }
    return null;
  }

  /** 识别纯文本中的 URL、file:// URI 与本地文件路径（含中文引号/括号文件名与 :line:col / #Lline）。 */
  function detectOutputLinks(text) {
    const src = String(text || "");
    if (!src) return [];
    const spans = [];

    URL_RE.lastIndex = 0;
    let m;
    while ((m = URL_RE.exec(src)) !== null) {
      const clean = m[0].replace(TRAILING_PROSE_PUNCT_RE, "");
      if (!clean) continue;
      spans.push({ kind: "url", start: m.index, end: m.index + clean.length, value: clean });
    }

    FILE_URI_RE.lastIndex = 0;
    while ((m = FILE_URI_RE.exec(src)) !== null) {
      let clean = m[0].replace(TRAILING_PROSE_PUNCT_RE, "");
      clean = clean.replace(TRAILING_CN_NOTE_AFTER_EXT_RE, "$1");
      if (!clean) continue;
      const start = m.index;
      const end = start + clean.length;
      if (spans.some((s) => start < s.end && end > s.start)) continue;
      const { value, line } = splitTrailingLocation(clean);
      spans.push({ kind: "file", start, end, value, line, raw: clean });
    }

    FILE_LINK_RE.lastIndex = 0;
    while ((m = FILE_LINK_RE.exec(src)) !== null) {
      const start = m.index;
      const end = start + m[0].length;
      if (spans.some((s) => start < s.end && end > s.start)) continue;
      const isWinDrive = /^[A-Za-z]:[\\/]/.test(m[0]);
      if (isWinDrive && /^[A-Za-z]:\/\//.test(m[0])) continue;
      if (start > 0) {
        const prev = src[start - 1];
        if (isWinDrive) {
          if (src.slice(Math.max(0, start - 3), start) === "://") continue;
          // 允许大写盘符紧跟在中文/冒号/上一文件名后（如 ...docxD:/...），仍拦截小写协议/标识符粘贴
          if (/[A-Za-z0-9_@]/.test(prev) && !/^[A-Z]:[\\/]/.test(m[0])) continue;
        } else if (/[A-Za-z0-9_@:]/.test(prev)) {
          continue;
        }
      }
      const lineStr = m[1] || m[3] || "";
      const lineNum = lineStr ? Number(lineStr) : null;
      const filePart = m[1]
        ? m[0].slice(0, m[0].lastIndexOf(`:${m[1]}`))
        : (m[3] ? m[0].slice(0, m[0].search(/#L\d/i)) : m[0]);
      if (/^\d+\.\d+$/.test(filePart)) continue;
      const extMatch = filePart.match(/\.([A-Za-z0-9]{1,10})$/);
      if (extMatch && /^\d+$/.test(extMatch[1]) && !isWinDrive && !/^(?:\.\.?[\\/]|\/|~\/)/.test(filePart)) continue;
      spans.push({ kind: "file", start, end, value: filePart, line: lineNum, raw: m[0] });
    }

    spans.sort((a, b) => a.start - b.start);
    return spans;
  }

  /** 检测单行末尾被终端硬折行截断的路径前缀（支持中文引号/括号及紧贴的大写 Windows 盘符）。 */
  function matchWrappedPathStart(line) {
    const src = String(line || "");
    if (!src) return null;
    const glued = WRAPPED_GLUED_DRIVE_RE.exec(src);
    const bounded = WRAPPED_BOUNDARY_RE.exec(src);
    const candidates = [];
    if (bounded && bounded[1]) {
      candidates.push({ text: bounded[1], offset: bounded.index + bounded[0].length - bounded[1].length });
    }
    if (glued && glued[1]) {
      const offset = glued.index + glued[0].length - glued[1].length;
      if (offset === 0 || src.slice(Math.max(0, offset - 3), offset) !== "://") {
        candidates.push({ text: glued[1], offset });
      }
    }
    if (!candidates.length) return null;
    candidates.sort((a, b) => a.offset - b.offset);
    return candidates[0];
  }

  function readXtermRowCells(line, rowNum1Based) {
    let text = "";
    const positions = [];
    for (let x = 0; x < line.length; x += 1) {
      const cell = line.getCell(x);
      if (!cell || cell.getWidth() === 0) continue;
      const chars = cell.getChars() || " ";
      for (let i = 0; i < chars.length; i += 1) positions.push({ x: x + 1, y: rowNum1Based });
      text += chars;
    }
    return { text, positions };
  }

  function trimRowWithPositions(text, positions) {
    let start = 0;
    let end = text.length;
    while (start < end && /[\s\u2500-\u257f|]/.test(text[start])) start += 1;
    while (end > start && /[\s\u2500-\u257f|]/.test(text[end - 1])) end -= 1;
    return {
      text: text.slice(start, end),
      positions: positions.slice(start, end),
    };
  }

  function formatHoverLabel(rawPath) {
    const value = String(rawPath || "").trim();
    if (!value) return "";
    if (/^file:\/\//i.test(value)) {
      try {
        const stripped = value.replace(/^file:\/\/(?:localhost)?\//i, () => (/^file:\/\/(?:localhost)?\/[A-Za-z]:/i.test(value) ? "" : "/"));
        return decodeURIComponent(stripped).replace(/^\/+([A-Za-z]:[\\/])/, "$1");
      } catch {
        return value;
      }
    }
    return value.replace(/^\/+([A-Za-z]:[\\/])/, "$1");
  }

  function normalizeComparablePath(rawPath) {
    return formatHoverLabel(rawPath).replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  }

  function comparePos(a, b) {
    if (a.y !== b.y) return a.y - b.y;
    return a.x - b.x;
  }

  function rangesOverlap(a, b) {
    if (!a || !b || !a.start || !a.end || !b.start || !b.end) return false;
    return comparePos(a.start, b.end) <= 0 && comparePos(b.start, a.end) <= 0;
  }

  function readRangeText(terminal, range) {
    const buffer = terminal && terminal.buffer && terminal.buffer.active;
    if (!buffer || !range || !range.start || !range.end) return "";
    const startY = Math.max(1, Number(range.start.y) || 1);
    const endY = Math.max(startY, Number(range.end.y) || startY);
    let out = "";
    for (let y = startY; y <= endY && y - startY < 4; y += 1) {
      const line = buffer.getLine(y - 1);
      if (!line) continue;
      const row = readXtermRowCells(line, y);
      for (let i = 0; i < row.positions.length; i += 1) {
        const pos = row.positions[i];
        if (comparePos(pos, range.start) >= 0 && comparePos(pos, range.end) <= 0) {
          out += row.text[i];
        }
      }
    }
    return out.trim();
  }

  /** 为 xterm 链接提供轻量悬停提示（复用 .pi-tooltip 样式并标记 xterm-hover，避免阻塞终端鼠标事件）。 */
  function createLinkHoverController(terminal, { isMac } = {}) {
    let tipEl = null;
    let disposed = false;
    const modLabel = detectIsMac(isMac) ? "⌘+点击" : "Ctrl+点击";

    function ensureEl() {
      if (disposed || !terminal || !terminal.element || typeof document === "undefined") return null;
      if (!tipEl || !tipEl.isConnected) {
        tipEl = document.createElement("div");
        tipEl.className = "pi-tooltip xterm-hover";
        tipEl.setAttribute("role", "tooltip");
        tipEl.style.display = "none";
        tipEl.style.pointerEvents = "none";
        terminal.element.appendChild(tipEl);
      }
      return tipEl;
    }

    function show(event, kind, target) {
      const el = ensureEl();
      if (!el || !event) return;
      const display = formatHoverLabel(target);
      const hint = kind === "url" ? "点击在浏览器中打开" : `${modLabel}直接打开 · 点击侧栏预览`;
      el.textContent = display ? `${display}\n${hint}` : hint;
      el.style.display = "block";
      const rect = el.getBoundingClientRect();
      const pad = 8;
      const vw = typeof window !== "undefined" ? window.innerWidth : 1200;
      const vh = typeof window !== "undefined" ? window.innerHeight : 800;
      let left = event.clientX + 12;
      let top = event.clientY - rect.height - 10;
      if (left + rect.width > vw - pad) left = Math.max(pad, vw - rect.width - pad);
      if (top < pad) top = Math.min(vh - rect.height - pad, event.clientY + 16);
      el.style.left = `${Math.max(pad, Math.round(left))}px`;
      el.style.top = `${Math.max(pad, Math.round(top))}px`;
    }

    function hide() {
      if (tipEl) tipEl.style.display = "none";
    }

    function dispose() {
      disposed = true;
      if (tipEl && tipEl.parentNode) tipEl.parentNode.removeChild(tipEl);
      tipEl = null;
    }

    return { show, hide, dispose };
  }

  /** 构建 xterm.js OSC 8 linkHandler（放行 file:// 与本地路径，支持截断/异常 OSC 8 时回退同屏完整路径）。 */
  function createOscLinkHandler({ getTerminal = () => null, getCwd = () => "", onOpenUrl = () => {}, onOpenFile = () => {}, hover = null, isMac, maxRows = DEFAULT_MAX_LINK_ROWS } = {}) {
    return {
      allowNonHttpProtocols: true,
      activate(event, uri, range) {
        const terminal = getTerminal();
        if (!shouldActivateLinkClick(event, terminal, { isMac })) return;
        const target = classifyTerminalUri(uri);
        if (target && target.kind === "url") {
          hover?.hide?.();
          onOpenUrl(target.value, event);
          return;
        }
        const fallbackMatches = terminal && range
          ? findOscFallbackFileLinks(terminal, range, target ? target.value : uri, { maxRows })
          : [];
        if (target && target.kind === "file") {
          hover?.hide?.();
          const external = isDirectOpenClick(event, { isMac });
          const fallbacks = fallbackMatches.map((item) => ({
            path: item.value,
            line: item.line != null ? item.line : target.line,
          }));
          onOpenFile(target.value, target.line, getCwd(), { external, event, range, fallbacks });
          return;
        }
        if (fallbackMatches.length) {
          hover?.hide?.();
          const external = isDirectOpenClick(event, { isMac });
          const [primary, ...rest] = fallbackMatches;
          onOpenFile(primary.value, primary.line, getCwd(), {
            external,
            event,
            range,
            fallbacks: rest.map((item) => ({ path: item.value, line: item.line })),
          });
        }
      },
      hover(event, uri, range) {
        const terminal = getTerminal();
        const target = classifyTerminalUri(uri);
        if (target && target.kind === "url") {
          hover?.show?.(event, target.kind, target.value);
          return;
        }
        const fallbackMatches = terminal && range
          ? findOscFallbackFileLinks(terminal, range, target ? target.value : uri, { maxRows })
          : [];
        if (target && target.kind === "file") {
          const preferred = fallbackMatches[0] && fallbackMatches[0].extendsOsc
            ? fallbackMatches[0].value
            : target.value;
          hover?.show?.(event, "file", preferred);
          return;
        }
        if (fallbackMatches[0] && fallbackMatches[0].overlaps) {
          hover?.show?.(event, "file", fallbackMatches[0].value);
        }
      },
      leave() {
        hover?.hide?.();
      },
    };
  }

  /** 纯扫描 xterm 缓冲区当前行附近的 URL 与文件路径（含软换行与 TUI 边框硬折行拼接）。 */
  function scanBufferLinks(terminal, lineNumber, { maxRows = DEFAULT_MAX_LINK_ROWS } = {}) {
    const buffer = terminal && terminal.buffer && terminal.buffer.active;
    if (!buffer) return [];
    let first = lineNumber - 1;
    while (first > 0 && lineNumber - first < maxRows && buffer.getLine(first)?.isWrapped) first -= 1;

    let text = "";
    const positions = [];
    let lastRow = first;
    for (let y = first; y < buffer.length && y - first < maxRows; y += 1) {
      const line = buffer.getLine(y);
      if (!line || (y > first && !line.isWrapped)) break;
      const row = readXtermRowCells(line, y + 1);
      text += row.text;
      for (let i = 0; i < row.positions.length; i += 1) positions.push(row.positions[i]);
      lastRow = y;
    }

    const items = [];
    const seenKeys = new Set();
    const pushItem = (startPos, endPos, rawText, span) => {
      if (!startPos || !endPos || endPos.y < lineNumber || startPos.y > lineNumber) return;
      const key = `${startPos.y}:${startPos.x}-${endPos.y}:${endPos.x}`;
      if (seenKeys.has(key)) return;
      seenKeys.add(key);
      items.push({
        range: { start: startPos, end: endPos },
        text: rawText,
        span,
      });
    };

    const spans = detectOutputLinks(text);
    for (const span of spans) {
      const startPos = positions[span.start];
      const endPos = positions[span.end - 1];
      pushItem(startPos, endPos, text.slice(span.start, span.end), span);
    }

    // TUI 硬折行补救：处理 agy / Codex / Ink 边框内把长路径拆成 2~4 行的情况
    const winStart = Math.max(0, first - 3);
    const winEnd = Math.min(buffer.length - 1, lastRow + 3);
    const trimmedRows = [];
    for (let y = winStart; y <= winEnd; y += 1) {
      const line = buffer.getLine(y);
      if (!line) {
        trimmedRows.push({ text: "", positions: [] });
        continue;
      }
      const row = readXtermRowCells(line, y + 1);
      trimmedRows.push(trimRowWithPositions(row.text, row.positions));
    }
    for (let i = 0; i < trimmedRows.length; i += 1) {
      const head = trimmedRows[i];
      if (!head.text) continue;
      const startHit = matchWrappedPathStart(head.text);
      if (!startHit || !startHit.text) continue;
      let joined = startHit.text;
      const joinedPos = head.positions.slice(startHit.offset);
      for (let k = 1; k <= 3 && i + k < trimmedRows.length; k += 1) {
        const nextRow = trimmedRows[i + k];
        if (!nextRow.text) break;
        const contMatch = /^([^\s"'<>`)\]\u2500-\u257f]+)/.exec(nextRow.text);
        if (!contMatch || !contMatch[1]) break;
        joined += contMatch[1];
        for (let c = 0; c < contMatch[1].length; c += 1) joinedPos.push(nextRow.positions[c]);
        const stitchedSpans = detectOutputLinks(joined);
        for (const span of stitchedSpans) {
          if (span.kind !== "file") continue;
          const startPos = joinedPos[span.start];
          const endPos = joinedPos[span.end - 1];
          if (!startPos || !endPos || startPos.y === endPos.y) continue;
          pushItem(startPos, endPos, joined.slice(span.start, span.end), span);
        }
        if (contMatch[1].length < nextRow.text.length) break;
      }
    }

    return items;
  }

  /** 当 OSC 8 超链接 URI 残缺、截断或畸形时，从命中行缓冲区提取候选完整本地路径作为回退。 */
  function findOscFallbackFileLinks(terminal, range, oscUri, { maxRows = DEFAULT_MAX_LINK_ROWS } = {}) {
    if (!terminal || !range || !range.start || !Number.isFinite(range.start.y)) return [];
    const scanned = scanBufferLinks(terminal, range.start.y, { maxRows });
    if (!scanned.length) return [];
    const normOsc = normalizeComparablePath(oscUri);
    const clickedText = readRangeText(terminal, range);
    const normClicked = clickedText.replace(/\\/g, "/").toLowerCase();
    const seen = new Set();
    const ranked = [];
    for (const item of scanned) {
      if (!item.span || item.span.kind !== "file" || !item.span.value) continue;
      const normCand = normalizeComparablePath(item.span.value);
      if (!normCand || normCand === normOsc || seen.has(normCand)) continue;
      seen.add(normCand);
      const overlaps = rangesOverlap(item.range, range);
      const extendsOsc = !!(normOsc && normCand.startsWith(normOsc) && normCand.length > normOsc.length);
      const matchesClicked = !!(normClicked.length >= 4 && (normCand.endsWith(normClicked) || normCand.includes(normClicked)));
      let score = 10;
      if (overlaps) score += 100;
      if (extendsOsc) score += 80;
      if (matchesClicked) score += 60;
      ranked.push({
        value: item.span.value,
        line: item.span.line,
        range: item.range,
        overlaps,
        extendsOsc,
        matchesClicked,
        score,
      });
    }
    ranked.sort((a, b) => b.score - a.score);
    return ranked;
  }

  /** xterm.js 通用链接扫描器：同时支持软换行、TUI 边框硬折行长路径与 Ctrl/⌘+点击直接打开。 */
  function findBufferLinks(terminal, lineNumber, {
    maxRows = DEFAULT_MAX_LINK_ROWS,
    getCwd = () => "",
    onOpenUrl = () => {},
    onOpenFile = () => {},
    hover = null,
    isMac,
  } = {}) {
    return scanBufferLinks(terminal, lineNumber, { maxRows }).map(({ range, text, span }) => ({
      range,
      text,
      activate: (event) => {
        if (!shouldActivateLinkClick(event, terminal, { isMac })) return;
        hover?.hide?.();
        const external = isDirectOpenClick(event, { isMac });
        if (span.kind === "url") onOpenUrl(span.value, event);
        else onOpenFile(span.value, span.line, getCwd(), { external, event });
      },
      hover: (event) => hover?.show?.(event, span.kind, span.value),
      leave: () => hover?.hide?.(),
    }));
  }

  function isTerminalAutoReply(data) {
    return typeof data === "string" && data.length > 0 && TERM_AUTO_REPLY_RE.test(data);
  }

  // OpenConsole 会重新开启焦点上报。仅在 PSReadLine 已接管时拦下纯鼠标/焦点报告，
  // 保留前台 TUI 的交互、设备查询应答以及用户粘贴的普通文本。
  function isStalePowerShellReport(data, integration, phase) {
    return integration === "powershell" && (phase === "done" || phase === "prompt" || phase === "input")
      && UI_REPORT_RE.test(data);
  }

  function hasIncompleteTrailingEscape(str) {
    const len = str.length;
    if (!len) return false;
    const lastCode = str.charCodeAt(len - 1);
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) return true;
    const escIdx = str.lastIndexOf("\x1b");
    if (escIdx < 0) return false;
    if (escIdx === len - 1) return true;
    const next = str.charCodeAt(escIdx + 1);
    if (next === 0x5b) { // CSI
      if (len - escIdx > 64) return false;
      for (let i = escIdx + 2; i < len; i += 1) {
        const code = str.charCodeAt(i);
        if (code >= 0x40 && code <= 0x7e) return false;
      }
      return true;
    }
    if (next === 0x5d || next === 0x50 || next === 0x58 || next === 0x5e || next === 0x5f) {
      if (len - escIdx > 1024) return false;
      return str.indexOf("\x07", escIdx + 2) === -1;
    }
    if (next === 0x28 || next === 0x29 || next === 0x2a || next === 0x2b || next === 0x23) {
      return len - escIdx < 3;
    }
    return false;
  }

  function stripControlForVisibility(str) {
    if (!str) return "";
    return str
      .replace(OSC_RE, "")
      .replace(DCS_STR_RE, "")
      .replace(CSI_RE, "")
      .replace(ESC_SHORT_RE, "")
      .replace(CTRL_CHAR_RE, "");
  }

  function updateSyncState(prevInSync, str) {
    const lastBegin = str.lastIndexOf(SYNC_BEGIN);
    const lastEnd = str.lastIndexOf(SYNC_END);
    if (lastBegin === -1 && lastEnd === -1) return prevInSync;
    return lastBegin > lastEnd;
  }

  function resetStuckUserScrolling(terminal, { force = false } = {}) {
    const core = terminal && terminal._core;
    const buf = terminal && terminal.buffer && terminal.buffer.active;
    const bufSvc = core && core._bufferService;
    if (!buf || !bufSvc) return false;
    if (!force && buf.viewportY < buf.baseY) return false;
    if (bufSvc.isUserScrolling) {
      bufSvc.isUserScrolling = false;
      return true;
    }
    return false;
  }

  function syncViewport(terminal, { forceLine } = {}) {
    const core = terminal && terminal._core;
    const vp = core && core._viewport;
    const buf = terminal && terminal.buffer && terminal.buffer.active;
    if (!vp || !buf) return;
    const targetY = typeof forceLine === "number" ? forceLine : buf.viewportY;
    try {
      // 清除过期的 _latestYDisp 缓存，确保 _sync 重新同步 ScrollableElement 高度与滑块位置
      vp._latestYDisp = undefined;
      if (typeof vp._sync === "function") {
        vp._sync(targetY);
      }
    } catch {
      // 忽略已销毁终端
    }
  }

  function snapToBottom(terminal) {
    if (!terminal) return;
    const buf = terminal.buffer && terminal.buffer.active;
    if (!buf || buf.type !== "normal") return;
    resetStuckUserScrolling(terminal, { force: true });
    if (buf.viewportY !== buf.baseY && typeof terminal.scrollToBottom === "function") {
      try {
        terminal.scrollToBottom();
      } catch {
        // 忽略已销毁终端
      }
    }
    resetStuckUserScrolling(terminal, { force: true });
    syncViewport(terminal, { forceLine: buf.baseY });
  }

  /**
   * 为 xterm 6.0 实例挂载滚屏与清屏保护：
   * - 捕获 CSI 3 J / RIS / CSI 2 J，并在 onWriteParsed 阶段清除残留的 isUserScrolling 与过期滚动条状态；
   * - 对任意真实用户输入（含 Rich Input / 粘贴 / 工作流执行）统一复位滚底并记录提交窗口，
   *   使 /new、/clear、clear、cls 等指令执行后视口始终干净落在最新屏幕顶部。
   */
  function attachScrollGuard(terminal, { now = () => Date.now(), submitClearWindowMs = DEFAULT_SUBMIT_CLEAR_WINDOW_MS } = {}) {
    if (!terminal) {
      return {
        noteUserInput() {},
        clearTerminal() {},
        snapToBottom() {},
        syncViewport() {},
        dispose() {},
      };
    }

    let pendingScrollbackClear = false;
    let pendingScreenClear = false;
    let lastSubmitAt = 0;
    let disposed = false;
    const disposables = [];

    if (terminal.parser && typeof terminal.parser.registerCsiHandler === "function") {
      disposables.push(terminal.parser.registerCsiHandler({ final: "J" }, (params) => {
        const mode = params && params.length ? params[0] : 0;
        if (mode === 3) {
          pendingScrollbackClear = true;
          const buf = terminal.buffer && terminal.buffer.active;
          if (buf && buf.type === "normal") resetStuckUserScrolling(terminal, { force: true });
        } else if (mode === 2) {
          pendingScreenClear = true;
        }
        return false;
      }));
    }
    if (terminal.parser && typeof terminal.parser.registerEscHandler === "function") {
      disposables.push(terminal.parser.registerEscHandler({ final: "c" }, () => {
        pendingScrollbackClear = true;
        const buf = terminal.buffer && terminal.buffer.active;
        if (buf && buf.type === "normal") resetStuckUserScrolling(terminal, { force: true });
        return false;
      }));
    }
    if (typeof terminal.onWriteParsed === "function") {
      disposables.push(terminal.onWriteParsed(() => {
        if (disposed) return;
        const sawScrollbackClear = pendingScrollbackClear;
        const sawScreenClear = pendingScreenClear;
        pendingScrollbackClear = false;
        pendingScreenClear = false;

        const buf = terminal.buffer && terminal.buffer.active;
        if (!buf || buf.type !== "normal") return;

        if (sawScrollbackClear) {
          snapToBottom(terminal);
          return;
        }
        if (sawScreenClear) {
          const recentlySubmitted = lastSubmitAt > 0 && (now() - lastSubmitAt) <= submitClearWindowMs;
          if (buf.viewportY >= buf.baseY || recentlySubmitted) {
            snapToBottom(terminal);
            return;
          }
        }
        if (buf.viewportY >= buf.baseY) {
          resetStuckUserScrolling(terminal, { force: false });
        }
      }));
    }
    if (typeof terminal.onResize === "function") {
      disposables.push(terminal.onResize(() => {
        if (disposed) return;
        const buf = terminal.buffer && terminal.buffer.active;
        if (buf && buf.type === "normal" && buf.viewportY >= buf.baseY) {
          resetStuckUserScrolling(terminal, { force: false });
        }
      }));
    }

    return {
      noteUserInput(data) {
        if (disposed || typeof data !== "string" || !data) return;
        if (isTerminalAutoReply(data)) return;
        snapToBottom(terminal);
        if (data.includes("\r") || data.includes("\n") || KITTY_ENTER_RE.test(data)) {
          lastSubmitAt = now();
        }
      },
      clearTerminal() {
        if (disposed) return;
        pendingScrollbackClear = false;
        pendingScreenClear = false;
        if (typeof terminal.clear === "function") terminal.clear();
        snapToBottom(terminal);
      },
      snapToBottom() {
        if (disposed) return;
        snapToBottom(terminal);
      },
      syncViewport(opts) {
        if (disposed) return;
        syncViewport(terminal, opts);
      },
      dispose() {
        if (disposed) return;
        disposed = true;
        for (const item of disposables) {
          try {
            item?.dispose?.();
          } catch {
            // 忽略重复释放
          }
        }
        disposables.length = 0;
      },
    };
  }

  function inspectResizeClearRedraw(combined, chunk, alreadySawClear, prevTailLen = 0) {
    let clearEnd = -1;
    for (const seq of CLEAR_PATTERNS) {
      const idx = combined.lastIndexOf(seq);
      if (idx !== -1) {
        const end = idx + seq.length;
        if (end > clearEnd) clearEnd = end;
      }
    }
    if (clearEnd > prevTailLen) {
      const tail = combined.slice(clearEnd);
      const hasVisible = stripControlForVisibility(tail).length > 0;
      return { sawClear: true, hasRedrawBody: hasVisible, isNewClear: true };
    }
    if (alreadySawClear) {
      const hasVisible = stripControlForVisibility(chunk).length > 0;
      return { sawClear: true, hasRedrawBody: hasVisible, isNewClear: false };
    }
    return { sawClear: false, hasRedrawBody: false, isNewClear: false };
  }

  /**
   * Windows ConPTY resize 过渡期缓冲器：
   * - 持续追踪流级 DEC 2026 状态（避免读取异步滞后的 terminal.modes.synchronizedOutputMode）；
   * - 支持跨分片清屏检测、剥离 OSC/CSI 后判断可见正文，并在包裹 DEC 2026 原子帧时清理内部闭合标记，
   *   防止中间帧提前冲刷到画布导致重影或闪烁。
   */
  function createConptyResizeHold({
    write,
    onAck = () => {},
    holdMs = DEFAULT_CONPTY_HOLD_MS,
    clearSettleMs = DEFAULT_CONPTY_CLEAR_SETTLE_MS,
    syncSettleMs = DEFAULT_CONPTY_SYNC_SETTLE_MS,
    maxBytes = DEFAULT_CONPTY_HOLD_MAX_BYTES,
  }) {
    let active = false;
    let waitForRestore = false;
    let sawClear = false;
    let sawRedrawBody = false;
    let wasInSyncAtBegin = false;
    let streamInSync = false;
    let tailCarry = "";
    let timer = 0;
    const chunks = [];
    let ackBytes = 0;

    function clearTimer() {
      if (timer) {
        clearTimeout(timer);
        timer = 0;
      }
    }

    function scheduleFlush(delayMs) {
      clearTimer();
      timer = setTimeout(() => {
        timer = 0;
        flush();
      }, delayMs);
    }

    function updateStreamTracking(data) {
      const prevTailLen = tailCarry.length;
      const combined = tailCarry + data;
      streamInSync = updateSyncState(streamInSync, combined);
      tailCarry = data.length >= 16 ? data.slice(-16) : combined.slice(-16);
      return { combined, prevTailLen };
    }

    function flush() {
      clearTimer();
      active = false;
      sawClear = false;
      sawRedrawBody = false;
      if (!chunks.length) {
        const pendingAck = ackBytes;
        ackBytes = 0;
        if (pendingAck > 0) onAck(pendingAck);
        return false;
      }
      const payload = chunks.length === 1 ? chunks[0] : chunks.join("");
      const pendingAck = ackBytes;
      chunks.length = 0;
      ackBytes = 0;
      if (!payload) {
        if (pendingAck > 0) onAck(pendingAck);
        return false;
      }
      // 仅当进入与退出过渡窗时都未处于外部 DEC 2026 同步块，才把整批过渡帧原子包裹在单对 2026h/2026l 中，
      // 同时剥离中间块自带的 2026h/2026l，避免内层 2026l 提前打破外层原子同步并闪出错位过渡帧。
      const wrapped = !wasInSyncAtBegin && !streamInSync
        ? `${SYNC_BEGIN}${payload.replace(SYNC_TOGGLE_RE, "")}${SYNC_END}`
        : payload;
      write(wrapped, pendingAck);
      return true;
    }

    return {
      isActive() {
        return active;
      },
      observePassthrough(data) {
        if (typeof data !== "string" || !data) return;
        updateStreamTracking(data);
      },
      begin({ temporary = false } = {}) {
        if (!active && !chunks.length) {
          wasInSyncAtBegin = streamInSync;
        }
        active = true;
        waitForRestore = temporary;
        sawClear = false;
        sawRedrawBody = false;
        scheduleFlush(holdMs);
      },
      push(data, byteLen = data.length) {
        if (typeof data !== "string" || !data) return;
        const { combined, prevTailLen } = updateStreamTracking(data);
        chunks.push(data);
        ackBytes += byteLen;
        if (ackBytes >= maxBytes) {
          flush();
          return;
        }
        // 请求全屏重绘时只展示恢复原高度后的画面，字节上限、输入和超时仍可提前释放。
        if (waitForRestore) return;
        const inspected = inspectResizeClearRedraw(combined, data, sawClear, prevTailLen);
        if (inspected.sawClear) {
          sawClear = true;
          if (inspected.isNewClear) sawRedrawBody = inspected.hasRedrawBody;
          else if (inspected.hasRedrawBody) sawRedrawBody = true;
          if (sawRedrawBody && !streamInSync && !hasIncompleteTrailingEscape(data)) {
            flush();
            return;
          }
          scheduleFlush(streamInSync ? syncSettleMs : clearSettleMs);
        }
      },
      flush,
      dispose() {
        clearTimer();
        active = false;
        sawClear = false;
        sawRedrawBody = false;
        chunks.length = 0;
        ackBytes = 0;
        tailCarry = "";
        streamInSync = false;
        wasInSyncAtBegin = false;
      },
    };
  }

  return {
    isTerminalAutoReply,
    isStalePowerShellReport,
    stripControlForVisibility,
    resetStuckUserScrolling,
    syncViewport,
    snapToBottom,
    attachScrollGuard,
    inspectResizeClearRedraw,
    createConptyResizeHold,
    isDirectOpenClick,
    shouldActivateLinkClick,
    splitTrailingLocation,
    classifyTerminalUri,
    detectOutputLinks,
    matchWrappedPathStart,
    createLinkHoverController,
    createOscLinkHandler,
    findOscFallbackFileLinks,
    findBufferLinks,
    DEFAULT_CONPTY_HOLD_MS,
    DEFAULT_CONPTY_CLEAR_SETTLE_MS,
    DEFAULT_CONPTY_SYNC_SETTLE_MS,
    DEFAULT_CONPTY_HOLD_MAX_BYTES,
  };
});
