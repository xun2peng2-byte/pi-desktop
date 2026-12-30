"use strict";
/* global Terminal, FitAddon */

// ============================================================================
// SSH 工作区（中栏独立视图）：左侧 SFTP 文件，中间远程终端（可多开），右侧终端 AI 助手。
// 交互设计参考 rssh（https://github.com/rssh-org/rssh，MIT）。每个已打开的连接一个内部标签；
// 每个终端独占一条 SSH 连接，AI 对话按终端隔离（每个终端一个专用 pi 进程）。
// ============================================================================

window.SshWorkspace = (() => {
  const ICONS = {
    ssh: '<svg viewBox="0 0 16 16"><rect x="2.2" y="3" width="11.6" height="10" rx="2"/><path d="M4.5 6l2 2-2 2M8.4 10h3"/></svg>',
    plus: '<svg viewBox="0 0 16 16"><path d="M8 3.5v9M3.5 8h9"/></svg>',
    close: '<svg viewBox="0 0 16 16"><path d="M4.5 4.5l7 7M11.5 4.5l-7 7"/></svg>',
    folder: '<svg viewBox="0 0 16 16"><path d="M2.5 4.3h4l1.2 1.3h5.8v7H2.5z" stroke-linejoin="round"/></svg>',
    file: '<svg viewBox="0 0 16 16"><path d="M4 2.5h5l3 3v8H4z" stroke-linejoin="round"/><path d="M9 2.5v3h3" stroke-linejoin="round"/></svg>',
    up: '<svg viewBox="0 0 16 16"><path d="M8 12.5v-9M4.5 7L8 3.5 11.5 7"/></svg>',
    home: '<svg viewBox="0 0 16 16"><path d="M2.8 7.6L8 3.2l5.2 4.4M4.4 6.4v6.4h7.2V6.4"/></svg>',
    refresh: '<svg viewBox="0 0 16 16"><path d="M12.8 7.2A4.9 4.9 0 003.9 4.8M3.2 8.8a4.9 4.9 0 008.9 2.4M3.6 2.6v2.6h2.6M12.4 13.4v-2.6H9.8"/></svg>',
    newFolder: '<svg viewBox="0 0 16 16"><path d="M2.5 4.3h4l1.2 1.3h5.8v7H2.5z" stroke-linejoin="round"/><path d="M8 7.4v3.6M6.2 9.2h3.6"/></svg>',
    upload: '<svg viewBox="0 0 16 16"><path d="M8 10.5v-7M5.4 6.1L8 3.5l2.6 2.6M3 12.8h10"/></svg>',
    download: '<svg viewBox="0 0 16 16"><path d="M8 2.5v7M5.4 7.2L8 9.8l2.6-2.6M3 12.8h10"/></svg>',
    edit: '<svg viewBox="0 0 16 16"><path d="M10.8 2.8l2.4 2.4-7.6 7.6-3 .6.6-3z" stroke-linejoin="round"/></svg>',
    trash: '<svg viewBox="0 0 16 16"><path d="M3.2 4.5h9.6M6.2 2.5h3.6M5 4.5l.6 9h4.8l.6-9"/></svg>',
    copy: '<svg viewBox="0 0 16 16"><rect x="5.5" y="5.5" width="8" height="8" rx="1.6"/><path d="M10.5 5.5V3.8A1.3 1.3 0 009.2 2.5H3.8a1.3 1.3 0 00-1.3 1.3v5.4a1.3 1.3 0 001.3 1.3h1.7"/></svg>',
    terminal: '<svg viewBox="0 0 16 16"><path d="M3 4.5l3 3-3 3M7.5 11.5H13"/></svg>',
    target: '<svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="4.6"/><path d="M8 1.8v2.4M8 11.8v2.4M1.8 8h2.4M11.8 8h2.4"/></svg>',
    sparkle: '<svg viewBox="0 0 16 16"><path d="M8 2.2l1.3 3.4 3.5 1.3-3.5 1.3L8 11.6 6.7 8.2 3.2 6.9l3.5-1.3zM12.6 10.6l.6 1.5 1.5.6-1.5.6-.6 1.5-.6-1.5-1.5-.6 1.5-.6z" stroke-linejoin="round"/></svg>',
    send: '<svg viewBox="0 0 16 16"><path d="M8 13V3.5M4 7.5l4-4 4 4"/></svg>',
    stop: '<svg viewBox="0 0 16 16"><rect x="4.5" y="4.5" width="7" height="7" rx="1.4"/></svg>',
    forward: '<svg viewBox="0 0 16 16"><path d="M2.5 5.5h9M9 3l2.5 2.5L9 8M13.5 10.5h-9M7 8l-2.5 2.5L7 13"/></svg>',
    gear: '<svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="2.2"/><path d="M8 1.8v1.8M8 12.4v1.8M1.8 8h1.8M12.4 8h1.8M3.6 3.6l1.3 1.3M11.1 11.1l1.3 1.3M3.6 12.4l1.3-1.3M11.1 4.9l1.3-1.3"/></svg>',
    panel: '<svg viewBox="0 0 16 16"><rect x="2" y="2.8" width="12" height="10.4" rx="2"/><path d="M10 2.8v10.4"/></svg>',
    broom: '<svg viewBox="0 0 16 16"><path d="M10.5 2.5L7.2 7.6M4.4 8.2l4.5 2.8-1.6 2.6c-1.3-.2-3.2-1.4-4-2.5z" stroke-linejoin="round"/><path d="M3.8 11.3l-1 .9"/></svg>',
    chevron: '<svg viewBox="0 0 16 16"><path d="M6 4l4 4-4 4"/></svg>',
    check: '<svg viewBox="0 0 16 16"><path d="M3.5 8.5l3 3 6-6.5"/></svg>',
    shield: '<svg viewBox="0 0 16 16"><path d="M8 2l5 1.8v4c0 3-2.2 5.2-5 6.2-2.8-1-5-3.2-5-6.2v-4z" stroke-linejoin="round"/></svg>',
    activity: '<svg viewBox="0 0 16 16"><path d="M1.8 8.5h2.6l1.7-4.5 2.4 7.5 1.9-4.5 1.3 1.5h2.5" stroke-linejoin="round"/></svg>',
  };

  const MODES = [
    { value: "auto", label: "自动", hint: "只读命令直接执行，修改需确认" },
    { value: "ask", label: "每次询问", hint: "所有命令都需要确认" },
    { value: "readonly", label: "只读", hint: "只允许只读命令，修改一律拒绝" },
    { value: "full", label: "全部权限", hint: "只读与修改直接执行，高危仍需确认" },
  ];
  const LEVEL_LABELS = { read: "只读", write: "修改", danger: "高危" };
  const STORE = {
    files: "piDesktop.sshw.filesWidth",
    filesOpen: "piDesktop.sshw.filesOpen",
    ai: "piDesktop.sshw.aiWidth",
    aiOpen: "piDesktop.sshw.aiOpen",
    hidden: "piDesktop.sshw.showHidden",
    monitorOpen: "piDesktop.sshw.monitorOpen",
    monitorExpanded: "piDesktop.sshw.monitorExpanded",
    monitorInterval: "piDesktop.sshw.monitorInterval",
  };
  const SUGGESTIONS = [
    "看看这台服务器的整体状况：负载、内存、磁盘和最近的异常",
    "找出最近 1 小时的错误日志并总结原因",
    "哪些进程占用 CPU 和内存最多？",
  ];

  let ctx = null;
  let api = null;
  let mounted = false;
  let visible = false;
  let runtimePromise = null;
  let listenersBound = false;
  let activeConnId = null;
  const conns = new Map(); // connectionId → 连接视图
  const shells = new Map(); // shellId → 终端
  const pendingData = new Map();
  const pendingExit = new Map();
  const pendingState = new Map();
  const transfers = new Map();
  let creatingShellCount = 0;
  let resizeObserver = null;
  let ctxMenu = null;
  let lastConnectionsAt = 0;
  let lastLandingSig = "";
  let lastTabsSig = "";
  const CONNECTIONS_FRESH_MS = 5000;

  const $ = (selector, root) => (root || panel()).querySelector(selector);
  const panel = () => document.getElementById("ssh-panel");
  const esc = (value) => escapeHtml(value == null ? "" : String(value));
  const errorText = (error) => (error && error.message) || String(error || "未知错误");

  function readNumber(key, fallback, min, max) {
    try {
      const value = Number(localStorage.getItem(key));
      return Number.isFinite(value) && value >= min && value <= max ? value : fallback;
    } catch { return fallback; }
  }
  function writeStore(key, value) {
    try { localStorage.setItem(key, String(value)); } catch { /* 隐私模式 */ }
  }
  function readFlag(key, fallback) {
    try {
      const value = localStorage.getItem(key);
      return value == null ? fallback : value === "1";
    } catch { return fallback; }
  }

  function endpoint(connection) {
    if (!connection) return "";
    return `${connection.username}@${connection.host}${Number(connection.port) === 22 ? "" : `:${connection.port}`}`;
  }

  function formatBytes(bytes) {
    const value = Number(bytes) || 0;
    if (value < 1024) return `${value} B`;
    if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
    if (value < 1024 * 1024 * 1024) return `${(value / 1024 / 1024).toFixed(1)} MB`;
    return `${(value / 1024 / 1024 / 1024).toFixed(2)} GB`;
  }

  function formatTime(ms) {
    if (!ms) return "";
    const date = new Date(ms);
    const pad = (value) => String(value).padStart(2, "0");
    const sameYear = date.getFullYear() === new Date().getFullYear();
    return `${sameYear ? "" : `${date.getFullYear()}-`}${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
  }

  const joinPath = (directory, name) => `${String(directory || "/").replace(/\/+$/, "")}/${name}`;
  function parentPath(directory) {
    const trimmed = String(directory || "/").replace(/\/+$/, "");
    const index = trimmed.lastIndexOf("/");
    return index <= 0 ? "/" : trimmed.slice(0, index);
  }
  /** 单引号包裹，供粘贴到 shell。 */
  const shellQuote = (value) => (/^[\w./@%+=:,-]+$/.test(value) ? value : `'${String(value).replace(/'/g, "'\\''")}'`);

  function cssVar(name, fallback, style = null) {
    const resolved = style || getComputedStyle(document.documentElement);
    const value = resolved.getPropertyValue(name).trim();
    return value || fallback;
  }

  function terminalTheme() {
    const style = getComputedStyle(document.documentElement);
    const v = (name, fallback) => cssVar(name, fallback, style);
    return {
      background: v("--bg", "#111113"),
      foreground: v("--text", "#e7e7ea"),
      cursor: v("--text", "#e7e7ea"),
      cursorAccent: v("--bg", "#111113"),
      selectionBackground: v("--accent-soft", "rgba(110,168,254,.2)"),
      black: "#161619", red: v("--red", "#ff5f57"), green: v("--green", "#32d74b"), yellow: v("--yellow", "#ffd60a"),
      blue: "#5e9cff", magenta: "#c586c0", cyan: "#4ec9b0", white: "#d7d7da",
      brightBlack: "#74747c", brightRed: "#ff817a", brightGreen: "#69e17d", brightYellow: "#ffe36e",
      brightBlue: "#8bb8ff", brightMagenta: "#d9a0d4", brightCyan: "#7de1cb", brightWhite: "#ffffff",
    };
  }

  function ensureRuntime() {
    if (window.Terminal && window.FitAddon) return Promise.resolve();
    if (!runtimePromise) {
      runtimePromise = LazyPanels.loadSequential([
        "../../node_modules/@xterm/xterm/css/xterm.css",
        "../../node_modules/@xterm/xterm/lib/xterm.js",
        "../../node_modules/@xterm/addon-fit/lib/addon-fit.js",
      ]).then(() => {
        if (!window.Terminal || !window.FitAddon) throw new Error("xterm 运行时未注册");
      }).catch((error) => {
        runtimePromise = null;
        throw error;
      });
    }
    return runtimePromise;
  }

  // ---------------------------------------------------------------------------
  // 面板生命周期（WorkspaceTabs 调用）
  // ---------------------------------------------------------------------------

  function init(context) {
    ctx = context;
    api = context.api;
    bindGlobalListeners();
  }

  function mount() {
    if (mounted) return;
    mounted = true;
    const root = panel();
    root.innerHTML =
      `<div class="sshw-bar ui-panel-head">` +
        `<span class="ui-panel-title">${ICONS.ssh}SSH</span>` +
        `<div class="sshw-tabs" data-sshw-tabs role="tablist" aria-label="已打开的 SSH 连接"></div>` +
        `<button class="sshw-bar-btn" data-sshw-open-picker data-tip="打开连接" aria-label="打开连接">${ICONS.plus}</button>` +
        `<span class="sshw-bar-spacer"></span>` +
        `<button class="btn" data-sshw-forwards data-tip="端口转发">端口转发</button>` +
        `<button class="btn" data-sshw-manage data-tip="添加、编辑、导入 SSH 连接">管理连接</button>` +
        `<span class="ui-panel-sep" aria-hidden="true"></span>` +
        `<button class="ui-icon-btn" data-sshw-close-panel data-tip="回到会话" aria-label="回到会话">${ICONS.close}</button>` +
      `</div>` +
      `<div class="sshw-body" data-sshw-body><div class="sshw-landing" data-sshw-landing><span class="spinner"></span></div></div>`;
    root.addEventListener("click", onPanelClick);
    root.addEventListener("dblclick", onPanelDblClick);
    root.addEventListener("keydown", onPanelKeydown);
    root.addEventListener("contextmenu", onPanelContextMenu);
    root.addEventListener("change", onPanelChange);
    root.addEventListener("input", onPanelInput);
    root.addEventListener("dragover", onDragOver);
    root.addEventListener("dragleave", onDragLeave);
    root.addEventListener("drop", onDrop);
    root.addEventListener("pointerdown", onSplitterDown);
    UiSelect.bind(root);
    document.addEventListener("click", (event) => {
      if (ctxMenu && !event.target.closest(".sshw-ctx")) closeCtxMenu();
      if (!event.target.closest("[data-sshw-picker], [data-sshw-open-picker], [data-sshw-history]")) closePicker();
    });
    resizeObserver = new ResizeObserver(() => scheduleFit(false));
    window.addEventListener("pi:layout-resize-commit", () => {
      if (visible) scheduleFit(false, { immediate: true });
    });
  }

  /** options.connectionId：从 SSH 连接列表「打开终端 / 文件」进入时直接打开这条连接。 */
  function openContext(options = {}) {
    mount();
    visible = true;
    panel().classList.remove("hidden");
    showActive();
    // 进入工作区后就可以准备本地终端资源，不必等选中服务器后才开始加载。
    if (!runtimePromise) ensureRuntime().catch(() => { /* 打开终端时可重试并提示 */ });
    if (options && options.connectionId) return open(options.connectionId, { path: options.path || "" });
    if (lastConnectionsAt && Date.now() - lastConnectionsAt < CONNECTIONS_FRESH_MS) {
      return Promise.resolve();
    }
    return refreshConnections().then(() => {
      if (!visible) return;
      if (!conns.get(activeConnId)) renderLanding();
      renderTabs();
    });
  }

  function clearContext() {
    visible = false;
    if (fitFrame) {
      cancelAnimationFrame(fitFrame);
      fitFrame = 0;
    }
    if (fitSettleTimer) {
      clearTimeout(fitSettleTimer);
      fitSettleTimer = 0;
    }
    fitImmediatePending = false;
    syncMonitors();
    closeCtxMenu();
    closePicker();
    panel()?.classList.add("hidden");
  }

  /** 关闭工作区视图：只收起，已打开的终端与 AI 对话保留（再次进入即恢复）。 */
  function closeContext() {
    clearContext();
  }

  function isOpen() {
    return visible;
  }

  async function refreshConnections() {
    try {
      const result = await api.sshList();
      if (result && result.ok) {
        ctx.state.sshConnections = result.connections || [];
        ctx.state.sshForwards = result.forwards || [];
        ctx.state.sshRuntime = result.runtime || ctx.state.sshRuntime;
        lastConnectionsAt = Date.now();
      }
    } catch { /* 沿用已有快照 */ }
  }

  function savedConnections() {
    return Array.isArray(ctx.state.sshConnections) ? ctx.state.sshConnections : [];
  }

  // ---------------------------------------------------------------------------
  // 顶栏：已打开连接的标签 + 打开连接选单
  // ---------------------------------------------------------------------------

  function renderTabs() {
    const root = $("[data-sshw-tabs]");
    if (!root) return;
    const entries = [...conns.values()].map((conn) => {
      const live = [...conn.shells.values()].some((shell) => !shell.exited);
      const status = conn.error ? "error" : conn.opening ? "pending" : live ? "live" : "idle";
      return { id: conn.id, name: conn.connection.name, status, active: conn.id === activeConnId };
    });
    const sig = entries.map((item) => `${item.id}:${item.status}:${item.active}:${item.name}`).join("|");
    if (sig === lastTabsSig) return;
    lastTabsSig = sig;
    root.innerHTML = entries.map((item) =>
      `<div class="sshw-tab${item.active ? " active" : ""}" role="tab" aria-selected="${item.active}" tabindex="0" data-sshw-tab="${esc(item.id)}">` +
        `<span class="sshw-dot ${item.status}"></span>` +
        `<span class="sshw-tab-name">${esc(item.name)}</span>` +
        `<button class="sshw-tab-close" data-sshw-close-conn="${esc(item.id)}" data-tip="关闭连接（断开全部终端）" aria-label="关闭连接">${ICONS.close}</button>` +
      `</div>`
    ).join("");
  }

  function togglePicker(anchor) {
    if ($('[data-sshw-picker="connections"]')) return closePicker();
    const connections = savedConnections();
    const rows = connections.length
      ? connections.map((connection) => `<button class="sshw-picker-row" data-sshw-open="${esc(connection.id)}">` +
          `<span class="sshw-picker-icon">${ICONS.ssh}</span><span class="sshw-picker-copy"><span>${esc(connection.name)}</span>` +
          `<span class="mono">${esc(endpoint(connection))}</span></span>${conns.has(connection.id) ? '<span class="sshw-picker-open">已打开</span>' : ""}</button>`).join("")
      : `<div class="sshw-picker-empty">还没有 SSH 连接</div>`;
    showPicker(anchor, "connections", rows + `<div class="sshw-picker-sep"></div><button class="sshw-picker-row" data-sshw-manage>${ICONS.gear}<span>管理连接…</span></button>`);
  }

  function showPicker(anchor, kind, rows) {
    closePicker();
    const menu = document.createElement("div");
    menu.className = "sshw-picker";
    menu.dataset.sshwPicker = kind;
    menu.innerHTML = rows;
    panel().appendChild(menu);
    const rect = anchor.getBoundingClientRect();
    const host = panel().getBoundingClientRect();
    menu.style.left = `${Math.max(8, Math.min(rect.left - host.left, host.width - menu.offsetWidth - 8))}px`;
    menu.style.top = `${rect.bottom - host.top + 4}px`;
  }

  async function toggleHistory(conn, anchor) {
    if ($('[data-sshw-picker="history"]')) return closePicker();
    const result = await api.sshAiHistory(conn.id);
    if (!visible || activeConnId !== conn.id || !anchor.isConnected) return;
    if (!result.ok) { ctx.toast(result.error, "error"); return; }
    const rows = result.conversations.map((item) => {
      const date = new Date(item.updatedAt).toLocaleString();
      return `<button class="sshw-picker-row" data-sshw-resume="${esc(item.id)}"><span class="sshw-picker-copy">` +
        `<span>${esc(item.title || "SSH 对话")}</span><span class="mono">${esc(date)}</span></span></button>`;
    }).join("");
    showPicker(anchor, "history", rows || '<div class="sshw-picker-empty">暂无可打开的历史对话</div>');
    const menu = $('[data-sshw-picker="history"]');
    menu.dataset.sshwConn = conn.id;
    menu.querySelector("button")?.focus();
  }

  function closePicker() {
    $("[data-sshw-picker]")?.remove();
  }

  function openManager(view) {
    LazyPanels.loadSequential(["styles-ssh.css", "ssh-suggest.js", "ssh-manager.js"])
      .then(() => {
        if (view === "forwards" && window.SshManager.openForwards) return window.SshManager.openForwards();
        if (view === "import" && window.SshManager.openImport) return window.SshManager.openImport();
        return window.SshManager.open();
      })
      .catch((error) => ctx.toast(`SSH 连接加载失败：${errorText(error)}`, "error"));
  }

  // ---------------------------------------------------------------------------
  // 未打开连接时：已保存连接列表
  // ---------------------------------------------------------------------------

  function renderLanding({ force = false } = {}) {
    const root = $("[data-sshw-landing]");
    if (!root) return;
    const connections = savedConnections();
    const sig = connections.map((c) => `${c.id}:${c.name}:${c.username}:${c.host}:${c.port}:${conns.has(c.id)}`).join("|");
    if (!force && sig === lastLandingSig && root.querySelector(".sshw-landing-inner")) return;
    lastLandingSig = sig;
    root.innerHTML =
      `<div class="sshw-landing-inner ui-empty-state">` +
        `<span class="ui-empty-state-icon">${ICONS.ssh}</span>` +
        `<div class="ui-empty-state-title">${connections.length ? "选择一台服务器" : "添加第一台服务器"}</div>` +
        `<div class="ui-empty-state-desc">在同一个工作区管理远程文件和终端，AI 运维助手按当前权限模式执行命令。</div>` +
        `<div class="ssh-suggest-slot" data-sshw-suggest-slot></div>` +
        (connections.length
          ? `<div class="ui-empty-state-list">${connections.map((connection) => `
              <button class="ui-choice" data-sshw-open="${esc(connection.id)}">${ICONS.ssh}
                <span class="ui-choice-text">${esc(connection.name)}<small class="mono">${esc(endpoint(connection))}</small></span>
                <span class="ui-choice-go">${conns.has(connection.id) ? "切换" : "连接"} ›</span>
              </button>`).join("")}</div>`
          : "") +
        `<div class="ui-empty-state-actions"><button class="btn${connections.length ? "" : " btn-send"}" data-sshw-manage>${connections.length ? "管理连接" : "添加 SSH 连接"}</button></div>` +
      `</div>`;
    // 先让已保存连接可选，再扫描本地 SSH 配置和私钥文件。
    if (typeof requestIdleCallback === "function") {
      const slot = root.querySelector("[data-sshw-suggest-slot]");
      requestIdleCallback(() => {
        if (slot?.isConnected) mountLocalSuggest(root);
      }, { timeout: 500 });
    } else mountLocalSuggest(root);
  }

  /** 本机 ~/.ssh/config 里还没导入的主机：首页给一条一键导入提示 */
  function mountLocalSuggest(root) {
    if (!window.SshLocalSuggest || root.hidden) return;
    window.SshLocalSuggest.mount(root.querySelector("[data-sshw-suggest-slot]"), {
      existing: savedConnections(),
      toast: ctx.toast,
      onReview: () => openManager("import"),
      onImported: async (result) => {
        if (Array.isArray(result.connections)) ctx.state.sshConnections = result.connections;
        else await refreshConnections();
        renderLanding();
      },
    });
  }

  function showActive() {
    const landing = $("[data-sshw-landing]");
    if (!landing) return;
    const conn = conns.get(activeConnId);
    landing.hidden = !!conn;
    if (!conn && (lastConnectionsAt || savedConnections().length)) renderLanding();
    for (const item of conns.values()) item.el.hidden = item !== conn;
    renderTabs();
    syncMonitors();
    if (conn) scheduleFit(true, { immediate: true });
  }

  // ---------------------------------------------------------------------------
  // 连接视图
  // ---------------------------------------------------------------------------

  /** 打开（或切到）连接：终端认证成功后并行打开 SFTP，未知主机只确认一次指纹。 */
  /** connectionId 也接受连接的准确名称（会话里的 pi://ssh 链接通常写名称）；path 给定时 SFTP 定位到该目录。 */
  async function open(connectionId, { path = "" } = {}) {
    mount();
    closePicker();
    const reveal = (conn) => {
      if (!path) return;
      if (conn.sftp) loadDirectory(conn, path);
      else {
        conn.pendingSftpPath = path;
        if (conn.shells.size) openSftp(conn);
      }
    };
    if (conns.has(connectionId)) {
      activateConn(connectionId);
      reveal(conns.get(connectionId));
      return;
    }
    const key = String(connectionId || "");
    if (Date.now() - lastConnectionsAt >= CONNECTIONS_FRESH_MS || !savedConnections().some((item) => item.id === key)) {
      await refreshConnections();
    }
    const named = savedConnections().filter((item) => String(item.name || "").toLocaleLowerCase() === key.toLocaleLowerCase());
    const connection = savedConnections().find((item) => item.id === key) || (named.length === 1 ? named[0] : null);
    if (!connection) {
      if (!conns.get(activeConnId)) renderLanding();
      ctx.toast(`SSH 连接「${key}」不存在或已删除`, "error");
      return;
    }
    if (conns.has(connection.id)) {
      activateConn(connection.id);
      reveal(conns.get(connection.id));
      return;
    }
    const conn = createConn(connection);
    if (path) conn.pendingSftpPath = path;
    conns.set(connection.id, conn);
    conn.opening = true;
    activateConn(connection.id);
    const shell = await newShell(conn, { restore: true });
    conn.opening = false;
    if (conns.get(conn.id) !== conn) return;
    if (!shell && !conn.shells.size) {
      conn.error = true;
      renderTabs();
      return;
    }
    renderTabs();
    syncMonitors();
  }

  function createConn(connection) {
    const el = document.createElement("div");
    el.className = "sshw-conn";
    el.dataset.sshwConn = connection.id;
    const filesWidth = readNumber(STORE.files, 280, 180, 640);
    const aiWidth = readNumber(STORE.ai, 360, 280, 720);
    const filesOpen = readFlag(STORE.filesOpen, true);
    const aiOpen = readFlag(STORE.aiOpen, true);
    const monitorOpen = readFlag(STORE.monitorOpen, true);
    const monitorExpanded = readFlag(STORE.monitorExpanded, false);
    const monitorInterval = readNumber(STORE.monitorInterval, 3000, 1500, 30000);
    const filesId = `sshw-files-${esc(connection.id)}`;
    el.style.setProperty("--sshw-files-w", `${filesWidth}px`);
    el.style.setProperty("--sshw-ai-w", `${aiWidth}px`);
    el.classList.toggle("files-collapsed", !filesOpen);
    el.classList.toggle("ai-collapsed", !aiOpen);
    el.innerHTML =
      `<div class="sshw-head">` +
        `<span class="sshw-head-icon">${ICONS.ssh}</span>` +
        `<div class="sshw-head-copy"><div class="sshw-head-name">${esc(connection.name)}</div>` +
        `<div class="sshw-head-meta"><span class="mono">${esc(endpoint(connection))}</span><span data-sshw-sysinfo></span></div></div>` +
        `<span class="sshw-bar-spacer"></span>` +
        `<button class="sshw-bar-btn text" data-sshw-history data-tip="在新终端中打开历史对话">历史对话</button>` +
        `<button class="sshw-bar-btn text" data-sshw-new-shell data-tip="新开一个终端（独立连接与 AI 对话）">${ICONS.plus}<span>新终端</span></button>` +
        `<button class="sshw-bar-btn text${monitorOpen ? " active" : ""}" data-sshw-toggle-monitor data-tip="显示 / 隐藏服务器性能监控">${ICONS.activity}<span>监控</span></button>` +
        `<button class="sshw-bar-btn text${aiOpen ? " active" : ""}" data-sshw-toggle-ai data-tip="显示 / 隐藏 AI 助手">${ICONS.sparkle}<span>AI 助手</span></button>` +
      `</div>` +
      `<div class="sshw-monitor" data-sshw-monitor${monitorOpen ? "" : " hidden"}></div>` +
      `<div class="sshw-main">` +
        `<aside class="sshw-files" data-sshw-files id="${filesId}">` +
          `<div class="sshw-files-bar">` +
            `<button class="ssh-icon-button" data-sshw-toggle-files="collapse" aria-controls="${filesId}" aria-expanded="true" data-tip="收起文件栏" aria-label="收起文件栏">${ICONS.panel}</button>` +
            `<button class="ssh-icon-button" data-sftp-up data-tip="上级目录" aria-label="上级目录">${ICONS.up}</button>` +
            `<button class="ssh-icon-button" data-sftp-home data-tip="主目录" aria-label="主目录">${ICONS.home}</button>` +
            `<button class="ssh-icon-button" data-sftp-follow data-tip="定位到终端当前目录" aria-label="定位到终端目录">${ICONS.target}</button>` +
            `<span class="sshw-bar-spacer"></span>` +
            `<button class="ssh-icon-button" data-sftp-mkdir data-tip="新建文件夹" aria-label="新建文件夹">${ICONS.newFolder}</button>` +
            `<button class="ssh-icon-button" data-sftp-upload data-tip="上传文件（也可直接拖入）" aria-label="上传">${ICONS.upload}</button>` +
            `<button class="ssh-icon-button" data-sftp-refresh data-tip="刷新" aria-label="刷新">${ICONS.refresh}</button>` +
          `</div>` +
          `<input class="sshw-path mono" data-sftp-path spellcheck="false" aria-label="远端路径" placeholder="正在连接…">` +
          `<div class="sshw-file-list" data-sftp-list tabindex="-1"><div class="sshw-note"><span class="spinner"></span>等待终端连接…</div></div>` +
          `<div class="sshw-transfers" data-sftp-transfers></div>` +
          `<label class="sshw-hidden-toggle"><input type="checkbox" data-sftp-hidden ${readFlag(STORE.hidden, false) ? "checked" : ""}>显示隐藏文件</label>` +
        `</aside>` +
        `<div class="sshw-splitter" data-sshw-split="files" role="separator" aria-orientation="vertical" aria-label="调整文件栏宽度"></div>` +
        `<section class="sshw-term">` +
          `<div class="sshw-term-bar">` +
            `<button class="ssh-icon-button" data-sshw-toggle-files="expand" aria-controls="${filesId}" aria-expanded="false" data-tip="展开文件栏" aria-label="展开文件栏">${ICONS.panel}</button>` +
            `<div class="sshw-term-tabs" data-sshw-term-tabs role="tablist"></div>` +
          `</div>` +
          `<div class="sshw-term-stage" data-sshw-stage><div class="sshw-note" data-sshw-stage-note><span class="spinner"></span>正在连接 ${esc(connection.name)}…</div></div>` +
        `</section>` +
        `<div class="sshw-splitter" data-sshw-split="ai" role="separator" aria-orientation="vertical" aria-label="调整 AI 栏宽度"></div>` +
        `<aside class="sshw-ai" data-sshw-ai></aside>` +
      `</div>`;
    $("[data-sshw-body]").appendChild(el);
    const conn = {
      id: connection.id,
      connection,
      el,
      shells: new Map(),
      activeShellId: null,
      sftp: null,
      opening: false,
      error: false,
      showHidden: readFlag(STORE.hidden, false),
      monitor: {
        open: monitorOpen,
        expanded: monitorExpanded,
        intervalMs: monitorInterval,
        active: false,
        sample: null,
        history: [],
        error: "",
      },
    };
    resizeObserver?.observe($("[data-sshw-stage]", el));
    renderMonitor(conn);
    renderAi(conn);
    return conn;
  }

  function activateConn(id) {
    activeConnId = conns.has(id) ? id : null;
    showActive();
  }

  async function closeConn(id) {
    const conn = conns.get(id);
    if (!conn) return;
    const live = [...conn.shells.values()].filter((shell) => !shell.exited).length;
    const busy = [...conn.shells.values()].some((shell) => shell.ai.busy);
    if ((live >= 1 || busy) && !await ctx.confirmDialog({
      title: "关闭 SSH 连接",
      message: `将断开「${conn.connection.name}」的 ${live} 个活动终端${busy ? "，并停止正在进行的 AI 任务" : ""}。`,
      okText: "关闭",
      danger: true,
    })) return;
    for (const shell of [...conn.shells.values()]) disposeShell(shell, true);
    if (conn.monitor) {
      conn.monitor.syncSeq = (conn.monitor.syncSeq || 0) + 1;
      if (conn.monitor.active) {
        conn.monitor.active = false;
        api.sshMonitorStop?.(conn.id).catch(() => {});
      }
    }
    if (conn.sftp) {
      conn.sftp.renderToken = (conn.sftp.renderToken || 0) + 1;
      if (conn.sftp.renderFrame) {
        cancelAnimationFrame(conn.sftp.renderFrame);
        conn.sftp.renderFrame = 0;
      }
      api.sshSftpClose(conn.sftp.sessionId).catch(() => {});
    }
    const stage = $("[data-sshw-stage]", conn.el);
    if (stage) resizeObserver?.unobserve(stage);
    conn.el.remove();
    conns.delete(id);
    if (activeConnId === id) activeConnId = conns.keys().next().value || null;
    showActive();
  }

  function renderSysInfo(conn) {
    const shell = activeShell(conn);
    const target = $("[data-sshw-sysinfo]", conn.el);
    if (!target) return;
    const info = shell ? shell.info || {} : {};
    const parts = [info.os || "", info.shell ? info.shell.replace(/^.*\//, "") : ""].filter(Boolean);
    target.textContent = parts.length ? ` · ${parts.join(" · ")}` : "";
  }

  // ---------------------------------------------------------------------------
  // 终端
  // ---------------------------------------------------------------------------

  const activeShell = (conn) => (conn ? conn.shells.get(conn.activeShellId) || null : null);

  async function newShell(conn, conversation) {
    const stage = $("[data-sshw-stage]", conn.el);
    const note = $("[data-sshw-stage-note]", conn.el);
    let filesReady = null;
    const wantFiles = () => conn.pendingSftpPath || !conn.el.classList.contains("files-collapsed");
    const prepareFiles = () => {
      if (conns.get(conn.id) === conn && wantFiles() && !conn.sftp && !conn.sftpOpening && !filesReady) {
        filesReady = requestSftp(conn);
      }
    };
    try {
      await ensureRuntime();
      if (conns.get(conn.id) !== conn) return null;
      const rect = stage.getBoundingClientRect();
      const cols = Math.max(40, Math.floor((rect.width - 16) / 7.8)) || 100;
      const rows = Math.max(8, Math.floor((rect.height - 12) / 18)) || 30;
      creatingShellCount += 1;
      let result;
      try {
        result = await api.sshShellOpen(conn.id, { cols, rows, ...conversation }, conversation?.restore ? prepareFiles : undefined);
      } finally {
        creatingShellCount = Math.max(0, creatingShellCount - 1);
      }
      if (!result || !result.ok) throw new Error((result && result.error) || "无法打开终端");
      if (conns.get(conn.id) !== conn) {
        pendingState.delete(result.shell.id);
        api.sshShellClose(result.shell.id).catch(() => {});
        return null;
      }
      note?.remove();
      const summary = pendingState.get(result.shell.id) || result.shell;
      pendingState.delete(result.shell.id);
      const shell = mountShell(conn, summary, result.aiHistory, { cols, rows });
      if (conversation?.restore && wantFiles() && !conn.sftp && !conn.sftpOpening) {
        openSftp(conn, filesReady);
        filesReady = null;
      }
      return shell;
    } catch (error) {
      if (note) note.innerHTML = `<div class="ssh-error">${esc(errorText(error))}</div><button class="btn" data-sshw-retry>重试</button>`;
      else ctx.showErrorToast(`「${conn.connection.name}」新终端打开失败`, errorText(error));
      const sftpList = $("[data-sftp-list]", conn.el);
      if (sftpList && !conn.sftp) {
        sftpList.innerHTML = `<div class="sshw-empty">终端连接失败，SFTP 未就绪</div>`;
      }
      return null;
    } finally {
      // 等待 PTY 时关闭连接、收起文件栏或打开失败，归还已提前启动的文件会话。
      filesReady?.then((result) => {
        if (result?.ok) api.sshSftpClose(result.sessionId).catch(() => {});
      });
    }
  }

  function mountShell(conn, summary, history = [], initDims = { cols: 100, rows: 30 }) {
    const container = document.createElement("div");
    container.className = "sshw-term-instance";
    container.dataset.sshwShell = summary.id;
    $("[data-sshw-stage]", conn.el).appendChild(container);
    const fitAddon = new FitAddon.FitAddon();
    const terminal = new Terminal({
      cols: initDims.cols,
      rows: initDims.rows,
      cursorBlink: true,
      cursorStyle: "bar",
      fontFamily: cssVar("--mono", "Menlo, Consolas, monospace"),
      fontSize: 13,
      lineHeight: 1.3,
      scrollback: 8000,
      allowTransparency: true,
      allowProposedApi: true,
      theme: terminalTheme(),
      linkHandler: { activate: (_event, uri) => /^https?:\/\//i.test(uri) && api.openExternal(uri) },
    });
    terminal.loadAddon(fitAddon);
    if (typeof TerminalUnicode !== "undefined" && typeof TerminalUnicode.enableUnicode11 === "function") {
      TerminalUnicode.enableUnicode11(terminal);
    }
    terminal.open(container);
    const index = Math.max(0, ...[...conn.shells.values()].map((item) => item.index)) + 1;
    const shell = {
      id: summary.id,
      conn,
      index,
      container,
      terminal,
      fitAddon,
      scrollGuard: typeof TerminalXterm !== "undefined" && typeof TerminalXterm.attachScrollGuard === "function"
        ? TerminalXterm.attachScrollGuard(terminal)
        : null,
      info: summary.info || {},
      integration: !!summary.integration,
      cwd: summary.cwd || "",
      exited: false,
      lastCols: initDims.cols,
      lastRows: initDims.rows,
      suppressCtrlCRepeat: false,
      ai: { messages: [], busy: false, mode: "auto", model: "", rules: [], draft: "" },
    };
    shells.set(shell.id, shell);
    conn.shells.set(shell.id, shell);
    for (const event of history) onAiEvent({ ...event, shellId: shell.id });
    terminal.onData((data) => {
      if (shell.exited) return;
      shell.scrollGuard?.noteUserInput(data);
      api.sshShellWrite(shell.id, data);
    });
    terminal.attachCustomKeyEventHandler((event) => clipboardShortcut(shell, event));
    const buffered = pendingData.get(shell.id);
    if (buffered) {
      terminal.write(buffered);
      pendingData.delete(shell.id);
    }
    const earlyExit = pendingExit.get(shell.id);
    if (earlyExit) {
      markExited(shell, earlyExit);
      pendingExit.delete(shell.id);
    }
    activateShell(conn, shell.id);
    loadAiState(shell);
    return shell;
  }

  async function writeShellClipboardText(text) {
    const value = String(text == null ? "" : text);
    try {
      if (api && typeof api.writeClipboardText === "function") {
        const res = await api.writeClipboardText(value);
        if (res && res.ok) return true;
      }
    } catch {
      // 回退浏览器剪贴板 API
    }
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
        await navigator.clipboard.writeText(value);
        return true;
      }
    } catch {
      // 忽略剪贴板写入错误
    }
    return false;
  }

  async function readShellClipboardText() {
    try {
      if (api && typeof api.readClipboardText === "function") {
        const res = await api.readClipboardText();
        if (res && res.ok && typeof res.text === "string") return res.text;
      }
    } catch {
      // 回退浏览器剪贴板 API
    }
    try {
      if (navigator.clipboard && typeof navigator.clipboard.readText === "function") {
        return (await navigator.clipboard.readText()) || "";
      }
    } catch {
      // 忽略剪贴板读取错误
    }
    return "";
  }

  async function pasteIntoShell(shell, { allowCtrlVFallback = true, forceCtrlVFallback = false } = {}) {
    if (!shell || shell.exited || !shell.terminal) return false;
    if (typeof TerminalClipboard !== "undefined") {
      const payload = await TerminalClipboard.resolveTerminalPastePayload({
        api,
        readText: readShellClipboardText,
        isLocal: false,
        isWindows: false,
        imageStrategy: "ctrl-v",
        allowCtrlVFallback,
        forceCtrlVFallback,
      });
      if (shell.exited) return false;
      if (payload.kind === "text") {
        shell.terminal.paste(payload.text);
        return true;
      }
      if (payload.kind === "ctrl-v") {
        shell.scrollGuard?.noteUserInput("\x16");
        api.sshShellWrite(shell.id, "\x16");
        return true;
      }
      return false;
    }
    const text = await readShellClipboardText();
    if (shell.exited) return false;
    if (text) {
      shell.terminal.paste(text);
      return true;
    }
    if (allowCtrlVFallback && forceCtrlVFallback) {
      shell.scrollGuard?.noteUserInput("\x16");
      api.sshShellWrite(shell.id, "\x16");
    }
    return false;
  }

  function clipboardShortcut(shell, event) {
    const low = String(event.key || "").toLowerCase();
    const isKeyC = event.code === "KeyC" || low === "c";
    const isKeyV = event.code === "KeyV" || low === "v";
    const isInsert = event.code === "Insert" || event.key === "Insert";

    if (event.type === "keyup") {
      if (isKeyC || event.key === "Control") shell.suppressCtrlCRepeat = false;
      return true;
    }
    if (event.type !== "keydown") return true;

    const isMac = typeof PiPlatform !== "undefined" ? !!PiPlatform.isMac : /Macintosh|Mac OS X/i.test(navigator.userAgent || "");
    const isMacCopyPaste = isMac && event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey;
    const isShiftCopyPaste = (event.ctrlKey || event.metaKey) && event.shiftKey && !event.altKey;
    const isWinCtrlOnly = !isMac && event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey;
    const isCtrlInsert = !isMac && event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey && isInsert;
    const isShiftInsert = !isMac && event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey && isInsert;

    if (((isMacCopyPaste || isShiftCopyPaste) && isKeyC) || isCtrlInsert) {
      event.preventDefault();
      if (shell.terminal.hasSelection()) writeShellClipboardText(shell.terminal.getSelection());
      return false;
    }
    if (isWinCtrlOnly && isKeyC) {
      if (shell.terminal.hasSelection()) {
        event.preventDefault();
        shell.suppressCtrlCRepeat = true;
        writeShellClipboardText(shell.terminal.getSelection());
        shell.terminal.clearSelection();
        return false;
      }
      if (event.repeat && shell.suppressCtrlCRepeat) {
        event.preventDefault();
        return false;
      }
      shell.suppressCtrlCRepeat = false;
      return true;
    }
    if (isWinCtrlOnly && isKeyV) {
      event.preventDefault();
      pasteIntoShell(shell, { allowCtrlVFallback: true, forceCtrlVFallback: true });
      return false;
    }
    if (((isMacCopyPaste || isShiftCopyPaste) && isKeyV) || isShiftInsert) {
      event.preventDefault();
      pasteIntoShell(shell, { allowCtrlVFallback: true, forceCtrlVFallback: false });
      return false;
    }
    return true;
  }

  function activateShell(conn, shellId) {
    if (!conn.shells.has(shellId)) return;
    conn.activeShellId = shellId;
    for (const shell of conn.shells.values()) shell.container.hidden = shell.id !== shellId;
    conn.shells.get(shellId)?.scrollGuard?.syncViewport();
    renderTermTabs(conn);
    renderSysInfo(conn);
    renderAi(conn);
    scheduleFit(true, { immediate: true });
  }

  function renderTermTabs(conn) {
    const root = $("[data-sshw-term-tabs]", conn.el);
    if (!root) return;
    root.innerHTML = [...conn.shells.values()].map((shell) => {
      const name = (shell.info.shell || "").replace(/^.*\//, "") || "shell";
      const busy = shell.ai.busy ? '<span class="sshw-term-ai" data-tip="AI 正在这个终端工作">AI</span>' : "";
      return `<div class="sshw-term-tab${shell.id === conn.activeShellId ? " active" : ""}${shell.exited ? " exited" : ""}" role="tab" tabindex="0" data-sshw-term-tab="${esc(shell.id)}">` +
        `<span class="sshw-term-tab-icon">${ICONS.terminal}</span><span>${esc(name)} ${shell.index}</span>${busy}` +
        `<button class="sshw-tab-close" data-sshw-close-shell="${esc(shell.id)}" data-tip="关闭终端" aria-label="关闭终端">${ICONS.close}</button></div>`;
    }).join("") +
      `<button class="sshw-term-add" data-sshw-new-shell data-tip="新终端" aria-label="新终端">${ICONS.plus}</button>`;
  }

  async function closeShell(shell) {
    if (shell.ai.busy && !await ctx.confirmDialog({ title: "关闭终端", message: "AI 正在这个终端里工作，关闭会停止它。", okText: "关闭", danger: true })) return;
    const conn = shell.conn;
    disposeShell(shell, true);
    if (conn.activeShellId === shell.id) {
      const next = [...conn.shells.keys()].pop();
      conn.activeShellId = next || null;
      if (next) activateShell(conn, next);
    }
    if (!conn.shells.size) {
      const stage = $("[data-sshw-stage]", conn.el);
      if (stage && !$("[data-sshw-stage-note]", conn.el)) {
        stage.insertAdjacentHTML("beforeend", `<div class="sshw-note" data-sshw-stage-note>终端已全部关闭<button class="btn" data-sshw-new-shell>新终端</button></div>`);
      }
    }
    renderTermTabs(conn);
    renderAi(conn);
    renderTabs();
    syncMonitors();
  }

  function disposeShell(shell, closeRemote) {
    if (closeRemote && !shell.exited) api.sshShellClose(shell.id).catch(() => {});
    shell.exited = true;
    shell.scrollGuard?.dispose();
    try { shell.terminal.dispose(); } catch { /* 已释放 */ }
    shell.container.remove();
    shells.delete(shell.id);
    shell.conn.shells.delete(shell.id);
  }

  function markExited(shell, payload) {
    if (shell.exited) return;
    shell.exited = true;
    shell.ai.busy = false;
    const code = payload && payload.exitCode != null ? `，退出码 ${payload.exitCode}` : "";
    shell.terminal.write(`\r\n\x1b[90m[SSH 连接已关闭${code}]\x1b[0m\r\n`);
    renderTermTabs(shell.conn);
    renderTabs();
    if (shell.conn.activeShellId === shell.id) renderAi(shell.conn);
  }

  const RESIZE_SETTLE_MS = 200;
  const INTERACTIVE_RESIZE_BODY_CLASSES = [
    "col-resizing",
    "tw-resizing-h",
    "tw-resizing-v",
    "terminal-row-resizing",
    "sshw-resizing",
  ];
  let fitFrame = 0;
  let fitSettleTimer = 0;
  let fitImmediatePending = false;
  let focusPending = false;

  function isLayoutActivelyResizing() {
    const cls = document.body?.classList;
    if (cls && INTERACTIVE_RESIZE_BODY_CLASSES.some((name) => cls.contains(name))) return true;
    return !!document.getElementById("sidebar")?.classList.contains("sidebar-transitioning");
  }

  function runFitNow() {
    const shouldFocus = focusPending;
    focusPending = false;
    if (!visible || isLayoutActivelyResizing()) return;
    const shell = activeShell(conns.get(activeConnId));
    if (!shell || shell.container.hidden || !shell.container.offsetWidth) return;
    try {
      const proposed = typeof shell.fitAddon.proposeDimensions === "function"
        ? shell.fitAddon.proposeDimensions()
        : null;
      if (proposed && Number.isFinite(proposed.cols) && Number.isFinite(proposed.rows)) {
        const targetCols = Math.max(20, Math.min(500, Math.floor(proposed.cols)));
        const targetRows = Math.max(5, Math.min(300, Math.floor(proposed.rows)));
        if (targetCols !== shell.terminal.cols || targetRows !== shell.terminal.rows) {
          shell.terminal.resize(targetCols, targetRows);
        }
      } else {
        shell.fitAddon.fit();
      }
    } catch { return; }
    if (shell.terminal.cols !== shell.lastCols || shell.terminal.rows !== shell.lastRows) {
      shell.lastCols = shell.terminal.cols;
      shell.lastRows = shell.terminal.rows;
      if (!shell.exited) api.sshShellResize(shell.id, shell.lastCols, shell.lastRows).catch(() => {});
    }
    if (shouldFocus && !document.activeElement?.closest?.(".sshw-ai, .sshw-files")) shell.terminal.focus();
  }

  function scheduleFit(focus, { immediate = false } = {}) {
    focusPending ||= focus === true;
    if (!visible) return;
    if (isLayoutActivelyResizing()) {
      if (fitFrame) {
        cancelAnimationFrame(fitFrame);
        fitFrame = 0;
      }
      if (fitSettleTimer) {
        clearTimeout(fitSettleTimer);
        fitSettleTimer = 0;
      }
      fitImmediatePending = false;
      return;
    }
    if (immediate) {
      fitImmediatePending = true;
      if (fitSettleTimer) {
        clearTimeout(fitSettleTimer);
        fitSettleTimer = 0;
      }
      if (fitFrame) cancelAnimationFrame(fitFrame);
      fitFrame = requestAnimationFrame(() => {
        fitFrame = 0;
        fitImmediatePending = false;
        runFitNow();
      });
      return;
    }
    if (fitImmediatePending) return;
    if (fitSettleTimer) clearTimeout(fitSettleTimer);
    fitSettleTimer = setTimeout(() => {
      fitSettleTimer = 0;
      scheduleFit(false, { immediate: true });
    }, RESIZE_SETTLE_MS);
  }

  /** 把文本送进终端（用户主动操作：cd、插入路径、运行 AI 给出的代码块）。 */
  function typeIntoShell(shell, text, execute) {
    if (!shell || shell.exited) {
      ctx.toast("终端已关闭", "warning");
      return;
    }
    if (execute) {
      shell.scrollGuard?.noteUserInput(`${text}\r`);
      shell.terminal.paste(text);
      api.sshShellWrite(shell.id, "\r");
    } else {
      shell.scrollGuard?.noteUserInput(text);
      shell.terminal.paste(text);
    }
    shell.terminal.focus();
  }

  // ---------------------------------------------------------------------------
  // SFTP 文件栏
  // ---------------------------------------------------------------------------

  function requestSftp(conn) {
    return api.sshSftpOpen(conn.id).catch((error) => ({ ok: false, error: errorText(error) }));
  }

  async function openSftp(conn, prepared = null) {
    if (conn.sftp || conn.sftpOpening) return;
    conn.sftpOpening = true;
    const list = $("[data-sftp-list]", conn.el);
    if (list) list.innerHTML = '<div class="sshw-note"><span class="spinner"></span>正在打开文件…</div>';
    const result = await (prepared || requestSftp(conn));
    conn.sftpOpening = false;
    if (conns.get(conn.id) !== conn) {
      if (result && result.ok) api.sshSftpClose(result.sessionId).catch(() => {});
      return;
    }
    if (!result || !result.ok) {
      if (list) list.innerHTML = `<div class="sshw-note error">${esc((result && result.error) || "无法打开 SFTP")}<button class="btn" data-sftp-reopen>重试</button></div>`;
      return;
    }
    conn.sftp = { sessionId: result.sessionId, home: result.home, path: result.home, entries: [], loading: false, error: "", truncated: false, selected: null };
    const shell = activeShell(conn);
    const pending = conn.pendingSftpPath;
    conn.pendingSftpPath = "";
    loadDirectory(conn, pending || (shell && shell.cwd ? shell.cwd : result.home));
  }

  async function loadDirectory(conn, directory) {
    const sftp = conn.sftp;
    if (!sftp) return;
    sftp.loading = true;
    sftp.error = "";
    renderFiles(conn);
    const result = await api.sshSftpList(sftp.sessionId, directory);
    if (conn.sftp !== sftp) return;
    sftp.loading = false;
    if (!result || !result.ok) {
      sftp.error = (result && result.error) || "读取目录失败";
    } else {
      sftp.path = result.path;
      sftp.entries = result.entries || [];
      sftp.truncated = !!result.truncated;
      sftp.selected = null;
    }
    renderFiles(conn);
  }

  const SFTP_INITIAL_CHUNK = 120;
  const SFTP_CHUNK_SIZE = 200;

  function sftpEntryHtml(entry, selected) {
    const isDir = entry.type === "directory" || entry.linkTarget === "directory";
    return `<div class="sshw-file${isDir ? " directory" : ""}${selected === entry.name ? " selected" : ""}" data-sftp-name="${esc(entry.name)}" data-sftp-dir="${isDir ? "1" : ""}" tabindex="0" data-tip="${esc(`${entry.path}\n${entry.permissions || ""}  ${isDir ? "" : formatBytes(entry.size)}  ${formatTime(entry.mtime)}`)}">` +
      `<span class="sshw-file-icon">${isDir ? ICONS.folder : ICONS.file}</span>` +
      `<span class="sshw-file-name">${esc(entry.name)}${entry.type === "symlink" ? '<span class="sshw-file-link"> ↗</span>' : ""}</span>` +
      `<span class="sshw-file-meta">${isDir ? "" : formatBytes(entry.size)}</span>` +
    `</div>`;
  }

  function renderFiles(conn) {
    const sftp = conn.sftp;
    const list = $("[data-sftp-list]", conn.el);
    const pathInput = $("[data-sftp-path]", conn.el);
    if (!sftp || !list) return;
    sftp.renderToken = (sftp.renderToken || 0) + 1;
    if (sftp.renderFrame) {
      cancelAnimationFrame(sftp.renderFrame);
      sftp.renderFrame = 0;
    }
    if (pathInput && document.activeElement !== pathInput) pathInput.value = sftp.path;
    if (sftp.loading && !sftp.entries.length) {
      list.innerHTML = '<div class="sshw-note"><span class="spinner"></span>正在读取…</div>';
      return;
    }
    if (sftp.error) {
      list.innerHTML = `<div class="sshw-note error">${esc(sftp.error)}</div>`;
      return;
    }
    const entries = sftp.entries.filter((entry) => conn.showHidden || !entry.hidden);
    if (!entries.length) {
      list.innerHTML = '<div class="sshw-note">空文件夹<span class="sshw-note-sub">可把本机文件拖到这里上传</span></div>';
      return;
    }
    const truncatedNotice = sftp.truncated ? '<div class="sshw-note-sub pad">条目过多，仅显示前 5000 项</div>' : "";
    if (entries.length <= 200 || typeof requestAnimationFrame !== "function") {
      list.innerHTML = entries.map((entry) => sftpEntryHtml(entry, sftp.selected)).join("") + truncatedNotice;
      return;
    }
    const token = sftp.renderToken;
    let offset = Math.min(entries.length, SFTP_INITIAL_CHUNK);
    list.innerHTML = entries.slice(0, offset).map((entry) => sftpEntryHtml(entry, sftp.selected)).join("");
    const pump = () => {
      sftp.renderFrame = 0;
      if (conn.sftp !== sftp || sftp.renderToken !== token || !list.isConnected) return;
      const end = Math.min(entries.length, offset + SFTP_CHUNK_SIZE);
      let chunk = "";
      for (let i = offset; i < end; i++) chunk += sftpEntryHtml(entries[i], sftp.selected);
      offset = end;
      if (offset >= entries.length && truncatedNotice) chunk += truncatedNotice;
      list.insertAdjacentHTML("beforeend", chunk);
      if (offset < entries.length) sftp.renderFrame = requestAnimationFrame(pump);
    };
    sftp.renderFrame = requestAnimationFrame(pump);
  }

  const entryFor = (conn, name) => conn.sftp && conn.sftp.entries.find((entry) => entry.name === name);

  async function mkdir(conn) {
    const sftp = conn.sftp;
    if (!sftp) return;
    const name = await ctx.confirmDialog({ title: "新建文件夹", message: `在 ${sftp.path} 下新建：`, okText: "创建", input: { placeholder: "文件夹名称", label: "文件夹名称" } });
    if (!name) return;
    if (/[/\0]/.test(name)) { ctx.toast("名称不能包含 /", "error"); return; }
    const result = await api.sshSftpMkdir(sftp.sessionId, joinPath(sftp.path, name));
    if (!result || !result.ok) ctx.toast((result && result.error) || "新建文件夹失败", "error");
    else loadDirectory(conn, sftp.path);
  }

  async function renameEntry(conn, entry) {
    const name = await ctx.confirmDialog({ title: "重命名", message: entry.path, okText: "重命名", input: { value: entry.name, label: "新名称" } });
    if (!name || name === entry.name) return;
    if (/[/\0]/.test(name)) { ctx.toast("名称不能包含 /", "error"); return; }
    const result = await api.sshSftpRename(conn.sftp.sessionId, entry.path, joinPath(conn.sftp.path, name));
    if (!result || !result.ok) ctx.toast((result && result.error) || "重命名失败", "error");
    else loadDirectory(conn, conn.sftp.path);
  }

  async function deleteEntry(conn, entry) {
    const isDir = entry.type === "directory";
    const confirmed = await ctx.confirmDialog({
      title: isDir ? "删除文件夹" : "删除文件",
      message: isDir ? `确定删除 ${entry.path} 及其中所有内容吗？此操作无法撤销。` : `确定删除 ${entry.path} 吗？此操作无法撤销。`,
      okText: "删除",
      danger: true,
    });
    if (!confirmed) return;
    const result = await api.sshSftpRemove(conn.sftp.sessionId, [entry.path]);
    if (!result || !result.ok) ctx.toast((result && result.error) || "删除失败", "error");
    else loadDirectory(conn, conn.sftp.path);
  }

  async function upload(conn, localPaths) {
    if (!conn.sftp) return;
    const result = await api.sshSftpUpload(conn.sftp.sessionId, conn.sftp.path, localPaths);
    if (!result || !result.ok) ctx.toast((result && result.error) || "上传失败", "error");
  }

  async function download(conn, remotePaths) {
    if (!conn.sftp) return;
    const result = await api.sshSftpDownload(conn.sftp.sessionId, remotePaths);
    if (!result || !result.ok) ctx.toast((result && result.error) || "下载失败", "error");
  }

  function applyTransfer(payload) {
    if (!payload || !payload.transferId) return;
    const conn = [...conns.values()].find((item) => item.sftp && item.sftp.sessionId === payload.sessionId);
    if (!conn) return;
    const transfer = { ...(transfers.get(payload.transferId) || {}), ...payload };
    transfers.set(payload.transferId, transfer);
    if (transfer.status !== "running") {
      if (transfer.status === "done") {
        ctx.toast(`${transfer.direction === "upload" ? "上传" : "下载"}完成：${transfer.files || 0} 个文件，${formatBytes(transfer.transferred)}`, "success", 2600);
        if (transfer.direction === "upload") loadDirectory(conn, conn.sftp.path);
      } else if (transfer.status === "error") {
        ctx.showErrorToast(`SFTP ${transfer.direction === "upload" ? "上传" : "下载"}失败`, transfer.error || "未知错误");
      }
      setTimeout(() => {
        transfers.delete(payload.transferId);
        renderTransfers(conn);
      }, transfer.status === "done" ? 1500 : 4000);
    }
    renderTransfers(conn);
  }

  function renderTransfers(conn) {
    const root = $("[data-sftp-transfers]", conn.el);
    if (!root || !conn.sftp) return;
    const items = [...transfers.values()].filter((item) => item.sessionId === conn.sftp.sessionId);
    root.innerHTML = items.map((item) => {
      const percent = item.total ? Math.min(100, Math.round((item.transferred / item.total) * 100)) : (item.status === "done" ? 100 : 30);
      const label = item.status === "running"
        ? `${item.direction === "upload" ? "上传" : "下载"} ${esc(String(item.file || "").split(/[\\/]/).pop() || "…")}`
        : item.status === "done" ? "已完成" : item.status === "cancelled" ? "已取消" : `失败：${esc(item.error || "")}`;
      return `<div class="sshw-transfer ${item.status}" data-sftp-transfer="${esc(item.transferId)}">` +
        `<div class="sshw-transfer-row"><span class="sshw-transfer-label">${label}</span>` +
        (item.status === "running" ? `<button class="ssh-icon-button" data-sftp-cancel data-tip="取消" aria-label="取消">${ICONS.stop}</button>` : "") + `</div>` +
        `<div class="sshw-transfer-bar"><span style="width:${percent}%"></span></div></div>`;
    }).join("");
  }

  // 右键菜单
  function showCtxMenu(conn, entry, x, y) {
    closeCtxMenu();
    const isDir = entry ? entry.type === "directory" || entry.linkTarget === "directory" : true;
    const target = entry ? entry.path : conn.sftp.path;
    const items = entry ? [
      isDir ? ["open", ICONS.folder, "打开"] : ["download", ICONS.download, "下载"],
      isDir ? ["download", ICONS.download, "下载文件夹"] : null,
      ["cd", ICONS.terminal, isDir ? "在终端中进入" : "在终端中进入所在目录"],
      ["insert", ICONS.terminal, "把路径插入终端"],
      ["ask", ICONS.sparkle, isDir ? "让 AI 分析这个目录" : "让 AI 分析这个文件"],
      "sep",
      ["copy", ICONS.copy, "复制路径"],
      ["rename", ICONS.edit, "重命名"],
      ["delete", ICONS.trash, "删除"],
    ] : [
      ["upload", ICONS.upload, "上传文件到这里"],
      ["mkdir", ICONS.newFolder, "新建文件夹"],
      ["cd", ICONS.terminal, "在终端中进入此目录"],
      ["refresh", ICONS.refresh, "刷新"],
    ];
    const menu = document.createElement("div");
    menu.className = "sshw-ctx";
    menu.innerHTML = items.filter(Boolean).map((item) => (item === "sep" ? '<div class="sshw-ctx-sep"></div>' :
      `<button class="sshw-ctx-item${item[0] === "delete" ? " danger" : ""}" data-sshw-ctx="${item[0]}">${item[1]}<span>${item[2]}</span></button>`)).join("");
    const host = panel().getBoundingClientRect();
    menu.style.left = `${x - host.left}px`;
    menu.style.top = `${y - host.top}px`;
    panel().appendChild(menu);
    const rect = menu.getBoundingClientRect();
    if (rect.right > window.innerWidth - 8) menu.style.left = `${Math.max(8, x - host.left - rect.width)}px`;
    if (rect.bottom > window.innerHeight - 8) menu.style.top = `${Math.max(8, y - host.top - rect.height)}px`;
    ctxMenu = { conn, entry, target, isDir, el: menu };
  }

  function closeCtxMenu() {
    if (!ctxMenu) return;
    ctxMenu.el.remove();
    ctxMenu = null;
  }

  function runCtxAction(action) {
    const { conn, entry, target, isDir } = ctxMenu;
    closeCtxMenu();
    const shell = activeShell(conn);
    if (action === "open") loadDirectory(conn, target);
    else if (action === "download") download(conn, [target]);
    else if (action === "cd") typeIntoShell(shell, `cd ${shellQuote(isDir ? target : parentPath(target))}`, true);
    else if (action === "insert") typeIntoShell(shell, `${shellQuote(target)} `, false);
    else if (action === "copy") navigator.clipboard.writeText(target).then(() => ctx.toast("路径已复制", "success", 1400)).catch(() => {});
    else if (action === "rename") renameEntry(conn, entry);
    else if (action === "delete") deleteEntry(conn, entry);
    else if (action === "upload") upload(conn, null);
    else if (action === "mkdir") mkdir(conn);
    else if (action === "refresh") loadDirectory(conn, conn.sftp.path);
    else if (action === "ask") {
      const prompt = isDir
        ? `请看一下目录 ${target}：里面是什么、占用多大空间、有没有值得注意的东西。`
        : `请查看文件 ${target}（太大就只看开头和结尾的关键部分），说明它的作用；如果是日志，总结其中的错误和异常。`;
      sendAi(conn, prompt);
    }
  }

  // ---------------------------------------------------------------------------
  // AI 助手
  // ---------------------------------------------------------------------------

  function sessionModelKey() {
    const model = ctx.state.session && ctx.state.session.model;
    return model ? `${model.provider}/${model.id}` : "";
  }

  async function loadAiState(shell) {
    try {
      const result = await api.sshAiState(shell.id);
      if (!result || !result.ok) return;
      applyAiState(shell, result.state);
    } catch { /* 终端已关闭 */ }
  }

  function applyAiState(shell, aiState) {
    if (!aiState) return;
    const ai = shell.ai;
    if (!aiState.approvals?.length && !aiState.rules?.length && !ai.rules.length &&
        (!aiState.mode || aiState.mode === ai.mode) && (!aiState.model || aiState.model === ai.model) &&
        !!aiState.busy === ai.busy) return;
    shell.ai.mode = aiState.mode || shell.ai.mode;
    shell.ai.rules = aiState.rules || [];
    shell.ai.model = aiState.model || shell.ai.model;
    shell.ai.busy = !!aiState.busy;
    for (const approval of aiState.approvals || []) attachApproval(shell, approval);
    if (shell.conn.activeShellId === shell.id) renderAi(shell.conn);
  }

  function aiModeMarkup(shell) {
    const full = ctx.state.fullAccess;
    const mode = shell.ai.mode;
    return `<span class="sshw-ai-mode-icon">${ICONS.shield}</span>` +
      UiSelect.markup({
        value: full ? "global" : mode,
        disabled: full,
        options: full ? [{ value: "global", label: "完全权限" }] : MODES,
        name: `ssh-ai-mode-${shell.id}`,
        className: "sshw-mode-select",
        ariaLabel: "命令权限模式",
        triggerAttrs: { "data-ai-mode-trigger": "1" },
      }) +
      `<span class="sshw-ai-mode-hint">${full ? "高危命令也会直接执行" : esc(MODES.find(item => item.value === mode)?.hint || "")}</span>`;
  }

  function renderAi(conn) {
    const root = $("[data-sshw-ai]", conn.el);
    if (!root) return;
    // 折叠时只维护对话数据，第一次展开再渲染 Markdown 和工具卡片。
    if (conn.el.classList.contains("ai-collapsed")) {
      root.replaceChildren();
      return;
    }
    const shell = activeShell(conn);
    if (!shell) {
      root.innerHTML = `<div class="sshw-ai-head"><span class="sshw-ai-title">${ICONS.sparkle}AI 助手</span></div><div class="sshw-note">打开终端后即可使用 AI 助手</div>`;
      return;
    }
    const ai = shell.ai;
    const draft = root.querySelector("[data-ai-input]")?.dataset.shellId === shell.id ? root.querySelector("[data-ai-input]").value : ai.draft;
    root.innerHTML =
      `<div class="sshw-ai-head">` +
        `<span class="sshw-ai-title">${ICONS.sparkle}AI 助手<span class="sshw-ai-for">· ${esc((shell.info.shell || "shell").replace(/^.*\//, ""))} ${shell.index}</span></span>` +
        `<span class="sshw-bar-spacer"></span>` +
        `<button class="ssh-icon-button" data-ai-reset data-tip="清空对话" aria-label="清空对话">${ICONS.broom}</button>` +
        `<button class="ssh-icon-button" data-sshw-toggle-ai data-tip="收起" aria-label="收起 AI 助手">${ICONS.panel}</button>` +
      `</div>` +
      `<div class="sshw-ai-mode">${aiModeMarkup(shell)}</div>` +
      (ai.rules.length ? `<div class="sshw-ai-rules">始终允许：${ai.rules.map((rule) => `<span class="sshw-ai-rule mono">${esc(rule)}<button data-ai-remove-rule="${esc(rule)}" aria-label="移除规则">${ICONS.close}</button></span>`).join("")}</div>` : "") +
      `<div class="sshw-ai-messages" data-ai-messages>${aiMessagesHtml(shell)}</div>` +
      `<div class="sshw-ai-quick">` +
        `<button class="sshw-chip" data-ai-quick="explain">解释输出</button>` +
        `<button class="sshw-chip" data-ai-quick="fix">排查报错</button>` +
        `<button class="sshw-chip" data-ai-quick="health">检查状态</button>` +
      `</div>` +
      `<div class="sshw-ai-composer">` +
        `<textarea data-ai-input data-shell-id="${esc(shell.id)}" rows="2" placeholder="${shell.exited ? "终端已关闭" : "让 AI 在这个终端里帮你做点什么…（Enter 发送，Shift+Enter 换行）"}" ${shell.exited ? "disabled" : ""}>${esc(draft || "")}</textarea>` +
        (ai.busy
          ? `<button class="sshw-ai-send stop" data-ai-stop data-tip="停止" aria-label="停止">${ICONS.stop}</button>`
          : `<button class="sshw-ai-send" data-ai-send data-tip="发送" aria-label="发送" ${shell.exited ? "disabled" : ""}>${ICONS.send}</button>`) +
      `</div>` +
      `<div class="sshw-ai-foot">${esc(ai.model ? `模型：${ai.model}` : "模型跟随常规设置中的终端 AI，未设置时使用当前会话模型")}</div>`;
    scrollAi(conn, true);
  }

  function aiMessagesHtml(shell) {
    const ai = shell.ai;
    if (!ai.messages.length) {
      return `<div class="sshw-ai-empty">` +
        `<div class="sshw-ai-empty-title">我能直接在这个终端里帮你做事</div>` +
        `<div class="sshw-ai-empty-sub">我会先用只读命令调查，再按当前权限模式执行修改。</div>` +
        SUGGESTIONS.map((text) => `<button class="sshw-ai-suggest" data-ai-suggest="${esc(text)}">${esc(text)}</button>`).join("") +
      `</div>`;
    }
    return ai.messages.map((msg, index) => aiMessageHtml(shell, msg, index)).join("") +
      (ai.busy && !ai.messages.some((msg) => msg.streaming || msg.status === "approval" || msg.status === "running" || msg.status === "pending")
        ? '<div class="sshw-ai-thinking"><span class="sshw-dots"><i></i><i></i><i></i></span>思考中</div>' : "");
  }

  function aiMessageHtml(shell, msg, index) {
    if (msg.role === "user") return `<div class="sshw-ai-msg user" data-ai-index="${index}"><div class="sshw-ai-bubble">${esc(msg.text)}</div></div>`;
    if (msg.role === "error") return `<div class="sshw-ai-msg error" data-ai-index="${index}">${esc(msg.text)}</div>`;
    if (msg.role === "assistant") {
      return `<div class="sshw-ai-msg assistant" data-ai-index="${index}"><div class="md">${msg.text ? Markdown.render(msg.text) : ""}</div>${msg.streaming ? '<span class="sshw-ai-caret"></span>' : ""}</div>`;
    }
    return toolCardHtml(shell, msg, index);
  }

  function toolCardHtml(shell, msg, index) {
    if (msg.toolName === "terminal_read") {
      return `<div class="sshw-ai-msg tool read" data-ai-index="${index}"><div class="sshw-tool-head">${ICONS.terminal}<span class="sshw-tool-cmd">读取终端输出</span>${statusChip(msg)}</div></div>`;
    }
    const approval = msg.status === "approval" ? msg.approval : null;
    const level = msg.level || (approval && approval.level) || "";
    const levelChip = level ? `<span class="sshw-level ${level}">${LEVEL_LABELS[level] || level}</span>` : "";
    const sensitive = msg.sensitive ? '<span class="sshw-level sensitive">机密</span>' : "";
    const output = typeof msg.output === "string" ? msg.output : "";
    const outputLines = output ? output.split("\n").length : 0;
    let body = "";
    if (approval) {
      const keys = approval.ruleKeys || [];
      body =
        `<div class="sshw-approval" data-approval="${esc(approval.id)}">` +
          (msg.purpose ? `<div class="sshw-approval-purpose">${esc(msg.purpose)}</div>` : "") +
          (msg.editing
            ? `<textarea class="sshw-approval-edit mono" data-approval-edit rows="${Math.min(8, Math.max(2, msg.command.split("\n").length))}">${esc(msg.command)}</textarea>`
            : "") +
          `<div class="sshw-approval-reason">${esc(approval.reason || "")}${approval.reasons && approval.reasons.length ? `：${esc(approval.reasons.join("；"))}` : ""}</div>` +
          (msg.rejecting
            ? `<div class="sshw-approval-note"><input data-approval-note placeholder="告诉 AI 为什么拒绝，或者希望它怎么做（可选）" maxlength="2000"><button class="btn" data-approval-act="reject-send">拒绝</button><button class="btn" data-approval-act="reject-cancel">取消</button></div>`
            : `<div class="sshw-approval-actions">` +
                `<button class="btn btn-send${level === "danger" ? " danger" : ""}" data-approval-act="run">${msg.editing ? "执行修改后的命令" : "执行"}</button>` +
                (keys.length && !msg.editing ? `<button class="btn" data-approval-act="always" data-tip="本终端内不再询问 ${esc(keys.join("、"))}">始终允许 <span class="mono">${esc(keys.length === 1 ? keys[0] : `${keys.length} 类命令`)}</span></button>` : "") +
                (msg.editing ? "" : `<button class="btn" data-approval-act="edit">编辑</button>`) +
                `<button class="btn" data-approval-act="reject">拒绝</button>` +
              `</div>`) +
        `</div>`;
    } else if (output || msg.status === "running") {
      const collapsed = msg.expanded ? "" : outputLines > 14 ? " collapsed" : "";
      body = `<pre class="sshw-tool-output mono${collapsed}">${esc(output || "")}${msg.status === "running" ? "<span class=\"sshw-ai-caret\"></span>" : ""}</pre>` +
        (outputLines > 14 ? `<button class="sshw-tool-more" data-tool-expand>${msg.expanded ? "收起" : `展开全部 ${outputLines} 行`}</button>` : "");
    } else if (msg.errorText) {
      body = `<div class="sshw-tool-error">${esc(msg.errorText)}</div>`;
    }
    return `<div class="sshw-ai-msg tool ${esc(msg.status || "")}" data-ai-index="${index}">` +
      `<div class="sshw-tool-head">${ICONS.terminal}` +
        `<span class="sshw-tool-cmd mono" data-tip="${esc(msg.command || "")}">${esc(msg.editing ? "编辑命令" : (msg.command || "…").split("\n")[0])}${(msg.command || "").includes("\n") && !msg.editing ? " …" : ""}</span>` +
        levelChip + sensitive + statusChip(msg) +
      `</div>` +
      (msg.purpose && !approval ? `<div class="sshw-tool-purpose">${esc(msg.purpose)}</div>` : "") +
      (msg.review?.label ? '<div class="sshw-tool-purpose">' + esc(msg.review.label) + '</div>' : "") +
      (msg.edited ? '<div class="sshw-tool-purpose">已按你的修改执行</div>' : "") +
      body +
    `</div>`;
  }

  function statusChip(msg) {
    switch (msg.status) {
      case "pending": return '<span class="sshw-status"><span class="spinner"></span></span>';
      case "approval": return '<span class="sshw-status wait">等待确认</span>';
      case "running": return '<span class="sshw-status run"><span class="spinner"></span>运行中</span>';
      case "done": {
        if (msg.exitCode === null || msg.exitCode === undefined) return msg.toolName === "terminal_read" ? '<span class="sshw-status ok">完成</span>' : '<span class="sshw-status">完成</span>';
        return `<span class="sshw-status ${msg.exitCode === 0 ? "ok" : "bad"}">exit ${msg.exitCode}</span>`;
      }
      case "rejected": return '<span class="sshw-status bad">已拒绝</span>';
      case "denied": return '<span class="sshw-status bad">模式不允许</span>';
      case "cancelled": return '<span class="sshw-status">已取消</span>';
      case "error": return '<span class="sshw-status bad">失败</span>';
      default: return "";
    }
  }

  function scrollAi(conn, force) {
    const list = $("[data-ai-messages]", conn.el);
    if (!list) return;
    const nearBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 80;
    if (force || nearBottom) list.scrollTop = list.scrollHeight;
  }

  /** 只重绘一条消息（流式输出、状态变化），不打断输入框。 */
  function refreshAiMessage(shell, msg) {
    if (shell.conn.activeShellId !== shell.id || !shell.conn.el) return;
    const list = $("[data-ai-messages]", shell.conn.el);
    if (!list) return;
    const index = shell.ai.messages.indexOf(msg);
    const current = list.querySelector(`[data-ai-index="${index}"]`);
    const nearBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 80;
    if (!current) {
      list.innerHTML = aiMessagesHtml(shell);
    } else {
      current.outerHTML = aiMessageHtml(shell, msg, index);
      const thinking = list.querySelector(".sshw-ai-thinking");
      const showThinking = shell.ai.busy && !shell.ai.messages.some((item) => item.streaming || item.status === "approval" || item.status === "running" || item.status === "pending");
      if (thinking && !showThinking) thinking.remove();
      if (!thinking && showThinking) list.insertAdjacentHTML("beforeend", '<div class="sshw-ai-thinking"><span class="sshw-dots"><i></i><i></i><i></i></span>思考中</div>');
    }
    if (nearBottom) list.scrollTop = list.scrollHeight;
  }

  function refreshAiList(shell) {
    if (shell.conn.activeShellId !== shell.id) return;
    const list = $("[data-ai-messages]", shell.conn.el);
    if (!list) return;
    const nearBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 80;
    list.innerHTML = aiMessagesHtml(shell);
    if (nearBottom) list.scrollTop = list.scrollHeight;
  }

  function refreshAiControls(shell) {
    if (shell.conn.activeShellId !== shell.id) return;
    const root = $("[data-sshw-ai]", shell.conn.el);
    const button = root && root.querySelector("[data-ai-send], [data-ai-stop]");
    if (!button) return;
    button.outerHTML = shell.ai.busy
      ? `<button class="sshw-ai-send stop" data-ai-stop data-tip="停止" aria-label="停止">${ICONS.stop}</button>`
      : `<button class="sshw-ai-send" data-ai-send data-tip="发送" aria-label="发送" ${shell.exited ? "disabled" : ""}>${ICONS.send}</button>`;
  }

  async function sendAi(conn, text) {
    const shell = activeShell(conn);
    const message = String(text || "").trim();
    if (!shell || !message) return;
    if (shell.exited) { ctx.toast("终端已关闭", "warning"); return; }
    if (shell.ai.busy) { ctx.toast("AI 正在处理上一条消息", "warning"); return; }
    if (conn.el.classList.contains("ai-collapsed")) toggleAi(conn, true);
    shell.ai.messages.push({ role: "user", text: message });
    shell.ai.busy = true;
    shell.ai.draft = "";
    const input = $("[data-ai-input]", conn.el);
    if (input) input.value = "";
    refreshAiList(shell);
    refreshAiControls(shell);
    renderTermTabs(conn);
    scrollAi(conn, true);
    const result = await api.sshAiSend(shell.id, message, { model: sessionModelKey() });
    if (!result || !result.ok) {
      shell.ai.busy = false;
      shell.ai.messages.push({ role: "error", text: (result && result.error) || "AI 请求失败" });
      refreshAiList(shell);
      refreshAiControls(shell);
      renderTermTabs(conn);
      return;
    }
    if (result.state) {
      shell.ai.model = result.state.model || shell.ai.model;
      const foot = $(".sshw-ai-foot", conn.el);
      if (foot && shell.ai.model) foot.textContent = `模型：${shell.ai.model}`;
    }
  }

  function quickPrompt(conn, kind) {
    const shell = activeShell(conn);
    if (!shell) return;
    const selection = shell.terminal.hasSelection() ? shell.terminal.getSelection().trim().slice(0, 6000) : "";
    if (kind === "explain") {
      sendAi(conn, selection ? `解释终端里的这段输出：\n\`\`\`\n${selection}\n\`\`\`` : "解释终端里最近的输出是什么意思，有没有需要注意的地方。");
    } else if (kind === "fix") {
      sendAi(conn, selection ? `这段输出里有报错，请排查原因并给出修复方案：\n\`\`\`\n${selection}\n\`\`\`` : "终端里最近的命令出错了，请排查原因并给出修复方案（先调查，确认后再修改）。");
    } else {
      sendAi(conn, SUGGESTIONS[0]);
    }
  }

  function lastOpenAssistant(shell) {
    const last = shell.ai.messages[shell.ai.messages.length - 1];
    return last && last.role === "assistant" && last.streaming ? last : null;
  }

  function toolMessage(shell, toolCallId) {
    return shell.ai.messages.findLast((msg) => msg.role === "tool" && msg.toolCallId === toolCallId) || null;
  }

  let deltaFrame = 0;
  const deltaDirty = new Set();
  function onAiEvent(event) {
    const shell = event && shells.get(event.shellId);
    if (!shell) return;
    const ai = shell.ai;
    switch (event.type) {
      case "user":
        ai.messages.push({ role: "user", text: event.text });
        break;
      case "delta": {
        let msg = lastOpenAssistant(shell);
        if (!msg) {
          msg = { role: "assistant", text: "", streaming: true };
          ai.messages.push(msg);
          refreshAiList(shell);
        }
        msg.text += event.delta;
        deltaDirty.add(msg);
        if (!deltaFrame) {
          deltaFrame = requestAnimationFrame(() => {
            deltaFrame = 0;
            for (const item of deltaDirty) {
              const owner = [...shells.values()].find((candidate) => candidate.ai.messages.includes(item));
              if (owner) refreshAiMessage(owner, item);
            }
            deltaDirty.clear();
          });
        }
        break;
      }
      case "message_end": {
        const msg = lastOpenAssistant(shell);
        if (msg) {
          msg.streaming = false;
          if (event.text) msg.text = event.text;
          if (!msg.text.trim()) ai.messages.splice(ai.messages.indexOf(msg), 1);
          refreshAiList(shell);
        } else if (event.text && event.text.trim()) {
          ai.messages.push({ role: "assistant", text: event.text, streaming: false });
          refreshAiList(shell);
        }
        break;
      }
      case "tool_start": {
        const open = lastOpenAssistant(shell);
        if (open) {
          open.streaming = false;
          if (!open.text.trim()) ai.messages.splice(ai.messages.indexOf(open), 1);
        }
        let msg = toolMessage(shell, event.toolCallId);
        if (msg && !["pending", "approval", "running"].includes(msg.status)) msg = null;
        if (!msg) {
          msg = { role: "tool", toolCallId: event.toolCallId, toolName: event.toolName, status: "pending" };
          ai.messages.push(msg);
        }
        msg.toolName = event.toolName;
        if (event.args && typeof event.args.command === "string" && !msg.command) msg.command = event.args.command;
        if (event.args && typeof event.args.purpose === "string" && !msg.purpose) msg.purpose = event.args.purpose;
        refreshAiList(shell);
        break;
      }
      case "command_start": {
        const msg = toolMessage(shell, event.toolCallId) || addToolFromEvent(shell, event);
        msg.status = "running";
        msg.command = event.command;
        msg.review = event.review;
        msg.edited = event.approvedBy === "edited";
        msg.approval = null;
        msg.editing = false;
        msg.rejecting = false;
        refreshAiMessage(shell, msg);
        break;
      }
      case "tool_end": {
        const msg = toolMessage(shell, event.toolCallId) || addToolFromEvent(shell, event);
        const details = event.details || {};
        msg.approval = null;
        msg.editing = false;
        msg.rejecting = false;
        if (event.isError) {
          const text = String(event.text || "");
          msg.status = /用户拒绝/.test(text) ? "rejected" : /只读模式/.test(text) ? "denied" : /取消/.test(text) ? "cancelled" : "error";
          msg.errorText = text;
          msg.output = "";
        } else {
          msg.status = "done";
          msg.exitCode = Number.isInteger(details.exitCode) ? details.exitCode : null;
          msg.output = msg.toolName === "terminal_read" ? "" : stripFooter(event.text || "");
          if (details.command) msg.command = details.command;
          msg.review = details.review || msg.review;
          msg.edited = !!details.edited;
        }
        refreshAiMessage(shell, msg);
        break;
      }
      case "busy": {
        ai.busy = !!event.busy;
        if (!ai.busy) {
          const open = lastOpenAssistant(shell);
          if (open) open.streaming = false;
          for (const msg of ai.messages) {
            if (msg.role === "tool" && (msg.status === "pending" || msg.status === "approval" || msg.status === "running")) {
              msg.status = "cancelled";
              msg.approval = null;
            }
          }
        }
        refreshAiList(shell);
        refreshAiControls(shell);
        renderTermTabs(shell.conn);
        break;
      }
      case "error":
        ai.messages.push({ role: "error", text: event.error || "AI 出错" });
        refreshAiList(shell);
        break;
      default:
        break;
    }
  }

  function addToolFromEvent(shell, event) {
    const msg = { role: "tool", toolCallId: event.toolCallId, toolName: event.toolName || "terminal_run", status: "pending", command: event.command || "" };
    shell.ai.messages.push(msg);
    return msg;
  }

  /** 工具结果末尾的 [exit …] 元信息已由状态标签展示，输出框里去掉。 */
  function stripFooter(text) {
    return String(text || "").replace(/\n?\[exit [^\]]*\]\s*$/, "").replace(/^（[^）]*）\n/, "").replace(/^（无输出）$/, "");
  }

  function attachApproval(shell, approval) {
    let msg = toolMessage(shell, approval.toolCallId);
    if (!msg) {
      msg = { role: "tool", toolCallId: approval.toolCallId, toolName: "terminal_run" };
      shell.ai.messages.push(msg);
    }
    msg.status = "approval";
    msg.approval = approval;
    msg.command = approval.command;
    msg.purpose = msg.purpose || approval.purpose;
    msg.level = approval.level;
    msg.sensitive = !!approval.sensitive;
    msg.editing = false;
    msg.rejecting = false;
  }

  function onAiApproval(approval) {
    const shell = approval && shells.get(approval.shellId);
    if (!shell) return;
    attachApproval(shell, approval);
    if (shell.conn.activeShellId === shell.id) refreshAiList(shell);
    if (shell.conn.el.classList.contains("ai-collapsed")) toggleAi(shell.conn, true);
    // 用户不在 SSH 工作区或不在这个终端：提示一下，免得 AI 一直等。
    if (!visible || activeConnId !== shell.conn.id || shell.conn.activeShellId !== shell.id) {
      ctx.toast(`「${shell.conn.connection.name}」的 AI 请求执行命令，等待你确认`, "warning", 6000);
      renderTabs();
      renderTermTabs(shell.conn);
    } else {
      setTimeout(() => {
        // 高危命令默认聚焦「拒绝」，普通命令才聚焦「执行」，避免误按回车/空格造成生产事故
        const preferred = approval.level === "danger" ? "reject" : "run";
        const btn = $(`[data-approval="${CSS.escape(approval.id)}"] [data-approval-act="${preferred}"]`, shell.conn.el)
          || $(`[data-approval="${CSS.escape(approval.id)}"] [data-approval-act="reject"]`, shell.conn.el);
        if (btn && !document.activeElement?.matches?.("textarea, input")) btn.focus({ preventScroll: true });
        scrollAi(shell.conn, true);
      }, 0);
    }
  }

  function onAiApprovalDone(payload) {
    const shell = payload && shells.get(payload.shellId);
    if (!shell) return;
    const msg = shell.ai.messages.find((item) => item.approval && item.approval.id === payload.id);
    if (!msg) return;
    msg.approval = null;
    msg.editing = false;
    msg.rejecting = false;
    if (payload.action === "reject") msg.status = "rejected";
    else if (payload.action === "cancelled") msg.status = "cancelled";
    else msg.status = "running";
    refreshAiMessage(shell, msg);
  }

  async function decide(shell, msg, action, extra = {}) {
    const approval = msg.approval;
    if (!approval) return;
    const result = await api.sshAiDecide(shell.id, approval.id, { action, ...extra });
    if (!result || !result.ok) ctx.toast((result && result.error) || "提交失败", "error");
    else if (action === "always") loadAiState(shell);
  }

  function onApprovalAction(conn, button) {
    const shell = activeShell(conn);
    const card = button.closest("[data-ai-index]");
    const msg = shell && card ? shell.ai.messages[Number(card.dataset.aiIndex)] : null;
    if (!msg || !msg.approval) return;
    const act = button.dataset.approvalAct;
    if (act === "edit") {
      msg.editing = true;
      refreshAiMessage(shell, msg);
      const area = $(`[data-ai-index="${shell.ai.messages.indexOf(msg)}"] [data-approval-edit]`, conn.el);
      if (area) { area.focus(); area.setSelectionRange(area.value.length, area.value.length); }
    } else if (act === "run") {
      const edited = msg.editing ? $(`[data-ai-index="${shell.ai.messages.indexOf(msg)}"] [data-approval-edit]`, conn.el)?.value : null;
      if (msg.editing && !String(edited || "").trim()) { ctx.toast("命令不能为空", "error"); return; }
      decide(shell, msg, "run", msg.editing ? { command: edited } : {});
    } else if (act === "always") {
      decide(shell, msg, "always");
    } else if (act === "reject") {
      msg.rejecting = true;
      refreshAiMessage(shell, msg);
      $(`[data-ai-index="${shell.ai.messages.indexOf(msg)}"] [data-approval-note]`, conn.el)?.focus();
    } else if (act === "reject-cancel") {
      msg.rejecting = false;
      refreshAiMessage(shell, msg);
    } else if (act === "reject-send") {
      const note = $(`[data-ai-index="${shell.ai.messages.indexOf(msg)}"] [data-approval-note]`, conn.el)?.value || "";
      decide(shell, msg, "reject", { note });
    }
  }

  function toggleAi(conn, force) {
    const open = force === undefined ? conn.el.classList.contains("ai-collapsed") : !!force;
    conn.el.classList.toggle("ai-collapsed", !open);
    if (open && !$("[data-sshw-ai]", conn.el)?.firstChild) renderAi(conn);
    $(".sshw-head [data-sshw-toggle-ai]", conn.el)?.classList.toggle("active", open);
    writeStore(STORE.aiOpen, open ? "1" : "0");
    scheduleFit(false, { immediate: true });
    if (open) setTimeout(() => $("[data-ai-input]", conn.el)?.focus(), 0);
  }

  function toggleFiles(conn) {
    const open = !conn.el.classList.toggle("files-collapsed");
    if (open && conn.shells.size) openSftp(conn);
    writeStore(STORE.filesOpen, open ? "1" : "0");
    const nextButton = open ? "collapse" : "expand";
    $(`[data-sshw-toggle-files="${nextButton}"]`, conn.el).focus({ preventScroll: true });
    scheduleFit(false, { immediate: true });
  }

  // ---------------------------------------------------------------------------
  // 服务器性能监控
  // ---------------------------------------------------------------------------

  function renderMonitor(conn) {
    if (!conn || !conn.monitor || !window.SshMonitorView) return;
    const container = $("[data-sshw-monitor]", conn.el);
    window.SshMonitorView.render(container, conn.monitor);
    $(".sshw-head [data-sshw-toggle-monitor]", conn.el)?.classList.toggle("active", !!conn.monitor.open);
  }

  function applyMonitorPayload(conn, payload) {
    if (!conn || !conn.monitor || !payload) return;
    // 首次采样同时通过订阅和启动请求返回，同一份快照只绘制一次。
    if (payload.sample?.ts && conn.monitor.sample?.ts === payload.sample.ts && !conn.monitor.error && !payload.error) return;
    if (payload.sample) conn.monitor.sample = payload.sample;
    if (Array.isArray(payload.history)) conn.monitor.history = payload.history;
    conn.monitor.error = payload.error || "";
    renderMonitor(conn);
  }

  function onMonitorData(payload) {
    if (!payload || !payload.connectionId) return;
    const conn = conns.get(payload.connectionId);
    if (!conn || !conn.monitor) return;
    applyMonitorPayload(conn, payload);
  }

  function syncMonitors() {
    if (!api || typeof api.sshMonitorStart !== "function") return;
    for (const conn of conns.values()) {
      if (!conn.monitor) continue;
      const shouldPoll = visible && conn.id === activeConnId && conn.monitor.open && conn.shells.size > 0 && !conn.error;
      if (shouldPoll && !conn.monitor.active) {
        conn.monitor.active = true;
        const seq = (conn.monitor.syncSeq = (conn.monitor.syncSeq || 0) + 1);
        api.sshMonitorStart(conn.id, { intervalMs: conn.monitor.intervalMs }).then((result) => {
          const stillWanted = conns.get(conn.id) === conn && conn.monitor.syncSeq === seq && conn.monitor.active && visible && conn.id === activeConnId && conn.monitor.open && conn.shells.size > 0 && !conn.error;
          // 切走时已经 stop；旧请求返回后再次 stop 会误停刚刚重新打开的监控。
          if (!stillWanted) return;
          if (!result || !result.ok) {
            applyMonitorPayload(conn, { error: (result && result.error) || "性能采集失败" });
            return;
          }
          applyMonitorPayload(conn, result);
          scheduleFit(false, { immediate: true });
        }).catch((error) => {
          if (conns.get(conn.id) === conn && conn.monitor.syncSeq === seq) applyMonitorPayload(conn, { error: errorText(error) });
        });
      } else if (!shouldPoll && conn.monitor.active) {
        conn.monitor.active = false;
        conn.monitor.syncSeq = (conn.monitor.syncSeq || 0) + 1;
        api.sshMonitorStop?.(conn.id).catch(() => {});
      }
    }
  }

  function toggleMonitor(conn) {
    if (!conn.monitor) return;
    conn.monitor.open = !conn.monitor.open;
    writeStore(STORE.monitorOpen, conn.monitor.open ? "1" : "0");
    renderMonitor(conn);
    syncMonitors();
    scheduleFit(false, { immediate: true });
  }

  function setMonitorExpanded(conn, expanded) {
    if (!conn.monitor) return;
    conn.monitor.expanded = !!expanded;
    writeStore(STORE.monitorExpanded, conn.monitor.expanded ? "1" : "0");
    renderMonitor(conn);
    scheduleFit(false, { immediate: true });
  }

  function setMonitorInterval(conn, intervalMs) {
    if (!conn.monitor) return;
    const value = Number(intervalMs);
    if (!Number.isFinite(value)) return;
    conn.monitor.intervalMs = value;
    writeStore(STORE.monitorInterval, value);
    renderMonitor(conn);
    if (conn.monitor.active && api && typeof api.sshMonitorStart === "function") {
      api.sshMonitorStart(conn.id, { intervalMs: value }).then((result) => {
        if (conns.get(conn.id) === conn && result && result.ok) applyMonitorPayload(conn, result);
      }).catch(() => {});
    }
  }

  function refreshMonitor(conn) {
    if (!conn.monitor || !api || typeof api.sshMonitorSample !== "function") return;
    conn.monitor.error = "";
    api.sshMonitorSample(conn.id).then((result) => {
      if (conns.get(conn.id) !== conn) return;
      if (!result || !result.ok) applyMonitorPayload(conn, { error: (result && result.error) || "刷新失败" });
      else applyMonitorPayload(conn, result);
    }).catch((error) => {
      if (conns.get(conn.id) === conn) applyMonitorPayload(conn, { error: errorText(error) });
    });
  }

  // ---------------------------------------------------------------------------
  // 事件
  // ---------------------------------------------------------------------------

  function connFromEvent(event) {
    const el = event.target.closest("[data-sshw-conn]");
    return el ? conns.get(el.dataset.sshwConn) : null;
  }

  function onPanelClick(event) {
    const target = event.target;
    const ctxItem = target.closest("[data-sshw-ctx]");
    if (ctxItem && ctxMenu) { runCtxAction(ctxItem.dataset.sshwCtx); return; }
    const openButton = target.closest("[data-sshw-open]");
    if (openButton) { open(openButton.dataset.sshwOpen); return; }
    if (target.closest("[data-sshw-manage]")) { closePicker(); openManager(); return; }
    if (target.closest("[data-sshw-forwards]")) { openManager("forwards"); return; }
    if (target.closest("[data-sshw-close-panel]")) { window.WorkspaceTabs?.togglePanel("ssh"); return; }
    const pickerButton = target.closest("[data-sshw-open-picker]");
    if (pickerButton) { refreshConnections().then(() => togglePicker(pickerButton)); return; }
    const closeConnButton = target.closest("[data-sshw-close-conn]");
    if (closeConnButton) { event.stopPropagation(); closeConn(closeConnButton.dataset.sshwCloseConn); return; }
    const tab = target.closest("[data-sshw-tab]");
    if (tab) { activateConn(tab.dataset.sshwTab); return; }

    const conn = connFromEvent(event);
    if (!conn) return;
    const resume = target.closest("[data-sshw-resume]");
    if (resume) { closePicker(); newShell(conn, { historyId: resume.dataset.sshwResume }).then(() => renderTabs()); return; }
    const history = target.closest("[data-sshw-history]");
    if (history) { toggleHistory(conn, history).catch((error) => ctx.toast(errorText(error), "error")); return; }
    if (target.closest("[data-sshw-toggle-files]")) { toggleFiles(conn); return; }
    if (target.closest("[data-sshw-new-shell]")) { newShell(conn).then(() => renderTabs()); return; }
    if (target.closest("[data-sshw-retry]")) {
      const note = $("[data-sshw-stage-note]", conn.el);
      if (note) note.innerHTML = `<span class="spinner"></span>正在连接 ${esc(conn.connection.name)}…`;
      newShell(conn, { restore: !conn.shells.size }).then((shell) => { conn.error = !shell && !conn.shells.size; renderTabs(); syncMonitors(); });
      return;
    }
    if (target.closest("[data-sshw-toggle-monitor]")) { toggleMonitor(conn); return; }
    if (target.closest("[data-sshm-expand]")) { setMonitorExpanded(conn, true); return; }
    if (target.closest("[data-sshm-collapse]")) { setMonitorExpanded(conn, false); return; }
    if (target.closest("[data-sshm-refresh]")) { refreshMonitor(conn); return; }
    const intervalBtn = target.closest("[data-sshm-interval]");
    if (intervalBtn) { setMonitorInterval(conn, intervalBtn.dataset.sshmInterval); return; }
    if (target.closest("[data-sshm-ai-diagnose]")) {
      toggleAi(conn, true);
      if (window.SshMonitorView) sendAi(conn, window.SshMonitorView.buildDiagnosePrompt(conn.monitor && conn.monitor.sample));
      return;
    }
    if (target.closest("[data-sshw-toggle-ai]")) { toggleAi(conn); return; }
    const closeShellButton = target.closest("[data-sshw-close-shell]");
    if (closeShellButton) { event.stopPropagation(); const shell = shells.get(closeShellButton.dataset.sshwCloseShell); if (shell) closeShell(shell); return; }
    const termTab = target.closest("[data-sshw-term-tab]");
    if (termTab) { activateShell(conn, termTab.dataset.sshwTermTab); return; }

    // 文件栏
    if (target.closest("[data-sftp-reopen]")) { openSftp(conn); return; }
    if (conn.sftp) {
      if (target.closest("[data-sftp-up]")) return loadDirectory(conn, parentPath(conn.sftp.path));
      if (target.closest("[data-sftp-home]")) return loadDirectory(conn, conn.sftp.home);
      if (target.closest("[data-sftp-refresh]")) return loadDirectory(conn, conn.sftp.path);
      if (target.closest("[data-sftp-mkdir]")) return mkdir(conn);
      if (target.closest("[data-sftp-upload]")) return upload(conn, null);
      if (target.closest("[data-sftp-follow]")) {
        const shell = activeShell(conn);
        if (shell && shell.cwd) loadDirectory(conn, shell.cwd);
        else ctx.toast("还不知道终端的当前目录（该 shell 未启用目录跟踪）", "info", 2400);
        return;
      }
      const cancel = target.closest("[data-sftp-cancel]");
      if (cancel) { api.sshSftpCancel(cancel.closest("[data-sftp-transfer]").dataset.sftpTransfer); return; }
      const row = target.closest("[data-sftp-name]");
      if (row) {
        conn.sftp.selected = row.dataset.sftpName;
        for (const item of conn.el.querySelectorAll(".sshw-file.selected")) item.classList.remove("selected");
        row.classList.add("selected");
        return;
      }
    }

    // AI 栏
    const shell = activeShell(conn);
    if (!shell) return;
    if (target.closest("[data-ai-send]")) { sendAi(conn, $("[data-ai-input]", conn.el)?.value); return; }
    if (target.closest("[data-ai-stop]")) { api.sshAiAbort(shell.id).catch(() => {}); return; }
    const suggest = target.closest("[data-ai-suggest]");
    if (suggest) { sendAi(conn, suggest.dataset.aiSuggest); return; }
    const quick = target.closest("[data-ai-quick]");
    if (quick) { quickPrompt(conn, quick.dataset.aiQuick); return; }
    if (target.closest("[data-ai-reset]")) { resetAi(shell); return; }
    const removeRule = target.closest("[data-ai-remove-rule]");
    if (removeRule) { api.sshAiRemoveRule(shell.id, removeRule.dataset.aiRemoveRule).then((result) => result && result.ok && applyAiState(shell, result.state)); return; }
    const approvalButton = target.closest("[data-approval-act]");
    if (approvalButton) { onApprovalAction(conn, approvalButton); return; }
    const expand = target.closest("[data-tool-expand]");
    if (expand) {
      const card = expand.closest("[data-ai-index]");
      const msg = shell.ai.messages[Number(card.dataset.aiIndex)];
      if (msg) { msg.expanded = !msg.expanded; refreshAiMessage(shell, msg); }
      return;
    }
    // AI 回复里的代码块：运行 = 送进这个远程终端执行（用户主动点击，不走审批）；复制。
    const runCode = target.closest("[data-run-code]");
    if (runCode) {
      const code = runCode.closest("pre")?.querySelector("code");
      const command = code ? Markdown.commandText(code.textContent) : "";
      if (command) typeIntoShell(shell, command, true);
      return;
    }
    const copyCode = target.closest("[data-copy]");
    if (copyCode) {
      const code = copyCode.closest("pre")?.querySelector("code");
      if (code) navigator.clipboard.writeText(code.textContent).then(() => ctx.toast("已复制", "success", 1200)).catch(() => {});
    }
  }

  async function resetAi(shell) {
    if (shell.ai.messages.length && !await ctx.confirmDialog({ title: "清空对话", message: "清空这个终端的 AI 对话与「始终允许」规则？", okText: "清空" })) return;
    const result = await api.sshAiReset(shell.id);
    if (!result || !result.ok) { ctx.toast((result && result.error) || "清空失败", "error"); return; }
    shell.ai.messages = [];
    shell.ai.busy = false;
    shell.ai.rules = [];
    renderAi(shell.conn);
  }

  function onPanelDblClick(event) {
    const conn = connFromEvent(event);
    const row = event.target.closest("[data-sftp-name]");
    if (!conn || !row || !conn.sftp) return;
    const entry = entryFor(conn, row.dataset.sftpName);
    if (!entry) return;
    if (row.dataset.sftpDir) loadDirectory(conn, entry.path);
    else download(conn, [entry.path]);
  }

  function onPanelKeydown(event) {
    if (event.key === "Escape" && ctxMenu) { closeCtxMenu(); event.preventDefault(); return; }
    const conn = connFromEvent(event);
    if (event.key === "Escape" && event.target.closest('[data-sshw-picker="history"]')) {
      closePicker();
      if (conn) $("[data-sshw-history]", conn.el).focus();
      event.preventDefault();
      return;
    }
    if (event.target.matches("[data-sshw-tab]") && (event.key === "Enter" || event.key === " ")) {
      event.preventDefault();
      activateConn(event.target.dataset.sshwTab);
      return;
    }
    if (!conn) return;
    if (event.target.matches("[data-ai-input]") && event.key === "Enter" && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      sendAi(conn, event.target.value);
      return;
    }
    if (event.target.matches("[data-approval-note]") && event.key === "Enter" && !event.isComposing) {
      event.preventDefault();
      event.target.closest("[data-approval]")?.querySelector('[data-approval-act="reject-send"]')?.click();
      return;
    }
    if (event.target.matches("[data-approval-edit]") && event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      event.target.closest("[data-approval]")?.querySelector('[data-approval-act="run"]')?.click();
      return;
    }
    if (event.target.matches("[data-sftp-path]") && event.key === "Enter" && !event.isComposing && conn.sftp) {
      event.preventDefault();
      loadDirectory(conn, event.target.value.trim() || conn.sftp.home);
      return;
    }
    const row = event.target.closest("[data-sftp-name]");
    if (row && event.target === row && conn.sftp) {
      const entry = entryFor(conn, row.dataset.sftpName);
      if (!entry) return;
      if (event.key === "Enter") {
        event.preventDefault();
        if (row.dataset.sftpDir) loadDirectory(conn, entry.path);
        else download(conn, [entry.path]);
      } else if (event.key === "Backspace" || event.key === "Delete") {
        event.preventDefault();
        if (event.key === "Backspace" && !event.metaKey) loadDirectory(conn, parentPath(conn.sftp.path));
        else deleteEntry(conn, entry);
      } else if (event.key === "F2") {
        event.preventDefault();
        renameEntry(conn, entry);
      } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        (event.key === "ArrowDown" ? row.nextElementSibling : row.previousElementSibling)?.focus();
      }
    }
  }

  function onPanelContextMenu(event) {
    const conn = connFromEvent(event);
    if (!conn || !conn.sftp || !event.target.closest("[data-sftp-list]")) return;
    event.preventDefault();
    const row = event.target.closest("[data-sftp-name]");
    const entry = row ? entryFor(conn, row.dataset.sftpName) : null;
    if (row) {
      conn.sftp.selected = row.dataset.sftpName;
      for (const item of conn.el.querySelectorAll(".sshw-file.selected")) item.classList.remove("selected");
      row.classList.add("selected");
    }
    showCtxMenu(conn, entry, event.clientX, event.clientY);
  }

  function onPanelChange(event) {
    const conn = connFromEvent(event);
    if (!conn) return;
    if (event.target.matches("[data-sftp-hidden]")) {
      conn.showHidden = event.target.checked;
      writeStore(STORE.hidden, conn.showHidden ? "1" : "0");
      renderFiles(conn);
      return;
    }
    const select = event.target.closest(".sshw-mode-select");
    if (select && event.target.matches("input[data-select-input]")) {
      const shell = activeShell(conn);
      if (!shell) return;
      const mode = event.target.value;
      api.sshAiSetMode(shell.id, mode).then((result) => {
        if (!result || !result.ok) { ctx.toast((result && result.error) || "切换失败", "error"); return; }
        shell.ai.mode = result.state.mode;
        const hint = $(".sshw-ai-mode-hint", conn.el);
        if (hint) hint.textContent = MODES.find((item) => item.value === shell.ai.mode)?.hint || "";
      });
    }
  }

  function onPanelInput(event) {
    if (!event.target.matches("[data-ai-input]")) return;
    const shell = shells.get(event.target.dataset.shellId);
    if (shell) shell.ai.draft = event.target.value;
  }

  function onDragOver(event) {
    const list = event.target.closest("[data-sftp-list]");
    if (!list || ![...(event.dataTransfer?.types || [])].includes("Files")) return;
    event.preventDefault();
    list.classList.add("dragging");
  }

  function onDragLeave(event) {
    const list = event.target.closest("[data-sftp-list]");
    if (list && !list.contains(event.relatedTarget)) list.classList.remove("dragging");
  }

  function onDrop(event) {
    const list = event.target.closest("[data-sftp-list]");
    if (!list) return;
    event.preventDefault();
    list.classList.remove("dragging");
    const conn = connFromEvent(event);
    const paths = [...(event.dataTransfer?.files || [])].map((file) => api.getPathForFile(file)).filter(Boolean);
    if (conn && paths.length) upload(conn, paths);
  }

  // 拖动分隔条调整文件栏 / AI 栏宽度
  function onSplitterDown(event) {
    const splitter = event.target.closest("[data-sshw-split]");
    if (!splitter || event.button !== 0) return;
    const conn = connFromEvent(event);
    if (!conn) return;
    event.preventDefault();
    const kind = splitter.dataset.sshwSplit;
    const property = kind === "files" ? "--sshw-files-w" : "--sshw-ai-w";
    const startX = event.clientX;
    const start = parseFloat(getComputedStyle(conn.el).getPropertyValue(property)) || (kind === "files" ? 280 : 360);
    const [min, max] = kind === "files" ? [180, 640] : [280, 720];
    let width = start;
    splitter.setPointerCapture(event.pointerId);
    document.body.classList.add("sshw-resizing");
    const move = (moveEvent) => {
      const delta = moveEvent.clientX - startX;
      width = Math.max(min, Math.min(max, kind === "files" ? start + delta : start - delta));
      conn.el.style.setProperty(property, `${width}px`);
    };
    const up = () => {
      splitter.removeEventListener("pointermove", move);
      splitter.removeEventListener("pointerup", up);
      splitter.removeEventListener("pointercancel", up);
      document.body.classList.remove("sshw-resizing");
      writeStore(kind === "files" ? STORE.files : STORE.ai, Math.round(width));
      for (const other of conns.values()) other.el.style.setProperty(property, `${width}px`);
      scheduleFit(false, { immediate: true });
    };
    splitter.addEventListener("pointermove", move);
    splitter.addEventListener("pointerup", up);
    splitter.addEventListener("pointercancel", up);
  }

  function bindGlobalListeners() {
    if (listenersBound || !api || typeof api.onSshShellData !== "function") return;
    listenersBound = true;
    window.addEventListener("pi:full-access", () => {
      for (const conn of conns.values()) {
        const row = conn.el?.querySelector(".sshw-ai-mode");
        const shell = activeShell(conn);
        if (row && shell) row.innerHTML = aiModeMarkup(shell);
      }
    });
    api.onSshShellData((payload) => {
      if (!payload || typeof payload.id !== "string" || typeof payload.data !== "string" || !payload.data) return;
      const shell = shells.get(payload.id);
      if (shell) {
        shell.terminal.write(payload.data);
      } else if (creatingShellCount > 0 || pendingData.has(payload.id)) {
        const prev = pendingData.get(payload.id) || "";
        pendingData.set(payload.id, (prev + payload.data).slice(-65536));
        if (!prev) setTimeout(() => pendingData.delete(payload.id), 5000);
      }
    });
    api.onSshShellExit((payload) => {
      if (!payload || typeof payload.id !== "string") return;
      const shell = shells.get(payload.id);
      if (shell) {
        markExited(shell, payload);
      } else if (creatingShellCount > 0 || pendingData.has(payload.id)) {
        pendingExit.set(payload.id, payload);
        setTimeout(() => pendingExit.delete(payload.id), 5000);
      }
    });
    api.onSshShellCwd((payload) => {
      const shell = payload && shells.get(payload.id);
      if (!shell) return;
      shell.cwd = payload.cwd;
    });
    api.onSshShellState((summary) => {
      if (!summary || typeof summary.id !== "string") return;
      const shell = shells.get(summary.id);
      if (!shell) {
        if (creatingShellCount > 0) {
          if (!pendingState.has(summary.id)) setTimeout(() => pendingState.delete(summary.id), 5000);
          pendingState.set(summary.id, summary);
        }
        return;
      }
      const previousShell = shell.info.shell;
      shell.integration = !!summary.integration;
      if (summary.cwd) shell.cwd = summary.cwd;
      if (summary.info) shell.info = summary.info;
      if (previousShell !== shell.info.shell) {
        renderTermTabs(shell.conn);
        if (shell.conn.activeShellId === shell.id) {
          const label = $(".sshw-ai-for", shell.conn.el);
          if (label) label.textContent = `· ${(shell.info.shell || "shell").replace(/^.*\//, "")} ${shell.index}`;
        }
      }
      if (shell.conn.activeShellId === shell.id) renderSysInfo(shell.conn);
    });
    api.onSshSftpTransfer(applyTransfer);
    api.onSshAiEvent(onAiEvent);
    api.onSshAiApproval(onAiApproval);
    api.onSshAiApprovalDone(onAiApprovalDone);
    api.onSshMonitorData?.(onMonitorData);
    if (typeof api.onSshChanged === "function") {
      api.onSshChanged((snapshot) => {
        if (!snapshot || !Array.isArray(snapshot.connections)) return;
        ctx.state.sshConnections = snapshot.connections;
        lastConnectionsAt = Date.now();
        for (const conn of conns.values()) {
          const updated = snapshot.connections.find((item) => item.id === conn.id);
          if (updated) conn.connection = updated;
        }
        if (mounted) {
          renderLanding();
          renderTabs();
        }
      });
    }
  }

  return { init, openContext, clearContext, closeContext, isOpen, open };
})();
