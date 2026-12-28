"use strict";

// ---------------------------------------------------------------------------
// 应用自更新：main 分支远端推送 → 顶栏 chip → 一键拉取并重启
// ---------------------------------------------------------------------------

let gitStatus = null; // { isRepo, behind, ahead, commits, branch, upstream, error, checkedAt }
let updateRunning = false;
let updateDone = null; // 成功后的步骤日志
let updateFailed = null; // { error, detail, steps }
let updateProgress = null;

function updateByteLabel(bytes) {
  if (bytes < 1024) return bytes + " B";
  if (bytes < 1048576) return (bytes / 1024).toFixed(1) + " KB";
  return (bytes / 1048576).toFixed(2) + " MB";
}

function paintUpdateProgress() {
  const m = els.updateModal;
  const bar = m.querySelector("#upd-progress");
  if (!bar || !updateProgress) return;
  const { phase, done, total, speed } = updateProgress;
  const title = {
    download: gitStatus?.packageType === "app-delta" ? "正在下载增量包" : "正在下载更新包",
    "download-base": "正在补下载基准包",
    verify: "正在校验更新包",
    extract: "正在解压更新包",
    cache: "正在检查本地基准包",
    "verify-base": "正在校验基准包",
    "extract-base": "正在解压基准包",
    assemble: "正在校验并复用本地文件",
    runtime: "正在检查应用运行环境",
    prepare: "正在准备重启",
  }[phase] || "正在准备更新";
  m.querySelector("#upd-phase").textContent = title;
  bar.setAttribute("aria-label", title);
  const percent = m.querySelector("#upd-percent");
  const detail = m.querySelector("#upd-amount");
  const rate = m.querySelector("#upd-rate");
  rate.textContent = speed ? updateByteLabel(speed) + "/s" : "";
  if (total > 0) {
    bar.max = total;
    bar.value = done;
    percent.textContent = Math.floor(done * 100 / total) + "%";
    detail.textContent = phase === "assemble"
      ? done.toLocaleString() + " / " + total.toLocaleString() + " 个文件"
      : updateByteLabel(done) + " / " + updateByteLabel(total);
  } else {
    bar.removeAttribute("value");
    percent.textContent = "";
    detail.textContent = "准备就绪后将自动重启";
  }
}

api.onUpdateProgress((progress) => {
  if (!updateRunning) return;
  updateProgress = progress;
  paintUpdateProgress();
});

function renderUpdateChip() {
  const behind = gitStatus && gitStatus.behind > 0 ? gitStatus.behind : 0;
  els.updateChip.classList.toggle("hidden", behind === 0);
  if (behind > 0) {
    els.updateChipLabel.textContent = behind > 99 ? "99+" : String(behind);
    PiTooltip.setText(
      els.updateChip,
      gitStatus.mode === "http"
        ? `有新版本 v${gitStatus.latestVersion || ""}，点击查看更新`
        : `main 分支有 ${behind} 个新提交，点击查看更新`
    );
  }
}

api.onGitStatus((status) => {
  gitStatus = status;
  renderUpdateChip();
  if (!els.updateOverlay.classList.contains("hidden") && !updateRunning && !updateDone) {
    renderUpdateDialog();
  }
});

api.onGitUpdateToast((status) => {
  const el = document.createElement("div");
  el.className = "toast info";
  el.textContent =
    status.mode === "http"
      ? `PI Desktop 有新版本 v${status.latestVersion || ""} `
      : `PI Desktop 有更新：main 分支新增 ${status.behind} 个提交 `;
  const link = document.createElement("button");
  link.className = "toast-detail-link";
  link.textContent = "查看并更新";
  link.addEventListener("click", (event) => {
    event.stopPropagation();
    NotificationCenter.dismiss(el);
    openUpdateDialog();
  });
  el.appendChild(link);
  NotificationCenter.mount(el, { ms: 15000 });
});

