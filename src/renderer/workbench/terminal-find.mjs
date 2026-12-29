export function createTerminalFind({ activePane, focusPane, scheduleFitAll }) {
  const MAX_FIND_HITS = 2000;

  // ---------------------------------------------------------------------------
  // 终端输出查找高亮与逐处跳转（Ctrl+F）
  // ---------------------------------------------------------------------------

  function updateSearchCount(pane) {
    const countEl = pane.el.querySelector("[data-pane-search-count]");
    if (!countEl) return;
    const q = pane.searchQuery.trim();
    if (!q) {
      countEl.textContent = "";
    } else if (pane.findHits.length) {
      const more = pane.findHits.length === MAX_FIND_HITS ? "+" : "";
      countEl.textContent = `${pane.findIndex + 1} / ${pane.findHits.length}${more}`;
    } else {
      countEl.textContent = "无匹配";
    }
  }

  function readXtermRowCellMap(line) {
    const colStart = [];
    const colEnd = [];
    for (let x = 0; x < line.length; x += 1) {
      const cell = line.getCell(x);
      if (!cell) continue;
      const w = cell.getWidth();
      if (w === 0) continue;
      const chars = cell.getChars().toLowerCase() || " ";
      const endCol = x + w;
      for (let i = 0; i < chars.length; i += 1) {
        colStart.push(x);
        colEnd.push(endCol);
      }
    }
    return { colStart, colEnd };
  }

  function findRecentHits(buf, q) {
    const hits = [];
    // 从最新输出开始，只有命中且含非 ASCII 字符的行才需要逐格换算列宽。
    for (let row = buf.length - 1; row >= 0 && hits.length < MAX_FIND_HITS; row -= 1) {
      const line = buf.getLine(row);
      if (!line) continue;
      const text = line.translateToString(true);
      const lower = text.toLowerCase();
      let idx = lower.lastIndexOf(q);
      if (idx < 0) continue;
      const map = /[^\x00-\x7f]/.test(text) ? readXtermRowCellMap(line) : null;
      while (idx >= 0 && hits.length < MAX_FIND_HITS) {
        const col = map ? map.colStart[idx] : idx;
        const end = map ? map.colEnd[idx + q.length - 1] : idx + q.length;
        hits.push({ row, col, length: end - col });
        if (idx < q.length) break;
        idx = lower.lastIndexOf(q, idx - q.length);
      }
    }
    return hits.reverse();
  }

  function refreshFindHits(pane, jumpFirst = false) {
    const q = pane.searchQuery.trim().toLowerCase();
    const buf = pane?.terminal?.buffer?.active;
    pane.findDirty = false;
    pane.findHits = q && buf ? findRecentHits(buf, q) : [];
    if (!pane.findHits.length) {
      pane.findIndex = -1;
      pane.terminal?.clearSelection();
      updateSearchCount(pane);
      return;
    }
    if (jumpFirst || pane.findIndex < 0 || pane.findIndex >= pane.findHits.length) {
      pane.findIndex = pane.findHits.length - 1;
    }
    highlightCurrentFindHit(pane);
  }

  function highlightCurrentFindHit(pane) {
    const current = pane.findHits[pane.findIndex];
    if (current && pane.terminal) {
      const targetLine = Math.max(0, current.row - Math.floor((pane.terminal.rows || 24) / 3));
      pane.terminal.scrollToLine(targetLine);
      pane.terminal.select(current.col, current.row, current.length);
    }
    updateSearchCount(pane);
  }

  function stepFindHit(pane, delta) {
    if (pane.findDirty) {
      const hadHits = pane.findHits.length > 0;
      refreshFindHits(pane);
      if (!hadHits) return;
    }
    if (!pane.findHits.length) return;
    pane.findIndex = (pane.findIndex + delta + pane.findHits.length) % pane.findHits.length;
    highlightCurrentFindHit(pane);
  }

  function togglePaneSearch(pane, force) {
    if (!pane) return;
    pane.suggest?.hide();
    pane.searchOpen = typeof force === "boolean" ? force : !pane.searchOpen;
    const bar = pane.el.querySelector("[data-pane-search-bar]");
    if (!bar) return;
    bar.classList.toggle("hidden", !pane.searchOpen);
    scheduleFitAll({ immediate: true });
    if (pane.searchOpen) {
      const input = bar.querySelector("[data-pane-search-input]");
      input?.focus();
      input?.select();
      if (pane.searchQuery.trim()) refreshFindHits(pane, false);
      else updateSearchCount(pane);
    } else {
      pane.searchQuery = "";
      pane.findHits = [];
      pane.findIndex = -1;
      const input = bar.querySelector("[data-pane-search-input]");
      if (input) input.value = "";
      pane.terminal?.clearSelection();
      updateSearchCount(pane);
      focusPane(pane);
    }
  }

  function toggleActivePaneSearch(force) {
    const pane = activePane();
    if (!pane) return;
    togglePaneSearch(pane, force);
  }

  return { refreshFindHits, stepFindHit, togglePaneSearch, toggleActivePaneSearch };
}
