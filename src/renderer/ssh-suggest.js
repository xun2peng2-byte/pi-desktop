"use strict";

/* global api, escapeHtml */

// ---------------------------------------------------------------------------
// 本机 SSH 配置导入提示（SSH 连接管理 + SSH 工作区首页共用）
//
// 后台读一次 ~/.ssh/config，找出还没保存的主机，给一条「发现 N 台服务器 [查看][全部导入][×]」的提示。
// 只读扫描；导入由用户点按钮触发；点 × 后这些主机不再提示（新出现的主机仍会提示）。
// 主进程的扫描结果是单槽位的：导入视图打开时不后台扫描，免得把它手上的扫描结果顶掉。
// ---------------------------------------------------------------------------

window.SshLocalSuggest = (() => {
  const DISMISS_KEY = "piDesktop.sshSuggestDismissed";
  const CACHE_MS = 60 * 1000;
  const ICON = '<svg viewBox="0 0 16 16"><path d="M8 2.5v7M5 6.8 8 9.8l3-3M3 11.5v1a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1v-1" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  let cache = null; // { at, result }
  let inflight = null;

  function hostKey(connection) {
    return `${String(connection.username || "").toLowerCase()}@${String(connection.host || "").toLowerCase()}:${Number(connection.port) || 22}`;
  }

  function dismissed() {
    try {
      return new Set(JSON.parse(localStorage.getItem(DISMISS_KEY) || "[]"));
    } catch {
      return new Set();
    }
  }

  function importing() {
    return !!(window.SshManager && window.SshManager.isImporting && window.SshManager.isImporting());
  }

  async function scan(force) {
    if (!force && cache && Date.now() - cache.at < CACHE_MS) return cache.result;
    if (inflight) return inflight;
    inflight = Promise.resolve(api.sshDiscover(false))
      .then((result) => {
        cache = { at: Date.now(), result: result && result.ok && !result.canceled && result.exists !== false ? result : null };
        return cache.result;
      })
      .catch(() => null)
      .finally(() => { inflight = null; });
    return inflight;
  }

  function unsaved(result, existing) {
    if (!result) return [];
    const saved = new Set((existing || []).map(hostKey));
    const hidden = dismissed();
    return (result.connections || []).filter((connection) => !saved.has(hostKey(connection)) && !hidden.has(hostKey(connection)));
  }

  /** 尚未导入、也没被忽略的本机主机；导入视图打开时返回空 */
  async function pendingHosts(existing, options = {}) {
    if (importing()) return [];
    return unsaved(await scan(options.force), existing);
  }

  function dismiss(hosts) {
    const set = dismissed();
    for (const host of hosts || []) set.add(hostKey(host));
    try {
      localStorage.setItem(DISMISS_KEY, JSON.stringify([...set].slice(-300)));
    } catch { /* 存不下就下次再提示 */ }
  }

  /** 重新扫描拿新的 discoveryId 再导入（旧扫描结果可能已过期或被别处顶掉） */
  async function importAll(existing) {
    const result = await scan(true);
    const hosts = unsaved(result, existing);
    if (!hosts.length) return { ok: true, imported: [], skipped: [] };
    const response = await api.sshImport(result.discoveryId, hosts.map((host) => host.id));
    cache = null;
    return response;
  }

  function bannerHtml(hosts) {
    if (!hosts.length) return "";
    const names = hosts.slice(0, 3).map((host) => host.name).join("、") + (hosts.length > 3 ? ` 等 ${hosts.length} 台` : "");
    return `<div class="ssh-suggest" data-ssh-suggest>` +
      `<span class="ssh-suggest-icon">${ICON}</span>` +
      `<span class="ssh-suggest-text"><span>本机 SSH 配置里有 ${hosts.length} 台服务器还没导入</span><small>${escapeHtml(names)}</small></span>` +
      `<button class="btn" type="button" data-ssh-suggest-review>查看</button>` +
      `<button class="btn btn-send" type="button" data-ssh-suggest-import>全部导入</button>` +
      `<button class="ui-icon-btn" type="button" data-ssh-suggest-dismiss data-tip="这些主机不再提示" aria-label="不再提示">` +
        '<svg viewBox="0 0 16 16"><path d="M4.5 4.5l7 7M11.5 4.5l-7 7" stroke-linecap="round"/></svg></button>' +
    `</div>`;
  }

  /** 把提示渲染进 slot，并绑定按钮；onImported(result) 用于刷新调用方列表，onReview 打开导入视图 */
  async function mount(slot, { existing, onImported, onReview, toast }) {
    if (!slot) return;
    const hosts = await pendingHosts(existing);
    if (!slot.isConnected) return;
    slot.innerHTML = bannerHtml(hosts);
    const banner = slot.querySelector("[data-ssh-suggest]");
    if (!banner) return;
    banner.querySelector("[data-ssh-suggest-review]").addEventListener("click", () => onReview && onReview());
    banner.querySelector("[data-ssh-suggest-dismiss]").addEventListener("click", () => {
      dismiss(hosts);
      slot.innerHTML = "";
    });
    banner.querySelector("[data-ssh-suggest-import]").addEventListener("click", async (event) => {
      const button = event.currentTarget;
      button.disabled = true;
      button.textContent = "导入中…";
      const result = await importAll(existing).catch((error) => ({ ok: false, error: error.message || String(error) }));
      if (!result || !result.ok) {
        button.disabled = false;
        button.textContent = "全部导入";
        if (toast) toast((result && result.error) || "导入 SSH 连接失败", "error");
        return;
      }
      slot.innerHTML = "";
      const imported = (result.imported || []).length;
      const skipped = (result.skipped || []).length;
      if (toast) toast(skipped ? `已导入 ${imported} 台服务器，跳过 ${skipped} 个已有连接` : `已导入 ${imported} 台服务器`, "success", 2800);
      if (toast && (result.jumpWarnings || []).length) toast(result.jumpWarnings.join("；"), "info", 5200);
      if (onImported) onImported(result);
    });
  }

  return { pendingHosts, importAll, dismiss, bannerHtml, mount, invalidate: () => { cache = null; } };
})();
