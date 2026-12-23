// 右侧栏的文件树与预览。选中文件后在同一栏打开标签。
// 源码用按需加载的 CodeMirror 6，有 git 基线时
// 默认并排对比（左边上次提交只读、右边工作区可编辑），可切到统一视图，Ctrl+S 保存；
// Markdown / CSV / HTML 可在预览与源码间切换，图片、PDF、音视频与 HTML 经 pi-preview:// 只读加载。
// 文件在磁盘上变化时自动刷新（有未保存修改时暂停）。
// 每个会话记住自己打开的标签；与 Artifact 侧栏互斥，打开一个就收起另一个。
"use strict";

/* global Markdown, escapeHtml, toast, state */

window.FilePreviewDock = (() => {
  const POLL_MS = 1500;
  const CSV_ROW_LIMIT = 2000;
  const EDITOR_RUNTIME = "../../assets/editor/pi-editor.js";
  const LAYOUT_KEY = "piDesktop.filePreviewDiffLayout";
  const TREE_ENTRY_LIMIT = 1000;
  const MAX_CACHED_SESSIONS = 12;

  let ctx = null;
  let dock = null;
  let tabsEl = null;
  let headEl = null;
  let pathEl = null;
  let fileMenu = null;
  let bodyEl = null;
  let paneEl = null;
  let isOpen = false;
  let sessionFile = null;
  let tabs = []; // { token, name, resolved, kind, ext, text, truncated, url, size, mtimeMs, mode, wrap, scripts, line, error, loading, version }
  let activeToken = null;
  let pollTimer = null;
  let pollBusy = false;
  const sessions = new Map(); // 会话文件 → { tabs, activeToken }
  let diffLayout = "split"; // "split" 并排 | "unified" 统一
  let treeRoot = null;
  const treeDirs = new Map(); // 目录绝对路径 → { entries, loading, error, expanded }
  let wincAvailable = false;

  const activeTab = () => tabs.find((tab) => tab.token === activeToken) || null;

  function refreshWincStatus(force = false) {
    if (!ctx?.api?.wincStatus) return Promise.resolve(false);
    return ctx.api.wincStatus(!!force).then((res) => {
      const next = !!(res && res.available);
      if (next !== wincAvailable) {
        wincAvailable = next;
        if (isOpen && activeTab()) {
          renderHead();
          renderBody();
        }
      }
      return next;
    }).catch(() => false);
  }

  // -------------------------------------------------------------------------
  // 初始化 / 视图切换
  // -------------------------------------------------------------------------

  function init(context) {
    ctx = context;
    dock = document.getElementById("file-preview-dock");
    if (!dock) return;
    tabsEl = dock.querySelector(".fp-tabs");
    headEl = dock.querySelector(".fp-head-actions");
    pathEl = dock.querySelector(".fp-path");
    const fileActions = dock.querySelector("#fp-file-actions");
    fileMenu = dock.querySelector("#fp-file-menu");
    bodyEl = dock.querySelector(".fp-body");
    paneEl = document.getElementById("inspector-file-tree");
    try {
      diffLayout = localStorage.getItem(LAYOUT_KEY) === "unified" ? "unified" : "split";
    } catch { /* ignore */ }
    tabsEl.addEventListener("click", onTabsClick);
    tabsEl.addEventListener("auxclick", (event) => {
      const tab = event.target.closest("[data-fp-tab]");
      if (event.button === 1 && tab) closeTab(tab.dataset.fpTab);
    });
    fileActions.addEventListener("click", () => {
      const tab = activeTab();
      if (tab) refreshDefaultOpener(tab);
    });
    UiMenu.bind(fileActions, fileMenu, {
      onSelect(act) {
        fileActions.focus();
        const tab = activeTab();
        if (tab) runAction(act, tab);
      },
    });
    headEl.addEventListener("click", onHeadClick);
    bodyEl.addEventListener("click", onBodyClick);
    bodyEl.addEventListener("wheel", onBodyWheel, { passive: false });
    paneEl.addEventListener("click", onPaneClick);
    dock.addEventListener("keydown", (event) => {
      if ((event.ctrlKey || event.metaKey) && !event.shiftKey && event.key.toLowerCase() === "w" && activeToken) {
        event.preventDefault();
        closeTab(activeToken);
      }
    });
    // 工具行、本轮改动等处的「在侧栏预览」按钮：data-fp-open=路径，data-fp-cwd=相对路径的基准目录
    document.addEventListener("click", (event) => {
      const trigger = event.target.closest("[data-fp-open]");
      if (!trigger) return;
      event.preventDefault();
      event.stopPropagation();
      const target = {
        path: trigger.dataset.fpOpen,
        cwd: trigger.dataset.fpCwd || state.cwd || "",
        source: trigger.hasAttribute("data-fp-source"),
      };
      open(target).then((opened) => {
        if (opened === false) ctx.api.openPath(target.path, target.cwd, "");
      });
    });
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden && isOpen) pollActive();
    });
    // 主题切换后同步所有已挂载编辑器的高亮配色（含非当前标签与缓存的脏标签）
    new MutationObserver(() => {
      for (const tab of tabs) {
        if (tab && tab.view) applyTheme(tab);
      }
      for (const saved of sessions.values()) {
        for (const tab of saved?.tabs || []) {
          if (tab && tab.view && !tabs.includes(tab)) applyTheme(tab);
        }
      }
    }).observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    refreshWincStatus(false);
    syncSidebar();
  }

  function syncSidebar() {
    if (!dock) return;
    const showTree = state.inspectorOpen && state.inspectorTab === "tree";
    const refreshTree = showTree && (paneEl.hidden || inspectorWorkspaceCwd() !== treeRoot);
    paneEl.hidden = !showTree;
    if (refreshTree) renderPane();

    const showPreview = state.inspectorOpen && state.inspectorTab === "preview";
    if (showPreview === isOpen) return;
    isOpen = showPreview;
    dock.hidden = !showPreview;
    if (showPreview) {
      render();
      startPolling();
      pollActive();
    } else {
      UiMenu.close(fileMenu);
      stopPolling();
    }
  }

  function close() {
    if (isOpen) setSessionInspectorOpen(false, false);
  }

  // -------------------------------------------------------------------------
  // 打开文件 / 标签
  // -------------------------------------------------------------------------

  /**
   * 预览一个文件。target 可以是已解析的绝对路径（resolved），也可以是聊天里的原始路径 + 会话目录 + 上下文。
   * 返回 false 表示没有在侧栏打开（目录、不存在等），调用方可以退回系统打开。
   */
  async function open({ path, cwd = "", context = "", line = null, base, displayPath, source = false, silentNotFound = false } = {}) {
    if (!dock || !path) return false;
    const currentSession = sessionFile;
    const result = await ctx.api.previewFile(path, cwd, context);
    if (currentSession !== sessionFile) return null;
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
    // 有未保存的修改时保留编辑器里的内容和读取时的 mtime：否则保存时的冲突检查会失效，覆盖掉磁盘上的新改动
    if (!tab.dirty) {
      Object.assign(tab, fromResult(result));
      syncEditorDoc(tab);
      // 改动列表里的新文件（未跟踪 / 刚 add）没有 HEAD 版本：左边留空，整份都算新增
      tab.baseFixed = base !== undefined;
      if (tab.baseFixed) setBase(tab, base);
      tab.basePromise = null;
    }
    tab.displayPath = displayPath || inspectorRelativePath(result.resolved, inspectorWorkspaceCwd());
    tab.line = line || result.line || null;
    tab.jumpPending = !!tab.line;
    if (source || tab.line) tab.mode = "source";
    if (!existing) {
      const index = tabs.findIndex((item) => item.token === activeToken);
      tabs.splice(index < 0 ? tabs.length : index + 1, 0, tab);
    }
    activeToken = tab.token;
    const wasOpen = isOpen;
    const focusPreview = els.sessionInspector.contains(document.activeElement);
    selectInspectorTab("preview");
    if (wasOpen) render();
    refreshDefaultOpener(tab);
    if (focusPreview) tabsEl.querySelector(".fp-tab.active .fp-tab-select")?.focus();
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
      // CodeMirror 文档统一用 \n：保存时按文件原来的换行符写回（混合换行的文件会统一成其中一种）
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
    // 其他会话也可能开着同一文件：只有都不用了才释放令牌
    const usedElsewhere = [...sessions.entries()].some(([file, saved]) =>
      file !== sessionFile && saved.tabs.some((tab) => tab.token === removed.token)) ||
      !!window.EditorPanel?.hasToken?.(removed.token);
    if (!usedElsewhere) ctx.api.previewRelease(removed.token);
    if (activeToken === token) {
      const next = tabs[Math.min(index, tabs.length - 1)];
      activeToken = next ? next.token : null;
    }
    render();
    if (!tabs.length) {
      stopPolling();
      renderSessionInspector();
      els.sessionInspectorTabs.querySelector('[aria-pressed="true"]')?.focus();
      scheduleInspectorWorkspaceRefresh(0);
    } else {
      refreshDefaultOpener(activeTab());
      tabsEl.querySelector(".fp-tab.active .fp-tab-select")?.focus();
    }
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
      syncEditorDoc(tab);
      tab.dirty = false;
      tab.basePromise = null;
    }
    if (tab.token === activeToken) {
      render({ keepScroll: true });
      refreshDefaultOpener(tab);
    }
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
    // 有未保存的修改时不自动刷新：磁盘上的新内容会把正在编辑的内容冲掉
    if (!isOpen || !tab || pollBusy || document.hidden || tab.loading || tab.dirty) return;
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

  function isTokenReferenced(token) {
    if (!token) return false;
    if (tabs.some((tab) => tab.token === token)) return true;
    for (const saved of sessions.values()) {
      if (saved && Array.isArray(saved.tabs) && saved.tabs.some((tab) => tab.token === token)) return true;
    }
    return false;
  }

  function evictOldSessions() {
    while (sessions.size > MAX_CACHED_SESSIONS) {
      let victimKey = null;
      for (const [file, saved] of sessions.entries()) {
        if (file === sessionFile) continue;
        // 优先淘汰不含未保存修改的最早会话
        if (!saved?.tabs?.some((tab) => tab.dirty)) {
          victimKey = file;
          break;
        }
      }
      if (!victimKey) break;
      const evicted = sessions.get(victimKey);
      sessions.delete(victimKey);
      for (const tab of evicted?.tabs || []) {
        destroyEditor(tab);
        if (tab.token && !isTokenReferenced(tab.token)) {
          ctx?.api?.previewRelease?.(tab.token);
        }
      }
    }
  }

  function remember() {
    if (!sessionFile) return;
    sessions.delete(sessionFile);
    sessions.set(sessionFile, { tabs: tabs.slice(), activeToken });
    evictOldSessions();
  }

  function syncSession(file) {
    if (!dock || file === sessionFile) return;
    // 离开旧会话时释放未修改标签的 CodeMirror 实例，避免跨会话常驻大量编辑器 DOM；切回时按需重建
    for (const tab of tabs) {
      if (tab && !tab.dirty && tab.view) destroyEditor(tab);
    }
    remember();
    sessionFile = file || null;
    const saved = sessionFile ? sessions.get(sessionFile) : null;
    if (saved) {
      sessions.delete(sessionFile);
      sessions.set(sessionFile, saved);
    }
    tabs = saved ? saved.tabs.slice() : [];
    activeToken = saved ? saved.activeToken : null;
    renderSessionInspector();
    if (isOpen) {
      render();
      if (tabs.length) {
        if (!pollTimer) startPolling();
        pollActive();
      } else {
        stopPolling();
      }
    }
  }

  // -------------------------------------------------------------------------
  // 渲染
  // -------------------------------------------------------------------------

  const ICONS = {
    close: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8"/></svg>',
    reload: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M13 8a5 5 0 11-1.6-3.7"/><path d="M13 2.5v3h-3"/></svg>',
    open: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M9 2.5h4.5V7M13.3 2.7L7.5 8.5"/><path d="M11.5 9.5v3a1 1 0 01-1 1h-7a1 1 0 01-1-1v-7a1 1 0 011-1h3"/></svg>',
    wrap: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2.5 4h11M2.5 8h9a2 2 0 010 4H8.5"/><path d="M10 10.5L8.5 12 10 13.5M2.5 12h3"/></svg>',
    save: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 8.5l3.2 3.2L13 5"/></svg>',
    chevronUp: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 10L8 5.5 12.5 10"/></svg>',
    chevronRight: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M6 3.5L10.5 8 6 12.5"/></svg>',
    chevronDown: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 6L8 10.5 12.5 6"/></svg>',
    folder: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2.5 4.5a1 1 0 011-1h2.6a1 1 0 01.8.4l.7 1a1 1 0 00.8.4h5.1a1 1 0 011 1v5.3a1 1 0 01-1 1h-10a1 1 0 01-1-1V4.5z"/></svg>',
    file: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 2.5h5l3 3v8a1 1 0 01-1 1H4a1 1 0 01-1-1v-10a1 1 0 011-1z"/><path d="M9 2.5v3h3"/></svg>',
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
      '<div class="fp-tab-list" role="group" aria-label="预览中的文件">' +
      tabs.map((tab) => {
        const active = tab.token === activeToken;
        return `<div class="fp-tab${active ? " active" : ""}${tab.missing ? " missing" : ""}${tab.dirty ? " dirty" : ""}" data-fp-tab="${tab.token}">` +
          `<button type="button" class="fp-tab-select" aria-pressed="${active}" data-tip="${escapeHtml(tab.resolved)}"><span class="fp-tab-name">${escapeHtml(tab.name)}</span></button>` +
          `<button type="button" class="fp-tab-close" data-fp-close="${tab.token}" aria-label="关闭 ${escapeHtml(tab.name)}" data-tip="关闭（Ctrl+W）">${ICONS.close}</button></div>`;
      }).join("") + "</div>";
    const active = tabsEl.querySelector(".fp-tab.active");
    if (active) active.scrollIntoView({ block: "nearest", inline: "nearest" });
  }

  function modeOptions(tab) {
    if (tab.text == null) return [];
    if (tab.kind === "markdown") return [["preview", "预览"], ["source", "源码"]];
    if (tab.kind === "csv") return [["preview", "表格"], ["source", "源码"]];
    if (tab.kind === "html") return [["preview", "网页"], ["source", "源码"]];
    return [];
  }

  function currentMode(tab) {
    const options = modeOptions(tab);
    if (!options.length) return "source";
    return options.some(([value]) => value === tab.mode) ? tab.mode : options[0][0];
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
        menu: isSettings ? `用 ${appName} 打开` : `用默认应用打开（${appName}）`,
      };
    }
    if (opener && opener.ok) {
      return {
        button: "用系统默认应用打开",
        truncated: "用系统默认应用打开完整文件",
        tip: "用系统默认应用打开",
        menu: "用系统默认应用打开",
      };
    }
    return {
      button: "用默认应用打开",
      truncated: "用默认应用打开完整文件",
      tip: "用默认应用打开",
      menu: "用默认应用打开",
    };
  }

  function applyDefaultOpenerCopy(tab) {
    if (!tab || tab.token !== activeToken) return;
    const copy = defaultOpenerCopy(tab);
    const menuOpenBtn = fileMenu && fileMenu.querySelector('[data-act="open"]');
    if (menuOpenBtn) {
      menuOpenBtn.textContent = copy.menu;
      menuOpenBtn.title = copy.tip;
    }
    for (const btn of bodyEl.querySelectorAll('[data-fp-act="open"]')) {
      btn.setAttribute("data-tip", copy.tip);
      const label = btn.querySelector("[data-fp-open-label]");
      if (label) label.textContent = copy.button;
      else if (btn.classList.contains("fp-link")) btn.textContent = copy.truncated;
    }
  }

  function refreshDefaultOpener(tab) {
    if (!tab || !tab.resolved || !ctx || !ctx.api || typeof ctx.api.getDefaultOpener !== "function") return;
    const targetPath = tab.resolved;
    const seq = (tab.openerSeq || 0) + 1;
    tab.openerSeq = seq;
    Promise.resolve(ctx.api.getDefaultOpener(targetPath, "", ""))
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
      return;
    }
    pathEl.textContent = tab.displayPath;
    PiTooltip.setText(pathEl, tab.resolved);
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
    const diffNav = showsSource && tab.base != null
      ? `<button type="button" class="fp-icon" data-fp-act="prev-change" aria-label="上一个改动" data-tip="上一个改动">${ICONS.chevronUp}</button>` +
        `<button type="button" class="fp-icon" data-fp-act="next-change" aria-label="下一个改动" data-tip="下一个改动">${ICONS.chevronDown}</button>` +
        `<div class="fp-seg" role="group" aria-label="差异布局">` +
        `<button type="button" class="${diffLayout === "split" ? "active" : ""}" data-fp-layout="split" aria-pressed="${diffLayout === "split"}">并排</button>` +
        `<button type="button" class="${diffLayout === "unified" ? "active" : ""}" data-fp-layout="unified" aria-pressed="${diffLayout === "unified"}">统一</button></div>`
      : "";
    const saveBtn = tab.dirty
      ? `<button type="button" class="fp-btn" data-fp-act="save" data-tip="保存（Ctrl+S）">${ICONS.save}<span>保存</span></button>`
      : "";
    const scripts = tab.kind === "html" && mode === "preview"
      ? `<button type="button" class="fp-chip${tab.scripts ? " on" : ""}" data-fp-act="scripts" aria-label="运行网页脚本" aria-pressed="${tab.scripts}" data-tip="${tab.scripts ? "关闭网页脚本" : "在预览沙箱内开启网页脚本"}">${tab.scripts ? "脚本开启" : "脚本关闭"}</button>`
      : "";
    const wincBtn = wincAvailable
      ? `<button type="button" class="fp-chip" data-fp-act="open-winc" data-tip="在 Winc 中打开（定位到当前行）">Winc</button>`
      : "";
    const diffMenuItem = fileMenu?.querySelector('[data-act="diff-winc"]');
    if (diffMenuItem) diffMenuItem.hidden = tab.base == null;
    headEl.innerHTML = segmented + scripts + diffNav + wrap + wincBtn + saveBtn;
    const copy = defaultOpenerCopy(tab);
    const menuOpenBtn = fileMenu && fileMenu.querySelector('[data-act="open"]');
    if (menuOpenBtn) {
      menuOpenBtn.textContent = copy.menu;
      menuOpenBtn.title = copy.tip;
    }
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
    const openerCopy = defaultOpenerCopy(tab);
    const wincInlineLink = ctx?.api?.wincOpen
      ? ` · <button type="button" class="fp-link" data-fp-act="open-winc">用 Winc 打开</button>`
      : "";
    const notice = tab.truncated
      ? `<div class="fp-notice">文件较大，只显示前 2 MB。<button type="button" class="fp-link" data-fp-act="open" data-tip="${escapeHtml(openerCopy.tip)}">${escapeHtml(openerCopy.truncated)}</button>${wincInlineLink}</div>`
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
      case "too-large": {
        const showWincAction = ctx?.api?.wincOpen && (tab.kind === "office" || tab.kind === "too-large" || wincAvailable);
        const wincAction = showWincAction
          ? `<button type="button" class="fp-btn" data-fp-act="open-winc">${ICONS.open}<span>用 Winc 打开</span></button>`
          : "";
        bodyEl.innerHTML = `<div class="fp-empty"><div class="fp-empty-title">${escapeHtml(tab.name)}</div>` +
          `<div>${tab.kind === "office" ? "Office 文档暂不支持在侧栏预览" : tab.kind === "too-large" ? "文件过大，无法在侧栏预览" : "该格式文件暂时无法预览"}（${formatSize(tab.size)}）</div>` +
          `<div class="fp-empty-actions">` +
          `<button type="button" class="fp-btn" data-fp-act="open" data-tip="${escapeHtml(openerCopy.tip)}">${ICONS.open}<span data-fp-open-label>${escapeHtml(openerCopy.button)}</span></button>` +
          `<button type="button" class="fp-btn" data-fp-act="open-with"><span>选择其他应用…</span></button>` +
          `${wincAction}</div></div>`;
        return;
      }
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
      bodyEl.innerHTML = notice + `<div class="fp-scroll"><article class="md fp-markdown">${Markdown.render(currentText(tab))}</article></div>`;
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
    const loading = tab.view ? "" : '<div class="fp-notice" role="status">正在读取源码…</div>';
    bodyEl.innerHTML = notice + caption + `<div class="fp-editor">${loading}</div>`;
    mountEditor(tab, bodyEl.querySelector(".fp-editor"));
  }

  function formatSize(bytes) {
    if (!Number.isFinite(bytes)) return "大小未知";
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  }

  // -------------------------------------------------------------------------
  // 编辑器：CodeMirror 6 运行时按需加载，每个标签保留自己的视图（撤销历史、光标、未保存修改）
  // -------------------------------------------------------------------------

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

  function themeExtension() {
    const E = window.PiEditor;
    if (!E) return [];
    const dark = activeThemeBase() === "dark";
    if (typeof E.themeFor === "function") return E.themeFor(dark);
    return dark ? (E.oneDark ? [E.oneDark] : []) : (E.oneLight ? [E.oneLight] : []);
  }

  function applyTheme(tab) {
    tab.view.dispatch({ effects: tab.compartments.theme.reconfigure(themeExtension()) });
    if (tab.merge) tab.merge.a.dispatch({ effects: tab.compartments.themeA.reconfigure(themeExtension()) });
  }

  function setDiffLayout(layout) {
    diffLayout = layout === "unified" ? "unified" : "split";
    try {
      localStorage.setItem(LAYOUT_KEY, diffLayout);
    } catch {
      // 隐私模式等场景忽略
    }
    const tab = activeTab();
    if (tab && tab.view && tab.base != null) remountEditor(tab);
    renderHead();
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

  /** 基线是 git HEAD 的文本（换行符可能与工作区不同），统一成 \n 再和文档比较。 */
  function diffExtension(E, tab) {
    if (tab.base == null) return [];
    return [E.unifiedMergeView({ original: tab.base.replace(/\r\n?/g, "\n"), mergeControls: false })];
  }

  /** 统一视图：只换基线文本。 */
  function applyDiff(tab) {
    if (!tab.view || tab.merge) return;
    tab.view.dispatch({ effects: tab.compartments.diff.reconfigure(diffExtension(window.PiEditor, tab)) });
  }

  /** 可编辑一侧（工作区）的扩展；并排视图里左右两边各有一套状态。 */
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
        tab.dirty = true;
        renderTabs();
        renderHead();
      }),
    ];
  }

  /** 没有基线：普通编辑器；统一视图：单栏 + 内联差异；并排视图：左边上次提交（只读），右边工作区。 */
  function createEditor(E, tab, host, doc) {
    tab.compartments = { theme: new E.Compartment(), themeA: new E.Compartment(), wrap: new E.Compartment(), wrapA: new E.Compartment(), diff: new E.Compartment() };
    if (tab.base == null || diffLayout === "unified") {
      const diff = tab.base == null ? [] : [tab.compartments.diff.of(diffExtension(E, tab))];
      tab.view = new E.EditorView({ state: E.EditorState.create({ doc, extensions: [...diff, ...editableExtensions(E, tab)] }), parent: host });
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

  function destroyEditor(tab) {
    if (tab.merge) tab.merge.destroy();
    else if (tab.view) tab.view.destroy();
    tab.view = null;
    tab.merge = null;
  }

  /** 基线或布局变了、又还没有未保存修改时重建视图；有修改时保留当前文档内容。 */
  function remountEditor(tab) {
    const host = (tab.merge?.dom || tab.view?.dom)?.parentElement;
    if (!host) return;
    const doc = tab.view.state.doc.toString();
    destroyEditor(tab);
    createEditor(window.PiEditor, tab, host, doc);
  }

  function mountEditor(tab, host) {
    tab.basePromise ??= loadBase(tab);
    if (tab.view) {
      host.appendChild(tab.merge ? tab.merge.dom : tab.view.dom);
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
      host.innerHTML = `<div>编辑器加载失败：${escapeHtml((error && error.message) || error)}</div>` +
        `<button type="button" class="fp-btn" data-fp-act="reload">${ICONS.reload}<span>重试</span></button>`;
    });
  }

  function jumpToLine(tab) {
    tab.jumpPending = false;
    const { state } = tab.view;
    const position = state.doc.line(Math.min(Math.max(1, tab.line), state.doc.lines)).from;
    tab.view.dispatch({
      selection: { anchor: position },
      effects: window.PiEditor.EditorView.scrollIntoView(position, { y: "center" }),
    });
  }

  /** 磁盘内容变了（自动刷新 / 手动重读）：作为一次编辑替换进文档，保留撤销历史与滚动位置。 */
  function syncEditorDoc(tab) {
    if (!tab.view) return;
    const current = tab.view.state.doc.toString();
    const next = (tab.text || "").replace(/\r\n?/g, "\n");
    if (current !== next) tab.view.dispatch({ changes: { from: 0, to: current.length, insert: next } });
  }

  /** 预览类视图（Markdown、表格）用编辑器里的最新内容，而不是上次读盘的内容。 */
  function currentText(tab) {
    return tab.view ? tab.view.state.doc.toString() : tab.text || "";
  }

  function setBase(tab, base) {
    const previous = tab.base;
    tab.base = base;
    if (!tab.view || tab.dirty || base === previous) return;
    if (tab.merge || (previous == null) !== (base == null)) remountEditor(tab);
    else applyDiff(tab);
  }

  function loadBase(tab) {
    if (tab.baseFixed || tab.text == null || tab.truncated) return Promise.resolve();
    const request = ctx.api.previewBase(tab.token).then((result) => {
      if (tab.basePromise !== request || !result?.ok) return;
      const base = typeof result.base === "string" ? result.base : null;
      if (base === tab.base) return;
      setBase(tab, base);
      if (isOpen && activeTab() === tab && !tab.dirty && currentMode(tab) === "source") render();
    });
    return request;
  }

  async function save(tab) {
    if (!tab.view || !tab.dirty) return;
    const text = tab.eol === "\r\n" ? tab.view.state.doc.toString().replace(/\n/g, "\r\n") : tab.view.state.doc.toString();
    const result = await ctx.api.previewWrite(tab.token, text, tab.mtimeMs);
    if (!result || !result.ok) {
      toast((result && result.error) || "保存失败", "error");
      return;
    }
    tab.dirty = false;
    tab.confirmDiscard = false;
    tab.confirmClose = false;
    tab.text = text;
    tab.mtimeMs = result.mtimeMs;
    tab.size = result.size;
    renderTabs();
    renderHead();
    toast("已保存");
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
  // 项目文件树（按需展开）
  // -------------------------------------------------------------------------

  async function loadTreeDir(dir) {
    const node = treeDirs.get(dir) || { entries: [], error: "", expanded: true };
    treeDirs.set(dir, node);
    node.loading = true;
    node.error = "";
    renderPane();
    const result = await ctx.api.listDir(dir);
    if (treeDirs.get(dir) !== node) return; // 期间换了会话目录
    node.loading = false;
    node.entries = result && result.ok && Array.isArray(result.entries) ? result.entries : [];
    node.error = result && result.ok ? "" : (result && result.error) || "读取目录失败";
    renderPane();
  }

  function toggleTreeDir(dir) {
    const node = treeDirs.get(dir);
    if (!node) {
      loadTreeDir(dir);
      return;
    }
    node.expanded = !node.expanded;
    renderPane();
  }

  /** 重新读取所有展开过的目录（文件树不会跟着磁盘变化自动刷新）。 */
  function reloadTree() {
    const expanded = [...treeDirs].filter(([, node]) => node.expanded).map(([dir]) => dir);
    treeDirs.clear();
    for (const dir of expanded) loadTreeDir(dir);
  }

  function onPaneClick(event) {
    if (event.target.closest("[data-fp-pane-refresh]")) {
      reloadTree();
      return;
    }
    const row = event.target.closest("[data-fp-tree]");
    if (!row) return;
    const path = row.dataset.fpTree;
    if (row.dataset.kind === "dir") toggleTreeDir(path);
    else open({ path, displayPath: inspectorRelativePath(path, treeRoot) }).then((opened) => {
      if (opened === false) ctx.api.openPath(path, "", "");
    });
  }

  function treeRows(dir, depth, rows) {
    const node = treeDirs.get(dir);
    if (!node) return;
    if (node.error) {
      rows.push(`<div class="fp-pane-error" style="--fp-depth:${depth}">${escapeHtml(node.error)}</div>`);
      return;
    }
    if (node.loading && !node.entries.length) {
      rows.push(`<div class="fp-pane-note" style="--fp-depth:${depth}">读取中…</div>`);
      return;
    }
    const active = (activeTab()?.resolved || "").toLowerCase();
    const shown = node.entries.slice(0, TREE_ENTRY_LIMIT);
    for (const entry of shown) {
      const isDir = entry.kind === "dir";
      const expanded = isDir && !!(treeDirs.get(entry.path) || {}).expanded;
      rows.push(
        `<button type="button" class="fp-tree-row${entry.path.toLowerCase() === active ? " active" : ""}" data-fp-tree="${escapeHtml(entry.path)}" data-kind="${entry.kind}" style="--fp-depth:${depth}" data-tip="${escapeHtml(entry.path)}"${isDir ? ` aria-expanded="${expanded}"` : ""}>` +
        `<span class="fp-tree-twisty">${isDir ? (expanded ? ICONS.chevronDown : ICONS.chevronRight) : ""}</span>` +
        `<span class="fp-tree-icon">${isDir ? ICONS.folder : ICONS.file}</span>` +
        `<span class="fp-tree-name">${escapeHtml(entry.name)}</span></button>`);
      if (expanded) treeRows(entry.path, depth + 1, rows);
    }
    if (node.entries.length > shown.length) {
      rows.push(`<div class="fp-pane-note" style="--fp-depth:${depth}">只显示前 ${TREE_ENTRY_LIMIT} 项，共 ${node.entries.length} 项</div>`);
    }
  }

  function treeHtml() {
    const root = inspectorWorkspaceCwd();
    if (root !== treeRoot) {
      treeDirs.clear();
      treeRoot = root;
    }
    if (!root) return '<div class="fp-pane-note">当前会话没有项目目录</div>';
    const rows = [];
    treeRows(root, 0, rows);
    return `<div class="fp-pane-head"><span class="fp-pane-root" data-tip="${escapeHtml(root)}">${escapeHtml(root)}</span>` +
      `<button type="button" class="fp-icon" data-fp-pane-refresh aria-label="刷新项目文件" data-tip="刷新项目文件">${ICONS.reload}</button></div>` +
      `<div class="fp-tree-list">${rows.join("") || '<div class="fp-pane-note">此目录为空</div>'}</div>`;
  }

  function renderPane() {
    if (paneEl.hidden) return;
    const focused = paneEl.contains(document.activeElement) ? document.activeElement : null;
    const scrollTop = paneEl.scrollTop;
    paneEl.innerHTML = treeHtml();
    paneEl.scrollTop = scrollTop;
    if (focused) {
      const selector = focused.dataset.fpTree ? `[data-fp-tree="${CSS.escape(focused.dataset.fpTree)}"]` : "[data-fp-pane-refresh]";
      paneEl.querySelector(selector)?.focus({ preventScroll: true });
    }
    if (treeRoot && !treeDirs.has(treeRoot)) loadTreeDir(treeRoot);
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
    const tabEl = event.target.closest("[data-fp-tab]");
    if (!tabEl || tabEl.dataset.fpTab === activeToken) return;
    activeToken = tabEl.dataset.fpTab;
    render();
    refreshDefaultOpener(activeTab());
    tabsEl.querySelector(".fp-tab.active .fp-tab-select")?.focus();
    remember();
    pollActive();
  }

  async function onHeadClick(event) {
    const tab = activeTab();
    if (!tab) return;
    const layoutBtn = event.target.closest("[data-fp-layout]");
    if (layoutBtn) {
      setDiffLayout(layoutBtn.dataset.fpLayout);
      return;
    }
    const modeBtn = event.target.closest("[data-fp-mode]");
    if (modeBtn) {
      if (modeBtn.dataset.fpMode !== currentMode(tab)) {
        tab.mode = modeBtn.dataset.fpMode;
        render();
      }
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
      if (act === "reload") {
        if (tab.dirty && !tab.confirmDiscard) {
          tab.confirmDiscard = true;
          toast("有未保存的修改，再点一次重新读取将丢弃它们", "warning");
          return;
        }
        tab.confirmDiscard = false;
        return reload(tab);
      }
      if (act === "save") return save(tab);
      if (act === "next-change" || act === "prev-change") {
        if (!tab.view) return;
        const command = act === "next-change" ? window.PiEditor.goToNextChunk : window.PiEditor.goToPreviousChunk;
        if (!command({ state: tab.view.state, dispatch: (transaction) => tab.view.dispatch(transaction) })) toast("没有更多改动", "info", 1500);
        return;
      }
      if (act === "wrap") {
        tab.wrap = !tab.wrap;
        if (tab.view) {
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
        return;
      }
      if (act === "open-with") {
        const result = await ctx.api.openPathWith(tab.resolved);
        if (result && result.cancelled) return;
        if (!result || !result.ok) toast((result && result.error) || "打开失败，请重试", "error");
        return;
      }
      if (act === "open-editor") {
        const { line, column } = cursorPositionFor(tab);
        window.WorkspaceTabs?.openEditor({
          cwd: inspectorWorkspaceCwd() || state.cwd || null,
          path: tab.resolved,
          line,
          column,
        });
        return;
      }
      if (act === "open-winc" || act === "diff-winc") {
        await launchWincForTab(tab, { diff: act === "diff-winc" });
      }
    } catch (error) {
      toast((error && error.message) || "操作失败", "error");
    }
  }

  function cursorPositionFor(tab) {
    if (tab?.view?.state) {
      const head = tab.view.state.selection.main.head;
      const lineObj = tab.view.state.doc.lineAt(head);
      return { line: lineObj.number, column: head - lineObj.from + 1 };
    }
    return { line: tab?.line || null, column: null };
  }

  async function launchWincForTab(tab, { diff = false } = {}) {
    const invoke = () => {
      if (diff) return ctx.api.wincDiff({ path: tab.resolved, token: tab.token });
      const { line, column } = cursorPositionFor(tab);
      return ctx.api.wincOpen({ path: tab.resolved, line, column });
    };
    let result = await invoke();
    if (result && result.notInstalled && ctx?.api?.wincChoose) {
      const shouldPick = ctx.confirmDialog
        ? await ctx.confirmDialog({
          title: "未检测到 Winc",
          message: "未在系统默认位置或 PATH 中找到 Winc。如果你已下载便携版，可直接选择本地 Winc 应用/可执行文件；否则请先从 winc.si/downloads 安装。",
          okText: "选择本地 Winc",
          cancelText: "取消",
        })
        : false;
      if (!shouldPick) {
        toast("可前往 winc.si/downloads 下载安装 Winc", "info");
        return;
      }
      const chosen = await ctx.api.wincChoose();
      if (chosen && chosen.cancelled) return;
      if (!chosen || !chosen.ok) {
        toast((chosen && chosen.error) || "选择 Winc 失败", "error");
        return;
      }
      wincAvailable = true;
      renderHead();
      result = await invoke();
    }
    if (result && result.ok) {
      if (!wincAvailable) {
        wincAvailable = true;
        renderHead();
      }
      return;
    }
    toast((result && result.error) || "无法使用 Winc 打开该文件", "error");
  }

  return {
    init,
    open,
    close,
    syncSession,
    syncSidebar,
    isOpen: () => isOpen,
    hasTabs: () => tabs.length > 0,
    hasToken: (token) => {
      if (!token) return false;
      if (tabs.some((tab) => tab.token === token)) return true;
      for (const saved of sessions.values()) {
        if (saved && Array.isArray(saved.tabs) && saved.tabs.some((tab) => tab.token === token)) return true;
      }
      return false;
    },
  };
})();
