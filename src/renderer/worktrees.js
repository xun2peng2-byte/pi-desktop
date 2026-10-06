// Git 工作树并行任务（渲染层）：
// - 「在新工作树中新建会话」：从项目开一个独立工作树和分支，会话在里面改代码，不影响主工作区和其他会话；
// - 会话在工作树里时，标题栏下方显示工作树条：分支、相对分叉点的改动，以及「查看改动 / 合并到… / 丢弃」；
// - 合并成功后把当前对话接回原项目继续，再删掉工作树和分支；有冲突时交给 Git 面板处理。
"use strict";

/* global api, state, toast, confirmDialog, showErrorToast, connectTo, createProjectSession, switchCurrentSessionProject,
   isEmptyProjectCwd, renderSessionList, updateSessionIdentity, escapeHtml, WorkspaceTabs */

window.Worktrees = (() => {
  const ICON = '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="4.5" cy="3.6" r="1.6"/><circle cx="4.5" cy="12.4" r="1.6"/><circle cx="11.5" cy="6" r="1.6"/><path d="M4.5 5.2v5.6M11.5 7.6c0 2.2-2.4 2.6-5.6 3.6" stroke-linecap="round"/></svg>';
  let records = [];
  let status = null;
  let statusSeq = 0;
  let refreshTimer = 0;
  let busy = false;

  const bar = () => document.getElementById("worktree-bar");
  const forCwd = (cwd) => records.find((record) => record.cwd === cwd) || null;
  const projectOf = (cwd) => (forCwd(cwd) || {}).project || null;
  const errorText = (error) => String(error && error.message ? error.message : error);

  async function load() {
    try {
      const result = await api.worktreesList();
      if (result && result.ok) records = result.items || [];
    } catch {
      records = [];
    }
    if (typeof renderSessionList === "function") renderSessionList();
    if (typeof updateSessionIdentity === "function") updateSessionIdentity();
    refresh();
  }

  // -------------------------------------------------------------------------
  // 新建
  // -------------------------------------------------------------------------

  async function createSession(project) {
    const base = projectOf(project) || project; // 在工作树里再开一个：仍然基于原项目
    if (!base || isEmptyProjectCwd(base)) {
      toast("先打开一个 Git 项目，再创建工作树", "warning");
      return false;
    }
    let info;
    try {
      const result = await api.worktreesInspect(base);
      if (!result || !result.ok) throw new Error((result && result.error) || "检查仓库失败");
      info = result.info;
    } catch (error) {
      showErrorToast("无法创建工作树", errorText(error));
      return false;
    }
    const folder = `${String(info.root).replace(/[\\/]+$/, "").split(/[\\/]/).pop()}.worktrees`;
    const name = await confirmDialog({
      title: "在新工作树中新建会话",
      message:
        `从 ${info.branch || "当前提交"} 开一个独立的工作树和分支（pi/名字），会话在里面改代码，不影响主工作区和其他会话；做完可以合并回来，或整个丢弃。\n` +
        `工作树放在仓库旁边的 ${folder} 目录里。` +
        (info.dirty ? `\n\n注意：主工作区有 ${info.dirty} 个未提交的改动，它们不会带进工作树。` : ""),
      okText: "创建并新建会话",
      input: { value: info.suggestedName, placeholder: "工作树名字，例如 fix-login", label: "工作树名字" },
    });
    if (name === false) return false;
    const created = await api.worktreesCreate(base, name || info.suggestedName);
    if (!created || !created.ok) {
      showErrorToast("创建工作树失败", (created && created.error) || "未知错误");
      return false;
    }
    records = records.filter((record) => record.cwd !== created.worktree.cwd).concat(created.worktree);
    await createProjectSession(created.worktree.cwd);
    toast(`已在工作树 ${created.worktree.branch} 中新建会话`, "info", 2600);
    return true;
  }

  // -------------------------------------------------------------------------
  // 工作树条
  // -------------------------------------------------------------------------

  /** 有改动的工具结束、回复结束、切换会话、窗口回到前台时刷新（合并请求很多，统一防抖）。 */
  function refresh(delay = 120) {
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(loadStatus, delay);
  }

  async function loadStatus() {
    const el = bar();
    if (!el) return;
    const record = forCwd(state.cwd);
    if (!record) {
      status = null;
      el.hidden = true;
      el.dataset.cwd = "";
      return;
    }
    const seq = ++statusSeq;
    try {
      const result = await api.worktreesStatus(record.cwd);
      if (seq !== statusSeq || state.cwd !== record.cwd) return;
      status = result && result.ok && result.status ? result.status : { ...record, missing: false, files: 0, additions: 0, deletions: 0, commits: 0, uncommitted: 0 };
    } catch {
      if (seq !== statusSeq) return;
      status = { ...record, missing: false, files: 0, additions: 0, deletions: 0, commits: 0, uncommitted: 0 };
    }
    render();
  }

  function render() {
    const el = bar();
    if (!el || !status) return;
    const target = status.target || status.base || "主分支";
    let stats;
    if (status.missing) stats = '<span class="wt-warn">工作树目录已不存在</span>';
    else if (!status.files && !status.commits) stats = "<span>还没有改动</span>";
    else {
      stats =
        `<span>${status.files} 个文件</span>` +
        (status.additions ? `<span class="wt-add">+${status.additions}</span>` : "") +
        (status.deletions ? `<span class="wt-del">−${status.deletions}</span>` : "") +
        (status.commits ? `<span>· ${status.commits} 个提交</span>` : "");
    }
    el.hidden = false;
    el.dataset.cwd = status.cwd;
    el.innerHTML =
      `<span class="wt-icon">${ICON}</span>` +
      `<span class="wt-label">独立工作树</span>` +
      `<code class="wt-branch" data-tip="${escapeHtml(status.dir)}">${escapeHtml(status.branch)}</code>` +
      `<span class="wt-base">基于 ${escapeHtml(status.base || "当前提交")}</span>` +
      `<span class="wt-stats">${stats}</span>` +
      '<span class="wt-actions">' +
      (status.missing
        ? '<button type="button" class="btn" data-wt-act="discard">清理</button>'
        : '<button type="button" class="btn" data-wt-act="changes">查看改动</button>' +
          `<button type="button" class="btn btn-send" data-wt-act="merge">合并到 ${escapeHtml(target)}</button>` +
          '<button type="button" class="btn wt-discard" data-wt-act="discard">丢弃</button>') +
      "</span>";
    el.querySelectorAll("button").forEach((button) => {
      button.disabled = busy;
    });
  }

  function setBusy(value) {
    busy = value;
    bar()?.classList.toggle("busy", value);
    render();
  }

  function sessionTitle() {
    const listed = state.sessions.find((session) => session.file === state.activeFile);
    return (state.session && state.session.sessionName) || (listed && listed.title) || "";
  }

  async function merge() {
    const record = forCwd(state.cwd);
    if (!record || busy) return;
    const current = status && status.cwd === record.cwd ? status : record;
    const target = current.target || record.base || "当前分支";
    const ok = await confirmDialog({
      title: `合并到 ${target}`,
      message:
        `把工作树分支 ${record.branch} 的改动合并到主工作区的 ${target} 分支` +
        (current.uncommitted ? `（${current.uncommitted} 个未提交的文件会先自动提交）` : "") + "。\n" +
        "合并成功后，这段对话会接回原项目继续，工作树和分支随之删除。",
      okText: "合并",
    });
    if (!ok) return;
    setBusy(true);
    try {
      const result = await api.worktreesMerge(record.cwd, sessionTitle());
      if (result && result.conflict) {
        toast(`合并到 ${result.target} 时有冲突：已打开 Git 面板，解决冲突并完成合并后，再回来点「合并」清理工作树`, "warning", 8000);
        if (window.WorkspaceTabs) WorkspaceTabs.openGitTab(record.project);
        return;
      }
      if (!result || !result.ok) throw new Error((result && result.error) || "合并失败");
      // 先把对话接回原项目（在原项目目录里延续），再删工作树：删掉后这个会话就打不开了
      if (state.cwd === record.cwd && !(await switchCurrentSessionProject(record.project))) {
        toast(`已合并到 ${result.target}；对话没能接回原项目，工作树先保留`, "warning", 6000);
        return;
      }
      const removed = await api.worktreesRemove(record.cwd, false);
      if (!removed || !removed.ok) throw new Error(`已合并到 ${result.target}，但清理工作树失败：${(removed && removed.error) || "未知错误"}`);
      toast(result.merged ? `已合并到 ${result.target}，工作树已清理` : `没有新的改动需要合并，工作树已清理`, "info", 3200);
      if (removed.warning) toast(removed.warning, "warning", 6000);
    } catch (error) {
      showErrorToast("合并工作树失败", errorText(error));
    } finally {
      setBusy(false);
      refresh();
    }
  }

  async function discard() {
    const record = forCwd(state.cwd);
    if (!record || busy) return;
    const current = status && status.cwd === record.cwd ? status : null;
    const lost = current && !current.missing && current.files ? `其中 ${current.files} 个文件的改动会全部丢失，无法恢复。` : "";
    const ok = await confirmDialog({
      title: `丢弃工作树 ${record.name}？`,
      message: `会删除工作树目录和分支 ${record.branch}。${lost}\n之后回到原项目，这个工作树里的会话将无法再打开。`,
      okText: "丢弃",
      danger: true,
    });
    if (!ok) return;
    setBusy(true);
    try {
      if (state.cwd === record.cwd) await connectTo(record.project);
      const removed = await api.worktreesRemove(record.cwd, true);
      if (!removed || !removed.ok) throw new Error((removed && removed.error) || "删除失败");
      toast(`已丢弃工作树 ${record.name}`, "info", 2600);
    } catch (error) {
      showErrorToast("丢弃工作树失败", errorText(error));
    } finally {
      setBusy(false);
      refresh();
    }
  }

  function init() {
    if (api.onWorktreesChanged) {
      api.onWorktreesChanged(() => {
        load();
      });
    }
    bar()?.addEventListener("click", (event) => {
      const button = event.target.closest("[data-wt-act]");
      if (!button || button.disabled) return;
      const act = button.dataset.wtAct;
      if (act === "changes") {
        const record = forCwd(state.cwd);
        if (record && window.WorkspaceTabs) WorkspaceTabs.openGitTab(record.cwd);
      } else if (act === "merge") merge();
      else if (act === "discard") discard();
    });
    window.addEventListener("focus", () => refresh(300));
    load();
  }

  return { init, load, forCwd, projectOf, createSession, refresh, list: () => records.slice() };
})();
