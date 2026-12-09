"use strict";

/* global Terminal, FitAddon, TerminalUnicode, TerminalBlocks, TerminalWarpEditor, TerminalFilePreview, WorkspaceTabs, FilePreviewDock, escapeHtml, toast, showErrorToast */

// ============================================================================
// Warp 风格全屏终端管理器（TerminalWorkspace）
// 深度借鉴 warpdotdev/warp 核心设计与交互：
// - 全宽终端画布 + 极简 1px 分割命令块 + 左侧状态竖条（Flagpole）+ 吸顶命令头（Sticky Snackbar Header）
// - 2D VT100 TerminalBlockGrid 渲染 + 增量 DOM 局部更新（流式输出不闪烁、不打断选中复制）
// - 运行中命令直接键盘交互（y/N、密码、REPL、Ctrl+C/D、DECCKM 方向键）+ Typeahead 队列预输入
// - 块级键盘导航（Alt/Ctrl+↑↓、Shift 多选、书签跳转、单键操作）+ 右键上下文菜单
// - 块内 grep 级行过滤（正则 / 大小写 / 反转 / ±N 上下文行 / 省略虚线分隔）
// - 全窗格查找高亮跳转（Ctrl+F）、底部锚定内联历史（Ctrl+R）、Warp 命令面板（Ctrl+Shift+P）
// - Universal Input 自动意图检测（Shell / AI / Agent）+ 可附加命令块上下文芯片 + Pinned/Waterfall 布局切换
// - 块模式下实时计算字符行列并同步 PTY 尺寸，彻底解决 ConPTY 110 列硬截断与换行错乱
// ============================================================================