function openUpdateDialog() {
  els.updateOverlay.classList.remove("hidden");
  renderUpdateDialog();
  // 打开时静默刷新一次状态（手动检查不触发 toast）
  api.gitCheckUpdates().then((status) => {
    gitStatus = status;
    renderUpdateChip();
    if (!updateRunning && !updateDone && !updateFailed) renderUpdateDialog();
  });
}

function closeUpdateDialog() {
  if (updateRunning) return; // 更新中不允许关闭（避免状态错乱）
  els.updateOverlay.classList.add("hidden");
  if (!updateRunning && !updateDone) updateFailed = null;
  els.input.focus();
}

els.updateChip.addEventListener("click", openUpdateDialog);
els.updateOverlay.addEventListener("click", (e) => {
  if (e.target === els.updateOverlay) closeUpdateDialog();
});

const DIALOG_CLOSE_ICON = '<svg viewBox="0 0 16 16"><path d="M4 4l8 8M12 4l-8 8"/></svg>';

/** 弹窗头：标题 + 右上角 ×（统一关闭入口，底栏不再放「关闭」） */
function dialogHead(title, closeId, extraClass = "") {
  return `<div class="ui-dialog-row-head${extraClass ? ` ${extraClass}` : ""}"><h3>${title}</h3>` +
    `<button class="ui-dialog-close" type="button" id="${closeId}" aria-label="关闭">${DIALOG_CLOSE_ICON}</button></div>`;
}

