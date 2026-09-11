// 验证会话工作台重组：顶部收纳、右侧审阅、状态分组和窄窗口互斥。
"use strict";

const { createCdpClient } = require("./cdp-client");

const fs = require("fs");
const PORT = process.env.CDP_PORT || 9666;
const SCREENSHOT_DIR = process.env.CDP_SCREENSHOT_DIR || process.env.PI_TEST_ARTIFACT_DIR || "C:/tmp";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let ws;
let send;
let evaluate;
const runtimeErrors = [];

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function screenshot(name) {
  const image = await send("Page.captureScreenshot", { format: "png" });
  const path = `${SCREENSHOT_DIR}/${name}`;
  fs.writeFileSync(path, Buffer.from(image.data, "base64"));
  return path;
}

async function setViewport(width, height) {
  await send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
  await evaluate(`window.dispatchEvent(new Event("resize"))`);
  // Keep CDP awaiting while the background renderer runs its debounced resize handler.
  await evaluate(`new Promise((resolve) => setTimeout(resolve, 140))`);
  await sleep(420);
}

async function waitFor(expression, timeoutMs = 5000) {
  const startedAt = Date.now();
  while (!(await evaluate(expression))) {
    if (Date.now() - startedAt > timeoutMs) throw new Error(`等待页面状态超时: ${expression}`);
    await sleep(100);
  }
}

