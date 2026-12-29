export function createDrawerViews({ activePane, ICONS, shortDir, esc, highlightFuzzy, gitFileStatusMeta, snapshot, TerminalBlocks }) {
  function renderExplorerTreeNodes(dirPath, depth = 0) {
    const { explorerState } = snapshot();
    const entries = explorerState.children.get(dirPath);
    if (!entries) {
      return `<div class="tw-tree-loading" style="padding-left:${12 + depth * 14}px">加载中…</div>`;
    }
    if (!entries.length) {
      return depth === 0 ? `<div class="tw-empty-filter">当前目录为空</div>` : "";
    }
    return entries.map((entry) => {
      const isDir = entry.kind === "dir";
      const expanded = isDir && explorerState.expanded.has(entry.path);
      const pad = 10 + depth * 14;
      if (isDir) {
        return `<div class="tw-tree-group">` +
          `<button type="button" class="tw-tree-row is-dir${expanded ? " is-open" : ""}" style="padding-left:${pad}px" data-exp-dir="${esc(entry.path)}">` +
          `  <span class="tw-tree-caret">${ICONS.chevronRight}</span>` +
          `  <span class="tw-tree-ic">${ICONS.folder}</span>` +
          `  <span class="tw-tree-name">${esc(entry.name)}</span>` +
          `</button>` +
          (expanded ? renderExplorerTreeNodes(entry.path, depth + 1) : "") +
          `</div>`;
      }
      return `<button type="button" class="tw-tree-row is-file" style="padding-left:${pad + 14}px" data-exp-file="${esc(entry.path)}" title="${esc(entry.path)}">` +
        `  <span class="tw-tree-ic">${ICONS.file}</span>` +
        `  <span class="tw-tree-name">${esc(entry.name)}</span>` +
        `</button>`;
    }).join("");
  }

  function renderOutputsDrawerBody(allItems) {
    const { outputsQuery, outputsFilter, filePreviewCtrl } = snapshot();
    const pane = activePane();
    const imgCount = allItems.filter((item) => item.isImage).length;
    const fileCount = allItems.length - imgCount;
    const q = outputsQuery.trim().toLowerCase();
    const filtered = allItems.filter((item) => {
      if (outputsFilter === "image" && !item.isImage) return false;
      if (outputsFilter === "file" && item.isImage) return false;
      if (!q) return true;
      return item.name.toLowerCase().includes(q)
        || (item.relPath || "").toLowerCase().includes(q)
        || item.resolved.toLowerCase().includes(q);
    });
    const images = filtered.filter((item) => item.isImage);
    const files = filtered.filter((item) => !item.isImage);

    const openTabsCount = filePreviewCtrl ? filePreviewCtrl.getTabCount() : 0;
    const resumePreviewBtn = openTabsCount > 0
      ? `<button type="button" class="tw-fp-resume-btn" data-exp-resume-preview title="回到已打开的实时预览与编辑器">${ICONS.file}<span>预览 (${openTabsCount})</span></button>`
      : "";
    const clearBtn = pane && (pane.detectedOutputs?.length || 0) > 0
      ? `<button type="button" class="tw-mini-btn" data-out-clear title="清空终端识别记录">${ICONS.broom}</button>`
      : "";

    const filtersHtml =
      `<div class="tw-out-filters">` +
      `  <button type="button" class="tw-chip${outputsFilter === "all" ? " active" : ""}" data-out-filter="all">全部 (${allItems.length})</button>` +
      `  <button type="button" class="tw-chip${outputsFilter === "image" ? " active" : ""}" data-out-filter="image">图片 (${imgCount})</button>` +
      `  <button type="button" class="tw-chip${outputsFilter === "file" ? " active" : ""}" data-out-filter="file">文件 (${fileCount})</button>` +
      `</div>`;

    let contentHtml = "";
    if (!allItems.length) {
      contentHtml = `<div class="tw-empty-filter">暂无终端产物<br /><span>反重力 CLI / 脚本生成的图片、文档及工作区新增改动文件会自动汇总于此，点击即可实时预览和修改。</span></div>`;
    } else if (!filtered.length) {
      contentHtml = `<div class="tw-empty-filter">没有匹配的产物</div>`;
    } else {
      const parts = [];
      if (images.length) {
        const imgCards = images.map((item) => {
          const src = item.url
            ? (/^data:/i.test(item.url) ? item.url : `${item.url}?v=${encodeURIComponent(String(item.mtimeMs || 0))}`)
            : "";
          const dirHint = shortDir(item.resolved.replace(/[\\/][^\\/]+$/, ""));
          const thumbHtml = src
            ? `<img class="tw-out-card-img" src="${esc(src)}" alt="${esc(item.name)}" crossorigin="anonymous" draggable="false" />`
            : `<div class="tw-out-card-placeholder">${ICONS.file}</div>`;
          const lightboxBtn = src
            ? `<button type="button" class="tw-out-icon-btn" data-image-preview title="全屏大图预览" aria-label="全屏大图预览">${ICONS.external}<img src="${esc(src)}" alt="${esc(item.name)}" crossorigin="anonymous" hidden /></button>`
            : "";
          return `<div class="tw-out-img-card" data-out-open="${esc(item.resolved)}" title="${esc(item.resolved)}">` +
            `  <div class="tw-out-img-wrap">${thumbHtml}<span class="tw-out-badge is-${item.badgeKind}">${esc(item.badge)}</span></div>` +
            `  <div class="tw-out-img-meta">` +
            `    <div class="tw-out-img-name">${highlightFuzzy(item.name, outputsQuery)}</div>` +
            `    <div class="tw-out-img-sub">${esc(dirHint)}</div>` +
            `  </div>` +
            `  <div class="tw-out-card-acts">` +
            `    ${lightboxBtn}` +
            `    <button type="button" class="tw-out-icon-btn" data-out-reveal="${esc(item.resolved)}" title="在文件管理器中定位" aria-label="定位">${ICONS.folder}</button>` +
            `    <button type="button" class="tw-out-icon-btn" data-out-copy="${esc(item.resolved)}" title="复制路径" aria-label="复制路径">${ICONS.copy}</button>` +
            `  </div>` +
            `</div>`;
        }).join("");
        parts.push(
          `<div class="tw-out-section">` +
          (outputsFilter === "all" ? `<div class="tw-out-section-title">图片 (${images.length})</div>` : "") +
          `  <div class="tw-out-img-grid">${imgCards}</div>` +
          `</div>`,
        );
      }
      if (files.length) {
        const fileRows = files.map((item) => {
          const extLabel = (item.ext || "FILE").slice(0, 5).toUpperCase();
          const subPath = item.relPath && item.relPath !== item.name
            ? item.relPath
            : shortDir(item.resolved.replace(/[\\/][^\\/]+$/, ""));
          return `<div class="tw-out-file-row" data-out-open="${esc(item.resolved)}" title="${esc(item.resolved)}">` +
            `  <span class="tw-out-ext">${esc(extLabel)}</span>` +
            `  <div class="tw-out-file-info">` +
            `    <div class="tw-out-file-top"><span class="tw-out-file-name">${highlightFuzzy(item.name, outputsQuery)}</span><span class="tw-out-badge is-${item.badgeKind}">${esc(item.badge)}</span></div>` +
            `    <div class="tw-out-file-path">${highlightFuzzy(subPath, outputsQuery)}</div>` +
            `  </div>` +
            `  <div class="tw-out-row-acts">` +
            `    <button type="button" class="tw-out-icon-btn" data-out-reveal="${esc(item.resolved)}" title="定位文件夹" aria-label="定位文件夹">${ICONS.folder}</button>` +
            `    <button type="button" class="tw-out-icon-btn" data-out-copy="${esc(item.resolved)}" title="复制路径" aria-label="复制路径">${ICONS.copy}</button>` +
            `    <button type="button" class="tw-out-icon-btn" data-out-ext="${esc(item.resolved)}" title="用默认应用打开" aria-label="默认应用打开">${ICONS.external}</button>` +
            `  </div>` +
            `</div>`;
        }).join("");
        parts.push(
          `<div class="tw-out-section">` +
          (outputsFilter === "all" && images.length ? `<div class="tw-out-section-title">文件 (${files.length})</div>` : "") +
          `  <div class="tw-out-file-list">${fileRows}</div>` +
          `</div>`,
        );
      }
      contentHtml = `<div class="tw-out-scroll">${parts.join("")}</div>`;
    }

    return `<div class="tw-drawer-subhead">` +
      `  <div class="tw-wf-search">${ICONS.search}<input type="search" id="tw-out-search" value="${esc(outputsQuery)}" placeholder="筛选产物名称或路径…" /></div>` +
      `  ${resumePreviewBtn}` +
      `  <button type="button" class="tw-mini-btn" data-out-refresh title="刷新产物列表">${ICONS.refresh}</button>` +
      `  ${clearBtn}` +
      `</div>` +
      filtersHtml +
      contentHtml;
  }

  function renderFilesDrawerBody() {
    const { filePreviewCtrl, explorerState } = snapshot();
    const q = explorerState.searchQuery.trim();
    const listHtml = q
      ? (explorerState.searchResults.length
        ? explorerState.searchResults.map((entry) => {
          const rel = entry.relative || entry.relPath || entry.name || entry.path;
          return `<button type="button" class="tw-tree-row is-file" style="padding-left:12px" data-exp-file="${esc(entry.path || rel)}" title="${esc(rel)}">` +
            `<span class="tw-tree-ic">${ICONS.file}</span><span class="tw-tree-name">${highlightFuzzy(rel, q)}</span></button>`;
        }).join("")
        : `<div class="tw-empty-filter">没有匹配的文件</div>`)
      : (explorerState.root ? renderExplorerTreeNodes(explorerState.root, 0) : `<div class="tw-empty-filter">等待工作目录…</div>`);

    const openTabsCount = filePreviewCtrl ? filePreviewCtrl.getTabCount() : 0;
    const resumePreviewBtn = openTabsCount > 0
      ? `<button type="button" class="tw-fp-resume-btn" data-exp-resume-preview title="回到已打开的实时预览与编辑器">${ICONS.file}<span>预览 (${openTabsCount})</span></button>`
      : "";

    return `<div class="tw-drawer-subhead">` +
      `  <div class="tw-wf-search">${ICONS.search}<input type="search" id="tw-exp-search" value="${esc(explorerState.searchQuery)}" placeholder="快速筛选项目文件…" /></div>` +
      `  ${resumePreviewBtn}` +
      `  <button type="button" class="tw-mini-btn" data-exp-refresh title="刷新目录">${ICONS.refresh}</button>` +
      `</div>` +
      `<div class="tw-tree-list">${listHtml}</div>`;
  }

  function renderDiffHtml(diffText) {
    return String(diffText || "").replace(/\r\n/g, "\n").split("\n").map((line) => {
      let cls = "ctx";
      if (line.startsWith("+++") || line.startsWith("---")) cls = "meta";
      else if (line.startsWith("@@")) cls = "hunk";
      else if (line.startsWith("+")) cls = "add";
      else if (line.startsWith("-")) cls = "del";
      return `<div class="tw-diff-line is-${cls}">${esc(line) || " "}</div>`;
    }).join("");
  }

  function renderChangesDrawerBody() {
    const { changesPreview } = snapshot();
    const pane = activePane();
    const stats = pane?.gitStats;
    if (changesPreview) {
      const body = changesPreview.loading
        ? `<div class="tw-empty-filter">正在加载 Diff…</div>`
        : changesPreview.error
          ? `<div class="tw-empty-filter">${esc(changesPreview.error)}</div>`
          : `<div class="tw-diff-view">${renderDiffHtml(changesPreview.diffText)}</div>`;
      return `<div class="tw-preview-pane">` +
        `  <div class="tw-preview-head">` +
        `    <button type="button" class="tw-mini-btn" data-chg-back title="返回改动列表">${ICONS.back}</button>` +
        `    <span class="tw-preview-title" title="${esc(changesPreview.path)}">${esc(changesPreview.path)}</span>` +
        `    <button type="button" class="tw-mini-btn" data-exp-file="${esc(changesPreview.path)}" title="打开文件预览">${ICONS.file}</button>` +
        `  </div>` +
        `  <div class="tw-preview-body">${body}</div>` +
        `</div>`;
    }
    if (!stats || !stats.ok) {
      return `<div class="tw-empty-filter">当前工作目录不是 Git 仓库</div>`;
    }
    const files = stats.files || [];
    const header = `<div class="tw-chg-summary">` +
      `  <span><strong>${files.length}</strong> 个文件改动 · <em class="tw-git-add">+${stats.add}</em> <em class="tw-git-del">-${stats.del}</em></span>` +
      `  <button type="button" class="tw-mini-btn" data-chg-refresh title="刷新 Git 状态">${ICONS.refresh}</button>` +
      `</div>`;
    if (!files.length) {
      return `${header}<div class="tw-empty-filter">工作区干净，没有未提交的改动</div>`;
    }
    const rows = files.map((f) => {
      const statusMeta = gitFileStatusMeta(f);
      const statSpan = (f.add || f.del)
        ? `<span class="tw-chg-nums"><em class="tw-git-add">+${f.add}</em> <em class="tw-git-del">-${f.del}</em></span>`
        : "";
      return `<button type="button" class="tw-chg-row" data-chg-file="${esc(f.path)}" data-chg-untracked="${f.untracked ? "1" : "0"}" title="${esc(f.path)}">` +
        `  <span class="tw-chg-badge is-${statusMeta.cls}" title="${statusMeta.label}">${statusMeta.glyph}</span>` +
        `  <span class="tw-chg-path">${esc(f.path)}</span>` +
        `  ${statSpan}` +
        `</button>`;
    }).join("");
    return `${header}<div class="tw-chg-list">${rows}</div>`;
  }

  function filteredWorkflows() {
    const { workflowQuery, workflows, workflowTag } = snapshot();
    const q = workflowQuery.trim().toLowerCase();
    return workflows.filter((wf) => {
      if (workflowTag === "user" && wf.source !== "user") return false;
      if (workflowTag === "project" && wf.source !== "project") return false;
      if (workflowTag !== "all" && workflowTag !== "user" && workflowTag !== "project") {
        if (!Array.isArray(wf.tags) || !wf.tags.includes(workflowTag)) return false;
      }
      if (!q) return true;
      return wf.name.toLowerCase().includes(q)
        || wf.command.toLowerCase().includes(q)
        || (wf.description || "").toLowerCase().includes(q)
        || (wf.tags || []).some((t) => t.includes(q));
    });
  }

  function renderWorkflowsBodyHtml() {
    const { workflowQuery, workflowTag, workflowComposerMode, expandedWorkflowId } = snapshot();
    const tags = ["all", "user", "project", "git", "docker", "network"];
    const tagLabels = { all: "全部", user: "自定义", project: "项目", git: "Git", docker: "Docker", network: "网络" };
    const list = filteredWorkflows();

    const composerHtml = workflowComposerMode === "new"
      ? `<form class="tw-wf-form" id="tw-wf-new-form">` +
        `  <input type="text" name="name" placeholder="工作流名称（如：查看容器日志）" required />` +
        `  <textarea name="command" rows="2" placeholder="命令模板（支持 {{参数名:默认值}}，如 docker logs -f {{name}}）" required></textarea>` +
        `  <input type="text" name="description" placeholder="简短说明（可选）" />` +
        `  <input type="text" name="tags" placeholder="标签，逗号分隔（如 git,deploy）" />` +
        `  <div class="tw-wf-form-actions"><button type="button" class="btn" data-wf-cancel>取消</button><button type="submit" class="btn btn-send">保存</button></div>` +
        `</form>`
      : workflowComposerMode === "import"
        ? `<form class="tw-wf-form" id="tw-wf-import-form">` +
          `  <textarea name="yaml" rows="6" placeholder="粘贴 Warp Workflows YAML（支持单个或多个文档，包含 name / command / description / arguments 字段）" required></textarea>` +
          `  <div class="tw-wf-form-actions"><button type="button" class="btn" data-wf-cancel>取消</button><button type="submit" class="btn btn-send">导入 YAML</button></div>` +
          `</form>`
        : "";

    const listHtml = list.length
      ? list.map((wf) => {
        const expanded = wf.id === expandedWorkflowId;
        const sourceBadge = wf.source === "user"
          ? '<span class="tw-wf-src user">自定义</span>'
          : wf.source === "project"
            ? '<span class="tw-wf-src project">项目</span>'
            : '<span class="tw-wf-src">内置</span>';
        const params = TerminalBlocks.parseTemplateParams(wf.command);
        let expandBody = "";
        if (expanded) {
          const argMeta = new Map((wf.arguments || []).map((a) => [a.name, a]));
          const paramInputs = params.length
            ? params.map((p) => {
              const meta = argMeta.get(p.name);
              const defVal = meta?.defaultValue || p.defaultValue || "";
              const desc = meta?.description || p.name;
              return `<label class="tw-wf-param"><span>${esc(p.name)}<em>${esc(desc !== p.name ? desc : "")}</em></span>` +
                `<input type="text" data-wf-param="${esc(p.name)}" value="${esc(defVal)}" placeholder="${esc(defVal || p.name)}" /></label>`;
            }).join("")
            : "";
          const initialPreview = TerminalBlocks.fillTemplate(wf.command, Object.fromEntries(params.map((p) => {
            const meta = argMeta.get(p.name);
            return [p.name, meta?.defaultValue || p.defaultValue || ""];
          })));
          expandBody = `<div class="tw-wf-expand" data-wf-expand="${esc(wf.id)}">` +
            paramInputs +
            `<pre class="tw-wf-preview" data-wf-preview="${esc(wf.id)}">${esc(initialPreview)}</pre>` +
            `<div class="tw-wf-expand-actions">` +
            `  <button type="button" class="tw-diag-btn" data-wf-fill="${esc(wf.id)}">填入输入区</button>` +
            `  <button type="button" class="tw-diag-btn primary" data-wf-run="${esc(wf.id)}">立即运行</button>` +
            (wf.source === "user" ? `<button type="button" class="tw-diag-btn danger" data-wf-del="${esc(wf.id)}" title="删除">${ICONS.trash}</button>` : "") +
            `</div></div>`;
        }
        return `<div class="tw-wf-card${expanded ? " expanded" : ""}" data-wf-card="${esc(wf.id)}">` +
          `<button type="button" class="tw-wf-card-head" data-wf-toggle="${esc(wf.id)}">` +
          `  <div class="tw-wf-card-top"><strong>${esc(wf.name)}</strong>${sourceBadge}</div>` +
          `  <code class="tw-wf-cmd">${esc(wf.command)}</code>` +
          (wf.description ? `<span class="tw-wf-desc">${esc(wf.description)}</span>` : "") +
          `</button>` +
          expandBody +
          `</div>`;
      }).join("")
      : `<div class="tw-empty-filter">暂无匹配的工作流；支持在项目 <code>.pi/workflows/</code> 或 <code>.warp/workflows/</code> 下放置 YAML</div>`;

    return composerHtml +
      `<div class="tw-drawer-subhead">` +
      `  <div class="tw-wf-search">${ICONS.search}<input type="search" id="tw-wf-search-input" value="${esc(workflowQuery)}" placeholder="搜索工作流模板…" /></div>` +
      `  <button type="button" class="tw-mini-btn${workflowComposerMode === "new" ? " active" : ""}" data-wf-open-form="new" title="新建工作流">${ICONS.plus}</button>` +
      `  <button type="button" class="tw-mini-btn${workflowComposerMode === "import" ? " active" : ""}" data-wf-open-form="import" title="导入 Warp YAML">${ICONS.importIcon}</button>` +
      `</div>` +
      `<div class="tw-wf-tags">${tags.map((t) => `<button type="button" class="tw-chip${workflowTag === t ? " active" : ""}" data-wf-tag="${t}">${tagLabels[t]}</button>`).join("")}</div>` +
      `<div class="tw-wf-list">${listHtml}</div>`;
  }

  function collectWorkflowValues(drawer, wfId) {
    const box = drawer.querySelector(`[data-wf-expand="${CSS.escape(wfId)}"]`);
    const values = {};
    if (!box) return values;
    for (const input of box.querySelectorAll("[data-wf-param]")) {
      values[input.dataset.wfParam] = input.value;
    }
    return values;
  }

  return { renderOutputsDrawerBody, renderFilesDrawerBody, renderChangesDrawerBody, renderWorkflowsBodyHtml, collectWorkflowValues };
}
