"use strict";

// ---------------------------------------------------------------------------
// 扩展与插件管理（extensions / skills / prompts / themes / packages）
// 管理除原始 pi 之外的一切附加内容；改动后主进程热重启空闲 pi 进程生效
// ---------------------------------------------------------------------------

const EM_TABS = [
  { id: "builtin", label: "内置与信任" },
  { id: "mcp", label: "MCP" },
  { id: "context", label: "上下文" },
  { id: "extensions", label: "扩展" },
  { id: "skills", label: "技能" },
  { id: "prompts", label: "提示词" },
  { id: "themes", label: "主题" },
  { id: "packages", label: "包" },
];

let emTab = "context";
let emData = null; // 最近一次扫描结果
let emPkgOp = null; // 进行中的包操作 { opId, label }
let emPkgOpSeq = 0;
let emDiagErrors = []; // 扩展加载错误诊断 [{ path, message }]
let emDiagRunning = false;
let emDiagPendingSeq = null;
let emDiagRequestSeq = 0;
let emPkgLog = null; // 上一次包操作日志 { lines: [], error: {message, detail} | null }
let emRenderSeq = 0;
const PACKAGE_CONFIG_RENDERERS = Object.freeze({
  "model-picker": renderMagicContextConfig,
  "advisor-picker": renderAdvisorConfig,
});
const ADVISOR_EFFORT_LEVELS = Object.freeze(["minimal", "low", "medium", "high", "xhigh", "max"]);

function emErrorResult(error, fallback) {
  const message = error && error.message
    ? error.message
    : error == null
      ? fallback
      : String(error);
  return {
    ok: false,
    error: message,
    detail: error && error.detail ? String(error.detail) : null,
  };
}

async function emApiCall(task, fallback) {
  try {
    return await task();
  } catch (error) {
    return emErrorResult(error, fallback);
  }
}

function emFireAndForget(task, fallback) {
  void Promise.resolve()
    .then(task)
    .catch((error) => {
      const result = emErrorResult(error, fallback);
      showErrorToast(result.error, result.detail);
    });
}

function isCurrentEmRender(seq) {
  return seq === emRenderSeq && !els.extensionsOverlay.classList.contains("hidden");
}

async function openExtensionManager() {
  els.extensionsOverlay.classList.remove("hidden");
  const seq = await renderExtensionManager();
  if (seq && isCurrentEmRender(seq)) runEmDiagnose(seq); // 异步诊断扩展加载错误，不阻塞界面
}

/** 起短命 RPC 进程诊断扩展加载错误（坏扩展会导致 pi 直接退出） */
async function runEmDiagnose(renderSeq = emRenderSeq) {
  if (emDiagRunning) {
    emDiagPendingSeq = renderSeq;
    return;
  }
  const requestSeq = ++emDiagRequestSeq;
  let errors = [];
  emDiagRunning = true;
  try {
    const res = await api.extDiagnose();
    errors = (res && res.errors) || [];
  } catch {
    errors = [];
  } finally {
    emDiagRunning = false;
    if (requestSeq === emDiagRequestSeq && isCurrentEmRender(renderSeq)) {
      emDiagErrors = errors;
      syncEmDiagnosisUi();
    }
    const pendingSeq = emDiagPendingSeq;
    emDiagPendingSeq = null;
    if (pendingSeq != null && pendingSeq !== renderSeq && isCurrentEmRender(pendingSeq)) {
      void runEmDiagnose(pendingSeq);
    }
  }
}

function syncEmDiagnosisUi() {
  const tabBtn = els.extensionsModal.querySelector('.em-tab[data-tab="extensions"]');
  if (tabBtn) {
    const dot = tabBtn.querySelector(".em-dot-err");
    if (emDiagErrors.length && !dot) {
      const nextDot = document.createElement("span");
      nextDot.className = "em-dot-err";
      PiTooltip.setText(nextDot, "有扩展加载失败");
      tabBtn.insertBefore(nextDot, tabBtn.querySelector(".em-count"));
    } else if (!emDiagErrors.length && dot) {
      dot.remove();
    }
  }
  if (emTab === "extensions" && els.extensionsModal.querySelector("#em-content")) renderEmContent();
}

let emClosing = false;

async function closeExtensionManager() {
  if (emClosing) return;
  const dirtyEditor = [...els.extensionsModal.querySelectorAll("textarea")].some(
    (area) => area.defaultValue !== area.value && !area.readOnly && !area.disabled
  );
  if (dirtyEditor && typeof confirmDialog === "function") {
    emClosing = true;
    try {
      const ok = await confirmDialog({
        title: "有未保存的编辑",
        message: "当前扩展/配置编辑尚未保存，确定关闭并放弃修改？",
        okText: "放弃修改",
        danger: true,
      });
      if (!ok) return;
    } finally {
      emClosing = false;
    }
  }
  if (emPkgOp) toast("扩展包任务将在后台继续执行", "info", 2800);
  emRenderSeq += 1;
  emDiagRequestSeq += 1;
  emDiagPendingSeq = null;
  els.extensionsOverlay.classList.add("hidden");
  els.input.focus();
}

// 懒加载入口显式注册，避免代理函数在不同 Chromium 全局环境下无法被替换。
window.openExtensionManager = openExtensionManager;

els.extensionsOverlay.addEventListener("click", (e) => {
  if (e.target === els.extensionsOverlay) closeExtensionManager();
});

api.onPkgOutput((msg) => {
  if (!emPkgOp || msg.opId !== emPkgOp.opId || !emPkgLog) return;
  emPkgLog.lines.push(msg.line);
  const log = els.extensionsModal.querySelector("#em-log");
  if (!log) return;
  log.classList.remove("hidden");
  const line = document.createElement("div");
  line.textContent = msg.line;
  log.appendChild(line);
  log.scrollTop = log.scrollHeight;
});

/** 改动后统一处理：应用热重启返回的 bundle + 提示 + 重扫 */
function applyExtChangeResult(res, msg) {
  if (res && res.bundle) {
    applyConnectData(res.bundle);
    toast(`${msg}，pi 已热重启`, "info", 3500);
  } else {
    toast(`${msg}；请在任务结束后重新连接会话使设置生效`, "info", 4000);
  }
  void renderExtensionManager();
}

