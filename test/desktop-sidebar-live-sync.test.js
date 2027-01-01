"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const RENDERER_DIR = path.join(__dirname, "..", "src", "renderer");

function readRenderer(name) {
  return fs.readFileSync(path.join(RENDERER_DIR, name), "utf8");
}

function makeFakeElement(tag = "div", attrs = {}) {
  const listeners = new Map();
  const classSet = new Set();
  const el = {
    tagName: tag.toUpperCase(),
    id: attrs.id || "",
    className: "",
    dataset: { ...(attrs.dataset || {}) },
    attributes: new Map(),
    style: {},
    hidden: false,
    disabled: false,
    tabIndex: -1,
    value: "",
    placeholder: "",
    textContent: "",
    _innerHTML: "",
    children: [],
    parentNode: null,
    isConnected: true,
    scrollTop: 0,
    scrollHeight: 0,
    clientHeight: 100,
    classList: {
      add(...names) { names.forEach((n) => n && classSet.add(n)); el.className = [...classSet].join(" "); },
      remove(...names) { names.forEach((n) => classSet.delete(n)); el.className = [...classSet].join(" "); },
      contains(name) { return classSet.has(name); },
      toggle(name, force) {
        const next = force === undefined ? !classSet.has(name) : !!force;
        if (next) classSet.add(name);
        else classSet.delete(name);
        el.className = [...classSet].join(" ");
        return next;
      },
    },
    get childNodes() { return this.children; },
    get firstChild() { return this.children[0] || null; },
    get firstElementChild() { return this.children[0] || null; },
    get nextSibling() {
      if (!this.parentNode) return null;
      const idx = this.parentNode.children.indexOf(this);
      return idx >= 0 ? this.parentNode.children[idx + 1] || null : null;
    },
    get innerHTML() { return this._innerHTML; },
    set innerHTML(val) {
      this._innerHTML = String(val || "");
      this.children = [];
      if (this._innerHTML.includes("<span></span>")) {
        const span = makeFakeElement("span");
        this.appendChild(span);
      }
      if (this._innerHTML.includes('class="pill"')) {
        const pill = makeFakeElement("span");
        pill.classList.add("pill");
        this.appendChild(pill);
      }
    },
    setAttribute(k, v) { this.attributes.set(k, String(v)); },
    getAttribute(k) { return this.attributes.has(k) ? this.attributes.get(k) : null; },
    hasAttribute(k) { return this.attributes.has(k); },
    appendChild(child) {
      if (!child) return child;
      if (child.tagName === "FRAGMENT") {
        for (const item of [...child.children]) this.appendChild(item);
        child.children = [];
        return child;
      }
      if (child.parentNode) child.remove();
      child.parentNode = this;
      this.children.push(child);
      return child;
    },
    insertBefore(node, ref) {
      if (!node) return node;
      if (node.tagName === "FRAGMENT") {
        for (const item of [...node.children]) this.insertBefore(item, ref);
        node.children = [];
        return node;
      }
      if (node.parentNode) node.remove();
      node.parentNode = this;
      const idx = ref ? this.children.indexOf(ref) : -1;
      if (idx >= 0) this.children.splice(idx, 0, node);
      else this.children.push(node);
      return node;
    },
    replaceWith(next) {
      if (!this.parentNode) return;
      const idx = this.parentNode.children.indexOf(this);
      if (idx >= 0) {
        next.parentNode = this.parentNode;
        this.parentNode.children[idx] = next;
        this.parentNode = null;
      }
    },
    replaceChildren(...nodes) {
      for (const child of this.children) child.parentNode = null;
      this.children = [];
      for (const node of nodes) this.appendChild(node);
    },
    remove() {
      if (!this.parentNode) return;
      const idx = this.parentNode.children.indexOf(this);
      if (idx >= 0) this.parentNode.children.splice(idx, 1);
      this.parentNode = null;
    },
    contains(target) {
      if (!target) return false;
      if (target === this) return true;
      return this.children.some((c) => c.contains(target));
    },
    closest() { return null; },
    matches() { return false; },
    focus() {},
    select() {},
    getBoundingClientRect() { return { top: 0, left: 0, bottom: 20, right: 100, width: 100, height: 20 }; },
    addEventListener(type, fn) { listeners.set(type, fn); },
    querySelector(sel) {
      if (sel === ".pill") return this.children.find((c) => c.classList.contains("pill")) || null;
      if (sel === "b") return this.children.find((c) => c.tagName === "B") || null;
      if (sel === "small") return this.children.find((c) => c.tagName === "SMALL") || null;
      if (sel === ".project-run" || sel === ".session-run, .session-attention.waiting") {
        return makeFakeElement("span", { dataset: { tip: "" } });
      }
      if (sel === ".session-search-help") {
        if (!this._help) {
          this._help = makeFakeElement("div");
          this._help.appendChild(makeFakeElement("span"));
        }
        return this._help;
      }
      return this.children[0] || null;
    },
    querySelectorAll(sel) {
      const out = [];
      const walk = (node) => {
        for (const child of node.children) {
          if (sel === ".session-update" && child.classList.contains("session-update")) out.push(child);
          else if (sel.includes(".session-item") && child.classList.contains("session-item")) out.push(child);
          else if (sel.includes(".project-item.running") && child.classList.contains("project-item") && child.classList.contains("running")) out.push(child);
          walk(child);
        }
      };
      walk(this);
      return out;
    },
  };
  const classSetter = Object.getOwnPropertyDescriptor(el, "className");
  void classSetter;
  Object.defineProperty(el, "className", {
    get() { return [...classSet].join(" "); },
    set(val) {
      classSet.clear();
      String(val || "").split(/\s+/).filter(Boolean).forEach((n) => classSet.add(n));
    },
    enumerable: true,
  });
  return el;
}

function makeUpdateRow(group, label) {
  const row = makeFakeElement("button", { dataset: { group } });
  row.classList.add("session-update");
  const head = makeFakeElement("span");
  head.textContent = label;
  const title = makeFakeElement("b");
  const small = makeFakeElement("small");
  row.appendChild(head);
  row.appendChild(title);
  row.appendChild(small);
  return row;
}

