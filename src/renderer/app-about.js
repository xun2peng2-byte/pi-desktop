// 关于窗口展示应用与内核版本、检查更新，并处理重启和窗口快捷操作。
"use strict";

let aboutInfo = null; // versionInfo 缓存
let aboutChecking = false;
let aboutPiUpdating = false;
let aboutCheckResult = null; // { git: {...}|{error}, pi: {...}|{error}, at }
let aboutView = "info"; // info | history | whats-new

/** 打开版本窗口，首次展示时异步读取本机版本。 */
function openAboutDialog() {
  aboutView = "info";
  pendingSeenReleaseVersion = "";
  els.aboutOverlay.classList.remove("hidden");
  renderAboutDialog();
  if (!aboutInfo) {
    api.versionInfo().then((info) => {
      aboutInfo = info;
      if (!els.aboutOverlay.classList.contains("hidden")) renderAboutDialog();
    });
  }
}

/** 内核未在更新时关闭关于窗口，并记录已读的更新说明。 */
function closeAboutDialog() {
  if (aboutPiUpdating) return;
  rememberCurrentRelease();
  aboutView = "info";
  aboutReleaseEntries = [];
  els.aboutOverlay.classList.add("hidden");
  els.input.focus();
}

els.btnAbout.addEventListener("click", openAboutDialog);
els.aboutOverlay.addEventListener("click", (e) => {
  if (e.target === els.aboutOverlay) closeAboutDialog();
});

/** 返回当前 Pi 内核、兼容性检查及验收按钮。 */
function aboutRuntimeMarkup(pi) {
  let html = "";
  if (pi) {
    html +=
      `<div class="about-row"><span>pi CLI</span>` +
      `<span class="mono">${pi.version ? "v" + escapeHtml(pi.version) : "未知"}` +
      (pi.source ? `<span class="about-src">${escapeHtml(pi.source)}</span>` : "") +
      `</span></div>`;
    html += `<div class="about-row"><span>Pi 验收基线</span><span class="mono">${escapeHtml(pi.supportedVersion || "未知")}</span></div>`;
    html += `<div class="about-row"><span>兼容检查</span><span>${pi.compatibility?.verified ? "已通过候选检查" : "待验证（不自动追 latest）"}</span></div>`;
    if (!pi.compatibility?.verified) html += '<button class="btn" id="about-pi-verify">验证当前 Pi（需所有会话空闲）</button>';
  } else {
    html += `<div class="about-row"><span>pi CLI</span><span class="about-src-warn">未找到</span></div>`;
  }
  return html;
}

/** 返回当前版本和内核运行环境的 HTML。 */
function aboutVersionMarkup() {
  const v = aboutInfo;
  let html =
    `<button class="ui-dialog-close about-close-x" type="button" id="about-close" aria-label="关闭">${DIALOG_CLOSE_ICON}</button>` +
    `<div class="about-head">` +
    `<div class="about-logo">π</div>` +
    `<div class="about-name">PI Desktop</div>` +
    `<div class="about-version">${v ? "v" + escapeHtml(v.appVersion) : "…"}</div>` +
    `</div>`;

  if (v) {
    html += `<div class="about-rows">`;
    html += `<div class="about-row"><span>Electron</span><span class="mono">${escapeHtml(v.electron || "?")}</span></div>`;
    html += `<div class="about-row"><span>Node</span><span class="mono">${escapeHtml(v.node || "?")}</span></div>`;
    html += `<div class="about-row"><span>Chromium</span><span class="mono">${escapeHtml(v.chrome || "?")}</span></div>`;
    html += aboutRuntimeMarkup(v.pi);
    html += `</div>`;
  }
  return html;
}

/** 返回应用更新检查结果，GitHub Mac 安装包跳转至下载说明。 */
function aboutAppUpdateMarkup(r) {
  let html = "";
  // 应用（git / http 绿色版）
  if (r.git && r.git.behind > 0) {
    const appUpdateText =
      r.git.mode === "http"
        ? `⬆ 应用有新版本 <b>v${escapeHtml(r.git.latestVersion || "?")}</b>（当前 v${escapeHtml(r.git.currentVersion || "?")}）`
        : `⬆ 应用有 <b>${r.git.behind}</b> 个新提交（main）`;
    html +=
      `<div class="about-check-row has-update">` +
      `<span>${appUpdateText}</span>` +
      `<button class="btn" id="about-goto-update">${isMacInstaller(r.git) ? "查看下载" : "去更新"}</button></div>`;
  } else if (r.git && r.git.error) {
    html += `<div class="about-check-row dim"><span>应用更新检查失败：${escapeHtml(r.git.error)}</span></div>`;
  } else {
    html += `<div class="about-check-row ok"><span>✓ 应用已是最新</span></div>`;
  }
  return html;
}

