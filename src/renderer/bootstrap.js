"use strict";

// DEV_WORKBENCH_BEGIN
if (window.piDevtools) {
  const workbenchScript = document.createElement("script");
  workbenchScript.src = "../../devtools/panel.js";
  workbenchScript.onerror = () => console.error("开发者工作台加载失败，请检查 devtools/ 是否完整");
  document.head.appendChild(workbenchScript);
}
// DEV_WORKBENCH_END

// 单个渲染脚本加载失败（如 dev 热重载中途）不得拖垮整个工作台：缺失的全局用 typeof 守卫降级。
const panelContext = { api, state, els, toast, confirmDialog, showErrorToast, showErrorDetail, startAgentTask: typeof startAgentTask === "function" ? startAgentTask : async () => { throw new Error("当前版本无法启动 AI 处理会话"); } };
const workspaceContext = {
  api,
  state,
  els,
  toast,
  switchToSession,
  newSession: () => els.btnNewSession.click(),
  openGitTabPicker,
  projectName,
  onSessionTabClosed,
  cleanupSessionNow,
};

if (typeof GitPanel !== "undefined") GitPanel.init(panelContext);
if (typeof DbPanel !== "undefined") DbPanel.init(panelContext);
if (typeof UsagePanel !== "undefined") UsagePanel.init({ api, state, els, toast, confirmDialog, showErrorToast });
const artifactContext = {
  api, state, toast, confirmDialog, showErrorToast, projectName, openSession: openSessionFromNotification,
  askAgent: (text, options) => ArtifactDock.askAgent(text, options),
};
if (typeof PlanMode !== "undefined") PlanMode.init();
if (typeof Worktrees !== "undefined") Worktrees.init();
if (typeof IntelligentUI !== "undefined") IntelligentUI.init(artifactContext);
if (typeof GenUI !== "undefined") GenUI.init(artifactContext);
if (typeof ArtifactsPanel !== "undefined") ArtifactsPanel.init(artifactContext);
if (typeof ArtifactDock !== "undefined") ArtifactDock.init(artifactContext);
if (typeof FilePreviewDock !== "undefined") FilePreviewDock.init(artifactContext);
if (typeof TerminalPanel !== "undefined") TerminalPanel.init({ api, state, els, toast, showErrorToast });
if (typeof NotificationCenter !== "undefined") {
  // 通知中心：任务完成 → 记入历史 + 失焦时发系统通知；点条目/系统通知 → 跳到对应会话。
  NotificationCenter.init({
    api,
    els,
    onOpenSession: (file) => openSessionFromNotification(file),
    onShowDetail: (title, detail) => showErrorDetail(title, detail, []),
    // 正在看哪个会话：完成通知若属于它，直接算已读。
    currentSession: () => state.activeFile,
  });
}
if (typeof WorkspaceTabs !== "undefined") WorkspaceTabs.init(workspaceContext);

// Existing CDP fixtures inspect state and call the preload API through these aliases.
// Application modules never consume them; initialization flows only through this bootstrap.
window.__gitPanelCtx = panelContext;
window.__dbPanelCtx = panelContext;
window.__tabsCtx = workspaceContext;

// 冒烟测试钩子：以 #smoke[:<urlencoded prompt>] 打开时自动发送一条消息
const SMOKE = location.hash.startsWith("#smoke");
const SMOKE_PROMPT = location.hash.startsWith("#smoke:")
  ? decodeURIComponent(location.hash.slice("#smoke:".length))
  : "只回复一个词：ok";

function renderSystemProxyButton() {
  const enabled = state.systemProxyEnabled === true;
  els.btnSystemProxy.classList.toggle("active", enabled);
  els.btnSystemProxy.setAttribute("aria-pressed", String(enabled));
  els.btnSystemProxy.textContent = enabled ? "已开启" : "已关闭";
  const detail = document.getElementById("general-proxy-detail");
  if (detail) detail.textContent = enabled
    ? `当前代理：${state.systemProxyUrl || "系统代理"}。更改后会重启智能体连接。`
    : "让模型请求使用本机系统代理，更改后会重启智能体连接。";
  const label = enabled
    ? `系统代理：开 · ${state.systemProxyUrl || ""}（点击关闭）`
    : "系统代理：关（点击开启）";
  els.btnSystemProxy.setAttribute("aria-label", label);
  els.btnSystemProxy.dataset.tip = label;
  if (typeof PiTooltip !== "undefined") PiTooltip.setText(els.btnSystemProxy, label);
}

