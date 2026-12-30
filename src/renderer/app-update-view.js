// 根据已检查的更新类型生成对话框内容。GitHub Mac 安装包需要用户手动替换应用。
"use strict";

const DIALOG_CLOSE_ICON = '<svg viewBox="0 0 16 16"><path d="M4 4l8 8M12 4l-8 8"/></svg>';

/** 弹窗头：标题 + 右上角 ×（统一关闭入口，底栏不再放「关闭」） */
function dialogHead(title, closeId, extraClass = "") {
  return `<div class="ui-dialog-row-head${extraClass ? ` ${extraClass}` : ""}"><h3>${title}</h3>` +
    `<button class="ui-dialog-close" type="button" id="${closeId}" aria-label="关闭">${DIALOG_CLOSE_ICON}</button></div>`;
}

const UPDATE_KIB = 1024;
const UPDATE_MIB = UPDATE_KIB * UPDATE_KIB;
const UPDATE_SIZE_DIGITS = 2;
const MAC_SIGNING_NOTICE = '<div class="upd-warn">此版本使用临时签名，未经 Apple 公证，首次打开时 macOS 可能会阻止运行。</div>';

/** 只识别 GitHub 发布的 Mac 手动安装包，不影响独立站点的整包更新。 */
function isMacInstaller(status) {
  return status?.mode === "http" && status.packageType === "mac-dmg";
}

/** 把已校验的大小或下载进度转换为可读单位。 */
function updateByteLabel(bytes) {
  if (bytes < UPDATE_KIB) return bytes + " B";
  if (bytes < UPDATE_MIB) return (bytes / UPDATE_KIB).toFixed(1) + " KB";
  return (bytes / UPDATE_MIB).toFixed(UPDATE_SIZE_DIGITS) + " MB";
}

