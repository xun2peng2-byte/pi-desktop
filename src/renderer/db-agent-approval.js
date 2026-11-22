"use strict";

// 模型数据库写操作审批：主进程按数据源权限判定需要确认时推送 db:agentApproval，
// 这里排队弹窗，用户「执行 / 拒绝」后回 db:agentApprovalRespond。超时或工具中止由主进程
// 推送 db:agentApprovalDone 关闭弹窗；多窗口同时弹出，任一窗口作答即在其他窗口收起。
// 权限文案与 agent-permissions.js 保持一致。

window.DbAgentApproval = (() => {
  const MODE_LABELS = { readonly: "只读", ask: "修改需确认", full: "允许修改" };
  const ORIGIN_LABELS = { source: "该数据源单独设置", default: "跟随全局默认", protected: "只读保护" };
  const queue = [];
  let current = null; // { request, overlay }
  let countdownTimer = null;

  const esc = (value) => window.Markdown.escapeHtml(String(value == null ? "" : value));

  function updateQueueBadge() {
    if (!current || !current.overlay) return;
    const badge = current.overlay.querySelector(".db-approval-queue");
    if (!badge) return;
    badge.hidden = !queue.length;
    badge.textContent = queue.length ? `还有 ${queue.length} 条待审批` : "";
  }

  function enqueue(request) {
    if (!request || !request.id) return;
    if ((current && current.request.id === request.id) || queue.some((item) => item.id === request.id)) return;
    queue.push(request);
    pump();
    updateQueueBadge();
  }

  function dismiss(id) {
    const index = queue.findIndex((item) => item.id === id);
    if (index >= 0) queue.splice(index, 1);
    if (current && current.request.id === id) close();
    updateQueueBadge();
  }

  function pump() {
    if (current || !queue.length) return;
    show(queue.shift());
  }

  function remainingText(request) {
    const deadline = Number(request.requestedAt || Date.now()) + Number(request.timeoutMs || 0);
    const seconds = Math.max(0, Math.round((deadline - Date.now()) / 1000));
    return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")} 后自动拒绝`;
  }

  function show(request) {
    const danger = request.level === "danger";
    const overlay = document.createElement("div");
    overlay.className = "modal-overlay db-approval-overlay";
    overlay.innerHTML = `
      <div class="modal db-approval${danger ? " danger" : ""}" role="alertdialog" aria-modal="true" aria-labelledby="db-approval-title">
        <h3 id="db-approval-title">${danger ? "AI 请求执行高危数据库语句" : "AI 请求修改数据库"}<span class="db-approval-queue" ${queue.length ? "" : "hidden"}>${queue.length ? `还有 ${queue.length} 条待审批` : ""}</span></h3>
        <dl class="db-approval-meta">
          <dt>数据源</dt><dd>${esc(request.source && request.source.name)}<span class="db-approval-type">${esc(request.source && request.source.type)}</span></dd>
          ${request.scope ? `<dt>库 / Schema</dt><dd>${esc(request.scope)}</dd>` : ""}
          <dt>权限</dt><dd>${esc(MODE_LABELS[request.mode] || request.mode)}（${esc(ORIGIN_LABELS[request.origin] || "")}）</dd>
          ${request.purpose ? `<dt>用途</dt><dd>${esc(request.purpose)}</dd>` : ""}
        </dl>
        ${(request.reasons || []).length ? `<div class="db-approval-warn">${request.reasons.map(esc).join("<br>")}</div>` : ""}
        <pre class="db-approval-sql"><code>${esc(request.sql)}</code></pre>
        <div class="db-approval-note">执行后立即提交，无法通过 AI 撤销。<span class="db-approval-countdown">${esc(remainingText(request))}</span></div>
        <div class="modal-buttons">
          <button class="btn" type="button" data-approval-copy style="margin-right:auto">复制 SQL</button>
          <button class="btn" data-approval="reject">拒绝</button>
          <button class="btn ${danger ? "btn-stop" : "btn-send"}" data-approval="approve">执行</button>
        </div>
      </div>`;
    overlay.addEventListener("click", (event) => {
      if (event.target.closest("[data-approval-copy]")) {
        if (typeof copyText === "function") copyText(request.sql || "", "已复制 SQL");
        return;
      }
      const button = event.target.closest("[data-approval]");
      if (button) respond(request.id, button.dataset.approval === "approve");
    });
    overlay.addEventListener("keydown", (event) => {
      if (event.key === "Escape") {
        event.preventDefault();
        respond(request.id, false);
      }
    });
    document.body.appendChild(overlay);
    current = { request, overlay };
    // 默认焦点放在「拒绝」：误按回车不会执行写语句。
    overlay.querySelector('[data-approval="reject"]').focus();
    countdownTimer = setInterval(() => {
      const label = overlay.querySelector(".db-approval-countdown");
      if (label) label.textContent = remainingText(request);
    }, 1000);
    const api = window.piDesktop;
    if (!document.hasFocus() && api && typeof api.notifySystem === "function") {
      Promise.resolve(api.notifySystem({
        title: "AI 请求修改数据库",
        body: `${(request.source && request.source.name) || "数据源"}：等待你确认`,
        attention: true,
      })).catch(() => {});
    }
  }

  function close() {
    if (!current) return;
    clearInterval(countdownTimer);
    countdownTimer = null;
    current.overlay.remove();
    current = null;
    pump();
  }

  function respond(id, approved) {
    if (!current || current.request.id !== id) return;
    close();
    window.piDesktop.dbAgentApprovalRespond(id, approved).catch((error) => {
      toast(`提交审批结果失败：${(error && error.message) || error}`, "error");
    });
  }

  function init() {
    const api = window.piDesktop;
    if (!api || typeof api.onDbAgentApproval !== "function") return;
    api.onDbAgentApproval(enqueue);
    api.onDbAgentApprovalDone((message) => message && dismiss(message.id));
    // 渲染层重载时主进程里可能还有等待中的审批
    api.dbAgentApprovalsPending()
      .then((result) => (result && result.ok ? result.approvals : []).forEach(enqueue))
      .catch(() => {});
  }

  init();
  return { enqueue, dismiss };
})();
