"use strict";

const GeneralSettings = (() => {
  let overlay;
  let info;
  let busy = false;
  let previousFocus;
  let selectedPage = "workspace";
  let returnObserver;
  let savedDraft;
  let closing = false;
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
    overlay.querySelectorAll("[data-general-page]").forEach((tab) => {
      tab.addEventListener("click", () => selectPage(tab.dataset.generalPage));
      tab.addEventListener("keydown", (event) => {
        const tabs = [...overlay.querySelectorAll("[data-general-page]")];
        const index = tabs.indexOf(tab);
        const next = event.key === "ArrowRight" ? (index + 1) % tabs.length : event.key === "ArrowLeft" ? (index + tabs.length - 1) % tabs.length : event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1 : -1;
        if (next < 0) return;
        event.preventDefault();
        selectPage(tabs[next].dataset.generalPage);
        tabs[next].focus();
      });
    });
    overlay.addEventListener("click", (event) => { if (event.target === overlay) close(); });
    overlay.addEventListener("keydown", (event) => {
      if (event.key === "Escape") { event.stopPropagation(); close(); }
      if (event.key === "Tab") {
        const controls = [...overlay.querySelectorAll("button:not(:disabled):not([tabindex='-1']), input:not([type=hidden]):not(:disabled)")].filter((item) => item.getClientRects().length);
        const first = controls[0];
        const last = controls[controls.length - 1];
        if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
        else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
      }
    });
  }

  function selectPage(page) {
    selectedPage = page;
    UiSelect.closeAll(overlay);
    overlay.querySelectorAll("[data-general-page]").forEach((tab) => {
      const selected = tab.dataset.generalPage === page;
      tab.setAttribute("aria-selected", String(selected));
      tab.tabIndex = selected ? 0 : -1;
      field(tab.dataset.generalPage).hidden = !selected;
    });
  }

  async function openPanel(panel, trigger) {
    if (busy) return;
    const actions = {
      appearance: () => openAppearanceManager(),
      providers: () => window.openProviderManager(),
      kernel: () => KernelSwitch.openSettings(),
      extensions: () => window.openExtensionManager(),
      remote: async () => { await LazyPanels.loadSequential(REMOTE_CONTROL_PATHS); return window.openRemoteControl(); },
      about: () => openAboutDialog(),
    };
    if (!actions[panel]) return;
    const returnToSettings = !overlay.classList.contains("hidden");
    busy = true;
    trigger.disabled = true;
    try {
      await actions[panel]();
      if (!returnToSettings) return;
      const panelIds = { appearance: "appearance-overlay", providers: "providers-overlay", kernel: "kernel-settings-overlay", extensions: "extensions-overlay", remote: "remote-control-overlay", about: "about-overlay" };
      const child = document.getElementById(panelIds[panel]);
      if (!child || child.classList.contains("hidden")) return;
      UiSelect.closeAll(overlay);
      overlay.classList.add("hidden");
      returnObserver?.disconnect();
      // Child dialogs can open another dialog (e.g. About → Update); return only
      // once that whole flow is closed, preserving the settings form's draft.
      returnObserver = new MutationObserver(() => {
        const hasDialog = [...document.querySelectorAll(".modal-overlay")].some((element) => element !== overlay && !element.hidden && !element.classList.contains("hidden"));
        if (hasDialog) return;
        returnObserver.disconnect();
        returnObserver = null;
        overlay.classList.remove("hidden");
        trigger.focus();
      });
      returnObserver.observe(document.body, { subtree: true, attributes: true, attributeFilter: ["class", "hidden"], childList: true });
    } catch (error) {
      showErrorToast("打开设置失败", String(error.message || error));
    } finally {
      busy = false;
      trigger.disabled = false;
    }
  }

  function draft() {
    return JSON.stringify(["directory", "opener", "custom", "environment", "distribution"].map((id) => field(id).value));
  }

  async function close() {
    if (busy || closing) return;
    closing = true;
    try {
      if (savedDraft && draft() !== savedDraft && !await confirmDialog({
        title: "未保存的设置", message: "设置尚未保存，确定放弃修改？", okText: "放弃修改", danger: true,
      })) return;
    } finally { closing = false; }
    UiSelect.closeAll(overlay);
    overlay.classList.add("hidden");
    previousFocus?.focus();
  }

  function render() {
    const settings = info.settings;
    const windows = info.platform === "win32";
    const openers = [{ value: "system", label: "系统默认" }, ...info.openers.map((item) => ({ value: item.id, label: item.label })), { value: "custom", label: "自定义应用…" }];
    if (!openers.some((item) => item.value === settings.defaultFileOpener)) openers.push({ value: settings.defaultFileOpener, label: "原应用不可用，请重新选择" });
    const distributions = [{ value: "", label: "系统默认发行版" }, ...info.distributions.map((name) => ({ value: name, label: name }))];
    if (settings.wslDistribution && !info.distributions.includes(settings.wslDistribution)) distributions.push({ value: settings.wslDistribution, label: `${settings.wslDistribution}（未检测到）` });
    field("workspace").innerHTML =
      '<div class="general-settings-rows">' +
        '<div class="general-settings-row"><div><label for="general-directory">无项目任务文件夹</label><p>未选择项目时，智能体使用的工作目录。已有文件和会话保留在原处。</p></div>' +
          `<div class="general-settings-control"><input id="general-directory" type="text" spellcheck="false" value="${escapeHtml(settings.emptyProjectCwd)}"><button class="btn" id="general-pick-directory" type="button">更改</button></div></div>` +
        '<div class="general-settings-row"><div><span id="general-opener-label">默认文件打开位置</span><p>点击文件或文件夹时，使用此应用打开。</p></div>' +
          `<div class="general-settings-control">${select("opener", settings.defaultFileOpener, openers, "默认文件打开应用")}</div></div>` +
        `<div id="general-custom-row" class="general-settings-row"><label for="general-custom">自定义打开应用</label><div class="general-settings-control"><input id="general-custom" type="text" spellcheck="false" value="${escapeHtml(settings.customFileOpener)}" placeholder="应用程序的绝对路径"><button class="btn" id="general-pick-application" type="button">选择</button></div></div>` +
        '<div class="general-settings-row"><div><span>智能体环境</span><p>选择智能体执行命令和访问项目的运行环境。</p></div>' +
          `<div class="general-settings-control">${select("environment", settings.agentEnvironment, [{ value: "native", label: windows ? "Windows 原生" : "本机环境" }, ...(windows ? [{ value: "wsl", label: "适用于 Linux 的 Windows 子系统" }] : [])], "智能体环境", !windows)}</div></div>` +
        `<div id="general-wsl-row" class="general-settings-row"><div><span>WSL 发行版</span><p>Pi 需要 Linux 版 Node.js 22+；Codex 和 DeepSeek 需要在该发行版中安装并登录各自的 CLI。</p><p>桌面工具桥接和本机代理需要 WSL 能访问 Windows 的 localhost（例如镜像网络）。</p></div><div class="general-settings-control">${select("distribution", settings.wslDistribution, distributions, "WSL 发行版")}</div></div>` +
      '</div><p class="general-settings-note">环境和工作目录更改在重启后生效；默认打开应用保存后立即生效。</p>' +
      '<p id="general-status" class="general-settings-status" role="status"></p><p id="general-error" class="general-settings-error" role="alert" hidden></p>' +
      '<div class="modal-buttons"><button class="btn" id="general-restart" type="button" hidden>立即重启</button><button class="btn btn-send" id="general-save" type="button">保存设置</button></div>';
    field("save").onclick = save;
    field("restart").onclick = () => requestAppRelaunch(600);
    field("pick-directory").onclick = () => pick("directory", () => api.pickEmptyProjectDirectory());
    field("pick-application").onclick = () => pick("custom", () => api.pickDefaultApplication());
    field("opener").onchange = updateVisibility;
    field("environment").onchange = updateVisibility;
    updateVisibility();
    renderStatus();
    savedDraft = draft();
  }

  function updateVisibility() {
    field("custom-row").hidden = field("opener").value !== "custom";
    field("wsl-row").hidden = field("environment").value !== "wsl";
  }

  function renderStatus() {
    field("status").textContent = info.restartRequired
      ? `设置已保存，重启后应用。当前智能体仍在${info.activeSettings.agentEnvironment === "wsl" ? " WSL " : info.platform === "win32" ? " Windows " : "本机"}环境中运行。`
      : "";
    field("restart").hidden = !info.restartRequired;
  }

  function showError(error) {
    field("error").hidden = false;
    field("error").textContent = String(error.message || error);
  }

  async function pick(id, action) {
    try { const value = await action(); if (value) field(id).value = value; } catch (error) { showError(error); }
  }

  async function save() {
    if (busy) return;
    const settings = {
      emptyProjectCwd: field("directory").value, defaultFileOpener: field("opener").value, customFileOpener: field("custom").value,
      agentEnvironment: field("environment").value, wslDistribution: field("distribution").value,
    };
    busy = true;
    field("error").hidden = true;
    const controls = [...overlay.querySelectorAll("button, input")];
    const disabled = controls.map((item) => item.disabled);
    controls.forEach((item) => { item.disabled = true; });
    field("save").textContent = "正在检查并保存…";
    try {
      const result = await api.saveGeneralSettings(settings);
      if (!result || !result.ok) throw new Error(result?.error || "设置保存失败");
      info = { ...info, ...result };
      savedDraft = draft();
      renderStatus();
      toast(info.restartRequired ? "设置已保存，重启后生效" : "设置已保存", "success");
    } catch (error) { showError(error); }
    finally {
      busy = false;
      controls.forEach((item, index) => { item.disabled = disabled[index]; });
      field("save").textContent = "保存设置";
    }
  }

  async function open() {
    ensureOverlay();
    if (busy) return;
    returnObserver?.disconnect();
    returnObserver = null;
    previousFocus = document.activeElement;
    savedDraft = null;
    overlay.classList.remove("hidden");
    field("workspace").innerHTML = '<p>正在读取设置和可用应用…</p>';
    selectPage(selectedPage);
    try {
      info = await api.getGeneralSettings();
      if (!info || !info.ok) throw new Error(info?.error || "无法读取设置");
      render();
      field("close").focus();
    } catch (error) {
      overlay.classList.add("hidden");
      showErrorToast("读取常规设置失败", String(error.message || error));
    }
  }

  ensureOverlay();
  document.getElementById("btn-general-settings")?.addEventListener("click", open);
  return { open };
})();