function renderUpdateDialog() {
  const m = els.updateModal;
  const s = gitStatus;

  // ---- 更新完成：等待重启 ----
  if (updateDone) {
    m.innerHTML =
      (updateDone.http
        ? `<h3>更新已准备好</h3><div class="modal-message">应用即将退出，完成文件替换后自动重新打开。</div>`
        : `<h3>更新完成</h3><div class="modal-message">代码已更新到最新，应用即将重启。</div>`) +
      `<div class="upd-steps">${updateDone.steps.map((t) => `<div>✓ ${escapeHtml(t)}</div>`).join("")}</div>` +
      (updateDone.stashed && updateDone.stashRestored === false
        ? `<div class="upd-warn">注意：本地改动恢复时发生冲突，已保留在 stash 中。重启后在终端执行 <span class="mono">git stash pop</span> 手动恢复。</div>`
        : "");
    return;
  }

  // ---- 更新中 ----
  if (updateRunning) {
    if (s?.mode === "http") {
      m.innerHTML = `<div class="upd-progress-heading"><h3>正在更新 PI Desktop</h3>` +
        `<span class="upd-badge">v${escapeHtml(s.latestVersion)}</span></div>` +
        `<div class="upd-progress-row"><span id="upd-phase" role="status"></span><strong id="upd-percent"></strong></div>` +
        `<progress id="upd-progress"></progress>` +
        `<div class="upd-progress-row upd-progress-detail"><span id="upd-amount"></span><span id="upd-rate"></span></div>`;
      paintUpdateProgress();
      return;
    }
    m.innerHTML =
      `<h3>正在更新</h3>` +
      `<div class="pv-loading"><span class="spinner"></span><span>拉取最新代码中…</span></div>`;
    return;
  }

  // ---- 更新失败 ----
  if (updateFailed) {
    m.innerHTML =
      dialogHead("更新失败", "upd-close") +
      `<div class="modal-message">${escapeHtml(updateFailed.error)}</div>` +
      (updateFailed.steps && updateFailed.steps.length
        ? `<div class="upd-steps">${updateFailed.steps.map((t) => `<div>${escapeHtml(t)}</div>`).join("")}</div>`
        : "") +
      (updateFailed.detail
        ? `<pre class="err-detail-pre" style="max-height:24vh">${escapeHtml(updateFailed.detail)}</pre>`
        : "") +
      `<div class="modal-buttons">` +
      `<button class="btn btn-send" id="upd-retry">重试</button>` +
      `</div>`;
    m.querySelector("#upd-close").addEventListener("click", closeUpdateDialog);
    m.querySelector("#upd-retry").addEventListener("click", () => {
      updateFailed = null;
      performUpdate();
    });
    return;
  }

  // ---- 正常状态展示 ----
  if (!s) {
    m.innerHTML = dialogHead("应用更新", "upd-close") + `<div class="pv-loading"><span class="spinner"></span><span>正在检查更新…</span></div>`;
    m.querySelector("#upd-close").addEventListener("click", closeUpdateDialog);
    return;
  }
  let html = dialogHead("应用更新", "upd-close");
  if (s.mode === "http") {
    // 绿色版（打包后）：latest.json 清单 + zip 增量包
    if (s.error) {
      html +=
        `<div class="modal-message">检查更新失败：${escapeHtml(s.error)}</div>` +
        (s.detail ? `<pre class="err-detail-pre" style="max-height:20vh">${escapeHtml(s.detail)}</pre>` : "");
    } else if (s.behind > 0) {
      html +=
        `<div class="upd-summary"><span class="upd-badge">新版本 v${escapeHtml(s.latestVersion)}</span>` +
        `<span class="upd-branch mono">当前 v${escapeHtml(s.currentVersion || "?")}</span></div>`;
      if (s.notes) html += `<div class="modal-message" style="white-space:pre-wrap">${escapeHtml(s.notes)}</div>`;
      const download = s.packageType === "app-delta"
        ? `增量更新约 ${(s.size / 1048576).toFixed(2)} MB。若本机文件不匹配，将先查找缓存，必要时补下载基准包。`
        : "将下载更新包。";
      html += `<div class="modal-message" style="margin:8px 0 0">${download}更新完成后自动重启。</div>`;
    } else {
      html += `<div class="modal-message">已是最新版本（v${escapeHtml(s.currentVersion || "?")}）。</div>`;
    }
  } else if (!s.isRepo) {
    html += `<div class="modal-message">当前安装不是 git 仓库，无法自动更新。${escapeHtml(s.error || "")}</div>`;
  } else if (s.error) {
    html +=
      `<div class="modal-message">检查更新失败：${escapeHtml(s.error)}</div>` +
      (s.detail ? `<pre class="err-detail-pre" style="max-height:20vh">${escapeHtml(s.detail)}</pre>` : "");
  } else if (s.behind > 0) {
    html +=
      `<div class="upd-summary"><span class="upd-badge">${s.behind} 个新提交</span>` +
      `<span class="upd-branch mono">${escapeHtml(s.branch || "main")} → ${escapeHtml(s.upstream || "origin/main")}</span></div>`;
    html += `<div class="upd-commits">`;
    for (const c of s.commits) {
      html +=
        `<div class="upd-commit"><span class="upd-commit-hash mono">${escapeHtml(c.hash)}</span>` +
        `<span class="upd-commit-msg" data-tip="${escapeHtml(c.subject)}">${escapeHtml(c.subject)}</span>` +
        `<span class="upd-commit-meta">${escapeHtml(c.author)} · ${escapeHtml(c.ago)}</span></div>`;
    }
    html += `</div>`;
    if (s.ahead > 0) {
      html += `<div class="upd-warn">本地有 ${s.ahead} 个未推送提交；更新为 fast-forward 合并，若有冲突会自动回退并恢复现场。</div>`;
    } else {
      html += `<div class="modal-message" style="margin:8px 0 0">更新将拉取最新代码并自动重启应用；未提交的本地改动会自动暂存并在更新后恢复。</div>`;
    }
  } else {
    html +=
      `<div class="modal-message">已是最新版本，main 分支没有新提交。</div>` +
      (s.ahead > 0 ? `<div class="modal-message">本地有 ${s.ahead} 个提交尚未推送。</div>` : "");
  }
  const canApply =
    !s.error && s.behind > 0 && (s.mode === "http" || s.isRepo);
  html += `<div class="modal-buttons">`;
  html += `<button class="btn" id="upd-refresh">检查更新</button>`;
  if (canApply) {
    html += `<button class="btn btn-send" id="upd-apply">更新并重启</button>`;
  }
  html += `</div>`;
  m.innerHTML = html;

  m.querySelector("#upd-close").addEventListener("click", closeUpdateDialog);
  m.querySelector("#upd-refresh").addEventListener("click", async () => {
    const btn = m.querySelector("#upd-refresh");
    btn.disabled = true;
    btn.textContent = "检查中…";
    gitStatus = await api.gitCheckUpdates();
    renderUpdateChip();
    renderUpdateDialog();
  });
  const applyBtn = m.querySelector("#upd-apply");
  if (applyBtn) applyBtn.addEventListener("click", performUpdate);
}