/** 把主进程上报的阶段映射为本次操作的进度标题。 */
function updatePhaseTitle(phase, status) {
  if (isMacInstaller(status)) return phase === "verify" ? "正在校验安装包" : "正在下载 DMG";
  return {
    download: status.packageType === "app-delta" ? "正在下载增量包" : "正在下载更新包",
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
}

/** 下载完成后仅显示经过校验的文件位置及用户需要执行的步骤。 */
function manualInstallMarkup(result) {
  return dialogHead("安装包已校验并打开", "upd-close") +
    `<div class="modal-message">请在当前任务结束后退出 PI Desktop。将磁盘映像中的 PI Desktop 拖入「应用程序」，选择「替换」，然后重新打开应用。</div>` +
    `<div class="upd-steps">安装包位置<br><span class="mono" style="overflow-wrap:anywhere">${escapeHtml(result.installerPath)}</span></div>` +
    MAC_SIGNING_NOTICE;
}

/** 返回已准备好自动重启的更新结果，保留 Git 暂存冲突提示。 */
function completedUpdateMarkup(result) {
  return (result.http
      ? `<h3>更新已准备好</h3><div class="modal-message">应用即将退出，完成文件替换后自动重新打开。</div>`
      : `<h3>更新完成</h3><div class="modal-message">代码已更新到最新，应用即将重启。</div>`) +
    `<div class="upd-steps">${result.steps.map((t) => `<div>✓ ${escapeHtml(t)}</div>`).join("")}</div>` +
    (result.stashed && result.stashRestored === false
      ? `<div class="upd-warn">注意：本地改动恢复时发生冲突，已保留在 stash 中。重启后在终端执行 <span class="mono">git stash pop</span> 手动恢复。</div>`
      : "");
}

/** 区分手动安装包、增量补丁和自动更新的整包。 */
function updatePackageDescription(status) {
  if (isMacInstaller(status)) {
    return `<div class="modal-message">安装包大小为 ${updateByteLabel(status.size)}。校验通过后将打开 DMG，请手动将 PI Desktop 拖入「应用程序」。</div>` +
      MAC_SIGNING_NOTICE;
  }
  const download = status.packageType === "app-delta"
    ? `增量更新约 ${updateByteLabel(status.size)}。若本机文件不匹配，将先查找缓存，必要时补下载基准包。`
    : "将下载更新包。";
  return `<div class="modal-message" style="margin:8px 0 0">${download}更新完成后自动重启。</div>`;
}

/** 根据 HTTP 版本检查结果展示版本差异、更新说明及安装方式。 */
function httpUpdateMarkup(s) {
  let html = "";
  if (s.error) {
    html +=
      `<div class="modal-message">检查更新失败：${escapeHtml(s.error)}</div>` +
      (s.detail ? `<pre class="err-detail-pre" style="max-height:20vh">${escapeHtml(s.detail)}</pre>` : "");
  } else if (s.behind > 0) {
    html +=
      `<div class="upd-summary"><span class="upd-badge">新版本 v${escapeHtml(s.latestVersion)}</span>` +
      `<span class="upd-branch mono">当前 v${escapeHtml(s.currentVersion || "?")}</span></div>`;
    if (s.notes) html += `<div class="modal-message" style="white-space:pre-wrap">${escapeHtml(s.notes)}</div>`;
    html += updatePackageDescription(s);
  } else {
    html += `<div class="modal-message">已是最新版本（v${escapeHtml(s.currentVersion || "?")}）。</div>`;
  }
  return html;
}

/** 将提交列表转换成包含摘要和作者的 HTML。 */
function gitCommitList(commits) {
  let html = `<div class="upd-commits">`;
  for (const c of commits) {
    html +=
      `<div class="upd-commit"><span class="upd-commit-hash mono">${escapeHtml(c.hash)}</span>` +
      `<span class="upd-commit-msg" data-tip="${escapeHtml(c.subject)}">${escapeHtml(c.subject)}</span>` +
      `<span class="upd-commit-meta">${escapeHtml(c.author)} · ${escapeHtml(c.ago)}</span></div>`;
  }
  html += `</div>`;
  return html;
}

/** 返回 Git 源码更新的提交列表或错误详情。 */
function gitUpdateMarkup(s) {
  let html = "";
  if (!s.isRepo) {
    html += `<div class="modal-message">当前安装不是 git 仓库，无法自动更新。${escapeHtml(s.error || "")}</div>`;
  } else if (s.error) {
    html +=
      `<div class="modal-message">检查更新失败：${escapeHtml(s.error)}</div>` +
      (s.detail ? `<pre class="err-detail-pre" style="max-height:20vh">${escapeHtml(s.detail)}</pre>` : "");
  } else if (s.behind > 0) {
    html +=
      `<div class="upd-summary"><span class="upd-badge">${s.behind} 个新提交</span>` +
      `<span class="upd-branch mono">${escapeHtml(s.branch || "main")} → ${escapeHtml(s.upstream || "origin/main")}</span></div>`;
    html += gitCommitList(s.commits);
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
  return html;
}

/** 生成当前可执行的更新操作。失败或没有新版本时仅提供检查按钮。 */
function updateStatusMarkup(s) {
  let html = dialogHead("应用更新", "upd-close");
  if (!s) return html + '<div class="pv-loading"><span class="spinner"></span><span>正在检查更新…</span></div>';
  html += s.mode === "http" ? httpUpdateMarkup(s) : gitUpdateMarkup(s);
  const canApply =
    !s.error && s.behind > 0 && (s.mode === "http" || s.isRepo);
  html += `<div class="modal-buttons">`;
  html += `<button class="btn" id="upd-refresh">检查更新</button>`;
  if (canApply) {
    html += `<button class="btn btn-send" id="upd-apply">${isMacInstaller(s) ? "下载并打开 DMG" : "更新并重启"}</button>`;
  }
  html += `</div>`;
  return html;
}

/** 返回主进程报告的错误与重试入口，错误文本统一转义。 */
function failedUpdateMarkup(failure) {
  return dialogHead("更新失败", "upd-close") +
    `<div class="modal-message">${escapeHtml(failure.error)}</div>` +
    (failure.steps && failure.steps.length
      ? `<div class="upd-steps">${failure.steps.map((t) => `<div>${escapeHtml(t)}</div>`).join("")}</div>`
      : "") +
    (failure.detail
      ? `<pre class="err-detail-pre" style="max-height:24vh">${escapeHtml(failure.detail)}</pre>`
      : "") +
    `<div class="modal-buttons">` +
    `<button class="btn btn-send" id="upd-retry">重试</button>` +
    `</div>`;
}
