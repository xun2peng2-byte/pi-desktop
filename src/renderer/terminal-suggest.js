"use strict";

// 终端补全浮层：用户输入经 shell 回显后，读出光标前的命令行向主进程要候选，在光标下方列出。
// 浮层显示时 ↑↓ 选择、Tab 采纳、Esc 关闭，回车照常交给 shell 执行；不显示时按键全部交给 shell。
// Ctrl+Shift+Space 手动呼出（macOS 上 Ctrl+Space 常用来切换输入法），手动时也会运行联网或求值项目文件的生成器。
// 光标后的灰色文字是历史里最近一条以当前输入开头的命令，按 → 采纳；装了 zsh-autosuggestions 时交给它画。
// 以 # 开头输入需求，回车或 Tab 让 AI 生成一条命令填回输入行（只填不执行），生成中按 Esc 取消。
(function initTerminalSuggest(root, factory) {
  const suggestApi = factory();
  if (typeof module === "object" && module.exports) module.exports = suggestApi;
  if (root) root.TerminalSuggest = suggestApi;
})(typeof window !== "undefined" ? window : globalThis, () => {
  const REFRESH_DELAY_MS = 30;
  const KIND_LABELS = {
    command: "命令", subcommand: "子命令", option: "选项", arg: "参数", file: "文件", folder: "文件夹", history: "历史", ai: "AI",
  };
  const HISTORY_KEYS = new Set(["\x1b[A", "\x1bOA", "\x1b[B", "\x1bOB"]);
  const WIDE_RE = /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6\u{1f300}-\u{1faff}]/u;

  /** 采纳候选时写给 shell 的按键：已输入部分是候选的前缀就只补剩下的，否则先退格删掉再整段写入。 */
  function acceptSequence(text, item, applicationCursor = false) {
    const chars = Array.from(String(text));
    const replace = Math.max(0, Math.min(Number(item.replace) || 0, chars.length));
    const typed = chars.slice(chars.length - replace).join("");
    const insert = String(item.insert || "");
    let data = insert.startsWith(typed) ? insert.slice(typed.length) : "\x7f".repeat(replace) + insert;
    const back = Math.max(0, Number(item.cursorBack) || 0);
    if (back) data += (applicationCursor ? "\x1bOD" : "\x1b[D").repeat(back);
    return data;
  }

  /** 以 # 开头的输入是给 AI 的需求；返回需求文本，否则返回 null。 */
  function aiRequestOf(text) {
    const match = /^\s*#\s*(\S[\s\S]*)$/.exec(String(text));
    return match ? match[1].trim() : null;
  }

  /** 文本在终端里占几格：中日韩文字和表情占两格。 */
  function cellWidthOf(text) {
    let width = 0;
    for (const ch of String(text)) width += WIDE_RE.test(ch) ? 2 : 1;
    return width;
  }

  function isManualTrigger(event) {
    return event.code === "Space" && event.ctrlKey && event.shiftKey && !event.altKey && !event.metaKey;
  }

  function attach({ terminal, container, sessionId, api, tracker, getMode, getSessionModel = () => "" }) {
    const ghostEl = document.createElement("div");
    ghostEl.className = "terminal-ghost";
    ghostEl.hidden = true;
    ghostEl.setAttribute("aria-hidden", "true");
    container.appendChild(ghostEl);
    const popup = document.createElement("div");
    popup.className = "terminal-suggest";
    popup.hidden = true;
    popup.setAttribute("role", "listbox");
    popup.setAttribute("aria-label", "命令补全");
    const listEl = document.createElement("div");
    listEl.className = "terminal-suggest-list";
    const detailEl = document.createElement("div");
    detailEl.className = "terminal-suggest-detail";
    popup.append(listEl, detailEl);
    container.appendChild(popup);

    let items = [];
    let selected = 0;
    let visible = false;
    let pending = false;
    let manual = false;
    let suppressed = false;
    let timer = 0;
    let requestSeq = 0;
    let ghost = "";
    // 浮层当前对应的输入；输入没变的刷新（如 shell 输出触发）保留选中项，继续打字则回到第一项。
    let shownInput = "";
    let aiSeq = 0;
    // 正在为哪一行输入生成命令；空串表示空闲。
    let aiBusy = "";

    const disposables = [
      terminal.onWriteParsed(() => { if (pending || visible || ghost) schedule(); }),
      terminal.onResize(() => hide()),
      terminal.onScroll(() => { if (visible && terminal.buffer.active.viewportY !== terminal.buffer.active.baseY) hide(); }),
      terminal.buffer.onBufferChange(() => hide()),
    ];
    const onBlur = () => hide();
    terminal.textarea?.addEventListener("blur", onBlur);
    // 点选候选时不能让终端失焦，否则 blur 会先把浮层关掉。
    popup.addEventListener("mousedown", (event) => event.preventDefault());
    popup.addEventListener("click", (event) => {
      const row = event.target.closest("[data-index]");
      if (row) accept(Number(row.dataset.index));
    });

    function schedule(delay = REFRESH_DELAY_MS) {
      clearTimeout(timer);
      timer = setTimeout(refresh, delay);
    }

    /** 用户输入在写进 PTY 之前先经过这里，用来判断回车、翻历史等不该弹补全的时刻。 */
    function onUserInput(data) {
      if (getMode() === "off") return;
      if (data.includes("\r")) {
        const input = tracker.readInput();
        if (input && input.text.trim()) api.terminalRemember(sessionId, input.text);
        tracker.markSubmitted();
        pending = false;
        hide();
        return;
      }
      if (HISTORY_KEYS.has(data) || data === "\x03" || data === "\x04" || data === "\x1b" || data.startsWith("\x1b[200~")) {
        // 翻出来的历史命令、粘贴的大段文本不需要补全，等用户接着打字再说。
        suppressed = true;
        pending = false;
        hide();
        return;
      }
      if (!/^\x1b/.test(data)) suppressed = false;
      pending = true;
    }

    async function refresh() {
      timer = 0;
      pending = false;
      const mode = getMode();
      const input = mode === "off" ? null : tracker.readInput();
      if (!input || !input.atWordEnd) return hide();
      const aiRequest = aiRequestOf(input.text);
      if (aiRequest !== null) {
        if (aiBusy === input.text) return;
        if (suppressed && !manual) return hide();
        cancelAi();
        showGhost("");
        return show([{ kind: "ai", label: "用 AI 生成命令", description: `${aiRequest}（回车或 Tab 生成）`, replace: Array.from(input.text).length, ai: true }], input.text);
      }
      if (!manual && (mode !== "auto" || suppressed || !input.text.trim())) return hide();
      const seq = ++requestSeq;
      let result;
      try {
        result = await api.terminalComplete(sessionId, {
          line: input.text, cwd: tracker.state.cwd, path: tracker.state.path, histfile: tracker.state.histfile, manual,
        });
      } catch {
        result = null;
      }
      if (seq !== requestSeq) return;
      // 等结果期间用户可能又敲了字，以最新输入为准，下一次刷新会补上。
      const now = tracker.readInput();
      if (!now || now.text !== input.text) return;
      if (!result || !result.ok) return hide();
      const ghostAllowed = mode === "auto" && !tracker.state.plugins.includes("zsh-autosuggestions");
      showGhost(ghostAllowed && typeof result.ghost === "string" ? result.ghost : "");
      if (Array.isArray(result.items) && result.items.length) show(result.items, input.text);
      else hidePopup();
    }

    function show(next, inputText) {
      const previous = visible && inputText === shownInput ? items[selected] : null;
      items = next;
      shownInput = inputText;
      selected = Math.max(0, previous ? items.findIndex((item) => item.label === previous.label && item.kind === previous.kind) : 0);
      render();
      visible = true;
      popup.hidden = false;
      position();
    }

    function hide() {
      cancelAi();
      clearTimeout(timer);
      timer = 0;
      requestSeq += 1;
      manual = false;
      hidePopup();
      showGhost("");
    }

    function cancelAi() {
      if (!aiBusy) return;
      aiBusy = "";
      aiSeq += 1;
      api.terminalAiCancel(sessionId);
    }

    /** 把 # 后面的需求交给 AI；拿到命令时输入行没变才替换，替换后不执行。 */
    async function generateCommand() {
      const input = tracker.readInput();
      const request = input ? aiRequestOf(input.text) : null;
      if (!request || aiBusy) return;
      const seq = ++aiSeq;
      const replace = Array.from(input.text).length;
      aiBusy = input.text;
      show([{ kind: "ai", label: "正在生成命令…", description: request, replace, ai: true, busy: true }], input.text);
      let result;
      try {
        result = await api.terminalAiCommand(sessionId, { request, cwd: tracker.state.cwd, sessionModel: getSessionModel() });
      } catch (error) {
        result = { ok: false, error: String((error && error.message) || error) };
      }
      if (seq !== aiSeq) return;
      aiBusy = "";
      const now = tracker.readInput();
      if (!now || now.text !== input.text || (result && result.cancelled)) return hide();
      if (!result || !result.ok) {
        return show([{ kind: "ai", label: "生成失败，回车或 Tab 重试", description: (result && result.error) || "未知错误", replace, ai: true, failed: true }], input.text);
      }
      hide();
      api.terminalWrite(sessionId, "\x7f".repeat(replace) + result.command);
    }

    function hidePopup() {
      if (!visible) return;
      visible = false;
      popup.hidden = true;
      items = [];
    }

    /** 屏幕坐标换算：xterm 没有公开单元格尺寸，用渲染区大小除以行列数。 */
    function cellMetrics() {
      const screen = container.querySelector(".xterm-screen");
      if (!screen) return null;
      const screenRect = screen.getBoundingClientRect();
      const hostRect = container.getBoundingClientRect();
      return {
        screenRect,
        hostRect,
        cellWidth: screenRect.width / terminal.cols,
        cellHeight: screenRect.height / terminal.rows,
      };
    }

    /** 灰字逐格摆放，和 xterm 的字符网格对齐；遇到同一行右侧已有内容（如 RPROMPT）就截断。 */
    function showGhost(text) {
      ghost = "";
      ghostEl.hidden = true;
      ghostEl.textContent = "";
      const metrics = text ? cellMetrics() : null;
      const buffer = terminal.buffer.active;
      if (!metrics || buffer.viewportY !== buffer.baseY) return;
      const line = buffer.getLine(buffer.baseY + buffer.cursorY);
      let room = 0;
      for (let x = buffer.cursorX; x < terminal.cols; x += 1) {
        const chars = line && line.getCell(x) ? line.getCell(x).getChars() : "";
        if (chars && chars !== " ") break;
        room += 1;
      }
      let used = 0;
      for (const ch of text) {
        if (ch === "\n") break;
        const width = WIDE_RE.test(ch) ? 2 : 1;
        if (used + width > room) break;
        const span = document.createElement("span");
        span.textContent = ch;
        span.style.width = `${width * metrics.cellWidth}px`;
        ghostEl.appendChild(span);
        used += width;
      }
      if (!used) return;
      ghost = text;
      ghostEl.style.left = `${metrics.screenRect.left - metrics.hostRect.left + buffer.cursorX * metrics.cellWidth}px`;
      ghostEl.style.top = `${metrics.screenRect.top - metrics.hostRect.top + buffer.cursorY * metrics.cellHeight}px`;
      ghostEl.style.height = ghostEl.style.lineHeight = `${metrics.cellHeight}px`;
      ghostEl.style.fontFamily = terminal.options.fontFamily;
      ghostEl.style.fontSize = `${terminal.options.fontSize}px`;
      ghostEl.hidden = false;
    }

    function render() {
      listEl.textContent = "";
      items.forEach((item, index) => {
        const row = document.createElement("div");
        row.className = `terminal-suggest-item${index === selected ? " selected" : ""}${item.busy ? " busy" : ""}${item.failed ? " failed" : ""}`;
        row.dataset.index = String(index);
        row.setAttribute("role", "option");
        row.setAttribute("aria-selected", String(index === selected));
        const icon = document.createElement("span");
        icon.className = "terminal-suggest-icon";
        icon.dataset.kind = item.kind;
        icon.title = KIND_LABELS[item.kind] || "";
        const label = document.createElement("span");
        label.className = "terminal-suggest-label";
        label.textContent = item.label;
        row.append(icon, label);
        if (item.aliases && item.aliases.length) {
          const aliases = document.createElement("span");
          aliases.className = "terminal-suggest-aliases";
          aliases.textContent = item.aliases.join(", ");
          row.appendChild(aliases);
        }
        if (item.description) {
          const description = document.createElement("span");
          description.className = "terminal-suggest-desc";
          description.textContent = item.description;
          row.appendChild(description);
        }
        listEl.appendChild(row);
      });
      renderSelection();
    }

    function renderSelection() {
      listEl.querySelectorAll(".terminal-suggest-item").forEach((row, index) => {
        row.classList.toggle("selected", index === selected);
        row.setAttribute("aria-selected", String(index === selected));
      });
      const row = listEl.children[selected];
      if (row) row.scrollIntoView({ block: "nearest" });
      // 选中项的说明在行内被截断时，在底部完整显示。
      const description = row && row.querySelector(".terminal-suggest-desc");
      const truncated = !!description && description.scrollWidth > description.clientWidth;
      detailEl.hidden = !truncated;
      detailEl.textContent = truncated ? items[selected].description : "";
    }

    function position() {
      const metrics = cellMetrics();
      const buffer = terminal.buffer.active;
      if (!metrics || buffer.viewportY !== buffer.baseY) return hide();
      const { screenRect, hostRect, cellWidth, cellHeight } = metrics;
      const stage = container.parentElement.getBoundingClientRect();
      // 对齐到正在补全的那个词的开头；按格宽算，中文占两格。取最短的替换范围，切换选中项时浮层不跳动。
      const replace = Math.min(...items.map((item) => Number(item.replace) || 0));
      const replaced = replace ? Array.from(shownInput).slice(-replace).join("") : "";
      const anchor = Math.max(0, buffer.cursorX - cellWidthOf(replaced));
      const width = popup.offsetWidth;
      const height = popup.offsetHeight;
      let left = screenRect.left - hostRect.left + anchor * cellWidth;
      left = Math.max(0, Math.min(left, stage.right - hostRect.left - width - 4));
      const below = screenRect.top - hostRect.top + (buffer.cursorY + 1) * cellHeight + 2;
      const above = screenRect.top - hostRect.top + buffer.cursorY * cellHeight - height - 2;
      const fitsBelow = hostRect.top + below + height <= stage.bottom;
      popup.style.left = `${Math.round(left)}px`;
      popup.style.top = `${Math.round(fitsBelow || above < stage.top - hostRect.top ? below : above)}px`;
    }

    function move(delta) {
      selected = (selected + delta + items.length) % items.length;
      renderSelection();
    }

    function accept(index = selected) {
      const item = items[index];
      if (item && item.ai) return generateCommand();
      const input = tracker.readInput();
      hide();
      if (!item || !input) return;
      const data = acceptSequence(input.text, item, terminal.modes.applicationCursorKeysMode);
      if (!data) return;
      // 采纳后跟着刷新：补完 checkout 接着列分支。
      pending = true;
      api.terminalWrite(sessionId, data);
    }

    /** 挂在 xterm 的自定义按键处理上；返回 false 表示按键已被浮层处理，不再交给 shell。 */
    function handleKey(event) {
      if (event.type !== "keydown") return true;
      const plain = !event.ctrlKey && !event.altKey && !event.metaKey && !event.shiftKey && !event.isComposing;
      if (ghost && plain && event.key === "ArrowRight") {
        const text = ghost;
        hide();
        pending = true;
        api.terminalWrite(sessionId, text);
        event.preventDefault();
        return false;
      }
      if (isManualTrigger(event)) {
        if (getMode() === "off") return true;
        event.preventDefault();
        manual = true;
        suppressed = false;
        schedule(0);
        return false;
      }
      if (!visible || !plain) return true;
      if (event.key === "ArrowDown") move(1);
      else if (event.key === "ArrowUp") move(-1);
      else if (event.key === "Tab") accept();
      // 以 # 开头的行交给 shell 执行没有意义（只是注释或报错），回车直接生成命令。
      else if (event.key === "Enter" && items[selected] && items[selected].ai) generateCommand();
      else if (event.key === "Escape") {
        hide();
        suppressed = true;
      } else return true;
      event.preventDefault();
      event.stopPropagation();
      return false;
    }

    function dispose() {
      hide();
      for (const item of disposables) item.dispose();
      terminal.textarea?.removeEventListener("blur", onBlur);
      popup.remove();
      ghostEl.remove();
    }

    return { onUserInput, handleKey, hide, dispose, get visible() { return visible; } };
  }

  return { attach, acceptSequence, aiRequestOf, isManualTrigger };
});
