// Git 管理面板 —— 视图层：纯 HTML 构建函数（不含事件绑定与数据请求）
// 依赖 app.js 的全局 escapeHtml / renderDiff / diffStats（function 声明，全局可见）
"use strict";

/* global escapeHtml, renderDiff, diffStats */

window.GitViews = (() => {
  // 文件状态字母 → 展示样式
  const STATUS_META = {
    M: { label: "M", cls: "mod", title: "修改" },
    A: { label: "A", cls: "add", title: "新增" },
    D: { label: "D", cls: "del", title: "删除" },
    R: { label: "R", cls: "ren", title: "重命名" },
    C: { label: "C", cls: "ren", title: "复制" },
    U: { label: "U", cls: "conf", title: "冲突" },
    "?": { label: "?", cls: "untracked", title: "未跟踪" },
  };

  function statusMeta(s) {
    return STATUS_META[s] || STATUS_META.M;
  }

  function splitPath(p) {
    const idx = p.lastIndexOf("/");
    if (idx === -1) return { dir: "", name: p };
    return { dir: p.slice(0, idx), name: p.slice(idx + 1) };
  }

  /** 单个文件行：勾选框 + 状态徽标 + 文件名 + 目录 */
  function fileRowHtml({ key, path, status, checked, kind }) {
    const meta = statusMeta(status);
    const { dir, name } = splitPath(path);
    return (
      `<div class="gp-file" data-key="${escapeHtml(key)}" data-kind="${kind}" data-tip="${escapeHtml(path)}">` +
      `<input type="checkbox" class="gp-file-check" ${checked ? "checked" : ""} />` +
      `<span class="gp-file-badge ${meta.cls}" data-tip="${meta.title}">${meta.label}</span>` +
      `<span class="gp-file-name">${escapeHtml(name)}</span>` +
      (dir ? `<span class="gp-file-dir">${escapeHtml(dir)}</span>` : "") +
      `</div>`
    );
  }

  /** 分组（已暂存 / 更改 / 未跟踪）：头部带全选框与批量操作 */
  function groupHtml({ id, title, rows, actions }) {
    if (!rows.length) return "";
    return (
      `<div class="gp-group">` +
      `<div class="gp-group-head" data-group="${id}">` +
      `<input type="checkbox" class="gp-group-check" data-group="${id}" />` +
      `<span class="gp-group-title">${title}</span>` +
      `<span class="gp-group-count">${rows.length}</span>` +
      `<span class="gp-group-actions">${actions || ""}</span>` +
      `</div>` +
      rows.join("") +
      `</div>`
    );
  }

  /** 左侧变更列表 */
  function changesHtml({ staged, unstaged, untracked, files, checkedKeys, conflicts = [] }) {
    const keyOf = (kind, p) => (kind === "untracked" ? `?? ${p}` : `${kind}:${p}`);
    const stagedRows = staged.map((f) =>
      fileRowHtml({ key: keyOf("staged", f.path), path: f.path, status: f.status, checked: checkedKeys.has(keyOf("staged", f.path)), kind: "staged" })
    );
    const unstagedRows = unstaged.map((f) =>
      fileRowHtml({ key: keyOf("unstaged", f.path), path: f.path, status: f.status, checked: checkedKeys.has(keyOf("unstaged", f.path)), kind: "unstaged" })
    );
    const untrackedRows = untracked.map((p) =>
      fileRowHtml({ key: keyOf("untracked", p), path: p, status: "?", checked: checkedKeys.has(keyOf("untracked", p)), kind: "untracked" })
    );
    const total = stagedRows.length + unstagedRows.length + untrackedRows.length;
    if (!total) {
      if (conflicts.length) return "";
      return `<div class="gp-clean"><svg viewBox="0 0 16 16"><path d="M3 8.5l3.2 3.2L13 5" stroke-linecap="round" stroke-linejoin="round"/></svg>工作区干净，没有待提交的更改</div>`;
    }
    const totals = (files || []).reduce(
      (sum, file) => ({ add: sum.add + (file.add || 0), del: sum.del + (file.del || 0) }),
      { add: 0, del: 0 }
    );
    return (
      `<div class="gp-change-totals" data-tip="当前工作区相对 HEAD 的总行数变化">` +
      `<span>总计</span><span class="add">+${totals.add}</span><span class="del">−${totals.del}</span>` +
      `</div>` +
      groupHtml({ id: "staged", title: "已暂存", rows: stagedRows, actions: '<button class="gp-mini-btn" data-act="unstage-all" data-tip="全部取消暂存">取消暂存</button>' }) +
      groupHtml({ id: "unstaged", title: "更改", rows: unstagedRows, actions: '<button class="gp-mini-btn" data-act="stage-all" data-tip="全部暂存">暂存</button><button class="gp-mini-btn danger" data-act="discard-all" data-tip="丢弃所有未暂存更改（不可恢复）">丢弃</button>' }) +
      groupHtml({ id: "untracked", title: "未跟踪", rows: untrackedRows, actions: '<button class="gp-mini-btn danger" data-act="discard-all" data-tip="删除所有未跟踪文件（不可恢复）">丢弃</button>' })
    );
  }

  /** 提交人头像：首字母 + 由名字哈希决定的色相（同一提交人颜色恒定） */
  function avatarHtml(name) {
    const n = String(name || "?");
    let hue = 0;
    for (const ch of n) hue = (hue * 31 + ch.codePointAt(0)) % 360;
    return `<span class="gp-avatar" style="--av-h:${hue}" data-tip="${escapeHtml(n)}">${escapeHtml(n.trim()[0] || "?").toUpperCase()}</span>`;
  }

  /** refs 字符串 → 徽章（本地=蓝 / 远端=灰 / 标签=黄 / HEAD 指向=实心蓝） */
  function refBadgesHtml(refsStr) {
    return (refsStr || "")
      .split(",")
      .map((r) => r.trim())
      .filter(Boolean)
      .map((r) => {
        const isHead = r.startsWith("HEAD");
        const label = r.replace(/^HEAD\s*->\s*/, "").replace(/^tag:\s*/, "");
        if (!label) return "";
        const cls = isHead ? "cur" : r.startsWith("tag:") ? "tag" : label.includes("/") ? "remote" : "local";
        return `<span class="gp-ref ${cls}">${escapeHtml(label)}</span>`;
      })
      .join("");
  }

  /** 历史过滤栏：分支/标签选择 + 搜索框 */
  function historyBarHtml({ branches, refValue, query }) {
    const groups = [];
    if (branches) {
      if (branches.local.length) groups.push({ label: "本地", options: branches.local.map((b) => ({ value: b.name, label: b.name })) });
      if (branches.remote.length) groups.push({ label: "远端", options: branches.remote.map((b) => ({ value: b.name, label: b.name })) });
      if (branches.tags.length) groups.push({ label: "标签", options: branches.tags.map((t) => ({ value: t, label: t })) });
    }
    return (
      `<div class="gp-hist-bar">` +
      UiSelect.markup({
        className: "gp-hist-select",
        inputId: "gp-hist-ref",
        name: "gp-hist-ref",
        value: refValue || "",
        tip: "按分支 / 标签过滤提交",
        valueTip: true,
        options: [{ value: "", label: "全部分支" }],
        groups,
      }) +
      `<div class="gp-hist-search">` +
      `<svg viewBox="0 0 16 16"><circle cx="7" cy="7" r="4"/><path d="M10.2 10.2L13.5 13.5" stroke-linecap="round"/></svg>` +
      `<input id="gp-hist-q" type="text" placeholder="搜索提交信息 / hash / 提交人…" value="${escapeHtml(query || "")}" spellcheck="false" />` +
      `</div></div>`
    );
  }

  /** Unix 秒 → 中文相对时间（主进程固定英文输出，相对时间统一在界面格式化） */
  function relTime(seconds, now = Date.now()) {
    if (!seconds) return "";
    const diff = Math.max(0, now / 1000 - seconds);
    if (diff < 60) return "刚刚";
    if (diff < 3600) return `${Math.floor(diff / 60)} 分钟前`;
    if (diff < 86400) return `${Math.floor(diff / 3600)} 小时前`;
    if (diff < 86400 * 30) return `${Math.floor(diff / 86400)} 天前`;
    if (diff < 86400 * 365) return `${Math.floor(diff / (86400 * 30))} 个月前`;
    return `${Math.floor(diff / (86400 * 365))} 年前`;
  }

  function absTime(seconds) {
    if (!seconds) return "";
    const d = new Date(seconds * 1000);
    const pad = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  // ---------------------------------------------------------------------------
  // 提交图（分道布局见 GitModel.GraphLayout）
  // ---------------------------------------------------------------------------

  const GRAPH = { laneW: 14, rowH: 48, maxLanes: 12, colors: 8 };

  function graphX(lane) {
    return 9 + Math.min(lane, GRAPH.maxLanes) * GRAPH.laneW;
  }

  function graphPath(fromLane, toLane, y1, y2) {
    const x1 = graphX(fromLane);
    const x2 = graphX(toLane);
    if (x1 === x2) return `M${x1} ${y1}V${y2}`;
    const my = (y1 + y2) / 2;
    return `M${x1} ${y1}C${x1} ${my} ${x2} ${my} ${x2} ${y2}`;
  }

  /** 单行提交图：上半段从行顶到节点，下半段从节点到行底；行高固定，相邻行的线首尾相接 */
  function graphSvg(row) {
    const lanes = Math.min(Math.max(row.width, row.lane + 1, 1), GRAPH.maxLanes + 1);
    const width = graphX(lanes - 1) + 9;
    const mid = GRAPH.rowH / 2;
    const edges = row.edges.map((e) => {
      const d = e.lower ? graphPath(e.from, e.to, mid, GRAPH.rowH) : graphPath(e.from, e.to, 0, mid);
      return `<path class="gp-gl gp-gl-${e.color % GRAPH.colors}" d="${d}"/>`;
    }).join("");
    const cls = `gp-gn gp-gl-${row.color % GRAPH.colors}${row.isMerge ? " merge" : ""}`;
    const node = `<circle class="${cls}" cx="${graphX(row.lane)}" cy="${mid}" r="${row.isMerge ? 3.6 : 4}"/>`;
    // 全局 svg 规则把图标固定为 15px，这里用内联尺寸覆盖，保证与行高逐像素对齐
    return `<svg class="gp-graph" width="${width}" height="${GRAPH.rowH}" style="width:${width}px;height:${GRAPH.rowH}px" viewBox="0 0 ${width} ${GRAPH.rowH}" aria-hidden="true">${edges}${node}</svg>`;
  }

  /** 提交推送状态徽章；无远端时主进程不标注 pushed 字段，不显示 */
  function pushStateBadgeHtml(c) {
    if (c.pushed === true) return `<span class="gp-push pushed" data-tip="已提交并推送到远端">已推送</span>`;
    if (c.pushed === false) return `<span class="gp-push unpushed" data-tip="已提交到本地，尚未推送到任何远端">未推送</span>`;
    return "";
  }

  /**
   * 提交历史列表。graphRows 与 commits 一一对应时绘制提交图（搜索过滤后行不连续，不传）；
   * hasMore 时末尾放「加载更多」行，滚动到底也会自动加载。
   */
  function historyHtml(commits, { selectedHash = "", graphRows = null, hasMore = false, loadingMore = false, filtered = false } = {}) {
    if (!commits.length && !hasMore) {
      return `<div class="gp-empty">没有符合条件的提交记录</div>`;
    }
    const rows = commits
      .map(
        (c, i) =>
          `<div class="gp-commit-row ${c.hash === selectedHash ? "sel" : ""}" data-hash="${escapeHtml(c.hash)}" data-tip="${escapeHtml(c.hash)}">` +
          (graphRows && graphRows[i] ? graphSvg(graphRows[i]) : avatarHtml(c.author)) +
          `<div class="gp-commit-main">` +
          `<div class="gp-commit-subject">${escapeHtml(c.subject)}${refBadgesHtml(c.refs)}</div>` +
          `<div class="gp-commit-meta">` +
          `<span class="mono gp-commit-hash">${escapeHtml(c.short)}</span>` +
          `<span class="gp-commit-author">${escapeHtml(c.author)}</span>` +
          `<span data-tip="${escapeHtml(absTime(c.time))}">${escapeHtml(relTime(c.time))}</span>` +
          pushStateBadgeHtml(c) +
          `</div></div></div>`
      )
      .join("");
    const more = hasMore
      ? `<div class="gp-hist-more">${loadingMore ? `<span class="spinner"></span> 正在加载…`
        : `<button class="gp-mini-btn" id="gp-hist-more">加载更多提交</button>`}` +
        (filtered ? `<span class="gp-hist-more-hint">搜索只覆盖已加载的提交</span>` : "") + `</div>`
      : "";
    return (rows || `<div class="gp-empty">已加载的提交中没有匹配项</div>`) + more;
  }

  /** 提交详情：完整信息 + 提交人 + 更改的文件（点击文件看该提交的改动） */
  function commitDetailHtml(d) {
    if (d.error) return `<div class="gp-empty">${escapeHtml(d.error)}</div>`;
    const files = (d.files || [])
      .map((f) => {
        const meta = statusMeta(f.status);
        const { dir, name } = splitPath(f.path);
        const rename = f.oldPath ? `<span class="gp-cd-old mono">${escapeHtml(f.oldPath)} →</span>` : "";
        return (
          `<div class="gp-cd-file" data-file="${escapeHtml(f.path)}" data-tip="查看此提交对该文件的改动">` +
          `<span class="gp-file-badge ${meta.cls}" data-tip="${meta.title}">${meta.label}</span>` +
          rename +
          `<span class="gp-file-name">${escapeHtml(name)}</span>` +
          (dir ? `<span class="gp-file-dir">${escapeHtml(dir)}</span>` : "") +
          `</div>`
        );
      })
      .join("");
    return (
      `<div class="gp-cd-head">` +
      `<div class="gp-cd-subject">${escapeHtml(d.subject)}</div>` +
      `<button class="icon-btn" id="gp-cd-close" data-tip="关闭详情"><svg viewBox="0 0 16 16"><path d="M4.5 4.5l7 7M11.5 4.5l-7 7" stroke-linecap="round"/></svg></button>` +
      `</div>` +
      (d.refs ? `<div class="gp-cd-refs">${refBadgesHtml(d.refs)}</div>` : "") +
      (d.body ? `<pre class="gp-cd-body">${escapeHtml(d.body)}</pre>` : "") +
      `<div class="gp-cd-meta">` +
      `<div class="gp-cd-row"><span class="gp-cd-k">提交人</span><span class="gp-cd-v">${avatarHtml(d.author)}${escapeHtml(d.author)}${d.email ? ` <span class="gp-cd-dim">&lt;${escapeHtml(d.email)}&gt;</span>` : ""}</span></div>` +
      `<div class="gp-cd-row"><span class="gp-cd-k">时间</span><span class="gp-cd-v">${escapeHtml(d.date)} <span class="gp-cd-dim">（${escapeHtml(relTime(d.time))}）</span></span></div>` +
      `<div class="gp-cd-row"><span class="gp-cd-k">提交</span><span class="gp-cd-v mono gp-cd-hash" data-tip="${escapeHtml(d.full)}">${escapeHtml(d.full)}</span>` +
      `<button class="gp-mini-btn" id="gp-cd-copy" data-tip="复制完整 hash">复制</button></div>` +
      (d.merge ? `<div class="gp-cd-row"><span class="gp-cd-k">类型</span><span class="gp-cd-v">合并提交（相对第一父提交展示改动）</span></div>` : "") +
      `</div>` +
      `<div class="gp-cd-files-head">更改的文件 · ${(d.files || []).length}</div>` +
      `<div class="gp-cd-files">${files || `<div class="gp-empty">无文件改动</div>`}</div>`
    );
  }

  /** 分支列表（本地 + 远端） */
  function branchesHtml({ local, remote, current }) {
    const localRows = local.map((b) => {
      const isCur = b.name === current;
      const canUpdate = b.upstream && b.remote !== "." && !b.gone;
      const chips = [];
      if (b.upstream) {
        if (b.behind > 0) chips.push(`<span class="gp-sync behind" data-tip="落后 ${b.upstream} ${b.behind} 个提交">↓${b.behind}</span>`);
        if (b.ahead > 0) chips.push(`<span class="gp-sync ahead" data-tip="领先 ${b.upstream} ${b.ahead} 个提交">↑${b.ahead}</span>`);
        if (b.gone) chips.push(`<span class="gp-sync gone" data-tip="上游分支已删除">⚠ 上游已删除</span>`);
      }
      const actions = isCur
        ? `<span class="gp-cur-badge">当前</span>`
        : `<button class="gp-mini-btn" data-bact="checkout" data-name="${escapeHtml(b.name)}">切换</button>` +
          (canUpdate ? `<button class="gp-mini-btn" data-bact="update-branch" data-name="${escapeHtml(b.name)}" data-tip="不切换工作树，快进更新 ${escapeHtml(b.name)}">更新</button>` : "") +
          `<button class="gp-mini-btn" data-bact="push-branch" data-name="${escapeHtml(b.name)}" data-tip="推送 ${escapeHtml(b.name)} 到其远端分支">推送</button>` +
          `<button class="gp-mini-btn" data-bact="merge" data-name="${escapeHtml(b.name)}" data-tip="将 ${escapeHtml(b.name)} 合并到当前分支">合并</button>` +
          `<button class="gp-mini-btn danger" data-bact="delete" data-name="${escapeHtml(b.name)}">删除</button>`;
      return (
        `<div class="gp-branch-row ${isCur ? "cur" : ""}">` +
        `<div class="gp-branch-main">` +
        `<div class="gp-branch-name">${isCur ? `<svg viewBox="0 0 16 16"><path d="M3 8.5l3.2 3.2L13 5" stroke-linecap="round" stroke-linejoin="round"/></svg>` : ""}${escapeHtml(b.name)}${chips.join("")}</div>` +
        `<div class="gp-branch-sub">${b.upstream ? `<span class="mono">→ ${escapeHtml(b.upstream)}</span> · ` : ""}${escapeHtml(b.subject || "")}</div>` +
        `</div><div class="gp-branch-actions">${actions}</div></div>`
      );
    });
    const localNames = new Set(local.map((b) => b.name));
    const remoteRows = remote
      .filter((b) => !localNames.has(b.name.split("/").slice(1).join("/")))
      .map(
        (b) =>
          `<div class="gp-branch-row">` +
          `<div class="gp-branch-main">` +
          `<div class="gp-branch-name"><span class="gp-ref remote">${escapeHtml(b.name)}</span></div>` +
          `<div class="gp-branch-sub">${escapeHtml(b.subject || "")}</div>` +
          `</div><div class="gp-branch-actions">` +
          `<button class="gp-mini-btn" data-bact="checkout-remote" data-name="${escapeHtml(b.name)}" data-tip="检出为本地跟踪分支">检出</button>` +
          `<button class="gp-mini-btn" data-bact="merge" data-name="${escapeHtml(b.name)}" data-tip="将 ${escapeHtml(b.name)} 合并到当前分支">合并</button>` +
          `</div></div>`
      );
    return (
      `<div class="gp-branch-section">本地分支（${localRows.length}）</div>` +
      (localRows.join("") || `<div class="gp-empty">暂无本地分支</div>`) +
      (remoteRows.length ? `<div class="gp-branch-section">远端分支（${remoteRows.length}）</div>` + remoteRows.join("") : "")
    );
  }

  /** 差异视图 */
  function diffHtml({ file, staged, untracked, commitShort, diff, truncated }) {
    const stats = diffStats(diff || "");
    const badge = commitShort
      ? `<span class="gp-ref local mono" data-tip="该提交对文件的改动">${escapeHtml(commitShort)}</span>`
      : untracked
        ? `<span class="gp-file-badge untracked">?</span>`
        : staged
          ? `<span class="gp-file-badge add">已暂存</span>`
          : "";
    return (
      `<div class="gp-diff-head">` +
      `<span class="gp-diff-path mono" data-tip="${escapeHtml(file)}">${escapeHtml(file)}</span>` +
      badge +
      `<span class="diff-badge"><span class="add">+${stats.add}</span><span class="del">−${stats.del}</span></span>` +
      `</div>` +
      (truncated ? `<div class="gp-diff-trunc">diff 过大，仅显示前 400KB</div>` : "") +
      (diff
        ? `<div class="diff gp-diff-body">${renderDiff(diff)}</div>`
        : `<div class="gp-empty">该文件没有可显示的文本差异（可能是二进制文件）</div>`)
    );
  }

  // ---------------------------------------------------------------------------
  // PyCharm 风格分支弹窗：搜索 + 快捷操作 + 本地/远程/标签分区
  // ---------------------------------------------------------------------------

  const POP_ACTIONS = [
    { id: "fetch", label: "获取", sub: "git fetch --all --prune", kws: "fetch 获取 origin",
      icon: '<path d="M8 11.5v-8M4.8 6.7L8 3.5l3.2 3.2M3 12.8h10" stroke-linecap="round" stroke-linejoin="round"/>' },
    { id: "pull", label: "拉取", sub: "git pull", kws: "pull 拉取 更新 update",
      icon: '<path d="M8 3.5v8M4.8 8.3L8 11.5l3.2-3.2M3 13.5h10" stroke-linecap="round" stroke-linejoin="round"/>' },
    { id: "push", label: "推送", sub: "git push", kws: "push 推送",
      icon: '<path d="M8 11.5v-8M4.8 6.7L8 3.5l3.2 3.2" stroke-linecap="round" stroke-linejoin="round"/>' },
    { id: "new-branch", label: "新建分支…", sub: "从当前分支创建", kws: "new branch create 新建 分支",
      icon: '<path d="M8 3.5v9M3.5 8h9" stroke-linecap="round"/>' },
  ];

  function popActionRowHtml(a) {
    return (
      `<div class="gp-pop-act" data-pact="${a.id}">` +
      `<svg viewBox="0 0 16 16">${a.icon}</svg>` +
      `<span class="gp-pop-act-label">${a.label}</span>` +
      (a.sub ? `<span class="gp-pop-act-sub">${escapeHtml(a.sub)}</span>` : "") +
      `</div>`
    );
  }

  /** 内联表单（新建分支 / 重命名）：替换弹窗 body */
  function popFormHtml(form) {
    const isCreate = form.mode === "create";
    return (
      `<div class="gp-pop-form">` +
      `<div class="gp-pop-form-title">${isCreate ? `新建分支` : `重命名分支`}</div>` +
      `<div class="gp-pop-form-sub">${
        isCreate ? `基于：<span class="mono">${escapeHtml(form.startPoint)}</span>` : `将 <span class="mono">${escapeHtml(form.target)}</span> 重命名为：`
      }</div>` +
      `<input type="text" id="gp-pop-form-input" placeholder="分支名称…" value="${isCreate ? "" : escapeHtml(form.target)}" spellcheck="false" />` +
      `<div class="gp-pop-form-btns">` +
      `<button class="btn" id="gp-pop-form-cancel">取消</button>` +
      `<button class="btn btn-send" id="gp-pop-form-submit">${isCreate ? "创建并切换" : "重命名"}</button>` +
      `</div></div>`
    );
  }

  /** 分支行：点击行主体展开操作条（手风琴）；操作全部平铺，不再依赖 hover 发现 */
  function popBranchRowHtml({ name, current, upstream, acts, kind, expanded }) {
    const btns = acts
      .map(
        ([act, label, cls, title]) =>
          `<button class="gp-pop-actbtn ${cls || ""}" data-bact="${act}" data-name="${escapeHtml(name)}" ${title ? `title="${escapeHtml(title)}"` : ""}>${label}</button>`
      )
      .join("");
    return (
      `<div class="gp-pop-brow ${current ? "cur" : ""} ${expanded ? "exp" : ""}" data-name="${escapeHtml(name)}" data-kind="${kind}" data-tip="${escapeHtml(name)}">` +
      `<span class="gp-pop-check">${current ? "✓" : ""}</span>` +
      `<span class="gp-pop-name">${escapeHtml(name)}</span>` +
      (upstream ? `<span class="gp-pop-upstream mono">→ ${escapeHtml(upstream)}</span>` : "") +
      `<svg class="gp-pop-bchev" viewBox="0 0 16 16"><path d="M6 4.5L10 8l-4 3.5" stroke-linecap="round" stroke-linejoin="round"/></svg>` +
      `</div>` +
      (expanded ? `<div class="gp-pop-bacts">${btns}</div>` : "")
    );
  }

  function popSectionHtml({ id, title, count, collapsed, rows }) {
    if (!count && !rows.length) return "";
    return (
      `<div class="gp-pop-sec" data-toggle="${id}">` +
      `<svg class="gp-pop-chev ${collapsed ? "" : "open"}" viewBox="0 0 16 16"><path d="M6 4.5L10 8l-4 3.5" stroke-linecap="round" stroke-linejoin="round"/></svg>` +
      `${title}<span class="gp-pop-sec-count">${count}</span>` +
      `</div>` +
      (collapsed ? "" : rows.join(""))
    );
  }

  /** 从标签列表计算「最新正式版」与「最新 dev 版」（semver 比较，预发布后缀识别 dev） */
  // 支持三种命名：v1.1.8（正式）、v1.1.8-dev.1（预发布后缀）、dev1.1.8（dev 前缀）
  const TAG_RE = /^(?:(v|dev)-?)?(\d+)\.(\d+)\.(\d+)(?:[-.]([0-9A-Za-z.-]+))?$/i;

  /** 把标签名解析成可比较的版本对象，认不出版本号的标签直接丢弃 */
  function parseTags(tags) {
    const parsed = [];
    for (const t of tags || []) {
      const m = String(t).trim().match(TAG_RE);
      if (!m) continue;
      const prefixDev = m[1] && m[1].toLowerCase() === "dev";
      const pre = ((m[5] || "") + (prefixDev ? (m[5] ? "." : "") + "dev" : "")).toLowerCase();
      parsed.push({ name: t, prefix: m[1] || "", major: +m[2], minor: +m[3], patch: +m[4], pre });
    }
    return parsed;
  }

  // 正式版大于同版本号的预发布版（1.2.0 > 1.2.0-dev.1）
  const cmpTag = (a, b) =>
    a.major - b.major || a.minor - b.minor || a.patch - b.patch ||
    (a.pre === b.pre ? 0 : a.pre === "" ? 1 : b.pre === "" ? -1 : a.pre < b.pre ? -1 : 1);

  function latestTags(tags) {
    const parsed = parseTags(tags);
    const release = parsed.filter((p) => !p.pre).sort(cmpTag).pop();
    const dev = parsed.filter((p) => /dev|alpha|beta|rc|pre|test|snapshot|canary|next/i.test(p.pre)).sort(cmpTag).pop();
    return { release: release ? release.name : "", dev: dev ? dev.name : "" };
  }

  /**
   * 推算下一个正式标签：在最新正式标签上加 0.0.1（v1.2.3 → v1.2.4），并沿用它的前缀写法。
   * 没有正式标签时以最新的预发布版本号为基准（前缀一律用 v，dev 前缀不能带到正式标签上）；
   * 一个可识别的版本标签都没有则从 v0.0.1 开始。算出的名字若已被占用就继续往后跳。
   */
  function nextPatchTag(tags) {
    const parsed = parseTags(tags);
    const release = parsed.filter((p) => !p.pre).sort(cmpTag).pop();
    const base = release || parsed.sort(cmpTag).pop();
    if (!base) return "v0.0.1";
    const prefix = release ? release.prefix : "v";
    const taken = new Set((tags || []).map((t) => String(t).trim()));
    let patch = base.patch;
    let name = "";
    do {
      patch += 1;
      name = `${prefix}${base.major}.${base.minor}.${patch}`;
    } while (taken.has(name));
    return name;
  }

  /** 标签分区顶部的快捷签出块：一键签出最新正式 / 最新 dev 标签 */
  function tagQuickHtml(tags) {
    const { release, dev } = latestTags(tags);
    if (!release && !dev) return "";
    const row = (kind, cls, label, tag) =>
      `<div class="gp-pop-tq-row">` +
      `<span class="gp-pop-tq-badge ${cls}">${label}</span>` +
      `<span class="gp-pop-tq-name mono" data-tip="${escapeHtml(tag)}">${escapeHtml(tag)}</span>` +
      `<button class="gp-pop-actbtn" data-tqco="${escapeHtml(tag)}" data-tip="签出 ${escapeHtml(tag)}（游离 HEAD）">签出</button>` +
      `</div>`;
    return (
      `<div class="gp-pop-tq">` +
      (release ? row("release", "rel", "最新正式", release) : "") +
      (dev ? row("dev", "dev", "最新 dev", dev) : "") +
      `</div>`
    );
  }

  /** 提交历史右键菜单 */
  function ctxMenuHtml(data) {
    if (data.type === "file") return fileCtxMenuHtml(data);
    const { x, y } = data;
    return (
      `<div class="gp-ctx" id="gp-ctx" style="left:${x}px;top:${y}px">` +
      (data.nextTag
        ? `<div class="gp-ctx-item" data-ctx="tag-quick" data-tip="在该提交上创建 ${escapeHtml(data.nextTag)} 并推送到 origin">` +
          `<svg viewBox="0 0 16 16"><path d="M2.5 2.5h4.6l4.3 4.3a1.5 1.5 0 010 2.1l-2.4 2.4a1.5 1.5 0 01-2.1 0L2.5 6.9V2.5z" stroke-linejoin="round"/>` +
          `<circle cx="5.2" cy="5.2" r="1" fill="currentColor" stroke="none"/>` +
          `<path d="M12.4 9.3l-2.1 2.9h1.9l-.4 2.4 2.1-2.9h-1.9l.4-2.4z" stroke-linejoin="round"/></svg>` +
          `一键打标签并推送<span class="gp-ctx-tagname mono">${escapeHtml(data.nextTag)}</span></div>`
        : "") +
      commitOpsMenuHtml(data) +
      `<div class="gp-ctx-item" data-ctx="tag">` +
      `<svg viewBox="0 0 16 16"><path d="M2.5 2.5h5.2l5.8 5.8a1.5 1.5 0 010 2.1l-3.1 3.1a1.5 1.5 0 01-2.1 0L2.5 7.7V2.5z" stroke-linejoin="round"/><circle cx="5.5" cy="5.5" r="1" fill="currentColor" stroke="none"/></svg>` +
      `创建标签…</div>` +
      `<div class="gp-ctx-item" data-ctx="copy">` +
      `<svg viewBox="0 0 16 16"><rect x="5.5" y="5.5" width="8" height="8" rx="1.5"/><path d="M10.5 5.5v-2a1.5 1.5 0 00-1.5-1.5H4a1.5 1.5 0 00-1.5 1.5v7A1.5 1.5 0 004 12h1.5" stroke-linecap="round"/></svg>` +
      `复制完整 hash</div>` +
      `</div>`
    );
  }

  const COMMIT_CTX_ICONS = {
    checkout: '<circle cx="8" cy="8" r="2.4"/><path d="M8 1.8v3.8M8 10.4v3.8" stroke-linecap="round"/>',
    branch: '<circle cx="4.5" cy="4" r="1.8"/><circle cx="4.5" cy="12" r="1.8"/><circle cx="11.5" cy="6" r="1.8"/><path d="M4.5 5.8v4.4M11.5 7.8c0 2.4-2.4 3-4.6 2.2" stroke-linecap="round"/>',
    pick: '<path d="M3.5 8h7M8 5l3 3-3 3" stroke-linecap="round" stroke-linejoin="round"/><path d="M13 3.5v9" stroke-linecap="round"/>',
    revert: '<path d="M6.5 3.5L3.5 6.5l3 3" stroke-linecap="round" stroke-linejoin="round"/><path d="M3.8 6.5h5.7a3.5 3.5 0 010 7H7.5" stroke-linecap="round"/>',
    reset: '<path d="M2.8 8a5.2 5.2 0 109.5-2.9M12.6 2.4v2.8H9.8" stroke-linecap="round" stroke-linejoin="round"/>',
  };

  /** 提交右键菜单中的历史操作：检出 / 新建分支 / 拣选 / 还原 / 重置 */
  function commitOpsMenuHtml(data) {
    const item = (act, icon, label, cls = "") =>
      `<div class="gp-ctx-item${cls}" data-ctx="${act}"><svg viewBox="0 0 16 16">${icon}</svg>${label}</div>`;
    const sep = '<div class="gp-ctx-sep"></div>';
    return (
      item("checkout-rev", COMMIT_CTX_ICONS.checkout, "检出此提交（游离 HEAD）") +
      item("branch-here", COMMIT_CTX_ICONS.branch, "从此提交新建分支…") +
      sep +
      item("cherry-pick", COMMIT_CTX_ICONS.pick, data.isHead ? "拣选到当前分支（已在当前分支）" : "拣选到当前分支（cherry-pick）", data.isHead ? " disabled" : "") +
      item("revert", COMMIT_CTX_ICONS.revert, "还原此提交（revert）") +
      item("reset", COMMIT_CTX_ICONS.reset, "将当前分支重置到这里…", " danger") +
      sep
    );
  }

  // 文件菜单图标（16×16 线性，与面板其余图标同风格）
  const FILE_CTX_ICONS = {
    commit: '<circle cx="8" cy="8" r="2.4" fill="currentColor" stroke="none"/><path d="M8 1.8v3.4M8 10.8v3.4" stroke-linecap="round"/>',
    rollback: '<path d="M6.5 3.5L3.5 6.5l3 3" stroke-linecap="round" stroke-linejoin="round"/><path d="M3.8 6.5h5.7a3.5 3.5 0 010 7H7.5" stroke-linecap="round"/>',
    diff: '<path d="M5 2.5v11M5 2.5L2.8 4.7M5 2.5l2.2 2.2" stroke-linecap="round" stroke-linejoin="round"/><path d="M11 13.5v-11M11 13.5l2.2-2.2M11 13.5l-2.2-2.2" stroke-linecap="round" stroke-linejoin="round"/>',
    stage: '<path d="M8 3.5v9M3.5 8h9" stroke-linecap="round"/>',
    unstage: '<path d="M3.5 8h9" stroke-linecap="round"/>',
    ignore: '<path d="M3 3.5l10 9" stroke-linecap="round"/><path d="M6.6 5.1A5.7 5.7 0 018 4.8c3 0 4.7 2.2 5.2 3.2-.2.5-.7 1.3-1.6 2M9.4 10.9a5.7 5.7 0 01-1.4.3c-3 0-4.7-2.2-5.2-3.2.2-.5.7-1.3 1.6-2" stroke-linecap="round"/><path d="M6.6 6.7a1.9 1.9 0 002.7 2.7" stroke-linecap="round"/>',
    open: '<path d="M6.5 3.5h-3v9h9V9.5" stroke-linecap="round" stroke-linejoin="round"/><path d="M9.5 3.5h3v3M12.3 3.7L7.8 8.2" stroke-linecap="round" stroke-linejoin="round"/>',
    folder: '<path d="M2.5 4.6A1.6 1.6 0 014.1 3h2l1.4 1.9h4.4a1.6 1.6 0 011.6 1.6v4.9a1.6 1.6 0 01-1.6 1.6H4.1a1.6 1.6 0 01-1.6-1.6V4.6z" stroke-linejoin="round"/>',
    copy: '<rect x="5.5" y="5.5" width="8" height="8" rx="1.5"/><path d="M10.5 5.5v-2a1.5 1.5 0 00-1.5-1.5H4a1.5 1.5 0 00-1.5 1.5v7A1.5 1.5 0 004 12h1.5" stroke-linecap="round"/>',
    trash: '<path d="M3 4.5h10M6.3 4.5V3.4a.9.9 0 01.9-.9h1.6a.9.9 0 01.9.9v1.1M4.3 4.5l.5 7.8A1.7 1.7 0 006.5 14h3a1.7 1.7 0 001.7-1.7l.5-7.8M6.7 7v4M9.3 7v4" stroke-linecap="round" stroke-linejoin="round"/>',
  };

  /**
   * 更改列表文件右键菜单（参考 PyCharm）：
   * 提交 / 回滚 / 差异为高频动作置顶；暂存类随分组动态出项；
   * 未跟踪文件没有「回滚」（无历史可回），补「添加到 .gitignore」；删除恒置底并标危险色。
   */
  function fileCtxMenuHtml({ x, y, kind }) {
    const item = (act, icon, label, cls) =>
      `<div class="gp-ctx-item${cls ? " " + cls : ""}" data-fctx="${act}"><svg viewBox="0 0 16 16">${icon}</svg>${label}</div>`;
    const sep = '<div class="gp-ctx-sep"></div>';
    const rows = [item("commit", FILE_CTX_ICONS.commit, "提交此文件…")];
    if (kind !== "untracked") rows.push(item("rollback", FILE_CTX_ICONS.rollback, "回滚…"));
    if (kind !== "untracked") rows.push(item("history", FILE_CTX_ICONS.diff, "历史与逐行归属…"));
    rows.push(item("diff", FILE_CTX_ICONS.diff, "显示差异"), sep);
    if (kind === "staged") rows.push(item("unstage", FILE_CTX_ICONS.unstage, "取消暂存"));
    else rows.push(item("stage", FILE_CTX_ICONS.stage, kind === "untracked" ? "暂存（git add）" : "暂存"));
    if (kind === "untracked") rows.push(item("ignore", FILE_CTX_ICONS.ignore, "添加到 .gitignore"));
    rows.push(
      sep,
      item("open", FILE_CTX_ICONS.open, "打开文件"),
      item("reveal", FILE_CTX_ICONS.folder, "在文件夹中显示"),
      item("copy", FILE_CTX_ICONS.copy, "复制相对路径"),
      sep,
      item("delete", FILE_CTX_ICONS.trash, "删除…", "danger")
    );
    return `<div class="gp-ctx" id="gp-ctx" style="left:${x}px;top:${y}px">${rows.join("")}</div>`;
  }

  /** 弹窗 body：操作区 + 分区列表（query 过滤分支与操作；无精确匹配时提供快捷新建） */
  function branchPopBodyHtml({ current, branches, query, collapsed, form, expandedName }) {
    if (form) return popFormHtml(form);
    const q = (query || "").trim().toLowerCase();
    const searching = q.length > 0;
    const match = (s) => !searching || s.toLowerCase().includes(q);
    const html = [];

    const actions = POP_ACTIONS.filter((a) => !searching || `${a.label} ${a.kws}`.toLowerCase().includes(q));
    const exactLocal = branches.local.some((b) => b.name.toLowerCase() === q);
    html.push(`<div class="gp-pop-group">`);
    if (searching && !exactLocal) {
      html.push(
        `<div class="gp-pop-act accent" data-pact="new-query">` +
        `<svg viewBox="0 0 16 16"><path d="M8 3.5v9M3.5 8h9" stroke-linecap="round"/></svg>` +
        `<span class="gp-pop-act-label">新建分支「${escapeHtml(query.trim())}」</span>` +
        `<span class="gp-pop-act-sub">基于 ${escapeHtml(current)}</span></div>`
      );
    }
    html.push(actions.map(popActionRowHtml).join(""));
    html.push(`</div>`);

    const localRows = branches.local
      .filter((b) => match(b.name))
      .map((b) =>
        popBranchRowHtml({
          name: b.name,
          current: b.name === current,
          upstream: b.upstream,
          kind: "local",
          expanded: expandedName === b.name,
          acts:
            b.name === current
              ? [["new-from", "新建分支"], ["rename", "重命名"]]
              : [
                  ["checkout", "切换"],
                  ...(b.upstream && b.remote !== "." && !b.gone ? [["update-branch", "更新", "", `从 ${b.upstream} 快进更新，不切换工作树`]] : []),
                  ["push-branch", "推送", "", `推送 ${b.name} 到远端`],
                  ["merge", "合并到当前", "", `将 ${b.name} 合并到 ${current}`],
                  ["new-from", "从它新建"],
                  ["rename", "重命名"],
                  ["delete", "删除", "danger"],
                ],
        })
      );
    const localNames = new Set(branches.local.map((b) => b.name));
    const remoteRows = branches.remote
      .filter((b) => !localNames.has(b.name.split("/").slice(1).join("/")))
      .filter((b) => match(b.name))
      .map((b) =>
        popBranchRowHtml({
          name: b.name,
          current: false,
          upstream: "",
          kind: "remote",
          expanded: expandedName === b.name,
          acts: [["checkout-remote", "检出"], ["new-from", "从它新建"], ["merge", "合并到当前", "", `将 ${b.name} 合并到 ${current}`]],
        })
      );
    const tagRows = (branches.tags || [])
      .filter((t) => match(t))
      .map((t) =>
        popBranchRowHtml({
          name: t,
          current: false,
          upstream: "",
          kind: "tag",
          expanded: expandedName === t,
          acts: [["checkout-tag", "签出", "", "签出为游离 HEAD"], ["push-tag", "推送", "", `推送 ${t} 到 origin`]],
        })
      );

    html.push(popSectionHtml({ id: "local", title: "本地", count: localRows.length, collapsed: !searching && collapsed.has("local"), rows: localRows }));
    html.push(popSectionHtml({ id: "remote", title: "远程", count: remoteRows.length, collapsed: !searching && collapsed.has("remote"), rows: remoteRows }));
    // 标签：展开时顶部显示「最新正式 / 最新 dev」快捷签出；数量多且未搜索时只列前 60 个
    const TAGS_PREVIEW = 60;
    const tagSectionRows = searching || tagRows.length <= TAGS_PREVIEW ? tagRows : tagRows.slice(0, TAGS_PREVIEW);
    const tagExtra =
      !searching && tagRows.length > TAGS_PREVIEW
        ? [`<div class="gp-pop-more">还有 ${tagRows.length - TAGS_PREVIEW} 个标签，输入以搜索…</div>`]
        : [];
    const tagQuick = searching || collapsed.has("tags") ? "" : tagQuickHtml(branches.tags || []);
    html.push(
      popSectionHtml({ id: "tags", title: "标签", count: tagRows.length, collapsed: !searching && collapsed.has("tags"), rows: [] }) +
      (searching || !collapsed.has("tags") ? tagQuick + tagSectionRows.join("") + tagExtra.join("") : "")
    );
    return html.join("");
  }

  return {
    changesHtml, historyHtml, historyBarHtml, commitDetailHtml, branchesHtml, branchPopBodyHtml, ctxMenuHtml, diffHtml,
    statusMeta, latestTags, nextPatchTag, relTime, absTime, graphSvg,
  };
})();