function createSidebarAndEventsHarness({ projects = [], sessions = [], activeFile = null, listSessionsResult = null } = {}) {
  const timers = [];
  let nextTimerId = 1;
  const sessionUpdatesEl = makeFakeElement("div", { id: "session-updates" });
  const waitingRow = makeUpdateRow("waiting", "待确认");
  const runningRow = makeUpdateRow("running", "运行中");
  const attentionRow = makeUpdateRow("attention", "已完成");
  sessionUpdatesEl.appendChild(waitingRow);
  sessionUpdatesEl.appendChild(runningRow);
  sessionUpdatesEl.appendChild(attentionRow);

  const sidebarScrollEl = makeFakeElement("div", { id: "sidebar-scroll" });
  const els = {
    sidebar: makeFakeElement("aside", { id: "sidebar" }),
    projectList: makeFakeElement("div", { id: "project-list" }),
    btnToggleProjects: makeFakeElement("button", { id: "btn-toggle-projects" }),
    btnAddProject: makeFakeElement("button", { id: "btn-add-project" }),
    btnNewSession: makeFakeElement("button", { id: "btn-new-session" }),
    btnNewChat: makeFakeElement("button", { id: "btn-new-chat" }),
    btnSidebarSearch: makeFakeElement("button", { id: "btn-sidebar-search" }),
    sidebarSearch: makeFakeElement("div", { id: "sidebar-search" }),
    sessionFilter: makeFakeElement("input", { id: "session-filter" }),
    pinnedSection: makeFakeElement("div", { id: "pinned-section" }),
    pinnedSectionCount: makeFakeElement("span"),
    btnUnpinAll: makeFakeElement("button"),
    pinnedList: makeFakeElement("div", { id: "pinned-list" }),
    sessionList: makeFakeElement("div", { id: "session-list" }),
    unscopedGroup: makeFakeElement("div"),
    unscopedHead: makeFakeElement("div"),
    sessionName: makeFakeElement("input", { id: "session-name" }),
    projectsSectionTitle: makeFakeElement("span"),
    btnActiveSessions: makeFakeElement("button"),
    sidebarOptionsMenu: null,
    btnAutoPin: makeFakeElement("button"),
    archivedSessionBar: makeFakeElement("div"),
    btnUnarchiveActive: makeFakeElement("button"),
    btnUnarchiveActiveKbd: makeFakeElement("kbd"),
    btnArchivedSessions: makeFakeElement("button"),
    archivedSessionsBadge: makeFakeElement("span"),
    sidebarFilterBanner: makeFakeElement("div"),
    sidebarFilterBannerIcon: makeFakeElement("span"),
    sidebarFilterBannerLabel: makeFakeElement("span"),
    btnClearSidebarFilter: makeFakeElement("button"),
    chat: makeFakeElement("div", { id: "chat" }),
    chatLoading: makeFakeElement("div"),
    input: makeFakeElement("textarea"),
    sessionInspectorBody: makeFakeElement("div"),
  };
  sidebarScrollEl.appendChild(els.pinnedList);
  sidebarScrollEl.appendChild(els.projectList);
  sidebarScrollEl.appendChild(els.sessionList);

  const state = {
    cwd: projects[0] || "",
    emptyProjectCwd: "__empty__",
    projects: [...projects],
    pinnedProjects: new Set(),
    connected: true,
    projectConnecting: false,
    sessionPreparing: false,
    session: activeFile ? { sessionFile: activeFile, sessionName: "" } : null,
    activeFile,
    activeMsgCount: 0,
    sessions: sessions.map((s) => ({ ...s })),
    pinned: new Set(),
    archived: new Set(),
    autoPin: false,
    runningSessions: new Map(),
    runDetails: new Map(),
    runStarts: new Map(),
    runPhase: null,
    sessionFilter: "",
    sessionActiveOnly: false,
    sessionArchivedOnly: false,
    sidebarGroupByProject: true,
    projectsCollapsed: false,
    blocks: [],
    toolBlocks: new Map(),
    pendingUserBlocks: [],
    pendingVisionBlocks: [],
    sendQueues: new Map(),
    lastEventSeqByFile: new Map(),
    suppressedRunIds: new Set(),
    request: { status: "idle", runId: null },
    isStreaming: false,
    history: { cursor: 0, hasMore: false, total: 0, remaining: 0, loading: false },
  };

  let listCalls = 0;
  let identityUpdates = 0;
  let tabRenders = 0;
  const runPhases = [];
  const doc = {
    activeElement: null,
    body: { hidden: false },
    hidden: false,
    createElement: (tag) => makeFakeElement(tag),
    createDocumentFragment: () => makeFakeElement("fragment"),
    getElementById: (id) => {
      if (id === "sidebar-scroll") return sidebarScrollEl;
      if (id === "session-updates") return sessionUpdatesEl;
      return null;
    },
    addEventListener: () => {},
    querySelector: () => null,
    querySelectorAll: (sel) => sidebarScrollEl.querySelectorAll(sel),
  };

  const api = {
    listSessions: async () => {
      listCalls += 1;
      const next = typeof listSessionsResult === "function" ? listSessionsResult(listCalls) : listSessionsResult;
      return next || { ok: true, sessions: state.sessions.map((s) => ({ ...s })), pinned: [...state.pinned], archived: [...state.archived], autoPin: state.autoPin };
    },
    poolStatus: async () => [],
  };

  const ctx = vm.createContext({
    console,
    Date,
    Math,
    Map,
    Set,
    WeakMap,
    WeakRef,
    Array,
    Object,
    Number,
    String,
    Boolean,
    RegExp,
    JSON,
    Promise,
    Intl,
    localStorage: { getItem: () => null, setItem: () => {} },
    document: doc,
    addEventListener: () => {},
    dispatchEvent: () => {},
    WorkspaceTabs: { render: () => { tabRenders += 1; }, isDone: () => false, markDone: () => {}, openSession: () => true },
    els,
    state,
    api,
    SMOKE: false,
    PiTooltip: { setText: (el, text) => { el.dataset.tip = text; } },
    PiPlatform: { shortcut: (s) => s, isMac: false, isImeKey: () => false },
    NotificationCenter: { showApproval: () => {}, showTaskDone: () => {}, markSessionSeen: () => {} },
    escapeHtml: (s) => String(s == null ? "" : s),
    projectName: (cwd) => String(cwd || "").split(/[\\/]/).filter(Boolean).pop() || String(cwd || ""),
    isEmptyProjectCwd: (cwd) => !cwd || cwd === "__empty__",
    fmtTime: () => "刚刚",
    runPhaseLabel: (p) => p || "运行中",
    setRunPhase: (phase, opts) => { state.runPhase = phase; runPhases.push({ phase, opts }); },
    refreshContextReferencePopup: () => {},
    updateSessionIdentity: () => { identityUpdates += 1; },
    updateSendButtonTip: () => {},
    noteSteerEvent: () => {},
    handleQueueOnSettle: () => {},
    notifyDone: () => {},
    toast: () => {},
    errorText: (e) => (e && e.message) || String(e),
    messageText: (msg) => {
      if (!msg) return "";
      if (typeof msg.content === "string") return msg.content;
      if (Array.isArray(msg.content)) return msg.content.filter((p) => p?.type === "text").map((p) => p.text || "").join("\n");
      return "";
    },
    messageImages: () => [],
    parseUserMessage: (raw) => ({ text: raw, databaseReferences: [], contextReferences: [] }),
    isAutoContinueMessage: (raw) => String(raw || "").includes("[[pi-desktop:auto-retry]]"),
    setTimeout: (fn, delay) => {
      const entry = { id: nextTimerId++, fn, delay, cleared: false };
      timers.push(entry);
      return entry.id;
    },
    clearTimeout: (id) => {
      const entry = timers.find((t) => t.id === id);
      if (entry) entry.cleared = true;
    },
    setInterval: () => 0,
    clearInterval: () => {},
  });
  ctx.window = ctx;

  vm.runInContext(readRenderer("workspace-sidebar.js"), ctx, { filename: "workspace-sidebar.js" });
  vm.runInContext(readRenderer("chat-events.js"), ctx, { filename: "chat-events.js" });

  async function flushDebounceTimers() {
    const runnable = timers.filter((t) => !t.cleared && t.delay === 1200);
    for (const t of runnable) {
      t.cleared = true;
      await t.fn();
    }
  }

  return {
    ctx,
    state,
    els,
    doc,
    sessionUpdatesEl,
    runningRow,
    timers,
    flushDebounceTimers,
    getListCalls: () => listCalls,
    getIdentityUpdates: () => identityUpdates,
    getTabRenders: () => tabRenders,
    runPhases,
  };
}

