// Git 面板 —— 差异视图：统一 / 并排两种布局、词级高亮、按块与按行操作入口。
// 纯 HTML 构建 + 选择态同步，不发请求；动作由 git-panel-events 分发到 GitPanelOps。
"use strict";

/* global GitModel, escapeHtml, diffStats */

window.GitDiffView = (() => {
  const MAX_WORD_PAIRS = 600; // 单次渲染最多做词级比对的行对数，超大 diff 只保留整行高亮
  const MAX_WORD_CHARS = 48000; // 单次渲染词级比对字符总预算，防超长行集合卡死主线程
  const PARSE_CACHE_LIMIT = 8;
  const LARGE_DIFF_LINES = 600;
  const DIFF_INITIAL_LINES = 360;
  const DIFF_CHUNK_LINES = 300;
  const parseCache = new Map(); // cacheKey -> { parsed, selectableKeys, totalLines, totalHunks }
  let chunkRenderSeq = 0;
  let chunkRaf = 0;

  function cacheKeyOf(data) {
    if (!data) return "";
    if (data.fingerprint) return `fp:${data.fingerprint}:${(data.diff || "").length}`;
    const text = String(data.diff || "");
    if (text.length <= 2048) return `raw:${text}`;
    return `sig:${text.length}:${text.slice(0, 128)}:${text.slice(-128)}`;
  }

  function getParsedEntry(data) {
    const text = (data && data.diff) || "";
    const key = cacheKeyOf(data);
    if (key && parseCache.has(key)) {
      const hit = parseCache.get(key);
      parseCache.delete(key);
      parseCache.set(key, hit);
      return hit;
    }
    const parsed = GitModel.parseUnifiedDiff(text);
    let totalHunks = 0;
    let totalLines = 0;
    for (const file of parsed.files) {
      totalHunks += file.hunks.length;
      for (const hunk of file.hunks) totalLines += hunk.lines.length;
    }
    const firstFile = parsed.files[0];
    const keys = [];
    if (firstFile) {
      firstFile.hunks.forEach((hunk, h) => hunk.lines.forEach((line, i) => {
        if (line.type !== " ") keys.push(`${h}:${i}`);
      }));
    }
    const entry = { parsed, selectableKeys: keys, totalHunks, totalLines };
    if (key) {
      parseCache.set(key, entry);
      if (parseCache.size > PARSE_CACHE_LIMIT) parseCache.delete(parseCache.keys().next().value);
    }
    return entry;
  }

  /** 差异来源：决定提供哪些块 / 行操作 */
  function sourceOf(target) {
    if (!target || target.commit || target.untracked || target.conflict) return "";
    return target.staged ? "staged" : "unstaged";
  }

  function actionsFor(source) {
    if (source === "unstaged") return [
      { act: "stage", label: "暂存", tip: "把这些改动加入暂存区" },
      { act: "discard", label: "回滚", tip: "丢弃这些工作区改动（可在提示中撤销）", danger: true },
    ];
    if (source === "staged") return [{ act: "unstage", label: "取消暂存", tip: "把这些改动移出暂存区，保留在工作区" }];
    return [];
  }

  function displayText(text) {
    return text.endsWith("\r") ? text.slice(0, -1) : text;
  }

  function codeHtml(line, ranges) {
    const text = displayText(line.text);
    let html = "";
    if (ranges && ranges.length) {
      let pos = 0;
      for (const [start, end] of ranges) {
        const s = Math.min(start, text.length);
        const e = Math.min(end, text.length);
        html += escapeHtml(text.slice(pos, s)) + `<span class="gp-dv-w">${escapeHtml(text.slice(s, e))}</span>`;
        pos = e;
      }
      html += escapeHtml(text.slice(pos));
    } else {
      html = escapeHtml(text);
    }
    if (line.noNewline) html += `<span class="gp-dv-eof" data-tip="文件末尾没有换行符">⊘</span>`;
    return html || " ";
  }

  /** 每个块内删除行与新增行配对后的词级区间：key "h:i" → 区间数组 */
  function wordRanges(file) {
    const out = new Map();
    let pairBudget = MAX_WORD_PAIRS;
    let charBudget = MAX_WORD_CHARS;
    for (let h = 0; h < file.hunks.length && pairBudget > 0 && charBudget > 0; h++) {
      const hunk = file.hunks[h];
      for (const [a, b] of GitModel.changePairs(hunk)) {
        if (pairBudget <= 0 || charBudget <= 0) break;
        const left = hunk.lines[a];
        if (left.type !== "-") continue;
        const leftText = displayText(left.text);
        const rightText = displayText(hunk.lines[b].text);
        pairBudget--;
        charBudget -= leftText.length + rightText.length;
        if (charBudget < 0) break;
        const diff = GitModel.wordDiff(leftText, rightText);
        if (!diff) continue;
        out.set(`${h}:${a}`, diff.oldRanges);
        out.set(`${h}:${b}`, diff.newRanges);
      }
    }
    return out;
  }

  function rowClass(line) {
    return line.type === "+" ? "add" : line.type === "-" ? "del" : "ctx";
  }

  /** 行号栏：改动行可点击选择（Shift 连选），上下文行只显示行号 */
  function gutterHtml(key, line, numbers, selectable, selected) {
    const nums = numbers.map((n) => `<span class="gp-dv-no">${n === undefined ? "" : n}</span>`).join("");
    const sign = `<span class="gp-dv-sign">${line.type === " " ? " " : line.type}</span>`;
    if (!selectable || line.type === " ") return `<span class="gp-dv-gutter">${nums}${sign}</span>`;
    return `<span class="gp-dv-gutter pick${selected ? " on" : ""}" data-pick="${key}" data-tip="点击选择此行，Shift 连选">${nums}${sign}</span>`;
  }

  function hunkHeadHtml(hunk, h, source, lineOps) {
    const acts = lineOps
      ? actionsFor(source).map((a) =>
        `<button class="gp-mini-btn${a.danger ? " danger" : ""}" data-hunk-act="${a.act}" data-hunk="${h}" data-tip="${a.tip}">${a.label}此块</button>`).join("")
      : "";
    return `<div class="gp-dv-hunk-head"><span class="mono">@@ -${hunk.oldStart},${hunk.oldCount} +${hunk.newStart},${hunk.newCount} @@` +
      `${hunk.section ? `<span class="gp-dv-sec">${escapeHtml(hunk.section)}</span>` : ""}</span>` +
      `<span class="gp-dv-hunk-acts">${acts}</span></div>`;
  }

  function unifiedHunkHtml(hunk, h, ctx) {
    return hunk.lines.map((line, i) => {
      const key = `${h}:${i}`;
      const selected = ctx.selection.has(key);
      return `<div class="gp-dv-row ${rowClass(line)}${selected ? " sel" : ""}" data-line="${key}">` +
        gutterHtml(key, line, [line.oldNo, line.newNo], ctx.lineOps, selected) +
        `<span class="gp-dv-code">${codeHtml(line, ctx.words.get(key))}</span></div>`;
    }).join("");
  }

  function splitCellHtml(hunk, h, index, side, ctx) {
    if (index < 0) return `<div class="gp-dv-cell empty"></div>`;
    const line = hunk.lines[index];
    const key = `${h}:${index}`;
    const selected = line.type !== " " && ctx.selection.has(key);
    const no = side === "left" ? line.oldNo : line.newNo;
    return `<div class="gp-dv-cell ${rowClass(line)}${selected ? " sel" : ""}" data-line="${line.type === " " ? "" : key}">` +
      gutterHtml(key, line, [no], ctx.lineOps, selected) +
      `<span class="gp-dv-code">${codeHtml(line, ctx.words.get(key))}</span></div>`;
  }

  function splitHunkHtml(hunk, h, ctx) {
    return GitModel.sideBySideRows(hunk).map((row) =>
      `<div class="gp-dv-srow">${splitCellHtml(hunk, h, row.left, "left", ctx)}${splitCellHtml(hunk, h, row.right, "right", ctx)}</div>`).join("");
  }

  /** 头部中值得展示的信息（新增 / 删除 / 权限 / 重命名），常规的 diff --git / index / --- / +++ 隐藏 */
  function headerNotes(file) {
    return file.header
      .filter((line) => !/^(diff --git |index |--- |\+\+\+ )/.test(line) && line.trim())
      .map((line) => `<div class="gp-dv-note mono">${escapeHtml(line)}</div>`)
      .join("");
  }

  function selectionBarHtml(selection, source, lineOps) {
    if (!lineOps || !selection.size) return "";
    const acts = actionsFor(source).map((a) =>
      `<button class="gp-mini-btn${a.danger ? " danger" : ""}" data-sel-act="${a.act}" data-tip="${a.tip}">${a.label}所选行</button>`).join("");
    return `<span class="gp-dv-selcount">已选 ${selection.size} 行</span>${acts}` +
      `<button class="gp-mini-btn" data-sel-act="clear">取消选择</button>`;
  }

  function toolbarHtml({ mode, ignoreWs, canIgnoreWs, hunkCount = 0 }) {
    const seg = (value, label) => `<button class="gp-dv-seg${mode === value ? " on" : ""}" data-dv-mode="${value}">${label}</button>`;
    const hunkNav = hunkCount > 1
      ? '<span class="gp-dv-hunk-nav" role="group" aria-label="改动块导航">' +
        '<button type="button" class="gp-mini-btn" data-dv-hunk-step="-1" data-tip="上一处改动块">↑</button>' +
        '<button type="button" class="gp-mini-btn" data-dv-hunk-step="1" data-tip="下一处改动块">↓</button></span>'
      : "";
    return `<span class="gp-dv-tools">` +
      hunkNav +
      `<button type="button" class="gp-mini-btn" data-dv-copy-path data-tip="复制文件路径">复制路径</button>` +
      `<button type="button" class="gp-mini-btn" data-dv-ask-ai data-tip="将此文件差异发送到对话让 AI 审查">AI 审查</button>` +
      `<span class="gp-dv-segs" role="group" aria-label="差异布局">${seg("unified", "统一")}${seg("split", "并排")}</span>` +
      (canIgnoreWs ? `<label class="gp-dv-ws" data-tip="忽略空白差异（git diff -w）；开启后不能按块操作"><input type="checkbox" id="gp-dv-ws" ${ignoreWs ? "checked" : ""}/> 忽略空白</label>` : "") +
      `</span>`;
  }

  function badgeHtml(target) {
    if (target.commitShort) return `<span class="gp-ref local mono" data-tip="该提交对文件的改动">${escapeHtml(target.commitShort)}</span>`;
    if (target.untracked) return `<span class="gp-file-badge untracked">?</span>`;
    if (target.staged) return `<span class="gp-file-badge add">已暂存</span>`;
    return "";
  }

  function cancelPendingChunks() {
    chunkRenderSeq += 1;
    if (chunkRaf && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(chunkRaf);
      chunkRaf = 0;
    }
  }

  function hunkHtml(hunk, h, source, mode, ctx) {
    return `<div class="gp-dv-hunk" data-hunk="${h}">${hunkHeadHtml(hunk, h, source, ctx.lineOps)}` +
      (mode === "split" ? splitHunkHtml(hunk, h, ctx) : unifiedHunkHtml(hunk, h, ctx)) + `</div>`;
  }

  /**
   * 完整差异视图。data: 主进程返回的 { diff, truncated, lineOps, lineOpsReason, fingerprint }；
   * selection: 选中的改动行键集合。
   */
  function render({ target, data, mode = "unified", ignoreWs = false, selection = new Set() }) {
    cancelPendingChunks();
    const source = sourceOf(target);
    const lineOps = !!(source && data.lineOps);
    const stats = diffStats(data.diff || "");
    const { parsed, totalHunks, totalLines } = getParsedEntry(data);
    const head = `<div class="gp-diff-head">` +
      `<span class="gp-diff-path mono" data-tip="${escapeHtml(target.file)}">${escapeHtml(target.file)}</span>` +
      badgeHtml(target) +
      `<span class="diff-badge"><span class="add">+${stats.add}</span><span class="del">−${stats.del}</span></span>` +
      toolbarHtml({ mode, ignoreWs, canIgnoreWs: !target.conflict, hunkCount: totalHunks }) +
      `</div>`;
    const notices = (data.truncated ? `<div class="gp-diff-trunc">diff 过大，仅显示前 400KB</div>` : "") +
      (source && !data.lineOps && data.lineOpsReason && (data.diff || "").trim()
        ? `<div class="gp-dv-hint">${escapeHtml(data.lineOpsReason)}</div>` : "");
    const files = parsed.files.filter((file) => file.hunks.length || file.binary || file.header.length);
    if (!(data.diff || "").trim() || !files.length) {
      return head + notices + `<div class="gp-empty">该文件没有可显示的文本差异（可能是二进制文件或改动已被处理）</div>`;
    }

    const shouldChunk = totalLines > LARGE_DIFF_LINES && files.length === 1 && typeof document !== "undefined" && typeof requestAnimationFrame === "function";
    if (!shouldChunk) {
      const body = files.map((file) => {
        const ctx = { selection, lineOps: lineOps && files.length === 1, words: wordRanges(file) };
        const hunks = file.hunks.map((hunk, h) => hunkHtml(hunk, h, source, mode, ctx)).join("");
        const binary = file.binary ? `<div class="gp-empty">二进制文件，无法显示文本差异</div>` : "";
        return `<div class="gp-dv-file">${headerNotes(file)}${binary}${hunks}</div>`;
      }).join("");
      return head + notices +
        `<div class="gp-dv-selbar${lineOps && selection.size ? "" : " hidden"}" id="gp-dv-selbar">${selectionBarHtml(selection, source, lineOps)}</div>` +
        `<div class="gp-dv gp-diff-body ${mode === "split" ? "split" : "unified"}" id="gp-dv">${body}</div>`;
    }

    // 超大单文件 diff：首帧仅渲染前 ~360 行，剩余块分帧追加，避免 400KB diff 一次性插入数万 DOM 阻塞主线程
    const file = files[0];
    const ctx = { selection, lineOps, words: wordRanges(file) };
    const initialHunks = [];
    let renderedLines = 0;
    let nextHunk = 0;
    while (nextHunk < file.hunks.length && (nextHunk === 0 || renderedLines < DIFF_INITIAL_LINES)) {
      initialHunks.push(hunkHtml(file.hunks[nextHunk], nextHunk, source, mode, ctx));
      renderedLines += file.hunks[nextHunk].lines.length;
      nextHunk++;
    }
    const binary = file.binary ? `<div class="gp-empty">二进制文件，无法显示文本差异</div>` : "";
    const hasMore = nextHunk < file.hunks.length;
    const seq = chunkRenderSeq;
    const tailAttr = hasMore ? ` data-dv-seq="${seq}"` : "";
    if (hasMore) {
      const pump = () => {
        chunkRaf = 0;
        if (seq !== chunkRenderSeq) return;
        const fileEl = document.querySelector(`#gp-dv .gp-dv-file[data-dv-seq="${seq}"]`);
        if (!fileEl || !fileEl.isConnected) return;
        let batchHtml = "";
        let batchLines = 0;
        while (nextHunk < file.hunks.length && (batchLines === 0 || batchLines < DIFF_CHUNK_LINES)) {
          batchHtml += hunkHtml(file.hunks[nextHunk], nextHunk, source, mode, ctx);
          batchLines += file.hunks[nextHunk].lines.length;
          nextHunk++;
        }
        if (batchHtml) fileEl.insertAdjacentHTML("beforeend", batchHtml);
        if (nextHunk < file.hunks.length) chunkRaf = requestAnimationFrame(pump);
      };
      chunkRaf = requestAnimationFrame(pump);
    }
    return head + notices +
      `<div class="gp-dv-selbar${lineOps && selection.size ? "" : " hidden"}" id="gp-dv-selbar">${selectionBarHtml(selection, source, lineOps)}</div>` +
      `<div class="gp-dv gp-diff-body ${mode === "split" ? "split" : "unified"}" id="gp-dv"><div class="gp-dv-file"${tailAttr}>${headerNotes(file)}${binary}${initialHunks.join("")}</div></div>`;
  }

  /** 按显示顺序列出全部可选的改动行键，用于 Shift 连选（命中解析缓存，避免重复解析 400KB diff） */
  function selectableKeys(data) {
    return getParsedEntry(data).selectableKeys.slice();
  }

  /** 只更新选中态与操作条，不重建整份 diff（保留滚动位置与文本选择） */
  function syncSelection(root, { target, data, selection }) {
    if (!root) return;
    root.querySelectorAll("[data-pick]").forEach((el) => {
      const on = selection.has(el.dataset.pick);
      el.classList.toggle("on", on);
      const row = el.closest("[data-line]");
      if (row) row.classList.toggle("sel", on);
    });
    const bar = root.querySelector("#gp-dv-selbar");
    if (bar) {
      const source = sourceOf(target);
      const lineOps = !!(source && data && data.lineOps);
      bar.innerHTML = selectionBarHtml(selection, source, lineOps);
      bar.classList.toggle("hidden", !(lineOps && selection.size));
    }
  }

  return { render, sourceOf, selectableKeys, syncSelection };
})();