async function renderExtensionManager() {
  if (els.extensionsOverlay.classList.contains("hidden")) return null;
  const seq = ++emRenderSeq;
  const m = els.extensionsModal;
  if (typeof window !== "undefined" && window.UiSelect) window.UiSelect.bind(m);
  m.classList.add("ui-dialog");
  // 重扫时保留已有骨架，只在内容区显示进度，避免整窗闪一下
  const pane = m.querySelector("#em-content");
  if (pane) pane.innerHTML = '<div class="pv-loading"><span class="spinner"></span><span>正在扫描扩展资源…</span></div>';
  else {
    m.innerHTML = emHeadHtml() + '<div class="ui-dialog-body"><div class="pv-loading"><span class="spinner"></span><span>正在扫描扩展资源…</span></div></div>';
    m.querySelector("#em-close").addEventListener("click", closeExtensionManager);
  }
  const res = await emApiCall(() => api.extScan(), "扩展扫描失败");
  if (!isCurrentEmRender(seq)) return null;
  if (!res || !res.ok) {
    m.innerHTML = emHeadHtml() + `<div class="ui-dialog-body"><div class="modal-message">扫描失败：${escapeHtml((res && res.error) || "未知错误")}</div></div>`;
    m.querySelector("#em-close").addEventListener("click", closeExtensionManager);
    return seq;
  }
  emData = res;

  const counts = {};
  for (const t of EM_TABS) {
    counts[t.id] =
      t.id === "builtin" ? (res.integration?.builtins || []).length
        : t.id === "mcp" ? "配置" : t.id === "packages"
        ? (res.packages || []).length
        : t.id === "context"
          ? ((res.context && res.context.files) || []).length
          : ((res.resources && res.resources[t.id]) || []).length;
  }

  let html = emHeadHtml(true);
  html += `<div class="em-body ui-dialog-split"><div class="em-tabs ui-dialog-nav" role="tablist" aria-label="扩展资源分类" aria-orientation="vertical">`;
  for (const t of EM_TABS) {
    const errDot =
      t.id === "extensions" && emDiagErrors.length ? '<span class="em-dot-err" data-tip="有扩展加载失败"></span>' : "";
    html += `<button class="em-tab ${t.id === emTab ? "active" : ""}" id="em-tab-${t.id}" data-tab="${t.id}" role="tab" aria-controls="em-content" aria-selected="${t.id === emTab}">${t.label}${errDot}<span class="em-count ui-nav-count">${counts[t.id]}</span></button>`;
  }
  html += `</div><div class="em-content ui-dialog-pane" id="em-content" role="tabpanel" aria-labelledby="em-tab-${emTab}"></div></div>`;
  html +=
    `<div class="ui-dialog-foot em-footer">` +
    `<span class="ui-dialog-hint" data-tip="${escapeHtml(res.agentDir)}">配置目录 <span class="mono">${escapeHtml(res.agentDir)}</span> · 空闲会话热重启，运行中的不打断</span>` +
    `</div>`;
  m.innerHTML = html;

  m.querySelectorAll(".em-tab").forEach((btn) =>
    btn.addEventListener("click", () => {
      selectEmTab(btn.dataset.tab);
    })
  );
  m.querySelector("#em-close").addEventListener("click", closeExtensionManager);
  m.querySelector("#em-refresh").addEventListener("click", async () => {
    const refreshSeq = await renderExtensionManager();
    if (refreshSeq && isCurrentEmRender(refreshSeq)) runEmDiagnose(refreshSeq);
  });
  m.querySelector("#em-open-dir").addEventListener("click", () => {
    emFireAndForget(() => api.extOpenDir(res.agentDir), "打开配置目录失败");
  });
  bindEmTabAction();

  renderEmContent();
  return seq;
}

/** 头部：标题 + 当前分类的新建按钮 + 刷新 / 打开目录 + × */
function emHeadHtml(withActions = false) {
  const tool = (id, tip, svg) =>
    `<button class="ui-icon-btn" type="button" id="${id}" data-tip="${tip}" aria-label="${tip}">${svg}</button>`;
  const actions = withActions
    ? `<div class="ui-dialog-actions">${renderEmTabAction()}` +
      tool("em-refresh", "重新扫描", '<svg viewBox="0 0 16 16"><path d="M13.5 8a5.5 5.5 0 11-1.6-3.9M13.5 2.5v2.6h-2.6"/></svg>') +
      tool("em-open-dir", "打开配置目录", '<svg viewBox="0 0 16 16"><path d="M2.5 4.5a1 1 0 011-1h2.6l1.4 1.5h5a1 1 0 011 1v5.5a1 1 0 01-1 1h-9a1 1 0 01-1-1z"/></svg>') +
      "</div>"
    : "";
  return `<div class="ui-dialog-head"><h3 class="ui-dialog-title">扩展与插件</h3>${actions}` +
    `<button class="ui-dialog-close" type="button" id="em-close" aria-label="关闭"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8"/></svg></button></div>`;
}

function renderEmTabAction() {
  if (emTab === "extensions") return `<button class="btn em-tab-action" id="em-new">新建扩展</button>`;
  if (emTab === "prompts") return `<button class="btn em-tab-action" id="em-new-prompt">新建提示词</button>`;
  return "";
}

function bindEmTabAction() {
  const newBtn = els.extensionsModal.querySelector("#em-new");
  if (newBtn) newBtn.addEventListener("click", renderCreateExtensionForm);
  const newPromptBtn = els.extensionsModal.querySelector("#em-new-prompt");
  if (newPromptBtn) newPromptBtn.addEventListener("click", renderCreatePromptForm);
}

function selectEmTab(nextTab) {
  if (nextTab === emTab || !EM_TABS.some((tab) => tab.id === nextTab)) return;
  emTab = nextTab;
  const m = els.extensionsModal;
  m.querySelectorAll(".em-tab").forEach((btn) => {
    const active = btn.dataset.tab === emTab;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-selected", String(active));
  });
  const content = m.querySelector("#em-content");
  if (content) content.setAttribute("aria-labelledby", `em-tab-${emTab}`);
  m.querySelectorAll(".em-tab-action").forEach((button) => button.remove());
  const actions = m.querySelector(".ui-dialog-actions");
  if (actions) actions.insertAdjacentHTML("afterbegin", renderEmTabAction());
  bindEmTabAction();
  renderEmContent();
}

function renderEmContent() {
  const container = els.extensionsModal.querySelector("#em-content");
  if (!container || !emData) return;
  if (emTab === "packages") renderEmPackages(container);
  else if (emTab === "builtin") renderEmBuiltin(container);
  else if (emTab === "mcp") void renderEmMcp(container);
  else if (emTab === "context") renderEmContext(container);
  else renderEmResources(container, emTab);
}

async function emIntegrationAction(task, text) {
  const result = await emApiCall(task, text);
  if (!result?.ok) { showErrorToast(result?.error || text); return false; }
  if (result.bundle) applyConnectData(result.bundle);
  toast(text, "info");
  await renderExtensionManager();
  return true;
}

function renderEmBuiltin(container) {
  const data = emData.integration || {};
  const trust = data.trust || {};
  container.innerHTML = '<div class="em-hint">项目信任只允许加载配置、扩展和 MCP，不是工具沙箱。codemode 的脚本沙箱不限制所调用工具的系统权限。</div>' +
    `<div class="em-row"><div class="em-row-main"><b>当前项目：${escapeHtml(trust.cwd || "未选择")}</b><p>${trust.trusted ? "已信任" : "未信任"}${trust.required ? " · 有受保护资源" : ""}</p></div>` +
    '<button class="btn" id="em-trust">信任</button><button class="btn" id="em-distrust">不信任</button><button class="btn" id="em-reset-trust">恢复默认</button></div>' +
    (data.builtins || []).map((item) => `<label class="em-row"><input type="checkbox" data-builtin="${escapeHtml(item.name)}" ${item.enabled ? "checked" : ""}><span>builtin:${escapeHtml(item.name)}</span></label>`).join("") +
    (data.adapterInstalled ? '<p class="em-hint">检测到 pi-mcp-adapter。它的 /mcp 会替换原生 MCP；保留旧 SSE / MCP Apps 时使用旧适配器，迁移到原生时先备份并停用旧包扩展。</p>' : "") +
    '<button class="btn" id="em-native-mcp">切换原生 MCP（保留旧包）</button><button class="btn" id="em-adapter-mcp">恢复旧适配器</button>' +
    '<div class="pv-grid-2">' + UiSelect.markup({ inputId: "em-codemode-mode", value: data.codemode?.mode || "on", options: [{ value: "on", label: "on：兼容直接调用" }, { value: "only", label: "only：仅脚本编排" }], ariaLabel: "codemode 模式" }) +
    `<label>工具声明预算（估算 tokens）<input id="em-codemode-budget" type="number" min="0" max="30000" value="${data.codemode?.inlineBudget ?? 3000}"></label></div>` +
    '<button class="btn" id="em-codemode-enable">启用工具编排</button><button class="btn" id="em-codemode-disable">关闭工具编排</button>' +
    `<label class="em-row"><input id="em-provider-diag" type="checkbox" ${data.diagnosticEnabled ? "checked" : ""}>可选供应商诊断（仅事件类型 / responseId，不记录完整请求或凭据）</label>` +
    '<label class="pv-field">桌面工具暴露策略（JSON：direct / model-only / codemode / deferred / hidden）<textarea id="em-tool-exposure" spellcheck="false"></textarea></label>' +
    '<button class="btn" id="em-tool-policy-save">保存工具策略</button><button class="btn" id="em-experimental">查看实验协议状态</button>';
  UiSelect.bind(container);
  const exposure = container.querySelector("#em-tool-exposure");
  exposure.defaultValue = exposure.value = JSON.stringify(data.toolExposure || {}, null, 2);
  container.querySelector("#em-tool-policy-save").onclick = async () => {
    try { await emIntegrationAction(() => api.piConfigureBuiltin({ toolExposure: JSON.parse(container.querySelector("#em-tool-exposure").value) }), "工具策略已保存"); }
    catch (error) { showErrorToast("工具策略不是有效 JSON", String(error.message || error)); }
  };
  for (const [id, implementation] of [["em-native-mcp", "native"], ["em-adapter-mcp", "adapter"]]) container.querySelector(`#${id}`).onclick = async () => {
    if (!await confirmDialog({ title: "切换 MCP 实现", message: "只切换 MCP 包扩展和内置开关，不删除包、配置或认证。原生不支持 SSE 与 MCP Apps；任务结束后的会话重连生效。", okText: "切换" })) return;
    await emIntegrationAction(() => api.piConfigureBuiltin({ implementation }), "MCP 实现已切换");
  };
  for (const [id, decision] of [["em-trust", true], ["em-distrust", false], ["em-reset-trust", null]]) {
    container.querySelector(`#${id}`).onclick = async () => {
      if (decision === true && !await confirmDialog({ title: "信任项目资源", message: "允许该项目加载扩展、配置和 MCP 命令。这些代码拥有智能体进程的系统权限。", okText: "信任" })) return;
      await emIntegrationAction(() => api.piSetTrust(decision), "项目信任已保存");
    };
  }
  container.querySelectorAll("[data-builtin]").forEach((input) => { input.onchange = () => emIntegrationAction(() => api.piConfigureBuiltin({ name: input.dataset.builtin, enabled: input.checked }), "内置扩展设置已保存"); });
  for (const [id, enabled] of [["em-codemode-enable", true], ["em-codemode-disable", false]]) container.querySelector(`#${id}`).onclick = () => emIntegrationAction(() => api.piConfigureBuiltin({ codemode: {
    enabled, mode: container.querySelector("#em-codemode-mode").value, inlineBudget: Number(container.querySelector("#em-codemode-budget").value),
  } }), "工具编排设置已保存");
  container.querySelector("#em-provider-diag").onchange = (event) => emIntegrationAction(() => api.piConfigureBuiltin({ diagnostics: event.target.checked }), "诊断开关已保存");
  container.querySelector("#em-experimental").onclick = async () => {
    const result = await api.piExperimentalStatus();
    toast(result.reason || result.error || "实验协议不可用", "info", 8000);
  };
}