function createMidTurnHydrationHarness() {
  const inner = makeFakeElement("div");
  inner.classList.add("chat-inner");
  const chatEl = makeFakeElement("div", { id: "chat" });
  chatEl.appendChild(inner);
  const els = {
    chat: chatEl,
    sessionName: makeFakeElement("input"),
    btnGit: makeFakeElement("button"),
    sessionInspectorBody: makeFakeElement("div"),
  };

  const state = {
    cwd: "D:\\PycharmProjects\\pi-desktop",
    connected: false,
    projectConnecting: false,
    sessionPreparing: false,
    sendPreparing: false,
    session: null,
    activeFile: null,
    activeMsgCount: 0,
    renderStart: 0,
    history: { cursor: 0, hasMore: false, total: 0, remaining: 0, loading: false },
    models: [],
    providerNames: {},
    providerMeta: {},
    thinkingLevels: ["off"],
    commands: [],
    sessions: [],
    pinned: new Set(),
    archived: new Set(),
    runningSessions: new Map(),
    runDetails: new Map(),
    runStarts: new Map(),
    runPhase: null,
    blocks: [],
    toolBlocks: new Map(),
    currentActivityGroup: null,
    currentAssistant: null,
    retryArtifact: null,
    turnSources: [],
    pendingUserBlocks: [],
    pendingVisionBlocks: [],
    queue: { steering: [], followUp: [] },
    sendQueues: new Map(),
    lastEventSeqByFile: new Map(),
    suppressedRunIds: new Set(),
    request: { status: "idle", runId: null },
    isStreaming: false,
    backgroundTasks: [],
  };

  let blockSeq = 0;
  const runPhases = [];
  let runIndicatorUpdates = 0;
  let rerenderedBlocks = [];
  const doc = {
    activeElement: null,
    createElement: (tag) => makeFakeElement(tag),
    createDocumentFragment: () => makeFakeElement("fragment"),
    getElementById: () => null,
  };

  const ctx = vm.createContext({
    console,
    Date,
    Math,
    Map,
    Set,
    Array,
    Object,
    Number,
    String,
    Boolean,
    JSON,
    Promise,
    performance: { now: () => Date.now() },
    requestAnimationFrame: (fn) => { fn(); return 1; },
    cancelAnimationFrame: () => {},
    IntersectionObserver: class { observe() {} disconnect() {} },
    document: doc,
    els,
    state,
    api: { gitProjStatus: async () => ({ ok: false }) },
    SMOKE: false,
    PiThinkingFilter: {
      visibleMessageText: (message) => {
        if (!message || !Array.isArray(message.content)) return "";
        return message.content.filter((p) => p?.type === "text").map((p) => p.text || "").join("");
      },
      stripDcpTags: (text) => String(text || ""),
    },
    GenuiSegments: { plainText: (s) => String(s || "") },
    NotificationCenter: { markSessionSeen: () => {}, showApproval: () => {}, showTaskDone: () => {} },
    nextBlockId: () => `b${++blockSeq}`,
    chatInner: () => inner,
    buildBlockEl: (block) => {
      const el = makeFakeElement("div");
      el.dataset.blockKind = block.kind;
      el._block = block;
      return el;
    },
    renderAssistantBody: () => {},
    renderToolCard: () => {},
    refreshActivityGroup: () => {},
    createActivityGroup: (startedAt) => ({ id: `ag_${++blockSeq}`, kind: "activity", items: [], startedAt, endedAt: null, closed: false, expanded: true }),
    attachToolToActivityGroup: (group, toolBlock, timing = {}) => {
      toolBlock.group = group;
      if (!group.items.includes(toolBlock)) group.items.push(toolBlock);
      if (timing.startedAt && !group.startedAt) group.startedAt = timing.startedAt;
    },
    closeCurrentActivityGroup: () => {
      if (state.currentActivityGroup) state.currentActivityGroup.closed = true;
      state.currentActivityGroup = null;
    },
    appendToolBlock: (toolBlock, timing) => {
      if (!state.currentActivityGroup) {
        const group = ctx.createActivityGroup(timing?.startedAt);
        state.currentActivityGroup = group;
        ctx.appendBlock(group);
      }
      ctx.attachToolToActivityGroup(state.currentActivityGroup, toolBlock, timing);
    },
    newAssistantBlock: (message, streaming) => ({ kind: "assistant", message, streaming }),
    isPlanCardBlock: () => false,
    resultText: (result) => {
      if (!result) return "";
      if (typeof result === "string") return result;
      if (typeof result.output === "string") return result.output;
      if (Array.isArray(result.content)) return result.content.filter((p) => p?.type === "text").map((p) => p.text || "").join("\n");
      return "";
    },
    resultImages: () => [],
    messageText: (msg) => {
      if (!msg) return "";
      if (typeof msg.content === "string") return msg.content;
      if (Array.isArray(msg.content)) return msg.content.filter((p) => p?.type === "text").map((p) => p.text || "").join("\n");
      return "";
    },
    messageImages: () => [],
    parseUserMessage: (raw) => ({ text: raw, databaseReferences: [], contextReferences: [] }),
    isAutoContinueMessage: () => false,
    isArtifactTool: () => false,
    isTodoTool: () => false,
    restoreNestedCalls: () => {},
    replayTodoFromMessages: () => {},
    decorateCompletedTurnBlocks: () => {},
    timestampMs: (v) => (Number.isFinite(v) ? v : null),
    resetTurnNavigator: () => {},
    syncTurnNavigation: () => {},
    scheduleSessionInspectorRender: () => {},
    renderEmptyState: () => {},
    scrollToBottom: () => {},
    updateChatScrollButton: () => {},
    cancelBottomSettle: () => {},
    syncRunUiTimer: () => {},
    unresolvedFileRefs: new Set(),
    runSummary: null,
    stickToBottom: true,
    mountedTurns: [],
    lastChatScrollTop: 0,
    setRequestStatus: (status, patch = {}) => { state.request = { ...state.request, ...patch, status }; },
    setStreaming: (on) => { state.isStreaming = !!on; },
    queueState: () => {
      let qs = state.sendQueues.get(state.activeFile || "__pending__");
      if (!qs) { qs = { items: [], paused: false, steering: [] }; state.sendQueues.set(state.activeFile || "__pending__", qs); }
      return qs;
    },
    pruneEmptySendQueues: () => {},
    renderQueueChips: () => {},
    setRunPhase: (phase, opts) => { state.runPhase = phase; runPhases.push({ phase, opts }); },
    setStatusEntry: () => {},
    refreshContextReferencePopup: () => {},
    refreshRunMetrics: () => {},
    resetSessionFileChanges: () => {},
    restorePendingVisionBlocks: () => {},
    adoptLiveRunStats: () => {},
    applyBackgroundTasks: () => {},
    rebuildModelPicker: () => {},
    updatePickerLabels: () => {},
    setConnDot: () => {},
    restoreComposerDraft: () => {},
    maybeDrainQueue: () => {},
    resetExtensionUi: () => {},
    renderSessionList: () => {},
    noteSteerEvent: () => {},
    noteRunStepDelta: () => {},
    noteRunStepEnd: () => {},
    trackAssistantEnd: () => {},
    refreshStats: () => {},
    recheckUnresolvedFileChips: () => {},
    updateRunIndicator: () => { runIndicatorUpdates += 1; },
    toast: () => {},
  });

  ctx.window = ctx;
  vm.runInContext(readRenderer("assistant-stream.js"), ctx, { filename: "assistant-stream.js" });
  vm.runInContext(readRenderer("chat-history.js"), ctx, { filename: "chat-history.js" });
  vm.runInContext(readRenderer("chat-events.js"), ctx, { filename: "chat-events.js" });
  vm.runInContext(readRenderer("connection.js"), ctx, { filename: "connection.js" });

  const origRerender = ctx.rerenderBlock;
  ctx.rerenderBlock = (block, opts) => {
    rerenderedBlocks.push(block);
    return origRerender(block, opts);
  };

  return {
    ctx,
    state,
    els,
    runPhases,
    getRunIndicatorUpdates: () => runIndicatorUpdates,
    rerenderedBlocks,
  };
}

