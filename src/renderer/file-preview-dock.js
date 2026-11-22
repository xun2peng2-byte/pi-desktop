// 文件预览侧栏：借鉴 DSH 的文档预览面板（dsh-client-ui-sidebar-documentpreview）。
// 点击聊天里的文件引用、工具行或会话审阅中的文件，就在聊天右侧打开预览；多个文件以标签并排，
// 同一路径只开一个标签。代码带行号与轻量高亮，Markdown / CSV / HTML 可在预览与源码间切换，
// 图片、PDF、音视频与 HTML 经主进程的 pi-preview:// 只读加载。文件在磁盘上变化时自动刷新。
// 每个会话记住自己打开的标签；与 Artifact 侧栏互斥，打开一个就收起另一个。
"use strict";

/* global PiTooltip, Markdown, escapeHtml, toast, state */

window.FilePreviewDock = (() => {
  const WIDTH_KEY = "piDesktop.filePreviewWidth";
  const MIN_WIDTH = 320;
  const MIN_CHAT_WIDTH = 380;
  const POLL_MS = 1500;
  const LINE_LIMIT = 20000;
  const HIGHLIGHT_LIMIT = 600 * 1024;
  const CSV_ROW_LIMIT = 2000;

  let ctx = null;
  let dock = null;
  let tabsEl = null;
  let headEl = null;
  let bodyEl = null;
  let isOpen = false;
  let width = 0;
  let sessionFile = null;
  let tabs = []; // { token, name, resolved, kind, ext, text, truncated, url, size, mtimeMs, mode, wrap, scripts, line, error, loading, version }
  let activeToken = null;
  let pollTimer = null;
  let pollBusy = false;
  const sessions = new Map(); // 会话文件 → { tabs, activeToken, open }

  const workspace = () => document.getElementById("session-workspace");
  const activeTab = () => tabs.find((tab) => tab.token === activeToken) || null;

  // -------------------------------------------------------------------------
  // 初始化 / 打开 / 关闭 / 宽度
  // -------------------------------------------------------------------------

  function init(context) {
    ctx = context;
    dock = document.getElementById("file-preview-dock");
    if (!dock) return;
    tabsEl = dock.querySelector(".fp-tabs");
    headEl = dock.querySelector(".fp-head");
    bodyEl = dock.querySelector(".fp-body");
    try {
      width = Number(localStorage.getItem(WIDTH_KEY)) || 0;
    } catch {
      width = 0;
    }
    bindResizer();
    tabsEl.addEventListener("click", onTabsClick);
    tabsEl.addEventListener("auxclick", (event) => {
      const tab = event.target.closest("[data-fp-tab]");
      if (event.button === 1 && tab) closeTab(tab.dataset.fpTab);
    });
    headEl.addEventListener("click", onHeadClick);
    bodyEl.addEventListener("click", onBodyClick);
    bodyEl.addEventListener("wheel", onBodyWheel, { passive: false });
    dock.addEventListener("keydown", (event) => {
      if ((event.ctrlKey || event.metaKey) && !event.shiftKey && event.key.toLowerCase() === "w" && activeToken) {
        event.preventDefault();
        closeTab(activeToken);
      }
    });
    window.addEventListener("resize", () => {
      if (isOpen) applyWidth(width);
    });
    // 工具行、本轮改动等处的「在侧栏预览」按钮：data-fp-open=路径，data-fp-cwd=相对路径的基准目录
    document.addEventListener("click", (event) => {
      const trigger = event.target.closest("[data-fp-open]");
      if (!trigger) return;
      event.preventDefault();
      event.stopPropagation();
      const target = { path: trigger.dataset.fpOpen, cwd: trigger.dataset.fpCwd || state.cwd || "" };
      open(target).then((opened) => {
        if (opened === false) ctx.api.openPath(target.path, target.cwd, "");
      });
    });
    // Ctrl+Alt+B：展开 / 收起预览侧栏（DSH 桌面端的右侧栏快捷键）
    document.addEventListener("keydown", (event) => {
      if (!PiPlatform.isModKey(event) || !event.altKey || event.shiftKey || event.code !== "KeyB") return;
      event.preventDefault();
      toggle();
    });
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden && isOpen) pollActive();
    });
  }

  function maxWidth() {
    const host = workspace();
    const inspector = document.getElementById("session-inspector");
    const inspectorWidth = inspector && !inspector.hidden ? inspector.getBoundingClientRect().width : 0;
    return Math.max(MIN_WIDTH, (host ? host.getBoundingClientRect().width : window.innerWidth) - inspectorWidth - MIN_CHAT_WIDTH);
  }

  function applyWidth(value) {
    const host = workspace();
    const fallback = Math.round((host ? host.getBoundingClientRect().width : window.innerWidth) * 0.45);
    const next = Math.round(Math.min(maxWidth(), Math.max(MIN_WIDTH, value || fallback)));
    dock.style.setProperty("--file-preview-width", `${next}px`);
    return next;
  }

  function show() {
    if (!dock || isOpen) return;
    dock.hidden = false;
    isOpen = true;
    applyWidth(width);
    workspace()?.classList.add("has-file-preview");
    startPolling();
    if (typeof scheduleSessionInspectorRender === "function") scheduleSessionInspectorRender();
  }

  function close() {
    if (!dock || !isOpen) return;
    dock.hidden = true;
    isOpen = false;
    workspace()?.classList.remove("has-file-preview");
    stopPolling();
    remember();
    if (typeof scheduleSessionInspectorRender === "function") scheduleSessionInspectorRender();
  }

  function syncLayout() {
    if (isOpen) applyWidth(width);
  }

  function toggle() {
    if (isOpen) close();
    else if (tabs.length) {
      show();
      render();
    } else toast("还没有打开的文件预览：点击聊天里的文件即可预览", "info", 3000);
  }

  function bindResizer() {
    const handle = dock.querySelector(".fp-resizer");
    handle.addEventListener("pointerdown", (event) => {
      event.preventDefault();
      handle.setPointerCapture(event.pointerId);
      const right = dock.getBoundingClientRect().right;
      document.body.classList.add("col-resizing-dock");
      handle.classList.add("dragging");
      const move = (moveEvent) => {
        width = applyWidth(right - moveEvent.clientX);
      };
      const up = () => {
        handle.removeEventListener("pointermove", move);
        handle.removeEventListener("pointerup", up);
        handle.removeEventListener("pointercancel", up);
        document.body.classList.remove("col-resizing-dock");
        handle.classList.remove("dragging");
        try {
          localStorage.setItem(WIDTH_KEY, String(width));
        } catch {
          // 隐私模式等场景忽略
        }
      };
      handle.addEventListener("pointermove", move);
      handle.addEventListener("pointerup", up);
      handle.addEventListener("pointercancel", up);
    });
    handle.addEventListener("dblclick", () => {
      width = applyWidth(0);
      try {
        localStorage.removeItem(WIDTH_KEY);
      } catch {
        // ignore
      }
    });
  }

  // -------------------------------------------------------------------------
  // 打开文件 / 标签
  // -------------------------------------------------------------------------

  /**
   * 预览一个文件。target 可以是已解析的绝对路径（resolved），也可以是聊天里的原始路径 + 会话目录 + 上下文。
   * 返回 false 表示没有在侧栏打开（目录、不存在等），调用方可以退回系统打开。
   */
  async function open({ path, cwd = "", context = "", line = null } = {}) {
    if (!dock || !path) return false;
    const result = await ctx.api.previewFile(path, cwd, context);
    if (!result || !result.ok) {
      if (result && result.isDir) return false;
      if (result && result.exists === false) {
        toast(result.ambiguous ? "路径对应多个文件，请使用更完整的路径" : "文件不存在，可能已被移动或删除", "warning");
        return null;
      }
      toast((result && result.error) || "无法预览该文件", "error");
      return null;
    }
    const existing = tabs.find((tab) => tab.token === result.token);
    const tab = existing || { token: result.token, mode: null, wrap: true, scripts: false, version: 0 };
    Object.assign(tab, fromResult(result));
    tab.line = line || result.line || null;
    tab.jumpPending = !!tab.line;
    if (!existing) {
      const index = tabs.findIndex((item) => item.token === activeToken);
      tabs.splice(index < 0 ? tabs.length : index + 1, 0, tab);
    }
    activeToken = tab.token;
    // 与 Artifact 侧栏互斥：用户打开预览时收起 Artifact
    if (window.ArtifactDock && ArtifactDock.isOpen()) ArtifactDock.close();
    show();
    render();
    remember();
    return true;
  }

  function fromResult(result) {
    return {
      name: result.name,
      resolved: result.resolved,
      kind: result.kind,
      ext: result.ext,
      text: typeof result.text === "string" ? result.text : null,
      truncated: !!result.truncated,
      url: result.url,
      size: result.size,
      mtimeMs: result.mtimeMs,
      error: null,
      missing: false,
      stale: false,
    };
  }

  function closeTab(token) {
    const index = tabs.findIndex((tab) => tab.token === token);
    if (index < 0) return;
    const [removed] = tabs.splice(index, 1);
    // 其他会话也可能开着同一文件：只有都不用了才释放令牌
    const usedElsewhere = [...sessions.entries()].some(([file, saved]) =>
      file !== sessionFile && saved.tabs.some((tab) => tab.token === removed.token));
    if (!usedElsewhere) ctx.api.previewRelease(removed.token);
    if (activeToken === token) {
      const next = tabs[Math.min(index, tabs.length - 1)];
      activeToken = next ? next.token : null;
    }
    if (!tabs.length) close();
    else render();
    remember();
  }

  async function reload(tab, { silent = false } = {}) {
    if (!tab) return;
    tab.loading = !silent;
    if (!silent) render();
    const result = await ctx.api.previewRead(tab.token);
    tab.loading = false;
    if (!tabs.includes(tab)) return;
    if (!result || !result.ok) {
      tab.error = (result && result.error) || "读取失败";
      tab.missing = !!(result && result.exists === false);
    } else {
      Object.assign(tab, fromResult(result));
      tab.version += 1;
    }
    if (tab.token === activeToken) render({ keepScroll: true });
  }

  // -------------------------------------------------------------------------
  // 自动刷新：轮询当前标签的修改时间
  // -------------------------------------------------------------------------

  function startPolling() {
    stopPolling();
    pollTimer = setInterval(pollActive, POLL_MS);
  }

  function stopPolling() {
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = null;
  }

  async function pollActive() {
    const tab = activeTab();
    if (!isOpen || !tab || pollBusy || document.hidden || tab.loading) return;
    pollBusy = true;
    try {
      const info = await ctx.api.previewStat(tab.token);
      if (!info || !info.ok || !tabs.includes(tab)) return;
      if (!info.exists) {
        if (!tab.missing) {
          tab.missing = true;
          tab.error = "文件不存在，可能已被移动或删除";
          render();
        }
        return;
      }
      if (tab.missing || info.mtimeMs !== tab.mtimeMs || info.size !== tab.size) await reload(tab, { silent: true });
    } finally {
      pollBusy = false;
    }
  }

  // -------------------------------------------------------------------------
  // 会话切换
  // -------------------------------------------------------------------------

  function remember() {
    if (sessionFile) sessions.set(sessionFile, { tabs: tabs.slice(), activeToken, open: isOpen });
  }

  function syncSession(file) {
    if (!dock || file === sessionFile) return;
    remember();
    sessionFile = file || null;
    const saved = sessionFile ? sessions.get(sessionFile) : null;
    tabs = saved ? saved.tabs.slice() : [];
    activeToken = saved ? saved.activeToken : null;
    if (saved && saved.open && tabs.length) {
      show();
      render();
      const tab = activeTab();
      if (tab) reload(tab, { silent: true });
    } else {
      dock.hidden = true;
      isOpen = false;
      workspace()?.classList.remove("has-file-preview");
      stopPolling();
    }
  }

  // -------------------------------------------------------------------------
  // 渲染
  // -------------------------------------------------------------------------

  const ICONS = {
    close: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8"/></svg>',
    reload: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M13 8a5 5 0 11-1.6-3.7"/><path d="M13 2.5v3h-3"/></svg>',
    open: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M9 2.5h4.5V7M13.3 2.7L7.5 8.5"/><path d="M11.5 9.5v3a1 1 0 01-1 1h-7a1 1 0 01-1-1v-7a1 1 0 011-1h3"/></svg>',
    reveal: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2 4.5a1 1 0 011-1h3l1.5 1.5H13a1 1 0 011 1V12a1 1 0 01-1 1H3a1 1 0 01-1-1z"/></svg>',
    copy: '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="5.5" y="5.5" width="8" height="8" rx="1.5"/><path d="M10.5 5.5V3.5a1 1 0 00-1-1h-6a1 1 0 00-1 1v6a1 1 0 001 1h2"/></svg>',
    wrap: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2.5 4h11M2.5 8h9a2 2 0 010 4H8.5"/><path d="M10 10.5L8.5 12 10 13.5M2.5 12h3"/></svg>',
    collapse: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M6 3.5L10.5 8 6 12.5"/></svg>',
  };

  function render({ keepScroll = false } = {}) {
    if (!dock) return;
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

  function renderTabs() {
    tabsEl.innerHTML =
      '<div class="fp-tab-list" role="tablist" aria-label="预览中的文件">' +
      tabs.map((tab) => {
        const active = tab.token === activeToken;
        return `<div class="fp-tab${active ? " active" : ""}${tab.missing ? " missing" : ""}" data-fp-tab="${tab.token}" role="tab" aria-selected="${active}" tabindex="${active ? 0 : -1}" data-tip="${escapeHtml(tab.resolved)}">` +
          `<span class="fp-tab-name">${escapeHtml(tab.name)}</span>` +
          `<button type="button" class="fp-tab-close" data-fp-close="${tab.token}" aria-label="关闭 ${escapeHtml(tab.name)}" data-tip="关闭（Ctrl+W）">${ICONS.close}</button></div>`;
      }).join("") +
      "</div>" +
      `<button type="button" class="fp-icon" data-fp-act="collapse" aria-label="收起预览侧栏" data-tip="收起预览侧栏（Ctrl+Alt+B）">${ICONS.collapse}</button>`;
    const active = tabsEl.querySelector(".fp-tab.active");
    if (active) active.scrollIntoView({ block: "nearest", inline: "nearest" });
  }

  function modeOptions(tab) {
    if (tab.text == null) return [];
    if (tab.kind === "markdown") return [["preview", "预览"], ["source", "源码"]];
    if (tab.kind === "csv") return [["preview", "表格"], ["source", "源码"]];
    if (tab.kind === "html") return [["preview", "预览"], ["source", "源码"]];
    return [];
  }

  function currentMode(tab) {
    const options = modeOptions(tab);
    if (!options.length) return "source";
    return options.some(([value]) => value === tab.mode) ? tab.mode : options[0][0];
  }

  function renderHead() {
    const tab = activeTab();
    if (!tab) {
      headEl.innerHTML = "";
      return;
    }
    const mode = currentMode(tab);
    const options = modeOptions(tab);
    const segmented = options.length
      ? `<div class="fp-seg" role="group" aria-label="打开方式">${options.map(([value, label]) =>
        `<button type="button" class="${value === mode ? "active" : ""}" data-fp-mode="${value}" aria-pressed="${value === mode}">${label}</button>`).join("")}</div>`
      : "";
    const showsSource = tab.text != null && mode === "source";
    const wrap = showsSource
      ? `<button type="button" class="fp-icon${tab.wrap ? " on" : ""}" data-fp-act="wrap" aria-pressed="${tab.wrap}" aria-label="自动换行" data-tip="${tab.wrap ? "取消换行" : "自动换行"}">${ICONS.wrap}</button>`
      : "";
    const scripts = tab.kind === "html" && mode === "preview"
      ? `<button type="button" class="fp-chip${tab.scripts ? " on" : ""}" data-fp-act="scripts" aria-pressed="${tab.scripts}" data-tip="${tab.scripts ? "关闭页面脚本" : "允许页面运行脚本（仍在沙箱中，不能联网或访问应用）"}">脚本</button>`
      : "";
    headEl.innerHTML =
      `<div class="fp-path" data-tip="${escapeHtml(tab.resolved)}"><span>${escapeHtml(tab.resolved)}</span></div>` +
      segmented + scripts + wrap +
      `<button type="button" class="fp-icon" data-fp-act="reload" aria-label="重新读取文件" data-tip="重新读取文件">${ICONS.reload}</button>` +
      `<button type="button" class="fp-icon" data-fp-act="copy" aria-label="复制绝对路径" data-tip="复制绝对路径">${ICONS.copy}</button>` +
      `<button type="button" class="fp-icon" data-fp-act="reveal" aria-label="显示文件位置" data-tip="显示文件位置">${ICONS.reveal}</button>` +
      `<button type="button" class="fp-btn" data-fp-act="open" data-tip="用默认应用打开">${ICONS.open}<span>打开</span></button>`;
  }

  function renderBody() {
    const tab = activeTab();
    if (!tab) {
      bodyEl.innerHTML = "";
      return;
    }
    if (tab.loading && tab.text == null && !tab.url) {
      bodyEl.innerHTML = '<div class="fp-empty">文档渲染中…</div>';
      return;
    }
    if (tab.error) {
      bodyEl.innerHTML = `<div class="fp-empty"><div>${escapeHtml(tab.error)}</div>` +
        `<button type="button" class="fp-btn" data-fp-act="reload">${ICONS.reload}<span>重试</span></button></div>`;
      return;
    }
    const mode = currentMode(tab);
    const notice = tab.truncated
      ? `<div class="fp-notice">文件较大，只显示前 2 MB。<button type="button" class="fp-link" data-fp-act="open">用默认应用打开完整文件</button></div>`
      : "";
    const bust = `v=${encodeURIComponent(String(tab.mtimeMs || 0))}`;
    switch (tab.kind) {
      case "image":
        bodyEl.innerHTML = `<div class="fp-scroll fp-media fp-image${tab.zoom ? "" : " fit"}" data-tip="${tab.zoom ? "点击适应宽度" : "点击查看原始大小，Ctrl+滚轮缩放"}">` +
          `<img src="${tab.url}?${bust}" alt="${escapeHtml(tab.name)}" draggable="false" style="${tab.zoom ? `width:${Math.round(tab.zoom * 100)}%` : ""}"></div>`;
        bodyEl.querySelector("img").addEventListener("error", () => {
          bodyEl.innerHTML = '<div class="fp-empty">无法显示这张图片</div>';
        }, { once: true });
        return;
      case "pdf":
        bodyEl.innerHTML = `<iframe class="fp-frame" title="PDF 预览：${escapeHtml(tab.name)}" src="${tab.url}?${bust}#navpanes=0&view=FitH"></iframe>`;
        return;
      case "video":
        bodyEl.innerHTML = `<div class="fp-scroll fp-media"><video controls preload="metadata" src="${tab.url}?${bust}"></video></div>`;
        return;
      case "audio":
        bodyEl.innerHTML = `<div class="fp-scroll fp-media"><audio controls preload="metadata" src="${tab.url}?${bust}"></audio></div>`;
        return;
      case "office":
      case "binary":
      case "too-large":
        bodyEl.innerHTML = `<div class="fp-empty"><div class="fp-empty-title">${escapeHtml(tab.name)}</div>` +
          `<div>${tab.kind === "office" ? "Office 文档暂不支持在侧栏预览" : tab.kind === "too-large" ? "文件过大，无法在侧栏预览" : "该格式文件暂时无法预览"}（${formatSize(tab.size)}）</div>` +
          `<button type="button" class="fp-btn" data-fp-act="open">${ICONS.open}<span>用默认应用打开</span></button></div>`;
        return;
      default:
        break;
    }
    if (tab.kind === "html" && mode === "preview") {
      // 沙箱 iframe：不给 allow-same-origin，页面拿不到宿主与其他来源；脚本另需开关，CSP 由主进程按开关下发
      bodyEl.innerHTML = notice + `<iframe class="fp-frame fp-html" title="HTML 文档预览" sandbox="${tab.scripts ? "allow-scripts" : ""}" ` +
        `src="${tab.url}?${bust}${tab.scripts ? "&scripts=1" : ""}"></iframe>`;
      return;
    }
    if (tab.kind === "markdown" && mode === "preview") {
      bodyEl.innerHTML = notice + `<div class="fp-scroll"><article class="md fp-markdown">${Markdown.render(tab.text)}</article></div>`;
      return;
    }
    if (tab.kind === "csv" && mode === "preview") {
      bodyEl.innerHTML = notice + `<div class="fp-scroll">${csvTableHtml(tab.text, tab.ext === "tsv" ? "\t" : ",")}</div>`;
      return;
    }
    bodyEl.innerHTML = notice + `<div class="fp-scroll">${codeHtml(tab)}</div>`;
    if (tab.jumpPending && tab.line) {
      tab.jumpPending = false;
      const lineEl = bodyEl.querySelector(`[data-line="${tab.line}"]`);
      if (lineEl) {
        lineEl.classList.add("target");
        lineEl.scrollIntoView({ block: "center" });
      }
    }
  }

  function formatSize(bytes) {
    if (!Number.isFinite(bytes)) return "大小未知";
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  }

  function codeHtml(tab) {
    const text = tab.text || "";
    const lines = PreviewHighlight.lines(text, text.length <= HIGHLIGHT_LIMIT ? languageOf(tab) : null);
    const shown = tab.showAll ? lines : lines.slice(0, LINE_LIMIT);
    const rows = shown.map((html, index) =>
      `<div class="fp-line" data-line="${index + 1}"><span class="fp-ln">${index + 1}</span><span class="fp-lc">${html || " "}</span></div>`).join("");
    const more = lines.length > shown.length
      ? `<div class="fp-notice">已显示前 ${LINE_LIMIT} 行，共 ${lines.length} 行。<button type="button" class="fp-link" data-fp-act="show-all">加载全部</button></div>`
      : "";
    return `<div class="fp-code${tab.wrap ? " wrap" : ""}" style="--fp-gutter:${String(lines.length).length + 1}ch">${rows}</div>${more}`;
  }

  function languageOf(tab) {
    if (tab.kind === "markdown") return "markdown";
    if (tab.kind === "html") return "html";
    return tab.ext || (/^(dockerfile|makefile)$/i.test(tab.name) ? tab.name.toLowerCase() : "");
  }

  function parseDelimited(text, delimiter) {
    const rows = [];
    let row = [];
    let field = "";
    let quoted = false;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (quoted) {
        if (ch === '"' && text[i + 1] === '"') { field += '"'; i++; }
        else if (ch === '"') quoted = false;
        else field += ch;
        continue;
      }
      if (ch === '"' && field === "") quoted = true;
      else if (ch === delimiter) { row.push(field); field = ""; }
      else if (ch === "\n" || ch === "\r") {
        if (ch === "\r" && text[i + 1] === "\n") i++;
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
    return '<table class="fp-table"><thead><tr><th class="fp-rn"></th>' + head.map((value) => `<th>${cell(value)}</th>`).join("") + "</tr></thead><tbody>" +
      shown.map((row, index) => `<tr><td class="fp-rn">${index + 1}</td>${row.map((value) => `<td>${cell(value)}</td>`).join("")}</tr>`).join("") +
      "</tbody></table>" +
      (body.length > shown.length ? `<div class="fp-notice">只显示前 ${CSV_ROW_LIMIT} 行，切换到「源码」或用默认应用查看完整内容。</div>` : "");
  }

  // -------------------------------------------------------------------------
  // 交互
  // -------------------------------------------------------------------------

  function onTabsClick(event) {
    const closeBtn = event.target.closest("[data-fp-close]");
    if (closeBtn) {
      event.stopPropagation();
      closeTab(closeBtn.dataset.fpClose);
      return;
    }
    if (event.target.closest('[data-fp-act="collapse"]')) {
      close();
      return;
    }
    const tabEl = event.target.closest("[data-fp-tab]");
    if (!tabEl || tabEl.dataset.fpTab === activeToken) return;
    activeToken = tabEl.dataset.fpTab;
    render();
    remember();
    pollActive();
  }

  async function onHeadClick(event) {
    const tab = activeTab();
    if (!tab) return;
    const modeBtn = event.target.closest("[data-fp-mode]");
    if (modeBtn) {
      tab.mode = modeBtn.dataset.fpMode;
      render();
      return;
    }
    const act = event.target.closest("[data-fp-act]")?.dataset.fpAct;
    if (act) runAction(act, tab);
  }

  function onBodyClick(event) {
    const tab = activeTab();
    if (!tab) return;
    const act = event.target.closest("[data-fp-act]")?.dataset.fpAct;
    if (act) {
      runAction(act, tab);
      return;
    }
    if (tab.kind === "image" && event.target.closest(".fp-image")) {
      tab.zoom = tab.zoom ? 0 : 1;
      renderBody();
      return;
    }
    const link = event.target.closest(".fp-markdown a[href]");
    if (link) {
      event.preventDefault();
      const href = link.getAttribute("href") || "";
      if (/^https?:/i.test(href)) ctx.api.openExternal(href);
      else if (href && !href.startsWith("#")) {
        open({ path: decodeURIComponent(href.replace(/#.*$/, "")), cwd: tab.resolved.replace(/[\\/][^\\/]*$/, "") });
      }
    }
  }

  function onBodyWheel(event) {
    const tab = activeTab();
    if (!tab || tab.kind !== "image" || !(event.ctrlKey || event.metaKey)) return;
    event.preventDefault();
    const current = tab.zoom || 1;
    tab.zoom = Math.min(4, Math.max(0.25, current * (event.deltaY < 0 ? 1.15 : 1 / 1.15)));
    const img = bodyEl.querySelector(".fp-image img");
    const box = bodyEl.querySelector(".fp-image");
    if (img && box) {
      box.classList.remove("fit");
      img.style.width = `${Math.round(tab.zoom * 100)}%`;
    }
  }

  async function runAction(act, tab) {
    try {
      if (act === "reload") return reload(tab);
      if (act === "wrap") {
        tab.wrap = !tab.wrap;
        return render({ keepScroll: true });
      }
      if (act === "scripts") {
        tab.scripts = !tab.scripts;
        return render();
      }
      if (act === "show-all") {
        tab.showAll = true;
        return render({ keepScroll: true });
      }
      if (act === "copy") {
        const result = await ctx.api.copyPath(tab.resolved);
        if (result && result.ok) toast("已复制绝对路径");
        else toast((result && result.error) || "复制失败", "error");
        return;
      }
      if (act === "reveal") {
        const result = await ctx.api.revealPath(tab.resolved);
        if (!result || !result.ok) toast((result && result.error) || "文件不存在，可能已被移动或删除", "error");
        return;
      }
      if (act === "open") {
        const result = await ctx.api.openPath(tab.resolved, "", "");
        if (!result || !result.ok) toast((result && result.error) || "打开失败，请重试", "error");
      }
    } catch (error) {
      toast((error && error.message) || "操作失败", "error");
    }
  }

  return {
    init,
    open,
    close,
    toggle,
    syncSession,
    syncLayout,
    isOpen: () => isOpen,
    hasTabs: () => tabs.length > 0,
    tabCount: () => tabs.length,
  };
})();

// ---------------------------------------------------------------------------
// 轻量语法高亮：按语言族给注释、字符串、数字、关键字着色，逐行输出 HTML。
// 不追求完整语法，只为侧栏阅读；没有识别出的语言按纯文本显示。
// ---------------------------------------------------------------------------

const PreviewHighlight = (() => {
  const words = (text) => new Set(text.split(/\s+/).filter(Boolean));
  const C_LIKE = words("if else for while do switch case default break continue return function class extends new delete typeof instanceof in of " +
    "try catch finally throw const let var import export from as async await yield this super null undefined true false void static public private protected " +
    "interface implements enum type namespace module declare readonly abstract struct union typedef sizeof goto int long short char float double bool boolean " +
    "unsigned signed auto register extern volatile inline package fn impl trait mut pub use crate mod match loop where self Self dyn ref move unsafe " +
    "func go defer chan map range select fallthrough nil val fun object when is override open data sealed lateinit companion init get set");
  const PY = words("def class if elif else for while try except finally raise return yield import from as with pass break continue lambda global nonlocal " +
    "assert del in is not and or None True False async await match case self");
  const SH = words("if then else elif fi for while until do done case esac function in return local export readonly declare unset shift exit " +
    "echo cd source alias set trap true false");
  const PS = words("if else elseif foreach for while do switch function param return begin process end try catch finally throw " +
    "true false null");
  const SQL = words("select from where and or not insert into values update set delete create table view index drop alter add column primary key foreign " +
    "references join left right inner outer full on group by order having limit offset as distinct union all case when then else end null is in like between exists " +
    "with returning default constraint unique check desc asc begin commit rollback transaction");
  const RUBY = words("def class module if elsif else unless case when while until for in do end begin rescue ensure raise return yield self nil true false and or not require");
  const FAMILIES = {
    c: { keywords: C_LIKE, line: ["//"], block: [["/*", "*/"]], strings: ['"', "'", "`"] },
    py: { keywords: PY, line: ["#"], block: [], strings: ['"""', "'''", '"', "'"] },
    sh: { keywords: SH, line: ["#"], block: [], strings: ['"', "'"] },
    ps: { keywords: PS, line: ["#"], block: [["<#", "#>"]], strings: ['"', "'"], caseless: true },
    sql: { keywords: SQL, line: ["--"], block: [["/*", "*/"]], strings: ["'", '"'], caseless: true },
    ruby: { keywords: RUBY, line: ["#"], block: [], strings: ['"', "'"] },
    css: { keywords: words("important media import supports keyframes font-face from to"), line: [], block: [["/*", "*/"]], strings: ['"', "'"] },
    conf: { keywords: words("true false null yes no on off"), line: ["#", ";"], block: [], strings: ['"', "'"] },
    json: { keywords: words("true false null"), line: [], block: [], strings: ['"'], keys: true },
    markup: { keywords: new Set(), line: [], block: [["<!--", "-->"]], strings: [], markup: true },
  };
  const BY_EXT = {
    js: "c", mjs: "c", cjs: "c", jsx: "c", ts: "c", tsx: "c", mts: "c", cts: "c", java: "c", kt: "c", kts: "c", scala: "c", groovy: "c", gradle: "c",
    c: "c", h: "c", cc: "c", cpp: "c", cxx: "c", hpp: "c", hh: "c", cs: "c", go: "c", rs: "c", swift: "c", dart: "c", php: "c", m: "c", mm: "c", vue: "c", svelte: "c",
    py: "py", pyw: "py", pyi: "py", sh: "sh", bash: "sh", zsh: "sh", fish: "sh", dockerfile: "sh", makefile: "sh", mk: "sh",
    ps1: "ps", psm1: "ps", psd1: "ps", sql: "sql", rb: "ruby", rake: "ruby",
    css: "css", scss: "css", less: "css", sass: "css",
    toml: "conf", ini: "conf", cfg: "conf", conf: "conf", properties: "conf", env: "conf", yaml: "conf", yml: "conf",
    json: "json", jsonc: "json", json5: "json", jsonl: "json", ndjson: "json", lock: "json",
    html: "markup", htm: "markup", xml: "markup", svg: "markup", xhtml: "markup", plist: "markup", csproj: "markup",
  };

  const esc = (text) => text.replace(/[&<>"]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[ch]);

  function tokenize(text, family) {
    const tokens = [];
    const push = (cls, value) => {
      if (!value) return;
      const last = tokens[tokens.length - 1];
      if (last && last.cls === cls) last.text += value;
      else tokens.push({ cls, text: value });
    };
    let i = 0;
    const n = text.length;
    while (i < n) {
      const ch = text[i];
      // 块注释
      const block = family.block.find(([open]) => text.startsWith(open, i));
      if (block) {
        const end = text.indexOf(block[1], i + block[0].length);
        const stop = end < 0 ? n : end + block[1].length;
        push("c", text.slice(i, stop));
        i = stop;
        continue;
      }
      // 行注释（# 只在行首或空白后算注释，避免把 a#b 之类误伤）
      const line = family.line.find((open) => text.startsWith(open, i) && (open !== "#" || i === 0 || /\s/.test(text[i - 1])));
      if (line) {
        const end = text.indexOf("\n", i);
        const stop = end < 0 ? n : end;
        push("c", text.slice(i, stop));
        i = stop;
        continue;
      }
      if (family.markup && ch === "<") {
        const end = text.indexOf(">", i);
        const stop = end < 0 ? n : end + 1;
        const tag = text.slice(i, stop);
        const match = tag.match(/^(<\/?)([\w:.-]*)/);
        push("p", match ? match[1] : "<");
        if (match && match[2]) push("k", match[2]);
        const rest = tag.slice(match ? match[0].length : 1);
        const attr = /("[^"]*"|'[^']*')|([\w:.-]+)|([^"'\w:.-]+)/g;
        let part;
        while ((part = attr.exec(rest))) {
          if (part[1]) push("s", part[1]);
          else if (part[2]) push("a", part[2]);
          else push("p", part[3]);
        }
        i = stop;
        continue;
      }
      const quote = family.strings.find((open) => text.startsWith(open, i));
      if (quote) {
        let j = i + quote.length;
        while (j < n) {
          if (text[j] === "\\" && quote.length === 1) { j += 2; continue; }
          if (text.startsWith(quote, j)) { j += quote.length; break; }
          if (text[j] === "\n" && quote.length === 1 && quote !== "`") break;
          j++;
        }
        const value = text.slice(i, Math.min(j, n));
        // JSON 的键：引号字符串后紧跟冒号
        const isKey = family.keys && /^\s*:/.test(text.slice(j, j + 20));
        push(isKey ? "a" : "s", value);
        i = Math.min(j, n);
        continue;
      }
      if (/[0-9]/.test(ch) && (i === 0 || !/[\w$]/.test(text[i - 1]))) {
        const match = text.slice(i, i + 40).match(/^(0x[\da-f_]+|0b[01_]+|\d[\d_]*(\.\d[\d_]*)?(e[+-]?\d+)?)[a-z]*/i);
        if (match) {
          push("n", match[0]);
          i += match[0].length;
          continue;
        }
      }
      if (/[A-Za-z_$@]/.test(ch)) {
        const match = text.slice(i, i + 80).match(/^[@$]?[A-Za-z_$][\w$]*/);
        const word = match[0];
        const key = family.caseless ? word.toLowerCase() : word;
        if (family.keywords.has(key)) push("k", word);
        else if (text[i + word.length] === "(") push("f", word);
        else push("", word);
        i += word.length;
        continue;
      }
      push("", ch);
      i++;
    }
    return tokens;
  }

  /** 返回每一行的 HTML；跨行的注释、字符串在每行重新包一层 span。 */
  function lines(text, language) {
    const familyName = BY_EXT[String(language || "").toLowerCase()];
    if (language === "markdown" || !familyName) return text.split(/\r?\n/).map(esc);
    const out = [""];
    for (const token of tokenize(text.replace(/\r\n/g, "\n"), FAMILIES[familyName])) {
      const parts = token.text.split("\n");
      parts.forEach((part, index) => {
        if (index > 0) out.push("");
        if (!part) return;
        out[out.length - 1] += token.cls ? `<span class="tk-${token.cls}">${esc(part)}</span>` : esc(part);
      });
    }
    return out;
  }

  return { lines };
})();
