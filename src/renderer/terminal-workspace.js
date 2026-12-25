"use strict";

/* global Terminal, FitAddon, TerminalUnicode, TerminalXterm, TerminalClipboard, TerminalPrompt, TerminalSuggest, TerminalBlocks, TerminalFilePreview, TerminalSwarm, FilePreviewDock, escapeHtml, toast, showErrorToast */

// ============================================================================
// 全屏纯终端工作区管理器（TerminalWorkspace）
// - 全宽实时 xterm.js 终端画布，支持多标签页与任意水平/垂直分屏
// - 完整支持本地 Shell（OSC 133/6973 元数据追踪）与 SSH 远程终端
// - 集成 Rich Input（Ctrl+G）多行输入、终端输出查找（Ctrl+F）、内联历史（Ctrl+R）、
//   命令面板（Ctrl+Shift+P）、文件浏览器、Git Diff 与产物预览抽屉
// ============================================================================

window.TerminalWorkspace = (() => {
  const STORE = {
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
    bg: "#141416",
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
  const GIT_REFRESH_TTL_MS = 4500;
  const LIVE_GIT_POLL_MS = 15000;
  // 连续窗口尺寸变化时整体合并防抖（略长于 TUI resize 重绘周期，避免拖窗停顿叠加两次 ConPTY 重绘）
  const RESIZE_SETTLE_MS = 200;
  const MAX_FIND_HITS = 2000;
  const INTERACTIVE_RESIZE_BODY_CLASSES = [
    "col-resizing",
    "tw-resizing-h",
    "tw-resizing-v",
    "terminal-row-resizing",
    "sshw-resizing",
  ];
  const AGENT_VIEWPORT_INSPECT_MS = 140;
  const AGY_LOG_SETTLE_MS = 180;
  const AGY_RESIZE_PULSE_MS = 100;
  const FLOW_ACK_THRESHOLD = 16 * 1024;
  const FLOW_ACK_FLUSH_MS = 40;
  const MAX_XTERM_SNAPSHOT_LINES = 400;
  const MAX_LINK_ROWS = 40;
  const MEDIA_SCAN_MS = 260;
  const MAX_DETECTED_IMAGES = 6;
  const MAX_DETECTED_OUTPUTS = 60;
  const MAX_MEDIA_CANDIDATES = 300;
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
    swarm: '<svg viewBox="0 0 16 16" aria-hidden="true"><polygon points="8,1.8 11.2,3.6 11.2,7.2 8,9 4.8,7.2 4.8,3.6" stroke-linejoin="round"/><polygon points="4.8,7.2 8,9 8,12.6 4.8,14.4 1.6,12.6 1.6,9" stroke-linejoin="round"/><polygon points="11.2,7.2 14.4,9 14.4,12.6 11.2,14.4 8,12.6 8,9" stroke-linejoin="round"/></svg>',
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
  let lastAppliedFontFamily = "";
  let openContextSeq = 0;
  let initialTabPromise = null;

  let tabSeq = 0;
  let paneSeq = 0;
  const tabs = []; // [{ id, title, customTitle, tree, activePaneId }]
  let activeTabId = null;
  const panes = new Map(); // paneId -> pane
  const panesByLocalSession = new Map();
  const panesBySshSession = new Map();
  const pendingLocalData = new Map();
  const pendingLocalExit = new Map();
  const pendingSshData = new Map();
  const pendingSshExit = new Map();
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
  let rightDrawerTab = ""; // "" | "outputs" | "files" | "changes" | "workflows" | "swarm"
  let outputsFilter = "all"; // "all" | "image" | "file"
  let outputsQuery = "";
  const gitImageThumbs = new Map(); // resolvedLower -> { url, token, mtimeMs, loading }
  let workflowQuery = "";
  let workflowTag = "all";
  let expandedWorkflowId = null;
  let workflowComposerMode = ""; // "" | "new" | "import"
  let profileMenuOpen = false;
  let termTheme = "follow-app";

  // Antigravity 蜂群（Swarm）工作台状态
  let swarmCtrl = null;
  let swarmHostEl = null;
  let swarmMounted = false;
  let swarmSummary = null;
  let swarmWidthManuallyAdjusted = false;
  let lastSwarmContextSig = "";
  let lastSwarmContextTerminalId = "";
  let lastSwarmContextCwd = "";
  const paneSwarmBySession = new Map(); // sessionId -> boundSwarmId

  // Warp 右侧文件浏览器 / 实时文件预览与编辑 / Git Diff 状态
  const gitRequests = new Map(); // 同目录的多个窗格共享正在执行的查询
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

  // 内联历史弹层状态
  let historyPaneId = null;
  let historyItems = [];
  let historyIndex = 0;
  let historyQuery = "";
  let historySeq = 0;

  // 全局搜索 / 命令面板状态（Ctrl+Shift+P 或顶栏搜索框）
  let paletteOpen = false;
  let paletteQuery = "";
  let paletteIndex = 0;
  let paletteItems = [];
  let paletteFileItems = [];
  let paletteFileSeq = 0;

  // 终端右键上下文菜单
  let contextMenuState = null; // { kind: "xterm", paneId, selectedText, selectedFile }

  // 终端命令自动补全模式（auto / manual / off，跟随常规设置并在会话间实时同步）
  let suggestMode = "auto";

  function sessionModelKey() {
    const model = ctx?.state?.session?.model;
    return model ? `${model.provider}/${model.id}` : "";
  }

  function hideAllPaneSuggests() {
    for (const pane of panes.values()) {
      pane.suggest?.hide();
      pane.richSuggest?.hide();
    }
  }

  function setSuggestMode(nextMode) {
    if (nextMode === suggestMode || !["auto", "manual", "off"].includes(nextMode)) return;
    suggestMode = nextMode;
    hideAllPaneSuggests();
  }

  async function applySuggestMode(nextMode) {
    try {
      const result = await api.saveGeneralSettings({ terminalSuggest: nextMode });
      if (!result?.ok) throw new Error(result?.error || "设置保存失败");
    } catch (error) {
      showErrorToast("无法保存终端命令补全设置", String(error.message || error));
      return false;
    }
    window.dispatchEvent(new CustomEvent("pi:terminal-suggest-mode", { detail: nextMode }));
    const labels = { auto: "输入时自动弹出", manual: "仅手动呼出（Ctrl+Shift+Space）", off: "已关闭" };
    toast(`终端命令补全：${labels[nextMode]}`, "info", 1800);
    return true;
  }

  function isMacPlatform() {
    return typeof PiPlatform !== "undefined"
      ? !!PiPlatform.isMac
      : /Macintosh|Mac OS X/i.test(navigator.userAgent || "");
  }

  function isWindowsPlatform() {
    return typeof PiPlatform !== "undefined"
      ? !!PiPlatform.isWindows
      : /Windows/i.test(navigator.userAgent || "");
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
    lastAppliedThemeSig = JSON.stringify(xTheme);
    for (const pane of panes.values()) {
      if (pane.terminal) pane.terminal.options.theme = xTheme;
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

  function currentProjectCwd() {
    const cwd = ctx?.state?.cwd;
    if (cwd && cwd !== ctx?.state?.emptyProjectCwd) return cwd;
    return "";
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

  function highlightFuzzy(text, query) {
    const src = String(text || "");
    const q = String(query || "").trim();
    if (!q) return esc(src);
    const idx = src.toLowerCase().indexOf(q.toLowerCase());
    if (idx < 0) return esc(src);
    return `${esc(src.slice(0, idx))}<mark class="tw-find-hit">${esc(src.slice(idx, idx + q.length))}</mark>${esc(src.slice(idx + q.length))}`;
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
    if (!["", "outputs", "files", "changes", "workflows", "swarm"].includes(rightDrawerTab)) rightDrawerTab = "";
    const savedWidth = Number(readStore(STORE.rightDrawerWidth, "0"));
    rightDrawerWidth = Number.isFinite(savedWidth) && savedWidth >= DRAWER_MIN_WIDTH ? Math.min(DRAWER_MAX_WIDTH, savedWidth) : 0;
    workflowsOpen = rightDrawerTab === "workflows";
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
      `      <button type="button" class="tw-search-pill" id="tw-palette-btn" title="搜索会话、文件、命令或工作流（${esc(formatShortcutHint("Ctrl+Shift+P"))}）">` +
      `        ${ICONS.search}<span>搜索会话、命令、文件…</span><kbd>${esc(formatShortcutHint("Ctrl+Shift+P"))}</kbd>` +
      `      </button>` +
      `    </div>` +
      `    <div class="tw-topbar-right">` +
      `      <button type="button" class="tw-git-pill hidden" id="tw-git-diff-pill" title="查看工作区 Git 改动与 Diff"></button>` +
      `      <button type="button" class="tw-swarm-pill${rightDrawerTab === "swarm" ? " active" : ""}" id="tw-swarm-pill" title="打开/收起 Antigravity 蜂群工作台"><span class="tw-swarm-dot" aria-hidden="true"></span>${ICONS.swarm}<span class="tw-swarm-pill-label">蜂群</span></button>` +
      `      <button type="button" class="tw-tool-btn" id="tw-search-btn" data-tip="查找输出（Ctrl+F）" aria-label="查找输出">${ICONS.search}</button>` +
      `      <button type="button" class="tw-tool-btn" id="tw-history-btn" data-tip="历史命令检索（Ctrl+R）" aria-label="历史命令检索">${ICONS.history}</button>` +
      `      <button type="button" class="tw-tool-btn" id="tw-theme-btn" data-tip="切换终端主题" aria-label="切换终端主题">${ICONS.theme}</button>` +
      `    </div>` +
      `  </header>` +
      `  <div class="tw-body">` +
      `    <aside class="tw-sidebar${sidebarOpen ? "" : " hidden"}" id="tw-sidebar" aria-label="终端会话标签栏">` +
      `      <div class="tw-sidebar-head">` +
      `        <div class="tw-sidebar-search">${ICONS.search}<input type="search" id="tw-tab-search" placeholder="搜索标签页…" autocomplete="off" spellcheck="false" /></div>` +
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

    window.addEventListener("pi:terminal-suggest-mode", (event) => setSuggestMode(event.detail));

    if (typeof api.onTerminalData === "function") {
      api.onTerminalData(({ id, data }) => {
        if (typeof id !== "string" || typeof data !== "string" || !data) return;
        const pane = panesByLocalSession.get(id);
        if (pane) {
          onPaneData(pane, data);
        } else if (pendingLocalData.has(id) || creatingLocalCount > 0) {
          const prev = pendingLocalData.get(id) || "";
          const combined = prev + data;
          // 注意：此处 session 尚未归属到 TerminalWorkspace（可能属于 TerminalPanel），不得替未知 session 发送 terminalAck
          pendingLocalData.set(id, combined.length > 65536 ? combined.slice(-65536) : combined);
          if (!prev) setTimeout(() => pendingLocalData.delete(id), 5000);
        }
      });
    }

    if (typeof api.onTerminalExit === "function") {
      api.onTerminalExit(({ id, exitCode, signal }) => {
        if (typeof id !== "string") return;
        const pane = panesByLocalSession.get(id);
        if (pane) {
          markPaneExited(pane, { exitCode, signal });
        } else if (creatingLocalCount > 0 || pendingLocalData.has(id)) {
          pendingLocalExit.set(id, { exitCode, signal });
          setTimeout(() => pendingLocalExit.delete(id), 5000);
        }
      });
    }

    if (typeof api.onSshShellData === "function") {
      api.onSshShellData(({ id, data }) => {
        if (typeof id !== "string" || typeof data !== "string" || !data) return;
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
        if (typeof id !== "string") return;
        const pane = panesBySshSession.get(id);
        if (pane) {
          markPaneExited(pane, { exitCode: code, signal, reason });
        } else if (creatingSshCount > 0 || pendingSshData.has(id)) {
          pendingSshExit.set(id, { exitCode: code, signal, reason });
          setTimeout(() => pendingSshExit.delete(id), 5000);
        }
      });
    }

    if (typeof api.onSshChanged === "function") {
      api.onSshChanged(() => { refreshSshConnections(); });
    }

    let themeSyncQueued = false;
    new MutationObserver((records) => {
      // 侧边栏拖拽改写 documentElement.--sidebar-w 时跳过，避免逐帧触发 getComputedStyle 导致布局抖动
      if (document.body?.classList.contains("col-resizing") && records.every((r) => r.attributeName === "style")) return;
      if (themeSyncQueued) return;
      themeSyncQueued = true;
      requestAnimationFrame(() => {
        themeSyncQueued = false;
        const theme = xtermTheme();
        const fontFamily = cssVar("--mono", "Consolas, 'Cascadia Code', monospace");
        const sig = JSON.stringify(theme);
        const themeChanged = sig !== lastAppliedThemeSig;
        const fontChanged = fontFamily !== lastAppliedFontFamily;
        if (!themeChanged && !fontChanged) return;
        lastAppliedThemeSig = sig;
        lastAppliedFontFamily = fontFamily;
        for (const pane of panes.values()) {
          if (!pane.terminal) continue;
          if (themeChanged) pane.terminal.options.theme = theme;
          if (fontChanged) pane.terminal.options.fontFamily = fontFamily;
        }
        if (themeChanged) filePreviewCtrl?.syncTheme();
        if (fontChanged && visible) scheduleFitAll({ immediate: true });
      });
    }).observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "data-immersive", "style"] });

    window.addEventListener("resize", () => {
      if (visible) scheduleFitAll();
    });
    window.addEventListener("pi:layout-resize-commit", () => {
      if (visible) scheduleFitAll({ immediate: true });
    });
    window.addEventListener("beforeunload", () => {
      if (swarmCtrl && typeof swarmCtrl.dispose === "function") swarmCtrl.dispose();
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

    root.querySelector("#tw-swarm-pill")?.addEventListener("click", () => {
      openRightDrawer(rightDrawerTab === "swarm" ? "" : "swarm");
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
          if (rightDrawerTab === "swarm") swarmWidthManuallyAdjusted = true;
          drawer.style.width = `${nextW}px`;
        };
        const onUp = () => {
          window.removeEventListener("mousemove", onMove);
          window.removeEventListener("mouseup", onUp);
          window.removeEventListener("blur", onUp);
          document.body.classList.remove("tw-resizing-h");
          drawerResizer.classList.remove("active");
          if (rightDrawerWidth >= DRAWER_MIN_WIDTH) writeStore(STORE.rightDrawerWidth, String(rightDrawerWidth));
          scheduleFitAll({ immediate: true });
        };
        window.addEventListener("mousemove", onMove);
        window.addEventListener("mouseup", onUp);
        window.addEventListener("blur", onUp);
      });
      drawerResizer.addEventListener("dblclick", () => {
        rightDrawerWidth = 0;
        swarmWidthManuallyAdjusted = false;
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
        return;
      }
      const swarmBtn = event.target.closest("[data-tw-swarm-launch]");
      if (swarmBtn) {
        closeProfileMenu();
        openSwarmLauncher();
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
      if (!visible || event.defaultPrevented) return;
      if (contextMenuState && event.key === "Escape") {
        event.preventDefault();
        closeContextMenu();
        return;
      }
      if (paletteOpen) return;
      if (event.target?.closest?.(".tw-tab-rename")) return;
      const inXterm = !!event.target?.closest?.(".xterm");
      const inTextInput = !inXterm && !!event.target?.closest?.("input, textarea, [contenteditable='true'], .cm-editor");
      const mod = event.ctrlKey || event.metaKey;
      const low = event.key.toLowerCase();

      if (mod && event.shiftKey && !event.altKey && low === "p") {
        event.preventDefault();
        openCommandPalette();
      } else if (inTextInput) {
        return;
      } else if (mod && !event.shiftKey && !event.altKey && low === "g") {
        const pane = activePane();
        if (pane) {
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
    const themeBtn = root.querySelector("#tw-theme-btn");
    if (themeBtn) {
      themeBtn.title = `终端主题：${TERM_THEMES[termTheme]?.label || termTheme}（点击切换）`;
    }
    const wfBtn = root.querySelector("#tw-workflows-btn");
    if (wfBtn) {
      wfBtn.classList.toggle("active", rightDrawerTab === "workflows");
    }
    syncTopGitPill(pane);
    syncTopSwarmPill();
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

  function gitFileStatusMeta(file) {
    if (file?.untracked) return { key: "untracked", cls: "u", glyph: "?", label: "未跟踪" };
    const raw = String(file?.status || "").trim().toLowerCase();
    if (raw === "untracked" || raw === "?") return { key: "untracked", cls: "u", glyph: "?", label: "未跟踪" };
    if (raw === "added" || raw === "a" || raw === "c") return { key: "added", cls: "a", glyph: "A", label: "新增" };
    if (raw === "deleted" || raw === "d") return { key: "deleted", cls: "d", glyph: "D", label: "删除" };
    if (raw === "renamed" || raw === "r") return { key: "renamed", cls: "r", glyph: "R", label: "重命名" };
    if (raw === "conflict" || raw === "u") return { key: "conflict", cls: "c", glyph: "U", label: "冲突" };
    return { key: "modified", cls: "m", glyph: "M", label: "修改" };
  }

  function gitStatsSignature(stats) {
    if (!stats || !stats.ok) return "none";
    const fileSig = Array.isArray(stats.files)
      ? stats.files.map((f) => `${f.path}:${f.status || ""}:${f.untracked ? 1 : 0}:${f.add || 0}:${f.del || 0}`).join("|")
      : "";
    return `${stats.branch || ""}|${stats.root || ""}|${stats.fileCount || 0}|${stats.add || 0}|${stats.del || 0}|${fileSig}`;
  }

  function buildGitStats(cwd, res) {
    const files = res?.ok && Array.isArray(res.files) ? res.files : [];
    const stats = {
      ts: Date.now(), ok: !!res?.ok, branch: res?.branch || "", root: res?.root || cwd,
      fileCount: files.length, add: 0, del: 0, files,
    };
    for (const f of files) {
      stats.add += Number(f.add) || 0;
      stats.del += Number(f.del) || 0;
    }
    stats.signature = gitStatsSignature(stats);
    return stats;
  }

  function applyGitStats(pane, stats) {
    const changed = pane.gitStats?.signature !== stats.signature;
    pane.gitStats = stats;
    if (!changed) return;
    if (stats.ok) pane.stream.gitBranch = stats.branch;
    updatePaneMeta(pane);
    if (activePane() !== pane) return;
    const viewingChangesList = rightDrawerTab === "changes" && !changesPreview;
    const viewingOutputsList = rightDrawerTab === "outputs" && !isShowingFilePreview();
    if (viewingChangesList || viewingOutputsList) renderRightDrawer();
  }

  async function refreshGitStats(pane, { force = false } = {}) {
    if (!pane || pane.disposed || pane.kind !== "local" || !api?.gitWorkspaceChanges) return;
    const cwd = pane.stream?.cwd || currentProjectCwd();
    if (!cwd) return;
    if (gitRequests.has(cwd)) return gitRequests.get(cwd);
    if (!force) {
      const recent = Date.now() - GIT_REFRESH_TTL_MS;
      if (pane.gitStats?.ts > recent) return;
      for (const other of panes.values()) {
        if (other.stream.cwd === cwd && other.gitStats?.ts > recent) return applyGitStats(pane, other.gitStats);
      }
    }
    const request = api.gitWorkspaceChanges(cwd).catch((error) => {
      console.warn("终端 Git 状态查询失败", error);
      return null;
    });
    gitRequests.set(cwd, request);
    try {
      const res = await request;
      if (gitRequests.get(cwd) !== request) return;
      const stats = buildGitStats(cwd, res);
      for (const target of panes.values()) {
        if (target.kind === "local" && (target.stream.cwd || currentProjectCwd()) === cwd) applyGitStats(target, stats);
      }
    } finally {
      if (gitRequests.get(cwd) === request) gitRequests.delete(cwd);
    }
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
          `<span class="tw-menu-copy"><strong>${esc(p.label)}</strong><span>${p.supportsIntegration ? "Shell 集成 · OSC 133" : "基础终端"}</span></span>` +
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

    const swarmRows =
      `<div class="tw-menu-divider"></div>` +
      `<div class="tw-menu-caption">Antigravity 蜂群</div>` +
      `<button type="button" class="tw-menu-item" role="menuitem" data-tw-swarm-launch="1">` +
      `<span class="tw-menu-icon">${ICONS.swarm}</span>` +
      `<span class="tw-menu-copy"><strong>新建 Antigravity 蜂群</strong><span>可视化配置模型、模板并启动 /swarm</span></span>` +
      `<span class="tw-menu-badge tw-badge-swarm">蜂群</span>` +
      `</button>`;

    menu.innerHTML =
      `<div class="tw-menu-caption">本地 Shell（Shift 点击可分屏打开）</div>` +
      localRows +
      sshRows +
      swarmRows;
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
    if (options.prefillCommand) {
      insertTextIntoTerminal(pane, options.prefillCommand);
    }
    return tab;
  }

  function activateTab(tabId) {
    const tab = tabs.find((t) => t.id === tabId);
    if (!tab) return;
    const alreadyActive = activeTabId === tab.id;
    const canvas = panel()?.querySelector("#tw-canvas");
    activeTabId = tab.id;
    hideAllPaneSuggests();
    closeInlineHistory(false);
    closeContextMenu();
    if (alreadyActive && canvas && canvas.childElementCount > 0) {
      const pane = activePane();
      if (pane && !renamingTabId) focusPane(pane);
      return;
    }
    renderActiveLayout();
    if (rightDrawerTab === "workflows") refreshWorkflows();
  }

  function syncPaneDrawer() {
    changesPreview = null;
    if (rightDrawerTab === "files") ensureExplorerLoaded();
    if (rightDrawerTab && rightDrawerTab !== "workflows" && rightDrawerTab !== "swarm" && !isShowingFilePreview()) renderRightDrawer();
    syncSwarmContext();
  }

  function renderActiveLayout() {
    renderTabs();
    renderCanvas();
    syncTopToolbarState();
    scheduleFitAll({ immediate: true });
    const pane = activePane();
    if (!pane) {
      syncSwarmContext();
      return;
    }
    refreshGitStats(pane);
    flushDeferredPaneMediaScan(pane);
    syncPaneDrawer();
    if (!renamingTabId) focusPane(pane);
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
    if (activeTabId !== tabId) {
      renderTabs();
      return;
    }
    activeTabId = null;
    const next = tabs[Math.min(idx, tabs.length - 1)];
    if (next) return activateTab(next.id);
    renderActiveLayout();
    if (!tabs.length && visible) {
      createTab({ profileId: readStore(STORE.defaultProfile, "") || defaultProfileId });
    }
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
    // 异步创建/连接期间原标签页可能已被关闭，及时回收避免僵尸 PTY/SSH 进程泄漏
    if (!tabs.includes(tab) || current.disposed) {
      disposePane(nextPane.id);
      return null;
    }
    tab.tree = TerminalBlocks.layout.splitLeaf(tab.tree, current.id, direction, nextPane.id, nextPane.sessionId);
    tab.activePaneId = nextPane.id;
    if (tab === activeTab()) renderActiveLayout();
    else renderTabs();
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
    renderActiveLayout();
  }

  function agentCommandForBlock(block) {
    const cmd = block?.command?.trim() || "";
    if (cmd && TerminalBlocks.isAgentCommand(cmd)) return cmd;
    const execCmd = block?.execCommand?.trim() || "";
    if (execCmd && TerminalBlocks.isAgentCommand(execCmd)) return execCmd;
    return "";
  }

  function isPaneLive(pane) {
    if (!pane || pane.exited) return false;
    const activeBlock = pane.stream?.activeBlock;
    if (!activeBlock || activeBlock.status !== "running") return false;
    if (agentCommandForBlock(activeBlock)) {
      return !!(pane.agentActivity && pane.agentActivity.isBusy());
    }
    return true;
  }

  // Agent 等待输入时也会显示为空闲。只有 Shell 已回到空提示符，输入栏才代表一条独立命令。
  function richShellContext(pane) {
    if (!pane.richInputOpen || pane.exited || pane.stream.phase !== "input") return null;
    const input = pane.tracker?.readInput();
    if (!input?.atWordEnd || input.text) return null;
    const { cwd, path, histfile, marker } = pane.tracker.state;
    return { active: true, cwd: cwd || pane.stream.cwd, path, histfile, marker };
  }

  function clearAgentActivity(pane) {
    if (!pane) return;
    pane.agyScreenWatch?.dispose();
    pane.agyScreenWatch = null;
    clearTimeout(pane.agentIdleTimer);
    pane.agentIdleTimer = 0;
    clearTimeout(pane.agentViewportTimer);
    pane.agentViewportTimer = 0;
    pane.agentLastDataAt = 0;
    pane.dirSwitchWatchUntil = 0;
    pane.lastAgentDirConfirmSig = "";
    pane.agentActivity = null;
  }

  function knownProjectPaths() {
    return Array.isArray(ctx?.state?.projects)
      ? ctx.state.projects.filter((p) => typeof p === "string" && p.trim())
      : [];
  }

  function formatCdCommandForPane(pane, dir) {
    const target = String(dir || "").trim();
    if (!target) return "";
    const shellKind = String(pane?.integration || pane?.stream?.shell || "").toLowerCase();
    if (shellKind.includes("powershell") || shellKind.includes("pwsh")) {
      return `Set-Location -LiteralPath '${target.replace(/'/g, "''")}'`;
    }
    if (/\bcmd\b|command prompt/i.test(shellKind)) {
      return `cd /d "${target.replace(/"/g, '""')}"`;
    }
    return `cd -- '${target.replace(/'/g, "'\\''")}'`;
  }

  function applySyncedPaneCwd(pane, resolvedDir, { fromAgent = false, notify = true } = {}) {
    if (!pane || pane.disposed || pane.exited || pane.kind !== "local" || !resolvedDir) return false;
    const current = pane.stream?.cwd || "";
    if (normPathKey(resolvedDir) === normPathKey(current)) {
      if (fromAgent) pane.syncedAgentCwd = resolvedDir;
      return false;
    }
    if (fromAgent) pane.syncedAgentCwd = resolvedDir;
    const changed = typeof pane.stream?.setCwd === "function"
      ? pane.stream.setCwd(resolvedDir)
      : false;
    if (changed && notify && pane === activePane() && ctx?.toast) {
      ctx.toast(`终端工作目录已同步至 ${shortDir(resolvedDir)}`, "info", 2400);
    }
    return changed;
  }

  async function resolveAndSyncPaneDir(pane, candidates, { fromAgent = true, notify = true } = {}) {
    if (!pane || pane.disposed || pane.exited || pane.kind !== "local") return "";
    if (!api || typeof api.terminalResolveDirectory !== "function") return "";
    if (!Array.isArray(candidates) || !candidates.length) return "";
    const seq = (pane.dirSwitchSeq || 0) + 1;
    pane.dirSwitchSeq = seq;
    let res;
    try {
      res = await api.terminalResolveDirectory(pane.sessionId, {
        candidates,
        cwd: pane.stream?.cwd || currentProjectCwd(),
        projects: knownProjectPaths(),
        syncSession: true,
      });
    } catch {
      return "";
    }
    if (pane.disposed || pane.exited || pane.dirSwitchSeq !== seq) return "";
    if (!res || !res.ok || !res.cwd) return "";
    applySyncedPaneCwd(pane, res.cwd, { fromAgent, notify });
    return res.cwd;
  }

  function inspectAgentPromptForDirSwitch(pane, promptText) {
    if (!pane || pane.disposed || pane.exited || pane.kind !== "local") return;
    if (typeof TerminalBlocks?.extractNaturalLanguageDirSwitch !== "function") return;
    const hit = TerminalBlocks.extractNaturalLanguageDirSwitch(promptText, knownProjectPaths());
    if (!hit || !hit.intent) return;
    pane.dirSwitchWatchUntil = Date.now() + 90_000;
    if (hit.candidates && hit.candidates.length) {
      resolveAndSyncPaneDir(pane, hit.candidates, { fromAgent: true, notify: true }).catch(() => {});
    }
  }

  function inspectAgentViewportForDirSwitch(pane, lines) {
    if (!pane || pane.disposed || pane.exited || pane.kind !== "local") return;
    if (typeof TerminalBlocks?.extractAgentDirSwitchConfirmation !== "function") return;
    const candidates = TerminalBlocks.extractAgentDirSwitchConfirmation(lines, knownProjectPaths());
    if (!candidates.length) return;
    const sig = candidates.join("|");
    if (sig === pane.lastAgentDirConfirmSig) return;
    pane.lastAgentDirConfirmSig = sig;
    resolveAndSyncPaneDir(pane, candidates, { fromAgent: true, notify: true }).catch(() => {});
  }

  function schedulePostAgentShellCd(pane, targetDir) {
    if (!pane || pane.disposed || pane.exited || pane.kind !== "local" || !targetDir) return;
    clearTimeout(pane.pendingShellCdTimer);
    pane.pendingShellCdTimer = setTimeout(() => {
      pane.pendingShellCdTimer = 0;
      if (pane.disposed || pane.exited || isPaneLive(pane)) return;
      if (normPathKey(pane.stream?.cwd || "") === normPathKey(targetDir)) return;
      const cdCmd = formatCdCommandForPane(pane, targetDir);
      if (cdCmd) executeShellCommand(pane, cdCmd);
    }, 140);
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
      const lines = captureAgentViewportLines(pane, 28);
      pane.agentActivity.onViewportSnapshot(lines.slice(-18));
      inspectAgentViewportForDirSwitch(pane, lines);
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
      const lines = captureAgentViewportLines(pane, 28);
      pane.agentActivity.onViewportSnapshot(lines.slice(-18));
      inspectAgentViewportForDirSwitch(pane, lines);
      scheduleAgentIdleCheck(pane);
      if (pane.agentLastDataAt && Date.now() - pane.agentLastDataAt < 60) {
        scheduleAgentViewportInspect(pane);
      }
    }, AGENT_VIEWPORT_INSPECT_MS);
  }

  async function summarizePaneTitle(pane, block, request) {
    if (pane.kind !== "local" || tabs.find((tab) => tab.id === pane.tabId)?.customTitle) return;
    const model = ctx.state.session?.model;
    const sessionModel = model ? `${model.provider}/${model.id}` : "";
    // Codex 复用已登录的同名模型，避免启动带工具的 codex exec。
    const codex = request.agent === "codex" && ctx.state.models?.find((m) => m.provider === "openai-codex" && m.id === request.model);
    const target = codex ? { agent: "pi", model: `${codex.provider}/${codex.id}`, task: request.task } : request;
    const result = await api.terminalAiTitle(pane.sessionId, { ...target, sessionModel });
    if (pane.disposed || pane.exited || pane.stream.blocks.at(-1) !== block) return;
    if (!result.ok) {
      if (result.error) console.warn("终端标题生成失败", result.error);
      return;
    }
    block.promptTitle = result.title;
    renderTabs();
  }

  // agy 全屏用 DEC 2026 包裹差量更新。共享控制台的进程在帧外换行会滚走底栏，
  // xterm.refresh() 只会重画已损坏的缓冲区，需要让 agy 本身重新输出完整画面。
  function watchAgyScreen(pane) {
    const term = pane.terminal;
    let timer = 0;
    // 切换屏幕也会产生 scroll；正常启动或程序自行整屏重绘时取消待处理的恢复。
    const clear = term.parser.registerCsiHandler({ final: "J" }, ([mode]) => {
      if (mode === 2) clearTimeout(timer);
      return false;
    });
    const scroll = term.onScroll(() => {
      const buf = term.buffer.active;
      if (buf.type !== "alternate" || buf.cursorY !== term.rows - 1) return;
      if (term.modes.synchronizedOutputMode || pane.resizeTimer) return;
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (term.buffer.active.type !== "alternate" || pane.resizeHold?.isActive()) return;
        // 只临时减少 PTY 一行，不改变列宽。实际布局变化会通过 syncPtyDimensions 接管恢复。
        pane.resizeTimer = setTimeout(() => syncPtyDimensions(pane, term.cols, term.rows), AGY_RESIZE_PULSE_MS);
        sendPtyResizeNow(pane, term.cols, term.rows - 1);
      }, AGY_LOG_SETTLE_MS);
    });
    return {
      dispose() {
        scroll.dispose();
        clear.dispose();
        clearTimeout(timer);
        if (pane.resizeTimer && !pane.exited) syncPtyDimensions(pane, term.cols, term.rows);
      },
    };
  }

  function startAgentActivityForBlock(pane, block) {
    clearAgentActivity(pane);
    const cmd = agentCommandForBlock(block);
    if (!cmd) return;
    if (pane.windowsPty?.backend === "conpty" && TerminalBlocks.commandHead(cmd).base === "agy") {
      pane.agyScreenWatch = watchAgyScreen(pane);
    }
    pane.agentActivity = TerminalBlocks.createAgentActivityTracker({
      command: cmd,
      onPromptTitle: (title, request) => {
        block.promptTitle = title;
        renderTabs();
        summarizePaneTitle(pane, block, request).catch((error) => console.warn("终端标题请求失败", error));
      },
      onPromptSubmit: (promptText) => {
        inspectAgentPromptForDirSwitch(pane, promptText);
      },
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
    const isAgent = !!agentCommandForBlock(runningBlock);
    const branch = primary?.stream?.gitBranch || primary?.gitStats?.branch || "";
    const folder = primary?.stream?.cwd
      ? (String(primary.stream.cwd).replace(/[\\/]+$/, "").split(/[\\/]/).pop() || "~")
      : "";
    const defaultTitle = primary?.kind === "ssh"
      ? primary.title
      : primary?.stream?.autoTitle || folder || primary?.title || tab.title || "终端";
    const title = tab.customTitle || defaultTitle;
    const hasSwarm = paneObjs.some((p) => isPaneBoundToActiveSwarm(p));
    const hasSwarmAlert = hasSwarm && (swarmSummary?.alertCount || 0) > 0;
    return { paneObjs, primary, anyRunning, anyLive, anySsh, isAgent, hasSwarm, hasSwarmAlert, branch, folder, defaultTitle, title };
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
      `    <span class="tw-swarm-badge hidden" title="Antigravity 蜂群运行中"><span class="tw-swarm-badge-dot" aria-hidden="true"></span>蜂群</span>` +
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
      const tip = `${info.title}（双击重命名，清空恢复自动命名）`;
      if (titleEl.title !== tip) titleEl.title = tip;
    }

    const runningEl = node.querySelector(".tw-tab-running");
    if (runningEl) runningEl.classList.toggle("hidden", !info.anyRunning);

    const swarmEl = node.querySelector(".tw-swarm-badge");
    if (swarmEl) {
      swarmEl.classList.toggle("hidden", !info.hasSwarm);
      swarmEl.classList.toggle("is-alert", !!info.hasSwarmAlert);
    }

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
    let shellLabel = "终端";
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
      shellLabel = res.shell || "终端";
      profileId = res.profileId || profileId;
      integration = res.integration || "";
      if (integration) setSuggestMode(res.suggest);
      windowsPty = res.windowsPty || null;
      if (res.runtimeLabel) options._runtimeLabel = res.runtimeLabel;
      if (!pendingLocalData.has(sessionId)) pendingLocalData.set(sessionId, "");
    }

    const el = document.createElement("div");
    el.className = "tw-pane";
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
      `  <div class="tw-search-input-wrap">${ICONS.search}<input type="search" class="tw-search-input" data-pane-search-input placeholder="查找终端输出（Enter 下一个 · Shift+Enter 上一个）" /></div>` +
      `  <span class="tw-search-count" data-pane-search-count></span>` +
      `  <button type="button" class="tw-mini-btn" data-pane-action="find-prev" title="上一处 (Shift+Enter)">↑</button>` +
      `  <button type="button" class="tw-mini-btn" data-pane-action="find-next" title="下一处 (Enter)">↓</button>` +
      `  <button type="button" class="tw-mini-btn" data-pane-action="close-search" aria-label="关闭查找">${ICONS.close}</button>` +
      `</div>` +
      `<div class="tw-pane-body">` +
      `  <div class="tw-xterm-host" data-pane-xterm-host></div>` +
      `  <div class="tw-inline-hist hidden" data-pane-inline-hist role="dialog" aria-label="历史命令检索"></div>` +
      `  <div class="tw-rich-input hidden" data-pane-rich-input>` +
      `    <div class="tw-rich-input-head">` +
      `      <span>${ICONS.richInput} 多行输入 · 向运行中的终端发送多行文本</span>` +
      `      <div class="tw-rich-input-actions">` +
      `        <button type="button" class="tw-dock-pill primary" data-pane-action="rich-send">发送 (Enter)</button>` +
      `        <button type="button" class="tw-dock-pill" data-pane-action="toggle-rich-input">收起 (${esc(formatShortcutHint("Ctrl+G"))})</button>` +
      `      </div>` +
      `    </div>` +
      `    <textarea class="tw-rich-textarea" data-pane-rich-textarea rows="3" placeholder="输入中文或长段多行指令，Enter 直接发送至当前终端，Shift+Enter 换行…"></textarea>` +
      `  </div>` +
      `</div>` +
      `<div class="tw-media-strip hidden" data-pane-media-strip aria-label="终端检测到的图片"></div>` +
      `<footer class="tw-pane-footer" data-pane-footer>` +
      `  <div class="tw-footer-left">` +
      `    <button type="button" class="tw-footer-btn tw-footer-icon" data-pane-action="split-h" title="向右分屏（${esc(formatShortcutHint("Alt+Shift+D"))}）">${ICONS.plus}</button>` +
      `    <button type="button" class="tw-footer-btn tw-footer-git hidden" data-pane-action="toggle-changes" data-pane-footer-git title="查看当前仓库改动与 Diff"></button>` +
      `    <button type="button" class="tw-footer-btn" data-pane-action="toggle-outputs" data-pane-footer-outputs title="查看终端生成的图片与文件产物">${ICONS.grid}<span>产物</span></button>` +
      `    <button type="button" class="tw-footer-btn" data-pane-action="toggle-explorer" data-pane-footer-explorer title="切换侧边文件浏览器">${ICONS.fileTree}<span>文件</span></button>` +
      `    <button type="button" class="tw-footer-btn tw-footer-swarm" data-pane-action="toggle-swarm" data-pane-footer-swarm title="打开/收起 Antigravity 蜂群工作台">${ICONS.swarm}<span>蜂群</span></button>` +
      `    <button type="button" class="tw-footer-btn tw-footer-swarm-tui hidden" data-pane-action="swarm-tui-board" data-pane-footer-swarm-tui title="在当前终端打开原版 TUI Swarm Board（Alt+S）"><span>TUI 看板</span><kbd>${esc(formatShortcutHint("Alt+S"))}</kbd></button>` +
      `    <button type="button" class="tw-footer-btn" data-pane-action="toggle-rich-input" data-pane-footer-rich title="切换多行输入栏（${esc(formatShortcutHint("Ctrl+G"))}）">${ICONS.richInput}<span>多行输入</span><kbd>${esc(formatShortcutHint("Ctrl+G"))}</kbd></button>` +
      `    <button type="button" class="tw-footer-btn danger hidden" data-pane-action="interrupt" data-pane-footer-stop title="中断当前进程（Ctrl+C）">${ICONS.stop}<span>Ctrl+C</span></button>` +
      `  </div>` +
      `  <div class="tw-footer-right">` +
      `    <button type="button" class="tw-footer-btn tw-footer-cwd" data-pane-action="pick-cwd" data-pane-footer-cwd title="${esc(cwd)}">${ICONS.folder}<span>${esc(cwd || "~")}</span></button>` +
      `    <button type="button" class="tw-footer-btn tw-footer-branch hidden" data-pane-action="toggle-changes" data-pane-footer-branch></button>` +
      `  </div>` +
      `</footer>`;

    let pane = null;
    const fitAddon = new FitAddon.FitAddon();
    const oscLinkHandler = typeof TerminalXterm !== "undefined" && typeof TerminalXterm.createOscLinkHandler === "function"
      ? TerminalXterm.createOscLinkHandler({
        getTerminal: () => pane?.terminal || null,
        getCwd: () => pane?.stream?.cwd || currentProjectCwd(),
        onOpenUrl: (url) => openExternalUrl(url),
        onOpenFile: (filePath, line, baseCwd, opts) => openOutputFileLink(filePath, line, baseCwd, opts),
        hover: {
          show: (...args) => pane?.linkHover?.show?.(...args),
          hide: () => pane?.linkHover?.hide?.(),
        },
      })
      : {
        allowNonHttpProtocols: true,
        activate: (event, uri) => openTerminalUri(uri, pane, event),
      };
    const terminal = new Terminal({
      cols: initDims.cols,
      rows: initDims.rows,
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
      linkHandler: oscLinkHandler,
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
      gitRefreshQueued: false,
      lastCwd: cwd,
      title: isSsh ? sshMeta.name : `${shellLabel} · ${shortDir(cwd).split("/").pop() || "~"}`,
      el,
      terminal,
      fitAddon,
      windowsPty,
      scrollGuard: null,
      resizeHold: null,
      linkHover: null,
      tracker: null,
      suggest: null,
      richSuggest: null,
      xtermOpened: false,
      hasFittedOnce: false,
      stream: null,
      agentActivity: null,
      agyScreenWatch: null,
      agentIdleTimer: 0,
      agentViewportTimer: 0,
      agentLastDataAt: 0,
      dirSwitchSeq: 0,
      dirSwitchWatchUntil: 0,
      lastAgentDirConfirmSig: "",
      syncedAgentCwd: "",
      pendingShellCdTimer: 0,
      richInputOpen: false,
      exited: false,
      disposed: false,
      exitNote: "",
      searchOpen: false,
      searchQuery: "",
      findHits: [],
      findIndex: -1,
      findDirty: false,
      localHistory: [],
      idleTimer: 0,
      pendingAckBytes: 0,
      ackTimer: 0,
      resizeTimer: 0,
      savedScrollLine: null,
      savedAtBottom: true,
      lastCols: initDims.cols,
      lastRows: initDims.rows,
      suppressCtrlCRepeat: false,
      detectedOutputs: [], // [{ resolved, name, relPath, kind, ext, url, token, size, mtimeMs, detectedAt, source }]
      detectedImages: [], // [{ resolved, name, url, token, mtimeMs }]（底部快捷缩略条展示子集）
      mediaScanBuf: "",
      mediaScanTimer: 0,
      mediaScanDeferred: false,
      mediaSeenCandidates: new Map(),
      mediaDismissedPaths: new Set(),
      outputClearedPaths: new Set(),
    };

    if (typeof TerminalXterm !== "undefined") {
      if (typeof TerminalXterm.attachScrollGuard === "function") {
        pane.scrollGuard = TerminalXterm.attachScrollGuard(terminal);
      }
      if (typeof TerminalXterm.createLinkHoverController === "function") {
        pane.linkHover = TerminalXterm.createLinkHoverController(terminal);
      }
      if (typeof TerminalXterm.createConptyResizeHold === "function") {
        pane.resizeHold = TerminalXterm.createConptyResizeHold({
          write: (chunk, ackBytes) => writePaneXterm(pane, chunk, ackBytes),
          onAck: (ackBytes) => queuePaneAck(pane, ackBytes),
        });
      }
    }

    terminal.registerLinkProvider({ provideLinks: (line, cb) => cb(findTerminalLinks(terminal, line, pane)) });

    pane.stream = new TerminalBlocks.TerminalBlockStream({
      cwd,
      shell: shellLabel,
      cols: initDims.cols,
      screenRows: initDims.rows,
      hasIntegration: !!integration,
      onUpdate: (ev) => handleStreamUpdate(pane, ev),
      onMeta: () => updatePaneMeta(pane),
    });
    pane.stream.setLivePassthrough(true);
    if (!isSsh && integration && typeof TerminalPrompt !== "undefined" && typeof TerminalPrompt.createTracker === "function") {
      pane.tracker = TerminalPrompt.createTracker(terminal);
    }

    terminal.onData((data) => {
      if (pane.exited) return;
      if (pane.windowsPty && TerminalXterm.isStalePowerShellReport(data, pane.integration, pane.stream.phase)) return;
      pane.suggest?.onUserInput(data);
      sendPtyInput(pane, data);
    });
    terminal.attachCustomKeyEventHandler((event) => handleXtermKeyEvent(pane, event));
    const invalidateFind = () => { if (pane.searchOpen) pane.findDirty = true; };
    terminal.onWriteParsed?.(invalidateFind);
    terminal.onResize?.(invalidateFind);

    bindPaneEvents(pane);
    panes.set(paneId, pane);
    if (isSsh) panesBySshSession.set(sessionId, pane);
    else panesByLocalSession.set(sessionId, pane);

    const earlyMap = isSsh ? pendingSshData : pendingLocalData;
    const earlyData = earlyMap.get(sessionId);
    earlyMap.delete(sessionId);
    if (earlyData) onPaneData(pane, earlyData);

    const earlyExitMap = isSsh ? pendingSshExit : pendingLocalExit;
    const earlyExit = earlyExitMap.get(sessionId);
    earlyExitMap.delete(sessionId);
    if (earlyExit) markPaneExited(pane, earlyExit);

    updatePaneMeta(pane);
    return pane;
  }

  function bindPaneEvents(pane) {
    const el = pane.el;

    el.addEventListener("mousedown", () => {
      setActivePane(pane.id);
    });

    // 拖拽本地文件/图片到终端窗格：自动粘贴转义后的路径并阻止冒泡到聊天窗口
    let paneDragDepth = 0;
    const dragHasFiles = (event) => !!(event.dataTransfer && [...(event.dataTransfer.types || [])].includes("Files"));
    el.addEventListener("dragenter", (event) => {
      if (!dragHasFiles(event)) return;
      event.preventDefault();
      event.stopPropagation();
      paneDragDepth += 1;
      el.classList.add("is-file-dragover");
    });
    el.addEventListener("dragover", (event) => {
      if (!dragHasFiles(event)) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.dataTransfer) event.dataTransfer.dropEffect = pane.kind === "local" ? "copy" : "none";
    });
    el.addEventListener("dragleave", (event) => {
      if (!dragHasFiles(event)) return;
      event.preventDefault();
      event.stopPropagation();
      paneDragDepth = Math.max(0, paneDragDepth - 1);
      if (!paneDragDepth) el.classList.remove("is-file-dragover");
    });
    el.addEventListener("drop", (event) => {
      if (!dragHasFiles(event)) return;
      event.preventDefault();
      event.stopPropagation();
      paneDragDepth = 0;
      el.classList.remove("is-file-dragover");
      if (pane.exited || pane.kind !== "local" || typeof TerminalClipboard === "undefined") return;
      const entries = TerminalClipboard.collectDataTransferFiles(event.dataTransfer, api);
      if (!entries.length) return;
      const isWindows = isWindowsPlatform();
      TerminalClipboard.extractOrSaveDataTransferFiles(entries, api, { isWindows }).then((paths) => {
        if (pane.exited || !paths.length) return;
        const formatted = TerminalClipboard.formatTerminalPaths(paths, { isWindows });
        if (!formatted) return;
        setActivePane(pane.id);
        pane.terminal?.paste(formatted);
        pane.terminal?.focus();
      }).catch(() => {});
    });

    // 捕获阶段拦截 xterm 原生 paste（如 macOS 顶栏 Edit -> Paste 或系统菜单粘贴），统一走 TerminalClipboard
    const xtermHost = el.querySelector("[data-pane-xterm-host]");
    if (xtermHost) {
      xtermHost.addEventListener("paste", (event) => {
        if (pane.exited || typeof TerminalClipboard === "undefined") return;
        event.preventDefault();
        event.stopPropagation();
        const clipboardSnapshot = TerminalClipboard.snapshotClipboardData(event.clipboardData, api);
        setActivePane(pane.id);
        pasteIntoTerminal(pane, {
          allowCtrlVFallback: true,
          forceCtrlVFallback: false,
          clipboardSnapshot,
        });
      }, true);
    }

    // 右键菜单（xterm 实时终端画布）
    el.addEventListener("contextmenu", (event) => {
      const xtermHost = event.target.closest("[data-pane-xterm-host]");
      if (!xtermHost) return;
      event.preventDefault();
      setActivePane(pane.id);
      openXtermContextMenu(pane, event.clientX, event.clientY);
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
        openOutputFileLink(
          fileLink.dataset.twFile,
          fileLink.dataset.twLine || null,
          pane.stream.cwd,
          { external: isDirectOpenClick(event) },
        );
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
        if (isDirectOpenClick(event)) {
          openOutputFileLink(mediaOpen.dataset.mediaOpen, null, pane.stream.cwd, { external: true });
        } else {
          openFileInDrawer(mediaOpen.dataset.mediaOpen, null, pane.stream.cwd, { drawerTab: "outputs" });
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
        else if (act === "toggle-outputs") {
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
        } else if (act === "toggle-swarm") {
          setActivePane(pane.id);
          openRightDrawer(rightDrawerTab === "swarm" ? "" : "swarm");
        } else if (act === "swarm-tui-board") {
          setActivePane(pane.id);
          triggerSwarmTuiBoard(pane);
        } else if (act === "toggle-changes") {
          openRightDrawer(rightDrawerTab === "changes" ? "" : "changes");
        } else if (act === "toggle-rich-input") {
          toggleRichInput(pane);
        } else if (act === "rich-send") {
          sendRichInput(pane);
        } else if (act === "pick-cwd") {
          pickDirectoryForPane(pane);
        }
      }
    });

    // 窗格查找条监听
    const searchInput = el.querySelector("[data-pane-search-input]");
    searchInput.addEventListener("input", () => {
      pane.searchQuery = searchInput.value;
      refreshFindHits(pane, true);
    });
    searchInput.addEventListener("keydown", (event) => {
      if (event.isComposing) return;
      if (event.key === "Escape") {
        event.preventDefault();
        togglePaneSearch(pane, false);
      } else if (event.key === "Enter") {
        event.preventDefault();
        stepFindHit(pane, event.shiftKey ? -1 : 1);
      }
    });

    // Rich Input（Ctrl+G / Cmd+G）多行输入编辑器监听（支持任意文件、文件夹、虚拟文件、截图粘贴与拖放）
    const richTextarea = el.querySelector("[data-pane-rich-textarea]");
    if (richTextarea) {
      const richBox = el.querySelector("[data-pane-rich-input]");
      if (pane.tracker && richBox) {
        pane.richSuggest = TerminalSuggest.attachTextarea({
          textarea: richTextarea,
          container: richBox,
          sessionId: pane.sessionId,
          api,
          getContext: () => richShellContext(pane),
          getMode: () => suggestMode,
          getSessionModel: sessionModelKey,
        });
      }
      const insertIntoRichTextarea = (text) => {
        const value = String(text || "");
        if (!value) return;
        const start = richTextarea.selectionStart ?? richTextarea.value.length;
        const end = richTextarea.selectionEnd ?? start;
        richTextarea.value = richTextarea.value.slice(0, start) + value + richTextarea.value.slice(end);
        const nextPos = start + value.length;
        richTextarea.setSelectionRange(nextPos, nextPos);
        richTextarea.focus();
        richTextarea.dispatchEvent(new Event("input", { bubbles: true }));
      };
      richTextarea.addEventListener("keydown", (event) => {
        if (event.isComposing) return;
        if (pane.richSuggest && !pane.richSuggest.handleKey(event)) return;
        const mod = event.ctrlKey || event.metaKey;
        if (event.key === "Escape" || (mod && !event.shiftKey && !event.altKey && event.key.toLowerCase() === "g")) {
          event.preventDefault();
          toggleRichInput(pane, false);
        } else if (event.key === "Enter" && !event.shiftKey && !event.altKey) {
          event.preventDefault();
          sendRichInput(pane);
        }
      });
      richTextarea.addEventListener("paste", (event) => {
        if (typeof TerminalClipboard === "undefined") return;
        const cd = event.clipboardData;
        const types = [...((cd && cd.types) || [])];
        const plainText = cd ? (cd.getData("text/plain") || cd.getData("text") || "") : "";
        const html = cd ? (cd.getData("text/html") || "") : "";
        const hasFiles = types.includes("Files") || types.includes("text/uri-list") || Boolean(cd && cd.files && cd.files.length);
        const hasImage = TerminalClipboard.hasDataTransferImage(cd);
        const hasHtmlImg = /<img\b/i.test(html);
        // 纯文本粘贴走原生路径，保持零延迟与浏览器撤销栈
        if (plainText && !hasFiles && !hasImage && !hasHtmlImg) return;
        event.preventDefault();
        const clipboardSnapshot = TerminalClipboard.snapshotClipboardData(cd, api);
        TerminalClipboard.resolveTerminalPastePayload({
          api,
          readText: readClipboardText,
          clipboardSnapshot,
          isLocal: pane.kind === "local",
          isWindows: isWindowsPlatform(),
          imageStrategy: "save-path",
          allowCtrlVFallback: false,
          forceCtrlVFallback: false,
        }).then((payload) => {
          if (payload && payload.text) insertIntoRichTextarea(payload.text);
        }).catch(() => {});
      });
      richTextarea.addEventListener("drop", (event) => {
        if (!dragHasFiles(event)) return;
        event.preventDefault();
        event.stopPropagation();
        paneDragDepth = 0;
        el.classList.remove("is-file-dragover");
        if (pane.kind !== "local" || typeof TerminalClipboard === "undefined") return;
        const entries = TerminalClipboard.collectDataTransferFiles(event.dataTransfer, api);
        if (!entries.length) return;
        const isWindows = isWindowsPlatform();
        TerminalClipboard.extractOrSaveDataTransferFiles(entries, api, { isWindows }).then((paths) => {
          if (!paths.length) return;
          const formatted = TerminalClipboard.formatTerminalPaths(paths, { isWindows });
          if (formatted) insertIntoRichTextarea(formatted);
        }).catch(() => {});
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
      refreshGitStats(pane);
      syncPaneDrawer();
    }
  }

  function focusPane(pane) {
    if (!visible || !pane || pane.disposed) return;
    if (pane.searchOpen) return pane.el.querySelector("[data-pane-search-input]")?.focus();
    if (pane.richInputOpen) return pane.el.querySelector("[data-pane-rich-textarea]")?.focus();
    pane.terminal?.focus();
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

  function updatePaneFooter(pane) {
    const footer = pane?.el?.querySelector("[data-pane-footer]");
    if (!footer) return;
    const meta = pane.stream.snapshotMeta();
    const running = !pane.exited && pane.stream.activeBlock?.status === "running";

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
      const outCount = collectPaneOutputs(pane, true);
      outBtn.classList.toggle("active", rightDrawerTab === "outputs");
      outBtn.innerHTML = outCount > 0
        ? `${ICONS.grid}<span>产物</span><span class="tw-fg-count">${outCount}</span>`
        : `${ICONS.grid}<span>产物</span>`;
    }

    const expBtn = footer.querySelector("[data-pane-footer-explorer]");
    if (expBtn) expBtn.classList.toggle("active", rightDrawerTab === "files");

    const swarmBtn = footer.querySelector("[data-pane-footer-swarm]");
    if (swarmBtn) {
      const hasActive = !!swarmSummary?.hasActive;
      const hasAlert = (swarmSummary?.alertCount || 0) > 0;
      const total = Number(swarmSummary?.totalMembers) || 0;
      const working = Number(swarmSummary?.workingCount) || 0;
      swarmBtn.classList.toggle("active", rightDrawerTab === "swarm");
      swarmBtn.classList.toggle("has-active-swarm", hasActive && !hasAlert);
      swarmBtn.classList.toggle("has-alert", hasAlert);
      swarmBtn.innerHTML = hasActive && total > 0
        ? `${ICONS.swarm}<span>蜂群</span><span class="tw-fg-count">${working}/${total}</span>`
        : `${ICONS.swarm}<span>蜂群</span>`;
    }

    const swarmTuiBtn = footer.querySelector("[data-pane-footer-swarm-tui]");
    if (swarmTuiBtn) {
      swarmTuiBtn.classList.toggle("hidden", !isPaneRunningAgy(pane));
    }

    const richBtn = footer.querySelector("[data-pane-footer-rich]");
    if (richBtn) {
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
    pane.suggest?.hide();
    pane.richSuggest?.hide();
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

  async function sendRichInput(pane) {
    if (!pane || pane.exited) return;
    const ta = pane.el.querySelector("[data-pane-rich-textarea]");
    if (!ta) return;
    const raw = ta.value;
    if (!raw.trim()) {
      toggleRichInput(pane, false);
      return;
    }
    const clean = raw.replace(/\r\n?/g, "\n");
    const shouldRemember = suggestMode !== "off" && !clean.includes("\n") && !!richShellContext(pane);
    const useBracketed = clean.includes("\n") && !!pane.terminal?.modes?.bracketedPasteMode;
    ta.value = "";
    toggleRichInput(pane, false);

    // 底层 shell 空闲且输入为自然语言切目录时，直接解析为真实目录并执行 cd
    if (pane.kind === "local" && !pane.agentActivity && !isPaneLive(pane)
      && typeof TerminalBlocks?.extractNaturalLanguageDirSwitch === "function"
      && api && typeof api.terminalResolveDirectory === "function") {
      const hit = TerminalBlocks.extractNaturalLanguageDirSwitch(clean, knownProjectPaths());
      if (hit && hit.candidates && hit.candidates.length) {
        try {
          const res = await api.terminalResolveDirectory(pane.sessionId, {
            candidates: hit.candidates,
            cwd: pane.stream?.cwd || currentProjectCwd(),
            projects: knownProjectPaths(),
            syncSession: true,
          });
          if (!pane.disposed && !pane.exited && res && res.ok && res.cwd) {
            const cdCmd = formatCdCommandForPane(pane, res.cwd);
            if (cdCmd) {
              executeShellCommand(pane, cdCmd);
              return;
            }
          }
        } catch {
          // 解析失败时按原样发送
        }
      }
    }

    if (shouldRemember && !pane.disposed && !pane.exited) {
      api.terminalRemember(pane.sessionId, clean);
    }

    if (useBracketed) {
      // 剥离用户文本里可能夹带的括号粘贴标记，并将提交回车与粘贴块分离，避免 Ink / agy / claude 吞掉末尾 Enter。
      const safe = clean.replace(/\x1b\[20[01]~/g, "");
      sendPtyInput(pane, `\x1b[200~${safe}\x1b[201~`);
      setTimeout(() => {
        if (!pane.exited && !pane.disposed && panes.has(pane.id)) {
          sendPtyInput(pane, "\r");
        }
      }, 16);
    } else {
      sendPtyInput(pane, `${clean.replace(/\n/g, "\r")}\r`);
    }
  }

  async function pickDirectoryForPane(pane) {
    if (!pane || pane.kind !== "local") return;
    if (api && typeof api.pickFolder === "function") {
      try {
        const picked = await api.pickFolder();
        const dir = typeof picked === "string" ? picked : (picked && picked.path) || "";
        if (dir) {
          if (pane.agentActivity) {
            await resolveAndSyncPaneDir(pane, [dir], { fromAgent: true, notify: true });
          } else {
            const cdCmd = formatCdCommandForPane(pane, dir);
            if (cdCmd) executeShellCommand(pane, cdCmd);
          }
          return;
        }
      } catch {
        // 取消或回退复制路径
      }
    }
    const cwd = pane.stream?.cwd || "";
    if (cwd) copyToClipboard(cwd, "已复制当前工作目录路径");
  }

  function fitPaneXtermNow(pane) {
    if (!pane || !pane.xtermOpened || !pane.terminal || !pane.fitAddon) return null;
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
          // 直接 resize 避免 FitAddon.fit() 先执行 _renderService.clear() 造成瞬时空白闪烁
          pane.terminal.resize(targetCols, targetRows);
        }
        const res = syncPtyDimensions(pane, pane.terminal.cols, pane.terminal.rows);
        pane.hasFittedOnce = true;
        return res;
      }
      if (typeof pane.fitAddon.proposeDimensions !== "function") {
        pane.fitAddon.fit();
        const res = syncPtyDimensions(pane, pane.terminal.cols, pane.terminal.rows);
        pane.hasFittedOnce = true;
        return res;
      }
      return null;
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
    if (!pane.suggest && pane.tracker && typeof TerminalSuggest !== "undefined" && typeof TerminalSuggest.attach === "function") {
      pane.suggest = TerminalSuggest.attach({
        terminal: pane.terminal,
        container: pane.el,
        stageEl: host,
        sessionId: pane.sessionId,
        api,
        tracker: pane.tracker,
        getMode: () => suggestMode,
        getSessionModel: sessionModelKey,
      });
    }
  }

  function sendPtyInput(pane, data, { trackAgentInput = true } = {}) {
    if (!pane || pane.exited || pane.disposed) return;
    // 输入栏和工作流绕过 xterm.onData，旧版 Bash 也不会回传 OSC 133;C。
    if (data.includes("\r")) pane.tracker?.markSubmitted();
    if (pane.resizeHold?.isActive()) pane.resizeHold.flush();
    if (pane.scrollGuard) {
      pane.scrollGuard.noteUserInput(data);
    } else if (pane.terminal && typeof data === "string" && data && !/^\x1b\[[IO]/.test(data)) {
      const buf = pane.terminal.buffer?.active;
      if (buf && buf.type === "normal" && buf.viewportY !== buf.baseY) {
        pane.terminal.scrollToBottom();
      }
    }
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
    pane.terminal?.focus();
    toast("已发送 Ctrl+C 中断信号", "info", 1400);
  }

  function clearPaneOutput(pane) {
    if (!pane) return;
    // 先把过渡缓冲中的控制序列刷入 xterm，再清屏，避免丢弃模式切换序列导致终端状态错乱。
    const flushed = !!(pane.resizeHold?.isActive() && pane.resizeHold.flush());
    pane.stream.clearBlocks();
    const finishClear = () => {
      if (pane.disposed) return;
      if (pane.scrollGuard) pane.scrollGuard.clearTerminal();
      else pane.terminal?.clear();
      if (pane.searchOpen) refreshFindHits(pane, false);
    };
    if (flushed && pane.terminal && typeof pane.terminal.write === "function") {
      pane.terminal.write("", finishClear);
    } else {
      finishClear();
    }
  }

  function flushPaneAck(pane) {
    if (!pane) return;
    if (pane.ackTimer) {
      clearTimeout(pane.ackTimer);
      pane.ackTimer = 0;
    }
    const bytes = pane.pendingAckBytes || 0;
    pane.pendingAckBytes = 0;
    if (bytes > 0 && pane.kind === "local" && !pane.exited && !pane.disposed && api && typeof api.terminalAck === "function") {
      api.terminalAck(pane.sessionId, bytes);
    }
  }

  function queuePaneAck(pane, bytes) {
    if (!pane || pane.kind !== "local" || pane.exited || pane.disposed || !bytes || !api || typeof api.terminalAck !== "function") return;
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
    if (!pane || pane.disposed || !pane.terminal || !chunk) {
      if (ackBytes > 0) queuePaneAck(pane, ackBytes);
      return;
    }
    if (pane.xtermOpened && typeof pane.terminal.write === "function" && pane.terminal.write.length >= 2) {
      pane.terminal.write(chunk, () => {
        if (ackBytes > 0) queuePaneAck(pane, ackBytes);
        if (pane.agentActivity && !pane.exited) {
          scheduleAgentViewportInspect(pane);
        }
      });
    } else {
      pane.terminal.write(chunk);
      if (ackBytes > 0) queuePaneAck(pane, ackBytes);
    }
  }

  function onPaneData(pane, data) {
    if (!pane || pane.disposed || typeof data !== "string" || !data) return;
    const byteLen = data.length;
    if (pane.terminal) {
      if (pane.resizeHold?.isActive()) {
        pane.resizeHold.push(data, byteLen);
      } else {
        pane.resizeHold?.observePassthrough(data);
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
    if (pane.resizeHold?.isActive()) pane.resizeHold.flush();
    pane.exited = true;
    pane.suggest?.hide();
    pane.richSuggest?.hide();
    clearTimeout(pane.idleTimer);
    clearTimeout(pane.ackTimer);
    pane.ackTimer = 0;
    pane.pendingAckBytes = 0;
    clearAgentActivity(pane);
    const code = info.exitCode ?? info.code;
    pane.exitNote = info.reason || (code != null ? `进程已退出（${code}）` : "会话已结束");
    if (pane.stream.activeBlock && pane.stream.activeBlock.status === "running") {
      pane.stream._finalizeActiveBlock(code ?? 0);
    }
    if (pane.terminal) {
      pane.terminal.write(`\r\n\x1b[2m[${pane.exitNote}]\x1b[0m\r\n`);
    }
    updatePaneMeta(pane);
    if (activePane() === pane) syncSwarmContext();
  }

  function updatePaneMeta(pane) {
    const meta = pane.stream.snapshotMeta();
    if (meta.cwd !== pane.lastCwd) {
      pane.lastCwd = meta.cwd;
      pane.gitStats = null;
      if (pane === activePane()) syncPaneDrawer();
      scheduleGitRefresh(pane);
    }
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

    if (pane.kind === "local") {
      const folder = shortDir(meta.cwd).split("/").pop() || "~";
      pane.title = `${meta.shell || "终端"} · ${folder}`;
    }
    updatePaneFooter(pane);
    renderTabs();
    if (activePane() === pane) {
      syncTopGitPill(pane);
      syncSwarmContext();
    }
  }

  function insertTextIntoTerminal(pane, text) {
    if (!pane || pane.exited) return;
    const clean = String(text || "");
    if (!clean) return;
    if (pane.terminal && typeof pane.terminal.paste === "function") {
      pane.terminal.paste(clean);
      pane.terminal.focus();
    } else {
      sendPtyInput(pane, clean, { trackAgentInput: false });
      pane.terminal?.focus();
    }
  }

  function executeShellCommand(pane, command) {
    if (!pane || pane.exited) return;
    const clean = String(command || "").replace(/\r\n?/g, "\n").trim();
    if (!clean) return;

    if (/^(?:clear|cls|clear-host)\s*$/i.test(clean)) {
      if (pane.resizeHold?.isActive()) pane.resizeHold.flush();
      pane.stream.clearBlocks({ suppressNextCommand: true });
      if (pane.scrollGuard) pane.scrollGuard.clearTerminal();
      else pane.terminal?.clear();
      sendPtyInput(pane, `${clean}\r`, { trackAgentInput: false });
      pane.terminal?.focus();
      return;
    }

    pane.localHistory = [clean, ...pane.localHistory.filter((item) => item !== clean)].slice(0, 160);
    if (pane.kind === "local" && api && typeof api.terminalRemember === "function") {
      api.terminalRemember(pane.sessionId, clean).catch(() => {});
    }

    pane.stream.beginSubmittedCommand(clean);
    const safeClean = clean.replace(/\x1b\[20[01]~/g, "");
    const payload = clean.includes("\n") && pane.terminal?.modes?.bracketedPasteMode
      ? `\x1b[200~${safeClean}\x1b[201~\r`
      : `${clean.replace(/\n/g, "\r")}\r`;
    sendPtyInput(pane, payload, { trackAgentInput: false });
    pane.terminal?.focus();
  }

  // 同一批 OSC 中结束标记往往先于新目录；等解析完成后只查询最终目录。
  function scheduleGitRefresh(pane) {
    if (pane.kind !== "local" || pane.gitRefreshQueued) return;
    pane.gitRefreshQueued = true;
    queueMicrotask(() => {
      pane.gitRefreshQueued = false;
      if (pane.disposed) return;
      refreshGitStats(pane, { force: true });
    });
  }

  function handleStreamUpdate(pane, ev) {
    if (!ev) return;
    if (ev.type === "block_started") {
      startAgentActivityForBlock(pane, ev.block);
      updatePaneMeta(pane);
      return;
    }
    if (ev.type === "block_exec_cmd") {
      if (!pane.agentActivity && agentCommandForBlock(ev.block)) {
        startAgentActivityForBlock(pane, ev.block);
      }
      updatePaneMeta(pane);
      return;
    }
    if (ev.type === "block_finished") {
      const pendingAgentCwd = pane.syncedAgentCwd || "";
      pane.syncedAgentCwd = "";
      clearAgentActivity(pane);
      if (pane.kind === "local") gitRequests.delete(pane.stream.cwd || currentProjectCwd());
      scheduleGitRefresh(pane);
      updatePaneFooter(pane);
      if (activePane() === pane) syncSwarmContext();
      if (pendingAgentCwd) schedulePostAgentShellCd(pane, pendingAgentCwd);
      return;
    }
    if (ev.type === "cleared" || ev.type === "block_removed") {
      if (!pane.stream.activeBlock) clearAgentActivity(pane);
      renderTabs();
      if (activePane() === pane) syncSwarmContext();
    }
    if (ev.type === "title_changed") {
      renderTabs();
      if (activePane() === pane) syncSwarmContext();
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
    pane.suggest?.hide();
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
      await pasteIntoTerminal(pane, { allowCtrlVFallback: true, forceCtrlVFallback: false });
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

  function closeContextMenu() {
    contextMenuState = null;
    const menu = panel()?.querySelector("#tw-ctx-menu");
    if (menu) menu.classList.add("hidden");
  }

  function handleXtermKeyEvent(pane, event) {
    const terminal = pane?.terminal;
    if (!terminal) return true;
    if (pane.suggest && !pane.suggest.handleKey(event)) return false;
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
      event.preventDefault();
      event.stopPropagation();
      toggleRichInput(pane);
      return false;
    }
    if (mod && event.shiftKey && !event.altKey && (event.code === "KeyP" || low === "p")) {
      event.preventDefault();
      event.stopPropagation();
      openCommandPalette();
      return false;
    }
    if (mod && !event.shiftKey && !event.altKey && (event.code === "KeyF" || low === "f")) {
      event.preventDefault();
      event.stopPropagation();
      toggleActivePaneSearch(true);
      return false;
    }
    if (mod && event.shiftKey && !event.altKey && (event.code === "KeyW" || low === "w")) {
      event.preventDefault();
      event.stopPropagation();
      toggleWorkflowsDrawer();
      return false;
    }
    if (event.altKey && event.shiftKey && !mod && (event.code === "KeyD" || low === "d")) {
      event.preventDefault();
      event.stopPropagation();
      splitActivePane("horizontal");
      return false;
    }
    if (event.altKey && event.shiftKey && !mod && (event.code === "KeyE" || low === "e")) {
      event.preventDefault();
      event.stopPropagation();
      splitActivePane("vertical");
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
      pasteIntoTerminal(pane, { allowCtrlVFallback: true, forceCtrlVFallback: true });
      return false;
    }
    if (((isMacCopyPaste || isShiftCopyPaste) && isKeyV) || isShiftInsert) {
      event.preventDefault();
      pasteIntoTerminal(pane, { allowCtrlVFallback: true, forceCtrlVFallback: false });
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

  async function pasteIntoTerminal(pane, { allowCtrlVFallback = true, forceCtrlVFallback = false, clipboardSnapshot = null } = {}) {
    if (!pane || pane.exited || !pane.terminal) return false;
    if (typeof TerminalClipboard !== "undefined") {
      const payload = await TerminalClipboard.resolveTerminalPastePayload({
        api,
        readText: readClipboardText,
        clipboardSnapshot,
        isLocal: pane.kind === "local",
        isWindows: isWindowsPlatform(),
        imageStrategy: "ctrl-v",
        allowCtrlVFallback,
        forceCtrlVFallback,
      });
      if (pane.exited) return false;
      if (payload.kind === "files" || payload.kind === "text" || payload.kind === "image-path") {
        pane.terminal.paste(payload.text);
        return true;
      }
      if (payload.kind === "ctrl-v") {
        // 剪贴板无纯文本（如 macOS/Windows 截图或纯图片）时透传原始 Ctrl+V (\x16)，保留 agy / claude / codex 原生图片粘贴能力。
        sendPtyInput(pane, "\x16");
        return true;
      }
      return false;
    }
    const text = await readClipboardText();
    if (pane.exited) return false;
    if (text) {
      pane.terminal.paste(text);
      return true;
    }
    if (allowCtrlVFallback && forceCtrlVFallback) {
      sendPtyInput(pane, "\x16");
    }
    return false;
  }

  // ---------------------------------------------------------------------------
  // 终端输出查找高亮与逐处跳转（Ctrl+F）
  // ---------------------------------------------------------------------------

  function updateSearchCount(pane) {
    const countEl = pane.el.querySelector("[data-pane-search-count]");
    if (!countEl) return;
    const q = pane.searchQuery.trim();
    if (!q) {
      countEl.textContent = "";
    } else if (pane.findHits.length) {
      const more = pane.findHits.length === MAX_FIND_HITS ? "+" : "";
      countEl.textContent = `${pane.findIndex + 1} / ${pane.findHits.length}${more}`;
    } else {
      countEl.textContent = "无匹配";
    }
  }

  function readXtermRowCellMap(line) {
    const colStart = [];
    const colEnd = [];
    for (let x = 0; x < line.length; x += 1) {
      const cell = line.getCell(x);
      if (!cell) continue;
      const w = cell.getWidth();
      if (w === 0) continue;
      const chars = cell.getChars().toLowerCase() || " ";
      const endCol = x + w;
      for (let i = 0; i < chars.length; i += 1) {
        colStart.push(x);
        colEnd.push(endCol);
      }
    }
    return { colStart, colEnd };
  }

  function findRecentHits(buf, q) {
    const hits = [];
    // 从最新输出开始，只有命中且含非 ASCII 字符的行才需要逐格换算列宽。
    for (let row = buf.length - 1; row >= 0 && hits.length < MAX_FIND_HITS; row -= 1) {
      const line = buf.getLine(row);
      if (!line) continue;
      const text = line.translateToString(true);
      const lower = text.toLowerCase();
      let idx = lower.lastIndexOf(q);
      if (idx < 0) continue;
      const map = /[^\x00-\x7f]/.test(text) ? readXtermRowCellMap(line) : null;
      while (idx >= 0 && hits.length < MAX_FIND_HITS) {
        const col = map ? map.colStart[idx] : idx;
        const end = map ? map.colEnd[idx + q.length - 1] : idx + q.length;
        hits.push({ row, col, length: end - col });
        if (idx < q.length) break;
        idx = lower.lastIndexOf(q, idx - q.length);
      }
    }
    return hits.reverse();
  }

  function refreshFindHits(pane, jumpFirst = false) {
    const q = pane.searchQuery.trim().toLowerCase();
    const buf = pane?.terminal?.buffer?.active;
    pane.findDirty = false;
    pane.findHits = q && buf ? findRecentHits(buf, q) : [];
    if (!pane.findHits.length) {
      pane.findIndex = -1;
      pane.terminal?.clearSelection();
      updateSearchCount(pane);
      return;
    }
    if (jumpFirst || pane.findIndex < 0 || pane.findIndex >= pane.findHits.length) {
      pane.findIndex = pane.findHits.length - 1;
    }
    highlightCurrentFindHit(pane);
  }

  function highlightCurrentFindHit(pane) {
    const current = pane.findHits[pane.findIndex];
    if (current && pane.terminal) {
      const targetLine = Math.max(0, current.row - Math.floor((pane.terminal.rows || 24) / 3));
      pane.terminal.scrollToLine(targetLine);
      pane.terminal.select(current.col, current.row, current.length);
    }
    updateSearchCount(pane);
  }

  function stepFindHit(pane, delta) {
    if (pane.findDirty) {
      const hadHits = pane.findHits.length > 0;
      refreshFindHits(pane);
      if (!hadHits) return;
    }
    if (!pane.findHits.length) return;
    pane.findIndex = (pane.findIndex + delta + pane.findHits.length) % pane.findHits.length;
    highlightCurrentFindHit(pane);
  }

  function togglePaneSearch(pane, force) {
    if (!pane) return;
    pane.suggest?.hide();
    pane.searchOpen = typeof force === "boolean" ? force : !pane.searchOpen;
    const bar = pane.el.querySelector("[data-pane-search-bar]");
    if (!bar) return;
    bar.classList.toggle("hidden", !pane.searchOpen);
    scheduleFitAll({ immediate: true });
    if (pane.searchOpen) {
      const input = bar.querySelector("[data-pane-search-input]");
      input?.focus();
      input?.select();
      if (pane.searchQuery.trim()) refreshFindHits(pane, false);
      else updateSearchCount(pane);
    } else {
      pane.searchQuery = "";
      pane.findHits = [];
      pane.findIndex = -1;
      const input = bar.querySelector("[data-pane-search-input]");
      if (input) input.value = "";
      pane.terminal?.clearSelection();
      updateSearchCount(pane);
      focusPane(pane);
    }
  }

  function toggleActivePaneSearch(force) {
    const pane = activePane();
    if (!pane) return;
    togglePaneSearch(pane, force);
  }

  // ---------------------------------------------------------------------------
  // 分屏画布渲染与 PTY 精准尺寸计算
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
    if (!pane || !pane.xtermOpened || !pane.terminal) return;
    const term = pane.terminal;
    requestAnimationFrame(() => {
      if (!pane.el.isConnected || !pane.terminal || pane.disposed) return;
      try {
        if (pane.savedAtBottom !== false) {
          if (pane.scrollGuard) pane.scrollGuard.snapToBottom();
          else term.scrollToBottom();
        } else if (typeof pane.savedScrollLine === "number") {
          term.scrollToLine(pane.savedScrollLine);
          pane.scrollGuard?.syncViewport();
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
    canvas.dataset.renderedTabId = tab ? tab.id : "";
    if (!tab || !tab.tree) return;
    canvas.appendChild(renderSplitNode(tab, tab.tree));
    const refs = TerminalBlocks.layout.collectPanes(tab.tree);
    for (const ref of refs) {
      const p = panes.get(ref.paneId);
      if (p) {
        p.el.classList.toggle("has-pane-head", refs.length > 1 || p.kind === "ssh");
        ensurePaneXtermMounted(p);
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
      if (event.button !== 0) return;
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
        window.removeEventListener("blur", onUp);
        scheduleFitAll({ immediate: true });
      };
      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", onUp);
      window.addEventListener("blur", onUp);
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
    if (pane.windowsPty?.backend === "conpty" && pane.xtermOpened && pane.hasFittedOnce && pane.resizeHold) {
      pane.resizeHold.begin({ temporary: !!pane.resizeTimer });
    }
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
      if (!pane || !pane.terminal || !pane.fitAddon) continue;
      ensurePaneXtermMounted(pane);
      fitPaneXtermNow(pane);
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
    if (historyPaneId === paneId) closeInlineHistory(false);
    const wasExited = pane.exited;
    pane.disposed = true;
    pane.exited = true;
    panes.delete(paneId);
    clearTimeout(pane.idleTimer);
    clearTimeout(pane.ackTimer);
    clearTimeout(pane.resizeTimer);
    clearTimeout(pane.mediaScanTimer);
    clearTimeout(pane.pendingShellCdTimer);
    pane.ackTimer = 0;
    pane.resizeTimer = 0;
    pane.mediaScanTimer = 0;
    pane.pendingShellCdTimer = 0;
    pane.pendingAckBytes = 0;
    pane.resizeHold?.dispose();
    pane.scrollGuard?.dispose();
    pane.linkHover?.dispose();
    pane.suggest?.dispose();
    pane.richSuggest?.dispose();
    pane.tracker?.dispose();
    for (const item of pane.detectedOutputs || []) {
      if (item.token) releaseMediaTokenIfUnused(item.token, pane.id);
    }
    pane.detectedOutputs = [];
    pane.detectedImages = [];
    clearAgentActivity(pane);
    if (pane.kind === "ssh") {
      panesBySshSession.delete(pane.sessionId);
      if (!wasExited && api?.sshShellClose) api.sshShellClose(pane.sessionId).catch(() => {});
    } else {
      panesByLocalSession.delete(pane.sessionId);
      paneSwarmBySession.delete(pane.sessionId);
      if (!wasExited && api?.terminalKill) api.terminalKill(pane.sessionId).catch(() => {});
    }
    pane.terminal?.dispose();
    pane.el.remove();
  }

  function ensureLiveGitPolling() {
    if (liveGitPollTimer) return;
    liveGitPollTimer = setInterval(() => {
      if (!visible || document.hidden) return;
      const pane = activePane();
      if (!pane) return;
      if ((pane.kind === "local" && !pane.exited) || rightDrawerTab === "changes") {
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

  function completionPane() {
    const pane = activePane();
    if (!pane || pane.exited) return null;
    if (suggestMode === "off") {
      toast("命令补全已关闭，请先选择手动或自动补全模式", "info");
      return null;
    }
    const input = pane.richInputOpen ? richShellContext(pane) : pane.tracker?.readInput();
    if (!input) {
      toast("请在支持补全的本地 Shell 提示符下使用", "info");
      return null;
    }
    return pane;
  }

  function buildPaletteItems() {
    const pane = activePane();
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
        title: rightDrawerTab === "files" ? "收起文件浏览器" : "打开文件浏览器",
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
        title: rightDrawerTab === "workflows" ? "收起工作流命令库" : "打开工作流命令库",
        shortcut: "Ctrl+Shift+W",
        keywords: "workflows drive templates",
        run: () => toggleWorkflowsDrawer(),
      },
      {
        group: "Antigravity 蜂群",
        title: rightDrawerTab === "swarm" ? "收起 Antigravity 蜂群工作台" : "打开 Antigravity 蜂群工作台",
        shortcut: "",
        keywords: "antigravity swarm hive board drawer 蜂群 看板 工作台",
        run: () => openRightDrawer(rightDrawerTab === "swarm" ? "" : "swarm"),
      },
      {
        group: "Antigravity 蜂群",
        title: "新建 Antigravity 蜂群",
        shortcut: "",
        keywords: "new antigravity swarm launch agy 蜂群 新建 启动",
        run: () => openSwarmLauncher(),
      },
      {
        group: "Antigravity 蜂群",
        title: "打开 TUI Swarm Board (Alt+S)",
        shortcut: "Alt+S",
        keywords: "antigravity swarm tui board alt+s agy 蜂群 看板",
        run: () => triggerSwarmTuiBoard(),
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
        group: "终端与检索",
        title: "触发命令自动补全与参数提示",
        shortcut: "Ctrl+Shift+Space",
        keywords: "autocomplete suggest completion hint 自动补全 命令提示 参数",
        run: () => {
          const p = completionPane();
          if (!p) return;
          focusPane(p);
          (p.richInputOpen ? p.richSuggest : p.suggest)?.triggerManual();
        },
      },
      {
        group: "终端与检索",
        title: "用 AI 生成终端命令（# 自然语言描述）",
        shortcut: "#",
        keywords: "ai command generate natural language 生成命令 自然语言",
        run: () => {
          const p = completionPane();
          if (!p) return;
          if (p.richInputOpen) {
            const ta = p.el.querySelector("[data-pane-rich-textarea]");
            if (ta) {
              if (!ta.value.trim()) ta.value = "# ";
              ta.focus();
              ta.setSelectionRange(ta.value.length, ta.value.length);
              ta.dispatchEvent(new Event("input", { bubbles: true }));
            }
            return;
          }
          insertTextIntoTerminal(p, "# ");
        },
      },
      {
        group: "终端与检索",
        title: `命令自动补全模式：输入时自动弹出${suggestMode === "auto" ? " (当前)" : ""}`,
        shortcut: "",
        keywords: "suggest autocomplete auto 自动补全 自动弹出",
        run: () => applySuggestMode("auto"),
      },
      {
        group: "终端与检索",
        title: `命令自动补全模式：仅手动呼出${suggestMode === "manual" ? " (当前)" : ""}`,
        shortcut: "Ctrl+Shift+Space",
        keywords: "suggest autocomplete manual 手动呼出 自动补全",
        run: () => applySuggestMode("manual"),
      },
      {
        group: "终端与检索",
        title: `命令自动补全模式：关闭${suggestMode === "off" ? " (当前)" : ""}`,
        shortcut: "",
        keywords: "suggest autocomplete off disable 关闭补全",
        run: () => applySuggestMode("off"),
      },
      {
        group: "终端与检索",
        title: "历史命令检索（内联面板）",
        shortcut: "Ctrl+R",
        keywords: "history search recent",
        run: () => openInlineHistory(),
      },
      {
        group: "终端与检索",
        title: "查找终端输出内容",
        shortcut: "Ctrl+F",
        keywords: "find search terminal output",
        run: () => toggleActivePaneSearch(true),
      },
      {
        group: "终端与检索",
        title: "清空当前终端画布",
        shortcut: "Ctrl+K",
        keywords: "clear terminal clean",
        run: () => pane && clearPaneOutput(pane),
      },
      {
        group: "终端与检索",
        title: "复制当前终端输出",
        shortcut: "",
        keywords: "copy output export transcript",
        run: () => {
          if (!pane) return;
          const snap = captureXtermBufferText(pane);
          if (snap) copyToClipboard(snap, "已复制当前终端输出");
        },
      },
    );

    if (pane) {
      items.unshift({
        group: "工作台",
        title: pane.richInputOpen ? "收起多行输入栏" : "打开多行输入栏",
        shortcut: formatShortcutHint("Ctrl+G"),
        keywords: "rich input multiline editor compose",
        run: () => toggleRichInput(pane),
      });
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
        group: "工作流",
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
            insertTextIntoTerminal(p, wf.command);
          }
        },
      });
    }

    return items;
  }

  function openCommandPalette() {
    hideAllPaneSuggests();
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
        (item.shortcut ? `<kbd class="tw-pal-key">${esc(formatShortcutHint(item.shortcut))}</kbd>` : "") +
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

  function openInlineHistory(targetPane = activePane()) {
    if (!targetPane) return;
    hideAllPaneSuggests();
    if (historyPaneId && historyPaneId !== targetPane.id) closeInlineHistory(false);
    historyPaneId = targetPane.id;
    historyQuery = "";
    historyIndex = 0;
    const box = targetPane.el.querySelector("[data-pane-inline-hist]");
    if (!box) return;
    box.classList.remove("hidden");
    renderInlineHistory(targetPane);
    box.querySelector("[data-ih-input]")?.focus();
    fetchHistoryItems(targetPane, "");
  }

  function closeInlineHistory(refocus = true) {
    if (!historyPaneId) return;
    const pane = panes.get(historyPaneId);
    historyPaneId = null;
    historySeq += 1;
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
    const seq = ++historySeq;
    const box = pane.el.querySelector("[data-pane-inline-hist]");
    historyItems = [];
    box.querySelector("[data-ih-list]").textContent = "正在检索…";
    box.querySelector("[data-ih-preview]").textContent = "";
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
    if (seq !== historySeq || historyPaneId !== pane.id) return;
    historyItems = merged.slice(0, 80);
    renderInlineHistoryRows(box);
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

    const input = box.querySelector("[data-ih-input]");
    input.addEventListener("input", () => {
      historyQuery = input.value;
      historyIndex = 0;
      fetchHistoryItems(pane, historyQuery);
    });
    input.addEventListener("keydown", (event) => {
      if (event.isComposing) return;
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
        else insertTextIntoTerminal(pane, cmd);
      }
    });
    box.onclick = (event) => {
      const row = event.target.closest("[data-hist-idx]");
      if (!row) return;
      const item = historyItems[Number(row.dataset.histIdx)];
      if (!item) return;
      closeInlineHistory(false);
      if (event.shiftKey) executeShellCommand(pane, item.command);
      else insertTextIntoTerminal(pane, item.command);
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
          group: "项目文件",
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

  const MEDIA_CANDIDATE_OK_TTL_MS = 5000;
  const MEDIA_CANDIDATE_MISS_TTL_MS = 20000;
  const MAX_MEDIA_CANDIDATES_PER_SCAN = 12;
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

  function flushDeferredPaneMediaScan(pane) {
    if (!pane || pane.disposed || !pane.mediaScanDeferred || pane.kind === "ssh") return;
    pane.mediaScanDeferred = false;
    if (pane.mediaScanTimer) return;
    pane.mediaScanTimer = setTimeout(() => {
      pane.mediaScanTimer = 0;
      scanPaneMediaOutput(pane);
    }, MEDIA_SCAN_MS);
  }

  function schedulePaneMediaScan(pane, chunk) {
    if (!pane || pane.kind === "ssh" || !api || typeof api.previewFile !== "function") return;
    const extractor = TerminalBlocks.extractOutputPaths || TerminalBlocks.extractImagePaths;
    if (typeof extractor !== "function") return;
    pane.mediaScanBuf = ((pane.mediaScanBuf || "") + chunk).slice(-16384);
    if (!visible || document.hidden || activePane() !== pane) {
      pane.mediaScanDeferred = true;
      return;
    }
    pane.mediaScanDeferred = false;
    if (pane.mediaScanTimer) return;
    pane.mediaScanTimer = setTimeout(() => {
      pane.mediaScanTimer = 0;
      scanPaneMediaOutput(pane);
    }, MEDIA_SCAN_MS);
  }

  async function previewOutputCandidate(pane, candidate, baseCwd) {
    const key = `${normPathKey(baseCwd)}|${normPathKey(candidate)}`;
    const seen = pane.mediaSeenCandidates;
    const prev = seen.get(key);
    if (prev && Date.now() - prev.ts < (prev.ok ? MEDIA_CANDIDATE_OK_TTL_MS : MEDIA_CANDIDATE_MISS_TTL_MS)) return null;
    const record = { ts: Date.now(), ok: false };
    seen.delete(key);
    seen.set(key, record);
    if (seen.size > MAX_MEDIA_CANDIDATES) seen.delete(seen.keys().next().value);
    const meta = await api.previewFile(candidate, baseCwd, "").catch(() => null);
    if (pane.disposed || !meta?.ok || meta.isDir || !meta.resolved) {
      if (meta?.token) releaseMediaTokenIfUnused(meta.token);
      return null;
    }
    record.ok = true;
    return meta;
  }

  async function scanPaneMediaOutput(pane) {
    if (!pane || !panes.has(pane.id) || !api || typeof api.previewFile !== "function") return;
    const sample = pane.mediaScanBuf || "";
    // 保留尾部 2KB 以便跨分片的路径也能在下次输出时拼接命中
    pane.mediaScanBuf = sample.slice(-2048);
    if (!sample) return;
    const extractor = TerminalBlocks.extractOutputPaths || TerminalBlocks.extractImagePaths;
    const candidates = extractor(sample).slice(0, MAX_MEDIA_CANDIDATES_PER_SCAN);
    if (!candidates.length) return;
    const baseCwd = pane.stream?.cwd || currentProjectCwd();
    let changed = false;
    let imagesChanged = false;
    for (const candidate of candidates) {
      const meta = await previewOutputCandidate(pane, candidate, baseCwd);
      if (pane.disposed) return;
      if (!meta) continue;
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
        if (prev.kind === "image") imagesChanged = true;
        pane.detectedOutputs.splice(existingIdx, 1);
        if (prev.token && prev.token !== entry.token) releaseMediaTokenIfUnused(prev.token, pane.id);
      }
      pane.detectedOutputs.unshift(entry);
      while (pane.detectedOutputs.length > MAX_DETECTED_OUTPUTS) {
        const dropped = pane.detectedOutputs.pop();
        if (dropped.kind === "image") imagesChanged = true;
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
    const pending = { url: "", token: "", mtimeMs: 0, loading: true, failedAt: 0 };
    gitImageThumbs.set(key, pending);
    api.previewFile(resolvedPath, activePane()?.stream?.cwd || currentProjectCwd(), "")
      .then((meta) => {
        if (gitImageThumbs.get(key) !== pending) {
          if (meta?.token) releaseMediaTokenIfUnused(meta.token);
          return;
        }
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
        if (gitImageThumbs.get(key) !== pending) return;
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
        if (pane.disposed) {
          if (meta?.token) releaseMediaTokenIfUnused(meta.token);
          for (const output of nextOutputs) releaseMediaTokenIfUnused(output.token);
          return;
        }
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
  function collectPaneOutputs(pane, countOnly = false) {
    if (!pane) return countOnly ? 0 : [];
    const baseCwd = pane.stream?.cwd || currentProjectCwd();
    const merged = [];
    const seen = new Set();

    for (const item of pane.detectedOutputs || []) {
      const key = normPathKey(item.resolved);
      if (seen.has(key)) continue;
      seen.add(key);
      if (countOnly) continue;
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
        const statusMeta = gitFileStatusMeta(f);
        if (!f || !f.path || statusMeta.key === "deleted") continue;
        const resolved = joinWorkspacePath(gitRoot, f.path);
        const key = normPathKey(resolved);
        if (seen.has(key) || pane.outputClearedPaths?.has(key)) continue;
        seen.add(key);
        if (countOnly) continue;
        const name = f.path.split(/[\\/]/).pop() || f.path;
        const extMatch = name.match(/\.([A-Za-z0-9]{1,10})$/);
        const ext = extMatch ? extMatch[1].toLowerCase() : "";
        const isImage = typeof TerminalBlocks.isImageFilePath === "function" && TerminalBlocks.isImageFilePath(name);
        const thumb = isImage ? gitImageThumbs.get(key) : null;
        if (isImage && (!thumb || (!thumb.loading && !thumb.url)) && rightDrawerTab === "outputs") {
          ensureGitImageThumb(resolved);
        }
        const isNew = statusMeta.key === "untracked" || statusMeta.key === "added";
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
    return countOnly ? seen.size : merged;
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
  // Antigravity 蜂群（Swarm）工作台控制器与终端联动
  // ---------------------------------------------------------------------------

  function isAgyCommandText(cmd) {
    const clean = String(cmd || "").trim();
    if (!clean) return false;
    if (typeof TerminalBlocks !== "undefined" && typeof TerminalBlocks.commandHead === "function") {
      const head = TerminalBlocks.commandHead(clean);
      if (head && head.base === "agy") return true;
    }
    return /(?:^|[\s/\\;|&])agy(?:\.(?:exe|cmd|bat))?(?:\s|$)/i.test(clean);
  }

  function getPaneRunningCommand(pane) {
    if (!pane || pane.exited) return "";
    const activeBlock = pane.stream?.activeBlock;
    if (!activeBlock || activeBlock.status !== "running") return "";
    return (activeBlock.execCommand || activeBlock.command || "").trim();
  }

  function isPaneRunningAgy(pane) {
    if (!pane || pane.exited || pane.disposed) return false;
    const activeBlock = pane.stream?.activeBlock;
    if (activeBlock && activeBlock.status === "running") {
      if (isAgyCommandText(activeBlock.execCommand) || isAgyCommandText(activeBlock.command)) return true;
    }
    const titleHint = `${activeBlock?.windowTitle || ""} ${pane.stream?.windowTitle || ""} ${pane.stream?.autoTitle || ""} ${pane.title || ""}`;
    if (/\b(?:agy|antigravity)\b/i.test(titleHint) && (activeBlock?.status === "running" || !!pane.agentActivity)) {
      return true;
    }
    return false;
  }

  function isPaneBoundToActiveSwarm(pane) {
    if (!pane || pane.exited || pane.kind !== "local") return false;
    if (!swarmSummary || !swarmSummary.hasActive || !swarmSummary.boundSwarmId) return false;
    const isCurrentActivePane = activePane() === pane;
    if (swarmSummary.bindingSource === "pid") {
      if (isCurrentActivePane && pane.sessionId === lastSwarmContextTerminalId) return true;
      return paneSwarmBySession.get(pane.sessionId) === swarmSummary.boundSwarmId;
    }
    if (isPaneRunningAgy(pane)) {
      if (isCurrentActivePane) return true;
      if (lastSwarmContextCwd && pane.stream?.cwd && normPathKey(pane.stream.cwd) === normPathKey(lastSwarmContextCwd)) {
        return true;
      }
    }
    return false;
  }

  function sendTextToPane(pane, text, options = {}) {
    if (!pane || pane.exited || pane.disposed) return false;
    const raw = String(text == null ? "" : text);
    if (!raw) return false;
    if (options.raw) {
      sendPtyInput(pane, raw, { trackAgentInput: options.trackAgentInput !== false });
      if (options.focus !== false) pane.terminal?.focus();
      return true;
    }
    const clean = raw.replace(/\r\n?/g, "\n");
    if (options.submit) {
      // 复用与 Rich Input 一致的提交逻辑：对多行或 agy Ink TUI 启用括号粘贴并分离 16ms 回车
      const agyRunning = isPaneRunningAgy(pane);
      const useBracketed = !!pane.terminal?.modes?.bracketedPasteMode && (clean.includes("\n") || agyRunning);
      if (useBracketed) {
        const safe = clean.replace(/\x1b\[20[01]~/g, "");
        sendPtyInput(pane, `\x1b[200~${safe}\x1b[201~`);
        setTimeout(() => {
          if (!pane.exited && !pane.disposed && panes.has(pane.id)) {
            sendPtyInput(pane, "\r");
          }
        }, 16);
      } else if (agyRunning) {
        sendPtyInput(pane, clean.replace(/\n/g, " "));
        setTimeout(() => {
          if (!pane.exited && !pane.disposed && panes.has(pane.id)) {
            sendPtyInput(pane, "\r");
          }
        }, 16);
      } else {
        sendPtyInput(pane, `${clean.replace(/\n/g, "\r")}\r`);
      }
      if (options.focus !== false) pane.terminal?.focus();
      return true;
    }
    insertTextIntoTerminal(pane, clean);
    return true;
  }

  async function launchCommandInNewTab(command, options = {}) {
    const cmd = String(command || "").trim();
    const current = activePane();
    const targetCwd = options.cwd || (current && current.kind === "local" ? current.stream?.cwd : "") || currentProjectCwd();
    const tab = await createTab({
      cwd: targetCwd || undefined,
      profileId: options.profileId || readStore(STORE.defaultProfile, "") || defaultProfileId,
    });
    if (!tab) return null;
    if (options.title) {
      tab.customTitle = String(options.title).trim().slice(0, 64);
      renderTabs();
    }
    const pane = panes.get(tab.activePaneId);
    if (!pane || !cmd) return tab;
    const waitUntil = Date.now() + 500;
    const dispatch = () => {
      if (pane.disposed || pane.exited) return;
      if (pane.stream?.phase === "prompt" || Date.now() >= waitUntil) {
        executeShellCommand(pane, cmd);
        syncSwarmContext(true);
        return;
      }
      setTimeout(dispatch, 50);
    };
    setTimeout(dispatch, 80);
    return tab;
  }

  async function launchCommandInActivePane(command, slashCommand, options = {}) {
    const pane = activePane();
    if (!pane || pane.exited || pane.disposed || pane.kind !== "local") {
      return launchCommandInNewTab(command, options);
    }
    if (isPaneRunningAgy(pane)) {
      const slash = String(slashCommand || "").trim();
      if (slash) {
        sendTextToPane(pane, slash, { submit: true });
        syncSwarmContext(true);
        return { ok: true, mode: "slash", paneId: pane.id };
      }
    }
    const cmd = String(command || "").trim();
    if (!cmd) return { ok: false };
    executeShellCommand(pane, cmd);
    syncSwarmContext(true);
    return { ok: true, mode: "command", paneId: pane.id };
  }

  function triggerSwarmTuiBoard(targetPane = activePane()) {
    const ctrl = ensureSwarmCtrl();
    if (ctrl && typeof ctrl.sendTuiBoardShortcut === "function") {
      ctrl.sendTuiBoardShortcut();
      return;
    }
    if (targetPane && !targetPane.exited && !targetPane.disposed) {
      sendTextToPane(targetPane, "\x1bs", { raw: true });
    }
  }

  function getSwarmActiveBadgeText() {
    if (!swarmSummary || !swarmSummary.hasActive) return "";
    const total = Number(swarmSummary.totalMembers) || 0;
    const working = Number(swarmSummary.workingCount) || 0;
    return total > 0 ? `${working}/${total}` : "";
  }

  function syncTopSwarmPill() {
    const pill = panel()?.querySelector("#tw-swarm-pill");
    if (!pill) return;
    const hasActive = !!swarmSummary?.hasActive;
    const alertCount = Number(swarmSummary?.alertCount) || 0;
    const total = Number(swarmSummary?.totalMembers) || 0;
    const working = Number(swarmSummary?.workingCount) || 0;
    const waiting = Number(swarmSummary?.waitingCount) || 0;
    pill.classList.toggle("active", rightDrawerTab === "swarm");
    pill.classList.toggle("is-active-swarm", hasActive && alertCount === 0);
    pill.classList.toggle("is-alert", alertCount > 0);
    const labelEl = pill.querySelector(".tw-swarm-pill-label");
    const labelText = hasActive && total > 0 ? `蜂群 ${working}/${total}` : "蜂群";
    if (labelEl && labelEl.textContent !== labelText) {
      labelEl.textContent = labelText;
    }
    if (hasActive) {
      const titlePart = swarmSummary.title ? `：${swarmSummary.title}` : "";
      const alertPart = alertCount > 0 ? ` · ${alertCount} 项告警` : "";
      pill.title = `Antigravity 蜂群${titlePart}（运行 ${working} / 待命 ${waiting} / 共 ${total}${alertPart}）`;
    } else {
      pill.title = "打开/收起 Antigravity 蜂群工作台";
    }
  }

  function syncSwarmDrawerTabBadge() {
    const drawer = panel()?.querySelector("#tw-right-drawer");
    const tabBtn = drawer?.querySelector('[data-drawer-tab="swarm"]');
    if (!tabBtn) return;
    const badgeText = getSwarmActiveBadgeText();
    let cntEl = tabBtn.querySelector(".tw-drawer-cnt");
    if (badgeText) {
      if (!cntEl) {
        cntEl = document.createElement("span");
        cntEl.className = "tw-drawer-cnt";
        tabBtn.appendChild(cntEl);
      }
      if (cntEl.textContent !== badgeText) cntEl.textContent = badgeText;
    } else if (cntEl) {
      cntEl.remove();
    }
  }

  function handleSwarmSummaryChange(summary) {
    swarmSummary = summary && typeof summary === "object" ? { ...summary } : null;
    if (lastSwarmContextTerminalId) {
      if (swarmSummary?.hasActive && swarmSummary.boundSwarmId && swarmSummary.bindingSource === "pid") {
        paneSwarmBySession.set(lastSwarmContextTerminalId, swarmSummary.boundSwarmId);
      } else if (!swarmSummary?.hasActive || !swarmSummary?.boundSwarmId) {
        paneSwarmBySession.delete(lastSwarmContextTerminalId);
      }
    }
    syncTopSwarmPill();
    syncSwarmDrawerTabBadge();
    renderTabs();
    for (const p of panes.values()) updatePaneFooter(p);
  }

  function ensureSwarmCtrl() {
    if (swarmCtrl) return swarmCtrl;
    const mod = typeof TerminalSwarm !== "undefined" ? TerminalSwarm : window.TerminalSwarm;
    if (!mod || typeof mod.createController !== "function") return null;
    swarmCtrl = mod.createController({
      api,
      toast: (msg, kind, ms) => toast(msg, kind, ms),
      getActivePane: () => {
        const pane = activePane();
        if (!pane || pane.disposed) return null;
        const runningBlock = !pane.exited && pane.stream?.activeBlock?.status === "running"
          ? pane.stream.activeBlock
          : null;
        return {
          id: pane.id,
          terminalId: pane.kind === "local" ? pane.sessionId : "",
          cwd: pane.stream?.cwd || currentProjectCwd() || "",
          command: getPaneRunningCommand(pane),
          isAgent: !!agentCommandForBlock(runningBlock) || !!pane.agentActivity,
          isAgyRunning: isPaneRunningAgy(pane),
          title: pane.stream?.autoTitle || pane.title || "",
        };
      },
      isDrawerVisible: () => visible && rightDrawerTab === "swarm",
      openDrawerTab: (tab) => openRightDrawer(tab),
      focusTerminal: (terminalId) => {
        const targetId = String(terminalId || "").trim();
        if (!targetId) return false;
        let targetPane = null;
        for (const p of panes.values()) {
          if (!p || p.disposed) continue;
          if (p.sessionId === targetId || p.id === targetId) {
            targetPane = p;
            break;
          }
        }
        if (!targetPane) return false;
        const tab = tabs.find((t) => t.id === targetPane.tabId);
        if (!tab) return false;
        if (activeTabId !== tab.id) {
          tab.activePaneId = targetPane.id;
          activateTab(tab.id);
        } else {
          setActivePane(targetPane.id);
          focusPane(targetPane);
        }
        return true;
      },
      sendToActivePane: (text, options = {}) => sendTextToPane(activePane(), text, options),
      launchInNewTab: (command, options = {}) => launchCommandInNewTab(command, options),
      launchInActivePane: (command, slashCommand, options = {}) => launchCommandInActivePane(command, slashCommand, options),
      openFile: (filePath) => openFileInDrawer(filePath, null, activePane()?.stream?.cwd || currentProjectCwd()),
      onSummaryChange: (summary) => handleSwarmSummaryChange(summary),
    });
    return swarmCtrl;
  }

  function syncSwarmContext(force = false) {
    const pane = activePane();
    const nextCtx = {
      terminalId: pane && pane.kind === "local" && !pane.exited ? pane.sessionId : "",
      cwd: pane?.stream?.cwd || currentProjectCwd() || "",
      isAgyRunning: isPaneRunningAgy(pane),
    };
    const sig = `${nextCtx.terminalId}|${nextCtx.cwd}|${nextCtx.isAgyRunning ? 1 : 0}`;
    lastSwarmContextTerminalId = nextCtx.terminalId;
    lastSwarmContextCwd = nextCtx.cwd;
    const ctrl = ensureSwarmCtrl();
    if (!ctrl || typeof ctrl.setContext !== "function") return;
    if (!force && sig === lastSwarmContextSig) return;
    lastSwarmContextSig = sig;
    ctrl.setContext(nextCtx);
  }

  function openSwarmLauncher(prefill) {
    openRightDrawer("swarm");
    const ctrl = ensureSwarmCtrl();
    if (ctrl && typeof ctrl.openLauncher === "function") {
      ctrl.openLauncher(prefill);
    }
  }

  // ---------------------------------------------------------------------------
  // Warp 一体化右侧抽屉（产物列表 + File Explorer + 实时文件预览与编辑 + Git Diff + Workflows + Swarm）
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
    const isSwarm = rightDrawerTab === "swarm";
    if (drawer) {
      drawer.classList.toggle("hidden", !open);
      drawer.classList.toggle("is-wide", wide);
      drawer.classList.toggle("is-swarm", isSwarm && !wide);
      let effectiveWidth = open && rightDrawerWidth >= DRAWER_MIN_WIDTH ? rightDrawerWidth : 0;
      if (open && isSwarm && effectiveWidth > 0 && effectiveWidth < 380 && !swarmWidthManuallyAdjusted) {
        effectiveWidth = 420;
      }
      drawer.style.width = effectiveWidth ? `${effectiveWidth}px` : "";
    }
    if (resizer) {
      resizer.classList.toggle("hidden", !open);
    }
    filePreviewCtrl?.setVisible(visible && isShowingFilePreview());
    swarmCtrl?.setVisible?.(visible && isSwarm);
  }

  function openRightDrawer(tabName) {
    const next = ["outputs", "files", "changes", "workflows", "swarm"].includes(tabName) ? tabName : "";
    const prev = rightDrawerTab;
    rightDrawerTab = next;
    workflowsOpen = next === "workflows";
    writeStore(STORE.rightDrawerTab, next);
    if (next === "swarm") ensureSwarmCtrl();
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
    } else if (next === "swarm") {
      const alreadyShowingSwarm = prev === "swarm" && !!swarmHostEl?.isConnected;
      if (!alreadyShowingSwarm) renderRightDrawer();
      else syncSwarmDrawerTabBadge();
      swarmCtrl?.setVisible?.(visible);
      syncSwarmContext();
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
    const { loading, children } = explorerState;
    if (loading.has(dirPath)) return;
    loading.add(dirPath);
    try {
      const res = await api.listDir(dirPath);
      if (res && res.ok && Array.isArray(res.entries)) {
        const filtered = res.entries.filter((item) => item.name !== ".git" && item.name !== "node_modules");
        children.set(dirPath, filtered);
      }
    } catch {
      // 忽略权限错误
    } finally {
      loading.delete(dirPath);
      if (loading === explorerState.loading && rightDrawerTab === "files" && !isShowingFilePreview()) renderRightDrawer();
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
      silentNotFound: !!options.silentNotFound,
    });
    if (opened === false) {
      // 目标是目录：直接交给系统打开或忽略
      if (api && typeof api.openPath === "function") {
        const res = await api.openPath(filePath, baseCwd, "");
        return !!(res && res.ok);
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
    const preview = changesPreview;
    openRightDrawer("changes");
    if (!api || typeof api.gitWorkspaceDiff !== "function") {
      changesPreview.loading = false;
      changesPreview.error = "当前环境不支持 Diff 预览";
      renderRightDrawer();
      return;
    }
    try {
      const res = await api.gitWorkspaceDiff(cwd, { file: filePath, untracked: !!untracked });
      if (preview !== changesPreview) return;
      changesPreview.loading = false;
      if (!res || res.ok === false) {
        changesPreview.error = (res && res.error) || "加载 Diff 失败";
      } else {
        changesPreview.diffText = String(res.diff || res.patch || res.text || "");
        if (!changesPreview.diffText) changesPreview.error = "该文件暂无文本 Diff 内容";
      }
      renderRightDrawer();
    } catch (err) {
      if (preview !== changesPreview) return;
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

  function renderOutputsDrawerBody(allItems) {
    const pane = activePane();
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
      `  <div class="tw-wf-search">${ICONS.search}<input type="search" id="tw-exp-search" value="${esc(explorerState.searchQuery)}" placeholder="快速筛选项目文件…" /></div>` +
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
      const statusMeta = gitFileStatusMeta(f);
      const statSpan = (f.add || f.del)
        ? `<span class="tw-chg-nums"><em class="tw-git-add">+${f.add}</em> <em class="tw-git-del">-${f.del}</em></span>`
        : "";
      return `<button type="button" class="tw-chg-row" data-chg-file="${esc(f.path)}" data-chg-untracked="${f.untracked ? "1" : "0"}" title="${esc(f.path)}">` +
        `  <span class="tw-chg-badge is-${statusMeta.cls}" title="${statusMeta.label}">${statusMeta.glyph}</span>` +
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
    const showPreview = isShowingFilePreview();
    const outputs = rightDrawerTab === "outputs" && !showPreview ? collectPaneOutputs(pane) : null;
    const outCount = outputs?.length ?? collectPaneOutputs(pane, true);
    const outBadge = outCount ? `<span class="tw-drawer-cnt">${outCount}</span>` : "";
    const changeCount = pane?.gitStats?.ok ? pane.gitStats.fileCount : 0;
    const countBadge = changeCount ? `<span class="tw-drawer-cnt">${changeCount}</span>` : "";
    const swarmBadgeText = getSwarmActiveBadgeText();
    const swarmBadge = swarmBadgeText ? `<span class="tw-drawer-cnt">${esc(swarmBadgeText)}</span>` : "";

    let bodyHtml = "";
    if (rightDrawerTab === "outputs") bodyHtml = showPreview ? "" : renderOutputsDrawerBody(outputs);
    else if (rightDrawerTab === "files") bodyHtml = showPreview ? "" : renderFilesDrawerBody();
    else if (rightDrawerTab === "changes") bodyHtml = renderChangesDrawerBody();
    else if (rightDrawerTab === "swarm") bodyHtml = ensureSwarmCtrl() ? "" : `<div class="tw-empty-filter">Antigravity 蜂群模块未加载</div>`;
    else bodyHtml = renderWorkflowsBodyHtml();

    const prevOutScrollTop = rightDrawerTab === "outputs" ? (drawer.querySelector(".tw-out-scroll")?.scrollTop || 0) : 0;
    const prevChgScrollTop = rightDrawerTab === "changes" ? (drawer.querySelector(".tw-chg-list")?.scrollTop || 0) : 0;
    const prevTabsScrollLeft = drawer.querySelector(".tw-drawer-tab-strip")?.scrollLeft || 0;
    const activeSearchEl = document.activeElement && drawer.contains(document.activeElement)
      && ["tw-out-search", "tw-exp-search", "tw-wf-search-input"].includes(document.activeElement.id)
      ? {
        id: document.activeElement.id,
        start: document.activeElement.selectionStart,
        end: document.activeElement.selectionEnd,
      }
      : null;

    // 若当前挂载着持久化编辑器或蜂群面板，先安全摘离以免 innerHTML 销毁内部事件状态与滚动位置
    if (filePreviewCtrl && filePreviewCtrl.rootEl.parentElement) {
      filePreviewCtrl.rootEl.remove();
    }
    if (swarmHostEl && swarmHostEl.parentElement) {
      swarmHostEl.remove();
    }

    drawer.innerHTML =
      `<div class="tw-drawer-tabs">` +
      `  <div class="tw-drawer-tab-strip" role="tablist">` +
      `    <button type="button" class="tw-drawer-tab${rightDrawerTab === "outputs" ? " active" : ""}" data-drawer-tab="outputs">${ICONS.grid}<span>产物</span>${outBadge}</button>` +
      `    <button type="button" class="tw-drawer-tab${rightDrawerTab === "files" ? " active" : ""}" data-drawer-tab="files">${ICONS.fileTree}<span>文件</span></button>` +
      `    <button type="button" class="tw-drawer-tab${rightDrawerTab === "changes" ? " active" : ""}" data-drawer-tab="changes">${ICONS.diff}<span>改动</span>${countBadge}</button>` +
      `    <button type="button" class="tw-drawer-tab${rightDrawerTab === "workflows" ? " active" : ""}" data-drawer-tab="workflows">${ICONS.workflow}<span>工作流</span></button>` +
      `    <button type="button" class="tw-drawer-tab${rightDrawerTab === "swarm" ? " active" : ""}" data-drawer-tab="swarm">${ICONS.swarm}<span>蜂群</span>${swarmBadge}</button>` +
      `  </div>` +
      `  <div class="tw-drawer-actions">` +
      `    <button type="button" class="tw-mini-btn" data-drawer-close title="收起抽屉" aria-label="收起抽屉">${ICONS.close}</button>` +
      `  </div>` +
      `</div>` +
      `<div class="tw-drawer-content">${bodyHtml}</div>`;

    const tabStrip = drawer.querySelector(".tw-drawer-tab-strip");
    if (tabStrip) {
      if (prevTabsScrollLeft > 0) tabStrip.scrollLeft = prevTabsScrollLeft;
      const activeTabBtn = tabStrip.querySelector(".tw-drawer-tab.active");
      if (activeTabBtn && typeof activeTabBtn.scrollIntoView === "function") {
        activeTabBtn.scrollIntoView({ block: "nearest", inline: "nearest" });
      }
    }

    if (rightDrawerTab === "swarm") {
      const contentEl = drawer.querySelector(".tw-drawer-content");
      const ctrl = ensureSwarmCtrl();
      if (ctrl && contentEl) {
        if (!swarmHostEl) {
          swarmHostEl = document.createElement("div");
          swarmHostEl.className = "tw-swarm-host";
          swarmHostEl.id = "tw-swarm-host";
        }
        contentEl.appendChild(swarmHostEl);
        if (!swarmMounted && typeof ctrl.mount === "function") {
          swarmMounted = true;
          ctrl.mount(swarmHostEl);
        }
        ctrl.setVisible?.(visible);
        syncSwarmContext();
      }
    } else if (showPreview && filePreviewCtrl) {
      filePreviewCtrl.mount(drawer.querySelector(".tw-drawer-content"));
      filePreviewCtrl.setVisible(visible);
    } else if (rightDrawerTab === "outputs" && prevOutScrollTop > 0) {
      const nextScroll = drawer.querySelector(".tw-out-scroll");
      if (nextScroll) nextScroll.scrollTop = prevOutScrollTop;
    } else if (rightDrawerTab === "changes" && prevChgScrollTop > 0) {
      const nextScroll = drawer.querySelector(".tw-chg-list");
      if (nextScroll) nextScroll.scrollTop = prevChgScrollTop;
    }

    bindRightDrawerEvents(drawer);
    if (activeSearchEl) {
      const restored = drawer.querySelector(`#${activeSearchEl.id}`);
      if (restored) {
        restored.focus();
        if (typeof activeSearchEl.start === "number" && typeof restored.setSelectionRange === "function") {
          restored.setSelectionRange(activeSearchEl.start, activeSearchEl.end ?? activeSearchEl.start);
        }
      }
    }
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
      `<div class="tw-drawer-subhead">` +
      `  <div class="tw-wf-search">${ICONS.search}<input type="search" id="tw-wf-search-input" value="${esc(workflowQuery)}" placeholder="搜索工作流模板…" /></div>` +
      `  <button type="button" class="tw-mini-btn${workflowComposerMode === "new" ? " active" : ""}" data-wf-open-form="new" title="新建工作流">${ICONS.plus}</button>` +
      `  <button type="button" class="tw-mini-btn${workflowComposerMode === "import" ? " active" : ""}" data-wf-open-form="import" title="导入 Warp YAML">${ICONS.importIcon}</button>` +
      `</div>` +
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
    const tabStrip = drawer.querySelector(".tw-drawer-tab-strip");
    if (tabStrip) {
      tabStrip.addEventListener("wheel", (event) => {
        if (tabStrip.scrollWidth <= tabStrip.clientWidth) return;
        if (Math.abs(event.deltaY) > Math.abs(event.deltaX)) {
          event.preventDefault();
          tabStrip.scrollLeft += event.deltaY;
        }
      }, { passive: false });
    }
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
          const { root, children } = explorerState;
          const res = await api.searchWorkspaceEntries(root, q, "file").catch(() => null);
          if (explorerState.children !== children || explorerState.searchQuery.trim() !== q) return;
          explorerState.searchResults = res?.ok && Array.isArray(res.entries) ? res.entries.slice(0, 60) : [];
          if (rightDrawerTab === "files" && !isShowingFilePreview()) renderRightDrawer();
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
      if (rightDrawerTab === "swarm" && swarmHostEl && swarmHostEl.contains(event.target)) {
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
        const base = activePane()?.stream?.cwd || currentProjectCwd();
        if (isDirectOpenClick(event)) {
          await openOutputFileLink(outOpen.dataset.outOpen, null, base, { external: true });
        } else {
          await openFileInDrawer(outOpen.dataset.outOpen, null, base, { drawerTab: "outputs" });
        }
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
        if (isDirectOpenClick(event)) {
          await openOutputFileLink(fileBtn.dataset.expFile, null, base, { external: true });
        } else {
          await openFileInDrawer(fileBtn.dataset.expFile, null, base, { source: fromChanges });
        }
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
          insertTextIntoTerminal(pane, rendered);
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

  function isDirectOpenClick(event) {
    if (typeof TerminalXterm !== "undefined" && typeof TerminalXterm.isDirectOpenClick === "function") {
      return TerminalXterm.isDirectOpenClick(event);
    }
    const mac = isMacPlatform();
    return !!(event && (mac ? (event.metaKey && !event.ctrlKey) : (event.ctrlKey && !event.metaKey)));
  }

  function openExternalUrl(raw) {
    const url = /^https?:\/\//i.test(raw) ? raw : `http://${raw}`;
    api?.openExternal?.(url);
  }

  function openTerminalUri(rawUri, pane = null, event = null) {
    const target = typeof TerminalXterm !== "undefined" && typeof TerminalXterm.classifyTerminalUri === "function"
      ? TerminalXterm.classifyTerminalUri(rawUri)
      : null;
    if (!target) return;
    if (target.kind === "file") {
      openOutputFileLink(target.value, target.line, pane?.stream?.cwd || currentProjectCwd(), {
        external: isDirectOpenClick(event),
      });
      return;
    }
    openExternalUrl(target.value);
  }

  async function openOutputFileExternally(filePath, baseCwd, options = {}) {
    if (!api || typeof api.openPath !== "function") return false;
    const res = await api.openPath(filePath, baseCwd, "");
    if (res && res.ok) {
      if (res.revealed) {
        const fm = isMacPlatform() ? "访达" : "资源管理器";
        toast(`没有可打开此类文件的应用，已在${fm}中显示`);
      }
      return true;
    }
    if (res && res.exists === false) {
      if (!options.silentNotFound) toast("文件不存在或已被移动", "warning", 2200);
      return false;
    }
    if (res && res.ok === false && !options.silentNotFound) toast(res.error || "无法打开文件", "warning", 2200);
    return false;
  }

  function buildFileLinkCandidates(filePath, lineStr, fallbacks) {
    const primaryLine = lineStr && Number.isFinite(Number(lineStr)) ? Number(lineStr) : null;
    const rawList = [{ path: filePath, line: primaryLine }];
    if (Array.isArray(fallbacks)) {
      for (const item of fallbacks) {
        if (typeof item === "string" && item.trim()) {
          rawList.push({ path: item.trim(), line: primaryLine });
        } else if (item && typeof item.path === "string" && item.path.trim()) {
          const fbLine = item.line != null && Number.isFinite(Number(item.line)) ? Number(item.line) : primaryLine;
          rawList.push({ path: item.path.trim(), line: fbLine });
        }
      }
    }
    const seen = new Set();
    return rawList.filter((item) => {
      if (!item.path) return false;
      const key = item.path.toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  async function openOutputFileLink(filePath, lineStr, cwd, options = {}) {
    const baseCwd = cwd || activePane()?.stream?.cwd || currentProjectCwd();
    const candidates = buildFileLinkCandidates(filePath, lineStr, options.fallbacks);
    for (let i = 0; i < candidates.length; i += 1) {
      const candidate = candidates[i];
      const silentNotFound = i < candidates.length - 1;
      // Ctrl+点击（Windows/Linux）或 Command+点击（macOS）直接调用系统默认应用打开
      if (options.external) {
        if (await openOutputFileExternally(candidate.path, baseCwd, { silentNotFound })) return;
        continue;
      }
      if (visible && api && typeof api.previewFile === "function") {
        if (await openFileInDrawer(candidate.path, candidate.line, baseCwd, { silentNotFound })) return;
        continue;
      }
      if (typeof FilePreviewDock !== "undefined" && FilePreviewDock && typeof FilePreviewDock.open === "function") {
        try {
          const opened = await FilePreviewDock.open({
            path: candidate.path,
            cwd: baseCwd,
            line: candidate.line,
            silentNotFound,
          });
          if (opened === true) return;
          if (opened === false) {
            if (await openOutputFileExternally(candidate.path, baseCwd, { silentNotFound })) return;
          }
          continue;
        } catch {
          // 回退系统打开
        }
      }
      if (await openOutputFileExternally(candidate.path, baseCwd, { silentNotFound })) return;
    }
  }

  function findTerminalLinks(terminal, lineNumber, pane = null) {
    if (typeof TerminalXterm !== "undefined" && typeof TerminalXterm.findBufferLinks === "function") {
      return TerminalXterm.findBufferLinks(terminal, lineNumber, {
        maxRows: MAX_LINK_ROWS,
        getCwd: () => pane?.stream?.cwd || currentProjectCwd(),
        onOpenUrl: (url) => openExternalUrl(url),
        onOpenFile: (filePath, line, baseCwd, opts) => openOutputFileLink(filePath, line, baseCwd, opts),
        hover: pane?.linkHover || null,
      });
    }
    return [];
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
    const seq = ++openContextSeq;
    const root = panel();
    if (root) root.classList.remove("hidden");

    const hasExplicitNewTab = !!(options && (options.sshConnectionId || options.profileId || options.prefillCommand || options.cwd));
    // 已有打开的终端标签且不是显式新建标签：立即可见、自适应并聚焦，配置与 SSH 连接列表放后台刷新，切换零阻塞。
    if (!hasExplicitNewTab && tabs.length) {
      Promise.all([refreshProfiles(), refreshSshConnections()]).catch(() => {});
    } else {
      await Promise.all([refreshProfiles(), refreshSshConnections()]);
      if (!visible || seq !== openContextSeq) return;
    }

    if (hasExplicitNewTab) {
      await createTab(options);
    } else if (!tabs.length) {
      if (!initialTabPromise) {
        initialTabPromise = createTab({ profileId: readStore(STORE.defaultProfile, "") || defaultProfileId })
          .finally(() => { initialTabPromise = null; });
      }
      await initialTabPromise;
    } else {
      renderTabs();
      const canvas = panel()?.querySelector("#tw-canvas");
      const currentTab = activeTab();
      const alreadyMounted = !!(canvas && currentTab && canvas.dataset.renderedTabId === currentTab.id && canvas.childElementCount > 0);
      if (alreadyMounted) {
        requestAnimationFrame(() => {
          for (const ref of TerminalBlocks.layout.collectPanes(currentTab.tree)) {
            const p = panes.get(ref.paneId);
            if (!p || !p.xtermOpened || !p.terminal || p.disposed) continue;
            const buf = p.terminal.buffer?.active;
            if (buf && buf.viewportY >= buf.baseY) {
              if (p.scrollGuard) p.scrollGuard.snapToBottom();
              else p.terminal.scrollToBottom();
            } else {
              p.scrollGuard?.syncViewport();
            }
            p.terminal.refresh(0, Math.max(0, p.terminal.rows - 1));
          }
        });
      } else {
        renderCanvas();
      }
      syncTopToolbarState();
      scheduleFitAll({ immediate: true });
      const pane = activePane();
      if (pane) {
        refreshGitStats(pane);
        flushDeferredPaneMediaScan(pane);
        focusPane(pane);
      }
    }

    if (!visible || seq !== openContextSeq) return;
    ensureLiveGitPolling();
    ensureSwarmCtrl();
    syncSwarmContext(true);
    if (rightDrawerTab) openRightDrawer(rightDrawerTab);
    filePreviewCtrl?.setVisible(visible && isShowingFilePreview());
    swarmCtrl?.setVisible?.(visible && rightDrawerTab === "swarm");
  }

  function clearContext() {
    visible = false;
    openContextSeq += 1;
    filePreviewCtrl?.setVisible(false);
    swarmCtrl?.setVisible?.(false);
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
    hideAllPaneSuggests();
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
    openSwarmLauncher,
    openCommandPalette,
    isOpen: () => visible,
  };
})();