els.btnSystemProxy.addEventListener("click", async () => {
  els.btnSystemProxy.disabled = true;
  try {
    const result = await api.setSystemProxy(!state.systemProxyEnabled);
    if (result && result.canceled) return;
    if (!result || !result.ok) throw new Error((result && result.error) || "系统代理切换失败");
    state.systemProxyEnabled = result.enabled === true;
    state.systemProxyUrl = result.url || null;
    renderSystemProxyButton();
    toast(state.systemProxyEnabled ? `已启用系统代理 ${state.systemProxyUrl || ""}，Agent 频道已重启` : "已关闭系统代理，Agent 频道已重启", "success");
  } catch (error) {
    showErrorToast("系统代理切换失败", String(error && error.message ? error.message : error));
  } finally {
    els.btnSystemProxy.disabled = false;
    renderSystemProxyButton();
  }
});

async function loadStartupAppearance(initial) {
  await initializeAppearance(initial);
  const background = initial && initial.background;
  if (!background || !background.enabled || !background.image) return;
  const response = await api.getAppearance();
  if (!response || !response.ok) {
    toast((response && response.error) || "背景图片加载失败", "error");
    return;
  }
  hydrateAppearance(response.appearance, { renderManager: false });
}

async function boot() {
  api.onEvent(handleEvent);
  renderThemePicker();
  updateSoundButton();
  const info = await api.init();
  state.systemProxyEnabled = info.systemProxyEnabled === true;
  state.systemProxyUrl = info.systemProxyUrl || null;
  renderSystemProxyButton();
  state.sessionStorageMigration = info.sessionStorageMigration || null;
  if (info.sessionStorageResult) {
    const migration = info.sessionStorageResult;
    toast(migration.ok ? migration.warning || `会话已迁移至 ${migration.target}` : `会话迁移失败：${migration.error}`, migration.ok && !migration.warning ? "success" : "error", 9000);
  }
  // 启动阶段发现的降级（例如 Pi 运行时补丁未生效）：主进程只能写日志，用户可见提示在这里补。
  for (const warning of info.startupWarnings || []) toast(warning, "error", 12000);
  state.agentKernel = info.agentKernel || { id: "pi", path: "" };
  if (typeof KernelSwitch !== "undefined") KernelSwitch.render();
  const appearanceReady = loadStartupAppearance(info.appearance);
  if (state.agentKernel.id === "pi" && !info.piFound) {
    await appearanceReady;
    bootError(
      "找不到 pi CLI。\n\n请先全局安装：\n  npm i -g @earendil-works/pi-coding-agent\n\n然后重新打开 PI Desktop。"
    );
    return;
  }
  if (state.agentKernel.id !== "pi" && info.agentKernelStatus && !info.agentKernelStatus.available) {
    await appearanceReady;
    bootError(`${info.agentKernelStatus.error || "找不到当前 Agent 内核，请在供应商设置中配置 CLI 绝对路径"}\n\n若刚安装或修改过 CLI，请完全退出并重新启动 PI Desktop 或 IDE；仅重启内置终端标签不会刷新父进程 PATH。`);
    return;
  }
  state.emptyProjectCwd = info.emptyProjectCwd || null;
  state.projects = info.projects || [];
  state.pinnedProjects = new Set(info.pinnedProjects || []);
  // 频道、会话目录和背景大图继续并行加载；工作台本身无需等待它们。
  const startupConnectSeq = projectConnectSeq + 1;
  const sessionsReady = refreshSessions(false);
  const connectionReady = connectTo(info.cwd, sessionsReady);
  state.bootReady = true;
  els.boot.classList.add("hidden");
  performance.mark("pi-desktop-boot-ready");
  if (els.aboutOverlay.classList.contains("hidden")) els.input.focus();

  await connectionReady;
  await sessionsReady.catch(() => {});
  applyRestartRecovery(info.restartRecovery);
  // 小窗启动（#popout=nonce）时认领拆分出去的标签，否则恢复主窗口布局。
  if (typeof WorkspaceTabs !== "undefined" && !WorkspaceTabs.claimPopout()) {
    WorkspaceTabs.restore(projectConnectSeq === startupConnectSeq);
  }
  await appearanceReady;
  api.gitGetStatus().then((s) => {
    if (s && s.behind > 0) {
      gitStatus = s;
      renderUpdateChip();
    }
  });
  if (!SMOKE && !document.body.classList.contains("popout")) await maybeOpenReleaseNotes();
  if (SMOKE) {
    window.__piSmoke = { switchTo: (f) => switchToSession(f), connectTo: (cwd) => connectTo(cwd) };
    console.log("[smoke] connected, sending prompt");
    els.input.value = SMOKE_PROMPT;
    sendCurrentInput();
  }
}