let emMcpScope = "global";
// Pi 0.99.2 起 codemode-deferred 只是 codemode 的旧别名。
const EM_MCP_EXPOSURE_LABEL = {
  codemode: "codemode（检索发现）", "codemode-deferred": "codemode（旧别名 codemode-deferred）",
  direct: "direct（直接可见）", deferred: "deferred（tool_search 加载）", hidden: "hidden（隐藏）",
};
async function renderEmMcp(container) {
  const seq = emRenderSeq;
  container.innerHTML = '<p>正在读取 MCP 配置…</p>';
  const result = await emApiCall(() => api.piMcpRead(emMcpScope), "读取 MCP 配置失败");
  if (seq !== emRenderSeq || emTab !== "mcp" || !container.isConnected) return;
  const config = result.config?.mcpServers ? result.config : { ...result.config, mcpServers: {} };
  container.innerHTML = '<div class="em-hint">支持 stdio / streamable HTTP。密钥请用 ${ENV_NAME} 引用；原生不支持旧 SSE 或 MCP Apps。预览不会启动服务，检测与登录会启动配置的命令。默认 codemode 暴露的服务在后台连接，模型需检索才能发现其工具；需要模型直接看到的工具请设为 direct。auth.provider 只能写在全局配置。</div>' +
    UiSelect.markup({ inputId: "em-mcp-scope", value: emMcpScope, options: [{ value: "global", label: "全局配置" }, { value: "project", label: "当前项目（需信任）" }], ariaLabel: "MCP 配置范围" }) +
    `<p>${escapeHtml(result.file || result.error || "")}</p><label class="pv-field">MCP JSON（配置 / 导入）<textarea id="em-mcp-json" spellcheck="false"></textarea></label>` +
    '<div class="modal-buttons"><button class="btn" id="em-mcp-preview">预览导入</button><button class="btn" id="em-mcp-save">备份并保存</button><button class="btn" id="em-mcp-list">检测连接与工具</button></div>' +
    '<div id="em-mcp-servers"></div><pre id="em-mcp-log" class="err-detail-pre" role="status"></pre>';
  UiSelect.bind(container);
  const mcpJson = container.querySelector("#em-mcp-json");
  mcpJson.defaultValue = mcpJson.value = JSON.stringify(config, null, 2);
  container.querySelector("#em-mcp-scope").onchange = (event) => { emMcpScope = event.target.value; void renderEmMcp(container); };
  const log = (text) => { if (container.isConnected && seq === emRenderSeq && emTab === "mcp") container.querySelector("#em-mcp-log").textContent = text; };
  const save = async (apply) => {
    const scope = emMcpScope;
    const text = container.querySelector("#em-mcp-json").value;
    if (apply && !await confirmDialog({ title: "保存 MCP 配置", message: "原配置会备份。启用的服务可以执行系统命令；下一次重连会加载它们。", okText: "备份并保存" })) return;
    const response = await emApiCall(() => api.piMcpSave({ scope, text, apply, expectedFile: result.file }), "MCP 保存失败");
    if (!response.ok) return log(response.error);
    if (response.bundle) applyConnectData(response.bundle);
    if (apply) mcpJson.defaultValue = text;
    log(`${apply ? "已备份并保存" : "仅预览，未保存或启动"}：${response.servers.join("、")}`);
  };
  container.querySelector("#em-mcp-preview").onclick = () => save(false);
  container.querySelector("#em-mcp-save").onclick = () => save(true);
  const run = async (action, name) => {
    log("正在执行…");
    const response = await emApiCall(() => api.piMcpRun({ scope: emMcpScope, action, name }), "MCP 操作失败");
    log(response.output || response.error || "完成");
  };
  container.querySelector("#em-mcp-list").onclick = () => run("list");
  const servers = container.querySelector("#em-mcp-servers");
  for (const [name, server] of Object.entries(config.mcpServers)) {
    const row = document.createElement("div"); row.className = "em-row";
    const meta = [server.enabled === false ? "已禁用" : "已启用", EM_MCP_EXPOSURE_LABEL[server.exposure || "codemode"] || server.exposure,
      `工具前缀 mcp__${name.replace(/-/g, "_")}`];
    row.innerHTML = `<div class="em-row-main"><b>${escapeHtml(name)}</b><p>${escapeHtml(meta.join(" · "))}</p>` +
      (server.description ? `<p>${escapeHtml(server.description)}</p>` : "") + "</div>" +
      '<button class="btn" data-action="toggle">启停</button><button class="btn" data-action="login">登录</button><button class="btn" data-action="logout">登出</button><button class="btn" data-action="reconnect">重连</button>';
    row.querySelectorAll("[data-action]").forEach((button) => { button.onclick = () => {
      if (button.dataset.action === "toggle") {
        try { const draft = JSON.parse(container.querySelector("#em-mcp-json").value); draft.mcpServers[name].enabled = draft.mcpServers[name].enabled === false;
          container.querySelector("#em-mcp-json").value = JSON.stringify(draft, null, 2); log("启停已写入草稿，请备份并保存"); }
        catch { log("请先修正 JSON 配置"); }
      } else void run(button.dataset.action, name);
    }; });
    servers.appendChild(row);
  }
}

const EM_TYPE_HINT = {
  extensions: "放置 .ts/.js 文件（或含 index.ts 的目录），可注册工具、命令与事件钩子",
  skills: "含 SKILL.md 的目录会被模型发现，并可通过 /skill:名称 调用",
  prompts: "放置 .md 提示词模板，输入 /名称 快速展开；也可点下方「新建提示词」手动编写",
  themes: "放置 .json 主题文件，pi config 或 settings.json 中启用",
};