async function main() {
  const targets = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
  const target = targets.find((entry) => entry.type === "page" && entry.url.includes("index.html"));
  assert(target, `CDP ${PORT} 上没有 PI Desktop 页面`);

  ws = new WebSocket(target.webSocketDebuggerUrl);

  ({ send, evaluate } = createCdpClient(ws));
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  ws.onmessage = (event) => {
    const message = JSON.parse(event.data);
    if (message.method === "Runtime.exceptionThrown") {
      runtimeErrors.push(message.params.exceptionDetails.exception?.description || message.params.exceptionDetails.text);
    }
  };

  await send("Runtime.enable");
  await send("Page.enable");
  await send("Page.reload", { ignoreCache: true });
  await sleep(2200);
  await setViewport(1600, 1000);
  await evaluate(`(() => {
    document.getElementById("release-notes-close")?.click();
    document.getElementById("about-overlay")?.classList.add("hidden");
    localStorage.setItem("piDesktop.sessionInspectorOpen", "1");
    setSidebarCollapsed(false, false);
    setSessionInspectorOpen(true, false);
    return true;
  })()`);
  await sleep(300);

  const wide = await evaluate(`(() => {
    const rect = (element) => {
      const value = element.getBoundingClientRect();
      return { x: Math.round(value.x), width: Math.round(value.width), height: Math.round(value.height) };
    };
    return {
      topbar: rect(document.getElementById("topbar")),
      chat: rect(document.querySelector(".chat-surface")),
      inspector: rect(document.getElementById("session-inspector")),
      composer: rect(document.getElementById("composer")),
      topbarActions: [...document.querySelectorAll(".topbar-right > button, .topbar-right > .picker-anchor > button")]
        .filter((button) => getComputedStyle(button).display !== "none")
        .map((button) => button.id),
      tabbarTools: [...document.querySelectorAll(".wtabs-right > button, .wtabs-right > .picker-anchor > button")]
        .filter((button) => getComputedStyle(button).display !== "none")
        .map((button) => button.id),
      composerControls: [...document.querySelectorAll(".composer-session-controls > *")].map((item) => item.id || item.className),
      composerRight: [...document.querySelectorAll(".composer-toolbar-right > *")].map((item) => item.id || item.className),
      fastHidden: document.getElementById("codex-fast-toggle").classList.contains("hidden"),
    };
  })()`);
  assert(wide.topbar.height <= 44, `顶部栏过高: ${wide.topbar.height}px`);
  assert(wide.topbarActions.join(",") === "btn-inspector,btn-git,btn-provider,btn-ssh,btn-sound,btn-export",
    `会话工具未与审阅并列: ${wide.topbarActions}`);
  assert(wide.tabbarTools.join(",") === "btn-provider-manager,btn-db,btn-usage-dashboard,btn-extensions,btn-theme,btn-about,btn-terminal,btn-remote-control,wtab-add",
    `全局模块未与终端并列: ${wide.tabbarTools}`);
  assert(wide.chat.width >= 760, `宽屏聊天区过窄: ${wide.chat.width}px`);
  assert(wide.inspector.width >= 290 && wide.inspector.width <= 330, `审阅栏宽度异常: ${wide.inspector.width}px`);
  assert(wide.composer.width <= 820, `输入框超过阅读宽度: ${wide.composer.width}px`);
  assert(wide.composerControls.length === 2 && wide.composerControls[0] === "picker-anchor composer-picker-anchor",
    `模型选择器未独占输入框左侧控件: ${JSON.stringify(wide.composerControls)}`);
  assert(wide.composerRight[0] === "composer-session-controls" && wide.composerRight[1] === "picker-anchor composer-stats-anchor",
    `模型/推理等级未放在输入框右下侧（占用环之前）: ${JSON.stringify(wide.composerRight)}`);
  assert(wide.fastHidden, "未登录 Codex 时不应显示 Fast 开关");

  const globalModules = await evaluate(`(async () => {
    const sessionView = document.getElementById("session-view");
    const emptyView = document.getElementById("workspace-empty");
    const waitForUi = async (predicate) => {
      const startedAt = Date.now();
      while (!predicate()) {
        if (Date.now() - startedAt > 3000) throw new Error("等待全局模块加载超时");
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    };
    sessionView.classList.add("hidden");
    emptyView.classList.remove("hidden");
    const result = {};

    document.getElementById("btn-provider-manager").click();
    await waitForUi(() => typeof closeProviderManager === "function" && !document.getElementById("providers-overlay").classList.contains("hidden"));
    result.provider = !document.getElementById("providers-overlay").classList.contains("hidden");
    closeProviderManager();

    document.getElementById("btn-extensions").click();
    await waitForUi(() => typeof closeExtensionManager === "function" && !document.getElementById("extensions-overlay").classList.contains("hidden"));
    result.extensions = !document.getElementById("extensions-overlay").classList.contains("hidden");
    closeExtensionManager();

    document.getElementById("btn-theme").click();
    const themePopover = document.getElementById("theme-popover");
    result.theme = themePopover.parentElement === document.body && !themePopover.classList.contains("hidden");
    closeAllPopovers();

    document.getElementById("btn-about").click();
    result.about = !document.getElementById("about-overlay").classList.contains("hidden");
    closeAboutDialog();

    document.getElementById("btn-db").click();
    await waitForUi(() => !document.getElementById("db-panel").classList.contains("hidden"));
    result.database = !document.getElementById("db-panel").classList.contains("hidden");
    document.getElementById("btn-db").click();

    document.getElementById("btn-usage-dashboard").click();
    await waitForUi(() => !document.getElementById("usage-panel").classList.contains("hidden"));
    result.usage = !document.getElementById("usage-panel").classList.contains("hidden");
    document.getElementById("btn-usage-dashboard").click();
    await waitForUi(() => document.getElementById("usage-panel").classList.contains("hidden"));
    result.usageClose = document.getElementById("usage-panel").classList.contains("hidden");
    document.getElementById("btn-usage-dashboard").click();
    await waitForUi(() => !document.getElementById("usage-panel").classList.contains("hidden"));
    result.usageReopen = !document.getElementById("usage-panel").classList.contains("hidden");
    document.getElementById("btn-usage-dashboard").click();
    return result;
  })()`);
  assert(Object.values(globalModules).every(Boolean), `无会话时全局模块不可用: ${JSON.stringify(globalModules)}`);

  const contextSummary = await evaluate(`(() => {
    applyStats({ contextUsage: { percent: 44, tokens: 4400, contextWindow: 10000 }, tokens: { total: 23800 }, cost: 1.2345 });
    const withUsage = {
      dash: document.querySelector("#stats .ctx-ring-fill").style.strokeDasharray,
      tip: document.getElementById("stats").getAttribute("data-tip"),
    };
    applyStats({ tokens: { total: 23800 }, cost: 1.2345 });
    const withoutUsage = {
      dash: document.querySelector("#stats .ctx-ring-fill").style.strokeDasharray,
      idle: document.getElementById("stats").classList.contains("idle"),
    };
    return { withUsage, withoutUsage };
  })()`);
  assert(Math.abs(Number.parseFloat(contextSummary.withUsage.dash) - 34.5575 * 0.44) < 0.05,
    `上下文占用环未反映占用百分比: ${JSON.stringify(contextSummary.withUsage)}`);
  assert(contextSummary.withUsage.tip.includes("44%"), `占用环缺少占用提示: ${contextSummary.withUsage.tip}`);
  assert(contextSummary.withoutUsage.idle && contextSummary.withoutUsage.dash.startsWith("0"),
    `无占用数据时占用环异常: ${JSON.stringify(contextSummary.withoutUsage)}`);

  const providerPicker = await evaluate(`(() => {
    window.__layoutOriginalModelState = { models: state.models, providerNames: state.providerNames, providerMeta: state.providerMeta, session: state.session };
    state.models = [
      { provider: "alpha-cloud", id: "alpha-one", name: "Alpha One", contextWindow: 128000 },
      { provider: "alpha-cloud", id: "alpha-code", name: "Alpha Code", contextWindow: 256000, reasoning: true },
      { provider: "beta-local", id: "beta-chat", name: "Beta Chat", contextWindow: 64000 },
    ];
    state.providerNames = { "alpha-cloud": "Alpha Cloud", "beta-local": "Beta Local" };
    state.session = { ...(state.session || {}), model: state.models[0], thinkingLevel: "high" };
    updatePickerLabels();
    document.getElementById("btn-provider").click();
    const popover = document.getElementById("provider-picker-list");
    const rect = popover.getBoundingClientRect();
    return {
      hidden: popover.classList.contains("hidden"),
      left: Math.round(rect.left),
      right: Math.round(rect.right),
      bottom: Math.round(rect.bottom),
      width: Math.round(rect.width),
      providerLabel: document.getElementById("provider-picker-label").textContent,
      providerExpanded: document.getElementById("btn-provider").getAttribute("aria-expanded"),
      providerOptions: [...document.querySelectorAll(".global-provider-option")].map((row) => ({
        provider: row.dataset.provider,
        active: row.classList.contains("active"),
        text: row.textContent.trim(),
      })),
      manageInProviderList: !!document.getElementById("provider-picker-manage"),
    };
  })()`);
  assert(!providerPicker.hidden, "供应商选择器未打开");
  assert(providerPicker.left >= 0 && providerPicker.right <= 1600 && providerPicker.bottom <= 900 && providerPicker.width >= 220,
    `供应商选择器越界: ${JSON.stringify(providerPicker)}`);
  assert(providerPicker.providerLabel === "Alpha Cloud" && providerPicker.providerExpanded === "true",
    `供应商选择器状态异常: ${JSON.stringify(providerPicker)}`);
  assert(providerPicker.providerOptions[0].text.includes("Alpha Cloud") && !providerPicker.providerOptions[0].text.includes("alpha-cloud"),
    `供应商列表未使用显示名称: ${JSON.stringify(providerPicker.providerOptions)}`);
  assert(providerPicker.providerOptions.length === 2 && providerPicker.providerOptions[0].active && !providerPicker.providerOptions[1].active,
    `供应商列表或活动项异常: ${JSON.stringify(providerPicker.providerOptions)}`);
  assert(providerPicker.manageInProviderList, "供应商管理入口未移出模型选择器");
  await evaluate(`closeAllPopovers()`);

  const providerKeyTree = await evaluate(`(() => {
    window.__layoutAlphaState = { models: state.models, providerNames: state.providerNames, providerMeta: state.providerMeta, session: state.session };
    state.models = [
      { provider: "packycode", id: "m1", name: "M1" },
      { provider: "packycode", id: "m2", name: "M2" },
      { provider: "packycode__k2", id: "m1", name: "M1" },
      { provider: "packycode__k2", id: "m2", name: "M2" },
    ];
    state.providerNames = { packycode: "packycode", "packycode__k2": "packycode" };
    state.providerMeta = {
      packycode: { family: "packycode", keyLabel: "主账号" },
      "packycode__k2": { family: "packycode", keyLabel: "工作" },
    };
    state.session = { ...(state.session || {}), model: state.models[0] };
    updatePickerLabels();
    document.getElementById("btn-provider").click();
    return {
      title: document.getElementById("btn-provider").title,
      groups: [...document.querySelectorAll(".global-provider-group-head")].map((row) => row.textContent.trim()),
      keys: [...document.querySelectorAll(".global-provider-key")].map((row) => ({
        provider: row.dataset.provider,
        text: row.textContent.trim(),
        active: row.classList.contains("active"),
      })),
      flatOptions: [...document.querySelectorAll(".global-provider-option:not(.global-provider-key)")].length,
    };
  })()`);
  assert(providerKeyTree.groups[0] && providerKeyTree.groups[0].includes("packycode") && providerKeyTree.groups[0].includes("2 个模型"),
    `多 Key 未按供应商成组: ${JSON.stringify(providerKeyTree)}`);
  assert(providerKeyTree.keys.length === 2 && providerKeyTree.keys[0].provider === "packycode" && providerKeyTree.keys[0].active &&
    providerKeyTree.keys[0].text.includes("主账号") && providerKeyTree.keys[1].provider === "packycode__k2" &&
    providerKeyTree.keys[1].text.includes("工作") && providerKeyTree.flatOptions === 0 &&
    providerKeyTree.title.includes("主账号"),
    `多 Key 树状切换异常: ${JSON.stringify(providerKeyTree)}`);
  await evaluate(`closeAllPopovers()`);
  await evaluate(`(() => {
    state.models = window.__layoutAlphaState.models;
    state.providerNames = window.__layoutAlphaState.providerNames;
    state.providerMeta = window.__layoutAlphaState.providerMeta;
    state.session = window.__layoutAlphaState.session;
    delete window.__layoutAlphaState;
    updatePickerLabels();
  })()`);

  await evaluate(`document.getElementById("btn-git").click()`);
  await waitFor(`!document.getElementById("git-panel").classList.contains("hidden")`);
  const coldGit = await evaluate(`(() => {
    const open = WorkspaceTabs.isActive("git") && !document.getElementById("git-panel").classList.contains("hidden");
    document.getElementById("btn-git").click();
    return open;
  })()`);
  assert(coldGit, "Git 顶栏入口冷启动首次点击无效");

  const modelPicker = await evaluate(`(() => {
    document.getElementById("model-picker").click();
    const popover = document.getElementById("model-popover");
    const rootValues = [...popover.querySelectorAll(".picker-cell .cell-value")].map((value) => value.textContent);
    const hasEffortRow = !!popover.querySelector('.picker-cell[data-pane="effort"]');
    popover.querySelector('.picker-cell[data-pane="model"]').click();
    const drawer = document.getElementById("model-drawer");
    const rect = drawer.getBoundingClientRect();
    return {
      label: document.getElementById("model-picker-label").textContent,
      effort: document.getElementById("model-picker-effort").textContent,
      rootValues,
      hasEffortRow,
      drawerRightOfRoot: rect.left >= popover.getBoundingClientRect().right,
      models: [...drawer.querySelectorAll(".picker-row")].map((row) => ({
        provider: row.dataset.provider,
        id: row.dataset.id,
        active: row.classList.contains("active"),
      })),
      providerGroups: drawer.querySelectorAll(".picker-group-label").length,
      manageEntry: !!drawer.querySelector("#picker-manage, .picker-manage"),
      preferredBetaModel: preferredModelForProvider("beta-local")?.id || "",
      fits: rect.left >= 0 && rect.right <= innerWidth && rect.top >= 0 && rect.bottom <= innerHeight,
    };
  })()`);
  assert(modelPicker.label === "Alpha One", `输入框模型标签异常: ${modelPicker.label}`);
  assert(modelPicker.effort === "" && modelPicker.hasEffortRow === false,
    `非思考模型不应显示推理等级: ${JSON.stringify(modelPicker)}`);
  assert(modelPicker.rootValues.join("|") === "Alpha One",
    `模型菜单未显示当前模型: ${JSON.stringify(modelPicker.rootValues)}`);
  assert(modelPicker.models.length === 2 && modelPicker.models.every((model) => model.provider === "alpha-cloud"),
    `模型选择器混入了其他供应商: ${JSON.stringify(modelPicker.models)}`);
  assert(modelPicker.drawerRightOfRoot, `模型列表未出现在根面板右侧: ${JSON.stringify(modelPicker)}`);
  assert(modelPicker.models[0].active && modelPicker.providerGroups === 0 && !modelPicker.manageEntry,
    `模型选择器仍包含供应商职责: ${JSON.stringify(modelPicker)}`);
  assert(modelPicker.preferredBetaModel === "beta-chat" && modelPicker.fits,
    `供应商默认模型或模型弹层布局异常: ${JSON.stringify(modelPicker)}`);
  const sessionModelSync = await evaluate(`(() => {
    closeAllPopovers();
    state.session = { ...state.session, model: state.models[2] };
    updatePickerLabels();
    rebuildModelPicker();
    document.querySelector('#model-popover .picker-cell[data-pane="model"]').click();
    const result = {
      provider: document.getElementById("provider-picker-label").textContent,
      model: document.getElementById("model-picker-label").textContent,
      visibleModels: [...document.querySelectorAll("#model-drawer .picker-row")].map((row) => row.dataset.id),
    };
    state.models = window.__layoutOriginalModelState.models;
    state.providerNames = window.__layoutOriginalModelState.providerNames;
    state.providerMeta = window.__layoutOriginalModelState.providerMeta;
    state.session = window.__layoutOriginalModelState.session;
    delete window.__layoutOriginalModelState;
    updatePickerLabels();
    return result;
  })()`);
  assert(sessionModelSync.provider === "Beta Local" && sessionModelSync.model === "Beta Chat" &&
    sessionModelSync.visibleModels.join(",") === "beta-chat",
  `会话切换后供应商与模型标签未同步: ${JSON.stringify(sessionModelSync)}`);

  const inspector = await evaluate(`(() => {
    state.todo = { nextId: 3, tasks: [
      { id: 1, subject: "重整顶部工具层级", status: "completed", activeForm: "", blockedBy: [] },
      { id: 2, subject: "验证右侧审阅栏", status: "in_progress", activeForm: "正在验证审阅栏", blockedBy: [] },
    ] };
    state.blocks = state.blocks.filter((block) => !block.__layoutCheck);
    state.blocks.push(
      { id: "layout-activity", kind: "activity", __layoutCheck: true, items: [
        { name: "read", args: { path: "src/renderer/index.html" }, status: "done" },
        { name: "bash", args: { command: "node --check" }, status: "running" },
      ] },
    );
    Object.assign(inspectorWorkspace, { cwd: state.cwd, loading: false, error: "", notRepo: false, files: [
      { path: "src/renderer/session-inspector.js", status: "added", add: 238, del: 0, statsKnown: true, diffs: [] },
      { path: "src/renderer/index.html", status: "modified", add: 92, del: 61, statsKnown: true, diffs: [] },
    ] });
    state.inspectorTab = "files";
    renderSessionInspector();
    const labels = [...document.querySelectorAll(".session-inspector-tab")].map((tab) => tab.textContent.trim());
    document.querySelector('[data-inspector-tab="todo"]').click();
    const todoRows = document.querySelectorAll(".session-inspector-todo .todo-row").length;
    document.querySelector('[data-inspector-tab="activity"]').click();
    const activityRows = document.querySelectorAll(".session-inspector-activity-row").length;
    document.querySelector('[data-inspector-tab="files"]').click();
    return {
      labels,
      files: document.querySelectorAll(".session-inspector-file-row").length,
      todoRows,
      activityRows,
      badge: document.getElementById("inspector-badge").textContent,
    };
  })()`);
  assert(inspector.files === 2, `审阅文件数异常: ${inspector.files}`);
  assert(inspector.todoRows === 2, `审阅任务数异常: ${inspector.todoRows}`);
  assert(inspector.activityRows === 2, `审阅活动数异常: ${inspector.activityRows}`);
  assert(inspector.badge === "2", `审阅徽标异常: ${inspector.badge}`);
  const wideScreenshot = await screenshot("pi-workspace-layout-wide.png");

  const sidebar = await evaluate(`(() => {
    const cwd = state.emptyProjectCwd;
    state.cwd = cwd;
    state.sessions = [
      { file: "C:/tmp/layout-running.jsonl", cwd, title: "后台执行中的会话", mtime: Date.now(), size: 164000 },
      { file: "C:/tmp/layout-attention.jsonl", cwd, title: "已完成等待查看的会话", mtime: Date.now() - 1000, size: 982000 },
      { file: "C:/tmp/layout-other-attention.jsonl", cwd: "C:/tmp/layout-other-project", title: "其他项目已完成等待查看的会话", mtime: Date.now() - 1500, size: 24000 },
      { file: "C:/tmp/layout-recent.jsonl", cwd, title: "最近完成的普通会话", mtime: Date.now() - 2000, size: 12800 },
    ];
    state.runningSessions.clear();
    state.runningSessions.set("C:/tmp/layout-running.jsonl", cwd);
    state.runningSessions.set("C:/tmp/layout-other-running.jsonl", "C:/tmp/layout-other-project");
    WorkspaceTabs.isDone = (file) => file === "C:/tmp/layout-attention.jsonl" || file === "C:/tmp/layout-other-attention.jsonl";
    renderSessionList();
    return {
      groups: [...document.querySelectorAll("#session-list .session-group-head")].map((head) => head.textContent.trim()),
      running: document.querySelectorAll("#session-list .session-item.running").length,
      attention: document.querySelectorAll("#session-list .session-item.needs-attention").length,
      attentionProjects: [...document.querySelectorAll("#session-list .session-item.needs-attention .session-proj")].map((item) => item.textContent.trim()),
      sizes: [...document.querySelectorAll("#session-list .session-item .session-meta")].map((item) => item.textContent.trim()),
      footer: document.getElementById("sidebar-footer").textContent,
      footerFits: document.getElementById("sidebar-footer").scrollWidth <= document.getElementById("sidebar-footer").clientWidth + 1,
    };
  })()`);
  assert(sidebar.groups[0] === "运行中1", `运行中分组异常: ${sidebar.groups}`);
  assert(sidebar.groups[1] === "待查看1", `待查看分组异常: ${sidebar.groups}`);
  assert(sidebar.running === 1 && sidebar.attention === 1, "会话状态样式未渲染");
  assert(sidebar.attentionProjects.length === 0, `无项目最近会话不应显示项目名: ${sidebar.attentionProjects}`);
  assert(sidebar.sizes.every((text) => !text.includes("kKB")), `文件大小格式未修正: ${sidebar.sizes}`);
  assert(sidebar.footer.includes("1 个待查看"), `已结束会话统计异常: ${sidebar.footer}`);
  assert(sidebar.footer.includes("运行中：当前项目 1 · 全部 2"), `运行中统计异常: ${sidebar.footer}`);
  assert(sidebar.footerFits, `侧栏底部统计溢出: ${sidebar.footer}`);
  await setViewport(900, 760);
  await waitFor(`state.sidebarCollapsed && els.sidebar.getBoundingClientRect().width <= 1`);
  const narrow = await evaluate(`(() => {
    const rect = (element) => {
      const value = element.getBoundingClientRect();
      return { x: Math.round(value.x), right: Math.round(value.right), width: Math.round(value.width) };
    };
    return {
      sidebar: rect(document.getElementById("sidebar")),
      inspector: rect(document.getElementById("session-inspector")),
      workspace: rect(document.getElementById("session-workspace")),
      chat: rect(document.querySelector(".chat-surface")),
      composer: rect(document.getElementById("composer")),
      inspectorOpen: state.inspectorOpen,
      sidebarCollapsed: state.sidebarCollapsed,
    };
  })()`);
  assert(narrow.inspectorOpen, "窄窗口下审阅栏意外关闭");
  assert(narrow.sidebarCollapsed && narrow.sidebar.width <= 1, `窄窗口下左侧栏未自动收起: ${JSON.stringify(narrow)}`);
  assert(narrow.inspector.right <= 900 && narrow.inspector.width <= 320, "窄窗口审阅栏越界");
  assert(narrow.workspace.width === 900, `窄窗口主区未占满: ${narrow.workspace.width}px`);
  assert(narrow.chat.right <= narrow.inspector.x, "窄窗口聊天区延伸到了审阅栏下方");
  assert(narrow.composer.right <= narrow.inspector.x, "窄窗口输入框被审阅栏遮挡");

  const narrowProvider = await evaluate(`(() => {
    document.getElementById("btn-provider").click();
    const list = document.getElementById("provider-picker-list").getBoundingClientRect();
    const result = {
      list: { left: Math.round(list.left), right: Math.round(list.right), bottom: Math.round(list.bottom) },
      listHeight: Math.round(list.height),
      optionsFit: [...document.querySelectorAll(".global-provider-option")]
        .every((row) => row.scrollWidth <= row.clientWidth + 1),
    };
    closeAllPopovers();
    return result;
  })()`);
  assert(narrowProvider.list.left >= 0 && narrowProvider.list.right <= 900 && narrowProvider.list.bottom <= 760 && narrowProvider.optionsFit,
    `窄窗口供应商选择器越界: ${JSON.stringify(narrowProvider)}`);

  const mutual = await evaluate(`(() => {
    document.getElementById("btn-sidebar").click();
    const sidebarOpened = !state.sidebarCollapsed;
    const inspectorClosed = !state.inspectorOpen;
    document.getElementById("btn-inspector").click();
    return {
      sidebarOpened,
      inspectorClosed,
      inspectorOpened: state.inspectorOpen,
      sidebarClosed: state.sidebarCollapsed,
    };
  })()`);
  assert(Object.values(mutual).every(Boolean), `窄窗口左右面板未互斥: ${JSON.stringify(mutual)}`);

  await evaluate(`(() => {
    localStorage.setItem("piDesktop.sidebarCollapsed", "0");
    localStorage.setItem("piDesktop.sessionInspectorOpen", "1");
    return true;
  })()`);
  await send("Page.reload", { ignoreCache: true });
  await sleep(1800);
  const coldNarrow = await evaluate(`(() => ({
    inspectorOpen: state.inspectorOpen,
    sidebarCollapsed: state.sidebarCollapsed,
    sidebarWidth: Math.round(document.getElementById("sidebar").getBoundingClientRect().width),
  }))()`);
  assert(coldNarrow.inspectorOpen && coldNarrow.sidebarCollapsed && coldNarrow.sidebarWidth <= 1,
    `窄窗口冷启动未保持面板互斥: ${JSON.stringify(coldNarrow)}`);

  await sleep(100);
  assert(runtimeErrors.length === 0, `页面存在运行时异常: ${runtimeErrors.join(" | ")}`);
  console.log(JSON.stringify({ wide, globalModules, contextSummary, providerPicker, coldGit, modelPicker, sessionModelSync, inspector, sidebar, narrow, narrowProvider, mutual, coldNarrow,
    screenshots: [wideScreenshot] }, null, 2));
  ws.close();
}

main().catch((error) => {
  console.error(error);
  try { ws?.close(); } catch {}
  process.exit(1);
});
