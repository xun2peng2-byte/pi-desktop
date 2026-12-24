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
  const TEXTAREA_DELAY_MS = 60;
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

  /** 在纯文本输入框（如终端模式 Ctrl+G 多行输入栏）中按码点应用补全项，返回替换后的文本与新光标位置。 */
  function applyTextCompletion(value, cursorOffset, item) {
    const doc = String(value || "");
    const safeCursor = Math.max(0, Math.min(Number(cursorOffset) || 0, doc.length));
    const before = doc.slice(0, safeCursor);
    const after = doc.slice(safeCursor);
    const beforeChars = Array.from(before);
    const replace = Math.max(0, Math.min(Number(item && item.replace) || 0, beforeChars.length));
    const kept = beforeChars.slice(0, beforeChars.length - replace).join("");
    const insert = String((item && (item.insert || item.label)) || "");
    const insertChars = Array.from(insert);
    const back = Math.max(0, Math.min(Number(item && item.cursorBack) || 0, insertChars.length));
    const backUtf16 = back > 0 ? insertChars.slice(insertChars.length - back).join("").length : 0;
    const nextValue = kept + insert + after;
    const nextCursor = Math.max(kept.length, kept.length + insert.length - backUtf16);
    return { value: nextValue, cursor: nextCursor };
  }

  /** 以 # 开头的输入是给 AI 的需求；返回需求文本，否则返回 null。 */
  function aiRequestOf(text) {
    const match = /^\s*#\s*(\S[\s\S]*)$/.exec(String(text));
    return match ? match[1].trim() : null;
  }

  /** 提取当前候选对应的已输入匹配词，用于高亮标签中的命中片段（不影响 textContent）。 */
  function matchQueryOf(inputText, item) {
    if (!item || item.ai) return "";
    const replace = Math.max(0, Number(item.replace) || 0);
    if (!replace) return "";
    const raw = Array.from(String(inputText || "")).slice(-replace).join("");
    return raw.replace(/^['"]/, "").replace(/\\(.)/g, "$1").trim();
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

  function appendHighlightedLabel(labelEl, labelText, queryText) {
    const text = String(labelText || "");
    const query = String(queryText || "");
    if (!query) {
      labelEl.textContent = text;
      return;
    }
    const idx = text.toLowerCase().indexOf(query.toLowerCase());
    if (idx < 0) {
      labelEl.textContent = text;
      return;
    }
    if (idx > 0) labelEl.appendChild(document.createTextNode(text.slice(0, idx)));
    const mark = document.createElement("mark");
    mark.className = "terminal-suggest-match";
    mark.textContent = text.slice(idx, idx + query.length);
    labelEl.appendChild(mark);
    if (idx + query.length < text.length) {
      labelEl.appendChild(document.createTextNode(text.slice(idx + query.length)));
    }
  }

  function appendKeyHint(parent, keys, label) {
    const group = document.createElement("span");
    group.className = "terminal-suggest-keyhint";
    const list = Array.isArray(keys) ? keys : [keys];
    list.forEach((keyText, idx) => {
      if (idx > 0) group.appendChild(document.createTextNode("/"));
      const kbd = document.createElement("kbd");
      kbd.textContent = keyText;
      group.appendChild(kbd);
    });
    group.appendChild(document.createTextNode(` ${label}`));
    parent.appendChild(group);
  }

  function createPopupElements() {
    const popup = document.createElement("div");
    popup.className = "terminal-suggest";
    popup.hidden = true;
    popup.setAttribute("role", "listbox");
    popup.setAttribute("aria-label", "命令补全");
    const listEl = document.createElement("div");
    listEl.className = "terminal-suggest-list";
    const detailEl = document.createElement("div");
    detailEl.className = "terminal-suggest-detail";
    detailEl.hidden = true;
    const footEl = document.createElement("div");
    footEl.className = "terminal-suggest-foot";
    const footMetaEl = document.createElement("span");
    footMetaEl.className = "terminal-suggest-foot-meta";
    const footKeysEl = document.createElement("span");
    footKeysEl.className = "terminal-suggest-foot-keys";
    footEl.append(footMetaEl, footKeysEl);
    popup.append(listEl, detailEl, footEl);
    return { popup, listEl, detailEl, footEl, footMetaEl, footKeysEl };
  }

  function renderPopupRows({ listEl, items, selected, shownInput }) {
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
      appendHighlightedLabel(label, item.label, matchQueryOf(shownInput, item));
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
  }

  function renderPopupFooter({ footMetaEl, footKeysEl, items, selected, hasGhost = false }) {
    footMetaEl.textContent = "";
    footKeysEl.textContent = "";
    const current = items[selected];
    if (!current) return;
    if (current.ai) {
      footMetaEl.textContent = current.busy ? "AI 生成中…" : (current.failed ? "AI 生成失败" : "AI 命令生成");
      if (current.busy) {
        appendKeyHint(footKeysEl, "Esc", "取消");
      } else {
        appendKeyHint(footKeysEl, ["Enter", "Tab"], "生成");
        appendKeyHint(footKeysEl, "Esc", "关闭");
      }
      return;
    }
    const kindName = KIND_LABELS[current.kind] || "候选";
    footMetaEl.textContent = `${kindName} · ${selected + 1}/${items.length}`;
    appendKeyHint(footKeysEl, "↑↓", "选择");
    appendKeyHint(footKeysEl, "Tab", "采纳");
    if (hasGhost) appendKeyHint(footKeysEl, "→", "采纳灰字");
    appendKeyHint(footKeysEl, "Esc", "关闭");
    appendKeyHint(footKeysEl, "#", "AI 命令");
  }

  function attach(options) {
    const { tracker } = options;
    return bindSuggestions(options, () => {
      const input = tracker.readInput();
      if (!input) return null;
      const { cwd, path, histfile, marker } = tracker.state;
      return { ...input, cwd, path, histfile, marker };
    });
  }

  function attachTextarea(options) {
    const { textarea, getContext } = options;
    return bindSuggestions(options, () => {
      const ctx = getContext();
      const value = textarea.value;
      const cursor = textarea.selectionStart;
      if (!ctx?.active || value.includes("\n") || cursor !== textarea.selectionEnd) return null;
      // 普通补全只替换光标前的词，# 生成会替换整行，必须把整行作为需求。
      const ai = aiRequestOf(value) !== null;
      return {
        ...ctx, value, cursor,
        text: ai ? value : value.slice(0, cursor),
        atWordEnd: ai || cursor === value.length || /\s/.test(value[cursor]),
      };
    });
  }

  function sameInput(previous, current) {
    return !!previous && !!current?.atWordEnd && previous.text === current.text
      && previous.cursor === current.cursor && previous.value === current.value
      && previous.marker === current.marker && previous.cwd === current.cwd;
  }

  function bindSuggestions({ terminal, textarea, container, stageEl, sessionId, api, tracker, getMode, getSessionModel = () => "" }, readInput) {
    const ghostEl = terminal ? document.createElement("div") : null;
    if (ghostEl) {
      ghostEl.className = "terminal-ghost";
      ghostEl.hidden = true;
      ghostEl.setAttribute("aria-hidden", "true");
      container.appendChild(ghostEl);
    }
    const { popup, listEl, detailEl, footMetaEl, footKeysEl } = createPopupElements();
    if (textarea) popup.classList.add("is-textarea-suggest");
    container.appendChild(popup);

    let items = [];
    let selected = 0;
    let visible = false;
    let pending = false;
    let suppressed = false;
    let timer = 0;
    let requestSeq = 0;
    let ghost = "";
    // 浮层当前对应的输入；输入没变的刷新（如 shell 输出触发）保留选中项，继续打字则回到第一项。
    let shown = null;
    let aiBusy = false;

    const disposables = terminal ? [
      terminal.onWriteParsed(() => { if (pending || visible || ghost) schedule(); }),
      terminal.onResize(() => hide()),
      terminal.onScroll(() => { if ((visible || ghost) && terminal.buffer.active.viewportY !== terminal.buffer.active.baseY) hide(); }),
      terminal.buffer.onBufferChange(() => hide()),
    ] : [];
    const field = textarea || terminal.textarea;
    field?.addEventListener("blur", hide);
    textarea?.addEventListener("input", onTextInput);
    textarea?.addEventListener("selectionchange", onSelectionChange);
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

    function triggerManual() {
      if (getMode() === "off") return false;
      clearTimeout(timer);
      suppressed = false;
      // 仅本次显式请求允许手动生成器，后续输入和回显不能沿用该权限。
      refresh(true);
      return true;
    }

    function onTextInput() {
      hide();
      suppressed = false;
      if (getMode() !== "off") schedule(TEXTAREA_DELAY_MS);
    }

    function onSelectionChange() {
      if (visible && !sameInput(shown, readInput())) hide();
    }

    /** 用户输入在写进 PTY 之前先经过这里，用来判断回车、翻历史等不该弹补全的时刻。 */
    function onUserInput(data) {
      if (getMode() === "off") return;
      hide();
      if (data.includes("\r")) {
        const input = tracker.readInput();
        if (input && input.text.trim()) api.terminalRemember(sessionId, input.text);
        tracker.markSubmitted();
        return;
      }
      if (HISTORY_KEYS.has(data) || data === "\x03" || data === "\x04" || data === "\x1b" || data.startsWith("\x1b[200~")) {
        // 翻出来的历史命令、粘贴的大段文本不需要补全，等用户接着打字再说。
        suppressed = true;
        return;
      }
      if (!/^\x1b/.test(data)) suppressed = false;
      pending = true;
    }

    async function refresh(manual = false) {
      timer = 0;
      pending = false;
      const mode = getMode();
      const input = mode === "off" ? null : readInput();
      if (!input || !input.atWordEnd) return hide();
      if (sameInput(shown, input) && (aiBusy || !manual)) return;
      if (shown && !sameInput(shown, input)) hide();
      const aiRequest = aiRequestOf(input.text);
      if (aiRequest !== null) {
        if (suppressed && !manual) return hide();
        return show([{ kind: "ai", label: "用 AI 生成命令", description: `${aiRequest}（回车或 Tab 生成）`, ai: true }], input);
      }
      if (!manual && (mode !== "auto" || suppressed || !input.text.trim())) return hide();
      const seq = ++requestSeq;
      let result;
      try {
        result = await api.terminalComplete(sessionId, {
          line: input.text, cwd: input.cwd, path: input.path, histfile: input.histfile, manual,
        });
      } catch (error) {
        if (seq === requestSeq) hide();
        console.error("终端补全请求失败", error);
        return;
      }
      if (seq !== requestSeq) return;
      if (!result?.ok || getMode() !== mode || !sameInput(input, readInput())) return hide();
      const next = result.items || [];
      if (terminal) {
        const ghostAllowed = mode === "auto" && !tracker.state.plugins.includes("zsh-autosuggestions");
        showGhost(ghostAllowed && result.ghost || "");
      } else if (!next.length && result.ghost) {
        const full = input.text + result.ghost;
        return show([{ kind: "history", label: full, insert: full, replace: Array.from(input.text).length, description: "最近执行命令" }], input);
      }
      if (next.length) return show(next, input);
      hidePopup();
      shown = ghost ? input : null;
    }

    function show(next, input) {
      const previous = visible && sameInput(shown, input) ? items[selected] : null;
      items = next;
      shown = input;
      selected = Math.max(0, previous ? items.findIndex((item) => item.label === previous.label && item.kind === previous.kind) : 0);
      visible = true;
      popup.hidden = false;
      renderPopupRows({ listEl, items, selected, shownInput: input.text });
      renderSelection();
      if (terminal) position();
    }

    function hide() {
      if (aiBusy) api.terminalAiCancel(sessionId);
      aiBusy = false;
      clearTimeout(timer);
      timer = 0;
      requestSeq += 1;
      pending = false;
      shown = null;
      hidePopup();
      if (ghost) showGhost("");
    }

    /** 把 # 后面的需求交给 AI；拿到命令时输入行没变才替换，替换后不执行。 */
    async function generateCommand(input) {
      const request = aiRequestOf(input.text);
      if (!request || aiBusy) return;
      clearTimeout(timer);
      const seq = ++requestSeq;
      const replace = Array.from(input.text).length;
      aiBusy = true;
      show([{ kind: "ai", label: "正在生成命令…", description: request, replace, ai: true, busy: true }], input);
      let result;
      try {
        result = await api.terminalAiCommand(sessionId, { request, cwd: input.cwd, sessionModel: getSessionModel() });
      } catch (error) {
        result = { ok: false, error: String((error && error.message) || error) };
      }
      if (seq !== requestSeq) return;
      aiBusy = false;
      if (!sameInput(input, readInput()) || result?.cancelled) return hide();
      if (!result || !result.ok) {
        return show([{ kind: "ai", label: "生成失败，回车或 Tab 重试", description: (result && result.error) || "未知错误", replace, ai: true, failed: true }], input);
      }
      hide();
      if (textarea) setText(result.command, result.command.length);
      else api.terminalWrite(sessionId, "\x7f".repeat(replace) + result.command);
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
      if (!screen || !terminal.cols || !terminal.rows) return null;
      const screenRect = screen.getBoundingClientRect();
      const hostRect = container.getBoundingClientRect();
      if (!screenRect.width || !screenRect.height) return null;
      return {
        screenRect,
        hostRect,
        cellWidth: screenRect.width / terminal.cols,
        cellHeight: screenRect.height / terminal.rows,
      };
    }

    /** 灰字逐格摆放，和 xterm 的字符网格对齐；遇到同一行右侧已有内容（如 RPROMPT）就截断。 */
    function showGhost(text) {
      const hadGhost = !!ghost;
      ghost = "";
      ghostEl.hidden = true;
      ghostEl.textContent = "";
      const metrics = text ? cellMetrics() : null;
      const buffer = terminal.buffer.active;
      if (!metrics || buffer.viewportY !== buffer.baseY) {
        if (hadGhost && visible) renderPopupFooter({ footMetaEl, footKeysEl, items, selected, hasGhost: false });
        return;
      }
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
      if (!used) {
        if (hadGhost && visible) renderPopupFooter({ footMetaEl, footKeysEl, items, selected, hasGhost: false });
        return;
      }
      ghost = text;
      ghostEl.style.left = `${metrics.screenRect.left - metrics.hostRect.left + buffer.cursorX * metrics.cellWidth}px`;
      ghostEl.style.top = `${metrics.screenRect.top - metrics.hostRect.top + buffer.cursorY * metrics.cellHeight}px`;
      ghostEl.style.height = ghostEl.style.lineHeight = `${metrics.cellHeight}px`;
      ghostEl.style.fontFamily = terminal.options.fontFamily;
      ghostEl.style.fontSize = `${terminal.options.fontSize}px`;
      ghostEl.hidden = false;
      if (!hadGhost && visible) renderPopupFooter({ footMetaEl, footKeysEl, items, selected, hasGhost: true });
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
      renderPopupFooter({ footMetaEl, footKeysEl, items, selected, hasGhost: !!ghost });
    }

    function position() {
      const metrics = cellMetrics();
      const buffer = terminal.buffer.active;
      if (!metrics || buffer.viewportY !== buffer.baseY) return hide();
      const { screenRect, hostRect, cellWidth, cellHeight } = metrics;
      const stageNode = stageEl || container.parentElement || container;
      const stage = stageNode.getBoundingClientRect();
      // 对齐到正在补全的那个词的开头；按格宽算，中文占两格。取最短的替换范围，切换选中项时浮层不跳动。
      const replace = Math.min(...items.map((item) => Number(item.replace) || 0));
      const replaced = replace ? Array.from(shown.text).slice(-replace).join("") : "";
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

    function setText(value, cursor) {
      textarea.value = value;
      textarea.setSelectionRange(cursor, cursor);
      textarea.focus();
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    }

    function accept(index = selected) {
      const item = items[index];
      const input = readInput();
      if (!item || !sameInput(shown, input)) return hide();
      if (item.ai) return generateCommand(input);
      hide();
      if (textarea) {
        const applied = applyTextCompletion(input.value, input.cursor, item);
        return setText(applied.value, applied.cursor);
      }
      const data = acceptSequence(input.text, item, terminal.modes.applicationCursorKeysMode);
      if (!data) return;
      // 采纳后跟着刷新：补完 checkout 接着列分支。
      pending = true;
      api.terminalWrite(sessionId, data);
    }

    function handlePlainKey(key) {
      if (textarea && key === "Enter" && !suppressed && getMode() !== "off") {
        const input = readInput();
        if (input && aiRequestOf(input.text)) {
          generateCommand(input);
          return true;
        }
      }
      if (ghost && key === "ArrowRight") {
        if (!sameInput(shown, readInput())) { hide(); return false; }
        const text = ghost;
        hide();
        pending = true;
        api.terminalWrite(sessionId, text);
        return true;
      }
      if (!visible) return false;
      if (key === "ArrowDown") move(1);
      else if (key === "ArrowUp") move(-1);
      else if (key === "Tab" || (key === "Enter" && items[selected].ai)) accept();
      else if (key === "Escape") {
        hide();
        suppressed = true;
      } else return false;
      return true;
    }

    /** 返回 false 表示按键已被浮层处理，不再交给 Shell 或输入栏。 */
    function handleKey(event) {
      if (event.type !== "keydown" || event.isComposing) return true;
      const plain = !event.ctrlKey && !event.altKey && !event.metaKey && !event.shiftKey;
      const handled = isManualTrigger(event) ? triggerManual() : plain && handlePlainKey(event.key);
      if (!handled) return true;
      event.preventDefault();
      event.stopPropagation();
      return false;
    }

    function dispose() {
      hide();
      for (const item of disposables) item.dispose();
      field?.removeEventListener("blur", hide);
      textarea?.removeEventListener("input", onTextInput);
      textarea?.removeEventListener("selectionchange", onSelectionChange);
      popup.remove();
      ghostEl?.remove();
    }

    return { onUserInput, handleKey, triggerManual, hide, dispose, get visible() { return visible; } };
  }

  return { attach, attachTextarea, acceptSequence, applyTextCompletion, aiRequestOf, matchQueryOf, isManualTrigger };
});