/** 返回 Pi 版本检查、安装结果及对应操作。 */
function aboutPiUpdateMarkup(r) {
  let html = "";
  if (!r.pi) return html;
  if (r.pi.error) {
    html += `<div class="about-check-row dim"><span>pi 更新检查失败：${escapeHtml(r.pi.error)}</span></div>`;
  } else if (r.pi.hasUpdate) {
    html +=
      `<div class="about-check-row has-update">` +
      `<span>⬆ pi 有新版本 <b>v${escapeHtml(r.pi.latest)}</b>（当前 v${escapeHtml(r.pi.current || "?")}）</span>` +
      (r.pi.canInstall ? `<button class="btn" id="about-pi-update">安装验收版 ${escapeHtml(r.pi.supportedVersion)}</button>` : '<span>未验收新版本不自动安装</span>') + `</div>`;
  } else if (r.pi.updated) {
    html +=
      `<div class="about-check-row has-update">` +
      `<span>✓ pi 已更新到 <b>v${escapeHtml(r.pi.version)}</b>，重启应用后完全生效</span>` +
      `<button class="btn" id="about-relaunch">立即重启</button></div>`;
  } else {
    html += `<div class="about-check-row ok"><span>✓ pi 已是最新（v${escapeHtml(r.pi.current || r.pi.latest || "?")}）</span></div>`;
  }
  return html;
}

/** 更新关于窗口和版本历史，并绑定本次显示的检查、安装与重启按钮。 */
function renderAboutDialog() {
  const m = els.aboutModal;
  const releaseView = aboutView === "history" || aboutView === "whats-new";
  m.classList.toggle("release-notes-modal", releaseView);

  if (releaseView) return renderReleaseDialog();
  let html = aboutVersionMarkup();
  // 检查更新区域
  html += `<div class="about-check">`;
  if (aboutPiUpdating) {
    html += `<div class="pv-loading" style="padding:8px 0"><span class="spinner"></span><span>正在更新 pi…</span></div>`;
  } else if (aboutChecking) {
    html += `<div class="pv-loading" style="padding:8px 0"><span class="spinner"></span><span>正在检查更新…</span></div>`;
  } else if (aboutCheckResult) {
    const r = aboutCheckResult;
    html += `<div class="about-check-results">`;
    html += aboutAppUpdateMarkup(r) + aboutPiUpdateMarkup(r);
    html += `</div>`;
    html += `<div class="about-check-at">检查时间：${new Date(r.at).toLocaleTimeString("zh-CN")}</div>`;
  }
  html += `</div>`;

  html +=
    `<div class="modal-buttons">` +
    `<button class="btn about-history-btn" id="about-history">历史版本更新说明</button>` +
    `<button class="btn btn-send" id="about-check" ${aboutChecking || aboutPiUpdating ? "disabled" : ""}>检查更新</button>` +
    `</div>`;
  m.innerHTML = html;

  bindAboutActions();
}

/** 为刚渲染的关于窗口绑定操作，动态按钮仅在对应检查结果下存在。 */
function bindAboutActions() {
  const m = els.aboutModal;
  m.querySelector("#about-close").addEventListener("click", closeAboutDialog);
  m.querySelector("#about-history").addEventListener("click", openReleaseHistory);
  m.querySelector("#about-check").addEventListener("click", runAboutCheck);
  const gotoBtn = m.querySelector("#about-goto-update");
  if (gotoBtn) {
    gotoBtn.addEventListener("click", () => {
      closeAboutDialog();
      openUpdateDialog();
    });
  }
  const piUpdateBtn = m.querySelector("#about-pi-update");
  if (piUpdateBtn) piUpdateBtn.addEventListener("click", runPiUpdate);
  m.querySelector("#about-pi-verify")?.addEventListener("click", runPiUpdate);
  const relaunchBtn = m.querySelector("#about-relaunch");
  if (relaunchBtn) {
    relaunchBtn.addEventListener("click", () => requestAppRelaunch(600));
  }
}

/** 主动检查更新：git（应用）+ pi 版本，并行 */
async function runAboutCheck() {
  if (aboutChecking) return;
  aboutChecking = true;
  aboutCheckResult = null;
  renderAboutDialog();
  const [gitRes, piRes] = await Promise.all([
    api.gitCheckUpdates().catch((e) => ({ error: errorText(e) })),
    api.piCheckUpdate().then(
      (r) => (r && r.ok ? r : { error: (r && r.error) || "检查失败" }),
      (e) => ({ error: errorText(e) })
    ),
  ]);
  gitStatus = gitRes;
  renderUpdateChip();
  aboutCheckResult = { git: gitRes, pi: piRes, at: Date.now() };
  aboutChecking = false;
  renderAboutDialog();
}