test("remote __pool_status__ for unknown Antigravity session immediately surfaces in sidebar & #session-updates and merges cleanly on refresh", async () => {
  const project = "D:\\PycharmProjects\\pi-desktop";
  const oldSessions = Array.from({ length: 6 }, (_, i) => ({
    file: `${project}\\old-${i}.jsonl`,
    cwd: project,
    title: `Old session ${i}`,
    mtime: 10000 - i * 1000,
    size: 100,
  }));
  const remoteFile = `${project}\\2027-01-01_acp-remote.jsonl`;
  const diskSnapshot = [
    { file: remoteFile, cwd: project, title: "Fix remote desktop timeout", backend: "antigravity-acp", mtime: 25000, size: 512 },
    ...oldSessions,
  ];
  const h = createSidebarAndEventsHarness({
    projects: [project],
    sessions: oldSessions,
    activeFile: oldSessions[0].file,
    listSessionsResult: { ok: true, sessions: diskSnapshot, pinned: [], archived: [], autoPin: false },
  });

  h.ctx.handleEvent({
    type: "__pool_status__",
    running: [{
      file: remoteFile,
      cwd: project,
      phase: "starting",
      startedAt: 20000,
      title: "Fix remote desktop timeout",
      backend: "antigravity-acp",
    }],
  });

  // Immediately visible at index 0 in state.sessions
  assert.equal(h.state.sessions[0].file, remoteFile);
  assert.equal(h.state.sessions[0].title, "Fix remote desktop timeout");
  assert.equal(h.state.sessions[0].backend, "antigravity-acp");

  // Project group shows spinning project indicator AND remote session as first visible row (within top 5)
  const projectGroup = h.els.projectList.children[0];
  assert.equal(projectGroup.dataset.cwd, project);
  const projectRow = projectGroup.children[0];
  assert.equal(projectRow.classList.contains("running"), true);
  const sessionContainer = projectGroup.children[1];
  const visibleSessionFiles = sessionContainer.children
    .filter((node) => node.classList.contains("session-item"))
    .map((node) => node.dataset.file);
  assert.equal(visibleSessionFiles.length, 5);
  assert.equal(visibleSessionFiles[0], remoteFile);
  assert.equal(sessionContainer.children[0].classList.contains("running"), true);

  // #session-updates banner is visible and points to remoteFile
  assert.equal(h.sessionUpdatesEl.hidden, false);
  assert.equal(h.runningRow.hidden, false);
  assert.equal(h.runningRow.dataset.file, remoteFile);

  // Debounced refresh was scheduled and merges with ZERO duplicates
  assert.ok(h.timers.some((t) => !t.cleared && t.delay === 1200));
  await h.flushDebounceTimers();
  assert.equal(h.getListCalls(), 1);
  assert.equal(h.state.sessions.filter((s) => s.file === remoteFile).length, 1);
  assert.equal(h.state.sessions[0].size, 512);
});

