"use strict";

const panelContext = { api, state, els, toast, confirmDialog, showErrorToast, showErrorDetail, startAgentTask };
const workspaceContext = {
  api,
  state,
  els,
  toast,
  switchToSession,
  newSession: () => els.btnNewSession.click(),
  openGitTabPicker,
  projectName,
};

GitPanel.init(panelContext);
DbPanel.init(panelContext);
UsagePanel.init({ api, state, els, toast, confirmDialog, showErrorToast });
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

async function boot() {
  api.onEvent(handleEvent);
  renderThemePicker();
  updateSoundButton();
  api.gitGetStatus().then((s) => {
    if (s && s.behind > 0) {
      gitStatus = s;
      renderUpdateChip();
    }
  });
  const info = await api.init();
  await initializeAppearance(info.appearance);
  if (!info.piFound) {
    bootError(
      "找不到 pi CLI。\n\n请先全局安装：\n  npm i -g @earendil-works/pi-coding-agent\n\n然后重新打开 PI Desktop。"
    );
    return;
  }
  state.emptyProjectCwd = info.emptyProjectCwd || null;
  state.projects = info.projects || [];
  state.pinnedProjects = new Set(info.pinnedProjects || []);
  renderProjects();
  await connectTo(info.cwd);
  state.bootReady = true;
  WorkspaceTabs.restore();
  els.boot.classList.add("hidden");
  if (!SMOKE) await maybeOpenReleaseNotes();
  if (els.aboutOverlay.classList.contains("hidden")) els.input.focus();
  if (SMOKE) {
    window.__piSmoke = { switchTo: (f) => switchToSession(f), connectTo: (cwd) => connectTo(cwd) };
    console.log("[smoke] connected, sending prompt");
    els.input.value = SMOKE_PROMPT;
    sendCurrentInput();
  }
}

boot();