function renderCodexImportBar(type) {
  const codex = (emData && emData.codex) || {};
  if (type === "context") {
    const source = codex.context || {};
    const title = source.exists
      ? `Codex 全局上下文 <span class="pv-badge">${escapeHtml(source.sourceName || "AGENTS.md")}</span>`
      : "Codex 全局上下文";
    const desc = source.exists
      ? source.targetExists
        ? "pi 已有 AGENTS.md，导入时将先确认是否用 Codex 版本覆盖"
        : "导入为 pi 全局 AGENTS.md，新会话会自动加载"
      : "未发现非空的 AGENTS.override.md 或 AGENTS.md";
    return (
      `<div class="em-import-bar">` +
      `<div class="em-import-main"><div class="em-import-title">${title}</div>` +
      `<div class="em-import-desc">${escapeHtml(desc)}</div>` +
      `<div class="em-row-path" data-tip="${escapeHtml(source.sourcePath || "")}">${escapeHtml(source.sourcePath || "")}</div></div>` +
      `<button class="btn em-import-codex" data-import-type="context" ${source.exists ? "" : "disabled"}>${source.targetExists ? "覆盖导入" : "从 Codex 导入"}</button>` +
      `</div>`
    );
  }

  const skills = codex.skills || { count: 0, conflictCount: 0, newCount: 0 };
  const count = Number(skills.count) || 0;
  const conflictCount = Number(skills.conflictCount) || 0;
  const newCount = Number(skills.newCount) || 0;
  const duplicateCount = Number(skills.duplicateCount) || 0;
  const sources = Array.isArray(skills.sources) ? skills.sources : [];
  const badges = [];
  if (count) badges.push(`<span class="pv-badge">${count} 项</span>`);
  if (conflictCount) badges.push(`<span class="em-badge-warn">${conflictCount} 项同名</span>`);
  if (duplicateCount) badges.push(`<span class="pv-badge">${duplicateCount} 项来源重复</span>`);
  const desc = count
    ? `从 Agent Skills 标准目录和 Codex 兼容目录导入完整技能包${skills.systemSkillsExcluded ? "；内置 .system 技能不会导入" : ""}`
    : skills.systemSkillsExcluded
      ? "只发现内置 .system 技能，没有可导入的用户技能"
      : "两个来源中均未发现含 SKILL.md 的用户技能";
  const sourceRows = sources.length
    ? sources
        .map(
          (source) =>
            `<div class="em-row-path" data-tip="${escapeHtml(source.dir || "")}">${escapeHtml(source.label || "技能来源")}：${escapeHtml(source.dir || "")} · ${Number(source.selectedCount) || 0} 项</div>`
        )
        .join("")
    : `<div class="em-row-path">${escapeHtml((skills.sourceDirs || []).join(" · "))}</div>`;
  return (
    `<div class="em-import-bar">` +
    `<div class="em-import-main"><div class="em-import-title">Codex / Agent Skills${badges.join("")}</div>` +
    `<div class="em-import-desc">${escapeHtml(desc)}</div>` +
    `${sourceRows}</div>` +
    `<button class="btn em-import-codex" data-import-type="skills" ${count ? "" : "disabled"}>${newCount > 0 ? `导入 ${newCount} 个新技能` : conflictCount > 0 ? "覆盖导入" : "从 Codex 导入"}</button>` +
    `</div>`
  );
}

function bindCodexImport(container, type) {
  const button = container.querySelector(`.em-import-codex[data-import-type="${type}"]`);
  if (!button) return;
  button.addEventListener("click", async () => {
    const codex = (emData && emData.codex) || {};
    const contextConflict = type === "context" && codex.context && codex.context.targetExists;
    const skillConflictCount = type === "skills" && codex.skills ? Number(codex.skills.conflictCount) || 0 : 0;
    const skillNewCount = type === "skills" && codex.skills ? Number(codex.skills.newCount) || 0 : 0;
    const overwrite = contextConflict || (skillConflictCount > 0 && skillNewCount === 0);
    if (overwrite) {
      const ok = await confirmDialog({
        title: type === "context" ? "覆盖全局上下文" : "覆盖同名技能",
        message:
          type === "context"
            ? "pi 配置目录中已有 AGENTS.md。继续导入会用 Codex 的全局上下文替换现有文件。"
            : `pi 配置目录中已有 ${skillConflictCount} 个同名技能。继续导入会用来源目录中的版本完整替换这些技能目录。`,
        okText: "覆盖导入",
        danger: true,
      });
      if (!ok) return;
    }

    button.disabled = true;
    const res = await emApiCall(
      () => api.extImportCodex(type, { overwrite }),
      "Codex 导入失败",
    );
    if (!res || !res.ok) {
      button.disabled = false;
      showErrorToast((res && res.error) || "Codex 导入失败", res && res.detail);
      return;
    }
    const msg =
      type === "context"
        ? `已从 Codex 导入全局上下文${res.overwritten ? "并覆盖原文件" : ""}`
        : `已从 Codex 导入 ${res.imported} 个技能${res.overwritten ? `，其中 ${res.overwritten} 个已更新` : ""}${res.skipped ? `，跳过 ${res.skipped} 个同名技能` : ""}`;
    applyExtChangeResult(res, msg);
  });
}

