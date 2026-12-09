"use strict";

/* global TerminalBlocks, escapeHtml */

// Warp 风格 IDE 输入编辑器（借鉴 Warp app/src/terminal/input/universal.rs, decorations.rs, input_suggestions.rs）：
// - 基于 CodeMirror 6（window.PiEditor）实现：
//   1. 实时 Shell 词法语法着色（命令 / 选项 / 字符串 / 变量 / 运算符 / 路径）
//   2. 异步命令与路径校验：未知命令红波浪下划线（Error Underlining），已存在路径下划线
//   3. 行内灰字预测（Ghost Text Widget），支持 → 整条采纳、Alt+→ / Ctrl+→ 逐词采纳
//   4. 光标锚定富信息补全浮层：按 item.replace / item.cursorBack 精确替换，Tab 采纳并连续触发子命令补全，Enter 不误抢执行
//   5. Universal Input 自动意图检测（Shell 命令 vs 自然语言 AI），支持手动锁定 Shell / AI / Agent 三模式
//   6. 上下键历史浏览、Alt+↑ / Ctrl+↑ 进入命令块键盘导航、Ctrl+R 历史、Ctrl+L 清屏、Ctrl+C 清空或中断

window.TerminalWarpEditor = (() => {
  const EDITOR_RUNTIME = "../../assets/editor/pi-editor.js";
  const KIND_META = {
    command: { tag: "CMD", cls: "cmd" },
    subcommand: { tag: "SUB", cls: "sub" },
    option: { tag: "OPT", cls: "opt" },
    arg: { tag: "ARG", cls: "arg" },
    file: { tag: "FILE", cls: "file" },
    folder: { tag: "DIR", cls: "dir" },
    history: { tag: "HIST", cls: "hist" },
    ai: { tag: "AI", cls: "ai" },
  };
  let runtimePromise = null;

  function loadEditorRuntime() {
    if (window.PiEditor) return Promise.resolve(window.PiEditor);
    if (!runtimePromise && window.LazyPanels) {
      runtimePromise = window.LazyPanels.loadScript(EDITOR_RUNTIME)
        .then(() => window.PiEditor || null)
        .catch(() => {
          runtimePromise = null;
          return null;
        });
    }
    return runtimePromise || Promise.resolve(null);
  }

  function isDarkTheme(host) {
    const shell = host?.closest?.(".tw-shell");
    const twTheme = shell?.dataset?.twTheme;
    if (twTheme === "warp-light") return false;
    if (twTheme && twTheme !== "follow-app") return true;
    const appTheme = document.documentElement.dataset.theme;
    return appTheme !== "light" && appTheme !== "sand";
  }

  /** 按码点计算光标前替换起点与回退字符对应的 UTF-16 偏移。 */
  function computeReplacementRange(doc, cursor, replaceCodePoints, cursorBackCodePoints) {
    const before = doc.slice(0, cursor);
    const cps = Array.from(before);
    const rep = Math.max(0, Math.min(Number(replaceCodePoints) || 0, cps.length));
    const kept = cps.slice(0, cps.length - rep).join("");
    const from = kept.length;
    const backCps = Math.max(0, Number(cursorBackCodePoints) || 0);
    return { from, to: cursor, backCps };
  }

  function nextWordSlice(ghost) {
    const str = String(ghost || "");
    if (!str) return "";
    const match = str.match(/^\s*[^\s/\\]+(?:[/\\]|\s)?/);
    return match ? match[0] : str;
  }

  function highlightMatchLabel(label, query) {
    const text = String(label || "");
    const q = String(query || "").trim();
    if (!q) return escapeHtml(text);
    const idx = text.toLowerCase().indexOf(q.toLowerCase());
    if (idx < 0) return escapeHtml(text);
    return `${escapeHtml(text.slice(0, idx))}<mark class="tw-sug-match">${escapeHtml(text.slice(idx, idx + q.length))}</mark>${escapeHtml(text.slice(idx + q.length))}`;
  }

  function createEditor({
    host,
    mode = "auto",
    placeholder = "",
    onSubmit = () => {},
    onModeChange = () => {},
    onInterrupt = () => {},
    onClear = () => {},
    onHistorySearch = () => {},
    onNavigateBlock = () => {},
    onCommandPalette = () => {},
    onComplete = null,
    onValidate = null,
    onPaste = null,
    getHistory = () => [],
  } = {}) {
    // modeLock: "auto" (Warp Universal 自动识别 Shell/AI) | "shell" | "ai" | "agent"
    let modeLock = ["auto", "shell", "ai", "agent"].includes(mode) ? mode : "auto";
    let effectiveMode = modeLock === "auto" ? "shell" : modeLock;
    let autoDetected = false;

    let cmView = null;
    let cmThemeComp = null;
    let setDecorEffect = null;
    let setGhostEffect = null;
    let fallbackTextarea = null;
    let destroyed = false;
    let historyIdx = -1;
    let historyDraft = "";

    // 实时校验缓存（来自 terminal:validate）
    let validationState = { commands: {}, paths: {} };
    let validateTimer = 0;
    let validateSeq = 0;

    // 行内灰字预测（Ghost Text）
    let ghostText = "";

    // 补全浮层状态
    let suggestEl = null;
    let suggestItems = [];
    let suggestIndex = 0;
    let suggestUserNavigated = false;
    let suggestQuery = "";
    let suggestTimer = 0;
    let suggestSeq = 0;
    let suggestSuppressed = false;

    const wrapper = document.createElement("div");
    wrapper.className = "tw-editor-shell is-empty";
    host.innerHTML = "";
    host.appendChild(wrapper);

    suggestEl = document.createElement("div");
    suggestEl.className = "tw-suggest hidden";
    suggestEl.setAttribute("role", "listbox");
    host.appendChild(suggestEl);

    function getValue() {
      if (cmView) return cmView.state.doc.toString();
      return fallbackTextarea ? fallbackTextarea.value : "";
    }

    function getCursorOffset() {
      if (cmView) return cmView.state.selection.main.head;
      return fallbackTextarea ? (fallbackTextarea.selectionStart || 0) : 0;
    }

    function setGhost(nextGhost) {
      const value = effectiveMode === "shell" && typeof nextGhost === "string" && !nextGhost.includes("\n")
        ? nextGhost
        : "";
      if (ghostText === value) return;
      ghostText = value;
      if (cmView && setGhostEffect) {
        cmView.dispatch({ effects: setGhostEffect.of(ghostText) });
      }
    }

    function refreshDecorations() {
      if (cmView && setDecorEffect) {
        cmView.dispatch({ effects: setDecorEffect.of(Date.now()) });
      }
    }

    function insertText(text, { focus: shouldFocus = true } = {}) {
      const value = String(text ?? "");
      if (!value) return;
      if (cmView) {
        const sel = cmView.state.selection.main;
        cmView.dispatch({
          changes: { from: sel.from, to: sel.to, insert: value },
          selection: { anchor: sel.from + value.length },
        });
        if (shouldFocus) cmView.focus();
      } else if (fallbackTextarea) {
        const start = fallbackTextarea.selectionStart ?? fallbackTextarea.value.length;
        const end = fallbackTextarea.selectionEnd ?? start;
        const next = fallbackTextarea.value.slice(0, start) + value + fallbackTextarea.value.slice(end);
        fallbackTextarea.value = next;
        const nextPos = start + value.length;
        fallbackTextarea.setSelectionRange(nextPos, nextPos);
        autoSizeFallback();
        if (shouldFocus) fallbackTextarea.focus();
        handleDocChanged(next);
      }
    }

    function setValue(text, { focus = false, cursorToEnd = true, keepSuggest = false } = {}) {
      const value = String(text ?? "");
      if (cmView) {
        const pos = cursorToEnd ? value.length : 0;
        cmView.dispatch({
          changes: { from: 0, to: cmView.state.doc.length, insert: value },
          selection: { anchor: pos },
        });
        if (focus) cmView.focus();
      } else if (fallbackTextarea) {
        fallbackTextarea.value = value;
        if (cursorToEnd) {
          fallbackTextarea.selectionStart = value.length;
          fallbackTextarea.selectionEnd = value.length;
        }
        autoSizeFallback();
        if (focus) fallbackTextarea.focus();
      }
      if (!keepSuggest) hideSuggest();
      setGhost("");
      wrapper.classList.toggle("is-empty", value.length === 0);
      evaluateEffectiveMode(value);
      refreshDecorations();
    }

    function focus() {
      if (cmView) cmView.focus();
      else if (fallbackTextarea) fallbackTextarea.focus();
    }

    function notifyMode() {
      updatePlaceholder();
      onModeChange(effectiveMode, { modeLock, autoDetected });
      if (effectiveMode !== "shell") {
        hideSuggest();
        setGhost("");
      }
      refreshDecorations();
    }

    function setMode(nextMode) {
      if (!["auto", "shell", "ai", "agent"].includes(nextMode)) return;
      modeLock = nextMode;
      autoDetected = false;
      if (nextMode === "auto") {
        evaluateEffectiveMode(getValue(), true);
        return;
      }
      if (effectiveMode !== nextMode) {
        effectiveMode = nextMode;
      }
      notifyMode();
    }

    function evaluateEffectiveMode(docText, forceNotify = false) {
      const prevEff = effectiveMode;
      const prevAuto = autoDetected;
      if (modeLock !== "auto") {
        effectiveMode = modeLock;
        autoDetected = false;
      } else if (!docText.trim()) {
        effectiveMode = "shell";
        autoDetected = false;
      } else {
        const tokens = TerminalBlocks.tokenizeShell(docText);
        const firstCmd = tokens.find((t) => t.commandPos);
        const valid = firstCmd && Object.hasOwn(validationState.commands, firstCmd.text)
          ? validationState.commands[firstCmd.text]
          : null;
        const classified = TerminalBlocks.classifyInput(docText, { firstCommandValid: valid });
        effectiveMode = classified.type === "ai" ? "ai" : "shell";
        autoDetected = effectiveMode === "ai";
      }
      if (forceNotify || effectiveMode !== prevEff || autoDetected !== prevAuto) {
        notifyMode();
      }
    }

    function updatePlaceholder() {
      const text = effectiveMode === "ai"
        ? "自然语言描述想执行的命令… (Enter 生成 · Esc 返回)"
        : effectiveMode === "agent"
          ? "向 Pi Agent 提问或派发排障任务… (Enter 发送)"
          : placeholder;
      wrapper.dataset.placeholder = text;
      if (fallbackTextarea) fallbackTextarea.placeholder = text;
    }

    function hideSuggest() {
      clearTimeout(suggestTimer);
      suggestItems = [];
      suggestIndex = 0;
      suggestUserNavigated = false;
      if (suggestEl) {
        suggestEl.classList.add("hidden");
        suggestEl.innerHTML = "";
      }
    }

    function positionSuggest() {
      if (!suggestEl || suggestEl.classList.contains("hidden")) return;
      const hostRect = host.getBoundingClientRect();
      const spaceBelow = window.innerHeight - hostRect.bottom;
      const openBelow = spaceBelow >= 230 || spaceBelow >= hostRect.top;
      suggestEl.classList.toggle("is-below", openBelow);
      suggestEl.classList.toggle("is-above", !openBelow);
      let left = 0;
      if (cmView) {
        try {
          const cursor = getCursorOffset();
          const coords = cmView.coordsAtPos(cursor);
          if (coords && hostRect && hostRect.width > 0) {
            const rawLeft = coords.left - hostRect.left - 18;
            const maxLeft = Math.max(0, hostRect.width - Math.min(440, hostRect.width));
            left = Math.max(0, Math.min(rawLeft, maxLeft));
          }
        } catch {
          left = 0;
        }
      }
      suggestEl.style.left = `${Math.round(left)}px`;
    }

    function renderSuggest() {
      if (!suggestEl) return;
      if (!suggestItems.length) {
        suggestEl.classList.add("hidden");
        suggestEl.innerHTML = "";
        return;
      }
      suggestEl.classList.remove("hidden");
      const visibleItems = suggestItems.slice(0, 12);
      const selectedItem = visibleItems[suggestIndex] || visibleItems[0];
      const rowsHtml = visibleItems.map((item, idx) => {
        const active = idx === suggestIndex;
        const label = typeof item === "string" ? item : (item.label || item.insert || item.text || "");
        const kindKey = (typeof item === "object" && item.kind) || "arg";
        const kind = KIND_META[kindKey] || KIND_META.arg;
        const aliases = Array.isArray(item.aliases) && item.aliases.length
          ? `<span class="tw-suggest-aliases">${escapeHtml(item.aliases.join(", "))}</span>`
          : "";
        const desc = typeof item === "object" ? (item.description || item.detail || "") : "";
        return `<button type="button" class="tw-suggest-item${active ? " active" : ""}" role="option" aria-selected="${active}" data-suggest-idx="${idx}">` +
          `<span class="tw-suggest-kind is-${kind.cls}">${kind.tag}</span>` +
          `<span class="tw-suggest-main">${highlightMatchLabel(label, suggestQuery)}</span>` +
          aliases +
          (desc ? `<span class="tw-suggest-detail">${escapeHtml(desc)}</span>` : "") +
          `</button>`;
      }).join("");

      const activeDesc = selectedItem && typeof selectedItem === "object"
        ? (selectedItem.description || selectedItem.detail || "")
        : "";
      const footerHtml =
        `<div class="tw-suggest-foot">` +
        `  <span class="tw-suggest-foot-desc">${escapeHtml(activeDesc || "Tab 采纳补全 · → 采纳灰字预测")}</span>` +
        `  <span class="tw-suggest-foot-keys"><kbd>Tab</kbd> 采纳 · <kbd>↑↓</kbd> 切换</span>` +
        `</div>`;

      suggestEl.innerHTML = `<div class="tw-suggest-list">${rowsHtml}</div>${footerHtml}`;
      positionSuggest();
      const activeRow = suggestEl.querySelector(".tw-suggest-item.active");
      if (activeRow) activeRow.scrollIntoView({ block: "nearest" });
    }

    function applySuggestion(idx = suggestIndex) {
      const item = suggestItems[idx];
      if (!item) return false;
      const insertText = typeof item === "string" ? item : (item.insert || item.text || item.label || "");
      if (!insertText) return false;
      const doc = getValue();
      const cursor = getCursorOffset();
      let from;
      let to;
      let backCps = 0;

      if (typeof item === "object" && Number.isFinite(Number(item.replace))) {
        const range = computeReplacementRange(doc, cursor, item.replace, item.cursorBack);
        from = range.from;
        to = range.to;
        backCps = range.backCps;
      } else {
        const before = doc.slice(0, cursor);
        const wordLen = before.match(/[^\s]+$/)?.[0]?.length || 0;
        from = Math.max(0, cursor - wordLen);
        to = cursor;
      }

      const insertCps = Array.from(insertText);
      const backUtf16 = backCps > 0 ? insertCps.slice(Math.max(0, insertCps.length - backCps)).join("").length : 0;
      const nextDoc = doc.slice(0, from) + insertText + doc.slice(to);
      const nextPos = Math.max(from, from + insertText.length - backUtf16);

      hideSuggest();
      setGhost("");
      if (cmView) {
        cmView.dispatch({
          changes: { from, to, insert: insertText },
          selection: { anchor: nextPos },
        });
        cmView.focus();
      } else if (fallbackTextarea) {
        fallbackTextarea.value = nextDoc;
        fallbackTextarea.selectionStart = nextPos;
        fallbackTextarea.selectionEnd = nextPos;
        autoSizeFallback();
        fallbackTextarea.focus();
      }
      // 采纳后自动续接补全（例如 `git ch<Tab>` -> `git checkout ` -> 自动列出分支）
      suggestSuppressed = false;
      clearTimeout(suggestTimer);
      suggestTimer = setTimeout(() => requestSuggest({ manual: false }), 60);
      return true;
    }

    function acceptGhost(partialWord = false) {
      if (!ghostText || effectiveMode !== "shell") return false;
      const doc = getValue();
      const cursor = getCursorOffset();
      if (cursor !== doc.length || doc.includes("\n")) return false;
      const slice = partialWord ? nextWordSlice(ghostText) : ghostText;
      if (!slice) return false;
      const remaining = ghostText.slice(slice.length);
      setGhost(remaining);
      if (cmView) {
        cmView.dispatch({
          changes: { from: cursor, to: cursor, insert: slice },
          selection: { anchor: cursor + slice.length },
        });
      } else if (fallbackTextarea) {
        fallbackTextarea.value = doc + slice;
        fallbackTextarea.selectionStart = fallbackTextarea.value.length;
        fallbackTextarea.selectionEnd = fallbackTextarea.value.length;
        autoSizeFallback();
      }
      scheduleSuggest();
      return true;
    }

    async function requestSuggest({ manual = false } = {}) {
      if (destroyed || effectiveMode !== "shell" || typeof onComplete !== "function") {
        hideSuggest();
        setGhost("");
        return;
      }
      const doc = getValue();
      const cursor = getCursorOffset();
      const lineBefore = doc.slice(0, cursor);
      if (!manual && (suggestSuppressed || !lineBefore.trim() || lineBefore.includes("\n"))) {
        hideSuggest();
        if (!lineBefore.trim()) setGhost("");
        return;
      }
      if (lineBefore.includes("\n")) {
        hideSuggest();
        setGhost("");
        return;
      }
      const seq = ++suggestSeq;
      try {
        const res = await onComplete(lineBefore, { manual });
        if (destroyed || seq !== suggestSeq || effectiveMode !== "shell") return;
        // 仅在光标位于行尾时展示行内灰字预测
        const nowDoc = getValue();
        const nowCursor = getCursorOffset();
        if (nowDoc !== doc || nowCursor !== cursor) return;

        const ghost = nowCursor === nowDoc.length && typeof res?.ghost === "string" ? res.ghost : "";
        setGhost(ghost);

        const items = Array.isArray(res?.items) ? res.items : [];
        if (!items.length) {
          hideSuggest();
          return;
        }
        suggestQuery = lineBefore.match(/[^\s/\\]+$/)?.[0] || "";
        suggestItems = items;
        suggestIndex = 0;
        suggestUserNavigated = false;
        renderSuggest();
      } catch {
        hideSuggest();
        setGhost("");
      }
    }

    function scheduleSuggest() {
      clearTimeout(suggestTimer);
      if (effectiveMode !== "shell") {
        hideSuggest();
        setGhost("");
        return;
      }
      const doc = getValue();
      if (!doc.trim() || doc.includes("\n")) {
        hideSuggest();
        setGhost("");
        return;
      }
      suggestTimer = setTimeout(() => requestSuggest({ manual: false }), 110);
    }

    function scheduleValidate(docText) {
      clearTimeout(validateTimer);
      if (typeof onValidate !== "function" || (modeLock !== "auto" && modeLock !== "shell")) return;
      if (!docText.trim()) {
        validationState = { commands: {}, paths: {} };
        refreshDecorations();
        return;
      }
      validateTimer = setTimeout(async () => {
        if (destroyed) return;
        const tokens = TerminalBlocks.tokenizeShell(docText);
        const commands = [...new Set(tokens.filter((t) => t.commandPos).map((t) => t.text))].slice(0, 10);
        const paths = [...new Set(tokens.filter((t) => t.checkPath).map((t) => t.text))].slice(0, 14);
        if (!commands.length && !paths.length) return;
        const seq = ++validateSeq;
        try {
          const res = await onValidate({ commands, paths });
          if (destroyed || seq !== validateSeq || !res || !res.ok) return;
          validationState = {
            commands: { ...validationState.commands, ...(res.commands || {}) },
            paths: { ...validationState.paths, ...(res.paths || {}) },
          };
          evaluateEffectiveMode(getValue());
          refreshDecorations();
        } catch {
          // 忽略校验失败
        }
      }, 95);
    }

    function browseHistory(direction) {
      const list = typeof getHistory === "function" ? getHistory() : [];
      if (!Array.isArray(list) || !list.length) return false;
      if (historyIdx === -1) historyDraft = getValue();
      if (direction === "prev") {
        const nextIdx = Math.min(list.length - 1, historyIdx + 1);
        if (nextIdx === historyIdx) return true;
        historyIdx = nextIdx;
        suggestSuppressed = true;
        setValue(list[historyIdx], { cursorToEnd: true });
        return true;
      }
      if (direction === "next") {
        if (historyIdx <= -1) return false;
        historyIdx -= 1;
        suggestSuppressed = true;
        setValue(historyIdx < 0 ? historyDraft : list[historyIdx], { cursorToEnd: true });
        return true;
      }
      return false;
    }

    function handleDocChanged(value) {
      historyIdx = -1;
      suggestSuppressed = false;
      wrapper.classList.toggle("is-empty", value.length === 0);
      // 保留 `# ` 显式触发 AI 命令生成
      if (effectiveMode === "shell" && (value === "# " || value === "＃ ")) {
        setMode("ai");
        setValue("", { focus: true });
        return;
      }
      evaluateEffectiveMode(value);
      scheduleValidate(value);
      scheduleSuggest();
    }

    function handleSubmit() {
      // 仅在用户主动用 ↑/↓ 选中补全项时，Enter 才采纳补全；否则直接执行，避免把 `ls` 误变成 `lsof`
      if (suggestItems.length && suggestUserNavigated) {
        applySuggestion(suggestIndex);
        return true;
      }
      const raw = getValue();
      const text = raw.trim();
      if (!text) return true;
      historyIdx = -1;
      historyDraft = "";
      hideSuggest();
      setGhost("");
      onSubmit(text, effectiveMode);
      return true;
    }

    function isOnFirstLine() {
      const doc = getValue();
      const pos = getCursorOffset();
      return !doc.slice(0, pos).includes("\n");
    }

    function isOnLastLine() {
      const doc = getValue();
      const pos = getCursorOffset();
      return !doc.slice(pos).includes("\n");
    }

    function isAtEnd() {
      const doc = getValue();
      return getCursorOffset() === doc.length;
    }

    function handleCommonKeydown(event) {
      if (event.isComposing) return false;
      const mod = event.ctrlKey || event.metaKey;

      // 命令面板（Ctrl+Shift+P）
      if (mod && event.shiftKey && !event.altKey && event.key.toLowerCase() === "p") {
        event.preventDefault();
        hideSuggest();
        onCommandPalette();
        return true;
      }

      // 进入命令块键盘导航（Alt+Up 或 Ctrl+Up）
      if ((event.altKey || mod) && !event.shiftKey && event.key === "ArrowUp") {
        event.preventDefault();
        hideSuggest();
        onNavigateBlock("up");
        return true;
      }

      // 行内灰字预测采纳（→ 整条 / Alt+→ 或 Ctrl+→ 逐词）
      if (ghostText && effectiveMode === "shell" && isAtEnd() && event.key === "ArrowRight" && !event.shiftKey) {
        if (!mod && !event.altKey) {
          event.preventDefault();
          acceptGhost(false);
          return true;
        }
        if (event.altKey || mod) {
          event.preventDefault();
          acceptGhost(true);
          return true;
        }
      }

      if (suggestItems.length) {
        if (event.key === "ArrowDown") {
          event.preventDefault();
          suggestUserNavigated = true;
          suggestIndex = (suggestIndex + 1) % Math.min(suggestItems.length, 12);
          renderSuggest();
          return true;
        }
        if (event.key === "ArrowUp") {
          event.preventDefault();
          suggestUserNavigated = true;
          const len = Math.min(suggestItems.length, 12);
          suggestIndex = (suggestIndex - 1 + len) % len;
          renderSuggest();
          return true;
        }
        if (event.key === "Tab") {
          event.preventDefault();
          applySuggestion(suggestIndex);
          return true;
        }
        if (event.key === "Escape") {
          event.preventDefault();
          suggestSuppressed = true;
          hideSuggest();
          return true;
        }
      }

      // Ctrl+I 循环切换输入模式：auto -> ai -> agent -> shell -> auto
      if (mod && !event.shiftKey && !event.altKey && event.key.toLowerCase() === "i") {
        event.preventDefault();
        const order = ["auto", "ai", "agent", "shell"];
        setMode(order[(order.indexOf(modeLock) + 1) % order.length]);
        return true;
      }
      if (mod && !event.shiftKey && !event.altKey && event.key.toLowerCase() === "r") {
        event.preventDefault();
        hideSuggest();
        onHistorySearch();
        return true;
      }
      if (mod && !event.shiftKey && !event.altKey && event.key.toLowerCase() === "l") {
        event.preventDefault();
        onClear();
        return true;
      }
      if (event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey && event.key.toLowerCase() === "c") {
        const hasSelection = cmView
          ? !cmView.state.selection.main.empty
          : (fallbackTextarea && fallbackTextarea.selectionStart !== fallbackTextarea.selectionEnd);
        if (!hasSelection) {
          event.preventDefault();
          if (getValue()) setValue("", { focus: true });
          else onInterrupt();
          return true;
        }
      }
      // 自动检测到 AI 模式时，按 Tab 一键强制切回 Shell
      if (event.key === "Tab" && autoDetected && effectiveMode === "ai" && !event.shiftKey) {
        event.preventDefault();
        setMode("shell");
        return true;
      }
      if (event.key === "Escape" && (modeLock !== "auto" || effectiveMode !== "shell")) {
        event.preventDefault();
        setMode(autoDetected ? "shell" : "auto");
        return true;
      }
      if (event.key === "Backspace" && modeLock !== "auto" && !getValue()) {
        event.preventDefault();
        setMode("auto");
        return true;
      }
      if (event.key === "Tab" && effectiveMode === "shell" && !event.shiftKey) {
        event.preventDefault();
        if (ghostText && isAtEnd()) {
          acceptGhost(false);
        } else {
          suggestSuppressed = false;
          requestSuggest({ manual: true });
        }
        return true;
      }
      if (event.ctrlKey && event.code === "Space" && effectiveMode === "shell") {
        event.preventDefault();
        suggestSuppressed = false;
        requestSuggest({ manual: true });
        return true;
      }
      if (event.key === "ArrowUp" && !mod && !event.altKey && !event.shiftKey && isOnFirstLine()) {
        if (browseHistory("prev")) {
          event.preventDefault();
          return true;
        }
      }
      if (event.key === "ArrowDown" && !mod && !event.altKey && !event.shiftKey && isOnLastLine()) {
        if (browseHistory("next")) {
          event.preventDefault();
          return true;
        }
      }
      return false;
    }

    suggestEl.addEventListener("mousedown", (event) => {
      const btn = event.target.closest("[data-suggest-idx]");
      if (!btn) return;
      event.preventDefault();
      applySuggestion(Number(btn.dataset.suggestIdx));
    });

    function autoSizeFallback() {
      if (!fallbackTextarea) return;
      fallbackTextarea.style.height = "auto";
      fallbackTextarea.style.height = `${Math.max(24, Math.min(180, fallbackTextarea.scrollHeight))}px`;
    }

    function mountFallback(initialDoc = "") {
      wrapper.innerHTML = "";
      const ta = document.createElement("textarea");
      ta.className = "tw-editor-fallback";
      ta.rows = 1;
      ta.spellcheck = false;
      ta.autocomplete = "off";
      ta.value = initialDoc;
      ta.addEventListener("input", () => {
        autoSizeFallback();
        handleDocChanged(ta.value);
      });
      ta.addEventListener("keydown", (event) => {
        if (handleCommonKeydown(event)) return;
        if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
          event.preventDefault();
          handleSubmit();
        }
      });
      ta.addEventListener("paste", (event) => {
        if (typeof onPaste === "function") onPaste(event);
      });
      wrapper.appendChild(ta);
      fallbackTextarea = ta;
      updatePlaceholder();
      wrapper.classList.toggle("is-empty", ta.value.length === 0);
      autoSizeFallback();
    }

    function mountCodeMirror(PiEditor, initialDoc = "") {
      if (destroyed) return;
      const {
        EditorView,
        EditorState,
        Compartment,
        Prec,
        RangeSetBuilder,
        StateField,
        StateEffect,
        Decoration,
        WidgetType,
        keymap,
        drawSelection,
        defaultKeymap,
        history,
        historyKeymap,
        bracketMatching,
        oneDark,
      } = PiEditor;

      cmThemeComp = new Compartment();
      const baseTheme = EditorView.theme({
        "&": {
          backgroundColor: "transparent",
          fontSize: "13px",
          fontFamily: "var(--mono, Consolas, 'Cascadia Code', monospace)",
          maxHeight: "180px",
        },
        ".cm-scroller": {
          overflow: "auto",
          lineHeight: "1.52",
          fontFamily: "inherit",
        },
        ".cm-content": {
          padding: "2px 2px",
          caretColor: "var(--tw-accent, var(--accent))",
          minHeight: "22px",
        },
        ".cm-line": {
          padding: "0",
        },
        "&.cm-focused": {
          outline: "none",
        },
      });

      // 构建 Shell 词法语法高亮 + 错误下划线 + 路径下划线装饰器
      const extraExtensions = [];
      if (Decoration && StateField && StateEffect && RangeSetBuilder) {
        setDecorEffect = StateEffect.define();
        setGhostEffect = StateEffect.define();

        const buildShellDecorations = (state) => {
          const builder = new RangeSetBuilder();
          if (effectiveMode !== "shell") return builder.finish();
          const docText = state.doc.toString();
          if (!docText) return builder.finish();
          const tokens = TerminalBlocks.tokenizeShell(docText);
          for (const tok of tokens) {
            if (tok.from >= tok.to) continue;
            let cls = "";
            if (tok.type === "command") {
              const known = Object.hasOwn(validationState.commands, tok.text)
                ? validationState.commands[tok.text]
                : null;
              if (known === false && TerminalBlocks.isValidCommandForErrorUnderline(tok.text)) {
                cls = "tw-syn-cmd-invalid";
              } else {
                cls = "tw-syn-cmd";
              }
            } else if (tok.type === "flag") {
              cls = "tw-syn-flag";
            } else if (tok.type === "string") {
              cls = validationState.paths[tok.text] ? "tw-syn-str tw-syn-path-exists" : "tw-syn-str";
            } else if (tok.type === "variable") {
              cls = "tw-syn-var";
            } else if (tok.type === "operator") {
              cls = "tw-syn-op";
            } else if (tok.type === "env") {
              cls = "tw-syn-env";
            } else if (tok.type === "number") {
              cls = "tw-syn-num";
            } else if (tok.type === "comment") {
              cls = "tw-syn-comment";
            } else if (tok.type === "path") {
              cls = validationState.paths[tok.text] ? "tw-syn-path tw-syn-path-exists" : "tw-syn-path";
            }
            if (cls) {
              builder.add(tok.from, tok.to, Decoration.mark({ class: cls }));
            }
          }
          return builder.finish();
        };

        const syntaxField = StateField.define({
          create(state) {
            return buildShellDecorations(state);
          },
          update(deco, tr) {
            if (tr.docChanged || tr.effects.some((e) => e.is(setDecorEffect))) {
              return buildShellDecorations(tr.state);
            }
            return deco;
          },
          provide: (f) => EditorView.decorations.from(f),
        });

        extraExtensions.push(syntaxField);

        if (WidgetType) {
          class GhostTextWidget extends WidgetType {
            constructor(text) {
              super();
              this.text = text;
            }
            eq(other) {
              return other.text === this.text;
            }
            toDOM() {
              const span = document.createElement("span");
              span.className = "tw-ghost-inline";
              span.textContent = this.text;
              span.setAttribute("aria-hidden", "true");
              return span;
            }
            ignoreEvent() {
              return true;
            }
          }

          const ghostField = StateField.define({
            create() {
              return Decoration.none;
            },
            update(deco, tr) {
              let nextText = null;
              for (const eff of tr.effects) {
                if (eff.is(setGhostEffect)) nextText = eff.value;
              }
              if (nextText === null) {
                if (tr.docChanged || tr.selection) {
                  // 光标离开行尾时隐藏灰字
                  const head = tr.state.selection.main.head;
                  if (head !== tr.state.doc.length) return Decoration.none;
                  if (tr.docChanged) return Decoration.none;
                }
                return deco;
              }
              if (!nextText) return Decoration.none;
              const pos = tr.state.doc.length;
              return Decoration.set([
                Decoration.widget({ widget: new GhostTextWidget(nextText), side: 1 }).range(pos),
              ]);
            },
            provide: (f) => EditorView.decorations.from(f),
          });
          extraExtensions.push(ghostField);
        }
      }

      const warpKeymap = Prec.highest(keymap.of([
        {
          key: "Enter",
          run: () => handleSubmit(),
        },
        {
          key: "Shift-Enter",
          run: (view) => {
            view.dispatch(view.state.replaceSelection("\n"));
            return true;
          },
        },
      ]));

      const domEvents = EditorView.domEventHandlers({
        keydown: (event) => handleCommonKeydown(event),
        paste: (event) => (typeof onPaste === "function" ? onPaste(event) === true : false),
      });

      const updateListener = EditorView.updateListener.of((update) => {
        if (update.docChanged) {
          handleDocChanged(update.state.doc.toString());
        } else if (update.selectionSet && ghostText && !isAtEnd()) {
          setGhost("");
        }
      });

      wrapper.innerHTML = "";
      fallbackTextarea = null;
      cmView = new EditorView({
        state: EditorState.create({
          doc: initialDoc,
          extensions: [
            baseTheme,
            cmThemeComp.of(isDarkTheme(host) ? [oneDark] : []),
            EditorView.lineWrapping,
            drawSelection(),
            history(),
            bracketMatching(),
            ...extraExtensions,
            warpKeymap,
            keymap.of([...historyKeymap, ...defaultKeymap]),
            domEvents,
            updateListener,
          ],
        }),
        parent: wrapper,
      });
      updatePlaceholder();
      wrapper.classList.toggle("is-empty", initialDoc.length === 0);
      if (initialDoc) {
        evaluateEffectiveMode(initialDoc);
        scheduleValidate(initialDoc);
      }
    }

    function syncTheme() {
      if (!cmView || !cmThemeComp || !window.PiEditor) return;
      cmView.dispatch({
        effects: cmThemeComp.reconfigure(isDarkTheme(host) ? [window.PiEditor.oneDark] : []),
      });
    }

    mountFallback("");
    loadEditorRuntime().then((PiEditor) => {
      if (destroyed || !PiEditor) return;
      const hadFocus = document.activeElement === fallbackTextarea;
      const currentText = getValue();
      mountCodeMirror(PiEditor, currentText);
      if (hadFocus) focus();
    });

    function destroy() {
      destroyed = true;
      clearTimeout(validateTimer);
      hideSuggest();
      if (cmView) {
        cmView.destroy();
        cmView = null;
      }
      fallbackTextarea = null;
      host.innerHTML = "";
    }

    return {
      getValue,
      setValue,
      insertText,
      focus,
      setMode,
      getMode: () => effectiveMode,
      getModeLock: () => modeLock,
      isAutoDetected: () => autoDetected,
      syncTheme,
      hideSuggest,
      destroy,
    };
  }

  return { createEditor, loadEditorRuntime, computeReplacementRange, nextWordSlice };
})();