test("remote __pool_status__ for an older session buried beyond top 5 surfaces it to top and preserves recency across disk refresh", async () => {
  const project = "D:\\PycharmProjects\\pi-desktop";
  const sessions = Array.from({ length: 8 }, (_, i) => ({
    file: `${project}\\sess-${i}.jsonl`,
    cwd: project,
    title: `Session ${i}`,
    mtime: 10000 - i * 1000,
    size: 200,
  }));
  const buriedFile = sessions[7].file;
  const h = createSidebarAndEventsHarness({
    projects: [project],
    sessions,
    activeFile: sessions[0].file,
    // Simulate disk still showing older mtime while the new turn hasn't flushed yet
    listSessionsResult: { ok: true, sessions: sessions.map((s) => ({ ...s })), pinned: [], archived: [], autoPin: false },
  });

  h.ctx.handleEvent({
    type: "__pool_status__",
    running: [{
      file: buriedFile,
      cwd: project,
      phase: "thinking",
      startedAt: 99000,
      backend: "antigravity-acp",
    }],
  });

  assert.equal(h.state.sessions[0].file, buriedFile);
  assert.equal(h.state.sessions[0].mtime, 99000);
  const sessionContainer = h.els.projectList.children[0].children[1];
  const visibleFiles = sessionContainer.children
    .filter((node) => node.classList.contains("session-item"))
    .map((node) => node.dataset.file);
  assert.equal(visibleFiles[0], buriedFile);
  assert.equal(h.runningRow.dataset.file, buriedFile);

  // Disk refresh with stale mtime must keep running session at top
  await h.ctx.refreshSessions();
  assert.equal(h.state.sessions[0].file, buriedFile);
  assert.equal(h.state.sessions[0].mtime, 99000);
});

test("background agent_start, message_start(user), session_meta_update, __sessions_changed__, and __pin_state__ update sidebar & active header", async () => {
  const project = "D:\\PycharmProjects\\pi-desktop";
  const activeFile = `${project}\\active.jsonl`;
  const remoteFile = `${project}\\remote-bg.jsonl`;
  const pinnedMissingFile = `${project}\\pinned-missing.jsonl`;
  const h = createSidebarAndEventsHarness({
    projects: [project],
    sessions: [{ file: activeFile, cwd: project, title: "Active chat", mtime: 5000, size: 100 }],
    activeFile,
  });

  // Seed runDetails with cwd/backend as if __pool_status__ arrived without title
  h.state.runDetails.set(remoteFile, { file: remoteFile, cwd: project, phase: "starting", startedAt: 6000, title: "", backend: "antigravity-acp" });
  h.state.runningSessions.set(remoteFile, project);

  // 1. Background agent_start creates stub & schedules refresh
  h.ctx.handleEvent({ __sf: remoteFile, type: "agent_start" });
  assert.equal(h.state.sessions[0].file, remoteFile);
  assert.equal(h.state.sessions[0].title, "(empty session)");
  assert.ok(h.timers.some((t) => !t.cleared && t.delay === 1200));

  // 2. Background message_start(user) fills first prompt snippet as title
  h.ctx.handleEvent({
    __sf: remoteFile,
    type: "message_start",
    message: { role: "user", content: "安卓端切出去一段时间会话断开\n第二行补充", timestamp: 7000 },
  });
  assert.equal(h.state.sessions[0].title, "安卓端切出去一段时间会话断开");
  assert.equal(h.state.sessions[0].mtime, 7000);

  // 3. Background session_meta_update updates title defensively (title / name / sessionName)
  h.ctx.handleEvent({ __sf: remoteFile, type: "session_meta_update", title: "Fix Android remote timeout" });
  assert.equal(h.state.sessions[0].title, "Fix Android remote timeout");
  assert.equal(h.state.sessions[0].name, "Fix Android remote timeout");

  // 4. Active session session_meta_update updates sidebar AND topbar input + identity
  h.ctx.handleEvent({ __sf: activeFile, type: "session_meta_update", sessionName: "Renamed Active Title" });
  assert.equal(h.state.session.sessionName, "Renamed Active Title");
  assert.equal(h.els.sessionName.value, "Renamed Active Title");
  assert.ok(h.getIdentityUpdates() >= 1);
  assert.ok(h.getTabRenders() >= 1);

  // Focused input must NOT be clobbered while user is typing
  h.els.sessionName.value = "User typing...";
  h.doc.activeElement = h.els.sessionName;
  h.ctx.handleEvent({ __sf: activeFile, type: "session_meta_update", name: "Server Title" });
  assert.equal(h.els.sessionName.value, "User typing...");
  h.doc.activeElement = null;

  // 5. __sessions_changed__ upserts a brand-new session & schedules refresh
  const changedFile = `${project}\\changed-new.jsonl`;
  h.timers.forEach((t) => { t.cleared = true; });
  h.ctx.handleEvent({
    type: "__sessions_changed__",
    file: changedFile,
    cwd: project,
    title: "New from __sessions_changed__",
    backend: "antigravity-acp",
    mtime: 9000,
  });
  assert.equal(h.state.sessions[0].file, changedFile);
  assert.equal(h.state.sessions[0].title, "New from __sessions_changed__");
  assert.ok(h.timers.some((t) => !t.cleared && t.delay === 1200));

  // 6. __pin_state__ with missing pinned file triggers debounced refresh
  h.timers.forEach((t) => { t.cleared = true; });
  h.ctx.handleEvent({ type: "__pin_state__", pinned: [pinnedMissingFile] });
  assert.equal(h.state.pinned.has(pinnedMissingFile), true);
  assert.ok(h.timers.some((t) => !t.cleared && t.delay === 1200));
});