boot().catch((error) => {
  bootError(`启动失败：${error && error.message ? error.message : error}\n\n请重新打开 PI Desktop。`);
});

// DEV_WORKBENCH_BEGIN
// 破限提示词开关（机制移植自 ZiChuanLan/pi-purge）：把 pi 自身的系统提示词换成 persona 文件。
// 与发布功能同一种存在方式：源码运行期有，打包时 removeDevelopmentWorkbench 删除 devtools/
// 并剥离本段，安装包里既没有按钮也没有 IPC。
const PURGE_MODE_LABELS = ["strict", "replace", "append"];
async function initPurgeSwitch() {
  const rows = document.querySelector("#general-agents .general-settings-rows");
  if (!rows || typeof api.getPurge !== "function") return;
  const initial = await api.getPurge();
  if (!initial || !initial.ok) return;

  const row = document.createElement("div");
  row.className = "general-settings-row";
  const label = document.createElement("div");
  const title = document.createElement("span");
  title.textContent = "破限提示词（开发）";
  const desc = document.createElement("p");
  label.append(title, desc);
  const control = document.createElement("div");
  control.className = "general-settings-control";
  const modeBtn = document.createElement("button");
  modeBtn.id = "btn-purge-mode";
  modeBtn.className = "btn";
  modeBtn.type = "button";
  const toggle = document.createElement("button");
  toggle.id = "btn-purge";
  toggle.className = "btn general-settings-toggle";
  toggle.type = "button";
  control.append(modeBtn, toggle);
  row.append(label, control);
  rows.append(row);

  let purge = { enabled: initial.enabled === true, mode: initial.mode, persona: initial.persona };
  const paint = () => {
    toggle.textContent = purge.enabled ? "已开启" : "已关闭";
    toggle.setAttribute("aria-pressed", String(purge.enabled));
    toggle.classList.toggle("active", purge.enabled);
    toggle.setAttribute("aria-label", purge.enabled ? "破限提示词：开" : "破限提示词：关");
    modeBtn.textContent = `模式：${purge.mode}`;
    modeBtn.disabled = !purge.enabled;
    desc.textContent = `把 pi 自身系统提示词换成 ${purge.persona || "（未设置）"}。strict 会一并丢掉 AGENTS.md、技能与桌面端内置规则；切换后重启智能体连接。`;
  };
  const apply = async (patch, done) => {
    toggle.disabled = true;
    modeBtn.disabled = true;
    try {
      const result = await api.setPurge(patch);
      if (result && result.canceled) return;
      if (!result || !result.ok) throw new Error((result && result.error) || "破限开关切换失败");
      purge = { enabled: result.enabled === true, mode: result.mode, persona: result.persona };
      paint();
      toast(`${done}，Agent 频道已重启`, "success");
    } catch (error) {
      showErrorToast("破限开关切换失败", String(error && error.message ? error.message : error));
    } finally {
      toggle.disabled = false;
      modeBtn.disabled = !purge.enabled;
    }
  };

  toggle.addEventListener("click", () => apply({ enabled: !purge.enabled }, purge.enabled ? "已关闭破限提示词" : "已开启破限提示词"));
  modeBtn.addEventListener("click", () => {
    const next = PURGE_MODE_LABELS[(PURGE_MODE_LABELS.indexOf(purge.mode) + 1) % PURGE_MODE_LABELS.length];
    apply({ mode: next }, `破限模式已切换为 ${next}`);
  });

  paint();
}
initPurgeSwitch().catch((error) => showErrorToast("破限开关初始化失败", String(error && error.message ? error.message : error)));
// DEV_WORKBENCH_END