/** 一键更新：确认（运行中会话会被中断）→ pull → 重启 */
async function performUpdate() {
  if (updateRunning) return;
  const running = state.runningSessions.size + (state.isStreaming ? 1 : 0);
  if (running > 0) {
    const ok = await confirmDialog({
      title: "更新并重启",
      message: `当前有 ${running} 个会话正在运行，重启应用将中断它们。确定继续吗？`,
      okText: "更新并重启",
    });
    if (!ok) return;
  }
  updateRunning = true;
  updateFailed = null;
  updateProgress = { phase: "download", done: 0, total: gitStatus?.size || 0 };
  renderUpdateDialog();
  const res = await api.gitUpdate().catch((error) => ({ ok: false, error: errorText(error) }));
  updateRunning = false;
  updateProgress = null;
  if (!res || !res.ok) {
    updateFailed = {
      error: (res && res.error) || "更新失败",
      detail: (res && res.detail) || null,
      steps: (res && res.steps) || [],
    };
    renderUpdateDialog();
    return;
  }
  updateDone = res;
  renderUpdateDialog();
  // “更新并重启”已获确认。辅助程序正在等主进程退出，避免二次弹窗取消后卡住。
  requestAppRelaunch(900, { skipConfirm: true });
}

// ---------------------------------------------------------------------------
// 关于窗口：版本信息 + 主动检查更新（应用 git / pi 版本）
// ---------------------------------------------------------------------------

let aboutInfo = null; // versionInfo 缓存
let aboutChecking = false;
let aboutPiUpdating = false;
let aboutCheckResult = null; // { git: {...}|{error}, pi: {...}|{error}, at }
let aboutView = "info"; // info | history | whats-new
let aboutReleaseEntries = [];
let pendingSeenReleaseVersion = "";
const RELEASE_NOTES_SEEN_KEY = "pi-desktop.release-notes.seen-version";

// 更新说明目录按需加载：版本没变的常规启动用不到它，只在弹「本次更新」或查看历史时才读。
const RELEASE_NOTES_SCRIPT = "../../release-notes.js";
const PLAIN_VERSION_RE = /^v?\d+\.\d+\.\d+$/i;

function releaseNotesCatalog() {
  return window.PI_RELEASE_NOTES && Array.isArray(window.PI_RELEASE_NOTES.releases)
    ? window.PI_RELEASE_NOTES
    : null;
}

async function loadReleaseNotes() {
  if (!releaseNotesCatalog()) await LazyPanels.loadScript(RELEASE_NOTES_SCRIPT);
  return releaseNotesCatalog();
}

/** 已看过当前版本的说明：等同 unseenSince(last, current) 为空，不必加载目录。 */
function releaseAlreadySeen(lastSeenVersion, currentVersion) {
  if (!PLAIN_VERSION_RE.test(lastSeenVersion) || !PLAIN_VERSION_RE.test(currentVersion || "")) return false;
  return lastSeenVersion.replace(/^v/i, "") === String(currentVersion).replace(/^v/i, "");
}

function formatReleaseDate(value) {
  const date = new Date(`${value}T00:00:00`);
  if (Number.isNaN(date.getTime())) return String(value || "");
  return new Intl.DateTimeFormat("zh-CN", {
    year: "numeric",
    month: "long",
    day: "numeric",
  }).format(date);
}

