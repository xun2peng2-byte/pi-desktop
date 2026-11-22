"use strict";

const ExternalMcpSettings = (() => {
  let panel = null;
  let data = null;
  let revealToken = false;
  let busy = false;
  let generation = 0;

  const field = (id) => panel && panel.querySelector(`#external-mcp-${id}`);

  function showError(error) {
    const el = field("error");
    if (!el) return;
    el.hidden = false;
    el.textContent = error && error.message ? error.message : String(error);
  }

  function clearError() {
    const el = field("error");
    if (!el) return;
    el.hidden = true;
    el.textContent = "";
  }

  function formatAntigravityText(antigravity) {
    if (!antigravity) return "";
    if (antigravity.status === "synced") return `Antigravity CLI 已同步（${antigravity.file}）`;
    if (antigravity.status === "outdated") return `Antigravity CLI 配置已过期，请点击更新（${antigravity.file}）`;
    if (antigravity.status === "invalid") return antigravity.error || `Antigravity 配置文件格式异常（${antigravity.file}）`;
    if (antigravity.status === "not_configured") return `尚未写入 Antigravity CLI 配置（${antigravity.file}）`;
    return "无法定位 Antigravity CLI 配置文件";
  }

  function formatLastCall(timestamp) {
    if (!timestamp) return "尚无调用";
    try {
      return `最近调用 ${new Date(timestamp).toLocaleTimeString()}`;
    } catch {
      return "已有调用";
    }
  }

  function setToggleState(button, active, onLabel, offLabel) {
    if (!button) return;
    button.setAttribute("aria-pressed", String(!!active));
    button.textContent = active ? onLabel : offLabel;
  }

  function renderData(next) {
    data = next;
    if (!panel || !data) return;

    const dot = field("dot");
    if (dot) dot.classList.toggle("running", !!data.running);
    const stateText = field("state-text");
    if (stateText) {
      stateText.textContent = data.running
        ? `运行中 · 已暴露 ${data.activeToolCount} 个工具 · 累计调用 ${data.requestCount} 次（${formatLastCall(data.lastRequestAt)}）`
        : data.enabled
          ? "已启用但未监听（请检查端口）"
          : "未启用（关闭状态不监听任何端口）";
    }
    const endpoint = field("endpoint");
    if (endpoint) endpoint.textContent = data.url || "";

    setToggleState(field("enabled"), data.enabled, "已开启", "已关闭");
    const portInput = field("port");
    if (portInput && document.activeElement !== portInput) {
      portInput.value = String(data.configuredPort || data.port || 47621);
    }

    const tokenBox = field("token");
    if (tokenBox) tokenBox.textContent = revealToken && data.token ? data.token : data.tokenMasked || "";
    const revealBtn = field("reveal");
    if (revealBtn) revealBtn.textContent = revealToken ? "隐藏" : "显示";

    const featureList = field("features");
    if (featureList) {
      featureList.innerHTML = (data.features || []).map((feature) => {
        const tags = (feature.tools || []).map((name) => `<span class="external-mcp-tool-tag">${escapeHtml(name)}</span>`).join("");
        const disabledAttr = feature.available ? "" : " disabled";
        const unavailableNote = feature.available ? "" : "（当前环境不可用）";
        return (
          `<div class="general-settings-row">` +
            `<div><span>${escapeHtml(feature.label)}</span><span class="external-mcp-tools-tags">${tags}</span>` +
              `<p>${escapeHtml(feature.description)}${escapeHtml(unavailableNote)}</p></div>` +
            `<div class="general-settings-control">` +
              `<button class="btn general-settings-toggle" type="button" data-mcp-feature="${escapeHtml(feature.id)}" aria-label="${escapeHtml(feature.label)}" aria-pressed="${String(!!feature.enabled)}"${disabledAttr}>${feature.enabled ? "已开启" : "已关闭"}</button>` +
            `</div>` +
          `</div>`
        );
      }).join("");
    }

    const agyStatus = field("agy-status");
    if (agyStatus) agyStatus.textContent = formatAntigravityText(data.antigravity);

    const syncBtn = field("sync-agy");
    if (syncBtn) {
      const status = data.antigravity && data.antigravity.status;
      syncBtn.textContent = status === "synced"
        ? "重新同步到 Antigravity CLI"
        : status === "outdated"
          ? "更新 Antigravity CLI 配置"
          : "一键写入 Antigravity CLI";
      syncBtn.disabled = !data.antigravity || data.antigravity.status === "unavailable";
    }

    const removeBtn = field("remove-agy");
    if (removeBtn) {
      const status = data.antigravity && data.antigravity.status;
      removeBtn.hidden = status !== "synced" && status !== "outdated";
    }

    const code = field("snippet");
    if (code) code.textContent = data.snippet || "";

    if (data.lastError) showError(data.lastError);
  }

  async function refresh() {
    const current = ++generation;
    try {
      const result = await api.externalMcpStatus({ revealToken });
      if (current !== generation || busy) return;
      if (!result || !result.ok) throw new Error(result?.error || "读取终端 MCP 状态失败");
      clearError();
      renderData(result);
    } catch (error) {
      if (current === generation) showError(error);
    }
  }

  async function operate(action, statusText = "正在保存…") {
    if (busy) return;
    busy = true;
    const statusEl = field("status");
    clearError();
    if (statusEl) statusEl.textContent = statusText;
    const controls = [...panel.querySelectorAll("button, input")].filter((el) => !el.disabled);
    controls.forEach((el) => { el.disabled = true; });
    try {
      const result = await action();
      if (!result || !result.ok) throw new Error(result?.error || "操作失败");
      const fresh = revealToken ? await api.externalMcpStatus({ revealToken: true }) : result;
      renderData(fresh && fresh.ok ? fresh : result);
      if (statusEl) statusEl.textContent = "已生效。";
    } catch (error) {
      showError(error);
      if (statusEl) statusEl.textContent = "";
      if (data) renderData(data);
    } finally {
      busy = false;
      controls.forEach((el) => { el.disabled = false; });
      if (data) renderData(data);
    }
  }

  async function commitPort() {
    if (!data) return;
    const input = field("port");
    if (!input) return;
    const raw = input.value.trim();
    const port = Number(raw);
    if (!Number.isInteger(port) || port < 1024 || port > 65535) {
      showError("端口必须是 1024–65535 之间的整数");
      input.value = String(data.configuredPort || data.port || 47621);
      return;
    }
    if (port === data.configuredPort) {
      clearError();
      return;
    }
    await operate(() => api.externalMcpConfigure({ port }), "正在应用端口…");
  }

  function ensureShell(target) {
    if (panel === target) return;
    panel = target;
    panel.innerHTML =
      '<div class="external-mcp-summary">' +
        '<div class="external-mcp-state"><span id="external-mcp-dot" class="external-mcp-dot"></span><span id="external-mcp-state-text">正在读取状态…</span></div>' +
        '<code id="external-mcp-endpoint" class="external-mcp-endpoint"></code>' +
      '</div>' +
      '<div class="general-settings-rows">' +
        '<div class="general-settings-row"><div><span>启用本机 MCP 服务</span><p>以 Streamable HTTP 直接在主进程监听 127.0.0.1，零额外子进程，供终端 Antigravity CLI（agy）等工具共享本机连接池与工具。</p></div>' +
          '<div class="general-settings-control"><button id="external-mcp-enabled" class="btn general-settings-toggle" type="button" aria-label="启用本机 MCP 服务" aria-pressed="false">已关闭</button></div></div>' +
        '<div class="general-settings-row"><div><label for="external-mcp-port">本机监听端口</label><p>仅绑定 127.0.0.1，修改后立即生效；若端口变更，请同步更新终端配置。</p></div>' +
          '<div class="general-settings-control"><input id="external-mcp-port" class="external-mcp-port-input" type="number" min="1024" max="65535" step="1" value="47621"></div></div>' +
        '<div class="general-settings-row"><div><span>访问令牌（Bearer Token）</span><p>调用必须携带此令牌，且自动拒绝任何浏览器跨站请求。数据库与 SSH 密码不会通过接口返回。</p></div>' +
          '<div class="general-settings-control"><span id="external-mcp-token" class="external-mcp-token-box"></span><button id="external-mcp-reveal" class="btn" type="button">显示</button><button id="external-mcp-copy-token" class="btn" type="button">复制</button><button id="external-mcp-rotate" class="btn" type="button">重置</button></div></div>' +
      '</div>' +
      '<div class="external-mcp-section-title">可暴露的功能模块（实时热生效，未勾选的工具不会出现在终端上下文中）</div>' +
      '<div id="external-mcp-features" class="general-settings-rows"></div>' +
      '<div class="external-mcp-section-title">终端 CLI 快速接入</div>' +
      '<p id="external-mcp-agy-status" class="general-settings-note"></p>' +
      '<div class="external-mcp-actions">' +
        '<button id="external-mcp-sync-agy" class="btn btn-send" type="button">一键写入 Antigravity CLI</button>' +
        '<button id="external-mcp-copy-json" class="btn" type="button">复制 MCP JSON</button>' +
        '<button id="external-mcp-remove-agy" class="btn" type="button" hidden>从 Antigravity 移除</button>' +
      '</div>' +
      '<pre id="external-mcp-snippet" class="external-mcp-code"></pre>' +
      '<p class="general-settings-note">提示：保持 pi-desktop 运行即可在任意终端使用 agy 调用已开启的能力；数据库写操作仍会触发桌面端确认弹窗。</p>' +
      '<p id="external-mcp-status" class="general-settings-status" role="status"></p>' +
      '<p id="external-mcp-error" class="general-settings-error" role="alert" hidden></p>';

    field("enabled").onclick = () => {
      if (!data) return;
      operate(() => api.externalMcpConfigure({ enabled: !data.enabled }), !data.enabled ? "正在启动本机 MCP 服务…" : "正在停止本机 MCP 服务…");
    };
    field("port").onchange = () => commitPort();
    field("port").onkeydown = (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        commitPort();
      }
    };
    field("reveal").onclick = async () => {
      revealToken = !revealToken;
      await refresh();
    };
    field("copy-token").onclick = async () => {
      try {
        const result = await api.externalMcpStatus({ revealToken: true });
        if (!result || !result.ok || !result.token) throw new Error(result?.error || "无法读取令牌");
        await copyText(result.token, "已复制访问令牌");
      } catch (error) {
        showError(error);
      }
    };
    field("rotate").onclick = async () => {
      if (!await confirmDialog({
        title: "重置访问令牌",
        message: "重置后原令牌立即失效，已配置的终端 CLI 需要重新同步配置。确定继续？",
        okText: "重置令牌",
        danger: true,
      })) return;
      await operate(() => api.externalMcpRotateToken(), "正在重置令牌…");
    };
    field("features").onclick = (event) => {
      const button = event.target.closest("[data-mcp-feature]");
      if (!button || button.disabled || !data) return;
      const featureId = button.dataset.mcpFeature;
      const nextTools = { ...(data.tools || {}), [featureId]: !data.tools[featureId] };
      operate(() => api.externalMcpConfigure({ tools: nextTools }), "正在更新暴露能力…");
    };
    field("sync-agy").onclick = () => operate(() => api.externalMcpSyncAntigravity(), "正在写入 Antigravity CLI 配置…");
    field("remove-agy").onclick = async () => {
      if (!await confirmDialog({
        title: "移除 Antigravity CLI 配置",
        message: "仅从 ~/.gemini/config/mcp_config.json 移除 pi-desktop 条目，不影响其他 MCP 服务。确定继续？",
        okText: "移除",
        danger: true,
      })) return;
      await operate(() => api.externalMcpRemoveAntigravity(), "正在移除配置…");
    };
    field("copy-json").onclick = async () => {
      try {
        const result = await api.externalMcpStatus({ revealToken: true });
        if (!result || !result.ok || !result.rawSnippet) throw new Error(result?.error || "无法生成配置");
        await copyText(result.rawSnippet, "已复制 MCP JSON 配置");
      } catch (error) {
        showError(error);
      }
    };
  }

  async function open(target) {
    ensureShell(target);
    await refresh();
  }

  if (typeof api !== "undefined" && api && typeof api.onExternalMcpStatus === "function") {
    api.onExternalMcpStatus((status) => {
      if (!panel || !panel.getClientRects().length || busy) return;
      if (revealToken) refresh();
      else if (status && status.ok) renderData(status);
    });
  }

  return { open, refresh };
})();
