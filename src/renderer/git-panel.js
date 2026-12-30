// Git 管理面板 —— 生命周期 / 数据加载 / 渲染编排 / 事件分发
// 操作实现（提交、分支、远端、AI）在 git-panel-ops.js；HTML 构建在 git-panel-views.js
"use strict";

/* global GitViews, GitPanelOps, GitProjectPicker, GitCloneDialog, SitePublishUi, FrontendPackUi, GitDiffView, GitModel, escapeHtml, refreshGitButton, renderProjects */

window.GitPanel = (() => {
  let ctx = null; // app.js 注入：{ api, state, els, toast, confirmDialog, showErrorToast, showErrorDetail }

  /** 每个仓库标签一份的上下文状态（切标签时快照/恢复） */
  function freshCtxState() {
    return {
      tab: "history", // history | branches | diff
      busy: null, // 正在执行的耗时操作标签
      status: null,
      notRepo: false,
      loadError: null,
      branches: null,
      log: null,
      histRef: "", // 历史过滤：分支 / 标签
      histQuery: "", // 历史过滤：搜索词
      detailHash: "",
      detail: null,
      detailLoading: false,
      diffTarget: null, // { file, staged, untracked, commit, commitShort }
      diffData: null, // { diff, truncated, lineOps, lineOpsReason, fingerprint }
      diffLoading: false,
      diffSel: new Set(), // 选中的改动行（"块号:行号"），用于按行暂存 / 回滚
      diffAnchor: "", // Shift 连选的起点
      logHasMore: false,
      logLoadingMore: false,
      graphRows: null, // 与 log 一一对应的提交图行（GitModel.GraphLayout 增量生成）
      undoEntry: null, // 可撤销的上一次操作 { id, kind, label }
      conflictData: null,
      conflictDraft: "",
      checked: new Set(), // 勾选的提交项 key（"staged:p" / "unstaged:p" / "?? p"）
      checkedTouched: false, // 用户手动改过勾选后不再自动重置
      amend: false,
      generating: false,
      committing: false,
      branchPopOpen: false,
      popQuery: "", // 分支弹窗搜索词
      popCollapsed: new Set(["remote", "tags"]), // 弹窗分区折叠（默认折叠远程/标签）
      popForm: null, // 内联表单：{ mode: "create", startPoint } | { mode: "rename", target }
      popExpanded: "", // 弹窗中已展开操作条的分支名（手风琴，同时只展开一行）
      ctxMenu: null, // 右键菜单：{ type:"commit", hash… } | { type:"file", key, kind, path, status… }（坐标相对面板）
      aiPopOpen: false,
      sitePublish: null,
      frontendPack: null,
      commitMsg: "",
    };
  }

  const CTX_KEYS = Object.keys(freshCtxState());
  const LOG_PAGE = 200;
  const DIFF_PREF_KEY = "piDesktop.gitDiff";

  const gp = Object.assign(
    {
      open: false,
      cwd: null, // 当前上下文绑定的仓库目录（null = 跟随当前项目）
      lastRefreshAt: 0,
      aiDefaultPrompt: "",
      diffMode: "unified", // 差异布局偏好（全局）：unified | split
      diffIgnoreWs: false,
    },
    freshCtxState()
  );
  const graphLayouts = new WeakMap(); // log 数组 -> 增量分道布局（翻页时继续追加）

  const contextStore = new Map(); // cwd -> 上下文快照（切回标签时恢复视图状态）
  let contextEpoch = 0; // 每次切换上下文 +1：作废在途的异步响应，防止 A 仓库数据渲染到 B 标签

  function snapshotCtx() {
    const s = {};
    for (const k of CTX_KEYS) {
      const v = gp[k];
      s[k] = v instanceof Set ? new Set(v) : v;
    }
    const ta = msgEl();
    if (ta) s.commitMsg = ta.value; // 提交草稿只在 close() 时落 gp，切标签先从 DOM 现取
    return s;
  }

  function applyCtx(snap) {
    for (const k of CTX_KEYS) {
      const v = snap[k];
      gp[k] = v instanceof Set ? new Set(v) : v;
    }
    // 跨仓库无意义的易失状态一律复位
    gp.busy = null;
    gp.generating = false;
    gp.committing = false;
    gp.detailLoading = false;
    gp.diffLoading = false;
    gp.logLoadingMore = false;
    gp.branchPopOpen = false;
    gp.aiPopOpen = false;
    gp.ctxMenu = null;
    gp.popForm = null;
  }

  const AI_SAVE_DEBOUNCE_MS = 400;
  const AI_STORAGE_KEY = "piDesktop.gitAi";
  const HIST_STORAGE_KEY = "piDesktop.gitHist";
  let aiSaveTimer = null;
  let sitePublishUi = null;
  let frontendPackUi = null;
  let projectPicker = null;
  let detailSeq = 0;

  /** 历史过滤按仓库记忆：有绑定 cwd 用仓库级 key，否则用全局 key（旧版数据兼容） */
  function histKey() {
    return gp.cwd ? `${HIST_STORAGE_KEY}:${gp.cwd}` : HIST_STORAGE_KEY;
  }

  function loadHistFilters() {
    try {
      return JSON.parse(localStorage.getItem(histKey())) || {};
    } catch {
      return {};
    }
  }

  function saveHistFilters() {
    localStorage.setItem(histKey(), JSON.stringify({ ref: gp.histRef, q: gp.histQuery }));
  }

  // ---------------------------------------------------------------------------
  // 初始化与上下文
  // ---------------------------------------------------------------------------

  function loadDiffPrefs() {
    try {
      const saved = JSON.parse(localStorage.getItem(DIFF_PREF_KEY)) || {};
      gp.diffMode = saved.mode === "split" ? "split" : "unified";
      gp.diffIgnoreWs = !!saved.ignoreWs;
    } catch {
      // 偏好读取失败时用默认值
    }
  }

  function saveDiffPrefs() {
    try {
      localStorage.setItem(DIFF_PREF_KEY, JSON.stringify({ mode: gp.diffMode, ignoreWs: gp.diffIgnoreWs }));
    } catch {
      // 存不下偏好不影响使用
    }
  }

  function init(context) {
    ctx = context;
    loadDiffPrefs();
    sitePublishUi = typeof SitePublishUi === "undefined" ? null : SitePublishUi.create({ ctx, gp, renderHeader, refreshAll });
    frontendPackUi = FrontendPackUi.create({ ctx, gp, renderHeader, refreshAll });
    projectPicker = GitProjectPicker.create({ ctx, gp, repoCwd, choose: switchProject, clone: cloneRepository });
    if (sitePublishUi) ctx.api.onGitSitePublishEvent((event) => sitePublishUi.onEvent(event));
    ctx.api.onGitFrontendPackEvent((event) => frontendPackUi.onEvent(event));
    ctx.api.gitProjAiDefaults().then((d) => {
      if (d && d.ok) gp.aiDefaultPrompt = d.prompt;
    });
    const panel = panelEl();
    if (typeof window !== "undefined" && window.UiSelect) window.UiSelect.bind(panel);
    panel.addEventListener("click", onPanelClick);
    panel.addEventListener("change", onPanelChange);
    panel.addEventListener("input", onPanelInput);
    panel.addEventListener("keydown", onPanelKeydown);
    panel.addEventListener("contextmenu", onPanelContextMenu);
    // scroll 不冒泡：捕获阶段监听历史列表滚到底，自动加载下一页
    panel.addEventListener("scroll", onPanelScroll, true);
    document.addEventListener("click", onDocumentClick);
    projectPicker.bind(panel);
    document.addEventListener("keydown", (e) => {
      if (isUndoShortcut(e)) {
        e.preventDefault();
        GitPanelOps.doUndo(ctx, gp, afterOp);
        return;
      }
      if (e.key !== "Escape" || !gp.open) return;
      // 标签页模式：Git 标签不是当前标签时不响应
      if (window.WorkspaceTabs && !WorkspaceTabs.isActive("git")) return;
      if (document.querySelector(".modal-overlay:not(.hidden)")) return;
      if (gp.ctxMenu) return closeCtxMenu();
      if (projectPicker.isOpen()) return projectPicker.close();
      if (gp.branchPopOpen) return closeBranchPop();
      if (gp.aiPopOpen) return closeAiPop();
      requestClose();
    });
    refreshButton();
  }

  function panelEl() {
    return document.getElementById("git-panel");
  }

  /** Ctrl/⌘+Z：Git 视图激活、焦点不在输入框、没有弹窗时撤销上一次 Git 操作 */
  function isUndoShortcut(e) {
    if (!gp.open || !gp.undoEntry || e.shiftKey || e.altKey || !(e.metaKey || e.ctrlKey) || e.key.toLowerCase() !== "z") return false;
    if (window.WorkspaceTabs && !WorkspaceTabs.isActive("git")) return false;
    if (document.querySelector(".modal-overlay:not(.hidden)")) return false;
    const el = document.activeElement;
    if (el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName))) return false;
    return panelEl().contains(el) || el === document.body || !el;
  }

  function repoCwd() {
    return gp.cwd || ctx.state.cwd || "";
  }

  /** 无项目会话的内部工作目录：不应在这里建仓库，引导用户打开项目 */
  function inEmptyProject() {
    return isEmptyProjectCwd(repoCwd());
  }

  /** 非仓库提示：显示项目名，完整路径放在悬停提示里，避免长路径折成多行 */
  const GIT_ICON = '<svg viewBox="0 0 16 16"><circle cx="4.5" cy="4" r="1.8"/><circle cx="4.5" cy="12" r="1.8"/><circle cx="11.5" cy="6" r="1.8"/><path d="M4.5 5.8v4.4M11.5 7.8c0 2.4-2.4 3-4.6 2.2" stroke-linecap="round"/></svg>';

  function notRepoHint() {
    if (inEmptyProject()) return "当前会话没有绑定项目。打开一个项目文件夹后即可使用版本管理。";
    const cwd = repoCwd();
    const name = cwd ? projectName(cwd) : cwd;
    const where = name ? `<b data-tip="${escapeHtml(cwd)}">${escapeHtml(name)}</b> ` : "";
    return `${where}还没有初始化 git 仓库。初始化后即可查看改动、提交和管理分支。`;
  }

  function notRepoActions() {
    const primary = inEmptyProject()
      ? '<button class="btn btn-send" id="gp-open-project">打开项目文件夹…</button>'
      : '<button class="btn btn-send" id="gp-init-repo">初始化 Git 仓库</button>';
    return `<div class="ui-empty-state-actions">${primary}<button class="btn" id="gp-clone-repo">克隆仓库…</button></div>` +
      recentProjectChoices();
  }

  /** 没绑定项目时：工作区里已有的项目直接列出来，一键切过去 */
  function recentProjectChoices() {
    if (!inEmptyProject()) return "";
    const projects = (ctx.state.projects || []).filter((cwd) => cwd && !isEmptyProjectCwd(cwd)).slice(0, 5);
    if (!projects.length) return "";
    return '<div class="ui-empty-state-list"><div class="ui-empty-state-label">已有项目</div>' +
      projects.map((cwd) =>
        `<button class="ui-choice" type="button" data-gp-project="${escapeHtml(cwd)}">${GIT_ICON}` +
        `<span class="ui-choice-text">${escapeHtml(projectName(cwd))}<small>${escapeHtml(cwd)}</small></span>` +
        '<span class="ui-choice-go">打开 ›</span></button>'
      ).join("") + "</div>";
  }

  /** 克隆仓库：按需加载克隆对话框，完成后把目录加入工作区并切到新仓库 */
  async function cloneRepository() {
    projectPicker.close();
    if (!window.GitCloneDialog && window.LazyPanels) {
      await LazyPanels.loadScript("git-clone-dialog.js");
    }
    const projects = (ctx.state.projects || []).filter((cwd) => !isEmptyProjectCwd(cwd));
    const hint = inEmptyProject() ? projects[0] || "" : repoCwd();
    const dir = await GitCloneDialog.open(ctx, { hintCwd: hint });
    if (!dir) return null;
    try {
      const projects = await ctx.api.addProject(dir);
      if (!projects) return null;
      ctx.state.projects = projects;
      if (typeof renderProjects === "function") renderProjects();
    } catch (error) {
      ctx.toast(`已克隆到 ${dir}，但加入项目列表失败：${error.message || error}`, "error", 6000);
    }
    ctx.toast(`已克隆到 ${dir}`, "success", 4000);
    await switchProject(dir);
    return dir;
  }

  async function initRepo(button) {
    const cwd = repoCwd();
    if (!cwd || gp.busy) return;
    gp.busy = true;
    button.disabled = true;
    button.textContent = "正在初始化…";
    try {
      const result = await ctx.api.gitInit(cwd);
      if (!result || !result.ok) throw new Error((result && result.error) || "初始化失败");
      ctx.toast(`已在 ${projectName(cwd)} 初始化 git 仓库`, "success", 2500);
    } catch (error) {
      ctx.toast(`初始化 git 仓库失败：${error.message || error}`, "error", 5000);
    } finally {
      gp.busy = false;
    }
    await refreshAll();
    refreshButton();
  }

  function msgEl() {
    return document.getElementById("gp-msg");
  }

  function isOpen() {
    return gp.open;
  }

  // ---------------------------------------------------------------------------
  // 打开 / 关闭 / 项目切换
  // ---------------------------------------------------------------------------

  function open() {
    openContext(null); // 旧入口：跟随当前项目
  }

  const WARM_REFRESH_MS = 3500;

  /** 标签页模式入口：切换到指定仓库的上下文（热切回立即显屏，不阻塞于 gitSetContext 与全量刷新） */
  async function openContext(cwd) {
    if (gp.open && gp.cwd === cwd) {
      gp.contextActive = true;
      panelEl().classList.remove("hidden");
      const epoch = contextEpoch;
      const stale = !gp.status || (Date.now() - gp.lastRefreshAt > WARM_REFRESH_MS);
      Promise.resolve(ctx.api.gitSetContext(cwd)).then(() => {
        if (!gp.open || !gp.contextActive || epoch !== contextEpoch) return;
        if (stale) {
          refreshAll();
          if (sitePublishUi) sitePublishUi.refreshStatus();
          frontendPackUi.refreshStatus();
        }
      }).catch(() => {});
      return;
    }
    projectPicker.close();
    if (gp.open) contextStore.set(gp.cwd, snapshotCtx());
    const snap = contextStore.get(cwd);
    applyCtx(snap || freshCtxState());
    if (!snap) {
      const f = loadHistFilters();
      gp.histRef = f.ref || "";
      gp.histQuery = f.q || "";
    }
    gp.cwd = cwd;
    gp.open = true;
    gp.contextActive = true;
    gp.lastRefreshAt = 0;
    const epoch = ++contextEpoch;
    detailSeq++; // 作废在途的详情请求
    panelEl().classList.remove("hidden");
    renderShell();
    await ctx.api.gitSetContext(cwd);
    if (!gp.open || !gp.contextActive || epoch !== contextEpoch) return;
    refreshAll();
    if (sitePublishUi) sitePublishUi.refreshStatus();
    frontendPackUi.refreshStatus();
  }

  /** 标签关闭：丢弃该仓库快照；若是当前展示的上下文则收起面板并解绑路由 */
  function closeContext(cwd) {
    contextStore.delete(cwd);
    if (gp.cwd !== cwd) return;
    gp.open = false;
    gp.contextActive = false;
    gp.lastRefreshAt = 0;
    contextEpoch++;
    ctx.api.gitSetContext(null);
    panelEl().classList.add("hidden");
  }

  /** 切到非 Git 视图：路由解绑回当前项目；仅当 Git 绑定的是其他仓库时才需要重查顶栏分支按钮 */
  function clearContext() {
    if (!gp.open || !gp.contextActive) return;
    gp.contextActive = false;
    ctx.api.gitSetContext(null);
    if (gp.cwd && gp.cwd !== ctx.state.cwd) refreshButton();
  }

  function close(opts) {
    gp.open = false;
    gp.contextActive = false;
    gp.branchPopOpen = false;
    const ta = msgEl();
    if (ta) gp.commitMsg = ta.value; // 保留草稿，下次打开恢复（PyCharm 同行为）
    panelEl().classList.add("hidden");
    if (!opts || opts.focusInput !== false) ctx.els.input.focus();
  }

  /** 面板内的关闭入口：标签页模式下由标签管理器关掉当前 Git 标签 */
  function requestClose() {
    if (window.WorkspaceTabs) return WorkspaceTabs.closeTab(`git:${gp.cwd || ""}`);
    close();
  }

  /** 头部项目切换：Git 视图只有一个，切仓库即重绑它的上下文 */
  function switchProject(cwd) {
    if (window.WorkspaceTabs) return WorkspaceTabs.openGitTab(cwd);
    return openContext(cwd);
  }

  /** 项目切换后：只更新顶栏按钮（Git 标签各自绑定仓库，不随当前项目变化） */
  function onProjectChanged() {
    refreshButton();
  }

  /** 顶栏分支按钮：轻量 status 查询（本地 git，毫秒级） */
  function refreshButton() {
    return refreshGitButton();
  }

  // ---------------------------------------------------------------------------
  // 数据加载
  // ---------------------------------------------------------------------------

  async function refreshAll() {
    if (!gp.open) return;
    const epoch = contextEpoch;
    const cwd = gp.cwd || ctx.state.cwd;
    const [st, undoInfo] = await Promise.all([
      ctx.api.gitWorkspaceChanges(cwd),
      ctx.api.gitProjUndoPeek ? ctx.api.gitProjUndoPeek(cwd).catch(() => null) : null,
    ]);
    if (!gp.open || epoch !== contextEpoch || cwd !== (gp.cwd || ctx.state.cwd)) return; // 期间切换了仓库上下文
    if (!st || !st.ok) {
      gp.status = null;
      gp.notRepo = !!(st && st.notRepo);
      gp.loadError = (st && st.error) || "未知错误";
      renderShell();
      refreshButton();
      return;
    }
    const recovering = gp.notRepo || !!gp.loadError;
    gp.notRepo = false;
    gp.loadError = null;
    gp.status = st;
    gp.lastRefreshAt = Date.now();
    gp.undoEntry = (undoInfo && undoInfo.ok && undoInfo.entry) || null;
    if (recovering) renderShell(); // 从「非仓库 / 加载失败」页恢复（如刚 git init）：先重建主界面骨架
    syncChecked();
    renderHeader();
    renderChanges();
    updateCommitControls();
    updateButtonFromStatus(st);
    loadRightPane();
  }

  /** 仅刷新状态（暂存/丢弃等轻量操作后；不重载历史与分支） */
  async function refreshStatus() {
    const epoch = contextEpoch;
    const cwd = gp.cwd || ctx.state.cwd;
    const st = await ctx.api.gitWorkspaceChanges(cwd);
    if (!gp.open || epoch !== contextEpoch || cwd !== (gp.cwd || ctx.state.cwd) || !st || !st.ok) return;
    gp.status = st;
    syncChecked();
    renderHeader();
    renderChanges();
    updateCommitControls();
    updateButtonFromStatus(st);
  }

  async function loadRightPane() {
    const epoch = contextEpoch;
    const ref = gp.histRef;
    const [logRes, brRes] = await Promise.all([ctx.api.gitProjLog({ branch: ref, skip: 0, limit: LOG_PAGE }), ctx.api.gitProjBranches()]);
    if (!gp.open || epoch !== contextEpoch) return;
    if (ref === gp.histRef) setLog(logRes);
    gp.branches = brRes && brRes.ok ? brRes : { local: [], remote: [], tags: [] };
    renderTabContent();
    if (gp.branchPopOpen) renderBranchPop();
  }

  /** 第一页历史：重建提交图 */
  function setLog(r) {
    gp.log = r && r.ok ? r.commits : [];
    gp.logHasMore = !!(r && r.ok && r.hasMore);
    gp.logLoadingMore = false;
    const layout = new GitModel.GraphLayout();
    gp.graphRows = gp.log.map((c) => layout.append(c));
    graphLayouts.set(gp.log, layout);
  }

  /** 按当前过滤条件重载历史（切换分支 / 标签时） */
  async function reloadLog() {
    gp.log = null;
    gp.graphRows = null;
    renderTabContent();
    const epoch = contextEpoch;
    const ref = gp.histRef;
    const r = await ctx.api.gitProjLog({ branch: ref, skip: 0, limit: LOG_PAGE });
    if (!gp.open || epoch !== contextEpoch || ref !== gp.histRef) return;
    setLog(r);
    renderTabContent();
  }

  /** 下一页历史：沿用同一个分道布局继续追加，页边界的分支线不断开 */
  async function loadMoreLog() {
    if (!gp.log || !gp.logHasMore || gp.logLoadingMore) return;
    const epoch = contextEpoch;
    const ref = gp.histRef;
    const log = gp.log;
    gp.logLoadingMore = true;
    renderHistoryRows();
    const r = await ctx.api.gitProjLog({ branch: ref, skip: log.length, limit: LOG_PAGE });
    if (!gp.open || epoch !== contextEpoch || ref !== gp.histRef || gp.log !== log) return;
    gp.logLoadingMore = false;
    if (!r || !r.ok) {
      ctx.showErrorToast("加载更多提交失败", r && r.error);
      renderHistoryRows();
      return;
    }
    // 两次读取之间有新提交时偏移会错位，按 hash 去重
    const seen = new Set(log.map((c) => c.hash));
    const layout = graphLayouts.get(log);
    for (const c of r.commits) {
      if (seen.has(c.hash)) continue;
      log.push(c);
      if (layout && gp.graphRows) gp.graphRows.push(layout.append(c));
    }
    gp.logHasMore = r.hasMore;
    renderHistoryRows();
  }

  function onPanelScroll(e) {
    const el = e.target;
    if (!el || el.id !== "gp-hist-rows" || !gp.logHasMore || gp.logLoadingMore) return;
    if (el.scrollTop + el.clientHeight >= el.scrollHeight - 240) loadMoreLog();
  }

  /** 历史搜索：本地按 subject / hash / author 过滤 */
  function filteredLog() {
    const q = gp.histQuery.trim().toLowerCase();
    if (!q || !gp.log) return gp.log || [];
    return gp.log.filter(
      (c) =>
        c.subject.toLowerCase().includes(q) ||
        c.hash.toLowerCase().startsWith(q) ||
        c.author.toLowerCase().includes(q)
    );
  }

  /** 勾选集与当前状态对齐：清掉已不存在的项；未手动改过则按默认规则勾选 */
  function syncChecked() {
    const keys = allKeys();
    for (const k of [...gp.checked]) if (!keys.has(k)) gp.checked.delete(k);
    if (gp.checkedTouched) return;
    gp.checked.clear();
    const stagedKeys = gp.status.staged.map((f) => `staged:${f.path}`);
    if (stagedKeys.length) {
      stagedKeys.forEach((k) => gp.checked.add(k));
      return;
    }
    for (const k of keys) gp.checked.add(k);
  }

  function allKeys() {
    const s = gp.status;
    const keys = new Set();
    if (!s) return keys;
    s.staged.forEach((f) => keys.add(`staged:${f.path}`));
    s.unstaged.forEach((f) => keys.add(`unstaged:${f.path}`));
    s.untracked.forEach((p) => keys.add(`?? ${p}`));
    return keys;
  }

  /** 勾选 key → 后端 commit 需要的 files 数组（未跟踪带 "?? " 前缀，按路径去重） */
  function checkedPaths() {
    const paths = [];
    const seen = new Set();
    for (const key of gp.checked) {
      const path = key.startsWith("?? ") ? key.slice(3) : key.replace(/^(staged|unstaged):/, "");
      if (seen.has(path)) continue;
      seen.add(path);
      paths.push(key.startsWith("?? ") ? `?? ${path}` : path);
    }
    return paths;
  }

  // ---------------------------------------------------------------------------
  // 渲染
  // ---------------------------------------------------------------------------

  function renderShell() {
    const p = panelEl();
    if (gp.notRepo || gp.loadError) {
      // 保留头部：非仓库 / 加载失败时也要能直接切到别的项目
      p.innerHTML =
        `<div class="gp-header ui-panel-head" id="gp-header"></div>` +
        `<div class="gp-error-state ui-empty-state">` +
        `<span class="ui-empty-state-icon">${GIT_ICON}</span>` +
        `<div class="ui-empty-state-title">${gp.notRepo ? (inEmptyProject() ? "未打开项目" : "当前项目不是 git 仓库") : "加载失败"}</div>` +
        `<div class="ui-empty-state-desc">${gp.notRepo ? notRepoHint() : escapeHtml(gp.loadError || "")}</div>` +
        (gp.notRepo ? notRepoActions() : '<div class="ui-empty-state-actions"><button class="btn" id="gp-retry">重试</button></div>') +
        `</div>`;
      renderHeader();
      return;
    }
    p.innerHTML =
      `<div class="gp-header ui-panel-head" id="gp-header"></div>` +
      `<div class="gp-body">` +
      `<aside class="gp-left">` +
      `<div class="gp-changes" id="gp-changes"></div>` +
      `<div class="gp-commit">` +
      `<div class="gp-commit-toolbar">` +
      `<button class="gp-ai-btn" id="gp-ai-gen" data-tip="根据改动内容用 AI 生成提交信息">` +
      `<svg viewBox="0 0 16 16"><path d="M8 1.8l1.5 3.9 3.9 1.5-3.9 1.5L8 12.6l-1.5-3.9-3.9-1.5 3.9-1.5L8 1.8z" stroke-linejoin="round"/><path d="M12.6 10.9l.6 1.6 1.6.6-1.6.6-.6 1.6-.6-1.6-1.6-.6 1.6-.6.6-1.6z" stroke-linejoin="round"/></svg>` +
      `<span id="gp-ai-label">AI 生成</span></button>` +
      `<button class="icon-btn gp-ai-gear" id="gp-ai-settings" data-tip="AI 生成设置（模型与提示词）">` +
      `<svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="2"/><path d="M13.3 9.4a1.7 1.7 0 00.34 1.87l.06.06a1.3 1.3 0 11-1.84 1.84l-.06-.06a1.7 1.7 0 00-1.87-.34 1.7 1.7 0 00-1.03 1.56v.17a1.3 1.3 0 11-2.6 0v-.09a1.7 1.7 0 00-1.11-1.56 1.7 1.7 0 00-1.87.34l-.06.06a1.3 1.3 0 11-1.84-1.84l.06-.06A1.7 1.7 0 002.7 9.4a1.7 1.7 0 00-1.56-1.03H.97a1.3 1.3 0 110-2.6h.09A1.7 1.7 0 002.62 4.7a1.7 1.7 0 00-.34-1.87l-.06-.06a1.3 1.3 0 111.84-1.84l.06.06a1.7 1.7 0 001.87.34h.08A1.7 1.7 0 007.1 1.77V1.6a1.3 1.3 0 012.6 0v.09a1.7 1.7 0 001.03 1.56 1.7 1.7 0 001.87-.34l.06-.06a1.3 1.3 0 111.84 1.84l-.06.06a1.7 1.7 0 00-.34 1.87v.08c.27.63.94 1.03 1.63 1.03h.17a1.3 1.3 0 110 2.6h-.09c-.63 0-1.2.4-1.51 1.07z" stroke-linejoin="round"/></svg>` +
      `</button>` +
      `<label class="gp-amend" data-tip="修正上一次提交（amend）"><input type="checkbox" id="gp-amend" /> 修正</label>` +
      `</div>` +
      `<div class="gp-ai-pop hidden" id="gp-ai-pop">` +
      `<div class="gp-ai-pop-title">AI 生成设置</div>` +
      `<div class="gp-ai-field"><span class="gp-ai-label">生成模型</span>` +
      UiSelect.markup({
        className: "gp-ai-select",
        inputId: "gp-ai-model",
        name: "gp-ai-model",
        value: "",
        valueTip: true,
        options: [{ value: "", label: "跟随当前会话" }],
      }) +
      `</div>` +
      `<div class="gp-ai-field"><span class="gp-ai-label">提示词模板</span>` +
      `<textarea id="gp-ai-prompt" rows="6" spellcheck="false"></textarea></div>` +
      `<div class="gp-ai-hint">模板中的 <span class="mono">{{diff}}</span> 会被替换为变更内容；与默认模板一致或留空时使用默认提示词。<button class="gp-ai-reset" id="gp-ai-reset">重置为默认</button></div>` +
      `</div>` +
      `<textarea id="gp-msg" placeholder="提交消息…（${PiPlatform.shortcut("Ctrl+Enter")} 提交）" spellcheck="false"></textarea>` +
      `<div class="gp-commit-btns">` +
      `<button class="btn btn-send" id="gp-commit">提交</button>` +
      `<button class="btn" id="gp-commit-push" data-tip="提交后推送到远端">提交并推送</button>` +
      `</div></div></aside>` +
      `<div class="gp-right">` +
      `<div class="gp-tabs" id="gp-tabs">` +
      `<button class="gp-tab" data-tab="history">提交历史</button>` +
      `<button class="gp-tab" data-tab="branches">分支</button>` +
      `<button class="gp-tab" data-tab="diff">差异</button>` +
      `</div>` +
      `<div class="gp-tab-content" id="gp-tab-content"></div>` +
      `</div></div>`;
    renderHeader();
    renderChanges();
    renderTabContent();
    updateCommitControls();
    const ta = msgEl();
    if (ta && gp.commitMsg) ta.value = gp.commitMsg;
  }

  function renderHeader() {
    const h = document.getElementById("gp-header");
    if (!h) return;
    const pickerFocus = projectPicker.focusState(); // 重建头部前取，否则项目搜索框随头部销毁而失焦
    if (gp.notRepo || gp.loadError) {
      h.innerHTML =
        `<div class="gp-title ui-panel-context"><span class="ui-panel-title">${GIT_ICON}Git</span>${projectPicker.chipHtml()}</div>` +
        `<div class="gp-actions ui-panel-actions">` +
        `<button class="btn" id="gp-stashes" data-tip="预览、应用或删除 Git 储藏">储藏</button>` +
      `<button class="icon-btn" id="gp-refresh" data-tip="刷新状态"><svg viewBox="0 0 16 16"><path d="M13.5 8a5.5 5.5 0 11-1.6-3.9M13.5 2.5v2.6h-2.6" stroke-linecap="round" stroke-linejoin="round"/></svg></button>` +
        `<button class="icon-btn" id="gp-close" data-tip="关闭（Esc）"><svg viewBox="0 0 16 16"><path d="M4.5 4.5l7 7M11.5 4.5l-7 7" stroke-linecap="round"/></svg></button>` +
        `</div>` +
        projectPicker.popHtml();
      projectPicker.render(pickerFocus);
      return;
    }
    const s = gp.status;
    const branch = s ? s.branch || "(游离 HEAD)" : "…";
    const sync = s && (s.ahead > 0 || s.behind > 0)
      ? `<span class="gp-header-sync">${s.behind > 0 ? `<span class="gp-sync behind">↓${s.behind}</span>` : ""}${s.ahead > 0 ? `<span class="gp-sync ahead">↑${s.ahead}</span>` : ""}</span>`
      : "";
    const busy = !!gp.busy || gp.committing;
    h.innerHTML =
      `<div class="gp-title ui-panel-context">` +
      `<span class="ui-panel-title">${GIT_ICON}Git</span>` +
      projectPicker.chipHtml() +
      `<button class="gp-branch-chip" id="gp-branch-btn" data-tip="切换 / 新建分支">` +
      `<svg viewBox="0 0 16 16"><circle cx="4.5" cy="4" r="1.8"/><circle cx="4.5" cy="12" r="1.8"/><circle cx="11.5" cy="6" r="1.8"/><path d="M4.5 5.8v4.4M11.5 7.8c0 2.4-2.4 3-4.6 2.2" stroke-linecap="round"/></svg>` +
      `<span class="gp-branch-name">${escapeHtml(branch)}</span>` +
      `<svg class="gp-caret" viewBox="0 0 16 16"><path d="M4.5 6.5L8 10l3.5-3.5" stroke-linecap="round" stroke-linejoin="round"/></svg>` +
      `</button>${sync}` +
      (busy ? `<span class="gp-busy"><span class="spinner"></span>${escapeHtml(gp.busy || "正在提交…")}</span>` : "") +
      `</div>` +
      `<div class="gp-actions ui-panel-actions">` +
      (frontendPackUi ? frontendPackUi.buttonHtml() : "") +
      (sitePublishUi ? sitePublishUi.buttonHtml() : "") +
      `<button class="btn gp-op" id="gp-fetch" ${busy ? "disabled" : ""} data-tip="获取远端更新（git fetch --all --prune）">获取</button>` +
      `<button class="btn gp-op" id="gp-pull" ${busy ? "disabled" : ""} data-tip="拉取远端提交到当前分支（git pull）">拉取</button>` +
      `<button class="btn gp-op" id="gp-push" ${busy ? "disabled" : ""} data-tip="推送当前分支到远端（git push）">推送</button>` +
      (gp.undoEntry
        ? `<button class="icon-btn" id="gp-undo" ${busy ? "disabled" : ""} data-tip="撤销：${escapeHtml(gp.undoEntry.label)}（${PiPlatform.shortcut("Ctrl+Z")}）" aria-label="撤销上一次操作">` +
          `<svg viewBox="0 0 16 16"><path d="M5.5 3.5L2.5 6.5l3 3" stroke-linecap="round" stroke-linejoin="round"/><path d="M2.8 6.5h6.7a4 4 0 010 8H7" stroke-linecap="round"/></svg></button>`
        : "") +
      `<button class="btn" id="gp-stashes" data-tip="预览、应用或删除 Git 储藏">储藏</button>` +
      `<button class="icon-btn" id="gp-refresh" data-tip="刷新状态"><svg viewBox="0 0 16 16"><path d="M13.5 8a5.5 5.5 0 11-1.6-3.9M13.5 2.5v2.6h-2.6" stroke-linecap="round" stroke-linejoin="round"/></svg></button>` +
      `<button class="icon-btn" id="gp-close" data-tip="关闭（Esc）"><svg viewBox="0 0 16 16"><path d="M4.5 4.5l7 7M11.5 4.5l-7 7" stroke-linecap="round"/></svg></button>` +
      `</div>` +
      `<div class="gp-branch-pop hidden" id="gp-branch-pop"></div>` +
      projectPicker.popHtml();
    if (gp.branchPopOpen) renderBranchPop();
    projectPicker.render(pickerFocus);
    updateCommitControls();
  }

  function renderChanges() {
    const box = document.getElementById("gp-changes");
    if (!box || !gp.status) return;
    box.innerHTML = GitConflictUi.statusHtml(gp.status) + GitViews.changesHtml({
      staged: gp.status.staged,
      unstaged: gp.status.unstaged,
      untracked: gp.status.untracked,
      files: gp.status.files,
      checkedKeys: gp.checked,
      conflicts: gp.status.conflicts,
    });
    syncGroupChecks();
    // 右键菜单打开期间列表刷新会重建 DOM：把来源行高亮贴回去
    if (gp.ctxMenu && gp.ctxMenu.type === "file") {
      const row = box.querySelector(`.gp-file[data-key="${CSS.escape(gp.ctxMenu.key)}"]`);
      if (row) row.classList.add("ctx-hl");
    }
  }

  /** 分组全选框状态：全选 / 半选 / 未选 */
  function syncGroupChecks() {
    document.querySelectorAll("#gp-changes .gp-group").forEach((g) => {
      const head = g.querySelector(".gp-group-check");
      const boxes = [...g.querySelectorAll(".gp-file-check")];
      if (!head || !boxes.length) return;
      const n = boxes.filter((b) => b.checked).length;
      head.checked = n === boxes.length;
      head.indeterminate = n > 0 && n < boxes.length;
    });
  }

  function renderTabContent() {
    document.querySelectorAll("#gp-tabs .gp-tab").forEach((t) => t.classList.toggle("active", t.dataset.tab === gp.tab));
    const box = document.getElementById("gp-tab-content");
    if (!box) return;
    box.classList.toggle("split", gp.tab === "history" && !!gp.detailHash);
    if (gp.tab === "history") {
      renderHistory();
      renderDetailPane();
    } else if (gp.tab === "branches") {
      box.innerHTML = gp.branches
        ? GitViews.branchesHtml({ local: gp.branches.local, remote: gp.branches.remote, current: gp.status ? gp.status.branch : "" })
        : loadingHtml("正在加载分支…", { rows: 5 });
    } else {
      box.innerHTML = diffTabHtml();
    }
  }

  function historyListHtml() {
    if (!gp.log) return loadingHtml("正在加载提交历史…", { rows: 8 });
    const filtered = !!gp.histQuery.trim();
    return GitViews.historyHtml(filteredLog(), {
      selectedHash: gp.detailHash,
      // 搜索过滤后的行不再连续，提交图只在未过滤时绘制
      graphRows: filtered ? null : gp.graphRows,
      hasMore: gp.logHasMore,
      loadingMore: gp.logLoadingMore,
      filtered,
    });
  }

  function renderHistory() {
    const box = document.getElementById("gp-tab-content");
    if (!box) return;
    const graph = !!gp.log && !gp.histQuery.trim();
    box.innerHTML =
      `<div class="gp-hist-list">` +
      GitViews.historyBarHtml({ branches: gp.branches, refValue: gp.histRef, query: gp.histQuery }) +
      `<div class="gp-hist-rows${graph ? " graph" : ""}" id="gp-hist-rows">${historyListHtml()}</div></div>` +
      `<div class="gp-hist-detail" id="gp-hist-detail"></div>`;
  }

  /** 只重绘历史行（保留搜索框焦点与滚动位置） */
  function renderHistoryRows() {
    const rows = document.getElementById("gp-hist-rows");
    if (!rows) return;
    const top = rows.scrollTop;
    rows.classList.toggle("graph", !!gp.log && !gp.histQuery.trim());
    rows.innerHTML = historyListHtml();
    rows.scrollTop = top;
  }

  function renderDetailPane() {
    const pane = document.getElementById("gp-hist-detail");
    if (!pane) return;
    if (!gp.detailHash) {
      pane.innerHTML = "";
      return;
    }
    if (gp.detailLoading) {
      pane.innerHTML = loadingHtml("正在加载提交详情…");
      return;
    }
    pane.innerHTML = GitViews.commitDetailHtml(gp.detail || { error: "加载详情失败" });
  }

  function diffTabHtml() {
    if (gp.diffTarget?.conflict) return GitConflictUi.render(gp);
    if (!gp.diffTarget) {
      return `<div class="gp-empty">在左侧「更改」列表或提交详情的文件列表中点击文件查看差异</div>`;
    }
    if (gp.diffLoading) return loadingHtml("正在加载差异…");
    if (!gp.diffData) return `<div class="gp-empty">加载差异失败</div>`;
    return GitDiffView.render({
      target: gp.diffTarget,
      data: gp.diffData,
      mode: gp.diffMode,
      ignoreWs: gp.diffIgnoreWs,
      selection: gp.diffSel,
    });
  }

  function sameDiffTarget(a, b) {
    return !!a && !!b && a.file === b.file && !!a.staged === !!b.staged && !!a.untracked === !!b.untracked && (a.commit || "") === (b.commit || "");
  }

  /** 打开某个文件的差异（更改列表 / 提交详情共用）；切换文件时清空行选择 */
  async function openDiff(target) {
    gp.diffTarget = target;
    gp.diffSel = new Set();
    gp.diffAnchor = "";
    gp.tab = "diff";
    gp.diffLoading = true;
    renderTabContent();
    await fetchDiff(target);
  }

  async function fetchDiff(target) {
    const epoch = contextEpoch;
    const r = await ctx.api.gitProjDiff({ ...target, ignoreWhitespace: gp.diffIgnoreWs });
    if (epoch !== contextEpoch || !sameDiffTarget(gp.diffTarget, target)) return; // 已切换到其他文件
    gp.diffLoading = false;
    gp.diffData = r && r.ok ? r : null;
    if (gp.tab === "diff") renderTabContent();
  }

  /** 按块 / 按行操作或切换「忽略空白」后重新读取当前 diff，保留滚动位置 */
  async function reloadDiff() {
    const target = gp.diffTarget;
    if (!target || target.conflict) return;
    const box = document.getElementById("gp-tab-content");
    const top = box ? box.scrollTop : 0;
    gp.diffSel = new Set();
    gp.diffAnchor = "";
    await fetchDiff(target);
    const after = document.getElementById("gp-tab-content");
    if (after && gp.tab === "diff") after.scrollTop = top;
  }

  /** 仅更新选中行高亮与详情面板（不重建搜索框，避免丢失输入焦点） */
  function updateHistorySelection() {
    document.querySelectorAll("#gp-hist-rows .gp-commit-row").forEach((r) =>
      r.classList.toggle("sel", r.dataset.hash === gp.detailHash)
    );
    const box = document.getElementById("gp-tab-content");
    if (box) box.classList.toggle("split", gp.tab === "history" && !!gp.detailHash);
    renderDetailPane();
  }

  /** 选中提交 → 右侧详情；再次点击同一行取消选中 */
  async function selectCommit(hash) {
    if (gp.detailHash === hash) {
      gp.detailHash = "";
      gp.detail = null;
      updateHistorySelection();
      return;
    }
    gp.detailHash = hash;
    gp.detail = null;
    gp.detailLoading = true;
    const seq = ++detailSeq;
    updateHistorySelection();
    const d = await ctx.api.gitProjCommitDetail(hash);
    if (seq !== detailSeq) return; // 期间已切换选择
    gp.detailLoading = false;
    gp.detail = d && d.ok ? d : { error: (d && d.error) || "加载详情失败" };
    renderDetailPane();
  }

  /**
   * 会话里的 pi://git 链接：commit → 历史页选中该提交；file → 文件差异（带 commit 时看该提交，
   * 否则按工作区状态选暂存 / 未暂存 / 未跟踪）。只读导航，不做任何 Git 操作。
   */
  async function reveal({ commit = "", file = "" } = {}) {
    if (!gp.open) return false;
    if (file) {
      const path = String(file).replace(/\\/g, "/").replace(/^\.\//, "");
      if (commit) return openDiff({ file: path, commit, commitShort: commit.slice(0, 8) }).then(() => true);
      await refreshAll();
      const st = gp.status || {};
      const has = (list) => Array.isArray(list) && list.some((entry) => (entry && entry.path) === path);
      const untracked = Array.isArray(st.untracked) && st.untracked.includes(path);
      const staged = !has(st.unstaged) && has(st.staged);
      if (!untracked && !staged && !has(st.unstaged)) {
        ctx.toast(`「${path}」在工作区没有改动`, "info", 2600);
        return false;
      }
      return openDiff({ file: path, staged, untracked }).then(() => true);
    }
    if (!commit) return true;
    gp.tab = "history";
    gp.detailHash = "";
    renderShell();
    await refreshAll();
    await selectCommit(commit);
    const full = gp.detail && gp.detail.full;
    if (full && full !== gp.detailHash) {
      gp.detailHash = full; // 链接常用短哈希：换成完整哈希，历史列表才能高亮对应行
      updateHistorySelection();
    }
    return true;
  }

  /** 详情中的文件 → 该提交对该文件的 diff */
  function showCommitFileDiff(file, hash, short) {
    return openDiff({ file, commit: hash, commitShort: short });
  }

  function loadingHtml(text, { rows = 0 } = {}) {
    if (rows) {
      // 骨架屏：结构化列表（历史/分支）加载时用占位条替代单行 spinner，感知更快
      const bars = Array.from({ length: rows }, (_, i) =>
        `<div class="skeleton-row" style="--d:${i * 0.07}s"><span class="skeleton-bar w-lg"></span><span class="skeleton-bar w-md"></span><span class="skeleton-bar w-sm"></span></div>`
      ).join("");
      return `<div class="skeleton-list" role="status" aria-label="${escapeHtml(text)}">${bars}</div>`;
    }
    return `<div class="pv-loading"><span class="spinner"></span><span>${text}</span></div>`;
  }

  /** 提交区控件状态（不重绘 textarea，避免丢失输入焦点） */
  function updateCommitControls() {
    const aiBtn = document.getElementById("gp-ai-gen");
    const commitBtn = document.getElementById("gp-commit");
    const commitPushBtn = document.getElementById("gp-commit-push");
    const amendBox = document.getElementById("gp-amend");
    if (!aiBtn || !commitBtn) return;
    const paths = checkedPaths().length;
    const hasChanges = allKeys().size > 0;
    aiBtn.disabled = !!gp.busy || gp.committing || gp.generating || !hasChanges;
    document.getElementById("gp-ai-label").textContent = gp.generating ? "生成中…" : "AI 生成";
    const operation = gp.status?.operation;
    const blocked = !!gp.busy || !!gp.status?.conflicts?.length || (operation && operation !== "merge");
    const canCommit = !blocked && !gp.committing && !gp.generating && (paths > 0 || gp.amend || operation === "merge");
    commitBtn.disabled = !canCommit;
    commitPushBtn.disabled = !canCommit;
    commitBtn.textContent = gp.committing ? "提交中…" : gp.amend ? "修正提交" : "提交";
    amendBox.checked = gp.amend;
    amendBox.disabled = !!operation || !!gp.busy || gp.committing;
  }

  function updateButtonFromStatus(st) {
    if (st) refreshGitButton(st);
  }

  // ---------------------------------------------------------------------------
  // 分支弹出层
  // ---------------------------------------------------------------------------

  /** 弹窗整体渲染（保留搜索框焦点与光标） */
  function renderBranchPop() {
    const pop = document.getElementById("gp-branch-pop");
    if (!pop) return;
    const active = document.activeElement;
    const focusQ = active && active.id === "gp-pop-q";
    const caret = focusQ ? active.selectionStart : 0;
    pop.classList.remove("hidden");
    pop.innerHTML =
      `<div class="gp-pop-search">` +
      `<svg viewBox="0 0 16 16"><circle cx="7" cy="7" r="4"/><path d="M10.2 10.2L13.5 13.5" stroke-linecap="round"/></svg>` +
      `<input id="gp-pop-q" type="text" placeholder="搜索分支和操作…" value="${escapeHtml(gp.popQuery)}" spellcheck="false" autocomplete="off" />` +
      `</div>` +
      `<div class="gp-pop-body" id="gp-pop-body"></div>`;
    renderBranchPopBody();
    if (focusQ) {
      const q = document.getElementById("gp-pop-q");
      q.focus();
      q.setSelectionRange(caret, caret);
    }
  }

  function renderBranchPopBody() {
    const body = document.getElementById("gp-pop-body");
    if (!body) return;
    if (!gp.branches) {
      body.innerHTML = loadingHtml("加载分支…");
      return;
    }
    body.innerHTML = GitViews.branchPopBodyHtml({
      current: gp.status ? gp.status.branch : "",
      branches: gp.branches,
      query: gp.popQuery,
      collapsed: gp.popCollapsed,
      form: gp.popForm,
      expandedName: gp.popExpanded,
    });
  }

  function closeBranchPop() {
    gp.branchPopOpen = false;
    gp.popForm = null;
    const pop = document.getElementById("gp-branch-pop");
    if (pop) pop.classList.add("hidden");
  }

  /** 打开内联表单（新建分支 / 重命名） */
  function openPopForm(form) {
    gp.popForm = form;
    renderBranchPopBody();
    const input = document.getElementById("gp-pop-form-input");
    if (input) {
      input.focus();
      if (form.mode === "rename") input.select();
    }
  }

  function submitPopForm() {
    const input = document.getElementById("gp-pop-form-input");
    const name = (input && input.value.trim()) || "";
    if (!name) {
      ctx.toast("请输入分支名称", "warning", 2500);
      if (input) input.focus();
      return;
    }
    const form = gp.popForm;
    closeBranchPop();
    if (form.mode === "create") {
      GitPanelOps.doCreateBranch(ctx, gp, afterOp, { name, startPoint: form.startPoint });
    } else {
      GitPanelOps.doRenameBranch(ctx, gp, afterOp, { oldName: form.target, newName: name });
    }
  }

  /** 弹窗顶部操作：fetch / pull / push / 新建分支 / 快捷新建 */
  function dispatchPopAction(id) {
    if (id === "fetch") {
      closeBranchPop();
      return GitPanelOps.doFetch(ctx, gp, afterOp);
    }
    if (id === "pull") {
      closeBranchPop();
      return GitPanelOps.doPull(ctx, gp, afterOp);
    }
    if (id === "push") {
      closeBranchPop();
      return GitPanelOps.doPush(ctx, gp, afterOp);
    }
    if (id === "new-branch") {
      return openPopForm({ mode: "create", startPoint: gp.status ? gp.status.branch : "" });
    }
    if (id === "new-query") {
      const name = gp.popQuery.trim();
      closeBranchPop();
      return GitPanelOps.doCreateBranch(ctx, gp, afterOp, { name, startPoint: "" });
    }
  }

  // ---------------------------------------------------------------------------
  // AI 生成设置（模型 + 提示词模板，localStorage 持久化）
  // ---------------------------------------------------------------------------

  function loadAiSettings() {
    try {
      return JSON.parse(localStorage.getItem(AI_STORAGE_KEY)) || {};
    } catch {
      return {};
    }
  }

  function saveAiSettings(patch) {
    localStorage.setItem(AI_STORAGE_KEY, JSON.stringify({ ...loadAiSettings(), ...patch }));
  }

  /** 当前聊天会话的模型 key（默认跟随，保证与聊天区选用的模型一致） */
  function sessionModelKey() {
    const m = ctx.state.session && ctx.state.session.model;
    return m ? `${m.provider}/${m.id}` : "";
  }

  function toggleAiPop() {
    gp.aiPopOpen = !gp.aiPopOpen;
    if (!gp.aiPopOpen) return closeAiPop();
    renderAiPop();
  }

  function closeAiPop() {
    gp.aiPopOpen = false;
    const pop = document.getElementById("gp-ai-pop");
    if (pop) pop.classList.add("hidden");
  }

  function renderAiPop() {
    const pop = document.getElementById("gp-ai-pop");
    if (!pop) return;
    pop.classList.remove("hidden");
    const settings = loadAiSettings();
    const sel = pop.querySelector("#gp-ai-model");
    const cur = sessionModelKey();
    const options = [{ value: "", label: cur ? `跟随当前会话（${cur}）` : "跟随当前会话" }];
    for (const m of ctx.state.models || []) options.push({ value: `${m.provider}/${m.id}`, label: `${m.provider}/${m.id}` });
    // 已保存的模型当前不可用 → 保留显示，避免静默丢失用户配置
    if (settings.model && !options.some((o) => o.value === settings.model)) {
      options.push({ value: settings.model, label: `${settings.model}（不可用）` });
    }
    const selectWrap = sel && sel.closest(".pv-select");
    if (selectWrap) {
      selectWrap.outerHTML = UiSelect.markup({
        className: "gp-ai-select",
        inputId: "gp-ai-model",
        name: "gp-ai-model",
        value: settings.model || "",
        valueTip: true,
        options,
      });
    }
    pop.querySelector("#gp-ai-prompt").value = settings.prompt || gp.aiDefaultPrompt || "";
  }

  function scheduleAiPromptSave(value) {
    clearTimeout(aiSaveTimer);
    aiSaveTimer = setTimeout(() => {
      const custom = value.trim() && value !== gp.aiDefaultPrompt ? value : "";
      saveAiSettings({ prompt: custom });
    }, AI_SAVE_DEBOUNCE_MS);
  }

  function resetAiPrompt() {
    const ta = document.getElementById("gp-ai-prompt");
    if (ta) ta.value = gp.aiDefaultPrompt || "";
    saveAiSettings({ prompt: "" });
    ctx.toast("已重置为默认提示词", "info", 2000);
  }

  const events = GitPanelEvents.create({
    get ctx() { return ctx; },
    get contextEpoch() { return contextEpoch; },
    gp, panelEl, requestClose, refreshAll, refreshStatus, submitPopForm, renderBranchPopBody,
    toggleAiPop, resetAiPrompt, updateHistorySelection, closeBranchPop, dispatchPopAction,
    renderTabContent, showCommitFileDiff, selectCommit, updateCommitControls, saveAiSettings,
    saveHistFilters, syncGroupChecks, renderChanges, scheduleAiPromptSave, filteredLog, closeAiPop,
    msgEl, openPopForm, renderBranchPop, initRepo, openDiff, reloadDiff, reloadLog, loadMoreLog,
    renderHistoryRows, saveDiffPrefs, cloneRepository, switchProject,
    openFrontendPack: () => frontendPackUi && frontendPackUi.quickStart(),
    openSitePublish: () => sitePublishUi && sitePublishUi.quickStart(),
    openSitePublishOptions: () => sitePublishUi && sitePublishUi.open(),
  });
  const {
    onPanelClick, onPanelChange, onPanelInput, onPanelKeydown, onDocumentClick,
    onPanelContextMenu, afterOp, closeCtxMenu,
  } = events;

  return {
    init,
    open,
    openContext,
    closeContext,
    clearContext,
    close,
    isOpen,
    onProjectChanged,
    cloneRepository,
    refresh: refreshAll, // 标签重新激活时同步最新状态
    reveal,
    // 供 ops 模块使用
    _ui: {
      renderHeader, renderChanges, renderTabContent, updateCommitControls, checkedPaths, msgEl, reloadDiff,
      aiSettings: loadAiSettings, sessionModelKey,
      frontendPackEvent: (event) => frontendPackUi && frontendPackUi.onEvent(event),
      sitePublishEvent: (event) => sitePublishUi && sitePublishUi.onEvent(event),
    },
  };
})();

// app.js 先于此脚本加载并注入上下文，此处完成自初始化