function renderReleaseEntries(entries) {
  return (
    `<div class="release-notes-list">` +
    entries.map((release, index) =>
      `<article class="release-note${index === 0 ? " is-latest" : ""}">` +
      `<div class="release-note-meta"><span class="release-note-version">v${escapeHtml(release.version)}</span>` +
      `<time datetime="${escapeHtml(release.date)}">${escapeHtml(formatReleaseDate(release.date))}</time></div>` +
      `<h4>${escapeHtml(release.title)}</h4>` +
      `<ul>${release.highlights.map((item) => `<li>${escapeHtml(item)}</li>`).join("")}</ul>` +
      `</article>`
    ).join("") +
    `</div>`
  );
}

async function openReleaseHistory() {
  let catalog;
  try {
    catalog = await loadReleaseNotes();
  } catch (error) {
    toast(`更新说明加载失败：${(error && error.message) || error}`, "error");
    return;
  }
  if (!catalog) return;
  aboutView = "history";
  aboutReleaseEntries = catalog.releases;
  renderAboutDialog();
}

function rememberCurrentRelease() {
  if (!pendingSeenReleaseVersion) return;
  try {
    localStorage.setItem(RELEASE_NOTES_SEEN_KEY, pendingSeenReleaseVersion);
  } catch {
    // 本地存储不可用时跳过持久化
  }
  pendingSeenReleaseVersion = "";
}

async function maybeOpenReleaseNotes() {
  try {
    aboutInfo = aboutInfo || await api.versionInfo();
  } catch {
    // 版本信息获取失败时回落到更新说明里的版本号
  }
  let lastSeenVersion = "";
  try {
    lastSeenVersion = localStorage.getItem(RELEASE_NOTES_SEEN_KEY) || "";
  } catch {
    // 本地存储不可用时视作尚未记录已读版本
  }
  const appVersion = aboutInfo && aboutInfo.appVersion;
  if (!lastSeenVersion) {
    // 首次安装没有「更新」可言：只记下当前版本，下次升级再弹
    pendingSeenReleaseVersion = appVersion || "";
    rememberCurrentRelease();
    return;
  }
  if (releaseAlreadySeen(lastSeenVersion, appVersion)) return;
  let catalog;
  try {
    catalog = await loadReleaseNotes();
  } catch {
    return; // 启动时的说明弹窗可有可无，加载失败不打扰用户
  }
  if (!catalog) return;
  const currentVersion = appVersion || catalog.currentVersion;
  const unseen = catalog.unseenSince(lastSeenVersion, currentVersion);
  if (unseen.length === 0) return;
  aboutView = "whats-new";
  aboutReleaseEntries = unseen;
  pendingSeenReleaseVersion = unseen[0].version;
  els.aboutOverlay.classList.remove("hidden");
  renderAboutDialog();
}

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

