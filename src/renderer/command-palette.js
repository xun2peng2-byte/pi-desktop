"use strict";

// ---------------------------------------------------------------------------
// 命令面板（Ctrl+K / ⌘K）：一个输入框直达全部入口——新建、面板、内核、设置、
// 项目与最近会话。命令只调用现有入口（按钮 / 公开函数），不复制业务逻辑。
// ---------------------------------------------------------------------------

const CommandPalette = (() => {
  const MAX_SESSIONS = 8;
  const SUBSTRING_SCORE = 5000; // score() 对连续子串命中给出的下限，子序列得分远低于它
  let overlay = null;
  let input = null;
  let list = null;
  let items = [];
  let activeIndex = 0;
  let previousFocus = null;
  let openCache = null;
  let paletteTools, fileTimer;
  let usage = {};
  try { usage = JSON.parse(localStorage.getItem("piDesktop.paletteUsage") || "{}") || {}; } catch { /* 无本地缓存 */ }
  const weight = row => paletteTools?.weight(row, usage, Date.now()) || 0;

  function queryFiles() {
    const snapshot = openCache;
    const query = input.value.trim();
    clearTimeout(fileTimer);
    snapshot.files = [];
    if (!query || !state.cwd) return;
    fileTimer = setTimeout(async () => {
      const result = await api.searchWorkspaceEntries(state.cwd, query, "file").catch(() => null);
      if (snapshot !== openCache || input.value.trim() !== query || !result?.ok) return;
      snapshot.files = result.entries.map(entry => prepRow({ group: "文件", label: entry.label, detail: entry.description,
        keys: entry.description, run: () => WorkspaceTabs.openEditorTab({ path: entry.target, cwd: entry.cwd }) }));
      render();
    }, 120);
  }

  async function resources(snapshot) {
    const mod = await import("./workbench/palette.mjs");
    paletteTools = mod;
    if (snapshot !== openCache) return;
    const groups = mod.sources({ api, cwd: state.cwd, tabs: WorkspaceTabs, confirm: confirmDialog, report: toast,
      refresh: () => document.getElementById("gp-refresh")?.click(),
      database: async source => {
        WorkspaceTabs.newDbTab();
        const panel = window.DbPanel.load ? await window.DbPanel.load() : window.DbPanel;
        await panel.reveal({ source });
      },
    });
    for (const group of groups) group.then(rows => {
      if (snapshot !== openCache) return;
      snapshot.extra.push(...rows.map(prepRow));
      render();
    }).catch(() => {});
    render();
  }

  async function applyPermission(type, mode) {
    const file = state.activeFile;
    const sessionId = state.session?.sessionId;
    const high = ["auto", "danger-full-access"].includes(mode);
    if (high && !await confirmDialog({ title: "确认提高会话权限？", message: "此模式可能允许直接修改文件、运行命令或联网。", danger: true, okText: "允许" })) return;
    if (file !== state.activeFile) return;
    const result = await api.command({ type, mode, sessionId, confirmed: high, __sessionFile: file });
    if (!result?.success) throw new Error(result?.error || "切换失败");
    if (file !== state.activeFile) return;
    if (type === "set_acp_mode") state.session.acpMode = result.data.effectiveMode || result.data.mode;
    else state.session.permissionMode = result.data.permissionMode;
    updateCodexPermissions();
    toast("已调整会话权限 " + mode);
  }

  const click = (id) => () => document.getElementById(id)?.click();
  const prepRow = (row) => ({
    ...row,
    _label: (row.label || "").toLowerCase(),
    _keys: (row.keys || "").toLowerCase(),
    _detail: (row.detail || "").toLowerCase(),
  });

  function staticCommands() {
    const commands = [
      { group: "Git", label: "Git 储藏列表", keys: "stash apply pop drop", run: () => openGitHistory() },
      { group: "面板", label: "项目全文搜索与替换", keys: "find replace search", kbd: "Ctrl+Shift+H", run: async () => {
        WorkspaceTabs.openEditorTab({ cwd: state.cwd });
        const panel = window.EditorPanel.load ? await window.EditorPanel.load() : window.EditorPanel;
        return panel.projectSearch();
      } },
      { group: "面板", label: "自动化 · 定时任务与 Hooks", keys: "cron hooks automation zidong", run: async () =>
        (await import("./workbench/automation.mjs")).automation({ api, cwd: state.cwd }) },
      { group: "面板", label: "协作任务与蜂群", keys: "workers swarm agents verifier", when: () => !!state.activeFile, run: async () =>
        (await import("./workbench/automation.mjs")).agents({ api, file: state.activeFile }) },
      { group: "操作", label: "工作区检查点 · 时间线与撤销回退", keys: "checkpoint diff rollback undo huigun", run: () => openCheckpointTimeline(), when: () => !!state.activeFile },
      { group: "操作", label: "新建会话", keys: "new session xinjian", kbd: "Ctrl+N", run: () => (els.btnNewChat || els.btnNewSession).click() },
      { group: "操作", label: "浏览会话分支", keys: "branch tree history fenzhi lishi", run: () => openSessionBranches(), when: () => !!state.activeFile && typeof openSessionBranches === "function" },
      {
        group: "操作", label: "在新工作树中新建会话", keys: "worktree branch parallel gongzuoshu fenzhi bingxing",
        run: () => Worktrees.createSession(state.cwd), when: () => !!window.Worktrees && !!state.cwd && !isEmptyProjectCwd(state.cwd),
      },
      { group: "操作", label: "添加项目文件夹", keys: "add project folder tianjia", run: () => els.btnAddProject.click() },
      { group: "操作", label: state.sidebarCollapsed ? "展开侧边栏" : "折叠侧边栏", keys: "sidebar cebianlan", kbd: "Ctrl+B", run: () => setSidebarCollapsed(!state.sidebarCollapsed) },
      { group: "操作", label: "搜索会话列表", keys: "search sessions sousuo", kbd: "Ctrl+Shift+F", run: focusSessionSearch },
      {
        group: "操作",
        label: state.activeFile && state.archived?.has(state.activeFile) ? "取消归档当前会话" : "归档当前会话",
        detail: "隐藏会话但保留历史记录，随时可在筛选菜单「只看已归档」中恢复",
        keys: "archive unarchive guidang 归档 取消归档 收纳",
        kbd: "Ctrl+Alt+A",
        run: () => archiveActiveSession(),
        when: () => !!state.activeFile && !String(state.activeFile).startsWith("ephemeral-"),
      },
      {
        group: "操作",
        label: state.activeFile && state.pinned?.has(state.activeFile) ? "取消置顶当前会话" : "置顶当前会话",
        keys: "pin unpin zhiding guding 置顶 固定 取消置顶 取消固定",
        kbd: "Ctrl+Alt+P",
        run: () => togglePinActiveSession(),
        when: () => !!state.activeFile && !String(state.activeFile).startsWith("ephemeral-"),
      },
      {
        group: "操作",
        label: state.sessionArchivedOnly ? "退出已归档会话视图" : "查看已归档会话",
        keys: "archived sessions guidang 已归档 归档列表",
        run: () => setSessionArchivedOnly(!state.sessionArchivedOnly),
      },
      {
        group: "操作",
        label: state.sidebarGroupByProject === false ? "按项目分组显示会话" : "按时间平铺显示最近会话",
        keys: "group project flat recent fenzu pingpu 按项目分组 平铺",
        run: () => setSidebarGroupByProject(state.sidebarGroupByProject === false),
      },
      { group: "操作", label: "导出会话为 HTML", keys: "export html daochu", run: () => exportSessionHtml(), when: () => typeof sessionHasHistory === "function" && sessionHasHistory() },
      { group: "操作", label: "导出会话为 Markdown", keys: "export markdown md daochu", run: () => exportSessionMarkdown(), when: () => typeof sessionHasHistory === "function" && sessionHasHistory() },
      { group: "操作", label: "切换模型 / 推理等级", keys: "model provider thinking moxing gongyingshang tuili", run: () => setTimeout(openModelPicker, 0) }, // 等本次点击冒泡完，免得被「点外面收起」立刻关掉
      { group: "操作", label: "打开会话审阅栏", keys: "inspector review shenyue", run: click("btn-inspector"), when: () => !!state.activeFile },
      {
        group: "操作", label: window.PlanMode && PlanMode.isOn() ? "关闭计划模式" : "开启计划模式（先出方案再动手）", keys: "plan mode jihua fangan",
        run: () => PlanMode.toggle(), when: () => !!window.PlanMode && !document.getElementById("plan-mode-toggle")?.classList.contains("hidden"),
      },
      {
        group: "操作",
        label: state.session?.swarmMode ? "关闭蜂群模式（Antigravity 多代理）" : "开启蜂群模式（Antigravity 多代理）",
        detail: "多代理并行协作，额度消耗较高；与 Plan 模式同时开启时仅做只读调研",
        keys: "swarm mode antigravity acp multi agent fengqun duodaili 蜂群 多代理",
        run: () => toggleAcpSwarmMode(),
        when: () => typeof activeKernel === "function" && activeKernel() === "antigravity-acp" && !!state.activeFile,
      },
      {
        group: "操作", label: "压缩上下文", keys: "compact context yasuo",
        run: () => window.piDesktop.command({ type: "compact" }),
        when: () => state.connected && state.activeMsgCount > 0 && !state.isStreaming,
      },
      { group: "面板", label: "Git 管理", keys: "git", kbd: "Ctrl+G", run: () => WorkspaceTabs.showPanel("git") },
      {
        group: "操作", label: "克隆 Git 仓库…", keys: "git clone repository kelong cangku",
        // Git 面板按需加载：加载前 window.GitPanel 是带 load() 的代理，加载后被真实模块替换
        run: () => Promise.resolve(typeof GitPanel.load === "function" ? GitPanel.load() : GitPanel)
          .then((panel) => panel.cloneRepository())
          .catch((error) => toast(`打开克隆对话框失败：${(error && error.message) || error}`, "error")),
      },
      { group: "面板", label: "数据库", keys: "database db sql shujuku", kbd: "Ctrl+Shift+D", run: () => WorkspaceTabs.showPanel("db") },
      { group: "面板", label: "SSH 工作区", keys: "ssh sftp terminal remote server yuancheng fuwuqi zhongduan", run: () => WorkspaceTabs.showPanel("ssh") },
      { group: "面板", label: "Token 用量看板", keys: "usage token cost yongliang", run: () => WorkspaceTabs.showPanel("usage") },
      { group: "面板", label: "Artifacts", keys: "artifacts artifact gallery chengpin yemian", run: () => WorkspaceTabs.showPanel("artifacts") },
      { group: "面板", label: "终端模式（Warp 风格）", keys: "warp terminal workspace blocks split workflows zhongduan moshi", kbd: "Ctrl+Shift+`", run: () => WorkspaceTabs.showPanel("terminal") },
      { group: "面板", label: "内置编辑器", keys: "editor ide code bianjiqi neizhi", kbd: "Ctrl+Shift+E", run: () => WorkspaceTabs.openEditor() },
      { group: "操作", label: "在 Winc 外部编辑器中打开", keys: "winc external editor waibu dakai", run: () => WorkspaceTabs.openExternalWinc() },
      { group: "面板", label: "快捷终端抽屉", keys: "terminal shell zhongduan", kbd: "Ctrl+`", run: () => toggleTerminalPanel() },
      { group: "面板", label: "通知中心", keys: "notifications tongzhi", run: click("btn-notifications") },
      { group: "面板", label: "SSH 连接", keys: "ssh remote", run: click("btn-ssh") },
      { group: "设置", label: "常规设置", keys: "settings preferences shezhi", run: () => openGeneralSettings() },
      { group: "设置", label: "多端同步", keys: "sync account devices tongbu 账号 密钥 设备", run: () => openGeneralSettings("sync") },
      {
        group: "设置",
        label: state.autoPin ? "关闭发送消息时自动置顶会话" : "开启发送消息时自动置顶会话",
        detail: "发送消息时自动置顶会话；可按需取消置顶，保持置顶列表精简",
        keys: "auto pin zidong zhiding guding 自动固定 自动置顶 固定会话 置顶会话",
        run: () => setAutoPin(!state.autoPin),
      },
      { group: "设置", label: "主题与外观", keys: "theme appearance wallpaper zhuti", run: click("btn-theme") },
      { group: "设置", label: "供应商与模型", keys: "provider model api key gongyingshang", run: click("btn-provider-manager") },
      { group: "设置", label: "扩展与插件", keys: "extensions plugins skills kuozhan", run: click("btn-extensions") },
      { group: "设置", label: "远程连接与设备", keys: "remote mobile phone shouji codex 远程控制 手机", run: click("btn-remote-control") },
      { group: "设置", label: "会话存储与备份", keys: "session manager backup zip beifen", run: click("btn-session-manager") },
      { group: "设置", label: "快捷键速查", keys: "shortcuts keyboard kuaijiejian", kbd: "Ctrl+/", run: () => openShortcutsDialog() },
      { group: "设置", label: "关于与更新", keys: "about update version guanyu", run: click("btn-about") },
      { group: "设置", label: "Bug 反馈与功能建议", keys: "feedback bug feature suggestion issue fankui jianyi wenti", run: () => window.openFeedbackDialog() },
      { group: "设置", label: "重启应用", keys: "restart relaunch chongqi", run: () => requestAppRelaunch() },
    ];
    for (const [mode, label] of Object.entries(CHAT_KERNEL_LABELS)) {
      commands.push({ group: "内核", label: "切换内核 · " + label, keys: "kernel " + mode, run: () => chooseKernelMode(mode) });
    }
    const codex = state.session?.backend === "codex";
    const modes = codex ? ["read-only", "workspace-write", "danger-full-access"].map(id => ({ id, name: id })) : state.session?.acpModes;
    if (state.fullAccess) commands.push({ group: "权限", label: "管理完全权限", keys: "permission", run: () => openGeneralSettings("workspace") });
    else for (const mode of modes || []) {
      commands.push({ group: "权限", label: "会话权限 · " + mode.name, keys: "permission " + mode.id, run: () =>
        applyPermission(codex ? "set_codex_permission" : "set_acp_mode", mode.id) });
    }
    const transcriptMode = PiTranscriptView.getMode();
    for (const mode of PiTranscriptView.MODES) {
      commands.push({
        group: "设置",
        label: `工作步骤展示：${PiTranscriptView.MODE_LABELS[mode]}`,
        keys: `transcript view work details ${mode} gongzuo buzhou zhanshi`,
        detail: PiTranscriptView.MODE_DESCRIPTIONS[mode],
        run: () => PiTranscriptView.setMode(mode),
        when: () => mode !== transcriptMode,
      });
    }
    return commands.filter((command) => !command.when || command.when());
  }

  function dynamicCommands() {
    const projects = state.projects.map((cwd) => ({
      group: "项目",
      label: projectName(cwd),
      hint: cwd === state.cwd ? "当前" : "",
      detail: cwd,
      keys: cwd,
      run: () => switchProject(cwd),
    }));
    // 侧栏数据本身按最近活动排列。保留同组内的顺序，把归档排在普通会话之后。
    const sessions = [], archived = [];
    for (const session of state.sessions) {
      (state.archived.has(session.file) ? archived : sessions).push(session);
    }
    return { projects, sessions: sessions.concat(archived) };
  }

  function sessionCommand(session) {
    const archived = state.archived.has(session.file);
    return {
      group: "会话",
      label: session.title || "未命名会话",
      detail: session.cwd && !isEmptyProjectCwd(session.cwd) ? projectName(session.cwd) : "无项目",
      hint: session.file === state.activeFile ? "当前" : (archived ? "已归档" : ""),
      keys: (session.cwd || "") + (archived ? " archived guidang 已归档" : ""),
      run: () => WorkspaceTabs.openSession(session.file),
    };
  }

  /** 子序列匹配打分：连续命中、词首命中加分；不匹配返回 -1 */
  function scoreLower(haystack, query, substringOnly = false) {
    if (!haystack) return -1;
    const index = haystack.indexOf(query);
    if (index >= 0) return Math.max(SUBSTRING_SCORE, 10000 - index * 2 - (haystack.length - query.length) * 0.1);
    if (substringOnly) return -1;
    let position = -1;
    let total = 0;
    for (const char of query) {
      const next = haystack.indexOf(char, position + 1);
      if (next < 0) return -1;
      total += next === position + 1 ? 6 : 1;
      position = next;
    }
    return total;
  }

  function score(text, query) {
    return scoreLower(String(text || "").toLowerCase(), query);
  }

  /** 按分数排序；substringOnly 时只接受连续子串（长标题做子序列匹配几乎全中） */
  function ranked(rows, q, substringOnly, limit = Infinity) {
    const matched = [];
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const s0 = scoreLower(row._label, q, substringOnly);
      const s1 = scoreLower(row._keys, q, substringOnly);
      const s2 = scoreLower(row._detail, q, substringOnly);
      // 标题命中优先，其次关键词，再次附加说明
      let value = Math.max(s0, s1 >= 0 ? s1 - 500 : -1, s2 >= 0 ? s2 - 800 : -1);
      if (value < 0) continue;
      value += row.session ? 0 : weight(row);
      if (limit === Infinity) matched.push({ row, value });
      else {
        // 会话只展示前八名，分数相同保留最近活动的优先级。
        if (matched.length === limit && value <= matched[limit - 1].value) continue;
        let at = matched.length;
        while (at && matched[at - 1].value < value) at--;
        matched.splice(at, 0, { row, value });
        if (matched.length > limit) matched.pop();
      }
    }
    if (limit === Infinity) matched.sort((a, b) => b.value - a.value);
    return matched.map((entry) => entry.row);
  }

  /** 保持分组连续：分组按其最佳结果出现的先后排列，组内保留得分顺序 */
  function groupInOrder(rows) {
    const groups = new Map();
    for (const row of rows) {
      if (!groups.has(row.group)) groups.set(row.group, []);
      groups.get(row.group).push(row);
    }
    return [...groups.values()].flat();
  }

  function buildOpenCache() {
    const commands = staticCommands().map(prepRow);
    const { projects, sessions } = dynamicCommands();
    return {
      commands,
      extra: [...new Map([...(state.commands || []), { name: "plan" }, { name: "compact" }, { name: "side" }].map(c => [c.name, c])).values()]
        .filter(c => c.name).map(c => prepRow({ group: c.source === "skill" ? "Skills" : "斜杠命令",
          label: "/" + c.name, detail: c.description || "", keys: c.name + " slash", run: () => {
            WorkspaceTabs.activateCurrentSession();
            const existing = els.input.value;
            els.input.setRangeText("/" + c.name + " ", 0, 0, "end");
            els.input.dispatchEvent(new Event("input", { bubbles: true }));
            if (existing) els.input.selectionStart = els.input.selectionEnd = els.input.value.length;
            els.input.focus();
          } })),
      files: [],
      projects: projects.map(prepRow),
      sessions,
    };
  }

  // 搜索索引只存比较所需的字符串，同一工作区的名称和路径只计算一次。
  // 命中后再创建用于显示与执行的命令对象。
  function indexSessions(sessions) {
    const projects = new Map();
    return sessions.map(session => {
      const cwd = session.cwd || "";
      let project = projects.get(cwd);
      if (!project) {
        const keys = cwd.toLowerCase();
        const detail = cwd && !isEmptyProjectCwd(cwd) ? projectName(cwd).toLowerCase() : "无项目";
        project = { keys, archived: keys + " archived guidang 已归档", detail };
        projects.set(cwd, project);
      }
      return { session, _label: (session.title || "未命名会话").toLowerCase(),
        _keys: state.archived.has(session.file) ? project.archived : project.keys, _detail: project.detail };
    });
  }

  function filtered(query) {
    const q = query.trim().toLowerCase();
    const snapshot = openCache || buildOpenCache();
    const { commands, projects, sessions } = snapshot;
    if (!q) {
      const frequent = [...commands, ...snapshot.extra, ...projects, ...sessions.slice(0, 40).map(sessionCommand)]
        .map(row => ({ row, weight: weight(row) })).filter(item => item.weight > 0).sort((a, b) => b.weight - a.weight).slice(0, 6).map(item => item.row);
      const seen = new Set(frequent.map(row => row.label));
      return [...frequent, ...[...commands, ...sessions.slice(0, 5).map(sessionCommand)].filter(row => !seen.has(row.label))];
    }
    snapshot.searchRows ||= indexSessions(sessions);
    return [
      ...groupInOrder(ranked([...commands, ...snapshot.extra, ...snapshot.files], q, false, 100)),
      ...ranked(projects, q, true),
      ...ranked(snapshot.searchRows, q, true, MAX_SESSIONS).map(row => sessionCommand(row.session)),
    ];
  }

  function render() {
    items = filtered(input.value);
    if (activeIndex >= items.length) activeIndex = Math.max(0, items.length - 1);
    if (!items.length) {
      const empty = document.createElement("div");
      empty.className = "command-palette-empty";
      empty.textContent = "没有匹配的命令、文件或会话";
      list.replaceChildren(empty);
      input.removeAttribute("aria-activedescendant");
      return;
    }
    let lastGroup = "";
    const fragment = document.createDocumentFragment();
    const node = (tag, cls, value) => {
      const el = document.createElement(tag);
      el.className = "command-palette-" + cls;
      if (value) el.textContent = value;
      return el;
    };
    items.forEach((item, index) => {
      if (lastGroup !== item.group) fragment.append(node("div", "group", item.group));
      lastGroup = item.group;
      const row = node("div", "item" + (index === activeIndex ? " active" : ""));
      row.setAttribute("role", "option");
      row.setAttribute("aria-selected", String(index === activeIndex));
      row.id = "command-palette-item-" + index;
      row.dataset.index = index;
      row.append(node("span", "label", item.label));
      if (item.detail) row.append(node("span", "detail", item.detail));
      if (item.hint) row.append(node("span", "hint", item.hint));
      if (item.kbd) row.append(node("span", "kbd", PiPlatform.shortcut(item.kbd)));
      fragment.append(row);
    });
    list.replaceChildren(fragment);
    input.setAttribute("aria-activedescendant", `command-palette-item-${activeIndex}`);
  }

  function setActive(index) {
    if (!items.length) return;
    const prevIndex = activeIndex;
    activeIndex = (index + items.length) % items.length;
    if (prevIndex !== activeIndex) {
      const prevRow = document.getElementById(`command-palette-item-${prevIndex}`);
      if (prevRow) {
        prevRow.classList.remove("active");
        prevRow.setAttribute("aria-selected", "false");
      }
    }
    const nextRow = document.getElementById(`command-palette-item-${activeIndex}`);
    if (nextRow) {
      nextRow.classList.add("active");
      nextRow.setAttribute("aria-selected", "true");
      nextRow.scrollIntoView({ block: "nearest" });
    }
    input.setAttribute("aria-activedescendant", `command-palette-item-${activeIndex}`);
  }

  function execute(index) {
    const item = items[index];
    if (!item) return;
    close(false);
    if (paletteTools) {
      usage = paletteTools.remember(item, usage, Date.now());
      try { localStorage.setItem("piDesktop.paletteUsage", JSON.stringify(usage)); } catch { /* 存储已满 */ }
    }
    Promise.resolve()
      .then(() => item.run())
      .catch((error) => toast(`执行「${item.label}」失败：${errorText(error)}`, "error"));
  }

  function ensure() {
    if (overlay) return;
    overlay = document.createElement("div");
    overlay.id = "command-palette-overlay";
    overlay.className = "modal-overlay command-palette-overlay hidden";
    overlay.innerHTML =
      '<div class="command-palette" role="dialog" aria-modal="true" aria-label="命令面板">' +
      '<div class="command-palette-search"><svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="7" cy="7" r="4.2"/><path d="M10.2 10.2l3.3 3.3" stroke-linecap="round"/></svg>' +
      '<input id="command-palette-input" type="text" placeholder="搜索命令、文件、分支、主机或会话…" spellcheck="false" autocomplete="off" role="combobox" aria-expanded="true" aria-controls="command-palette-list" aria-autocomplete="list" /></div>' +
      '<div id="command-palette-list" class="command-palette-list" role="listbox" aria-label="命令"></div>' +
      '<div class="command-palette-foot"><span>↑↓ 选择</span><span>↩ 执行</span><span>Esc 关闭</span></div>' +
      "</div>";
    document.body.appendChild(overlay);
    input = overlay.querySelector("#command-palette-input");
    list = overlay.querySelector("#command-palette-list");
    input.addEventListener("input", event => {
      if (event.isComposing || !openCache) return;
      queryFiles();
      activeIndex = 0;
      render();
    });
    input.addEventListener("keydown", (event) => {
      if (PiPlatform.isImeKey(event)) return;
      if (event.key === "ArrowDown") { event.preventDefault(); setActive(activeIndex + 1); }
      else if (event.key === "ArrowUp") { event.preventDefault(); setActive(activeIndex - 1); }
      else if (event.key === "Enter") { event.preventDefault(); execute(activeIndex); }
    });
    overlay.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && !PiPlatform.isImeKey(event)) { event.preventDefault(); event.stopPropagation(); close(); }
    });
    overlay.addEventListener("mousedown", (event) => { if (event.target === overlay) close(); });
    list.addEventListener("mousemove", (event) => {
      const row = event.target.closest(".command-palette-item");
      if (row && Number(row.dataset.index) !== activeIndex) setActive(Number(row.dataset.index));
    });
    list.addEventListener("click", (event) => {
      const row = event.target.closest(".command-palette-item");
      if (row) execute(Number(row.dataset.index));
    });
  }

  function isOpen() {
    return !!overlay && !overlay.classList.contains("hidden");
  }

  function open() {
    ensure();
    if (isOpen()) return;
    previousFocus = document.activeElement;
    closeAllPopovers();
    openCache = buildOpenCache();
    resources(openCache).catch(error => toast(error.message, "error"));
    input.value = "";
    activeIndex = 0;
    render();
    overlay.classList.remove("hidden");
    input.focus();
  }

  function close(restoreFocus = true) {
    if (!isOpen()) return;
    overlay.classList.add("hidden");
    clearTimeout(fileTimer);
    openCache = null;
    items = [];
    list.replaceChildren();
    if (restoreFocus && previousFocus && document.contains(previousFocus)) previousFocus.focus();
    previousFocus = null;
  }

  document.getElementById("btn-command-palette")?.addEventListener("click", open);

  return { open, close, isOpen, score };
})();
