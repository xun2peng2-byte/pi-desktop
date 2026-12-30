// 按需加载发行说明，并在关于窗口显示版本历史和首次升级提示。
"use strict";

let aboutReleaseEntries = [];
let pendingSeenReleaseVersion = "";
const RELEASE_NOTES_SEEN_KEY = "pi-desktop.release-notes.seen-version";

// 更新说明目录按需加载：版本没变的常规启动用不到它，只在弹「本次更新」或查看历史时才读。
const RELEASE_NOTES_SCRIPT = "../../release-notes.js";
const PLAIN_VERSION_RE = /^v?\d+\.\d+\.\d+$/i;

/** 返回通过脚本加载且包含版本列表的目录。 */
function releaseNotesCatalog() {
  return window.PI_RELEASE_NOTES && Array.isArray(window.PI_RELEASE_NOTES.releases)
    ? window.PI_RELEASE_NOTES
    : null;
}

/** 异步读取发行说明；加载失败由不同调用入口处理。 */
async function loadReleaseNotes() {
  if (!releaseNotesCatalog()) await LazyPanels.loadScript(RELEASE_NOTES_SCRIPT);
  return releaseNotesCatalog();
}

/** 已看过当前版本的说明：等同 unseenSince(last, current) 为空，不必加载目录。 */
function releaseAlreadySeen(lastSeenVersion, currentVersion) {
  if (!PLAIN_VERSION_RE.test(lastSeenVersion) || !PLAIN_VERSION_RE.test(currentVersion || "")) return false;
  return lastSeenVersion.replace(/^v/i, "") === String(currentVersion).replace(/^v/i, "");
}

/** 按本地日期格式展示发行日，无法解析的原文保留。 */
function formatReleaseDate(value) {
  const date = new Date(`${value}T00:00:00`);
  if (Number.isNaN(date.getTime())) return String(value || "");
  return new Intl.DateTimeFormat("zh-CN", {
    year: "numeric",
    month: "long",
    day: "numeric",
  }).format(date);
}

/** 把版本目录转换为转义后的历史列表 HTML。 */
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

/** 加载并打开完整的版本目录，失败时向当前窗口报告原因。 */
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

/** 只记录用户确认看过的发行版本。 */
function rememberCurrentRelease() {
  if (!pendingSeenReleaseVersion) return;
  try {
    localStorage.setItem(RELEASE_NOTES_SEEN_KEY, pendingSeenReleaseVersion);
  } catch {
    // 本地存储不可用时跳过持久化
  }
  pendingSeenReleaseVersion = "";
}

/** 读取上次查看的版本，浏览器存储不可用时返回空标记。 */
function lastReleaseSeen() {
  try {
    return localStorage.getItem(RELEASE_NOTES_SEEN_KEY) || "";
  } catch {
    return ""; // 沿用首次启动的显示行为。
  }
}

/** 启动时按已读版本决定是否打开新版本介绍。 */
async function maybeOpenReleaseNotes() {
  try {
    aboutInfo = aboutInfo || await api.versionInfo();
  } catch {
    // 版本信息获取失败时回落到更新说明里的版本号
  }
  const lastSeenVersion = lastReleaseSeen();
  const appVersion = aboutInfo?.appVersion;
  if (!lastSeenVersion) {
    // 首次安装没有「更新」可言：只记下当前版本，下次升级再弹
    pendingSeenReleaseVersion = appVersion || "";
    rememberCurrentRelease();
    return;
  }
  if (releaseAlreadySeen(lastSeenVersion, appVersion)) return;
  await showUnseenReleases(lastSeenVersion, appVersion);
}

/** 对比已读版本和本机版本，仅展示当前已安装的发行说明。 */
async function showUnseenReleases(lastSeenVersion, appVersion) {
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

/** 在关于窗口中渲染发行说明，绑定历史和返回按钮。 */
function renderReleaseDialog() {
  const m = els.aboutModal;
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
}
