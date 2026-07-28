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
      `<div class="gp-file" data-key="${escapeHtml(key)}" data-kind="${kind}" title="${escapeHtml(path)}">` +
      `<input type="checkbox" class="gp-file-check" ${checked ? "checked" : ""} />` +
      `<span class="gp-file-badge ${meta.cls}" title="${meta.title}">${meta.label}</span>` +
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
  function changesHtml({ staged, unstaged, untracked, checkedKeys }) {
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
      return `<div class="gp-clean"><svg viewBox="0 0 16 16"><path d="M3 8.5l3.2 3.2L13 5" stroke-linecap="round" stroke-linejoin="round"/></svg>工作区干净，没有待提交的更改</div>`;
    }
    return (
      groupHtml({ id: "staged", title: "已暂存", rows: stagedRows, actions: '<button class="gp-mini-btn" data-act="unstage-all" title="全部取消暂存">取消暂存</button>' }) +
      groupHtml({ id: "unstaged", title: "更改", rows: unstagedRows, actions: '<button class="gp-mini-btn" data-act="stage-all" title="全部暂存">暂存</button><button class="gp-mini-btn danger" data-act="discard-all" title="丢弃所有未暂存更改（不可恢复）">丢弃</button>' }) +
      groupHtml({ id: "untracked", title: "未跟踪", rows: untrackedRows, actions: '<button class="gp-mini-btn danger" data-act="discard-all" title="删除所有未跟踪文件（不可恢复）">丢弃</button>' })
    );
  }

  /** 提交人头像：首字母 + 由名字哈希决定的色相（同一提交人颜色恒定） */
  function avatarHtml(name) {
    const n = String(name || "?");
    let hue = 0;
    for (const ch of n) hue = (hue * 31 + ch.codePointAt(0)) % 360;
    return `<span class="gp-avatar" style="--av-h:${hue}" title="${escapeHtml(n)}">${escapeHtml(n.trim()[0] || "?").toUpperCase()}</span>`;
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
    const opt = (v, label) => `<option value="${escapeHtml(v)}" ${v === refValue ? "selected" : ""}>${escapeHtml(label)}</option>`;
    let opts = opt("", "全部分支");
    if (branches) {
      if (branches.local.length) {
        opts += `<optgroup label="本地">` + branches.local.map((b) => opt(b.name, b.name)).join("") + `</optgroup>`;
      }
      if (branches.remote.length) {
        opts += `<optgroup label="远端">` + branches.remote.map((b) => opt(b.name, b.name)).join("") + `</optgroup>`;
      }
      if (branches.tags.length) {
        opts += `<optgroup label="标签">` + branches.tags.map((t) => opt(t, t)).join("") + `</optgroup>`;
      }
    }
    return (
      `<div class="gp-hist-bar">` +
      `<select id="gp-hist-ref" title="按分支 / 标签过滤提交">${opts}</select>` +
      `<div class="gp-hist-search">` +
      `<svg viewBox="0 0 16 16"><circle cx="7" cy="7" r="4"/><path d="M10.2 10.2L13.5 13.5" stroke-linecap="round"/></svg>` +
      `<input id="gp-hist-q" type="text" placeholder="搜索提交信息 / hash / 提交人…" value="${escapeHtml(query || "")}" spellcheck="false" />` +
      `</div></div>`
    );
  }

  /** 提交历史列表 */
  function historyHtml(commits, { selectedHash = "" } = {}) {
    if (!commits.length) {
      return `<div class="gp-empty">没有符合条件的提交记录</div>`;
    }
    return commits
      .map(
        (c) =>
          `<div class="gp-commit-row ${c.hash === selectedHash ? "sel" : ""}" data-hash="${escapeHtml(c.hash)}" title="${escapeHtml(c.hash)}">` +
          avatarHtml(c.author) +
          `<div class="gp-commit-main">` +
          `<div class="gp-commit-subject">${escapeHtml(c.subject)}${refBadgesHtml(c.refs)}</div>` +
          `<div class="gp-commit-meta">` +
          `<span class="mono gp-commit-hash">${escapeHtml(c.short)}</span>` +
          `<span class="gp-commit-author">${escapeHtml(c.author)}</span>` +
          `<span>${escapeHtml(c.date)}</span>` +
          `</div></div></div>`
      )
      .join("");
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
          `<div class="gp-cd-file" data-file="${escapeHtml(f.path)}" title="查看此提交对该文件的改动">` +
          `<span class="gp-file-badge ${meta.cls}" title="${meta.title}">${meta.label}</span>` +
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
      `<button class="icon-btn" id="gp-cd-close" title="关闭详情"><svg viewBox="0 0 16 16"><path d="M4.5 4.5l7 7M11.5 4.5l-7 7" stroke-linecap="round"/></svg></button>` +
      `</div>` +
      (d.refs ? `<div class="gp-cd-refs">${refBadgesHtml(d.refs)}</div>` : "") +
      (d.body ? `<pre class="gp-cd-body">${escapeHtml(d.body)}</pre>` : "") +
      `<div class="gp-cd-meta">` +
      `<div class="gp-cd-row"><span class="gp-cd-k">提交人</span><span class="gp-cd-v">${avatarHtml(d.author)}${escapeHtml(d.author)}${d.email ? ` <span class="gp-cd-dim">&lt;${escapeHtml(d.email)}&gt;</span>` : ""}</span></div>` +
      `<div class="gp-cd-row"><span class="gp-cd-k">时间</span><span class="gp-cd-v">${escapeHtml(d.date)} <span class="gp-cd-dim">（${escapeHtml(d.rel)}）</span></span></div>` +
      `<div class="gp-cd-row"><span class="gp-cd-k">提交</span><span class="gp-cd-v mono gp-cd-hash" title="${escapeHtml(d.full)}">${escapeHtml(d.full)}</span>` +
      `<button class="gp-mini-btn" id="gp-cd-copy" title="复制完整 hash">复制</button></div>` +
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
      const chips = [];
      if (b.upstream) {
        if (b.behind > 0) chips.push(`<span class="gp-sync behind" title="落后 ${b.upstream} ${b.behind} 个提交">↓${b.behind}</span>`);
        if (b.ahead > 0) chips.push(`<span class="gp-sync ahead" title="领先 ${b.upstream} ${b.ahead} 个提交">↑${b.ahead}</span>`);
        if (b.gone) chips.push(`<span class="gp-sync gone" title="上游分支已删除">⚠ 上游已删除</span>`);
      }
      const actions = isCur
        ? `<span class="gp-cur-badge">当前</span>`
        : `<button class="gp-mini-btn" data-bact="checkout" data-name="${escapeHtml(b.name)}">切换</button>` +
          `<button class="gp-mini-btn" data-bact="merge" data-name="${escapeHtml(b.name)}" title="将 ${escapeHtml(b.name)} 合并到当前分支">合并</button>` +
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
          `<button class="gp-mini-btn" data-bact="checkout-remote" data-name="${escapeHtml(b.name)}" title="检出为本地跟踪分支">检出</button>` +
          `<button class="gp-mini-btn" data-bact="merge" data-name="${escapeHtml(b.name)}" title="将 ${escapeHtml(b.name)} 合并到当前分支">合并</button>` +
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
      ? `<span class="gp-ref local mono" title="该提交对文件的改动">${escapeHtml(commitShort)}</span>`
      : untracked
        ? `<span class="gp-file-badge untracked">?</span>`
        : staged
          ? `<span class="gp-file-badge add">已暂存</span>`
          : "";
    return (
      `<div class="gp-diff-head">` +
      `<span class="gp-diff-path mono" title="${escapeHtml(file)}">${escapeHtml(file)}</span>` +
      badge +
      `<span class="diff-badge"><span class="add">+${stats.add}</span><span class="del">−${stats.del}</span></span>` +
      `</div>` +
      (truncated ? `<div class="gp-diff-trunc">diff 过大，仅显示前 400KB</div>` : "") +
      (diff
        ? `<div class="diff gp-diff-body">${renderDiff(diff)}</div>`
        : `<div class="gp-empty">该文件没有可显示的文本差异（可能是二进制文件）</div>`)
    );
  }

  return { changesHtml, historyHtml, historyBarHtml, commitDetailHtml, branchesHtml, diffHtml, statusMeta };
})();