function renderEmResources(container, type) {
  const items = (emData.resources && emData.resources[type]) || [];
  const label = EM_TABS.find((t) => t.id === type).label;
  const norm = (p) => String(p || "").replace(/\\/g, "/").toLowerCase();
  const errFor = (r) => emDiagErrors.find((e) => norm(e.path) === norm(r.path));
  const dirs = type === "skills" && Array.isArray(emData.skillDirs)
    ? emData.skillDirs
    : [`${emData.agentDir}/${type}/`];
  let html = `<div class="em-hint">${EM_TYPE_HINT[type]}；目录：${dirs.map((dir) => `<span class="mono">${escapeHtml(dir)}</span>`).join(" · ")}</div>`;
  if (type === "skills") html += renderCodexImportBar("skills");
  if (type === "extensions" && emDiagErrors.length) {
    html += `<div class="em-err-banner">有 ${emDiagErrors.length} 个扩展加载失败，pi 启动时会报错退出。点击行内「加载失败」徽标可展开具体错误，修复或禁用后重启生效。</div>`;
  }
  if (!items.length) {
    html += `<div class="pv-empty">还没有${label}。</div>`;
  } else {
    html += '<div class="em-list">';
    for (const r of items) {
      const loadErr = type === "extensions" ? errFor(r) : null;
      const badges = [];
      if (r.origin === "settings") badges.push('<span class="pv-badge" data-tip="来自 settings.json 显式路径">settings</span>');
      if (r.origin === "agents") badges.push('<span class="pv-badge" data-tip="来自 Agent Skills 通用目录">Agent Skills</span>');
      if (r.isDir) badges.push('<span class="pv-badge" data-tip="目录型资源">目录</span>');
      if (r.missing) badges.push('<span class="em-badge-warn">路径不存在</span>');
      if (!r.enabled) badges.push('<span class="em-badge-off">已禁用</span>');
      if (loadErr) {
        badges.push(`<button class="em-badge-err" data-errfor="${escapeHtml(r.id)}" data-tip="点击展开 / 收起错误详情">加载失败</button>`);
      }
      html +=
        `<div class="em-row ${r.enabled ? "" : "off"}" data-id="${escapeHtml(r.id)}">` +
        (r.missing
          ? `<span class="em-switch-placeholder"></span>`
          : `<label class="em-switch" data-tip="${r.enabled ? "点击禁用" : "点击启用"}"><input type="checkbox" class="em-toggle" data-path="${escapeHtml(r.path)}" ${r.enabled ? "checked" : ""}><span></span></label>`) +
        `<div class="em-row-main">` +
        `<div class="em-row-title">${escapeHtml(r.name)}${badges.join("")}</div>` +
        (r.desc ? `<div class="em-row-desc">${escapeHtml(r.desc)}</div>` : "") +
        `<div class="em-row-path" data-tip="${escapeHtml(r.path)}">${escapeHtml(r.path)}</div>` +
        `</div>` +
        `<button class="icon-btn em-reveal" data-path="${escapeHtml(r.deletePath || r.path)}" data-tip="打开所在文件夹">` +
        `<svg viewBox="0 0 16 16"><path d="M2 4.5A1.5 1.5 0 013.5 3h2.6l1.2 1.5h5.2A1.5 1.5 0 0114 6v5.5a1.5 1.5 0 01-1.5 1.5h-9A1.5 1.5 0 012 11.5v-7z" stroke-linejoin="round"/></svg></button>` +
        (r.deletePath
          ? `<button class="icon-btn em-del" data-path="${escapeHtml(r.deletePath)}" data-name="${escapeHtml(r.name)}" data-tip="删除（移入回收站）">` +
            `<svg viewBox="0 0 16 16"><path d="M3 4.5h10M6.5 4.5V3.2a.7.7 0 01.7-.7h1.6a.7.7 0 01.7.7v1.3M5 4.5l.5 8a1.2 1.2 0 001.2 1.1h2.6a1.2 1.2 0 001.2-1.1l.5-8" stroke-linecap="round" stroke-linejoin="round"/></svg></button>`
          : "") +
        `</div>` +
        (loadErr
          ? `<div class="em-err-box hidden" data-errbox="${escapeHtml(r.id)}">` +
            `<div class="em-err-box-title">pi 加载该扩展时报错：</div>` +
            `<pre>${escapeHtml(loadErr.message)}</pre>` +
            `</div>`
          : "");
    }
    html += "</div>";
  }
  container.innerHTML = html;
  if (type === "skills") bindCodexImport(container, "skills");

  container.querySelectorAll(".em-badge-err").forEach((btn) =>
    btn.addEventListener("click", () => {
      const box = container.querySelector(`[data-errbox="${CSS.escape(btn.dataset.errfor)}"]`);
      if (box) box.classList.toggle("hidden");
    })
  );
  container.querySelectorAll(".em-toggle").forEach((input) =>
    input.addEventListener("change", async () => {
      const filePath = input.dataset.path;
      const enabled = input.checked;
      input.disabled = true;
      try {
        const res = await emApiCall(
          () => api.extSetEnabled(type, filePath, enabled),
          "操作失败",
        );
        if (!res || !res.ok) {
          showErrorToast((res && res.error) || "操作失败", res && res.detail);
          input.checked = !enabled;
          void renderExtensionManager();
          return;
        }
        applyExtChangeResult(res, enabled ? "已启用" : "已禁用");
      } finally {
        input.disabled = false;
      }
    })
  );
  container.querySelectorAll(".em-reveal").forEach((btn) =>
    btn.addEventListener("click", () => {
      emFireAndForget(() => api.extReveal(btn.dataset.path), "打开所在文件夹失败");
    })
  );
  container.querySelectorAll(".em-del").forEach((btn) =>
    btn.addEventListener("click", async () => {
      const ok = await confirmDialog({
        title: "删除资源",
        message: `确定删除「${btn.dataset.name}」吗？文件将移入回收站。`,
        okText: "删除",
        danger: true,
      });
      if (!ok) return;
      const res = await emApiCall(() => api.extDelete(btn.dataset.path), "删除失败");
      if (!res || !res.ok) {
        showErrorToast((res && res.error) || "删除失败", res && res.detail);
        return;
      }
      applyExtChangeResult(res, `已删除「${btn.dataset.name}」`);
    })
  );
}

/** 「上下文」标签页：全局上下文文件（~/.pi/agent/AGENTS.md 等）的查看 / 编辑 / 创建 / 删除 */
function renderEmContext(container) {
  const ctxData = (emData && emData.context) || { files: [], creatable: ["AGENTS.md", "CLAUDE.md"] };
  const files = ctxData.files || [];
  let html =
    `<div class="em-hint">pi 启动时自动加载上下文文件并注入每次会话：全局为 <span class="mono">${escapeHtml(emData.agentDir)}/</span> 下的 <span class="mono">AGENTS.md</span>，另有项目级（会话目录及其上级）由 pi 自动发现。每个目录按 <span class="mono">AGENTS.md → AGENTS.MD → CLAUDE.md → CLAUDE.MD</span> 顺序只取第一个。保存后 pi 热重启生效。</div>`;
  html += renderCodexImportBar("context");
  html += '<div class="em-list">';
  for (const f of files) {
    const badge = f.active
      ? '<span class="pv-badge" data-tip="pi 当前实际加载的全局上下文文件">生效中</span>'
      : `<span class="em-badge-warn" data-tip="同目录下优先级更高的 ${escapeHtml(f.overriddenBy)} 存在，pi 不会加载本文件">未生效 · 被 ${escapeHtml(f.overriddenBy)} 覆盖</span>`;
    html +=
      `<div class="em-row" data-id="${escapeHtml(f.id)}">` +
      `<div class="em-row-main">` +
      `<div class="em-row-title">${escapeHtml(f.name)}${badge}</div>` +
      (f.desc ? `<div class="em-row-desc">${escapeHtml(f.desc)}</div>` : "") +
      `<div class="em-row-path" data-tip="${escapeHtml(f.path)}">${escapeHtml(f.path)}</div>` +
      `</div>` +
      `<button class="btn em-edit-ctx" data-name="${escapeHtml(f.name)}">编辑</button>` +
      `<button class="icon-btn em-reveal" data-path="${escapeHtml(f.path)}" data-tip="打开所在文件夹">` +
      `<svg viewBox="0 0 16 16"><path d="M2 4.5A1.5 1.5 0 013.5 3h2.6l1.2 1.5h5.2A1.5 1.5 0 0114 6v5.5a1.5 1.5 0 01-1.5 1.5h-9A1.5 1.5 0 012 11.5v-7z" stroke-linejoin="round"/></svg></button>` +
      `<button class="icon-btn em-del-ctx" data-path="${escapeHtml(f.path)}" data-name="${escapeHtml(f.name)}" data-tip="删除（移入回收站）">` +
      `<svg viewBox="0 0 16 16"><path d="M3 4.5h10M6.5 4.5V3.2a.7.7 0 01.7-.7h1.6a.7.7 0 01.7.7v1.3M5 4.5l.5 8a1.2 1.2 0 001.2 1.1h2.6a1.2 1.2 0 001.2-1.1l.5-8" stroke-linecap="round" stroke-linejoin="round"/></svg></button>` +
      `</div>`;
  }
  for (const name of ctxData.creatable || []) {
    const tip =
      name === "AGENTS.md"
        ? "全局行为规则，每次会话自动注入（推荐）"
        : "备选文件名：仅当同目录没有 AGENTS.md 时才会被加载";
    html +=
      `<div class="em-row off">` +
      `<div class="em-row-main">` +
      `<div class="em-row-title">${name}<span class="em-badge-off">未创建</span></div>` +
      `<div class="em-row-desc">${tip}</div>` +
      `</div>` +
      `<button class="btn em-create-ctx" data-name="${name}">创建</button>` +
      `</div>`;
  }
  html += "</div>";
  container.innerHTML = html;
  bindCodexImport(container, "context");

  container.querySelectorAll(".em-edit-ctx").forEach((btn) =>
    btn.addEventListener("click", () => {
      const f = files.find((x) => x.name === btn.dataset.name);
      if (f) renderContextEditor(f.name, f.content, false);
    })
  );
  container.querySelectorAll(".em-create-ctx").forEach((btn) =>
    btn.addEventListener("click", () => renderContextEditor(btn.dataset.name, contextTemplate(btn.dataset.name), true))
  );
  container.querySelectorAll(".em-reveal").forEach((btn) =>
    btn.addEventListener("click", () => {
      emFireAndForget(() => api.extReveal(btn.dataset.path), "打开所在文件夹失败");
    })
  );
  container.querySelectorAll(".em-del-ctx").forEach((btn) =>
    btn.addEventListener("click", async () => {
      const ok = await confirmDialog({
        title: "删除上下文文件",
        message: `确定删除「${btn.dataset.name}」吗？文件将移入回收站，之后会话不再注入该全局规则。`,
        okText: "删除",
        danger: true,
      });
      if (!ok) return;
      const res = await emApiCall(() => api.extDelete(btn.dataset.path), "删除失败");
      if (!res || !res.ok) {
        showErrorToast((res && res.error) || "删除失败", res && res.detail);
        return;
      }
      applyExtChangeResult(res, `已删除「${btn.dataset.name}」`);
    })
  );
}

