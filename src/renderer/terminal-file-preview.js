"use strict";

/* global Markdown, escapeHtml, toast, PiTooltip */

// ============================================================================
// 终端模式实时文件预览与编辑器（TerminalFilePreview）
// 复用软件已有的 files:preview* IPC、pi-preview:// 协议、CodeMirror 6（PiEditor）、
// Markdown 渲染与 image-preview 大图灯箱，提供：
// - 图片（适配/原寸/Ctrl+滚轮缩放/大图灯箱复制保存）、PDF、音视频、HTML、Markdown、CSV 预览
// - CodeMirror 6 源码实时编辑、语法高亮、Git HEAD 对比（并排/统一）与 Ctrl+S 冲突保护保存
// - 磁盘变更轮询自动刷新（有未保存修改时保留编辑并提示，绝不静默覆盖）
// ============================================================================

window.TerminalFilePreview = (() => {
  const POLL_MS = 1000;
  const CSV_ROW_LIMIT = 2000;
  const EDITOR_RUNTIME = "../../assets/editor/pi-editor.js";
  const LAYOUT_KEY = "piDesktop.filePreviewDiffLayout";

  const ICONS = {
    back: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M10 3.8L5.8 8 10 12.2"/></svg>',
    close: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8"/></svg>',
    reload: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M13 8a5 5 0 11-1.6-3.7"/><path d="M13 2.5v3h-3"/></svg>',
    open: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M9 2.5h4.5V7M13.3 2.7L7.5 8.5"/><path d="M11.5 9.5v3a1 1 0 01-1 1h-7a1 1 0 01-1-1v-7a1 1 0 011-1h3"/></svg>',
    folder: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2.5 4.5a1 1 0 011-1h2.6a1 1 0 01.8.4l.7 1a1 1 0 00.8.4h5.1a1 1 0 011 1v5.3a1 1 0 01-1 1h-10a1 1 0 01-1-1V4.5z"/></svg>',
    copy: '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="5.4" y="5.4" width="7.8" height="7.8" rx="1.5"/><path d="M10.5 5.4V3.9a1.4 1.4 0 00-1.4-1.4H3.9a1.4 1.4 0 00-1.4 1.4v5.2a1.4 1.4 0 001.4 1.4h1.5"/></svg>',
    wrap: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2.5 4h11M2.5 8h9a2 2 0 010 4H8.5"/><path d="M10 10.5L8.5 12 10 13.5M2.5 12h3"/></svg>',
    save: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 8.5l3.2 3.2L13 5"/></svg>',
    expand: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M6 2.8H2.8V6M10 2.8h3.2V6M6 13.2H2.8V10M10 13.2h3.2V10"/></svg>',
    chevronUp: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 10L8 5.5 12.5 10"/></svg>',
    chevronDown: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 6L8 10.5 12.5 6"/></svg>',
  };

  let editorPromise = null;

  function ensureEditor() {
    if (window.PiEditor) return Promise.resolve(window.PiEditor);
    if (!editorPromise) {
      editorPromise = window.LazyPanels.loadSequential([EDITOR_RUNTIME])
        .then(() => {
          if (!window.PiEditor) throw new Error("编辑器运行时未注册");
          return window.PiEditor;
        })
        .catch((error) => {
          editorPromise = null;
          throw error;
        });
    }
    return editorPromise;
  }

  function withCacheBust(url, bust) {
    if (!url || /^data:/i.test(url)) return url || "";
    return `${url}${url.includes("?") ? "&" : "?"}${bust}`;
  }

  function formatSize(bytes) {
    if (!Number.isFinite(bytes)) return "大小未知";
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  }

  function parseDelimited(text, delimiter) {
    const rows = [];
    let row = [];
    let field = "";
    let quoted = false;
    for (let i = 0; i < text.length; i += 1) {
      const ch = text[i];
      if (quoted) {
        if (ch === '"' && text[i + 1] === '"') { field += '"'; i += 1; }
        else if (ch === '"') quoted = false;
        else field += ch;
        continue;
      }
      if (ch === '"' && field === "") quoted = true;
      else if (ch === delimiter) { row.push(field); field = ""; }
      else if (ch === "\n" || ch === "\r") {
        if (ch === "\r" && text[i + 1] === "\n") i += 1;
        row.push(field);
        rows.push(row);
        row = [];
        field = "";
        if (rows.length > CSV_ROW_LIMIT) break;
      } else field += ch;
    }
    if (field !== "" || row.length) { row.push(field); rows.push(row); }
    return rows;
  }

  function csvTableHtml(text, delimiter) {
    const rows = parseDelimited(text, delimiter);
    if (!rows.length) return '<div class="fp-empty">空表格</div>';
    const [head, ...body] = rows;
    const shown = body.slice(0, CSV_ROW_LIMIT);
    const cell = (value) => escapeHtml(value);
    return '<table class="fp-table"><thead><tr><th class="fp-rn"></th>'
      + head.map((value) => `<th>${cell(value)}</th>`).join("")
      + "</tr></thead><tbody>"
      + shown.map((row, index) => `<tr><td class="fp-rn">${index + 1}</td>${row.map((value) => `<td>${cell(value)}</td>`).join("")}</tr>`).join("")
      + "</tbody></table>"
      + (body.length > shown.length ? `<div class="fp-notice">只显示前 ${CSV_ROW_LIMIT} 行，切换到「源码」或用默认应用查看完整内容。</div>` : "");
  }

  function editorLanguage(E, tab) {
    if (typeof E.languageFor === "function") return E.languageFor(tab);
    const ext = tab.ext;
    if (["js", "mjs", "cjs", "jsx", "ts", "mts", "cts", "tsx"].includes(ext)) {
      return E.languages.javascript({ jsx: ext.endsWith("x"), typescript: ext.startsWith("ts") || ext === "mts" || ext === "cts" });
    }
    if (ext === "py") return E.languages.python();
    if (["md", "markdown", "mdx"].includes(ext)) return E.languages.markdown();
    if (["json", "jsonc", "json5"].includes(ext)) return E.languages.json();
    if (["css", "scss", "less"].includes(ext)) return E.languages.css();
    if (["html", "htm", "xhtml", "vue", "svelte"].includes(ext)) return E.languages.html();
    return [];
  }

  function createController(options = {}) {
    const getApi = () => (typeof options.getApi === "function" ? options.getApi() : options.api);
    const isDarkTheme = typeof options.isDarkTheme === "function"
      ? options.isDarkTheme
      : () => {
        const t = document.documentElement.dataset.theme;
        return !(t === "light" || t === "sand");
      };
    const formatRelPath = typeof options.formatRelPath === "function"
      ? options.formatRelPath
      : (fullPath) => String(fullPath || "");
    const onStateChange = typeof options.onStateChange === "function" ? options.onStateChange : () => {};
    const onBackToTree = typeof options.onBackToTree === "function" ? options.onBackToTree : () => {};
    const onFileSaved = typeof options.onFileSaved === "function" ? options.onFileSaved : () => {};
    const canReleaseToken = typeof options.canReleaseToken === "function" ? options.canReleaseToken : () => true;
    const getBackLabel = typeof options.getBackLabel === "function"
      ? options.getBackLabel
      : () => "返回文件树（保留当前打开标签）";

    let tabs = [];
    let activeToken = null;
    let visible = false;
    let pollTimer = null;
    let pollBusy = false;
    let diffLayout = "split";
    try {
      diffLayout = localStorage.getItem(LAYOUT_KEY) === "unified" ? "unified" : "split";
    } catch {
      // 忽略本地存储异常
    }

    // 持久化根 DOM，抽屉重渲染时直接复用节点，避免销毁 CodeMirror 编辑器与撤销栈
    const rootEl = document.createElement("div");
    rootEl.className = "file-preview-dock tw-fp-dock";
    rootEl.innerHTML =
      '<div class="fp-tabs tw-fp-tabs"></div>' +
      '<div class="fp-head tw-fp-head">' +
      '  <div class="tw-fp-path-wrap"><span class="tw-fp-live-dot" title="已开启磁盘实时同步"></span><div class="fp-path"></div></div>' +
      '  <div class="fp-head-tools"><div class="fp-head-actions"></div></div>' +
      '</div>' +
      '<div class="fp-body tw-fp-body"></div>';

    const tabsEl = rootEl.querySelector(".fp-tabs");
    const pathEl = rootEl.querySelector(".fp-path");
    const liveDotEl = rootEl.querySelector(".tw-fp-live-dot");
    const headEl = rootEl.querySelector(".fp-head-actions");
    const bodyEl = rootEl.querySelector(".fp-body");

    const activeTab = () => tabs.find((tab) => tab.token === activeToken) || null;

    function themeExtension() {
      const E = window.PiEditor;
      if (!E) return [];
      const dark = isDarkTheme();
      if (typeof E.themeFor === "function") return E.themeFor(dark);
      return dark ? (E.oneDark ? [E.oneDark] : []) : (E.oneLight ? [E.oneLight] : []);
    }

    function fromResult(result) {
      return {
        name: result.name,
        resolved: result.resolved,
        kind: result.kind,
        ext: result.ext,
        text: typeof result.text === "string" ? result.text : null,
        eol: typeof result.text === "string" && result.text.includes("\r\n") ? "\r\n" : "\n",
        truncated: !!result.truncated,
        url: result.url,
        size: result.size,
        mtimeMs: result.mtimeMs,
        error: null,
        missing: false,
        stale: false,
      };
    }

    function modeOptions(tab) {
      if (tab.text == null) return [];
      if (tab.kind === "markdown") return [["preview", "预览"], ["source", "源码"]];
      if (tab.kind === "csv") return [["preview", "表格"], ["source", "源码"]];
      if (tab.kind === "html") return [["preview", "网页"], ["source", "源码"]];
      return [];
    }

    function currentMode(tab) {
      const opts = modeOptions(tab);
      if (!opts.length) return "source";
      return opts.some(([value]) => value === tab.mode) ? tab.mode : opts[0][0];
    }

    function currentText(tab) {
      return tab.view ? tab.view.state.doc.toString() : tab.text || "";
    }

    function diffExtension(E, tab) {
      if (tab.base == null) return [];
      return [E.unifiedMergeView({ original: tab.base.replace(/\r\n?/g, "\n"), mergeControls: false })];
    }

    function applyDiff(tab) {
      if (!tab.view || tab.merge) return;
      tab.view.dispatch({ effects: tab.compartments.diff.reconfigure(diffExtension(window.PiEditor, tab)) });
    }

    function applyTheme(tab) {
      if (!tab || !tab.view || !tab.compartments) return;
      tab.view.dispatch({ effects: tab.compartments.theme.reconfigure(themeExtension()) });
      if (tab.merge) tab.merge.a.dispatch({ effects: tab.compartments.themeA.reconfigure(themeExtension()) });
    }

    function destroyEditor(tab) {
      if (tab.merge) tab.merge.destroy();
      else if (tab.view) tab.view.destroy();
      tab.view = null;
      tab.merge = null;
    }

    function editableExtensions(E, tab) {
      const saveKey = E.Prec.highest(E.keymap.of([{ key: "Mod-s", run: () => { save(tab); return true; } }]));
      const readOnly = tab.truncated ? [E.EditorState.readOnly.of(true), E.EditorView.editable.of(false)] : [];
      return [
        tab.compartments.theme.of(themeExtension()),
        tab.compartments.wrap.of(tab.wrap ? E.EditorView.lineWrapping : []),
        E.lineNumbers(),
        E.highlightActiveLineGutter(),
        E.highlightActiveLine(),
        E.history(),
        E.drawSelection(),
        E.indentOnInput(),
        E.bracketMatching(),
        E.highlightSelectionMatches(),
        E.syntaxHighlighting(E.defaultHighlightStyle, { fallback: true }),
        editorLanguage(E, tab),
        saveKey,
        E.keymap.of([...E.defaultKeymap, ...E.historyKeymap, ...E.searchKeymap, E.indentWithTab]),
        readOnly,
        E.EditorView.updateListener.of((update) => {
          if (!update.docChanged) return;
          if (tab.syncingDoc) return;
          tab.dirty = true;
          tab.confirmClose = false;
          tab.confirmDiscard = false;
          renderTabs();
          renderHead();
        }),
      ];
    }

    function createEditor(E, tab, host, doc) {
      tab.compartments = {
        theme: new E.Compartment(),
        themeA: new E.Compartment(),
        wrap: new E.Compartment(),
        wrapA: new E.Compartment(),
        diff: new E.Compartment(),
      };
      if (tab.base == null || diffLayout === "unified") {
        const diff = tab.base == null ? [] : [tab.compartments.diff.of(diffExtension(E, tab))];
        tab.view = new E.EditorView({
          state: E.EditorState.create({ doc, extensions: [...diff, ...editableExtensions(E, tab)] }),
          parent: host,
        });
        return;
      }
      tab.merge = new E.MergeView({
        a: {
          doc: tab.base.replace(/\r\n?/g, "\n"),
          extensions: [
            tab.compartments.themeA.of(themeExtension()),
            tab.compartments.wrapA.of(tab.wrap ? E.EditorView.lineWrapping : []),
            E.lineNumbers(),
            E.syntaxHighlighting(E.defaultHighlightStyle, { fallback: true }),
            editorLanguage(E, tab),
            E.EditorState.readOnly.of(true),
            E.EditorView.editable.of(false),
          ],
        },
        b: { doc, extensions: editableExtensions(E, tab) },
        parent: host,
      });
      tab.view = tab.merge.b;
    }

    function remountEditor(tab) {
      const host = (tab.merge?.dom || tab.view?.dom)?.parentElement;
      if (!host) return;
      const doc = tab.view.state.doc.toString();
      destroyEditor(tab);
      createEditor(window.PiEditor, tab, host, doc);
    }

    function jumpToLine(tab) {
      tab.jumpPending = false;
      if (!tab.view || !tab.line) return;
      const { state } = tab.view;
      const targetLine = Math.min(Math.max(1, Number(tab.line) || 1), state.doc.lines);
      const position = state.doc.line(targetLine).from;
      tab.view.dispatch({
        selection: { anchor: position },
        effects: window.PiEditor.EditorView.scrollIntoView(position, { y: "center" }),
      });
    }

    function syncEditorDoc(tab) {
      if (!tab.view) return;
      const current = tab.view.state.doc.toString();
      const next = (tab.text || "").replace(/\r\n?/g, "\n");
      if (current === next) return;
      tab.syncingDoc = true;
      try {
        tab.view.dispatch({ changes: { from: 0, to: current.length, insert: next } });
      } finally {
        tab.syncingDoc = false;
      }
    }

    function setBase(tab, base) {
      const previous = tab.base;
      tab.base = base;
      if (!tab.view || tab.dirty || base === previous) return;
      if (tab.merge || (previous == null) !== (base == null)) remountEditor(tab);
      else applyDiff(tab);
    }

    function loadBase(tab) {
      const api = getApi();
      if (tab.baseFixed || tab.text == null || tab.truncated || !api || typeof api.previewBase !== "function") {
        return Promise.resolve();
      }
      const request = api.previewBase(tab.token).then((result) => {
        if (tab.basePromise !== request || !result?.ok) return;
        const base = typeof result.base === "string" ? result.base : null;
        if (base === tab.base) return;
        setBase(tab, base);
        if (visible && activeTab() === tab && !tab.dirty && currentMode(tab) === "source") render();
      }).catch(() => {});
      return request;
    }

    function mountEditor(tab, host) {
      tab.basePromise ??= loadBase(tab);
      if (tab.view) {
        host.replaceChildren(tab.merge ? tab.merge.dom : tab.view.dom);
        if (tab.jumpPending && tab.line) jumpToLine(tab);
        return;
      }
      Promise.all([ensureEditor(), tab.basePromise]).then(([E]) => {
        if (!host.isConnected || activeTab() !== tab || tab.view) return;
        host.replaceChildren();
        createEditor(E, tab, host, (tab.text || "").replace(/\r\n?/g, "\n"));
        if (tab.jumpPending && tab.line) jumpToLine(tab);
      }).catch((error) => {
        if (!host.isConnected) return;
        host.className = "fp-empty";
        host.innerHTML = `<div>编辑器加载失败：${escapeHtml((error && error.message) || error)}</div>`
          + `<button type="button" class="fp-btn" data-tfp-act="reload">${ICONS.reload}<span>重试</span></button>`;
      });
    }

    function setDiffLayout(layout) {
      diffLayout = layout === "unified" ? "unified" : "split";
      try {
        localStorage.setItem(LAYOUT_KEY, diffLayout);
      } catch {
        // 忽略隐私模式异常
      }
      const tab = activeTab();
      if (tab && tab.view && tab.base != null) remountEditor(tab);
      renderHead();
    }

    function applyImageZoom(tab, box, img) {
      if (!tab || !box || !img) return;
      if (!tab.zoom) {
        box.classList.add("fit");
        img.style.removeProperty("width");
        box.title = "点击查看原始大小，Ctrl+滚轮缩放，双击全屏大图";
        return;
      }
      box.classList.remove("fit");
      if (img.naturalWidth > 0) {
        img.style.width = `${Math.max(1, Math.round(img.naturalWidth * tab.zoom))}px`;
      } else {
        img.style.removeProperty("width");
      }
      box.title = `当前 ${Math.round(tab.zoom * 100)}%，点击适应宽度，Ctrl+滚轮缩放，双击全屏大图`;
    }

    function renderTabs() {
      const backLabel = getBackLabel();
      tabsEl.innerHTML =
        `<button type="button" class="fp-icon tw-fp-back-btn" data-tfp-back aria-label="${escapeHtml(backLabel)}" data-tip="${escapeHtml(backLabel)}">${ICONS.back}</button>` +
        '<span class="tw-fp-tab-sep" aria-hidden="true"></span>' +
        '<div class="fp-tab-list" role="group" aria-label="预览中的文件">' +
        tabs.map((tab) => {
          const active = tab.token === activeToken;
          return `<div class="fp-tab${active ? " active" : ""}${tab.missing ? " missing" : ""}${tab.dirty ? " dirty" : ""}" data-tfp-tab="${escapeHtml(tab.token)}">`
            + `<button type="button" class="fp-tab-select" aria-pressed="${active}" data-tip="${escapeHtml(tab.resolved)}"><span class="fp-tab-name">${escapeHtml(tab.name)}</span></button>`
            + `<button type="button" class="fp-tab-close" data-tfp-close="${escapeHtml(tab.token)}" aria-label="关闭 ${escapeHtml(tab.name)}" data-tip="关闭（Ctrl+W）">${ICONS.close}</button></div>`;
        }).join("") + "</div>";
      const active = tabsEl.querySelector(".fp-tab.active");
      if (active) active.scrollIntoView({ block: "nearest", inline: "nearest" });
    }

    function defaultOpenerCopy(tab) {
      const opener = tab && tab.defaultOpener;
      const appName = opener && opener.ok && typeof opener.appName === "string" ? opener.appName.trim() : "";
      const isSettings = !!(opener && opener.ok && opener.source === "settings");
      if (appName) {
        return {
          button: `用默认应用打开（${appName}）`,
          truncated: `用 ${appName} 打开完整文件`,
          tip: isSettings
            ? `用常规设置默认应用打开：${appName}（可在设置中修改）`
            : `用系统默认应用打开：${appName}`,
        };
      }
      if (opener && opener.ok) {
        return {
          button: "用系统默认应用打开",
          truncated: "用系统默认应用打开完整文件",
          tip: "用系统默认应用打开",
        };
      }
      return {
        button: "用默认应用打开",
        truncated: "用默认应用打开完整文件",
        tip: "用默认应用打开",
      };
    }

    function applyDefaultOpenerCopy(tab) {
      if (!tab || tab.token !== activeToken) return;
      const copy = defaultOpenerCopy(tab);
      const headBtn = headEl.querySelector('[data-tfp-act="open"]');
      if (headBtn) {
        headBtn.setAttribute("aria-label", copy.button);
        headBtn.setAttribute("data-tip", copy.tip);
      }
      for (const btn of bodyEl.querySelectorAll('[data-tfp-act="open"]')) {
        btn.setAttribute("data-tip", copy.tip);
        const label = btn.querySelector("[data-tfp-open-label]");
        if (label) label.textContent = copy.button;
        else if (btn.classList.contains("fp-link")) btn.textContent = copy.truncated;
      }
    }

    function refreshDefaultOpener(tab) {
      const api = getApi();
      if (!tab || !tab.resolved || !api || typeof api.getDefaultOpener !== "function") return;
      const targetPath = tab.resolved;
      const seq = (tab.openerSeq || 0) + 1;
      tab.openerSeq = seq;
      Promise.resolve(api.getDefaultOpener(targetPath, "", ""))
        .then((res) => {
          if (!tabs.includes(tab) || tab.openerSeq !== seq || tab.resolved !== targetPath) return;
          tab.defaultOpener = res && res.ok ? res : { ok: false };
          applyDefaultOpenerCopy(tab);
        })
        .catch(() => { /* ignore */ });
    }

    function renderHead() {
      const tab = activeTab();
      if (!tab) {
        pathEl.textContent = "";
        headEl.innerHTML = "";
        liveDotEl.className = "tw-fp-live-dot hidden";
        return;
      }
      pathEl.textContent = tab.displayPath || tab.resolved;
      pathEl.title = tab.resolved;
      if (typeof PiTooltip !== "undefined" && typeof PiTooltip.setText === "function") {
        PiTooltip.setText(pathEl, tab.resolved);
      }
      if (tab.stale) {
        liveDotEl.className = "tw-fp-live-dot is-stale";
        liveDotEl.title = "磁盘文件已更新（当前有未保存修改）";
      } else if (tab.dirty) {
        liveDotEl.className = "tw-fp-live-dot is-dirty";
        liveDotEl.title = "有未保存修改（Ctrl+S 保存）";
      } else if (tab.missing) {
        liveDotEl.className = "tw-fp-live-dot is-missing";
        liveDotEl.title = "文件已不存在";
      } else {
        liveDotEl.className = "tw-fp-live-dot is-live";
        liveDotEl.title = "实时同步中（文件变动自动刷新）";
      }

      const mode = currentMode(tab);
      const opts = modeOptions(tab);
      const segmented = opts.length
        ? `<div class="fp-seg" role="group" aria-label="打开方式">${opts.map(([value, label]) =>
          `<button type="button" class="${value === mode ? "active" : ""}" data-tfp-mode="${value}" aria-pressed="${value === mode}">${label}</button>`).join("")}</div>`
        : "";
      const showsSource = tab.text != null && mode === "source";
      const wrap = showsSource
        ? `<button type="button" class="fp-icon${tab.wrap ? " on" : ""}" data-tfp-act="wrap" aria-pressed="${tab.wrap}" aria-label="自动换行" data-tip="${tab.wrap ? "取消换行" : "自动换行"}">${ICONS.wrap}</button>`
        : "";
      const diffNav = showsSource && tab.base != null
        ? `<button type="button" class="fp-icon" data-tfp-act="prev-change" aria-label="上一个改动" data-tip="上一个改动">${ICONS.chevronUp}</button>`
          + `<button type="button" class="fp-icon" data-tfp-act="next-change" aria-label="下一个改动" data-tip="下一个改动">${ICONS.chevronDown}</button>`
          + `<div class="fp-seg" role="group" aria-label="差异布局">`
          + `<button type="button" class="${diffLayout === "split" ? "active" : ""}" data-tfp-layout="split" aria-pressed="${diffLayout === "split"}">并排</button>`
          + `<button type="button" class="${diffLayout === "unified" ? "active" : ""}" data-tfp-layout="unified" aria-pressed="${diffLayout === "unified"}">统一</button></div>`
        : "";
      const saveBtn = tab.dirty
        ? `<button type="button" class="fp-btn tw-fp-save-btn" data-tfp-act="save" data-tip="保存（Ctrl+S）">${ICONS.save}<span>保存</span></button>`
        : "";
      const scripts = tab.kind === "html" && mode === "preview"
        ? `<button type="button" class="fp-chip${tab.scripts ? " on" : ""}" data-tfp-act="scripts" aria-pressed="${tab.scripts}" data-tip="${tab.scripts ? "关闭网页脚本" : "在预览沙箱内开启网页脚本"}">${tab.scripts ? "脚本开启" : "脚本关闭"}</button>`
        : "";
      const bust = `v=${encodeURIComponent(String(tab.mtimeMs || 0))}&r=${tab.version}`;
      const imgBustUrl = withCacheBust(tab.url, bust);
      const imageLightboxBtn = tab.kind === "image" && tab.url
        ? `<button type="button" class="fp-icon" data-image-preview aria-label="大图预览" data-tip="全屏大图预览（支持缩放、复制与另存为）">${ICONS.expand}<img src="${imgBustUrl}" alt="${escapeHtml(tab.name)}" crossorigin="anonymous" hidden /></button>`
        : "";
      const openerCopy = defaultOpenerCopy(tab);
      const commonBtns =
        `<button type="button" class="fp-icon" data-tfp-act="reload" aria-label="重新读取" data-tip="重新读取文件">${ICONS.reload}</button>` +
        `<button type="button" class="fp-icon" data-tfp-act="copy" aria-label="复制路径" data-tip="复制绝对路径">${ICONS.copy}</button>` +
        `<button type="button" class="fp-icon" data-tfp-act="reveal" aria-label="显示文件位置" data-tip="在文件管理器中定位">${ICONS.folder}</button>` +
        `<button type="button" class="fp-icon" data-tfp-act="open" aria-label="${escapeHtml(openerCopy.button)}" data-tip="${escapeHtml(openerCopy.tip)}">${ICONS.open}</button>`;

      headEl.innerHTML = segmented + scripts + diffNav + wrap + saveBtn + imageLightboxBtn + commonBtns;
    }

    function renderBody() {
      const tab = activeTab();
      if (!tab) {
        bodyEl.innerHTML = '<div class="fp-empty">未打开任何文件</div>';
        return;
      }
      if (tab.loading && tab.text == null && !tab.url) {
        bodyEl.innerHTML = '<div class="fp-empty">文档加载中…</div>';
        return;
      }
      if (tab.error) {
        bodyEl.innerHTML = `<div class="fp-empty"><div>${escapeHtml(tab.error)}</div>`
          + `<button type="button" class="fp-btn" data-tfp-act="reload">${ICONS.reload}<span>重试</span></button></div>`;
        return;
      }
      const mode = currentMode(tab);
      const staleNotice = tab.dirty && tab.stale
        ? `<div class="fp-notice tw-fp-stale-notice">文件已在磁盘上更新，当前保留你的未保存修改。<button type="button" class="fp-link" data-tfp-act="reload-force">重新读取覆盖</button></div>`
        : "";
      const openerCopy = defaultOpenerCopy(tab);
      const truncNotice = tab.truncated
        ? `<div class="fp-notice">文件较大，只显示前 2 MB。<button type="button" class="fp-link" data-tfp-act="open" data-tip="${escapeHtml(openerCopy.tip)}">${escapeHtml(openerCopy.truncated)}</button></div>`
        : "";
      const notice = staleNotice + truncNotice;
      const bust = `v=${encodeURIComponent(String(tab.mtimeMs || 0))}&r=${tab.version}`;
      const mediaUrl = withCacheBust(tab.url, bust);

      switch (tab.kind) {
        case "image": {
          bodyEl.innerHTML = notice
            + `<div class="fp-scroll fp-media fp-image${tab.zoom ? "" : " fit"}">`
            + `<img src="${mediaUrl}" alt="${escapeHtml(tab.name)}" crossorigin="anonymous" draggable="false"></div>`;
          const box = bodyEl.querySelector(".fp-image");
          const img = box?.querySelector("img");
          if (box && img) {
            applyImageZoom(tab, box, img);
            img.addEventListener("load", () => {
              if (tab.zoom) applyImageZoom(tab, box, img);
            }, { once: true });
            img.addEventListener("error", () => {
              const imgOpener = defaultOpenerCopy(tab);
              bodyEl.innerHTML = `<div class="fp-empty">`
                + `<div class="fp-empty-title">${escapeHtml(tab.name)}</div>`
                + `<div>无法显示这张图片</div>`
                + `<div class="fp-empty-actions">`
                + `<button type="button" class="fp-btn" data-tfp-act="reload">${ICONS.reload}<span>重试</span></button>`
                + `<button type="button" class="fp-btn" data-tfp-act="open" data-tip="${escapeHtml(imgOpener.tip)}">${ICONS.open}<span data-tfp-open-label>${escapeHtml(imgOpener.button)}</span></button>`
                + `<button type="button" class="fp-btn" data-tfp-act="open-with"><span>选择其他应用…</span></button>`
                + `</div></div>`;
            }, { once: true });
          }
          return;
        }
        case "pdf":
          bodyEl.innerHTML = `<iframe class="fp-frame" title="PDF 预览：${escapeHtml(tab.name)}" src="${withCacheBust(tab.url, bust)}#navpanes=0&view=FitH"></iframe>`;
          return;
        case "video":
          bodyEl.innerHTML = `<div class="fp-scroll fp-media"><video controls preload="metadata" src="${withCacheBust(tab.url, bust)}"></video></div>`;
          return;
        case "audio":
          bodyEl.innerHTML = `<div class="fp-scroll fp-media"><audio controls preload="metadata" src="${withCacheBust(tab.url, bust)}"></audio></div>`;
          return;
        case "office":
        case "binary":
        case "too-large":
          bodyEl.innerHTML = `<div class="fp-empty"><div class="fp-empty-title">${escapeHtml(tab.name)}</div>`
            + `<div>${tab.kind === "office" ? "Office 文档暂不支持在侧栏预览" : tab.kind === "too-large" ? "文件过大，无法在侧栏预览" : "该格式文件暂时无法预览"}（${formatSize(tab.size)}）</div>`
            + `<div class="fp-empty-actions">`
            + `<button type="button" class="fp-btn" data-tfp-act="open" data-tip="${escapeHtml(openerCopy.tip)}">${ICONS.open}<span data-tfp-open-label>${escapeHtml(openerCopy.button)}</span></button>`
            + `<button type="button" class="fp-btn" data-tfp-act="open-with"><span>选择其他应用…</span></button>`
            + `</div></div>`;
          return;
        default:
          break;
      }

      if (tab.kind === "html" && mode === "preview") {
        const htmlBust = `${bust}${tab.scripts ? "&scripts=1" : ""}`;
        bodyEl.innerHTML = notice
          + `<iframe class="fp-frame fp-html" title="HTML 文档预览" sandbox="${tab.scripts ? "allow-scripts" : ""}" `
          + `src="${withCacheBust(tab.url, htmlBust)}"></iframe>`;
        return;
      }
      if (tab.kind === "markdown" && mode === "preview") {
        const rendered = typeof Markdown !== "undefined" && typeof Markdown.render === "function"
          ? Markdown.render(currentText(tab))
          : `<pre>${escapeHtml(currentText(tab))}</pre>`;
        bodyEl.innerHTML = notice + `<div class="fp-scroll"><article class="md fp-markdown">${rendered}</article></div>`;
        return;
      }
      if (tab.kind === "csv" && mode === "preview") {
        bodyEl.innerHTML = notice + `<div class="fp-scroll">${csvTableHtml(currentText(tab), tab.ext === "tsv" ? "\t" : ",")}</div>`;
        return;
      }

      const caption = tab.base == null ? ""
        : diffLayout === "split"
          ? '<div class="fp-diff-head"><span>上次提交（HEAD）</span><span>工作区 · 可编辑</span></div>'
          : '<div class="fp-diff-head single"><span>对比上次提交（HEAD）</span></div>';
      const loading = tab.view ? "" : '<div class="fp-notice" role="status">正在加载编辑器…</div>';
      bodyEl.innerHTML = notice + caption + `<div class="fp-editor">${loading}</div>`;
      mountEditor(tab, bodyEl.querySelector(".fp-editor"));
    }

    function render({ keepScroll = false } = {}) {
      renderTabs();
      renderHead();
      const scroller = bodyEl.querySelector(".fp-scroll");
      const scrollTop = keepScroll && scroller ? scroller.scrollTop : 0;
      renderBody();
      if (keepScroll) {
        const next = bodyEl.querySelector(".fp-scroll");
        if (next) next.scrollTop = scrollTop;
      }
    }

    async function save(tab) {
      const api = getApi();
      if (!tab || !tab.view || !tab.dirty || !api || typeof api.previewWrite !== "function") return;
      const text = tab.eol === "\r\n"
        ? tab.view.state.doc.toString().replace(/\n/g, "\r\n")
        : tab.view.state.doc.toString();
      const result = await api.previewWrite(tab.token, text, tab.mtimeMs);
      if (!result || !result.ok) {
        if (result && result.conflict) {
          tab.stale = true;
          renderHead();
          renderBody();
        }
        toast((result && result.error) || "保存失败", "error");
        return;
      }
      tab.dirty = false;
      tab.stale = false;
      tab.confirmDiscard = false;
      tab.confirmClose = false;
      tab.text = text;
      tab.mtimeMs = result.mtimeMs;
      tab.size = result.size;
      renderTabs();
      renderHead();
      if (bodyEl.querySelector(".tw-fp-stale-notice")) renderBody();
      toast("已保存", "info", 1500);
      onFileSaved(tab.resolved);
    }

    async function reload(tab, { silent = false } = {}) {
      const api = getApi();
      if (!tab || !api || typeof api.previewRead !== "function") return;
      tab.loading = !silent;
      if (!silent) render();
      let result = await api.previewRead(tab.token);
      // 若令牌在主进程侧已失效（例如被清理或过期），按原路径自动重新注册令牌后再读取
      if ((!result || (!result.ok && result.exists !== false)) && tab.resolved && typeof api.previewFile === "function") {
        const reopened = await api.previewFile(tab.resolved, "", "");
        if (reopened && reopened.ok && reopened.token) {
          const oldToken = tab.token;
          tab.token = reopened.token;
          if (activeToken === oldToken) activeToken = reopened.token;
          result = reopened;
        }
      }
      tab.loading = false;
      if (!tabs.includes(tab)) return;
      if (!result || !result.ok) {
        tab.error = (result && result.error) || "读取失败";
        tab.missing = !!(result && result.exists === false);
      } else {
        Object.assign(tab, fromResult(result));
        tab.version += 1;
        syncEditorDoc(tab);
        tab.dirty = false;
        tab.stale = false;
        tab.confirmDiscard = false;
        tab.confirmClose = false;
        tab.basePromise = null;
      }
      if (tab.token === activeToken) {
        render({ keepScroll: true });
        refreshDefaultOpener(tab);
      } else {
        renderTabs();
      }
    }

    async function open({ path, cwd = "", context = "", line = null, base, displayPath, source = false, silentNotFound = false } = {}) {
      const api = getApi();
      if (!path || !api || typeof api.previewFile !== "function") return false;
      const result = await api.previewFile(path, cwd, context);
      if (!result || !result.ok) {
        if (result && result.isDir) return false;
        if (result && result.exists === false) {
          if (!silentNotFound) {
            toast(result.ambiguous ? "路径对应多个文件，请使用更完整的路径" : "文件不存在，可能已被移动或删除", "warning");
          }
          return null;
        }
        toast((result && result.error) || "无法预览该文件", "error");
        return null;
      }
      const existing = tabs.find((tab) => tab.token === result.token);
      const tab = existing || { token: result.token, mode: null, base: null, wrap: true, scripts: false, version: 0 };
      if (!tab.dirty) {
        Object.assign(tab, fromResult(result));
        tab.version += 1;
        syncEditorDoc(tab);
        tab.baseFixed = base !== undefined;
        if (tab.baseFixed) setBase(tab, base);
        tab.basePromise = null;
      }
      tab.displayPath = displayPath || formatRelPath(result.resolved, cwd);
      const parsedLine = line && Number.isFinite(Number(line)) ? Number(line) : (result.line || null);
      tab.line = parsedLine;
      tab.jumpPending = !!tab.line;
      if (source || tab.line) tab.mode = "source";
      if (!existing) {
        const index = tabs.findIndex((item) => item.token === activeToken);
        tabs.splice(index < 0 ? tabs.length : index + 1, 0, tab);
      }
      activeToken = tab.token;
      render();
      refreshDefaultOpener(tab);
      if (visible) startPolling();
      onStateChange({ reason: "open", tab });
      return true;
    }

    function closeTab(token) {
      const index = tabs.findIndex((tab) => tab.token === token);
      if (index < 0) return;
      if (tabs[index].dirty && !tabs[index].confirmClose) {
        tabs[index].confirmClose = true;
        toast("有未保存的修改，再点一次关闭将丢弃它们", "warning");
        return;
      }
      const [removed] = tabs.splice(index, 1);
      destroyEditor(removed);
      const api = getApi();
      if (api && typeof api.previewRelease === "function" && canReleaseToken(removed.token)) {
        api.previewRelease(removed.token).catch(() => {});
      }
      if (activeToken === token) {
        const next = tabs[Math.min(index, tabs.length - 1)];
        activeToken = next ? next.token : null;
      }
      if (!tabs.length) {
        stopPolling();
        onStateChange({ reason: "empty" });
        onBackToTree();
        return;
      }
      render();
      refreshDefaultOpener(activeTab());
      onStateChange({ reason: "close" });
    }

    function startPolling() {
      stopPolling();
      if (!tabs.length) return;
      pollTimer = setInterval(pollActive, POLL_MS);
    }

    function stopPolling() {
      if (pollTimer) clearInterval(pollTimer);
      pollTimer = null;
    }

    async function pollActive() {
      const api = getApi();
      const tab = activeTab();
      if (!visible || !tab || pollBusy || document.hidden || tab.loading || !api || typeof api.previewStat !== "function") return;
      pollBusy = true;
      try {
        const info = await api.previewStat(tab.token);
        if (!tabs.includes(tab)) return;
        if (!info || !info.ok) {
          if (!tab.dirty && tab.resolved) await reload(tab, { silent: true });
          return;
        }
        if (!info.exists) {
          if (!tab.missing) {
            tab.missing = true;
            if (!tab.dirty) {
              tab.error = "文件不存在，可能已被移动或删除";
              render();
            } else {
              renderHead();
            }
          }
          return;
        }
        const changed = tab.missing || info.mtimeMs !== tab.mtimeMs || info.size !== tab.size;
        if (!changed) return;
        if (tab.dirty) {
          if (!tab.stale) {
            tab.stale = true;
            renderHead();
            renderBody();
          }
          return;
        }
        await reload(tab, { silent: true });
      } finally {
        pollBusy = false;
      }
    }

    async function runAction(act, tab) {
      const api = getApi();
      if (!tab) return;
      try {
        if (act === "reload") {
          if (tab.dirty && !tab.confirmDiscard) {
            tab.confirmDiscard = true;
            toast("有未保存的修改，再点一次重新读取将丢弃它们", "warning");
            return;
          }
          tab.confirmDiscard = false;
          return reload(tab);
        }
        if (act === "reload-force") {
          return reload(tab);
        }
        if (act === "save") return save(tab);
        if (act === "next-change" || act === "prev-change") {
          if (!tab.view || !window.PiEditor) return;
          const command = act === "next-change" ? window.PiEditor.goToNextChunk : window.PiEditor.goToPreviousChunk;
          if (!command({ state: tab.view.state, dispatch: (tr) => tab.view.dispatch(tr) })) {
            toast("没有更多改动", "info", 1500);
          }
          return;
        }
        if (act === "wrap") {
          tab.wrap = !tab.wrap;
          if (tab.view && window.PiEditor) {
            const wrapExt = tab.wrap ? window.PiEditor.EditorView.lineWrapping : [];
            tab.view.dispatch({ effects: tab.compartments.wrap.reconfigure(wrapExt) });
            if (tab.merge && tab.compartments.wrapA) {
              tab.merge.a.dispatch({ effects: tab.compartments.wrapA.reconfigure(wrapExt) });
            }
          }
          return renderHead();
        }
        if (act === "scripts") {
          tab.scripts = !tab.scripts;
          return render();
        }
        if (act === "copy") {
          const result = await api?.copyPath?.(tab.resolved);
          if (result && result.ok) toast("已复制绝对路径", "info", 1500);
          else toast((result && result.error) || "复制失败", "error");
          return;
        }
        if (act === "reveal") {
          const result = await api?.revealPath?.(tab.resolved);
          if (!result || !result.ok) toast((result && result.error) || "文件不存在，可能已被移动或删除", "error");
          return;
        }
        if (act === "open") {
          const result = await api?.openPath?.(tab.resolved, "", "");
          if (!result || !result.ok) toast((result && result.error) || "打开失败，请重试", "error");
          return;
        }
        if (act === "open-with") {
          const result = await api?.openPathWith?.(tab.resolved);
          if (result && result.cancelled) return;
          if (!result || !result.ok) toast((result && result.error) || "打开失败，请重试", "error");
        }
      } catch (error) {
        toast((error && error.message) || "操作失败", "error");
      }
    }

    tabsEl.addEventListener("click", (event) => {
      if (event.target.closest("[data-tfp-back]")) {
        onBackToTree();
        return;
      }
      const closeBtn = event.target.closest("[data-tfp-close]");
      if (closeBtn) {
        event.stopPropagation();
        closeTab(closeBtn.dataset.tfpClose);
        return;
      }
      const tabEl = event.target.closest("[data-tfp-tab]");
      if (!tabEl || tabEl.dataset.tfpTab === activeToken) return;
      activeToken = tabEl.dataset.tfpTab;
      render();
      refreshDefaultOpener(activeTab());
      pollActive();
    });

    tabsEl.addEventListener("auxclick", (event) => {
      const tabEl = event.target.closest("[data-tfp-tab]");
      if (event.button === 1 && tabEl) {
        event.preventDefault();
        closeTab(tabEl.dataset.tfpTab);
      }
    });

    headEl.addEventListener("click", (event) => {
      const tab = activeTab();
      if (!tab) return;
      if (event.target.closest("[data-image-preview]")) return;
      const layoutBtn = event.target.closest("[data-tfp-layout]");
      if (layoutBtn) {
        setDiffLayout(layoutBtn.dataset.tfpLayout);
        return;
      }
      const modeBtn = event.target.closest("[data-tfp-mode]");
      if (modeBtn) {
        if (modeBtn.dataset.tfpMode !== currentMode(tab)) {
          tab.mode = modeBtn.dataset.tfpMode;
          render();
        }
        return;
      }
      const act = event.target.closest("[data-tfp-act]")?.dataset.tfpAct;
      if (act) runAction(act, tab);
    });

    bodyEl.addEventListener("click", (event) => {
      const tab = activeTab();
      if (!tab) return;
      const act = event.target.closest("[data-tfp-act]")?.dataset.tfpAct;
      if (act) {
        runAction(act, tab);
        return;
      }
      if (tab.kind === "image" && event.target.closest(".fp-image")) {
        const box = bodyEl.querySelector(".fp-image");
        const img = box?.querySelector("img");
        if (box && img) {
          tab.zoom = tab.zoom ? 0 : 1;
          applyImageZoom(tab, box, img);
        }
        return;
      }
      const fileChip = event.target.closest(".fp-markdown [data-file-path]");
      if (fileChip) {
        event.preventDefault();
        const rawPath = fileChip.dataset.filePath || "";
        if (rawPath) {
          const baseDir = tab.resolved.replace(/[\\/][^\\/]*$/, "");
          open({ path: rawPath, cwd: baseDir });
        }
        return;
      }
      const link = event.target.closest(".fp-markdown a[href]");
      if (link) {
        event.preventDefault();
        const href = link.getAttribute("href") || "";
        if (/^https?:/i.test(href)) {
          getApi()?.openExternal?.(href);
        } else if (href && !href.startsWith("#")) {
          const baseDir = tab.resolved.replace(/[\\/][^\\/]*$/, "");
          open({ path: decodeURIComponent(href.replace(/#.*$/, "")), cwd: baseDir });
        }
      }
    });

    bodyEl.addEventListener("dblclick", (event) => {
      const tab = activeTab();
      if (!tab || tab.kind !== "image" || !event.target.closest(".fp-image")) return;
      const lightboxBtn = headEl.querySelector("[data-image-preview]");
      if (lightboxBtn) lightboxBtn.click();
    });

    bodyEl.addEventListener("wheel", (event) => {
      const tab = activeTab();
      if (!tab || tab.kind !== "image" || !(event.ctrlKey || event.metaKey)) return;
      event.preventDefault();
      const current = tab.zoom || 1;
      tab.zoom = Math.min(4, Math.max(0.25, current * (event.deltaY < 0 ? 1.15 : 1 / 1.15)));
      const img = bodyEl.querySelector(".fp-image img");
      const box = bodyEl.querySelector(".fp-image");
      if (img && box) {
        applyImageZoom(tab, box, img);
      }
    }, { passive: false });

    rootEl.addEventListener("keydown", (event) => {
      if ((event.ctrlKey || event.metaKey) && !event.shiftKey && event.key.toLowerCase() === "w" && activeToken) {
        event.preventDefault();
        event.stopPropagation();
        closeTab(activeToken);
      }
    });

    document.addEventListener("visibilitychange", () => {
      if (!document.hidden && visible && tabs.length) pollActive();
    });

    return {
      rootEl,
      open,
      closeTab,
      closeActiveTab: () => { if (activeToken) closeTab(activeToken); },
      hasTabs: () => tabs.length > 0,
      getTabCount: () => tabs.length,
      hasToken: (token) => tabs.some((tab) => tab.token === token),
      activeTab,
      mount(container) {
        if (!container) return;
        if (rootEl.parentElement !== container) {
          container.replaceChildren(rootEl);
        }
        render();
      },
      setVisible(nextVisible) {
        visible = !!nextVisible;
        if (visible && tabs.length) {
          startPolling();
          pollActive();
        } else {
          stopPolling();
        }
      },
      syncTheme() {
        for (const tab of tabs) applyTheme(tab);
      },
      destroy() {
        stopPolling();
        const api = getApi();
        for (const tab of tabs) {
          destroyEditor(tab);
          if (api && typeof api.previewRelease === "function" && canReleaseToken(tab.token)) {
            api.previewRelease(tab.token).catch(() => {});
          }
        }
        tabs = [];
        activeToken = null;
      },
    };
  }

  return { createController };
})();