test("mid-turn applyConnectData with liveTurn hydrates currentAssistant + toolBlocks and seamlessly streams deltas/tool updates without duplicates", () => {
  const h = createMidTurnHydrationHarness();
  const file = "D:\\PycharmProjects\\pi-desktop\\acp-live.jsonl";
  h.state.runDetails.set(file, { file, cwd: h.state.cwd, phase: "responding", startedAt: 4000 });

  h.ctx.applyConnectData({
    cwd: h.state.cwd,
    runId: "run_1",
    state: { sessionFile: file, sessionName: "Live ACP", isStreaming: true, backend: "antigravity-acp" },
    messages: [{ role: "user", content: "Inspect the bug", timestamp: 4000 }],
    history: { cursor: 0, hasMore: false, total: 1, remaining: 0 },
    models: [],
    thinkingLevels: ["off"],
    commands: [],
    liveTurn: {
      phase: "tool",
      assistantMessage: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "Checking sidebar..." },
          { type: "text", text: "Hello" },
        ],
        timestamp: 5000,
      },
      activeTools: [
        {
          toolCallId: "tc_1",
          toolName: "read",
          args: { path: "src/renderer/workspace-sidebar.js" },
          partialResult: { content: [{ type: "text", text: "chunk-1" }] },
          startedAt: 5100,
        },
      ],
    },
  });

  // Phase comes from liveTurn.phase (not hardcoded "thinking")
  assert.equal(h.state.runPhase, "tool");
  assert.equal(h.runPhases.at(-1).phase, "tool");

  // Hydrated assistant block & running tool block
  assert.ok(h.state.currentAssistant, "currentAssistant should be hydrated");
  assert.equal(h.state.currentAssistant.streaming, true);
  assert.equal(h.state.currentAssistant.message.content[0].thinking, "Checking sidebar...");
  assert.equal(h.state.currentAssistant.message.content[1].text, "Hello");
  const hydratedTool = h.state.toolBlocks.get("tc_1");
  assert.ok(hydratedTool, "active tool should be hydrated into state.toolBlocks");
  assert.equal(hydratedTool.status, "running");
  assert.equal(hydratedTool.output, "chunk-1");

  // Subsequent delta-only message_update appends cleanly onto hydrated assistant
  h.ctx.handleEvent({
    __sf: file,
    __runId: "run_1",
    __eventSeq: 10,
    type: "message_update",
    assistantMessageEvent: { type: "text_delta", contentIndex: 1, delta: " world" },
  });
  assert.equal(h.state.currentAssistant.message.content[1].text, "Hello world");

  // Subsequent tool_execution_update updates hydrated tool (NOT dropped)
  h.ctx.handleEvent({
    __sf: file,
    __runId: "run_1",
    __eventSeq: 11,
    type: "tool_execution_update",
    toolCallId: "tc_1",
    toolName: "read",
    partialResult: { content: [{ type: "text", text: "chunk-1\nchunk-2" }] },
  });
  assert.equal(h.state.toolBlocks.get("tc_1").output, "chunk-1\nchunk-2");

  // message_end finalizes existing assistant block WITHOUT duplicating assistant or tool blocks
  const finalMsg = {
    role: "assistant",
    content: [
      { type: "thinking", thinking: "Checking sidebar..." },
      { type: "text", text: "Hello world!" },
      { type: "toolCall", id: "tc_1", name: "read", arguments: { path: "src/renderer/workspace-sidebar.js" } },
    ],
    stopReason: "toolUse",
    timestamp: 5000,
  };
  h.ctx.handleEvent({ __sf: file, __runId: "run_1", __eventSeq: 12, type: "message_end", message: finalMsg });
  assert.equal(h.state.currentAssistant, null);
  const assistantBlocks = h.state.blocks.filter((b) => b.kind === "assistant");
  assert.equal(assistantBlocks.length, 1, "must not create duplicate assistant bubble on message_end");
  assert.equal(assistantBlocks[0].streaming, false);
  assert.equal(assistantBlocks[0].message.content[1].text, "Hello world!");

  // tool_execution_end finishes the hydrated tool cleanly
  h.ctx.handleEvent({
    __sf: file,
    __runId: "run_1",
    __eventSeq: 13,
    type: "tool_execution_end",
    toolCallId: "tc_1",
    toolName: "read",
    result: { content: [{ type: "text", text: "full file content" }] },
    isError: false,
  });
  assert.equal(h.state.toolBlocks.get("tc_1").status, "done");
  assert.equal(h.state.toolBlocks.get("tc_1").output, "full file content");
  const toolInstances = h.state.blocks
    .filter((b) => b.kind === "activity")
    .flatMap((g) => g.items)
    .filter((t) => t.toolCallId === "tc_1");
  assert.equal(toolInstances.length, 1, "must not create duplicate tool block");
});

