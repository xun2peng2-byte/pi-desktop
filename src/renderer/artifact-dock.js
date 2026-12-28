// Artifact 侧栏：会话视图里贴在聊天右侧的面板（Claude 式的并排查看）。
// 模型一开始写 Artifact（流式工具参数）就自动打开，边写边显示；用户关掉后本轮不再自动弹出。
// 每个会话记住自己打开的是哪个 Artifact，切回会话时恢复。
"use strict";

/* global ArtifactViewer, ArtifactDoc, WorkspaceTabs, sendTextPrompt */

window.ArtifactDock = (() => {
  const ID_RE = /^[a-f0-9]{12}$/;
  const WIDTH_KEY = "piDesktop.artifactDockWidth";
  const MIN_WIDTH = 340;
  const MIN_CHAT_WIDTH = 360;
  let ctx = null;
  let dock = null;
  let viewer = null;
  let isOpen = false;
  let sessionFile = null;
  let suppressAutoOpen = false;
  let width = 0;
  const sessions = new Map(); // 会话文件 → { id, open }
  const pendingParts = new Map(); // toolCallId → 流式中的工具调用（每帧解析一次）
  let frameQueued = false;

  const workspace = () => document.getElementById("session-workspace");

  let viewerPromise = null;

  function ensureViewer() {
    if (viewer) return Promise.resolve(viewer);
    if (!dock) return Promise.resolve(null);
    if (!viewerPromise) {
      const loader = window.ensureArtifactViewer
        ? window.ensureArtifactViewer()
        : Promise.resolve(window.ArtifactViewer);
      viewerPromise = loader
        .then((mod) => {
          if (!viewer && dock && mod) {
            viewer = new mod.Viewer(dock.querySelector(".artifact-dock-body"), {
              mode: "dock",
              ctx,
              onClose: () => close({ byUser: true }),
              onExpand: (id, version) => WorkspaceTabs.openArtifactTab(id, { title: viewer.artifact && viewer.artifact.title, version }),
            });
          }
          return viewer;
        })
        .catch((error) => {
          viewerPromise = null;
          if (ctx && ctx.showErrorToast) ctx.showErrorToast("Artifact 预览加载失败", (error && error.message) || String(error));
          return null;
        });
    }
    return viewerPromise;
  }

  function init(context) {
    ctx = context;
    dock = document.getElementById("artifact-dock");
    if (!dock) return;
    try {
      width = Number(localStorage.getItem(WIDTH_KEY)) || 0;
    } catch {
      width = 0;
    }
    bindResizer();
    if (ctx.api.onArtifactsChanged) ctx.api.onArtifactsChanged(onArtifactsChanged);
    window.addEventListener("resize", () => {
      if (isOpen) applyWidth(width);
    });
  }

  // -------------------------------------------------------------------------
  // 打开 / 关闭 / 宽度
  // -------------------------------------------------------------------------

  function maxWidth() {
    const host = workspace();
    const inspector = document.getElementById("session-inspector");
    const inspectorWidth = inspector && !inspector.hidden ? inspector.getBoundingClientRect().width : 0;
    return Math.max(MIN_WIDTH, (host ? host.getBoundingClientRect().width : window.innerWidth) - inspectorWidth - MIN_CHAT_WIDTH);
  }

  function applyWidth(value) {
    const host = workspace();
    const fallback = Math.round((host ? host.getBoundingClientRect().width : window.innerWidth) * 0.48);
    const next = Math.round(Math.min(maxWidth(), Math.max(MIN_WIDTH, value || fallback)));
    dock.style.setProperty("--artifact-dock-width", `${next}px`);
    return next;
  }

  function show({ restore = false } = {}) {
    if (!dock) return;
    window.SideChat?.collapse();
    if (!restore && window.FilePreviewDock && FilePreviewDock.isOpen()) FilePreviewDock.close();
    if (!isOpen) {
      dock.hidden = false;
      isOpen = true;
      applyWidth(width);
      document.getElementById("session-workspace")?.classList.add("has-artifact-dock");
    }
  }

  function syncLayout() {
    if (isOpen) applyWidth(width);
  }

  function remember() {
    if (sessionFile && viewer) sessions.set(sessionFile, { id: viewer.id, open: isOpen });
  }

  function open(id, options = {}) {
    if (!dock || !ID_RE.test(id || "")) return;
    // 与文件预览侧栏互斥；切回会话恢复时若文件预览已打开则优先保留文件预览，避免双侧栏并排
    if (options.restore && window.FilePreviewDock && FilePreviewDock.isOpen()) return;
    if (!viewer) {
      const targetSession = sessionFile;
      ensureViewer().then((ready) => {
        if (ready && targetSession === sessionFile) open(id, options);
      });
      return;
    }
    show({ restore: !!options.restore });
    if (viewer.id !== id || options.version || viewer.draft) viewer.open(id, { version: options.version || null });
    remember();
  }

  function close({ byUser = false } = {}) {
    if (!dock || !isOpen) return;
    dock.hidden = true;
    isOpen = false;
    document.getElementById("session-workspace")?.classList.remove("has-artifact-dock");
    if (byUser) suppressAutoOpen = true;
    remember();
  }

  function bindResizer() {
    const handle = dock.querySelector(".artifact-dock-resizer");
    if (!handle) return;
    handle.addEventListener("pointerdown", (event) => {
      event.preventDefault();
      handle.setPointerCapture(event.pointerId);
      const right = dock.getBoundingClientRect().right;
      document.body.classList.add("col-resizing-dock");
      handle.classList.add("dragging");
      const move = frameResizeHandler((moveEvent) => {
        width = applyWidth(right - moveEvent.clientX);
      });
      const up = () => {
        move.flush();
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
      label: "调整 Artifact 栏宽度",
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
  // 会话切换 / 运行状态
  // -------------------------------------------------------------------------

  /** 切到另一个会话：收起当前面板，恢复那个会话上次打开的 Artifact。 */
  function syncSession(file) {
    if (!dock || file === sessionFile) return;
    remember();
    sessionFile = file || null;
    pendingParts.clear();
    suppressAutoOpen = false;
    const saved = sessionFile ? sessions.get(sessionFile) : null;
    if (saved && saved.open && saved.id) open(saved.id, { restore: true });
    else close();
  }

  function onRunStart() {
    pendingParts.clear();
    if (window.IntelligentUI) IntelligentUI.finishPending();
    suppressAutoOpen = false;
  }

  function onRunEnd() {
    pendingParts.clear();
    if (window.IntelligentUI) IntelligentUI.finishPending();
  }

  // -------------------------------------------------------------------------
  // 流式工具调用
  // -------------------------------------------------------------------------

  /** chat-events 每收到 artifact 工具调用的参数片段就交过来；每帧只解析一次。 */
  function onToolCallPart(part, ended) {
    if (!dock || !part || !part.id) return;
    if (ended) {
      pendingParts.delete(part.id);
      route(part.id, toolArgs(part.name, part.arguments), true);
      return;
    }
    pendingParts.set(part.id, part);
    if (frameQueued) return;
    frameQueued = true;
    requestAnimationFrame(() => {
      frameQueued = false;
      for (const [toolCallId, pending] of pendingParts) {
        const args = pending.partialJson ? ArtifactDoc.parsePartialJson(pending.partialJson) : pending.arguments;
        route(toolCallId, toolArgs(pending.name, args), false);
      }
    });
  }

  function toolArgs(name, args) {
    return name === "draw_diagram" ? { ...args, type: "diagram" } : args || {};
  }

  function route(toolCallId, args, ended) {
    const action = args && args.action;
    if (!action || action === "read") return;
    if (window.IntelligentUI && IntelligentUI.route(toolCallId, args)) return;
    if (!viewer) {
      const targetSession = sessionFile;
      ensureViewer().then((ready) => {
        if (ready && targetSession === sessionFile) route(toolCallId, args, ended);
      });
      return;
    }
    if (action === "create") {
      if (!args.type) return;
      if (!isOpen && suppressAutoOpen) return;
      if (viewer.id && !viewer.draft && !ended && viewer.stream) return; // 正在显示别的修改，等它写完
      show();
      viewer.showDraft(toolCallId, args, ended);
      return;
    }
    if (!ID_RE.test(args.id || "")) return;
    // 未知类型等工具结果确认后再展示，避免跨会话修改 HTML 时误弹出文档侧栏。
    if (window.IntelligentUI && viewer.id !== args.id && !IntelligentUI.typeOf(args.id)) return;
    if (!isOpen && suppressAutoOpen) return;
    if (!isOpen || viewer.id !== args.id) open(args.id);
    viewer.applyStream(toolCallId, args, ended);
  }

  /** 工具开始执行时参数已完整（不支持流式参数的模型也会走到这里）。 */
  function onToolStart(block) {
    if (!block || !isArtifactTool(block.name)) return;
    route(block.toolCallId, toolArgs(block.name, block.args), true);
  }

  function onToolEnd(block) {
    if (!dock || !block || !isArtifactTool(block.name)) return;
    const details = block.details && typeof block.details === "object" ? block.details : {};
    if (window.IntelligentUI && IntelligentUI.complete(block)) return;
    const failed = block.status === "error" || !ID_RE.test(details.id || "");
    if (!viewer) {
      if (failed || details.action === "read" || suppressAutoOpen) return;
      open(details.id);
      return;
    }
    viewer.endStream(block.toolCallId, failed);
    if (failed || details.action === "read") return;
    const showingDraft = viewer.draft && viewer.draft.toolCallId === block.toolCallId;
    if (showingDraft || (!isOpen && !suppressAutoOpen)) open(details.id);
    else if (viewer.id === details.id) viewer.refresh();
  }

  function onArtifactsChanged(payload) {
    if (!viewer || !payload || !payload.id) return;
    if (payload.deleted) {
      for (const [file, saved] of sessions) if (saved.id === payload.id) sessions.delete(file);
      if (viewer.id === payload.id) {
        viewer.markDeleted(payload.id);
        close();
      }
      return;
    }
    if (viewer.id === payload.id) viewer.refresh();
  }

  // -------------------------------------------------------------------------
  // 代用户发请求（选区修改等）
  // -------------------------------------------------------------------------

  /** 让当前会话的模型处理一条关于 Artifact 的请求：回到会话视图、在侧栏打开它（看着它被改），再发送。 */
  async function askAgent(text, { artifactId = null } = {}) {
    if (window.WorkspaceTabs) WorkspaceTabs.activateCurrentSession();
    suppressAutoOpen = false;
    if (artifactId) open(artifactId);
    return sendTextPrompt(text);
  }

  return {
    init, open, close, syncSession, syncLayout, onRunStart, onRunEnd, onToolCallPart, onToolStart, onToolEnd, askAgent,
    isOpen: () => isOpen,
    currentId: () => (viewer ? viewer.id : null),
  };
})();
