import { staticIcon, el, field } from "./ui.mjs";

function highlight(tag, text, query, className) {
  const node = el(tag, null, className);
  const src = String(text || ""), q = String(query || "").trim();
  const index = q ? src.toLowerCase().indexOf(q.toLowerCase()) : -1;
  if (index < 0) node.textContent = src;
  else node.append(src.slice(0, index), el("mark", src.slice(index, index + q.length), "tw-find-hit"), src.slice(index + q.length));
  return node;
}

export function createTerminalPalette({
  state, expandWorkflow, ICONS, TerminalBlocks, panel, toast, panes, activeTab, activePane, currentProjectCwd,
  hideAllPaneSuggests, applySuggestMode, formatShortcutHint, applyTermTheme,
  toggleSidebar, refreshWorkflows, createTab, activateTab, startTabRename, splitActivePane, richShellContext,
  computeTabPresentation, focusPane, captureXtermBufferText, toggleRichInput, clearPaneOutput,
  insertTextIntoTerminal, executeShellCommand, copyToClipboard, toggleActivePaneSearch,
  triggerSwarmTuiBoard, openSwarmLauncher, openRightDrawer, toggleWorkflowsDrawer, openFileInDrawer,
}) {
  // 内联历史弹层状态
  let historyPaneId = null;
  let historyItems = [];
  let historyIndex = 0;
  let historyQuery = "";
  let historySeq = 0;

  // 全局搜索 / 命令面板状态（Ctrl+Shift+P 或顶栏搜索框）
  let paletteOpen = false;
  let paletteQuery = "";
  let paletteIndex = 0;
  let paletteItems = [];
  let paletteFileItems = [];
  let paletteFileSeq = 0;

  // ---------------------------------------------------------------------------
  // Warp 全局搜索与命令面板（Ctrl+Shift+P / 顶栏搜索框）
  // ---------------------------------------------------------------------------

  function completionPane() {
    const pane = activePane();
    if (!pane || pane.exited) return null;
    if (state.suggestMode === "off") {
      toast("命令补全已关闭，请先选择手动或自动补全模式", "info");
      return null;
    }
    const input = pane.richInputOpen ? richShellContext(pane) : pane.tracker?.readInput();
    if (!input) {
      toast("请在支持补全的本地 Shell 提示符下使用", "info");
      return null;
    }
    return pane;
  }

  function buildPaletteItems() {
    const pane = activePane();
    const items = [];

    // 1. 当前打开的会话标签页
    for (const tab of state.tabs) {
      const info = computeTabPresentation(tab);
      items.push({
        group: "打开的终端会话",
        title: `${info.title}${info.branch ? `  (${info.branch})` : ""}${tab.id === state.activeTabId ? " · 当前" : ""}`,
        shortcut: info.anyRunning ? "LIVE" : "",
        keywords: `tab session switch ${info.title} ${info.branch} ${info.folder}`,
        run: () => activateTab(tab.id),
      });
    }

    // 2. 工作区文件实时搜索结果
    for (const fileItem of paletteFileItems) {
      items.push(fileItem);
    }

    // 3. Warp 工作台与抽屉
    items.push(
      {
        group: "Warp 工作台",
        title: state.rightDrawerTab === "files" ? "收起文件浏览器" : "打开文件浏览器",
        shortcut: "",
        keywords: "file explorer tree drawer preview",
        run: () => openRightDrawer(state.rightDrawerTab === "files" ? "" : "files"),
      },
      {
        group: "Warp 工作台",
        title: state.rightDrawerTab === "changes" ? "收起 Git 改动与 Diff 面板" : "查看 Git 工作区改动与 Diff",
        shortcut: "",
        keywords: "git diff changes status review",
        run: () => openRightDrawer(state.rightDrawerTab === "changes" ? "" : "changes"),
      },
      {
        group: "Warp 工作台",
        title: state.sidebarOpen ? "收起左侧标签侧栏" : "展开左侧标签侧栏",
        shortcut: "Ctrl+B",
        keywords: "sidebar tabs left toggle",
        run: () => toggleSidebar(),
      },
      ...(activeTab() ? [{
        group: "Warp 工作台",
        title: "重命名当前终端会话标签",
        shortcut: "F2",
        keywords: "rename tab title session 重命名 标题",
        run: () => {
          if (!state.sidebarOpen) toggleSidebar(true);
          const tab = activeTab();
          if (tab) startTabRename(tab.id);
        },
      }] : []),
      {
        group: "Warp 工作台",
        title: state.rightDrawerTab === "workflows" ? "收起工作流命令库" : "打开工作流命令库",
        shortcut: "Ctrl+Shift+W",
        keywords: "workflows drive templates",
        run: () => toggleWorkflowsDrawer(),
      },
      {
        group: "Antigravity 蜂群",
        title: state.rightDrawerTab === "swarm" ? "收起 Antigravity 蜂群工作台" : "打开 Antigravity 蜂群工作台",
        shortcut: "",
        keywords: "antigravity swarm hive board drawer 蜂群 看板 工作台",
        run: () => openRightDrawer(state.rightDrawerTab === "swarm" ? "" : "swarm"),
      },
      {
        group: "Antigravity 蜂群",
        title: "新建 Antigravity 蜂群",
        shortcut: "",
        keywords: "new antigravity swarm launch agy 蜂群 新建 启动",
        run: () => openSwarmLauncher(),
      },
      {
        group: "Antigravity 蜂群",
        title: "打开 TUI Swarm Board (Alt+S)",
        shortcut: "Alt+S",
        keywords: "antigravity swarm tui board alt+s agy 蜂群 看板",
        run: () => triggerSwarmTuiBoard(),
      },
      {
        group: "布局与窗格",
        title: "向右分屏（水平拆分）",
        shortcut: "Alt+Shift+D",
        keywords: "split right horizontal",
        run: () => splitActivePane("horizontal"),
      },
      {
        group: "布局与窗格",
        title: "向下分屏（垂直拆分）",
        shortcut: "Alt+Shift+E",
        keywords: "split down vertical",
        run: () => splitActivePane("vertical"),
      },
      {
        group: "外观与主题",
        title: `切换终端主题：跟随应用主题${state.termTheme === "follow-app" ? " (当前)" : ""}`,
        shortcut: "",
        keywords: "theme follow app system light dark",
        run: () => applyTermTheme("follow-app", true),
      },
      {
        group: "外观与主题",
        title: `切换终端主题：Warp Light${state.termTheme === "warp-light" ? " (当前)" : ""}`,
        shortcut: "",
        keywords: "theme light white warp",
        run: () => applyTermTheme("warp-light", true),
      },
      {
        group: "外观与主题",
        title: `切换终端主题：Warp Dark${state.termTheme === "warp-dark" ? " (当前)" : ""}`,
        shortcut: "",
        keywords: "theme dark warp obsidian",
        run: () => applyTermTheme("warp-dark", true),
      },
      {
        group: "外观与主题",
        title: `切换终端主题：Tokyo Night${state.termTheme === "tokyo-night" ? " (当前)" : ""}`,
        shortcut: "",
        keywords: "theme tokyo night dark",
        run: () => applyTermTheme("tokyo-night", true),
      },
      {
        group: "外观与主题",
        title: `切换终端主题：Dracula${state.termTheme === "dracula" ? " (当前)" : ""}`,
        shortcut: "",
        keywords: "theme dracula dark purple",
        run: () => applyTermTheme("dracula", true),
      },
      {
        group: "终端与检索",
        title: "触发命令自动补全与参数提示",
        shortcut: "Ctrl+Shift+Space",
        keywords: "autocomplete suggest completion hint 自动补全 命令提示 参数",
        run: () => {
          const p = completionPane();
          if (!p) return;
          focusPane(p);
          (p.richInputOpen ? p.richSuggest : p.suggest)?.triggerManual();
        },
      },
      {
        group: "终端与检索",
        title: "用 AI 生成终端命令（# 自然语言描述）",
        shortcut: "#",
        keywords: "ai command generate natural language 生成命令 自然语言",
        run: () => {
          const p = completionPane();
          if (!p) return;
          if (p.richInputOpen) {
            const ta = p.el.querySelector("[data-pane-rich-textarea]");
            if (ta) {
              if (!ta.value.trim()) ta.value = "# ";
              ta.focus();
              ta.setSelectionRange(ta.value.length, ta.value.length);
              ta.dispatchEvent(new Event("input", { bubbles: true }));
            }
            return;
          }
          insertTextIntoTerminal(p, "# ");
        },
      },
      {
        group: "终端与检索",
        title: `命令自动补全模式：输入时自动弹出${state.suggestMode === "auto" ? " (当前)" : ""}`,
        shortcut: "",
        keywords: "suggest autocomplete auto 自动补全 自动弹出",
        run: () => applySuggestMode("auto"),
      },
      {
        group: "终端与检索",
        title: `命令自动补全模式：仅手动呼出${state.suggestMode === "manual" ? " (当前)" : ""}`,
        shortcut: "Ctrl+Shift+Space",
        keywords: "suggest autocomplete manual 手动呼出 自动补全",
        run: () => applySuggestMode("manual"),
      },
      {
        group: "终端与检索",
        title: `命令自动补全模式：关闭${state.suggestMode === "off" ? " (当前)" : ""}`,
        shortcut: "",
        keywords: "suggest autocomplete off disable 关闭补全",
        run: () => applySuggestMode("off"),
      },
      {
        group: "终端与检索",
        title: "历史命令检索（内联面板）",
        shortcut: "Ctrl+R",
        keywords: "history search recent",
        run: () => openInlineHistory(),
      },
      {
        group: "终端与检索",
        title: "查找终端输出内容",
        shortcut: "Ctrl+F",
        keywords: "find search terminal output",
        run: () => toggleActivePaneSearch(true),
      },
      {
        group: "终端与检索",
        title: "清空当前终端画布",
        shortcut: "Ctrl+K",
        keywords: "clear terminal clean",
        run: () => pane && clearPaneOutput(pane),
      },
      {
        group: "终端与检索",
        title: "复制当前终端输出",
        shortcut: "",
        keywords: "copy output export transcript",
        run: () => {
          if (!pane) return;
          const snap = captureXtermBufferText(pane);
          if (snap) copyToClipboard(snap, "已复制当前终端输出");
        },
      },
    );

    if (pane) {
      items.unshift({
        group: "工作台",
        title: pane.richInputOpen ? "收起多行输入栏" : "打开多行输入栏",
        shortcut: formatShortcutHint("Ctrl+G"),
        keywords: "rich input multiline editor compose",
        run: () => toggleRichInput(pane),
      });
    }

    for (const p of state.profiles) {
      const isAgent = p.kind === "agent";
      items.push({
        group: "新建终端标签页",
        title: `新建 ${p.label}`,
        shortcut: "",
        keywords: `${isAgent ? "agy antigravity cli agent 反重力 " : ""}shell new tab ${p.id} ${p.label} ${p.command || ""}`,
        run: () => createTab({ profileId: p.id }),
      });
    }

    for (const conn of state.sshConnections) {
      items.push({
        group: "连接 SSH 主机",
        title: `SSH · ${conn.name || conn.host} (${conn.username}@${conn.host})`,
        shortcut: "",
        keywords: `ssh remote ${conn.name} ${conn.host}`,
        run: () => createTab({ sshConnectionId: conn.id }),
      });
    }

    for (const wf of state.workflows.slice(0, 30)) {
      items.push({
        group: "工作流",
        title: `${wf.name} — ${wf.command}`,
        shortcut: "",
        keywords: `workflow ${wf.name} ${wf.command} ${(wf.tags || []).join(" ")}`,
        run: () => {
          const p = activePane();
          if (!p) return;
          const params = TerminalBlocks.parseTemplateParams(wf.command);
          if (params.length) {
            expandWorkflow(wf.id);
            toggleWorkflowsDrawer(true);
          } else {
            insertTextIntoTerminal(p, wf.command);
          }
        },
      });
    }

    return items;
  }

  function openCommandPalette() {
    hideAllPaneSuggests();
    paletteOpen = true;
    paletteQuery = "";
    paletteIndex = 0;
    paletteFileItems = [];
    refreshWorkflows();
    const overlay = panel()?.querySelector("#tw-palette-overlay");
    if (!overlay) return;
    overlay.classList.remove("hidden");
    renderCommandPalette();
    overlay.querySelector("#tw-palette-input")?.focus();
  }

  function closeCommandPalette(refocus = true) {
    paletteOpen = false;
    const overlay = panel()?.querySelector("#tw-palette-overlay");
    if (overlay) {
      overlay.classList.add("hidden");
      overlay.replaceChildren();
    }
    if (refocus) {
      const pane = activePane();
      if (pane) focusPane(pane);
    }
  }

  function filterPaletteItems(query) {
    const all = buildPaletteItems();
    const q = String(query || "").trim().toLowerCase();
    if (!q) return all;
    const parts = q.split(/\s+/).filter(Boolean);
    return all.filter((item) => {
      const hay = `${item.title} ${item.group} ${item.keywords || ""}`.toLowerCase();
      return parts.every((part) => hay.includes(part));
    });
  }

  function renderPaletteRows(listEl) {
    const rows = document.createDocumentFragment();
    if (!paletteItems.length) rows.append(el("div", "没有匹配的命令或操作", "tw-empty-filter"));
    let lastGroup = "";
    paletteItems.forEach((item, idx) => {
      if (item.group !== lastGroup) rows.append(el("div", item.group, "tw-pal-group"));
      lastGroup = item.group;
      const row = el("button", null, "tw-pal-row" + (idx === paletteIndex ? " active" : ""));
      row.type = "button";
      row.dataset.palIdx = String(idx);
      row.append(highlight("span", item.title, paletteQuery, "tw-pal-title"));
      if (item.shortcut) row.append(el("kbd", formatShortcutHint(item.shortcut), "tw-pal-key"));
      rows.append(row);
    });
    listEl.replaceChildren(rows);
  }

  function renderCommandPalette() {
    const overlay = panel()?.querySelector("#tw-palette-overlay");
    if (!overlay) return;
    paletteItems = filterPaletteItems(paletteQuery);
    paletteIndex = Math.min(paletteIndex, Math.max(0, paletteItems.length - 1));

    const dialog = el("div", null, "tw-pal-dialog");
    const search = el("div", null, "tw-pal-search");
    const input = field("搜索终端命令、分屏、Shell、SSH 主机或工作流…", paletteQuery, "search");
    input.id = "tw-palette-input";
    search.append(staticIcon(ICONS.palette), input);
    const listEl = el("div", null, "tw-pal-list");
    listEl.id = "tw-pal-list";
    dialog.append(search, listEl);
    overlay.replaceChildren(dialog);
    renderPaletteRows(listEl);
    input.addEventListener("input", () => {
      paletteQuery = input.value;
      paletteItems = filterPaletteItems(paletteQuery);
      paletteIndex = 0;
      renderPaletteRows(listEl);
      searchPaletteFiles(paletteQuery, listEl);
    });
    input.addEventListener("keydown", (event) => {
      if (event.key === "Escape") { event.preventDefault(); closeCommandPalette(); return; }
      if (event.key === "ArrowDown" && paletteItems.length) {
        event.preventDefault();
        paletteIndex = (paletteIndex + 1) % paletteItems.length;
        syncPaletteSelection(listEl);
      } else if (event.key === "ArrowUp" && paletteItems.length) {
        event.preventDefault();
        paletteIndex = (paletteIndex - 1 + paletteItems.length) % paletteItems.length;
        syncPaletteSelection(listEl);
      } else if (event.key === "Enter" && paletteItems[paletteIndex]) {
        event.preventDefault();
        const chosen = paletteItems[paletteIndex];
        closeCommandPalette(false);
        chosen.run();
      }
    });
    overlay.onclick = (event) => {
      if (event.target === overlay) { closeCommandPalette(); return; }
      const row = event.target.closest("[data-pal-idx]");
      if (row) {
        const chosen = paletteItems[Number(row.dataset.palIdx)];
        if (chosen) {
          closeCommandPalette(false);
          chosen.run();
        }
      }
    };
  }

  function syncPaletteSelection(listEl) {
    listEl.querySelectorAll("[data-pal-idx]").forEach((row) => {
      const active = Number(row.dataset.palIdx) === paletteIndex;
      row.classList.toggle("active", active);
      if (active) row.scrollIntoView({ block: "nearest" });
    });
  }

  // ---------------------------------------------------------------------------
  // 内联锚定历史面板（Ctrl+R，借鉴 Warp app/src/terminal/input/inline_history/）
  // ---------------------------------------------------------------------------

  function openInlineHistory(targetPane = activePane()) {
    if (!targetPane) return;
    hideAllPaneSuggests();
    if (historyPaneId && historyPaneId !== targetPane.id) closeInlineHistory(false);
    historyPaneId = targetPane.id;
    historyQuery = "";
    historyIndex = 0;
    const box = targetPane.el.querySelector("[data-pane-inline-hist]");
    if (!box) return;
    box.classList.remove("hidden");
    renderInlineHistory(targetPane);
    box.querySelector("[data-ih-input]")?.focus();
    fetchHistoryItems(targetPane, "");
  }

  function closeInlineHistory(refocus = true) {
    if (!historyPaneId) return;
    const pane = panes.get(historyPaneId);
    historyPaneId = null;
    historySeq += 1;
    if (pane) {
      const box = pane.el.querySelector("[data-pane-inline-hist]");
      if (box) {
        box.classList.add("hidden");
        box.replaceChildren();
      }
      if (refocus) focusPane(pane);
    }
  }

  async function fetchHistoryItems(pane, query) {
    const seq = ++historySeq;
    const box = pane.el.querySelector("[data-pane-inline-hist]");
    historyItems = [];
    box.querySelector("[data-ih-list]").textContent = "正在检索…";
    box.querySelector("[data-ih-preview]").textContent = "";
    const merged = [];
    const seen = new Set();
    const q = String(query || "").trim().toLowerCase();
    const parts = q ? q.split(/\s+/).filter(Boolean) : [];
    const push = (cmd, count = 1, meta = {}) => {
      const clean = String(cmd || "").trim();
      if (!clean || seen.has(clean)) return;
      if (parts.length && !parts.every((p) => clean.toLowerCase().includes(p))) return;
      seen.add(clean);
      merged.push({ command: clean, count, ...meta });
    };
    for (const blk of [...pane.stream.blocks].reverse()) {
      if (!blk.isBanner && blk.command) {
        push(blk.command, 1, { cwd: blk.cwd, exitCode: blk.exitCode, ts: blk.startedAt });
      }
    }
    for (const cmd of pane.localHistory || []) push(cmd, 1);
    if (pane.kind === "local" && state.api && typeof state.api.terminalHistory === "function") {
      try {
        const res = await state.api.terminalHistory(pane.sessionId, {
          histfile: pane.stream.histfile,
          query: parts.length === 1 ? q : "",
          limit: 120,
        });
        if (res && res.ok && Array.isArray(res.items)) {
          for (const item of res.items) push(item.command, item.count);
        }
      } catch {
        // 忽略
      }
    }
    if (seq !== historySeq || historyPaneId !== pane.id) return;
    historyItems = merged.slice(0, 80);
    renderInlineHistoryRows(box);
  }

  function renderInlineHistoryRows(box) {
    const listEl = box.querySelector("[data-ih-list]");
    const previewEl = box.querySelector("[data-ih-preview]");
    if (!listEl) return;
    if (!historyItems.length) {
      listEl.replaceChildren(el("div", "没有匹配的历史命令", "tw-empty-filter"));
      if (previewEl) previewEl.textContent = "";
      return;
    }
    listEl.replaceChildren(...historyItems.map((item, idx) => {
      const row = el("button", null, "tw-hist-row" + (idx === historyIndex ? " active" : ""));
      row.type = "button";
      row.dataset.histIdx = String(idx);
      const meta = el("span", null, "tw-ih-meta");
      if (item.exitCode != null) meta.append(item.exitCode === 0 ? el("span", "✓", "tw-ih-exit ok")
        : el("span", "✗ " + item.exitCode, "tw-ih-exit err"));
      if (item.count > 1) meta.append(el("span", item.count + "×", "tw-hist-cnt"));
      row.append(highlight("code", item.command, historyQuery), meta);
      return row;
    }));
    const active = historyItems[historyIndex];
    if (previewEl) previewEl.textContent = active ? active.command : "";
  }

  function renderInlineHistory(pane) {
    const box = pane.el.querySelector("[data-pane-inline-hist]");
    if (!box) return;
    const search = el("div", null, "tw-hist-search");
    const input = field("搜索命令历史（支持多词模糊匹配 · Enter 填入 · Shift+Enter 运行 · Esc 关闭）", historyQuery, "search");
    input.dataset.ihInput = "";
    search.append(staticIcon(ICONS.history), input);
    const items = el("div", null, "tw-hist-list");
    items.dataset.ihList = "";
    const preview = el("div", null, "tw-ih-preview");
    preview.dataset.ihPreview = "";
    box.replaceChildren(search, items, preview);
    input.addEventListener("input", () => {
      historyQuery = input.value;
      historyIndex = 0;
      fetchHistoryItems(pane, historyQuery);
    });
    input.addEventListener("keydown", (event) => {
      if (event.isComposing) return;
      if (event.key === "Escape") { event.preventDefault(); closeInlineHistory(true); return; }
      if (event.key === "ArrowDown" && historyItems.length) {
        event.preventDefault();
        historyIndex = (historyIndex + 1) % historyItems.length;
        syncInlineHistorySelection(box);
      } else if (event.key === "ArrowUp" && historyItems.length) {
        event.preventDefault();
        historyIndex = (historyIndex - 1 + historyItems.length) % historyItems.length;
        syncInlineHistorySelection(box);
      } else if (event.key === "Enter" && historyItems[historyIndex]) {
        event.preventDefault();
        const cmd = historyItems[historyIndex].command;
        closeInlineHistory(false);
        if (event.shiftKey) executeShellCommand(pane, cmd);
        else insertTextIntoTerminal(pane, cmd);
      }
    });
    box.onclick = (event) => {
      const row = event.target.closest("[data-hist-idx]");
      if (!row) return;
      const item = historyItems[Number(row.dataset.histIdx)];
      if (!item) return;
      closeInlineHistory(false);
      if (event.shiftKey) executeShellCommand(pane, item.command);
      else insertTextIntoTerminal(pane, item.command);
    };
  }

  function syncInlineHistorySelection(box) {
    box.querySelectorAll("[data-hist-idx]").forEach((row, idx) => {
      row.classList.toggle("active", idx === historyIndex);
      if (idx === historyIndex) row.scrollIntoView({ block: "nearest" });
    });
    const previewEl = box.querySelector("[data-ih-preview]");
    if (previewEl) previewEl.textContent = historyItems[historyIndex]?.command || "";
  }

  async function searchPaletteFiles(query, listEl) {
    const q = String(query || "").trim();
    const seq = ++paletteFileSeq;
    if (!q || q.length < 2 || !state.api || typeof state.api.searchWorkspaceEntries !== "function") {
      paletteFileItems = [];
      return;
    }
    const pane = activePane();
    const cwd = pane?.stream?.cwd || currentProjectCwd();
    if (!cwd) return;
    try {
      const res = await state.api.searchWorkspaceEntries(cwd, q, "file");
      if (seq !== paletteFileSeq || !paletteOpen) return;
      const entries = (res && res.ok && Array.isArray(res.entries)) ? res.entries.slice(0, 12) : [];
      paletteFileItems = entries.map((entry) => {
        const rel = entry.relative || entry.relPath || entry.path || entry.name || "";
        const full = entry.path || rel;
        return {
          group: "项目文件",
          title: rel,
          shortcut: "打开预览",
          keywords: `file ${rel}`,
          run: () => openFileInDrawer(full, null, cwd),
        };
      });
      paletteItems = filterPaletteItems(paletteQuery);
      paletteIndex = Math.min(paletteIndex, Math.max(0, paletteItems.length - 1));
      if (listEl && listEl.isConnected) renderPaletteRows(listEl);
    } catch {
      // 忽略
    }
  }


  return { openCommandPalette, closeCommandPalette, openInlineHistory, closeInlineHistory,
    get paletteOpen() { return paletteOpen; }, get historyPaneId() { return historyPaneId; } };
}