test("applyConnectData falls back to runDetails phase when liveTurn is absent, hydrates under retainConversation, and skips duplicate tail assistant", () => {
  const h = createMidTurnHydrationHarness();
  const file = "D:\\PycharmProjects\\pi-desktop\\acp-retain.jsonl";
  h.state.runDetails.set(file, { file, cwd: h.state.cwd, phase: "responding", startedAt: 8000 });

  // 1. Preview render without liveTurn (phase falls back to runDetails)
  h.ctx.applyConnectData({
    cwd: h.state.cwd,
    state: { sessionFile: file, isStreaming: true, backend: "antigravity-acp" },
    messages: [{ role: "user", content: "Explain", timestamp: 8000 }],
    history: { cursor: 0, hasMore: false, total: 1, remaining: 0 },
    models: [],
    thinkingLevels: ["off"],
    commands: [],
  });
  assert.equal(h.state.runPhase, "responding");
  assert.equal(h.state.currentAssistant, null);

  // 2. Authoritative switchSession returns liveTurn with retainConversation: true
  h.ctx.applyConnectData({
    cwd: h.state.cwd,
    state: { sessionFile: file, isStreaming: true, backend: "antigravity-acp" },
    messages: [{ role: "user", content: "Explain", timestamp: 8000 }],
    history: { cursor: 0, hasMore: false, total: 1, remaining: 0 },
    models: [],
    thinkingLevels: ["off"],
    commands: [],
    liveTurn: {
      phase: "responding",
      assistantMessage: { role: "assistant", content: [{ type: "text", text: "Streaming answer" }], timestamp: 8100 },
      activeTools: [],
    },
  }, { retainConversation: true });
  assert.ok(h.state.currentAssistant);
  assert.equal(h.state.currentAssistant.message.content[0].text, "Streaming answer");

  // 3. When bundle.messages already includes the finalized assistant message at tail, hydrateLiveTurn does NOT duplicate it
  const alreadyCommitted = { role: "assistant", content: [{ type: "text", text: "Committed" }], stopReason: "stop", timestamp: 9000 };
  h.ctx.applyConnectData({
    cwd: h.state.cwd,
    state: { sessionFile: file, isStreaming: true, backend: "antigravity-acp" },
    messages: [{ role: "user", content: "Explain", timestamp: 8000 }, alreadyCommitted],
    history: { cursor: 0, hasMore: false, total: 2, remaining: 0 },
    models: [],
    thinkingLevels: ["off"],
    commands: [],
    liveTurn: {
      phase: "thinking",
      assistantMessage: { role: "assistant", content: [{ type: "text", text: "Committed" }], timestamp: 9000 },
      activeTools: [],
    },
  });
  assert.equal(h.state.blocks.filter((b) => b.kind === "assistant").length, 1);
  assert.equal(h.state.currentAssistant, null);
});

test("mid-turn attach race: finalized tail with extra deltas, completed tools, and delta shell merge all stay duplicate-free and leak-free", () => {
  const h = createMidTurnHydrationHarness();
  const file = "D:\\PycharmProjects\\pi-desktop\\acp-race.jsonl";

  // Start with a preview render (user message only, streaming)
  h.ctx.applyConnectData({
    cwd: h.state.cwd,
    runId: "run_race",
    state: { sessionFile: file, isStreaming: true, backend: "antigravity-acp" },
    messages: [{ role: "user", content: "Race test", timestamp: 1000 }],
    history: { cursor: 0, hasMore: false, total: 1, remaining: 0 },
    models: [],
    thinkingLevels: ["off"],
    commands: [],
  });

  // 1. Delta-only message_update arrives BEFORE switchSession returns, creating a delta shell (no timestamp, missing content[0] thinking & prefix)
  h.ctx.handleEvent({
    __sf: file,
    __runId: "run_race",
    __eventSeq: 1,
    type: "message_update",
    assistantMessageEvent: { type: "text_delta", contentIndex: 1, delta: "world!" },
  });
  assert.ok(h.state.currentAssistant);
  assert.equal(h.state.currentAssistant.message.timestamp, undefined);
  assert.equal(h.state.currentAssistant.message.content[0], undefined);
  assert.equal(h.state.currentAssistant.message.content[1].text, "world!");

  // Tool starts and finishes BEFORE switchSession returns
  h.ctx.handleEvent({
    __sf: file,
    __runId: "run_race",
    __eventSeq: 2,
    type: "tool_execution_start",
    toolCallId: "tc_done",
    toolName: "read",
    args: { path: "foo.js" },
  });
  h.ctx.handleEvent({
    __sf: file,
    __runId: "run_race",
    __eventSeq: 3,
    type: "tool_execution_end",
    toolCallId: "tc_done",
    toolName: "read",
    result: { content: [{ type: "text", text: "finished output" }] },
    isError: false,
  });
  assert.equal(h.state.toolBlocks.get("tc_done").status, "done");
  assert.equal(vm.runInContext("liveToolCalls.has('tc_done')", h.ctx), false);

  // Now switchSession returns stale snapshot under retainConversation: true
  h.ctx.applyConnectData({
    cwd: h.state.cwd,
    runId: "run_race",
    state: { sessionFile: file, isStreaming: true, backend: "antigravity-acp" },
    messages: [{ role: "user", content: "Race test", timestamp: 1000 }],
    history: { cursor: 0, hasMore: false, total: 1, remaining: 0 },
    models: [],
    thinkingLevels: ["off"],
    commands: [],
    liveTurn: {
      phase: "responding",
      assistantMessage: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "Initial thought" },
          { type: "text", text: "Hello wo" },
        ],
        timestamp: 2000,
      },
      activeTools: [
        { toolCallId: "tc_done", toolName: "read", args: { path: "foo.js" }, partialResult: "partial", startedAt: 1500 },
      ],
    },
  }, { retainConversation: true });

  // Delta shell merged: missing thinking part recovered, overlap "wo" aligned -> "Hello world!", no clobbering
  assert.equal(h.state.currentAssistant.message.content[0].thinking, "Initial thought");
  assert.equal(h.state.currentAssistant.message.content[1].text, "Hello world!");
  assert.equal(h.state.currentAssistant.message.timestamp, 2000);
  // Already-finished tool stays "done" and MUST NOT leak back into liveToolCalls
  assert.equal(h.state.toolBlocks.get("tc_done").status, "done");
  assert.equal(h.state.toolBlocks.get("tc_done").output, "finished output");
  assert.equal(vm.runInContext("liveToolCalls.has('tc_done')", h.ctx), false);

  // 2. Now message_end finalizes the assistant step with extra content/toolCall, then a late stale liveTurn arrives
  h.ctx.handleEvent({
    __sf: file,
    __runId: "run_race",
    __eventSeq: 4,
    type: "message_end",
    message: {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "Initial thought" },
        { type: "text", text: "Hello world! Extra finalized text." },
        { type: "toolCall", id: "tc_done", name: "read", arguments: { path: "foo.js" } },
      ],
      stopReason: "toolUse",
      timestamp: 2000,
    },
  });
  assert.equal(h.state.currentAssistant, null);
  assert.equal(h.state.blocks.filter((b) => b.kind === "assistant").length, 1);

  // Late stale liveTurn with same timestamp 2000 but shorter pre-finalization content MUST NOT duplicate bubble
  h.ctx.hydrateLiveTurn({
    phase: "responding",
    assistantMessage: {
      role: "assistant",
      content: [{ type: "text", text: "Hello wo" }],
      timestamp: 2000,
    },
    activeTools: [],
  });
  assert.equal(h.state.blocks.filter((b) => b.kind === "assistant").length, 1);
  assert.equal(h.state.currentAssistant, null);
});