window.TerminalWorkspace = (() => {
  const STORE = {
    viewMode: "piDesktop.tw.viewMode",
    inputPosition: "piDesktop.tw.inputPosition",
    termTheme: "piDesktop.tw.themeMode",
    defaultProfile: "piDesktop.tw.defaultProfile",
    sidebarOpen: "piDesktop.tw.sidebarOpen",
    rightDrawerTab: "piDesktop.tw.rightDrawerTab",
    rightDrawerWidth: "piDesktop.tw.rightDrawerWidth",
  };
  const WARP_LIGHT_XTERM = {
    bg: "#ffffff",
    fg: "#18181b",
    accent: "#0969da",
    selection: "rgba(9, 105, 218, 0.16)",
    ansi: ["#24292f", "#cf222e", "#1a7f37", "#9a6700", "#0969da", "#8250df", "#1b7c83", "#57606a",
      "#6e7781", "#a40e26", "#2da44e", "#bf8700", "#218bff", "#a475f9", "#3192aa", "#0f1115"],
  };
  const WARP_DARK_XTERM = {
    bg: "#0f1117",
    fg: "#e6edf3",
    accent: "#58a6ff",
    selection: "rgba(88, 166, 255, 0.28)",
    ansi: ["#30363d", "#ff7b72", "#3fb950", "#d29922", "#58a6ff", "#bc8cff", "#39c5cf", "#b1bac4",
      "#6e7681", "#ffa198", "#56d364", "#e3b341", "#79c0ff", "#d2a8ff", "#56d4dd", "#f0f6fc"],
  };
  const TERM_THEMES = {
    "follow-app": { label: "跟随应用主题", dark: null },
    "warp-light": { label: "Warp Light", dark: false, ...WARP_LIGHT_XTERM },
    "warp-dark": { label: "Warp Dark", dark: true, ...WARP_DARK_XTERM },
    "tokyo-night": {
      label: "Tokyo Night",
      dark: true,
      bg: "#1a1b26",
      fg: "#c0caf5",
      accent: "#7aa2f7",
      selection: "rgba(122, 162, 247, 0.26)",
      ansi: ["#414868", "#f7768e", "#9ece6a", "#e0af68", "#7aa2f7", "#bb9af7", "#7dcfff", "#a9b1d6",
        "#565f89", "#ff899d", "#b9f27c", "#ff9e64", "#8db0ff", "#c7a9ff", "#a4daff", "#c0caf5"],
    },
    dracula: {
      label: "Dracula",
      dark: true,
      bg: "#1e1f29",
      fg: "#f8f8f2",
      accent: "#bd93f9",
      selection: "rgba(189, 147, 249, 0.28)",
      ansi: ["#44475a", "#ff5555", "#50fa7b", "#f1fa8c", "#bd93f9", "#ff79c6", "#8be9fd", "#f8f8f2",
        "#6272a4", "#ff6e6e", "#69ff94", "#ffffa5", "#d6acff", "#ff92df", "#a4ffff", "#ffffff"],
    },
  };
  const TERM_THEME_ORDER = ["follow-app", "warp-light", "warp-dark", "tokyo-night", "dracula"];
  const FALLBACK_IDLE_MS = 1400;
  const OUTPUT_FLUSH_MS = 32;
  const LONG_RUNNING_MS = 80;
  const GIT_REFRESH_TTL_MS = 4500;
  const LIVE_GIT_POLL_MS = 15000;
  const LIVE_START_FLUSH_MS = 180;
  const LIVE_RESIZE_WAIT_MS = 120;
  // 连续窗口尺寸变化时整体合并防抖，使 xterm.resize 与 PTY resize 原子同步、绝不错位
  const RESIZE_SETTLE_MS = 120;
  const INTERACTIVE_RESIZE_BODY_CLASSES = [
    "col-resizing",
    "tw-resizing-h",
    "tw-resizing-v",
    "terminal-row-resizing",
    "sshw-resizing",
  ];
  const AGENT_VIEWPORT_INSPECT_MS = 140;
  const FLOW_ACK_THRESHOLD = 16 * 1024;
  const FLOW_ACK_FLUSH_MS = 40;
  const MAX_XTERM_SNAPSHOT_LINES = 400;
  const MAX_LINK_ROWS = 40;
  const MEDIA_SCAN_MS = 260;
  const MAX_DETECTED_IMAGES = 6;
  const MAX_DETECTED_OUTPUTS = 60;
  const DRAWER_MIN_WIDTH = 280;
  const DRAWER_MAX_WIDTH = 960;

  const ICONS = {
    plus: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 3.2v9.6M3.2 8h9.6" stroke-linecap="round"/></svg>',
    close: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4.5 4.5l7 7M11.5 4.5l-7 7" stroke-linecap="round"/></svg>',
    chevron: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4.5 6.5L8 10l3.5-3.5" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    splitH: '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="2" y="2.6" width="12" height="10.8" rx="1.8"/><path d="M8 2.6v10.8"/></svg>',
    splitV: '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="2" y="2.6" width="12" height="10.8" rx="1.8"/><path d="M2 8h12"/></svg>',
    search: '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="7" cy="7" r="4.3"/><path d="M10.3 10.3l3.2 3.2" stroke-linecap="round"/></svg>',
    filter: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2.5 3.5h11l-4.2 5v4l-2.6-1.3V8.5l-4.2-5z" stroke-linejoin="round"/></svg>',
    history: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.2 8a4.8 4.8 0 101.2-3.2M3.2 2.8v2.6h2.6" stroke-linecap="round" stroke-linejoin="round"/><path d="M8 5.2V8l2 1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    workflow: '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="2.2" y="2.5" width="4.5" height="4.2" rx="1"/><rect x="9.3" y="2.5" width="4.5" height="4.2" rx="1"/><rect x="5.8" y="9.5" width="4.5" height="4.2" rx="1"/><path d="M4.5 6.7v1.4h7V6.7M8 8.1v1.4" stroke-linecap="round"/></svg>',
    palette: '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="2" y="2.6" width="12" height="10.8" rx="2"/><path d="M4.8 6.4L6.8 8l-2 1.6M8.2 9.6h3" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    copy: '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="5.4" y="5.4" width="7.8" height="7.8" rx="1.5"/><path d="M10.5 5.4V3.9a1.4 1.4 0 00-1.4-1.4H3.9a1.4 1.4 0 00-1.4 1.4v5.2a1.4 1.4 0 001.4 1.4h1.5"/></svg>',
    rerun: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M12.6 7A4.8 4.8 0 104 10.8M12.6 3.5V7H9.1" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    sparkle: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 2l1.2 3.3L12.5 6.5 9.2 7.7 8 11 6.8 7.7 3.5 6.5l3.3-1.2zM12.6 10.5l.6 1.4 1.4.6-1.4.6-.6 1.4-.6-1.4-1.4-.6 1.4-.6z" stroke-linejoin="round"/></svg>',
    star: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 2.2l1.7 3.5 3.9.5-2.8 2.7.7 3.9L8 11l-3.5 1.8.7-3.9-2.8-2.7 3.9-.5z" stroke-linejoin="round"/></svg>',
    fold: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4.5 6l3.5 3.5L11.5 6" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    more: '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="3.8" cy="8" r="1.1" fill="currentColor" stroke="none"/><circle cx="8" cy="8" r="1.1" fill="currentColor" stroke="none"/><circle cx="12.2" cy="8" r="1.1" fill="currentColor" stroke="none"/></svg>',
    clip: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M10.8 4.6L5.8 9.6a1.7 1.7 0 002.4 2.4l5.4-5.4a3 3 0 00-4.2-4.2L4 7.8a4.3 4.3 0 006.1 6.1l4.1-4.1" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    terminal: '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="2" y="2.8" width="12" height="10.4" rx="2"/><path d="M4.6 6.2L7 8.3l-2.4 2.1M8.4 10.4h3" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    ssh: '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="2.2" y="2.4" width="11.6" height="4.3" rx="1.2"/><rect x="2.2" y="9.3" width="11.6" height="4.3" rx="1.2"/><circle cx="4.8" cy="4.5" r=".7" fill="currentColor" stroke="none"/><circle cx="4.8" cy="11.5" r=".7" fill="currentColor" stroke="none"/></svg>',
    branch: '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="4.5" cy="4" r="1.6"/><circle cx="4.5" cy="12" r="1.6"/><circle cx="11.5" cy="6" r="1.6"/><path d="M4.5 5.6v4.8M11.5 7.6c0 2.2-2.2 2.8-4.6 2.1" stroke-linecap="round"/></svg>',
    folder: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2.4 4.3a1 1 0 011-1h2.7l1.2 1.3h5.3a1 1 0 011 1v6.1a1 1 0 01-1 1H3.4a1 1 0 01-1-1V4.3z" stroke-linejoin="round"/></svg>',
    trash: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.2 4.5h9.6M6.2 2.5h3.6M5 4.5l.6 9h4.8l.6-9" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    broom: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M10.5 2.5L7.2 7.6M4.4 8.2l4.5 2.8-1.6 2.6c-1.3-.2-3.2-1.4-4-2.5z" stroke-linejoin="round"/></svg>',
    send: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 13V3.5M4.2 7.3L8 3.5l3.8 3.8" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    stop: '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="4.5" y="4.5" width="7" height="7" rx="1.4"/></svg>',
    importIcon: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 2.8v7.2M5.2 7.3L8 10.1l2.8-2.8M3 12.8h10" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    layout: '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="2.2" y="2.4" width="11.6" height="11.2" rx="1.8"/><path d="M2.2 10.2h11.6"/></svg>',
    theme: '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="5.2"/><path d="M8 2.8v10.4a5.2 5.2 0 000-10.4z" fill="currentColor" stroke="none"/></svg>',
    sidebar: '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="2" y="2.6" width="12" height="10.8" rx="1.8"/><path d="M6 2.6v10.8"/></svg>',
    grid: '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="2.2" y="2.2" width="4.8" height="4.8" rx="1"/><rect x="9" y="2.2" width="4.8" height="4.8" rx="1"/><rect x="2.2" y="9" width="4.8" height="4.8" rx="1"/><rect x="9" y="9" width="4.8" height="4.8" rx="1"/></svg>',
    diff: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 3.2v5.6M5.2 6h5.6M5.2 11.8h5.6" stroke-linecap="round"/></svg>',
    file: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 2.2h5.2L12.5 5.5v8.3a1 1 0 01-1 1H4a1 1 0 01-1-1V3.2a1 1 0 011-1z" stroke-linejoin="round"/><path d="M9 2.2v3.5h3.5" stroke-linejoin="round"/></svg>',
    fileTree: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2.4 4.3a1 1 0 011-1h2.7l1.2 1.3h5.3a1 1 0 011 1v6.1a1 1 0 01-1 1H3.4a1 1 0 01-1-1V4.3z" stroke-linejoin="round"/><path d="M5.2 8h5.6M5.2 10.2h3.6" stroke-linecap="round"/></svg>',
    download: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 2.8v7.4M5 7.4L8 10.4l3-3M3 13h10" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    moreV: '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="3.8" r="1.1" fill="currentColor" stroke="none"/><circle cx="8" cy="8" r="1.1" fill="currentColor" stroke="none"/><circle cx="8" cy="12.2" r="1.1" fill="currentColor" stroke="none"/></svg>',
    agent: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 2.8L3.4 13h2.1l1-2.4h3l1 2.4h2.1L8 2.8zM7.1 8.8L8 6.4l.9 2.4H7.1z" fill="currentColor" stroke="none"/></svg>',
    richInput: '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="2" y="3.5" width="12" height="9" rx="1.6"/><path d="M4.5 6.8h3.2M4.5 9.4h7" stroke-linecap="round"/></svg>',
    chevronRight: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M6 4.2L10 8l-4 3.8" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    refresh: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M12.8 8a4.8 4.8 0 11-1.3-3.3M12.8 2.8v2.6h-2.6" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    external: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M9.5 3h3.5v3.5M13 3L7.6 8.4M6.5 4.2H4a1 1 0 00-1 1V12a1 1 0 001 1h6.8a1 1 0 001-1V9.5" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    back: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M10 3.8L5.8 8 10 12.2" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  };

  let ctx = null;
  let api = null;
  let mounted = false;
  let visible = false;
  let listenersBound = false;
  let runtimePromise = null;
  let resizeObserver = null;
  let resizeFrame = 0;
  let resizeSettleTimer = 0;
  let resizeImmediatePending = false;
  let lastAppliedThemeSig = "";

  let tabSeq = 0;
  let paneSeq = 0;
  const tabs = []; // [{ id, title, customTitle, tree, activePaneId }]
  let activeTabId = null;
  const panes = new Map(); // paneId -> pane
  const panesByLocalSession = new Map();
  const panesBySshSession = new Map();
  const pendingLocalData = new Map();
  const pendingSshData = new Map();
  let creatingLocalCount = 0;
  let creatingSshCount = 0;

  let profiles = [];
  let defaultProfileId = "";
  let sshConnections = [];
  let workflows = [];
  let workflowsOpen = false;
  let sidebarOpen = true;
  let tabSearchQuery = "";
  let renamingTabId = null;
  let activeRenameFinish = null;
  let rightDrawerTab = ""; // "" | "outputs" | "files" | "changes" | "workflows"
  let outputsFilter = "all"; // "all" | "image" | "file"
  let outputsQuery = "";
  const gitImageThumbs = new Map(); // resolvedLower -> { url, token, mtimeMs, loading }
  let workflowQuery = "";
  let workflowTag = "all";
  let expandedWorkflowId = null;
  let workflowComposerMode = ""; // "" | "new" | "import"
  let profileMenuOpen = false;
  let inputPosition = "waterfall"; // "waterfall" (经典终端流) | "bottom" (底栏贴合)
  let termTheme = "follow-app";

  // Warp 右侧文件浏览器 / 实时文件预览与编辑 / Git Diff 状态
  const gitStatsCache = new Map(); // cwd -> { ts, ok, branch, root, fileCount, add, del, files }
  let liveGitPollTimer = 0;
  let rightDrawerWidth = 0; // 用户手动拖拽的宽度（0 表示使用默认宽度）
  let filePreviewCtrl = null;
  let explorerState = {
    root: "",
    expanded: new Set(),
    children: new Map(), // dirPath -> entries[]
    loading: new Set(),
    searchQuery: "",
    searchResults: [],
    previewOpen: false,
  };
  let changesPreview = null; // { path, diffText, loading, error, untracked }

  // 内联历史弹层状态（锚定当前窗格输入区上方）
  let historyPaneId = null;
  let historyItems = [];
  let historyIndex = 0;
  let historyQuery = "";

  // Warp 统一搜索 / 命令面板状态（Ctrl+Shift+P 或顶栏搜索框）
  let paletteOpen = false;
  let paletteQuery = "";
  let paletteIndex = 0;
  let paletteItems = [];
  let paletteFileItems = [];
  let paletteFileSeq = 0;

  // 块与终端右键/更多操作菜单
  let contextMenuState = null; // { kind: "block" | "xterm", paneId, blockId?, selectedText? }

  function isMacPlatform() {
    return typeof PiPlatform !== "undefined"
      ? !!PiPlatform.isMac
      : /Macintosh|Mac OS X/i.test(navigator.userAgent || "");
  }

  function formatShortcutHint(combo) {
    return typeof PiPlatform !== "undefined" && typeof PiPlatform.shortcut === "function"
      ? PiPlatform.shortcut(combo)
      : combo;
  }

  const panel = () => document.getElementById("terminal-workspace-panel");
  const esc = (v) => escapeHtml(v == null ? "" : String(v));

  function readStore(key, fallback = "") {
    try {
      const val = localStorage.getItem(key);
      return val == null ? fallback : val;
    } catch {
      return fallback;
    }
  }

  function writeStore(key, value) {
    try {
      localStorage.setItem(key, String(value));
    } catch {
      // 隐私模式忽略
    }
  }

  function preferredViewMode() {
    return readStore(STORE.viewMode, "blocks") === "classic" ? "classic" : "blocks";
  }

  function preferredInputPosition() {
    return readStore(STORE.inputPosition, "waterfall") === "bottom" ? "bottom" : "waterfall";
  }

  function preferredTermTheme() {
    const saved = readStore(STORE.termTheme, "follow-app");
    return Object.hasOwn(TERM_THEMES, saved) ? saved : "follow-app";
  }

  function isAppLightTheme() {
    const t = document.documentElement.dataset.theme;
    return t === "light" || t === "sand";
  }

  function isEffectiveDarkTheme() {
    const preset = TERM_THEMES[termTheme];
    if (preset && typeof preset.dark === "boolean") return preset.dark;
    return !isAppLightTheme();
  }

  function cssVar(name, fallback) {
    return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback;
  }

  function xtermTheme() {
    const preset = TERM_THEMES[termTheme];
    const palette = preset && preset.ansi
      ? preset
      : (isAppLightTheme() ? WARP_LIGHT_XTERM : WARP_DARK_XTERM);
    const a = palette.ansi;
    return {
      background: palette.bg,
      foreground: palette.fg,
      cursor: palette.accent,
      cursorAccent: palette.bg,
      selectionBackground: palette.selection,
      black: a[0], red: a[1], green: a[2], yellow: a[3], blue: a[4], magenta: a[5], cyan: a[6], white: a[7],
      brightBlack: a[8], brightRed: a[9], brightGreen: a[10], brightYellow: a[11],
      brightBlue: a[12], brightMagenta: a[13], brightCyan: a[14], brightWhite: a[15],
    };
  }

  function applyTermTheme(nextTheme, announce = false) {
    if (!Object.hasOwn(TERM_THEMES, nextTheme)) return;
    termTheme = nextTheme;
    writeStore(STORE.termTheme, termTheme);
    const shell = panel()?.querySelector(".tw-shell");
    if (shell) shell.dataset.twTheme = termTheme;
    const xTheme = xtermTheme();
    for (const pane of panes.values()) {
      if (pane.terminal) pane.terminal.options.theme = xTheme;
      if (pane.editor) pane.editor.syncTheme();
    }
    filePreviewCtrl?.syncTheme();
    syncTopToolbarState();
    if (announce) toast(`终端主题：${TERM_THEMES[termTheme].label}`, "info", 1500);
  }

  function shortDir(dir) {
    const clean = String(dir || "").replace(/[\\/]+$/, "");
    if (!clean) return "~";
    const parts = clean.split(/[\\/]/).filter(Boolean);
    if (parts.length <= 2) return clean;
    return `…/${parts.slice(-2).join("/")}`;
  }

  function formatDuration(ms) {
    const n = Number(ms) || 0;
    if (n < 1000) return `${Math.max(1, Math.round(n))}ms`;
    if (n < 60000) return `${(n / 1000).toFixed(1)}s`;
    const mins = Math.floor(n / 60000);
    const secs = Math.round((n % 60000) / 1000);
    return `${mins}m${secs}s`;
  }

  function formatTimestamp(ts) {
    if (!ts) return "";
    try {
      const d = new Date(ts);
      const pad = (v) => String(v).padStart(2, "0");
      return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
    } catch {
      return "";
    }
  }

  function currentProjectCwd() {
    const cwd = ctx?.state?.cwd;
    if (cwd && cwd !== ctx?.state?.emptyProjectCwd) return cwd;
    return "";
  }

  function sessionModelKey() {
    const model = ctx?.state?.session?.model;
    return model ? `${model.provider}/${model.id}` : "";
  }

  function activeTab() {
    return tabs.find((t) => t.id === activeTabId) || tabs[0] || null;
  }

  function activePane() {
    const tab = activeTab();
    if (!tab) return null;
    if (tab.activePaneId && panes.has(tab.activePaneId)) return panes.get(tab.activePaneId);
    const list = TerminalBlocks.layout.collectPanes(tab.tree);
    return list.length ? (panes.get(list[0].paneId) || null) : null;
  }

  function renderHighlightedCommand(command) {
    const src = String(command || "");
    if (!src) return "";
    const tokens = TerminalBlocks.tokenizeShell(src);
    if (!tokens.length) return esc(src);
    let html = "";
    let last = 0;
    for (const tok of tokens) {
      if (tok.from > last) html += esc(src.slice(last, tok.from));
      const clsMap = {
        command: "tw-syn-cmd",
        flag: "tw-syn-flag",
        string: "tw-syn-str",
        variable: "tw-syn-var",
        operator: "tw-syn-op",
        env: "tw-syn-env",
        number: "tw-syn-num",
        comment: "tw-syn-comment",
        path: "tw-syn-path",
      };
      const cls = clsMap[tok.type];
      const text = esc(src.slice(tok.from, tok.to));
      html += cls ? `<span class="${cls}">${text}</span>` : text;
      last = tok.to;
    }
    if (last < src.length) html += esc(src.slice(last));
    return html;
  }

  function highlightFuzzy(text, query) {
    const src = String(text || "");
    const q = String(query || "").trim();
    if (!q) return esc(src);
    const idx = src.toLowerCase().indexOf(q.toLowerCase());
    if (idx < 0) return esc(src);
    return `${esc(src.slice(0, idx))}<mark class="tw-find-hit">${esc(src.slice(idx, idx + q.length))}</mark>${esc(src.slice(idx + q.length))}`;
  }

  /** 将 KeyboardEvent 转为 VT100/xterm 序列（借鉴 Warp ESCAPE_SEQUENCES.md），供运行中交互命令直达 PTY。 */
  function keyEventToPtySequence(event, appCursor = false) {
    if (event.isComposing) return null;
    const key = event.key;

    if (event.ctrlKey && !event.metaKey && !event.altKey) {
      if (key.length === 1) {
        const upper = key.toUpperCase().charCodeAt(0);
        if (upper >= 65 && upper <= 90) {
          // Ctrl+Shift+C / Ctrl+Shift+V 留给复制粘贴
          if (event.shiftKey && (upper === 67 || upper === 86)) return null;
          return String.fromCharCode(upper - 64);
        }
        if (key === "[" || key === "3") return "\x1b";
        if (key === "\\" || key === "4") return "\x1c";
        if (key === "]" || key === "5") return "\x1d";
      }
      return null;
    }

    if (event.metaKey) return null;

    if (key === "Enter") return "\r";
    if (key === "Backspace") return "\x7f";
    if (key === "Tab") return event.shiftKey ? "\x1b[Z" : "\t";
    if (key === "Escape") return "\x1b";
    if (key === "Delete") return "\x1b[3~";
    if (key === "PageUp") return "\x1b[5~";
    if (key === "PageDown") return "\x1b[6~";

    const prefix = appCursor && !event.altKey && !event.shiftKey ? "\x1bO" : "\x1b[";
    if (key === "ArrowUp") return `${prefix}A`;
    if (key === "ArrowDown") return `${prefix}B`;
    if (key === "ArrowRight") return `${prefix}C`;
    if (key === "ArrowLeft") return `${prefix}D`;
    if (key === "Home") return `${prefix}H`;
    if (key === "End") return `${prefix}F`;

    if (key.length === 1 && !event.altKey) return key;
    if (key.length === 1 && event.altKey) return `\x1b${key}`;
    return null;
  }

  function ensureXtermRuntime() {
    if (window.Terminal && window.FitAddon) return Promise.resolve();
    if (!runtimePromise) {
      runtimePromise = window.LazyPanels
        .loadSequential([
          "../../node_modules/@xterm/xterm/css/xterm.css",
          "../../node_modules/@xterm/xterm/lib/xterm.js",
          "../../node_modules/@xterm/addon-fit/lib/addon-fit.js",
        ])
        .then(() => {
          if (!window.Terminal || !window.FitAddon) throw new Error("xterm 运行时未注册");
        })
        .catch((error) => {
          runtimePromise = null;
          throw error;
        });
    }
    return runtimePromise;
  }

  // ---------------------------------------------------------------------------
  // 主骨架挂载与全局事件
  // ---------------------------------------------------------------------------

  function mountShell() {
    if (mounted) return;
    const root = panel();
    if (!root) return;
    mounted = true;
    sidebarOpen = readStore(STORE.sidebarOpen, "1") !== "0";
    rightDrawerTab = readStore(STORE.rightDrawerTab, "") || "";
    if (!["", "outputs", "files", "changes", "workflows"].includes(rightDrawerTab)) rightDrawerTab = "";
    const savedWidth = Number(readStore(STORE.rightDrawerWidth, "0"));
    rightDrawerWidth = Number.isFinite(savedWidth) && savedWidth >= DRAWER_MIN_WIDTH ? Math.min(DRAWER_MAX_WIDTH, savedWidth) : 0;
    workflowsOpen = rightDrawerTab === "workflows";
    inputPosition = preferredInputPosition();
    termTheme = preferredTermTheme();

    root.innerHTML =
      `<div class="tw-shell${sidebarOpen ? "" : " is-sidebar-collapsed"}" data-tw-theme="${esc(termTheme)}">` +
      `  <header class="tw-topbar">` +
      `    <div class="tw-topbar-left">` +
      `      <button type="button" class="tw-tool-btn${sidebarOpen ? " active" : ""}" id="tw-sidebar-btn" data-tip="切换标签侧栏（Ctrl+B）" aria-label="切换标签侧栏" aria-pressed="${sidebarOpen}">${ICONS.sidebar}</button>` +
      `      <button type="button" class="tw-tool-btn${rightDrawerTab === "workflows" ? " active" : ""}" id="tw-workflows-btn" data-tip="工作流命令库（Ctrl+Shift+W）" aria-label="工作流命令库">${ICONS.workflow}</button>` +
      `      <button type="button" class="tw-tool-btn" id="tw-split-h" data-tip="向右分屏（Alt+Shift+D）" aria-label="向右分屏">${ICONS.splitH}</button>` +
      `      <button type="button" class="tw-tool-btn" id="tw-split-v" data-tip="向下分屏（Alt+Shift+E）" aria-label="向下分屏">${ICONS.splitV}</button>` +
      `    </div>` +
      `    <div class="tw-topbar-center">` +
      `      <button type="button" class="tw-search-pill" id="tw-palette-btn" title="搜索会话、文件、命令或工作流（Ctrl+Shift+P）">` +
      `        ${ICONS.search}<span>Search sessions, commands, files...</span><kbd>Ctrl+Shift+P</kbd>` +
      `      </button>` +
      `    </div>` +
      `    <div class="tw-topbar-right">` +
      `      <button type="button" class="tw-git-pill hidden" id="tw-git-diff-pill" title="查看工作区 Git 改动与 Diff"></button>` +
      `      <button type="button" class="tw-tool-btn" id="tw-search-btn" data-tip="查找输出（Ctrl+F）" aria-label="查找输出">${ICONS.search}</button>` +
      `      <button type="button" class="tw-tool-btn" id="tw-history-btn" data-tip="历史命令检索（Ctrl+R）" aria-label="历史命令检索">${ICONS.history}</button>` +
      `      <button type="button" class="tw-tool-btn" id="tw-theme-btn" data-tip="切换终端主题" aria-label="切换终端主题">${ICONS.theme}</button>` +
      `      <button type="button" class="tw-tool-btn" id="tw-view-toggle-btn" data-tip="切换块视图 / 纯终端画布" aria-label="切换视图模式">${ICONS.terminal}</button>` +
      `    </div>` +
      `  </header>` +
      `  <div class="tw-body">` +
      `    <aside class="tw-sidebar${sidebarOpen ? "" : " hidden"}" id="tw-sidebar" aria-label="终端会话标签栏">` +
      `      <div class="tw-sidebar-head">` +
      `        <div class="tw-sidebar-search">${ICONS.search}<input type="search" id="tw-tab-search" placeholder="Search tabs..." autocomplete="off" spellcheck="false" /></div>` +
      `        <div class="tw-new-group">` +
      `          <button type="button" class="tw-icon-btn" id="tw-new-tab" data-tip="新建终端标签页" aria-label="新建终端标签页">${ICONS.plus}</button>` +
      `          <button type="button" class="tw-icon-btn tw-caret-btn" id="tw-profile-btn" data-tip="选择 Shell 或 SSH 主机" aria-label="选择 Shell 或 SSH 主机" aria-haspopup="menu" aria-expanded="false">${ICONS.chevron}</button>` +
      `          <div class="tw-profile-menu hidden" id="tw-profile-menu" role="menu"></div>` +
      `        </div>` +
      `      </div>` +
      `      <div class="tw-tabs" id="tw-tabs" role="tablist" aria-label="终端标签页" aria-orientation="vertical"></div>` +
      `    </aside>` +
      `    <div class="tw-canvas" id="tw-canvas"></div>` +
      `    <div class="tw-drawer-resizer${rightDrawerTab ? "" : " hidden"}" id="tw-drawer-resizer" title="拖拽调整宽度 · 双击恢复默认"></div>` +
      `    <aside class="tw-right-drawer${rightDrawerTab ? "" : " hidden"}" id="tw-right-drawer" aria-label="Warp 侧边工具抽屉"></aside>` +
      `  </div>` +
      `  <div class="tw-palette-overlay hidden" id="tw-palette-overlay" role="dialog" aria-label="Warp 全局搜索与命令面板"></div>` +
      `  <div class="tw-ctx-menu hidden" id="tw-ctx-menu" role="menu"></div>` +
      `</div>`;

    bindShellEvents(root);

    resizeObserver = new ResizeObserver(() => scheduleFitAll());
    const canvas = root.querySelector("#tw-canvas");
    if (canvas) resizeObserver.observe(canvas);
  }

  function bindGlobalListeners() {
    if (listenersBound || !api) return;
    listenersBound = true;

    if (typeof api.onTerminalData === "function") {
      api.onTerminalData(({ id, data }) => {
        const pane = panesByLocalSession.get(id);
        if (pane) {
          onPaneData(pane, data);
        } else if (pendingLocalData.has(id) || creatingLocalCount > 0) {
          const prev = pendingLocalData.get(id) || "";
          pendingLocalData.set(id, (prev + data).slice(-65536));
          if (!prev) setTimeout(() => pendingLocalData.delete(id), 5000);
        }
      });
    }

    if (typeof api.onTerminalExit === "function") {
      api.onTerminalExit(({ id, exitCode, signal }) => {
        const pane = panesByLocalSession.get(id);
        if (pane) markPaneExited(pane, { exitCode, signal });
      });
    }

    if (typeof api.onSshShellData === "function") {
      api.onSshShellData(({ id, data }) => {
        const pane = panesBySshSession.get(id);
        if (pane) {
          onPaneData(pane, data);
        } else if (pendingSshData.has(id) || creatingSshCount > 0) {
          const prev = pendingSshData.get(id) || "";
          pendingSshData.set(id, (prev + data).slice(-65536));
          if (!prev) setTimeout(() => pendingSshData.delete(id), 5000);
        }
      });
    }

    if (typeof api.onSshShellExit === "function") {
      api.onSshShellExit(({ id, code, signal, reason }) => {
        const pane = panesBySshSession.get(id);
        if (pane) markPaneExited(pane, { exitCode: code, signal, reason });
      });
    }

    if (typeof api.onSshChanged === "function") {
      api.onSshChanged(() => { refreshSshConnections(); });
    }

    new MutationObserver(() => {
      const theme = xtermTheme();
      const sig = JSON.stringify(theme);
      if (sig === lastAppliedThemeSig) return;
      lastAppliedThemeSig = sig;
      for (const pane of panes.values()) {
        if (pane.terminal) pane.terminal.options.theme = theme;
        if (pane.editor) pane.editor.syncTheme();
      }
      filePreviewCtrl?.syncTheme();
    }).observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "data-immersive", "style"] });

    window.addEventListener("resize", () => {
      if (visible) scheduleFitAll();
    });
    window.addEventListener("pi:layout-resize-commit", () => {
      if (visible) scheduleFitAll({ immediate: true });
    });
  }

  function bindShellEvents(root) {
    root.querySelector("#tw-sidebar-btn").addEventListener("click", () => toggleSidebar());
    root.querySelector("#tw-new-tab").addEventListener("click", () => {
      createTab({ profileId: readStore(STORE.defaultProfile, "") || defaultProfileId });
    });

    root.querySelector("#tw-profile-btn").addEventListener("click", (event) => {
      event.stopPropagation();
      toggleProfileMenu();
    });

    root.querySelector("#tw-tab-search")?.addEventListener("input", (event) => {
      tabSearchQuery = event.target.value || "";
      renderTabs();
    });

    root.querySelector("#tw-git-diff-pill")?.addEventListener("click", () => {
      openRightDrawer(rightDrawerTab === "changes" ? "" : "changes");
    });

    root.querySelector("#tw-split-h").addEventListener("click", () => splitActivePane("horizontal"));
    root.querySelector("#tw-split-v").addEventListener("click", () => splitActivePane("vertical"));
    root.querySelector("#tw-search-btn").addEventListener("click", () => toggleActivePaneSearch());
    root.querySelector("#tw-history-btn").addEventListener("click", () => openInlineHistory());
    root.querySelector("#tw-workflows-btn").addEventListener("click", () => toggleWorkflowsDrawer());
    root.querySelector("#tw-theme-btn").addEventListener("click", () => {
      const next = TERM_THEME_ORDER[(TERM_THEME_ORDER.indexOf(termTheme) + 1) % TERM_THEME_ORDER.length];
      applyTermTheme(next, true);
    });
    root.querySelector("#tw-view-toggle-btn").addEventListener("click", () => {
      const pane = activePane();
      if (!pane) return;
      setPaneViewMode(pane, pane.viewMode === "classic" ? "blocks" : "classic");
    });
    root.querySelector("#tw-palette-btn").addEventListener("click", () => openCommandPalette());

    const drawerResizer = root.querySelector("#tw-drawer-resizer");
    if (drawerResizer) {
      drawerResizer.addEventListener("mousedown", (event) => {
        if (event.button !== 0 || !rightDrawerTab) return;
        const drawer = root.querySelector("#tw-right-drawer");
        if (!drawer || drawer.classList.contains("hidden")) return;
        event.preventDefault();
        const startX = event.clientX;
        const startW = drawer.getBoundingClientRect().width;
        document.body.classList.add("tw-resizing-h");
        drawerResizer.classList.add("active");
        const onMove = (moveEv) => {
          const maxW = Math.min(DRAWER_MAX_WIDTH, Math.max(420, Math.floor(window.innerWidth * 0.72)));
          const nextW = Math.max(DRAWER_MIN_WIDTH, Math.min(maxW, Math.round(startW + (startX - moveEv.clientX))));
          rightDrawerWidth = nextW;
          drawer.style.width = `${nextW}px`;
        };
        const onUp = () => {
          window.removeEventListener("mousemove", onMove);
          window.removeEventListener("mouseup", onUp);
          document.body.classList.remove("tw-resizing-h");
          drawerResizer.classList.remove("active");
          if (rightDrawerWidth >= DRAWER_MIN_WIDTH) writeStore(STORE.rightDrawerWidth, String(rightDrawerWidth));
          scheduleFitAll({ immediate: true });
        };
        window.addEventListener("mousemove", onMove);
        window.addEventListener("mouseup", onUp);
      });
      drawerResizer.addEventListener("dblclick", () => {
        rightDrawerWidth = 0;
        writeStore(STORE.rightDrawerWidth, "0");
        const drawer = root.querySelector("#tw-right-drawer");
        if (drawer) drawer.style.width = "";
        scheduleFitAll({ immediate: true });
      });
    }

    root.querySelector("#tw-tabs").addEventListener("click", (event) => {
      if (event.target.closest(".tw-tab-rename")) return;
      const closeBtn = event.target.closest("[data-tw-tab-close]");
      const tabBtn = event.target.closest("[data-tw-tab-id]");
      if (!tabBtn) return;
      const tabId = tabBtn.dataset.twTabId;
      if (closeBtn) {
        event.stopPropagation();
        closeTab(tabId);
      } else {
        if (event.detail >= 2 && tabId === activeTabId) return;
        activateTab(tabId);
      }
    });

    root.querySelector("#tw-tabs").addEventListener("auxclick", (event) => {
      if (event.button !== 1) return;
      if (event.target.closest(".tw-tab-rename")) return;
      const tabBtn = event.target.closest("[data-tw-tab-id]");
      if (!tabBtn) return;
      event.preventDefault();
      closeTab(tabBtn.dataset.twTabId);
    });

    root.querySelector("#tw-tabs").addEventListener("dblclick", (event) => {
      if (event.target.closest(".tw-tab-rename")) return;
      const tabBtn = event.target.closest("[data-tw-tab-id]");
      if (!tabBtn || event.target.closest("[data-tw-tab-close]")) return;
      event.preventDefault();
      startTabRename(tabBtn.dataset.twTabId);
    });

    root.querySelector("#tw-tabs").addEventListener("keydown", (event) => {
      if (event.target.closest(".tw-tab-rename")) return;
      const tabBtn = event.target.closest("[data-tw-tab-id]");
      if (!tabBtn || event.target.closest("[data-tw-tab-close]")) return;
      if (event.key === "F2") {
        event.preventDefault();
        startTabRename(tabBtn.dataset.twTabId);
      } else if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        activateTab(tabBtn.dataset.twTabId);
      }
    });

    root.querySelector("#tw-profile-menu").addEventListener("click", (event) => {
      const localBtn = event.target.closest("[data-tw-profile]");
      if (localBtn) {
        const pid = localBtn.dataset.twProfile;
        const asSplit = event.shiftKey;
        closeProfileMenu();
        writeStore(STORE.defaultProfile, pid);
        if (asSplit && activePane()) splitActivePane("horizontal", { profileId: pid });
        else createTab({ profileId: pid });
        return;
      }
      const sshBtn = event.target.closest("[data-tw-ssh]");
      if (sshBtn) {
        const connId = sshBtn.dataset.twSsh;
        const asSplit = event.shiftKey;
        closeProfileMenu();
        if (asSplit && activePane()) splitActivePane("horizontal", { sshConnectionId: connId });
        else createTab({ sshConnectionId: connId });
      }
    });

    const ctxMenu = root.querySelector("#tw-ctx-menu");
    ctxMenu.addEventListener("mousedown", (event) => {
      event.preventDefault();
    });
    ctxMenu.addEventListener("click", (event) => {
      const btn = event.target.closest("[data-ctx-act]");
      if (!btn || btn.disabled || !contextMenuState) return;
      const menuState = contextMenuState;
      closeContextMenu();
      const pane = panes.get(menuState.paneId);
      if (!pane) return;
      if (menuState.kind === "xterm") {
        handleXtermContextAction(pane, btn.dataset.ctxAct, menuState.selectedText);
      } else if (btn.dataset.ctxAct === "copy-selection") {
        if (menuState.selectedText) copyToClipboard(menuState.selectedText, "已复制");
      } else {
        handleBlockAction(pane, menuState.blockId, btn.dataset.ctxAct);
      }
    });

    document.addEventListener("click", (event) => {
      if (profileMenuOpen && !event.target.closest(".tw-new-group")) closeProfileMenu();
      if (contextMenuState && !event.target.closest("#tw-ctx-menu")) closeContextMenu();
      if (historyPaneId && !event.target.closest(".tw-inline-hist") && !event.target.closest("#tw-history-btn")) {
        closeInlineHistory(false);
      }
    });

    root.addEventListener("keydown", (event) => {
      if (!visible) return;
      if (contextMenuState && event.key === "Escape") {
        event.preventDefault();
        closeContextMenu();
        return;
      }
      if (paletteOpen) return;
      if (event.target?.closest?.(".tw-tab-rename")) return;
      const inDrawerEditor = !!event.target?.closest?.("#tw-right-drawer .cm-editor, #tw-right-drawer input, #tw-right-drawer textarea");
      const mod = event.ctrlKey || event.metaKey;
      const low = event.key.toLowerCase();

      if (mod && event.shiftKey && !event.altKey && low === "p") {
        event.preventDefault();
        openCommandPalette();
      } else if (inDrawerEditor) {
        return;
      } else if (mod && !event.shiftKey && !event.altKey && low === "g") {
        const pane = activePane();
        if (pane && isPaneUsingXterm(pane)) {
          event.preventDefault();
          toggleRichInput(pane);
        }
      } else if (mod && !event.shiftKey && !event.altKey && low === "b") {
        if (!event.target.closest(".xterm")) {
          event.preventDefault();
          toggleSidebar();
        }
      } else if (event.altKey && event.shiftKey && low === "d") {
        event.preventDefault();
        splitActivePane("horizontal");
      } else if (event.altKey && event.shiftKey && low === "e") {
        event.preventDefault();
        splitActivePane("vertical");
      } else if (mod && !event.shiftKey && !event.altKey && low === "f") {
        event.preventDefault();
        toggleActivePaneSearch(true);
      } else if (mod && event.shiftKey && !event.altKey && low === "f") {
        event.preventDefault();
        openFilterForActiveBlock();
      } else if (mod && event.shiftKey && !event.altKey && low === "w") {
        event.preventDefault();
        toggleWorkflowsDrawer();
      } else if (mod && !event.shiftKey && !event.altKey && low === "k") {
        const pane = activePane();
        if (pane && !event.target.closest(".xterm")) {
          event.preventDefault();
          clearPaneOutput(pane);
        }
      } else if (mod && !event.shiftKey && !event.altKey && low === "r") {
        if (!event.target.closest(".xterm")) {
          event.preventDefault();
          openInlineHistory();
        }
      } else if (event.altKey && event.shiftKey && (event.key === "ArrowUp" || event.key === "ArrowDown")) {
        const pane = activePane();
        if (pane && pane.viewMode === "blocks") {
          event.preventDefault();
          jumpBookmark(pane, event.key === "ArrowUp" ? -1 : 1);
        }
      }
    });
  }

  function toggleSidebar(force) {
    sidebarOpen = typeof force === "boolean" ? force : !sidebarOpen;
    writeStore(STORE.sidebarOpen, sidebarOpen ? "1" : "0");
    const root = panel();
    const shell = root?.querySelector(".tw-shell");
    const aside = root?.querySelector("#tw-sidebar");
    const btn = root?.querySelector("#tw-sidebar-btn");
    if (shell) shell.classList.toggle("is-sidebar-collapsed", !sidebarOpen);
    if (aside) aside.classList.toggle("hidden", !sidebarOpen);
    if (btn) {
      btn.classList.toggle("active", sidebarOpen);
      btn.setAttribute("aria-pressed", String(sidebarOpen));
    }
    scheduleFitAll({ immediate: true });
  }

  function syncTopToolbarState() {
    const root = panel();
    if (!root) return;
    const pane = activePane();
    const viewMode = pane ? pane.viewMode : preferredViewMode();
    const viewBtn = root.querySelector("#tw-view-toggle-btn");
    if (viewBtn) {
      viewBtn.classList.toggle("active", viewMode === "classic");
      viewBtn.title = viewMode === "classic" ? "当前：纯终端画布（点击切回 Warp 块视图）" : "当前：Warp 块视图（点击切换纯终端画布）";
    }
    const themeBtn = root.querySelector("#tw-theme-btn");
    if (themeBtn) {
      themeBtn.title = `终端主题：${TERM_THEMES[termTheme]?.label || termTheme}（点击切换）`;
    }
    const wfBtn = root.querySelector("#tw-workflows-btn");
    if (wfBtn) {
      wfBtn.classList.toggle("active", rightDrawerTab === "workflows");
    }
    syncTopGitPill(pane);
  }

  function syncTopGitPill(pane = activePane()) {
    const pill = panel()?.querySelector("#tw-git-diff-pill");
    if (!pill) return;
    const stats = pane?.gitStats;
    if (!stats || !stats.ok || (!stats.fileCount && !stats.add && !stats.del)) {
      pill.classList.add("hidden");
      pill.innerHTML = "";
      return;
    }
    pill.classList.remove("hidden");
    pill.classList.toggle("active", rightDrawerTab === "changes");
    pill.innerHTML =
      `${ICONS.diff}` +
      `<span class="tw-git-add">+${stats.add}</span>` +
      `<span class="tw-git-del">-${stats.del}</span>`;
  }

  async function refreshGitStats(pane, { force = false } = {}) {
    if (!pane || pane.kind !== "local" || !api || typeof api.gitWorkspaceChanges !== "function") return;
    const cwd = pane.stream?.cwd || currentProjectCwd();
    if (!cwd) return;
    const now = Date.now();
    const cached = gitStatsCache.get(cwd);
    if (!force && cached && now - cached.ts < GIT_REFRESH_TTL_MS) {
      pane.gitStats = cached;
      updatePaneFooter(pane);
      updateLiveBlockHeader(pane);
      if (activePane() === pane) syncTopGitPill(pane);
      return;
    }
    try {
      const res = await api.gitWorkspaceChanges(cwd);
      if (!res || !res.ok) {
        const empty = { ts: Date.now(), ok: false, branch: "", root: "", fileCount: 0, add: 0, del: 0, files: [] };
        gitStatsCache.set(cwd, empty);
        pane.gitStats = empty;
      } else {
        const files = Array.isArray(res.files) ? res.files : [];
        let add = 0;
        let del = 0;
        for (const f of files) {
          add += Number(f.add) || 0;
          del += Number(f.del) || 0;
        }
        const entry = {
          ts: Date.now(),
          ok: true,
          branch: res.branch || "",
          root: res.root || cwd,
          fileCount: files.length,
          add,
          del,
          files,
        };
        gitStatsCache.set(cwd, entry);
        pane.gitStats = entry;
        if (entry.branch && pane.stream && !pane.stream.gitBranch) {
          pane.stream.gitBranch = entry.branch;
        }
      }
      updatePaneFooter(pane);
      updateLiveBlockHeader(pane);
      renderTabs();
      if (activePane() === pane) {
        syncTopGitPill(pane);
        if (rightDrawerTab === "changes" || (rightDrawerTab === "outputs" && !isShowingFilePreview())) renderRightDrawer();
      }
    } catch {
      // 忽略非 git 目录或瞬时错误
    }
  }

  function toggleInputPosition(force) {
    inputPosition = force === "waterfall" || force === "bottom"
      ? force
      : (inputPosition === "waterfall" ? "bottom" : "waterfall");
    writeStore(STORE.inputPosition, inputPosition);
    for (const pane of panes.values()) {
      pane.el.classList.toggle("is-waterfall", inputPosition === "waterfall");
    }
    syncTopToolbarState();
    toast(inputPosition === "waterfall" ? "已切换为瀑布流输入（跟随输出向下生长）" : "已切换为底栏固定输入（经典 Warp 布局）", "info", 1800);
  }

  // ---------------------------------------------------------------------------
  // Shell Profiles、SSH 主机与工作流加载
  // ---------------------------------------------------------------------------

  async function refreshProfiles() {
    if (!api || typeof api.terminalProfiles !== "function") return;
    try {
      const res = await api.terminalProfiles();
      if (res && res.ok && Array.isArray(res.profiles)) {
        profiles = res.profiles;
        defaultProfileId = res.defaultProfileId || (profiles[0]?.id || "");
        if (profileMenuOpen) renderProfileMenu();
      }
    } catch {
      // 忽略瞬时失败
    }
  }

  async function refreshSshConnections() {
    if (!api || typeof api.sshList !== "function") return;
    try {
      const res = await api.sshList();
      if (res && res.ok && Array.isArray(res.connections)) {
        sshConnections = res.connections;
        if (profileMenuOpen) renderProfileMenu();
      }
    } catch {
      // 忽略
    }
  }

  async function refreshWorkflows() {
    if (!api || typeof api.terminalWorkflowsList !== "function") return;
    try {
      const pane = activePane();
      const cwd = (pane && pane.stream && pane.stream.cwd) || currentProjectCwd();
      const res = await api.terminalWorkflowsList(cwd);
      if (res && res.ok && Array.isArray(res.workflows)) {
        workflows = res.workflows;
        if (workflowsOpen) renderWorkflowsDrawer();
      }
    } catch {
      // 忽略
    }
  }

  function toggleProfileMenu(force) {
    profileMenuOpen = typeof force === "boolean" ? force : !profileMenuOpen;
    const menu = panel()?.querySelector("#tw-profile-menu");
    const btn = panel()?.querySelector("#tw-profile-btn");
    if (!menu || !btn) return;
    menu.classList.toggle("hidden", !profileMenuOpen);
    btn.setAttribute("aria-expanded", String(profileMenuOpen));
    if (profileMenuOpen) {
      renderProfileMenu();
      refreshProfiles();
      refreshSshConnections();
    }
  }

  function closeProfileMenu() {
    toggleProfileMenu(false);
  }

  function renderProfileMenu() {
    const menu = panel()?.querySelector("#tw-profile-menu");
    if (!menu) return;
    const activeDefault = readStore(STORE.defaultProfile, "") || defaultProfileId;
    const localRows = profiles.length
      ? profiles.map((p) => {
        const isDef = p.id === activeDefault;
        return `<button type="button" class="tw-menu-item${isDef ? " active" : ""}" role="menuitem" data-tw-profile="${esc(p.id)}">` +
          `<span class="tw-menu-icon">${ICONS.terminal}</span>` +
          `<span class="tw-menu-copy"><strong>${esc(p.label)}</strong><span>${p.supportsIntegration ? "完整 Warp 命令块 · OSC 133" : "基础终端"}</span></span>` +
          (isDef ? `<span class="tw-menu-badge">默认</span>` : "") +
          `</button>`;
      }).join("")
      : `<div class="tw-menu-empty">未检测到本地 Shell</div>`;

    const sshRows = sshConnections.length
      ? `<div class="tw-menu-divider"></div>` +
        `<div class="tw-menu-caption">SSH 远程主机（Shift 点击可分屏打开）</div>` +
        sshConnections.map((conn) => {
          const endpoint = `${conn.username}@${conn.host}${Number(conn.port) === 22 ? "" : `:${conn.port}`}`;
          return `<button type="button" class="tw-menu-item" role="menuitem" data-tw-ssh="${esc(conn.id)}">` +
            `<span class="tw-menu-icon">${ICONS.ssh}</span>` +
            `<span class="tw-menu-copy"><strong>${esc(conn.name || conn.host)}</strong><span>${esc(endpoint)}</span></span>` +
            `<span class="tw-menu-badge tw-badge-ssh">SSH</span>` +
            `</button>`;
        }).join("")
      : "";

    menu.innerHTML =
      `<div class="tw-menu-caption">本地 Shell（Shift 点击可分屏打开）</div>` +
      localRows +
      sshRows;
  }

  // ---------------------------------------------------------------------------
  // 标签页与分屏窗格管理
  // ---------------------------------------------------------------------------

  async function createTab(options = {}) {
    mountShell();
    const tabId = `tw_tab_${++tabSeq}`;
    const pane = await createPane(tabId, options);
    if (!pane) return null;
    const tab = {
      id: tabId,
      title: pane.title,
      customTitle: "",
      tree: TerminalBlocks.layout.createLeaf(pane.id, pane.sessionId),
      activePaneId: pane.id,
    };
    tabs.push(tab);
    activateTab(tabId);
    if (options.prefillCommand && pane.editor) {
      pane.editor.setValue(options.prefillCommand, { focus: true });
    }
    return tab;
  }

  function activateTab(tabId) {
    const tab = tabs.find((t) => t.id === tabId);
    if (!tab) return;
    const alreadyActive = activeTabId === tab.id;
    const canvas = panel()?.querySelector("#tw-canvas");
    activeTabId = tab.id;
    closeInlineHistory(false);
    closeContextMenu();
    if (alreadyActive && canvas && canvas.childElementCount > 0) {
      const pane = activePane();
      if (pane && !renamingTabId) focusPane(pane);
      return;
    }
    renderTabs();
    renderCanvas();
    syncTopToolbarState();
    scheduleFitAll({ immediate: true });
    const pane = activePane();
    if (pane) {
      refreshGitStats(pane);
      updatePaneFooter(pane);
      if (!renamingTabId) focusPane(pane);
    }
    if (rightDrawerTab === "workflows") refreshWorkflows();
    else if (rightDrawerTab === "files") ensureExplorerLoaded();
    else if (rightDrawerTab === "changes") renderRightDrawer();
  }

  function closeTab(tabId) {
    const idx = tabs.findIndex((t) => t.id === tabId);
    if (idx < 0) return;
    if (renamingTabId === tabId) {
      renamingTabId = null;
      activeRenameFinish = null;
    }
    const [tab] = tabs.splice(idx, 1);
    const paneRefs = TerminalBlocks.layout.collectPanes(tab.tree);
    for (const ref of paneRefs) {
      disposePane(ref.paneId);
    }
    if (activeTabId === tabId) {
      const next = tabs[Math.min(idx, tabs.length - 1)] || null;
      activeTabId = next ? next.id : null;
    }
    if (!tabs.length && visible) {
      createTab({ profileId: readStore(STORE.defaultProfile, "") || defaultProfileId });
      return;
    }
    renderTabs();
    renderCanvas();
    syncTopToolbarState();
    scheduleFitAll({ immediate: true });
  }

  function startTabRename(tabId) {
    const tab = tabs.find((t) => t.id === tabId);
    const tabNode = panel()?.querySelector(`[data-tw-tab-id="${CSS.escape(tabId)}"]`);
    const titleEl = tabNode?.querySelector(".tw-tab-title");
    if (!tab || !tabNode || !titleEl) return;

    const existingOwnInput = tabNode.querySelector(".tw-tab-rename");
    if (renamingTabId === tabId && existingOwnInput) {
      existingOwnInput.focus();
      existingOwnInput.select();
      return;
    }

    if (activeRenameFinish) {
      activeRenameFinish(true, false);
    }

    const info = computeTabPresentation(tab);
    const initialTitle = tab.customTitle || info.title;
    const prevCustomTitle = tab.customTitle;

    renamingTabId = tabId;
    tabNode.classList.add("is-renaming");

    const input = document.createElement("input");
    input.type = "text";
    input.className = "tw-tab-rename";
    input.maxLength = 64;
    input.autocomplete = "off";
    input.spellcheck = false;
    input.setAttribute("aria-label", "修改会话标题");
    input.placeholder = info.defaultTitle || "输入会话标题";
    input.value = initialTitle;
    titleEl.before(input);

    window.getSelection?.()?.removeAllRanges?.();
    input.focus();
    input.select();

    let finished = false;
    const finish = (save, restoreFocus = false) => {
      if (finished) return;
      finished = true;
      if (renamingTabId === tabId) renamingTabId = null;
      if (activeRenameFinish === finish) activeRenameFinish = null;
      if (save) {
        const next = input.value.trim().slice(0, 64);
        if (!next) {
          tab.customTitle = "";
        } else if (next !== initialTitle || prevCustomTitle) {
          tab.customTitle = next;
        }
      } else {
        tab.customTitle = prevCustomTitle;
      }
      input.remove();
      tabNode.classList.remove("is-renaming");
      renderTabs();
      if (restoreFocus && activeTabId === tabId) {
        const pane = activePane();
        if (pane) focusPane(pane);
      }
    };
    activeRenameFinish = finish;

    input.addEventListener("mousedown", (event) => event.stopPropagation());
    input.addEventListener("click", (event) => event.stopPropagation());
    input.addEventListener("dblclick", (event) => event.stopPropagation());
    input.addEventListener("blur", () => finish(true, false));
    input.addEventListener("keydown", (event) => {
      event.stopPropagation();
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === "Enter") {
        event.preventDefault();
        finish(true, true);
      } else if (event.key === "Escape") {
        event.preventDefault();
        finish(false, true);
      }
    });
  }

  async function splitActivePane(direction = "horizontal", options = {}) {
    const tab = activeTab();
    const current = activePane();
    if (!tab || !current) return createTab(options);
    const inheritedCwd = options.cwd || (current.kind === "local" ? current.stream.cwd : currentProjectCwd());
    const inheritedProfile = options.sshConnectionId
      ? ""
      : (options.profileId || current.profileId || readStore(STORE.defaultProfile, "") || defaultProfileId);
    const nextPane = await createPane(tab.id, {
      ...options,
      cwd: inheritedCwd,
      profileId: inheritedProfile,
    });
    if (!nextPane) return null;
    tab.tree = TerminalBlocks.layout.splitLeaf(tab.tree, current.id, direction, nextPane.id, nextPane.sessionId);
    tab.activePaneId = nextPane.id;
    renderTabs();
    renderCanvas();
    syncTopToolbarState();
    scheduleFitAll({ immediate: true });
    focusPane(nextPane);
    return nextPane;
  }

  function closePane(paneId) {
    const pane = panes.get(paneId);
    if (!pane) return;
    const tab = tabs.find((t) => t.id === pane.tabId);
    disposePane(paneId);
    if (!tab) return;
    tab.tree = TerminalBlocks.layout.removeLeaf(tab.tree, paneId);
    if (!tab.tree) {
      closeTab(tab.id);
      return;
    }
    const remaining = TerminalBlocks.layout.collectPanes(tab.tree);
    if (tab.activePaneId === paneId && remaining.length) {
      tab.activePaneId = remaining[0].paneId;
    }
    renderTabs();
    renderCanvas();
    syncTopToolbarState();
    scheduleFitAll({ immediate: true });
  }

  function isPaneLive(pane) {
    if (!pane || pane.exited) return false;
    const activeBlock = pane.stream?.activeBlock;
    if (!activeBlock || activeBlock.status !== "running") return false;
    const cmd = activeBlock.command?.trim() || "";
    if (cmd && TerminalBlocks.isAgentCommand(cmd)) {
      return !!(pane.agentActivity && pane.agentActivity.isBusy());
    }
    return true;
  }

  function clearAgentActivity(pane) {
    if (!pane) return;
    clearTimeout(pane.agentIdleTimer);
    pane.agentIdleTimer = 0;
    clearTimeout(pane.agentViewportTimer);
    pane.agentViewportTimer = 0;
    pane.agentLastDataAt = 0;
    pane.agentActivity = null;
  }

  function captureAgentViewportLines(pane, maxLines = 18) {
    const term = pane?.terminal;
    const buf = term?.buffer?.active;
    if (buf) {
      const rows = Math.max(1, term.rows || 32);
      const start = Math.max(0, buf.baseY);
      const end = Math.min(buf.length, start + rows);
      const out = [];
      for (let i = start; i < end; i += 1) {
        const line = buf.getLine(i);
        if (!line) continue;
        const text = line.translateToString(true);
        if (text.trim()) out.push(text);
      }
      if (out.length) return out.slice(-maxLines);
    }
    const plain = pane?.stream?.activeBlock?.plainOutput || "";
    if (!plain) return [];
    return plain.split(/\r?\n/).filter((line) => line.trim()).slice(-maxLines);
  }

  function scheduleAgentIdleCheck(pane) {
    if (!pane || !pane.agentActivity) return;
    clearTimeout(pane.agentIdleTimer);
    pane.agentIdleTimer = 0;
    const delay = pane.agentActivity.getNextTimeoutMs();
    if (delay == null) return;
    pane.agentIdleTimer = setTimeout(() => {
      pane.agentIdleTimer = 0;
      if (!pane.agentActivity || pane.exited) return;
      pane.agentActivity.onViewportSnapshot(captureAgentViewportLines(pane));
      pane.agentActivity.tick();
      scheduleAgentIdleCheck(pane);
    }, delay);
  }

  function scheduleAgentViewportInspect(pane) {
    if (!pane || !pane.agentActivity) return;
    if (pane.agentViewportTimer) return;
    pane.agentViewportTimer = setTimeout(() => {
      pane.agentViewportTimer = 0;
      if (!pane.agentActivity || pane.exited) return;
      pane.agentActivity.onViewportSnapshot(captureAgentViewportLines(pane));
      scheduleAgentIdleCheck(pane);
      if (pane.agentLastDataAt && Date.now() - pane.agentLastDataAt < 60) {
        scheduleAgentViewportInspect(pane);
      }
    }, AGENT_VIEWPORT_INSPECT_MS);
  }

  function startAgentActivityForBlock(pane, block) {
    clearAgentActivity(pane);
    const cmd = block?.command?.trim() || "";
    if (!cmd || !TerminalBlocks.isAgentCommand(cmd)) return;
    pane.agentActivity = TerminalBlocks.createAgentActivityTracker({
      command: cmd,
      onChange: () => {
        updatePaneMeta(pane);
      },
    });
    scheduleAgentIdleCheck(pane);
  }

  function computeTabPresentation(tab) {
    const paneRefs = TerminalBlocks.layout.collectPanes(tab.tree);
    const paneObjs = paneRefs.map((ref) => panes.get(ref.paneId)).filter(Boolean);
    const primary = panes.get(tab.activePaneId) || paneObjs[0] || null;
    const runningBlock = primary && !primary.exited && primary.stream?.activeBlock?.status === "running"
      ? primary.stream.activeBlock
      : paneObjs.find((p) => !p.exited && p.stream?.activeBlock?.status === "running")?.stream?.activeBlock || null;
    const anyLive = paneObjs.some((p) => isPaneLive(p));
    const anyRunning = anyLive;
    const anySsh = paneObjs.some((p) => p.kind === "ssh");
    const runningCmd = runningBlock?.command?.trim() || "";
    const isAgent = !!(runningCmd && TerminalBlocks.isAgentCommand(runningCmd));
    const branch = primary?.stream?.gitBranch || primary?.gitStats?.branch || "";
    const lastBlock = primary?.stream?.blocks?.length ? primary.stream.blocks[primary.stream.blocks.length - 1] : null;
    const folder = primary?.stream?.cwd
      ? (String(primary.stream.cwd).replace(/[\\/]+$/, "").split(/[\\/]/).pop() || "~")
      : "";
    const defaultTitle = runningCmd
      ? runningCmd.slice(0, 36)
      : (primary?.kind === "ssh"
        ? primary.title
        : (lastBlock && !lastBlock.isBanner && lastBlock.command ? lastBlock.command.slice(0, 32) : (folder || primary?.title || tab.title || "终端")));
    const title = tab.customTitle || defaultTitle;
    return { paneObjs, primary, anyRunning, anyLive, anySsh, isAgent, branch, folder, defaultTitle, title };
  }

  function createTabNode(tabId) {
    const node = document.createElement("div");
    node.className = "tw-tab";
    node.setAttribute("role", "tab");
    node.dataset.twTabId = tabId;
    node.innerHTML =
      `<span class="tw-tab-icon"></span>` +
      `<div class="tw-tab-copy">` +
      `  <div class="tw-tab-row">` +
      `    <span class="tw-tab-title"></span>` +
      `    <span class="tw-tab-running hidden" aria-label="运行中"></span>` +
      `    <span class="tw-tab-split-count hidden"></span>` +
      `  </div>` +
      `  <div class="tw-tab-sub hidden"></div>` +
      `</div>` +
      `<button type="button" class="tw-tab-close" data-tw-tab-close="${esc(tabId)}" aria-label="关闭标签页">${ICONS.close}</button>`;
    return node;
  }

  function syncTabNode(node, tab, info, active) {
    const isRenaming = renamingTabId === tab.id;
    node.classList.toggle("active", active);
    node.classList.toggle("is-running", info.anyRunning);
    node.classList.toggle("is-renaming", isRenaming);
    node.tabIndex = active ? 0 : -1;
    node.setAttribute("aria-selected", String(active));

    const iconEl = node.querySelector(".tw-tab-icon");
    if (iconEl) {
      const nextKind = info.isAgent ? "agent" : (info.anySsh ? "ssh" : "terminal");
      if (iconEl.dataset.iconKind !== nextKind) {
        iconEl.dataset.iconKind = nextKind;
        iconEl.className = nextKind === "agent"
          ? "tw-tab-icon is-agent"
          : nextKind === "ssh"
            ? "tw-tab-icon is-ssh"
            : "tw-tab-icon";
        iconEl.innerHTML = nextKind === "agent"
          ? ICONS.agent
          : nextKind === "ssh"
            ? ICONS.ssh
            : ICONS.terminal;
      }
    }

    const titleEl = node.querySelector(".tw-tab-title");
    if (titleEl && !isRenaming) {
      if (titleEl.textContent !== info.title) titleEl.textContent = info.title;
      const tip = `${info.title}（双击重命名）`;
      if (titleEl.title !== tip) titleEl.title = tip;
    }

    const runningEl = node.querySelector(".tw-tab-running");
    if (runningEl) runningEl.classList.toggle("hidden", !info.anyRunning);

    const splitEl = node.querySelector(".tw-tab-split-count");
    if (splitEl) {
      const hasSplit = info.paneObjs.length > 1;
      splitEl.classList.toggle("hidden", !hasSplit);
      if (hasSplit) {
        const countStr = String(info.paneObjs.length);
        if (splitEl.textContent !== countStr) splitEl.textContent = countStr;
      }
    }

    const subEl = node.querySelector(".tw-tab-sub");
    if (subEl) {
      const branchPart = info.branch ? `b:${info.branch}` : "";
      const dirPart = !info.branch && info.folder && info.folder !== info.title ? `d:${info.folder}` : "";
      const livePart = info.anyRunning ? "live" : "";
      const subKey = `${branchPart}|${dirPart}|${livePart}`;
      if (subEl.dataset.subKey !== subKey) {
        subEl.dataset.subKey = subKey;
        const subParts = [];
        if (info.branch) subParts.push(`<span class="tw-tab-branch">${ICONS.branch}${esc(info.branch)}</span>`);
        else if (info.folder && info.folder !== info.title) subParts.push(`<span class="tw-tab-dir">${esc(info.folder)}</span>`);
        if (info.anyRunning) subParts.push(`<span class="tw-tab-live-tag">LIVE</span>`);
        subEl.innerHTML = subParts.join("");
        subEl.classList.toggle("hidden", !subParts.length);
      }
    }
  }

  function renderTabs() {
    const host = panel()?.querySelector("#tw-tabs");
    if (!host) return;
    if (renamingTabId && !tabs.some((t) => t.id === renamingTabId)) {
      renamingTabId = null;
    }
    const q = tabSearchQuery.trim().toLowerCase();
    const visibleTabs = tabs.filter((tab) => {
      if (!q) return true;
      const info = computeTabPresentation(tab);
      return `${info.title} ${info.branch} ${info.folder}`.toLowerCase().includes(q);
    });

    if (!visibleTabs.length) {
      if (activeRenameFinish) {
        activeRenameFinish(true, false);
        return;
      }
      renamingTabId = null;
      host.innerHTML = `<div class="tw-sidebar-empty">没有匹配的标签页</div>`;
      return;
    }

    host.querySelector(".tw-sidebar-empty")?.remove();
    const existingById = new Map();
    for (const child of host.children) {
      if (child.dataset?.twTabId) existingById.set(child.dataset.twTabId, child);
    }

    const desiredNodes = visibleTabs.map((tab) => {
      const active = tab.id === activeTabId;
      const info = computeTabPresentation(tab);
      let node = existingById.get(tab.id);
      if (node) existingById.delete(tab.id);
      else node = createTabNode(tab.id);
      syncTabNode(node, tab, info, active);
      return node;
    });

    for (const stale of existingById.values()) {
      if (stale.dataset?.twTabId === renamingTabId) {
        if (activeRenameFinish) {
          activeRenameFinish(true, false);
          return;
        }
        renamingTabId = null;
      }
      stale.remove();
    }

    for (let i = 0; i < desiredNodes.length; i += 1) {
      const node = desiredNodes[i];
      if (host.children[i] !== node) {
        host.insertBefore(node, host.children[i] || null);
      }
    }
  }

  // ---------------------------------------------------------------------------
  // 单个窗格创建、xterm 绑定与 Warp 块视图
  // ---------------------------------------------------------------------------

  function estimateInitialGridDimensions() {
    const canvas = panel()?.querySelector("#tw-canvas");
    if (!canvas || canvas.clientWidth < 120 || canvas.clientHeight < 120) {
      return { cols: 120, rows: 32 };
    }
    const cols = Math.max(30, Math.min(400, Math.floor((canvas.clientWidth - 42) / 7.8)));
    const rows = Math.max(8, Math.min(160, Math.floor((canvas.clientHeight - 40) / 18.5)));
    return { cols, rows };
  }

  async function createPane(tabId, options = {}) {
    try {
      await ensureXtermRuntime();
    } catch (error) {
      showErrorToast("终端运行时加载失败", error.message || String(error));
      return null;
    }

    const paneId = `tw_pane_${++paneSeq}`;
    const isSsh = !!options.sshConnectionId;
    const initDims = estimateInitialGridDimensions();
    let sessionId = "";
    let cwd = options.cwd || currentProjectCwd();
    let shellLabel = "Terminal";
    let profileId = options.profileId || "";
    let integration = "";
    let windowsPty = null;
    let sshMeta = null;

    if (isSsh) {
      if (!api || typeof api.sshShellOpen !== "function") {
        showErrorToast("无法打开 SSH 终端", "当前版本不支持 SSH 终端会话");
        return null;
      }
      creatingSshCount += 1;
      let res;
      try {
        res = await api.sshShellOpen(options.sshConnectionId, { cols: initDims.cols, rows: initDims.rows });
      } finally {
        creatingSshCount = Math.max(0, creatingSshCount - 1);
      }
      if (!res || !res.ok) {
        showErrorToast("连接 SSH 主机失败", (res && res.error) || "未知错误");
        return null;
      }
      const shellInfo = res.shell && typeof res.shell === "object" ? res.shell : res;
      sessionId = res.id || shellInfo.id || "";
      if (!sessionId) {
        showErrorToast("连接 SSH 主机失败", "SSH 会话 ID 缺失");
        return null;
      }
      const conn = sshConnections.find((c) => c.id === options.sshConnectionId);
      sshMeta = {
        connectionId: options.sshConnectionId,
        name: conn?.name || shellInfo.connection?.name || res.name || res.host || "SSH",
        endpoint: conn ? `${conn.username}@${conn.host}` : (shellInfo.info?.host || res.host || "remote"),
      };
      shellLabel = `SSH · ${sshMeta.name}`;
      cwd = shellInfo.cwd || res.cwd || "~";
      if (!pendingSshData.has(sessionId)) pendingSshData.set(sessionId, "");
    } else {
      creatingLocalCount += 1;
      let res;
      try {
        res = await api.terminalCreate({
          cwd: cwd || undefined,
          cols: initDims.cols,
          rows: initDims.rows,
          profileId: profileId || undefined,
          shellIntegration: true,
          flowControl: true,
        });
      } finally {
        creatingLocalCount = Math.max(0, creatingLocalCount - 1);
      }
      if (!res || !res.ok || !res.id) {
        showErrorToast("启动终端失败", (res && res.error) || "未知错误");
        return null;
      }
      sessionId = res.id;
      cwd = res.cwd || cwd || "";
      shellLabel = res.shell || "Terminal";
      profileId = res.profileId || profileId;
      integration = res.integration || "";
      windowsPty = res.windowsPty || null;
      if (res.runtimeLabel) options._runtimeLabel = res.runtimeLabel;
      if (!pendingLocalData.has(sessionId)) pendingLocalData.set(sessionId, "");
    }

    const defaultMode = isSsh ? "classic" : preferredViewMode();
    const el = document.createElement("div");
    el.className = `tw-pane${inputPosition === "waterfall" ? " is-waterfall" : ""}`;
    el.dataset.paneId = paneId;
    el.innerHTML =
      `<div class="tw-pane-head" data-pane-head>` +
      `  <div class="tw-pane-meta">` +
      `    <span class="tw-pane-shell${isSsh ? " is-ssh" : ""}">${isSsh ? ICONS.ssh : ICONS.terminal}<span>${esc(shellLabel)}</span></span>` +
      `    <span class="tw-pane-cwd" data-pane-cwd title="${esc(cwd)}">${esc(shortDir(cwd))}</span>` +
      `    <span class="tw-pane-branch hidden" data-pane-branch></span>` +
      `    <span class="tw-pane-status hidden" data-pane-status></span>` +
      `  </div>` +
      `  <div class="tw-pane-actions">` +
      `    <button type="button" class="tw-mini-btn" data-pane-action="split-h" title="向右分屏">${ICONS.splitH}</button>` +
      `    <button type="button" class="tw-mini-btn" data-pane-action="split-v" title="向下分屏">${ICONS.splitV}</button>` +
      `    <button type="button" class="tw-mini-btn" data-pane-action="clear" title="清空输出 (Ctrl+L)">${ICONS.broom}</button>` +
      `    <button type="button" class="tw-mini-btn" data-pane-action="close" title="关闭窗格">${ICONS.close}</button>` +
      `  </div>` +
      `</div>` +
      `<div class="tw-search-bar hidden" data-pane-search-bar>` +
      `  <div class="tw-search-input-wrap">${ICONS.search}<input type="search" class="tw-search-input" data-pane-search-input placeholder="查找命令或输出内容（Enter 下一个 · Shift+Enter 上一个）" /></div>` +
      `  <div class="tw-filter-chips">` +
      `    <button type="button" class="tw-chip active" data-pane-filter="all">全部</button>` +
      `    <button type="button" class="tw-chip" data-pane-filter="error">仅报错</button>` +
      `    <button type="button" class="tw-chip" data-pane-filter="bookmarked">已收藏</button>` +
      `  </div>` +
      `  <span class="tw-search-count" data-pane-search-count></span>` +
      `  <button type="button" class="tw-mini-btn" data-pane-action="find-prev" title="上一处 (Shift+Enter)">↑</button>` +
      `  <button type="button" class="tw-mini-btn" data-pane-action="find-next" title="下一处 (Enter)">↓</button>` +
      `  <button type="button" class="tw-mini-btn" data-pane-action="close-search" aria-label="关闭查找">${ICONS.close}</button>` +
      `</div>` +
      `<div class="tw-pane-body">` +
      `  <div class="tw-blocks-view" data-pane-blocks-view tabindex="-1">` +
      `    <div class="tw-blocks-list" data-pane-blocks-list></div>` +
      `  </div>` +
      `  <div class="tw-live-block-head hidden" data-pane-live-head></div>` +
      `  <div class="tw-xterm-host" data-pane-xterm-host></div>` +
      `  <div class="tw-rich-input hidden" data-pane-rich-input>` +
      `    <div class="tw-rich-input-head">` +
      `      <span>${ICONS.richInput} Rich Input · 向运行中的终端发送多行文本</span>` +
      `      <div class="tw-rich-input-actions">` +
      `        <button type="button" class="tw-dock-pill primary" data-pane-action="rich-send">发送 (Enter)</button>` +
      `        <button type="button" class="tw-dock-pill" data-pane-action="toggle-rich-input">收起 (Ctrl+G)</button>` +
      `      </div>` +
      `    </div>` +
      `    <textarea class="tw-rich-textarea" data-pane-rich-textarea rows="3" placeholder="输入中文或长段多行指令，Enter 直接发送至当前终端，Shift+Enter 换行…"></textarea>` +
      `  </div>` +
      `  <div class="tw-input-dock" data-pane-input-dock data-mode="shell">` +
      `    <div class="tw-inline-hist hidden" data-pane-inline-hist role="dialog" aria-label="历史命令检索"></div>` +
      `    <div class="tw-running-dock hidden" data-pane-running-dock>` +
      `      <span class="tw-running-live-dot"></span>` +
      `      <span class="tw-running-live-label" data-pane-running-label>执行中…</span>` +
      `      <input type="text" class="tw-live-stdin-input" data-pane-live-stdin autocomplete="off" spellcheck="false" placeholder="输入直达进程（y/N · 密码 · Ctrl+C）" />` +
      `      <div class="tw-running-dock-actions">` +
      `        <button type="button" class="tw-dock-pill" data-pane-action="enter-live" title="切入块内实时终端画布">实时画布</button>` +
      `        <button type="button" class="tw-dock-pill" data-pane-action="toggle-typeahead" title="预输入下一条命令">预输入</button>` +
      `        <button type="button" class="tw-dock-pill danger" data-pane-action="interrupt" title="中断进程 (Ctrl+C)">Ctrl+C</button>` +
      `      </div>` +
      `    </div>` +
      `    <div class="tw-queue-strip hidden" data-pane-queue-strip></div>` +
      `    <div class="tw-context-chips hidden" data-pane-context-chips></div>` +
      `    <div class="tw-prompt-bar">` +
      `      <div class="tw-prompt-context" data-pane-prompt-context></div>` +
      `      <span class="tw-auto-badge hidden" data-pane-auto-badge title="自动识别为 AI 意图，按 Tab 切回 Shell">✨ AI · Tab 切回</span>` +
      `    </div>` +
      `    <div class="tw-ai-strip hidden" data-pane-ai-strip></div>` +
      `    <div class="tw-editor-row">` +
      `      <button type="button" class="tw-mode-sigil" data-pane-action="cycle-mode" data-pane-sigil title="点击或 Ctrl+I 切换模式：Shell / AI / Agent">❯</button>` +
      `      <div class="tw-editor-host" data-pane-editor-host></div>` +
      `    </div>` +
      `  </div>` +
      `</div>` +
      `<div class="tw-media-strip hidden" data-pane-media-strip aria-label="终端检测到的图片"></div>` +
      `<footer class="tw-pane-footer" data-pane-footer>` +
      `  <div class="tw-footer-left">` +
      `    <button type="button" class="tw-footer-btn tw-footer-mode" data-pane-action="cycle-mode" data-pane-footer-mode title="切换输入模式（Ctrl+I）">❯</button>` +
      `    <button type="button" class="tw-footer-btn tw-footer-icon" data-pane-action="split-h" title="向右分屏（Alt+Shift+D）">${ICONS.plus}</button>` +
      `    <button type="button" class="tw-footer-btn tw-footer-git hidden" data-pane-action="toggle-changes" data-pane-footer-git title="查看当前仓库改动与 Diff"></button>` +
      `    <button type="button" class="tw-footer-btn" data-pane-action="toggle-outputs" data-pane-footer-outputs title="查看终端生成的图片与文件产物">${ICONS.grid}<span>产物</span></button>` +
      `    <button type="button" class="tw-footer-btn" data-pane-action="toggle-explorer" data-pane-footer-explorer title="切换侧边文件浏览器">${ICONS.fileTree}<span>File explorer</span></button>` +
      `    <button type="button" class="tw-footer-btn hidden" data-pane-action="toggle-rich-input" data-pane-footer-rich title="切换 Warp Rich Input 多行输入栏（Ctrl+G）">${ICONS.richInput}<span>Rich Input</span><kbd>Ctrl G</kbd></button>` +
      `    <button type="button" class="tw-footer-btn danger hidden" data-pane-action="interrupt" data-pane-footer-stop title="中断当前进程（Ctrl+C）">${ICONS.stop}<span>Ctrl+C</span></button>` +
      `  </div>` +
      `  <div class="tw-footer-right">` +
      `    <button type="button" class="tw-footer-btn tw-footer-cwd" data-pane-action="pick-cwd" data-pane-footer-cwd title="${esc(cwd)}">${ICONS.folder}<span>${esc(cwd || "~")}</span></button>` +
      `    <button type="button" class="tw-footer-btn tw-footer-branch hidden" data-pane-action="toggle-changes" data-pane-footer-branch></button>` +
      `  </div>` +
      `</footer>` +
      `<span class="tw-char-probe" aria-hidden="true">MMMMMMMMMM</span>`;

    let pane = null;
    const fitAddon = new FitAddon.FitAddon();
    const terminal = new Terminal({
      cursorBlink: true,
      cursorStyle: "block",
      fontFamily: cssVar("--mono", "Consolas, 'Cascadia Code', monospace"),
      fontSize: 13,
      lineHeight: 1.42,
      scrollback: 6000,
      allowTransparency: true,
      allowProposedApi: true,
      macOptionClickForcesSelection: true,
      ...(windowsPty ? { windowsPty } : {}),
      theme: xtermTheme(),
      linkHandler: { activate: (_event, uri) => openTerminalUri(uri, pane) },
    });
    terminal.loadAddon(fitAddon);
    if (typeof TerminalUnicode !== "undefined" && typeof TerminalUnicode.enableUnicode11 === "function") {
      TerminalUnicode.enableUnicode11(terminal);
    }

    pane = {
      id: paneId,
      tabId,
      kind: isSsh ? "ssh" : "local",
      sessionId,
      profileId,
      integration,
      sshMeta,
      runtimeLabel: options._runtimeLabel || "",
      gitStats: null,
      title: isSsh ? sshMeta.name : `${shellLabel} · ${shortDir(cwd).split("/").pop() || "~"}`,
      viewMode: defaultMode,
      el,
      terminal,
      fitAddon,
      xtermOpened: false,
      editor: null,
      stream: null,
      blockEls: new Map(), // blockId -> HTMLElement（增量 DOM 复用）
      selectedBlockIds: new Set(),
      focusedBlockId: null,
      contextBlockIds: [], // 附加到 AI 输入区的命令块芯片
      queuedCommands: [], // 运行中预排队的命令
      typeaheadActive: false,
      liveTerminalActive: false, // 交互式 CLI（agy/claude/vim/python/ssh 等）运行时在块内无缝激活真实 xterm 画布
      liveStartGate: null,
      liveJustStarted: false,
      liveAwaitTimer: 0,
      agentActivity: null,
      agentIdleTimer: 0,
      agentViewportTimer: 0,
      agentLastDataAt: 0,
      richInputOpen: false,
      longRunningTimer: 0,
      runningClockTimer: 0,
      exited: false,
      exitNote: "",
      searchOpen: false,
      searchQuery: "",
      searchFilter: "all",
      findHits: [],
      findIndex: -1,
      localHistory: [],
      aiBusy: false,
      flushTimer: 0,
      idleTimer: 0,
      pendingAckBytes: 0,
      ackTimer: 0,
      resizeTimer: 0,
      savedScrollLine: null,
      savedAtBottom: true,
      lastCols: initDims.cols,
      lastRows: initDims.rows,
      stickToBottom: true,
      suppressCtrlCRepeat: false,
      detectedOutputs: [], // [{ resolved, name, relPath, kind, ext, url, token, size, mtimeMs, detectedAt, source }]
      detectedImages: [], // [{ resolved, name, url, token, mtimeMs }]（底部快捷缩略条展示子集）
      mediaScanBuf: "",
      mediaScanTimer: 0,
      mediaSeenCandidates: new Map(),
      mediaDismissedPaths: new Set(),
      outputClearedPaths: new Set(),
    };

    terminal.registerLinkProvider({ provideLinks: (line, cb) => cb(findTerminalLinks(terminal, line, pane)) });

    pane.stream = new TerminalBlocks.TerminalBlockStream({
      cwd,
      shell: shellLabel,
      cols: initDims.cols,
      screenRows: initDims.rows,
      hasIntegration: !!integration,
      onUpdate: (ev) => handleStreamUpdate(pane, ev),
      onAltScreen: () => syncPaneVisibility(pane),
      onMeta: () => updatePaneMeta(pane),
    });

    terminal.onData((data) => {
      if (pane.exited) return;
      sendPtyInput(pane, data);
    });
    terminal.attachCustomKeyEventHandler((event) => handleXtermKeyEvent(pane, event));

    pane.editor = TerminalWarpEditor.createEditor({
      host: el.querySelector("[data-pane-editor-host]"),
      mode: "auto",
      onSubmit: (text, mode) => handleEditorSubmit(pane, text, mode),
      onModeChange: (mode, info) => syncPaneInputMode(pane, mode, info),
      onInterrupt: () => sendInterrupt(pane),
      onClear: () => clearPaneOutput(pane),
      onHistorySearch: () => openInlineHistory(pane),
      onNavigateBlock: (dir) => navigateBlocksFromEditor(pane, dir),
      onCommandPalette: () => openCommandPalette(),
      onComplete: (line, opts) => completeForPane(pane, line, opts),
      onValidate: (payload) => validateForPane(pane, payload),
      getHistory: () => pane.localHistory,
    });

    bindPaneEvents(pane);
    panes.set(paneId, pane);
    if (isSsh) panesBySshSession.set(sessionId, pane);
    else panesByLocalSession.set(sessionId, pane);

    const earlyMap = isSsh ? pendingSshData : pendingLocalData;
    const earlyData = earlyMap.get(sessionId);
    earlyMap.delete(sessionId);
    if (earlyData) onPaneData(pane, earlyData);

    updatePaneMeta(pane);
    syncPaneVisibility(pane);
    syncPaneBlocksFull(pane);
    refreshGitStats(pane);
    return pane;
  }

  function bindPaneEvents(pane) {
    const el = pane.el;
    const blocksView = el.querySelector("[data-pane-blocks-view]");
    const liveStdin = el.querySelector("[data-pane-live-stdin]");

    el.addEventListener("mousedown", () => {
      setActivePane(pane.id);
    });

    blocksView.addEventListener("scroll", () => {
      const gap = blocksView.scrollHeight - blocksView.scrollTop - blocksView.clientHeight;
      pane.stickToBottom = gap < 40;
    });

    // 块视图键盘导航（Warp Block Selection Keybindings）
    blocksView.addEventListener("keydown", (event) => {
      if (event.target.closest("input, textarea, .cm-editor")) return;
      // 若命令运行中且用户未选择历史块，按键直接转发至运行中进程
      if (pane.stream.activeBlock?.status === "running" && !pane.selectedBlockIds.size) {
        const modOnly = isMacPlatform()
          ? event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey
          : event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey;
        const low = String(event.key || "").toLowerCase();
        const domSel = window.getSelection?.();
        const hasDomSelection = !!(domSel && !domSel.isCollapsed && blocksView.contains(domSel.anchorNode));
        if (modOnly && (event.code === "KeyC" || low === "c") && hasDomSelection) {
          event.preventDefault();
          copyToClipboard(domSel.toString(), "已复制");
          return;
        }
        if (modOnly && (event.code === "KeyV" || low === "v")) {
          event.preventDefault();
          readClipboardText().then((txt) => {
            if (txt && !pane.exited) sendPtyInput(pane, txt);
          });
          return;
        }
        const seq = keyEventToPtySequence(event, pane.stream.activeBlock.grid?.appCursorMode);
        if (seq !== null) {
          event.preventDefault();
          sendPtyInput(pane, seq);
          return;
        }
      }
      if (!pane.focusedBlockId && !pane.selectedBlockIds.size) return;
      handleBlockListKeydown(pane, event);
    });

    // 运行中直接交互输入栏（支持 IME 中文输入、退格、方向键、Ctrl+C/D、粘贴）
    liveStdin.addEventListener("keydown", (event) => {
      if (event.isComposing) return;
      if (event.key === "Escape") {
        event.preventDefault();
        pane.typeaheadActive = true;
        syncRunningDock(pane);
        pane.editor?.focus();
        return;
      }
      const modOnly = isMacPlatform()
        ? event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey
        : event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey;
      const low = String(event.key || "").toLowerCase();
      if (modOnly && (event.code === "KeyV" || low === "v")) return;
      if (modOnly && (event.code === "KeyC" || low === "c")) {
        const domSel = window.getSelection?.();
        const hasInputSel = liveStdin.selectionStart !== liveStdin.selectionEnd;
        const hasDomSel = !!(domSel && !domSel.isCollapsed && pane.el.contains(domSel.anchorNode));
        if (hasInputSel || hasDomSel) return;
      }
      const seq = keyEventToPtySequence(event, pane.stream.activeBlock?.grid?.appCursorMode);
      if (seq !== null) {
        event.preventDefault();
        sendPtyInput(pane, seq);
        liveStdin.value = "";
      }
    });
    liveStdin.addEventListener("compositionend", () => {
      if (liveStdin.value) {
        sendPtyInput(pane, liveStdin.value);
        liveStdin.value = "";
      }
    });
    liveStdin.addEventListener("paste", (event) => {
      const text = event.clipboardData?.getData("text/plain");
      if (text) {
        event.preventDefault();
        sendPtyInput(pane, text);
      }
    });

    // 点击底部编辑器时自动切入 Typeahead 预输入态
    el.querySelector("[data-pane-editor-host]")?.addEventListener("focusin", () => {
      if (pane.stream.activeBlock?.status === "running" && !pane.typeaheadActive) {
        pane.typeaheadActive = true;
        syncRunningDock(pane);
      }
    });

    // 右键菜单（xterm 实时终端画布 & Warp 命令块）
    el.addEventListener("contextmenu", (event) => {
      const xtermHost = event.target.closest("[data-pane-xterm-host]");
      if (xtermHost) {
        event.preventDefault();
        setActivePane(pane.id);
        openXtermContextMenu(pane, event.clientX, event.clientY);
        return;
      }
      const card = event.target.closest("[data-block-card]");
      if (!card) return;
      const sel = window.getSelection();
      const selectedText = sel && !sel.isCollapsed && card.contains(sel.anchorNode) ? sel.toString() : "";
      event.preventDefault();
      const blockId = card.dataset.blockCard;
      if (!selectedText) selectSingleBlock(pane, blockId, false);
      openContextMenu(pane, blockId, event.clientX, event.clientY, { selectedText });
    });

    el.addEventListener("click", (event) => {
      const urlLink = event.target.closest("[data-tw-url]");
      if (urlLink) {
        event.preventDefault();
        openExternalUrl(urlLink.dataset.twUrl);
        return;
      }

      const fileLink = event.target.closest("[data-tw-file]");
      if (fileLink) {
        event.preventDefault();
        const card = fileLink.closest("[data-block-card]");
        const blk = card ? pane.stream.blocks.find((b) => b.id === card.dataset.blockCard) : null;
        openOutputFileLink(fileLink.dataset.twFile, fileLink.dataset.twLine, blk?.cwd || pane.stream.cwd);
        return;
      }

      const mediaDismiss = event.target.closest("[data-media-dismiss]");
      if (mediaDismiss) {
        event.stopPropagation();
        const target = mediaDismiss.dataset.mediaDismiss;
        if (target === "__all__") {
          for (const item of pane.detectedImages) {
            pane.mediaDismissedPaths.add(normPathKey(item.resolved));
          }
          pane.detectedImages = [];
        } else {
          const targetKey = normPathKey(target);
          const idx = pane.detectedImages.findIndex((item) => normPathKey(item.resolved) === targetKey);
          if (idx >= 0) {
            const [removed] = pane.detectedImages.splice(idx, 1);
            pane.mediaDismissedPaths.add(normPathKey(removed.resolved));
          }
        }
        renderPaneMediaStrip(pane);
        return;
      }

      const mediaOpen = event.target.closest("[data-media-open]");
      if (mediaOpen) {
        if (event.target.closest("[data-image-preview]")) return;
        event.preventDefault();
        openFileInDrawer(mediaOpen.dataset.mediaOpen, null, pane.stream.cwd, { drawerTab: "outputs" });
        return;
      }

      const inputModeBtn = event.target.closest("[data-input-mode]");
      if (inputModeBtn) {
        pane.editor?.setMode(inputModeBtn.dataset.inputMode);
        pane.editor?.focus();
        return;
      }

      const removeChipBtn = event.target.closest("[data-ctx-chip-del]");
      if (removeChipBtn) {
        removeContextBlock(pane, removeChipBtn.dataset.ctxChipDel);
        return;
      }

      const removeQueueBtn = event.target.closest("[data-queue-del]");
      if (removeQueueBtn) {
        const idx = Number(removeQueueBtn.dataset.queueDel);
        if (Number.isInteger(idx) && idx >= 0 && idx < pane.queuedCommands.length) {
          pane.queuedCommands.splice(idx, 1);
          renderQueueStrip(pane);
        }
        return;
      }

      const filterBtn = event.target.closest("[data-pane-filter]");
      if (filterBtn) {
        pane.searchFilter = filterBtn.dataset.paneFilter;
        for (const chip of el.querySelectorAll("[data-pane-filter]")) {
          chip.classList.toggle("active", chip.dataset.paneFilter === pane.searchFilter);
        }
        syncPaneBlocksFull(pane);
        return;
      }

      const quickCmd = event.target.closest("[data-tw-quick-cmd]");
      if (quickCmd) {
        const cmd = quickCmd.dataset.twQuickCmd;
        if (cmd === "#") {
          pane.editor?.setMode("ai");
          pane.editor?.focus();
        } else if (cmd === "__workflows__") {
          toggleWorkflowsDrawer(true);
        } else if (cmd === "__palette__") {
          openCommandPalette();
        } else {
          pane.editor?.setValue(cmd, { focus: true });
        }
        return;
      }

      const blockAction = event.target.closest("[data-block-act]");
      if (blockAction) {
        event.stopPropagation();
        const blockId = blockAction.dataset.blockId;
        const act = blockAction.dataset.blockAct;
        if (act === "menu") {
          const rect = blockAction.getBoundingClientRect();
          openContextMenu(pane, blockId, rect.right, rect.bottom + 4);
        } else {
          handleBlockAction(pane, blockId, act);
        }
        return;
      }

      // 块内过滤条开关按钮（.* / Aa / ! / ±N / close）
      const blkFilterOpt = event.target.closest("[data-bf-opt]");
      if (blkFilterOpt) {
        const blockId = blkFilterOpt.dataset.blockId;
        const block = pane.stream.blocks.find((b) => b.id === blockId);
        if (!block) return;
        const opt = blkFilterOpt.dataset.bfOpt;
        if (opt === "regex") block.filter.regex = !block.filter.regex;
        else if (opt === "case") block.filter.caseSensitive = !block.filter.caseSensitive;
        else if (opt === "invert") block.filter.invert = !block.filter.invert;
        else if (opt === "context") {
          const cycle = [0, 1, 3, 5];
          const next = cycle[(cycle.indexOf(block.filter.contextLines || 0) + 1) % cycle.length];
          block.filter.contextLines = next;
        } else if (opt === "close") {
          block.filterOpen = false;
          block.filter.query = "";
        }
        updateBlockElement(pane, block, { full: true });
        if (block.filterOpen) {
          pane.blockEls.get(block.id)?.querySelector("[data-bf-input]")?.focus();
        }
        return;
      }

      const paneAction = event.target.closest("[data-pane-action]");
      if (paneAction) {
        const act = paneAction.dataset.paneAction;
        if (act === "split-h") { setActivePane(pane.id); splitActivePane("horizontal"); }
        else if (act === "split-v") { setActivePane(pane.id); splitActivePane("vertical"); }
        else if (act === "clear") clearPaneOutput(pane);
        else if (act === "close") closePane(pane.id);
        else if (act === "close-search") togglePaneSearch(pane, false);
        else if (act === "find-next") stepFindHit(pane, 1);
        else if (act === "find-prev") stepFindHit(pane, -1);
        else if (act === "interrupt") sendInterrupt(pane);
        else if (act === "send-eof") sendPtyInput(pane, "\x04");
        else if (act === "enter-live") {
          pane.liveTerminalActive = true;
          syncPaneVisibility(pane);
          focusPane(pane);
        } else if (act === "exit-live") {
          pane.liveTerminalActive = false;
          pane.richInputOpen = false;
          syncPaneVisibility(pane);
          focusPane(pane);
        } else if (act === "toggle-outputs") {
          setActivePane(pane.id);
          if (rightDrawerTab === "outputs" && !isShowingFilePreview()) openRightDrawer("");
          else {
            explorerState.previewOpen = false;
            openRightDrawer("outputs");
          }
        } else if (act === "open-outputs-images") {
          setActivePane(pane.id);
          outputsFilter = "image";
          explorerState.previewOpen = false;
          openRightDrawer("outputs");
        } else if (act === "toggle-explorer") {
          openRightDrawer(rightDrawerTab === "files" ? "" : "files");
        } else if (act === "toggle-changes") {
          openRightDrawer(rightDrawerTab === "changes" ? "" : "changes");
        } else if (act === "toggle-rich-input") {
          toggleRichInput(pane);
        } else if (act === "rich-send") {
          sendRichInput(pane);
        } else if (act === "pick-cwd") {
          pickDirectoryForPane(pane);
        } else if (act === "live-attach") {
          const blk = pane.stream.activeBlock || pane.stream.blocks[pane.stream.blocks.length - 1];
          if (blk) {
            const snap = captureXtermBufferText(pane);
            if (snap) blk.plainOutput = snap;
            attachContextBlock(pane, blk.id);
          }
        } else if (act === "live-copy") {
          const snap = captureXtermBufferText(pane);
          copyToClipboard(snap || pane.stream.activeBlock?.plainOutput || "", "已复制当前终端输出");
        } else if (act === "live-filter") {
          pane.liveTerminalActive = false;
          pane.richInputOpen = false;
          syncPaneVisibility(pane);
          openFilterForActiveBlock();
        } else if (act === "live-menu") {
          const blk = pane.stream.activeBlock || pane.stream.blocks[pane.stream.blocks.length - 1];
          if (blk) {
            const rect = paneAction.getBoundingClientRect();
            openContextMenu(pane, blk.id, rect.right, rect.bottom + 4);
          }
        } else if (act === "cycle-mode") {
          const order = ["auto", "ai", "agent", "shell"];
          const cur = pane.editor?.getModeLock?.() || "auto";
          pane.editor?.setMode(order[(order.indexOf(cur) + 1) % order.length]);
          updatePaneFooter(pane);
          pane.editor?.focus();
        } else if (act === "toggle-typeahead") {
          pane.typeaheadActive = !pane.typeaheadActive;
          syncRunningDock(pane);
          if (pane.typeaheadActive) pane.editor?.focus();
          else liveStdin.focus();
        } else if (act === "cancel-ai") {
          cancelPaneAi(pane);
        }
        return;
      }

      // 点击折叠提示直接展开
      const collapsedNote = event.target.closest(".tw-block-collapsed-note");
      if (collapsedNote) {
        const card = collapsedNote.closest("[data-block-card]");
        if (card) handleBlockAction(pane, card.dataset.blockCard, "fold");
        return;
      }

      // 点击块头部：选中块（吸顶时平滑滚回该块顶部）
      const blockHead = event.target.closest(".tw-block-head");
      if (blockHead) {
        const card = blockHead.closest("[data-block-card]");
        if (!card) return;
        const blockId = card.dataset.blockCard;
        if (event.shiftKey) selectBlockRange(pane, blockId);
        else if (event.ctrlKey || event.metaKey) toggleBlockSelection(pane, blockId);
        else selectSingleBlock(pane, blockId, true);
        // 若块顶部已滚出视口（处于吸顶态），点击命令头滚回顶部
        const cardRect = card.getBoundingClientRect();
        const viewRect = blocksView.getBoundingClientRect();
        if (cardRect.top < viewRect.top - 4) {
          card.scrollIntoView({ behavior: "smooth", block: "start" });
        }
        return;
      }

      // 点击运行中块的输出区直接聚焦实时交互输入
      const card = event.target.closest("[data-block-card]");
      if (card) {
        const sel = window.getSelection();
        if (sel && !sel.isCollapsed) return;
        const block = pane.stream.blocks.find((b) => b.id === card.dataset.blockCard);
        if (block && block.status === "running") {
          clearBlockSelection(pane);
          pane.typeaheadActive = false;
          syncRunningDock(pane);
          liveStdin.focus();
        }
      } else if (event.target.closest("[data-pane-blocks-view]")) {
        clearBlockSelection(pane);
        focusPane(pane);
      }
    });

    // 块内过滤输入框监听
    el.addEventListener("input", (event) => {
      const bfInput = event.target.closest("[data-bf-input]");
      if (!bfInput) return;
      const blockId = bfInput.dataset.blockId;
      const block = pane.stream.blocks.find((b) => b.id === blockId);
      if (!block) return;
      block.filter.query = bfInput.value;
      updateBlockOutputOnly(pane, block);
    });
    el.addEventListener("keydown", (event) => {
      const bfInput = event.target.closest("[data-bf-input]");
      if (!bfInput) return;
      if (event.key === "Escape") {
        event.preventDefault();
        const block = pane.stream.blocks.find((b) => b.id === bfInput.dataset.blockId);
        if (block) {
          block.filterOpen = false;
          block.filter.query = "";
          updateBlockElement(pane, block, { full: true });
          focusPane(pane);
        }
      }
    });

    // 全局窗格查找条监听
    const searchInput = el.querySelector("[data-pane-search-input]");
    searchInput.addEventListener("input", () => {
      pane.searchQuery = searchInput.value;
      syncPaneBlocksFull(pane);
      refreshFindHits(pane, true);
    });
    searchInput.addEventListener("keydown", (event) => {
      if (event.key === "Escape") {
        event.preventDefault();
        togglePaneSearch(pane, false);
      } else if (event.key === "Enter") {
        event.preventDefault();
        stepFindHit(pane, event.shiftKey ? -1 : 1);
      }
    });

    // Warp Rich Input（Ctrl+G）多行输入编辑器监听
    const richTextarea = el.querySelector("[data-pane-rich-textarea]");
    if (richTextarea) {
      richTextarea.addEventListener("keydown", (event) => {
        if (event.isComposing) return;
        const mod = event.ctrlKey || event.metaKey;
        if (event.key === "Escape" || (mod && !event.shiftKey && !event.altKey && event.key.toLowerCase() === "g")) {
          event.preventDefault();
          toggleRichInput(pane, false);
        } else if (event.key === "Enter" && !event.shiftKey && !event.altKey) {
          event.preventDefault();
          sendRichInput(pane);
        }
      });
    }
  }

  function setActivePane(paneId) {
    const pane = panes.get(paneId);
    if (!pane) return;
    const tab = tabs.find((t) => t.id === pane.tabId);
    if (tab && tab.activePaneId !== paneId) {
      tab.activePaneId = paneId;
      for (const node of panel()?.querySelectorAll(".tw-pane") || []) {
        node.classList.toggle("is-active", node.dataset.paneId === paneId);
      }
      renderTabs();
      syncTopToolbarState();
      if ((rightDrawerTab === "outputs" || rightDrawerTab === "changes") && !isShowingFilePreview()) {
        renderRightDrawer();
      }
    }
  }

  function isPaneUsingXterm(pane) {
    return !!(pane && (pane.viewMode === "classic" || pane.liveTerminalActive || pane.stream.inAltScreen || pane.stream.inTuiMode));
  }

  function focusPane(pane) {
    if (!pane) return;
    if (isPaneUsingXterm(pane)) {
      pane.terminal?.focus();
    } else if (pane.stream.activeBlock?.status === "running" && !pane.typeaheadActive) {
      pane.el.querySelector("[data-pane-live-stdin]")?.focus();
    } else {
      pane.editor?.focus();
    }
  }

  function setPaneViewMode(pane, mode) {
    if (mode !== "blocks" && mode !== "classic") return;
    pane.viewMode = mode;
    if (mode === "blocks") pane.liveTerminalActive = false;
    if (pane.kind === "local") writeStore(STORE.viewMode, mode);
    syncPaneVisibility(pane);
    syncTopToolbarState();
    scheduleFitAll({ immediate: true });
    focusPane(pane);
  }

  function syncPaneHeaderVisibility(pane) {
    const tab = tabs.find((t) => t.id === pane.tabId);
    const paneCount = tab ? TerminalBlocks.layout.collectPanes(tab.tree).length : 1;
    const showHead = paneCount > 1 || pane.kind === "ssh";
    pane.el.classList.toggle("has-pane-head", showHead);
  }

  function formatWarpDuration(ms) {
    const n = Math.max(0, Number(ms) || 0);
    if (n < 1000) return `${Math.round(n)}ms`;
    if (n < 60000) return `${(n / 1000).toFixed(2)}s`;
    const mins = Math.floor(n / 60000);
    const secs = ((n % 60000) / 1000).toFixed(2);
    return `${mins}m ${secs}s`;
  }

  function captureXtermBufferText(pane, maxLines = MAX_XTERM_SNAPSHOT_LINES) {
    const buf = pane?.terminal?.buffer?.active;
    if (!buf || !buf.length) return "";
    const limit = Math.max(20, Number(maxLines) || MAX_XTERM_SNAPSHOT_LINES);
    const lines = [];
    let foundNonEmpty = false;
    for (let i = buf.length - 1; i >= 0; i -= 1) {
      const row = buf.getLine(i);
      if (!row) continue;
      const text = row.translateToString(true);
      if (!foundNonEmpty) {
        if (!text.trim()) continue;
        foundNonEmpty = true;
      }
      lines.push(text);
      if (lines.length >= limit) break;
    }
    lines.reverse();
    while (lines.length && !lines[0].trim()) lines.shift();
    return lines.join("\n");
  }

  function updateLiveBlockHeader(pane) {
    const host = pane?.el?.querySelector("[data-pane-live-head]");
    if (!host) return;
    const isTemporaryLive = pane.viewMode === "blocks" && isPaneUsingXterm(pane);
    if (!isTemporaryLive) {
      host.classList.add("hidden");
      return;
    }
    host.classList.remove("hidden");
    const blk = pane.stream.activeBlock || pane.stream.blocks[pane.stream.blocks.length - 1];
    const meta = pane.stream.snapshotMeta();
    const cwd = blk?.cwd || meta.cwd || "";
    const branch = blk?.gitBranch || meta.gitBranch || pane.gitStats?.branch || "";
    const cmd = blk?.command || pane.title || "";
    const elapsed = blk?.startedAt ? formatWarpDuration(Date.now() - blk.startedAt) : "";
    const rtHtml = pane.runtimeLabel ? `<span class="tw-hdr-rt">${esc(pane.runtimeLabel)}</span>` : "";
    const branchHtml = branch ? `<span class="tw-hdr-git">git:(<strong>${esc(branch)}</strong>)</span>` : "";
    const stats = pane.gitStats;
    const statsHtml = stats && stats.ok && (stats.fileCount || stats.add || stats.del)
      ? `<span class="tw-hdr-stats">${stats.fileCount} • <em class="add">+${stats.add}</em> <em class="del">-${stats.del}</em></span>`
      : "";
    const durHtml = elapsed ? `<span class="tw-hdr-dur">(${esc(elapsed)})</span>` : "";
    const cmdHtml = renderHighlightedCommand(cmd);

    host.innerHTML =
      `<div class="tw-live-hdr-main">` +
      `  <div class="tw-live-hdr-meta">${rtHtml}<span class="tw-hdr-cwd" title="${esc(cwd)}">${esc(cwd)}</span>${branchHtml}${statsHtml}${durHtml}</div>` +
      `  <div class="tw-live-hdr-cmd"><code class="tw-block-cmd">${cmdHtml}</code></div>` +
      `</div>` +
      `<div class="tw-live-hdr-actions" role="toolbar" aria-label="实时块操作">` +
      `  <button type="button" class="tw-hdr-icon" data-pane-action="live-attach" title="附加当前终端输出至 AI 上下文">${ICONS.clip}</button>` +
      `  <button type="button" class="tw-hdr-icon" data-pane-action="live-copy" title="复制当前终端输出">${ICONS.download}</button>` +
      `  <button type="button" class="tw-hdr-icon" data-pane-action="live-filter" title="切回块视图过滤输出">${ICONS.filter}</button>` +
      `  <button type="button" class="tw-hdr-icon" data-pane-action="live-menu" title="更多操作">${ICONS.moreV}</button>` +
      `</div>`;
  }

  function updatePaneFooter(pane) {
    const footer = pane?.el?.querySelector("[data-pane-footer]");
    if (!footer) return;
    const meta = pane.stream.snapshotMeta();
    const running = !pane.exited && pane.stream.activeBlock?.status === "running";
    const runningCmd = running ? (pane.stream.activeBlock?.command || "") : "";
    const isLive = isPaneUsingXterm(pane);
    const isAgent = !!(runningCmd && TerminalBlocks.isAgentCommand(runningCmd));

    const modeBtn = footer.querySelector("[data-pane-footer-mode]");
    if (modeBtn) {
      if (isAgent) {
        modeBtn.innerHTML = ICONS.agent;
        modeBtn.classList.add("is-agent");
        modeBtn.title = `运行中：${runningCmd}`;
      } else {
        modeBtn.classList.remove("is-agent");
        const mode = pane.editor?.getMode?.() || "shell";
        modeBtn.textContent = mode === "ai" ? "✨" : mode === "agent" ? "π" : "❯";
        modeBtn.title = "点击或 Ctrl+I 切换模式：Shell / AI / Agent";
      }
    }

    const gitBtn = footer.querySelector("[data-pane-footer-git]");
    if (gitBtn) {
      const s = pane.gitStats;
      if (s && s.ok && (s.fileCount || s.add || s.del)) {
        gitBtn.classList.remove("hidden");
        gitBtn.classList.toggle("active", rightDrawerTab === "changes");
        gitBtn.innerHTML = `${ICONS.file}<span class="tw-fg-count">${s.fileCount}</span><span class="tw-fg-dot">•</span><span class="tw-git-add">+${s.add}</span><span class="tw-git-del">-${s.del}</span>`;
      } else {
        gitBtn.classList.add("hidden");
      }
    }

    const outBtn = footer.querySelector("[data-pane-footer-outputs]");
    if (outBtn) {
      const outCount = collectPaneOutputs(pane).length;
      outBtn.classList.toggle("active", rightDrawerTab === "outputs");
      outBtn.innerHTML = outCount > 0
        ? `${ICONS.grid}<span>产物</span><span class="tw-fg-count">${outCount}</span>`
        : `${ICONS.grid}<span>产物</span>`;
    }

    const expBtn = footer.querySelector("[data-pane-footer-explorer]");
    if (expBtn) expBtn.classList.toggle("active", rightDrawerTab === "files");

    const richBtn = footer.querySelector("[data-pane-footer-rich]");
    if (richBtn) {
      richBtn.classList.toggle("hidden", !isLive);
      richBtn.classList.toggle("active", !!pane.richInputOpen);
    }

    const stopBtn = footer.querySelector("[data-pane-footer-stop]");
    if (stopBtn) stopBtn.classList.toggle("hidden", !running);

    const cwdBtn = footer.querySelector("[data-pane-footer-cwd]");
    if (cwdBtn) {
      const fullCwd = meta.cwd || "";
      cwdBtn.title = `${fullCwd}（点击切换工作目录）`;
      cwdBtn.innerHTML = `${ICONS.folder}<span>${esc(fullCwd || "~")}</span>`;
    }

    const branchBtn = footer.querySelector("[data-pane-footer-branch]");
    const branch = meta.gitBranch || pane.gitStats?.branch || "";
    if (branchBtn) {
      branchBtn.classList.toggle("hidden", !branch);
      if (branch) branchBtn.innerHTML = `${ICONS.branch}<span>${esc(branch)}</span>`;
    }
  }

  function toggleRichInput(pane, force) {
    if (!pane) return;
    const next = typeof force === "boolean" ? force : !pane.richInputOpen;
    pane.richInputOpen = next;
    const box = pane.el.querySelector("[data-pane-rich-input]");
    if (box) box.classList.toggle("hidden", !next);
    updatePaneFooter(pane);
    scheduleFitAll({ immediate: true });
    if (next) {
      const ta = pane.el.querySelector("[data-pane-rich-textarea]");
      ta?.focus();
    } else {
      pane.terminal?.focus();
    }
  }

  function sendRichInput(pane) {
    if (!pane || pane.exited) return;
    const ta = pane.el.querySelector("[data-pane-rich-textarea]");
    if (!ta) return;
    const raw = ta.value;
    if (!raw.trim()) {
      toggleRichInput(pane, false);
      return;
    }
    const clean = raw.replace(/\r\n?/g, "\n");
    const payload = clean.includes("\n") && pane.terminal?.modes?.bracketedPasteMode
      ? `\x1b[200~${clean}\x1b[201~\r`
      : `${clean.replace(/\n/g, "\r")}\r`;
    sendPtyInput(pane, payload);
    ta.value = "";
    toggleRichInput(pane, false);
  }

  async function pickDirectoryForPane(pane) {
    if (!pane || pane.kind !== "local") return;
    if (api && typeof api.pickFolder === "function") {
      try {
        const picked = await api.pickFolder();
        const dir = typeof picked === "string" ? picked : (picked && picked.path) || "";
        if (dir) {
          const quoted = dir.includes(" ") ? `"${dir.replace(/"/g, '\\"')}"` : dir;
          executeShellCommand(pane, `cd ${quoted}`);
          return;
        }
      } catch {
        // 取消或回退复制路径
      }
    }
    const cwd = pane.stream?.cwd || "";
    if (cwd) copyToClipboard(cwd, "已复制当前工作目录路径");
  }

  function syncPaneVisibility(pane) {
    const showXterm = isPaneUsingXterm(pane);
    pane.stream?.setLivePassthrough?.(showXterm);
    const blocksView = pane.el.querySelector("[data-pane-blocks-view]");
    const xtermHost = pane.el.querySelector("[data-pane-xterm-host]");
    const inputDock = pane.el.querySelector("[data-pane-input-dock]");
    const richBox = pane.el.querySelector("[data-pane-rich-input]");

    blocksView.classList.toggle("hidden", showXterm);
    inputDock.classList.toggle("hidden", showXterm);
    xtermHost.classList.toggle("hidden", !showXterm);
    if (!showXterm) {
      pane.richInputOpen = false;
      if (richBox) richBox.classList.add("hidden");
    }
    updateLiveBlockHeader(pane);
    updatePaneFooter(pane);
    syncPaneHeaderVisibility(pane);

    if (showXterm) {
      ensurePaneXtermMounted(pane);
      const resizePromise = fitPaneXtermNow(pane, { immediate: true });
      pane.terminal?.scrollToBottom();
      if (visible && activePane() === pane && !pane.richInputOpen && !renamingTabId) pane.terminal?.focus();
      return resizePromise;
    }
    return null;
  }

  function fitPaneXtermNow(pane) {
    if (!pane || !pane.terminal || !pane.fitAddon) return null;
    const host = pane.el.querySelector("[data-pane-xterm-host]");
    if (!host || host.clientWidth < 40 || host.clientHeight < 40) return null;
    try {
      const proposed = typeof pane.fitAddon.proposeDimensions === "function"
        ? pane.fitAddon.proposeDimensions()
        : null;
      if (proposed && Number.isFinite(proposed.cols) && Number.isFinite(proposed.rows)) {
        const targetCols = Math.max(30, Math.min(400, Math.floor(proposed.cols)));
        const targetRows = Math.max(8, Math.min(160, Math.floor(proposed.rows)));
        if (targetCols !== pane.terminal.cols || targetRows !== pane.terminal.rows) {
          if (targetCols === proposed.cols && targetRows === proposed.rows) pane.fitAddon.fit();
          else pane.terminal.resize(targetCols, targetRows);
        }
        return syncPtyDimensions(pane, pane.terminal.cols, pane.terminal.rows);
      }
      pane.fitAddon.fit();
      return syncPtyDimensions(pane, pane.terminal.cols, pane.terminal.rows);
    } catch {
      // 布局尚未稳定时交由下一帧 scheduleFitAll
      return null;
    }
  }

  function ensurePaneXtermMounted(pane) {
    if (pane.xtermOpened || !pane.terminal) return;
    const host = pane.el.querySelector("[data-pane-xterm-host]");
    if (!host || !host.isConnected) return;
    pane.terminal.open(host);
    pane.xtermOpened = true;
  }

  function sendPtyInput(pane, data, { trackAgentInput = true } = {}) {
    if (!pane || pane.exited) return;
    if (trackAgentInput && pane.agentActivity) {
      pane.agentActivity.onUserInput(data);
      scheduleAgentIdleCheck(pane);
    }
    if (pane.kind === "ssh") api.sshShellWrite(pane.sessionId, data);
    else api.terminalWrite(pane.sessionId, data);
  }

  function sendInterrupt(pane) {
    if (!pane || pane.exited) return;
    sendPtyInput(pane, "\x03");
    pane.stream.markInterrupted();
    toast("已发送 Ctrl+C 中断信号", "info", 1400);
  }

  function clearPaneOutput(pane) {
    if (!pane) return;
    pane.selectedBlockIds.clear();
    pane.focusedBlockId = null;
    pane.stream.clearBlocks();
    pane.terminal?.clear();
    syncPaneBlocksFull(pane);
  }

  function flushPaneAck(pane) {
    if (!pane) return;
    if (pane.ackTimer) {
      clearTimeout(pane.ackTimer);
      pane.ackTimer = 0;
    }
    const bytes = pane.pendingAckBytes || 0;
    pane.pendingAckBytes = 0;
    if (bytes > 0 && pane.kind === "local" && !pane.exited && api && typeof api.terminalAck === "function") {
      api.terminalAck(pane.sessionId, bytes);
    }
  }

  function queuePaneAck(pane, bytes) {
    if (!pane || pane.kind !== "local" || pane.exited || !bytes || !api || typeof api.terminalAck !== "function") return;
    pane.pendingAckBytes = (pane.pendingAckBytes || 0) + bytes;
    if (pane.pendingAckBytes >= FLOW_ACK_THRESHOLD) {
      flushPaneAck(pane);
      return;
    }
    if (!pane.ackTimer) {
      pane.ackTimer = setTimeout(() => flushPaneAck(pane), FLOW_ACK_FLUSH_MS);
    }
  }

  function writePaneXterm(pane, chunk, ackBytes = 0) {
    if (!pane?.terminal || !chunk) {
      if (ackBytes > 0) queuePaneAck(pane, ackBytes);
      return;
    }
    let out = chunk;
    if (pane.liveJustStarted) {
      out = out.replace(/^(?:\r?\n)+/, "");
      if (out) pane.liveJustStarted = false;
    }
    if (!out) {
      if (ackBytes > 0) queuePaneAck(pane, ackBytes);
      return;
    }
    if (ackBytes > 0 && pane.xtermOpened && typeof pane.terminal.write === "function" && pane.terminal.write.length >= 2) {
      pane.terminal.write(out, () => queuePaneAck(pane, ackBytes));
    } else {
      pane.terminal.write(out);
      if (ackBytes > 0) queuePaneAck(pane, ackBytes);
    }
  }

  function flushLiveStartGate(pane) {
    if (!pane) return;
    clearTimeout(pane.liveAwaitTimer);
    pane.liveAwaitTimer = 0;
    const gate = pane.liveStartGate;
    pane.liveStartGate = null;
    if (!gate || !gate.isPending()) return;
    const buffered = gate.flush();
    if (buffered) writePaneXterm(pane, buffered, 0);
  }

  function onPaneData(pane, data) {
    if (!pane || typeof data !== "string" || !data) return;
    const byteLen = data.length;
    if (pane.terminal) {
      if (pane.liveStartGate && pane.liveStartGate.isPending()) {
        const res = pane.liveStartGate.feed(data);
        if (res.done) {
          clearTimeout(pane.liveAwaitTimer);
          pane.liveAwaitTimer = 0;
          pane.liveStartGate = null;
          if (res.output) writePaneXterm(pane, res.output, byteLen);
          else queuePaneAck(pane, byteLen);
        } else {
          queuePaneAck(pane, byteLen);
        }
      } else {
        writePaneXterm(pane, data, byteLen);
      }
    } else {
      queuePaneAck(pane, byteLen);
    }
    pane.stream.feed(data);
    schedulePaneMediaScan(pane, data);

    if (pane.agentActivity) {
      pane.agentLastDataAt = Date.now();
      pane.agentActivity.onOutput(data);
      scheduleAgentViewportInspect(pane);
      scheduleAgentIdleCheck(pane);
    }

    if (!pane.stream.hasIntegration && pane.stream.activeBlock && pane.stream.activeBlock.status === "running") {
      clearTimeout(pane.idleTimer);
      pane.idleTimer = setTimeout(() => {
        pane.stream.markIdleFallback();
      }, FALLBACK_IDLE_MS);
    }
  }

  function markPaneExited(pane, info = {}) {
    if (!pane || pane.exited) return;
    pane.exited = true;
    clearTimeout(pane.idleTimer);
    clearTimeout(pane.ackTimer);
    pane.ackTimer = 0;
    pane.pendingAckBytes = 0;
    clearAgentActivity(pane);
    stopRunningTimers(pane);
    const code = info.exitCode ?? info.code;
    pane.exitNote = info.reason || (code != null ? `进程已退出（${code}）` : "会话已结束");
    if (pane.stream.activeBlock && pane.stream.activeBlock.status === "running") {
      pane.stream._finalizeActiveBlock(code ?? 0);
    }
    if (pane.terminal) {
      pane.terminal.write(`\r\n\x1b[2m[${pane.exitNote}]\x1b[0m\r\n`);
    }
    syncRunningDock(pane);
    updatePaneMeta(pane);
    renderTabs();
  }

  function updatePaneMeta(pane) {
    const meta = pane.stream.snapshotMeta();
    const cwdEl = pane.el.querySelector("[data-pane-cwd]");
    if (cwdEl) {
      cwdEl.title = meta.cwd || "";
      cwdEl.textContent = shortDir(meta.cwd);
    }
    const branchEl = pane.el.querySelector("[data-pane-branch]");
    if (branchEl) {
      branchEl.classList.toggle("hidden", !meta.gitBranch);
      if (meta.gitBranch) branchEl.innerHTML = `${ICONS.branch}<span>${esc(meta.gitBranch)}</span>`;
    }
    const statusEl = pane.el.querySelector("[data-pane-status]");
    if (statusEl) {
      if (pane.exited) {
        statusEl.className = "tw-pane-status is-exited";
        statusEl.textContent = pane.exitNote || "已退出";
      } else if (isPaneLive(pane)) {
        statusEl.className = "tw-pane-status is-running";
        statusEl.textContent = "运行中";
      } else {
        statusEl.className = "tw-pane-status hidden";
        statusEl.textContent = "";
      }
    }

    const promptCtx = pane.el.querySelector("[data-pane-prompt-context]");
    if (promptCtx) {
      const rtSpan = pane.runtimeLabel ? `<span class="tw-ctx-rt">${esc(pane.runtimeLabel)}</span>` : "";
      const exitBadge = meta.lastExitCode === null
        ? ""
        : meta.lastExitCode === 0
          ? ""
          : `<span class="tw-exit-pill err">✗ ${meta.lastExitCode}</span>`;
      const branch = meta.gitBranch || pane.gitStats?.branch || "";
      const branchPill = branch
        ? `<span class="tw-ctx-branch">git:(<strong>${esc(branch)}</strong>)</span>`
        : "";
      promptCtx.innerHTML =
        rtSpan +
        `<span class="tw-ctx-dir" title="${esc(meta.cwd || "")}">${esc(meta.cwd || shortDir(meta.cwd))}</span>` +
        branchPill +
        exitBadge;
    }

    if (pane.kind === "local") {
      const folder = shortDir(meta.cwd).split("/").pop() || "~";
      pane.title = `${meta.shell || "Terminal"} · ${folder}`;
    }
    updatePaneFooter(pane);
    updateLiveBlockHeader(pane);
    renderTabs();
    if (activePane() === pane) syncTopGitPill(pane);
  }

  function syncPaneInputMode(pane, mode, info = {}) {
    const dock = pane.el.querySelector("[data-pane-input-dock]");
    if (!dock) return;
    const lock = info.modeLock || pane.editor?.getModeLock?.() || "auto";
    dock.dataset.mode = mode;
    const sigil = dock.querySelector("[data-pane-sigil]");
    if (sigil) {
      sigil.textContent = mode === "ai" ? "✨" : mode === "agent" ? "π" : "❯";
      sigil.title = `当前模式：${lock === "auto" ? (mode === "ai" ? "Auto → AI" : "Auto · Shell") : lock.toUpperCase()}（点击或 Ctrl+I 切换）`;
    }
    const autoBadge = dock.querySelector("[data-pane-auto-badge]");
    if (autoBadge) {
      autoBadge.classList.toggle("hidden", !(info.autoDetected && mode === "ai"));
    }
  }

  // ---------------------------------------------------------------------------
  // 运行中直接交互条 & Typeahead 队列
  // ---------------------------------------------------------------------------

  function stopRunningTimers(pane) {
    clearTimeout(pane.longRunningTimer);
    pane.longRunningTimer = 0;
    clearInterval(pane.runningClockTimer);
    pane.runningClockTimer = 0;
  }

  function syncRunningDock(pane) {
    const runningDock = pane.el.querySelector("[data-pane-running-dock]");
    const liveStdin = pane.el.querySelector("[data-pane-live-stdin]");
    const labelEl = pane.el.querySelector("[data-pane-running-label]");
    const typeaheadBtn = pane.el.querySelector("[data-pane-action='toggle-typeahead']");
    if (!runningDock) return;

    const running = !pane.exited && pane.stream.activeBlock && pane.stream.activeBlock.status === "running";
    pane.el.classList.toggle("is-running-cmd", !!running);
    if (!running) {
      stopRunningTimers(pane);
      pane.typeaheadActive = false;
      runningDock.classList.add("hidden");
      return;
    }

    const elapsed = Math.max(0, Date.now() - (pane.stream.activeBlock.startedAt || Date.now()));
    if (labelEl) labelEl.textContent = `运行中 ${formatDuration(elapsed)}`;
    if (typeaheadBtn) {
      typeaheadBtn.classList.toggle("active", pane.typeaheadActive);
      typeaheadBtn.textContent = pane.typeaheadActive ? "返回交互输入" : "预输入下条";
    }
    runningDock.classList.toggle("is-typeahead", pane.typeaheadActive);
    if (liveStdin) liveStdin.classList.toggle("hidden", pane.typeaheadActive);
    runningDock.classList.remove("hidden");
  }

  function onBlockStartedRunning(pane) {
    stopRunningTimers(pane);
    pane.typeaheadActive = false;
    pane.longRunningTimer = setTimeout(() => {
      pane.longRunningTimer = 0;
      if (pane.stream.activeBlock?.status !== "running") return;
      syncRunningDock(pane);
      if (visible && activePane() === pane && pane.viewMode === "blocks" && !isPaneUsingXterm(pane) && !renamingTabId) {
        if (!pane.editor?.getValue().trim()) {
          pane.el.querySelector("[data-pane-live-stdin]")?.focus();
        }
      }
      pane.runningClockTimer = setInterval(() => {
        if (pane.stream.activeBlock?.status !== "running") {
          stopRunningTimers(pane);
          return;
        }
        const labelEl = pane.el.querySelector("[data-pane-running-label]");
        if (labelEl) {
          const elapsed = Math.max(0, Date.now() - (pane.stream.activeBlock.startedAt || Date.now()));
          labelEl.textContent = `运行中 ${formatDuration(elapsed)}`;
        }
        if (pane.viewMode === "blocks" && isPaneUsingXterm(pane)) {
          updateLiveBlockHeader(pane);
        }
      }, 1000);
    }, LONG_RUNNING_MS);
  }

  function renderQueueStrip(pane) {
    const strip = pane.el.querySelector("[data-pane-queue-strip]");
    if (!strip) return;
    if (!pane.queuedCommands.length) {
      strip.classList.add("hidden");
      strip.innerHTML = "";
      return;
    }
    strip.classList.remove("hidden");
    strip.innerHTML =
      `<span class="tw-queue-title">待执行队列 (${pane.queuedCommands.length})</span>` +
      pane.queuedCommands.map((cmd, idx) =>
        `<span class="tw-queue-chip"><code>${esc(cmd)}</code><button type="button" data-queue-del="${idx}" aria-label="移除队列命令">×</button></span>`,
      ).join("");
  }

  function flushNextQueuedCommand(pane) {
    if (!pane.queuedCommands.length || pane.exited) return;
    const next = pane.queuedCommands.shift();
    renderQueueStrip(pane);
    if (next) executeShellCommand(pane, next);
  }

  // ---------------------------------------------------------------------------
  // 可附加的命令块 AI 上下文芯片（Warp Context Chips）
  // ---------------------------------------------------------------------------

  function attachContextBlock(pane, blockId) {
    if (!blockId) return;
    if (!pane.contextBlockIds.includes(blockId)) {
      pane.contextBlockIds = [...pane.contextBlockIds, blockId].slice(-4);
    }
    renderContextChips(pane);
    if (pane.editor?.getMode() === "shell") {
      pane.editor.setMode("ai");
    }
    pane.editor?.focus();
    toast("已附加命令块作为 AI 上下文", "info", 1500);
  }

  function removeContextBlock(pane, blockId) {
    pane.contextBlockIds = pane.contextBlockIds.filter((id) => id !== blockId);
    renderContextChips(pane);
    for (const blk of pane.stream.blocks) {
      pane.blockEls.get(blk.id)?.classList.toggle("is-context-attached", pane.contextBlockIds.includes(blk.id));
    }
  }

  function renderContextChips(pane) {
    const host = pane.el.querySelector("[data-pane-context-chips]");
    if (!host) return;
    const validBlocks = pane.contextBlockIds
      .map((id) => pane.stream.blocks.find((b) => b.id === id))
      .filter(Boolean);
    pane.contextBlockIds = validBlocks.map((b) => b.id);
    for (const blk of pane.stream.blocks) {
      pane.blockEls.get(blk.id)?.classList.toggle("is-context-attached", pane.contextBlockIds.includes(blk.id));
    }
    if (!validBlocks.length) {
      host.classList.add("hidden");
      host.innerHTML = "";
      return;
    }
    host.classList.remove("hidden");
    host.innerHTML = validBlocks.map((b) => {
      const code = b.exitCode !== null && b.exitCode !== 0 ? ` <em>exit ${b.exitCode}</em>` : "";
      const cmdLabel = b.command.length > 36 ? `${b.command.slice(0, 35)}…` : b.command;
      return `<span class="tw-ctx-chip">${ICONS.clip}<code>${esc(cmdLabel)}</code>${code}<button type="button" data-ctx-chip-del="${esc(b.id)}" aria-label="移除上下文">×</button></span>`;
    }).join("");
  }

  // ---------------------------------------------------------------------------
  // 输入提交：Shell 命令 / AI 生成命令 / Agent 委派
  // ---------------------------------------------------------------------------

  async function handleEditorSubmit(pane, text, mode) {
    if (!text) return;

    if (mode === "ai") {
      const req = text.replace(/^[#＃]\s+/, "").trim();
      await runAiCommandGeneration(pane, req);
      return;
    }

    if (mode === "agent") {
      await handoffToAgent(pane, text);
      return;
    }

    if (/^[#＃]\s+(.+)/.test(text)) {
      const req = text.replace(/^[#＃]\s+/, "").trim();
      await runAiCommandGeneration(pane, req);
      return;
    }

    if (pane.exited) {
      toast("当前终端进程已退出，请新建标签页或分屏", "warning", 2400);
      return;
    }

    // 若当前已有命令在运行，将预输入命令放入待执行队列，等待结束后自动执行
    if (pane.stream.activeBlock && pane.stream.activeBlock.status === "running") {
      pane.queuedCommands.push(text);
      pane.editor?.setValue("", { focus: true });
      renderQueueStrip(pane);
      toast("已加入待执行队列，当前命令结束后自动运行", "info", 1800);
      return;
    }

    executeShellCommand(pane, text);
  }

  function executeShellCommand(pane, command) {
    const clean = String(command || "").replace(/\r\n?/g, "\n").trim();
    if (!clean) return;
    clearBlockSelection(pane);
    pane.editor?.setValue("", { focus: true });
    pane.el.querySelector("[data-pane-ai-strip]")?.classList.add("hidden");

    // clear / cls / Clear-Host 立即真正清屏，不留下空 `> clear` 块
    if (/^(?:clear|cls|clear-host)\s*$/i.test(clean)) {
      pane.stream.clearBlocks({ suppressNextCommand: true });
      pane.terminal?.clear();
      syncPaneBlocksFull(pane);
      sendPtyInput(pane, `${clean}\r`, { trackAgentInput: false });
      return;
    }

    pane.localHistory = [clean, ...pane.localHistory.filter((item) => item !== clean)].slice(0, 160);
    if (pane.kind === "local" && api && typeof api.terminalRemember === "function") {
      api.terminalRemember(pane.sessionId, clean).catch(() => {});
    }

    pane.stickToBottom = true;
    pane.stream.beginSubmittedCommand(clean);

    // 交互式 CLI / Agent / REPL / TUI（如 agy / claude / vim / python / ssh）在当前 Warp 块内无缝激活实时 xterm 画布
    let resizeReady = null;
    if (pane.viewMode === "blocks" && TerminalBlocks.isInteractiveCommand(clean)) {
      pane.liveTerminalActive = true;
      pane.richInputOpen = false;
      pane.terminal?.reset();
      pane.liveStartGate = pane.stream.hasIntegration ? TerminalBlocks.createLiveStartGate() : null;
      pane.liveJustStarted = true;
      clearTimeout(pane.liveAwaitTimer);
      pane.liveAwaitTimer = 0;
      if (pane.liveStartGate) {
        pane.liveAwaitTimer = setTimeout(() => {
          flushLiveStartGate(pane);
        }, LIVE_START_FLUSH_MS);
      }
      resizeReady = syncPaneVisibility(pane);
      ensureLiveGitPolling();
    }

    const payload = clean.includes("\n") && pane.terminal?.modes?.bracketedPasteMode
      ? `\x1b[200~${clean}\x1b[201~\r`
      : `${clean.replace(/\n/g, "\r")}\r`;
    if (resizeReady && typeof resizeReady.then === "function") {
      // 等待 PTY 尺寸同步完成（上限 120ms 兜底）后再启动 TUI，避免 agy 启动瞬间读到旧尺寸
      Promise.race([resizeReady, new Promise((resolve) => setTimeout(resolve, LIVE_RESIZE_WAIT_MS))]).finally(() => {
        if (!pane.exited) sendPtyInput(pane, payload, { trackAgentInput: false });
      });
    } else {
      sendPtyInput(pane, payload, { trackAgentInput: false });
    }
    updatePaneMeta(pane);
  }

  async function runAiCommandGeneration(pane, requestText) {
    if (!api || typeof api.terminalAiCommand !== "function") {
      toast("当前环境不支持 AI 生成命令", "warning");
      return;
    }
    const strip = pane.el.querySelector("[data-pane-ai-strip]");
    pane.aiBusy = true;
    if (strip) {
      strip.classList.remove("hidden");
      strip.innerHTML =
        `<span class="tw-ai-spin"></span>` +
        `<span>AI 正在结合当前目录（${esc(shortDir(pane.stream.cwd))}）${pane.contextBlockIds.length ? `与 ${pane.contextBlockIds.length} 个命令块` : ""}生成命令…</span>` +
        `<button type="button" class="tw-ai-cancel" data-pane-action="cancel-ai">取消</button>`;
    }

    const contextBlocks = pane.contextBlockIds
      .map((id) => pane.stream.blocks.find((b) => b.id === id))
      .filter(Boolean)
      .map((b) => ({ command: b.command, exitCode: b.exitCode, output: b.plainOutput.slice(-1500) }));

    try {
      const res = await api.terminalAiCommand(pane.sessionId, {
        request: requestText,
        cwd: pane.stream.cwd,
        sessionModel: sessionModelKey(),
        contextBlocks,
      });
      if (!pane.aiBusy) return;
      pane.aiBusy = false;
      if (!res || !res.ok || !res.command) {
        if (res && res.cancelled) {
          strip?.classList.add("hidden");
          return;
        }
        if (strip) {
          strip.innerHTML = `<span class="tw-ai-err">${esc((res && res.error) || "生成命令失败")}</span>`;
        }
        return;
      }
      pane.editor?.setMode("shell");
      pane.editor?.setValue(res.command, { focus: true });
      if (strip) {
        strip.classList.remove("hidden");
        strip.innerHTML = `<span class="tw-ai-ok">${ICONS.sparkle} 已生成命令并填入输入区，按 Enter 执行</span>`;
      }
    } catch (error) {
      pane.aiBusy = false;
      if (strip) strip.innerHTML = `<span class="tw-ai-err">${esc(error.message || String(error))}</span>`;
    }
  }

  function cancelPaneAi(pane) {
    pane.aiBusy = false;
    if (pane.kind === "local" && api && typeof api.terminalAiCancel === "function") {
      api.terminalAiCancel(pane.sessionId).catch(() => {});
    }
    pane.el.querySelector("[data-pane-ai-strip]")?.classList.add("hidden");
  }

  async function handoffToAgent(pane, promptText, block = null) {
    const meta = pane.stream.snapshotMeta();
    const parts = [
      `[来自终端模式]`,
      `工作目录：${meta.cwd || "(未知)"}`,
      `Shell：${meta.shell || "Terminal"}${meta.gitBranch ? ` (分支 ${meta.gitBranch})` : ""}`,
    ];
    const attached = block
      ? [block]
      : pane.contextBlockIds.map((id) => pane.stream.blocks.find((b) => b.id === id)).filter(Boolean);
    for (const blk of attached) {
      parts.push(`命令：\`${blk.command}\`${blk.exitCode != null ? ` (exit ${blk.exitCode})` : ""}`);
      if (blk.plainOutput) {
        parts.push(`终端输出：\n\`\`\`\n${blk.plainOutput.slice(-4000)}\n\`\`\``);
      }
    }
    parts.push("", promptText);
    const fullMessage = parts.join("\n");

    pane.editor?.setValue("");
    pane.editor?.setMode("auto");
    pane.contextBlockIds = [];
    renderContextChips(pane);

    if (window.WorkspaceTabs && typeof WorkspaceTabs.activateCurrentSession === "function") {
      WorkspaceTabs.activateCurrentSession();
    }
    if (ctx && typeof ctx.startAgentTask === "function") {
      ctx.startAgentTask(fullMessage);
      toast("已连同终端上下文发送至主对话 Agent", "info", 2400);
    } else if (ctx?.els?.input) {
      ctx.els.input.value = fullMessage;
      ctx.els.input.dispatchEvent(new Event("input", { bubbles: true }));
      ctx.els.input.focus();
      toast("已将终端上下文填入主对话输入框", "info", 2400);
    }
  }

  async function completeForPane(pane, line, { manual = false } = {}) {
    if (!pane || pane.kind !== "local" || !api || typeof api.terminalComplete !== "function") {
      return { items: [], ghost: "" };
    }
    const meta = pane.stream.snapshotMeta();
    return api.terminalComplete(pane.sessionId, {
      line,
      cwd: meta.cwd,
      path: meta.path,
      histfile: meta.histfile,
      manual,
    });
  }

  async function validateForPane(pane, payload) {
    if (!pane || pane.kind !== "local" || !api || typeof api.terminalValidate !== "function") {
      return { ok: false };
    }
    const meta = pane.stream.snapshotMeta();
    return api.terminalValidate(pane.sessionId, {
      commands: payload.commands,
      paths: payload.paths,
      cwd: meta.cwd,
      path: meta.path,
    });
  }

  // ---------------------------------------------------------------------------
  // 增量命令块 DOM 渲染引擎（不清空、不破坏选中复制）
  // ---------------------------------------------------------------------------

  function handleStreamUpdate(pane, ev) {
    if (!ev) return;
    if (ev.type === "block_started") {
      clearTimeout(pane.flushTimer);
      pane.flushTimer = 0;
      startAgentActivityForBlock(pane, ev.block);
      appendOrUpdateBlockDom(pane, ev.block);
      onBlockStartedRunning(pane);
      updatePaneMeta(pane);
      scrollBlocksToBottomIfStuck(pane);
      return;
    }
    if (ev.type === "block_finished") {
      clearTimeout(pane.flushTimer);
      pane.flushTimer = 0;
      clearAgentActivity(pane);
      stopRunningTimers(pane);
      clearTimeout(pane.liveAwaitTimer);
      pane.liveAwaitTimer = 0;
      pane.liveStartGate = null;
      pane.liveJustStarted = false;
      if (pane.liveTerminalActive) {
        // 交互式 CLI（如 agy / vim）退出时，保留可读快照到块历史中
        const snap = captureXtermBufferText(pane);
        if (snap && (!ev.block.plainOutput || ev.block.plainOutput.length < 12 || pane.stream.inAltScreen)) {
          ev.block.plainOutput = snap;
          ev.block.grid.reset();
          ev.block.grid.write(snap.replace(/\n/g, "\r\n"));
        }
        pane.liveTerminalActive = false;
        pane.richInputOpen = false;
        syncPaneVisibility(pane);
      }
      syncRunningDock(pane);
      updateBlockElement(pane, ev.block, { full: true });
      updatePaneMeta(pane);
      refreshGitStats(pane, { force: true });
      scrollBlocksToBottomIfStuck(pane);
      if (pane.queuedCommands.length) {
        setTimeout(() => flushNextQueuedCommand(pane), 40);
      } else if (visible && activePane() === pane && pane.viewMode === "blocks" && !isPaneUsingXterm(pane)) {
        pane.editor?.focus();
      }
      return;
    }
    if (ev.type === "cleared" || ev.type === "block_removed") {
      clearTimeout(pane.flushTimer);
      pane.flushTimer = 0;
      if (!pane.stream.activeBlock) clearAgentActivity(pane);
      syncPaneBlocksFull(pane);
      return;
    }
    // block_output：32ms 节流，仅更新当前活动块的输出 DOM（实时 xterm 模式隐藏块视图，跳过无意义重绘）
    if (isPaneUsingXterm(pane) || pane.flushTimer) return;
    pane.flushTimer = setTimeout(() => {
      pane.flushTimer = 0;
      if (isPaneUsingXterm(pane)) return;
      const target = ev.block || pane.stream.activeBlock;
      if (target) {
        if (!pane.blockEls.has(target.id)) appendOrUpdateBlockDom(pane, target);
        else updateBlockOutputOnly(pane, target);
        scrollBlocksToBottomIfStuck(pane);
      }
    }, OUTPUT_FLUSH_MS);
  }

  function scrollBlocksToBottomIfStuck(pane) {
    if (!pane.stickToBottom) return;
    const viewEl = pane.el.querySelector("[data-pane-blocks-view]");
    if (viewEl) viewEl.scrollTop = viewEl.scrollHeight;
  }

  function matchesPaneSearch(pane, block) {
    if (pane.searchFilter === "error" && block.status !== "error") return false;
    if (pane.searchFilter === "bookmarked" && !block.bookmarked) return false;
    const q = pane.searchQuery.trim().toLowerCase();
    if (!q) return true;
    return block.command.toLowerCase().includes(q) || block.plainOutput.toLowerCase().includes(q);
  }

  function renderBlockOutputInnerHtml(pane, block) {
    const isRunning = block.status === "running";
    const highlightQuery = block.filterOpen && block.filter.query
      ? block.filter.query
      : (pane.searchOpen ? pane.searchQuery.trim() : "");
    const highlightRegex = block.filterOpen && block.filter.query ? !!block.filter.regex : false;
    const caseSensitive = block.filterOpen && block.filter.query ? !!block.filter.caseSensitive : false;

    const lines = block.grid.toHtmlLines({
      highlightQuery,
      highlightRegex,
      caseSensitive,
      showCursor: isRunning,
      detectLinks: true,
    });

    if (!lines.length) return { html: "", hasContent: false, lineCount: 0, filterStatus: null };

    if (block.filterOpen && block.filter.query) {
      const filtered = TerminalBlocks.filterBlockLines(lines, block.filter);
      if (filtered.error) {
        return {
          html: `<div class="tw-filter-error">${esc(filtered.error)}</div>`,
          hasContent: true,
          lineCount: lines.length,
          filterStatus: { matchCount: 0, totalLines: lines.length, error: filtered.error },
        };
      }
      if (!filtered.items.length) {
        return {
          html: `<div class="tw-filter-empty">没有匹配过滤条件的行（共 ${lines.length} 行）</div>`,
          hasContent: true,
          lineCount: lines.length,
          filterStatus: { matchCount: 0, totalLines: lines.length, error: "" },
        };
      }
      const chunks = filtered.items.map((item) => {
        if (item.type === "gap") {
          return `<div class="tw-filter-gap"><span>··· 已隐藏 ${item.hiddenCount} 行 ···</span></div>`;
        }
        const line = lines[item.index];
        return `<div class="tw-out-line${item.matched ? " is-match" : " is-ctx"}">${line.html || "&nbsp;"}</div>`;
      });
      return {
        html: chunks.join(""),
        hasContent: true,
        lineCount: lines.length,
        filterStatus: { matchCount: filtered.matchCount, totalLines: lines.length, error: "" },
      };
    }

    return {
      html: lines.map((l) => l.html).join("\n"),
      hasContent: true,
      lineCount: lines.length,
      filterStatus: null,
    };
  }

  function renderDiagnosisCard(block) {
    const diag = block.aiDiagnosis;
    if (!diag) return "";
    if (diag.loading) {
      return `<div class="tw-block-diag is-loading"><span class="tw-ai-spin"></span><span>AI 正在分析命令与报错输出…</span></div>`;
    }
    if (diag.error) {
      return `<div class="tw-block-diag is-error"><span>AI 诊断失败：${esc(diag.error)}</span>` +
        `<button type="button" class="tw-diag-btn" data-block-act="diagnose" data-block-id="${esc(block.id)}">重试</button>` +
        `<button type="button" class="tw-diag-close" data-block-act="dismiss-diag" data-block-id="${esc(block.id)}" aria-label="关闭">${ICONS.close}</button></div>`;
    }
    const cmdHtml = diag.suggestedCommand
      ? `<div class="tw-diag-cmd">` +
        `<code>${esc(diag.suggestedCommand)}</code>` +
        `<div class="tw-diag-cmd-actions">` +
        `<button type="button" class="tw-diag-btn" data-block-act="fill-fix" data-block-id="${esc(block.id)}">填入</button>` +
        `<button type="button" class="tw-diag-btn primary" data-block-act="run-fix" data-block-id="${esc(block.id)}">运行</button>` +
        `</div></div>`
      : "";
    return `<div class="tw-block-diag">` +
      `<div class="tw-diag-head">` +
      `  <span class="tw-diag-title">${ICONS.sparkle} <strong>${esc(diag.summary || "AI 终端诊断")}</strong></span>` +
      `  <div class="tw-diag-head-actions">` +
      `    <button type="button" class="tw-diag-btn" data-block-act="handoff-agent" data-block-id="${esc(block.id)}">交由 Agent 处理</button>` +
      `    <button type="button" class="tw-diag-close" data-block-act="dismiss-diag" data-block-id="${esc(block.id)}" aria-label="关闭">${ICONS.close}</button>` +
      `  </div>` +
      `</div>` +
      (diag.cause ? `<div class="tw-diag-text">${esc(diag.cause)}</div>` : "") +
      cmdHtml +
      (diag.explanation ? `<div class="tw-diag-note">${esc(diag.explanation)}</div>` : "") +
      `</div>`;
  }

  function renderBlockFilterBarHtml(block, filterStatus) {
    if (!block.filterOpen) return "";
    const countText = filterStatus
      ? (filterStatus.error ? "无效正则" : `${filterStatus.matchCount} / ${filterStatus.totalLines} 行`)
      : "";
    return `<div class="tw-blk-filter-bar" data-bf-bar="${esc(block.id)}">` +
      `${ICONS.filter}` +
      `<input type="search" class="tw-bf-input" data-bf-input data-block-id="${esc(block.id)}" value="${esc(block.filter.query)}" placeholder="过滤此块输出（支持正则与上下文行）…" />` +
      `<button type="button" class="tw-bf-opt${block.filter.regex ? " active" : ""}" data-bf-opt="regex" data-block-id="${esc(block.id)}" title="正则表达式">.*</button>` +
      `<button type="button" class="tw-bf-opt${block.filter.caseSensitive ? " active" : ""}" data-bf-opt="case" data-block-id="${esc(block.id)}" title="区分大小写">Aa</button>` +
      `<button type="button" class="tw-bf-opt${block.filter.invert ? " active" : ""}" data-bf-opt="invert" data-block-id="${esc(block.id)}" title="反转过滤（显示不匹配行）">!</button>` +
      `<button type="button" class="tw-bf-opt${block.filter.contextLines > 0 ? " active" : ""}" data-bf-opt="context" data-block-id="${esc(block.id)}" title="显示匹配行前后上下文">±${block.filter.contextLines || 0}</button>` +
      `<span class="tw-bf-count" data-bf-count>${esc(countText)}</span>` +
      `<button type="button" class="tw-mini-btn" data-bf-opt="close" data-block-id="${esc(block.id)}" aria-label="关闭块内过滤">${ICONS.close}</button>` +
      `</div>`;
  }

  function buildBlockInnerHtml(pane, block) {
    const isRunning = block.status === "running";
    const isError = block.status === "error";
    const outRes = renderBlockOutputInnerHtml(pane, block);
    const hasOutput = outRes.hasContent || block.plainOutput.length > 0;
    const exitBadge = isRunning
      ? '<span class="tw-block-badge running"><span class="tw-mini-spin"></span></span>'
      : isError && block.exitCode !== null
        ? `<span class="tw-block-badge error">exit ${block.exitCode}</span>`
        : block.status === "interrupted"
          ? '<span class="tw-block-badge interrupted">^C</span>'
          : "";
    const rtHtml = pane.runtimeLabel ? `<span class="tw-hdr-rt">${esc(pane.runtimeLabel)}</span>` : "";
    const durText = !isRunning && block.durationMs >= 40
      ? `<span class="tw-block-dur">(${formatWarpDuration(block.durationMs)})</span>`
      : "";
    const timeText = `<span class="tw-block-time">${formatTimestamp(block.startedAt)}</span>`;
    const branchChip = block.gitBranch
      ? `<span class="tw-hdr-git">git:(<strong>${esc(block.gitBranch)}</strong>)</span>`
      : "";
    const cmdHtml = pane.searchOpen && pane.searchQuery.trim()
      ? highlightFuzzy(block.command, pane.searchQuery)
      : renderHighlightedCommand(block.command);

    const outputSection = !block.collapsed && outRes.hasContent
      ? `<pre class="tw-block-out${block.filterOpen && block.filter.query ? " is-filtered" : ""}" data-block-out>${outRes.html}</pre>`
      : block.collapsed && hasOutput
        ? `<div class="tw-block-collapsed-note">已折叠 ${outRes.lineCount || block.plainOutput.split("\n").length} 行输出 · 点击展开</div>`
        : "";

    const errorAiPill = isError && !block.aiDiagnosis
      ? `<button type="button" class="tw-blk-btn highlight-ai" data-block-act="diagnose" data-block-id="${esc(block.id)}" title="AI 诊断报错并生成修复命令">${ICONS.sparkle}<span>AI 修复</span></button>`
      : "";

    return `<header class="tw-block-head">` +
      `  <div class="tw-block-prompt-line">` +
      `    ${rtHtml}` +
      `    <span class="tw-block-cwd" title="${esc(block.cwd)}">${esc(block.cwd || shortDir(block.cwd))}</span>` +
      `    ${branchChip}` +
      `    ${durText}` +
      `    <span class="tw-block-meta-right">${exitBadge}${timeText}</span>` +
      `  </div>` +
      `  <div class="tw-block-cmd-row">` +
      `    <code class="tw-block-cmd">${cmdHtml}</code>` +
      `  </div>` +
      `  <div class="tw-block-toolbelt" role="toolbar" aria-label="命令块操作">` +
      `    ${errorAiPill}` +
      `    ${!block.isBanner ? `<button type="button" class="tw-blk-btn${pane.contextBlockIds.includes(block.id) ? " active" : ""}" data-block-act="attach-ai" data-block-id="${esc(block.id)}" title="附加到 AI 输入上下文 (A)">${ICONS.clip}</button>` : ""}` +
      `    ${hasOutput ? `<button type="button" class="tw-blk-btn" data-block-act="copy-out" data-block-id="${esc(block.id)}" title="复制输出 (Ctrl+Shift+C)">${ICONS.download}</button>` : ""}` +
      `    ${hasOutput ? `<button type="button" class="tw-blk-btn${block.filterOpen ? " active" : ""}" data-block-act="filter" data-block-id="${esc(block.id)}" title="块内过滤 (F / Ctrl+Shift+F)">${ICONS.filter}</button>` : ""}` +
      `    ${!block.isBanner ? `<button type="button" class="tw-blk-btn is-hover-only" data-block-act="rerun" data-block-id="${esc(block.id)}" title="重新运行 (R)">${ICONS.rerun}</button>` : ""}` +
      `    <button type="button" class="tw-blk-btn is-hover-only${block.bookmarked ? " active" : ""}" data-block-act="bookmark" data-block-id="${esc(block.id)}" title="收藏书签 (B)">${ICONS.star}</button>` +
      `    ${hasOutput ? `<button type="button" class="tw-blk-btn is-hover-only" data-block-act="fold" data-block-id="${esc(block.id)}" title="${block.collapsed ? "展开" : "折叠"} (C)">${ICONS.fold}</button>` : ""}` +
      `    <button type="button" class="tw-blk-btn" data-block-act="menu" data-block-id="${esc(block.id)}" title="更多操作">${ICONS.moreV}</button>` +
      `  </div>` +
      `</header>` +
      renderBlockFilterBarHtml(block, outRes.filterStatus) +
      outputSection +
      renderDiagnosisCard(block);
  }

  function applyBlockClasses(pane, el, block) {
    el.className = [
      "tw-block",
      `is-${block.status}`,
      block.collapsed ? "is-collapsed" : "",
      block.bookmarked ? "is-bookmarked" : "",
      block.isBanner ? "is-banner" : "",
      pane.selectedBlockIds.has(block.id) ? "is-selected" : "",
      pane.contextBlockIds.includes(block.id) ? "is-context-attached" : "",
    ].filter(Boolean).join(" ");
  }

  function createBlockElement(pane, block) {
    const article = document.createElement("article");
    article.dataset.blockCard = block.id;
    applyBlockClasses(pane, article, block);
    article.innerHTML = buildBlockInnerHtml(pane, block);
    return article;
  }

  function appendOrUpdateBlockDom(pane, block) {
    const listEl = pane.el.querySelector("[data-pane-blocks-list]");
    if (!listEl) return;
    // 移除空态引导
    listEl.querySelector(".tw-zero-state, .tw-empty-filter")?.remove();
    if (!matchesPaneSearch(pane, block)) {
      const existing = pane.blockEls.get(block.id);
      if (existing) {
        existing.remove();
        pane.blockEls.delete(block.id);
      }
      updateSearchCount(pane);
      return;
    }
    let el = pane.blockEls.get(block.id);
    if (!el) {
      el = createBlockElement(pane, block);
      pane.blockEls.set(block.id, el);
      listEl.appendChild(el);
    } else {
      applyBlockClasses(pane, el, block);
      el.innerHTML = buildBlockInnerHtml(pane, block);
    }
    updateSearchCount(pane);
  }

  function updateBlockElement(pane, block, { full = true } = {}) {
    const el = pane.blockEls.get(block.id);
    if (!el) {
      appendOrUpdateBlockDom(pane, block);
      return;
    }
    applyBlockClasses(pane, el, block);
    if (full) {
      el.innerHTML = buildBlockInnerHtml(pane, block);
    } else {
      updateBlockOutputOnly(pane, block);
    }
    updateSearchCount(pane);
  }

  /** 热路径：仅刷新单个运行中或过滤中块的输出区，绝不碰其它块的 DOM。 */
  function updateBlockOutputOnly(pane, block) {
    const el = pane.blockEls.get(block.id);
    if (!el) return;
    if (block.collapsed) return;
    const outRes = renderBlockOutputInnerHtml(pane, block);
    let outEl = el.querySelector("[data-block-out]");
    if (!outRes.hasContent) {
      if (outEl) outEl.remove();
      return;
    }
    if (!outEl) {
      outEl = document.createElement("pre");
      outEl.className = "tw-block-out";
      outEl.dataset.blockOut = "";
      const diag = el.querySelector(".tw-block-diag");
      if (diag) el.insertBefore(outEl, diag);
      else el.appendChild(outEl);
    }
    outEl.classList.toggle("is-filtered", !!(block.filterOpen && block.filter.query));
    outEl.innerHTML = outRes.html;
    const bfCount = el.querySelector("[data-bf-count]");
    if (bfCount && outRes.filterStatus) {
      bfCount.textContent = outRes.filterStatus.error
        ? "无效正则"
        : `${outRes.filterStatus.matchCount} / ${outRes.filterStatus.totalLines} 行`;
    }
  }

  function updateSearchCount(pane) {
    const countEl = pane.el.querySelector("[data-pane-search-count]");
    if (!countEl) return;
    const all = pane.stream.blocks;
    const filtered = all.filter((b) => matchesPaneSearch(pane, b));
    if (pane.searchOpen && pane.searchQuery.trim() && pane.findHits.length) {
      countEl.textContent = `${pane.findIndex + 1} / ${pane.findHits.length} 匹配`;
    } else if (pane.searchQuery.trim() || pane.searchFilter !== "all") {
      countEl.textContent = `${filtered.length} / ${all.length} 块`;
    } else {
      countEl.textContent = `${all.length} 块`;
    }
  }

  function renderZeroStateHtml() {
    return "";
  }

  function syncPaneBlocksFull(pane) {
    const listEl = pane.el.querySelector("[data-pane-blocks-list]");
    if (!listEl) return;

    const allBlocks = pane.stream.blocks;
    const filtered = allBlocks.filter((b) => matchesPaneSearch(pane, b));

    // 移除已经不存在的块引用
    const validIds = new Set(allBlocks.map((b) => b.id));
    for (const id of [...pane.blockEls.keys()]) {
      if (!validIds.has(id)) pane.blockEls.delete(id);
    }

    if (!allBlocks.length) {
      pane.blockEls.clear();
      listEl.innerHTML = renderZeroStateHtml(pane);
      updateSearchCount(pane);
      return;
    }

    if (!filtered.length) {
      pane.blockEls.clear();
      listEl.innerHTML = `<div class="tw-empty-filter">没有匹配当前筛选条件的命令块</div>`;
      updateSearchCount(pane);
      return;
    }

    const frag = document.createDocumentFragment();
    const nextMap = new Map();
    for (const block of filtered) {
      const el = createBlockElement(pane, block);
      nextMap.set(block.id, el);
      frag.appendChild(el);
    }
    pane.blockEls = nextMap;
    listEl.innerHTML = "";
    listEl.appendChild(frag);
    updateSearchCount(pane);
    scrollBlocksToBottomIfStuck(pane);
  }

  // ---------------------------------------------------------------------------
  // 块选择、键盘导航与右键菜单（Warp Block Selection）
  // ---------------------------------------------------------------------------

  function syncBlockSelectionClasses(pane) {
    for (const [id, el] of pane.blockEls.entries()) {
      el.classList.toggle("is-selected", pane.selectedBlockIds.has(id));
      el.classList.toggle("is-focused-block", pane.focusedBlockId === id);
    }
  }

  function clearBlockSelection(pane) {
    if (!pane.selectedBlockIds.size && !pane.focusedBlockId) return;
    pane.selectedBlockIds.clear();
    pane.focusedBlockId = null;
    syncBlockSelectionClasses(pane);
  }

  function selectSingleBlock(pane, blockId, focusView = true) {
    pane.selectedBlockIds.clear();
    if (blockId) {
      pane.selectedBlockIds.add(blockId);
      pane.focusedBlockId = blockId;
    } else {
      pane.focusedBlockId = null;
    }
    syncBlockSelectionClasses(pane);
    const el = blockId ? pane.blockEls.get(blockId) : null;
    if (el) el.scrollIntoView({ block: "nearest" });
    if (focusView) pane.el.querySelector("[data-pane-blocks-view]")?.focus({ preventScroll: true });
  }

  function toggleBlockSelection(pane, blockId) {
    if (pane.selectedBlockIds.has(blockId)) pane.selectedBlockIds.delete(blockId);
    else pane.selectedBlockIds.add(blockId);
    pane.focusedBlockId = blockId;
    syncBlockSelectionClasses(pane);
  }

  function selectBlockRange(pane, targetBlockId) {
    const visibleIds = [...pane.blockEls.keys()];
    const fromIdx = pane.focusedBlockId ? visibleIds.indexOf(pane.focusedBlockId) : visibleIds.length - 1;
    const toIdx = visibleIds.indexOf(targetBlockId);
    if (toIdx < 0) return;
    const lo = Math.min(Math.max(0, fromIdx), toIdx);
    const hi = Math.max(Math.max(0, fromIdx), toIdx);
    for (let i = lo; i <= hi; i += 1) pane.selectedBlockIds.add(visibleIds[i]);
    pane.focusedBlockId = targetBlockId;
    syncBlockSelectionClasses(pane);
  }

  function navigateBlocksFromEditor(pane, dir) {
    const ids = [...pane.blockEls.keys()];
    if (!ids.length) return;
    if (dir === "up") {
      selectSingleBlock(pane, ids[ids.length - 1], true);
    }
  }

  function jumpBookmark(pane, delta) {
    const bookmarked = pane.stream.blocks.filter((b) => b.bookmarked && pane.blockEls.has(b.id));
    if (!bookmarked.length) {
      toast("当前窗格还没有收藏书签（选中块按 B 收藏）", "info", 1600);
      return;
    }
    const curIdx = bookmarked.findIndex((b) => b.id === pane.focusedBlockId);
    let nextIdx;
    if (curIdx < 0) nextIdx = delta < 0 ? bookmarked.length - 1 : 0;
    else nextIdx = (curIdx + delta + bookmarked.length) % bookmarked.length;
    selectSingleBlock(pane, bookmarked[nextIdx].id, true);
  }

  function handleBlockListKeydown(pane, event) {
    const ids = [...pane.blockEls.keys()];
    if (!ids.length) return;
    const curIdx = Math.max(0, ids.indexOf(pane.focusedBlockId));
    const mod = event.ctrlKey || event.metaKey;
    const key = event.key;
    const low = key.toLowerCase();

    if (key === "Escape") {
      event.preventDefault();
      clearBlockSelection(pane);
      focusPane(pane);
      return;
    }
    if (key === "ArrowUp" || (!mod && low === "k")) {
      event.preventDefault();
      const nextId = ids[Math.max(0, curIdx - 1)];
      if (event.shiftKey) selectBlockRange(pane, nextId);
      else selectSingleBlock(pane, nextId, true);
      return;
    }
    if (key === "ArrowDown" || (!mod && low === "j")) {
      event.preventDefault();
      if (curIdx >= ids.length - 1 && !event.shiftKey) {
        clearBlockSelection(pane);
        focusPane(pane);
        return;
      }
      const nextId = ids[Math.min(ids.length - 1, curIdx + 1)];
      if (event.shiftKey) selectBlockRange(pane, nextId);
      else selectSingleBlock(pane, nextId, true);
      return;
    }

    const block = pane.stream.blocks.find((b) => b.id === pane.focusedBlockId);
    if (!block) return;

    if (key === "Enter" && !mod) {
      event.preventDefault();
      handleBlockAction(pane, block.id, "edit-cmd");
    } else if (!mod && low === "r") {
      event.preventDefault();
      handleBlockAction(pane, block.id, "rerun");
    } else if (!mod && low === "f") {
      event.preventDefault();
      handleBlockAction(pane, block.id, "filter");
    } else if (!mod && low === "b") {
      event.preventDefault();
      handleBlockAction(pane, block.id, "bookmark");
    } else if (!mod && (low === "c" || key === " ")) {
      event.preventDefault();
      handleBlockAction(pane, block.id, "fold");
    } else if (!mod && low === "a") {
      event.preventDefault();
      for (const id of pane.selectedBlockIds) attachContextBlock(pane, id);
    } else if (mod && event.shiftKey && low === "c") {
      event.preventDefault();
      const texts = [...pane.selectedBlockIds]
        .map((id) => pane.stream.blocks.find((b) => b.id === id)?.plainOutput || "")
        .filter(Boolean);
      if (texts.length) copyToClipboard(texts.join("\n\n"), `已复制 ${texts.length} 个块的输出`);
    } else if (mod && event.altKey && low === "c") {
      event.preventDefault();
      const cmds = [...pane.selectedBlockIds]
        .map((id) => pane.stream.blocks.find((b) => b.id === id)?.command || "")
        .filter(Boolean);
      if (cmds.length) copyToClipboard(cmds.join("\n"), "已复制命令");
    } else if (key === "Delete" || key === "Backspace") {
      event.preventDefault();
      handleBlockAction(pane, block.id, "delete");
    }
  }

  function positionContextMenu(menu, clientX, clientY) {
    menu.classList.remove("hidden");
    const rootRect = panel().getBoundingClientRect();
    const mw = menu.offsetWidth || 210;
    const mh = menu.offsetHeight || 220;
    const left = Math.max(8, Math.min(clientX - rootRect.left, rootRect.width - mw - 8));
    const top = Math.max(8, Math.min(clientY - rootRect.top, rootRect.height - mh - 8));
    menu.style.left = `${Math.round(left)}px`;
    menu.style.top = `${Math.round(top)}px`;
  }

  function extractPathFromSelection(selectedText) {
    const raw = String(selectedText || "").trim();
    if (!raw) return null;
    // 选中内容可能跨行折断：先直接检测，未命中时去掉换行与边框再检测
    const direct = TerminalBlocks.detectOutputLinks(raw).find((s) => s.kind === "file");
    if (direct) return direct;
    const joined = raw
      .split(/\r?\n/)
      .map((line) => line.replace(/^[\s\u2500-\u257f|]+|[\s\u2500-\u257f|]+$/g, ""))
      .join("");
    const stitched = TerminalBlocks.detectOutputLinks(joined).find((s) => s.kind === "file");
    return stitched || null;
  }

  function openXtermContextMenu(pane, clientX, clientY) {
    const menu = panel()?.querySelector("#tw-ctx-menu");
    if (!menu || !pane || !pane.terminal) return;
    const selectedText = pane.terminal.hasSelection() ? pane.terminal.getSelection() : "";
    const selectedFile = extractPathFromSelection(selectedText);
    contextMenuState = { kind: "xterm", paneId: pane.id, selectedText, selectedFile };
    const copyKbd = esc(formatShortcutHint("Ctrl+C"));
    const pasteKbd = esc(formatShortcutHint("Ctrl+V"));
    const previewItem = selectedFile
      ? `<button type="button" class="tw-ctx-item" data-ctx-act="xterm-preview-selection">${ICONS.file}<span>${TerminalBlocks.isImageFilePath(selectedFile.value) ? "预览选中图片" : "预览/编辑选中文件"}</span></button><div class="tw-menu-divider"></div>`
      : "";
    menu.innerHTML =
      previewItem +
      `<button type="button" class="tw-ctx-item" data-ctx-act="xterm-copy"${selectedText ? "" : " disabled"}>${ICONS.copy}<span>复制</span><kbd>${copyKbd}</kbd></button>` +
      `<button type="button" class="tw-ctx-item" data-ctx-act="xterm-paste"${pane.exited ? " disabled" : ""}>${ICONS.clip}<span>粘贴</span><kbd>${pasteKbd}</kbd></button>` +
      `<div class="tw-menu-divider"></div>` +
      `<button type="button" class="tw-ctx-item" data-ctx-act="xterm-select-all">${ICONS.terminal}<span>全选</span></button>` +
      `<button type="button" class="tw-ctx-item" data-ctx-act="xterm-copy-all">${ICONS.download}<span>复制当前终端输出</span></button>` +
      `<div class="tw-menu-divider"></div>` +
      `<button type="button" class="tw-ctx-item" data-ctx-act="xterm-clear">${ICONS.broom}<span>清屏</span></button>`;
    positionContextMenu(menu, clientX, clientY);
  }

  async function handleXtermContextAction(pane, action, capturedSelection = "") {
    if (!pane || !pane.terminal) return;
    if (action === "xterm-preview-selection") {
      const target = extractPathFromSelection(capturedSelection || (pane.terminal.hasSelection() ? pane.terminal.getSelection() : ""));
      if (target) {
        await openOutputFileLink(target.value, target.line, pane.stream.cwd);
      }
      return;
    }
    if (action === "xterm-copy") {
      const text = capturedSelection || (pane.terminal.hasSelection() ? pane.terminal.getSelection() : "");
      if (text) {
        await copyToClipboard(text, "已复制");
        pane.terminal.clearSelection();
      }
      pane.terminal.focus();
    } else if (action === "xterm-paste") {
      pane.terminal.focus();
      await pasteIntoTerminal(pane, { allowCtrlVFallback: false });
    } else if (action === "xterm-select-all") {
      pane.terminal.selectAll();
      pane.terminal.focus();
    } else if (action === "xterm-copy-all") {
      const snap = captureXtermBufferText(pane) || pane.stream.activeBlock?.plainOutput || "";
      if (snap) await copyToClipboard(snap, "已复制当前终端输出");
      pane.terminal.focus();
    } else if (action === "xterm-clear") {
      clearPaneOutput(pane);
      pane.terminal.focus();
    }
  }

  function openContextMenu(pane, blockId, clientX, clientY, options = {}) {
    const menu = panel()?.querySelector("#tw-ctx-menu");
    const block = pane.stream.blocks.find((b) => b.id === blockId);
    if (!menu || !block) return;
    const selectedText = String(options.selectedText || "");
    contextMenuState = { kind: "block", paneId: pane.id, blockId, selectedText };
    const selectionItem = selectedText
      ? `<button type="button" class="tw-ctx-item" data-ctx-act="copy-selection">${ICONS.copy}<span>复制选中文字</span><kbd>${esc(formatShortcutHint("Ctrl+C"))}</kbd></button><div class="tw-menu-divider"></div>`
      : "";

    menu.innerHTML =
      selectionItem +
      `<button type="button" class="tw-ctx-item" data-ctx-act="copy-cmd">${ICONS.copy}<span>复制命令</span></button>` +
      `<button type="button" class="tw-ctx-item" data-ctx-act="copy-out">${ICONS.copy}<span>复制输出</span><kbd>Ctrl+Shift+C</kbd></button>` +
      `<button type="button" class="tw-ctx-item" data-ctx-act="copy-both">${ICONS.copy}<span>复制命令与输出</span></button>` +
      `<div class="tw-menu-divider"></div>` +
      `<button type="button" class="tw-ctx-item" data-ctx-act="rerun">${ICONS.rerun}<span>重新执行</span><kbd>R</kbd></button>` +
      `<button type="button" class="tw-ctx-item" data-ctx-act="edit-cmd">${ICONS.terminal}<span>载入输入区编辑</span><kbd>Enter</kbd></button>` +
      `<button type="button" class="tw-ctx-item" data-ctx-act="filter">${ICONS.filter}<span>${block.filterOpen ? "关闭块内过滤" : "过滤此块输出"}</span><kbd>F</kbd></button>` +
      `<button type="button" class="tw-ctx-item" data-ctx-act="bookmark">${ICONS.star}<span>${block.bookmarked ? "取消书签" : "收藏为书签"}</span><kbd>B</kbd></button>` +
      `<button type="button" class="tw-ctx-item" data-ctx-act="fold">${ICONS.fold}<span>${block.collapsed ? "展开输出" : "折叠输出"}</span><kbd>C</kbd></button>` +
      `<div class="tw-menu-divider"></div>` +
      `<button type="button" class="tw-ctx-item" data-ctx-act="attach-ai">${ICONS.clip}<span>附加为 AI 上下文</span><kbd>A</kbd></button>` +
      `<button type="button" class="tw-ctx-item" data-ctx-act="diagnose">${ICONS.sparkle}<span>AI 诊断与修复</span></button>` +
      `<button type="button" class="tw-ctx-item" data-ctx-act="handoff-agent">${ICONS.sparkle}<span>转交主对话 Agent</span></button>` +
      (block.status !== "running"
        ? `<div class="tw-menu-divider"></div><button type="button" class="tw-ctx-item danger" data-ctx-act="delete">${ICONS.trash}<span>删除此命令块</span></button>`
        : "");

    positionContextMenu(menu, clientX, clientY);
  }

  function closeContextMenu() {
    contextMenuState = null;
    const menu = panel()?.querySelector("#tw-ctx-menu");
    if (menu) menu.classList.add("hidden");
  }

  // ---------------------------------------------------------------------------
  // 块级动作处理
  // ---------------------------------------------------------------------------

  async function handleBlockAction(pane, blockId, action) {
    const block = pane.stream.blocks.find((b) => b.id === blockId);
    if (!block) return;

    if (action === "copy-cmd") {
      await copyToClipboard(block.command, "已复制命令");
    } else if (action === "copy-out") {
      await copyToClipboard(block.plainOutput, "已复制输出内容");
    } else if (action === "copy-both") {
      await copyToClipboard(`$ ${block.command}\n${block.plainOutput}`, "已复制命令与输出");
    } else if (action === "edit-cmd") {
      clearBlockSelection(pane);
      pane.editor?.setMode("shell");
      pane.editor?.setValue(block.command, { focus: true });
    } else if (action === "rerun") {
      executeShellCommand(pane, block.command);
    } else if (action === "bookmark") {
      block.bookmarked = !block.bookmarked;
      updateBlockElement(pane, block, { full: true });
    } else if (action === "fold") {
      block.collapsed = !block.collapsed;
      updateBlockElement(pane, block, { full: true });
    } else if (action === "filter") {
      block.filterOpen = !block.filterOpen;
      if (block.filterOpen) block.collapsed = false;
      else block.filter.query = "";
      updateBlockElement(pane, block, { full: true });
      if (block.filterOpen) {
        const input = pane.blockEls.get(block.id)?.querySelector("[data-bf-input]");
        input?.focus();
        input?.select();
      }
    } else if (action === "attach-ai") {
      attachContextBlock(pane, block.id);
    } else if (action === "delete") {
      pane.selectedBlockIds.delete(block.id);
      if (pane.focusedBlockId === block.id) pane.focusedBlockId = null;
      removeContextBlock(pane, block.id);
      pane.stream.removeBlock(block.id);
    } else if (action === "interrupt") {
      sendInterrupt(pane);
    } else if (action === "switch-classic") {
      setPaneViewMode(pane, "classic");
    } else if (action === "dismiss-diag") {
      block.aiDiagnosis = null;
      updateBlockElement(pane, block, { full: true });
    } else if (action === "fill-fix") {
      const cmd = block.aiDiagnosis?.suggestedCommand;
      if (cmd) {
        pane.editor?.setMode("shell");
        pane.editor?.setValue(cmd, { focus: true });
      }
    } else if (action === "run-fix") {
      const cmd = block.aiDiagnosis?.suggestedCommand;
      if (cmd) executeShellCommand(pane, cmd);
    } else if (action === "handoff-agent") {
      await handoffToAgent(pane, "请帮我排查并修复上述终端报错。", block);
    } else if (action === "diagnose") {
      await diagnoseBlockWithAi(pane, block);
    }
  }

  function openFilterForActiveBlock() {
    const pane = activePane();
    if (!pane || !pane.stream.blocks.length) return;
    if (pane.viewMode === "classic") setPaneViewMode(pane, "blocks");
    const targetId = pane.focusedBlockId || pane.stream.blocks[pane.stream.blocks.length - 1].id;
    const block = pane.stream.blocks.find((b) => b.id === targetId);
    if (!block) return;
    block.filterOpen = true;
    block.collapsed = false;
    updateBlockElement(pane, block, { full: true });
    const input = pane.blockEls.get(block.id)?.querySelector("[data-bf-input]");
    input?.focus();
    input?.select();
  }

  async function diagnoseBlockWithAi(pane, block) {
    if (!api || typeof api.terminalAiDiagnose !== "function") {
      toast("当前环境不支持 AI 终端诊断", "warning");
      return;
    }
    block.aiDiagnosis = { loading: true };
    updateBlockElement(pane, block, { full: true });
    try {
      const res = await api.terminalAiDiagnose(pane.sessionId, {
        command: block.command,
        exitCode: block.exitCode,
        output: block.plainOutput,
        cwd: block.cwd || pane.stream.cwd,
        shell: block.shell || pane.stream.shell,
        sessionModel: sessionModelKey(),
      });
      if (!res || !res.ok || !res.diagnosis) {
        block.aiDiagnosis = { error: (res && res.error) || "诊断失败" };
      } else {
        block.aiDiagnosis = res.diagnosis;
      }
    } catch (error) {
      block.aiDiagnosis = { error: error.message || String(error) };
    }
    updateBlockElement(pane, block, { full: true });
  }

  function handleXtermKeyEvent(pane, event) {
    const terminal = pane?.terminal;
    if (!terminal) return true;
    const low = String(event.key || "").toLowerCase();
    const isKeyC = event.code === "KeyC" || low === "c";
    const isKeyV = event.code === "KeyV" || low === "v";
    const isInsert = event.code === "Insert" || event.key === "Insert";

    if (event.type === "keyup") {
      if (isKeyC || event.key === "Control") pane.suppressCtrlCRepeat = false;
      return true;
    }
    if (event.type !== "keydown") return true;

    const isMac = isMacPlatform();
    const mod = event.ctrlKey || event.metaKey;
    if (mod && !event.shiftKey && !event.altKey && (event.code === "KeyG" || low === "g")) {
      toggleRichInput(pane);
      return false;
    }
    if (mod && event.shiftKey && !event.altKey && (event.code === "KeyP" || low === "p")) {
      openCommandPalette();
      return false;
    }

    const isMacCopyPaste = isMac && event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey;
    const isShiftCopyPaste = (event.ctrlKey || event.metaKey) && event.shiftKey && !event.altKey;
    const isWinCtrlOnly = !isMac && event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey;
    const isCtrlInsert = !isMac && event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey && isInsert;
    const isShiftInsert = !isMac && event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey && isInsert;

    if (((isMacCopyPaste || isShiftCopyPaste) && isKeyC) || isCtrlInsert) {
      event.preventDefault();
      if (terminal.hasSelection()) copyToClipboard(terminal.getSelection(), "已复制");
      return false;
    }
    if (isWinCtrlOnly && isKeyC) {
      if (terminal.hasSelection()) {
        event.preventDefault();
        pane.suppressCtrlCRepeat = true;
        copyToClipboard(terminal.getSelection(), "已复制");
        terminal.clearSelection();
        return false;
      }
      if (event.repeat && pane.suppressCtrlCRepeat) {
        event.preventDefault();
        return false;
      }
      pane.suppressCtrlCRepeat = false;
      return true;
    }

    if (isWinCtrlOnly && isKeyV) {
      event.preventDefault();
      pasteIntoTerminal(pane, { allowCtrlVFallback: true });
      return false;
    }
    if (((isMacCopyPaste || isShiftCopyPaste) && isKeyV) || isShiftInsert) {
      event.preventDefault();
      pasteIntoTerminal(pane, { allowCtrlVFallback: false });
      return false;
    }
    return true;
  }

  async function copyToClipboard(text, message) {
    const value = String(text == null ? "" : text);
    try {
      if (api && typeof api.writeClipboardText === "function") {
        const res = await api.writeClipboardText(value);
        if (!res || !res.ok) throw new Error("剪贴板写入失败");
      } else if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
        await navigator.clipboard.writeText(value);
      } else {
        throw new Error("剪贴板不可用");
      }
      if (message !== "") toast(message || "已复制", "info", 1500);
      return true;
    } catch {
      toast("复制失败", "error", 2000);
      return false;
    }
  }

  async function readClipboardText() {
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
      // 剪贴板读取不可用时返回空串
    }
    return "";
  }

  async function pasteIntoTerminal(pane, { allowCtrlVFallback = false } = {}) {
    if (!pane || pane.exited || !pane.terminal) return false;
    const text = await readClipboardText();
    if (pane.exited) return false;
    if (text) {
      pane.terminal.paste(text);
      return true;
    }
    if (allowCtrlVFallback) {
      // 剪贴板无纯文本（如截图或图片/视频文件）时透传原始 Ctrl+V (\x16)，保留 agy / claude 原生图片粘贴能力。
      sendPtyInput(pane, "\x16");
    }
    return false;
  }

  // ---------------------------------------------------------------------------
  // 窗格查找高亮与逐处跳转（Ctrl+F）
  // ---------------------------------------------------------------------------

  function refreshFindHits(pane, jumpFirst = false) {
    pane.findHits = [...pane.el.querySelectorAll("[data-pane-blocks-list] mark.tw-find-hit")];
    if (!pane.findHits.length) {
      pane.findIndex = -1;
      updateSearchCount(pane);
      return;
    }
    if (jumpFirst || pane.findIndex < 0 || pane.findIndex >= pane.findHits.length) {
      pane.findIndex = 0;
    }
    highlightCurrentFindHit(pane);
  }

  function highlightCurrentFindHit(pane) {
    pane.findHits.forEach((el, idx) => el.classList.toggle("is-current", idx === pane.findIndex));
    const current = pane.findHits[pane.findIndex];
    if (current) current.scrollIntoView({ block: "center", behavior: "smooth" });
    updateSearchCount(pane);
  }

  function stepFindHit(pane, delta) {
    if (!pane.findHits.length) refreshFindHits(pane, true);
    if (!pane.findHits.length) return;
    pane.findIndex = (pane.findIndex + delta + pane.findHits.length) % pane.findHits.length;
    highlightCurrentFindHit(pane);
  }

  function togglePaneSearch(pane, force) {
    if (!pane) return;
    pane.searchOpen = typeof force === "boolean" ? force : !pane.searchOpen;
    const bar = pane.el.querySelector("[data-pane-search-bar]");
    if (!bar) return;
    bar.classList.toggle("hidden", !pane.searchOpen);
    if (pane.searchOpen) {
      const input = bar.querySelector("[data-pane-search-input]");
      input?.focus();
      input?.select();
    } else {
      pane.searchQuery = "";
      pane.searchFilter = "all";
      pane.findHits = [];
      pane.findIndex = -1;
      const input = bar.querySelector("[data-pane-search-input]");
      if (input) input.value = "";
      syncPaneBlocksFull(pane);
      focusPane(pane);
    }
  }

  function toggleActivePaneSearch(force) {
    const pane = activePane();
    if (!pane) return;
    if (pane.viewMode === "classic") setPaneViewMode(pane, "blocks");
    togglePaneSearch(pane, force);
  }

  // ---------------------------------------------------------------------------
  // 分屏画布渲染与 PTY 精准尺寸计算（支持块模式与纯终端双模式！）
  // ---------------------------------------------------------------------------

  function saveMountedPanesScrollState(canvas) {
    if (!canvas) return;
    for (const el of canvas.querySelectorAll(".tw-pane[data-pane-id]")) {
      const pane = panes.get(el.dataset.paneId);
      const buf = pane?.terminal?.buffer?.active;
      if (!pane || !pane.xtermOpened || !buf) continue;
      pane.savedAtBottom = buf.viewportY >= buf.baseY;
      pane.savedScrollLine = buf.viewportY;
    }
  }

  function restorePaneScrollState(pane) {
    if (!pane || !pane.xtermOpened || !pane.terminal || !isPaneUsingXterm(pane)) return;
    const term = pane.terminal;
    requestAnimationFrame(() => {
      if (!pane.el.isConnected || !pane.terminal) return;
      try {
        if (pane.savedAtBottom !== false) {
          term.scrollToBottom();
        } else if (typeof pane.savedScrollLine === "number") {
          term.scrollToLine(pane.savedScrollLine);
        }
        term.refresh(0, Math.max(0, term.rows - 1));
      } catch {
        // 忽略已销毁终端
      }
    });
  }

  function renderCanvas() {
    const canvas = panel()?.querySelector("#tw-canvas");
    if (!canvas) return;
    const tab = activeTab();
    saveMountedPanesScrollState(canvas);
    canvas.innerHTML = "";
    if (!tab || !tab.tree) return;
    canvas.appendChild(renderSplitNode(tab, tab.tree));
    for (const ref of TerminalBlocks.layout.collectPanes(tab.tree)) {
      const p = panes.get(ref.paneId);
      if (p) {
        syncPaneHeaderVisibility(p);
        restorePaneScrollState(p);
      }
    }
  }

  function renderSplitNode(tab, node) {
    if (node.type === "leaf") {
      const slot = document.createElement("div");
      slot.className = "tw-leaf-slot";
      const pane = panes.get(node.paneId);
      if (pane) {
        pane.el.classList.toggle("is-active", pane.id === tab.activePaneId);
        slot.appendChild(pane.el);
        if (isPaneUsingXterm(pane)) {
          ensurePaneXtermMounted(pane);
        }
      }
      return slot;
    }

    const container = document.createElement("div");
    container.className = `tw-split is-${node.direction}`;
    container.dataset.splitId = node.id;

    const firstWrap = document.createElement("div");
    firstWrap.className = "tw-split-child";
    firstWrap.style.flex = `${node.ratio} 1 0%`;
    firstWrap.appendChild(renderSplitNode(tab, node.first));

    const handle = document.createElement("div");
    handle.className = `tw-split-resizer is-${node.direction}`;
    handle.title = "拖拽调整分屏比例 · 双击均分";
    bindSplitResizer(tab, node, container, firstWrap, handle);

    const secondWrap = document.createElement("div");
    secondWrap.className = "tw-split-child";
    secondWrap.style.flex = `${1 - node.ratio} 1 0%`;
    secondWrap.appendChild(renderSplitNode(tab, node.second));

    container.appendChild(firstWrap);
    container.appendChild(handle);
    container.appendChild(secondWrap);
    return container;
  }

  function bindSplitResizer(tab, node, container, firstWrap, handle) {
    handle.addEventListener("dblclick", () => {
      tab.tree = TerminalBlocks.layout.setSplitRatio(tab.tree, node.id, 0.5);
      renderCanvas();
      scheduleFitAll({ immediate: true });
    });

    handle.addEventListener("mousedown", (event) => {
      event.preventDefault();
      const rect = container.getBoundingClientRect();
      const isH = node.direction === "horizontal";
      const total = isH ? rect.width : rect.height;
      if (total <= 0) return;
      document.body.classList.add(isH ? "tw-resizing-h" : "tw-resizing-v");

      const onMove = (moveEvent) => {
        const pos = isH ? (moveEvent.clientX - rect.left) : (moveEvent.clientY - rect.top);
        const ratio = Math.max(0.18, Math.min(0.82, pos / total));
        tab.tree = TerminalBlocks.layout.setSplitRatio(tab.tree, node.id, ratio);
        firstWrap.style.flex = `${ratio} 1 0%`;
        const secondWrap = handle.nextElementSibling;
        if (secondWrap) secondWrap.style.flex = `${1 - ratio} 1 0%`;
      };
      const onUp = () => {
        document.body.classList.remove("tw-resizing-h", "tw-resizing-v");
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", onUp);
        scheduleFitAll({ immediate: true });
      };
      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", onUp);
    });
  }

  function isLayoutActivelyResizing() {
    const cls = document.body?.classList;
    if (cls && INTERACTIVE_RESIZE_BODY_CLASSES.some((name) => cls.contains(name))) return true;
    return !!document.getElementById("sidebar")?.classList.contains("sidebar-transitioning");
  }

  function sendPtyResizeNow(pane, safeCols, safeRows) {
    if (!pane || pane.exited) return null;
    if (safeCols === pane.lastCols && safeRows === pane.lastRows) return null;
    pane.lastCols = safeCols;
    pane.lastRows = safeRows;
    pane.agentActivity?.onResize();
    if (pane.kind === "ssh") return api.sshShellResize(pane.sessionId, safeCols, safeRows).catch(() => {});
    return api.terminalResize(pane.sessionId, safeCols, safeRows).catch(() => {});
  }

  function syncPtyDimensions(pane, cols, rows) {
    const safeCols = Math.max(30, Math.min(400, Math.floor(cols) || 120));
    const safeRows = Math.max(8, Math.min(160, Math.floor(rows) || 32));
    pane.stream.setDimensions(safeCols, safeRows);
    if (pane.exited) return null;
    if (pane.resizeTimer) {
      clearTimeout(pane.resizeTimer);
      pane.resizeTimer = 0;
    }
    if (safeCols === pane.lastCols && safeRows === pane.lastRows) return null;
    return sendPtyResizeNow(pane, safeCols, safeRows);
  }

  function runFitAllNow() {
    if (!visible || isLayoutActivelyResizing()) return;
    const tab = activeTab();
    if (!tab) return;
    for (const ref of TerminalBlocks.layout.collectPanes(tab.tree)) {
      const pane = panes.get(ref.paneId);
      if (!pane) continue;

      if (isPaneUsingXterm(pane)) {
        if (!pane.terminal || !pane.fitAddon) continue;
        ensurePaneXtermMounted(pane);
        fitPaneXtermNow(pane);
      } else {
        // 关键修复：块模式下同样按真实等宽字体度量同步 PTY 行列数（告别 110 列硬截断）
        const view = pane.el.querySelector("[data-pane-blocks-view]");
        const probe = pane.el.querySelector(".tw-char-probe");
        if (!view || view.clientWidth < 80 || view.clientHeight < 60) continue;
        const probeRect = probe ? probe.getBoundingClientRect() : null;
        const charW = probeRect && probeRect.width > 10 ? probeRect.width / 10 : 7.8;
        const lineH = probeRect && probeRect.height > 8 ? probeRect.height : 19;
        const cols = Math.floor((view.clientWidth - 40) / charW);
        const rows = Math.floor(view.clientHeight / lineH);
        syncPtyDimensions(pane, cols, rows);
      }
    }
  }

  function scheduleFitAll({ immediate = false } = {}) {
    if (!visible) return;
    // 侧边栏/分屏拖拽或过渡动画期间冻结终端重排，结束时单次原子提交，避免逐帧变形与 TUI 重复输出
    if (isLayoutActivelyResizing()) {
      if (resizeFrame) {
        cancelAnimationFrame(resizeFrame);
        resizeFrame = 0;
      }
      if (resizeSettleTimer) {
        clearTimeout(resizeSettleTimer);
        resizeSettleTimer = 0;
      }
      resizeImmediatePending = false;
      return;
    }
    if (immediate) {
      resizeImmediatePending = true;
      if (resizeSettleTimer) {
        clearTimeout(resizeSettleTimer);
        resizeSettleTimer = 0;
      }
      if (resizeFrame) cancelAnimationFrame(resizeFrame);
      resizeFrame = requestAnimationFrame(() => {
        resizeFrame = 0;
        resizeImmediatePending = false;
        runFitAllNow();
      });
      return;
    }
    // 已有离散布局切换排队的立即提交时，不允许同帧 ResizeObserver 将其降级为防抖
    if (resizeImmediatePending) return;
    if (resizeSettleTimer) clearTimeout(resizeSettleTimer);
    resizeSettleTimer = setTimeout(() => {
      resizeSettleTimer = 0;
      scheduleFitAll({ immediate: true });
    }, RESIZE_SETTLE_MS);
  }

  function disposePane(paneId) {
    const pane = panes.get(paneId);
    if (!pane) return;
    panes.delete(paneId);
    clearTimeout(pane.flushTimer);
    clearTimeout(pane.idleTimer);
    clearTimeout(pane.liveAwaitTimer);
    clearTimeout(pane.ackTimer);
    clearTimeout(pane.resizeTimer);
    clearTimeout(pane.mediaScanTimer);
    pane.ackTimer = 0;
    pane.resizeTimer = 0;
    pane.mediaScanTimer = 0;
    pane.pendingAckBytes = 0;
    for (const item of pane.detectedOutputs || []) {
      if (item.token) releaseMediaTokenIfUnused(item.token, pane.id);
    }
    pane.detectedOutputs = [];
    pane.detectedImages = [];
    clearAgentActivity(pane);
    stopRunningTimers(pane);
    if (pane.kind === "ssh") {
      panesBySshSession.delete(pane.sessionId);
      if (!pane.exited && api?.sshShellClose) api.sshShellClose(pane.sessionId).catch(() => {});
    } else {
      panesByLocalSession.delete(pane.sessionId);
      if (!pane.exited && api?.terminalKill) api.terminalKill(pane.sessionId).catch(() => {});
    }
    pane.editor?.destroy();
    pane.terminal?.dispose();
    pane.el.remove();
  }

  function ensureLiveGitPolling() {
    if (liveGitPollTimer) return;
    liveGitPollTimer = setInterval(() => {
      if (!visible) return;
      const pane = activePane();
      if (!pane) return;
      if (pane.liveTerminalActive || pane.stream.activeBlock?.status === "running" || rightDrawerTab === "changes") {
        refreshGitStats(pane, { force: true });
      }
    }, LIVE_GIT_POLL_MS);
  }

  function stopLiveGitPolling() {
    if (liveGitPollTimer) {
      clearInterval(liveGitPollTimer);
      liveGitPollTimer = 0;
    }
  }

  // ---------------------------------------------------------------------------
  // Warp 全局搜索与命令面板（Ctrl+Shift+P / 顶栏搜索框）
  // ---------------------------------------------------------------------------

  function buildPaletteItems() {
    const pane = activePane();
    const lastBlock = pane && pane.stream.blocks.length ? pane.stream.blocks[pane.stream.blocks.length - 1] : null;
    const items = [];

    // 1. 当前打开的会话标签页
    for (const tab of tabs) {
      const info = computeTabPresentation(tab);
      items.push({
        group: "打开的终端会话",
        title: `${info.title}${info.branch ? `  (${info.branch})` : ""}${tab.id === activeTabId ? " · 当前" : ""}`,
        shortcut: info.anyRunning ? "LIVE" : "",
        keywords: `tab session switch ${info.title} ${info.branch} ${info.folder}`,
        run: () => activateTab(tab.id),
      });
    }

    // 2. 工作区文件实时搜索结果
    for (const fileItem of paletteFileItems) {
      items.push(fileItem);
    }

    // 3. Warp 工作台与抽屉
    items.push(
      {
        group: "Warp 工作台",
        title: rightDrawerTab === "files" ? "收起文件浏览器 (File Explorer)" : "打开文件浏览器 (File Explorer)",
        shortcut: "",
        keywords: "file explorer tree drawer preview",
        run: () => openRightDrawer(rightDrawerTab === "files" ? "" : "files"),
      },
      {
        group: "Warp 工作台",
        title: rightDrawerTab === "changes" ? "收起 Git 改动与 Diff 面板" : "查看 Git 工作区改动与 Diff",
        shortcut: "",
        keywords: "git diff changes status review",
        run: () => openRightDrawer(rightDrawerTab === "changes" ? "" : "changes"),
      },
      {
        group: "Warp 工作台",
        title: sidebarOpen ? "收起左侧标签侧栏" : "展开左侧标签侧栏",
        shortcut: "Ctrl+B",
        keywords: "sidebar tabs left toggle",
        run: () => toggleSidebar(),
      },
      ...(activeTab() ? [{
        group: "Warp 工作台",
        title: "重命名当前终端会话标签",
        shortcut: "F2",
        keywords: "rename tab title session 重命名 标题",
        run: () => {
          if (!sidebarOpen) toggleSidebar(true);
          const tab = activeTab();
          if (tab) startTabRename(tab.id);
        },
      }] : []),
      {
        group: "Warp 工作台",
        title: rightDrawerTab === "workflows" ? "收起工作流命令库" : "打开工作流命令库 (Workflows)",
        shortcut: "Ctrl+Shift+W",
        keywords: "workflows drive templates",
        run: () => toggleWorkflowsDrawer(),
      },
      {
        group: "布局与窗格",
        title: "向右分屏（水平拆分）",
        shortcut: "Alt+Shift+D",
        keywords: "split right horizontal",
        run: () => splitActivePane("horizontal"),
      },
      {
        group: "布局与窗格",
        title: "向下分屏（垂直拆分）",
        shortcut: "Alt+Shift+E",
        keywords: "split down vertical",
        run: () => splitActivePane("vertical"),
      },
      {
        group: "布局与窗格",
        title: inputPosition === "waterfall" ? "切换输入位置：底栏固定 (Pinned to Bottom)" : "切换输入位置：瀑布流 (Waterfall)",
        shortcut: "",
        keywords: "input position waterfall pinned bottom layout",
        run: () => toggleInputPosition(),
      },
      {
        group: "布局与窗格",
        title: pane?.viewMode === "classic" ? "切换到 Warp 命令块视图" : "切换到经典纯终端画布 (xterm)",
        shortcut: "",
        keywords: "view mode blocks classic xterm",
        run: () => pane && setPaneViewMode(pane, pane.viewMode === "classic" ? "blocks" : "classic"),
      },
      {
        group: "外观与主题",
        title: `切换终端主题：跟随应用主题${termTheme === "follow-app" ? " (当前)" : ""}`,
        shortcut: "",
        keywords: "theme follow app system light dark",
        run: () => applyTermTheme("follow-app", true),
      },
      {
        group: "外观与主题",
        title: `切换终端主题：Warp Light${termTheme === "warp-light" ? " (当前)" : ""}`,
        shortcut: "",
        keywords: "theme light white warp",
        run: () => applyTermTheme("warp-light", true),
      },
      {
        group: "外观与主题",
        title: `切换终端主题：Warp Dark${termTheme === "warp-dark" ? " (当前)" : ""}`,
        shortcut: "",
        keywords: "theme dark warp obsidian",
        run: () => applyTermTheme("warp-dark", true),
      },
      {
        group: "外观与主题",
        title: `切换终端主题：Tokyo Night${termTheme === "tokyo-night" ? " (当前)" : ""}`,
        shortcut: "",
        keywords: "theme tokyo night dark",
        run: () => applyTermTheme("tokyo-night", true),
      },
      {
        group: "外观与主题",
        title: `切换终端主题：Dracula${termTheme === "dracula" ? " (当前)" : ""}`,
        shortcut: "",
        keywords: "theme dracula dark purple",
        run: () => applyTermTheme("dracula", true),
      },
      {
        group: "命令块与检索",
        title: "历史命令检索（内联面板）",
        shortcut: "Ctrl+R",
        keywords: "history search recent",
        run: () => openInlineHistory(),
      },
      {
        group: "命令块与检索",
        title: "查找命令与输出内容",
        shortcut: "Ctrl+F",
        keywords: "find search blocks",
        run: () => toggleActivePaneSearch(true),
      },
      {
        group: "命令块与检索",
        title: "过滤最近命令块输出（Grep 模式）",
        shortcut: "Ctrl+Shift+F",
        keywords: "filter grep block output regex",
        run: () => openFilterForActiveBlock(),
      },
      {
        group: "命令块与检索",
        title: "清空当前窗格全部命令块",
        shortcut: "Ctrl+K",
        keywords: "clear blocks clean",
        run: () => pane && clearPaneOutput(pane),
      },
    );

    if (pane && isPaneUsingXterm(pane)) {
      items.unshift({
        group: "Warp 工作台",
        title: pane.richInputOpen ? "收起 Rich Input 多行输入栏" : "打开 Rich Input 多行输入栏",
        shortcut: "Ctrl+G",
        keywords: "rich input multiline editor compose",
        run: () => toggleRichInput(pane),
      });
    }

    if (lastBlock && pane) {
      items.push(
        {
          group: "最近命令块",
          title: `复制最近命令输出：${lastBlock.command.slice(0, 36)}`,
          shortcut: "",
          keywords: "copy last output",
          run: () => copyToClipboard(lastBlock.plainOutput, "已复制最近输出"),
        },
        {
          group: "最近命令块",
          title: `重新执行：${lastBlock.command.slice(0, 36)}`,
          shortcut: "",
          keywords: "rerun last command",
          run: () => executeShellCommand(pane, lastBlock.command),
        },
        {
          group: "最近命令块",
          title: "导出当前窗格全部块内容到剪贴板",
          shortcut: "",
          keywords: "export transcript markdown copy all",
          run: () => {
            const md = pane.stream.blocks
              .map((b) => `### $ ${b.command}\n\`\`\`\n${b.plainOutput}\n\`\`\``)
              .join("\n\n");
            copyToClipboard(md, "已导出终端会话为 Markdown");
          },
        },
      );
    }

    for (const p of profiles) {
      items.push({
        group: "新建 Shell 标签页",
        title: `新建 ${p.label}`,
        shortcut: "",
        keywords: `shell new tab ${p.id} ${p.label}`,
        run: () => createTab({ profileId: p.id }),
      });
    }

    for (const conn of sshConnections) {
      items.push({
        group: "连接 SSH 主机",
        title: `SSH · ${conn.name || conn.host} (${conn.username}@${conn.host})`,
        shortcut: "",
        keywords: `ssh remote ${conn.name} ${conn.host}`,
        run: () => createTab({ sshConnectionId: conn.id }),
      });
    }

    for (const wf of workflows.slice(0, 30)) {
      items.push({
        group: "Workflows 工作流",
        title: `${wf.name} — ${wf.command}`,
        shortcut: "",
        keywords: `workflow ${wf.name} ${wf.command} ${(wf.tags || []).join(" ")}`,
        run: () => {
          const p = activePane();
          if (!p) return;
          const params = TerminalBlocks.parseTemplateParams(wf.command);
          if (params.length) {
            expandedWorkflowId = wf.id;
            toggleWorkflowsDrawer(true);
          } else {
            p.editor?.setMode("shell");
            p.editor?.setValue(wf.command, { focus: true });
          }
        },
      });
    }

    return items;
  }

  function openCommandPalette() {
    paletteOpen = true;
    paletteQuery = "";
    paletteIndex = 0;
    paletteFileItems = [];
    refreshWorkflows();
    const overlay = panel()?.querySelector("#tw-palette-overlay");
    if (!overlay) return;
    overlay.classList.remove("hidden");
    renderCommandPalette();
    overlay.querySelector("#tw-palette-input")?.focus();
  }

  function closeCommandPalette(refocus = true) {
    paletteOpen = false;
    const overlay = panel()?.querySelector("#tw-palette-overlay");
    if (overlay) {
      overlay.classList.add("hidden");
      overlay.innerHTML = "";
    }
    if (refocus) {
      const pane = activePane();
      if (pane) focusPane(pane);
    }
  }

  function filterPaletteItems(query) {
    const all = buildPaletteItems();
    const q = String(query || "").trim().toLowerCase();
    if (!q) return all;
    const parts = q.split(/\s+/).filter(Boolean);
    return all.filter((item) => {
      const hay = `${item.title} ${item.group} ${item.keywords || ""}`.toLowerCase();
      return parts.every((part) => hay.includes(part));
    });
  }

  function renderPaletteRows(listEl) {
    if (!paletteItems.length) {
      listEl.innerHTML = `<div class="tw-empty-filter">没有匹配的命令或操作</div>`;
      return;
    }
    let lastGroup = "";
    listEl.innerHTML = paletteItems.map((item, idx) => {
      const groupHdr = item.group !== lastGroup
        ? `<div class="tw-pal-group">${esc(item.group)}</div>`
        : "";
      lastGroup = item.group;
      return `${groupHdr}<button type="button" class="tw-pal-row${idx === paletteIndex ? " active" : ""}" data-pal-idx="${idx}">` +
        `<span class="tw-pal-title">${highlightFuzzy(item.title, paletteQuery)}</span>` +
        (item.shortcut ? `<kbd class="tw-pal-key">${esc(item.shortcut)}</kbd>` : "") +
        `</button>`;
    }).join("");
  }

  function renderCommandPalette() {
    const overlay = panel()?.querySelector("#tw-palette-overlay");
    if (!overlay) return;
    paletteItems = filterPaletteItems(paletteQuery);
    paletteIndex = Math.min(paletteIndex, Math.max(0, paletteItems.length - 1));

    overlay.innerHTML =
      `<div class="tw-pal-dialog">` +
      `  <div class="tw-pal-search">${ICONS.palette}<input type="search" id="tw-palette-input" value="${esc(paletteQuery)}" placeholder="搜索终端命令、分屏、Shell、SSH 主机或工作流…" /></div>` +
      `  <div class="tw-pal-list" id="tw-pal-list"></div>` +
      `</div>`;

    const listEl = overlay.querySelector("#tw-pal-list");
    renderPaletteRows(listEl);

    const input = overlay.querySelector("#tw-palette-input");
    input.addEventListener("input", () => {
      paletteQuery = input.value;
      paletteItems = filterPaletteItems(paletteQuery);
      paletteIndex = 0;
      renderPaletteRows(listEl);
      searchPaletteFiles(paletteQuery, listEl);
    });
    input.addEventListener("keydown", (event) => {
      if (event.key === "Escape") { event.preventDefault(); closeCommandPalette(); return; }
      if (event.key === "ArrowDown" && paletteItems.length) {
        event.preventDefault();
        paletteIndex = (paletteIndex + 1) % paletteItems.length;
        syncPaletteSelection(listEl);
      } else if (event.key === "ArrowUp" && paletteItems.length) {
        event.preventDefault();
        paletteIndex = (paletteIndex - 1 + paletteItems.length) % paletteItems.length;
        syncPaletteSelection(listEl);
      } else if (event.key === "Enter" && paletteItems[paletteIndex]) {
        event.preventDefault();
        const chosen = paletteItems[paletteIndex];
        closeCommandPalette(false);
        chosen.run();
      }
    });
    overlay.onclick = (event) => {
      if (event.target === overlay) { closeCommandPalette(); return; }
      const row = event.target.closest("[data-pal-idx]");
      if (row) {
        const chosen = paletteItems[Number(row.dataset.palIdx)];
        if (chosen) {
          closeCommandPalette(false);
          chosen.run();
        }
      }
    };
  }

  function syncPaletteSelection(listEl) {
    listEl.querySelectorAll("[data-pal-idx]").forEach((row) => {
      const active = Number(row.dataset.palIdx) === paletteIndex;
      row.classList.toggle("active", active);
      if (active) row.scrollIntoView({ block: "nearest" });
    });
  }

  // ---------------------------------------------------------------------------
  // 内联锚定历史面板（Ctrl+R，借鉴 Warp app/src/terminal/input/inline_history/）
  // ---------------------------------------------------------------------------

  async function openInlineHistory(targetPane = activePane()) {
    if (!targetPane) return;
    if (targetPane.viewMode === "classic") setPaneViewMode(targetPane, "blocks");
    if (historyPaneId && historyPaneId !== targetPane.id) closeInlineHistory(false);
    historyPaneId = targetPane.id;
    historyQuery = "";
    historyIndex = 0;
    const box = targetPane.el.querySelector("[data-pane-inline-hist]");
    if (!box) return;
    const dockRect = targetPane.el.querySelector("[data-pane-input-dock]")?.getBoundingClientRect();
    const spaceBelow = dockRect ? (window.innerHeight - dockRect.bottom) : 0;
    const openBelow = dockRect ? (spaceBelow >= 280 || spaceBelow >= dockRect.top) : false;
    box.classList.toggle("is-below", openBelow);
    box.classList.toggle("is-above", !openBelow);
    box.classList.remove("hidden");
    await fetchHistoryItems(targetPane, "");
    renderInlineHistory(targetPane);
    box.querySelector("[data-ih-input]")?.focus();
  }

  function closeInlineHistory(refocus = true) {
    if (!historyPaneId) return;
    const pane = panes.get(historyPaneId);
    historyPaneId = null;
    if (pane) {
      const box = pane.el.querySelector("[data-pane-inline-hist]");
      if (box) {
        box.classList.add("hidden");
        box.innerHTML = "";
      }
      if (refocus) focusPane(pane);
    }
  }

  async function fetchHistoryItems(pane, query) {
    const merged = [];
    const seen = new Set();
    const q = String(query || "").trim().toLowerCase();
    const parts = q ? q.split(/\s+/).filter(Boolean) : [];
    const push = (cmd, count = 1, meta = {}) => {
      const clean = String(cmd || "").trim();
      if (!clean || seen.has(clean)) return;
      if (parts.length && !parts.every((p) => clean.toLowerCase().includes(p))) return;
      seen.add(clean);
      merged.push({ command: clean, count, ...meta });
    };
    for (const blk of [...pane.stream.blocks].reverse()) {
      if (!blk.isBanner && blk.command) {
        push(blk.command, 1, { cwd: blk.cwd, exitCode: blk.exitCode, ts: blk.startedAt });
      }
    }
    for (const cmd of pane.localHistory || []) push(cmd, 1);
    if (pane.kind === "local" && api && typeof api.terminalHistory === "function") {
      try {
        const res = await api.terminalHistory(pane.sessionId, {
          histfile: pane.stream.histfile,
          query: parts.length === 1 ? q : "",
          limit: 120,
        });
        if (res && res.ok && Array.isArray(res.items)) {
          for (const item of res.items) push(item.command, item.count);
        }
      } catch {
        // 忽略
      }
    }
    historyItems = merged.slice(0, 80);
    historyIndex = Math.min(historyIndex, Math.max(0, historyItems.length - 1));
  }

  function renderInlineHistoryRows(box) {
    const listEl = box.querySelector("[data-ih-list]");
    const previewEl = box.querySelector("[data-ih-preview]");
    if (!listEl) return;
    if (!historyItems.length) {
      listEl.innerHTML = `<div class="tw-empty-filter">没有匹配的历史命令</div>`;
      if (previewEl) previewEl.textContent = "";
      return;
    }
    listEl.innerHTML = historyItems.map((item, idx) => {
      const exitDot = item.exitCode != null
        ? `<span class="tw-ih-exit ${item.exitCode === 0 ? "ok" : "err"}">${item.exitCode === 0 ? "✓" : `✗ ${item.exitCode}`}</span>`
        : "";
      return `<button type="button" class="tw-hist-row${idx === historyIndex ? " active" : ""}" data-hist-idx="${idx}">` +
        `<code>${highlightFuzzy(item.command, historyQuery)}</code>` +
        `<span class="tw-ih-meta">${exitDot}${item.count > 1 ? `<span class="tw-hist-cnt">${item.count}×</span>` : ""}</span>` +
        `</button>`;
    }).join("");
    const active = historyItems[historyIndex];
    if (previewEl) previewEl.textContent = active ? active.command : "";
  }

  function renderInlineHistory(pane) {
    const box = pane.el.querySelector("[data-pane-inline-hist]");
    if (!box) return;
    box.innerHTML =
      `<div class="tw-hist-search">${ICONS.history}<input type="search" data-ih-input value="${esc(historyQuery)}" placeholder="搜索命令历史（支持多词模糊匹配 · Enter 填入 · Shift+Enter 运行 · Esc 关闭）" /></div>` +
      `<div class="tw-hist-list" data-ih-list></div>` +
      `<div class="tw-ih-preview" data-ih-preview></div>`;

    renderInlineHistoryRows(box);
    const input = box.querySelector("[data-ih-input]");
    input.addEventListener("input", async () => {
      historyQuery = input.value;
      historyIndex = 0;
      await fetchHistoryItems(pane, historyQuery);
      renderInlineHistoryRows(box);
    });
    input.addEventListener("keydown", (event) => {
      if (event.key === "Escape") { event.preventDefault(); closeInlineHistory(true); return; }
      if (event.key === "ArrowDown" && historyItems.length) {
        event.preventDefault();
        historyIndex = (historyIndex + 1) % historyItems.length;
        syncInlineHistorySelection(box);
      } else if (event.key === "ArrowUp" && historyItems.length) {
        event.preventDefault();
        historyIndex = (historyIndex - 1 + historyItems.length) % historyItems.length;
        syncInlineHistorySelection(box);
      } else if (event.key === "Enter" && historyItems[historyIndex]) {
        event.preventDefault();
        const cmd = historyItems[historyIndex].command;
        closeInlineHistory(false);
        if (event.shiftKey) executeShellCommand(pane, cmd);
        else {
          pane.editor?.setMode("shell");
          pane.editor?.setValue(cmd, { focus: true });
        }
      }
    });
    box.onclick = (event) => {
      const row = event.target.closest("[data-hist-idx]");
      if (!row) return;
      const item = historyItems[Number(row.dataset.histIdx)];
      if (!item) return;
      closeInlineHistory(false);
      if (event.shiftKey) executeShellCommand(pane, item.command);
      else {
        pane.editor?.setMode("shell");
        pane.editor?.setValue(item.command, { focus: true });
      }
    };
  }

  function syncInlineHistorySelection(box) {
    box.querySelectorAll("[data-hist-idx]").forEach((row, idx) => {
      row.classList.toggle("active", idx === historyIndex);
      if (idx === historyIndex) row.scrollIntoView({ block: "nearest" });
    });
    const previewEl = box.querySelector("[data-ih-preview]");
    if (previewEl) previewEl.textContent = historyItems[historyIndex]?.command || "";
  }

  async function searchPaletteFiles(query, listEl) {
    const q = String(query || "").trim();
    const seq = ++paletteFileSeq;
    if (!q || q.length < 2 || !api || typeof api.searchWorkspaceEntries !== "function") {
      paletteFileItems = [];
      return;
    }
    const pane = activePane();
    const cwd = pane?.stream?.cwd || currentProjectCwd();
    if (!cwd) return;
    try {
      const res = await api.searchWorkspaceEntries(cwd, q, "file");
      if (seq !== paletteFileSeq || !paletteOpen) return;
      const entries = (res && res.ok && Array.isArray(res.entries)) ? res.entries.slice(0, 12) : [];
      paletteFileItems = entries.map((entry) => {
        const rel = entry.relative || entry.relPath || entry.path || entry.name || "";
        const full = entry.path || rel;
        return {
          group: "工作区文件",
          title: rel,
          shortcut: "打开预览",
          keywords: `file ${rel}`,
          run: () => openFileInDrawer(full, null, cwd),
        };
      });
      paletteItems = filterPaletteItems(paletteQuery);
      paletteIndex = Math.min(paletteIndex, Math.max(0, paletteItems.length - 1));
      if (listEl && listEl.isConnected) renderPaletteRows(listEl);
    } catch {
      // 忽略
    }
  }

  // ---------------------------------------------------------------------------
  // 终端产物（图片/文件）自动收集与底部缩略条（适配反重力 CLI / Agent / 脚本）
  // ---------------------------------------------------------------------------

  const MEDIA_CANDIDATE_OK_TTL_MS = 1500;
  const MEDIA_CANDIDATE_MISS_TTL_MS = 2500;
  const GIT_THUMB_RETRY_MS = 5000;

  function normPathKey(value) {
    return String(value || "").replace(/\\/g, "/").toLowerCase();
  }

  function isTokenUsedByFilePreviewDock(token) {
    return !!(token && typeof FilePreviewDock !== "undefined" && FilePreviewDock && typeof FilePreviewDock.hasToken === "function" && FilePreviewDock.hasToken(token));
  }

  function isTokenUsedByAnyMediaStrip(token, excludePaneId = "") {
    if (!token) return false;
    for (const p of panes.values()) {
      if (p.id === excludePaneId) continue;
      if (Array.isArray(p.detectedOutputs) && p.detectedOutputs.some((item) => item.token === token)) {
        return true;
      }
      if (Array.isArray(p.detectedImages) && p.detectedImages.some((item) => item.token === token)) {
        return true;
      }
    }
    for (const thumb of gitImageThumbs.values()) {
      if (thumb.token === token) return true;
    }
    return false;
  }

  function releaseMediaTokenIfUnused(token, excludePaneId = "") {
    if (!token || !api || typeof api.previewRelease !== "function") return;
    if (filePreviewCtrl && filePreviewCtrl.hasToken(token)) return;
    if (isTokenUsedByFilePreviewDock(token)) return;
    if (isTokenUsedByAnyMediaStrip(token, excludePaneId)) return;
    api.previewRelease(token).catch(() => {});
  }

  function joinWorkspacePath(root, rel) {
    const base = String(root || "").replace(/[\\/]+$/, "");
    const child = String(rel || "").replace(/^[\\/]+/, "");
    if (!base) return child;
    if (/^[A-Za-z]:[\\/]/.test(child) || child.startsWith("/")) return child;
    const sep = base.includes("\\") ? "\\" : "/";
    return `${base}${sep}${child.replace(/[\\/]/g, sep)}`;
  }

  function syncPaneMediaStripFromOutputs(pane) {
    if (!pane) return;
    pane.detectedImages = (pane.detectedOutputs || [])
      .filter((item) => item.kind === "image" && item.url && !pane.mediaDismissedPaths.has(normPathKey(item.resolved)))
      .slice(0, MAX_DETECTED_IMAGES);
    renderPaneMediaStrip(pane);
  }

  function schedulePaneMediaScan(pane, chunk) {
    if (!pane || pane.kind === "ssh" || !api || typeof api.previewFile !== "function") return;
    const extractor = TerminalBlocks.extractOutputPaths || TerminalBlocks.extractImagePaths;
    if (typeof extractor !== "function") return;
    pane.mediaScanBuf = ((pane.mediaScanBuf || "") + chunk).slice(-16384);
    if (pane.mediaScanTimer) return;
    pane.mediaScanTimer = setTimeout(() => {
      pane.mediaScanTimer = 0;
      scanPaneMediaOutput(pane);
    }, MEDIA_SCAN_MS);
  }

  async function scanPaneMediaOutput(pane) {
    if (!pane || !panes.has(pane.id) || !api || typeof api.previewFile !== "function") return;
    const sample = pane.mediaScanBuf || "";
    // 保留尾部 2KB 以便跨分片的路径也能在下次输出时拼接命中
    pane.mediaScanBuf = sample.slice(-2048);
    if (!sample) return;
    const extractor = TerminalBlocks.extractOutputPaths || TerminalBlocks.extractImagePaths;
    const candidates = extractor(sample);
    if (!candidates.length) return;
    const baseCwd = pane.stream?.cwd || currentProjectCwd();
    let changed = false;
    let imagesChanged = false;
    for (const candidate of candidates) {
      const key = `${normPathKey(baseCwd)}|${normPathKey(candidate)}`;
      const prevSeen = pane.mediaSeenCandidates.get(key);
      const now = Date.now();
      if (prevSeen && (now - prevSeen.ts) < (prevSeen.ok ? MEDIA_CANDIDATE_OK_TTL_MS : MEDIA_CANDIDATE_MISS_TTL_MS)) {
        continue;
      }
      let meta;
      try {
        meta = await api.previewFile(candidate, baseCwd, "");
      } catch {
        pane.mediaSeenCandidates.set(key, { ts: Date.now(), ok: false });
        continue;
      }
      if (!panes.has(pane.id)) return;
      if (!meta || !meta.ok || meta.isDir || !meta.resolved) {
        if (meta && meta.token) releaseMediaTokenIfUnused(meta.token, "");
        pane.mediaSeenCandidates.set(key, { ts: Date.now(), ok: false });
        continue;
      }
      pane.mediaSeenCandidates.set(key, { ts: Date.now(), ok: true });
      if (pane.mediaSeenCandidates.size > 300) {
        const firstKey = pane.mediaSeenCandidates.keys().next().value;
        pane.mediaSeenCandidates.delete(firstKey);
      }
      const isImage = meta.kind === "image" && !!meta.url;
      // 非图片文件仅记录元数据，不在后台长期占用预览令牌；用户点击时再打开实时预览
      if (!isImage && meta.token) {
        releaseMediaTokenIfUnused(meta.token, "");
      }
      const normKey = normPathKey(meta.resolved);
      pane.outputClearedPaths.delete(normKey);
      if (isImage) {
        pane.mediaDismissedPaths.delete(normKey);
      }
      const existingIdx = pane.detectedOutputs.findIndex((item) => normPathKey(item.resolved) === normKey);
      const entry = {
        resolved: meta.resolved,
        name: meta.name || meta.resolved.split(/[\\/]/).pop() || "file",
        relPath: formatRelPath(meta.resolved, baseCwd),
        kind: meta.kind || (isImage ? "image" : "text"),
        ext: meta.ext || "",
        url: isImage ? meta.url : "",
        token: isImage ? meta.token : "",
        size: meta.size || 0,
        mtimeMs: meta.mtimeMs || Date.now(),
        detectedAt: Date.now(),
        source: "terminal",
      };
      if (existingIdx >= 0) {
        const prev = pane.detectedOutputs[existingIdx];
        pane.detectedOutputs.splice(existingIdx, 1);
        if (prev.token && prev.token !== entry.token) releaseMediaTokenIfUnused(prev.token, pane.id);
      }
      pane.detectedOutputs.unshift(entry);
      while (pane.detectedOutputs.length > MAX_DETECTED_OUTPUTS) {
        const dropped = pane.detectedOutputs.pop();
        if (dropped?.token) releaseMediaTokenIfUnused(dropped.token, pane.id);
      }
      changed = true;
      if (isImage) imagesChanged = true;
    }
    if (changed) {
      if (imagesChanged) syncPaneMediaStripFromOutputs(pane);
      updatePaneFooter(pane);
      if (activePane() === pane && rightDrawerTab === "outputs" && !isShowingFilePreview()) {
        renderRightDrawer();
      }
      if (imagesChanged) scheduleFitAll();
    }
  }

  function updateGitImageCardInPlace(resolvedKey, thumb) {
    const drawer = panel()?.querySelector("#tw-right-drawer");
    if (!drawer || rightDrawerTab !== "outputs" || isShowingFilePreview() || !thumb?.url) return false;
    let updated = false;
    for (const card of drawer.querySelectorAll(".tw-out-img-card[data-out-open]")) {
      if (normPathKey(card.dataset.outOpen) !== resolvedKey) continue;
      const src = /^data:/i.test(thumb.url)
        ? thumb.url
        : `${thumb.url}?v=${encodeURIComponent(String(thumb.mtimeMs || 0))}`;
      const name = card.querySelector(".tw-out-img-name")?.textContent || "image";
      const wrap = card.querySelector(".tw-out-img-wrap");
      if (wrap) {
        const placeholder = wrap.querySelector(".tw-out-card-placeholder");
        const existingImg = wrap.querySelector(".tw-out-card-img");
        if (existingImg) {
          existingImg.src = src;
        } else {
          const img = document.createElement("img");
          img.className = "tw-out-card-img";
          img.src = src;
          img.alt = name;
          img.crossOrigin = "anonymous";
          img.draggable = false;
          if (placeholder) placeholder.replaceWith(img);
          else wrap.prepend(img);
        }
      }
      const acts = card.querySelector(".tw-out-card-acts");
      if (acts && !acts.querySelector("[data-image-preview]")) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "tw-out-icon-btn";
        btn.setAttribute("data-image-preview", "");
        btn.title = "全屏大图预览";
        btn.setAttribute("aria-label", "全屏大图预览");
        btn.innerHTML = `${ICONS.external}<img src="${src}" alt="${esc(name)}" crossorigin="anonymous" hidden />`;
        acts.prepend(btn);
      }
      updated = true;
    }
    return updated;
  }

  function ensureGitImageThumb(resolvedPath) {
    const key = normPathKey(resolvedPath);
    if (!key || !api || typeof api.previewFile !== "function") return;
    const existing = gitImageThumbs.get(key);
    if (existing && (existing.loading || existing.url || (existing.failedAt && Date.now() - existing.failedAt < GIT_THUMB_RETRY_MS))) {
      return;
    }
    gitImageThumbs.set(key, { url: "", token: "", mtimeMs: 0, loading: true, failedAt: 0 });
    api.previewFile(resolvedPath, activePane()?.stream?.cwd || currentProjectCwd(), "")
      .then((meta) => {
        if (meta && meta.ok && meta.kind === "image" && meta.url) {
          const thumb = { url: meta.url, token: meta.token || "", mtimeMs: meta.mtimeMs || 0, loading: false, failedAt: 0 };
          gitImageThumbs.set(key, thumb);
          if (rightDrawerTab === "outputs" && !isShowingFilePreview()) {
            if (!updateGitImageCardInPlace(key, thumb)) renderRightDrawer();
          }
        } else {
          if (meta && meta.token) releaseMediaTokenIfUnused(meta.token, "");
          gitImageThumbs.set(key, { url: "", token: "", mtimeMs: 0, loading: false, failedAt: Date.now() });
        }
      })
      .catch(() => {
        gitImageThumbs.set(key, { url: "", token: "", mtimeMs: 0, loading: false, failedAt: Date.now() });
      });
  }

  async function refreshPaneOutputs(pane) {
    if (!pane) return;
    pane.mediaSeenCandidates?.clear?.();
    const oldGitThumbs = [...gitImageThumbs.values()];
    gitImageThumbs.clear();
    for (const thumb of oldGitThumbs) {
      if (thumb?.token) releaseMediaTokenIfUnused(thumb.token, "");
    }
    if (api && typeof api.previewFile === "function" && Array.isArray(pane.detectedOutputs) && pane.detectedOutputs.length) {
      const baseCwd = pane.stream?.cwd || currentProjectCwd();
      const nextOutputs = [];
      for (const item of pane.detectedOutputs) {
        let meta = null;
        try {
          meta = await api.previewFile(item.resolved, baseCwd, "");
        } catch {
          meta = null;
        }
        if (!panes.has(pane.id)) return;
        if (!meta || !meta.ok || meta.isDir || !meta.resolved) {
          if (item.token) releaseMediaTokenIfUnused(item.token, pane.id);
          if (meta && meta.token) releaseMediaTokenIfUnused(meta.token, "");
          continue;
        }
        const isImage = meta.kind === "image" && !!meta.url;
        if (!isImage && meta.token) releaseMediaTokenIfUnused(meta.token, "");
        if (item.token && item.token !== (isImage ? meta.token : "")) {
          releaseMediaTokenIfUnused(item.token, pane.id);
        }
        nextOutputs.push({
          ...item,
          resolved: meta.resolved,
          name: meta.name || item.name,
          kind: meta.kind || item.kind,
          ext: meta.ext || item.ext,
          url: isImage ? meta.url : "",
          token: isImage ? meta.token : "",
          size: meta.size || 0,
          mtimeMs: meta.mtimeMs || item.mtimeMs,
        });
      }
      pane.detectedOutputs = nextOutputs;
      syncPaneMediaStripFromOutputs(pane);
      updatePaneFooter(pane);
    }
    await refreshGitStats(pane, { force: true });
  }

  /** 聚合当前窗格终端输出识别到的图片/文件，以及工作区 Git 新增/改动文件（去重，无需展开目录）。 */
  function collectPaneOutputs(pane) {
    if (!pane) return [];
    const baseCwd = pane.stream?.cwd || currentProjectCwd();
    const merged = [];
    const seen = new Set();

    for (const item of pane.detectedOutputs || []) {
      const key = normPathKey(item.resolved);
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push({
        ...item,
        isImage: item.kind === "image",
        badge: "终端输出",
        badgeKind: "terminal",
      });
    }

    const gitStats = pane.gitStats;
    if (gitStats && gitStats.ok && Array.isArray(gitStats.files)) {
      const gitRoot = gitStats.root || baseCwd;
      for (const f of gitStats.files) {
        if (!f || !f.path || f.status === "D") continue;
        const resolved = joinWorkspacePath(gitRoot, f.path);
        const key = normPathKey(resolved);
        if (seen.has(key) || pane.outputClearedPaths?.has(key)) continue;
        seen.add(key);
        const name = f.path.split(/[\\/]/).pop() || f.path;
        const extMatch = name.match(/\.([A-Za-z0-9]{1,10})$/);
        const ext = extMatch ? extMatch[1].toLowerCase() : "";
        const isImage = typeof TerminalBlocks.isImageFilePath === "function" && TerminalBlocks.isImageFilePath(name);
        const thumb = isImage ? gitImageThumbs.get(key) : null;
        if (isImage && (!thumb || (!thumb.loading && !thumb.url)) && rightDrawerTab === "outputs") {
          ensureGitImageThumb(resolved);
        }
        const isNew = !!f.untracked || f.status === "A";
        merged.push({
          resolved,
          name,
          relPath: f.path,
          kind: isImage ? "image" : "text",
          isImage,
          ext,
          url: thumb?.url || "",
          token: thumb?.token || "",
          mtimeMs: thumb?.mtimeMs || 0,
          source: isNew ? "git-new" : "git-mod",
          badge: isNew ? "新增" : "已改",
          badgeKind: isNew ? "new" : "mod",
        });
      }
    }
    return merged;
  }

  function renderPaneMediaStrip(pane) {
    const strip = pane?.el?.querySelector("[data-pane-media-strip]");
    if (!strip) return;
    if (!strip.dataset.imgErrBound) {
      strip.dataset.imgErrBound = "1";
      strip.addEventListener("error", (event) => {
        const img = event.target;
        if (!(img instanceof HTMLImageElement) || !img.classList.contains("tw-media-thumb")) return;
        const fallback = document.createElement("span");
        fallback.className = "tw-media-thumb-fallback";
        fallback.title = "缩略图加载失败，点击打开预览";
        fallback.innerHTML = ICONS.file;
        img.replaceWith(fallback);
      }, true);
    }
    const items = pane.detectedImages || [];
    if (!items.length) {
      strip.classList.add("hidden");
      strip.innerHTML = "";
      return;
    }
    strip.classList.remove("hidden");
    const cardsHtml = items.map((item) => {
      const src = /^data:/i.test(item.url)
        ? item.url
        : `${item.url}?v=${encodeURIComponent(String(item.mtimeMs || 0))}`;
      return `<div class="tw-media-chip" data-media-open="${esc(item.resolved)}" title="点击在侧栏预览图片：${esc(item.resolved)}">` +
        `  <img class="tw-media-thumb" src="${src}" alt="${esc(item.name)}" crossorigin="anonymous" draggable="false" />` +
        `  <span class="tw-media-name">${esc(item.name)}</span>` +
        `  <button type="button" class="tw-media-btn" data-image-preview title="全屏大图预览" aria-label="全屏大图预览">` +
        `    ${ICONS.external}<img src="${src}" alt="${esc(item.name)}" crossorigin="anonymous" hidden />` +
        `  </button>` +
        `  <button type="button" class="tw-media-btn" data-media-dismiss="${esc(item.resolved)}" title="从底部条隐藏" aria-label="隐藏">${ICONS.close}</button>` +
        `</div>`;
    }).join("");
    strip.innerHTML =
      `<button type="button" class="tw-media-label-btn" data-pane-action="open-outputs-images" title="在右侧产物面板查看全部图片与文件">图片产物</button>` +
      `<div class="tw-media-list">${cardsHtml}</div>` +
      `<button type="button" class="tw-media-clear" data-media-dismiss="__all__" title="收起底部图片条" aria-label="收起全部">${ICONS.close}</button>`;
  }

  // ---------------------------------------------------------------------------
  // Warp 一体化右侧抽屉（产物列表 + File Explorer + 实时文件预览与编辑 + Git Diff + Workflows）
  // ---------------------------------------------------------------------------

  function ensureFilePreviewCtrl() {
    if (filePreviewCtrl) return filePreviewCtrl;
    if (typeof TerminalFilePreview === "undefined" || !TerminalFilePreview?.createController) return null;
    filePreviewCtrl = TerminalFilePreview.createController({
      getApi: () => api,
      isDarkTheme: () => isEffectiveDarkTheme(),
      formatRelPath,
      getBackLabel: () => (rightDrawerTab === "outputs" ? "返回产物列表（保留当前打开标签）" : "返回文件树（保留当前打开标签）"),
      canReleaseToken: (token) => !isTokenUsedByAnyMediaStrip(token) && !isTokenUsedByFilePreviewDock(token),
      onStateChange: ({ reason }) => {
        if (reason === "empty") {
          explorerState.previewOpen = false;
        }
        if (rightDrawerTab === "files" || rightDrawerTab === "outputs") {
          syncDrawerWidthAndVisibility();
        }
      },
      onBackToTree: () => {
        explorerState.previewOpen = false;
        filePreviewCtrl?.setVisible(false);
        if (rightDrawerTab === "files" || rightDrawerTab === "outputs") {
          renderRightDrawer();
          scheduleFitAll({ immediate: true });
        }
      },
      onFileSaved: () => {
        const pane = activePane();
        if (pane) refreshGitStats(pane, { force: true });
      },
    });
    return filePreviewCtrl;
  }

  function isShowingFilePreview() {
    return !!((rightDrawerTab === "files" || rightDrawerTab === "outputs") && explorerState.previewOpen && filePreviewCtrl && filePreviewCtrl.hasTabs());
  }

  function syncDrawerWidthAndVisibility() {
    const root = panel();
    const drawer = root?.querySelector("#tw-right-drawer");
    const resizer = root?.querySelector("#tw-drawer-resizer");
    const open = !!rightDrawerTab;
    const wide = isShowingFilePreview() || !!(rightDrawerTab === "changes" && changesPreview);
    if (drawer) {
      drawer.classList.toggle("hidden", !open);
      drawer.classList.toggle("is-wide", wide);
      drawer.style.width = open && rightDrawerWidth >= DRAWER_MIN_WIDTH ? `${rightDrawerWidth}px` : "";
    }
    if (resizer) {
      resizer.classList.toggle("hidden", !open);
    }
    filePreviewCtrl?.setVisible(visible && isShowingFilePreview());
  }

  function openRightDrawer(tabName) {
    const next = ["outputs", "files", "changes", "workflows"].includes(tabName) ? tabName : "";
    rightDrawerTab = next;
    workflowsOpen = next === "workflows";
    writeStore(STORE.rightDrawerTab, next);
    syncDrawerWidthAndVisibility();
    syncTopToolbarState();
    for (const p of panes.values()) updatePaneFooter(p);
    if (next === "workflows") {
      renderRightDrawer();
      refreshWorkflows();
    } else if (next === "outputs") {
      const pane = activePane();
      if (pane) refreshGitStats(pane);
      renderRightDrawer();
    } else if (next === "files") {
      ensureExplorerLoaded();
      renderRightDrawer();
    } else if (next === "changes") {
      const pane = activePane();
      if (pane) refreshGitStats(pane, { force: true });
      renderRightDrawer();
    }
    scheduleFitAll({ immediate: true });
  }

  function toggleWorkflowsDrawer(force) {
    const wantOpen = typeof force === "boolean" ? force : rightDrawerTab !== "workflows";
    openRightDrawer(wantOpen ? "workflows" : "");
  }

  async function ensureExplorerLoaded(force = false) {
    const pane = activePane();
    const root = pane?.stream?.cwd || currentProjectCwd();
    if (!root || !api || typeof api.listDir !== "function") return;
    if (force || explorerState.root !== root) {
      explorerState.root = root;
      explorerState.expanded = new Set([root]);
      explorerState.children = new Map();
      explorerState.loading = new Set();
      explorerState.searchQuery = "";
      explorerState.searchResults = [];
    }
    if (!explorerState.children.has(root)) {
      await loadExplorerDir(root);
    }
  }

  async function loadExplorerDir(dirPath) {
    if (!dirPath || !api || typeof api.listDir !== "function") return;
    if (explorerState.loading.has(dirPath)) return;
    explorerState.loading.add(dirPath);
    try {
      const res = await api.listDir(dirPath);
      if (res && res.ok && Array.isArray(res.entries)) {
        const filtered = res.entries.filter((item) => item.name !== ".git" && item.name !== "node_modules");
        explorerState.children.set(dirPath, filtered);
      }
    } catch {
      // 忽略权限错误
    } finally {
      explorerState.loading.delete(dirPath);
      if (rightDrawerTab === "files") renderRightDrawer();
    }
  }

  async function openFileInDrawer(filePath, line = null, cwd = "", options = {}) {
    const baseCwd = cwd || activePane()?.stream?.cwd || currentProjectCwd();
    const ctrl = ensureFilePreviewCtrl();
    if (!ctrl || !api || typeof api.previewFile !== "function") {
      if (api && typeof api.openPath === "function") {
        await api.openPath(filePath, baseCwd, "");
      }
      return false;
    }
    const opened = await ctrl.open({
      path: filePath,
      cwd: baseCwd,
      line: line && Number.isFinite(Number(line)) ? Number(line) : null,
      source: !!options.source,
    });
    if (opened === false) {
      // 目标是目录：直接交给系统打开或忽略
      if (api && typeof api.openPath === "function") {
        await api.openPath(filePath, baseCwd, "");
      }
      return false;
    }
    if (opened) {
      explorerState.previewOpen = true;
      const targetTab = options.drawerTab || (rightDrawerTab === "outputs" ? "outputs" : "files");
      openRightDrawer(targetTab);
      return true;
    }
    return false;
  }

  async function openGitDiffInDrawer(filePath, untracked = false) {
    const pane = activePane();
    const cwd = pane?.gitStats?.root || pane?.stream?.cwd || currentProjectCwd();
    changesPreview = { path: filePath, untracked: !!untracked, diffText: "", loading: true, error: "" };
    openRightDrawer("changes");
    if (!api || typeof api.gitWorkspaceDiff !== "function") {
      changesPreview.loading = false;
      changesPreview.error = "当前环境不支持 Diff 预览";
      renderRightDrawer();
      return;
    }
    try {
      const res = await api.gitWorkspaceDiff(cwd, { path: filePath, untracked: !!untracked });
      changesPreview.loading = false;
      if (!res || res.ok === false) {
        changesPreview.error = (res && res.error) || "加载 Diff 失败";
      } else {
        changesPreview.diffText = String(res.diff || res.patch || res.text || "");
        if (!changesPreview.diffText) changesPreview.error = "该文件暂无文本 Diff 内容";
      }
      renderRightDrawer();
    } catch (err) {
      changesPreview.loading = false;
      changesPreview.error = err?.message || String(err);
      renderRightDrawer();
    }
  }

  function formatRelPath(fullPath, baseDir) {
    const p = String(fullPath || "").replace(/\\/g, "/");
    const b = String(baseDir || "").replace(/\\/g, "/").replace(/\/+$/, "");
    if (b && p.toLowerCase().startsWith(`${b.toLowerCase()}/`)) return p.slice(b.length + 1);
    return p;
  }

  function renderExplorerTreeNodes(dirPath, depth = 0) {
    const entries = explorerState.children.get(dirPath);
    if (!entries) {
      return `<div class="tw-tree-loading" style="padding-left:${12 + depth * 14}px">加载中…</div>`;
    }
    if (!entries.length) {
      return depth === 0 ? `<div class="tw-empty-filter">当前目录为空</div>` : "";
    }
    return entries.map((entry) => {
      const isDir = entry.kind === "dir";
      const expanded = isDir && explorerState.expanded.has(entry.path);
      const pad = 10 + depth * 14;
      if (isDir) {
        return `<div class="tw-tree-group">` +
          `<button type="button" class="tw-tree-row is-dir${expanded ? " is-open" : ""}" style="padding-left:${pad}px" data-exp-dir="${esc(entry.path)}">` +
          `  <span class="tw-tree-caret">${ICONS.chevronRight}</span>` +
          `  <span class="tw-tree-ic">${ICONS.folder}</span>` +
          `  <span class="tw-tree-name">${esc(entry.name)}</span>` +
          `</button>` +
          (expanded ? renderExplorerTreeNodes(entry.path, depth + 1) : "") +
          `</div>`;
      }
      return `<button type="button" class="tw-tree-row is-file" style="padding-left:${pad + 14}px" data-exp-file="${esc(entry.path)}" title="${esc(entry.path)}">` +
        `  <span class="tw-tree-ic">${ICONS.file}</span>` +
        `  <span class="tw-tree-name">${esc(entry.name)}</span>` +
        `</button>`;
    }).join("");
  }

  function renderOutputsDrawerBody() {
    const pane = activePane();
    const allItems = collectPaneOutputs(pane);
    const imgCount = allItems.filter((item) => item.isImage).length;
    const fileCount = allItems.length - imgCount;
    const q = outputsQuery.trim().toLowerCase();
    const filtered = allItems.filter((item) => {
      if (outputsFilter === "image" && !item.isImage) return false;
      if (outputsFilter === "file" && item.isImage) return false;
      if (!q) return true;
      return item.name.toLowerCase().includes(q)
        || (item.relPath || "").toLowerCase().includes(q)
        || item.resolved.toLowerCase().includes(q);
    });
    const images = filtered.filter((item) => item.isImage);
    const files = filtered.filter((item) => !item.isImage);

    const openTabsCount = filePreviewCtrl ? filePreviewCtrl.getTabCount() : 0;
    const resumePreviewBtn = openTabsCount > 0
      ? `<button type="button" class="tw-fp-resume-btn" data-exp-resume-preview title="回到已打开的实时预览与编辑器">${ICONS.file}<span>预览 (${openTabsCount})</span></button>`
      : "";
    const clearBtn = pane && (pane.detectedOutputs?.length || 0) > 0
      ? `<button type="button" class="tw-mini-btn" data-out-clear title="清空终端识别记录">${ICONS.broom}</button>`
      : "";

    const filtersHtml =
      `<div class="tw-out-filters">` +
      `  <button type="button" class="tw-chip${outputsFilter === "all" ? " active" : ""}" data-out-filter="all">全部 (${allItems.length})</button>` +
      `  <button type="button" class="tw-chip${outputsFilter === "image" ? " active" : ""}" data-out-filter="image">图片 (${imgCount})</button>` +
      `  <button type="button" class="tw-chip${outputsFilter === "file" ? " active" : ""}" data-out-filter="file">文件 (${fileCount})</button>` +
      `</div>`;

    let contentHtml = "";
    if (!allItems.length) {
      contentHtml = `<div class="tw-empty-filter">暂无终端产物<br /><span>反重力 CLI / 脚本生成的图片、文档及工作区新增改动文件会自动汇总于此，点击即可实时预览和修改。</span></div>`;
    } else if (!filtered.length) {
      contentHtml = `<div class="tw-empty-filter">没有匹配的产物</div>`;
    } else {
      const parts = [];
      if (images.length) {
        const imgCards = images.map((item) => {
          const src = item.url
            ? (/^data:/i.test(item.url) ? item.url : `${item.url}?v=${encodeURIComponent(String(item.mtimeMs || 0))}`)
            : "";
          const dirHint = shortDir(item.resolved.replace(/[\\/][^\\/]+$/, ""));
          const thumbHtml = src
            ? `<img class="tw-out-card-img" src="${src}" alt="${esc(item.name)}" crossorigin="anonymous" draggable="false" />`
            : `<div class="tw-out-card-placeholder">${ICONS.file}</div>`;
          const lightboxBtn = src
            ? `<button type="button" class="tw-out-icon-btn" data-image-preview title="全屏大图预览" aria-label="全屏大图预览">${ICONS.external}<img src="${src}" alt="${esc(item.name)}" crossorigin="anonymous" hidden /></button>`
            : "";
          return `<div class="tw-out-img-card" data-out-open="${esc(item.resolved)}" title="${esc(item.resolved)}">` +
            `  <div class="tw-out-img-wrap">${thumbHtml}<span class="tw-out-badge is-${item.badgeKind}">${esc(item.badge)}</span></div>` +
            `  <div class="tw-out-img-meta">` +
            `    <div class="tw-out-img-name">${highlightFuzzy(item.name, outputsQuery)}</div>` +
            `    <div class="tw-out-img-sub">${esc(dirHint)}</div>` +
            `  </div>` +
            `  <div class="tw-out-card-acts">` +
            `    ${lightboxBtn}` +
            `    <button type="button" class="tw-out-icon-btn" data-out-reveal="${esc(item.resolved)}" title="在文件管理器中定位" aria-label="定位">${ICONS.folder}</button>` +
            `    <button type="button" class="tw-out-icon-btn" data-out-copy="${esc(item.resolved)}" title="复制路径" aria-label="复制路径">${ICONS.copy}</button>` +
            `  </div>` +
            `</div>`;
        }).join("");
        parts.push(
          `<div class="tw-out-section">` +
          (outputsFilter === "all" ? `<div class="tw-out-section-title">图片 (${images.length})</div>` : "") +
          `  <div class="tw-out-img-grid">${imgCards}</div>` +
          `</div>`,
        );
      }
      if (files.length) {
        const fileRows = files.map((item) => {
          const extLabel = (item.ext || "FILE").slice(0, 5).toUpperCase();
          const subPath = item.relPath && item.relPath !== item.name
            ? item.relPath
            : shortDir(item.resolved.replace(/[\\/][^\\/]+$/, ""));
          return `<div class="tw-out-file-row" data-out-open="${esc(item.resolved)}" title="${esc(item.resolved)}">` +
            `  <span class="tw-out-ext">${esc(extLabel)}</span>` +
            `  <div class="tw-out-file-info">` +
            `    <div class="tw-out-file-top"><span class="tw-out-file-name">${highlightFuzzy(item.name, outputsQuery)}</span><span class="tw-out-badge is-${item.badgeKind}">${esc(item.badge)}</span></div>` +
            `    <div class="tw-out-file-path">${highlightFuzzy(subPath, outputsQuery)}</div>` +
            `  </div>` +
            `  <div class="tw-out-row-acts">` +
            `    <button type="button" class="tw-out-icon-btn" data-out-reveal="${esc(item.resolved)}" title="定位文件夹" aria-label="定位文件夹">${ICONS.folder}</button>` +
            `    <button type="button" class="tw-out-icon-btn" data-out-copy="${esc(item.resolved)}" title="复制路径" aria-label="复制路径">${ICONS.copy}</button>` +
            `    <button type="button" class="tw-out-icon-btn" data-out-ext="${esc(item.resolved)}" title="用默认应用打开" aria-label="默认应用打开">${ICONS.external}</button>` +
            `  </div>` +
            `</div>`;
        }).join("");
        parts.push(
          `<div class="tw-out-section">` +
          (outputsFilter === "all" && images.length ? `<div class="tw-out-section-title">文件 (${files.length})</div>` : "") +
          `  <div class="tw-out-file-list">${fileRows}</div>` +
          `</div>`,
        );
      }
      contentHtml = `<div class="tw-out-scroll">${parts.join("")}</div>`;
    }

    return `<div class="tw-drawer-subhead">` +
      `  <div class="tw-wf-search">${ICONS.search}<input type="search" id="tw-out-search" value="${esc(outputsQuery)}" placeholder="筛选产物名称或路径…" /></div>` +
      `  ${resumePreviewBtn}` +
      `  <button type="button" class="tw-mini-btn" data-out-refresh title="刷新产物列表">${ICONS.refresh}</button>` +
      `  ${clearBtn}` +
      `</div>` +
      filtersHtml +
      contentHtml;
  }

  function renderFilesDrawerBody() {
    const q = explorerState.searchQuery.trim();
    const listHtml = q
      ? (explorerState.searchResults.length
        ? explorerState.searchResults.map((entry) => {
          const rel = entry.relative || entry.relPath || entry.name || entry.path;
          return `<button type="button" class="tw-tree-row is-file" style="padding-left:12px" data-exp-file="${esc(entry.path || rel)}" title="${esc(rel)}">` +
            `<span class="tw-tree-ic">${ICONS.file}</span><span class="tw-tree-name">${highlightFuzzy(rel, q)}</span></button>`;
        }).join("")
        : `<div class="tw-empty-filter">没有匹配的文件</div>`)
      : (explorerState.root ? renderExplorerTreeNodes(explorerState.root, 0) : `<div class="tw-empty-filter">等待工作目录…</div>`);

    const openTabsCount = filePreviewCtrl ? filePreviewCtrl.getTabCount() : 0;
    const resumePreviewBtn = openTabsCount > 0
      ? `<button type="button" class="tw-fp-resume-btn" data-exp-resume-preview title="回到已打开的实时预览与编辑器">${ICONS.file}<span>预览 (${openTabsCount})</span></button>`
      : "";

    return `<div class="tw-drawer-subhead">` +
      `  <div class="tw-wf-search">${ICONS.search}<input type="search" id="tw-exp-search" value="${esc(explorerState.searchQuery)}" placeholder="快速筛选工作区文件…" /></div>` +
      `  ${resumePreviewBtn}` +
      `  <button type="button" class="tw-mini-btn" data-exp-refresh title="刷新目录">${ICONS.refresh}</button>` +
      `</div>` +
      `<div class="tw-tree-list">${listHtml}</div>`;
  }

  function renderDiffHtml(diffText) {
    return String(diffText || "").replace(/\r\n/g, "\n").split("\n").map((line) => {
      let cls = "ctx";
      if (line.startsWith("+++") || line.startsWith("---")) cls = "meta";
      else if (line.startsWith("@@")) cls = "hunk";
      else if (line.startsWith("+")) cls = "add";
      else if (line.startsWith("-")) cls = "del";
      return `<div class="tw-diff-line is-${cls}">${esc(line) || " "}</div>`;
    }).join("");
  }

  function renderChangesDrawerBody() {
    const pane = activePane();
    const stats = pane?.gitStats;
    if (changesPreview) {
      const body = changesPreview.loading
        ? `<div class="tw-empty-filter">正在加载 Diff…</div>`
        : changesPreview.error
          ? `<div class="tw-empty-filter">${esc(changesPreview.error)}</div>`
          : `<div class="tw-diff-view">${renderDiffHtml(changesPreview.diffText)}</div>`;
      return `<div class="tw-preview-pane">` +
        `  <div class="tw-preview-head">` +
        `    <button type="button" class="tw-mini-btn" data-chg-back title="返回改动列表">${ICONS.back}</button>` +
        `    <span class="tw-preview-title" title="${esc(changesPreview.path)}">${esc(changesPreview.path)}</span>` +
        `    <button type="button" class="tw-mini-btn" data-exp-file="${esc(changesPreview.path)}" title="打开文件预览">${ICONS.file}</button>` +
        `  </div>` +
        `  <div class="tw-preview-body">${body}</div>` +
        `</div>`;
    }
    if (!stats || !stats.ok) {
      return `<div class="tw-empty-filter">当前工作目录不是 Git 仓库</div>`;
    }
    const files = stats.files || [];
    const header = `<div class="tw-chg-summary">` +
      `  <span><strong>${files.length}</strong> 个文件改动 · <em class="tw-git-add">+${stats.add}</em> <em class="tw-git-del">-${stats.del}</em></span>` +
      `  <button type="button" class="tw-mini-btn" data-chg-refresh title="刷新 Git 状态">${ICONS.refresh}</button>` +
      `</div>`;
    if (!files.length) {
      return `${header}<div class="tw-empty-filter">工作区干净，没有未提交的改动</div>`;
    }
    const rows = files.map((f) => {
      const statusCls = f.untracked ? "u" : (f.status === "D" ? "d" : f.status === "A" ? "a" : "m");
      const statusLabel = f.untracked ? "?" : (f.status || "M");
      const statSpan = (f.add || f.del)
        ? `<span class="tw-chg-nums"><em class="tw-git-add">+${f.add}</em> <em class="tw-git-del">-${f.del}</em></span>`
        : "";
      return `<button type="button" class="tw-chg-row" data-chg-file="${esc(f.path)}" data-chg-untracked="${f.untracked ? "1" : "0"}" title="${esc(f.path)}">` +
        `  <span class="tw-chg-badge is-${statusCls}">${esc(statusLabel)}</span>` +
        `  <span class="tw-chg-path">${esc(f.path)}</span>` +
        `  ${statSpan}` +
        `</button>`;
    }).join("");
    return `${header}<div class="tw-chg-list">${rows}</div>`;
  }

  function renderRightDrawer() {
    const drawer = panel()?.querySelector("#tw-right-drawer");
    if (!drawer || !rightDrawerTab) return;
    syncDrawerWidthAndVisibility();

    const pane = activePane();
    const outCount = collectPaneOutputs(pane).length;
    const outBadge = outCount ? `<span class="tw-drawer-cnt">${outCount}</span>` : "";
    const changeCount = pane?.gitStats?.ok ? pane.gitStats.fileCount : 0;
    const countBadge = changeCount ? `<span class="tw-drawer-cnt">${changeCount}</span>` : "";
    const showPreview = isShowingFilePreview();

    let bodyHtml = "";
    if (rightDrawerTab === "outputs") bodyHtml = showPreview ? "" : renderOutputsDrawerBody();
    else if (rightDrawerTab === "files") bodyHtml = showPreview ? "" : renderFilesDrawerBody();
    else if (rightDrawerTab === "changes") bodyHtml = renderChangesDrawerBody();
    else bodyHtml = renderWorkflowsBodyHtml();

    const prevOutScrollTop = rightDrawerTab === "outputs" ? (drawer.querySelector(".tw-out-scroll")?.scrollTop || 0) : 0;

    // 若当前挂载着持久化编辑器，先安全摘离以免 innerHTML 销毁内部事件状态
    if (filePreviewCtrl && filePreviewCtrl.rootEl.parentElement) {
      filePreviewCtrl.rootEl.remove();
    }

    drawer.innerHTML =
      `<div class="tw-drawer-tabs">` +
      `  <button type="button" class="tw-drawer-tab${rightDrawerTab === "outputs" ? " active" : ""}" data-drawer-tab="outputs">${ICONS.grid}<span>产物</span>${outBadge}</button>` +
      `  <button type="button" class="tw-drawer-tab${rightDrawerTab === "files" ? " active" : ""}" data-drawer-tab="files">${ICONS.fileTree}<span>文件</span></button>` +
      `  <button type="button" class="tw-drawer-tab${rightDrawerTab === "changes" ? " active" : ""}" data-drawer-tab="changes">${ICONS.diff}<span>改动</span>${countBadge}</button>` +
      `  <button type="button" class="tw-drawer-tab${rightDrawerTab === "workflows" ? " active" : ""}" data-drawer-tab="workflows">${ICONS.workflow}<span>工作流</span></button>` +
      `  <span class="tw-drawer-spacer"></span>` +
      (rightDrawerTab === "workflows"
        ? `<button type="button" class="tw-mini-btn" data-wf-open-form="new" title="新建工作流">${ICONS.plus}</button>` +
          `<button type="button" class="tw-mini-btn" data-wf-open-form="import" title="导入 Warp YAML">${ICONS.importIcon}</button>`
        : "") +
      `  <button type="button" class="tw-mini-btn" data-drawer-close title="收起抽屉">${ICONS.close}</button>` +
      `</div>` +
      `<div class="tw-drawer-content">${bodyHtml}</div>`;

    if (showPreview && filePreviewCtrl) {
      filePreviewCtrl.mount(drawer.querySelector(".tw-drawer-content"));
      filePreviewCtrl.setVisible(visible);
    } else if (rightDrawerTab === "outputs" && prevOutScrollTop > 0) {
      const nextScroll = drawer.querySelector(".tw-out-scroll");
      if (nextScroll) nextScroll.scrollTop = prevOutScrollTop;
    }

    bindRightDrawerEvents(drawer);
  }

  function renderWorkflowsDrawer() {
    if (rightDrawerTab === "workflows") renderRightDrawer();
  }

  function filteredWorkflows() {
    const q = workflowQuery.trim().toLowerCase();
    return workflows.filter((wf) => {
      if (workflowTag === "user" && wf.source !== "user") return false;
      if (workflowTag === "project" && wf.source !== "project") return false;
      if (workflowTag !== "all" && workflowTag !== "user" && workflowTag !== "project") {
        if (!Array.isArray(wf.tags) || !wf.tags.includes(workflowTag)) return false;
      }
      if (!q) return true;
      return wf.name.toLowerCase().includes(q)
        || wf.command.toLowerCase().includes(q)
        || (wf.description || "").toLowerCase().includes(q)
        || (wf.tags || []).some((t) => t.includes(q));
    });
  }

  function renderWorkflowsBodyHtml() {
    const tags = ["all", "user", "project", "git", "docker", "network"];
    const tagLabels = { all: "全部", user: "自定义", project: "项目", git: "Git", docker: "Docker", network: "网络" };
    const list = filteredWorkflows();

    const composerHtml = workflowComposerMode === "new"
      ? `<form class="tw-wf-form" id="tw-wf-new-form">` +
        `  <input type="text" name="name" placeholder="工作流名称（如：查看容器日志）" required />` +
        `  <textarea name="command" rows="2" placeholder="命令模板（支持 {{参数名:默认值}}，如 docker logs -f {{name}}）" required></textarea>` +
        `  <input type="text" name="description" placeholder="简短说明（可选）" />` +
        `  <input type="text" name="tags" placeholder="标签，逗号分隔（如 git,deploy）" />` +
        `  <div class="tw-wf-form-actions"><button type="button" class="btn" data-wf-cancel>取消</button><button type="submit" class="btn btn-send">保存</button></div>` +
        `</form>`
      : workflowComposerMode === "import"
        ? `<form class="tw-wf-form" id="tw-wf-import-form">` +
          `  <textarea name="yaml" rows="6" placeholder="粘贴 Warp Workflows YAML（支持单个或多个文档，包含 name / command / description / arguments 字段）" required></textarea>` +
          `  <div class="tw-wf-form-actions"><button type="button" class="btn" data-wf-cancel>取消</button><button type="submit" class="btn btn-send">导入 YAML</button></div>` +
          `</form>`
        : "";

    const listHtml = list.length
      ? list.map((wf) => {
        const expanded = wf.id === expandedWorkflowId;
        const sourceBadge = wf.source === "user"
          ? '<span class="tw-wf-src user">自定义</span>'
          : wf.source === "project"
            ? '<span class="tw-wf-src project">项目</span>'
            : '<span class="tw-wf-src">内置</span>';
        const params = TerminalBlocks.parseTemplateParams(wf.command);
        let expandBody = "";
        if (expanded) {
          const argMeta = new Map((wf.arguments || []).map((a) => [a.name, a]));
          const paramInputs = params.length
            ? params.map((p) => {
              const meta = argMeta.get(p.name);
              const defVal = meta?.defaultValue || p.defaultValue || "";
              const desc = meta?.description || p.name;
              return `<label class="tw-wf-param"><span>${esc(p.name)}<em>${esc(desc !== p.name ? desc : "")}</em></span>` +
                `<input type="text" data-wf-param="${esc(p.name)}" value="${esc(defVal)}" placeholder="${esc(defVal || p.name)}" /></label>`;
            }).join("")
            : "";
          const initialPreview = TerminalBlocks.fillTemplate(wf.command, Object.fromEntries(params.map((p) => {
            const meta = argMeta.get(p.name);
            return [p.name, meta?.defaultValue || p.defaultValue || ""];
          })));
          expandBody = `<div class="tw-wf-expand" data-wf-expand="${esc(wf.id)}">` +
            paramInputs +
            `<pre class="tw-wf-preview" data-wf-preview="${esc(wf.id)}">${esc(initialPreview)}</pre>` +
            `<div class="tw-wf-expand-actions">` +
            `  <button type="button" class="tw-diag-btn" data-wf-fill="${esc(wf.id)}">填入输入区</button>` +
            `  <button type="button" class="tw-diag-btn primary" data-wf-run="${esc(wf.id)}">立即运行</button>` +
            (wf.source === "user" ? `<button type="button" class="tw-diag-btn danger" data-wf-del="${esc(wf.id)}" title="删除">${ICONS.trash}</button>` : "") +
            `</div></div>`;
        }
        return `<div class="tw-wf-card${expanded ? " expanded" : ""}" data-wf-card="${esc(wf.id)}">` +
          `<button type="button" class="tw-wf-card-head" data-wf-toggle="${esc(wf.id)}">` +
          `  <div class="tw-wf-card-top"><strong>${esc(wf.name)}</strong>${sourceBadge}</div>` +
          `  <code class="tw-wf-cmd">${esc(wf.command)}</code>` +
          (wf.description ? `<span class="tw-wf-desc">${esc(wf.description)}</span>` : "") +
          `</button>` +
          expandBody +
          `</div>`;
      }).join("")
      : `<div class="tw-empty-filter">暂无匹配的工作流；支持在项目 <code>.pi/workflows/</code> 或 <code>.warp/workflows/</code> 下放置 YAML</div>`;

    return composerHtml +
      `<div class="tw-wf-search">${ICONS.search}<input type="search" id="tw-wf-search-input" value="${esc(workflowQuery)}" placeholder="搜索工作流模板…" /></div>` +
      `<div class="tw-wf-tags">${tags.map((t) => `<button type="button" class="tw-chip${workflowTag === t ? " active" : ""}" data-wf-tag="${t}">${tagLabels[t]}</button>`).join("")}</div>` +
      `<div class="tw-wf-list">${listHtml}</div>`;
  }

  function collectWorkflowValues(drawer, wfId) {
    const box = drawer.querySelector(`[data-wf-expand="${CSS.escape(wfId)}"]`);
    const values = {};
    if (!box) return values;
    for (const input of box.querySelectorAll("[data-wf-param]")) {
      values[input.dataset.wfParam] = input.value;
    }
    return values;
  }

  function bindRightDrawerEvents(drawer) {
    if (!drawer.dataset.imgErrBound) {
      drawer.dataset.imgErrBound = "1";
      drawer.addEventListener("error", (event) => {
        const img = event.target;
        if (!(img instanceof HTMLImageElement) || !img.classList.contains("tw-out-card-img")) return;
        const placeholder = document.createElement("div");
        placeholder.className = "tw-out-card-placeholder";
        placeholder.title = "缩略图加载失败，点击卡片尝试预览";
        placeholder.innerHTML = ICONS.file;
        img.replaceWith(placeholder);
      }, true);
    }
    const outSearch = drawer.querySelector("#tw-out-search");
    if (outSearch) {
      outSearch.addEventListener("input", () => {
        outputsQuery = outSearch.value;
        const caret = outSearch.selectionStart;
        renderRightDrawer();
        const nextEl = drawer.querySelector("#tw-out-search");
        if (nextEl) {
          nextEl.focus();
          nextEl.setSelectionRange(caret, caret);
        }
      });
    }

    const expSearch = drawer.querySelector("#tw-exp-search");
    if (expSearch) {
      expSearch.addEventListener("input", async () => {
        explorerState.searchQuery = expSearch.value;
        const q = explorerState.searchQuery.trim();
        if (!q) {
          explorerState.searchResults = [];
          renderRightDrawer();
          drawer.querySelector("#tw-exp-search")?.focus();
          return;
        }
        if (api && typeof api.searchWorkspaceEntries === "function" && explorerState.root) {
          try {
            const res = await api.searchWorkspaceEntries(explorerState.root, q, "file");
            if (explorerState.searchQuery.trim() !== q) return;
            explorerState.searchResults = (res && res.ok && Array.isArray(res.entries)) ? res.entries.slice(0, 60) : [];
          } catch {
            explorerState.searchResults = [];
          }
          const caret = expSearch.selectionStart;
          renderRightDrawer();
          const nextEl = drawer.querySelector("#tw-exp-search");
          if (nextEl) {
            nextEl.focus();
            nextEl.setSelectionRange(caret, caret);
          }
        }
      });
    }

    const searchInput = drawer.querySelector("#tw-wf-search-input");
    if (searchInput) {
      searchInput.addEventListener("input", () => {
        workflowQuery = searchInput.value;
        const caret = searchInput.selectionStart;
        renderRightDrawer();
        const nextInput = drawer.querySelector("#tw-wf-search-input");
        if (nextInput) {
          nextInput.focus();
          nextInput.setSelectionRange(caret, caret);
        }
      });
    }

    drawer.querySelector("#tw-wf-new-form")?.addEventListener("submit", async (event) => {
      event.preventDefault();
      const fd = new FormData(event.target);
      const name = String(fd.get("name") || "").trim();
      const command = String(fd.get("command") || "").trim();
      const description = String(fd.get("description") || "").trim();
      const tags = String(fd.get("tags") || "").split(/[,，\s]+/).map((s) => s.trim()).filter(Boolean);
      const res = await api.terminalWorkflowsSave({ name, command, description, tags });
      if (res && res.ok) {
        workflowComposerMode = "";
        toast("已保存工作流", "info", 1800);
        await refreshWorkflows();
      } else {
        showErrorToast("保存工作流失败", (res && res.error) || "未知错误");
      }
    });

    drawer.querySelector("#tw-wf-import-form")?.addEventListener("submit", async (event) => {
      event.preventDefault();
      const fd = new FormData(event.target);
      const yamlText = String(fd.get("yaml") || "");
      const res = await api.terminalWorkflowsImportYaml(yamlText);
      if (res && res.ok) {
        workflowComposerMode = "";
        toast(`已成功导入 ${res.count || 0} 条工作流`, "info", 2200);
        await refreshWorkflows();
      } else {
        showErrorToast("导入 YAML 失败", (res && res.error) || "YAML 格式无效");
      }
    });

    drawer.onclick = async (event) => {
      if (event.target.closest("[data-drawer-close]") || event.target.closest("[data-wf-close]")) {
        openRightDrawer("");
        return;
      }
      const tabBtn = event.target.closest("[data-drawer-tab]");
      if (tabBtn) {
        const nextTab = tabBtn.dataset.drawerTab;
        if (nextTab === "outputs" || nextTab === "files") {
          // 点击顶部抽屉标签时切回列表视图，方便随时找下一个产物/文件
          if (rightDrawerTab === nextTab && isShowingFilePreview()) {
            explorerState.previewOpen = false;
          } else if (nextTab !== rightDrawerTab) {
            explorerState.previewOpen = false;
          }
        }
        openRightDrawer(nextTab);
        return;
      }
      const outFilterBtn = event.target.closest("[data-out-filter]");
      if (outFilterBtn) {
        outputsFilter = outFilterBtn.dataset.outFilter || "all";
        renderRightDrawer();
        return;
      }
      if (event.target.closest("[data-out-refresh]")) {
        const pane = activePane();
        if (pane) {
          await refreshPaneOutputs(pane);
        }
        renderRightDrawer();
        return;
      }
      if (event.target.closest("[data-out-clear]")) {
        const pane = activePane();
        if (pane) {
          for (const item of pane.detectedOutputs || []) {
            if (item.token) releaseMediaTokenIfUnused(item.token, pane.id);
          }
          pane.detectedOutputs = [];
          pane.detectedImages = [];
          pane.mediaSeenCandidates?.clear?.();
          renderPaneMediaStrip(pane);
          updatePaneFooter(pane);
        }
        renderRightDrawer();
        return;
      }
      const outReveal = event.target.closest("[data-out-reveal]");
      if (outReveal) {
        event.stopPropagation();
        api?.revealPath?.(outReveal.dataset.outReveal);
        return;
      }
      const outCopy = event.target.closest("[data-out-copy]");
      if (outCopy) {
        event.stopPropagation();
        copyToClipboard(outCopy.dataset.outCopy, "已复制绝对路径");
        return;
      }
      const outExt = event.target.closest("[data-out-ext]");
      if (outExt) {
        event.stopPropagation();
        api?.openPath?.(outExt.dataset.outExt, activePane()?.stream?.cwd || currentProjectCwd(), "");
        return;
      }
      const outOpen = event.target.closest("[data-out-open]");
      if (outOpen) {
        if (event.target.closest("[data-image-preview]")) return;
        await openFileInDrawer(outOpen.dataset.outOpen, null, activePane()?.stream?.cwd || currentProjectCwd(), { drawerTab: "outputs" });
        return;
      }
      if (event.target.closest("[data-exp-resume-preview]")) {
        explorerState.previewOpen = true;
        renderRightDrawer();
        scheduleFitAll({ immediate: true });
        return;
      }
      if (event.target.closest("[data-exp-refresh]")) {
        await ensureExplorerLoaded(true);
        renderRightDrawer();
        return;
      }
      const dirBtn = event.target.closest("[data-exp-dir]");
      if (dirBtn) {
        const dirPath = dirBtn.dataset.expDir;
        if (explorerState.expanded.has(dirPath)) {
          explorerState.expanded.delete(dirPath);
          renderRightDrawer();
        } else {
          explorerState.expanded.add(dirPath);
          renderRightDrawer();
          if (!explorerState.children.has(dirPath)) await loadExplorerDir(dirPath);
        }
        return;
      }
      const fileBtn = event.target.closest("[data-exp-file]");
      if (fileBtn) {
        const pane = activePane();
        const fromChanges = rightDrawerTab === "changes";
        const base = fromChanges
          ? (pane?.gitStats?.root || pane?.stream?.cwd || currentProjectCwd())
          : (pane?.stream?.cwd || currentProjectCwd());
        await openFileInDrawer(fileBtn.dataset.expFile, null, base, { source: fromChanges });
        return;
      }
      if (event.target.closest("[data-chg-back]")) {
        changesPreview = null;
        renderRightDrawer();
        scheduleFitAll({ immediate: true });
        return;
      }
      if (event.target.closest("[data-chg-refresh]")) {
        const pane = activePane();
        if (pane) await refreshGitStats(pane, { force: true });
        return;
      }
      const chgRow = event.target.closest("[data-chg-file]");
      if (chgRow) {
        await openGitDiffInDrawer(chgRow.dataset.chgFile, chgRow.dataset.chgUntracked === "1");
        return;
      }
      if (event.target.closest("[data-wf-cancel]")) { workflowComposerMode = ""; renderRightDrawer(); return; }
      const formBtn = event.target.closest("[data-wf-open-form]");
      if (formBtn) {
        const next = formBtn.dataset.wfOpenForm;
        workflowComposerMode = workflowComposerMode === next ? "" : next;
        renderRightDrawer();
        return;
      }
      const tagBtn = event.target.closest("[data-wf-tag]");
      if (tagBtn) {
        workflowTag = tagBtn.dataset.wfTag;
        renderRightDrawer();
        return;
      }
      const toggleBtn = event.target.closest("[data-wf-toggle]");
      if (toggleBtn) {
        const id = toggleBtn.dataset.wfToggle;
        expandedWorkflowId = expandedWorkflowId === id ? null : id;
        renderRightDrawer();
        return;
      }
      const fillBtn = event.target.closest("[data-wf-fill]");
      if (fillBtn) {
        const wf = workflows.find((item) => item.id === fillBtn.dataset.wfFill);
        const pane = activePane();
        if (wf && pane) {
          const rendered = TerminalBlocks.fillTemplate(wf.command, collectWorkflowValues(drawer, wf.id));
          if (pane.viewMode === "classic") setPaneViewMode(pane, "blocks");
          pane.editor?.setMode("shell");
          pane.editor?.setValue(rendered, { focus: true });
        }
        return;
      }
      const runBtn = event.target.closest("[data-wf-run]");
      if (runBtn) {
        const wf = workflows.find((item) => item.id === runBtn.dataset.wfRun);
        const pane = activePane();
        if (wf && pane) {
          const rendered = TerminalBlocks.fillTemplate(wf.command, collectWorkflowValues(drawer, wf.id));
          executeShellCommand(pane, rendered);
        }
        return;
      }
      const delBtn = event.target.closest("[data-wf-del]");
      if (delBtn) {
        const id = delBtn.dataset.wfDel;
        const res = await api.terminalWorkflowsDelete(id);
        if (res && res.ok) {
          if (expandedWorkflowId === id) expandedWorkflowId = null;
          toast("已删除工作流", "info", 1600);
          await refreshWorkflows();
        }
      }
    };

    drawer.oninput = (event) => {
      const paramInput = event.target.closest("[data-wf-param]");
      if (!paramInput) return;
      const expand = paramInput.closest("[data-wf-expand]");
      if (!expand) return;
      const wfId = expand.dataset.wfExpand;
      const wf = workflows.find((item) => item.id === wfId);
      const preview = expand.querySelector(`[data-wf-preview="${CSS.escape(wfId)}"]`);
      if (wf && preview) {
        preview.textContent = TerminalBlocks.fillTemplate(wf.command, collectWorkflowValues(drawer, wfId));
      }
    };
  }

  // ---------------------------------------------------------------------------
  // 链接与文件跳转辅助（支持块内与实时 xterm.js 内的 URL、OSC 8 file:// 与本地路径！）
  // ---------------------------------------------------------------------------

  function openExternalUrl(raw) {
    const url = /^https?:\/\//i.test(raw) ? raw : `http://${raw}`;
    api?.openExternal?.(url);
  }

  function openTerminalUri(rawUri, pane = null) {
    const uri = String(rawUri || "").trim();
    if (!uri) return;
    if (/^file:\/\//i.test(uri) || /^[A-Za-z]:[\\/]/.test(uri) || uri.startsWith("/") || uri.startsWith("~/")) {
      openOutputFileLink(uri, null, pane?.stream?.cwd || currentProjectCwd());
      return;
    }
    openExternalUrl(uri);
  }

  async function openOutputFileLink(filePath, lineStr, cwd) {
    const line = lineStr && Number.isFinite(Number(lineStr)) ? Number(lineStr) : null;
    const baseCwd = cwd || activePane()?.stream?.cwd || currentProjectCwd();
    if (visible && api && typeof api.previewFile === "function") {
      await openFileInDrawer(filePath, line, baseCwd);
      return;
    }
    if (typeof FilePreviewDock !== "undefined" && FilePreviewDock && typeof FilePreviewDock.open === "function") {
      try {
        await FilePreviewDock.open({ path: filePath, cwd: baseCwd, line });
        return;
      } catch {
        // 回退系统打开
      }
    }
    if (api && typeof api.openPath === "function") {
      const res = await api.openPath(filePath, baseCwd, "");
      if (res && res.ok === false) toast(res.error || "无法打开文件", "warning", 2000);
    }
  }

  /** 读取 xterm 单行并保留每个字符的精确单元格坐标（跳过宽字符占位的 0 宽单元）。 */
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

  function findTerminalLinks(terminal, lineNumber, pane = null) {
    const buffer = terminal.buffer.active;
    let first = lineNumber - 1;
    while (first > 0 && lineNumber - first < MAX_LINK_ROWS && buffer.getLine(first)?.isWrapped) first -= 1;

    let text = "";
    const positions = [];
    let lastRow = first;
    for (let y = first; y < buffer.length && y - first < MAX_LINK_ROWS; y += 1) {
      const line = buffer.getLine(y);
      if (!line || (y > first && !line.isWrapped)) break;
      const row = readXtermRowCells(line, y + 1);
      text += row.text;
      for (let i = 0; i < row.positions.length; i += 1) positions.push(row.positions[i]);
      lastRow = y;
    }

    const links = [];
    const seenKeys = new Set();
    const cwd = () => pane?.stream?.cwd || currentProjectCwd();
    const pushLink = (startPos, endPos, rawText, span) => {
      if (!startPos || !endPos || endPos.y < lineNumber || startPos.y > lineNumber) return;
      const key = `${startPos.y}:${startPos.x}-${endPos.y}:${endPos.x}`;
      if (seenKeys.has(key)) return;
      seenKeys.add(key);
      links.push({
        range: { start: startPos, end: endPos },
        text: rawText,
        activate: () => {
          if (span.kind === "url") openExternalUrl(span.value);
          else openOutputFileLink(span.value, span.line, cwd());
        },
      });
    };

    const spans = TerminalBlocks.detectOutputLinks(text);
    for (const span of spans) {
      const startPos = positions[span.start];
      const endPos = positions[span.end - 1];
      pushLink(startPos, endPos, text.slice(span.start, span.end), span);
    }

    // TUI 硬折行补救：处理 agy / Ink 边框内把长路径拆成 2~4 行的情况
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
    const startPrefixRe = /(?:^|[\s([{"'`=：，。！？；、（【《「『“‘])((?:file:\/\/\/|file:\/\/localhost\/|[A-Za-z]:[\\/]|\/|~\/|\.\.?[\\/])[^\s"'<>`)\]\u2500-\u257f，。！？；：、（）【】《》「」『』“”‘’]*)$/i;
    for (let i = 0; i < trimmedRows.length; i += 1) {
      const head = trimmedRows[i];
      if (!head.text) continue;
      const m = startPrefixRe.exec(head.text);
      if (!m || !m[1]) continue;
      const headOffset = m.index + m[0].length - m[1].length;
      let joined = m[1];
      const joinedPos = head.positions.slice(headOffset);
      for (let k = 1; k <= 3 && i + k < trimmedRows.length; k += 1) {
        const nextRow = trimmedRows[i + k];
        if (!nextRow.text) break;
        const contMatch = /^([^\s"'<>`)\]\u2500-\u257f]+)/.exec(nextRow.text);
        if (!contMatch || !contMatch[1]) break;
        joined += contMatch[1];
        for (let c = 0; c < contMatch[1].length; c += 1) joinedPos.push(nextRow.positions[c]);
        const stitchedSpans = TerminalBlocks.detectOutputLinks(joined);
        for (const span of stitchedSpans) {
          if (span.kind !== "file") continue;
          const startPos = joinedPos[span.start];
          const endPos = joinedPos[span.end - 1];
          if (!startPos || !endPos || startPos.y === endPos.y) continue;
          pushLink(startPos, endPos, joined.slice(span.start, span.end), span);
        }
        if (contMatch[1].length < nextRow.text.length) break;
      }
    }

    return links;
  }

  // ---------------------------------------------------------------------------
  // LazyPanels / WorkspaceTabs 公开生命周期接口
  // ---------------------------------------------------------------------------

  function init(context) {
    ctx = context;
    api = context.api;
    bindGlobalListeners();
  }

  async function openContext(options = {}) {
    mountShell();
    visible = true;
    const root = panel();
    if (root) root.classList.remove("hidden");

    await Promise.all([refreshProfiles(), refreshSshConnections()]);

    if (options && (options.sshConnectionId || options.profileId || options.prefillCommand || options.cwd)) {
      await createTab(options);
    } else if (!tabs.length) {
      await createTab({ profileId: readStore(STORE.defaultProfile, "") || defaultProfileId });
    } else {
      renderTabs();
      renderCanvas();
      syncTopToolbarState();
      scheduleFitAll({ immediate: true });
      const pane = activePane();
      if (pane) {
        refreshGitStats(pane);
        focusPane(pane);
      }
    }

    ensureLiveGitPolling();
    if (rightDrawerTab) openRightDrawer(rightDrawerTab);
    filePreviewCtrl?.setVisible(visible && isShowingFilePreview());
  }

  function clearContext() {
    visible = false;
    filePreviewCtrl?.setVisible(false);
    if (resizeFrame) {
      cancelAnimationFrame(resizeFrame);
      resizeFrame = 0;
    }
    if (resizeSettleTimer) {
      clearTimeout(resizeSettleTimer);
      resizeSettleTimer = 0;
    }
    resizeImmediatePending = false;
    stopLiveGitPolling();
    if (activeRenameFinish) activeRenameFinish(true, false);
    renamingTabId = null;
    closeProfileMenu();
    closeContextMenu();
    closeInlineHistory(false);
    if (paletteOpen) closeCommandPalette(false);
  }

  function closeContext() {
    clearContext();
  }

  function onProjectChanged() {
    const pane = activePane();
    if (visible && pane) refreshGitStats(pane, { force: true });
    if (visible && rightDrawerTab === "workflows") refreshWorkflows();
    else if (visible && rightDrawerTab === "files") ensureExplorerLoaded(true);
  }

  return {
    init,
    openContext,
    clearContext,
    closeContext,
    onProjectChanged,
    createTab,
    splitActivePane,
    toggleSidebar,
    openRightDrawer,
    toggleWorkflowsDrawer,
    openCommandPalette,
    toggleInputPosition,
    isOpen: () => visible,
  };
})();
