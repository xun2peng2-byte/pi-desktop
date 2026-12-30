"use strict";

const GeneralSettings = (() => {
  let overlay;
  let info;
  let busy = false;
  let previousFocus;
  let selectedPage = "workspace";
  let returnObserver;
  let saving = Promise.resolve();
  let closing = false;
  let pageTabs = [];
  let lastRenderSig = "";
  let openSeq = 0;
  // 每组字段独立自动保存：一组校验失败（如目录无效）不影响其他组。
  const SAVE_GROUPS = {
    directory: { emptyProjectCwd: "directory" },
    opener: { defaultFileOpener: "opener", customFileOpener: "custom" },
    terminal: { reviewModel: "review-model", terminalSuggest: "terminal-suggest", terminalAiModel: "terminal-ai-model", terminalAiThinking: "terminal-ai-thinking", terminalTitleModel: "terminal-title-model" },
    genui: { intelligentUi: "intelligent-ui" },
    environment: { agentEnvironment: "environment", wslDistribution: "distribution" },
  };
  const field = (id) => overlay.querySelector(`#general-${id}`);
  const select = (id, value, options, label, disabled = false) => UiSelect.markup({
    inputId: `general-${id}`, value, options, ariaLabel: label, disabled,
  });

  function ensureOverlay() {
    if (overlay) return;
    overlay = document.getElementById("general-settings-overlay");
    UiSelect.bind(overlay);
    field("close").onclick = close;
    overlay.addEventListener("click", (event) => {
      const action = event.target.closest("[data-general-panel]");
      if (!action) return;
      // Reuse feature entry points while keeping only one settings dialog visible.
      event.preventDefault();
      event.stopImmediatePropagation();
      openPanel(action.dataset.generalPanel, action);
    }, true);
    pageTabs = [...overlay.querySelectorAll("[data-general-page]")];
    pageTabs.forEach((tab) => {
      tab.addEventListener("click", () => selectPage(tab.dataset.generalPage));
      tab.addEventListener("keydown", (event) => {
        const index = pageTabs.indexOf(tab);
        const forward = event.key === "ArrowDown" || event.key === "ArrowRight";
        const backward = event.key === "ArrowUp" || event.key === "ArrowLeft";
        const next = forward ? (index + 1) % pageTabs.length : backward ? (index + pageTabs.length - 1) % pageTabs.length : event.key === "Home" ? 0 : event.key === "End" ? pageTabs.length - 1 : -1;
        if (next < 0) return;
        event.preventDefault();
        selectPage(pageTabs[next].dataset.generalPage);
        pageTabs[next].focus();
      });
    });
    renderTranscriptView();
    PiTranscriptView.subscribe(renderTranscriptView);
    renderBusyEnter();
    SendMode.subscribe(renderBusyEnter);
    window.addEventListener("pi:full-access", () => renderFullAccess());
    overlay.addEventListener("click", (event) => { if (event.target === overlay) close(); });
    document.addEventListener("keydown", (event) => {
      if (event.defaultPrevented || !overlay || overlay.classList.contains("hidden")) return;
      if (event.key === "Escape") {
        // 如果顶层有确认弹窗等，不抢消费
        const topOther = [...document.querySelectorAll(".modal-overlay")].some((el) => el !== overlay && !el.hidden && !el.classList.contains("hidden"));
        if (topOther) return;
        event.preventDefault();
        event.stopPropagation();
        close();
      }
    });
    // Tab 焦点陷阱由 PiFocusTrap 统一处理（所有 .modal-overlay 共用）
  }

  /** 下拉已经显示目标值时不重建，避免刚选完就把带焦点的触发器换掉。 */
  function syncPreferenceSelect(id, value, options, label, disabled, onChange) {
    const input = field(id);
    const trigger = input?.closest(".pv-select")?.querySelector(".pv-select-trigger");
    if (input && trigger && input.value === value && trigger.disabled === disabled) return;
    const focused = !!trigger && trigger === document.activeElement;
    field(`${id}-control`).innerHTML = select(id, value, options, label, disabled);
    field(id).onchange = (event) => onChange(event.target.value);
    if (focused) field(`${id}-control`).querySelector(".pv-select-trigger")?.focus();
  }

  /** 工作步骤展示（DSH 的 Work details）：纯前端偏好，选择即生效，不经过主进程保存。 */
  function renderTranscriptView() {
    const view = PiTranscriptView;
    const mode = view.getMode();
    field("transcript-desc").textContent = `${view.MODE_DESCRIPTIONS[mode]}。最终答复始终可见。`;
    const fixedTiming = {
      compact: "简洁模式在回答结束后自动折叠工作步骤。",
      verbose: "完全展开模式始终显示工作步骤。",
    }[mode];
    field("collapse-desc").textContent = fixedTiming
      || "回答结束后：只保留最终答复。下次有新消息时：最近一轮继续显示说明和每批操作摘要，新提问后再收起。";
    syncPreferenceSelect("transcript", mode,
      view.MODES.map((value) => ({ value, label: view.MODE_LABELS[value] })), "工作步骤展示", false, view.setMode);
    syncPreferenceSelect("collapse", view.getCollapseTiming(),
      view.COLLAPSE_TIMINGS.map((value) => ({ value, label: view.TIMING_LABELS[value] })), "工作步骤收起时机", !!fixedTiming, view.setCollapseTiming);
  }

  /** 繁忙时的发送行为（DSH 的 busyEnter）：排队发送 / 插话发送，纯前端偏好。 */
  function renderBusyEnter() {
    const mode = SendMode.get();
    const raw = mode === "steer"
      ? "默认按 Enter 补充本轮，当前步骤结束后送达。Ctrl+Enter 排到下轮。可在输入框为单条消息切换。"
      : "默认按 Enter 排到下轮，当前回复完成后自动发送。Ctrl+Enter 补充本轮。可在输入框为单条消息切换。";
    field("busy-enter-desc").textContent = PiPlatform.shortcutText(raw);
    syncPreferenceSelect("busy-enter", mode,
      ["queue", "steer"].map((value) => ({ value, label: SendMode.LABELS[value] })), "繁忙时的发送行为", false, SendMode.set);
  }

  function selectPage(page) {
    if (selectedPage === "sync" && page !== "sync") SyncSettings.close();
    selectedPage = page;
    UiSelect.closeAll(overlay);
    for (const tab of pageTabs) {
      const selected = tab.dataset.generalPage === page;
      const aria = String(selected);
      if (tab.getAttribute("aria-selected") !== aria) tab.setAttribute("aria-selected", aria);
      const idx = selected ? 0 : -1;
      if (tab.tabIndex !== idx) tab.tabIndex = idx;
      const panel = field(tab.dataset.generalPage);
      if (panel && panel.hidden !== !selected) panel.hidden = !selected;
    }
    if (page === "memory") MemorySettings.open(field("memory"));
    if (page === "sync") SyncSettings.open(field("sync"));
    if (page === "terminal") ExternalMcpSettings.open(field("external-mcp"));
  }

  async function openPanel(panel, trigger) {
    if (busy) return;
    const actions = {
      appearance: () => openAppearanceManager(),
      providers: () => window.openProviderManager(),
      extensions: () => window.openExtensionManager(),
      remote: async () => { await LazyPanels.loadSequential(REMOTE_CONTROL_PATHS); return window.openRemoteControl(); },
      about: () => openAboutDialog(),
      feedback: () => window.openFeedbackDialog(),
      sessions: () => openSessionManager(),
    };
    if (!actions[panel]) return;
    const returnToSettings = !overlay.classList.contains("hidden");
    busy = true;
    trigger.disabled = true;
    try {
      await actions[panel]();
      if (!returnToSettings) return;
      const panelIds = { appearance: "appearance-overlay", providers: "providers-overlay", extensions: "extensions-overlay", remote: "remote-control-overlay", about: "about-overlay", feedback: "feedback-overlay", sessions: "session-manager-overlay" };
      const child = document.getElementById(panelIds[panel]);
      if (!child || child.classList.contains("hidden")) return;
      UiSelect.closeAll(overlay);
      overlay.classList.add("hidden");
      returnObserver?.disconnect();
      // Child dialogs can open another dialog (e.g. About → Update); return only
      // once that whole flow is closed (debounced to tolerate async transitions), preserving the settings form's draft.
      let settleTimer = null;
      const checkReturn = () => {
        const hasDialog = [...document.querySelectorAll(".modal-overlay")].some((element) => element !== overlay && !element.hidden && !element.classList.contains("hidden"));
        if (hasDialog) return;
        clearTimeout(settleTimer);
        settleTimer = setTimeout(() => {
          const stillHasDialog = [...document.querySelectorAll(".modal-overlay")].some((element) => element !== overlay && !element.hidden && !element.classList.contains("hidden"));
          if (stillHasDialog) return;
          returnObserver?.disconnect();
          returnObserver = null;
          overlay.classList.remove("hidden");
          trigger.focus();
        }, 60);
      };
      returnObserver = new MutationObserver(checkReturn);
      for (const modalEl of document.querySelectorAll(".modal-overlay")) {
        if (modalEl !== overlay) returnObserver.observe(modalEl, { attributes: true, attributeFilter: ["class", "hidden"] });
      }
    } catch (error) {
      showErrorToast("打开设置失败", String(error.message || error));
    } finally {
      busy = false;
      trigger.disabled = false;
    }
  }

  /** 终端设置在自己的分页里，保存状态与错误也显示在那一页 */
  function feedbackField(kind, group) {
    return field(group === "terminal" ? `terminal-${kind}` : kind);
  }

  /** 当前会话的模型；"unknown" 是占位符，视为未配置 */
  function sessionModelKey() {
    const model = state.session && state.session.model;
    return model && !isUnknownIdentity(model.id) ? `${model.provider}/${model.id}` : "";
  }

  /** 当前值与已保存值不同的字段组 */
  function pendingGroups() {
    if (!info || !info.settings || !field("directory")) return [];
    return Object.keys(SAVE_GROUPS).filter((group) =>
      Object.entries(SAVE_GROUPS[group]).some(([key, id]) => field(id).value.trim() !== String(info.settings[key] ?? "")));
  }

  /** 排队保存一组字段；按调用顺序串行，执行时读取最新的输入值 */
  function commit(group) {
    saving = saving.then(() => saveGroup(group));
    return saving;
  }

  async function saveGroup(group) {
    if (!pendingGroups().includes(group)) {
      // 改回已保存的值：之前的校验错误已不再适用
      if (!pendingGroups().length) for (const id of ["error", "terminal-error"]) field(id).hidden = true;
      return;
    }
    if (group === "opener" && field("opener").value === "custom" && !field("custom").value.trim()) {
      field("status").textContent = "选择自定义应用后会自动保存。";
      return;
    }
    const patch = {};
    for (const [key, id] of Object.entries(SAVE_GROUPS[group])) patch[key] = field(id).value;
    feedbackField("error", group).hidden = true;
    feedbackField("status", group).textContent = group === "environment" && patch.agentEnvironment === "wsl" ? "正在检查 WSL 环境…" : "正在保存…";
    try {
      const result = await api.saveGeneralSettings(patch);
      if (!result || !result.ok) throw new Error(result?.error || "设置保存失败");
      info = { ...info, ...result };
      lastRenderSig = renderSignature(info);
      if (group === "terminal") window.dispatchEvent(new CustomEvent("pi:terminal-suggest-mode", { detail: info.settings.terminalSuggest }));
      if (group === "genui") window.VisualAnswers?.setMode(info.settings.intelligentUi);
      renderStatus(true, group);
    } catch (error) {
      renderStatus(false, group);
      showError(error, group);
    }
  }

  async function close() {
    if (busy || closing) return;
    closing = true;
    try {
      if (!await MemorySettings.canLeave()) return;
      // 关闭前提交仍在输入框里、尚未触发 change 的修改；保存失败的再请用户确认。
      for (const group of pendingGroups()) await commit(group);
      await saving;
      if (pendingGroups().length && !await confirmDialog({
        title: "未保存的设置", message: "部分设置未能保存，确定放弃这些修改？", okText: "放弃修改", danger: true,
      })) return;
    } finally { closing = false; }
    SyncSettings.close();
    UiSelect.closeAll(overlay);
    overlay.classList.add("hidden");
    previousFocus?.focus();
  }

  function renderSignature(data) {
    const sessionModel = sessionModelKey();
    const models = (state.models || []).map((m) => `${m.provider}/${m.id}`).join("\u0001");
    return `${sessionModel}\u0000${models}\u0000${JSON.stringify(data)}`;
  }

  function renderFullAccess() {
    const button = field("full-access");
    if (!button) return;
    const enabled = state.fullAccess === true;
    button.setAttribute("aria-pressed", String(enabled));
    field("access-status").textContent = enabled ? "已开启" : "已关闭";
    field("review-model").closest(".pv-select").querySelector(".pv-select-trigger").disabled = enabled;
    field("review-description").textContent = enabled
      ? "完全权限已开启，已暂停辅助审查。关闭完全权限后恢复原设置。"
      : "默认在本机分析。选用 Pi 模型会发送经筛选的用户目标和操作类别，额外消耗 Token。高危操作始终需要确认。";
  }

  async function toggleFullAccess() {
    if (busy || closing) return;
    const enabled = !state.fullAccess;
    busy = true;
    try {
      if (enabled && !await confirmDialog({
        title: "开启完全权限？",
        message: "所有项目的 AI 都可直接执行命令、联网、读写项目外文件、调用工具和修改数据库。高危操作也不再询问，包括已配对设备和已启用的终端 MCP 发起的操作。\n\n此设置会覆盖会话、SSH 和数据库的 AI 权限，保留计划模式和数据源只读保护。关闭后恢复原设置。",
        okText: "开启完全权限", danger: true,
      })) return;
      field("full-access").disabled = true;
      const result = await api.saveGeneralSettings({ fullAccess: enabled, confirmed: enabled });
      if (!result?.ok || result.settings?.fullAccess !== enabled) throw new Error(result?.error || "权限设置未生效");
      info = { ...info, ...result };
      renderFullAccess();
      toast(enabled ? "已开启完全权限" : "已恢复原有权限设置", "info");
    } catch (error) {
      showErrorToast("无法更改完全权限", String(error.message || error));
    } finally {
      busy = false;
      field("full-access").disabled = false;
    }
  }

  function terminalMarkup(settings, aiModels, titleModels) {
    const models = [{ value: "", label: "本地规则审查" }, ...aiModels.slice(1).filter(m => !/^(codex-app-server|antigravity-acp)\//.test(m.value))];
    if (settings.reviewModel && !models.some(m => m.value === settings.reviewModel))
      models.push({ value: settings.reviewModel, label: settings.reviewModel + "（不可用）" });
    return '<div class="general-settings-rows">' +
        `<div class="general-settings-row"><div><span>SSH 与数据库辅助审查</span><p id="general-review-description"></p></div>` +
          `<div class="general-settings-control">${select("review-model", settings.reviewModel, models, "辅助审查模型")}</div></div>` +
        `<details class="tool-review-history"><summary>最近审查记录（${info.reviews?.length || 0}）</summary>${(info.reviews || []).map(row =>
          "<p>" + escapeHtml(new Date(row.at).toLocaleString() + " · " + row.label) + "</p>").join("")}</details>` +
        `<div class="general-settings-row"><div><span>终端命令补全</span><p>${escapeHtml(PiPlatform.shortcutText("在内置终端输入命令时列出子命令、选项、分支、文件和历史命令。Tab 采纳，Esc 关闭，→ 采纳灰色的历史预测，Ctrl+Shift+Space 手动呼出。"))}</p></div>` +
          `<div class="general-settings-control">${select("terminal-suggest", settings.terminalSuggest, [{ value: "auto", label: "输入时自动弹出" }, { value: "manual", label: "仅手动呼出" }, { value: "off", label: "关闭" }], "终端命令补全")}</div></div>` +
        '<div class="general-settings-row"><div><span>终端 AI 生成命令</span><p>在终端以 # 开头写下想做的事，回车由 AI 生成一条命令填回输入行，确认后再执行。选速度快的模型体验更好。</p></div>' +
          `<div class="general-settings-control">${select("terminal-ai-model", settings.terminalAiModel, aiModels, "终端 AI 模型")}</div></div>` +
        '<div class="general-settings-row"><div><span>终端 AI 思考</span><p>默认关闭，响应最快；复杂需求可以调高，等待时间会变长。</p></div>' +
          `<div class="general-settings-control">${select("terminal-ai-thinking", settings.terminalAiThinking, [{ value: "off", label: "关闭（最快）" }, { value: "low", label: "低" }, { value: "medium", label: "中" }, { value: "high", label: "高" }], "终端 AI 思考")}</div></div>` +
        '<div class="general-settings-row"><div><span>终端标题备用模型</span><p>优先用当前 CLI 总结首次提交的任务。不可用或超时时，将任务开头发给备用模型。标题生成独立于上方思考设置，建议选快速模型。</p></div>' +
          `<div class="general-settings-control">${select("terminal-title-model", settings.terminalTitleModel, titleModels, "终端标题备用模型")}</div></div>` +
      '</div><p class="general-settings-note">更改会自动保存并立即生效；命令补全从关闭切回开启后，新开的终端才有补全。</p>' +
      '<p id="general-terminal-status" class="general-settings-status" role="status"></p><p id="general-terminal-error" class="general-settings-error" role="alert" hidden></p>';
  }

  function render() {
    lastRenderSig = renderSignature(info);
    const settings = info.settings;
    const windows = info.platform === "win32";
    const openers = [{ value: "system", label: "系统默认" }, ...info.openers.map((item) => ({ value: item.id, label: item.label })), { value: "custom", label: "自定义应用…" }];
    if (!openers.some((item) => item.value === settings.defaultFileOpener)) openers.push({ value: settings.defaultFileOpener, label: "原应用不可用，请重新选择" });
    const sessionModel = sessionModelKey();
    const aiModels = [{ value: "", label: sessionModel ? `跟随当前会话（${sessionModel}）` : "跟随当前会话（未配置模型）" },
      ...(state.models || []).map((model) => ({ value: `${model.provider}/${model.id}`, label: `${model.provider}/${model.id}` }))];
    const titleModels = [{ value: "", label: "跟随终端 AI 模型" }, { value: "off", label: "仅本地命名（关闭 AI）" }, ...aiModels.slice(1)];
    for (const [value, options] of [[settings.terminalAiModel, aiModels], [settings.terminalTitleModel, titleModels]]) {
      if (value && !options.some((item) => item.value === value)) options.push({ value, label: `${value}（不可用）` });
    }
    const distributions = [{ value: "", label: "系统默认发行版" }, ...info.distributions.map((name) => ({ value: name, label: name }))];
    if (settings.wslDistribution && !info.distributions.includes(settings.wslDistribution)) distributions.push({ value: settings.wslDistribution, label: `${settings.wslDistribution}（未检测到）` });
    field("workspace").innerHTML =
      '<div class="general-settings-rows">' +
        '<div class="general-settings-row"><div><span>完全权限</span><p id="general-access-desc">跳过聊天工具、SSH 和数据库的逐次审批，包括高危操作。保留计划模式和数据源只读保护。Codex 从下一轮起应用。</p></div>' +
          '<div class="general-settings-control"><span id="general-access-status"></span><button id="general-full-access" class="btn general-settings-toggle" type="button" aria-label="完全权限" aria-describedby="general-access-desc" aria-pressed="false"></button></div></div>' +
        '<div class="general-settings-row"><div><label for="general-directory">无项目任务文件夹</label><p>未选择项目时，智能体使用的工作目录。已有文件和会话保留在原处。</p></div>' +
          `<div class="general-settings-control"><input id="general-directory" type="text" spellcheck="false" value="${escapeHtml(settings.emptyProjectCwd)}"><button class="btn" id="general-pick-directory" type="button">更改</button></div></div>` +
        '<div class="general-settings-row"><div><span id="general-opener-label">默认文件打开位置</span><p>点击代码/文本文件或文件夹时，使用此应用打开；Office 文档、PDF、图片、音视频等文件仍使用系统默认应用。</p></div>' +
          `<div class="general-settings-control">${select("opener", settings.defaultFileOpener, openers, "默认文件打开应用")}</div></div>` +
        `<div id="general-custom-row" class="general-settings-row"><label for="general-custom">自定义打开应用</label><div class="general-settings-control"><input id="general-custom" type="text" spellcheck="false" value="${escapeHtml(settings.customFileOpener)}" placeholder="应用程序的绝对路径"><button class="btn" id="general-pick-application" type="button">选择</button></div></div>` +
        '<div class="general-settings-row"><div><span>智能界面</span><p>回答里按需生成可操作的界面：可调参数的图表与计算器、方案配置器、交互示意图、行程地图、小游戏与模拟。下一条消息起生效。</p></div>' +
          `<div class="general-settings-control">${select("intelligent-ui", settings.intelligentUi || "rich", [{ value: "rich", label: "丰富（自动判断）" }, { value: "simple", label: "简洁（仅在明确要求时）" }, { value: "off", label: "关闭" }], "智能界面")}</div></div>` +
        '<div class="general-settings-row"><div><span>智能体环境</span><p>选择智能体执行命令和访问项目的运行环境。</p></div>' +
          `<div class="general-settings-control">${select("environment", settings.agentEnvironment, [{ value: "native", label: windows ? "Windows 原生" : "本机环境" }, ...(windows ? [{ value: "wsl", label: "适用于 Linux 的 Windows 子系统" }] : [])], "智能体环境", !windows)}</div></div>` +
        `<div id="general-wsl-row" class="general-settings-row"><div><span>WSL 发行版</span><p>Pi 需要 Linux 版 Node.js 22+；Codex 和 DeepSeek 需要在该发行版中安装并登录各自的 CLI。</p><p>桌面工具桥接和本机代理需要 WSL 能访问 Windows 的 localhost（例如镜像网络）。</p></div><div class="general-settings-control">${select("distribution", settings.wslDistribution, distributions, "WSL 发行版")}</div></div>` +
      '</div><p class="general-settings-note">更改会自动保存。环境和工作目录在重启后生效，默认打开应用立即生效。</p>' +
      '<p id="general-status" class="general-settings-status" role="status"></p><p id="general-error" class="general-settings-error" role="alert" hidden></p>' +
      '<div class="modal-buttons" id="general-actions" hidden><button class="btn btn-send" id="general-restart" type="button">立即重启</button></div>';
    field("terminal-settings").innerHTML = terminalMarkup(settings, aiModels, titleModels);
    field("full-access").onclick = toggleFullAccess;
    renderFullAccess();
    field("restart").onclick = () => requestAppRelaunch(600, { skipConfirm: true });
    field("pick-directory").onclick = () => pick("directory", () => api.pickEmptyProjectDirectory());
    field("pick-application").onclick = () => pick("custom", () => api.pickDefaultApplication());
    field("directory").onchange = () => commit("directory");
    field("custom").onchange = () => commit("opener");
    field("opener").onchange = () => { updateVisibility(); commit("opener"); };
    field("intelligent-ui").onchange = () => commit("genui");
    field("terminal-suggest").onchange = () => commit("terminal");
    field("review-model").onchange = () => commit("terminal");
    field("terminal-ai-model").onchange = () => commit("terminal");
    field("terminal-ai-thinking").onchange = () => commit("terminal");
    field("terminal-title-model").onchange = () => commit("terminal");
    field("environment").onchange = () => { updateVisibility(); commit("environment"); };
    field("distribution").onchange = () => commit("environment");
    updateVisibility();
    renderStatus(false);
  }

  function updateVisibility() {
    field("custom-row").hidden = field("opener").value !== "custom";
    field("wsl-row").hidden = field("environment").value !== "wsl";
  }

  function renderStatus(justSaved, group) {
    field("terminal-status").textContent = justSaved && group === "terminal" ? "已自动保存。" : "";
    field("status").textContent = info.restartRequired
      ? `设置已保存，重启后应用。当前智能体仍在${info.activeSettings.agentEnvironment === "wsl" ? " WSL " : info.platform === "win32" ? " Windows " : "本机"}环境中运行。`
      : justSaved && group !== "terminal" ? "已自动保存。" : "";
    field("actions").hidden = !info.restartRequired;
  }

  function showError(error, group) {
    const target = feedbackField("error", group);
    target.hidden = false;
    target.textContent = String(error.message || error);
  }

  async function pick(id, action) {
    try {
      const value = await action();
      if (!value) return;
      field(id).value = value;
      await commit(id === "custom" ? "opener" : "directory");
    } catch (error) { showError(error); }
  }

  /** 打开指定页签或恢复上次页签，按钮点击传来的事件不参与页签选择。 */
  async function open(page) {
    ensureOverlay();
    if (busy) return;
    const target = pageTabs.some(tab => tab.dataset.generalPage === page) ? page : selectedPage;
    returnObserver?.disconnect();
    returnObserver = null;
    previousFocus = document.activeElement;
    overlay.classList.remove("hidden");
    const seq = ++openSeq;
    const warm = !!(info && info.ok && field("directory"));
    if (warm) {
      // 热打开直接复用已渲染的表单 DOM，消除加载闪烁；同时后台静默刷新最新配置。
      const expectedSig = renderSignature(info);
      if (expectedSig !== lastRenderSig && !pendingGroups().length) render();
      selectPage(target);
      if (page === "workspace") field("workspace").scrollTop = 0;
      field("close").focus();
      api.getGeneralSettings().then((next) => {
        if (seq !== openSeq || !next || !next.ok) return;
        info = next;
        if (overlay.classList.contains("hidden")) {
          lastRenderSig = "";
          return;
        }
        const nextSig = renderSignature(next);
        if (nextSig !== lastRenderSig && !pendingGroups().length) render();
      }).catch(() => {});
      return;
    }
    field("workspace").innerHTML = '<p>正在读取设置和可用应用…</p>';
    selectPage(target);
    try {
      const next = await api.getGeneralSettings();
      if (seq !== openSeq) return;
      if (!next || !next.ok) throw new Error(next?.error || "无法读取设置");
      info = next;
      render();
      field("close").focus();
    } catch (error) {
      if (seq !== openSeq) return;
      SyncSettings.close();
      overlay.classList.add("hidden");
      showErrorToast("读取常规设置失败", String(error.message || error));
    }
  }

  ensureOverlay();
  document.getElementById("btn-general-settings")?.addEventListener("click", open);
  return { open };
})();
