// 文件预览侧栏：借鉴 DSH 的文档预览面板（dsh-client-ui-sidebar-documentpreview）。
// 左侧是「改动」（相对 git HEAD 的工作区变更，PyCharm 的 Local Changes）和「文件」（当前会话目录树），
// 点一条就在右侧开标签；右侧源码用 CodeMirror 6（vendor/pi-editor.js 按需加载），有 git 基线时
// 默认并排对比（左边上次提交只读、右边工作区可编辑），可切到统一视图，Ctrl+S 保存；
// Markdown / CSV / HTML 可在预览与源码间切换，图片、PDF、音视频与 HTML 经 pi-preview:// 只读加载。
// 文件在磁盘上变化时自动刷新（有未保存修改时暂停）。
// 每个会话记住自己打开的标签；与 Artifact 侧栏互斥，打开一个就收起另一个。
"use strict";

/* global PiTooltip, Markdown, escapeHtml, toast, state */

window.FilePreviewDock = (() => {
  const WIDTH_KEY = "piDesktop.filePreviewWidth";
  const MIN_WIDTH = 320;
  const MIN_CHAT_WIDTH = 380;
  const POLL_MS = 1500;
  const CSV_ROW_LIMIT = 2000;
  const EDITOR_RUNTIME = "vendor/pi-editor.js";
  const PANE_KEY = "piDesktop.filePreviewPane";
  const LAYOUT_KEY = "piDesktop.filePreviewDiffLayout";
  const OPEN_KEY = "piDesktop.filePreviewOpen";
  const TREE_ENTRY_LIMIT = 1000;
  const CHANGES_POLL_MS = 5000;
  const CHANGE_STATUS = {
    modified: { glyph: "M", label: "修改" },
    added: { glyph: "A", label: "新增" },
    deleted: { glyph: "D", label: "删除" },
    renamed: { glyph: "R", label: "重命名" },
    untracked: { glyph: "?", label: "未跟踪" },
    conflict: { glyph: "U", label: "冲突" },
  };

  let ctx = null;
  let dock = null;
  let tabsEl = null;
  let headEl = null;
  let bodyEl = null;
  let paneEl = null;
  let isOpen = false;
  let width = 0;
  let sessionFile = null;
  let tabs = []; // { token, name, resolved, kind, ext, text, truncated, url, size, mtimeMs, mode, wrap, scripts, line, error, loading, version }
  let activeToken = null;
  let pollTimer = null;
  let pollBusy = false;
  const sessions = new Map(); // 会话文件 → { tabs, activeToken, open }
  let paneVisible = true;
  let paneMode = "changes"; // "changes" 改动列表 | "files" 目录树
  let diffLayout = "split"; // "split" 并排 | "unified" 统一
  let dockPrefOpen = true; // 用户没有明确收起过就默认打开：改动列表随时可见
  let topbarEl = null;
  let topbarLabel = null;
  const changes = { cwd: "", root: "", branch: "", files: [], key: "", loading: false, error: "", notRepo: false };
  let treeRoot = null;
  const treeDirs = new Map(); // 目录绝对路径 → { entries, loading, error, expanded }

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
    paneEl = dock.querySelector(".fp-pane");
    try {
      width = Number(localStorage.getItem(WIDTH_KEY)) || 0;
      const pane = JSON.parse(localStorage.getItem(PANE_KEY) || "{}");
      paneVisible = pane.visible !== false;
      paneMode = pane.mode === "files" ? "files" : "changes";
      diffLayout = localStorage.getItem(LAYOUT_KEY) === "unified" ? "unified" : "split";
      dockPrefOpen = localStorage.getItem(OPEN_KEY) !== "0";
    } catch {
      width = 0;
    }
    bindResizer();
    topbarEl = document.getElementById("btn-changes");
    topbarLabel = document.getElementById("btn-changes-label");
    if (topbarEl) topbarEl.addEventListener("click", toggle);
    // 改动数量常驻顶栏，侧栏收起时也要刷新
    setInterval(pollChanges, CHANGES_POLL_MS);
    tabsEl.addEventListener("click", onTabsClick);
    tabsEl.addEventListener("auxclick", (event) => {
      const tab = event.target.closest("[data-fp-tab]");
      if (event.button === 1 && tab) closeTab(tab.dataset.fpTab);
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
    Shortcuts.register({
      keys: "Ctrl+Alt+B",
      group: "会话与导航",
      desc: "展开 / 收起文件预览侧栏",
      run: () => toggle(),
    });
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden && isOpen) pollActive();
    });
    // 主题切换后编辑器要换一套高亮配色
    new MutationObserver(() => {
      const tab = activeTab();
      if (tab && tab.view) applyTheme(tab);
    }).observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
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
    setOpen(!isOpen);
  }

  /** 用户明确打开 / 收起侧栏：记住选择，下次进会话照办。 */
  function setOpen(open) {
    dockPrefOpen = open;
    if (open) {
      show();
      render();
    } else {
      close();
      renderTopbar();
    }
    try {
      localStorage.setItem(OPEN_KEY, open ? "1" : "0");
    } catch {
      // 隐私模式等场景忽略
    }
  }

  /** 会话真正有项目目录才列改动：空项目占位目录不算。 */
  function projectCwd() {
    const cwd = state.cwd || "";
    return cwd && !isEmptyProjectCwd(cwd) ? cwd : "";
  }

  function renderTopbar() {
    if (!topbarEl) return;
    topbarEl.hidden = !projectCwd();
    topbarEl.classList.toggle("active", isOpen);
    topbarEl.setAttribute("aria-pressed", String(isOpen));
    const count = changes.files.length;
    topbarLabel.textContent = changes.cwd && count ? `改动 ${count}` : "改动";
  }

  /** 没打开文件时只留左侧列表（窄条），打开文件才展开成完整的查看区。 */
  function syncDockMode() {
    dock.classList.toggle("list-only", paneVisible && !tabs.length);
    if (isOpen) applyWidth(width);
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
    PiResizer.bind(handle, {
      axis: "x",
      label: "调整文件预览栏宽度",
      value: () => dock.getBoundingClientRect().width,
      onStep: (delta) => {
        width = applyWidth(dock.getBoundingClientRect().width + delta);
        try {
          localStorage.setItem(WIDTH_KEY, String(width));
        } catch {
          // 隐私模式等场景忽略
        }
      },
      onReset: () => {
        width = applyWidth(0);
        try {
          localStorage.removeItem(WIDTH_KEY);
        } catch {
          // ignore
        }
      },
    });
  }

  // -------------------------------------------------------------------------
  // 打开文件 / 标签
  // -------------------------------------------------------------------------

  /**
   * 预览一个文件。target 可以是已解析的绝对路径（resolved），也可以是聊天里的原始路径 + 会话目录 + 上下文。
   * 返回 false 表示没有在侧栏打开（目录、不存在等），调用方可以退回系统打开。
   */
  async function open({ path, cwd = "", context = "", line = null, base } = {}) {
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
    // 有未保存的修改时保留编辑器里的内容和读取时的 mtime：否则保存时的冲突检查会失效，覆盖掉磁盘上的新改动
    if (!tab.dirty) {
      Object.assign(tab, fromResult(result));
      syncEditorDoc(tab);
      // 改动列表里的新文件（未跟踪 / 刚 add）没有 HEAD 版本：左边留空，整份都算新增
      tab.baseFixed = base !== undefined;
      tab.base = tab.baseFixed ? base : null;
      tab.basePromise = loadBase(tab);
    }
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
      file !== sessionFile && saved.tabs.some((tab) => tab.token === removed.token));
    if (!usedElsewhere) ctx.api.previewRelease(removed.token);
    if (activeToken === token) {
      const next = tabs[Math.min(index, tabs.length - 1)];
      activeToken = next ? next.token : null;
    }
    if (!tabs.length && !paneVisible) close();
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
      syncEditorDoc(tab);
      tab.dirty = false;
      tab.basePromise = loadBase(tab);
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

  function pollChanges() {
    if (projectCwd() && !document.hidden) refreshChanges();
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

  function remember() {
    if (sessionFile) sessions.set(sessionFile, { tabs: tabs.slice(), activeToken });
  }

  function syncSession(file) {
    if (!dock || file === sessionFile) return;
    remember();
    sessionFile = file || null;
    const saved = sessionFile ? sessions.get(sessionFile) : null;
    tabs = saved ? saved.tabs.slice() : [];
    activeToken = saved ? saved.activeToken : null;
    if (dockPrefOpen && projectCwd()) {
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
    renderTopbar();
    refreshChanges();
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
    save: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 8.5l3.2 3.2L13 5"/></svg>',
    chevronUp: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 10L8 5.5 12.5 10"/></svg>',
    panel: '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="2.5" y="3" width="11" height="10" rx="1.5"/><path d="M6.5 3v10"/></svg>',
    chevronRight: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M6 3.5L10.5 8 6 12.5"/></svg>',
    chevronDown: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 6L8 10.5 12.5 6"/></svg>',
    folder: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2.5 4.5a1 1 0 011-1h2.6a1 1 0 01.8.4l.7 1a1 1 0 00.8.4h5.1a1 1 0 011 1v5.3a1 1 0 01-1 1h-10a1 1 0 01-1-1V4.5z"/></svg>',
    file: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 2.5h5l3 3v8a1 1 0 01-1 1H4a1 1 0 01-1-1v-10a1 1 0 011-1z"/><path d="M9 2.5v3h3"/></svg>',
  };

  function render({ keepScroll = false } = {}) {
    if (!dock) return;
    syncDockMode();
    renderTopbar();
    renderPane();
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
      `<button type="button" class="fp-icon${paneVisible ? " on" : ""}" data-fp-act="pane" aria-pressed="${paneVisible}" aria-label="改动与文件列表" data-tip="${paneVisible ? "隐藏左侧列表" : "显示左侧列表"}">${ICONS.panel}</button>` +
      '<div class="fp-tab-list" role="tablist" aria-label="预览中的文件">' +
      tabs.map((tab) => {
        const active = tab.token === activeToken;
        return `<div class="fp-tab${active ? " active" : ""}${tab.missing ? " missing" : ""}${tab.dirty ? " dirty" : ""}" data-fp-tab="${tab.token}" role="tab" aria-selected="${active}" tabindex="${active ? 0 : -1}" data-tip="${escapeHtml(tab.resolved)}">` +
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
      ? `<button type="button" class="fp-chip${tab.scripts ? " on" : ""}" data-fp-act="scripts" aria-pressed="${tab.scripts}" data-tip="${tab.scripts ? "关闭页面脚本" : "允许页面运行脚本（仍在沙箱中，不能联网或访问应用）"}">脚本</button>`
      : "";
    headEl.innerHTML =
      `<div class="fp-path" data-tip="${escapeHtml(tab.resolved)}"><span>${escapeHtml(tab.resolved)}</span></div>` +
      segmented + scripts + diffNav + wrap + saveBtn +
      `<button type="button" class="fp-icon" data-fp-act="reload" aria-label="重新读取文件" data-tip="重新读取文件">${ICONS.reload}</button>` +
      `<button type="button" class="fp-icon" data-fp-act="copy" aria-label="复制绝对路径" data-tip="复制绝对路径">${ICONS.copy}</button>` +
      `<button type="button" class="fp-icon" data-fp-act="reveal" aria-label="显示文件位置" data-tip="显示文件位置">${ICONS.reveal}</button>` +
      `<button type="button" class="fp-btn" data-fp-act="open" data-tip="用默认应用打开">${ICONS.open}<span>打开</span></button>`;
  }

  function renderBody() {
    const tab = activeTab();
    if (!tab) {
      bodyEl.innerHTML = paneVisible ? '<div class="fp-empty">在左侧选一个文件开始查看</div>' : "";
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
    bodyEl.innerHTML = notice + caption + '<div class="fp-editor"></div>';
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
    return activeThemeBase() === "dark" ? [window.PiEditor.oneDark] : [];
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
    tab.compartments = { theme: new E.Compartment(), themeA: new E.Compartment(), wrap: new E.Compartment(), diff: new E.Compartment() };
    if (tab.base == null || diffLayout === "unified") {
      const diff = tab.base == null ? [] : [tab.compartments.diff.of(diffExtension(E, tab))];
      tab.view = new E.EditorView({ state: E.EditorState.create({ doc, extensions: [...diff, ...editableExtensions(E, tab)] }), parent: host });
      return;
    }
    tab.merge = new E.MergeView({
      a: {
        doc: tab.base.replace(/\r\n?/g, "\n"),
        extensions: [tab.compartments.themeA.of(themeExtension()), E.lineNumbers(), E.EditorState.readOnly.of(true), E.EditorView.editable.of(false)],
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
    const host = bodyEl.querySelector(".fp-editor");
    if (!host || !tab.view) return;
    const doc = tab.view.state.doc.toString();
    destroyEditor(tab);
    createEditor(window.PiEditor, tab, host, doc);
  }

  function mountEditor(tab, host) {
    if (tab.view) {
      host.appendChild(tab.merge ? tab.merge.dom : tab.view.dom);
      if (tab.jumpPending && tab.line) jumpToLine(tab);
      return;
    }
    Promise.all([ensureEditor(), tab.basePromise]).then(([E]) => {
      if (!host.isConnected || activeTab() !== tab || tab.view) return;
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

  async function loadBase(tab) {
    if (tab.baseFixed || tab.text == null || tab.truncated) return;
    const previous = tab.base;
    const result = await ctx.api.previewBase(tab.token);
    if (!tabs.includes(tab) || !result || !result.ok) return;
    tab.base = typeof result.base === "string" ? result.base : null;
    if (tab.token !== activeToken || tab.dirty) return;
    if (tab.view && tab.base !== previous) {
      // 并排视图、以及「有没有基线」的变化没法靠重配扩展切换：直接重建（此时没有未保存修改）
      if (tab.merge || (previous == null) !== (tab.base == null)) remountEditor(tab);
      else applyDiff(tab);
    }
    render(); // 标题栏的差异导航与正文上方的「上次提交 | 工作区」说明依赖基线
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
    refreshChanges();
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
  // 左侧列表：「改动」（git 工作区 vs HEAD）与「文件」（当前会话目录树，按需展开）
  // -------------------------------------------------------------------------

  function savePanePrefs() {
    try {
      localStorage.setItem(PANE_KEY, JSON.stringify({ visible: paneVisible, mode: paneMode }));
    } catch {
      // 隐私模式等场景忽略
    }
  }

  function togglePane() {
    paneVisible = !paneVisible;
    savePanePrefs();
    render();
  }

  async function refreshChanges() {
    const cwd = projectCwd();
    if (!cwd) {
      // 没有项目目录：cwd 记成空串，和 projectCwd() 一致，renderPane 不会再回头调用这里
      Object.assign(changes, { cwd: "", root: "", branch: "", files: [], key: "", loading: false, error: "", notRepo: false });
      renderTopbar();
      renderPane();
      return;
    }
    if (changes.cwd !== cwd) Object.assign(changes, { cwd, root: "", branch: "", files: [], key: "", loading: true, error: "", notRepo: false });
    let result;
    try {
      result = await ctx.api.gitWorkspaceChanges(cwd);
    } catch (error) {
      result = { ok: false, error: String((error && error.message) || error) };
    }
    if (changes.cwd !== cwd) return;
    const files = result && result.ok && Array.isArray(result.files) ? result.files : [];
    const error = result && !result.ok ? result.error || "无法读取改动" : "";
    const notRepo = !!(result && result.notRepo);
    const key = JSON.stringify([files.map((file) => [file.path, file.status, !!file.untracked, file.add || 0, file.del || 0]), error, notRepo]);
    const changed = key !== changes.key || changes.loading;
    Object.assign(changes, { root: (result && result.root) || "", branch: (result && result.branch) || "", files, key, loading: false, error, notRepo });
    if (changed) {
      renderTopbar();
      renderPane();
    }
  }

  function changesHtml() {
    if (changes.loading && !changes.files.length) return '<div class="fp-pane-note">正在读取改动…</div>';
    if (changes.notRepo) return '<div class="fp-pane-note">当前项目不是 Git 仓库。<br>切到「文件」可以浏览目录。</div>';
    if (changes.error && !changes.files.length) return `<div class="fp-pane-error">${escapeHtml(changes.error)}</div>`;
    if (!changes.files.length) return '<div class="fp-pane-note">工作区与上次提交一致，没有改动。</div>';
    const totals = changes.files.reduce((sum, file) => ({ add: sum.add + (file.add || 0), del: sum.del + (file.del || 0) }), { add: 0, del: 0 });
    const active = (activeTab()?.resolved || "").replace(/\\/g, "/").toLowerCase();
    const rows = changes.files.map((file) => {
      const status = file.status || "modified";
      const relative = String(file.path || "").replace(/\\/g, "/");
      const absolute = changes.root ? `${changes.root.replace(/[\\/]+$/, "")}/${relative}` : relative;
      const parts = relative.replace(/\/$/, "").split("/");
      const name = parts.pop();
      const openable = status !== "deleted" && !/[\\/]$/.test(String(file.path || ""));
      const stats = file.statsKnown
        ? `<span class="fp-change-stats"><span class="add">+${file.add || 0}</span><span class="del">-${file.del || 0}</span></span>`
        : "";
      return `<button type="button" class="fp-change-row${openable && absolute.toLowerCase() === active ? " active" : ""}${openable ? "" : " off"}" data-fp-change="${escapeHtml(absolute)}" data-status="${escapeHtml(status)}" data-openable="${openable}" data-tip="${escapeHtml(`${CHANGE_STATUS[status] ? CHANGE_STATUS[status].label : "改动"} · ${absolute}`)}">` +
        `<span class="fp-change-status ${escapeHtml(status)}">${CHANGE_STATUS[status] ? CHANGE_STATUS[status].glyph : "M"}</span>` +
        `<span class="fp-change-text"><span class="fp-change-name">${escapeHtml(name)}</span><span class="fp-change-dir">${escapeHtml(parts.join("/"))}</span></span>${stats}</button>`;
    }).join("");
    return `<div class="fp-pane-summary"><span>${changes.files.length} 个文件</span><span class="add">+${totals.add}</span><span class="del">-${totals.del}</span>` +
      (changes.branch ? `<span class="fp-pane-branch" data-tip="当前分支">⎇ ${escapeHtml(changes.branch)}</span>` : "") + "</div>" + rows;
  }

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
    const mode = event.target.closest("[data-fp-pane]");
    if (mode) {
      paneMode = mode.dataset.fpPane === "files" ? "files" : "changes";
      savePanePrefs();
      renderPane();
      return;
    }
    if (event.target.closest("[data-fp-pane-refresh]")) {
      if (paneMode === "changes") refreshChanges();
      else reloadTree();
      return;
    }
    const change = event.target.closest("[data-fp-change]");
    if (change) {
      if (change.dataset.openable === "false") {
        toast(change.dataset.status === "deleted" ? "这个文件已被删除，没有可编辑的内容" : "这是一个未跟踪的目录，在「文件」里查看", "info");
        return;
      }
      const status = change.dataset.status;
      open({ path: change.dataset.fpChange, base: status === "untracked" || status === "added" ? "" : undefined });
      return;
    }
    const row = event.target.closest("[data-fp-tree]");
    if (!row) return;
    const target = row.dataset.fpTree;
    if (row.dataset.kind === "dir") toggleTreeDir(target);
    else open({ path: target }).then((opened) => { if (opened === false) ctx.api.openPath(target, "", ""); });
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
    const root = projectCwd();
    if (root !== treeRoot) {
      treeRoot = root;
      treeDirs.clear();
    }
    const rows = [];
    if (root) treeRows(root, 0, rows);
    else rows.push('<div class="fp-pane-note">当前会话没有工作目录</div>');
    const name = root.replace(/[\\/]+$/, "").split(/[\\/]/).pop();
    return `<div class="fp-pane-root" data-tip="${escapeHtml(root)}">${escapeHtml(name || root || "文件")}</div>` + rows.join("");
  }

  function renderPane() {
    if (!paneEl) return;
    paneEl.hidden = !paneVisible;
    if (!paneVisible) return;
    const scrollTop = paneEl.scrollTop;
    paneEl.innerHTML =
      `<div class="fp-pane-head"><div class="fp-seg" role="group" aria-label="左侧列表">` +
      `<button type="button" class="${paneMode === "changes" ? "active" : ""}" data-fp-pane="changes" aria-pressed="${paneMode === "changes"}">改动</button>` +
      `<button type="button" class="${paneMode === "files" ? "active" : ""}" data-fp-pane="files" aria-pressed="${paneMode === "files"}">文件</button></div>` +
      `<button type="button" class="fp-icon" data-fp-pane-refresh aria-label="刷新列表" data-tip="刷新">${ICONS.reload}</button></div>` +
      (paneMode === "changes" ? changesHtml() : treeHtml());
    paneEl.scrollTop = scrollTop;
    if (paneMode === "changes") {
      if (changes.cwd !== projectCwd()) refreshChanges();
    } else {
      const root = projectCwd();
      if (root && !treeDirs.has(root)) loadTreeDir(root);
    }
  }

  // -------------------------------------------------------------------------
  // 交互
  // -------------------------------------------------------------------------

  function onTabsClick(event) {
    if (event.target.closest('[data-fp-act="pane"]')) {
      togglePane();
      return;
    }
    const closeBtn = event.target.closest("[data-fp-close]");
    if (closeBtn) {
      event.stopPropagation();
      closeTab(closeBtn.dataset.fpClose);
      return;
    }
    if (event.target.closest('[data-fp-act="collapse"]')) {
      setOpen(false);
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
    const layoutBtn = event.target.closest("[data-fp-layout]");
    if (layoutBtn) {
      setDiffLayout(layoutBtn.dataset.fpLayout);
      return;
    }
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
        if (tab.view) tab.view.dispatch({ effects: tab.compartments.wrap.reconfigure(tab.wrap ? window.PiEditor.EditorView.lineWrapping : []) });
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
