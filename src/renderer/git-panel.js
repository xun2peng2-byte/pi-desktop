// Git 管理面板 —— 生命周期 / 数据加载 / 渲染编排 / 事件分发
// 操作实现（提交、分支、远端、AI）在 git-panel-ops.js；HTML 构建在 git-panel-views.js
"use strict";

/* global GitViews, GitPanelOps, escapeHtml */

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
      diffData: null,
      diffLoading: false,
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
      commitMsg: "",
    };
  }

  const CTX_KEYS = Object.keys(freshCtxState());

  const gp = Object.assign(
    {
      open: false,
      cwd: null, // 当前上下文绑定的仓库目录（null = 跟随当前项目）
      aiDefaultPrompt: "",
    },
    freshCtxState()
  );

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
    gp.branchPopOpen = false;
    gp.aiPopOpen = false;
    gp.ctxMenu = null;
    gp.popForm = null;
  }

  const REFRESH_DEBOUNCE_MS = 250;
  const AI_SAVE_DEBOUNCE_MS = 400;
  const AI_STORAGE_KEY = "piDesktop.gitAi";
  const HIST_STORAGE_KEY = "piDesktop.gitHist";
  let refreshTimer = null;
  let aiSaveTimer = null;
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

  function init(context) {
    ctx = context;
    ctx.els.btnGit.addEventListener("click", () => {
      // 标签页模式：交给标签管理器开/关 Git 标签
      if (window.WorkspaceTabs) return WorkspaceTabs.togglePanel("git");
      gp.open ? close() : open();
    });
    ctx.api.gitProjAiDefaults().then((d) => {
      if (d && d.ok) gp.aiDefaultPrompt = d.prompt;
    });
    const panel = panelEl();
    panel.addEventListener("click", onPanelClick);
    panel.addEventListener("change", onPanelChange);
    panel.addEventListener("input", onPanelInput);
    panel.addEventListener("keydown", onPanelKeydown);
    panel.addEventListener("contextmenu", onPanelContextMenu);
    document.addEventListener("click", onDocumentClick);
    document.addEventListener("keydown", (e) => {
      if (e.key !== "Escape" || !gp.open) return;
      // 标签页模式：Git 标签不是当前标签时不响应
      if (window.WorkspaceTabs && !WorkspaceTabs.isActive("git")) return;
      if (document.querySelector(".modal-overlay:not(.hidden)")) return;
      if (gp.ctxMenu) return closeCtxMenu();
      if (gp.branchPopOpen) return closeBranchPop();
      if (gp.aiPopOpen) return closeAiPop();
      requestClose();
    });
    refreshButton();
  }

  function panelEl() {
    return document.getElementById("git-panel");
  }

  /** 非仓库提示：标签绑定了仓库时附上路径，便于确认是哪个项目 */
  function notRepoHint() {
    const base = "在项目目录中初始化 git 仓库后即可使用版本管理功能。";
    return gp.cwd ? `${escapeHtml(gp.cwd)} — ${base}` : base;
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

  /** 标签页模式入口：切换到指定仓库的上下文（同仓库重激活 = 重绑路由并刷新） */
  async function openContext(cwd) {
    if (gp.open && gp.cwd === cwd) {
      await ctx.api.gitSetContext(cwd); // 切换到非 Git 视图时路由被解绑，回来需重绑
      return refreshAll();
    }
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
    contextEpoch++;
    detailSeq++; // 作废在途的详情请求
    await ctx.api.gitSetContext(cwd);
    panelEl().classList.remove("hidden");
    renderShell();
    refreshAll();
  }

  /** 标签关闭：丢弃该仓库快照；若是当前展示的上下文则收起面板并解绑路由 */
  function closeContext(cwd) {
    contextStore.delete(cwd);
    if (gp.cwd !== cwd) return;
    gp.open = false;
    contextEpoch++;
    ctx.api.gitSetContext(null);
    panelEl().classList.add("hidden");
  }

  /** 切到非 Git 视图：路由解绑回当前项目，顶栏按钮恢复本仓库分支 */
  function clearContext() {
    if (!gp.open) return;
    ctx.api.gitSetContext(null);
    refreshButton();
  }

  function close(opts) {
    gp.open = false;
    gp.branchPopOpen = false;
    const ta = msgEl();
    if (ta) gp.commitMsg = ta.value; // 保留草稿，下次打开恢复（PyCharm 同行为）
    panelEl().classList.add("hidden");
    if (!opts || opts.focusInput !== false) ctx.els.input.focus();
  }

  /** 面板内的关闭入口：标签页模式下由标签管理器关掉当前 Git 标签 */
  function requestClose() {
    if (window.WorkspaceTabs) return WorkspaceTabs.closeTab(gp.cwd ? `git:${gp.cwd}` : "git");
    close();
  }

  /** 项目切换后：只更新顶栏按钮（Git 标签各自绑定仓库，不随当前项目变化） */
  function onProjectChanged() {
    refreshButton();
  }

  /** 顶栏分支按钮：轻量 status 查询（本地 git，毫秒级） */
  async function refreshButton() {
    const r = await ctx.api.gitProjStatus();
    const label = document.getElementById("btn-git-label");
    const btn = ctx.els.btnGit;
    if (!label) return;
    if (!r || !r.ok) {
      label.textContent = "Git";
      btn.title = "Git 管理（当前项目不是 git 仓库）";
      return;
    }
    label.textContent = r.branch || "Git";
    const sync = [r.behind > 0 ? `↓${r.behind}` : "", r.ahead > 0 ? `↑${r.ahead}` : ""].filter(Boolean).join(" ");
    btn.title = `Git 管理（Ctrl+G）· ${r.branch}${sync ? " " + sync : ""}`;
  }

  // ---------------------------------------------------------------------------
  // 数据加载
  // ---------------------------------------------------------------------------

  function scheduleRefresh() {
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(refreshAll, REFRESH_DEBOUNCE_MS);
  }

  async function refreshAll() {
    if (!gp.open) return;
    const epoch = contextEpoch;
    const st = await ctx.api.gitProjStatus();
    if (!gp.open || epoch !== contextEpoch) return; // 期间切换了仓库上下文
    if (!st || !st.ok) {
      gp.status = null;
      gp.notRepo = !!(st && st.notRepo);
      gp.loadError = (st && st.error) || "未知错误";
      renderShell();
      refreshButton();
      return;
    }
    gp.notRepo = false;
    gp.loadError = null;
    gp.status = st;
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
    const st = await ctx.api.gitProjStatus();
    if (!gp.open || epoch !== contextEpoch || !st || !st.ok) return;
    gp.status = st;
    syncChecked();
    renderHeader();
    renderChanges();
    updateCommitControls();
    updateButtonFromStatus(st);
  }

  async function loadRightPane() {
    const epoch = contextEpoch;
    const [logRes, brRes] = await Promise.all([ctx.api.gitProjLog({ branch: gp.histRef }), ctx.api.gitProjBranches()]);
    if (!gp.open || epoch !== contextEpoch) return;
    gp.log = logRes && logRes.ok ? logRes.commits : [];
    gp.branches = brRes && brRes.ok ? brRes : { local: [], remote: [], tags: [] };
    renderTabContent();
    if (gp.branchPopOpen) renderBranchPop();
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
      p.innerHTML =
        `<div class="gp-error-state">` +
        `<svg viewBox="0 0 16 16"><circle cx="4.5" cy="4" r="1.8"/><circle cx="4.5" cy="12" r="1.8"/><circle cx="11.5" cy="6" r="1.8"/><path d="M4.5 5.8v4.4M11.5 7.8c0 2.4-2.4 3-4.6 2.2" stroke-linecap="round"/></svg>` +
        `<div class="gp-error-title">${gp.notRepo ? "当前项目不是 git 仓库" : "加载失败"}</div>` +
        `<div class="gp-error-sub">${gp.notRepo ? notRepoHint() : escapeHtml(gp.loadError || "")}</div>` +
        `<button class="btn" id="gp-close-err">关闭</button>` +
        `</div>`;
      return;
    }
    p.innerHTML =
      `<div class="gp-header" id="gp-header"></div>` +
      `<div class="gp-body">` +
      `<aside class="gp-left">` +
      `<div class="gp-changes" id="gp-changes"></div>` +
      `<div class="gp-commit">` +
      `<div class="gp-commit-toolbar">` +
      `<button class="gp-ai-btn" id="gp-ai-gen" title="根据改动内容用 AI 生成提交信息">` +
      `<svg viewBox="0 0 16 16"><path d="M8 1.8l1.5 3.9 3.9 1.5-3.9 1.5L8 12.6l-1.5-3.9-3.9-1.5 3.9-1.5L8 1.8z" stroke-linejoin="round"/><path d="M12.6 10.9l.6 1.6 1.6.6-1.6.6-.6 1.6-.6-1.6-1.6-.6 1.6-.6.6-1.6z" stroke-linejoin="round"/></svg>` +
      `<span id="gp-ai-label">AI 生成</span></button>` +
      `<button class="icon-btn gp-ai-gear" id="gp-ai-settings" title="AI 生成设置（模型与提示词）">` +
      `<svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="2"/><path d="M13.3 9.4a1.7 1.7 0 00.34 1.87l.06.06a1.3 1.3 0 11-1.84 1.84l-.06-.06a1.7 1.7 0 00-1.87-.34 1.7 1.7 0 00-1.03 1.56v.17a1.3 1.3 0 11-2.6 0v-.09a1.7 1.7 0 00-1.11-1.56 1.7 1.7 0 00-1.87.34l-.06.06a1.3 1.3 0 11-1.84-1.84l.06-.06A1.7 1.7 0 002.7 9.4a1.7 1.7 0 00-1.56-1.03H.97a1.3 1.3 0 110-2.6h.09A1.7 1.7 0 002.62 4.7a1.7 1.7 0 00-.34-1.87l-.06-.06a1.3 1.3 0 111.84-1.84l.06.06a1.7 1.7 0 001.87.34h.08A1.7 1.7 0 007.1 1.77V1.6a1.3 1.3 0 012.6 0v.09a1.7 1.7 0 001.03 1.56 1.7 1.7 0 001.87-.34l.06-.06a1.3 1.3 0 111.84 1.84l-.06.06a1.7 1.7 0 00-.34 1.87v.08c.27.63.94 1.03 1.63 1.03h.17a1.3 1.3 0 110 2.6h-.09c-.63 0-1.2.4-1.51 1.07z" stroke-linejoin="round"/></svg>` +
      `</button>` +
      `<label class="gp-amend" title="修正上一次提交（amend）"><input type="checkbox" id="gp-amend" /> 修正</label>` +
      `</div>` +
      `<div class="gp-ai-pop hidden" id="gp-ai-pop">` +
      `<div class="gp-ai-pop-title">AI 生成设置</div>` +
      `<div class="gp-ai-field"><span class="gp-ai-label">生成模型</span><select id="gp-ai-model"></select></div>` +
      `<div class="gp-ai-field"><span class="gp-ai-label">提示词模板</span>` +
      `<textarea id="gp-ai-prompt" rows="6" spellcheck="false"></textarea></div>` +
      `<div class="gp-ai-hint">模板中的 <span class="mono">{{diff}}</span> 会被替换为变更内容；与默认模板一致或留空时使用默认提示词。<button class="gp-ai-reset" id="gp-ai-reset">重置为默认</button></div>` +
      `</div>` +
      `<textarea id="gp-msg" placeholder="提交消息…（Ctrl+Enter 提交）" spellcheck="false"></textarea>` +
      `<div class="gp-commit-btns">` +
      `<button class="btn btn-send" id="gp-commit">提交</button>` +
      `<button class="btn" id="gp-commit-push" title="提交后推送到远端">提交并推送</button>` +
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
    const s = gp.status;
    const branch = s ? s.branch || "(游离 HEAD)" : "…";
    const sync = s && (s.ahead > 0 || s.behind > 0)
      ? `<span class="gp-header-sync">${s.behind > 0 ? `<span class="gp-sync behind">↓${s.behind}</span>` : ""}${s.ahead > 0 ? `<span class="gp-sync ahead">↑${s.ahead}</span>` : ""}</span>`
      : "";
    const busy = !!gp.busy;
    h.innerHTML =
      `<div class="gp-title">` +
      `<button class="gp-branch-chip" id="gp-branch-btn" title="切换 / 新建分支">` +
      `<svg viewBox="0 0 16 16"><circle cx="4.5" cy="4" r="1.8"/><circle cx="4.5" cy="12" r="1.8"/><circle cx="11.5" cy="6" r="1.8"/><path d="M4.5 5.8v4.4M11.5 7.8c0 2.4-2.4 3-4.6 2.2" stroke-linecap="round"/></svg>` +
      `<span class="gp-branch-name">${escapeHtml(branch)}</span>` +
      `<svg class="gp-caret" viewBox="0 0 16 16"><path d="M4.5 6.5L8 10l3.5-3.5" stroke-linecap="round" stroke-linejoin="round"/></svg>` +
      `</button>${sync}` +
      (busy ? `<span class="gp-busy"><span class="spinner"></span>${escapeHtml(gp.busy)}</span>` : "") +
      `</div>` +
      `<div class="gp-actions">` +
      `<button class="btn gp-op" id="gp-fetch" ${busy ? "disabled" : ""} title="获取远端更新（git fetch --all --prune）">获取</button>` +
      `<button class="btn gp-op" id="gp-pull" ${busy ? "disabled" : ""} title="拉取远端提交到当前分支（git pull）">拉取</button>` +
      `<button class="btn gp-op" id="gp-push" ${busy ? "disabled" : ""} title="推送当前分支到远端（git push）">推送</button>` +
      `<button class="icon-btn" id="gp-refresh" title="刷新状态"><svg viewBox="0 0 16 16"><path d="M13.5 8a5.5 5.5 0 11-1.6-3.9M13.5 2.5v2.6h-2.6" stroke-linecap="round" stroke-linejoin="round"/></svg></button>` +
      `<button class="icon-btn" id="gp-close" title="关闭（Esc）"><svg viewBox="0 0 16 16"><path d="M4.5 4.5l7 7M11.5 4.5l-7 7" stroke-linecap="round"/></svg></button>` +
      `</div>` +
      `<div class="gp-branch-pop hidden" id="gp-branch-pop"></div>`;
    if (gp.branchPopOpen) renderBranchPop();
  }

  function renderChanges() {
    const box = document.getElementById("gp-changes");
    if (!box || !gp.status) return;
    box.innerHTML = GitViews.changesHtml({
      staged: gp.status.staged,
      unstaged: gp.status.unstaged,
      untracked: gp.status.untracked,
      checkedKeys: gp.checked,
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
        : loadingHtml("正在加载分支…");
    } else {
      box.innerHTML = diffTabHtml();
    }
  }

  function renderHistory() {
    const box = document.getElementById("gp-tab-content");
    if (!box) return;
    const listHtml = gp.log
      ? GitViews.historyHtml(filteredLog(), { selectedHash: gp.detailHash })
      : loadingHtml("正在加载提交历史…");
    box.innerHTML =
      `<div class="gp-hist-list">` +
      GitViews.historyBarHtml({ branches: gp.branches, refValue: gp.histRef, query: gp.histQuery }) +
      `<div class="gp-hist-rows" id="gp-hist-rows">${listHtml}</div></div>` +
      `<div class="gp-hist-detail" id="gp-hist-detail"></div>`;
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
    if (!gp.diffTarget) {
      return `<div class="gp-empty">在左侧「更改」列表或提交详情的文件列表中点击文件查看差异</div>`;
    }
    if (gp.diffLoading) return loadingHtml("正在加载差异…");
    if (!gp.diffData) return `<div class="gp-empty">加载差异失败</div>`;
    return GitViews.diffHtml({ ...gp.diffTarget, diff: gp.diffData.diff, truncated: gp.diffData.truncated });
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

  /** 详情中的文件 → 该提交对该文件的 diff */
  async function showCommitFileDiff(file, hash, short) {
    gp.diffTarget = { file, commit: hash, commitShort: short };
    gp.tab = "diff";
    gp.diffLoading = true;
    renderTabContent();
    const r = await ctx.api.gitProjDiff({ file, commit: hash });
    if (!gp.diffTarget || gp.diffTarget.commit !== hash || gp.diffTarget.file !== file) return;
    gp.diffLoading = false;
    gp.diffData = r && r.ok ? { diff: r.diff, truncated: r.truncated } : null;
    renderTabContent();
  }

  function loadingHtml(text) {
    return `<div class="pv-loading"><span class="spinner"></span><span>${text}</span></div>`;
  }

  /** 提交区控件状态（不重绘 textarea，避免丢失输入焦点） */
  function updateCommitControls() {
    const aiBtn = document.getElementById("gp-ai-gen");
    const commitBtn = document.getElementById("gp-commit");
    const commitPushBtn = document.getElementById("gp-commit-push");
    const amendBox = document.getElementById("gp-amend");
    if (!aiBtn || !commitBtn) return;
    const n = gp.checked.size;
    const paths = checkedPaths().length;
    const hasChanges = allKeys().size > 0;
    aiBtn.disabled = gp.generating || !hasChanges;
    document.getElementById("gp-ai-label").textContent = gp.generating ? "生成中…" : "AI 生成";
    const canCommit = !gp.committing && !gp.generating && (paths > 0 || (gp.amend && hasChanges));
    commitBtn.disabled = !canCommit;
    commitPushBtn.disabled = !canCommit;
    commitBtn.textContent = gp.committing ? "提交中…" : gp.amend ? "修正提交" : "提交";
    amendBox.checked = gp.amend;
  }

  function updateButtonFromStatus(st) {
    const label = document.getElementById("btn-git-label");
    if (!label || !st) return;
    label.textContent = st.branch || "Git";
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
    sel.innerHTML = options.map((o) => `<option value="${escapeHtml(o.value)}">${escapeHtml(o.label)}</option>`).join("");
    sel.value = settings.model || "";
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

  // ---------------------------------------------------------------------------
  // 事件分发（委托，避免每次渲染重绑）
  // ---------------------------------------------------------------------------

  function onPanelClick(e) {
    const t = e.target;
    // 只派发到按钮自身：closest("[id]") 会先命中按钮内部带 id 的子元素
    //（如 gp-ai-gen 里的 span#gp-ai-label），导致点击文字区域静默失效
    const btn = t.closest("button[id]");
    const id = btn ? btn.id : "";
    if (id === "gp-close" || id === "gp-close-err") return requestClose();
    if (id === "gp-refresh") return refreshAll();
    if (id === "gp-fetch") return GitPanelOps.doFetch(ctx, gp, afterOp);
    if (id === "gp-pull") return GitPanelOps.doPull(ctx, gp, afterOp);
    if (id === "gp-push") return GitPanelOps.doPush(ctx, gp, afterOp);
    if (id === "gp-branch-btn") return toggleBranchPop();
    if (id === "gp-pop-form-submit") return submitPopForm();
    if (id === "gp-pop-form-cancel") {
      gp.popForm = null;
      renderBranchPopBody();
      return;
    }
    if (id === "gp-ai-gen") return GitPanelOps.doGenerate(ctx, gp, afterOp);
    if (id === "gp-ai-settings") return toggleAiPop();
    if (id === "gp-ai-reset") return resetAiPrompt();
    if (id === "gp-commit") return GitPanelOps.doCommit(ctx, gp, afterOp, { push: false });
    if (id === "gp-commit-push") return GitPanelOps.doCommit(ctx, gp, afterOp, { push: true });
    if (id === "gp-cd-close") {
      gp.detailHash = "";
      gp.detail = null;
      updateHistorySelection();
      return;
    }
    if (id === "gp-cd-copy") {
      if (gp.detail) {
        navigator.clipboard.writeText(gp.detail.full);
        ctx.toast(`已复制 ${gp.detail.short}`, "info", 1500);
      }
      return;
    }

    const ctxItem = t.closest("[data-ctx]");
    if (ctxItem) {
      const menu = gp.ctxMenu;
      const act = ctxItem.dataset.ctx;
      closeCtxMenu();
      if (act === "tag" && menu) return openTagDialog(menu);
      if (act === "copy" && menu) {
        navigator.clipboard.writeText(menu.hash);
        ctx.toast(`已复制 ${menu.short}`, "info", 1500);
        return;
      }
      return;
    }

    const fctxItem = t.closest("[data-fctx]");
    if (fctxItem) {
      const menu = gp.ctxMenu;
      const act = fctxItem.dataset.fctx;
      closeCtxMenu();
      if (menu && menu.type === "file") dispatchFileAction(act, menu);
      return;
    }

    const tq = t.closest("[data-tqco]");
    if (tq) {
      closeBranchPop();
      return checkoutTagFlow(tq.dataset.tqco);
    }

    const pact = t.closest("[data-pact]");
    if (pact) return dispatchPopAction(pact.dataset.pact);

    const secToggle = t.closest("[data-toggle]");
    if (secToggle) {
      const key = secToggle.dataset.toggle;
      if (gp.popCollapsed.has(key)) gp.popCollapsed.delete(key);
      else gp.popCollapsed.add(key);
      renderBranchPopBody();
      return;
    }

    // 点击分支行主体：展开 / 收起操作条（不再直接切换分支，避免误触）
    const brow = t.closest(".gp-pop-brow");
    if (brow && !t.closest("[data-bact]")) {
      const name = brow.dataset.name;
      gp.popExpanded = gp.popExpanded === name ? "" : name;
      renderBranchPopBody();
      return;
    }

    const tab = t.closest(".gp-tab");
    if (tab) {
      gp.tab = tab.dataset.tab;
      renderTabContent();
      return;
    }

    const bact = t.closest("[data-bact]");
    if (bact) return dispatchBranchAction(bact.dataset.bact, bact.dataset.name);

    const gact = t.closest("[data-act]");
    if (gact) return dispatchGroupAction(gact.dataset.act, gact.closest(".gp-group-head").dataset.group);

    const cdFile = t.closest(".gp-cd-file");
    if (cdFile && gp.detail) {
      showCommitFileDiff(cdFile.dataset.file, gp.detail.full, gp.detail.short);
      return;
    }

    const commitRow = t.closest(".gp-commit-row");
    if (commitRow) {
      selectCommit(commitRow.dataset.hash);
      return;
    }

    // 点击文件行（非勾选框）→ 查看差异
    const fileRow = t.closest(".gp-file");
    if (fileRow && !t.classList.contains("gp-file-check")) showDiff(fileRow);
  }

  function onPanelChange(e) {
    const t = e.target;
    if (t.id === "gp-amend") {
      gp.amend = t.checked;
      updateCommitControls();
      return;
    }
    if (t.id === "gp-ai-model") {
      saveAiSettings({ model: t.value });
      return;
    }
    if (t.id === "gp-hist-ref") {
      gp.histRef = t.value;
      gp.detailHash = "";
      gp.detail = null;
      saveHistFilters();
      reloadLog();
      return;
    }
    if (t.classList.contains("gp-file-check")) {
      const row = t.closest(".gp-file");
      gp.checkedTouched = true;
      if (t.checked) gp.checked.add(row.dataset.key);
      else gp.checked.delete(row.dataset.key);
      syncGroupChecks();
      updateCommitControls();
      return;
    }
    if (t.classList.contains("gp-group-check")) {
      gp.checkedTouched = true;
      const group = t.dataset.group;
      const keys = groupKeys(group);
      keys.forEach((k) => (t.checked ? gp.checked.add(k) : gp.checked.delete(k)));
      renderChanges();
      updateCommitControls();
    }
  }

  function onPanelInput(e) {
    if (e.target.id === "gp-msg") return autoGrowMsg(e.target);
    if (e.target.id === "gp-ai-prompt") return scheduleAiPromptSave(e.target.value);
    if (e.target.id === "gp-pop-q") {
      gp.popQuery = e.target.value;
      renderBranchPopBody();
      return;
    }
    if (e.target.id === "gp-hist-q") {
      gp.histQuery = e.target.value;
      saveHistFilters();
      const rows = document.getElementById("gp-hist-rows");
      if (rows && gp.log) rows.innerHTML = GitViews.historyHtml(filteredLog(), { selectedHash: gp.detailHash });
    }
  }

  /** 按当前过滤条件重载历史（切换分支 / 标签时） */
  async function reloadLog() {
    gp.log = null;
    renderTabContent();
    const epoch = contextEpoch;
    const r = await ctx.api.gitProjLog({ branch: gp.histRef });
    if (!gp.open || epoch !== contextEpoch) return;
    gp.log = r && r.ok ? r.commits : [];
    renderTabContent();
  }

  function onPanelKeydown(e) {
    if (e.target.id === "gp-msg" && (e.ctrlKey || e.metaKey) && e.key === "Enter") {
      e.preventDefault();
      GitPanelOps.doCommit(ctx, gp, afterOp, { push: false });
      return;
    }
    if (e.target.id === "gp-pop-form-input" && e.key === "Enter") {
      e.preventDefault();
      submitPopForm();
      return;
    }
    if (e.target.id === "gp-pop-q" && e.key === "Enter") {
      e.preventDefault();
      const pop = document.getElementById("gp-branch-pop");
      const first = pop && pop.querySelector(".gp-pop-brow:not(.cur)");
      if (first) {
        if (first.dataset.kind === "tag") return checkoutTagFlow(first.dataset.name);
        closeBranchPop();
        if (first.dataset.kind === "remote") GitPanelOps.doCheckoutRemote(ctx, gp, afterOp, first.dataset.name);
        else GitPanelOps.doCheckout(ctx, gp, afterOp, first.dataset.name);
        return;
      }
      const quick = pop && pop.querySelector('[data-pact="new-query"]');
      if (quick) dispatchPopAction("new-query");
    }
  }

  function onDocumentClick(e) {
    // 用 composedPath 而非 target.closest：弹窗内点击触发的重渲染会把 target 从文档移除，
    // 导致 closest 查不到弹窗而误判为「外部点击」；composedPath 在事件分发时已定格祖先链
    const path = e.composedPath ? e.composedPath() : [];
    const hits = (id) => path.some((el) => el && el.id === id);
    if (gp.branchPopOpen && !hits("gp-branch-pop") && !hits("gp-branch-btn")) closeBranchPop();
    if (gp.aiPopOpen && !hits("gp-ai-pop") && !hits("gp-ai-settings")) closeAiPop();
    if (gp.ctxMenu && !hits("gp-ctx")) closeCtxMenu();
  }

  // ---------------------------------------------------------------------------
  // 提交历史右键菜单：创建标签 / 复制 hash
  // ---------------------------------------------------------------------------

  function onPanelContextMenu(e) {
    const fileRow = e.target.closest(".gp-file");
    if (fileRow) {
      e.preventDefault();
      openFileMenu(fileRow, e);
      return;
    }
    const row = e.target.closest(".gp-commit-row");
    if (!row) return;
    e.preventDefault();
    const rect = panelEl().getBoundingClientRect();
    gp.ctxMenu = {
      type: "commit",
      hash: row.dataset.hash,
      short: row.dataset.hash.slice(0, 7),
      subject: (row.querySelector(".gp-commit-subject") || {}).textContent || "",
      x: e.clientX - rect.left,
      y: e.clientY - rect.top,
    };
    renderCtxMenu();
  }

  /** 更改列表文件右键菜单：记录 key / kind / 状态字母，供动作分发判断语义 */
  function openFileMenu(row, e) {
    const rect = panelEl().getBoundingClientRect();
    const key = row.dataset.key;
    const kind = row.dataset.kind;
    const path = stripKind(key);
    let status = "?";
    const list = kind === "staged" ? gp.status && gp.status.staged : kind === "unstaged" ? gp.status && gp.status.unstaged : null;
    if (list) status = ((list.find((f) => f.path === path) || {}).status) || "M";
    gp.ctxMenu = {
      type: "file",
      key,
      kind,
      path,
      status,
      x: e.clientX - rect.left,
      y: e.clientY - rect.top,
    };
    renderCtxMenu();
  }

  function renderCtxMenu() {
    const data = gp.ctxMenu;
    const old = document.getElementById("gp-ctx");
    if (old) old.remove();
    if (!data) return;
    const wrap = document.createElement("div");
    wrap.innerHTML = GitViews.ctxMenuHtml(data);
    const menu = wrap.firstElementChild;
    panelEl().appendChild(menu);
    // 边缘翻转：超出面板右 / 下边界时改为向左 / 上展开
    const mw = menu.offsetWidth;
    const mh = menu.offsetHeight;
    const pw = panelEl().clientWidth;
    const ph = panelEl().clientHeight;
    if (data.x + mw > pw - 8) menu.style.left = Math.max(data.x - mw, 8) + "px";
    if (data.y + mh > ph - 8) menu.style.top = Math.max(data.y - mh, 8) + "px";
    // 菜单展开期间高亮来源文件行（PyCharm 的选中态反馈）；列表重绘时由 renderChanges 贴回
    if (data.type === "file") {
      const row = panelEl().querySelector(`.gp-file[data-key="${CSS.escape(data.key)}"]`);
      if (row) row.classList.add("ctx-hl");
    }
  }

  function closeCtxMenu() {
    gp.ctxMenu = null;
    const old = document.getElementById("gp-ctx");
    if (old) old.remove();
    document.querySelectorAll(".gp-file.ctx-hl").forEach((r) => r.classList.remove("ctx-hl"));
  }

  // ---------------------------------------------------------------------------
  // 文件右键菜单动作（PyCharm 风格）
  // ---------------------------------------------------------------------------

  function dispatchFileAction(act, m) {
    if (act === "commit") return focusCommitFor(m.key);
    if (act === "diff") {
      const row = panelEl().querySelector(`.gp-file[data-key="${CSS.escape(m.key)}"]`);
      if (row) showDiff(row);
      return;
    }
    if (act === "stage") return GitPanelOps.doStage(ctx, gp, afterOp, [m.path]);
    if (act === "unstage") return GitPanelOps.doUnstage(ctx, gp, afterOp, [m.path]);
    if (act === "rollback") return rollbackFileFlow(m);
    if (act === "ignore") return GitPanelOps.doIgnoreFile(ctx, gp, afterOp, m.path);
    if (act === "open") return ctx.api.openPath(m.path, gp.status && gp.status.root);
    if (act === "reveal") {
      const root = gp.status && gp.status.root;
      if (root) ctx.api.showItem(`${root}/${m.path}`);
      return;
    }
    if (act === "copy") {
      navigator.clipboard.writeText(m.path);
      ctx.toast("已复制相对路径", "info", 1500);
      return;
    }
    if (act === "delete") return deleteFileFlow(m);
  }

  /** 回滚确认：新增未提交的文件只取消暂存（保留内容），其余恢复到 HEAD */
  async function rollbackFileFlow(m) {
    const name = m.path.split("/").pop();
    const isNew = m.status === "A";
    const yes = await ctx.confirmDialog({
      title: "回滚文件",
      message: isNew
        ? `「${name}」是新增文件，回滚将取消其暂存状态，文件内容保留为未跟踪。\n确定继续吗？`
        : `将「${name}」恢复到上次提交时的状态，本地的修改会永久丢失。\n确定回滚吗？`,
      okText: "回滚",
      danger: true,
    });
    if (!yes) return;
    GitPanelOps.doRollbackFile(ctx, gp, afterOp, m.path);
  }

  /** 删除确认：tracked 提示可经版本控制恢复；untracked 提示不可恢复 */
  async function deleteFileFlow(m) {
    const name = m.path.split("/").pop();
    const tracked = m.kind !== "untracked";
    const yes = await ctx.confirmDialog({
      title: "删除文件",
      message: tracked
        ? `将从磁盘删除「${name}」。该文件受版本管理，删除后可通过「回滚」恢复。\n确定删除吗？`
        : `将从磁盘永久删除未跟踪文件「${name}」，删除后不可恢复。\n确定删除吗？`,
      okText: "删除",
      danger: true,
    });
    if (!yes) return;
    GitPanelOps.doDeleteFile(ctx, gp, afterOp, m.path);
  }

  /** 「提交此文件…」：勾选集收窄为该文件并聚焦提交框（PyCharm Commit File 行为） */
  function focusCommitFor(key) {
    gp.checked.clear();
    gp.checked.add(key);
    gp.checkedTouched = true;
    renderChanges();
    updateCommitControls();
    const ta = msgEl();
    if (ta) ta.focus();
    ctx.toast("已勾选该文件，填写提交信息后 Ctrl+Enter 提交", "info", 2500);
  }

  /** 创建标签弹窗（复用应用内 app-modal）：输入标签名 + 可选立即推送 */
  function openTagDialog(menu) {
    const m = ctx.els.appModal;
    const overlay = ctx.els.appModalOverlay;
    // 展示当前最新正式 / dev 标签（semver 比较得出），点击可直接填入输入框
    const latest = GitViews.latestTags(gp.branches && gp.branches.tags);
    const latestItem = (cls, label, tag) =>
      `<span class="gp-tag-latest-item"><span class="gp-pop-tq-badge ${cls}">${label}</span>` +
      `<button type="button" class="gp-tag-latest-name mono" data-tag="${escapeHtml(tag)}" title="点击填入输入框">${escapeHtml(tag)}</button></span>`;
    const latestHtml =
      latest.release || latest.dev
        ? `<div class="gp-tag-latest">` +
          (latest.release ? latestItem("rel", "最新正式", latest.release) : "") +
          (latest.dev ? latestItem("dev", "最新 dev", latest.dev) : "") +
          `</div>`
        : "";
    m.innerHTML =
      `<h3>创建标签</h3>` +
      `<div class="modal-message">在提交 <span class="mono">${escapeHtml(menu.short)}</span>（${escapeHtml(menu.subject.slice(0, 50))}）上创建标签。</div>` +
      latestHtml +
      `<input type="text" id="gp-tag-name" placeholder="标签名，如 v1.3.0 或 v1.3.0-dev.1" spellcheck="false" />` +
      `<label class="gp-tag-push"><input type="checkbox" id="gp-tag-push" /> 创建后立即推送到远端</label>` +
      `<div class="modal-buttons">` +
      `<button class="btn" id="gp-tag-cancel">取消</button>` +
      `<button class="btn btn-send" id="gp-tag-ok">创建</button>` +
      `</div>`;
    const done = () => overlay.classList.add("hidden");
    m.querySelector("#gp-tag-cancel").addEventListener("click", done);
    m.querySelector("#gp-tag-ok").addEventListener("click", () => {
      const name = m.querySelector("#gp-tag-name").value.trim();
      const push = m.querySelector("#gp-tag-push").checked;
      if (!name) {
        ctx.toast("请输入标签名", "warning", 2500);
        m.querySelector("#gp-tag-name").focus();
        return;
      }
      done();
      GitPanelOps.doCreateTag(ctx, gp, afterOp, { name, hash: menu.hash, push });
    });
    m.querySelector("#gp-tag-name").addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.isComposing) m.querySelector("#gp-tag-ok").click();
    });
    m.querySelectorAll(".gp-tag-latest-name").forEach((btn) => {
      btn.addEventListener("click", () => {
        const input = m.querySelector("#gp-tag-name");
        input.value = btn.dataset.tag;
        input.focus();
      });
    });
    overlay.onclick = (e) => {
      if (e.target === overlay) done();
    };
    overlay.classList.remove("hidden");
    setTimeout(() => m.querySelector("#gp-tag-name").focus(), 30);
  }

  // ---------------------------------------------------------------------------
  // 分发辅助
  // ---------------------------------------------------------------------------

  /** 分支行内操作（分支弹窗与「分支」标签页共用） */
  function dispatchBranchAction(action, name) {
    if (action === "new-from") return openPopForm({ mode: "create", startPoint: name });
    if (action === "rename") return openPopForm({ mode: "rename", target: name });
    if (action === "push-tag") return GitPanelOps.doPushTag(ctx, gp, afterOp, name); // 推送标签不关弹窗，可连续操作
    closeBranchPop();
    if (action === "checkout") return GitPanelOps.doCheckout(ctx, gp, afterOp, name);
    if (action === "checkout-remote") return GitPanelOps.doCheckoutRemote(ctx, gp, afterOp, name);
    if (action === "checkout-tag") return checkoutTagFlow(name);
    if (action === "merge") return GitPanelOps.doMerge(ctx, gp, afterOp, name);
    if (action === "delete") return GitPanelOps.doDeleteBranch(ctx, gp, afterOp, name);
  }

  /** 签出标签 → 游离 HEAD，需用户确认 */
  async function checkoutTagFlow(tag) {
    const yes = await ctx.confirmDialog({
      title: "签出标签",
      message: `签出「${tag}」将进入「游离 HEAD」状态：不在任何分支上，新提交不属于任何分支。\n确定继续吗？`,
      okText: "签出",
    });
    if (!yes) return;
    GitPanelOps.doCheckout(ctx, gp, afterOp, tag);
  }

  function dispatchGroupAction(action, group) {
    if (action === "stage-all") return GitPanelOps.doStage(ctx, gp, afterOp, groupKeys("unstaged").map(stripKind));
    if (action === "unstage-all") return GitPanelOps.doUnstage(ctx, gp, afterOp, groupKeys("staged").map(stripKind));
    if (action === "discard-all") {
      const label = group === "untracked" ? "所有未跟踪文件" : "所有未暂存的更改";
      return GitPanelOps.doDiscard(ctx, gp, afterOp, groupKeys(group).map(stripKind), label);
    }
  }

  function groupKeys(group) {
    const s = gp.status;
    if (!s) return [];
    if (group === "staged") return s.staged.map((f) => `staged:${f.path}`);
    if (group === "unstaged") return s.unstaged.map((f) => `unstaged:${f.path}`);
    return s.untracked.map((p) => `?? ${p}`);
  }

  function stripKind(key) {
    return key.startsWith("?? ") ? key.slice(3) : key.replace(/^(staged|unstaged):/, "");
  }

  function toggleBranchPop() {
    gp.branchPopOpen = !gp.branchPopOpen;
    if (!gp.branchPopOpen) return closeBranchPop();
    gp.popQuery = "";
    gp.popForm = null;
    gp.popExpanded = "";
    renderBranchPop();
    const q = document.getElementById("gp-pop-q");
    if (q) q.focus();
  }

  async function showDiff(row) {
    const key = row.dataset.key;
    const kind = row.dataset.kind;
    const file = stripKind(key);
    gp.diffTarget = { file, staged: kind === "staged", untracked: kind === "untracked" };
    gp.tab = "diff";
    gp.diffLoading = true;
    renderTabContent();
    const r = await ctx.api.gitProjDiff(gp.diffTarget);
    gp.diffLoading = false;
    if (!gp.diffTarget || gp.diffTarget.file !== file) return; // 已切换到其他文件
    gp.diffData = r && r.ok ? { diff: r.diff, truncated: r.truncated } : null;
    renderTabContent();
  }

  /** 提交信息输入框自适应高度（上限 5 行） */
  function autoGrowMsg(ta) {
    ta.style.height = "auto";
    ta.style.height = Math.min(ta.scrollHeight, 110) + "px";
  }

  /** 操作完成后的统一收尾：关闭弹层 + 按需刷新 */
  function afterOp({ full = true } = {}) {
    closeBranchPop();
    if (full) refreshAll();
    else refreshStatus();
  }

  return {
    init,
    open,
    openContext,
    closeContext,
    clearContext,
    close,
    isOpen,
    onProjectChanged,
    refresh: refreshAll, // 标签重新激活时同步最新状态
    // 供 ops 模块使用
    _ui: { renderHeader, renderChanges, renderTabContent, updateCommitControls, checkedPaths, msgEl, aiSettings: loadAiSettings, sessionModelKey },
  };
})();

// app.js 先于此脚本加载并注入上下文，此处完成自初始化
if (window.__gitPanelCtx) window.GitPanel.init(window.__gitPanelCtx);
