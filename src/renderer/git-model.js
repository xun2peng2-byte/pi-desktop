"use strict";

/**
 * Git 面板的纯数据模型（主进程与渲染层共用，不碰 DOM、不起进程）：
 * - 统一 diff 的解析、按块 / 按行生成补丁（暂存、取消暂存、回滚所选行）；
 * - 并排视图的行配对与词级差异；
 * - 提交图的分道布局（跨页增量，页边界不断线）；
 * - 冲突标记解析与逐块采用。
 * 提交图、冲突标记两部分移植自 viff（https://github.com/1lck/viff，MIT License，
 * Copyright (c) 2026 Viff contributors）的 internal/domain/graph.go、markers.go、conflict_resolve.go。
 */
(function initGitModel(root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.GitModel = api;
})(typeof window !== "undefined" ? window : globalThis, () => {
  // ---------------------------------------------------------------------------
  // 统一 diff 解析
  // ---------------------------------------------------------------------------

  const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/;
  const NO_LINE_OPS_HEADER = /^(new file mode|deleted file mode|old mode|new mode|similarity index|rename from|copy from|dissimilarity index)/;

  function newFile(firstLine) {
    return { header: firstLine == null ? [] : [firstLine], hunks: [], binary: false, combined: false };
  }

  /**
   * 解析 `git diff` / `git show` 的输出为文件列表；每个文件含原样保留的头部与带行号的块。
   * 「\ No newline at end of file」记在它前一行的 noNewline 上，生成补丁时原样写回。
   */
  function parseUnifiedDiff(text) {
    const lines = String(text || "").split("\n");
    if (lines.length && lines[lines.length - 1] === "") lines.pop();
    const files = [];
    let file = null;
    let hunk = null;
    let oldNo = 0;
    let newNo = 0;
    for (const line of lines) {
      if (line.startsWith("diff --git ") || line.startsWith("diff --cc ") || line.startsWith("diff --combined ")) {
        file = newFile(line);
        if (!line.startsWith("diff --git ")) file.combined = true;
        files.push(file);
        hunk = null;
        continue;
      }
      if (!file) {
        file = newFile(null);
        files.push(file);
      }
      if (line.startsWith("@@@")) {
        file.combined = true;
        hunk = null;
        continue;
      }
      if (line.startsWith("@@")) {
        const m = HUNK_RE.exec(line);
        if (!m) {
          hunk = null;
          continue;
        }
        hunk = {
          oldStart: Number(m[1]),
          oldCount: m[2] === undefined ? 1 : Number(m[2]),
          newStart: Number(m[3]),
          newCount: m[4] === undefined ? 1 : Number(m[4]),
          section: m[5] || "",
          lines: [],
        };
        oldNo = hunk.oldStart;
        newNo = hunk.newStart;
        file.hunks.push(hunk);
        continue;
      }
      if (!hunk) {
        if (file.combined) continue;
        file.header.push(line);
        if (/^Binary files .* differ$|^GIT binary patch/.test(line)) file.binary = true;
        continue;
      }
      const type = line[0];
      if (type === "\\") {
        const prev = hunk.lines[hunk.lines.length - 1];
        if (prev) prev.noNewline = true;
        continue;
      }
      if (type === "+") hunk.lines.push({ type, text: line.slice(1), newNo: newNo++ });
      else if (type === "-") hunk.lines.push({ type, text: line.slice(1), oldNo: oldNo++ });
      else if (type === " " || line === "") hunk.lines.push({ type: " ", text: line.slice(1), oldNo: oldNo++, newNo: newNo++ });
      else {
        // 不认识的行：结束当前块，后续当作头部（多文件 diff 的分隔等）
        hunk = null;
        file.header.push(line);
      }
    }
    return { files };
  }

  /** 是否支持按块 / 按行操作；不支持时给出原因（界面只展示，不提供块按钮） */
  function lineOpsSupport(file) {
    if (!file) return { ok: false, reason: "没有可操作的差异" };
    if (file.binary) return { ok: false, reason: "二进制文件只能整文件操作" };
    if (file.combined) return { ok: false, reason: "合并提交的组合差异只能查看" };
    if (file.header.some((line) => NO_LINE_OPS_HEADER.test(line))) {
      return { ok: false, reason: "新增、删除、重命名或权限变化的文件只能整文件操作" };
    }
    if (!file.hunks.length) return { ok: false, reason: "没有文本改动" };
    if (file.hunks.some((h) => h.lines.some((l) => l.text.includes("�")))) {
      return { ok: false, reason: "文件不是 UTF-8 文本，只能整文件操作" };
    }
    return { ok: true, reason: "" };
  }

  /** 块内全部改动行的选择键（"块号:行号"） */
  function hunkLineKeys(file, hunkIndex) {
    const hunk = file && file.hunks[hunkIndex];
    if (!hunk) return [];
    const keys = [];
    hunk.lines.forEach((line, i) => {
      if (line.type !== " ") keys.push(`${hunkIndex}:${i}`);
    });
    return keys;
  }

  function deriveStart(baseStart, baseCount, shift, count) {
    let start = baseStart + shift;
    // 统一 diff 约定：行数为 0 时起点写「其前一行」
    if (baseCount === 0 && count > 0) start += 1;
    if (baseCount > 0 && count === 0) start -= 1;
    return Math.max(start, 0);
  }

  /** 「文件末尾无换行」只能落在一侧的最后一行，否则补丁自相矛盾 */
  function assertEofMarkers(body) {
    const lastOld = body.reduce((last, line, i) => (line.type !== "+" ? i : last), -1);
    const lastNew = body.reduce((last, line, i) => (line.type !== "-" ? i : last), -1);
    body.forEach((line, i) => {
      if (!line.noNewline) return;
      const ok = (line.type === "+" || i === lastOld) && (line.type === "-" || i === lastNew);
      if (!ok) {
        throw new Error("所选行涉及文件末尾换行符的变化，请连同相邻的删除行与新增行一起选择，或按整块操作");
      }
    });
  }

  /**
   * 只保留所选改动行生成补丁。
   * - 正向（暂存：作用于 diff 的旧侧，如 index）：未选的删除行变成上下文，未选的新增行丢弃；
   * - 反向（取消暂存 / 回滚：配合 git apply --reverse 作用于 diff 的新侧）：
   *   未选的新增行变成上下文，未选的删除行丢弃。
   * 头部（diff --git / index / --- / +++）原样保留。没有选中任何行时返回 null。
   */
  function buildPartialPatch(file, isSelected, { reverse = false } = {}) {
    if (!file || !file.header.length) return null;
    const out = [...file.header];
    let shift = 0;
    let any = false;
    file.hunks.forEach((hunk, h) => {
      const body = [];
      let changed = false;
      hunk.lines.forEach((line, i) => {
        if (line.type === " ") {
          body.push(line);
          return;
        }
        if (isSelected(h, i)) {
          body.push(line);
          changed = true;
          return;
        }
        if (line.type === "-" && !reverse) body.push({ ...line, type: " " });
        if (line.type === "+" && reverse) body.push({ ...line, type: " " });
      });
      if (!changed) return;
      assertEofMarkers(body);
      const oldCount = body.filter((l) => l.type !== "+").length;
      const newCount = body.filter((l) => l.type !== "-").length;
      let oldStart;
      let newStart;
      if (reverse) {
        newStart = hunk.newStart;
        oldStart = deriveStart(hunk.newStart, hunk.newCount, -shift, oldCount);
      } else {
        oldStart = hunk.oldStart;
        newStart = deriveStart(hunk.oldStart, hunk.oldCount, shift, newCount);
      }
      shift += newCount - oldCount;
      any = true;
      out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@${hunk.section}`);
      for (const line of body) {
        out.push(line.type + line.text);
        if (line.noNewline) out.push("\\ No newline at end of file");
      }
    });
    return any ? `${out.join("\n")}\n` : null;
  }

  // ---------------------------------------------------------------------------
  // 并排视图与词级差异
  // ---------------------------------------------------------------------------

  /** 块内的行 → 并排行：上下文两侧相同；连续的删除段与紧随的新增段逐行配对 */
  function sideBySideRows(hunk) {
    const rows = [];
    const lines = hunk.lines;
    let i = 0;
    while (i < lines.length) {
      if (lines[i].type === " ") {
        rows.push({ left: i, right: i });
        i++;
        continue;
      }
      const dels = [];
      const adds = [];
      while (i < lines.length && lines[i].type === "-") dels.push(i++);
      while (i < lines.length && lines[i].type === "+") adds.push(i++);
      for (let k = 0; k < Math.max(dels.length, adds.length); k++) {
        rows.push({ left: k < dels.length ? dels[k] : -1, right: k < adds.length ? adds[k] : -1 });
      }
    }
    return rows;
  }

  /** 删除段与新增段配对（统一视图里也用它做词级高亮）：返回 行号 → 对侧行号 */
  function changePairs(hunk) {
    const pairs = new Map();
    for (const row of sideBySideRows(hunk)) {
      if (row.left >= 0 && row.right >= 0 && row.left !== row.right) {
        pairs.set(row.left, row.right);
        pairs.set(row.right, row.left);
      }
    }
    return pairs;
  }

  const TOKEN_RE = /[A-Za-z0-9_À-ɏ]+|\s+|[\s\S]/gu;
  const MAX_WORD_TOKENS = 400;
  const MAX_WORD_DP_CELLS = 40000;

  /**
   * 词级差异：按单词 / 空白 / 单个符号（中文按单字）切分后先裁剪公共前后缀，再对中间差异段用一维扁平
   * Uint16Array 求 LCS，返回两侧不同部分的字符区间（语义与全量 DP 完全一致，大幅降低分配与运算量）。
   */
  function wordDiff(oldText, newText) {
    const oldStr = String(oldText);
    const newStr = String(newText);
    if (oldStr === newStr) return null;
    const a = oldStr.match(TOKEN_RE) || [];
    const b = newStr.match(TOKEN_RE) || [];
    const n = a.length;
    const m = b.length;
    if (!n || !m || n > MAX_WORD_TOKENS || m > MAX_WORD_TOKENS) return null;

    // 裁剪公共前缀与公共后缀，显著缩小 DP 矩阵尺寸
    let prefix = 0;
    let prefixChars = 0;
    let prefixVisible = 0;
    const minLen = Math.min(n, m);
    while (prefix < minLen && a[prefix] === b[prefix]) {
      const tok = a[prefix];
      prefixChars += tok.length;
      if (tok.trim()) prefixVisible += tok.length;
      prefix++;
    }
    let suffix = 0;
    let suffixVisible = 0;
    while (suffix < minLen - prefix && a[n - 1 - suffix] === b[m - 1 - suffix]) {
      const tok = a[n - 1 - suffix];
      if (tok.trim()) suffixVisible += tok.length;
      suffix++;
    }

    const rn = n - prefix - suffix;
    const rm = m - prefix - suffix;
    if (rn * rm > MAX_WORD_DP_CELLS) return null;

    let visibleA = prefixVisible + suffixVisible;
    for (let i = 0; i < rn; i++) {
      const tok = a[prefix + i];
      if (tok.trim()) visibleA += tok.length;
    }
    let visibleB = prefixVisible + suffixVisible;
    for (let j = 0; j < rm; j++) {
      const tok = b[prefix + j];
      if (tok.trim()) visibleB += tok.length;
    }

    const push = (ranges, start, end) => {
      if (end <= start) return;
      const last = ranges[ranges.length - 1];
      if (last && last[1] === start) last[1] = end;
      else ranges.push([start, end]);
    };

    // 纯插入或纯删除（中间段一侧为空）：无需分配 DP 矩阵
    if (rn === 0 || rm === 0) {
      const common = prefix + suffix;
      const commonChars = prefixVisible + suffixVisible;
      if (!common || commonChars < 0.3 * Math.max(visibleA, visibleB)) return null;
      const oldRanges = [];
      const newRanges = [];
      if (rn > 0) {
        let len = 0;
        for (let i = 0; i < rn; i++) len += a[prefix + i].length;
        push(oldRanges, prefixChars, prefixChars + len);
      } else if (rm > 0) {
        let len = 0;
        for (let j = 0; j < rm; j++) len += b[prefix + j].length;
        push(newRanges, prefixChars, prefixChars + len);
      }
      return { oldRanges, newRanges };
    }

    const cols = rm + 1;
    const dp = new Uint16Array((rn + 1) * cols);
    for (let i = rn - 1; i >= 0; i--) {
      const ai = a[prefix + i];
      const rowOff = i * cols;
      const nextOff = rowOff + cols;
      for (let j = rm - 1; j >= 0; j--) {
        if (ai === b[prefix + j]) {
          dp[rowOff + j] = dp[nextOff + j + 1] + 1;
        } else {
          const down = dp[nextOff + j];
          const right = dp[rowOff + j + 1];
          dp[rowOff + j] = down >= right ? down : right;
        }
      }
    }

    const common = prefix + suffix + dp[0];
    let commonChars = prefixVisible + suffixVisible;
    const oldRanges = [];
    const newRanges = [];
    let i = 0;
    let j = 0;
    let oi = prefixChars;
    let nj = prefixChars;
    while (i < rn || j < rm) {
      if (i < rn && j < rm && a[prefix + i] === b[prefix + j]) {
        const tok = a[prefix + i];
        if (tok.trim()) commonChars += tok.length;
        oi += tok.length;
        nj += tok.length;
        i++;
        j++;
      } else if (j >= rm || (i < rn && dp[(i + 1) * cols + j] >= dp[i * cols + j + 1])) {
        const tok = a[prefix + i];
        push(oldRanges, oi, oi + tok.length);
        oi += tok.length;
        i++;
      } else {
        const tok = b[prefix + j];
        push(newRanges, nj, nj + tok.length);
        nj += tok.length;
        j++;
      }
    }
    if (!common || commonChars < 0.3 * Math.max(visibleA, visibleB)) return null;
    return { oldRanges, newRanges };
  }

  // ---------------------------------------------------------------------------
  // 提交图分道布局（移植自 viff internal/domain/graph.go）
  // ---------------------------------------------------------------------------

  /**
   * 增量布局：按 --date-order 顺序逐个 append，跨页保留分道状态。
   * 每行返回节点所在分道、颜色，以及穿过该行的边：
   * 上半段边从行顶分道 from 到行中 to；下半段边（lower）从行中 from 到行底 to。
   */
  class GraphLayout {
    constructor() {
      this.lanes = []; // 每条分道正在等待的提交
      this.colors = [];
      this.nextColor = 0;
    }

    append(commit) {
      const parents = commit.parents || [];
      const row = { lane: -1, color: 0, edges: [], width: 0, hasParent: parents.length > 0, isMerge: parents.length > 1 };
      let node = -1;
      const incoming = [];
      this.lanes.forEach((hash, i) => {
        if (hash === commit.hash) {
          if (node < 0) node = i;
          incoming.push(i);
        }
      });
      if (node < 0) {
        // 分支末端：占用第一条空闲分道，或新开一条
        node = this.lanes.indexOf("");
        if (node < 0) {
          node = this.lanes.length;
          this.lanes.push("");
          this.colors.push(0);
        }
        this.colors[node] = this.nextColor++;
      }
      row.lane = node;
      row.color = this.colors[node];

      // 上半段：所有活跃分道延续到行中，等待本提交的汇入节点
      this.lanes.forEach((hash, i) => {
        if (!hash) return;
        row.edges.push({ from: i, to: hash === commit.hash ? node : i, color: this.colors[i], lower: false });
      });
      for (const i of incoming) if (i !== node) this.lanes[i] = "";

      // 节点分道延续到第一父提交；合并提交的其余父提交复用已在等待的分道或新开分道
      const outs = [];
      if (!parents.length) {
        this.lanes[node] = "";
      } else {
        this.lanes[node] = parents[0];
        outs.push({ lane: node, color: this.colors[node] });
        for (const parent of parents.slice(1)) {
          const existing = this.lanes.indexOf(parent);
          if (existing >= 0 && existing !== node) {
            outs.push({ lane: existing, color: this.colors[existing] });
            continue;
          }
          let j = -1;
          for (let k = node + 1; k < this.lanes.length; k++) {
            if (!this.lanes[k]) {
              j = k;
              break;
            }
          }
          if (j < 0) {
            j = this.lanes.length;
            this.lanes.push("");
            this.colors.push(0);
          }
          this.lanes[j] = parent;
          this.colors[j] = this.nextColor++;
          outs.push({ lane: j, color: this.colors[j] });
        }
      }

      // 压缩空分道，下半段把每条活跃分道带到新的列
      const remap = [];
      const lanes = [];
      const colors = [];
      this.lanes.forEach((hash, i) => {
        remap[i] = -1;
        if (hash) {
          remap[i] = lanes.length;
          lanes.push(hash);
          colors.push(this.colors[i]);
        }
      });
      const width = this.lanes.length;
      for (const o of outs) row.edges.push({ from: node, to: remap[o.lane], color: o.color, lower: true });
      const wasLive = (lane) => row.edges.some((e) => !e.lower && e.to === lane && e.from === lane);
      this.lanes.forEach((hash, i) => {
        if (!hash || i === node) return;
        const isOut = outs.some((o) => o.lane === i);
        if (isOut && !wasLive(i)) return;
        if (wasLive(i)) row.edges.push({ from: i, to: remap[i], color: this.colors[i], lower: true });
      });
      this.lanes = lanes;
      this.colors = colors;
      row.width = Math.max(width, lanes.length);
      return row;
    }
  }

  // ---------------------------------------------------------------------------
  // 冲突标记（移植自 viff internal/domain/markers.go、conflict_resolve.go）
  // ---------------------------------------------------------------------------

  /** 一行是否为由字符 c 组成的冲突标记（至少 7 个，后接空格或行尾）；返回宽度与标签 */
  function markerOf(line, c) {
    let n = 0;
    while (n < line.length && line[n] === c) n++;
    if (n < 7) return null;
    const rest = line.slice(n).replace(/\r$/, "");
    if (!rest) return { size: n, label: "" };
    if (rest[0] !== " ") return null;
    return { size: n, label: rest.slice(1).trim() };
  }

  function isSeparator(line, size) {
    const text = line.replace(/\r$/, "");
    return text.length === size && /^=+$/.test(text);
  }

  /**
   * 找出冲突块（merge / diff3 / zdiff3 风格，任意标记宽度；同一块的标记按宽度配对）。
   * 行号从 0 开始，区间左闭右开。标记不完整或被手工改乱时 reliable 为 false。
   */
  function parseConflictMarkers(lines) {
    const result = { blocks: [], reliable: true };
    const OUTSIDE = 0;
    const OURS = 1;
    const BASE = 2;
    const THEIRS = 3;
    let state = OUTSIDE;
    let block = null;
    const begin = (i, marker) => ({
      begin: i, oursStart: i + 1, oursEnd: -1, baseStart: -1, baseEnd: -1, theirsStart: -1, theirsEnd: -1,
      finish: -1, oursLabel: marker.label, baseLabel: "", theirsLabel: "", markerSize: marker.size,
    });
    lines.forEach((line, i) => {
      if (state === OUTSIDE) {
        const open = markerOf(line, "<");
        if (open) {
          block = begin(i, open);
          state = OURS;
          return;
        }
        if (markerOf(line, ">")) result.reliable = false;
        return;
      }
      if (state === OURS) {
        const base = markerOf(line, "|");
        if (base && base.size === block.markerSize) {
          block.oursEnd = i;
          block.baseStart = i + 1;
          block.baseLabel = base.label;
          state = BASE;
        } else if (isSeparator(line, block.markerSize)) {
          block.oursEnd = i;
          block.theirsStart = i + 1;
          state = THEIRS;
        } else {
          const reopen = markerOf(line, "<");
          if (reopen && reopen.size === block.markerSize) {
            result.reliable = false;
            block = begin(i, reopen);
          }
        }
        return;
      }
      if (state === BASE) {
        if (isSeparator(line, block.markerSize)) {
          block.baseEnd = i;
          block.theirsStart = i + 1;
          state = THEIRS;
        }
        return;
      }
      const close = markerOf(line, ">");
      if (close && close.size === block.markerSize) {
        block.theirsEnd = i;
        block.finish = i;
        block.theirsLabel = close.label;
        result.blocks.push(block);
        state = OUTSIDE;
      } else if (isSeparator(line, block.markerSize)) {
        result.reliable = false;
      }
    });
    if (state !== OUTSIDE) result.reliable = false;
    return result;
  }

  const CONFLICT_CHOICES = new Set(["ours", "theirs", "both"]);
  const BOM = "﻿";

  /**
   * 采用某个冲突块的一侧（或两侧：ours 在前、theirs 在后），返回整份新文本；块外内容逐字保留。
   * 标记不可靠、块不存在、或处理后会留下歧义标记时抛错，绝不返回半处理的文本。
   */
  function resolveConflictBlock(text, index, choice) {
    if (!CONFLICT_CHOICES.has(choice)) throw new Error("未知的冲突处理方式");
    let prefix = "";
    let body = String(text);
    if (body.startsWith(BOM)) {
      prefix = BOM;
      body = body.slice(1);
    }
    const lines = body.split("\n");
    const parsed = parseConflictMarkers(lines);
    if (!parsed.reliable) throw new Error("冲突标记不完整或已被手工修改，请直接编辑合并结果");
    if (!parsed.blocks.length) throw new Error("文件中已没有冲突块");
    const b = parsed.blocks[index];
    if (!b) throw new Error("冲突块不存在，请刷新后重试");
    const out = lines.slice(0, b.begin);
    if (choice === "ours" || choice === "both") out.push(...lines.slice(b.oursStart, b.oursEnd));
    if (choice === "theirs" || choice === "both") out.push(...lines.slice(b.theirsStart, b.theirsEnd));
    out.push(...lines.slice(b.finish + 1));
    let result = out.join("\n");
    if (b.finish === lines.length - 1 && !body.endsWith("\n") && result.endsWith("\r")) result = result.slice(0, -1);
    const after = parseConflictMarkers(result.split("\n"));
    if (!after.reliable || after.blocks.length !== parsed.blocks.length - 1) {
      throw new Error("采用后会留下有歧义的冲突标记，请直接编辑合并结果");
    }
    return prefix + result;
  }

  return {
    parseUnifiedDiff,
    lineOpsSupport,
    hunkLineKeys,
    buildPartialPatch,
    sideBySideRows,
    changePairs,
    wordDiff,
    GraphLayout,
    parseConflictMarkers,
    resolveConflictBlock,
  };
});
