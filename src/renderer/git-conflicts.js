"use strict";

/* global escapeHtml, GitPanel, GitModel, UiSelect */
window.GitConflictUi = (() => {
  const names = { merge: "合并", rebase: "变基", "cherry-pick": "拣选", revert: "还原" };
  const cwdOf = (ctx, gp) => gp.cwd || ctx.state.cwd;

  function statusHtml(status) {
    const conflicts = status.conflicts || [];
    const operation = names[status.operation];
    if (!operation && !conflicts.length) return "";
    const buttons = operation
      ? `<button class="btn" id="gp-continue" ${conflicts.length ? "disabled" : ""}>继续${operation}</button>` +
        `<button class="btn" id="gp-abort">中止${operation}</button>` : "";
    return `<section class="gp-conflict-status" aria-label="冲突处理">` +
      `<strong>${operation ? `${operation}进行中` : "工作区存在冲突"} · ${conflicts.length} 个未解决</strong>` +
      `<p>${operation === "合并" ? "完成合并会提交全部已暂存内容，不支持部分文件提交。" : operation ? "解决并暂存全部冲突后继续；不会自动推送。" : "解决后可正常提交。若 Git 保留了 stash，请确认恢复完整后再清理。"}</p>` +
      `<div class="gp-conflict-actions">${buttons}</div>` +
      conflicts.map((file) => `<button class="gp-conflict-file" data-conflict-file="${escapeHtml(file.path)}">` +
        `<span class="gp-file-badge conf">${escapeHtml(file.status)}</span>${escapeHtml(file.path)}</button>`).join("") + `</section>`;
  }

  function pane(label, side, choice) {
    const text = !side.exists ? "（此侧已删除文件）" : side.content === null ? "（二进制、大文件、符号链接或子模块，请选择整侧版本或使用外部编辑器）" : side.content;
    return `<section class="gp-conflict-pane"><h4>${label}</h4>` +
      `<button class="btn" data-conflict-choice="${choice}">${side.exists ? "采用此版本" : "采用删除"}</button>` +
      `<pre tabindex="0">${escapeHtml(text)}</pre></section>`;
  }

  /** 合并结果里剩余的冲突块：逐块采用 ours / theirs / 两者（ours 在前），或跳到该块编辑 */
  function blocksHtml(gp) {
    const data = gp.conflictData;
    if (!data || !data.editable) return "";
    const rebase = data.operation === "rebase";
    const parsed = GitModel.parseConflictMarkers(String(gp.conflictDraft || "").split("\n"));
    if (!parsed.blocks.length) {
      return parsed.reliable
        ? `<div class="gp-cb-done">合并结果中已没有冲突标记，确认内容后点击「保存结果并标记已解决」。</div>`
        : `<div class="gp-cb-warn">冲突标记不完整或已被手工修改，请直接编辑合并结果。</div>`;
    }
    const ours = rebase ? "目标分支" : "当前版本";
    const theirs = rebase ? "重放的提交" : "传入版本";
    const rows = parsed.blocks.map((b, i) =>
      `<div class="gp-cb-row"><button class="gp-cb-goto" data-block-goto="${i}" data-tip="在编辑框中选中这一块">冲突 ${i + 1}` +
      `<span class="gp-cb-lines">第 ${b.begin + 1}–${b.finish + 1} 行</span></button>` +
      `<span class="gp-cb-acts">` +
      `<button class="gp-mini-btn" data-block="${i}" data-block-choice="ours" data-tip="保留${ours}（${escapeHtml(b.oursLabel || "ours")}）的这段内容">采用${ours}</button>` +
      `<button class="gp-mini-btn" data-block="${i}" data-block-choice="theirs" data-tip="保留${theirs}（${escapeHtml(b.theirsLabel || "theirs")}）的这段内容">采用${theirs}</button>` +
      `<button class="gp-mini-btn" data-block="${i}" data-block-choice="both" data-tip="两段都保留：${ours}在前，${theirs}在后">两者都要</button>` +
      `</span></div>`).join("");
    return `<div class="gp-cb-head">剩余 ${parsed.blocks.length} 处冲突${parsed.reliable ? "" : "（部分标记不完整，建议手工编辑）"}</div>${rows}`;
  }

  function renderBlocks(gp) {
    const box = document.getElementById("gp-conflict-blocks");
    if (box) box.innerHTML = blocksHtml(gp);
  }

  let blocksTimer = null;
  function scheduleBlocks(gp) {
    clearTimeout(blocksTimer);
    blocksTimer = setTimeout(() => renderBlocks(gp), 150);
  }

  /** 逐块采用：只改编辑框里的草稿，保存仍走「保存结果并标记已解决」的指纹校验 */
  function acceptBlock(ctx, gp, index, choice) {
    let next;
    try {
      next = GitModel.resolveConflictBlock(gp.conflictDraft || "", index, choice);
    } catch (error) {
      ctx.toast(error.message || String(error), "warning", 4000);
      renderBlocks(gp);
      return;
    }
    gp.conflictDraft = next;
    const ta = document.getElementById("gp-conflict-result");
    if (ta) {
      const top = ta.scrollTop;
      ta.value = next;
      ta.scrollTop = top;
    }
    renderBlocks(gp);
  }

  /** 在编辑框中选中某个冲突块并滚动到可见 */
  function gotoBlock(gp, index) {
    const ta = document.getElementById("gp-conflict-result");
    if (!ta) return;
    const lines = ta.value.split("\n");
    const block = GitModel.parseConflictMarkers(lines).blocks[index];
    if (!block) return renderBlocks(gp);
    const offset = (line) => lines.slice(0, line).reduce((sum, text) => sum + text.length + 1, 0);
    const start = offset(block.begin);
    const end = offset(block.finish + 1) - 1;
    ta.focus();
    ta.setSelectionRange(start, Math.max(start, end));
    const lineHeight = parseFloat(getComputedStyle(ta).lineHeight) || 19;
    ta.scrollTop = Math.max(0, block.begin * lineHeight - ta.clientHeight / 3);
  }

  function render(gp) {
    const data = gp.conflictData;
    if (!data) return `<div class="gp-empty">正在读取冲突文件…</div>`;
    const rebase = data.operation === "rebase";
    // textarea 开头的换行会被 HTML 解析吞掉，因此额外补一个，草稿首行为空行时也不丢
    const editor = data.editable
      ? `<textarea id="gp-conflict-result" aria-label="合并结果" spellcheck="false">\n${escapeHtml(gp.conflictDraft)}</textarea>`
      : `<p>不支持文本编辑。可采用整侧版本，或在外部工具处理后重新打开并标记为已解决。</p>`;
    return `<div class="gp-conflict-editor"><h3>${escapeHtml(data.file)}</h3>` +
      `<p>${rebase ? "变基时 ours 是目标分支及已重放提交，theirs 是当前重放的本地提交。" : "自动合并的非冲突内容已保留在结果中，请编辑冲突部分。"}</p>` +
      (data.editable ? `<div class="gp-conflict-blocks" id="gp-conflict-blocks">${blocksHtml(gp)}</div>` : "") +
      `<div class="gp-conflict-columns">` + pane(rebase ? "目标分支（ours）" : "当前版本（ours）", data.ours, "ours") +
      `<section class="gp-conflict-pane"><h4>合并结果</h4>${editor}</section>` +
      pane(rebase ? "重放的本地提交（theirs）" : "传入版本（theirs）", data.theirs, "theirs") + `</div>` +
      `<details><summary>共同祖先（base）</summary><pre>${escapeHtml(data.base.content ?? "（非文本内容）")}</pre></details>` +
      `<div class="gp-conflict-actions"><button class="btn btn-send" data-conflict-choice="edited" ${data.editable ? "" : "disabled"}>保存结果并标记已解决</button>` +
      `<button class="btn" data-conflict-choice="working">使用磁盘内容标记已解决</button></div></div>`;
  }

  async function open(ctx, gp, file) {
    const cwd = cwdOf(ctx, gp);
    gp.diffTarget = { file, conflict: true };
    gp.conflictData = null;
    gp.tab = "diff";
    GitPanel._ui.renderTabContent();
    const r = await ctx.api.gitProjConflictData({ file }, cwd);
    if (cwd !== cwdOf(ctx, gp) || gp.diffTarget?.file !== file || !gp.diffTarget.conflict) return;
    if (!r?.ok) {
      gp.diffTarget = null;
      ctx.showErrorToast("读取冲突失败", r?.error);
    } else {
      gp.conflictData = r;
      gp.conflictDraft = r.result || "";
    }
    GitPanel._ui.renderTabContent();
  }

  async function resolve({ ctx, gp, done }, choice) {
    if (gp.busy || gp.committing || !gp.conflictData) return;
    const cwd = cwdOf(ctx, gp);
    const data = gp.conflictData;
    const content = gp.conflictDraft;
    if (choice !== "edited") {
      const yes = await ctx.confirmDialog({ title: "解决冲突", okText: "确认并暂存",
        message: choice === "working" ? "将使用磁盘上的当前内容标记为已解决；编辑框内尚未保存的内容不会写入。" :
          `将使用 ${choice} 一侧的完整版本（该侧不存在时删除文件），替换当前文件并暂存。未保存的编辑将被丢弃。` });
      if (!yes) return;
    }
    gp.busy = "正在保存冲突处理结果…";
    GitPanel._ui.renderHeader();
    try {
      const r = await ctx.api.gitProjResolveConflict({ file: data.file, version: data.version, choice, content }, cwd);
      if (!r?.ok) return ctx.showErrorToast("解决冲突失败", r?.error);
      ctx.toast("已标记为已解决；处理完全部冲突后继续操作", "info", 4000);
      if (cwd === cwdOf(ctx, gp)) { gp.diffTarget = null; gp.conflictData = null; }
    } finally {
      gp.busy = null;
      GitPanel._ui.renderHeader();
      done({ full: true });
    }
  }

  async function finish({ ctx, gp, done }, abort) {
    if (gp.busy || gp.committing || !gp.status?.operation) return;
    const cwd = cwdOf(ctx, gp);
    const operation = gp.status.operation;
    const yes = await ctx.confirmDialog({ title: `${abort ? "中止" : "继续"}${names[operation]}`,
      message: abort ? "Git 将尝试恢复到本次操作开始前的状态。本次冲突处理结果会被撤销；操作开始后的额外修改可能受影响。确定中止？" :
        "将使用全部已暂存的冲突处理结果继续操作，保留 Git hooks 与检查。完成后不会自动推送。",
      okText: abort ? "中止操作" : "继续操作", danger: abort });
    if (!yes) return;
    gp.busy = "正在处理 Git 操作…";
    GitPanel._ui.renderHeader();
    try {
      const r = await ctx.api.gitProjFinishOperation({ operation, abort }, cwd);
      if (!r?.ok) return ctx.showErrorToast(r?.conflict ? "仍有冲突需要处理" : "Git 操作失败", r?.detail || r?.error);
      ctx.toast(abort ? "已中止操作" : "操作已完成，可继续推送", "info", 4000);
      if (cwd === cwdOf(ctx, gp)) { gp.diffTarget = null; gp.conflictData = null; }
    } finally {
      gp.busy = null;
      GitPanel._ui.renderHeader();
      done({ full: true });
    }
  }

  /** 明确选择一次更新策略，不改写用户的 Git 配置。 */
  function strategyHtml(target) {
    return UiSelect.markup({
      inputId: "gp-update-strategy", triggerId: "gp-update-strategy-trigger", ariaLabel: "更新方式",
      value: target ? "merge" : "config",
      options: [
        ...(target ? [] : [{ value: "config", label: "遵循 Git 配置（未配置时使用 Merge）" }]),
        { value: "merge", label: "Merge 合并（保留现有提交）" },
        { value: "rebase", label: "Rebase 变基（重写本地提交）" },
        { value: "ff-only", label: "仅快进（分叉时停止）" },
      ],
    });
  }

  function updateOptions(ctx, target) {
    const modal = ctx.els.appModal;
    const overlay = ctx.els.appModalOverlay;
    return new Promise((resolve) => {
      modal.innerHTML = `<h3>${target ? "推送被拒绝：先更新再推送" : "拉取 / 更新项目"}</h3>` +
        `<p>${target ? `远端 ${escapeHtml(target.remote)}/${escapeHtml(target.remoteRef.replace(/^refs\/heads\//, ""))} 有新提交。更新成功后重试一次普通推送，不会强推。` : "无冲突的内容由 Git 自动合并，有冲突时保留现场交由你处理。"}</p>` +
        `<div>更新方式${strategyHtml(target)}</div>` +
        `<p><label><input id="gp-update-stash" type="checkbox"> 临时保存并恢复已跟踪的未提交改动（autostash）</label></p>` +
        `<p>未跟踪文件不会被临时保存；恢复改动若产生冲突，会停下来供你处理。</p>` +
        `<div class="modal-buttons"><button class="btn" id="gp-update-cancel">取消</button><button class="btn btn-send" id="gp-update-ok">${target ? "更新并重试推送" : "更新"}</button></div>`;
      const close = (result) => { overlay.classList.add("hidden"); overlay.onclick = null; modal.onkeydown = null; resolve(result); };
      modal.querySelector("#gp-update-cancel").onclick = () => close(null);
      modal.querySelector("#gp-update-ok").onclick = () => close({
        strategy: modal.querySelector("#gp-update-strategy").value,
        autostash: modal.querySelector("#gp-update-stash").checked,
        ...(target ? { target } : {}),
      });
      UiSelect.bind(modal);
      modal.onkeydown = (event) => {
        if (event.key === "Escape" && !event.defaultPrevented) { event.stopPropagation(); close(null); }
      };
      overlay.onclick = (event) => { if (event.target === overlay) close(null); };
      overlay.classList.remove("hidden");
      modal.querySelector("#gp-update-strategy-trigger").focus();
    });
  }

  return { statusHtml, render, open, resolve, finish, updateOptions, acceptBlock, gotoBlock, scheduleBlocks };
})();
