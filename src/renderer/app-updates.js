// 应用更新的通知与交互。只在需要重启时确认中断会话，DMG 下载保留当前会话。
"use strict";

const UPDATE_NOTICE_MS = 15_000;
const UPDATE_RESTART_DELAY_MS = 900;
const UPDATE_CHIP_LIMIT = 99;
const UPDATE_PERCENT_SCALE = 100;
let gitStatus = null; // { isRepo, behind, ahead, commits, branch, upstream, error, checkedAt }
let activeUpdate = null; // 下载期间使用点击时的状态，避免定时检查改写当前进度。
let updateDone = null; // 成功后的步骤日志
let updateFailed = null; // { error, detail, steps }
let updateProgress = null;

/** 渲染当前操作的阶段、速度和进度；校验期间由安装方式决定提示。 */
function paintUpdateProgress() {
  const m = els.updateModal;
  const bar = m.querySelector("#upd-progress");
  if (!bar || !updateProgress) return;
  const { phase, done, total, speed } = updateProgress;
  const title = updatePhaseTitle(phase, activeUpdate);
  m.querySelector("#upd-phase").textContent = title;
  bar.setAttribute("aria-label", title);
  const percent = m.querySelector("#upd-percent");
  const detail = m.querySelector("#upd-amount");
  const rate = m.querySelector("#upd-rate");
  rate.textContent = speed ? updateByteLabel(speed) + "/s" : "";
  if (total > 0) {
    bar.max = total;
    bar.value = done;
    percent.textContent = Math.floor(done * UPDATE_PERCENT_SCALE / total) + "%";
    detail.textContent = phase === "assemble"
      ? done.toLocaleString() + " / " + total.toLocaleString() + " 个文件"
      : updateByteLabel(done) + " / " + updateByteLabel(total);
  } else {
    bar.removeAttribute("value");
    percent.textContent = "";
    detail.textContent = isMacInstaller(activeUpdate) ? "校验通过后将打开 DMG" : "准备就绪后将自动重启";
  }
}

api.onUpdateProgress((progress) => {
  if (!activeUpdate) return;
  updateProgress = progress;
  paintUpdateProgress();
});

/** 根据最新的版本结果更新顶栏标记。 */
function renderUpdateChip() {
  const behind = gitStatus && gitStatus.behind > 0 ? gitStatus.behind : 0;
  els.updateChip.classList.toggle("hidden", behind === 0);
  if (behind > 0) {
    els.updateChipLabel.textContent = behind > UPDATE_CHIP_LIMIT ? UPDATE_CHIP_LIMIT + "+" : String(behind);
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
  if (!els.updateOverlay.classList.contains("hidden") && !activeUpdate && !updateDone) {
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
  link.textContent = isMacInstaller(status) ? "查看下载" : "查看并更新";
  link.addEventListener("click", (event) => {
    event.stopPropagation();
    NotificationCenter.dismiss(el);
    openUpdateDialog();
  });
  el.appendChild(link);
  NotificationCenter.mount(el, { ms: UPDATE_NOTICE_MS });
});

/** 打开更新窗口并手动刷新状态。 */
function openUpdateDialog() {
  els.updateOverlay.classList.remove("hidden");
  renderUpdateDialog();
  // 打开时静默刷新一次状态（手动检查不触发 toast）
  api.gitCheckUpdates().then((status) => {
    gitStatus = status;
    renderUpdateChip();
    if (!activeUpdate && !updateDone && !updateFailed) renderUpdateDialog();
  });
}

/** DMG 下载后仍运行旧版，允许关闭后再次检查版本。 */
function closeUpdateDialog() {
  if (activeUpdate) return; // 更新中不允许关闭（避免状态错乱）
  els.updateOverlay.classList.add("hidden");
  if (updateDone?.manualInstall) updateDone = null;
  updateFailed = null;
  els.input.focus();
}

els.updateChip.addEventListener("click", openUpdateDialog);
els.updateOverlay.addEventListener("click", (e) => {
  if (e.target === els.updateOverlay) closeUpdateDialog();
});

/** 正在下载时保持进度视图，忽略其他窗口检查到的状态变化。 */
function renderActiveUpdate() {
  const m = els.updateModal;
  const s = activeUpdate;
  if (s?.mode === "http") {
    m.innerHTML = `<div class="upd-progress-heading"><h3>${isMacInstaller(s) ? "下载安装包" : "正在更新 PI Desktop"}</h3>` +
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
}

/** 根据结果渲染对应操作，只为当前页面实际出现的按钮绑定事件。 */
function renderUpdateDialog() {
  if (activeUpdate) return renderActiveUpdate();
  const m = els.updateModal;
  if (updateDone?.manualInstall) m.innerHTML = manualInstallMarkup(updateDone);
  else if (updateDone) m.innerHTML = completedUpdateMarkup(updateDone);
  else if (updateFailed) m.innerHTML = failedUpdateMarkup(updateFailed);
  else m.innerHTML = updateStatusMarkup(gitStatus);
  m.querySelector("#upd-close")?.addEventListener("click", closeUpdateDialog);
  m.querySelector("#upd-retry")?.addEventListener("click", performUpdate);
  m.querySelector("#upd-apply")?.addEventListener("click", performUpdate);
  m.querySelector("#upd-refresh")?.addEventListener("click", async (event) => {
    event.currentTarget.disabled = true;
    event.currentTarget.textContent = "检查中…";
    gitStatus = await api.gitCheckUpdates();
    renderUpdateChip();
    renderUpdateDialog();
  });
}

/** 仅在即将重启且存在运行任务时要求用户确认。 */
async function confirmUpdateRestart() {
  if (isMacInstaller(gitStatus)) return true;
  const running = state.runningSessions.size + (state.isStreaming ? 1 : 0);
  if (!running) return true;
  return confirmDialog({
    title: "更新并重启",
    message: `当前有 ${running} 个会话正在运行，重启应用将中断它们。确定继续吗？`,
    okText: "更新并重启",
  });
}

/** 通过主进程更新应用；收到手动安装结果时保留当前进程及所有运行任务。 */
async function performUpdate() {
  if (activeUpdate || !await confirmUpdateRestart()) return;
  activeUpdate = gitStatus;
  updateFailed = null;
  updateProgress = { phase: "download", done: 0, total: activeUpdate.size || 0 };
  renderUpdateDialog();
  const res = await api.gitUpdate().catch((error) => ({ ok: false, error: errorText(error) }));
  activeUpdate = null;
  updateProgress = null;
  if (res.ok) updateDone = res;
  else updateFailed = res;
  renderUpdateDialog();
  if (!updateDone || updateDone.manualInstall) return;
  // 辅助程序已在等主进程退出，避免二次确认取消后卡住。
  requestAppRelaunch(UPDATE_RESTART_DELAY_MS, { skipConfirm: true });
}