test("Windows path normalization prevents duplicate stubs/missing project groups, POSIX remains case-sensitive, and __pool_status__ backfills empty stub cwd", async () => {
  const canonicalProject = "D:\\PycharmProjects\\pi-desktop";
  const variantProject = "d:/pycharmprojects/pi-desktop/";
  const canonicalFile = "D:\\Sessions\\2027-01-01_win.jsonl";
  const variantFile = "d:/sessions/2027-01-01_win.jsonl";
  const h = createSidebarAndEventsHarness({
    projects: [canonicalProject],
    sessions: [],
    activeFile: null,
    listSessionsResult: {
      ok: true,
      sessions: [{ file: canonicalFile, cwd: variantProject, title: "Disk title", backend: "antigravity-acp", mtime: 5000, size: 300 }],
      pinned: [],
      archived: [],
      autoPin: false,
    },
  });

  // 1. POSIX normalization stays case-sensitive while Windows normalizes drive case, slashes, and trailing slash
  assert.equal(h.ctx.normalizePathKey("D:\\Foo\\Bar\\"), "d:/foo/bar");
  assert.equal(h.ctx.normalizePathKey("d:/foo/bar"), "d:/foo/bar");
  assert.notEqual(h.ctx.normalizePathKey("/Users/Alice/Repo"), h.ctx.normalizePathKey("/Users/alice/Repo"));
  assert.equal(h.ctx.normalizePathKey("/Users/Alice/Repo/"), "/Users/Alice/Repo");

  // 2. Background message_start creates stub with empty cwd first
  h.ctx.handleEvent({
    __sf: variantFile,
    type: "message_start",
    message: { role: "user", content: "Early user prompt", timestamp: 4000 },
  });
  assert.equal(h.state.sessions.length, 1);
  assert.equal(h.state.sessions[0].cwd, "");

  // 3. __pool_status__ arrives with Windows path variant cwd & file -> backfills canonical cwd onto existing stub (no duplicate!)
  h.ctx.handleEvent({
    type: "__pool_status__",
    running: [{
      file: canonicalFile,
      cwd: variantProject,
      phase: "thinking",
      startedAt: 4000,
      backend: "antigravity-acp",
    }],
  });
  assert.equal(h.state.sessions.length, 1, "must match existing stub case-insensitively on Windows");
  assert.equal(h.state.sessions[0].cwd, canonicalProject, "must backfill canonical project cwd");

  // Session now appears under canonicalProject in rendered sidebar AND in #session-updates
  const projectGroup = h.els.projectList.children[0];
  assert.equal(projectGroup.dataset.cwd, canonicalProject);
  assert.equal(projectGroup.children[0].classList.contains("running"), true);
  const visibleSessionFiles = projectGroup.children[1].children
    .filter((node) => node.classList.contains("session-item"))
    .map((node) => node.dataset.file);
  assert.equal(visibleSessionFiles.length, 1);
  assert.equal(h.sessionUpdatesEl.hidden, false);

  // 4. Disk refresh with canonicalFile replaces stub with ZERO duplicates and canonical project cwd
  await h.ctx.refreshSessions();
  assert.equal(h.state.sessions.length, 1);
  assert.equal(h.state.sessions[0].file, canonicalFile);
  assert.equal(h.state.sessions[0].cwd, canonicalProject);
  assert.equal(h.state.sessions[0].size, 300);

  // 5. Active session_meta_update matches across Windows path casing/slash variant
  h.state.activeFile = canonicalFile;
  h.state.session = { sessionFile: canonicalFile, sessionName: "" };
  h.ctx.handleEvent({ __sf: variantFile, type: "session_meta_update", title: "Canonical Renamed" });
  assert.equal(h.state.session.sessionName, "Canonical Renamed");
  assert.equal(h.els.sessionName.value, "Canonical Renamed");
});

test("switchToSession clears stale liveTurn when bundleOlder adopts fresher initialHistory page", async () => {
  const project = "D:\\PycharmProjects\\pi-desktop";
  const file = `${project}\\older-bundle.jsonl`;
  const h = createSidebarAndEventsHarness({
    projects: [project],
    sessions: [{ file, cwd: project, title: "Older Bundle", mtime: 5000, size: 100 }],
    activeFile: null,
  });

  const applied = [];
  const switchDeferred = Promise.withResolvers();
  h.ctx.ensureProjectReady = async () => true;
  h.ctx.hideChatLoading = () => {};
  h.ctx.showChatLoading = () => {};
  h.ctx.composerHasPendingContent = () => false;
  h.ctx.resetConversationView = (f) => { h.state.activeFile = f; h.state.isStreaming = true; };
  h.ctx.applyConnectData = (bundle, opts) => applied.push({ bundle, opts });
  h.ctx.scrollToBottom = () => {};
  h.ctx.api.loadInitialHistory = async () => ({
    ok: true,
    page: {
      revision: "r2",
      cursor: 0,
      hasMore: false,
      total: 3,
      remaining: 0,
      messages: [
        { role: "user", content: "q", timestamp: 1000 },
        { role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop", timestamp: 2000 },
        { role: "user", content: "next", timestamp: 3000 },
      ],
    },
  });
  h.ctx.api.switchSession = () => switchDeferred.promise;

  const switching = h.ctx.switchToSession(file);
  // Let loadInitialHistory resolve first
  await new Promise((r) => setImmediate(r));
  switchDeferred.resolve({
    ok: true,
    data: {
      cwd: project,
      state: { sessionFile: file, isStreaming: true },
      messages: [{ role: "user", content: "q", timestamp: 1000 }],
      history: { revision: "r1", cursor: 0, hasMore: false, total: 1, remaining: 0 },
      liveTurn: {
        phase: "responding",
        assistantMessage: { role: "assistant", content: [{ type: "text", text: "stale" }], timestamp: 1500 },
        activeTools: [],
      },
    },
  });
  assert.equal(await switching, true);
  assert.equal(applied.length, 1);
  assert.equal(applied[0].bundle.history.total, 3);
  assert.equal(applied[0].bundle.liveTurn, null, "stale liveTurn must be cleared when bundleOlder adopts freshPage");
});