/** 新建上下文文件的初始骨架 */
function contextTemplate(name) {
  return (
    `# 全局规则（${name}）\n\n` +
    `pi 每次会话启动时自动注入本文件内容，适合写全局行为约定。\n\n` +
    `## 语言与风格\n\n` +
    `- 默认中文回复。\n\n` +
    `## 行为约定\n\n` +
    `- \n`
  );
}

/** 上下文文件编辑器（新建 / 编辑共用） */
function renderContextEditor(name, content, isNew) {
  const m = els.extensionsModal;
  m.classList.remove("ui-dialog");
  m.innerHTML =
    `<h3>${isNew ? "新建" : "编辑"} ${escapeHtml(name)}</h3>` +
    `<div class="modal-message">路径：<span class="mono">${escapeHtml(emData.agentDir)}/${escapeHtml(name)}</span>。保存后 pi 热重启，新会话自动注入本文件。</div>` +
    `<div class="pv-form">` +
    `<label class="pv-field"><span class="pv-label">文件内容（Markdown）</span>` +
    `<textarea id="em-context-content" spellcheck="false"></textarea></label>` +
    `</div>` +
    `<div class="modal-buttons">` +
    `<button class="btn" id="em-back">返回</button>` +
    `<button class="btn btn-send" id="em-save-ctx">保存</button>` +
    `</div>`;
  const ta = m.querySelector("#em-context-content");
  ta.defaultValue = ta.value = typeof content === "string" ? content : "";
  ta.focus();
  m.querySelector("#em-back").addEventListener("click", renderExtensionManager);
  m.querySelector("#em-save-ctx").addEventListener("click", async () => {
    const saveBtn = m.querySelector("#em-save-ctx");
    saveBtn.disabled = true;
    try {
      const res = await emApiCall(() => api.extSaveContext(name, ta.value), "保存失败");
      if (!res || !res.ok) {
        showErrorToast((res && res.error) || "保存失败", res && res.detail);
        return;
      }
      applyExtChangeResult(res, `已保存 ${name}`);
    } finally {
      saveBtn.disabled = false;
    }
  });
}

function renderCreateExtensionForm() {
  const m = els.extensionsModal;
  m.classList.remove("ui-dialog");
  m.innerHTML =
    `<h3>新建扩展</h3>` +
    `<div class="modal-message">在 <span class="mono">${escapeHtml(emData.agentDir)}/extensions/</span> 下生成一个可运行的 .ts 扩展模板（注册示例命令，会话启动时提示）。</div>` +
    `<div class="pv-form">` +
    `<label class="pv-field"><span class="pv-label">扩展名称（小写字母 / 数字 / 连字符）</span>` +
    `<input type="text" id="em-name" placeholder="如 my-tools"></label>` +
    `</div>` +
    `<div class="modal-buttons">` +
    `<button class="btn" id="em-back">返回</button>` +
    `<button class="btn btn-send" id="em-create">创建</button>` +
    `</div>`;
  const input = m.querySelector("#em-name");
  input.focus();
  m.querySelector("#em-back").addEventListener("click", renderExtensionManager);
  const submit = async () => {
    const name = input.value.trim();
    if (!name) {
      toast("请输入扩展名称", "warning");
      return;
    }
    const createBtn = m.querySelector("#em-create");
    createBtn.disabled = true;
    try {
      const res = await emApiCall(() => api.extCreate(name), "创建失败");
      if (!res || !res.ok) {
        showErrorToast((res && res.error) || "创建失败", res && res.detail);
        return;
      }
      applyExtChangeResult(res, `已创建扩展「${name}」`);
      emFireAndForget(() => api.extReveal(res.file), "打开扩展文件夹失败");
    } finally {
      createBtn.disabled = false;
    }
  };
  m.querySelector("#em-create").addEventListener("click", submit);
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !isImeKey(e)) submit();
    e.stopPropagation();
  });
}

function renderCreatePromptForm() {
  const m = els.extensionsModal;
  m.classList.remove("ui-dialog");
  m.innerHTML =
    `<h3>新建提示词</h3>` +
    `<div class="modal-message">在 <span class="mono">${escapeHtml(emData.agentDir)}/prompts/</span> 下生成 .md 提示词模板，会话中输入 <span class="mono">/名称</span> 即可展开调用。内容支持 <span class="mono">$1</span>、<span class="mono">$@</span> 等参数占位。</div>` +
    `<div class="pv-form">` +
    `<label class="pv-field"><span class="pv-label">名称（作为 /命令 与文件名，不含空格）</span>` +
    `<input type="text" id="em-prompt-name" placeholder="如 review"></label>` +
    `<label class="pv-field"><span class="pv-label">描述（可选，补全列表中显示）</span>` +
    `<input type="text" id="em-prompt-desc" placeholder="如 审查暂存的 git 改动"></label>` +
    `<label class="pv-field"><span class="pv-label">提示词内容（需要 argument-hint 等高级字段时，可直接在内容顶部编写 frontmatter）</span>` +
    `<textarea id="em-prompt-content" placeholder="提示词正文，例如：\n审查暂存的改动（git diff --cached），重点关注：\n- Bug 与逻辑错误\n- 安全问题"></textarea></label>` +
    `</div>` +
    `<div class="modal-buttons">` +
    `<button class="btn" id="em-back">返回</button>` +
    `<button class="btn btn-send" id="em-create">创建</button>` +
    `</div>`;
  const nameInput = m.querySelector("#em-prompt-name");
  const descInput = m.querySelector("#em-prompt-desc");
  const contentInput = m.querySelector("#em-prompt-content");
  nameInput.focus();
  m.querySelector("#em-back").addEventListener("click", renderExtensionManager);
  const submit = async () => {
    const name = nameInput.value.trim();
    const description = descInput.value.trim();
    const content = contentInput.value;
    if (!name) {
      toast("请输入提示词名称", "warning");
      return;
    }
    if (!content.trim()) {
      toast("请输入提示词内容", "warning");
      return;
    }
    const createBtn = m.querySelector("#em-create");
    createBtn.disabled = true;
    try {
      const res = await emApiCall(
        () => api.extCreatePrompt(name, { description, content }),
        "创建失败",
      );
      if (!res || !res.ok) {
        showErrorToast((res && res.error) || "创建失败", res && res.detail);
        return;
      }
      applyExtChangeResult(res, `已创建提示词「${name.replace(/\.md$/i, "")}」`);
    } finally {
      createBtn.disabled = false;
    }
  };
  m.querySelector("#em-create").addEventListener("click", submit);
  [nameInput, descInput, contentInput].forEach((el) =>
    el.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && el !== contentInput && !isImeKey(e)) submit();
      e.stopPropagation();
    })
  );
}

const PKG_KIND_LABEL = { npm: "npm", git: "git", local: "本地", unknown: "未知" };

