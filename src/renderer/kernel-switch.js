"use strict";

// ---------------------------------------------------------------------------
// Agent 内核一键切换（内置 Pi / 本机 Codex / DeepSeek Harness）
//
// 切换语义：目标内核及其新会话准备成功后，再接管当前项目；失败保留原会话。
// 不把正在跑的 Pi 会话「换成」另一个内核 —— 会话历史属于各自内核，混着切没有意义。
// ---------------------------------------------------------------------------

const KernelSwitch = (() => {
  const KERNELS = Object.freeze([
    Object.freeze({ id: "pi", label: "Pi", title: "内置 Pi" }),
    Object.freeze({ id: "codex", label: "Codex", title: "本机 Codex" }),
    Object.freeze({ id: "dsh", label: "DeepSeek", title: "DeepSeek Harness" }),
  ]);

  let busy = false;
  let pendingKernel = null;
  let dshStatus = null;

  function meta(id) {
    return KERNELS.find((kernel) => kernel.id === id) || { id, label: id, title: id };
  }

  function currentId() {
    return (state.agentKernel && state.agentKernel.id) || "pi";
  }

  /** 主进程会随会话隐含切内核（从列表点开 dsh 会话）：顶栏必须对齐真实内核，
   *  否则顶栏显示 pi、真实内核却是 dsh，点「Pi」还会被当成「已经在该内核」而毫无反应。 */
  function adopt(kernel) {
    if (!kernel) return false;
    const next = typeof kernel === "string" ? { id: kernel } : kernel;
    state.agentKernel = { ...next };
    render();
    if (typeof updatePermissionPicker === "function") updatePermissionPicker();
    return true;
  }

  function host() {
    return document.getElementById("kernel-switch");
  }

  function render() {
    const el = host();
    if (!el) return;
    const active = currentId();
    el.dataset.kernel = active;
    el.setAttribute("aria-busy", String(busy));
    for (const button of el.querySelectorAll("button[data-kernel]")) {
      const isActive = button.dataset.kernel === active;
      button.classList.toggle("active", isActive);
      button.setAttribute("aria-pressed", String(isActive));
      button.classList.toggle("switching", button.dataset.kernel === pendingKernel);
      button.disabled = busy;
    }
    const total = `${meta(active).title}（${PiPlatform.shortcut("Ctrl+Shift+K")} 循环切换）`;
    PiTooltip.setText(el, busy ? `正在切换到 ${meta(pendingKernel).title}…` : `Agent 内核：${total}`);
  }

  function build() {
    const el = host();
    if (!el) return;
    el.innerHTML = KERNELS
      .map((kernel) => `<button type="button" role="button" data-kernel="${kernel.id}" data-tip="${kernel.title}" aria-pressed="false">${kernel.label}</button>`)
      .join("");
    el.querySelectorAll("button[data-kernel]").forEach((button) => {
      button.addEventListener("click", () => { select(button.dataset.kernel); });
    });
    render();
  }

  function hintFor(kernelId) {
    if (kernelId === "dsh") {
      return "确认已安装 DeepSeek Harness（npm i -g @deepseek-ai/dsh），或在 Agent 内核设置里填写 dsh 的绝对路径。";
    }
    if (kernelId === "codex") {
      return "确认已安装 Codex CLI，或在供应商设置里配置 Codex 的绝对路径。";
    }
    return "确认 pi CLI 可用（npm i -g @earendil-works/pi-coding-agent）。";
  }

  function prepareSwitch(kernelId) {
    const previous = snapshotActiveSession();
    const operation = api.setAgentKernel({ id: kernelId }).then((result) => {
      if (sessionPreparePromise !== operation) return false;
      if (result && result.cancelled) return false;
      if (result && result.stale) return false;
      if (!result || !result.ok) {
        throw new Error((result && result.error) || "未知错误");
      }
      applyConnectData({ ...result.bundle, agentKernel: result.kernel });
      cleanupEmptySession(previous);
      refreshSessions();
      return true;
    });
    state.sessionPreparing = true;
    sessionPreparePromise = operation;
    return operation;
  }

  async function select(kernelId) {
    const target = meta(kernelId);
    if (busy) return false;
    const activeSessionKernel = state.session && state.session.kernel;
    if (kernelId === currentId() && (!activeSessionKernel || activeSessionKernel === kernelId)) return true;
    busy = true;
    pendingKernel = kernelId;
    render();
    let operation = null;
    try {
      if (!(await ensureConversationReady())) throw new Error("当前项目尚未连接，请先完成项目连接");
      setStatusEntry("kernel-switch", `正在切换到 ${target.title}…`);
      operation = prepareSwitch(kernelId);
      return await operation;
    } catch (error) {
      const message = String(error && error.message ? error.message : error);
      showErrorToast(`切换到 ${target.title} 失败`, `${message}\n\n${hintFor(kernelId)}`);
      if (kernelId === "dsh") openSettings({ status: { error: message } });
      return false;
    } finally {
      if (operation && sessionPreparePromise === operation) {
        sessionPreparePromise = null;
        state.sessionPreparing = false;
      }
      setStatusEntry("kernel-switch", null);
      busy = false;
      pendingKernel = null;
      render();
    }
  }

  function cycle() {
    const index = KERNELS.findIndex((kernel) => kernel.id === currentId());
    return select(KERNELS[(index + 1) % KERNELS.length].id);
  }

  function ensureSettingsOverlay() {
    let overlay = document.getElementById("kernel-settings-overlay");
    if (overlay) return overlay;
    overlay = document.createElement("div");
    overlay.id = "kernel-settings-overlay";
    overlay.className = "modal-overlay hidden";
    overlay.innerHTML =
      '<div class="modal kernel-settings" role="dialog" aria-label="Agent 内核设置">' +
      "<h3>Agent 内核设置</h3>" +
      '<div class="modal-message">通过 ACP 接入，自动继承 DSH desktop / web 中的供应商、默认模型与推理设置；ACP 自定义配置优先。原配置不会被覆盖，凭据继续由 DSH 管理。</div>' +
      '<div class="kernel-settings-status" id="kernel-settings-status">正在检测…</div>' +
      '<label class="kernel-settings-field"><span>dsh CLI 绝对路径</span>' +
      '<input id="kernel-settings-dsh-path" type="text" spellcheck="false" placeholder="留空则自动查找 ~/.npm-global/bin/dsh" /></label>' +
      '<div class="kernel-settings-hint">从 Dock / 开始菜单启动时拿不到登录 shell 的 PATH。自动查找失败时，把终端里 <code>which dsh</code> 的结果填到这里。</div>' +
      '<div class="modal-buttons">' +
      '<button class="btn" id="kernel-settings-web" type="button">打开 dsh 设置</button>' +
      '<button class="btn" id="kernel-settings-close" type="button">关闭</button>' +
      '<button class="btn btn-send" id="kernel-settings-save" type="button">保存并检测</button>' +
      "</div></div>";
    document.body.appendChild(overlay);
    const close = () => overlay.classList.add("hidden");
    overlay.addEventListener("click", (event) => { if (event.target === overlay) close(); });
    overlay.querySelector("#kernel-settings-close").addEventListener("click", close);
    overlay.querySelector("#kernel-settings-save").addEventListener("click", async () => {
      const input = overlay.querySelector("#kernel-settings-dsh-path");
      const button = overlay.querySelector("#kernel-settings-save");
      button.disabled = true;
      try {
        const saved = await api.setDshPath(input.value.trim());
        if (!saved || !saved.ok) throw new Error((saved && saved.error) || "路径保存失败");
        toast("已保存 dsh CLI 路径", "success");
        await refreshStatus();
      } catch (error) {
        showErrorToast("dsh CLI 路径不可用", String(error && error.message ? error.message : error));
      } finally {
        button.disabled = false;
      }
    });
    overlay.querySelector("#kernel-settings-web").addEventListener("click", async () => {
      const result = await api.openDshWeb();
      if (!result || !result.ok) showErrorToast("打开 dsh 设置失败", (result && result.error) || "未知错误");
      else toast("已启动 dsh web，凭据与模型在它自己的设置页维护", "info", 6000);
    });
    return overlay;
  }

  function renderStatus(status) {
    const line = document.querySelector("#kernel-settings-status");
    if (!line) return;
    if (!status) {
      line.textContent = "正在检测 dsh…";
      line.classList.remove("ok", "error");
      return;
    }
    if (status.error) {
      line.textContent = status.error;
      line.classList.add("error");
      line.classList.remove("ok");
      return;
    }
    const parts = [`dsh ${status.version || "已就绪"}`, status.executable || "自动查找", `${status.sessions || 0} 个桌面端会话`];
    if (status.configProfiles && status.configProfiles.length) parts.push(`继承配置：${status.configProfiles.join(" / ")}`);
    line.textContent = parts.join(" · ");
    line.classList.add("ok");
    line.classList.remove("error");
  }

  async function refreshStatus() {
    renderStatus(null);
    try {
      dshStatus = await api.getDshStatus();
    } catch (error) {
      dshStatus = { ok: false, error: String(error && error.message ? error.message : error) };
    }
    renderStatus(dshStatus && dshStatus.ok !== false ? dshStatus : { error: (dshStatus && dshStatus.error) || "dsh 检测失败" });
    const input = document.querySelector("#kernel-settings-dsh-path");
    if (input && dshStatus && typeof dshStatus.path === "string" && !input.value) input.value = dshStatus.path;
    return dshStatus;
  }

  function openSettings({ status = null } = {}) {
    const overlay = ensureSettingsOverlay();
    overlay.classList.remove("hidden");
    if (status) renderStatus(status);
    else refreshStatus();
  }

  document.addEventListener("keydown", (event) => {
    if (!(event.ctrlKey || event.metaKey) || !event.shiftKey) return;
    if (String(event.key).toLowerCase() !== "k") return;
    event.preventDefault();
    cycle();
  });

  build();

  return { KERNELS, select, cycle, render, adopt, openSettings, refreshStatus, currentId };
})();
