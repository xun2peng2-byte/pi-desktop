// ============================================================================
// pi desktop — 主窗口内置代码编辑器面板（#editor-panel）
// 与 Git / 数据库 / SSH / 终端模式同级的全宽中栏面板：
// - 左侧可调宽项目文件树（按需展开、路径筛选、新建文件/文件夹、重命名、移入回收站）
// - 右侧多标签 CodeMirror 6 编辑器（语法高亮、保存与冲突检测、源码/对比 HEAD 切换、
//   Markdown/CSV/HTML/图片/PDF/音视频预览）
// - 顶部统一面板头：工作区切换、快速打开文件（Ctrl/Cmd+P）、保留「在 Winc 中打开」次级入口
// - 底部状态栏：Git 分支与增删行数、光标行列、编码/换行符/语言/文件大小
// ============================================================================
"use strict";

/* global escapeHtml, projectName, isEmptyProjectCwd, pickAndAddProject, activeThemeBase, Markdown, UiMenu, PiPlatform, WorkspaceTabs */

window.EditorPanel = (() => {
  const POLL_MS = 1500;
  const CSV_ROW_LIMIT = 2000;
  const TREE_ENTRY_LIMIT = 1000;
  const EDITOR_RUNTIME = "../../assets/editor/pi-editor.js";
  const DIFF_LAYOUT_KEY = "piDesktop.editorDiffLayout";
  const SIDEBAR_WIDTH_KEY = "piDesktop.editorSidebarWidth";
  const SIDEBAR_COLLAPSED_KEY = "piDesktop.editorSidebarCollapsed";
  const DEFAULT_SIDEBAR_WIDTH = 252;
  const MIN_SIDEBAR_WIDTH = 180;
  const MAX_SIDEBAR_WIDTH = 460;

  const ICONS = {
    code: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M5.4 4.5L2 8l3.4 3.5M10.6 4.5L14 8l-3.4 3.5M9.1 3.2L6.9 12.8" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    folder: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2.2 4.3a1 1 0 011-1h2.7l1.2 1.4h5.7a1 1 0 011 1v6a1 1 0 01-1 1H3.2a1 1 0 01-1-1z"/></svg>',
    file: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 2.2h5.2l2.8 2.8v8.8H4zM9.2 2.2V5H12"/></svg>',
    caret: '<svg class="ep-caret" viewBox="0 0 16 16" aria-hidden="true"><path d="M4.5 6.5L8 10l3.5-3.5"/></svg>',
    search: '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="7" cy="7" r="4.2"/><path d="M10.2 10.2l3.2 3.2" stroke-linecap="round"/></svg>',
    sidebar: '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="2.2" y="2.8" width="11.6" height="10.4" rx="2.2"/><path d="M6.1 2.8v10.4"/></svg>',
    external: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M6.5 3.5h6v6M12.3 3.7L6.5 9.5"/></svg>',
    close: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4.2 4.2l7.6 7.6M11.8 4.2l-7.6 7.6"/></svg>',
    newFile: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 2.2h5l3 3v8.6H4zM9 2.2V5h3M8 7.6v3.6M6.2 9.4h3.6"/></svg>',
    newFolder: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2.2 4.4a1 1 0 011-1h2.6l1.3 1.4h5.7a1 1 0 011 1v5.8a1 1 0 01-1 1H3.2a1 1 0 01-1-1zM8 7.4v3.2M6.4 9h3.2"/></svg>',
    collapseAll: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4.5 6L8 3.2 11.5 6M4.5 10L8 12.8 11.5 10M3 8h10"/></svg>',
    reload: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M13 8a5 5 0 11-1.6-3.7M13 2.5v3h-3"/></svg>',
    chevronRight: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M6 4l4 4-4 4"/></svg>',
    chevronDown: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 6l4 4 4-4"/></svg>',
    more: '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="3.5" cy="8" r="1.1" fill="currentColor" stroke="none"/><circle cx="8" cy="8" r="1.1" fill="currentColor" stroke="none"/><circle cx="12.5" cy="8" r="1.1" fill="currentColor" stroke="none"/></svg>',
    open: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M6.5 3.5h6v6M12.3 3.7L6.5 9.5M10.5 9.5v3h-7v-7h3"/></svg>',
    branch: '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="4.5" cy="4" r="1.7"/><circle cx="4.5" cy="12" r="1.7"/><circle cx="11.5" cy="6" r="1.7"/><path d="M4.5 5.7v4.6M11.5 7.7c0 2.3-2.3 2.9-4.6 2.1"/></svg>',
    up: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4.5 9.5L8 6l3.5 3.5"/></svg>',
    down: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4.5 6.5L8 10l3.5-3.5"/></svg>',
  };

  let ctx = null;
  let rootEl = null;
  let mounted = false;
  let isOpen = false;
  let currentCwd = null;
  let diffLayout = "split";
  let sidebarWidth = DEFAULT_SIDEBAR_WIDTH;
  let sidebarCollapsed = false;
  let pollTimer = null;
  let pollBusy = false;
  let editorPromise = null;
  let themeObserver = null;
  let docEventsBound = false;

  // 每个工作区 cwd 一份独立上下文，切项目或切回会话时无损保留已打开标签与展开目录
  const workspaces = new Map();

  // 易失 UI 状态（弹窗 / 快速打开 / 右键菜单）
  let projPopOpen = false;
  let projQuery = "";
  let quickOpen = false;
  let quickQuery = "";
  let quickEntries = [];
  let quickIndex = 0;
  let quickTimer = null;
  let quickSeq = 0;
  let filterSearchTimer = null;
  let filterSearchSeq = 0;
  let ctxMenuState = null; // { targetPath, kind, name, x, y }

  const modKeyLabel = () => (typeof PiPlatform !== "undefined" && PiPlatform.isMac ? "⌘" : "Ctrl+");

  function readPref(key, fallback) {
    try {
      const value = localStorage.getItem(key);
      return value == null ? fallback : value;
    } catch {
      return fallback;
    }
  }

  function writePref(key, value) {
    try {
      localStorage.setItem(key, String(value));
    } catch {
      // 隐私模式或存储受限时忽略
    }
  }

  function normKey(value) {
    return String(value || "").replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  }

  function relativeToRoot(targetPath, rootDir) {
    if (!targetPath) return "";
    if (!rootDir) return targetPath;
    const normTarget = targetPath.replace(/\\/g, "/");
    const normRoot = rootDir.replace(/\\/g, "/").replace(/\/+$/, "");
    const cmpTarget = normTarget.toLowerCase();
    const cmpRoot = normRoot.toLowerCase();
    if (cmpTarget === cmpRoot) return "";
    if (cmpTarget.startsWith(cmpRoot + "/")) return normTarget.slice(normRoot.length + 1);
    return normTarget;
  }

  function dirnameOf(filePath) {
    const clean = String(filePath || "").replace(/[\\/]+$/, "");
    const idx = Math.max(clean.lastIndexOf("/"), clean.lastIndexOf("\\"));
    return idx > 0 ? clean.slice(0, idx) : clean;
  }

  function basenameOf(filePath) {
    const clean = String(filePath || "").replace(/[\\/]+$/, "");
    const idx = Math.max(clean.lastIndexOf("/"), clean.lastIndexOf("\\"));
    return idx >= 0 ? clean.slice(idx + 1) : clean;
  }

  function joinPath(dir, rel) {
    const sep = dir.includes("\\") && !dir.includes("/") ? "\\" : "/";
    return dir.replace(/[\\/]+$/, "") + sep + rel.replace(/^[\\/]+/, "").replace(/[\\/]+/g, sep);
  }

  function getWorkspace(cwd) {
    const key = cwd || "__none__";
    let ws = workspaces.get(key);
    if (!ws) {
      ws = {
        cwd: cwd || null,
        tabs: [],
        activeToken: null,
        treeDirs: new Map(),
        selectedPath: cwd || null,
        selectedKind: "dir",
        filterQuery: "",
        filterMatches: null,
        filterLoading: false,
        gitInfo: null,
      };
      workspaces.set(key, ws);
    }
    return ws;
  }

  function activeWs() {
    return getWorkspace(currentCwd);
  }

  function activeTab() {
    const ws = activeWs();
    return ws.tabs.find((tab) => tab.token === ws.activeToken) || null;
  }

  function validWorkspaceCwd(candidate) {
    if (!candidate || typeof candidate !== "string") return null;
    const trimmed = candidate.trim();
    if (!trimmed) return null;
    if (typeof isEmptyProjectCwd === "function" && isEmptyProjectCwd(trimmed)) return null;
    return trimmed;
  }

  function resolveInitialCwd(requested) {
    const explicit = validWorkspaceCwd(requested);
    if (explicit) return explicit;
    const existing = validWorkspaceCwd(currentCwd);
    if (existing) return existing;
    const stateCwd = validWorkspaceCwd(ctx?.state?.cwd);
    if (stateCwd) return stateCwd;
    const projects = (ctx?.state?.projects || []).map(validWorkspaceCwd).filter(Boolean);
    return projects[0] || null;
  }

  function fileIconClass(name, isDir) {
    if (isDir) return "dir";
    const lower = String(name || "").toLowerCase();
    if (lower === "dockerfile" || lower.startsWith("dockerfile.") || lower.endsWith(".dockerfile")) return "sh";
    if (lower === "makefile" || lower === "gnumakefile") return "sh";
    const ext = (lower.includes(".") ? lower.split(".").pop() : "");
    if (["js", "mjs", "cjs", "jsx"].includes(ext)) return "js";
    if (["ts", "mts", "cts", "tsx"].includes(ext)) return "ts";
    if (["py", "pyw", "pyi"].includes(ext)) return "py";
    if (ext === "rs") return "rs";
    if (ext === "go") return "go";
    if (["java", "kt", "kts", "scala", "groovy", "gradle"].includes(ext)) return "java";
    if (["c", "h", "cpp", "cc", "cxx", "hpp", "hh", "hxx", "cs", "swift"].includes(ext)) return "cpp";
    if (["html", "htm", "xhtml", "vue", "svelte", "xml", "svg"].includes(ext)) return "html";
    if (["css", "scss", "sass", "less"].includes(ext)) return "css";
    if (["json", "jsonc", "json5", "yaml", "yml", "toml", "ini", "conf", "cfg"].includes(ext)) return "json";
    if (["sh", "bash", "zsh", "ps1", "bat", "cmd"].includes(ext)) return "sh";
    if (["sql", "ddl", "dml"].includes(ext)) return "sql";
    if (["md", "markdown", "mdx"].includes(ext)) return "md";
    return "";
  }

  function languageLabel(tab) {
    if (!tab) return "";
    const lowerName = String(tab.name || "").toLowerCase();
    const byName = {
      dockerfile: "Dockerfile",
      containerfile: "Dockerfile",
      makefile: "Makefile",
      gnumakefile: "Makefile",
      "cmakelists.txt": "CMake",
      "cargo.lock": "TOML",
      "poetry.lock": "TOML",
      "uv.lock": "TOML",
      gemfile: "Ruby",
      rakefile: "Ruby",
      podfile: "Ruby",
      jenkinsfile: "Groovy",
      "nginx.conf": "Nginx",
      ".bashrc": "Shell",
      ".bash_profile": "Shell",
      ".zshrc": "Shell",
      ".zprofile": "Shell",
      ".profile": "Shell",
      ".gitignore": "Git Ignore",
      ".gitattributes": "Git Attributes",
      ".editorconfig": "EditorConfig",
      ".env": "Env",
    };
    if (byName[lowerName]) return byName[lowerName];
    if (lowerName.startsWith("dockerfile.") || lowerName.endsWith(".dockerfile")) return "Dockerfile";
    if (lowerName.startsWith(".env.")) return "Env";
    const map = {
      js: "JavaScript", mjs: "JavaScript", cjs: "JavaScript", jsx: "JSX",
      ts: "TypeScript", mts: "TypeScript", cts: "TypeScript", tsx: "TSX",
      py: "Python", pyw: "Python", pyi: "Python",
      rs: "Rust", go: "Go", java: "Java",
      c: "C", h: "C/C++", cpp: "C++", cc: "C++", cxx: "C++", hpp: "C++", hh: "C++", hxx: "C++",
      cs: "C#", csx: "C#", kt: "Kotlin", kts: "Kotlin", swift: "Swift",
      scala: "Scala", sc: "Scala", dart: "Dart", m: "Objective-C", mm: "Objective-C++",
      php: "PHP", phtml: "PHP", rb: "Ruby", rake: "Ruby", gemspec: "Ruby",
      lua: "Lua", pl: "Perl", pm: "Perl", r: "R",
      groovy: "Groovy", gradle: "Gradle", proto: "Protobuf", cmake: "CMake",
      hs: "Haskell", clj: "Clojure", cljs: "Clojure", edn: "Clojure", erl: "Erlang",
      md: "Markdown", markdown: "Markdown", mdx: "MDX",
      json: "JSON", jsonl: "JSONL", jsonc: "JSONC", json5: "JSON5",
      css: "CSS", scss: "SCSS", sass: "Sass", less: "Less",
      html: "HTML", htm: "HTML", xhtml: "HTML", vue: "Vue", svelte: "Svelte",
      sh: "Shell", zsh: "Shell", bash: "Shell", ksh: "Shell", mk: "Makefile",
      ps1: "PowerShell", psm1: "PowerShell", psd1: "PowerShell", bat: "Batch", cmd: "Batch",
      sql: "SQL", ddl: "SQL", dml: "SQL",
      yml: "YAML", yaml: "YAML", toml: "TOML", xml: "XML", svg: "SVG", plist: "XML",
      ini: "INI", cfg: "Conf", conf: "Conf", properties: "Properties", env: "Env",
      diff: "Diff", patch: "Patch", nginx: "Nginx",
      csv: "CSV", tsv: "TSV", pdf: "PDF",
    };
    if (map[tab.ext]) return map[tab.ext];
    if (tab.kind === "image") return "图片";
    if (tab.kind === "video") return "视频";
    if (tab.kind === "audio") return "音频";
    if (tab.kind === "binary" || tab.kind === "office") return (tab.ext || "Binary").toUpperCase();
    return tab.ext ? tab.ext.toUpperCase() : "纯文本";
  }

  function formatSize(bytes) {
    if (!Number.isFinite(bytes)) return "";
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  }

  // -------------------------------------------------------------------------
  // 初始化 & DOM 骨架
  // -------------------------------------------------------------------------

  function init(context) {
    ctx = context;
    diffLayout = readPref(DIFF_LAYOUT_KEY, "split") === "unified" ? "unified" : "split";
    const savedWidth = Number(readPref(SIDEBAR_WIDTH_KEY, String(DEFAULT_SIDEBAR_WIDTH)));
    if (Number.isFinite(savedWidth) && savedWidth >= MIN_SIDEBAR_WIDTH && savedWidth <= MAX_SIDEBAR_WIDTH) {
      sidebarWidth = savedWidth;
    }
    sidebarCollapsed = readPref(SIDEBAR_COLLAPSED_KEY, "0") === "1";

    if (!themeObserver && typeof MutationObserver !== "undefined") {
      themeObserver = new MutationObserver(() => {
        for (const ws of workspaces.values()) {
          for (const tab of ws.tabs) {
            if (tab && tab.view) applyTheme(tab);
          }
        }
      });
      themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    }
  }

  function ensureMounted() {
    rootEl = document.getElementById("editor-panel");
    if (!rootEl || mounted) return;
    mounted = true;
    const mod = modKeyLabel();
    rootEl.innerHTML =
      `<header class="ui-panel-head ep-head">` +
      `  <div class="ui-panel-title">${ICONS.code}<span>编辑器</span></div>` +
      `  <div class="ui-panel-context">` +
      `    <div class="picker-anchor ep-proj-anchor">` +
      `      <button type="button" class="ep-proj-chip" id="ep-proj-btn" aria-haspopup="listbox" aria-expanded="false">` +
      `        ${ICONS.folder}<span class="ep-proj-name" id="ep-proj-name">选择项目</span>${ICONS.caret}` +
      `      </button>` +
      `      <div class="picker-popover ep-proj-pop hidden" id="ep-proj-pop" role="dialog" aria-label="切换编辑器项目"></div>` +
      `    </div>` +
      `  </div>` +
      `  <div class="ui-panel-actions">` +
      '<button type="button" class="btn" id="ep-project-search" data-tip="项目全文搜索与替换">全文</button>' +
      '<button type="button" class="btn" id="ep-split" data-tip="与另一个已打开的文件左右分屏">分屏</button>' +
      '<button type="button" class="btn" id="ep-ai" data-tip="发送到对话或行内修改">选区 AI</button>' +
      '<button type="button" class="btn" id="ep-lang" data-tip="JS / TS 定义与诊断 · F12">定义</button>' +
      '<button type="button" class="btn" id="ep-history" data-tip="当前文件的历史和逐行归属">历史</button>' +
      `    <button type="button" class="ep-quick-btn" id="ep-quick-trigger" data-tip="快速打开项目文件（${mod}P）" aria-label="快速打开文件">` +
      `      ${ICONS.search}<span class="ep-quick-btn-label">快速打开文件…</span><span class="ep-kbd">${mod}P</span>` +
      `    </button>` +
      `    <button type="button" class="ui-icon-btn ep-toggle-tree" id="ep-toggle-tree" data-tip="显示/隐藏文件树" aria-label="显示或隐藏文件树" aria-pressed="true">${ICONS.sidebar}</button>` +
      `    <button type="button" class="ep-winc-btn" id="ep-open-winc" data-tip="在外部 Winc 编辑器中打开" aria-label="在 Winc 中打开">` +
      `      <span>在 Winc 中打开</span>${ICONS.external}` +
      `    </button>` +
      `    <button type="button" class="ui-icon-btn" id="ep-close-panel" data-tip="返回会话" aria-label="关闭编辑器返回会话">${ICONS.close}</button>` +
      `  </div>` +
      `</header>` +
      `<div class="ep-body">` +
      `  <aside class="ep-explorer" id="ep-explorer" aria-label="项目文件资源管理器">` +
      `    <div class="ep-explorer-head">` +
      `      <span class="ep-explorer-title">文件</span>` +
      `      <div class="ep-explorer-tools">` +
      `        <button type="button" class="ui-icon-btn" data-ep-tree-act="new-file" data-tip="新建文件" aria-label="新建文件">${ICONS.newFile}</button>` +
      `        <button type="button" class="ui-icon-btn" data-ep-tree-act="new-folder" data-tip="新建文件夹" aria-label="新建文件夹">${ICONS.newFolder}</button>` +
      `        <button type="button" class="ui-icon-btn" data-ep-tree-act="collapse-all" data-tip="折叠全部目录" aria-label="折叠全部目录">${ICONS.collapseAll}</button>` +
      `        <button type="button" class="ui-icon-btn" data-ep-tree-act="refresh" data-tip="刷新文件树" aria-label="刷新文件树">${ICONS.reload}</button>` +
      `      </div>` +
      `    </div>` +
      `    <div class="ep-explorer-search">` +
      `      ${ICONS.search}` +
      `      <input type="search" class="ep-filter-input" id="ep-filter-input" placeholder="筛选文件…" spellcheck="false" autocomplete="off" aria-label="筛选文件" />` +
      `      <button type="button" class="ep-filter-clear" id="ep-filter-clear" hidden aria-label="清空筛选">${ICONS.close}</button>` +
      `    </div>` +
      `    <div class="ep-tree-scroll" id="ep-tree-scroll" role="tree" aria-label="项目文件树"></div>` +
      `  </aside>` +
      `  <div class="ep-resizer" id="ep-resizer" data-tip="拖拽调整文件树宽度 · 双击恢复默认"></div>` +
      `  <div class="ep-workspace">` +
      `    <div class="ep-tabs hidden" id="ep-tabs"><div class="ep-tab-list" id="ep-tab-list" role="tablist" aria-label="已打开的文件"></div></div>` +
      `    <div class="ep-subhead hidden" id="ep-subhead">` +
      `      <div class="ep-breadcrumb" id="ep-breadcrumb"></div>` +
      `      <div class="ep-subhead-tools">` +
      `        <div class="ep-subhead-actions" id="ep-subhead-actions"></div>` +
      `        <div class="picker-anchor">` +
      `          <button type="button" class="fp-icon" id="ep-file-actions" data-tip="文件操作" aria-label="文件操作" aria-haspopup="menu" aria-expanded="false" aria-controls="ep-file-menu">${ICONS.more}</button>` +
      `          <div id="ep-file-menu" class="ui-menu ep-file-menu hidden" role="menu" aria-label="文件操作">` +
      `            <button class="ui-menu-item" type="button" role="menuitem" data-act="reload">重新读取文件</button>` +
      `            <button class="ui-menu-item" type="button" role="menuitem" data-act="copy">复制绝对路径</button>` +
      `            <button class="ui-menu-item" type="button" role="menuitem" data-act="reveal">显示文件位置</button>` +
      `            <button class="ui-menu-item" type="button" role="menuitem" data-act="open-default">用默认应用打开</button>` +
      `            <div class="ui-menu-sep" role="separator"></div>` +
      `            <button class="ui-menu-item" type="button" role="menuitem" data-act="open-winc">在 Winc 中打开</button>` +
      `            <button class="ui-menu-item" type="button" role="menuitem" data-act="diff-winc" hidden>在 Winc 中对比 HEAD</button>` +
      `          </div>` +
      `        </div>` +
      `      </div>` +
      `    </div>` +
      `    <div class="ep-stage" id="ep-stage"></div>` +
      `    <footer class="ep-statusbar" id="ep-statusbar">` +
      `      <div class="ep-status-left" id="ep-status-left"></div>` +
      `      <div class="ep-status-right" id="ep-status-right"></div>` +
      `    </footer>` +
      `  </div>` +
      `</div>` +
      `<div class="ep-quick-overlay hidden" id="ep-quick-overlay" role="dialog" aria-modal="true" aria-label="快速打开文件">` +
      `  <div class="ep-quick-dialog">` +
      `    <div class="ep-quick-input-wrap">${ICONS.search}<input type="text" class="ep-quick-input" id="ep-quick-input" placeholder="输入文件名或路径快速跳转…" spellcheck="false" autocomplete="off" /></div>` +
      `    <div class="ep-quick-list" id="ep-quick-list" role="listbox"></div>` +
      `  </div>` +
      `</div>` +
      `<div class="wtab-menu ep-ctx-menu hidden" id="ep-ctx-menu" role="menu"></div>`;

    bindDomEvents();
    applySidebarLayout();
  }

  const el = (id) => document.getElementById(id);

  function applySidebarLayout() {
    const explorer = el("ep-explorer");
    const resizer = el("ep-resizer");
    const toggleBtn = el("ep-toggle-tree");
    if (explorer) {
      explorer.style.setProperty("--ep-side-w", `${sidebarWidth}px`);
      explorer.classList.toggle("collapsed", sidebarCollapsed);
    }
    if (resizer) resizer.classList.toggle("hidden", sidebarCollapsed);
    if (toggleBtn) {
      toggleBtn.classList.toggle("active", !sidebarCollapsed);
      toggleBtn.setAttribute("aria-pressed", String(!sidebarCollapsed));
    }
  }

  // -------------------------------------------------------------------------
  // 事件绑定
  // -------------------------------------------------------------------------

  function bindDomEvents() {
    el("ep-proj-btn")?.addEventListener("click", (event) => {
      event.stopPropagation();
      toggleProjectPicker();
    });
    el("ep-proj-pop")?.addEventListener("click", onProjectPickerClick);
    el("ep-proj-pop")?.addEventListener("input", (event) => {
      if (event.target && event.target.id === "ep-proj-q") {
        projQuery = event.target.value || "";
        renderProjectPickerList();
      }
    });

    for (const name of ["project-search", "split", "ai", "lang", "history"]) {
      el("ep-" + name)?.addEventListener("click", () => editorAction(name));
    }
    el("ep-quick-trigger")?.addEventListener("click", () => openQuickOpen());
    el("ep-toggle-tree")?.addEventListener("click", () => {
      sidebarCollapsed = !sidebarCollapsed;
      writePref(SIDEBAR_COLLAPSED_KEY, sidebarCollapsed ? "1" : "0");
      applySidebarLayout();
    });
    el("ep-open-winc")?.addEventListener("click", () => launchExternalWinc());
    el("ep-close-panel")?.addEventListener("click", () => {
      if (window.WorkspaceTabs && !WorkspaceTabs.activateCurrentSession()) {
        WorkspaceTabs.closeTab(`editor:${currentCwd || ""}`);
      }
    });

    // 文件树顶部工具
    rootEl.querySelector(".ep-explorer-tools")?.addEventListener("click", (event) => {
      const btn = event.target.closest("[data-ep-tree-act]");
      if (!btn) return;
      const act = btn.dataset.epTreeAct;
      if (act === "new-file") promptCreateEntry("file");
      else if (act === "new-folder") promptCreateEntry("dir");
      else if (act === "collapse-all") collapseAllDirs();
      else if (act === "refresh") refreshExplorer();
    });

    // 文件筛选输入框
    el("ep-filter-input")?.addEventListener("input", (event) => {
      const ws = activeWs();
      ws.filterQuery = event.target.value || "";
      const clearBtn = el("ep-filter-clear");
      if (clearBtn) clearBtn.hidden = !ws.filterQuery;
      scheduleFilterSearch(ws);
      renderTree();
    });
    el("ep-filter-clear")?.addEventListener("click", () => {
      const ws = activeWs();
      ws.filterQuery = "";
      ws.filterMatches = null;
      ws.filterLoading = false;
      const input = el("ep-filter-input");
      if (input) {
        input.value = "";
        input.focus();
      }
      const clearBtn = el("ep-filter-clear");
      if (clearBtn) clearBtn.hidden = true;
      renderTree();
    });

    // 文件树点击与右键菜单
    const treeScroll = el("ep-tree-scroll");
    treeScroll?.addEventListener("click", onTreeClick);
    treeScroll?.addEventListener("contextmenu", onTreeContextMenu);

    // 拖拽调整文件树宽度
    bindResizer();

    // 标签栏事件
    const tabList = el("ep-tab-list");
    tabList?.addEventListener("click", onTabsClick);
    tabList?.addEventListener("auxclick", (event) => {
      const tabEl = event.target.closest("[data-ep-tab]");
      if (event.button === 1 && tabEl) closeTab(tabEl.dataset.epTab);
    });
    tabList?.addEventListener("wheel", (event) => {
      if (tabList.scrollWidth <= tabList.clientWidth) return;
      if (Math.abs(event.deltaY) > Math.abs(event.deltaX)) {
        event.preventDefault();
        tabList.scrollLeft += event.deltaY;
      }
    }, { passive: false });

    // 文件子工具栏 & 「⋯」菜单
    el("ep-subhead-actions")?.addEventListener("click", onSubheadClick);
    const fileActionsBtn = el("ep-file-actions");
    const fileMenuEl = el("ep-file-menu");
    if (fileActionsBtn && fileMenuEl && typeof UiMenu !== "undefined") {
      UiMenu.bind(fileActionsBtn, fileMenuEl, {
        onSelect(act) {
          fileActionsBtn.focus();
          const tab = activeTab();
          if (tab) runFileAction(act, tab);
        },
      });
    }

    // 编辑/预览舞台事件
    const stage = el("ep-stage");
    stage?.addEventListener("click", onStageClick);
    stage?.addEventListener("wheel", onStageWheel, { passive: false });

    // 状态栏点击（分支跳转 Git 面板）
    el("ep-statusbar")?.addEventListener("click", (event) => {
      if (event.target.closest("[data-ep-open-git]") && currentCwd && window.WorkspaceTabs) {
        WorkspaceTabs.openGitTab(currentCwd);
      }
    });

    // 快速打开浮层
    el("ep-quick-overlay")?.addEventListener("click", (event) => {
      if (event.target === el("ep-quick-overlay")) {
        closeQuickOpen();
        return;
      }
      const item = event.target.closest("[data-ep-quick-idx]");
      if (item) {
        const idx = Number(item.dataset.epQuickIdx);
        selectQuickOpenItem(idx);
      }
    });
    el("ep-quick-input")?.addEventListener("input", (event) => {
      quickQuery = event.target.value || "";
      quickIndex = 0;
      scheduleQuickSearch();
    });
    el("ep-quick-input")?.addEventListener("keydown", onQuickInputKeydown);

    // 文件树右键菜单
    el("ep-ctx-menu")?.addEventListener("click", onCtxMenuClick);

    if (!docEventsBound) {
      docEventsBound = true;
      document.addEventListener("mousedown", onDocumentMouseDown);
      document.addEventListener("keydown", onDocumentKeydown);
      document.addEventListener("visibilitychange", () => {
        if (!document.hidden && isOpen) pollActive();
      });
    }
  }

  function bindResizer() {
    const resizer = el("ep-resizer");
    if (!resizer) return;
    resizer.addEventListener("dblclick", () => {
      sidebarWidth = DEFAULT_SIDEBAR_WIDTH;
      writePref(SIDEBAR_WIDTH_KEY, sidebarWidth);
      applySidebarLayout();
    });
    resizer.addEventListener("mousedown", (event) => {
      if (event.button !== 0 || sidebarCollapsed) return;
      event.preventDefault();
      const startX = event.clientX;
      const startW = sidebarWidth;
      resizer.classList.add("dragging");
      document.body.style.userSelect = "none";
      const onMove = (moveEvent) => {
        const next = Math.min(MAX_SIDEBAR_WIDTH, Math.max(MIN_SIDEBAR_WIDTH, startW + (moveEvent.clientX - startX)));
        sidebarWidth = Math.round(next);
        applySidebarLayout();
      };
      const onUp = () => {
        resizer.classList.remove("dragging");
        document.body.style.userSelect = "";
        writePref(SIDEBAR_WIDTH_KEY, sidebarWidth);
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", onUp);
      };
      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", onUp);
    });
  }

  function onDocumentMouseDown(event) {
    if (!isOpen) return;
    if (projPopOpen && !event.target.closest(".ep-proj-anchor")) closeProjectPicker();
    if (ctxMenuState && !event.target.closest("#ep-ctx-menu")) closeCtxMenu();
  }

  async function editorAction(name, jump = false) {
    try {
      const ws = activeWs();
      const root = currentCwd;
      const tab = ws.tabs.find(t => t.view?.hasFocus) || activeTab();
      if (!root) throw new Error("请先选择项目");
      if (name === "split") {
        if (ws.secondary) ws.secondary = null;
        else {
          const other = ws.tabs.find(t => t !== tab && isTextTab(t) && !t.truncated && !t.error);
          if (!other || !isTextTab(tab)) throw new Error("请先打开两个文本文件");
          ws.secondary = other.token;
        }
        renderStage();
        return;
      }
      const mod = await import("./workbench/editor.mjs");
      const open = opts => { if (root === currentCwd) return openFile(opts); };
      if (name === "project-search") {
        const find = file => ws.tabs.find(t => normKey(t.displayPath) === normKey(file));
        return await mod.searchProject({ root, open, api: ctx.api, dirty: file => !!find(file)?.dirty,
          afterReplace: async files => {
            for (const entry of files) {
              const tab = find(entry.file);
              if (tab && !tab.dirty) { destroyEditor(tab); await reloadTab(tab); }
            }
            renderStage();
          } });
      }
      if (!tab?.view) throw new Error("请先打开源文件");
      if (name === "lang") return await mod.language({ api: ctx.api, tab, root, open, jump });
      if (name === "history") return await openGitHistory({ root, file: tab.resolved });
      mod.aiSelection({ api: ctx.api, tab, model: window.SideChat?.sideModel(), compose: (code, question, side) => {
        WorkspaceTabs.activateCurrentSession();
        if (side) return window.SideChat.open(code, question, true);
        appendToChatDraft(question + "\n\n" + code);
      } });
    } catch (error) { ctx.toast(error.message, "error"); }
  }

  function onDocumentKeydown(event) {
    if (!isOpen || event.defaultPrevented || document.querySelector("dialog[open]")) return;
    if (event.key === "F12") {
      event.preventDefault();
      editorAction("lang", true);
      return;
    }
    if ((event.ctrlKey || event.metaKey) && event.shiftKey && event.key.toLowerCase() === "h") {
      event.preventDefault();
      editorAction("project-search");
      return;
    }
    if (event.key === "Escape") {
      if (quickOpen) {
        event.preventDefault();
        closeQuickOpen();
        return;
      }
      if (ctxMenuState) {
        event.preventDefault();
        closeCtxMenu();
        return;
      }
      if (projPopOpen) {
        event.preventDefault();
        closeProjectPicker(true);
        return;
      }
    }
    const mod = event.ctrlKey || event.metaKey;
    if (mod && !event.shiftKey && !event.altKey) {
      const key = event.key.toLowerCase();
      if (key === "p") {
        if (document.querySelector(".modal-overlay:not(.hidden)")) return;
        event.preventDefault();
        openQuickOpen();
      } else if (key === "w" && activeTab()) {
        if (document.querySelector(".modal-overlay:not(.hidden)")) return;
        event.preventDefault();
        closeTab(activeTab().token);
      } else if (key === "s" && activeTab()) {
        if (document.querySelector(".modal-overlay:not(.hidden)")) return;
        event.preventDefault();
        save(activeTab());
      }
    }
  }

  // -------------------------------------------------------------------------
  // 生命周期：openContext / clearContext / closeContext
  // -------------------------------------------------------------------------

  async function openContext(options = {}) {
    ensureMounted();
    isOpen = true;
    const requestedCwd = options && typeof options === "object" ? options.cwd : options;
    const targetCwd = resolveInitialCwd(requestedCwd);
    const cwdChanged = targetCwd !== currentCwd;
    currentCwd = targetCwd;

    const ws = activeWs();
    const filterInput = el("ep-filter-input");
    if (filterInput && filterInput.value !== ws.filterQuery) {
      filterInput.value = ws.filterQuery;
      const clearBtn = el("ep-filter-clear");
      if (clearBtn) clearBtn.hidden = !ws.filterQuery;
    }

    renderHeader();
    renderTree();
    renderTabs();
    renderSubhead();
    renderStage();
    renderStatusBar();

    if (currentCwd) {
      if (!ws.treeDirs.has(currentCwd)) loadTreeDir(currentCwd);
      if (cwdChanged || !ws.gitInfo) refreshGitInfo(currentCwd);
    }

    startPolling();
    pollActive();

    if (options && typeof options === "object" && options.path) {
      await openFile({
        path: options.path,
        cwd: currentCwd || "",
        line: options.line || null,
        column: options.column || null,
      });
    }
  }

  function clearContext() {
    isOpen = false;
    stopPolling();
    closeProjectPicker();
    closeQuickOpen();
    closeCtxMenu();
    if (typeof UiMenu !== "undefined") UiMenu.close(el("ep-file-menu"));
  }

  function closeContext(targetCwd) {
    const key = targetCwd || currentCwd || "__none__";
    const ws = workspaces.get(key);
    if (ws) {
      for (const tab of ws.tabs) {
        destroyEditor(tab);
        releaseTokenIfUnused(tab.token, key);
      }
      workspaces.delete(key);
    }
    if (!targetCwd || targetCwd === currentCwd) {
      clearContext();
    }
  }

  function releaseTokenIfUnused(token, excludingWsKey = null) {
    if (!token || !ctx?.api?.previewRelease) return;
    for (const [key, ws] of workspaces.entries()) {
      if (key === excludingWsKey) continue;
      if (ws.tabs.some((tab) => tab.token === token)) return;
    }
    if (window.FilePreviewDock && typeof window.FilePreviewDock.hasToken === "function" && window.FilePreviewDock.hasToken(token)) {
      return;
    }
    ctx.api.previewRelease(token);
  }

  function hasToken(token) {
    if (!token) return false;
    for (const ws of workspaces.values()) {
      if (ws.tabs.some((tab) => tab.token === token)) return true;
    }
    return false;
  }

  function onProjectChanged() {
    if (!isOpen) return;
    renderHeader();
  }

  // -------------------------------------------------------------------------
  // 头部与项目切换
  // -------------------------------------------------------------------------

  function knownProjects() {
    const list = (ctx?.state?.projects || []).map(validWorkspaceCwd).filter(Boolean);
    if (currentCwd && !list.includes(currentCwd)) list.push(currentCwd);
    return list;
  }

  function renderHeader() {
    const nameEl = el("ep-proj-name");
    const btnEl = el("ep-proj-btn");
    if (nameEl) nameEl.textContent = currentCwd ? projectName(currentCwd) : "选择项目";
    if (btnEl) btnEl.dataset.tip = currentCwd || "选择要在编辑器中打开的项目";
    const quickBtn = el("ep-quick-trigger");
    if (quickBtn) quickBtn.disabled = !currentCwd;
    const wincBtn = el("ep-open-winc");
    if (wincBtn) {
      const tab = activeTab();
      wincBtn.dataset.tip = tab
        ? `在外部 Winc 中打开 ${tab.name}（定位到当前行）`
        : "在外部 Winc 编辑器中打开当前项目";
    }
    if (projPopOpen) renderProjectPicker();
  }

  function toggleProjectPicker() {
    if (projPopOpen) {
      closeProjectPicker();
      return;
    }
    projPopOpen = true;
    projQuery = "";
    el("ep-proj-btn")?.setAttribute("aria-expanded", "true");
    renderProjectPicker();
    el("ep-proj-q")?.focus();
  }

  function closeProjectPicker(focusBtn = false) {
    if (!projPopOpen) return;
    projPopOpen = false;
    el("ep-proj-btn")?.setAttribute("aria-expanded", "false");
    el("ep-proj-pop")?.classList.add("hidden");
    if (focusBtn) el("ep-proj-btn")?.focus();
  }

  function renderProjectPicker() {
    const pop = el("ep-proj-pop");
    if (!pop) return;
    pop.classList.toggle("hidden", !projPopOpen);
    if (!projPopOpen) return;
    pop.innerHTML =
      `<div class="ep-proj-pop-acts">` +
      `  <button type="button" class="btn" data-ep-proj-act="browse">${ICONS.folder}<span>打开项目文件夹…</span></button>` +
      `</div>` +
      `<div class="ep-proj-pop-search">${ICONS.search}<input id="ep-proj-q" type="text" placeholder="搜索项目…" value="${escapeHtml(projQuery)}" spellcheck="false" autocomplete="off" /></div>` +
      `<div class="ep-proj-list" id="ep-proj-list" role="listbox"></div>`;
    renderProjectPickerList();
  }

  function renderProjectPickerList() {
    const listEl = el("ep-proj-list");
    if (!listEl) return;
    const q = projQuery.trim().toLowerCase();
    const items = knownProjects().filter((dir) => !q || dir.toLowerCase().includes(q) || projectName(dir).toLowerCase().includes(q));
    if (!items.length) {
      listEl.innerHTML = '<div class="ep-tree-note">没有匹配的项目</div>';
      return;
    }
    listEl.innerHTML = items.map((dir) => {
      const selected = dir === currentCwd;
      const isCurrentSession = dir === ctx?.state?.cwd;
      return (
        `<button type="button" class="ep-proj-item${selected ? " active" : ""}" role="option" aria-selected="${selected}" data-ep-proj-cwd="${escapeHtml(dir)}">` +
        `  <span class="ep-proj-item-check">${selected ? "✓" : ""}</span>` +
        `  <span class="ep-proj-item-main">` +
        `    <span class="ep-proj-item-title">${escapeHtml(projectName(dir))}</span>` +
        `    <span class="ep-proj-item-path">${escapeHtml(dir)}</span>` +
        `  </span>` +
        (isCurrentSession ? '<span class="ep-proj-item-tag">当前会话</span>' : "") +
        `</button>`
      );
    }).join("");
  }

  async function onProjectPickerClick(event) {
    const actBtn = event.target.closest("[data-ep-proj-act]");
    if (actBtn && actBtn.dataset.epProjAct === "browse") {
      closeProjectPicker();
      await pickFolderAndSwitch();
      return;
    }
    const item = event.target.closest("[data-ep-proj-cwd]");
    if (!item) return;
    const dir = item.dataset.epProjCwd;
    closeProjectPicker();
    if (dir && dir !== currentCwd) switchWorkspace(dir);
  }

  async function pickFolderAndSwitch() {
    try {
      let dir = null;
      if (typeof pickAndAddProject === "function") {
        dir = await pickAndAddProject({ connect: false });
      } else if (ctx?.api?.pickFolder) {
        dir = await ctx.api.pickFolder();
        if (dir && ctx.api.addProject) {
          const list = await ctx.api.addProject(dir);
          if (!list) return;
          if (Array.isArray(list) && ctx.state) ctx.state.projects = list;
        }
      }
      if (dir) switchWorkspace(dir);
    } catch (error) {
      ctx?.toast?.(`打开项目失败：${(error && error.message) || error}`, "error");
    }
  }

  function switchWorkspace(dir) {
    if (!dir) return;
    if (window.WorkspaceTabs && typeof WorkspaceTabs.openEditorTab === "function") {
      WorkspaceTabs.openEditorTab(dir);
    } else {
      openContext({ cwd: dir });
    }
  }

  // -------------------------------------------------------------------------
  // Git 工作区状态（底部状态栏 + 文件树徽标）
  // -------------------------------------------------------------------------

  async function refreshGitInfo(cwd) {
    if (!cwd || !ctx?.api?.gitWorkspaceChanges) return;
    try {
      const res = await ctx.api.gitWorkspaceChanges(cwd);
      const ws = getWorkspace(cwd);
      if (!res || !res.ok) {
        ws.gitInfo = null;
      } else {
        const byPath = new Map();
        for (const file of res.files || []) {
          if (!file || !file.path) continue;
          const rel = String(file.path).replace(/\\/g, "/");
          byPath.set(rel.toLowerCase(), {
            status: file.status || "M",
            add: Number(file.add) || 0,
            del: Number(file.del) || 0,
          });
        }
        ws.gitInfo = {
          branch: res.branch || "",
          root: res.root || cwd,
          byPath,
        };
      }
      if (isOpen && cwd === currentCwd) {
        renderTree();
        renderStatusBar();
      }
    } catch {
      // 非 Git 仓库或 git 不可用时静默跳过
    }
  }

  function gitStatusForPath(ws, absPath) {
    if (!ws || !ws.gitInfo || !absPath) return null;
    const rel = relativeToRoot(absPath, ws.gitInfo.root || ws.cwd);
    if (!rel) return null;
    return ws.gitInfo.byPath.get(rel.toLowerCase()) || null;
  }

  // -------------------------------------------------------------------------
  // 文件树（按需加载 + 筛选 + 新建/重命名/移入回收站）
  // -------------------------------------------------------------------------

  async function loadTreeDir(dir) {
    if (!dir || !ctx?.api?.listDir) return;
    const ws = activeWs();
    const targetCwd = currentCwd;
    const node = ws.treeDirs.get(dir) || { entries: [], loading: false, error: "", expanded: true };
    ws.treeDirs.set(dir, node);
    node.loading = true;
    node.error = "";
    if (isOpen && currentCwd === targetCwd) renderTree();
    try {
      const res = await ctx.api.listDir(dir);
      if (ws.treeDirs.get(dir) !== node) return;
      node.loading = false;
      node.entries = res && res.ok && Array.isArray(res.entries) ? res.entries : [];
      node.error = res && res.ok ? "" : (res && res.error) || "读取目录失败";
    } catch (error) {
      if (ws.treeDirs.get(dir) !== node) return;
      node.loading = false;
      node.error = (error && error.message) || "读取目录失败";
    }
    if (isOpen && currentCwd === targetCwd) renderTree();
  }

  function toggleTreeDir(dir) {
    const ws = activeWs();
    const node = ws.treeDirs.get(dir);
    if (!node) {
      loadTreeDir(dir);
      return;
    }
    node.expanded = !node.expanded;
    renderTree();
  }

  function collapseAllDirs() {
    const ws = activeWs();
    for (const [dir, node] of ws.treeDirs.entries()) {
      if (dir !== ws.cwd) node.expanded = false;
    }
    renderTree();
  }

  function refreshExplorer() {
    const ws = activeWs();
    if (!ws.cwd) return;
    const expanded = [...ws.treeDirs.entries()]
      .filter(([dir, node]) => dir === ws.cwd || node.expanded)
      .map(([dir]) => dir);
    ws.treeDirs.clear();
    for (const dir of expanded) loadTreeDir(dir);
    if (ws.filterQuery.trim()) scheduleFilterSearch(ws, 0);
    refreshGitInfo(ws.cwd);
  }

  function scheduleFilterSearch(ws, delay = 100) {
    if (filterSearchTimer) clearTimeout(filterSearchTimer);
    const query = ws.filterQuery.trim();
    if (!query || !ws.cwd || !ctx?.api?.searchWorkspaceEntries) {
      ws.filterMatches = null;
      ws.filterLoading = false;
      return;
    }
    ws.filterLoading = true;
    const seq = ++filterSearchSeq;
    const targetCwd = ws.cwd;
    filterSearchTimer = setTimeout(async () => {
      try {
        const res = await ctx.api.searchWorkspaceEntries(targetCwd, query, "file");
        if (seq !== filterSearchSeq) return;
        ws.filterLoading = false;
        ws.filterMatches = res && res.ok && Array.isArray(res.entries) ? res.entries : [];
      } catch {
        if (seq !== filterSearchSeq) return;
        ws.filterLoading = false;
        ws.filterMatches = [];
      }
      if (isOpen && currentCwd === targetCwd) renderTree();
    }, delay);
  }

  function gitBadgeHtml(info) {
    if (!info) return "";
    const s = info.status;
    const cls = s === "?" ? "untracked" : s === "A" ? "add" : s === "D" ? "del" : "mod";
    const label = s === "?" ? "U" : s;
    return `<span class="ep-tree-git ${cls}" title="Git 状态：${escapeHtml(s)}">${escapeHtml(label)}</span>`;
  }

  function collectTreeRows(ws, dir, depth, rows) {
    const node = ws.treeDirs.get(dir);
    if (!node) return;
    if (node.error) {
      rows.push(`<div class="ep-tree-error" style="--ep-depth:${depth}">${escapeHtml(node.error)}</div>`);
      return;
    }
    if (node.loading && !node.entries.length) {
      rows.push(`<div class="ep-tree-note" style="--ep-depth:${depth}">读取中…</div>`);
      return;
    }
    const activePath = normKey(activeTab()?.resolved);
    const selectedPath = normKey(ws.selectedPath);
    const shown = node.entries.slice(0, TREE_ENTRY_LIMIT);
    for (const entry of shown) {
      const isDir = entry.kind === "dir";
      const expanded = isDir && !!(ws.treeDirs.get(entry.path) || {}).expanded;
      const key = normKey(entry.path);
      const isActive = !isDir && key === activePath;
      const isSelected = key === selectedPath;
      const gitBadge = isDir ? "" : gitBadgeHtml(gitStatusForPath(ws, entry.path));
      const iconCls = fileIconClass(entry.name, isDir);
      rows.push(
        `<button type="button" class="ep-tree-row${isActive ? " active" : isSelected ? " selected" : ""}" ` +
        `role="treeitem" data-ep-path="${escapeHtml(entry.path)}" data-ep-kind="${entry.kind}" data-ep-name="${escapeHtml(entry.name)}" ` +
        `style="--ep-depth:${depth}" data-tip="${escapeHtml(entry.path)}"${isDir ? ` aria-expanded="${expanded}"` : ""}>` +
        `<span class="ep-tree-twisty">${isDir ? (expanded ? ICONS.chevronDown : ICONS.chevronRight) : ""}</span>` +
        `<span class="ep-tree-icon ${iconCls}">${isDir ? ICONS.folder : ICONS.file}</span>` +
        `<span class="ep-tree-name">${escapeHtml(entry.name)}</span>` +
        gitBadge +
        `</button>`
      );
      if (expanded) collectTreeRows(ws, entry.path, depth + 1, rows);
    }
    if (node.entries.length > shown.length) {
      rows.push(`<div class="ep-tree-note" style="--ep-depth:${depth}">仅显示前 ${TREE_ENTRY_LIMIT} 项，共 ${node.entries.length} 项</div>`);
    }
  }

  function renderTree() {
    const container = el("ep-tree-scroll");
    if (!container) return;
    const ws = activeWs();
    if (!ws.cwd) {
      container.innerHTML = '<div class="ep-tree-note">尚未选择项目</div>';
      return;
    }
    const scrollTop = container.scrollTop;
    const query = ws.filterQuery.trim();
    if (query) {
      if (ws.filterLoading && !ws.filterMatches) {
        container.innerHTML = '<div class="ep-tree-note">搜索文件中…</div>';
        return;
      }
      const matches = ws.filterMatches || [];
      if (!matches.length) {
        container.innerHTML = '<div class="ep-tree-note">没有匹配的文件</div>';
        return;
      }
      const activePath = normKey(activeTab()?.resolved);
      container.innerHTML = matches.map((entry) => {
        const rel = String(entry.path || "").replace(/\\/g, "/");
        const abs = joinPath(ws.cwd, rel);
        const name = basenameOf(rel);
        const dir = rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : "";
        const isActive = normKey(abs) === activePath;
        const iconCls = fileIconClass(name, false);
        const gitBadge = gitBadgeHtml(gitStatusForPath(ws, abs));
        return (
          `<button type="button" class="ep-tree-row${isActive ? " active" : ""}" role="treeitem" ` +
          `data-ep-path="${escapeHtml(abs)}" data-ep-kind="file" data-ep-name="${escapeHtml(name)}" style="--ep-depth:0" data-tip="${escapeHtml(rel)}">` +
          `<span class="ep-tree-icon ${iconCls}">${ICONS.file}</span>` +
          `<span class="ep-tree-name">${escapeHtml(name)}</span>` +
          (dir ? `<span class="ep-tree-sub">${escapeHtml(dir)}</span>` : "") +
          gitBadge +
          `</button>`
        );
      }).join("");
      container.scrollTop = scrollTop;
      return;
    }

    const rows = [];
    collectTreeRows(ws, ws.cwd, 0, rows);
    container.innerHTML = rows.join("") || '<div class="ep-tree-note">此目录为空</div>';
    container.scrollTop = scrollTop;
  }

  function onTreeClick(event) {
    const row = event.target.closest("[data-ep-path]");
    if (!row) return;
    const ws = activeWs();
    const targetPath = row.dataset.epPath;
    const kind = row.dataset.epKind;
    ws.selectedPath = targetPath;
    ws.selectedKind = kind;
    if (kind === "dir") {
      toggleTreeDir(targetPath);
    } else {
      openFile({ path: targetPath, cwd: ws.cwd || "" });
    }
  }

  function onTreeContextMenu(event) {
    const ws = activeWs();
    if (!ws.cwd) return;
    event.preventDefault();
    const row = event.target.closest("[data-ep-path]");
    const targetPath = row ? row.dataset.epPath : ws.cwd;
    const kind = row ? row.dataset.epKind : "dir";
    const name = row ? row.dataset.epName : projectName(ws.cwd);
    const isRoot = normKey(targetPath) === normKey(ws.cwd);
    ws.selectedPath = targetPath;
    ws.selectedKind = kind;
    openCtxMenu({ targetPath, kind, name, isRoot, x: event.clientX, y: event.clientY });
  }

  function openCtxMenu(info) {
    ctxMenuState = info;
    const menu = el("ep-ctx-menu");
    if (!menu) return;
    const items = [];
    if (info.kind === "dir") {
      items.push('<button type="button" class="wtab-menu-item" role="menuitem" data-ep-ctx="new-file">新建文件…</button>');
      items.push('<button type="button" class="wtab-menu-item" role="menuitem" data-ep-ctx="new-folder">新建文件夹…</button>');
    } else {
      items.push('<button type="button" class="wtab-menu-item" role="menuitem" data-ep-ctx="open">在编辑器中打开</button>');
      items.push('<button type="button" class="wtab-menu-item" role="menuitem" data-ep-ctx="open-winc">在 Winc 中打开</button>');
    }
    if (!info.isRoot) {
      items.push('<button type="button" class="wtab-menu-item" role="menuitem" data-ep-ctx="rename">重命名…</button>');
    }
    items.push('<button type="button" class="wtab-menu-item" role="menuitem" data-ep-ctx="copy">复制绝对路径</button>');
    items.push('<button type="button" class="wtab-menu-item" role="menuitem" data-ep-ctx="reveal">在文件管理器中显示</button>');
    if (!info.isRoot) {
      items.push('<button type="button" class="wtab-menu-item danger" role="menuitem" data-ep-ctx="delete">移入回收站…</button>');
    }
    menu.innerHTML = items.join("");
    menu.classList.remove("hidden");
    const rect = menu.getBoundingClientRect();
    const left = Math.min(info.x, window.innerWidth - rect.width - 8);
    const top = Math.min(info.y, window.innerHeight - rect.height - 8);
    menu.style.left = `${Math.max(8, left)}px`;
    menu.style.top = `${Math.max(8, top)}px`;
  }

  function closeCtxMenu() {
    ctxMenuState = null;
    el("ep-ctx-menu")?.classList.add("hidden");
  }

  async function onCtxMenuClick(event) {
    const btn = event.target.closest("[data-ep-ctx]");
    if (!btn || !ctxMenuState) return;
    const act = btn.dataset.epCtx;
    const info = { ...ctxMenuState };
    closeCtxMenu();
    if (act === "open") {
      await openFile({ path: info.targetPath, cwd: currentCwd || "" });
    } else if (act === "open-winc") {
      await WorkspaceTabs?.openExternalWinc?.({ path: info.targetPath });
    } else if (act === "new-file") {
      await promptCreateEntry("file", info.targetPath);
    } else if (act === "new-folder") {
      await promptCreateEntry("dir", info.targetPath);
    } else if (act === "rename") {
      await promptRenameEntry(info);
    } else if (act === "delete") {
      await promptDeleteEntry(info);
    } else if (act === "copy") {
      const res = await ctx?.api?.copyPath?.(info.targetPath);
      if (res && res.ok) ctx?.toast?.("已复制绝对路径");
      else ctx?.toast?.((res && res.error) || "复制失败", "error");
    } else if (act === "reveal") {
      const res = await ctx?.api?.revealPath?.(info.targetPath);
      if (!res || !res.ok) ctx?.toast?.((res && res.error) || "显示位置失败", "error");
    }
  }

  function defaultCreateDir(ws) {
    if (!ws.cwd) return null;
    if (!ws.selectedPath) return ws.cwd;
    return ws.selectedKind === "dir" ? ws.selectedPath : dirnameOf(ws.selectedPath);
  }

  async function promptCreateEntry(kind, explicitDir = null) {
    const ws = activeWs();
    if (!ws.cwd) {
      ctx?.toast?.("请先选择一个项目目录", "info");
      return;
    }
    const baseDir = explicitDir || defaultCreateDir(ws) || ws.cwd;
    const relBase = relativeToRoot(baseDir, ws.cwd);
    const label = kind === "dir" ? "文件夹" : "文件";
    const name = await ctx?.confirmDialog?.({
      title: `新建${label}`,
      message: relBase ? `在 ${relBase}/ 下新建（支持子路径如 a/b）` : `在项目根目录下新建（支持子路径如 src/demo.js）`,
      okText: "创建",
      input: { placeholder: kind === "dir" ? "例如 components" : "例如 index.js", label: `${label}名称` },
    });
    if (!name) return;
    const apiCall = kind === "dir" ? ctx?.api?.createDir : ctx?.api?.createFile;
    if (typeof apiCall !== "function") {
      ctx?.toast?.("当前环境不支持创建操作", "error");
      return;
    }
    const res = await apiCall({ root: ws.cwd, dir: baseDir, name });
    if (!res || !res.ok) {
      ctx?.toast?.((res && res.error) || `新建${label}失败`, "error");
      return;
    }
    // 展开父目录并刷新树
    const parentNode = ws.treeDirs.get(baseDir);
    if (parentNode) parentNode.expanded = true;
    await loadTreeDir(baseDir);
    if (baseDir !== ws.cwd) await loadTreeDir(ws.cwd);
    refreshGitInfo(ws.cwd);
    if (kind === "file" && res.path) {
      await openFile({ path: res.path, cwd: ws.cwd });
    }
    ctx?.toast?.(`已创建 ${res.name || name}`);
  }

  async function promptRenameEntry(info) {
    const ws = activeWs();
    if (!ws.cwd || !ctx?.api?.renamePath) return;
    const nextName = await ctx?.confirmDialog?.({
      title: "重命名",
      message: relativeToRoot(info.targetPath, ws.cwd) || info.name,
      okText: "重命名",
      input: { value: info.name, label: "新名称" },
    });
    if (!nextName || nextName === info.name) return;
    const res = await ctx.api.renamePath({ root: ws.cwd, target: info.targetPath, newName: nextName });
    if (!res || !res.ok) {
      ctx?.toast?.((res && res.error) || "重命名失败", "error");
      return;
    }
    // 若重命名的文件正在标签中打开，关闭旧标签并以新路径重开（未修改）或提示
    const opened = ws.tabs.find((tab) => normKey(tab.resolved) === normKey(info.targetPath));
    if (opened && !opened.dirty) {
      const wasActive = ws.activeToken === opened.token;
      const prevLine = cursorPositionFor(opened).line;
      closeTab(opened.token, { skipConfirm: true });
      if (wasActive && res.path) await openFile({ path: res.path, cwd: ws.cwd, line: prevLine });
    }
    await loadTreeDir(dirnameOf(info.targetPath));
    refreshGitInfo(ws.cwd);
    ctx?.toast?.(`已重命名为 ${res.name}`);
  }

  async function promptDeleteEntry(info) {
    const ws = activeWs();
    if (!ws.cwd || !ctx?.api?.deletePath) return;
    const rel = relativeToRoot(info.targetPath, ws.cwd) || info.name;
    const ok = await ctx?.confirmDialog?.({
      title: info.kind === "dir" ? "删除文件夹" : "删除文件",
      message: `确定将「${rel}」移入回收站吗？`,
      okText: "移入回收站",
      danger: true,
    });
    if (!ok) return;
    const res = await ctx.api.deletePath({ root: ws.cwd, target: info.targetPath });
    if (!res || !res.ok) {
      ctx?.toast?.((res && res.error) || "删除失败", "error");
      return;
    }
    const targetPrefix = normKey(info.targetPath);
    const affected = ws.tabs.filter((tab) => {
      const key = normKey(tab.resolved);
      return key === targetPrefix || (info.kind === "dir" && key.startsWith(targetPrefix + "/"));
    });
    for (const tab of affected) {
      if (!tab.dirty) closeTab(tab.token, { skipConfirm: true });
      else tab.missing = true;
    }
    await loadTreeDir(dirnameOf(info.targetPath));
    refreshGitInfo(ws.cwd);
    renderTabs();
    renderStatusBar();
    ctx?.toast?.(`已移入回收站：${info.name}`);
  }

  // -------------------------------------------------------------------------
  // 快速打开文件（Ctrl/Cmd+P）
  // -------------------------------------------------------------------------

  function openQuickOpen() {
    if (!currentCwd) {
      ctx?.toast?.("请先选择一个项目目录", "info");
      return;
    }
    quickOpen = true;
    quickQuery = "";
    quickIndex = 0;
    const overlay = el("ep-quick-overlay");
    const input = el("ep-quick-input");
    if (overlay) overlay.classList.remove("hidden");
    if (input) {
      input.value = "";
      input.focus();
    }
    scheduleQuickSearch(0);
  }

  function closeQuickOpen() {
    if (!quickOpen) return;
    quickOpen = false;
    el("ep-quick-overlay")?.classList.add("hidden");
    const tab = activeTab();
    if (tab && tab.view) tab.view.focus();
  }

  function scheduleQuickSearch(delay = 70) {
    if (quickTimer) clearTimeout(quickTimer);
    const targetCwd = currentCwd;
    if (!targetCwd || !ctx?.api?.searchWorkspaceEntries) return;
    const seq = ++quickSeq;
    quickTimer = setTimeout(async () => {
      try {
        const res = await ctx.api.searchWorkspaceEntries(targetCwd, quickQuery.trim(), "file");
        if (seq !== quickSeq || !quickOpen) return;
        quickEntries = res && res.ok && Array.isArray(res.entries) ? res.entries : [];
        quickIndex = Math.min(quickIndex, Math.max(0, quickEntries.length - 1));
        renderQuickList();
      } catch {
        if (seq !== quickSeq || !quickOpen) return;
        quickEntries = [];
        renderQuickList();
      }
    }, delay);
  }

  function renderQuickList() {
    const list = el("ep-quick-list");
    if (!list) return;
    if (!quickEntries.length) {
      list.innerHTML = `<div class="ep-quick-empty">${quickQuery.trim() ? "未找到匹配的文件" : "项目中暂无可搜索文件"}</div>`;
      return;
    }
    list.innerHTML = quickEntries.map((entry, idx) => {
      const rel = String(entry.path || "").replace(/\\/g, "/");
      const name = basenameOf(rel);
      const dir = rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : "";
      return (
        `<button type="button" class="ep-quick-item${idx === quickIndex ? " active" : ""}" role="option" aria-selected="${idx === quickIndex}" data-ep-quick-idx="${idx}">` +
        `  <span class="ep-tree-icon ${fileIconClass(name, false)}">${ICONS.file}</span>` +
        `  <span class="ep-quick-item-name">${escapeHtml(name)}</span>` +
        (dir ? `  <span class="ep-quick-item-dir">${escapeHtml(dir)}</span>` : "") +
        `</button>`
      );
    }).join("");
    list.querySelector(".ep-quick-item.active")?.scrollIntoView({ block: "nearest" });
  }

  function onQuickInputKeydown(event) {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      if (quickEntries.length) {
        quickIndex = (quickIndex + 1) % quickEntries.length;
        renderQuickList();
      }
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      if (quickEntries.length) {
        quickIndex = (quickIndex - 1 + quickEntries.length) % quickEntries.length;
        renderQuickList();
      }
    } else if (event.key === "Enter" && !PiPlatform.isImeKey(event)) {
      event.preventDefault();
      selectQuickOpenItem(quickIndex);
    } else if (event.key === "Escape") {
      event.preventDefault();
      closeQuickOpen();
    }
  }

  async function selectQuickOpenItem(idx) {
    const entry = quickEntries[idx];
    if (!entry || !currentCwd) return;
    const abs = joinPath(currentCwd, String(entry.path || ""));
    closeQuickOpen();
    await openFile({ path: abs, cwd: currentCwd });
  }

  // -------------------------------------------------------------------------
  // 打开文件 / 标签管理 / 外部变更轮询
  // -------------------------------------------------------------------------

  function fromPreviewResult(result) {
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

  async function openFile({ path: targetPath, cwd = "", line = null, column = null, mode = null } = {}) {
    if (!targetPath || !ctx?.api?.previewFile) return false;
    const ws = activeWs();
    const targetWsCwd = currentCwd;
    const res = await ctx.api.previewFile(targetPath, cwd || targetWsCwd || "", "");
    if (targetWsCwd !== currentCwd) return null;
    if (!res || !res.ok) {
      if (res && res.isDir) return false;
      ctx?.toast?.((res && res.error) || "无法打开该文件", "error");
      return false;
    }
    const existing = ws.tabs.find((tab) => tab.token === res.token);
    const tab = existing || {
      token: res.token,
      mode: null, // null -> 默认：markdown/csv/html 为 preview 或源码；普通文本为 source（可切 diff）
      base: null,
      baseFixed: false,
      basePromise: null,
      wrap: false,
      scripts: false,
      zoom: 0,
      version: 0,
      cursor: { line: 1, col: 1 },
    };
    if (!tab.dirty) {
      Object.assign(tab, fromPreviewResult(res));
      window.PiEditorDocument.sync(tab);
      tab.basePromise = null;
    }
    tab.displayPath = relativeToRoot(res.resolved, ws.cwd);
    tab.line = line || res.line || null;
    tab.column = column || null;
    tab.jumpPending = !!tab.line;
    if (mode) tab.mode = mode;
    else if (tab.line && isTextTab(tab)) tab.mode = "source";

    if (!existing) {
      const idx = ws.tabs.findIndex((item) => item.token === ws.activeToken);
      ws.tabs.splice(idx < 0 ? ws.tabs.length : idx + 1, 0, tab);
    }
    ws.activeToken = tab.token;
    ws.selectedPath = res.resolved;
    ws.selectedKind = "file";

    renderHeader();
    renderTree();
    renderTabs();
    renderSubhead();
    renderStage();
    renderStatusBar();
    return true;
  }

  function closeTab(token, { skipConfirm = false } = {}) {
    const ws = activeWs();
    const idx = ws.tabs.findIndex((tab) => tab.token === token);
    if (idx < 0) return;
    const tab = ws.tabs[idx];
    if (tab.dirty && !skipConfirm && !tab.confirmClose) {
      tab.confirmClose = true;
      ctx?.toast?.("文件有未保存修改，再点一次关闭将丢弃改动", "warning");
      return;
    }
    ws.tabs.splice(idx, 1);
    if (ws.secondary === token) ws.secondary = null;
    destroyEditor(tab);
    releaseTokenIfUnused(tab.token, currentCwd || "__none__");
    if (ws.activeToken === token) {
      const next = ws.tabs[Math.min(idx, ws.tabs.length - 1)];
      ws.activeToken = next ? next.token : null;
    }
    renderHeader();
    renderTree();
    renderTabs();
    renderSubhead();
    renderStage();
    renderStatusBar();
  }

  async function reloadTab(tab) {
    if (!tab || !ctx?.api?.previewRead) return;
    const version = tab.version;
    const res = await ctx.api.previewRead(tab.token);
    if (tab.saving || version !== tab.version) return;
    if (!res || !res.ok) {
      tab.missing = !!(res && res.exists === false);
      tab.error = (res && res.error) || "读取文件失败";
      renderTabs();
      renderStage();
      renderStatusBar();
      return;
    }
    Object.assign(tab, fromPreviewResult(res));
    tab.version += 1;
    window.PiEditorDocument.sync(tab);
    tab.basePromise = null;
    if (activeTab() === tab) {
      renderTabs();
      renderSubhead();
      renderStage();
      renderStatusBar();
    }
  }

  function startPolling() {
    if (pollTimer) return;
    pollTimer = setInterval(pollActive, POLL_MS);
  }

  function stopPolling() {
    if (!pollTimer) return;
    clearInterval(pollTimer);
    pollTimer = null;
  }

  async function pollActive() {
    if (!isOpen || document.hidden || pollBusy) return;
    const tab = activeTab();
    if (!tab || !ctx?.api?.previewStat) return;
    pollBusy = true;
    try {
      const info = await ctx.api.previewStat(tab.token);
      if (!info || !info.ok || activeTab() !== tab || tab.saving) return;
      if (!info.exists) {
        if (!tab.missing) {
          tab.missing = true;
          renderTabs();
          renderStatusBar();
        }
        return;
      }
      if (tab.missing) {
        tab.missing = false;
        renderTabs();
        renderStatusBar();
      }
      if (info.mtimeMs !== tab.mtimeMs) {
        if (tab.dirty) {
          if (!tab.stale) {
            tab.stale = true;
            renderStatusBar();
          }
        } else {
          await reloadTab(tab);
        }
      }
    } catch {
      // 忽略偶发轮询异常
    } finally {
      pollBusy = false;
    }
  }

  // -------------------------------------------------------------------------
  // 渲染：标签栏 / 子工具栏 / 主舞台 / 状态栏
  // -------------------------------------------------------------------------

  function isTextTab(tab) {
    return !!tab && ["text", "markdown", "csv", "html"].includes(tab.kind);
  }

  function hasPreviewMode(tab) {
    return !!tab && ["markdown", "csv", "html"].includes(tab.kind);
  }

  function currentMode(tab) {
    if (!tab) return "source";
    if (tab.mode) return tab.mode;
    return hasPreviewMode(tab) ? "preview" : "source";
  }

  function renderTabs() {
    const bar = el("ep-tabs");
    const list = el("ep-tab-list");
    if (!bar || !list) return;
    const ws = activeWs();
    bar.classList.toggle("hidden", !ws.tabs.length);
    if (!ws.tabs.length) {
      list.innerHTML = "";
      return;
    }
    list.innerHTML = ws.tabs.map((tab) => {
      const active = tab.token === ws.activeToken;
      const cls = `ep-tab${active ? " active" : ""}${tab.dirty ? " dirty" : ""}${tab.missing ? " missing" : ""}`;
      return (
        `<div class="${cls}" role="tab" aria-selected="${active}" data-ep-tab="${escapeHtml(tab.token)}" data-tip="${escapeHtml(tab.resolved)}">` +
        `  <button type="button" class="ep-tab-select">` +
        `    <span class="ep-tree-icon ${fileIconClass(tab.name, false)}">${ICONS.file}</span>` +
        `    <span class="ep-tab-name">${escapeHtml(tab.name)}</span>` +
        `  </button>` +
        `  <button type="button" class="ep-tab-close" data-ep-close="${escapeHtml(tab.token)}" aria-label="关闭 ${escapeHtml(tab.name)}">${ICONS.close}</button>` +
        `</div>`
      );
    }).join("");
    list.querySelector(".ep-tab.active")?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }

  function renderSubhead() {
    const subhead = el("ep-subhead");
    const crumb = el("ep-breadcrumb");
    const actions = el("ep-subhead-actions");
    const fileMenu = el("ep-file-menu");
    if (!subhead || !crumb || !actions) return;
    const tab = activeTab();
    subhead.classList.toggle("hidden", !tab);
    if (!tab) {
      crumb.innerHTML = "";
      actions.innerHTML = "";
      return;
    }

    const rel = (tab.displayPath || tab.resolved || tab.name).replace(/\\/g, "/");
    const parts = rel.split("/").filter(Boolean);
    crumb.innerHTML = parts.map((part, idx) => {
      const leaf = idx === parts.length - 1;
      return `<span class="ep-crumb-seg${leaf ? " leaf" : ""}">${escapeHtml(part)}</span>` +
        (leaf ? "" : '<span class="ep-crumb-sep">/</span>');
    }).join("");
    crumb.title = tab.resolved || rel;

    const mode = currentMode(tab);
    const hasBase = tab.base != null;
    const partsHtml = [];

    if (hasPreviewMode(tab)) {
      partsHtml.push(
        `<div class="fp-seg" role="group" aria-label="视图模式">` +
        `<button type="button" data-ep-mode="preview" aria-pressed="${mode === "preview"}">预览</button>` +
        `<button type="button" data-ep-mode="source" aria-pressed="${mode === "source"}">源码</button>` +
        (hasBase ? `<button type="button" data-ep-mode="diff" aria-pressed="${mode === "diff"}">对比 HEAD</button>` : "") +
        `</div>`
      );
    } else if (isTextTab(tab) && hasBase) {
      partsHtml.push(
        `<div class="fp-seg" role="group" aria-label="编辑模式">` +
        `<button type="button" data-ep-mode="source" aria-pressed="${mode !== "diff"}">源码</button>` +
        `<button type="button" data-ep-mode="diff" aria-pressed="${mode === "diff"}">对比 HEAD</button>` +
        `</div>`
      );
    }

    if (mode === "diff" && hasBase) {
      partsHtml.push(
        `<div class="fp-seg" role="group" aria-label="差异布局">` +
        `<button type="button" data-ep-layout="split" aria-pressed="${diffLayout === "split"}">并排</button>` +
        `<button type="button" data-ep-layout="unified" aria-pressed="${diffLayout === "unified"}">统一</button>` +
        `</div>` +
        `<button type="button" class="fp-icon" data-ep-act="prev-change" data-tip="上一处改动" aria-label="上一处改动">${ICONS.up}</button>` +
        `<button type="button" class="fp-icon" data-ep-act="next-change" data-tip="下一处改动" aria-label="下一处改动">${ICONS.down}</button>`
      );
    }

    if (tab.kind === "html" && mode === "preview") {
      partsHtml.push(
        `<button type="button" class="fp-chip${tab.scripts ? " on" : ""}" data-ep-act="scripts" aria-pressed="${tab.scripts}">${tab.scripts ? "脚本开启" : "脚本关闭"}</button>`
      );
    }

    if (isTextTab(tab) && mode !== "preview") {
      partsHtml.push(
        `<button type="button" class="fp-chip${tab.wrap ? " on" : ""}" data-ep-act="wrap" aria-pressed="${tab.wrap}" data-tip="切换自动换行">换行</button>`
      );
      if (!tab.truncated) {
        partsHtml.push(
          `<button type="button" class="ep-save-btn${tab.dirty ? " dirty" : ""}" data-ep-act="save" ${tab.dirty ? "" : "disabled"} data-tip="保存文件（${modKeyLabel()}S）">保存</button>`
        );
      }
    }

    actions.innerHTML = partsHtml.join("");
    const diffMenuItem = fileMenu?.querySelector('[data-act="diff-winc"]');
    if (diffMenuItem) diffMenuItem.hidden = !hasBase;
  }

  function renderStage() {
    const stage = el("ep-stage");
    if (!stage) return;
    const ws = activeWs();
    const tab = activeTab();

    if (!ws.cwd) {
      const projects = knownProjects().slice(0, 5);
      stage.innerHTML =
        `<div class="ui-empty-state">` +
        `  <div class="ui-empty-state-icon">${ICONS.code}</div>` +
        `  <div class="ui-empty-state-title">选择一个项目以开始编辑</div>` +
        `  <div class="ui-empty-state-desc">内置编辑器支持多标签代码编辑、Git HEAD 对比、Markdown 与多媒体预览，也可随时一键在 Winc 中打开。</div>` +
        `  <div class="ui-empty-state-actions"><button type="button" class="btn btn-send" data-ep-stage="pick-project">打开项目文件夹…</button></div>` +
        (projects.length
          ? `<div class="ui-empty-state-list"><div class="ui-empty-state-label">已有项目</div>` +
            projects.map((dir) =>
              `<button type="button" class="ui-choice" data-ep-stage-cwd="${escapeHtml(dir)}">` +
              `${ICONS.folder}<span class="ui-choice-text"><span>${escapeHtml(projectName(dir))}</span><small>${escapeHtml(dir)}</small></span><span class="ui-choice-go">→</span>` +
              `</button>`
            ).join("") +
            `</div>`
          : "") +
        `</div>`;
      return;
    }

    if (!tab) {
      const mod = modKeyLabel();
      stage.innerHTML =
        `<div class="ep-welcome">` +
        `  <div class="ep-welcome-icon">${ICONS.code}</div>` +
        `  <div class="ep-welcome-title">${escapeHtml(projectName(ws.cwd))}</div>` +
        `  <div class="ep-welcome-desc">从左侧文件树点击文件，或使用快捷键快速检索并直接在主窗口中编辑代码。</div>` +
        `  <div class="ep-welcome-actions">` +
        `    <button type="button" class="btn btn-send" data-ep-stage="quick-open">快速打开文件</button>` +
        `    <button type="button" class="btn" data-ep-stage="new-file">新建文件</button>` +
        `    <button type="button" class="btn" data-ep-stage="open-winc">在 Winc 中打开</button>` +
        `  </div>` +
        `  <div class="ep-welcome-shortcuts">` +
        `    <span class="ep-welcome-shortcut"><span class="ep-kbd">${mod}P</span><span>快速打开</span></span>` +
        `    <span class="ep-welcome-shortcut"><span class="ep-kbd">${mod}S</span><span>保存文件</span></span>` +
        `    <span class="ep-welcome-shortcut"><span class="ep-kbd">${mod}W</span><span>关闭标签</span></span>` +
        `    <span class="ep-welcome-shortcut"><span class="ep-kbd">${mod}F</span><span>文件内查找</span></span>` +
        `  </div>` +
        `</div>`;
      return;
    }

    if (tab.error) {
      stage.innerHTML =
        `<div class="fp-empty">` +
        `  <div class="fp-empty-title">${escapeHtml(tab.name)}</div>` +
        `  <div>${escapeHtml(tab.error)}</div>` +
        `  <div class="fp-empty-actions"><button type="button" class="fp-btn" data-ep-act="reload">${ICONS.reload}<span>重试</span></button></div>` +
        `</div>`;
      return;
    }

    const mode = currentMode(tab);
    const noticeParts = [];
    if (tab.truncated) {
      noticeParts.push(
        `<div class="fp-notice">文件超过 2 MB，当前仅只读显示前 2 MB。` +
        `<button type="button" class="fp-link" data-ep-act="open-winc">用 Winc 打开完整文件</button> · ` +
        `<button type="button" class="fp-link" data-ep-act="open-default">用默认应用打开</button></div>`
      );
    }
    if (tab.stale) {
      noticeParts.push(
        `<div class="fp-notice">该文件已在磁盘上被外部修改，当前保留你的未保存编辑。` +
        `<button type="button" class="fp-link" data-ep-act="reload">重新读取磁盘版本</button></div>`
      );
    }
    const notice = noticeParts.join("");
    const bust = `v=${encodeURIComponent(String(tab.mtimeMs || 0))}`;

    switch (tab.kind) {
      case "image":
        stage.innerHTML = `${notice}<div class="fp-scroll fp-media fp-image${tab.zoom ? "" : " fit"}"><img src="${tab.url}?${bust}" alt="${escapeHtml(tab.name)}"${tab.zoom ? ` style="width:${Math.round(tab.zoom * 100)}%"` : ""} /></div>`;
        return;
      case "pdf":
        stage.innerHTML = `${notice}<iframe class="fp-frame" src="${tab.url}?${bust}" title="${escapeHtml(tab.name)}"></iframe>`;
        return;
      case "video":
        stage.innerHTML = `${notice}<div class="fp-scroll fp-media"><video controls src="${tab.url}?${bust}"></video></div>`;
        return;
      case "audio":
        stage.innerHTML = `${notice}<div class="fp-scroll fp-media"><audio controls src="${tab.url}?${bust}"></audio></div>`;
        return;
      case "office":
      case "binary":
      case "too-large": {
        const msg = tab.kind === "too-large"
          ? `文件较大（${formatSize(tab.size)}），不支持在窗口内直接预览。`
          : tab.kind === "office"
            ? `Office 文档（${formatSize(tab.size)}），请用外部应用查看。`
            : `二进制文件（${formatSize(tab.size)}），不支持文本编辑。`;
        stage.innerHTML =
          `<div class="fp-empty">` +
          `  <div class="fp-empty-title">${escapeHtml(tab.name)}</div>` +
          `  <div>${escapeHtml(msg)}</div>` +
          `  <div class="fp-empty-actions">` +
          `    <button type="button" class="fp-btn" data-ep-act="open-default">${ICONS.open}<span>用默认应用打开</span></button>` +
          `    <button type="button" class="fp-btn" data-ep-act="open-winc">${ICONS.external}<span>用 Winc 打开</span></button>` +
          `  </div>` +
          `</div>`;
        return;
      }
      case "html":
        if (mode === "preview") {
          const sandbox = tab.scripts ? "allow-scripts allow-forms" : "";
          const src = `${tab.url}?${bust}${tab.scripts ? "&scripts=1" : ""}`;
          stage.innerHTML = `${notice}<iframe class="fp-frame" sandbox="${sandbox}" src="${src}" title="${escapeHtml(tab.name)}"></iframe>`;
          return;
        }
        break;
      case "markdown":
        if (mode === "preview") {
          stage.innerHTML = `${notice}<div class="fp-scroll"><article class="md fp-markdown"></article></div>`;
          if (window.Markdown && typeof window.Markdown.renderInto === "function") {
            window.Markdown.renderInto(stage.querySelector(".fp-markdown"), currentText(tab), { streaming: false });
          } else {
            stage.querySelector(".fp-markdown").textContent = currentText(tab);
          }
          return;
        }
        break;
      case "csv":
        if (mode === "preview") {
          stage.innerHTML = `${notice}<div class="fp-scroll">${csvTableHtml(currentText(tab), tab.ext === "tsv" ? "\t" : ",")}</div>`;
          return;
        }
        break;
      default:
        break;
    }

    const showDiff = mode === "diff" && tab.base != null;
    const caption = !showDiff
      ? ""
      : diffLayout === "split"
        ? '<div class="fp-diff-head"><span>上次提交（HEAD）</span><span>工作区 · 可编辑</span></div>'
        : '<div class="fp-diff-head single"><span>对比上次提交（HEAD）</span></div>';
    const loading = tab.view ? "" : '<div class="fp-notice" role="status">正在加载编辑器…</div>';
    stage.innerHTML = `${notice}${caption}<div class="fp-editor">${loading}</div>`;
    const primary = stage.querySelector(".fp-editor");
    const other = ws.tabs.find(t => t.token === ws.secondary && t !== tab);
    if (other && isTextTab(other) && !other.error) {
      const split = document.createElement("div");
      split.className = "ep-split-grid";
      stage.append(split);
      for (const [item, target] of [[tab, primary], [other, document.createElement("div")]]) {
        const column = document.createElement("section");
        const label = document.createElement("button");
        label.textContent = item.displayPath || item.name;
        label.type = "button";
        label.title = "设为主编辑区";
        label.onclick = () => {
          if (item !== tab) { ws.secondary = tab.token; ws.activeToken = item.token; renderTabs(); renderSubhead(); renderStage(); renderStatusBar(); }
        };
        target.className = "fp-editor";
        column.append(label, target);
        split.append(column);
        mountEditor(item, target);
      }
    } else mountEditor(tab, primary);
  }

  function renderStatusBar() {
    const leftEl = el("ep-status-left");
    const rightEl = el("ep-status-right");
    if (!leftEl || !rightEl) return;
    const ws = activeWs();
    const tab = activeTab();

    const leftParts = [];
    if (ws.gitInfo && ws.gitInfo.branch) {
      leftParts.push(
        `<button type="button" class="ep-status-branch" data-ep-open-git data-tip="在 Git 面板查看当前仓库">${ICONS.branch}<span>${escapeHtml(ws.gitInfo.branch)}</span></button>`
      );
    }
    if (tab) {
      const gitStat = gitStatusForPath(ws, tab.resolved);
      if (gitStat && (gitStat.add || gitStat.del)) {
        leftParts.push(
          `<span class="ep-status-diff">` +
          (gitStat.add ? `<span class="add">+${gitStat.add}</span>` : "") +
          (gitStat.del ? `<span class="del">-${gitStat.del}</span>` : "") +
          `</span>`
        );
      }
      if (tab.missing) leftParts.push('<span class="ep-status-state warn">磁盘文件已删除</span>');
      else if (tab.stale) leftParts.push('<span class="ep-status-state warn">磁盘已更新</span>');
      else if (tab.truncated) leftParts.push('<span class="ep-status-state warn">只读（已截断）</span>');
      else if (tab.dirty) leftParts.push('<span class="ep-status-state dirty">已修改</span>');
      else if (isTextTab(tab)) leftParts.push('<span class="ep-status-state">已保存</span>');
    }
    leftEl.innerHTML = leftParts.join("");

    if (!tab) {
      rightEl.innerHTML = ws.cwd ? `<span class="ep-status-item">${escapeHtml(ws.cwd)}</span>` : "";
      return;
    }
    const rightParts = [];
    if (isTextTab(tab) && currentMode(tab) !== "preview") {
      const pos = tab.cursor || { line: 1, col: 1 };
      rightParts.push(`<span class="ep-status-item">行 ${pos.line}, 列 ${pos.col}</span>`);
      rightParts.push('<span class="ep-status-item">UTF-8</span>');
      rightParts.push(`<span class="ep-status-item">${tab.eol === "\r\n" ? "CRLF" : "LF"}</span>`);
    }
    const lang = languageLabel(tab);
    if (lang) rightParts.push(`<span class="ep-status-item">${escapeHtml(lang)}</span>`);
    const sz = formatSize(tab.size);
    if (sz) rightParts.push(`<span class="ep-status-item">${escapeHtml(sz)}</span>`);
    rightEl.innerHTML = rightParts.join("");
  }

  // -------------------------------------------------------------------------
  // CodeMirror 6 编辑器运行时
  // -------------------------------------------------------------------------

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

  function isDarkTheme() {
    if (typeof activeThemeBase === "function") return activeThemeBase() === "dark";
    const t = document.documentElement?.dataset?.theme;
    return !(t === "light" || t === "sand");
  }

  function themeExtension() {
    const E = window.PiEditor;
    if (!E) return [];
    const dark = isDarkTheme();
    if (typeof E.themeFor === "function") return E.themeFor(dark);
    return dark ? (E.oneDark ? [E.oneDark] : []) : (E.oneLight ? [E.oneLight] : []);
  }

  function applyTheme(tab) {
    if (!tab || !tab.view || !tab.compartments) return;
    tab.view.dispatch({ effects: tab.compartments.theme.reconfigure(themeExtension()) });
    if (tab.merge) tab.merge.a.dispatch({ effects: tab.compartments.themeA.reconfigure(themeExtension()) });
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

  function diffExtension(E, tab) {
    if (tab.base == null || currentMode(tab) !== "diff") return [];
    return [E.unifiedMergeView({ original: tab.base.replace(/\r\n?/g, "\n"), mergeControls: false })];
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
        let statusDirty = false;
        if (update.selectionSet || update.docChanged) {
          const head = update.state.selection.main.head;
          const lineObj = update.state.doc.lineAt(head);
          const nextLine = lineObj.number;
          const nextCol = head - lineObj.from + 1;
          if (!tab.cursor || tab.cursor.line !== nextLine || tab.cursor.col !== nextCol) {
            tab.cursor = { line: nextLine, col: nextCol };
            statusDirty = true;
          }
        }
        const wasDirty = tab.dirty;
        if (update.docChanged && window.PiEditorDocument.edited(tab)) {
          if (!wasDirty) {
            renderTabs();
            renderSubhead();
          }
          statusDirty = true;
        }
        if (statusDirty && activeTab() === tab) renderStatusBar();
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
    const showDiff = currentMode(tab) === "diff" && tab.base != null;
    tab.mountedDiff = showDiff ? diffLayout : "none";
    if (!showDiff || diffLayout === "unified") {
      const diff = !showDiff ? [] : [tab.compartments.diff.of(diffExtension(E, tab))];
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

  function destroyEditor(tab) {
    if (tab.merge) tab.merge.destroy();
    else if (tab.view) tab.view.destroy();
    tab.view = null;
    tab.merge = null;
    tab.mountedDiff = null;
  }

  function remountEditor(tab, hostOverride = null) {
    const host = hostOverride || (tab.merge?.dom || tab.view?.dom)?.parentElement;
    if (!host || !window.PiEditor) return;
    const doc = tab.view ? tab.view.state.doc.toString() : (tab.text || "").replace(/\r\n?/g, "\n");
    const sel = tab.view ? tab.view.state.selection.main.head : 0;
    destroyEditor(tab);
    host.replaceChildren();
    createEditor(window.PiEditor, tab, host, doc);
    if (sel > 0 && tab.view) {
      const clamped = Math.min(sel, tab.view.state.doc.length);
      tab.view.dispatch({ selection: { anchor: clamped } });
    }
  }

  function desiredDiffMount(tab) {
    return currentMode(tab) === "diff" && tab.base != null ? diffLayout : "none";
  }

  function mountEditor(tab, host) {
    if (!host) return;
    tab.basePromise ??= loadBase(tab);
    if (tab.view) {
      if (tab.mountedDiff !== desiredDiffMount(tab)) {
        remountEditor(tab, host);
      } else {
        host.appendChild(tab.merge ? tab.merge.dom : tab.view.dom);
      }
      if (tab.jumpPending && tab.line) jumpToPosition(tab);
      return;
    }
    Promise.all([ensureEditor(), tab.basePromise]).then(([E]) => {
      if (!host || !host.isConnected || (activeTab() !== tab && activeWs().secondary !== tab.token) || tab.view) return;
      host.replaceChildren();
      createEditor(E, tab, host, (tab.text || "").replace(/\r\n?/g, "\n"));
      if (tab.jumpPending && tab.line) jumpToPosition(tab);
    }).catch((error) => {
      if (!host || !host.isConnected) return;
      host.className = "fp-empty";
      host.innerHTML =
        `<div>编辑器加载失败：${escapeHtml((error && error.message) || error)}</div>` +
        `<button type="button" class="fp-btn" data-ep-act="reload">${ICONS.reload}<span>重试</span></button>`;
    });
  }

  function jumpToPosition(tab) {
    if (!tab.view || !tab.line) return;
    tab.jumpPending = false;
    const { state } = tab.view;
    const lineNo = Math.min(Math.max(1, Number(tab.line) || 1), state.doc.lines);
    const lineObj = state.doc.line(lineNo);
    const colOffset = Math.max(0, (Number(tab.column) || 1) - 1);
    const pos = Math.min(lineObj.from + colOffset, lineObj.to);
    tab.view.dispatch({
      selection: { anchor: pos },
      effects: window.PiEditor.EditorView.scrollIntoView(pos, { y: "center" }),
    });
    tab.view.focus();
  }

  function currentText(tab) {
    return tab.view ? tab.view.state.doc.toString() : tab.text || "";
  }

  function loadBase(tab) {
    if (tab.baseFixed || tab.text == null || tab.truncated || !ctx?.api?.previewBase) return Promise.resolve();
    const req = ctx.api.previewBase(tab.token).then((res) => {
      if (tab.basePromise !== req || !res?.ok) return;
      const base = typeof res.base === "string" ? res.base : null;
      if (base === tab.base) return;
      tab.base = base;
      if (isOpen && activeTab() === tab) {
        renderSubhead();
        if (currentMode(tab) === "diff") renderStage();
      }
    }).catch(() => {
      // 忽略基线读取错误
    });
    return req;
  }

  async function save(tab) {
    if (!tab || !tab.view || !tab.dirty || tab.truncated) return;
    const res = await window.PiEditorDocument.save(tab, ctx.api);
    if (!res) return;
    if (!res.ok) {
      ctx?.toast?.(res.error || "保存失败", "error");
      return;
    }
    renderTabs();
    renderSubhead();
    renderStatusBar();
    if (currentCwd) refreshGitInfo(currentCwd);
    if (!tab.dirty) ctx?.toast?.("已保存");
  }

  function cursorPositionFor(tab) {
    if (tab?.view?.state) {
      const head = tab.view.state.selection.main.head;
      const lineObj = tab.view.state.doc.lineAt(head);
      return { line: lineObj.number, column: head - lineObj.from + 1 };
    }
    return { line: tab?.cursor?.line || tab?.line || null, column: tab?.cursor?.col || tab?.column || null };
  }

  async function launchExternalWinc({ diff = false } = {}) {
    const tab = activeTab();
    if (tab && tab.resolved) {
      const { line, column } = cursorPositionFor(tab);
      await WorkspaceTabs?.openExternalWinc?.({
        path: tab.resolved,
        line: diff ? null : line,
        column: diff ? null : column,
        diff,
        token: tab.token,
      });
      return;
    }
    await WorkspaceTabs?.openExternalWinc?.({ path: currentCwd || "" });
  }

  // -------------------------------------------------------------------------
  // CSV 表格预览
  // -------------------------------------------------------------------------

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
      } else {
        field += ch;
      }
    }
    if (field !== "" || row.length) { row.push(field); rows.push(row); }
    return rows;
  }

  function csvTableHtml(text, delimiter) {
    const rows = parseDelimited(text, delimiter);
    if (!rows.length) return '<div class="fp-empty">空表格</div>';
    const [head, ...body] = rows;
    const shown = body.slice(0, CSV_ROW_LIMIT);
    return (
      '<table class="fp-table"><thead><tr><th class="fp-rn"></th>' +
      head.map((value) => `<th>${escapeHtml(value)}</th>`).join("") +
      "</tr></thead><tbody>" +
      shown.map((row, idx) => `<tr><td class="fp-rn">${idx + 1}</td>${row.map((value) => `<td>${escapeHtml(value)}</td>`).join("")}</tr>`).join("") +
      "</tbody></table>" +
      (body.length > shown.length ? `<div class="fp-notice">仅显示前 ${CSV_ROW_LIMIT} 行，切换到「源码」查看完整内容。</div>` : "")
    );
  }

  // -------------------------------------------------------------------------
  // 标签栏 / 子工具栏 / 舞台点击分发
  // -------------------------------------------------------------------------

  function onTabsClick(event) {
    const closeBtn = event.target.closest("[data-ep-close]");
    if (closeBtn) {
      event.stopPropagation();
      closeTab(closeBtn.dataset.epClose);
      return;
    }
    const tabEl = event.target.closest("[data-ep-tab]");
    if (!tabEl) return;
    const ws = activeWs();
    if (tabEl.dataset.epTab === ws.activeToken) return;
    ws.activeToken = tabEl.dataset.epTab;
    renderHeader();
    renderTree();
    renderTabs();
    renderSubhead();
    renderStage();
    renderStatusBar();
    pollActive();
  }

  function onSubheadClick(event) {
    const tab = activeTab();
    if (!tab) return;
    const modeBtn = event.target.closest("[data-ep-mode]");
    if (modeBtn) {
      const next = modeBtn.dataset.epMode;
      if (next !== currentMode(tab)) {
        tab.mode = next;
        renderSubhead();
        renderStage();
        renderStatusBar();
      }
      return;
    }
    const layoutBtn = event.target.closest("[data-ep-layout]");
    if (layoutBtn) {
      const next = layoutBtn.dataset.epLayout === "unified" ? "unified" : "split";
      if (next !== diffLayout) {
        diffLayout = next;
        writePref(DIFF_LAYOUT_KEY, diffLayout);
        renderSubhead();
        renderStage();
      }
      return;
    }
    const act = event.target.closest("[data-ep-act]")?.dataset.epAct;
    if (act) runFileAction(act, tab);
  }

  function onStageClick(event) {
    const stageBtn = event.target.closest("[data-ep-stage]");
    if (stageBtn) {
      const act = stageBtn.dataset.epStage;
      if (act === "pick-project") pickFolderAndSwitch();
      else if (act === "quick-open") openQuickOpen();
      else if (act === "new-file") promptCreateEntry("file");
      else if (act === "open-winc") launchExternalWinc();
      return;
    }
    const cwdChoice = event.target.closest("[data-ep-stage-cwd]");
    if (cwdChoice) {
      switchWorkspace(cwdChoice.dataset.epStageCwd);
      return;
    }
    const tab = activeTab();
    if (!tab) return;
    const act = event.target.closest("[data-ep-act]")?.dataset.epAct;
    if (act) {
      runFileAction(act, tab);
      return;
    }
    if (tab.kind === "image" && event.target.closest(".fp-image")) {
      tab.zoom = tab.zoom ? 0 : 1;
      renderStage();
      return;
    }
    const link = event.target.closest(".fp-markdown a[href]");
    if (link) {
      event.preventDefault();
      const href = link.getAttribute("href") || "";
      if (/^https?:/i.test(href)) ctx?.api?.openExternal?.(href);
      else if (href && !href.startsWith("#")) {
        openFile({ path: decodeURIComponent(href.replace(/#.*$/, "")), cwd: dirnameOf(tab.resolved) });
      }
    }
  }

  function onStageWheel(event) {
    const tab = activeTab();
    if (!tab || tab.kind !== "image" || !(event.ctrlKey || event.metaKey)) return;
    event.preventDefault();
    const cur = tab.zoom || 1;
    tab.zoom = Math.min(4, Math.max(0.25, cur * (event.deltaY < 0 ? 1.15 : 1 / 1.15)));
    const img = el("ep-stage")?.querySelector(".fp-image img");
    const box = el("ep-stage")?.querySelector(".fp-image");
    if (img && box) {
      box.classList.remove("fit");
      img.style.width = `${Math.round(tab.zoom * 100)}%`;
    }
  }

  async function runFileAction(act, tab) {
    try {
      if (act === "reload") {
        if (tab.dirty && !tab.confirmDiscard) {
          tab.confirmDiscard = true;
          ctx?.toast?.("有未保存的修改，再点一次重新读取将丢弃改动", "warning");
          return;
        }
        tab.confirmDiscard = false;
        await reloadTab(tab);
        return;
      }
      if (act === "save") {
        await save(tab);
        return;
      }
      if (act === "prev-change" || act === "next-change") {
        if (!tab.view || !window.PiEditor) return;
        const cmd = act === "next-change" ? window.PiEditor.goToNextChunk : window.PiEditor.goToPreviousChunk;
        if (!cmd({ state: tab.view.state, dispatch: (tr) => tab.view.dispatch(tr) })) {
          ctx?.toast?.("没有更多改动", "info", 1500);
        }
        return;
      }
      if (act === "wrap") {
        tab.wrap = !tab.wrap;
        if (tab.view && tab.compartments && window.PiEditor) {
          const wrapExt = tab.wrap ? window.PiEditor.EditorView.lineWrapping : [];
          tab.view.dispatch({ effects: tab.compartments.wrap.reconfigure(wrapExt) });
          if (tab.merge && tab.compartments.wrapA) {
            tab.merge.a.dispatch({ effects: tab.compartments.wrapA.reconfigure(wrapExt) });
          }
        }
        renderSubhead();
        return;
      }
      if (act === "scripts") {
        tab.scripts = !tab.scripts;
        renderSubhead();
        renderStage();
        return;
      }
      if (act === "copy") {
        const res = await ctx?.api?.copyPath?.(tab.resolved);
        if (res && res.ok) ctx?.toast?.("已复制绝对路径");
        else ctx?.toast?.((res && res.error) || "复制失败", "error");
        return;
      }
      if (act === "reveal") {
        const res = await ctx?.api?.revealPath?.(tab.resolved);
        if (!res || !res.ok) ctx?.toast?.((res && res.error) || "文件不存在，可能已被移动或删除", "error");
        return;
      }
      if (act === "open-default") {
        const res = await ctx?.api?.openPath?.(tab.resolved, "", "");
        if (!res || !res.ok) ctx?.toast?.((res && res.error) || "打开失败，请重试", "error");
        return;
      }
      if (act === "open-winc") {
        await launchExternalWinc({ diff: false });
        return;
      }
      if (act === "diff-winc") {
        await launchExternalWinc({ diff: true });
      }
    } catch (error) {
      ctx?.toast?.((error && error.message) || "操作失败", "error");
    }
  }

  return {
    init,
    openContext,
    clearContext,
    closeContext,
    onProjectChanged,
    openFile,
    projectSearch: () => editorAction("project-search"),
    hasToken,
    isOpen: () => isOpen,
  };
})();