/** 立即更新 pi（装到 vendor/pi，主进程热重启空闲频道） */
async function runPiUpdate() {
  if (aboutPiUpdating) return;
  aboutPiUpdating = true;
  renderAboutDialog();
  const res = await api.piUpdate();
  aboutPiUpdating = false;
  if (!res || !res.ok) {
    showErrorToast((res && res.error) || "pi 更新失败", null);
    renderAboutDialog();
    return;
  }
  aboutCheckResult = {
    ...(aboutCheckResult || {}),
    pi: res.updated ? { updated: true, version: res.version } : { current: res.version, latest: res.version, hasUpdate: false },
    at: Date.now(),
  };
  aboutInfo = await api.versionInfo();
  if (res.updated) {
    toast(`pi 已更新到 v${res.version}`, "info", 4000);
  } else {
    toast(res.verified ? "当前 Pi 已通过兼容检查" : "pi 已是验收版本", "info", 3000);
  }
  renderAboutDialog();
}

// ---------------------------------------------------------------------------
// 窗口控制 & 快捷键
// ---------------------------------------------------------------------------

let appRelaunchRequested = false;

/** 运行中的任务需确认后才按指定延迟重启，已由更新窗口确认时直接安排。 */
async function requestAppRelaunch(delay = 0, { skipConfirm = false } = {}) {
  if (appRelaunchRequested) return;
  if (!skipConfirm && typeof confirmDialog === "function") {
    const runningCount = state.runningSessions ? state.runningSessions.size : 0;
    const message = runningCount > 0
      ? `当前有 ${runningCount} 个会话正在运行，重启后会尝试自动恢复。确定立即重启 PI Desktop？`
      : "确定重新启动 PI Desktop？";
    const ok = await confirmDialog({ title: "重启应用", message, okText: "立即重启", danger: runningCount > 0 });
    if (!ok) return;
  }
  appRelaunchRequested = true;
  els.btnSettingsRelaunch.disabled = true;
  els.relaunchOverlay.classList.remove("hidden");
  setTimeout(async () => {
    try {
      await api.relaunch();
    } catch (err) {
      appRelaunchRequested = false;
      els.btnSettingsRelaunch.disabled = false;
      els.relaunchOverlay.classList.add("hidden");
      toast(`重启失败：${errorText(err)}`, "error", 5000);
    }
  }, Math.max(0, delay));
}

els.btnSettingsRelaunch.addEventListener("click", () => requestAppRelaunch());
els.winMin.addEventListener("click", () => api.minimize());
els.winMax.addEventListener("click", () => api.maximize());
els.winClose.addEventListener("click", () => api.closeWindow());

// 界面缩放：主进程改 webContents 缩放并写进配置，主窗口与小窗共用同一倍率。
Shortcuts.register({ keys: "Ctrl+=", group: "界面", desc: "放大界面", run: () => api.zoomUi("in") });
Shortcuts.register({ keys: "Ctrl+Shift+=", run: () => api.zoomUi("in") }); // 不进速查面板：部分键盘要按 Shift 才出「+」
Shortcuts.register({ keys: "Ctrl+-", group: "界面", desc: "缩小界面", run: () => api.zoomUi("out") });
Shortcuts.register({ keys: "Ctrl+0", group: "界面", desc: "重置界面缩放", run: () => api.zoomUi("reset") });
// macOS 由系统按「双击窗口标题栏」偏好处理拖拽区双击，渲染层不再重复切换。
// 拖动区包括左栏品牌行、全局顶部拖动条、会话头部与右侧停靠栏头部：
// 只有双击空白处才最大化，双击标题输入框、按钮不受影响。
if (!PiPlatform.isMac) {
  const dragRegions = [
    { el: els.titlebarDrag },
    { el: document.getElementById("window-drag-bar") },
    { el: document.getElementById("topbar") },
    { el: document.querySelector(".session-inspector-head") },
    { el: document.getElementById("artifact-dock"), scope: ".av-bar" },
    { el: document.getElementById("terminal-workspace-panel"), scope: ".tw-topbar" },
    { el: document.getElementById("editor-panel"), scope: ".ui-panel-head" },
  ];
  for (const { el, scope } of dragRegions) {
    el?.addEventListener("dblclick", (event) => {
      if (scope && !event.target.closest(scope)) return;
      if (event.target.closest("button, input, a, .picker-anchor, .av-actions, .tw-profile-menu")) return;
      api.maximize();
    });
  }
}
if (api.onFullscreenChange) {
  api.onFullscreenChange((fullscreen) => { document.documentElement.dataset.fullscreen = String(fullscreen); });
}
