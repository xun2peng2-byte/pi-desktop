"use strict";

// ---------------------------------------------------------------------------
// 通知中心：toast 展示 + 通知历史面板 + 系统通知。
//
// 分级原则（详见 notification-classify.js）：
//   - 纯操作反馈（已复制/已保存…）只弹 toast，不进历史；
//   - 错误与需要处理的警告进历史，点开看详情；
//   - 「任务完成」是核心通知：进历史、点亮未读计数、点击一键跳到对应会话；
//     用户已经看到那个会话（正在看 / 打开它 / 切回窗口）时不再算未读，无需点铃铛；
//     正看着它成功跑完时连 toast 也不弹（结果就在眼前）。
//
// 依赖全局：PiNotifications / PiNotificationHistory / PiTooltip（可选）。
// ---------------------------------------------------------------------------

globalThis.NotificationCenter = (function createNotificationCenterModule() {
  const MAX_VISIBLE_TOASTS = 5;
  const TOAST_TTL_MS = { info: 4600, success: 4600, warning: 9000, error: 11000 };

  const SMOKE_ENABLED = typeof location !== "undefined" && location.hash.startsWith("#smoke");

  let ctx = null;
  let store = null;
  let panel = null;
  let listEl = null;
  let countEl = null;
  const live = new Map(); // el -> 定时器（悬停暂停用）

  const classify = (entry) => (globalThis.PiNotifications
    ? globalThis.PiNotifications.classify(entry)
    : { kind: "transient", level: entry && entry.level === "error" ? "error" : "info" });
  const card = (input) => (globalThis.PiNotifications
    ? globalThis.PiNotifications.taskCard(input)
    : { header: input && input.sessionTitle ? `「${input.sessionTitle}」已完成` : "已完成", body: "", level: "success", system: true });
  const subtitle = (item, now) => (globalThis.PiNotifications
    ? globalThis.PiNotifications.itemSubtitle(item, now)
    : "");
  const kindLabel = (item) => (globalThis.PiNotifications
    ? globalThis.PiNotifications.kindLabel({ kind: item.kind, level: item.level })
    : "通知");
  const badgeText = (count) => (globalThis.PiNotifications ? globalThis.PiNotifications.badgeText(count) : "");

  const esc = (value) => {
    const text = value == null ? "" : String(value);
    if (globalThis.Markdown && typeof Markdown.escapeHtml === "function") return Markdown.escapeHtml(text);
    return text.replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
  };

  // -------------------------------------------------------------------------
  // 已读判定：用户已经看着这个会话时，它的通知不该再要求点一次铃铛
  // -------------------------------------------------------------------------

  /** 当前是否真的在看这个会话：它正是活动会话，且有窗口焦点。 */
  function viewingSession(file) {
    if (!file) return false;
    const active = ctx && ctx.currentSession ? ctx.currentSession() : null;
    if (file !== active) return false;
    return typeof document.hasFocus !== "function" || document.hasFocus();
  }

  function markSessionSeen(file) {
    return store.markSessionSeen(file);
  }

  // -------------------------------------------------------------------------
  // toast
  // -------------------------------------------------------------------------

  function clearTimer(el) {
    const timer = live.get(el);
    if (timer) clearTimeout(timer);
    live.delete(el);
  }

  function scheduleDismiss(el) {
    clearTimer(el);
    const ms = Number(el.__piToastMs);
    if (!Number.isFinite(ms) || ms <= 0) return;
    live.set(el, setTimeout(() => dismiss(el), ms));
  }

  function dismiss(el) {
    clearTimer(el);
    if (!el || !el.parentNode) return;
    el.remove();
  }

  function appendDetail(el, detail) {
    if (!detail) return;
    const span = document.createElement("span");
    span.className = "toast-detail";
    span.textContent = detail;
    el.appendChild(span);
  }

  /** 只统计真正的 toast，忽略页面上其它同 class 的静态元素。 */
  function activeToasts() {
    const box = ctx.els.toasts;
    if (!box) return [];
    const all = typeof box.querySelectorAll === "function" ? box.querySelectorAll(".toast") : [];
    return [...all].filter((el) => !el.hasAttribute("data-static"));
  }

  function trimToasts() {
    const all = activeToasts();
    for (const el of all.slice(0, Math.max(0, all.length - MAX_VISIBLE_TOASTS))) dismiss(el);
  }

  function closeLabel() {
    return ctx.ft || ((text) => text);
  }

  function decorate(el) {
    const close = document.createElement("button");
    close.type = "button";
    close.className = "toast-close";
    close.setAttribute("aria-label", closeLabel()("关闭通知"));
    close.innerHTML = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8"/></svg>';
    close.addEventListener("click", (event) => {
      event.stopPropagation();
      dismiss(el);
    });
    el.appendChild(close);
  }

  /**
   * 挂载一个 toast。
   * @param {HTMLElement} el 已填好内容的 toast 元素
   * @param {number|{ms?:number, hoverPause?:boolean}} options 停留毫秒数，或 { ms }
   */
  function mount(el, options) {
    const opts = typeof options === "number" ? { ms: options } : options || {};
    const box = ctx.els.toasts;
    if (!box) return el;
    el.__piToastMs = Number.isFinite(opts.ms) ? opts.ms : TOAST_TTL_MS.info;
    el.__piToastHoverPause = opts.hoverPause !== false;
    // 容器是 polite 播报区；错误要打断用户，单独升级为 alert。
    if (el.classList.contains("error")) el.setAttribute("role", "alert");
    decorate(el);
    if (el.__piToastHoverPause) {
      // 鼠标停在 toast 上说明正在读：暂停倒计时，移开再重新计时。
      el.addEventListener("pointerenter", () => clearTimer(el));
      el.addEventListener("pointerleave", () => scheduleDismiss(el));
    }
    box.appendChild(el);
    trimToasts();
    scheduleDismiss(el);
    return el;
  }

  /**
   * 分级 toast。
   * @param {string} message
   * @param {"info"|"success"|"warning"|"error"} level
   * @param {{ms?:number, detail?:string, recordMessage?:string, sessionFile?:string, sessionTitle?:string, kind?:"task", hoverPause?:boolean, toast?:HTMLElement, silent?:boolean}} options
   *   silent：只进通知中心，不弹 toast（用户已经看着结果时）
   */
  function notify(message, level = "info", options = {}) {
    const text = String(message == null ? "" : message);
    const rule = classify({ kind: options.kind, level, message: text });
    if (options.silent) {
      if (rule.kind !== "transient") record(rule, text, options);
      return null;
    }
    const el = options.toast || document.createElement("div");
    if (!options.toast) {
      el.className = `toast ${rule.level}`;
      el.textContent = text;
      appendDetail(el, options.detail);
    }
    const hasExtra = !!options.detail || el.querySelector(".toast-detail-link");
    const ms = Number.isFinite(options.ms)
      ? options.ms
      : (hasExtra ? Math.max(TOAST_TTL_MS[rule.level] || TOAST_TTL_MS.info, 12000) : TOAST_TTL_MS[rule.level] || TOAST_TTL_MS.info);
    mount(el, { ms, hoverPause: options.hoverPause });
    if (rule.kind !== "transient") record(rule, text, options);
    return el;
  }

  function record(rule, text, options) {
    store.record({
      kind: rule.kind,
      level: rule.level,
      message: options.recordMessage ? String(options.recordMessage) : text,
      detail: options.detail,
      sessionFile: options.sessionFile,
      sessionTitle: options.sessionTitle,
      seen: rule.kind === "task" && viewingSession(options.sessionFile),
    });
  }

  // -------------------------------------------------------------------------
  // 通知中心面板
  // -------------------------------------------------------------------------

  function ensurePanel() {
    if (panel) return panel;
    panel = document.createElement("div");
    panel.id = "notif-panel";
    panel.setAttribute("role", "dialog");
    panel.setAttribute("aria-label", closeLabel()("通知中心"));
    panel.hidden = true;
    panel.innerHTML =
      '<div class="notif-head">' +
      '<span class="notif-title">通知</span>' +
      '<span class="notif-count" hidden></span>' +
      '<button type="button" class="notif-clear">清空</button>' +
      "</div>" +
      '<div class="notif-list"></div>';
    listEl = panel.querySelector(".notif-list");
    countEl = panel.querySelector(".notif-count");
    panel.querySelector(".notif-clear").addEventListener("click", (event) => {
      event.stopPropagation();
      store.clear();
    });
    panel.addEventListener("click", (event) => {
      const row = event.target.closest(".notif-row");
      if (!row || !panel.contains(row)) return;
      event.stopPropagation();
      activateItem(row.dataset.id);
    });
    document.body.appendChild(panel);
    document.addEventListener("click", (event) => {
      if (panel.hidden) return;
      if (panel.contains(event.target)) return;
      if (ctx.els.btnNotifications && ctx.els.btnNotifications.contains(event.target)) return;
      toggle(false);
    });
    document.addEventListener("keydown", (event) => {
      if (event.key !== "Escape" || panel.hidden) return;
      event.stopPropagation();
      toggle(false);
    }, true);
    window.addEventListener("resize", () => {
      if (!panel.hidden) position();
    });
    return panel;
  }

  function activateItem(id) {
    const item = store.list().find((entry) => entry.id === id);
    if (!item) return;
    if (item.sessionFile && ctx.onOpenSession) {
      toggle(false);
      ctx.onOpenSession(item.sessionFile);
      return;
    }
    if (item.detail && ctx.onShowDetail) {
      toggle(false);
      ctx.onShowDetail(item.message, item.detail);
    }
  }

  let unreadSnapshot = new Set();

  function renderRow(item) {
    const row = document.createElement("button");
    row.type = "button";
    const isUnread = unreadSnapshot.has(item.id);
    row.className = `notif-row ${item.kind} ${item.level || "info"}${isUnread ? " unread" : ""}`;
    row.dataset.id = item.id;
    const canOpen = !!(item.sessionFile || item.detail);
    row.title = item.detail ? `${item.message}\n\n${item.detail}` : item.message;
    const openLabel = item.sessionFile ? "跳转" : "查看详情";
    row.innerHTML =
      `<span class="notif-kind">${esc(kindLabel(item))}</span>` +
      '<span class="notif-main">' +
      '<span class="notif-title"></span>' +
      '<span class="notif-sub"></span>' +
      "</span>" +
      (canOpen ? `<span class="notif-open" aria-hidden="true">${openLabel}</span>` : "");
    row.querySelector(".notif-title").textContent = item.message;
    row.querySelector(".notif-sub").textContent = subtitle(item, Date.now());
    return row;
  }

  function render() {
    if (!panel || panel.hidden) return;
    const items = store.list();
    const unread = Math.max(store.unreadTaskCount(), unreadSnapshot.size);
    if (countEl) {
      countEl.hidden = unread <= 0;
      countEl.textContent = unread > 0 ? `${badgeText(unread)} 条未读` : "";
    }
    listEl.innerHTML = "";
    if (!items.length) {
      const empty = document.createElement("div");
      empty.className = "notif-empty";
      empty.textContent = "暂无通知：任务完成后会出现在这里";
      listEl.appendChild(empty);
      return;
    }
    for (const item of items) listEl.appendChild(renderRow(item));
  }

  function updateBadge() {
    const badge = ctx.els.notifBadge;
    if (!badge) return;
    const count = store.unreadTaskCount();
    const text = badgeText(count);
    badge.hidden = !text;
    badge.textContent = text;
    badge.classList.toggle("count", !!text && text.length > 1);
    if (ctx.els.btnNotifications) {
      ctx.els.btnNotifications.classList.toggle("has-unread", !!text);
      const tip = text ? `通知中心 · ${count} 个任务已完成` : "通知中心";
      ctx.els.btnNotifications.setAttribute("aria-label", tip);
      if (globalThis.PiTooltip) PiTooltip.setText(ctx.els.btnNotifications, tip);
      else ctx.els.btnNotifications.dataset.tip = tip;
    }
    if (ctx.api && typeof ctx.api.setNotificationBadge === "function") {
      Promise.resolve(ctx.api.setNotificationBadge(count)).catch(() => {});
    }
  }

  function position() {
    const anchor = ctx.els.btnNotifications;
    if (!anchor || !panel) return;
    const rect = anchor.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const width = Math.min(380, vw * 0.92);
    Object.assign(panel.style, { top: "", right: "", bottom: "", left: "" });
    if (rect.top < vh / 2) {
      // 入口在窗口上半部：向下展开、右对齐
      panel.style.top = `${Math.round(rect.bottom + 6)}px`;
      panel.style.right = `${Math.max(8, Math.round(vw - rect.right - 8))}px`;
      return;
    }
    // 入口在左栏底部（DSH 布局）：向上展开；左栏收成图标轨时贴着图标向右展开
    const left = anchor.closest("#sidebar.collapsed")
      ? rect.right + 8
      : Math.min(rect.left, (anchor.closest("#sidebar")?.getBoundingClientRect().left ?? rect.left) + 8);
    panel.style.left = `${Math.round(Math.max(8, Math.min(left, vw - width - 8)))}px`;
    panel.style.bottom = anchor.closest("#sidebar.collapsed")
      ? `${Math.max(8, Math.round(vh - rect.bottom))}px`
      : `${Math.round(vh - rect.top + 6)}px`;
  }

  function toggle(open) {
    ensurePanel();
    const shouldOpen = open != null ? open : panel.hidden;
    if (!shouldOpen) {
      unreadSnapshot.clear();
      panel.hidden = true;
      if (ctx.els.btnNotifications) ctx.els.btnNotifications.setAttribute("aria-expanded", "false");
      return;
    }
    // 保留本次打开期间的未读高亮快照，同时清零角标，避免未读数一闪而逝
    unreadSnapshot = new Set(store.list().filter((item) => item.kind === "task" && !item.seen).map((item) => item.id));
    position();
    panel.hidden = false;
    render();
    if (ctx.els.btnNotifications) ctx.els.btnNotifications.setAttribute("aria-expanded", "true");
    store.markAllRead();
  }

  // -------------------------------------------------------------------------
  // 任务完成：toast + 通知中心 + 系统通知 + Dock 角标
  // -------------------------------------------------------------------------

  function showSystemNotification(input, summary) {
    if (!summary.system || typeof ctx.api.notifySystem !== "function") return;
    if (input.aborted || input.error) return;
    // 人就在这个窗口前：系统通知纯属打扰（主进程还会再确认一次窗口焦点）。
    if (typeof document.hasFocus === "function" && document.hasFocus()) return;
    try {
      Promise.resolve(ctx.api.notifySystem({
        title: summary.header,
        body: summary.body,
        sessionFile: input.sessionFile || null,
      })).catch(() => {});
    } catch {
      // 系统通知不可用时静默降级为应用内提示
    }
  }

  function showTaskDone(input = {}) {
    const sessionTitle = typeof input.sessionTitle === "string" && input.sessionTitle ? input.sessionTitle : "会话";
    const summary = card({ ...input, sessionTitle });
    // 正在看着这个会话跑完：结果就在眼前，只记进通知中心，不再弹 toast。
    // 出错 / 中断仍然弹，因为需要用户处理。
    const quiet = summary.level === "success" && !input.error && !input.aborted && viewingSession(input.sessionFile);
    const el = notify(summary.header, summary.level, {
      silent: quiet,
      kind: "task",
      // toast 与通知中心用同一句标题，避免「运行失败」在历史里被简化成「失败」。
      recordMessage: summary.header,
      detail: summary.body || undefined,
      sessionFile: input.sessionFile || undefined,
      sessionTitle,
      ms: TOAST_TTL_MS[summary.level] || TOAST_TTL_MS.success,
    });
    if (input.sessionFile && el) {
      el.classList.add("task-done", "clickable");
      el.addEventListener("click", (event) => {
        if (event.target.closest(".toast-close")) return;
        toggle(false);
        ctx.onOpenSession(input.sessionFile);
        dismiss(el);
      });
    }
    showSystemNotification(input, summary);
    if (SMOKE_ENABLED) {
      console.log(`[smoke] notify recorded kind=task unread=${store.unreadTaskCount()} text=${JSON.stringify(summary.header)} file=${input.sessionFile || ""}`);
    }
  }

  function showApproval({ sessionFile, sessionTitle } = {}) {
    const title = `「${sessionTitle || "会话"}」等待你确认`;
    const el = notify(title, "warning", { kind: "task", sessionFile, sessionTitle, ms: 12000 });
    if (el && sessionFile) {
      el.classList.add("clickable");
      el.addEventListener("click", (event) => {
        if (event.target.closest(".toast-close")) return;
        ctx.onOpenSession(sessionFile);
        dismiss(el);
      });
    }
    // 即使应用在前台但正在看别的项目，也要能直接点通知进入待确认会话。
    if (sessionFile && ctx.api && typeof ctx.api.notifySystem === "function") {
      Promise.resolve(ctx.api.notifySystem({ title, body: "点击打开待确认会话", sessionFile, attention: true })).catch(() => {});
    }
  }

  // -------------------------------------------------------------------------
  // 初始化
  // -------------------------------------------------------------------------

  function init(options = {}) {
    ctx = {
      api: options.api || globalThis.api || null,
      els: options.els || {},
      onOpenSession: typeof options.onOpenSession === "function" ? options.onOpenSession : () => {},
      onShowDetail: typeof options.onShowDetail === "function" ? options.onShowDetail : null,
      ft: typeof options.ft === "function" ? options.ft : null,
      currentSession: typeof options.currentSession === "function" ? options.currentSession : null,
    };
    store = globalThis.PiNotificationHistory
      ? PiNotificationHistory.create({
        storage: options.storage,
        listeners: [() => {
          try {
            updateBadge();
            render();
          } catch {
            // 通知中心的渲染问题不能影响触发它的业务事件
          }
        }],
      })
      : { record: () => null, markAllRead() {}, markSessionSeen() {}, unreadTaskCount: () => 0, list: () => [], clear() {} };
    store.markAllRead(); // 重启后不带着上一轮的未读计数回来
    updateBadge();
    // 切回窗口时：正在看的会话若在离开期间跑完了，回来就算已读。
    window.addEventListener("focus", () => markSessionSeen(ctx.currentSession ? ctx.currentSession() : null));
    const anchor = ctx.els.btnNotifications;
    if (anchor) {
      anchor.addEventListener("click", (event) => {
        event.stopPropagation();
        toggle();
      });
    }
    render();
    if (ctx.api && typeof ctx.api.onNotificationClick === "function") {
      ctx.api.onNotificationClick((payload) => {
        const file = payload && payload.sessionFile;
        if (file) ctx.onOpenSession(file);
      });
    }
    return globalThis.NotificationCenter;
  }

  return {
    init,
    notify,
    mount,
    dismiss,
    showTaskDone,
    showApproval,
    togglePanel: toggle,
    updateBadge,
    render,
    markSessionSeen,
    /** 测试用：当前模块持有的事件总线 */
    get store() {
      return store;
    },
  };
})();