function renderEmPackages(container) {
  const pkgs = emData.packages || [];
  let html = `<div class="em-hint">pi 包可打包扩展 / 技能 / 提示词 / 主题，通过 npm、git 或本地路径分发。安装后自动加载。</div>`;
  if (!pkgs.length) {
    html += `<div class="pv-empty">还没有安装任何 pi 包。</div>`;
  } else {
    html += '<div class="em-list">';
    for (const p of pkgs) {
      const badges = [`<span class="pv-badge">${PKG_KIND_LABEL[p.kind] || p.kind}</span>`];
      if (p.ref) badges.push(`<span class="pv-badge" data-tip="固定版本 / 引用">${escapeHtml(p.ref)}</span>`);
      if (p.filtered) badges.push(`<span class="pv-badge" data-tip="仅加载部分资源：${escapeHtml(p.filters.join(", "))}">已过滤</span>`);
      if (!p.installed) badges.push('<span class="em-badge-warn">未安装</span>');
      html +=
        `<div class="em-row">` +
        `<div class="em-row-main">` +
        `<div class="em-row-title mono">${escapeHtml(p.source)}${badges.join("")}</div>` +
        (p.installPath ? `<div class="em-row-path" data-tip="${escapeHtml(p.installPath)}">${escapeHtml(p.installPath)}</div>` : "") +
        `</div>` +
        (p.installed && p.installPath
          ? `<button class="icon-btn em-reveal" data-path="${escapeHtml(p.installPath)}" data-tip="打开安装目录">` +
            `<svg viewBox="0 0 16 16"><path d="M2 4.5A1.5 1.5 0 013.5 3h2.6l1.2 1.5h5.2A1.5 1.5 0 0114 6v5.5a1.5 1.5 0 01-1.5 1.5h-9A1.5 1.5 0 012 11.5v-7z" stroke-linejoin="round"/></svg></button>`
          : "") +
        (p.config && p.installed
          ? `<button class="btn em-pkg-config" data-id="${escapeHtml(p.config.id)}">配置</button>`
          : "") +
        `<button class="btn em-pkg-update" data-source="${escapeHtml(p.source)}" ${emPkgOp ? "disabled" : ""}>更新</button>` +
        `<button class="btn em-pkg-remove" data-source="${escapeHtml(p.source)}" ${emPkgOp ? "disabled" : ""}>移除</button>` +
        `</div>`;
    }
    html += "</div>";
  }
  html +=
    `<div class="em-install">` +
    `<input type="text" id="em-pkg-source" placeholder="npm:包名[@版本] · git:github.com/user/repo[@ref] · https://… · 本地路径" ${emPkgOp ? "disabled" : ""}>` +
    `<button class="btn btn-send" id="em-pkg-install" ${emPkgOp ? "disabled" : ""}>安装</button>` +
    `<button class="btn" id="em-pkg-update-all" ${emPkgOp || !pkgs.length ? "disabled" : ""}>全部更新</button>` +
    `</div>`;
  // 日志区：进行中实时追加；结束后保留（含失败详情展开），可手动清除
  if (emPkgOp || emPkgLog) {
    html += `<div class="em-log-head"><span>${emPkgOp ? "正在执行…" : "上次操作日志"}</span>`;
    if (!emPkgOp) html += `<button class="em-log-clear" id="em-log-clear" data-tip="清除日志">✕</button>`;
    html += `</div><div class="em-log" id="em-log"></div>`;
  }
  container.innerHTML = html;

  // 恢复已有日志（重绘后保留），失败时末尾附可展开的完整错误
  const logEl = container.querySelector("#em-log");
  if (logEl && emPkgLog) {
    for (const line of emPkgLog.lines) {
      const div = document.createElement("div");
      div.textContent = line;
      logEl.appendChild(div);
    }
    if (emPkgLog.error) appendPkgError(logEl, emPkgLog.error);
    logEl.scrollTop = logEl.scrollHeight;
  }
  const clearBtn = container.querySelector("#em-log-clear");
  if (clearBtn) {
    clearBtn.addEventListener("click", () => {
      emPkgLog = null;
      renderEmContent();
    });
  }
  container.querySelectorAll(".em-reveal").forEach((btn) =>
    btn.addEventListener("click", () => {
      emFireAndForget(() => api.extReveal(btn.dataset.path), "打开安装目录失败");
    })
  );
  container.querySelectorAll(".em-pkg-config").forEach((btn) =>
    btn.addEventListener("click", () => renderPackageConfig(btn.dataset.id))
  );
  container.querySelector("#em-pkg-install").addEventListener("click", () => {
    const source = container.querySelector("#em-pkg-source").value.trim();
    if (!source) {
      toast("请输入包来源", "warning");
      return;
    }
    runPkgOp("install", source, `安装 ${source}`);
  });
  container.querySelector("#em-pkg-source").addEventListener("keydown", (e) => e.stopPropagation());
  const updateAllBtn = container.querySelector("#em-pkg-update-all");
  if (updateAllBtn) updateAllBtn.addEventListener("click", () => runPkgOp("update", null, "更新全部包"));
  container.querySelectorAll(".em-pkg-update").forEach((btn) =>
    btn.addEventListener("click", () => runPkgOp("update", btn.dataset.source, `更新 ${btn.dataset.source}`))
  );
  container.querySelectorAll(".em-pkg-remove").forEach((btn) =>
    btn.addEventListener("click", async () => {
      const ok = await confirmDialog({
        title: "移除包",
        message: `确定移除「${btn.dataset.source}」吗？将从 settings.json 移除并删除其安装文件。`,
        okText: "移除",
        danger: true,
      });
      if (!ok) return;
      runPkgOp("remove", btn.dataset.source, `移除 ${btn.dataset.source}`);
    })
  );
}

async function renderPackageConfig(id) {
  if (els.extensionsOverlay.classList.contains("hidden")) return;
  const seq = ++emRenderSeq;
  const m = els.extensionsModal;
  m.classList.remove("ui-dialog");
  m.innerHTML = '<div class="pv-loading"><span class="spinner"></span><span>正在读取包配置…</span></div>';
  const res = await emApiCall(() => api.pkgConfig(id), "读取包配置失败");
  if (!isCurrentEmRender(seq)) return;
  if (!res || !res.ok) {
    m.innerHTML = `<h3>包配置</h3><div class="modal-message">读取失败：${escapeHtml((res && res.error) || "未知错误")}</div><div class="modal-buttons"><button class="btn" id="em-back">返回</button></div>`;
    m.querySelector("#em-back").addEventListener("click", renderExtensionManager);
    return;
  }
  const render = PACKAGE_CONFIG_RENDERERS[res.kind];
  if (!render) {
    m.innerHTML = `<h3>包配置</h3><div class="modal-message">该包配置界面暂不可用。</div><div class="modal-buttons"><button class="btn" id="em-back">返回</button></div>`;
    m.querySelector("#em-back").addEventListener("click", renderExtensionManager);
    return;
  }
  render(res);
}

function renderMagicContextConfig(config) {
  const m = els.extensionsModal;
  m.classList.remove("ui-dialog");
  const current = String(config.historianModel || "");
  const models = [...state.models].sort((a, b) => `${a.provider}/${a.id}`.localeCompare(`${b.provider}/${b.id}`));
  if (current && !models.some((model) => `${model.provider}/${model.id}` === current)) {
    const [provider, ...parts] = current.split("/");
    models.unshift({ provider, id: parts.join("/"), name: current });
  }
  const options = models.map((model) => {
    const value = `${model.provider}/${model.id}`;
    const label = model.name && model.name !== model.id ? `${model.provider} / ${model.name}` : value;
    return { value, label };
  });
  if (!current || !options.some((option) => option.value === current)) {
    options.unshift({ value: "", label: models.length ? "选择模型" : "无可用模型" });
  }
  m.innerHTML =
    `<h3>Magic Context</h3>` +
    `<div class="modal-message">设置后台历史压缩使用的模型。配置保存在 <span class="mono">${escapeHtml(config.path)}</span>，原有其他设置会保留。</div>` +
    `<div class="pv-form"><label class="pv-field"><span class="pv-label">历史压缩模型</span>` +
    UiSelect.markup({
      inputId: "em-magic-historian-model",
      name: "em-magic-historian-model",
      value: current,
      valueTip: true,
      disabled: !models.length,
      options,
    }) +
    `</label></div>` +
    (models.length ? "" : `<div class="em-err-banner">当前没有可用模型；请先配置供应商或重新连接会话。</div>`) +
    `<div class="modal-buttons"><button class="btn" id="em-back">返回</button><button class="btn btn-send" id="em-save-package" ${models.length ? "" : "disabled"}>保存</button></div>`;
  m.querySelector("#em-back").addEventListener("click", renderExtensionManager);
  m.querySelector("#em-save-package").addEventListener("click", async () => {
    const button = m.querySelector("#em-save-package");
    const historianModel = m.querySelector("#em-magic-historian-model").value;
    if (!historianModel) {
      toast("请选择历史压缩模型", "warning");
      return;
    }
    button.disabled = true;
    try {
      const res = await emApiCall(
        () => api.pkgSaveConfig(config.id, { historianModel }),
        "保存失败",
      );
      if (!res || !res.ok) {
        showErrorToast((res && res.error) || "保存失败", res && res.detail);
        return;
      }
      applyExtChangeResult(res, "Magic Context 配置已保存");
    } finally {
      button.disabled = false;
    }
  });
}

