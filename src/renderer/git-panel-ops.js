// Git 管理面板 —— 操作层：提交 / 分支 / 远端同步 / AI 提交信息
// 所有函数签名统一为 (ctx, gp, done, ...)，done({full}) 由面板在操作结束后刷新界面
"use strict";

window.GitPanelOps = (() => {
  // ---------------------------------------------------------------------------
  // 通用执行器：互斥 + 头部忙碌态 + 结束后刷新
  // ---------------------------------------------------------------------------

  async function run(ctx, gp, done, label, fn) {
    if (gp.busy) return;
    gp.busy = label;
    GitPanel._ui.renderHeader();
    try {
      await fn();
    } finally {
      gp.busy = null;
      GitPanel._ui.renderHeader();
      done({ full: true });
    }
  }

  function fail(ctx, prefix, r) {
    ctx.showErrorToast(`${prefix}：${(r && r.error) || "未知错误"}`, (r && r.detail) || null);
  }

  // ---------------------------------------------------------------------------
  // 远端操作
  // ---------------------------------------------------------------------------

  async function doFetch(ctx, gp, done) {
    await run(ctx, gp, done, "正在获取远端…", async () => {
      const r = await ctx.api.gitProjFetch();
      if (!r || !r.ok) return fail(ctx, "获取失败", r);
      ctx.toast("已获取远端最新状态", "info", 2500);
    });
  }

  async function doPull(ctx, gp, done) {
    await run(ctx, gp, done, "正在拉取…", async () => {
      const r = await ctx.api.gitProjPull();
      if (!r || !r.ok) {
        if (r && r.conflict) {
          fail(ctx, "拉取时发生合并冲突", r);
          ctx.toast("请在「更改」列表中解决冲突后提交", "warning", 8000);
          return;
        }
        return fail(ctx, "拉取失败", r);
      }
      const upToDate = /Already up[- ]to[- ]date/i.test(r.output || "");
      ctx.toast(upToDate ? "已是最新，无需更新" : "拉取完成", "info", 3000);
    });
  }

  async function doPush(ctx, gp, done) {
    await run(ctx, gp, done, "正在推送…", async () => {
      const r = await ctx.api.gitProjPush();
      if (!r || !r.ok) return fail(ctx, "推送失败", r);
      ctx.toast("已推送到远端", "info", 3000);
    });
  }

  // ---------------------------------------------------------------------------
  // 分支操作
  // ---------------------------------------------------------------------------

  async function doCheckout(ctx, gp, done, name) {
    if (!name || (gp.status && name === gp.status.branch)) return;
    await run(ctx, gp, done, `正在切换到 ${name}…`, async () => {
      const r = await ctx.api.gitProjCheckout(name);
      if (r && r.ok) {
        ctx.toast(`已切换到分支 ${name}`, "info", 3000);
        return;
      }
      if (r && r.dirtyConflict) return checkoutDirtyFlow(ctx, name);
      fail(ctx, "切换分支失败", r);
    });
  }

  /** 本地改动冲突时：用户确认后 stash → 切换 → 恢复 */
  async function checkoutDirtyFlow(ctx, name) {
    const yes = await ctx.confirmDialog({
      title: "切换分支",
      message: `本地改动与 ${name} 存在冲突，直接切换会覆盖这些改动。\n\n可以先把改动暂存（stash），切换完成后自动恢复。`,
      okText: "暂存并切换",
      cancelText: "取消",
    });
    if (!yes) return;
    const r = await ctx.api.gitProjCheckoutWithStash(name);
    if (!r || !r.ok) {
      return fail(ctx, "切换分支失败", { error: (r && r.error) || "未知错误", detail: (r && (r.steps || []).join("\n")) || null });
    }
    ctx.toast(`已切换到分支 ${name}`, "info", 3000);
    if (r.warning) ctx.toast(r.warning, "warning", 10000);
  }

  async function doCheckoutRemote(ctx, gp, done, name) {
    if (!name) return;
    await run(ctx, gp, done, `正在检出 ${name}…`, async () => {
      const r = await ctx.api.gitProjCheckoutRemote(name);
      if (r && r.ok) {
        ctx.toast(`已检出 ${name}`, "info", 3000);
        return;
      }
      if (r && r.dirtyConflict) return checkoutDirtyFlow(ctx, name.split("/").slice(1).join("/"));
      fail(ctx, "检出远端分支失败", r);
    });
  }

  async function doCreateBranch(ctx, gp, done, { name, startPoint = "" } = {}) {
    if (!name) {
      ctx.toast("请输入新分支名称", "warning", 2500);
      return;
    }
    const from = startPoint || (gp.status && gp.status.branch) || "";
    await run(ctx, gp, done, `正在创建 ${name}…`, async () => {
      const r = await ctx.api.gitProjCreateBranch({ name, startPoint, checkout: true });
      if (!r || !r.ok) return fail(ctx, "创建分支失败", r);
      ctx.toast(`已基于 ${from || "当前提交"} 创建并切换到 ${name}`, "info", 3500);
    });
  }

  async function doRenameBranch(ctx, gp, done, { oldName, newName }) {
    if (!newName || newName === oldName) return;
    await run(ctx, gp, done, `正在重命名 ${oldName}…`, async () => {
      const r = await ctx.api.gitProjRenameBranch({ oldName, newName });
      if (!r || !r.ok) return fail(ctx, "重命名分支失败", r);
      ctx.toast(`已将 ${oldName} 重命名为 ${newName}`, "info", 3000);
    });
  }

  /** 在指定提交上创建标签（可选立即推送） */
  async function doCreateTag(ctx, gp, done, { name, hash, push }) {
    await run(ctx, gp, done, `正在创建标签 ${name}…`, async () => {
      const r = await ctx.api.gitProjCreateTag({ name, hash, push });
      if (!r || !r.ok) return fail(ctx, "创建标签失败", r);
      if (!push) {
        ctx.toast(`已创建标签 ${name}`, "info", 3000);
        return;
      }
      const p = r.pushed;
      if (p && p.ok) {
        ctx.toast(p.upToDate ? `标签 ${name} 已创建，远端已存在` : `已创建并推送标签 ${name}`, "info", 3500);
      } else {
        fail(ctx, `标签 ${name} 已创建，但推送失败`, p || { error: "未知错误" });
      }
    });
  }

  /** 推送已有标签到 origin（不关闭分支弹窗，可连续推送多个） */
  async function doPushTag(ctx, gp, done, name) {
    if (gp.busy) return;
    gp.busy = `正在推送标签 ${name}…`;
    GitPanel._ui.renderHeader();
    try {
      const r = await ctx.api.gitProjPushTag(name);
      if (!r || !r.ok) return fail(ctx, "推送标签失败", r);
      ctx.toast(r.upToDate ? `标签 ${name} 远端已是最新` : `已推送标签 ${name} 到 origin`, "info", 3000);
    } finally {
      gp.busy = null;
      GitPanel._ui.renderHeader();
    }
  }

  async function doMerge(ctx, gp, done, name) {
    if (!name || !gp.status) return;
    const current = gp.status.branch;
    const yes = await ctx.confirmDialog({
      title: "合并分支",
      message: `将「${name}」合并到当前分支「${current}」？`,
      okText: "合并",
    });
    if (!yes) return;
    await run(ctx, gp, done, `正在合并 ${name}…`, async () => {
      const r = await ctx.api.gitProjMerge(name);
      if (r && r.ok) {
        const upToDate = /Already up[- ]to[- ]date/i.test(r.output || "");
        ctx.toast(upToDate ? `${name} 已是最新，无需合并` : `已将 ${name} 合并到 ${current}`, "info", 3500);
        return;
      }
      if (r && r.conflict) {
        fail(ctx, `合并 ${name} 时发生冲突`, r);
        ctx.toast("冲突文件已在「更改」列表中标记，解决后提交即可完成合并", "warning", 10000);
        return;
      }
      fail(ctx, "合并失败", r);
    });
  }

  async function doDeleteBranch(ctx, gp, done, name) {
    if (!name) return;
    const yes = await ctx.confirmDialog({
      title: "删除分支",
      message: `确定删除本地分支「${name}」吗？`,
      okText: "删除",
      danger: true,
    });
    if (!yes) return;
    const r = await ctx.api.gitProjDeleteBranch({ name, force: false });
    if (r && r.ok) {
      ctx.toast(`已删除分支 ${name}`, "info", 3000);
      return done({ full: true });
    }
    if (r && r.notFullyMerged) {
      const force = await ctx.confirmDialog({
        title: "分支未完全合并",
        message: `「${name}」包含尚未合并到当前分支的提交，删除后可能丢失。\n确定强制删除吗？`,
        okText: "强制删除",
        danger: true,
      });
      if (!force) return;
      const r2 = await ctx.api.gitProjDeleteBranch({ name, force: true });
      if (r2 && r2.ok) {
        ctx.toast(`已强制删除分支 ${name}`, "info", 3000);
        return done({ full: true });
      }
      return fail(ctx, "删除分支失败", r2);
    }
    fail(ctx, "删除分支失败", r);
  }

  // ---------------------------------------------------------------------------
  // 暂存 / 丢弃
  // ---------------------------------------------------------------------------

  async function doStage(ctx, gp, done, paths) {
    if (!paths || !paths.length) return;
    const r = await ctx.api.gitProjStage(paths);
    if (!r || !r.ok) return fail(ctx, "暂存失败", r);
    done({ full: false });
  }

  async function doUnstage(ctx, gp, done, paths) {
    if (!paths || !paths.length) return;
    const r = await ctx.api.gitProjUnstage(paths);
    if (!r || !r.ok) return fail(ctx, "取消暂存失败", r);
    done({ full: false });
  }

  async function doDiscard(ctx, gp, done, paths, label) {
    if (!paths || !paths.length) return;
    const yes = await ctx.confirmDialog({
      title: "丢弃更改",
      message: `将永久丢弃 ${label || `${paths.length} 个文件`} 的工作区改动，此操作不可恢复。\n确定继续吗？`,
      okText: "丢弃",
      danger: true,
    });
    if (!yes) return;
    const r = await ctx.api.gitProjDiscard(paths);
    if (!r || !r.ok) return fail(ctx, "丢弃更改失败", r);
    ctx.toast("已丢弃更改", "info", 2500);
    done({ full: false });
  }

  /** 回滚文件到 HEAD（确认在面板层完成；主进程区分 tracked / 新增未提交） */
  async function doRollbackFile(ctx, gp, done, path) {
    const r = await ctx.api.gitProjRollback([path]);
    if (!r || !r.ok) return fail(ctx, "回滚失败", r);
    ctx.toast(`已回滚 ${path}`, "info", 2500);
    done({ full: false });
  }

  /** 从磁盘删除文件（tracked 删除后可再回滚恢复；untracked 不可恢复，确认在面板层完成） */
  async function doDeleteFile(ctx, gp, done, path) {
    const r = await ctx.api.gitProjDeleteFiles([path]);
    if (!r || !r.ok) return fail(ctx, "删除失败", r);
    ctx.toast(`已删除 ${path}`, "info", 2500);
    done({ full: false });
  }

  /** 把未跟踪文件写入根 .gitignore */
  async function doIgnoreFile(ctx, gp, done, path) {
    const r = await ctx.api.gitProjAddToGitignore(path);
    if (!r || !r.ok) return fail(ctx, "写入 .gitignore 失败", r);
    ctx.toast(r.already ? `.gitignore 已包含 ${path}` : `已将 ${path} 加入 .gitignore`, "info", 3000);
    done({ full: false });
  }

  // ---------------------------------------------------------------------------
  // 提交（含提交并推送）
  // ---------------------------------------------------------------------------

  async function doCommit(ctx, gp, done, { push = false } = {}) {
    if (gp.committing || gp.generating) return;
    const ta = GitPanel._ui.msgEl();
    const message = ((ta && ta.value) || "").trim();
    if (!message) {
      ctx.toast("请先填写提交信息（或点击 ✨ AI 生成）", "warning", 3000);
      if (ta) ta.focus();
      return;
    }
    const files = GitPanel._ui.checkedPaths();
    if (!files.length && !gp.amend) {
      ctx.toast("请至少勾选一个要提交的文件", "warning", 3000);
      return;
    }
    gp.committing = true;
    GitPanel._ui.updateCommitControls();
    let r;
    try {
      r = await ctx.api.gitProjCommit({ message, files, amend: gp.amend });
    } finally {
      gp.committing = false;
      GitPanel._ui.updateCommitControls();
    }
    if (!r || !r.ok) return fail(ctx, "提交失败", r);
    if (ta) ta.value = "";
    gp.commitMsg = "";
    gp.amend = false;
    gp.checkedTouched = false; // 重新按默认规则勾选
    ctx.toast(`已提交：${message.split("\n")[0]}`, "info", 3000);
    if (push) return doPush(ctx, gp, done);
    GitPanel._ui.updateCommitControls();
    done({ full: true });
  }

  // ---------------------------------------------------------------------------
  // AI 生成提交信息
  // ---------------------------------------------------------------------------

  async function doGenerate(ctx, gp, done) {
    if (gp.generating || gp.committing) return;
    gp.generating = true;
    GitPanel._ui.updateCommitControls();
    // finally 保证忙碌标记必复位：任何环节抛错都不会把按钮永久卡在「生成中…」
    try {
      // 未指定模型时跟随当前聊天会话的模型；提示词为空走后端默认模板
      const settings = GitPanel._ui.aiSettings();
      const model = settings.model || GitPanel._ui.sessionModelKey();
      const r = await ctx.api.gitProjGenCommitMsg({ model, prompt: settings.prompt || "" });
      if (!r || !r.ok) return fail(ctx, "AI 生成提交信息失败", r);
      const ta = GitPanel._ui.msgEl();
      if (ta) {
        ta.value = r.message;
        ta.dispatchEvent(new Event("input", { bubbles: true }));
        ta.focus();
      }
      if (r.hint) ctx.toast(r.hint, "info", 5000);
      if (r.truncated) ctx.toast("改动内容较大，AI 仅基于部分 diff 生成", "info", 5000);
    } finally {
      gp.generating = false;
      GitPanel._ui.updateCommitControls();
    }
  }

  return {
    doFetch,
    doPull,
    doPush,
    doCheckout,
    doCheckoutRemote,
    doCreateBranch,
    doRenameBranch,
    doCreateTag,
    doPushTag,
    doMerge,
    doDeleteBranch,
    doStage,
    doUnstage,
    doDiscard,
    doRollbackFile,
    doDeleteFile,
    doIgnoreFile,
    doCommit,
    doGenerate,
  };
})();