function renderAboutDialog() {
  const m = els.aboutModal;
  const releaseView = aboutView === "history" || aboutView === "whats-new";
  m.classList.toggle("release-notes-modal", releaseView);

  if (releaseView) {
    const isWhatsNew = aboutView === "whats-new";
    const current = aboutReleaseEntries[0];
    const heading = isWhatsNew && aboutReleaseEntries.length === 1 && current
      ? `v${escapeHtml(current.version)} 更新内容`
      : isWhatsNew ? "版本更新内容" : "历史版本更新说明";
    m.innerHTML =
      `<div class="release-notes-head"><h3>${heading}</h3>` +
      `<span>${isWhatsNew ? "本次更新" : `共 ${aboutReleaseEntries.length} 个正式版本`}</span>` +
      `<button class="ui-dialog-close" type="button" id="release-notes-x" aria-label="关闭">${DIALOG_CLOSE_ICON}</button></div>` +
      renderReleaseEntries(aboutReleaseEntries) +
      `<div class="modal-buttons release-notes-actions">` +
      (isWhatsNew
        ? `<button class="btn release-notes-history-btn" id="release-notes-history">查看历史版本</button>` +
          `<button class="btn btn-send" id="release-notes-close">知道了</button>`
        : `<button class="btn" id="release-notes-back">返回版本信息</button>`) +
      `</div>`;
    const historyButton = m.querySelector("#release-notes-history");
    if (historyButton) historyButton.addEventListener("click", openReleaseHistory);
    const backButton = m.querySelector("#release-notes-back");
    if (backButton) {
      backButton.addEventListener("click", () => {
        aboutView = "info";
        renderAboutDialog();
      });
    }
    m.querySelector("#release-notes-close")?.addEventListener("click", closeAboutDialog);
    m.querySelector("#release-notes-x").addEventListener("click", closeAboutDialog);
    return;
  }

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
    if (v.pi) {
      html +=
        `<div class="about-row"><span>pi CLI</span>` +
        `<span class="mono">${v.pi.version ? "v" + escapeHtml(v.pi.version) : "未知"}` +
        (v.pi.source ? `<span class="about-src">${escapeHtml(v.pi.source)}</span>` : "") +
        `</span></div>`;
      html += `<div class="about-row"><span>Pi 验收基线</span><span class="mono">${escapeHtml(v.pi.supportedVersion || "未知")}</span></div>`;
      html += `<div class="about-row"><span>兼容检查</span><span>${v.pi.compatibility?.verified ? "已通过候选检查" : "待验证（不自动追 latest）"}</span></div>`;
      if (!v.pi.compatibility?.verified) html += '<button class="btn" id="about-pi-verify">验证当前 Pi（需所有会话空闲）</button>';
    } else {
      html += `<div class="about-row"><span>pi CLI</span><span class="about-src-warn">未找到</span></div>`;
    }
    html += `</div>`;
  }

  // 检查更新区域
  html += `<div class="about-check">`;
  if (aboutPiUpdating) {
    html += `<div class="pv-loading" style="padding:8px 0"><span class="spinner"></span><span>正在更新 pi…</span></div>`;
  } else if (aboutChecking) {
    html += `<div class="pv-loading" style="padding:8px 0"><span class="spinner"></span><span>正在检查更新…</span></div>`;
  } else if (aboutCheckResult) {
    const r = aboutCheckResult;
    html += `<div class="about-check-results">`;
    // 应用（git / http 绿色版）
    if (r.git && r.git.behind > 0) {
      const appUpdateText =
        r.git.mode === "http"
          ? `⬆ 应用有新版本 <b>v${escapeHtml(r.git.latestVersion || "?")}</b>（当前 v${escapeHtml(r.git.currentVersion || "?")}）`
          : `⬆ 应用有 <b>${r.git.behind}</b> 个新提交（main）`;
      html +=
        `<div class="about-check-row has-update">` +
        `<span>${appUpdateText}</span>` +
        `<button class="btn" id="about-goto-update">去更新</button></div>`;
    } else if (r.git && r.git.error) {
      html += `<div class="about-check-row dim"><span>应用更新检查失败：${escapeHtml(r.git.error)}</span></div>`;
    } else {
      html += `<div class="about-check-row ok"><span>✓ 应用已是最新</span></div>`;
    }
    // pi
    if (r.pi && r.pi.error) {
      html += `<div class="about-check-row dim"><span>pi 更新检查失败：${escapeHtml(r.pi.error)}</span></div>`;
    } else if (r.pi && r.pi.hasUpdate) {
      html +=
        `<div class="about-check-row has-update">` +
        `<span>⬆ pi 有新版本 <b>v${escapeHtml(r.pi.latest)}</b>（当前 v${escapeHtml(r.pi.current || "?")}）</span>` +
        (r.pi.canInstall ? `<button class="btn" id="about-pi-update">安装验收版 ${escapeHtml(r.pi.supportedVersion)}</button>` : '<span>未验收新版本不自动安装</span>') + `</div>`;
    } else if (r.pi && r.pi.updated) {
      html +=
        `<div class="about-check-row has-update">` +
        `<span>✓ pi 已更新到 <b>v${escapeHtml(r.pi.version)}</b>，重启应用后完全生效</span>` +
        `<button class="btn" id="about-relaunch">立即重启</button></div>`;
    } else if (r.pi) {
      html += `<div class="about-check-row ok"><span>✓ pi 已是最新（v${escapeHtml(r.pi.current || r.pi.latest || "?")}）</span></div>`;
    }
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
