"use strict";

// DEV_WORKBENCH_BEGIN
if (window.piDevtools) {
  const workbenchScript = document.createElement("script");
  workbenchScript.src = "../../devtools/panel.js";
  workbenchScript.onerror = () => console.error("开发者工作台加载失败，请检查 devtools/ 是否完整");
  document.head.appendChild(workbenchScript);
}
// DEV_WORKBENCH_END

// 首屏脚本由 renderer-script-manifest.js 按序全部加载，这里直接引用它们的全局；
// 只有真正按需加载的模块（如终端面板）才需要判断是否已就绪。
const panelContext = { api, state, els, toast, confirmDialog, showErrorToast, showErrorDetail, startAgentTask };
const workspaceContext = {
  api,
  state,
  els,
  toast,
  confirmDialog,
  switchToSession,
  newSession: () => (els.btnNewChat || els.btnNewSession).click(),
  openGitTabPicker,
  projectName,
  onSessionTabClosed,
  cleanupSessionNow,
};

GitPanel.init(panelContext);
DbPanel.init(panelContext);
SshWorkspace.init(panelContext);
TerminalWorkspace.init(panelContext);
EditorPanel.init(panelContext);
UsagePanel.init({ api, state, els, toast, confirmDialog, showErrorToast });
const artifactContext = {
  api, state, toast, confirmDialog, showErrorToast, projectName, openSession: openSessionFromNotification,
  askAgent: (text, options) => ArtifactDock.askAgent(text, options),
};
PlanMode.init();
Worktrees.init();
IntelligentUI.init(artifactContext);
GenUI.init(artifactContext);
ArtifactsPanel.init(artifactContext);
ArtifactDock.init(artifactContext);
FilePreviewDock.init(artifactContext);
if (typeof TerminalPanel !== "undefined") TerminalPanel.init({ api, state, els, toast, showErrorToast });
{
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
WorkspaceTabs.init(workspaceContext);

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
  PiTooltip.setText(els.btnSystemProxy, label);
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
    showErrorToast("系统代理切换失败", errorText(error));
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
  updateSoundButton();
  const info = await api.init();
  state.kernels.mode = info.kernelMode || "auto";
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
  const appearanceReady = loadStartupAppearance(info.appearance);
  if (!info.piFound && !info.packaged) {
    await appearanceReady;
    bootError(
      "缺少项目内的 Pi 组件。请在开发目录运行 pnpm start 重新准备运行环境。"
    );
    return;
  }
  state.emptyProjectCwd = info.emptyProjectCwd || null;
  VisualAnswers.setMode(info.intelligentUi);
  state.projects = info.projects || [];
  state.pinnedProjects = new Set(info.pinnedProjects || []);
  state.autoPin = info.autoPin === true;
  state.fullAccess = info.fullAccess === true;
  if (typeof renderSidebarOptionsState === "function") renderSidebarOptionsState();
  if (Array.isArray(info.initialModels) && info.initialModels.length) {
    state.models = info.initialModels;
  }
  if (info.initialProviderNames && typeof info.initialProviderNames === "object") {
    state.providerNames = { ...info.initialProviderNames };
  }
  if (info.initialProviderMeta && typeof info.initialProviderMeta === "object") {
    state.providerMeta = { ...info.initialProviderMeta };
  }
  if (Array.isArray(info.initialThinkingLevels) && info.initialThinkingLevels.length) {
    state.thinkingLevels = info.initialThinkingLevels;
  }
  if (info.initialModel) {
    state.preferredModel = info.initialModel;
  }
  if (typeof info.initialThinkingLevel === "string" && info.initialThinkingLevel) {
    state.preferredThinkingLevel = info.initialThinkingLevel;
  }
  if (info.initialModel && !state.session) {
    state.session = {
      sessionFile: null,
      sessionName: null,
      model: info.initialModel,
      thinkingLevel: state.preferredThinkingLevel || "off",
      isStreaming: false,
    };
  }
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
  if (!WorkspaceTabs.claimPopout()) {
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
  const help = "启动未完成。请关闭并重新打开 PI Desktop，若仍无法启动，请用最新安装包覆盖安装。";
  if (els.boot.classList.contains("hidden")) showErrorToast(help, errorText(error));
  else bootError(help);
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
      showErrorToast("破限开关切换失败", errorText(error));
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

// metis-reverse 逆向 MCP 开关：开启后每个 pi 会话按需注册 metis-reverse 服务（可选附带它的技能）。
// 与破限开关一样只在源码运行期存在，打包时随本段一起剥离。
async function initMetisSwitch() {
  const rows = document.querySelector("#general-agents .general-settings-rows");
  if (!rows || typeof api.getMetis !== "function") return;
  const initial = await api.getMetis();
  if (!initial || !initial.ok) return;

  const row = document.createElement("div");
  row.className = "general-settings-row";
  const label = document.createElement("div");
  const title = document.createElement("span");
  title.textContent = "metis-reverse 逆向 MCP（开发）";
  const desc = document.createElement("p");
  label.append(title, desc);
  const control = document.createElement("div");
  control.className = "general-settings-control";
  control.style.flexWrap = "wrap";
  const button = (id, text) => {
    const element = document.createElement("button");
    element.id = id;
    element.className = "btn";
    element.type = "button";
    if (text) element.textContent = text;
    return element;
  };
  const dirBtn = button("btn-metis-root", "目录…");
  const installBtn = button("btn-metis-install");
  const skillBtn = button("btn-metis-skill");
  const toggle = button("btn-metis");
  toggle.classList.add("general-settings-toggle");
  control.append(dirBtn, installBtn, skillBtn, toggle);
  row.append(label, control);
  rows.append(row);

  let metis = initial;
  let busy = false;
  const paint = () => {
    toggle.textContent = metis.enabled ? "已开启" : "已关闭";
    toggle.setAttribute("aria-pressed", String(metis.enabled));
    toggle.classList.toggle("active", metis.enabled);
    toggle.setAttribute("aria-label", metis.enabled ? "metis-reverse：开" : "metis-reverse：关");
    skillBtn.textContent = `技能：${metis.skill ? "开" : "关"}`;
    skillBtn.title = "附带 metis-reverse 自带的 SKILL.md。它的规则很强势（要求一律走 MCP），关掉则只保留工具";
    installBtn.textContent = metis.installing ? "安装中…" : metis.ready ? "重新同步" : metis.cloned ? "安装依赖" : "安装";
    installBtn.title = metis.cloned ? "按 uv.lock 重新安装依赖（不会 git pull）" : "git clone --depth 1 到该目录，再执行 uv sync（约 700 MB）";
    for (const element of [dirBtn, installBtn, skillBtn, toggle]) element.disabled = busy || metis.installing;
    desc.textContent = metis.installing ? `正在获取并安装依赖，首次需要几分钟：${metis.root}`
      : !metis.cloned ? `未安装。点“安装”会获取到 ${metis.root}；需要 git 与 uv。`
      : !metis.ready ? `仓库在 ${metis.root}，依赖尚未安装。`
      : `仓库：${metis.root}。开启后 pi 会话可按需加载它的 31 个逆向工具；不写 mcp.json，切换后重启智能体连接。`;
  };
  const apply = async (call, done, restart) => {
    busy = true;
    paint();
    try {
      const result = await call();
      if (result) metis = result;
      if (!result || result.canceled) return;
      if (!result.ok) throw new Error(result.error || "metis-reverse 设置失败");
      if (done) toast(restart && metis.enabled ? `${done}，Agent 频道已重启` : done, "success");
    } catch (error) {
      metis = { ...metis, installing: false };
      showErrorToast("metis-reverse 设置失败", errorText(error));
    } finally {
      busy = false;
      paint();
    }
  };

  toggle.addEventListener("click", () => {
    const enabled = !metis.enabled;
    apply(() => api.setMetis({ enabled }), enabled ? "已开启 metis-reverse" : "已关闭 metis-reverse，Agent 频道已重启", enabled);
  });
  skillBtn.addEventListener("click", () => apply(() => api.setMetis({ skill: !metis.skill }), `metis-reverse 技能已${metis.skill ? "关闭" : "开启"}`, true));
  dirBtn.addEventListener("click", () => apply(() => api.chooseMetisRoot(), "metis-reverse 目录已更新", true));
  installBtn.addEventListener("click", () => {
    metis = { ...metis, installing: true };
    apply(() => api.installMetis(), "metis-reverse 已安装，可以开启");
  });

  paint();
}

// 工作台 Seep MCP 交给模型：仓库与 Python 在开发者工作台里配置，这里只开关 pi 会话是否注册它。
async function initSeepAgentSwitch() {
  const rows = document.querySelector("#general-agents .general-settings-rows");
  if (!rows || typeof api.getSeepAgent !== "function") return;
  const initial = await api.getSeepAgent();
  if (!initial || !initial.ok) return;

  const row = document.createElement("div");
  row.className = "general-settings-row";
  const label = document.createElement("div");
  const title = document.createElement("span");
  title.textContent = "Seep 交给模型（开发）";
  const desc = document.createElement("p");
  label.append(title, desc);
  const control = document.createElement("div");
  control.className = "general-settings-control";
  const toggle = document.createElement("button");
  toggle.id = "btn-seep-agent";
  toggle.className = "btn general-settings-toggle";
  toggle.type = "button";
  control.append(toggle);
  row.append(label, control);
  rows.append(row);

  let seep = initial;
  const paint = () => {
    toggle.textContent = seep.enabled ? "已开启" : "已关闭";
    toggle.setAttribute("aria-pressed", String(seep.enabled));
    toggle.classList.toggle("active", seep.enabled);
    toggle.setAttribute("aria-label", seep.enabled ? "Seep 交给模型：开" : "Seep 交给模型：关");
    desc.textContent = seep.mcpAvailable
      ? `把工作台连接的 Seep-Reverse-Lab（${seep.root}，Python：${seep.python}）注册进 pi 会话，模型按需求自动调用；切换后重启智能体连接。`
      : "还没有可用的 Seep 仓库，先在开发者工作台“Seep 工具 → 连接设置”里获取或选择。";
  };
  toggle.addEventListener("click", async () => {
    const enabled = !seep.enabled;
    toggle.disabled = true;
    try {
      const result = await api.setSeepAgent({ enabled });
      if (result) seep = result;
      if (!result || result.canceled) return;
      if (!result.ok) throw new Error(result.error || "Seep 开关切换失败");
      toast(`${enabled ? "已把 Seep 交给模型" : "已收回 Seep"}，Agent 频道已重启`, "success");
    } catch (error) {
      showErrorToast("Seep 开关切换失败", errorText(error));
    } finally {
      toggle.disabled = false;
      paint();
    }
  });

  paint();
}
initPurgeSwitch()
  .catch((error) => showErrorToast("破限开关初始化失败", errorText(error)))
  .then(() => initMetisSwitch())
  .catch((error) => showErrorToast("metis-reverse 开关初始化失败", errorText(error)))
  .then(() => initSeepAgentSwitch())
  .catch((error) => showErrorToast("Seep 开关初始化失败", errorText(error)));
// DEV_WORKBENCH_END