function advisorEffortLevels(model) {
  if (!model || !model.reasoning || model.unavailable) return [];
  return ADVISOR_EFFORT_LEVELS.filter((level) => {
    const mapped = model.thinkingLevelMap && model.thinkingLevelMap[level];
    return mapped !== null && ((level !== "xhigh" && level !== "max") || mapped !== undefined);
  });
}

function advisorEffortFieldHtml(models, modelKey, preferred) {
  const model = models.find((item) => `${item.provider}/${item.id}` === modelKey);
  const levels = advisorEffortLevels(model);
  if (model && model.unavailable && ADVISOR_EFFORT_LEVELS.includes(preferred)) levels.push(preferred);
  const value = levels.includes(preferred) ? preferred : "";
  const options = [
    { value: "", label: "不指定（使用模型默认）" },
    ...levels.map((level) => ({ value: level, label: level === "high" ? "high（推荐）" : level })),
  ];
  return (
    `<span class="pv-label">顾问推理等级</span>` +
    UiSelect.markup({
      inputId: "em-advisor-effort",
      name: "em-advisor-effort",
      value,
      disabled: !model || !model.reasoning || model.unavailable,
      options,
    })
  );
}

function renderAdvisorConfig(config) {
  const m = els.extensionsModal;
  m.classList.remove("ui-dialog");
  const current = String(config.modelKey || "");
  const enabled = config.enabled ?? Boolean(current);
  const models = [...state.models].sort((a, b) => `${a.provider}/${a.id}`.localeCompare(`${b.provider}/${b.id}`));
  if (current && !models.some((model) => `${model.provider}/${model.id}` === current)) {
    const [provider, ...parts] = current.split("/");
    models.unshift({ provider, id: parts.join("/"), name: `${current}（当前不可用）`, reasoning: !!config.effort, unavailable: true });
  }
  const options = [
    { value: "", label: "请选择顾问模型" },
    ...models.map((model) => {
      const value = `${model.provider}/${model.id}`;
      const name = model.name && model.name !== model.id ? model.name : model.id;
      return { value, label: `${model.provider} / ${name}` };
    }),
  ];
  m.innerHTML =
    `<h3>RPIV Advisor</h3>` +
    `<div class="modal-message">选择处理任务时提供第二意见的顾问模型。配置保存在 <span class="mono">${escapeHtml(config.path)}</span>；现有 <span class="mono">disabledForModels</span> 与 <span class="mono">guidance</span> 高级设置会保留。</div>` +
    `<div class="pv-form">` +
    `<label class="pv-check"><input type="checkbox" role="switch" id="em-advisor-enabled" aria-describedby="em-advisor-enabled-help" ${enabled ? "checked" : ""}> 启用 Advisor 指导</label>` +
    `<div class="modal-message" id="em-advisor-enabled-help">关闭后不再提供 Advisor 工具与指导提示，保留模型和推理等级。保存后空闲会话自动重载；运行中的会话请在任务结束后重新连接，不会中断当前请求。</div>` +
    `<label class="pv-field"><span class="pv-label">顾问模型</span>` +
    UiSelect.markup({
      inputId: "em-advisor-model",
      name: "em-advisor-model",
      value: current,
      valueTip: true,
      options,
    }) +
    `</label>` +
    `<label class="pv-field" id="em-advisor-effort-field">${advisorEffortFieldHtml(models, current, String(config.effort || ""))}</label>` +
    `</div>` +
    (!state.models.length ? `<div class="em-err-banner">当前没有可用模型；请先配置供应商或重新连接会话。</div>` : "") +
    `<div class="modal-buttons"><button class="btn" id="em-back">返回</button><button class="btn btn-send" id="em-save-package">保存</button></div>`;
  m.querySelector("#em-back").addEventListener("click", renderExtensionManager);
  m.querySelector("#em-advisor-model").addEventListener("change", (event) => {
    const previous = m.querySelector("#em-advisor-effort").value;
    const model = models.find((item) => `${item.provider}/${item.id}` === event.target.value);
    const levels = advisorEffortLevels(model);
    const next = levels.includes(previous) ? previous : levels.includes("high") ? "high" : "";
    m.querySelector("#em-advisor-effort-field").innerHTML = advisorEffortFieldHtml(models, event.target.value, next);
  });
  m.querySelector("#em-save-package").addEventListener("click", async () => {
    const button = m.querySelector("#em-save-package");
    const enabled = m.querySelector("#em-advisor-enabled").checked;
    const modelKey = m.querySelector("#em-advisor-model").value;
    const effort = modelKey ? m.querySelector("#em-advisor-effort").value : "";
    if (enabled && !modelKey) {
      toast("启用 Advisor 指导前请选择顾问模型", "warning");
      return;
    }
    button.disabled = true;
    try {
      const res = await emApiCall(
        () => api.pkgSaveConfig(config.id, { enabled, modelKey, effort }),
        "保存失败",
      );
      if (!res || !res.ok) {
        showErrorToast((res && res.error) || "保存失败", res && res.detail);
        return;
      }
      applyExtChangeResult(res, enabled ? "Advisor 指导已启用" : "Advisor 指导已关闭");
    } finally {
      button.disabled = false;
    }
  });
}

/** 在日志区追加错误行 + 可展开的完整错误详情 */
function appendPkgError(logEl, error) {
  const errLine = document.createElement("div");
  errLine.className = "em-log-err";
  errLine.textContent = `✗ ${error.message}`;
  logEl.appendChild(errLine);
  if (error.detail) {
    const toggle = document.createElement("button");
    toggle.className = "em-log-expand";
    toggle.textContent = "▸ 展开完整错误";
    const pre = document.createElement("pre");
    pre.className = "em-log-detail hidden";
    pre.textContent = error.detail;
    toggle.addEventListener("click", () => {
      const open = pre.classList.toggle("hidden");
      toggle.textContent = open ? "▸ 展开完整错误" : "▾ 收起完整错误";
    });
    logEl.appendChild(toggle);
    logEl.appendChild(pre);
  }
}

/** 执行包操作：锁定 UI + 流式日志 + 结束后重扫（日志保留可回看） */
async function runPkgOp(action, source, label) {
  if (emPkgOp) return;
  emPkgOp = { opId: ++emPkgOpSeq, label };
  emPkgLog = { lines: [`$ pi ${action}${source ? " " + source : " --extensions"}`], error: null };
  renderEmContent(); // 重新渲染以禁用按钮、显示日志框
  const operationId = emPkgOp.opId;
  const res = await emApiCall(
    () => api.pkgRun(action, source, operationId),
    "包操作失败",
  );
  const failed = !res || !res.ok;
  if (failed) {
    emPkgLog.error = {
      message: (res && res.error) || "操作失败",
      detail: (res && res.detail) || null,
    };
  } else {
    emPkgLog.lines.push("✓ 完成");
  }
  emPkgOp = null;
  if (failed) {
    void renderExtensionManager(); // 重扫数据并恢复日志（含可展开错误）
    showErrorToast(`${label}失败`, emPkgLog.error.detail || emPkgLog.error.message);
    return;
  }
  applyExtChangeResult(res, `${label}完成`);
}
