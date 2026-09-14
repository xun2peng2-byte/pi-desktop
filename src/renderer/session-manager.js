"use strict";

let sessionManagerData = { root: "", sessions: [] };
let sessionManagerBusy = false;

function sessionManagerBytes(value) {
  const size = Number(value) || 0;
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / 1024 / 1024).toFixed(1)} MB`;
}

function sessionManagerKernelLabel(kernel) {
  if (kernel === "codex") return "Codex";
  if (kernel === "dsh") return "DeepSeek Harness";
  return "Pi";
}

function sessionManagerDate(value) {
  const date = new Date(Number(value) || value || 0);
  return Number.isNaN(date.getTime()) ? "未知时间" : date.toLocaleString();
}

function sessionManagerRow(session) {
  const title = session.title || "未命名会话";
  const kernel = sessionManagerKernelLabel(session.kernel);
  return `<div class="session-manager-row"><div class="session-manager-row-main"><strong>${escapeHtml(title)}</strong>` +
    `<span>${escapeHtml(session.cwd || "无项目")}</span><small>${kernel} · ${sessionManagerBytes(session.size)} · ${escapeHtml(sessionManagerDate(session.mtime))}</small></div>` +
    `<div class="session-manager-row-actions"><button class="session-manager-icon" type="button" data-file="${escapeHtml(session.file)}" data-action="reveal" title="在文件管理器中显示" aria-label="显示会话文件">` +
    `<svg viewBox="0 0 16 16"><path d="M2.5 4.5a1 1 0 011-1h2.6a1 1 0 01.8.4l.7 1a1 1 0 00.8.4h5.1a1 1 0 011 1v5.3a1 1 0 01-1 1h-10a1 1 0 01-1-1V4.5z"/></svg></button>` +
    `<button class="session-manager-icon danger" type="button" data-file="${escapeHtml(session.file)}" data-action="delete" title="删除会话" aria-label="删除会话">` +
    `<svg viewBox="0 0 16 16"><path d="M3 4.5h10M6 2.5h4M5 6.5v5M8 6.5v5M11 6.5v5M4 4.5l.6 9h6.8l.6-9"/></svg></button></div></div>`;
}

function renderSessionManager() {
  const sessions = Array.isArray(sessionManagerData.sessions) ? sessionManagerData.sessions : [];
  els.sessionManagerModal.innerHTML =
    `<div class="session-manager-head"><div><h3>会话管理</h3><div class="modal-message">管理本地历史记录，支持迁移存储位置和 ZIP 备份。</div></div>` +
    `<button id="session-manager-close" class="session-manager-close" type="button" aria-label="关闭会话管理" title="关闭">` +
    `<svg viewBox="0 0 16 16"><path d="M4 4l8 8M12 4l-8 8"/></svg></button></div>` +
    `<div class="session-manager-location"><div class="session-manager-location-copy"><span>当前存储位置</span><code>${escapeHtml(sessionManagerData.root || "未知")}</code></div>` +
    `<button id="session-manager-reveal-root" class="btn" type="button">打开目录</button><button id="session-manager-migrate" class="btn" type="button">迁移位置</button></div>` +
    `<div class="session-manager-toolbar"><div><strong>本地会话</strong><span>${sessions.length} 个</span></div>` +
    `<div class="session-manager-actions"><button id="session-manager-import" class="btn" type="button">导入 ZIP</button>` +
    `<button id="session-manager-export" class="btn btn-send" type="button">导出全部</button>` +
    `<button id="session-manager-clear" class="btn btn-danger" type="button">清空</button></div></div>` +
    `<div class="session-manager-list">${sessions.length ? sessions.map(sessionManagerRow).join("") : '<div class="session-manager-empty">暂无已保存会话</div>'}</div>`;
  bindSessionManager();
}

async function loadSessionManager() {
  const result = await api.getSessionManagerData();
  if (!result || !Array.isArray(result.sessions)) throw new Error("会话列表读取失败");
  sessionManagerData = result;
}

async function refreshSessionManager() {
  await loadSessionManager();
  renderSessionManager();
  await refreshSessions();
}

async function sessionManagerMutation(action, repairCurrent = false) {
  if (sessionManagerBusy) return;
  sessionManagerBusy = true;
  const currentFile = state.activeFile;
  try {
    const result = await action();
    if (!result || result.canceled) return;
    if (!result.ok) throw new Error(result.error || "会话操作失败");
    await refreshSessionManager();
    if (repairCurrent && currentFile && !state.sessions.some((session) => session.file === currentFile)) {
      if (window.WorkspaceTabs) WorkspaceTabs.closeSessionTab(currentFile, { activateNext: false, force: true });
      await beginNewSession();
    }
  } catch (error) {
    toast(String(error && error.message ? error.message : error), "error");
  } finally {
    sessionManagerBusy = false;
  }
}

function bindSessionManager() {
  const modal = els.sessionManagerModal;
  modal.querySelector("#session-manager-close").addEventListener("click", closeSessionManager);
  modal.querySelector("#session-manager-reveal-root").addEventListener("click", () => api.revealSessionRoot());
  modal.querySelector("#session-manager-migrate").addEventListener("click", migrateSessionManager);
  modal.querySelector("#session-manager-export").addEventListener("click", () => sessionManagerMutation(api.exportSessions));
  modal.querySelector("#session-manager-import").addEventListener("click", () => sessionManagerMutation(api.importSessions));
  modal.querySelector("#session-manager-clear").addEventListener("click", async () => {
    if (!await confirmDialog({ title: "清空全部会话", message: "所有会话文件将移入回收站，确定继续吗？", okText: "清空", danger: true })) return;
    await sessionManagerMutation(async () => {
      return api.clearSessions();
    }, true);
  });
  modal.querySelectorAll(".session-manager-icon").forEach((button) => button.addEventListener("click", async () => {
    if (button.dataset.action === "reveal") return api.showItem(button.dataset.file);
    const session = sessionManagerData.sessions.find((item) => item.file === button.dataset.file);
    if (!session || !await confirmDialog({ title: "删除会话", message: `确定删除「${session.title || "未命名会话"}」吗？文件将移入回收站。`, okText: "删除", danger: true })) return;
    await sessionManagerMutation(() => api.deleteSession(button.dataset.file), true);
  }));
  els.sessionManagerOverlay.onclick = (event) => { if (event.target === els.sessionManagerOverlay) closeSessionManager(); };
}

async function migrateSessionManager() {
  if (sessionManagerBusy) return;
  sessionManagerBusy = true;
  try {
    const result = await api.migrateSessions();
    if (!result || result.canceled) return;
    if (!result.ok) throw new Error(result.error || "迁移会话失败");
    toast("正在重启并迁移会话存储位置…", "info", 5000);
    closeSessionManager();
    const restarted = await api.relaunch();
    if (!restarted || !restarted.ok) throw new Error("迁移计划已保存，但自动重启失败，请重新启动应用");
  } catch (error) {
    toast(String(error && error.message ? error.message : error), "error");
  } finally {
    sessionManagerBusy = false;
  }
}

function closeSessionManager() {
  els.sessionManagerOverlay.classList.add("hidden");
}

async function openSessionManager() {
  try {
    await loadSessionManager();
    renderSessionManager();
    els.sessionManagerOverlay.classList.remove("hidden");
  } catch (error) {
    toast(String(error && error.message ? error.message : error), "error");
  }
}

els.btnSessionManager.addEventListener("click", openSessionManager);
