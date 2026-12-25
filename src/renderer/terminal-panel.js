"use strict";

/* global Terminal, FitAddon, TerminalUnicode, TerminalXterm, TerminalPrompt, TerminalSuggest, FilePreviewDock */

window.TerminalPanel = (() => {
  const STORAGE_KEY = "piDesktop.terminalPanelHeight";
  const DEFAULT_HEIGHT = 300;
  // 新开的 shell 要等提示符打印完（输出停顿片刻）再送命令，否则命令会和启动输出交错。
  const SHELL_QUIET_MS = 250;
  const SHELL_READY_TIMEOUT_MS = 4000;
  const MAX_LINK_ROWS = 40;
  const FLOW_ACK_THRESHOLD = 16 * 1024;
  const FLOW_ACK_FLUSH_MS = 40;
  const RESIZE_SETTLE_MS = 200;
  const INTERACTIVE_RESIZE_BODY_CLASSES = [
    "col-resizing",
    "tw-resizing-h",
    "tw-resizing-v",
    "terminal-row-resizing",
    "sshw-resizing",
  ];
  const sessions = new Map();
  const pendingData = new Map();
  const pendingExit = new Map();
  let creatingCount = 0;

  let ctx = null;
  let activeId = null;
  let createPromise = null;
  let runtimePromise = null;
  let resizeFrame = 0;
  let resizeSettleTimer = 0;
  let resizeImmediatePending = false;
  let focusPending = false;
  let lastThemeSig = "";
  let lastFontFamily = "";
  let lastImmersiveAttr = "";
  let previousHeight = DEFAULT_HEIGHT;
  let minimizedRestoreHeight = DEFAULT_HEIGHT;
  let minimizedRestoreMaximized = false;
  // 补全模式（auto / manual / off）随新建终端从主进程带回，常规设置里修改后立即通知过来。
  let suggestMode = "off";

  const $ = (id) => document.getElementById(id);
  const panel = () => $("terminal-panel");

  function init(context) {
    ctx = context;
    restoreHeight();
    bindEvents();
    ctx.api.onTerminalData(onData);
    ctx.api.onTerminalExit(onExit);
    window.addEventListener("pi:terminal-suggest-mode", (event) => {
      if (suggestMode === event.detail) return;
      suggestMode = event.detail;
      for (const session of sessions.values()) session.suggest?.hide();
    });
    const observer = new ResizeObserver(() => scheduleFit(false));
    observer.observe($("terminal-stage"));
    window.addEventListener("pi:layout-resize-commit", () => scheduleFit(false, { immediate: true }));
    let themeSyncQueued = false;
    new MutationObserver((records) => {
      if (document.body?.classList.contains("col-resizing") && records.every((r) => r.attributeName === "style")) return;
      if (themeSyncQueued) return;
      themeSyncQueued = true;
      requestAnimationFrame(() => {
        themeSyncQueued = false;
        const theme = terminalTheme();
        const fontFamily = cssVar("--mono", "Consolas, monospace");
        const immersive = document.documentElement.getAttribute("data-immersive") || "";
        const themeSig = JSON.stringify(theme);
        const appearanceChanged = themeSig !== lastThemeSig || fontFamily !== lastFontFamily;
        const layoutChanged = fontFamily !== lastFontFamily || immersive !== lastImmersiveAttr;
        if (!appearanceChanged && !layoutChanged) return;
        lastThemeSig = themeSig;
        lastFontFamily = fontFamily;
        lastImmersiveAttr = immersive;
        if (appearanceChanged) updateThemes(theme, fontFamily);
        if (layoutChanged) scheduleFit(false, { immediate: true });
      });
    }).observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "data-immersive", "style"] });
  }

  function bindEvents() {
    $("terminal-new").addEventListener("click", () => createTerminal());
    $("terminal-hide").addEventListener("click", hide);
    $("terminal-maximize").addEventListener("click", toggleMaximize);
    $("terminal-minimize").addEventListener("click", toggleMinimize);
    $("terminal-open-workspace")?.addEventListener("click", () => {
      const active = sessions.get(activeId);
      const cwd = active?.tracker?.state?.cwd || active?.cwd || requestedCwd();
      hide();
      if (typeof window.openTerminalWorkspace === "function") {
        window.openTerminalWorkspace(cwd ? { cwd } : {});
      }
    });
    $("terminal-tabs").addEventListener("click", (event) => {
      const close = event.target.closest("[data-terminal-close]");
      const tab = event.target.closest("[data-terminal-id]");
      if (!tab) return;
      if (close) closeTerminal(tab.dataset.terminalId);
      else activate(tab.dataset.terminalId);
    });
    $("terminal-tabs").addEventListener("keydown", (event) => {
      if (event.target.closest("[data-terminal-close]")) return;
      const tab = event.target.closest("[data-terminal-id]");
      if (!tab || !["Enter", " "].includes(event.key)) return;
      event.preventDefault();
      activate(tab.dataset.terminalId);
    });
    window.addEventListener("resize", () => scheduleFit(false));
    bindResizer();
    syncPanelButtons();
  }

  function toggle() {
    const root = panel();
    if (root.classList.contains("hidden")) show();
    else if (root.classList.contains("minimized")) toggleMinimize();
    else hide();
  }

  function show() {
    panel().inert = false;
    panel().classList.remove("hidden");
    if (!sessions.size && !createPromise) createTerminal();
    else scheduleFit(true, { immediate: true });
  }

  function hide() {
    if (panel().contains(document.activeElement) && typeof document.activeElement?.blur === "function") {
      document.activeElement.blur();
    }
    panel().inert = true;
    focusPending = false;
    panel().classList.add("hidden");
  }

  function requestedCwd() {
    const cwd = ctx.state.cwd;
    return cwd && cwd !== ctx.state.emptyProjectCwd ? cwd : undefined;
  }

  function ensureRuntime() {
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

  /** 并发调用共享同一次创建；成功时返回新会话，失败返回 null（错误已提示）。 */
  function createTerminal() {
    if (!createPromise) createPromise = startTerminal().finally(() => { createPromise = null; });
    return createPromise;
  }

  function estimateInitialPanelDimensions() {
    const stage = $("terminal-stage");
    if (!stage || stage.clientWidth < 120 || stage.clientHeight < 60) {
      return { cols: 100, rows: 30 };
    }
    const cols = Math.max(30, Math.min(400, Math.floor((stage.clientWidth - 28) / 7.8)));
    const rows = Math.max(6, Math.min(160, Math.floor((stage.clientHeight - 16) / 18.2)));
    return { cols, rows };
  }

  async function startTerminal() {
    $("terminal-new").disabled = true;
    const empty = $("terminal-empty");
    empty.textContent = "正在加载终端…";
    empty.hidden = false;
    try {
      await ensureRuntime();
      empty.textContent = "正在启动终端…";
      const initDims = estimateInitialPanelDimensions();
      creatingCount += 1;
      let result;
      try {
        result = await ctx.api.terminalCreate({
          cwd: requestedCwd(),
          cols: initDims.cols,
          rows: initDims.rows,
          flowControl: true,
        });
      } finally {
        creatingCount = Math.max(0, creatingCount - 1);
      }
      if (!result || !result.ok) throw new Error((result && result.error) || "终端启动失败");
      return mountSession(result, initDims);
    } catch (error) {
      empty.textContent = "终端启动失败";
      ctx.showErrorToast("终端启动失败", errorText(error));
      return null;
    } finally {
      $("terminal-new").disabled = false;
    }
  }

  function mountSession(info, initDims = { cols: 100, rows: 30 }) {
    const container = document.createElement("div");
    container.className = "terminal-instance";
    container.dataset.terminalView = info.id;
    $("terminal-stage").appendChild(container);

    let session = null;
    const fitAddon = new FitAddon.FitAddon();
    const oscLinkHandler = typeof TerminalXterm !== "undefined" && typeof TerminalXterm.createOscLinkHandler === "function"
      ? TerminalXterm.createOscLinkHandler({
        getTerminal: () => session?.terminal || null,
        getCwd: () => session?.tracker?.state?.cwd || session?.cwd || info.cwd,
        onOpenUrl: (url) => openTerminalUrl(url),
        onOpenFile: (filePath, line, baseCwd, opts) => openTerminalFile(filePath, baseCwd, line, opts),
        hover: {
          show: (...args) => session?.linkHover?.show?.(...args),
          hide: () => session?.linkHover?.hide?.(),
        },
      })
      : {
        allowNonHttpProtocols: true,
        activate: (event, uri) => openTerminalUri(uri, info.cwd, event),
      };
    const terminal = new Terminal({
      cols: initDims.cols,
      rows: initDims.rows,
      cursorBlink: true,
      cursorStyle: "bar",
      fontFamily: cssVar("--mono", "Consolas, monospace"),
      fontSize: 13,
      lineHeight: 1.4,
      scrollback: 5000,
      allowTransparency: true,
      allowProposedApi: true,
      ...(info.windowsPty ? { windowsPty: info.windowsPty } : {}),
      theme: terminalTheme(),
      // 程序用 OSC 8 输出的超链接：file:// 支持侧栏预览与 Ctrl/⌘+点击直接打开，网页走系统浏览器。
      linkHandler: oscLinkHandler,
    });
    terminal.loadAddon(fitAddon);
    if (typeof TerminalUnicode !== "undefined" && typeof TerminalUnicode.enableUnicode11 === "function") {
      TerminalUnicode.enableUnicode11(terminal);
    }
    terminal.open(container);
    if (info.integration && info.suggest) suggestMode = info.suggest;
    // 先挂上提示符跟踪再写入缓冲的输出，启动阶段的提示符标记才不会漏掉。
    const tracker = info.integration ? TerminalPrompt.createTracker(terminal) : null;
    const suggest = tracker ? TerminalSuggest.attach({
      terminal, container, sessionId: info.id, api: ctx.api, tracker, getMode: () => suggestMode, getSessionModel: sessionModelKey,
    }) : null;

    const baseLabel = `${info.shell} · ${projectName(info.cwd)}`;
    session = {
      id: info.id,
      cwd: info.cwd,
      shell: info.shell,
      label: uniqueLabel(baseLabel),
      container,
      terminal,
      fitAddon,
      windowsPty: info.windowsPty || null,
      scrollGuard: null,
      resizeHold: null,
      linkHover: null,
      tracker,
      suggest,
      exited: false,
      closing: false,
      hasFittedOnce: false,
      pendingAckBytes: 0,
      ackTimer: 0,
      lastCols: initDims.cols,
      lastRows: initDims.rows,
      suppressCtrlCRepeat: false,
    };
    if (typeof TerminalXterm !== "undefined") {
      if (typeof TerminalXterm.attachScrollGuard === "function") {
        session.scrollGuard = TerminalXterm.attachScrollGuard(terminal);
      }
      if (typeof TerminalXterm.createLinkHoverController === "function") {
        session.linkHover = TerminalXterm.createLinkHoverController(terminal);
      }
      if (typeof TerminalXterm.createConptyResizeHold === "function") {
        session.resizeHold = TerminalXterm.createConptyResizeHold({
          write: (chunk, ackBytes) => writeSessionXterm(session, chunk, ackBytes),
          onAck: (ackBytes) => queueSessionAck(session, ackBytes),
        });
      }
    }
    terminal.registerLinkProvider({ provideLinks: (line, callback) => callback(terminalLinks(terminal, line, session)) });
    trackShellReady(session);
    sessions.set(info.id, session);
    terminal.onData((data) => {
      if (session.exited) return;
      if (session.windowsPty && TerminalXterm.isStalePowerShellReport(data, info.integration, tracker?.state.phase)) return;
      if (session.resizeHold?.isActive()) session.resizeHold.flush();
      session.scrollGuard?.noteUserInput(data);
      suggest?.onUserInput(data);
      ctx.api.terminalWrite(session.id, data);
    });
    terminal.attachCustomKeyEventHandler((event) => (!suggest || suggest.handleKey(event)) && handleClipboardShortcut(session, event));
    const dragHasFiles = (event) => !!(event.dataTransfer && [...(event.dataTransfer.types || [])].includes("Files"));
    container.addEventListener("dragenter", (event) => {
      if (!dragHasFiles(event)) return;
      event.preventDefault();
      event.stopPropagation();
    });
    container.addEventListener("dragover", (event) => {
      if (!dragHasFiles(event)) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
    });
    container.addEventListener("dragleave", (event) => {
      if (!dragHasFiles(event)) return;
      event.preventDefault();
      event.stopPropagation();
    });
    container.addEventListener("drop", (event) => {
      if (!dragHasFiles(event)) return;
      event.preventDefault();
      event.stopPropagation();
      if (session.exited || typeof TerminalClipboard === "undefined") return;
      const entries = TerminalClipboard.collectDataTransferFiles(event.dataTransfer, ctx?.api);
      if (!entries.length) return;
      const isWindows = typeof PiPlatform !== "undefined" ? !!PiPlatform.isWindows : /Windows/i.test(navigator.userAgent || "");
      TerminalClipboard.extractOrSaveDataTransferFiles(entries, ctx?.api, { isWindows }).then((paths) => {
        if (session.exited || !paths.length) return;
        const formatted = TerminalClipboard.formatTerminalPaths(paths, { isWindows });
        if (formatted) {
          session.terminal.paste(formatted);
          session.terminal.focus();
        }
      }).catch(() => {});
    });
    // 捕获阶段拦截 xterm 原生 paste（如 macOS 顶栏 Edit -> Paste），统一走 TerminalClipboard
    container.addEventListener("paste", (event) => {
      if (session.exited || typeof TerminalClipboard === "undefined") return;
      event.preventDefault();
      event.stopPropagation();
      const clipboardSnapshot = TerminalClipboard.snapshotClipboardData(event.clipboardData, ctx?.api);
      pasteIntoSession(session, {
        allowCtrlVFallback: true,
        forceCtrlVFallback: false,
        clipboardSnapshot,
      });
    }, true);
    terminal.onTitleChange((title) => {
      const clean = String(title || "").replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 80);
      if (!clean) return;
      session.label = uniqueLabel(`${displayTerminalTitle(clean, info.shell)} · ${projectName(info.cwd)}`, session.id);
      renderTabs();
    });

    const buffered = pendingData.get(info.id);
    if (buffered) {
      const byteLen = buffered.length;
      if (typeof terminal.write === "function" && terminal.write.length >= 2) {
        terminal.write(buffered, () => queueSessionAck(session, byteLen));
      } else {
        terminal.write(buffered);
        queueSessionAck(session, byteLen);
      }
      pendingData.delete(info.id);
      session.noteOutput();
    }
    const earlyExit = pendingExit.get(info.id);
    if (earlyExit) {
      markExited(session, earlyExit);
      pendingExit.delete(info.id);
    }
    $("terminal-empty").hidden = true;
    activate(info.id);
    return session;
  }

  function trackShellReady(session) {
    let resolveReady;
    let quietTimer = 0;
    session.ready = new Promise((resolve) => { resolveReady = resolve; });
    const done = () => {
      clearTimeout(quietTimer);
      clearTimeout(fallbackTimer);
      session.noteOutput = () => {};
      resolveReady();
    };
    const fallbackTimer = setTimeout(done, SHELL_READY_TIMEOUT_MS);
    session.noteOutput = () => {
      clearTimeout(quietTimer);
      quietTimer = setTimeout(done, SHELL_QUIET_MS);
    };
    session.markReady = done;
  }

  /**
   * 聊天代码块的「运行」：送进当前空闲的终端；没有终端、已退出或前台正跑着别的程序时新开一个，
   * 避免把命令敲进 dev server 之类正在运行的进程。走 paste 以便 shell 开启括号粘贴时多行命令整体执行。
   */
  /** 会话里的 pi://terminal 链接：只把命令填进终端输入行，由用户检查后按回车执行。 */
  async function prefillCommand(command) {
    const text = String(command || "").replace(/\r\n?/g, "\n").replace(/\n+$/, "");
    show();
    restorePanel();
    const session = await targetSession();
    if (!session) return false;
    activate(session.id);
    await session.ready;
    if (session.exited || !sessions.has(session.id)) return false;
    // 没有括号粘贴模式的 shell 会把多行内容里的换行当回车逐行执行，违背「只填入不执行」。
    if (text.includes("\n") && !(session.terminal.modes && session.terminal.modes.bracketedPasteMode)) {
      ctx.toast("当前终端不支持安全填入多行命令，请复制后自行粘贴", "warning", 3600);
      session.terminal.focus();
      return false;
    }
    if (text) {
      session.scrollGuard?.noteUserInput(text);
      session.terminal.paste(text);
    }
    session.terminal.focus();
    return true;
  }

  async function runCommand(command) {
    const text = String(command || "").replace(/\r\n?/g, "\n");
    if (!text.trim()) return false;
    show();
    restorePanel();
    const session = await targetSession();
    if (!session) return false;
    activate(session.id);
    await session.ready;
    if (session.exited || !sessions.has(session.id)) return false;
    session.scrollGuard?.noteUserInput(`${text}\r`);
    session.terminal.paste(text);
    ctx.api.terminalWrite(session.id, "\r");
    return true;
  }

  async function targetSession() {
    if (createPromise) return createPromise;
    const current = sessions.get(activeId);
    if (current && !current.exited && !(await isBusy(current))) return current;
    return createTerminal();
  }

  async function isBusy(session) {
    try {
      const result = await ctx.api.terminalStatus(session.id);
      return !!(result && result.ok && result.busy);
    } catch {
      return false;
    }
  }

  /** 终端 AI 默认跟随当前聊天会话的模型（常规设置里可单独指定）。 */
  function sessionModelKey() {
    const model = ctx.state.session && ctx.state.session.model;
    return model ? `${model.provider}/${model.id}` : "";
  }

  function openTerminalUrl(raw) {
    const url = /^https?:\/\//i.test(raw) ? raw : `http://${raw}`;
    ctx.api.openExternal(url);
  }

  async function openTerminalFileExternally(filePath, baseCwd, options = {}) {
    const res = await ctx.api.openPath?.(filePath, baseCwd, "");
    const notify = typeof toast === "function" ? toast : () => {};
    if (res && res.ok) {
      if (res.revealed) {
        const isMac = typeof PiPlatform !== "undefined" ? !!PiPlatform.isMac : /Macintosh|Mac OS X/i.test(navigator.userAgent || "");
        notify(`没有可打开此类文件的应用，已在${isMac ? "访达" : "资源管理器"}中显示`);
      }
      return true;
    }
    if (res && res.exists === false) {
      if (!options.silentNotFound) notify("文件不存在或已被移动", "warning", 2200);
      return false;
    }
    if (res && res.ok === false && !options.silentNotFound) notify(res.error || "无法打开文件", "warning", 2200);
    return false;
  }

  async function openTerminalFile(filePath, cwd = "", line = null, options = {}) {
    const baseCwd = cwd || ctx?.state?.cwd || "";
    const candidates = [{ path: filePath, line }];
    if (Array.isArray(options.fallbacks)) {
      for (const item of options.fallbacks) {
        if (typeof item === "string" && item.trim()) candidates.push({ path: item.trim(), line });
        else if (item && typeof item.path === "string" && item.path.trim()) {
          candidates.push({ path: item.path.trim(), line: item.line != null ? item.line : line });
        }
      }
    }
    for (let i = 0; i < candidates.length; i += 1) {
      const candidate = candidates[i];
      const silentNotFound = i < candidates.length - 1;
      // Ctrl+点击（Windows/Linux）或 Command+点击（macOS）直接用系统默认应用打开
      if (options.external) {
        if (await openTerminalFileExternally(candidate.path, baseCwd, { silentNotFound })) return;
        continue;
      }
      if (typeof FilePreviewDock !== "undefined" && FilePreviewDock && typeof FilePreviewDock.open === "function") {
        const opened = await FilePreviewDock.open({
          path: candidate.path,
          cwd: baseCwd,
          line: candidate.line,
          silentNotFound,
        });
        if (opened === true) return;
        if (opened === false) {
          if (await openTerminalFileExternally(candidate.path, baseCwd, { silentNotFound })) return;
        }
        continue;
      }
      if (await openTerminalFileExternally(candidate.path, baseCwd, { silentNotFound })) return;
    }
  }

  function openTerminalUri(raw, cwd = "", event = null) {
    const target = typeof TerminalXterm !== "undefined" && typeof TerminalXterm.classifyTerminalUri === "function"
      ? TerminalXterm.classifyTerminalUri(raw)
      : null;
    if (!target) return;
    if (target.kind === "file") {
      const external = typeof TerminalXterm !== "undefined" && typeof TerminalXterm.isDirectOpenClick === "function"
        ? TerminalXterm.isDirectOpenClick(event)
        : false;
      openTerminalFile(target.value, cwd, target.line, { external });
      return;
    }
    openTerminalUrl(target.value);
  }

  /** 识别终端输出里的网址、file:// 与本地文件路径（含软换行与 TUI 硬折行长路径）。 */
  function terminalLinks(terminal, bufferLineNumber, session = null) {
    if (typeof TerminalXterm !== "undefined" && typeof TerminalXterm.findBufferLinks === "function") {
      const links = TerminalXterm.findBufferLinks(terminal, bufferLineNumber, {
        maxRows: MAX_LINK_ROWS,
        getCwd: () => session?.tracker?.state?.cwd || session?.cwd || ctx?.state?.cwd || "",
        onOpenUrl: (url) => openTerminalUrl(url),
        onOpenFile: (filePath, line, baseCwd, opts) => openTerminalFile(filePath, baseCwd, line, opts),
        hover: session?.linkHover || null,
      });
      return links.length ? links : undefined;
    }
    return undefined;
  }

  async function readClipboardText() {
    try {
      if (ctx?.api && typeof ctx.api.readClipboardText === "function") {
        const res = await ctx.api.readClipboardText();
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

  async function pasteIntoSession(session, { allowCtrlVFallback = true, forceCtrlVFallback = false, clipboardSnapshot = null } = {}) {
    if (!session || session.exited || !session.terminal) return false;
    if (typeof TerminalClipboard !== "undefined") {
      const isWindows = typeof PiPlatform !== "undefined" ? !!PiPlatform.isWindows : /Windows/i.test(navigator.userAgent || "");
      const payload = await TerminalClipboard.resolveTerminalPastePayload({
        api: ctx?.api,
        readText: readClipboardText,
        clipboardSnapshot,
        isLocal: true,
        isWindows,
        imageStrategy: "ctrl-v",
        allowCtrlVFallback,
        forceCtrlVFallback,
      });
      if (session.exited) return false;
      if (payload.kind === "files" || payload.kind === "text" || payload.kind === "image-path") {
        session.terminal.paste(payload.text);
        return true;
      }
      if (payload.kind === "ctrl-v") {
        session.scrollGuard?.noteUserInput("\x16");
        ctx.api.terminalWrite(session.id, "\x16");
        return true;
      }
      return false;
    }
    const text = await readClipboardText();
    if (session.exited) return false;
    if (text) {
      session.terminal.paste(text);
      return true;
    }
    if (allowCtrlVFallback && forceCtrlVFallback) {
      session.scrollGuard?.noteUserInput("\x16");
      ctx.api.terminalWrite(session.id, "\x16");
    }
    return false;
  }

  function handleClipboardShortcut(session, event) {
    const low = String(event.key || "").toLowerCase();
    const isKeyC = event.code === "KeyC" || low === "c";
    const isKeyV = event.code === "KeyV" || low === "v";
    const isInsert = event.code === "Insert" || event.key === "Insert";

    if (event.type === "keyup") {
      if (isKeyC || event.key === "Control") session.suppressCtrlCRepeat = false;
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
      if (session.terminal.hasSelection()) copyText(session.terminal.getSelection());
      return false;
    }
    if (isWinCtrlOnly && isKeyC) {
      if (session.terminal.hasSelection()) {
        event.preventDefault();
        session.suppressCtrlCRepeat = true;
        copyText(session.terminal.getSelection());
        session.terminal.clearSelection();
        return false;
      }
      if (event.repeat && session.suppressCtrlCRepeat) {
        event.preventDefault();
        return false;
      }
      session.suppressCtrlCRepeat = false;
      return true;
    }
    if (isWinCtrlOnly && isKeyV) {
      event.preventDefault();
      pasteIntoSession(session, { allowCtrlVFallback: true, forceCtrlVFallback: true });
      return false;
    }
    if (((isMacCopyPaste || isShiftCopyPaste) && isKeyV) || isShiftInsert) {
      event.preventDefault();
      pasteIntoSession(session, { allowCtrlVFallback: true, forceCtrlVFallback: false });
      return false;
    }
    return true;
  }

  function flushSessionAck(session) {
    if (!session) return;
    if (session.ackTimer) {
      clearTimeout(session.ackTimer);
      session.ackTimer = 0;
    }
    const bytes = session.pendingAckBytes || 0;
    session.pendingAckBytes = 0;
    if (bytes > 0 && !session.exited && !session.closing && typeof ctx.api.terminalAck === "function") {
      ctx.api.terminalAck(session.id, bytes);
    }
  }

  function queueSessionAck(session, bytes) {
    if (!session || session.exited || session.closing || !bytes || typeof ctx.api.terminalAck !== "function") return;
    session.pendingAckBytes = (session.pendingAckBytes || 0) + bytes;
    if (session.pendingAckBytes >= FLOW_ACK_THRESHOLD) {
      flushSessionAck(session);
      return;
    }
    if (!session.ackTimer) {
      session.ackTimer = setTimeout(() => flushSessionAck(session), FLOW_ACK_FLUSH_MS);
    }
  }

  function writeSessionXterm(session, chunk, ackBytes = 0) {
    if (!session || session.closing || !session.terminal || !chunk) {
      if (ackBytes > 0) queueSessionAck(session, ackBytes);
      return;
    }
    if (typeof session.terminal.write === "function" && session.terminal.write.length >= 2) {
      session.terminal.write(chunk, () => queueSessionAck(session, ackBytes));
    } else {
      session.terminal.write(chunk);
      queueSessionAck(session, ackBytes);
    }
  }

  function onData(payload) {
    if (!payload || typeof payload.id !== "string" || typeof payload.data !== "string" || !payload.data) return;
    const session = sessions.get(payload.id);
    if (session) {
      const byteLen = payload.data.length;
      if (session.resizeHold?.isActive()) {
        session.resizeHold.push(payload.data, byteLen);
      } else {
        session.resizeHold?.observePassthrough(payload.data);
        writeSessionXterm(session, payload.data, byteLen);
      }
      session.noteOutput();
    } else if (creatingCount > 0 || pendingData.has(payload.id)) {
      const prev = pendingData.get(payload.id) || "";
      pendingData.set(payload.id, (prev + payload.data).slice(-65536));
      if (!prev) setTimeout(() => pendingData.delete(payload.id), 5000);
    }
  }

  function onExit(payload) {
    if (!payload || typeof payload.id !== "string") return;
    const session = sessions.get(payload.id);
    if (session) markExited(session, payload);
    else if (creatingCount > 0 || pendingData.has(payload.id)) {
      pendingExit.set(payload.id, payload);
      setTimeout(() => pendingExit.delete(payload.id), 5000);
    }
  }

  function markExited(session, payload) {
    if (session.exited) return;
    if (session.resizeHold?.isActive()) session.resizeHold.flush();
    session.exited = true;
    clearTimeout(session.ackTimer);
    clearTimeout(session.resizeTimer);
    session.ackTimer = 0;
    session.resizeTimer = 0;
    session.pendingAckBytes = 0;
    session.markReady();
    session.suggest?.hide();
    const code = payload.exitCode == null ? "未知" : payload.exitCode;
    session.terminal.write(`\r\n\x1b[90m[进程已退出，代码 ${code}]\x1b[0m\r\n`);
    renderTabs();
  }

  function activate(id) {
    const session = sessions.get(id);
    if (!session) return;
    activeId = id;
    for (const item of sessions.values()) item.container.hidden = item.id !== id;
    session.scrollGuard?.syncViewport();
    renderTabs();
    scheduleFit(true, { immediate: true });
  }

  function closeTerminal(id) {
    const session = sessions.get(id);
    if (!session || session.closing) return;
    session.closing = true;
    clearTimeout(session.ackTimer);
    clearTimeout(session.resizeTimer);
    session.ackTimer = 0;
    session.resizeTimer = 0;
    session.resizeHold?.dispose();
    session.scrollGuard?.dispose();
    session.linkHover?.dispose();
    session.pendingAckBytes = 0;
    const shouldKill = !session.exited;
    session.suggest?.dispose();
    session.tracker?.dispose();
    session.terminal.dispose();
    session.container.remove();
    sessions.delete(id);
    pendingData.delete(id);
    pendingExit.delete(id);
    if (activeId === id) {
      const next = [...sessions.values()].pop();
      activeId = next ? next.id : null;
    }
    if (activeId) activate(activeId);
    else {
      renderTabs();
      $("terminal-empty").textContent = "没有打开的终端";
      $("terminal-empty").hidden = false;
      hide();
    }
    if (shouldKill) {
      Promise.resolve(ctx.api.terminalKill(id)).catch(() => {});
    }
  }

  function renderTabs() {
    const root = $("terminal-tabs");
    root.innerHTML = "";
    for (const session of sessions.values()) {
      const tab = document.createElement("div");
      tab.className = `terminal-tab${session.id === activeId ? " active" : ""}${session.exited ? " exited" : ""}`;
      tab.dataset.terminalId = session.id;
      tab.setAttribute("role", "tab");
      tab.setAttribute("aria-selected", String(session.id === activeId));
      tab.tabIndex = session.id === activeId ? 0 : -1;
      PiTooltip.setText(tab, `${session.label}\n${session.cwd}`);
      tab.innerHTML = `<span class="terminal-tab-icon"><svg viewBox="0 0 16 16"><rect x="2.2" y="3" width="11.6" height="10" rx="2"/><path d="M4.5 6l2 2-2 2M8.5 10h3"/></svg></span>` +
        `<span class="terminal-tab-label"></span>` +
        `<button class="terminal-tab-close" type="button" data-terminal-close data-tip="关闭终端" aria-label="关闭终端"><svg viewBox="0 0 16 16"><path d="M4 4l8 8M12 4l-8 8"/></svg></button>`;
      tab.querySelector(".terminal-tab-label").textContent = session.label;
      root.appendChild(tab);
    }
  }

  function uniqueLabel(base, ownId) {
    const labels = new Set([...sessions.values()].filter((item) => item.id !== ownId).map((item) => item.label));
    if (!labels.has(base)) return base;
    let index = 2;
    while (labels.has(`${base} (${index})`)) index += 1;
    return `${base} (${index})`;
  }

  function projectName(cwd) {
    const value = String(cwd || "").replace(/[\\/]+$/, "");
    return value.split(/[\\/]/).pop() || value || "主目录";
  }

  function displayTerminalTitle(title, fallback) {
    const executable = String(title).replace(/\\/g, "/").split("/").pop().replace(/\.exe$/i, "");
    if (/^(powershell|pwsh|cmd)$/i.test(executable)) return fallback;
    return title;
  }

  function isLayoutActivelyResizing() {
    const cls = document.body?.classList;
    if (cls && INTERACTIVE_RESIZE_BODY_CLASSES.some((name) => cls.contains(name))) return true;
    return !!document.getElementById("sidebar")?.classList.contains("sidebar-transitioning");
  }

  function syncSessionPtyResize(session) {
    if (!session || session.exited) return;
    if (session.resizeTimer) {
      clearTimeout(session.resizeTimer);
      session.resizeTimer = 0;
    }
    const cols = session.terminal.cols;
    const rows = session.terminal.rows;
    if (cols === session.lastCols && rows === session.lastRows) return;
    session.lastCols = cols;
    session.lastRows = rows;
    if (session.windowsPty?.backend === "conpty" && session.hasFittedOnce && session.resizeHold) {
      session.resizeHold.begin();
    }
    ctx.api.terminalResize(session.id, cols, rows);
  }

  function runFitNow() {
    const shouldFocus = focusPending;
    focusPending = false;
    if (isLayoutActivelyResizing()) return;
    const session = sessions.get(activeId);
    if (!session || panel().classList.contains("hidden")) return;
    if (panel().classList.contains("minimized") || session.container.hidden) return;
    const proposed = typeof session.fitAddon.proposeDimensions === "function"
      ? session.fitAddon.proposeDimensions()
      : null;
    if (proposed && Number.isFinite(proposed.cols) && Number.isFinite(proposed.rows)) {
      const targetCols = Math.max(10, Math.min(500, Math.floor(proposed.cols)));
      const targetRows = Math.max(2, Math.min(200, Math.floor(proposed.rows)));
      if (targetCols !== session.terminal.cols || targetRows !== session.terminal.rows) {
        session.terminal.resize(targetCols, targetRows);
      }
      syncSessionPtyResize(session);
      session.hasFittedOnce = true;
    } else if (typeof session.fitAddon.proposeDimensions !== "function") {
      session.fitAddon.fit();
      syncSessionPtyResize(session);
      session.hasFittedOnce = true;
    }
    if (shouldFocus) session.terminal.focus();
  }

  function scheduleFit(focus, { immediate = false } = {}) {
    focusPending ||= focus === true;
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
        runFitNow();
      });
      return;
    }
    if (resizeImmediatePending) return;
    if (resizeSettleTimer) clearTimeout(resizeSettleTimer);
    resizeSettleTimer = setTimeout(() => {
      resizeSettleTimer = 0;
      scheduleFit(false, { immediate: true });
    }, RESIZE_SETTLE_MS);
  }

  function terminalTheme() {
    return {
      background: cssVar("--bg", "#111113"),
      foreground: cssVar("--text", "#e7e7ea"),
      cursor: cssVar("--text", "#e7e7ea"),
      cursorAccent: cssVar("--bg", "#111113"),
      selectionBackground: cssVar("--accent-soft", "rgba(110,168,254,.2)"),
      black: "#161619",
      red: cssVar("--red", "#ff5f57"),
      green: cssVar("--green", "#32d74b"),
      yellow: cssVar("--yellow", "#ffd60a"),
      blue: "#5e9cff",
      magenta: "#c586c0",
      cyan: "#4ec9b0",
      white: "#d7d7da",
      brightBlack: "#74747c",
      brightRed: "#ff817a",
      brightGreen: "#69e17d",
      brightYellow: "#ffe36e",
      brightBlue: "#8bb8ff",
      brightMagenta: "#d9a0d4",
      brightCyan: "#7de1cb",
      brightWhite: "#ffffff",
    };
  }

  function cssVar(name, fallback) {
    return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback;
  }

  function updateThemes(theme = terminalTheme(), fontFamily = cssVar("--mono", "Consolas, monospace")) {
    for (const session of sessions.values()) {
      session.terminal.options.theme = theme;
      session.terminal.options.fontFamily = fontFamily;
    }
  }

  function bindResizer() {
    const handle = $("terminal-resizer");
    let startY = 0;
    let startHeight = 0;
    const onMove = (event) => {
      const max = Math.max(180, $("main").clientHeight - 160);
      const height = Math.max(150, Math.min(max, startHeight + startY - event.clientY));
      setHeight(height, false);
    };
    const onUp = () => {
      handle.removeEventListener("pointermove", onMove);
      handle.removeEventListener("pointerup", onUp);
      handle.removeEventListener("pointercancel", onUp);
      handle.classList.remove("dragging");
      document.body.classList.remove("terminal-row-resizing");
      persistHeight();
      scheduleFit(true, { immediate: true });
    };
    handle.addEventListener("pointerdown", (event) => {
      if (event.button !== 0) return;
      event.preventDefault();
      if (handle.setPointerCapture) handle.setPointerCapture(event.pointerId);
      panel().classList.remove("maximized");
      updateMaximizeButton();
      startY = event.clientY;
      startHeight = panel().getBoundingClientRect().height;
      handle.classList.add("dragging");
      document.body.classList.add("terminal-row-resizing");
      handle.addEventListener("pointermove", onMove);
      handle.addEventListener("pointerup", onUp);
      handle.addEventListener("pointercancel", onUp);
    });
    handle.addEventListener("dblclick", () => {
      panel().classList.remove("maximized");
      setHeight(DEFAULT_HEIGHT);
      updateMaximizeButton();
      scheduleFit(true, { immediate: true });
    });
    PiResizer.bind(handle, {
      axis: "y",
      label: "调整终端面板高度",
      value: () => panel().getBoundingClientRect().height,
      onStep: (delta) => {
        const max = Math.max(180, $("main").clientHeight - 160);
        panel().classList.remove("maximized");
        updateMaximizeButton();
        setHeight(Math.max(150, Math.min(max, panel().getBoundingClientRect().height + delta)));
        scheduleFit(true, { immediate: true });
      },
      onReset: () => {
        panel().classList.remove("maximized");
        setHeight(DEFAULT_HEIGHT);
        updateMaximizeButton();
        scheduleFit(true, { immediate: true });
      },
    });
  }

  function toggleMaximize() {
    const root = panel();
    if (root.classList.contains("minimized")) {
      root.classList.remove("minimized");
      root.classList.add("maximized");
      root.style.removeProperty("--terminal-panel-height");
      syncPanelButtons();
      scheduleFit(true, { immediate: true });
      return;
    }
    if (!root.classList.contains("maximized")) previousHeight = expandedPanelHeight();
    const maximized = root.classList.toggle("maximized");
    if (maximized) root.style.removeProperty("--terminal-panel-height");
    else setHeight(previousHeight, false);
    syncPanelButtons();
    scheduleFit(true, { immediate: true });
  }

  function toggleMinimize() {
    if (panel().classList.contains("minimized")) restorePanel();
    else minimizePanel();
  }

  // 最小化只保留标题栏，终端进程与会话在折叠状态下继续运行。
  function minimizePanel() {
    const root = panel();
    if (root.classList.contains("minimized")) return;
    minimizedRestoreHeight = expandedPanelHeight();
    minimizedRestoreMaximized = root.classList.contains("maximized");
    root.classList.remove("maximized");
    root.classList.add("minimized");
    setHeight(panel().querySelector(".terminal-panel-head").getBoundingClientRect().height, false);
    syncPanelButtons();
    scheduleFit(false, { immediate: true });
  }

  function restorePanel() {
    const root = panel();
    if (!root.classList.contains("minimized")) return;
    root.classList.remove("minimized");
    if (minimizedRestoreMaximized) root.classList.add("maximized");
    if (root.classList.contains("maximized")) root.style.removeProperty("--terminal-panel-height");
    else setHeight(minimizedRestoreHeight, false);
    syncPanelButtons();
    scheduleFit(true, { immediate: true });
  }

  function expandedPanelHeight() {
    return Math.round(panel().querySelector(".terminal-panel-head").getBoundingClientRect().height +
      $("terminal-stage").getBoundingClientRect().height);
  }

  function syncPanelButtons() {
    const stage = $("terminal-stage");
    stage.inert = panel().classList.contains("minimized");
    if (stage.inert && stage.contains(document.activeElement)) $("terminal-minimize").focus({ preventScroll: true });
    updateMaximizeButton();
    updateMinimizeButton();
  }

  function updateMaximizeButton() {
    const maximized = panel().classList.contains("maximized");
    const button = $("terminal-maximize");
    button.setAttribute("aria-pressed", String(maximized));
    PiTooltip.setText(button, maximized ? "还原终端面板" : "最大化终端面板");
    button.setAttribute("aria-label", maximized ? "还原终端面板" : "最大化终端面板");
  }

  function updateMinimizeButton() {
    const minimized = panel().classList.contains("minimized");
    const button = $("terminal-minimize");
    if (!button) return;
    button.setAttribute("aria-pressed", String(minimized));
    PiTooltip.setText(button, minimized ? "展开终端面板" : "最小化终端面板");
    button.setAttribute("aria-label", minimized ? "展开终端面板" : "最小化终端面板");
  }

  function setHeight(height, persist = true) {
    const rounded = Math.round(Number(height) || DEFAULT_HEIGHT);
    panel().style.setProperty("--terminal-panel-height", `${rounded}px`);
    if (persist) persistHeight();
  }

  function persistHeight() {
    try {
      if (panel().classList.contains("minimized")) return;
      const height = expandedPanelHeight();
      if (height >= 150) localStorage.setItem(STORAGE_KEY, String(height));
    } catch {
      // localStorage can be unavailable in restricted profiles.
    }
  }

  function restoreHeight() {
    try {
      const height = Number(localStorage.getItem(STORAGE_KEY));
      if (height >= 150 && height <= 900) setHeight(height, false);
    } catch {
      // Keep the CSS default.
    }
  }

  return { init, show, hide, toggle, createTerminal, runCommand, prefillCommand };
})();
