// Artifacts：画廊（全部成品的卡片网格）与单个 Artifact 的标签页。
// 单个 Artifact 的查看/编辑交给 ArtifactViewer.Viewer（与会话侧栏共用）。
"use strict";

/* global escapeHtml, fmtTime, TabsView, WorkspaceTabs, ArtifactViewer */

window.ArtifactsPanel = (() => {
  const { ICONS, typeIcon } = ArtifactViewer;

  let ctx = null;
  let listenersBound = false;
  let menuEl = null;
  let viewer = null;
  const view = {
    kind: null, // "artifacts" | "artifact" | null
    tabId: null,
    visible: false,
    galleryMounted: false,
    loaded: false,
    galleryDirty: true,
    viewerDirty: false,
    deletedViewerId: null,
    lastLoadedAt: 0,
    lastGridSig: "",
    items: [],
    scope: "all",
    query: "",
    loading: false,
    loadError: "",
    listRequest: 0,
  };
  const GALLERY_FRESH_MS = 15000;

  const root = () => document.getElementById("artifacts-panel");
  const api = () => ctx.api;
  const pathKey = (value) => String(value || "").replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();

  function init(context) {
    ctx = context;
    if (listenersBound) return;
    listenersBound = true;
    if (api().onArtifactsChanged) api().onArtifactsChanged(onArtifactsChanged);
    document.addEventListener("click", (event) => {
      if (menuEl && !event.target.closest(".af-menu")) closeMenu();
    });
    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && menuEl) {
        event.preventDefault();
        event.stopPropagation();
        closeMenu();
      }
    });
    window.addEventListener("blur", closeMenu);
  }

  // -------------------------------------------------------------------------
  // 生命周期（由工作区标签驱动）
  // -------------------------------------------------------------------------

  function openContext(tab) {
    const el = root();
    if (!el || !tab) return;
    el.classList.remove("hidden");
    view.tabId = tab.id;
    view.visible = true;
    if (tab.kind === "artifacts") {
      const switchingFromViewer = view.kind === "artifact" || !!viewer;
      if (switchingFromViewer) {
        destroyViewer();
        view.galleryMounted = false;
      }
      view.kind = "artifacts";
      bindRoot(el);
      if (!view.galleryMounted || !el.querySelector(".af-gallery-body")) {
        renderGallery();
        view.galleryMounted = true;
      } else {
        syncGalleryControls(el);
      }
      if (!view.loaded || view.galleryDirty || (Date.now() - view.lastLoadedAt > GALLERY_FRESH_MS)) {
        loadGallery();
      }
      return;
    }
    const switchingFromGallery = view.kind === "artifacts" || view.galleryMounted;
    view.kind = "artifact";
    view.galleryMounted = false;
    view.lastGridSig = "";
    if (!viewer || switchingFromGallery) {
      destroyViewer();
      el.replaceChildren();
      viewer = new ArtifactViewer.Viewer(el, { mode: "tab", ctx });
    }
    const version = tab.version || null;
    tab.version = null; // 卡片指定的版本只在打开那一刻生效，之后切回标签跟随最新
    if (viewer.id !== tab.artifactId || version) {
      viewer.open(tab.artifactId, { version });
      view.viewerDirty = false;
      if (view.deletedViewerId === tab.artifactId) view.deletedViewerId = null;
    } else if (view.deletedViewerId === viewer.id) {
      viewer.markDeleted(viewer.id);
      view.viewerDirty = false;
      view.deletedViewerId = null;
    } else if (view.viewerDirty) {
      viewer.refresh();
      view.viewerDirty = false;
    }
  }

  function syncGalleryControls(el) {
    const search = el.querySelector(".af-search");
    if (search && search.value !== view.query) search.value = view.query;
    el.querySelectorAll("[data-af-scope]").forEach((button) => {
      button.setAttribute("aria-pressed", String(button.dataset.afScope === view.scope));
    });
  }

  function destroyViewer() {
    if (!viewer) return;
    viewer.destroy();
    viewer = null;
  }

  /** 切到其他中栏视图：仅隐藏容器与收起浮层，保留画廊/查看器 DOM，切回时零重建秒开。 */
  function clearContext() {
    closeMenu();
    view.visible = false;
    const el = root();
    if (!el) return;
    el.classList.add("hidden");
  }

  /** 标签被显式关闭：释放查看器与 DOM。 */
  function closeContext(tabId) {
    if (tabId && tabId !== view.tabId) return;
    closeMenu();
    destroyViewer();
    view.kind = null;
    view.tabId = null;
    view.visible = false;
    view.galleryMounted = false;
    view.lastGridSig = "";
    view.listRequest++;
    const el = root();
    if (!el) return;
    el.classList.add("hidden");
    el.replaceChildren();
  }

  function contextActiveTab() {
    return null;
  }

  function onArtifactsChanged(payload) {
    view.galleryDirty = true;
    const affectsViewer = !!(viewer && payload && payload.id && payload.id === viewer.id);
    if (!view.visible) {
      if (affectsViewer) {
        view.viewerDirty = true;
        if (payload.deleted) view.deletedViewerId = payload.id;
      }
      return;
    }
    if (view.kind === "artifacts") {
      loadGallery();
      return;
    }
    if (!affectsViewer) return;
    if (payload.deleted) viewer.markDeleted(payload.id);
    else viewer.refresh();
    view.viewerDirty = false;
    view.deletedViewerId = null;
  }

  // -------------------------------------------------------------------------
  // 画廊
  // -------------------------------------------------------------------------

  async function loadGallery() {
    const request = ++view.listRequest;
    view.loading = true;
    try {
      const result = await api().artifactsList();
      if (request !== view.listRequest) return;
      if (!result || !result.ok) throw new Error((result && result.error) || "读取 Artifacts 失败");
      view.items = result.items || [];
      view.loadError = "";
      view.loaded = true;
      view.galleryDirty = false;
      view.lastLoadedAt = Date.now();
    } catch (error) {
      if (request !== view.listRequest) return;
      view.loadError = errorText(error);
    } finally {
      if (request === view.listRequest) {
        view.loading = false;
        if (view.kind === "artifacts" && view.galleryMounted) renderGalleryGrid();
      }
    }
  }

  function visibleItems() {
    const cwd = pathKey(ctx.state.cwd);
    const query = view.query.trim().toLowerCase();
    return view.items.filter((item) => {
      if (view.scope === "project" && pathKey(item.cwd) !== cwd) return false;
      return !query || item.title.toLowerCase().includes(query) || String(item.typeLabel || "").toLowerCase().includes(query);
    });
  }

  function renderGallery() {
    const el = root();
    el.innerHTML =
      '<header class="ui-panel-head af-gallery-head">' +
      `<span class="ui-panel-title">${ICONS.grid}Artifacts</span>` +
      '<div class="ui-seg af-segment" role="group" aria-label="范围">' +
      `<button type="button" data-af-scope="all" aria-pressed="${view.scope === "all"}">全部</button>` +
      `<button type="button" data-af-scope="project" aria-pressed="${view.scope === "project"}">当前项目</button>` +
      '</div>' +
      '<div class="ui-panel-actions">' +
      `<input class="af-search" type="search" placeholder="搜索标题或类型" value="${escapeHtml(view.query)}" aria-label="搜索 Artifacts">` +
      '<span class="ui-panel-sep" aria-hidden="true"></span>' +
      '<button type="button" class="ui-icon-btn" data-af-close data-tip="回到会话" aria-label="回到会话"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4.5 4.5l7 7M11.5 4.5l-7 7"/></svg></button>' +
      '</div>' +
      '</header>' +
      '<div class="af-gallery"><div class="af-gallery-body"></div></div>';
    renderGalleryGrid();
  }

  function cardHtml(item) {
    const project = item.cwd ? ctx.projectName(item.cwd) : "无项目";
    const versions = item.versions && item.versions.length > 1 ? ` · ${item.versions.length} 个版本` : "";
    return `<article class="af-card" data-af-id="${escapeHtml(item.id)}">` +
      `<button type="button" class="af-card-open" data-af-open="${escapeHtml(item.id)}" aria-label="${escapeHtml(`打开 ${item.title}`)}">` +
      `<span class="af-thumb af-thumb--${escapeHtml(item.type)}">` +
      `<span class="af-thumb-fallback">${typeIcon(item.type)}</span>` +
      `<img src="pi-artifact://${escapeHtml(item.id)}/thumb?v=${item.version}" alt="" loading="lazy" draggable="false">` +
      '</span>' +
      '<span class="af-card-body">' +
      `<span class="af-card-title">${escapeHtml(item.title)}</span>` +
      `<span class="af-card-meta"><span class="af-type-badge">${escapeHtml(item.typeLabel || item.type)}</span>` +
      `<span>${escapeHtml(project)} · v${item.version}${versions} · ${escapeHtml(fmtTime(item.updatedAt))}</span></span>` +
      '</span>' +
      '</button>' +
      `<button type="button" class="af-card-more" data-af-menu="${escapeHtml(item.id)}" aria-label="更多操作" data-tip="更多操作">${ICONS.more}</button>` +
      '</article>';
  }

  function renderGalleryGrid() {
    const body = root()?.querySelector(".af-gallery-body");
    if (!body) return;
    if (view.loadError) {
      const sig = `err:${view.loadError}`;
      if (sig === view.lastGridSig) return;
      view.lastGridSig = sig;
      body.innerHTML = `<div class="af-empty"><strong>读取失败</strong><span>${escapeHtml(view.loadError)}</span><button type="button" class="btn" data-af-retry>重试</button></div>`;
      return;
    }
    if (view.loading && !view.items.length) {
      if (view.lastGridSig === "loading") return;
      view.lastGridSig = "loading";
      body.innerHTML = '<div class="af-empty"><span class="spinner"></span><span>正在读取…</span></div>';
      return;
    }
    const items = visibleItems();
    if (!items.length) {
      const filtered = view.items.length > 0;
      const sig = `empty:${filtered}`;
      if (sig === view.lastGridSig) return;
      view.lastGridSig = sig;
      body.innerHTML = '<div class="af-empty ui-empty-state">' +
        `<span class="ui-empty-state-icon">${ICONS.grid}</span>` +
        `<div class="ui-empty-state-title">${filtered ? "没有符合条件的 Artifact" : "还没有 Artifact"}</div>` +
        `<div class="ui-empty-state-desc">${filtered ? "换个关键词，或切换到「全部」。" : "让模型做一个网页小工具、数据看板、报告或图示，它会自动生成 Artifact 并出现在这里，每次修改都保留版本。"}</div>` +
        (filtered ? '<div class="ui-empty-state-actions"><button type="button" class="btn" data-af-reset-filter>清除筛选并查看全部</button></div>' : "") +
        '</div>';
      return;
    }
    const sig = items.map((item) => `${item.id}:${item.version}:${item.updatedAt}:${item.title}`).join("|");
    if (sig === view.lastGridSig) return;
    view.lastGridSig = sig;
    body.innerHTML = `<div class="af-count">${items.length} 个 Artifact</div><div class="af-grid">${items.map(cardHtml).join("")}</div>`;
  }

  // -------------------------------------------------------------------------
  // 操作
  // -------------------------------------------------------------------------

  async function runAction(act, id, version) {
    const call = {
      export: () => api().artifactsExport(id, version),
      reveal: () => api().artifactsReveal(id, version),
      "open-default": () => api().artifactsOpenDefault(id, version),
    }[act];
    if (call) {
      const result = await call();
      if (result && result.ok && act === "export" && result.file) ctx.toast(`已导出到 ${result.file}`);
      if (!result || (!result.ok && !result.cancelled)) throw new Error((result && result.error) || "操作失败");
      return;
    }
    if (act === "delete") return deleteArtifact(id);
    if (act === "session") {
      const item = view.items.find((entry) => entry.id === id) || null;
      if (item && item.sessionFile) {
        const opened = await ctx.openSession(item.sessionFile);
        if (opened === false) ctx.toast("来源会话已不存在或无法打开", "warning");
      }
      return;
    }
    if (act === "open") return WorkspaceTabs.openArtifactTab(id, { title: view.items.find((entry) => entry.id === id)?.title });
  }

  async function deleteArtifact(id) {
    const item = view.items.find((entry) => entry.id === id) || null;
    const ok = await ctx.confirmDialog({
      title: "删除 Artifact",
      message: `确定删除「${item ? item.title : id}」及其全部 ${item && item.versions ? item.versions.length : ""} 个版本吗？此操作无法撤销。`,
      okText: "删除",
      danger: true,
    });
    if (!ok) return;
    const result = await api().artifactsDelete(id);
    if (!result || !result.ok) throw new Error((result && result.error) || "删除失败");
    if (window.WorkspaceTabs) WorkspaceTabs.closeArtifactTab(id);
    view.items = view.items.filter((entry) => entry.id !== id);
    if (view.kind === "artifacts") renderGalleryGrid();
    ctx.toast("已删除 Artifact");
  }

  function openMenu(id, anchor) {
    closeMenu();
    const item = view.items.find((entry) => entry.id === id);
    if (!item) return;
    const items = [
      { act: "open", label: "打开" },
      { act: "session", label: "打开来源会话", disabled: !item.sessionFile },
      { sep: true },
      { act: "export", label: "导出…" },
      { act: "reveal", label: "在文件管理器中显示" },
      { act: "open-default", label: "用默认应用打开" },
      { sep: true },
      { act: "delete", label: "删除", danger: true },
    ];
    const menu = document.createElement("div");
    menu.className = "wtab-menu af-menu";
    menu.innerHTML = TabsView.ctxMenuHtml(items);
    document.body.appendChild(menu);
    const rect = anchor.getBoundingClientRect();
    menu.style.left = Math.max(4, Math.min(rect.right - menu.offsetWidth, window.innerWidth - menu.offsetWidth - 4)) + "px";
    menu.style.top = Math.max(4, Math.min(rect.bottom + 4, window.innerHeight - menu.offsetHeight - 4)) + "px";
    menuEl = menu;
    menu.addEventListener("click", (event) => {
      const button = event.target.closest("[data-act]");
      if (!button || button.disabled) return;
      closeMenu();
      runAction(button.dataset.act, id, null).catch((error) => ctx.toast(errorText(error), "error"));
    });
  }

  function closeMenu() {
    if (!menuEl) return;
    menuEl.remove();
    menuEl = null;
  }

  function bindRoot(el) {
    if (el.dataset.afBound) return;
    el.dataset.afBound = "1";
    el.addEventListener("click", (event) => {
      if (view.kind !== "artifacts") return;
      const open = event.target.closest("[data-af-open]");
      if (open) return runAction("open", open.dataset.afOpen).catch((error) => ctx.toast(errorText(error), "error"));
      const more = event.target.closest("[data-af-menu]");
      if (more) {
        event.stopPropagation();
        return openMenu(more.dataset.afMenu, more);
      }
      const scope = event.target.closest("[data-af-scope]");
      if (scope) {
        view.scope = scope.dataset.afScope === "project" ? "project" : "all";
        el.querySelectorAll("[data-af-scope]").forEach((button) => button.setAttribute("aria-pressed", String(button === scope)));
        return renderGalleryGrid();
      }
      if (event.target.closest("[data-af-close]")) return window.WorkspaceTabs && WorkspaceTabs.togglePanel("artifacts");
      if (event.target.closest("[data-af-retry]")) return loadGallery();
      if (event.target.closest("[data-af-reset-filter]")) {
        view.scope = "all";
        view.query = "";
        const search = el.querySelector(".af-search");
        if (search) search.value = "";
        el.querySelectorAll("[data-af-scope]").forEach((button) => button.setAttribute("aria-pressed", String(button.dataset.afScope === "all")));
        return renderGalleryGrid();
      }
    });
    el.addEventListener("input", (event) => {
      if (view.kind !== "artifacts" || !event.target.matches(".af-search")) return;
      view.query = event.target.value;
      renderGalleryGrid();
    });
    // 缩略图生成失败（或页面空白）时保留类型图标占位
    el.addEventListener("error", (event) => {
      if (event.target.matches && event.target.matches(".af-thumb img")) event.target.closest(".af-thumb").classList.add("af-thumb--missing");
    }, true);
    el.addEventListener("load", (event) => {
      if (event.target.matches && event.target.matches(".af-thumb img")) event.target.closest(".af-thumb").classList.add("af-thumb--ready");
    }, true);
  }

  return { init, openContext, clearContext, closeContext, contextActiveTab };
})();
