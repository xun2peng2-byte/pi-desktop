"use strict";

/* global GitViews, GitPanelOps, GitDiffView, GitConflictUi, escapeHtml */

window.GitPanelEvents = {
  create(env) {
    const {
      gp, panelEl, requestClose, refreshAll, refreshStatus, submitPopForm, renderBranchPopBody,
      toggleAiPop, resetAiPrompt, updateHistorySelection, closeBranchPop, dispatchPopAction,
      renderTabContent, showCommitFileDiff, selectCommit, updateCommitControls, saveAiSettings,
      saveHistFilters, syncGroupChecks, renderChanges, scheduleAiPromptSave, closeAiPop,
      msgEl, openPopForm, renderBranchPop, openFrontendPack, openSitePublish, openSitePublishOptions, initRepo,
      openDiff, reloadDiff, reloadLog, loadMoreLog, renderHistoryRows, saveDiffPrefs, cloneRepository, switchProject,
    } = env;
  // ---------------------------------------------------------------------------
  // 事件分发（委托，避免每次渲染重绑）
  // ---------------------------------------------------------------------------

  function onPanelClick(e) {
    const t = e.target;
    // 只派发到按钮自身：closest("[id]") 会先命中按钮内部带 id 的子元素
    //（如 gp-ai-gen 里的 span#gp-ai-label），导致点击文字区域静默失效
    const btn = t.closest("button[id]");
    const id = btn ? btn.id : "";
    // 忙碌期间仍允许关闭面板、复制、改动块导航、切 Tab、查看 Diff 与提交详情，不锁死只读交互
    if (id === "gp-close" || id === "gp-close-err") return requestClose();
    const projectChoice = t.closest("[data-gp-project]");
    if (projectChoice) return switchProject(projectChoice.dataset.gpProject);
    if (id === "gp-cd-close") {
      gp.detailHash = "";
      gp.detail = null;
      updateHistorySelection();
      return;
    }
    if (id === "gp-cd-copy") {
      if (gp.detail) copyText(gp.detail.full, `已复制 ${gp.detail.short}`, 1500);
      return;
    }
    const hunkStepBtn = t.closest("[data-dv-hunk-step]");
    if (hunkStepBtn) {
      const root = typeof panelEl === "function" ? panelEl() : null;
      const hunks = root ? [...root.querySelectorAll(".gp-dv-hunk")] : [];
      if (hunks.length) {
        const step = Number(hunkStepBtn.dataset.dvHunkStep) || 1;
        gp._hunkNavIndex = ((gp._hunkNavIndex ?? -1) + step + hunks.length) % hunks.length;
        hunks[gp._hunkNavIndex].scrollIntoView({ block: "start", behavior: "smooth" });
      }
      return;
    }
    if (t.closest("[data-dv-copy-path]") && gp.diffTarget?.file) {
      copyText(gp.diffTarget.file, "已复制文件路径", 1500);
      return;
    }
    if (t.closest("[data-dv-ask-ai]") && gp.diffTarget?.file) {
      const file = gp.diffTarget.file;
      const snippet = String((gp.diffData && gp.diffData.diff) || "").slice(0, 6000);
      const prompt = `请审查以下 Git 变更（文件：\`${file}\`），指出潜在问题与改进建议：\n\n\`\`\`diff\n${snippet}\n\`\`\``;
      if (window.WorkspaceTabs) WorkspaceTabs.activateCurrentSession();
      const input = document.getElementById("input");
      if (input) {
        input.value = prompt;
        input.dispatchEvent(new Event("input", { bubbles: true }));
        input.focus();
      }
      if (env.ctx && env.ctx.toast) env.ctx.toast("已将文件差异填入对话输入框", "info", 2200);
      return;
    }
    if (gp.busy || gp.committing) {
      const readOnlyTab = t.closest(".gp-tab");
      if (readOnlyTab && readOnlyTab.dataset.tab) {
        gp.tab = readOnlyTab.dataset.tab;
        renderTabContent();
        return;
      }
      const readOnlyRow = t.closest(".gp-commit-row");
      if (readOnlyRow && readOnlyRow.dataset.hash) return selectCommit(readOnlyRow.dataset.hash);
      return;
    }
    if (id === "gp-continue") return GitConflictUi.finish({ ctx: env.ctx, gp, done: afterOp }, false);
    if (id === "gp-abort") return GitConflictUi.finish({ ctx: env.ctx, gp, done: afterOp }, true);
    const conflictFile = t.closest("[data-conflict-file]");
    if (conflictFile) return GitConflictUi.open(env.ctx, gp, conflictFile.dataset.conflictFile);
    const conflictChoice = t.closest("[data-conflict-choice]");
    if (conflictChoice) return GitConflictUi.resolve({ ctx: env.ctx, gp, done: afterOp }, conflictChoice.dataset.conflictChoice);
    const blockChoice = t.closest("[data-block-choice]");
    if (blockChoice) return GitConflictUi.acceptBlock(env.ctx, gp, Number(blockChoice.dataset.block), blockChoice.dataset.blockChoice);
    const blockGoto = t.closest("[data-block-goto]");
    if (blockGoto) return GitConflictUi.gotoBlock(gp, Number(blockGoto.dataset.blockGoto));
    if (id === "gp-undo") return GitPanelOps.doUndo(env.ctx, gp, afterOp);
    if (id === "gp-hist-more") return loadMoreLog();
    if (dispatchDiffClick(t, e)) return;
    if (id === "gp-init-repo") return initRepo(btn);
    if (id === "gp-open-project") return document.getElementById("btn-add-project")?.click();
    if (id === "gp-clone-repo") return cloneRepository();
    if (id === "gp-stashes") return openGitHistory({ root: gp.cwd, refresh: refreshAll });
    if (id === "gp-refresh" || id === "gp-retry") return refreshAll();
    if (id === "gp-frontend-pack") return openFrontendPack();
    if (id === "gp-site-publish") return openSitePublish();
    if (id === "gp-site-publish-options") return openSitePublishOptions();
    if (id === "gp-fetch") return GitPanelOps.doFetch(env.ctx, gp, afterOp);
    if (id === "gp-pull") return GitPanelOps.doPull(env.ctx, gp, afterOp);
    if (id === "gp-push") return GitPanelOps.doPush(env.ctx, gp, afterOp);
    if (id === "gp-branch-btn") return toggleBranchPop();
    if (id === "gp-pop-form-submit") return submitPopForm();
    if (id === "gp-pop-form-cancel") {
      gp.popForm = null;
      renderBranchPopBody();
      return;
    }
    if (id === "gp-ai-gen") return GitPanelOps.doGenerate(env.ctx, gp, afterOp);
    if (id === "gp-ai-settings") return toggleAiPop();
    if (id === "gp-ai-reset") return resetAiPrompt();
    if (id === "gp-commit") return GitPanelOps.doCommit(env.ctx, gp, afterOp, { push: false });
    if (id === "gp-commit-push") return GitPanelOps.doCommit(env.ctx, gp, afterOp, { push: true });

    const ctxItem = t.closest("[data-ctx]");
    if (ctxItem) {
      const menu = gp.ctxMenu;
      const act = ctxItem.dataset.ctx;
      closeCtxMenu();
      if (act === "tag" && menu) return openTagDialog(menu);
      if (act === "tag-quick" && menu && menu.nextTag) {
        const confirmTag = env.ctx && typeof env.ctx.confirmDialog === "function"
          ? env.ctx.confirmDialog({
            title: `打标签并推送 ${menu.nextTag}？`,
            message: `将在提交 ${menu.short || menu.hash} 上创建标签 ${menu.nextTag} 并立即推送到远端 origin（可能触发发布流水线）。`,
            okText: "创建并推送",
          })
          : Promise.resolve(true);
        return confirmTag.then((ok) => ok && GitPanelOps.doCreateTag(env.ctx, gp, afterOp, { name: menu.nextTag, hash: menu.hash, push: true }));
      }
      if (act === "copy" && menu) {
        copyText(menu.hash, `已复制 ${menu.short}`, 1500);
        return;
      }
      if (!menu) return;
      if (act === "checkout-rev") return GitPanelOps.doCheckoutRevision(env.ctx, gp, afterOp, menu);
      if (act === "branch-here") return GitPanelOps.doBranchFrom(env.ctx, gp, afterOp, menu);
      if (act === "cherry-pick" && !menu.isHead) return GitPanelOps.doCherryPick(env.ctx, gp, afterOp, menu);
      if (act === "revert") return GitPanelOps.doRevert(env.ctx, gp, afterOp, menu);
      if (act === "reset") return GitPanelOps.doReset(env.ctx, gp, afterOp, menu);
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

  // ---------------------------------------------------------------------------
  // 差异视图：布局切换、块按钮、行选择
  // ---------------------------------------------------------------------------

  function dispatchDiffClick(t, e) {
    const mode = t.closest("[data-dv-mode]");
    if (mode) {
      if (gp.diffMode !== mode.dataset.dvMode) {
        gp.diffMode = mode.dataset.dvMode;
        saveDiffPrefs();
        renderTabContent();
      }
      return true;
    }
    const hunkAct = t.closest("[data-hunk-act]");
    if (hunkAct) {
      GitPanelOps.doApplyLines(env.ctx, gp, afterOp, { action: hunkAct.dataset.hunkAct, hunks: [Number(hunkAct.dataset.hunk)] });
      return true;
    }
    const selAct = t.closest("[data-sel-act]");
    if (selAct) {
      if (selAct.dataset.selAct === "clear") {
        gp.diffSel = new Set();
        gp.diffAnchor = "";
        syncDiffSelection();
      } else {
        GitPanelOps.doApplyLines(env.ctx, gp, afterOp, { action: selAct.dataset.selAct, lines: [...gp.diffSel] });
      }
      return true;
    }
    const pick = t.closest("[data-pick]");
    if (pick) {
      toggleLine(pick.dataset.pick, !!(e && e.shiftKey));
      return true;
    }
    return false;
  }

  /** 单击切换一行；Shift 单击把起点到这里的改动行全部设为与起点相同的选中态 */
  function toggleLine(key, range) {
    const sel = new Set(gp.diffSel);
    if (range && gp.diffAnchor) {
      const keys = GitDiffView.selectableKeys(gp.diffData);
      const a = keys.indexOf(gp.diffAnchor);
      const b = keys.indexOf(key);
      if (a >= 0 && b >= 0) {
        const on = sel.has(gp.diffAnchor);
        for (const k of keys.slice(Math.min(a, b), Math.max(a, b) + 1)) {
          if (on) sel.add(k);
          else sel.delete(k);
        }
      }
    } else {
      if (sel.has(key)) sel.delete(key);
      else sel.add(key);
      gp.diffAnchor = key;
    }
    gp.diffSel = sel;
    syncDiffSelection();
  }

  function syncDiffSelection() {
    GitDiffView.syncSelection(document.getElementById("gp-tab-content"), { target: gp.diffTarget, data: gp.diffData, selection: gp.diffSel });
  }

  function onPanelChange(e) {
    const t = e.target;
    if (t.id === "gp-dv-ws") {
      gp.diffIgnoreWs = t.checked;
      saveDiffPrefs();
      reloadDiff();
      return;
    }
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
    if (e.target.id === "gp-conflict-result") {
      gp.conflictDraft = e.target.value;
      GitConflictUi.scheduleBlocks(gp);
      return;
    }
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
      renderHistoryRows();
    }
  }

  function onPanelKeydown(e) {
    if (e.target.id === "gp-msg" && (e.ctrlKey || e.metaKey) && e.key === "Enter") {
      e.preventDefault();
      GitPanelOps.doCommit(env.ctx, gp, afterOp, { push: false });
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
        if (first.dataset.kind === "remote") GitPanelOps.doCheckoutRemote(env.ctx, gp, afterOp, first.dataset.name);
        else GitPanelOps.doCheckout(env.ctx, gp, afterOp, first.dataset.name);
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
    const commit = (gp.log || []).find((c) => c.hash === row.dataset.hash);
    gp.ctxMenu = {
      type: "commit",
      hash: row.dataset.hash,
      short: row.dataset.hash.slice(0, 7),
      subject: commit ? commit.subject : (row.querySelector(".gp-commit-subject") || {}).textContent || "",
      // 当前 HEAD 指向的提交拣选到自己没有意义
      isHead: !!(commit && /^HEAD(\s*->|$)/.test((commit.refs || "").split(",")[0].trim())),
      // 标签还没加载出来时不显示「一键打标签并推送」，避免把版本号算错
      nextTag: gp.branches ? GitViews.nextPatchTag(gp.branches.tags) : "",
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
    if (act === "history") return openGitHistory({ root: gp.cwd, file: m.path });
    if (act === "commit") return focusCommitFor(m.key);
    if (act === "diff") {
      const row = panelEl().querySelector(`.gp-file[data-key="${CSS.escape(m.key)}"]`);
      if (row) showDiff(row);
      return;
    }
    if (act === "stage") return GitPanelOps.doStage(env.ctx, gp, afterOp, [m.path]);
    if (act === "unstage") return GitPanelOps.doUnstage(env.ctx, gp, afterOp, [m.path]);
    if (act === "rollback") return rollbackFileFlow(m);
    if (act === "ignore") return GitPanelOps.doIgnoreFile(env.ctx, gp, afterOp, m.path);
    if (act === "open") {
      return env.ctx.api.openPath(m.path, gp.status && gp.status.root)
        .then((result) => {
          if (!result || !result.ok) env.ctx.toast((result && result.error) || `文件不存在或无法打开：${m.path}`, "error");
        })
        .catch((error) => env.ctx.toast(`打开文件失败：${error.message || error}`, "error"));
    }
    if (act === "reveal") {
      const root = gp.status && gp.status.root;
      if (root) env.ctx.api.showItem(`${root}/${m.path}`);
      return;
    }
    if (act === "copy") {
      copyText(m.path, "已复制相对路径", 1500);
      return;
    }
    if (act === "delete") return deleteFileFlow(m);
  }

  /** 回滚确认：新增未提交的文件只取消暂存（保留内容），其余恢复到 HEAD */
  async function rollbackFileFlow(m) {
    const name = m.path.split("/").pop();
    const isNew = m.status === "A";
    const yes = await env.ctx.confirmDialog({
      title: "回滚文件",
      message: isNew
        ? `「${name}」是新增文件，回滚将取消其暂存状态，文件内容保留为未跟踪。\n确定继续吗？`
        : `将「${name}」恢复到上次提交时的状态，本地的修改会永久丢失。\n确定回滚吗？`,
      okText: "回滚",
      danger: true,
    });
    if (!yes) return;
    GitPanelOps.doRollbackFile(env.ctx, gp, afterOp, m.path);
  }

  /** 删除确认：tracked 提示可经版本控制恢复；untracked 提示不可恢复 */
  async function deleteFileFlow(m) {
    const name = m.path.split("/").pop();
    const tracked = m.kind !== "untracked";
    const yes = await env.ctx.confirmDialog({
      title: "删除文件",
      message: tracked
        ? `将从磁盘删除「${name}」。该文件受版本管理，删除后可通过「回滚」恢复。\n确定删除吗？`
        : `将从磁盘永久删除未跟踪文件「${name}」，删除后不可恢复。\n确定删除吗？`,
      okText: "删除",
      danger: true,
    });
    if (!yes) return;
    GitPanelOps.doDeleteFile(env.ctx, gp, afterOp, m.path);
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
    env.ctx.toast(PiPlatform.shortcutText("已勾选该文件，填写提交信息后 Ctrl+Enter 提交"), "info", 2500);
  }

  /** 创建标签弹窗（复用应用内 app-modal）：输入标签名 + 可选立即推送 */
  function openTagDialog(menu) {
    const m = env.ctx.els.appModal;
    const overlay = env.ctx.els.appModalOverlay;
    // 展示当前最新正式 / dev 标签（semver 比较得出），点击可直接填入输入框
    const latest = GitViews.latestTags(gp.branches && gp.branches.tags);
    const latestItem = (cls, label, tag) =>
      `<span class="gp-tag-latest-item"><span class="gp-pop-tq-badge ${cls}">${label}</span>` +
      `<button type="button" class="gp-tag-latest-name mono" data-tag="${escapeHtml(tag)}" data-tip="点击填入输入框">${escapeHtml(tag)}</button></span>`;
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
        env.ctx.toast("请输入标签名", "warning", 2500);
        m.querySelector("#gp-tag-name").focus();
        return;
      }
      done();
      GitPanelOps.doCreateTag(env.ctx, gp, afterOp, { name, hash: menu.hash, push });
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
    if (action === "push-tag") return GitPanelOps.doPushTag(env.ctx, gp, afterOp, name); // 推送标签不关弹窗，可连续操作
    closeBranchPop();
    if (action === "checkout") return GitPanelOps.doCheckout(env.ctx, gp, afterOp, name);
    if (action === "checkout-remote") return GitPanelOps.doCheckoutRemote(env.ctx, gp, afterOp, name);
    if (action === "checkout-tag") return checkoutTagFlow(name);
    if (action === "update-branch") return GitPanelOps.doUpdateBranch(env.ctx, gp, afterOp, name);
    if (action === "push-branch") return GitPanelOps.doPushBranch(env.ctx, gp, afterOp, name);
    if (action === "merge") return GitPanelOps.doMerge(env.ctx, gp, afterOp, name);
    if (action === "delete") return GitPanelOps.doDeleteBranch(env.ctx, gp, afterOp, name);
  }

  /** 签出标签 → 游离 HEAD，需用户确认 */
  async function checkoutTagFlow(tag) {
    const yes = await env.ctx.confirmDialog({
      title: "签出标签",
      message: `签出「${tag}」将进入「游离 HEAD」状态：不在任何分支上，新提交不属于任何分支。\n确定继续吗？`,
      okText: "签出",
    });
    if (!yes) return;
    GitPanelOps.doCheckout(env.ctx, gp, afterOp, tag);
  }

  function dispatchGroupAction(action, group) {
    if (action === "stage-all") return GitPanelOps.doStage(env.ctx, gp, afterOp, groupKeys("unstaged").map(stripKind));
    if (action === "unstage-all") return GitPanelOps.doUnstage(env.ctx, gp, afterOp, groupKeys("staged").map(stripKind));
    if (action === "discard-all") {
      const label = group === "untracked" ? "所有未跟踪文件" : "所有未暂存的更改";
      return GitPanelOps.doDiscard(env.ctx, gp, afterOp, groupKeys(group).map(stripKind), label);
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

  function showDiff(row) {
    const kind = row.dataset.kind;
    return openDiff({ file: stripKind(row.dataset.key), staged: kind === "staged", untracked: kind === "untracked" });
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
      onPanelClick, onPanelChange, onPanelInput, onPanelKeydown, onDocumentClick,
      onPanelContextMenu, afterOp, closeCtxMenu,
    };
  },
};
