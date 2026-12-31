"use strict";

// ---------------------------------------------------------------------------
// 模型与供应商：订阅账号 / API 供应商 / 默认模型 三页，布局与「设置」一致。
// 自动化优先：添加时只填地址和 Key，接口类型、模型列表、价格与上下文自动识别；
// 列表打开即检测连通性，CC Switch 里还没导入的供应商自动提示。
// 子视图（添加、编辑、模型、模型选择、导入）都在右侧面板里切换，底部操作条固定。
// 配置写入 ~/.pi/agent/models.json，订阅凭据由 Pi 内核写入 auth.json。
// ---------------------------------------------------------------------------

const PROVIDER_APIS = [
  { id: "openai-completions", label: "OpenAI Completions（最兼容）", short: "OpenAI 兼容" },
  { id: "openai-responses", label: "OpenAI Responses", short: "OpenAI Responses" },
  { id: "anthropic-messages", label: "Anthropic Messages", short: "Anthropic" },
  { id: "google-generative-ai", label: "Google Gemini", short: "Gemini" },
];
const CC_SWITCH_AGENTS = { claude: "Claude", codex: "Codex", gemini: "Gemini", opencode: "OpenCode", openclaw: "OpenClaw" };
const OPENCODE_GO_PROVIDER_ID = "opencode-go";
const OPENCODE_GO_AUTH_URL = "https://opencode.ai/auth";
const GOOGLE_PLAN_PROVIDER_ID = "google-ai-ultra";
const GOOGLE_PLAN_TERMS_URL = "https://ai.google.dev/gemini-api/terms#unpaid-services";
const ANTIGRAVITY_ACP_PROVIDER_ID = "antigravity-acp";
const ANTIGRAVITY_DOCS_URL = "https://antigravity.google";
const ANTIGRAVITY_ACP_MODES = [
  { id: "inherit", label: "跟随默认", tip: "不覆盖模式，直接继承本机 Antigravity（settings.json）默认权限配置" },
  { id: "accept-edits", label: "自动编辑", tip: "自动批准工作区文件编辑，命令按权限规则处理" },
  { id: "auto", label: "自动安全", tip: "自动批准安全操作，不可逆操作前确认" },
  { id: "plan", label: "仅规划", tip: "先规划方案，不直接改动文件" },
];
const ANTIGRAVITY_TOOL_PERMISSION_LABELS = {
  "always-proceed": "自动放行",
  "request-review": "执行前询问",
  strict: "严格确认",
  "proceed-in-sandbox": "沙箱内自动放行",
};
const CODEX_WEEK_MINUTES = 7 * 24 * 60;
const PROBE_TTL_MS = 5 * 60 * 1000;
const PROBE_CONCURRENCY = 4;
const PICK_ALL_LIMIT = 40;
const PICK_RENDER_LIMIT = 300;
const DEFAULT_VISION_LABEL = "默认（opencode / MiMo-V2.5）";
const DEFAULT_IMAGE_LABEL = "自动（OpenAI / GPT Image）";
const IMAGE_MODEL_PATTERN = /(?:gpt-image|dall-e|imagen|stable-diffusion|flux)/i;
const ACCOUNT_LABELS = {
  chatgpt: "ChatGPT",
  codex: "Codex",
  [GOOGLE_PLAN_PROVIDER_ID]: "Google AI Ultra",
  [ANTIGRAVITY_ACP_PROVIDER_ID]: "Google Antigravity (ACP)",
};

/** 常用接口：点一下填好地址；本地服务不需要 Key，直接识别。 */
const PROVIDER_PRESETS = [
  { id: "deepseek", name: "DeepSeek", baseUrl: "https://api.deepseek.com/v1" },
  { id: "moonshot", name: "Kimi", baseUrl: "https://api.moonshot.cn/v1" },
  { id: "zhipu", name: "智谱 GLM", baseUrl: "https://open.bigmodel.cn/api/paas/v4" },
  { id: "bailian", name: "阿里云百炼", baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1" },
  { id: "siliconflow", name: "硅基流动", baseUrl: "https://api.siliconflow.cn/v1" },
  { id: "volcengine", name: "火山方舟", baseUrl: "https://ark.cn-beijing.volces.com/api/v3" },
  { id: "openrouter", name: "OpenRouter", baseUrl: "https://openrouter.ai/api/v1" },
  { id: "ollama", name: "Ollama", baseUrl: "http://localhost:11434/v1", apiKey: "ollama", local: true },
  { id: "lmstudio", name: "LM Studio", baseUrl: "http://localhost:1234/v1", apiKey: "lm-studio", local: true },
];
const TLD_LABELS = new Set(["com", "cn", "net", "org", "io", "ai", "co", "dev", "app", "top", "xyz", "cc", "me", "tech", "cloud", "site", "online", "info", "us", "uk", "jp", "hk", "tw"]);
const GENERIC_HOST_LABELS = new Set(["api", "www", "open", "gateway", "v1"]);
const LOCAL_PORT_NAMES = { 11434: "ollama", 1234: "lmstudio", 8000: "vllm" };

const ICONS = {
  account: '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="5.6" r="2.6"/><path d="M2.8 13.6c.7-2.4 2.7-3.8 5.2-3.8s4.5 1.4 5.2 3.8"/></svg>',
  plug: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M6 2v3M10 2v3M4.5 5h7v2.5a3.5 3.5 0 01-7 0zM8 11v3"/></svg>',
  star: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 2.2l1.7 3.6 3.9.5-2.9 2.7.7 3.9L8 11l-3.4 1.9.7-3.9-2.9-2.7 3.9-.5z"/></svg>',
  close: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8"/></svg>',
  back: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M10 3.5L5.5 8l4.5 4.5"/></svg>',
  refresh: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M13 8a5 5 0 11-1.5-3.6M13 2.8v2.8h-2.8"/></svg>',
  trash: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.6 8.5h5.8l.6-8.5"/></svg>',
  search: '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="7" cy="7" r="4.2"/><path d="M10.2 10.2l3.3 3.3"/></svg>',
  check: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 8.5l3 3L12.5 5"/></svg>',
  eye: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M1.8 8S4 3.8 8 3.8 14.2 8 14.2 8 12 12.2 8 12.2 1.8 8 1.8 8z"/><circle cx="8" cy="8" r="1.9"/></svg>',
  import: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 2.5v7M5 6.8L8 9.8l3-3M3 11.5v1.8h10v-1.8"/></svg>',
  chat: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 5.5h14a1.5 1.5 0 011.5 1.5v8a1.5 1.5 0 01-1.5 1.5h-7l-4.5 3.5v-3.5H5A1.5 1.5 0 013.5 15V7A1.5 1.5 0 015 5.5z"/><path d="M8 10.5h8M8 13h5"/></svg>',
  spark: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2.5c.6 4.9 4.6 8.9 9.5 9.5-4.9.6-8.9 4.6-9.5 9.5-.6-4.9-4.6-8.9-9.5-9.5 4.9-.6 8.9-4.6 9.5-9.5z"/></svg>',
};

const PROVIDER_PAGES = [
  { id: "accounts", label: "订阅账号", icon: ICONS.account },
  { id: "providers", label: "API 供应商", icon: ICONS.plug },
  { id: "defaults", label: "默认模型", icon: ICONS.star },
];

/** 面板状态：当前页、读到的配置、连通性检测缓存、CC Switch 扫描结果、进行中的登录。 */
const pvState = { page: null, data: null, probes: new Map(), ccs: null, login: null, goFormOpen: false, query: "", add: null };
let pvCcSwitchImport = null;
let pvBaseline = null;
let pmBaseline = null;
let pvClosing = false;
/** @type {{editingId: string|null, existingById: object, fields: object, keys: object[], models: object[]}|null} */
let pvDraft = null;
let pvDiscovery = null;
let pvAgyStatusRevalidating = false;
let pvAgyUsageCache = null;
let pvAgyUsageInflight = false;

function pickFresherAntigravityUsage(left, right) {
  if (!left || !Array.isArray(left.groups)) return (right && Array.isArray(right.groups)) ? right : null;
  if (!right || !Array.isArray(right.groups)) return left;
  const leftTs = Number.isFinite(left.fetchedAt) ? left.fetchedAt : 0;
  const rightTs = Number.isFinite(right.fetchedAt) ? right.fetchedAt : 0;
  return rightTs >= leftTs ? right : left;
}

function rememberAntigravityUsage(usage) {
  if (!usage || !Array.isArray(usage.groups)) return null;
  pvAgyUsageCache = usage;
  state.lastAntigravityUsage = usage;
  if (pvState.data?.antigravityAcp) {
    pvState.data.antigravityAcp.cachedUsage = usage;
  }
  return usage;
}

function clearRememberedAntigravityUsage() {
  pvAgyUsageCache = null;
  state.lastAntigravityUsage = null;
  if (pvState.data?.antigravityAcp) {
    pvState.data.antigravityAcp.cachedUsage = null;
  }
}

const esc = (value) => escapeHtml(value == null ? "" : String(value));

function pvDraftSnapshot() {
  return JSON.stringify([pvDraft.fields, pvDraft.keys, pvDraft.models]);
}

function pmFormSnapshot() {
  return JSON.stringify([...els.providersModal.querySelectorAll("#prov-panel input, #prov-panel textarea")].map((input) => [input.value, input.checked]));
}

async function confirmProviderDraft() {
  if (!pvDraft || (pvDraftSnapshot() === pvBaseline && (!pmBaseline || pmFormSnapshot() === pmBaseline))) return true;
  return confirmDialog({ title: "未保存的供应商设置", message: "供应商或模型设置尚未保存，确定放弃修改？", okText: "放弃修改", danger: true });
}

function pvProviderFamily(id, config) {
  const family = config && typeof config.family === "string" ? config.family.trim() : "";
  return family || id;
}

function pvNextKeyId(familyId, used) {
  let n = 2;
  let id = `${familyId}__k${n}`;
  while (used.has(id)) id = `${familyId}__k${++n}`;
  return id;
}

function pvNormalizeKeys(familyId, keys) {
  const used = new Set([familyId]);
  return (keys || []).map((key, index) => {
    if (index === 0) return { ...key, id: familyId };
    if (key.id && key.id.startsWith(`${familyId}__`) && !used.has(key.id)) {
      used.add(key.id);
      return key;
    }
    const id = pvNextKeyId(familyId, used);
    used.add(id);
    return { ...key, id };
  });
}

function pvLoadKeys(providers, familyId, fallbackKey) {
  const members = Object.entries(providers || {})
    .filter(([id, config]) => pvProviderFamily(id, config) === familyId)
    .sort(([left], [right]) => (left === familyId ? -1 : right === familyId ? 1 : left.localeCompare(right)));
  if (!members.length) {
    return [{ id: familyId || "", label: "", apiKey: fallbackKey || "" }];
  }
  return members.map(([id, config]) => ({
    id,
    label: ((config && config.keyLabel) || "").trim(),
    apiKey: (config && config.apiKey) || "",
  }));
}

function apiShort(apiId) {
  return (PROVIDER_APIS.find((entry) => entry.id === apiId) || PROVIDER_APIS[0]).short;
}

function hostLabel(baseUrl) {
  try {
    const url = new URL(baseUrl);
    return `${url.host}${url.pathname.replace(/\/+$/, "")}`;
  } catch {
    return baseUrl || "（未填写接口地址）";
  }
}

function sameEndpointHost(left, right) {
  try { return new URL(left).host === new URL(right).host; } catch { return false; }
}

// ---------------------------------------------------------------------------
// 外壳：标题、左侧分类、右侧面板
// ---------------------------------------------------------------------------

function providerPanel() {
  return els.providersModal.querySelector("#prov-panel");
}

function ensureProviderShell() {
  const m = els.providersModal;
  if (m.querySelector("#prov-panel")) return;
  m.className = "modal providers-modal prov-shell";
  m.setAttribute("role", "dialog");
  m.setAttribute("aria-modal", "true");
  m.setAttribute("aria-labelledby", "prov-title");
  m.innerHTML =
    `<div class="prov-head"><h3 id="prov-title">模型与供应商</h3>` +
    `<button class="prov-close" id="pv-close" type="button" aria-label="关闭">${ICONS.close}</button></div>` +
    `<nav class="prov-nav" role="tablist" aria-label="供应商分类" aria-orientation="vertical">` +
    PROVIDER_PAGES.map((page) =>
      `<button type="button" role="tab" id="prov-tab-${page.id}" data-prov-page="${page.id}" aria-controls="prov-panel" aria-selected="false" tabindex="-1">` +
      `${page.icon}<span>${page.label}</span><span class="prov-nav-count" data-prov-count="${page.id}"></span></button>`
    ).join("") +
    `</nav><section class="prov-panel" id="prov-panel" role="tabpanel"></section>`;
  m.querySelector("#pv-close").addEventListener("click", closeProviderManager);
  m.querySelectorAll("[data-prov-page]").forEach((tab) => tab.addEventListener("click", () => switchProviderPage(tab.dataset.provPage)));
  m.querySelector(".prov-nav").addEventListener("keydown", (event) => {
    if (!["ArrowDown", "ArrowUp"].includes(event.key)) return;
    event.preventDefault();
    const index = PROVIDER_PAGES.findIndex((page) => page.id === pvState.page);
    const next = PROVIDER_PAGES[(index + (event.key === "ArrowDown" ? 1 : PROVIDER_PAGES.length - 1)) % PROVIDER_PAGES.length];
    void switchProviderPage(next.id).then(() => m.querySelector(`#prov-tab-${next.id}`)?.focus());
  });
  m.addEventListener("ui-select:change", onProviderSelectChange);
  if (window.UiSelect) window.UiSelect.bind(m);
}

function setPanel(body, actions = "") {
  const panel = providerPanel();
  if (window.UiSelect) window.UiSelect.closeAll(panel);
  panel.innerHTML = `<div class="prov-scroll">${body}</div>` + (actions ? `<div class="prov-actions">${actions}</div>` : "");
  panel.onclick = null;
  return panel;
}

function pageHead(title, desc, actions = "") {
  return `<div class="prov-page-head"><div><h4>${esc(title)}</h4>${desc ? `<p>${desc}</p>` : ""}</div>` +
    (actions ? `<div class="prov-page-actions">${actions}</div>` : "") + `</div>`;
}

function subHead(backLabel, title, desc, actions = "") {
  return `<button class="prov-back" type="button" data-act="back">${ICONS.back}${esc(backLabel)}</button>` + pageHead(title, desc, actions);
}

function pill(kind, text) {
  return `<span class="ui-pill${kind ? ` ${kind}` : ""}">${esc(text)}</span>`;
}

function fieldRow(label, control, hint = "") {
  return `<div class="prov-field"><div class="prov-field-label">${label}${hint ? `<small>${hint}</small>` : ""}</div><div class="prov-field-control">${control}</div></div>`;
}

function secretToggle(target) {
  return `<button class="ui-icon-btn" type="button" data-act="toggle-secret" data-target="${target}" aria-label="显示或隐藏 Key" data-tip="显示 / 隐藏">${ICONS.eye}</button>`;
}

function toggleSecret(button) {
  const input = button.dataset.target
    ? providerPanel().querySelector(`#${button.dataset.target}`)
    : button.parentElement.querySelector(".pv-key-value");
  if (input) input.type = input.type === "password" ? "text" : "password";
}

async function openProviderManager(options = {}) {
  if (typeof LazyPanels !== "undefined") await LazyPanels.loadStyle("styles-providers.css").catch(() => {});
  els.providersOverlay.classList.remove("hidden");
  ensureProviderShell();
  if (options.page) pvState.page = options.page;
  pvState.ccs = null;
  setPanel('<div class="pv-loading"><span class="spinner"></span><span>正在读取配置…</span></div>');
  try {
    await loadProviderData();
  } catch (error) {
    pvState.data = { error: errorText(error) };
  }
  if (!pvState.page) pvState.page = defaultProviderPage();
  renderCurrentPage();
  if (options.addProvider && pvState.page === "providers" && pvState.data && !pvState.data.error) renderAddView();
}

async function closeProviderManager() {
  if (pvClosing) return;
  pvClosing = true;
  try { if (!await confirmProviderDraft()) return; }
  finally { pvClosing = false; }
  pvDraft = null;
  pvBaseline = null;
  pmBaseline = null;
  pvDiscovery = null;
  pvCcSwitchImport = null;
  pvState.add = null;
  pvState.goFormOpen = false;
  pvState.query = "";
  if (window.UiSelect) window.UiSelect.closeAll(els.providersModal);
  els.providersOverlay.classList.add("hidden");
  els.input.focus();
}

els.providersOverlay.addEventListener("click", (e) => {
  if (e.target === els.providersOverlay) closeProviderManager();
});

function defaultProviderPage() {
  const data = pvState.data;
  if (!data || data.error) return "accounts";
  return data.families.length && !connectedAccountCount() ? "providers" : "accounts";
}

async function loadProviderData() {
  const [res, chatgpt, catalog, antigravityAcp, codex] = await Promise.all([
    api.readModelsConfig(),
    api.getChatGPTStatus().catch(() => null),
    typeof api.piModelCatalog === "function" ? api.piModelCatalog().catch(() => null) : null,
    typeof api.getAntigravityAcpStatus === "function"
      ? api.getAntigravityAcpStatus({ allowStale: true }).catch(() => null)
      : null,
    typeof refreshKernelCatalog === "function" ? refreshKernelCatalog() : null,
  ]);
  if (!res || !res.ok) {
    pvState.data = { error: (res && res.error) || "未知错误" };
    return;
  }
  const providers = res.providers || {};
  const ids = Object.keys(providers);
  state.providerNames = {
    [GOOGLE_PLAN_PROVIDER_ID]: "Google AI Ultra",
    ...(antigravityAcp && antigravityAcp.ok && antigravityAcp.connected
      ? { [ANTIGRAVITY_ACP_PROVIDER_ID]: "Google Antigravity (ACP)" }
      : {}),
  };
  state.providerMeta = {
    ...(antigravityAcp && antigravityAcp.ok && antigravityAcp.connected
      ? { [ANTIGRAVITY_ACP_PROVIDER_ID]: { family: ANTIGRAVITY_ACP_PROVIDER_ID, keyLabel: "官方 ACP" } }
      : {}),
  };
  const families = [];
  const seen = new Set();
  for (const id of ids) {
    const provider = providers[id] || {};
    const name = typeof provider.name === "string" ? provider.name.trim() : "";
    const keyLabel = typeof provider.keyLabel === "string" ? provider.keyLabel.trim() : "";
    const family = pvProviderFamily(id, provider);
    if (name) state.providerNames[id] = name;
    state.providerMeta[id] = { family, keyLabel };
    if (seen.has(family)) continue;
    seen.add(family);
    const members = ids.filter((memberId) => pvProviderFamily(memberId, providers[memberId]) === family);
    families.push({ family, members, memberConfigs: members.map((memberId) => providers[memberId]), primary: providers[family] || provider });
  }
  updatePickerLabels();
  const visionModels = [];
  const imageModels = [];
  for (const model of catalog?.models || []) {
    if (model.type === "image") imageModels.push({ provider: model.provider, id: model.id, name: model.name || model.id });
  }
  for (const id of ids) {
    for (const model of Array.isArray(providers[id]?.models) ? providers[id].models : []) {
      if (!model) continue;
      if ((!model.type || model.type === "chat") && Array.isArray(model.input) && model.input.includes("image")) {
        visionModels.push({ provider: id, id: String(model.id), name: String(model.name || model.id) });
      }
      if (!imageModels.some((entry) => entry.provider === id && entry.id === String(model.id)) &&
        (model.type === "image" || model.imageGeneration === true || IMAGE_MODEL_PATTERN.test(String(model.id || "")))) {
        imageModels.push({ provider: id, id: String(model.id), name: String(model.name || model.id) });
      }
    }
  }
  const goConnected = ids.some((id) => pvProviderFamily(id, providers[id]) === OPENCODE_GO_PROVIDER_ID && String(providers[id]?.apiKey || "").trim());
  if (antigravityAcp && antigravityAcp.ok && antigravityAcp.connected) {
    const mergedUsage = pickFresherAntigravityUsage(
      pickFresherAntigravityUsage(pvAgyUsageCache, state.lastAntigravityUsage),
      antigravityAcp.cachedUsage,
    );
    if (mergedUsage) {
      pvAgyUsageCache = mergedUsage;
      antigravityAcp.cachedUsage = mergedUsage;
    }
  } else if (antigravityAcp && antigravityAcp.ok && !antigravityAcp.connected) {
    pvAgyUsageCache = null;
    state.lastAntigravityUsage = null;
  }
  pvState.data = { res, providers, families, chatgpt, codex, catalog, antigravityAcp, goConnected, visionModels, imageModels };
  updateProviderNavCounts();
  if (antigravityAcp && antigravityAcp.ok && antigravityAcp.stale) {
    void revalidateAntigravityAcpStatus(antigravityAcp);
  }
}

function antigravityAcpSignature(snapshot) {
  if (!snapshot) return "";
  const models = Array.isArray(snapshot.models)
    ? snapshot.models.map((item) => `${item?.id || ""}:${item?.name || ""}`)
    : [];
  return JSON.stringify([
    !!snapshot.ok,
    !!snapshot.installed,
    !!snapshot.connected,
    snapshot.version || null,
    snapshot.error || null,
    snapshot.permissionMode || null,
    models,
  ]);
}

async function revalidateAntigravityAcpStatus(previous) {
  if (pvAgyStatusRevalidating || typeof api.getAntigravityAcpStatus !== "function") return;
  pvAgyStatusRevalidating = true;
  try {
    const fresh = await api.getAntigravityAcpStatus({ refresh: false });
    if (!fresh || !fresh.ok || !pvState.data || pvState.data.error) return;
    const prevSig = antigravityAcpSignature(pvState.data.antigravityAcp || previous);
    pvState.data.antigravityAcp = fresh;
    updateProviderNavCounts();
    if (antigravityAcpSignature(fresh) !== prevSig && !pvState.goFormOpen) {
      rerenderAccountsIfVisible();
    }
  } catch {
    /* 后台静默核验失败时保留当前已渲染的缓存快照 */
  } finally {
    pvAgyStatusRevalidating = false;
  }
}

function credentialConnected(providerId) {
  return !!pvState.data?.catalog?.credentials?.some((entry) => entry.providerId === providerId && entry.type === "oauth");
}

function connectedAccountCount() {
  const data = pvState.data;
  if (!data || data.error) return 0;
  return [
    (data.chatgpt?.ok && data.chatgpt.connected) || data.codex?.connected,
    credentialConnected(GOOGLE_PLAN_PROVIDER_ID),
    data.antigravityAcp?.ok && data.antigravityAcp.connected,
    data.goConnected,
  ]
    .filter(Boolean).length;
}

function updateProviderNavCounts() {
  const counts = { accounts: connectedAccountCount() || "", providers: pvState.data?.families?.length || "", defaults: "" };
  for (const [page, count] of Object.entries(counts)) {
    const node = els.providersModal.querySelector(`[data-prov-count="${page}"]`);
    if (node) node.textContent = String(count);
  }
}

function renderCurrentPage() {
  pvDraft = null;
  pvBaseline = null;
  pmBaseline = null;
  pvDiscovery = null;
  pvCcSwitchImport = null;
  const page = pvState.page || "accounts";
  els.providersModal.querySelectorAll("[data-prov-page]").forEach((tab) => {
    const selected = tab.dataset.provPage === page;
    tab.setAttribute("aria-selected", String(selected));
    tab.tabIndex = selected ? 0 : -1;
  });
  providerPanel().setAttribute("aria-labelledby", `prov-tab-${page}`);
  if (!pvState.data || pvState.data.error) {
    setPanel(`<div class="prov-error">读取配置失败：${esc(pvState.data?.error || "未知错误")}</div>`);
    return;
  }
  if (page === "accounts") renderAccountsPage();
  else if (page === "defaults") renderDefaultsPage();
  else if (pvState.add) drawAddView();
  else renderProvidersPage();
}

async function switchProviderPage(page) {
  if (page === pvState.page && !pvDraft && !pvCcSwitchImport && !pvState.add) return;
  if (!(await confirmProviderDraft())) return;
  pvState.page = page;
  pvState.add = null;
  renderCurrentPage();
}

async function reloadProviderManager() {
  if (els.providersOverlay.classList.contains("hidden")) return;
  await loadProviderData();
  renderCurrentPage();
}

/** 保存、登录、删除之后统一处理：应用热重启返回的 bundle、刷新模型选择器，再重读配置。 */
async function afterModelsChange(res, message, { hotRestart = true } = {}) {
  const firstSetup = state.models?.length === 0;
  if (res.bundle) {
    // 第一次配置会重建空会话并更换文件名。只在同一目录的两个空会话间接续草稿。
    const adoptDraft = firstSetup && !state.activeMsgCount && state.cwd === res.bundle.cwd
      && !res.bundle.history?.total && !res.bundle.messages?.length;
    applyConnectData(res.bundle, { adoptDraft });
  }
  if (res.catalogWarning) {
    showErrorToast(message, res.catalogWarning);
  } else if (firstSetup && state.models?.length) {
    toast("模型已连接，可以返回对话发送消息。", "success", 3500);
  } else if (res.bundle) {
    toast(hotRestart && res.restarted ? `${message}，Pi 已热重启` : `${message}，模型列表已更新`, "info", 3500);
  } else {
    toast(hotRestart ? `${message}；运行中的会话结束后生效，新会话立即生效` : message, "info", 4500);
  }
  rebuildModelPicker();
  refreshChatGPTStatus();
  if (window.AcpOrchestrator && typeof window.AcpOrchestrator.refresh === "function") {
    void window.AcpOrchestrator.refresh();
  }
  await reloadProviderManager();
}

// ---------------------------------------------------------------------------
// 订阅账号
// ---------------------------------------------------------------------------

function logoTile(kind, inner) {
  return `<span class="prov-logo ${kind}" aria-hidden="true">${inner}</span>`;
}

function accountCard(card) {
  return `<article class="prov-account" data-account="${card.id}" data-state="${card.state}">` +
    `<div class="prov-account-head">${card.logo}` +
    `<div class="prov-account-title"><strong>${esc(card.title)}</strong>${card.pill || ""}</div>` +
    `<div class="prov-account-actions">${card.actions}</div>` +
    `<p class="prov-account-desc">${card.desc}</p></div>` +
    (card.body ? `<div class="prov-account-body">${card.body}</div>` : "") +
    `</article>`;
}

function accountOption(title, desc, control) {
  return `<div class="prov-option"><div><span>${esc(title)}</span><p>${desc}</p></div><div class="prov-option-control">${control}</div></div>`;
}

function waitingActions(kind) {
  return `<span class="prov-wait"><span class="spinner"></span>等待浏览器授权…</span>` +
    `<button class="btn prov-small" type="button" data-act="cancel-login" data-kind="${esc(kind)}">取消</button>`;
}

function chatgptAccountCard() {
  const account = pvState.data.chatgpt;
  const codex = pvState.data.codex;
  const connected = account?.ok && account.connected;
  const waiting = pvState.login === "chatgpt";
  const disabled = pvState.login ? " disabled" : "";
  const saved = account?.accounts || [];
  const piActions = waiting ? waitingActions("chatgpt")
    : connected ? '<button class="btn prov-small" type="button" data-act="chatgpt-logout"' + disabled + '>退出 Pi 账号</button>'
      : '<button class="btn btn-send" type="button" data-act="chatgpt-login"' + disabled + '>' +
        (saved.length ? "添加其他账号" : "使用 ChatGPT 登录") + '</button>';
  const preferCodex = codex?.installed && !codex.connected && state.kernels?.mode !== "pi";
  const codexLogin = pvState.login === "codex" ? waitingActions("codex")
    : '<button class="btn btn-send" type="button" data-act="codex-login"' + disabled + '>使用 ChatGPT 登录 Codex</button>';
  const actions = preferCodex ? codexLogin : piActions;
  let body = "";
  if (codex?.installed) {
    const version = codex.version ? " · v" + esc(codex.version) : "";
    const detail = codex.connected
      ? (connected && !codex.sameAccount ? "与 Pi 登录的账号不同。自动模式会分开列出两个账号的模型。"
        : "已用 ChatGPT 登录，自动模式优先使用 Codex。") + "可用 " + codex.models.length + " 个模型。"
      : esc(codex.error || "连接官方 CLI 后，可用 Codex 执行订阅模型。");
    const action = codex.connected || preferCodex ? '<button class="btn prov-small" type="button" data-act="codex-refresh"' + disabled + '>重新检测</button>' : codexLogin;
    body += accountOption("Codex 内核" + version, detail, action);
    if (preferCodex) body += accountOption("Pi 内核", "需要内置扩展时，可使用独立的 Pi 订阅授权。", piActions);
  }
  if (connected) {
    const count = account.models.length;
    body += accountOption("Pi 订阅模型", count ? "可用 " + count + " 个模型，在模型选择器中搜索 ChatGPT。"
      : "目录尚未加载，请刷新模型或重新授权。",
    '<button class="btn prov-small" type="button" data-act="chatgpt-models">刷新模型</button>');
    if (account.models.some(m => m.fastTier)) {
      body += accountOption("Fast 模式", "只对支持的模型请求加速，可能更快消耗套餐额度。",
        '<button class="ui-switch" type="button" data-act="chatgpt-fast" aria-label="Fast 模式" aria-pressed="' +
        (account.fastMode === true) + '">Fast</button>');
    }
    body += accountOption("套餐额度", "订阅用量与应用限额由 ChatGPT 管理。",
      '<button class="btn prov-small" type="button" data-act="chatgpt-usage">查看用量 ↗</button>');
  }
  for (const entry of saved) {
    body += accountOption(entry.label, entry.id === account.active ? "当前账号" : "在浏览器中确认后继续使用",
      '<button class="btn prov-small" type="button" data-act="chatgpt-login" data-account-id="' +
      esc(entry.id) + '"' + disabled + '>' + (entry.id === account.active ? "重新授权" : "使用此账号") + '</button>');
  }
  if (connected) body += accountOption("添加账号", "完成授权后切换，原账号保留在本机。",
    '<button class="btn prov-small" type="button" data-act="chatgpt-login"' + disabled + '>添加账号</button>');
  const desc = !account?.ok ? esc(account?.error || "账号状态读取失败") : connected
    ? "Pi 的订阅授权和 Codex CLI 的登录独立管理。退出 Pi 不会退出 Codex。"
    : saved.length ? "选择之前的账号继续使用，也可以添加其他账号。"
      : codex?.connected ? "已连接官方 Codex。需要 Pi 扩展时，可另外授权 Pi 使用套餐。"
        : "点击登录后，在浏览器完成授权，再回到这里。使用内置 Pi 无需另装 Codex。";
  return accountCard({ id: "chatgpt", state: connected || codex?.connected ? "connected" : "idle", logo: logoTile("chatgpt", ICONS.chat),
    title: "ChatGPT", pill: connected || codex?.connected ? pill("ok", codex?.connected ? "Codex 已连接" : "Pi 已登录") : "", desc, actions, body });
}

function normalizeAntigravityUiMode(mode) {
  if (!mode || mode === "default") return "inherit";
  return ANTIGRAVITY_ACP_MODES.some((item) => item.id === mode) ? mode : "inherit";
}

function formatAntigravityModeDesc(mode, defaultPermissions) {
  const uiMode = normalizeAntigravityUiMode(mode);
  if (uiMode !== "inherit") {
    const item = ANTIGRAVITY_ACP_MODES.find((entry) => entry.id === uiMode);
    return esc(`由官方 Antigravity 运行时执行：${item ? item.tip : "控制编辑文件与运行命令前的审批策略"}。`);
  }
  const parts = [];
  if (defaultPermissions && defaultPermissions.exists) {
    if (defaultPermissions.toolPermission) {
      const label = ANTIGRAVITY_TOOL_PERMISSION_LABELS[defaultPermissions.toolPermission];
      parts.push(label ? `${label}（${defaultPermissions.toolPermission}）` : defaultPermissions.toolPermission);
    }
    if (defaultPermissions.allowNonWorkspaceAccess === true || defaultPermissions.allowNonWorkspaceAccess === "allow") {
      parts.push("允许工作区外访问");
    } else if (defaultPermissions.allowNonWorkspaceAccess === false || defaultPermissions.allowNonWorkspaceAccess === "deny") {
      parts.push("禁止工作区外访问");
    }
    if (defaultPermissions.sandbox === true) parts.push("启用终端沙箱");
    if (defaultPermissions.allowCount > 0) parts.push(`${defaultPermissions.allowCount} 条允许规则`);
    if (defaultPermissions.denyCount > 0) parts.push(`${defaultPermissions.denyCount} 条拒绝规则`);
  }
  if (parts.length) {
    return esc(`继承本机 Antigravity 默认配置（settings.json）：${parts.join(" · ")}。`);
  }
  return esc("继承本机 Antigravity 默认权限配置（~/.gemini/antigravity-cli/settings.json），不覆写会话模式。");
}

function antigravityModeControl(currentMode) {
  const uiMode = normalizeAntigravityUiMode(currentMode);
  const buttons = ANTIGRAVITY_ACP_MODES.map((item) =>
    `<button type="button" data-act="agy-mode" data-mode="${esc(item.id)}" aria-pressed="${item.id === uiMode}" data-tip="${esc(item.tip)}">${esc(item.label)}</button>`
  ).join("");
  return `<div class="ui-seg" role="group" aria-label="Antigravity 权限模式">${buttons}</div>`;
}

function googleUltraAccountCard() {
  const catalog = pvState.data.catalog;
  const available = !!(catalog && catalog.ok && catalog.oauthLogins && catalog.oauthLogins[GOOGLE_PLAN_PROVIDER_ID]);
  const connected = available && credentialConnected(GOOGLE_PLAN_PROVIDER_ID);
  const models = (catalog?.models || [])
    .filter((model) => model.provider === GOOGLE_PLAN_PROVIDER_ID && (!model.type || model.type === "chat"))
    .map((model) => model.name || model.id);

  let actions;
  if (!available) {
    actions = `<button class="btn" type="button" disabled>暂不可用</button>`;
  } else if (pvState.login === GOOGLE_PLAN_PROVIDER_ID) {
    actions = waitingActions(GOOGLE_PLAN_PROVIDER_ID);
  } else if (connected) {
    actions = `<button class="btn prov-small" type="button" data-act="oauth-logout" data-provider="${GOOGLE_PLAN_PROVIDER_ID}" id="pv-google-ultra-logout">退出</button>`;
  } else {
    actions = `<button class="btn btn-send" type="button" data-act="oauth-login" data-provider="${GOOGLE_PLAN_PROVIDER_ID}" id="pv-google-ultra-login"${pvState.login ? " disabled" : ""}>使用 Google 登录</button>`;
  }

  const desc = !available
    ? "Pi 1.9.0 已支持 Google AI Ultra 官方订阅登录；请先在「关于」中更新内置 Pi 内核。"
    : connected
      ? `可用模型：${esc(models.join("、") || "Gemini 4 Hydrogen、Gemini 4 Neon、Gemini 4 Carbon、Gemini 3.5 Flash-Lite")} · 共享月度额度，凭据约 7 天有效`
      : "通过 Pi 官方通道使用 Google AI Ultra 订阅调用 Gemini 4 Hydrogen / Neon / Carbon 与 Gemini 3.5 Flash-Lite，共享月度额度";

  const body = available
    ? `<div class="prov-account-note">该订阅请求适用 Google <button class="prov-link" type="button" data-act="google-ultra-terms" id="pv-google-ultra-terms">Unpaid Services 条款 ↗</button>（Google 可能记录并审阅提示与回复）；凭据由 Pi 保存在本机，约 7 天后需重新登录。</div>`
    : "";

  const cardPill = !available
    ? pill("", "需 Pi 1.9.0+")
    : connected
      ? pill("ok", "已登录 · Pi 官方")
      : pill("", "Pi 官方订阅");

  return accountCard({
    id: GOOGLE_PLAN_PROVIDER_ID,
    state: !available ? "unavailable" : connected ? "connected" : "idle",
    logo: logoTile("google", ICONS.spark),
    title: "Google AI Ultra · Pi",
    pill: cardPill,
    desc,
    actions,
    body,
  });
}

function googleAccountCard() {
  const acp = pvState.data.antigravityAcp;
  const installed = !!(acp && acp.ok && acp.installed);
  const connected = !!(installed && acp.connected);
  const failed = !!(acp && (!acp.ok || acp.error));
  const versionText = acp?.version ? `agy v${acp.version}` : "官方 ACP";
  const models = Array.isArray(acp?.models) ? acp.models.map((item) => item.name || item.id).filter(Boolean) : [];
  const currentMode = normalizeAntigravityUiMode(acp?.permissionMode);

  let actions;
  if (pvState.login === ANTIGRAVITY_ACP_PROVIDER_ID) {
    actions = waitingActions(ANTIGRAVITY_ACP_PROVIDER_ID);
  } else if (!installed) {
    actions = `<button class="btn prov-small" type="button" data-act="agy-refresh" id="pv-agy-refresh">重新检测</button>` +
      `<button class="btn btn-send" type="button" data-act="agy-open" id="pv-agy-install">安装官方 CLI ↗</button>`;
  } else if (connected) {
    actions = `<button class="ui-icon-btn" type="button" data-act="agy-refresh" id="pv-agy-refresh" aria-label="刷新模型" data-tip="刷新模型列表">${ICONS.refresh}</button>` +
      `<button class="btn prov-small" type="button" data-act="agy-logout" id="pv-agy-logout">退出</button>`;
  } else {
    actions = `<button class="btn btn-send" type="button" data-act="agy-login" id="pv-agy-login"${pvState.login ? " disabled" : ""}>使用 Google 登录</button>`;
  }

  let body = "";
  if (connected) {
    const initialUsage = pickFresherAntigravityUsage(
      pickFresherAntigravityUsage(pvAgyUsageCache, state.lastAntigravityUsage),
      acp?.cachedUsage,
    );
    if (initialUsage) pvAgyUsageCache = initialUsage;
    const initialMeta = initialUsage
      ? renderAntigravityUsageMeta(initialUsage, { refreshing: initialUsage.stale === true || pvAgyUsageInflight })
      : "";
    const initialUsageHtml = initialUsage ? renderAntigravityUsage(initialUsage) : "";
    body += `<div class="prov-quota"><div class="prov-quota-head"><strong>官方配额</strong><span class="prov-quota-meta" id="prov-agy-meta">${initialMeta}</span>` +
      `<button class="ui-icon-btn" type="button" data-act="agy-usage" id="pv-agy-usage-refresh" aria-label="刷新配额" data-tip="刷新配额">${ICONS.refresh}</button></div>` +
      `<div id="pv-agy-usage" aria-live="polite">${initialUsageHtml}</div></div>`;
    body += accountOption(
      "权限确认模式",
      formatAntigravityModeDesc(currentMode, acp?.defaultPermissions),
      antigravityModeControl(currentMode),
    );
  }

  const modelSummary = models.length
    ? `可用模型：${esc(models.slice(0, 6).join("、"))}${models.length > 6 ? ` 等 ${models.length} 个` : ""}`
    : "已连接官方 Antigravity ACP 运行时";
  const desc = !installed
    ? "仅使用 Antigravity 时才需要安装。其他登录方式和 API Key 可以直接使用。"
    : failed && !connected
      ? esc(acp.error || "Antigravity ACP 状态探测失败")
      : connected
        ? `${esc(versionText)} · ${modelSummary}`
        : `已检测到 ${esc(versionText)} · 通过官方 ACP 登录使用 Google AI Pro / Ultra 订阅，凭据完全由官方客户端托管`;

  const cardPill = !installed
    ? pill("", "可选")
    : connected
      ? pill("ok", "已连接 · 官方 ACP")
      : failed
        ? pill("bad", "状态异常")
        : pill("", versionText);

  return accountCard({
    id: "google",
    state: !installed ? "unavailable" : connected ? "connected" : "idle",
    logo: logoTile("google", ICONS.spark),
    title: "Google Antigravity (ACP)",
    pill: cardPill,
    desc,
    actions,
    body,
  });
}

function goAccountCard() {
  const connected = pvState.data.goConnected;
  const formOpen = pvState.goFormOpen;
  const actions = connected
    ? `<button class="btn prov-small" type="button" data-act="go-form" id="pv-go-login">更新 Key</button>` +
      `<button class="btn prov-small" type="button" data-act="go-logout" id="pv-go-logout">断开</button>`
    : formOpen ? "" : `<button class="btn btn-send" type="button" data-act="go-form" id="pv-go-login">连接</button>`;
  const body = formOpen
    ? `<div class="prov-inline-form"><input type="password" id="go-key" placeholder="粘贴 OpenCode Go API Key（op_…），粘贴后自动连接" autocomplete="off" spellcheck="false">` +
      `<button class="btn btn-send" type="button" data-act="go-connect" id="go-connect">连接</button>` +
      `<button class="btn" type="button" data-act="go-cancel">取消</button></div>` +
      `<div class="prov-inline-note">还没有 Key？<button class="prov-link" type="button" data-act="go-open" id="pv-go-open">去 opencode.ai 订阅并复制 Key ↗</button></div>`
    : "";
  return accountCard({
    id: "opencode-go", state: connected ? "connected" : "idle", logo: logoTile("go", "Go"), title: "OpenCode Go",
    pill: connected ? pill("ok", "已连接") : "",
    desc: "首月 $5，之后 $10/月 · Grok、GPT、DeepSeek、Kimi、GLM、Qwen 等精选模型", actions, body,
  });
}

function renderAccountsPage() {
  const optionalCodex = pvState.data.codex?.installed ? "" :
    '<p>想使用独立的 Codex 内核？<button class="prov-link" type="button" data-act="codex-install">查看安装说明 ↗</button> <button class="prov-link" type="button" data-act="codex-refresh">重新检测</button></p>';
  const agyInstalled = pvState.data.antigravityAcp?.installed;
  const optional = optionalCodex || !agyInstalled
    ? '<details class="prov-optional"><summary>其他可选工具（无需安装即可聊天）</summary>' + optionalCodex + (agyInstalled ? "" : googleAccountCard()) + '</details>' : "";
  const body = pageHead("订阅账号", "选择已有订阅的服务，在浏览器中完成登录。如果服务商给了你密钥，请选择左侧的「API 供应商」。") +
    '<div class="prov-accounts">' + chatgptAccountCard() + (agyInstalled ? googleAccountCard() : "") + googleUltraAccountCard() + goAccountCard() + optional + '</div>';
  const panel = setPanel(body);
  panel.onclick = onAccountsClick;
  const goKey = panel.querySelector("#go-key");
  if (goKey) {
    goKey.focus();
    goKey.addEventListener("keydown", (event) => { if (event.key === "Enter") connectOpenCodeGo(); });
    // 粘贴即连接：Key 形如一整段无空白文本时直接校验，省去再点一次。
    goKey.addEventListener("paste", () => setTimeout(() => { if (/^\S{16,}$/.test(goKey.value.trim())) connectOpenCodeGo(); }, 0));
  }
  const agyUsage = panel.querySelector("#pv-agy-usage");
  if (agyUsage && (!pvAgyUsageCache || pvAgyUsageCache.stale === true)) {
    void refreshAntigravityAcpUsage(agyUsage, { refresh: false });
  }
}

function rerenderAccountsIfVisible() {
  if (pvState.page === "accounts" && !els.providersOverlay.classList.contains("hidden") && pvState.data && !pvState.data.error) renderAccountsPage();
}

function onAccountsClick(event) {
  const target = event.target.closest("[data-act]");
  if (!target || target.disabled) return;
  const provider = target.dataset.provider;
  switch (target.dataset.act) {
    case "chatgpt-login": return runAccountLogin("chatgpt", () => api.loginChatGPT(target.dataset.accountId));
    case "codex-login": return runAccountLogin("codex", () => api.loginCodexKernel(), { hotRestart: false });
    case "codex-install": return api.openExternal("https://developers.openai.com/codex/cli/");
    case "codex-refresh": return refreshKernelCatalog(true).then(reloadProviderManager);
    case "oauth-login": return runAccountLogin(provider, () => api.piLoginOAuth(provider));
    case "google-ultra-terms": return api.openExternal(GOOGLE_PLAN_TERMS_URL);
    case "agy-login": return runAccountLogin(ANTIGRAVITY_ACP_PROVIDER_ID, () => api.loginAntigravityAcp(), { hotRestart: false });
    case "agy-logout": return disconnectAntigravityAcp();
    case "agy-refresh": return refreshAntigravityAcp(target);
    case "agy-usage": return refreshAntigravityAcpUsage(providerPanel().querySelector("#pv-agy-usage"), { refresh: true });
    case "agy-mode": return changeAntigravityAcpMode(target);
    case "agy-open": return api.openExternal(ANTIGRAVITY_DOCS_URL);
    case "cancel-login": return cancelAccountLogin(target.dataset.kind);
    case "chatgpt-logout": return disconnectChatGPT();
    case "oauth-logout": return logoutOAuthAccount(provider);
    case "chatgpt-usage": return api.openExternal("https://chatgpt.com/settings/usage");
    case "chatgpt-models": return refreshChatGPTCatalog(target);
    case "chatgpt-fast": return toggleChatGPTFast(target);
    case "go-form":
      pvState.goFormOpen = true;
      return renderAccountsPage();
    case "go-cancel":
      pvState.goFormOpen = false;
      return renderAccountsPage();
    case "go-connect": return connectOpenCodeGo();
    case "go-open": return api.openExternal(OPENCODE_GO_AUTH_URL);
    case "go-logout": return deleteProvider(OPENCODE_GO_PROVIDER_ID, { title: "断开 OpenCode Go", message: "确定断开 OpenCode Go 并删除它的 Key 与模型配置吗？", okText: "断开", done: "已断开 OpenCode Go" });
    default: return undefined;
  }
}

/** 浏览器登录：按钮变成「等待浏览器授权 · 取消」，完成后热重启并刷新；取消不提示错误。 */
async function runAccountLogin(kind, call, options = {}) {
  if (pvState.login) return;
  const originalFile = state.activeFile;
  const originalCwd = state.cwd;
  const label = ACCOUNT_LABELS[kind] || kind;
  pvState.login = kind;
  rerenderAccountsIfVisible();
  let res;
  try { res = await call(); } catch (error) { res = { ok: false, error: errorText(error) }; }
  pvState.login = null;
  if (!res || !res.ok) {
    const message = (res && res.error) || "登录失败";
    if (!/取消|cancel/i.test(message)) {
      const help = /fetch failed|network|timeout|超时|econn|enotfound|abort/i.test(message)
        ? "请检查网络并重新登录。若浏览器已完成授权，请确认它和 PI Desktop 在同一台电脑上。"
        : "请在浏览器完成授权，并确认账号有可用的模型权限。也可以改用 API Key。";
      showErrorToast(label + " 登录未完成。" + help, res?.detail ? message + "\n" + res.detail : message);
    }
    rerenderAccountsIfVisible();
    return;
  }
  const sameTarget = originalFile === state.activeFile && originalCwd === state.cwd;
  await afterModelsChange(sameTarget ? res : { ...res, bundle: null }, `已登录 ${label}`, options);
  if (!sameTarget || state.kernels?.mode !== "auto" || state.isStreaming || state.sendPreparing ||
      originalCwd !== state.cwd || state.activeFile !== (res.bundle?.state?.sessionFile || originalFile)) return;
  const provider = { chatgpt: "pi-chatgpt", codex: "codex-app-server" }[kind] || kind;
  const available = state.models.filter(m => m.provider === provider);
  const selected = available.find(m => m.id === state.session?.model?.id) || available.find(m => m.isDefault) || available[0];
  if (selected) await chooseModel(provider, selected.id);
}

async function cancelAccountLogin(kind) {
  if (kind === "codex") return api.cancelCodexKernelLogin();
  const res = kind === "chatgpt"
    ? await api.cancelChatGPTLogin()
    : kind === ANTIGRAVITY_ACP_PROVIDER_ID
      ? await api.cancelAntigravityAcpLogin()
      : await api.piCancelLogin();
  if (!res || !res.ok) showErrorToast("取消登录失败", (res && res.error) || "未知错误");
}

async function disconnectAntigravityAcp() {
  const confirmed = await confirmDialog({
    title: "退出 Google Antigravity (ACP)",
    message: "确定通过官方 ACP 退出当前 Google Antigravity 登录状态吗？",
    okText: "退出",
    danger: true,
  });
  if (!confirmed) return;
  const res = await api.logoutAntigravityAcp();
  if (!res || !res.ok) {
    showErrorToast("Google Antigravity 退出失败", (res && res.error) || "未知错误");
    return;
  }
  clearRememberedAntigravityUsage();
  await afterModelsChange(res, "已退出 Google Antigravity (ACP)", { hotRestart: false });
}

async function refreshAntigravityAcp(button) {
  if (button) {
    button.disabled = true;
    button.classList.add("spinning");
  }
  try {
    const res = await api.getAntigravityAcpStatus({ refresh: true });
    if (!res || !res.ok) {
      showErrorToast("探测 Antigravity ACP 失败", (res && res.error) || "未知错误");
      return;
    }
    if (res.bundle) {
      applyConnectData(res.bundle);
      rebuildModelPicker();
    }
    await reloadProviderManager();
    toast(res.connected ? "Antigravity ACP 模型列表已刷新" : res.installed ? "已检测到 agy CLI，尚未登录" : "未检测到 agy CLI", "info", 2500);
  } finally {
    if (button) {
      button.disabled = false;
      button.classList.remove("spinning");
    }
  }
}

async function changeAntigravityAcpMode(button) {
  const mode = button?.dataset?.mode;
  if (!mode || button.getAttribute("aria-pressed") === "true") return;
  const group = button.closest(".ui-seg");
  const buttons = group ? [...group.querySelectorAll("button")] : [button];
  buttons.forEach((btn) => { btn.disabled = true; });
  try {
    const res = await api.setAntigravityAcpMode(mode);
    if (!res || !res.ok) throw new Error((res && res.error) || "权限模式保存失败");
    buttons.forEach((btn) => btn.setAttribute("aria-pressed", String(btn.dataset.mode === mode)));
    if (pvState.data?.antigravityAcp) {
      pvState.data.antigravityAcp.permissionMode = mode;
      if (res.defaultPermissions) pvState.data.antigravityAcp.defaultPermissions = res.defaultPermissions;
    }
    const descEl = group?.closest(".prov-option")?.querySelector("p");
    if (descEl) {
      descEl.innerHTML = formatAntigravityModeDesc(mode, res.defaultPermissions || pvState.data?.antigravityAcp?.defaultPermissions);
    }
    const label = (ANTIGRAVITY_ACP_MODES.find((item) => item.id === mode) || {}).label || mode;
    toast(`Antigravity 权限模式已切换为「${label}」`, "info", 2500);
  } catch (error) {
    showErrorToast("权限模式设置失败", errorText(error));
  } finally {
    buttons.forEach((btn) => { btn.disabled = false; });
  }
}

async function disconnectChatGPT() {
  const confirmed = await confirmDialog({ title: "退出 ChatGPT", message: "确定退出当前 ChatGPT 账户吗？Fast 模式会一并关闭。", okText: "退出", danger: true });
  if (!confirmed) return;
  const res = await api.logoutChatGPT();
  if (!res || !res.ok) {
    showErrorToast((res && res.error) || "退出失败", res && res.detail);
    return;
  }
  await afterModelsChange(res, "已退出 ChatGPT");
}

async function logoutOAuthAccount(providerId) {
  const label = ACCOUNT_LABELS[providerId] || providerId;
  const confirmed = await confirmDialog({ title: `退出 ${label}`, message: `确定退出 ${label} 吗？本机保存的登录凭据会被删除。`, okText: "退出", danger: true });
  if (!confirmed) return;
  const res = await api.piLogoutOAuth(providerId);
  if (!res || !res.ok) {
    showErrorToast(`${label} 退出失败`, (res && res.error) || "未知错误");
    return;
  }
  await afterModelsChange(res, `已退出 ${label}`);
}

async function toggleChatGPTFast(button) {
  const enabled = button.getAttribute("aria-pressed") !== "true";
  button.disabled = true;
  try {
    const result = await api.setChatGPTFastMode(enabled);
    if (!result || !result.ok) throw new Error((result && result.error) || "Fast 模式设置失败");
    button.setAttribute("aria-pressed", String(enabled));
    if (pvState.data?.chatgpt) pvState.data.chatgpt.fastMode = enabled;
    await refreshChatGPTStatus();
    toast(enabled ? "Fast 模式已开启" : "Fast 模式已关闭", "info", 2500);
  } catch (error) {
    showErrorToast("Fast 模式设置失败", errorText(error));
  } finally {
    button.disabled = false;
  }
}

async function refreshChatGPTCatalog(button) {
  button.disabled = true;
  button.textContent = "刷新中…";
  try {
    const res = await api.refreshChatGPTModels();
    if (!res?.ok) throw new Error(res?.error || "无法读取模型目录");
    await afterModelsChange(res, res.catalogWarning ? "ChatGPT 模型刷新未完成" : "已刷新 ChatGPT 模型", { hotRestart: false });
  } catch (error) {
    showErrorToast("ChatGPT 模型刷新失败", errorText(error));
  } finally {
    button.disabled = false;
    button.textContent = "刷新模型";
  }
}

function codexWindowLabel(minutes) {
  if (!Number.isFinite(minutes)) return "额度窗口";
  if (minutes === CODEX_WEEK_MINUTES) return "每周";
  if (minutes % 1440 === 0) return `${minutes / 1440} 天`;
  if (minutes % 60 === 0) return `${minutes / 60} 小时`;
  return `${minutes} 分钟`;
}

function codexResetLabel(timestamp) {
  if (!Number.isFinite(timestamp)) return "";
  const value = new Date(timestamp * 1000).toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
  return `${value} 重置`;
}

async function refreshAntigravityAcpUsage(container, { refresh = false } = {}) {
  if (!container || typeof api.getAntigravityAcpUsage !== "function") return;
  const button = providerPanel()?.querySelector("#pv-agy-usage-refresh");
  if (refresh && button?.disabled) return;
  if (!refresh && pvAgyUsageInflight) return;
  if (refresh && button) { button.disabled = true; button.classList.add("spinning"); }
  pvAgyUsageInflight = true;
  container.setAttribute("aria-busy", "true");
  let lastRendered = pvAgyUsageCache;
  let renderedCached = !!lastRendered && !!container.innerHTML;
  if (!container.innerHTML) {
    container.innerHTML = '<div class="pv-loading"><span class="spinner"></span>正在读取官方配额…</div>';
  } else if (lastRendered) {
    const meta = providerPanel()?.querySelector("#prov-agy-meta");
    if (meta) meta.innerHTML = renderAntigravityUsageMeta(lastRendered, { refreshing: true });
  }
  try {
    let needsFreshFetch = refresh;
    if (!refresh) {
      if (renderedCached && lastRendered?.stale === true) {
        needsFreshFetch = true;
      } else {
        const res = await api.getAntigravityAcpUsage({ allowStale: true });
        if (!res || !res.ok) throw new Error((res && res.error) || "配额读取失败");
        lastRendered = rememberAntigravityUsage(res);
        renderedCached = true;
        if (container.isConnected) {
          container.innerHTML = renderAntigravityUsage(res);
          const meta = providerPanel()?.querySelector("#prov-agy-meta");
          if (meta) meta.innerHTML = renderAntigravityUsageMeta(res, { refreshing: res.stale === true });
        }
        needsFreshFetch = res.stale === true;
      }
    }

    if (needsFreshFetch) {
      const fresh = await api.getAntigravityAcpUsage({ refresh });
      if (!fresh || !fresh.ok) {
        if (refresh) throw new Error((fresh && fresh.error) || "配额读取失败");
        if (lastRendered && pvState.page === "accounts" && !els.providersOverlay.classList.contains("hidden")) {
          const meta = providerPanel()?.querySelector("#prov-agy-meta");
          if (meta) meta.innerHTML = renderAntigravityUsageMeta(lastRendered);
        }
        return;
      }
      const normalized = rememberAntigravityUsage({ ...fresh, stale: false });
      lastRendered = normalized;
      renderedCached = true;
      if (pvState.page !== "accounts" || els.providersOverlay.classList.contains("hidden")) return;
      const liveContainer = container.isConnected ? container : providerPanel()?.querySelector("#pv-agy-usage");
      if (liveContainer) liveContainer.innerHTML = renderAntigravityUsage(normalized);
      const freshMeta = providerPanel()?.querySelector("#prov-agy-meta");
      if (freshMeta) freshMeta.innerHTML = renderAntigravityUsageMeta(normalized);
    }
  } catch (error) {
    if (pvState.page !== "accounts" || els.providersOverlay.classList.contains("hidden")) return;
    const liveContainer = container.isConnected ? container : providerPanel()?.querySelector("#pv-agy-usage");
    if (renderedCached && lastRendered) {
      const meta = providerPanel()?.querySelector("#prov-agy-meta");
      if (meta) meta.innerHTML = renderAntigravityUsageMeta(lastRendered);
      if (refresh) showErrorToast("刷新官方配额失败", errorText(error));
    } else if (liveContainer) {
      liveContainer.innerHTML = `<div class="prov-error" role="alert">${esc(error.message)}；点击右上角刷新重试。</div>`;
    }
  } finally {
    pvAgyUsageInflight = false;
    const liveButton = (button && button.isConnected) ? button : providerPanel()?.querySelector("#pv-agy-usage-refresh");
    if (refresh && liveButton) { liveButton.disabled = false; liveButton.classList.remove("spinning"); }
    const liveContainer = container.isConnected ? container : providerPanel()?.querySelector("#pv-agy-usage");
    if (liveContainer) liveContainer.setAttribute("aria-busy", "false");
  }
}

function applyPushedAntigravityUsage(usage) {
  if (!usage || !Array.isArray(usage.groups)) return;
  const normalized = rememberAntigravityUsage({ ...usage, stale: false });
  if (!normalized || els.providersOverlay.classList.contains("hidden") || pvState.page !== "accounts") return;
  const panel = providerPanel();
  if (!panel) return;
  const container = panel.querySelector("#pv-agy-usage");
  if (container) container.innerHTML = renderAntigravityUsage(normalized);
  const meta = panel.querySelector("#prov-agy-meta");
  if (meta) meta.innerHTML = renderAntigravityUsageMeta(normalized, { refreshing: false });
}

function antigravityWindowLabel(bucket) {
  if (!bucket) return "配额窗口";
  if (bucket.window === "5h" || bucket.windowMinutes === 5 * 60) return "5 小时已用";
  if (bucket.window === "weekly" || bucket.windowMinutes === CODEX_WEEK_MINUTES) return "周限制已用";
  if (Number.isFinite(bucket.windowMinutes)) return `${codexWindowLabel(bucket.windowMinutes)}已用`;
  return bucket.name || "配额窗口";
}

function formatAntigravityGroupModels(description) {
  if (typeof description !== "string" || !description.trim()) return "";
  return description.replace(/^Models within this group:\s*/i, "").trim();
}

function renderAntigravityBucket(bucket) {
  if (!bucket) return "";
  const rawUsed = Number(bucket.usedPercent);
  const clamped = Number.isFinite(rawUsed) ? Math.max(0, Math.min(100, rawUsed)) : 0;
  const usedDisplay = Number(clamped.toFixed(1));
  const remainingDisplay = Math.max(0, Math.min(100, Number((100 - usedDisplay).toFixed(1))));
  const tone = clamped >= 90 ? " danger" : clamped >= 75 ? " warn" : "";
  const parts = [`剩余 ${remainingDisplay}%`];
  const reset = codexResetLabel(bucket.resetsAt);
  if (reset) parts.push(reset);
  else if (usedDisplay <= 0) parts.push("暂未消耗");
  const subtitle = parts.join(" · ");
  return `<div class="prov-quota-row"><span>${esc(antigravityWindowLabel(bucket))}</span>` +
    `<div class="usage-bar"><span class="usage-fill${tone}" style="width:${clamped}%"></span></div>` +
    `<strong>${esc(String(usedDisplay))}%</strong>${subtitle ? `<small>${esc(subtitle)}</small>` : ""}</div>`;
}

function renderAntigravityUsage(usage) {
  const groups = Array.isArray(usage?.groups) ? usage.groups : [];
  const blocks = groups.map((group) => {
    const buckets = Array.isArray(group?.buckets) ? group.buckets : [];
    const rows = buckets.map((bucket) => renderAntigravityBucket(bucket)).join("");
    const modelsDesc = formatAntigravityGroupModels(group?.description);
    const title = group?.name || group?.limitReached || groups.length > 1
      ? `<div class="prov-quota-group-title"${modelsDesc ? ` title="${esc(modelsDesc)}"` : ""}>` +
        `<span>${esc(group?.name || "默认模型组")}</span>` +
        (modelsDesc ? `<span class="prov-quota-group-models">${esc(modelsDesc)}</span>` : "") +
        `${group?.limitReached ? pill("bad", "已达上限") : ""}</div>`
      : "";
    return `<div class="prov-quota-group">${title}${rows || '<div class="prov-hint">暂无窗口配额</div>'}</div>`;
  }).join("");
  return blocks || '<div class="prov-hint">官方没有返回配额数据</div>';
}

function renderAntigravityUsageMeta(usage, { refreshing = false } = {}) {
  const ts = Number.isFinite(usage?.fetchedAt) ? new Date(usage.fetchedAt) : new Date();
  const updated = ts.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });
  return refreshing
    ? `<span>${esc(updated)} 更新 · 刷新中…</span>`
    : `<span>${esc(updated)} 更新</span>`;
}

async function connectOpenCodeGo() {
  const panel = providerPanel();
  const input = panel.querySelector("#go-key");
  const button = panel.querySelector("#go-connect");
  if (!input || !button || button.disabled) return;
  const key = input.value.trim();
  if (!key) {
    toast("请粘贴 OpenCode Go API Key", "warning");
    input.focus();
    return;
  }
  button.disabled = true;
  button.textContent = "连接中…";
  const res = await api.loginOpenCodeGo(key);
  if (!res || !res.ok) {
    button.disabled = false;
    button.textContent = "连接";
    showErrorToast((res && res.error) || "连接失败", res && res.detail);
    return;
  }
  pvState.goFormOpen = false;
  await afterModelsChange(res, "已连接 OpenCode Go");
  if (res.warning) setTimeout(() => toast(res.warning, "warning", 6000), 500);
}

// ---------------------------------------------------------------------------
// API 供应商列表：自动检测连通性、自动提示 CC Switch 未导入项
// ---------------------------------------------------------------------------

function renderProvidersPage() {
  const { families, res } = pvState.data;
  const actions = families.length
    ? `<button class="btn" type="button" data-act="probe-all" id="pv-probe-all">${ICONS.refresh}重新检测</button><button class="btn btn-send" type="button" data-act="add" id="pv-add">添加供应商</button>`
    : "";
  let body = pageHead("API 供应商", "接入 OpenAI / Anthropic / Gemini 兼容接口：填好地址和 Key，接口类型、模型、价格与上下文自动识别。", actions);
  body += `<div id="prov-ccs-banner"></div>`;
  if (res.error) body += `<div class="prov-error">models.json 有语法错误，保存不会覆盖原文件，请先修正：${esc(res.error)}</div>`;
  if (families.length) {
    body += `<label class="prov-search">${ICONS.search}<input type="search" id="pv-search" aria-label="搜索供应商或模型" placeholder="搜索供应商或模型" value="${esc(pvState.query)}">` +
      `<span class="prov-search-count" id="pv-search-count">${providerSearchCount(families)}</span></label>`;
    body += `<div class="prov-list" id="pv-list">${renderProviderRows(families)}</div>`;
  } else {
    body += `<div class="ui-empty"><strong>还没有 API 供应商</strong><span>DeepSeek、Kimi、OpenRouter、本地 Ollama……粘贴地址和 Key 就能接入。</span>` +
      `<button class="btn btn-send" type="button" data-act="add" id="pv-add">添加供应商</button></div>`;
  }
  body += `<p class="prov-foot">配置保存在 <code>${esc(res.path)}</code>，保存后 Pi 自动热重启。` +
    ` <button class="prov-link" type="button" data-act="ccs-import" id="pv-import-cc">从 CC Switch 导入…</button></p>`;
  const panel = setPanel(body);
  panel.onclick = onProvidersClick;
  const search = panel.querySelector("#pv-search");
  if (search) {
    search.addEventListener("input", () => {
      pvState.query = search.value.trim().toLowerCase();
      panel.querySelector("#pv-search-count").textContent = providerSearchCount(families);
      panel.querySelector("#pv-list").innerHTML = renderProviderRows(families);
      applyProbeStates();
    });
  }
  applyProbeStates();
  renderCcBanner();
  void autoProbeProviders();
  void autoScanCcSwitch();
}

function onProvidersClick(event) {
  const target = event.target.closest("[data-act]");
  if (!target || target.disabled) return;
  const id = target.dataset.id;
  switch (target.dataset.act) {
    case "add": return renderAddView();
    case "edit": return openProviderEditor(id);
    case "delete": return deleteProvider(id);
    case "sync": return syncProviderFromList(id, target);
    case "probe-all": return autoProbeProviders(true);
    case "ccs-import": return importCcSwitchProviders();
    default: return undefined;
  }
}

function providerSearchValues(row) {
  const values = [row.family, ...(row.members || [])];
  for (const config of [row.primary, ...(row.memberConfigs || [])]) {
    if (config) values.push(config.name, config.baseUrl, config.api, config.keyLabel);
  }
  return values.map((value) => String(value || "").toLowerCase());
}

function providerMatchesQuery(row) {
  return !pvState.query || providerSearchValues(row).some((value) => value.includes(pvState.query));
}

function matchingProviderModels(row) {
  const models = Array.isArray(row.primary && row.primary.models) ? row.primary.models : [];
  return models.filter((model) => [model && model.id, model && model.name].some((value) => String(value || "").toLowerCase().includes(pvState.query)));
}

function providerSearchResults(families) {
  if (!pvState.query) return families.map((row) => ({ type: "provider", row }));
  return families.flatMap((row) => [
    ...(providerMatchesQuery(row) ? [{ type: "provider", row }] : []),
    ...matchingProviderModels(row).map((model) => ({ type: "model", row, model })),
  ]);
}

function providerSearchCount(families) {
  return pvState.query ? `${providerSearchResults(families).length} 个结果` : `${families.length} 个供应商`;
}

function renderProviderRows(families) {
  const body = providerSearchResults(families).map((result) => (result.type === "model" ? renderModelSearchRow(result.row, result.model) : renderProviderRow(result.row))).join("");
  return body || `<div class="ui-empty">没有匹配的供应商或模型</div>`;
}

function renderProviderRow(row) {
  const p = row.primary || {};
  const models = Array.isArray(p.models) ? p.models : [];
  const name = p.name || row.family;
  const tags = `<span class="prov-tag">${esc(apiShort(p.api))}</span>` +
    (row.family === OPENCODE_GO_PROVIDER_ID ? `<span class="prov-tag accent">订阅</span>` : "") +
    (row.members.length > 1 ? `<span class="prov-tag">${row.members.length} 个 Key</span>` : "");
  return `<div class="prov-row pv-row" data-family="${esc(row.family)}"><span class="ui-dot" data-probe-dot></span>` +
    `<button class="prov-row-main pv-edit" type="button" data-act="edit" data-id="${esc(row.family)}" aria-label="编辑「${esc(name)}」">` +
    `<span class="prov-row-title"><span>${esc(name)}</span>${tags}</span>` +
    `<span class="prov-row-sub">${esc(hostLabel(p.baseUrl))} · ${models.length ? `${models.length} 个模型` : "模型来自内置目录"} · <span data-probe-text>未检测</span></span></button>` +
    `<div class="prov-row-actions">` +
    `<button class="ui-icon-btn pv-sync" type="button" data-act="sync" data-id="${esc(row.family)}" aria-label="同步「${esc(name)}」的模型" data-tip="同步模型">${ICONS.refresh}</button>` +
    `<button class="ui-icon-btn danger pv-del" type="button" data-act="delete" data-id="${esc(row.family)}" aria-label="删除「${esc(name)}」" data-tip="删除">${ICONS.trash}</button>` +
    `</div></div>`;
}

function renderModelSearchRow(row, model) {
  const providerName = row.primary && row.primary.name ? row.primary.name : row.family;
  return `<div class="prov-row model pv-model-row"><span class="ui-dot" style="visibility:hidden"></span>` +
    `<button class="prov-row-main pv-edit" type="button" data-act="edit" data-id="${esc(row.family)}">` +
    `<span class="prov-row-title"><span>${esc(model.name || model.id)}</span><span class="prov-tag accent">模型</span></span>` +
    `<span class="prov-row-sub">${esc(providerName)} · ${esc(model.id || "")}</span></button></div>`;
}

function probeKey(row) {
  const p = row.primary || {};
  return JSON.stringify([p.baseUrl, p.api, p.apiKey, p.headers]);
}

function probeView(probe) {
  if (!probe) return { dot: "", text: "未检测", tone: "" };
  switch (probe.state) {
    case "checking": return { dot: "checking", text: "检测中…", tone: "" };
    case "ok": return { dot: "ok", text: `可用 · ${probe.latencyMs} ms`, tone: "ok", tip: `接口返回 ${probe.modelCount} 个模型` };
    case "auth": return { dot: "auth", text: "Key 无效或没有权限", tone: "bad", tip: probe.error };
    case "offline": return { dot: "offline", text: probe.error === "连接超时" ? "连接超时" : "无法连接", tone: "warn", tip: probe.error };
    case "unknown": return { dot: "", text: "接口不提供模型列表", tone: "", tip: probe.error };
    case "skipped": return { dot: "", text: "未检测", tone: "", tip: probe.error };
    default: return { dot: "error", text: probe.status ? `异常 · HTTP ${probe.status}` : "检测失败", tone: "bad", tip: probe.error };
  }
}

function applyProbeStates(onlyFamily) {
  const list = providerPanel()?.querySelector("#pv-list");
  if (!list) return;
  for (const rowEl of list.querySelectorAll(".prov-row[data-family]")) {
    if (onlyFamily && rowEl.dataset.family !== onlyFamily) continue;
    const view = probeView(pvState.probes.get(rowEl.dataset.family));
    const dot = rowEl.querySelector("[data-probe-dot]");
    const text = rowEl.querySelector("[data-probe-text]");
    if (dot) dot.className = `ui-dot${view.dot ? ` ${view.dot}` : ""}`;
    if (text) {
      text.className = view.tone;
      text.textContent = view.text;
      if (view.tip) text.dataset.tip = view.tip; else delete text.dataset.tip;
    }
  }
}

/** 打开列表即检测：只请求各接口的模型列表，并发 4 个；5 分钟内的结果直接复用。 */
async function autoProbeProviders(force = false) {
  const families = pvState.data?.families || [];
  const queue = families.filter((row) => {
    const cached = pvState.probes.get(row.family);
    return force || !cached || cached.key !== probeKey(row) || (cached.state !== "checking" && Date.now() - cached.at > PROBE_TTL_MS);
  });
  if (!queue.length) return;
  for (const row of queue) pvState.probes.set(row.family, { key: probeKey(row), state: "checking", at: Date.now() });
  applyProbeStates();
  const worker = async () => {
    while (queue.length) {
      const row = queue.shift();
      const p = row.primary || {};
      let result;
      try {
        result = await api.probeProvider({ baseUrl: p.baseUrl, api: p.api || "openai-completions", apiKey: p.apiKey || "", headers: p.headers || {} });
      } catch (error) {
        result = { ok: false, error: errorText(error) };
      }
      pvState.probes.set(row.family, {
        key: probeKey(row), at: Date.now(), state: result && result.ok ? result.state : "error",
        latencyMs: result?.latencyMs, modelCount: result?.modelCount, status: result?.status, error: result?.error,
      });
      applyProbeStates(row.family);
    }
  };
  await Promise.all(Array.from({ length: Math.min(PROBE_CONCURRENCY, queue.length) }, worker));
}

function freshCcCandidates() {
  const scan = pvState.ccs;
  if (!scan || !scan.ok || !scan.found) return [];
  const providers = pvState.data?.providers || {};
  return scan.candidates.filter((candidate) => !providers[candidate.id]);
}

function renderCcBanner() {
  const host = providerPanel()?.querySelector("#prov-ccs-banner");
  if (!host) return;
  const fresh = freshCcCandidates();
  host.innerHTML = fresh.length
    ? `<div class="prov-banner">${ICONS.import}<span>CC Switch 里有 ${fresh.length} 个供应商还没导入：${esc(fresh.slice(0, 3).map((item) => item.name).join("、"))}${fresh.length > 3 ? " 等" : ""}</span>` +
      `<button class="btn prov-small" type="button" data-act="ccs-import">查看并导入</button></div>`
    : "";
}

async function autoScanCcSwitch() {
  if (!pvState.ccs) {
    try { pvState.ccs = await api.scanCcSwitchProviders(); } catch { pvState.ccs = { ok: false }; }
  }
  renderCcBanner();
}

async function syncProviderFromList(family, button) {
  if (!family || button.disabled) return;
  button.disabled = true;
  button.classList.add("spinning");
  createProviderDraft(family);
  const name = pvDraft.fields.name || family;
  let config;
  try {
    config = providerAutomationConfig();
    if (!config.baseUrl) throw new Error("请先填写接口地址");
  } catch (error) {
    pvDraft = null;
    button.disabled = false;
    button.classList.remove("spinning");
    toast(error.message, "warning");
    return;
  }
  const res = await api.discoverProviderModels(config);
  button.disabled = false;
  button.classList.remove("spinning");
  if (!res || !res.ok) {
    pvDraft = null;
    showErrorToast(`同步「${name}」失败`, (res && res.error) || "未知错误");
    return;
  }
  const before = JSON.stringify(pvDraft.models);
  pvDraft.models = mergeDiscoveredMetadata(pvDraft.models, res.models);
  const fresh = newDiscoveredModels(res.models);
  if (fresh.length) {
    renderEditorView();
    openDiscovery(fresh, res.discoveredCount, { autoSave: true });
    return;
  }
  if (JSON.stringify(pvDraft.models) !== before) {
    await saveProvider(`已同步「${name}」，补全了模型参数`);
    return;
  }
  pvDraft = null;
  toast(`「${name}」的模型列表已是最新`, "info");
}

// ---------------------------------------------------------------------------
// 添加供应商：地址 + Key → 自动识别接口类型、拉取并补全模型 → 勾选保存
// ---------------------------------------------------------------------------

/** 从一段粘贴文本里拆出接口地址和 Key（env、JSON、curl 都行）。 */
function parseConnectionText(text) {
  const value = String(text || "");
  const url = ((value.match(/https?:\/\/[^\s"'`<>]+/i) || [])[0] || "").replace(/[,;)\]}]+$/, "");
  const rest = url ? value.replace(url, " ") : value;
  const key =
    (rest.match(/(?:api[_-]?key|key|token|secret|authorization)["']?\s*[:=]\s*["']?(?:Bearer\s+)?([A-Za-z0-9._-]{12,})/i) || [])[1] ||
    (rest.match(/Bearer\s+([A-Za-z0-9._-]{12,})/i) || [])[1] ||
    (rest.match(/\b((?:sk|ak|pk)-[A-Za-z0-9._-]{12,}|op_[A-Za-z0-9._-]{12,})/) || [])[1] || "";
  return { url, key };
}

function suggestProviderIdentity(baseUrl, presetId) {
  const providers = pvState.data?.providers || {};
  const preset = PROVIDER_PRESETS.find((item) => item.id === presetId) || PROVIDER_PRESETS.find((item) => sameEndpointHost(item.baseUrl, baseUrl));
  let id = preset ? preset.id : "";
  let name = preset ? preset.name : "";
  if (!id) {
    let url = null;
    try { url = new URL(baseUrl); } catch { /* 地址无效时用通用 ID */ }
    if (url) {
      const host = url.hostname.toLowerCase();
      if (/^(?:localhost|127\.|0\.0\.0\.0|\[::1\])/.test(host)) {
        id = LOCAL_PORT_NAMES[url.port] || `local-${url.port || "server"}`;
      } else {
        const labels = host.split(".");
        while (labels.length > 1 && TLD_LABELS.has(labels[labels.length - 1])) labels.pop();
        const meaningful = labels.filter((label) => !GENERIC_HOST_LABELS.has(label));
        id = meaningful[meaningful.length - 1] || labels[0] || "";
      }
    }
    id = id.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "custom";
    name = id.charAt(0).toUpperCase() + id.slice(1);
  }
  let unique = id;
  for (let n = 2; providers[unique]; n++) unique = `${id}-${n}`;
  return { id: unique, name };
}

function renderAddView(prefill = {}) {
  pvState.add = {
    baseUrl: prefill.baseUrl || "", apiKey: prefill.apiKey || "", preset: prefill.preset || "",
    result: null, error: "", busy: false, selected: new Set(), query: "", id: "", name: "",
  };
  drawAddView();
  providerPanel().querySelector("#pa-url")?.focus();
}

function drawAddView() {
  const a = pvState.add;
  let body = subHead("API 供应商", "添加供应商", "选一个常用服务或直接粘贴接口地址，连接后自动识别接口类型、拉取模型并补全价格与上下文。");
  body += `<div class="prov-presets" role="group" aria-label="常用服务">${PROVIDER_PRESETS.map((preset) =>
    `<button class="prov-chip" type="button" data-act="preset" data-preset="${preset.id}" aria-pressed="${a.preset === preset.id}">${esc(preset.name)}</button>`).join("")}</div>`;
  body += `<div class="prov-fields prov-section">` +
    fieldRow("接口地址", `<input type="text" id="pa-url" class="mono" placeholder="https://api.example.com/v1，也可以把地址和 Key 一起粘贴进来" value="${esc(a.baseUrl)}" autocomplete="off" spellcheck="false">`) +
    fieldRow("API Key", `<input type="password" id="pa-key" class="mono" placeholder="sk-…，支持 $ENV_VAR；本地服务可留空" value="${esc(a.apiKey)}" autocomplete="off" spellcheck="false">${secretToggle("pa-key")}`) +
    `</div>`;
  body += `<div id="pa-result">${renderAddResult()}</div>`;
  const actions = `<div class="prov-actions-left"><button class="btn" type="button" data-act="manual" id="pa-manual">手动配置</button></div>` +
    (a.result
      ? `<button class="btn" type="button" data-act="detect">重新识别</button><button class="btn btn-send" type="button" data-act="save-detected" id="pa-save"></button>`
      : `<button class="btn btn-send" type="button" data-act="detect" id="pa-detect"${a.busy ? " disabled" : ""}>${a.busy ? "正在识别…" : "连接并识别"}</button>`);
  const panel = setPanel(body, actions);
  panel.onclick = onAddClick;
  const urlInput = panel.querySelector("#pa-url");
  const keyInput = panel.querySelector("#pa-key");
  urlInput.addEventListener("input", () => {
    a.baseUrl = urlInput.value;
    const match = PROVIDER_PRESETS.find((preset) => sameEndpointHost(preset.baseUrl, urlInput.value.trim()));
    if ((match?.id || "") !== a.preset) {
      a.preset = match?.id || "";
      panel.querySelectorAll("[data-preset]").forEach((chip) => chip.setAttribute("aria-pressed", String(chip.dataset.preset === a.preset)));
    }
  });
  urlInput.addEventListener("paste", (event) => {
    const parsed = parseConnectionText(event.clipboardData?.getData("text"));
    if (!parsed.url || !parsed.key) return;
    event.preventDefault();
    urlInput.value = a.baseUrl = parsed.url;
    keyInput.value = a.apiKey = parsed.key;
    urlInput.dispatchEvent(new Event("input"));
    toast("已从粘贴内容拆出接口地址和 Key，正在识别…", "info", 2500);
    void detectAddProvider();
  });
  keyInput.addEventListener("input", () => { a.apiKey = keyInput.value; });
  for (const input of [urlInput, keyInput]) {
    input.addEventListener("keydown", (event) => { if (event.key === "Enter" && !a.busy) void detectAddProvider(); });
  }
  if (a.result) bindAddResult(panel);
}

function renderAddResult() {
  const a = pvState.add;
  if (a.busy) return '<div class="pv-loading"><span class="spinner"></span><span>正在连接接口并识别模型…</span></div>';
  if (a.error) {
    return `<div class="prov-error" role="alert">${esc(a.error)}${a.detail ? `<details><summary>查看详情</summary>${esc(a.detail)}</details>` : ""}<div class="prov-error-actions">` +
      `<button class="btn prov-small" type="button" data-act="detect">重试</button><button class="btn prov-small" type="button" data-act="manual">改为手动配置</button></div></div>`;
  }
  if (!a.result) return "";
  const r = a.result;
  return `<div class="prov-detected">${ICONS.check}<span>已连接 · <b>${esc(apiShort(r.api))}</b> · 发现 ${r.discoveredCount} 个模型` +
    `${r.enrichedCount ? ` · 自动补全 ${r.enrichedCount} 项参数` : ""}</span></div>` +
    `<div class="prov-section"><div class="prov-grid-2">` +
    `<label class="prov-json">名称<input type="text" id="pa-name" value="${esc(a.name)}" placeholder="显示在模型选择器里"></label>` +
    `<label class="prov-json">ID<input type="text" id="pa-id" class="mono" value="${esc(a.id)}" placeholder="字母、数字与 . _ -"></label></div></div>` +
    `<div class="prov-section"><div class="prov-section-head"><div><h5>选择模型</h5><p>${r.models.length > PICK_ALL_LIMIT ? "模型较多，请勾选需要的；之后可随时在列表里同步添加。" : "默认全部添加，可取消不需要的。"}</p></div></div>` +
    pickToolbar("pa") + `<div class="prov-pick-list" id="pa-list"></div></div>`;
}

function bindAddResult(panel) {
  const a = pvState.add;
  panel.querySelector("#pa-name").addEventListener("input", (event) => { a.name = event.target.value; });
  panel.querySelector("#pa-id").addEventListener("input", (event) => { a.id = event.target.value; });
  bindPicker(panel, "pa", {
    models: () => a.result.models, selected: a.selected, query: () => a.query, setQuery: (value) => { a.query = value; },
    onChange: () => {
      const save = panel.querySelector("#pa-save");
      save.textContent = `保存（${a.selected.size} 个模型）`;
      save.disabled = a.selected.size === 0;
    },
  });
}

function onAddClick(event) {
  const target = event.target.closest("[data-act]");
  if (!target || target.disabled) return;
  const a = pvState.add;
  switch (target.dataset.act) {
    case "back":
      pvState.add = null;
      return renderCurrentPage();
    case "toggle-secret": return toggleSecret(target);
    case "preset": {
      const preset = PROVIDER_PRESETS.find((item) => item.id === target.dataset.preset);
      if (!preset) return undefined;
      Object.assign(a, { preset: preset.id, baseUrl: preset.baseUrl, result: null, error: "" });
      if (preset.apiKey && !a.apiKey) a.apiKey = preset.apiKey;
      drawAddView();
      // 本地服务不需要 Key：点了就直接识别；云服务把光标放到 Key 上。
      if (preset.local) return detectAddProvider();
      providerPanel().querySelector("#pa-key")?.focus();
      return undefined;
    }
    case "detect": return detectAddProvider();
    case "save-detected": return saveDetectedProvider(target);
    case "manual": {
      const preset = PROVIDER_PRESETS.find((item) => item.id === a.preset);
      const identity = suggestProviderIdentity(a.result?.baseUrl || a.baseUrl.trim(), a.preset);
      const prefill = { baseUrl: a.result?.baseUrl || a.baseUrl.trim(), apiKey: a.apiKey.trim(), api: a.result?.api,
        id: a.id || (a.baseUrl.trim() ? identity.id : ""), name: a.name || (preset ? preset.name : "") };
      if (a.result) prefill.models = a.result.models.filter((model) => a.selected.has(model.id));
      pvState.add = null;
      return openProviderEditor(null, prefill);
    }
    default: return undefined;
  }
}

async function detectAddProvider() {
  const a = pvState.add;
  if (!a || a.busy) return;
  a.baseUrl = a.baseUrl.trim();
  a.apiKey = a.apiKey.trim();
  if (!a.baseUrl) {
    toast("请先填写接口地址", "warning");
    providerPanel().querySelector("#pa-url")?.focus();
    return;
  }
  Object.assign(a, { busy: true, error: "", result: null });
  drawAddView();
  let res;
  try { res = await api.detectProvider({ baseUrl: a.baseUrl, apiKey: a.apiKey }); }
  catch (error) { res = { ok: false, error: errorText(error) }; }
  if (pvState.add !== a) return;
  a.busy = false;
  if (!res || !res.ok) {
    const reason = res?.error || "";
    if (/401|403|权限|无效的.*key/i.test(reason)) a.error = "服务商拒绝了密钥。请重新复制完整的 API Key，确认它和接口地址来自同一家服务商。";
    else if (/429|rate.?limit/i.test(reason)) a.error = "请求太频繁，请稍后重试，或到服务商网站查看可用额度。";
    else if (/404|405|模型列表/.test(reason)) a.error = "没有找到模型列表。请检查接口地址是否需要以 /v1 结尾。如果服务商只提供模型名称，请点「手动配置」。";
    else if (/network|fetch failed|econn|enotfound|timeout|超时|网络/i.test(reason)) a.error = "无法连接服务。请检查接口地址和网络。使用本地模型时，请先启动本地服务。";
    else a.error = "无法识别接口。请核对服务商提供的接口地址，或改用手动配置。";
    a.detail = a.apiKey ? reason.replaceAll(a.apiKey, "••••") : reason;
    drawAddView();
    return;
  }
  const identity = suggestProviderIdentity(res.baseUrl, a.preset);
  Object.assign(a, { result: res, baseUrl: res.baseUrl, id: identity.id, name: identity.name, query: "" });
  a.selected = new Set(res.models.length <= PICK_ALL_LIMIT ? res.models.map((model) => model.id) : []);
  drawAddView();
}

async function saveDetectedProvider(button) {
  const a = pvState.add;
  const id = a.id.trim();
  if (!id || !/^[a-z0-9][a-z0-9._-]*$/i.test(id)) {
    toast("ID 只能包含字母、数字与 . _ -", "warning");
    providerPanel().querySelector("#pa-id")?.focus();
    return;
  }
  if (pvState.data.providers[id]) {
    toast(`ID「${id}」已存在，请换一个`, "warning");
    providerPanel().querySelector("#pa-id")?.focus();
    return;
  }
  const models = a.result.models.filter((model) => a.selected.has(model.id));
  if (!models.length) {
    toast("至少选择一个模型", "warning");
    return;
  }
  const config = { baseUrl: a.result.baseUrl, api: a.result.api, models };
  if (a.name.trim()) config.name = a.name.trim();
  if (a.apiKey) config.apiKey = a.apiKey;
  button.disabled = true;
  const firstSetup = state.connected && state.models?.length === 0;
  const originalCwd = state.cwd;
  let res;
  try { res = await api.saveProviderFamily(id, { [id]: config }); }
  catch (error) { res = { ok: false, error: errorText(error) }; }
  if (!res || !res.ok) {
    button.disabled = false;
    showErrorToast((res && res.error) || "保存失败", res && res.detail);
    return;
  }
  pvState.add = null;
  pvState.page = "providers";
  await afterModelsChange(res, `已添加「${config.name || id}」`);
  if (firstSetup && state.cwd === originalCwd && state.models?.some(model => model.provider === id)
      && pvState.page === "providers" && !pvState.add && !pvDraft) {
    await closeProviderManager();
  }
}

// ---------------------------------------------------------------------------
// 可勾选的模型列表（添加时选择 / 同步发现的新模型）
// ---------------------------------------------------------------------------

function pickToolbar(prefix) {
  return `<div class="prov-pick-toolbar"><label class="prov-search">${ICONS.search}` +
    `<input type="search" id="${prefix}-search" aria-label="搜索模型" placeholder="搜索模型 ID 或名称"></label>` +
    `<button class="btn prov-small" type="button" id="${prefix}-toggle">全选</button></div>`;
}

function bindPicker(panel, prefix, source) {
  const list = panel.querySelector(`#${prefix}-list`);
  const search = panel.querySelector(`#${prefix}-search`);
  const toggle = panel.querySelector(`#${prefix}-toggle`);
  const visible = () => {
    const query = source.query();
    return source.models().filter((model) => !query || model.id.toLowerCase().includes(query) || String(model.name || "").toLowerCase().includes(query));
  };
  const sync = () => {
    const shown = visible();
    toggle.textContent = shown.length && shown.every((model) => source.selected.has(model.id)) ? "清空" : "全选";
    source.onChange();
  };
  const draw = () => {
    const matches = visible();
    const shown = matches.slice(0, PICK_RENDER_LIMIT);
    list.innerHTML = shown.length
      ? shown.map((model) => {
        const meta = modelMetaSummary(model);
        return `<label class="prov-pick"><input type="checkbox" data-model="${esc(model.id)}"${source.selected.has(model.id) ? " checked" : ""}>` +
          `<span class="prov-pick-main"><span class="prov-pick-title"><span>${esc(model.name || model.id)}</span>${modelBadges(model)}</span>` +
          `<span class="prov-pick-sub">${esc(model.id)}${meta.length ? ` · ${esc(meta.join(" · "))}` : ""}</span></span></label>`;
      }).join("") + (matches.length > shown.length ? `<div class="prov-pick-limit">只显示前 ${shown.length} 个结果，请缩小搜索范围</div>` : "")
      : '<div class="prov-model-empty">没有匹配的模型</div>';
    sync();
  };
  list.addEventListener("change", (event) => {
    const input = event.target.closest("input[data-model]");
    if (!input) return;
    if (input.checked) source.selected.add(input.dataset.model);
    else source.selected.delete(input.dataset.model);
    sync();
  });
  search.value = source.query();
  search.addEventListener("input", () => { source.setQuery(search.value.trim().toLowerCase()); draw(); });
  toggle.addEventListener("click", () => {
    const shown = visible();
    const select = !shown.length || !shown.every((model) => source.selected.has(model.id));
    for (const model of shown) {
      if (select) source.selected.add(model.id);
      else source.selected.delete(model.id);
    }
    draw();
  });
  draw();
}

// ---------------------------------------------------------------------------
// 编辑供应商（含手动添加）
// ---------------------------------------------------------------------------

function createProviderDraft(familyId, prefill = {}) {
  const all = pvState.data?.providers || {};
  const members = familyId ? Object.entries(all).filter(([id, config]) => pvProviderFamily(id, config) === familyId) : [];
  const primary = (familyId && all[familyId]) || (members[0] && members[0][1]) || {};
  pvDraft = {
    editingId: familyId || null,
    existingById: Object.fromEntries(members), // 保存时合并，保留 oauth / modelOverrides 等未暴露字段
    fields: {
      id: familyId || prefill.id || "",
      name: primary.name || prefill.name || "",
      baseUrl: primary.baseUrl || prefill.baseUrl || "",
      api: primary.api || prefill.api || "openai-completions",
      headersText: primary.headers && typeof primary.headers === "object"
        ? Object.entries(primary.headers).map(([k, v]) => `${k}: ${v}`).join("\n") : "",
      compatOff: !!(primary.compat && primary.compat.supportsDeveloperRole === false),
    },
    keys: pvLoadKeys(all, familyId || "", primary.apiKey || prefill.apiKey || ""),
    models: Array.isArray(primary.models) ? JSON.parse(JSON.stringify(primary.models)) : JSON.parse(JSON.stringify(prefill.models || [])),
  };
  pvBaseline = pvDraftSnapshot();
  return pvDraft;
}

function openProviderEditor(familyId, prefill) {
  createProviderDraft(familyId, prefill);
  renderEditorView();
}

function providerHeadersFromDraft() {
  const headers = {};
  for (const raw of pvDraft.fields.headersText.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    const index = line.indexOf(":");
    if (index <= 0) throw new Error(`请求头格式错误：${line}`);
    headers[line.slice(0, index).trim()] = line.slice(index + 1).trim();
  }
  return headers;
}

function providerAutomationConfig() {
  const fields = pvDraft.fields;
  const firstKey = (pvDraft.keys || []).find((key) => String(key.apiKey || "").trim()) || {};
  return { baseUrl: fields.baseUrl.trim(), api: fields.api, apiKey: String(firstKey.apiKey || "").trim(), headers: providerHeadersFromDraft() };
}

function modelNeedsMetadata(model) {
  return !model.contextWindow || !model.maxTokens;
}

function mergeDiscoveredMetadata(models, discovered) {
  const byId = new Map(discovered.map((model) => [model.id, model]));
  return models.map((model) => ({ ...(byId.get(model.id) || {}), ...model }));
}

function newDiscoveredModels(discovered) {
  const existing = new Set(pvDraft.models.map((model) => model.id));
  return discovered.filter((model) => !existing.has(model.id));
}

function renderApiSelect(value) {
  const selected = PROVIDER_APIS.find((apiType) => apiType.id === value) || PROVIDER_APIS[0];
  return UiSelect.markup({
    triggerId: "pv-api", valueId: "pv-api-value", menuId: "pv-api-menu", ariaLabel: "API 类型", name: "pv-api",
    value: selected.id, valueTip: true,
    options: PROVIDER_APIS.map((apiType) => ({ value: apiType.id, label: apiType.label, attrs: { "data-pv-api": apiType.id } })),
  });
}

function keysHtml() {
  const keys = pvDraft.keys;
  const multi = keys.length > 1;
  return `<div class="prov-key-list" id="pv-keys">` + keys.map((key, index) =>
    `<div class="prov-key-row">` +
    (multi ? `<input type="text" class="pv-key-label" data-i="${index}" placeholder="${index === 0 ? "默认" : "备注"}" value="${esc(key.label || "")}" aria-label="Key 备注">` : "") +
    `<input type="password" class="pv-key-value" data-i="${index}" placeholder="sk-… 或 $ENV_VAR" value="${esc(key.apiKey || "")}" autocomplete="off" spellcheck="false" aria-label="API Key">` +
    `<button class="ui-icon-btn" type="button" data-act="toggle-secret" aria-label="显示或隐藏 Key" data-tip="显示 / 隐藏">${ICONS.eye}</button>` +
    (multi ? `<button class="ui-icon-btn danger pv-key-del" type="button" data-act="del-key" data-i="${index}" aria-label="删除这个 Key" data-tip="删除">${ICONS.trash}</button>` : "") +
    `</div>`).join("") +
    `<div><button class="prov-link" type="button" data-act="add-key" id="pv-key-add">+ 添加备用 Key</button></div></div>`;
}

function modelBadges(model) {
  const badges = [];
  if (model.reasoning) badges.push('<span class="prov-tag accent">思考</span>');
  if (Array.isArray(model.input) && model.input.includes("image")) badges.push('<span class="prov-tag accent">图片</span>');
  if (model.imageGeneration === true || IMAGE_MODEL_PATTERN.test(String(model.id || ""))) badges.push('<span class="prov-tag accent">生图</span>');
  const mapKeys = model.thinkingLevelMap
    ? Object.entries(model.thinkingLevelMap).filter(([, value]) => value !== null && value !== undefined).map(([key]) => key) : [];
  if (mapKeys.length) badges.push(`<span class="prov-tag" data-tip="思考强度映射">映射 ${esc(mapKeys.join("/"))}</span>`);
  return badges.join("");
}

function modelRowsHtml() {
  if (!pvDraft.models.length) return '<div class="prov-model-empty">还没有模型：点「同步模型」从接口拉取，或手动添加。</div>';
  return pvDraft.models.map((model, index) => {
    const meta = modelMetaSummary(model);
    const label = model.name || model.id || "（未命名）";
    return `<div class="prov-model pm-row"><button class="prov-model-main pm-edit" type="button" data-act="edit-model" data-i="${index}">` +
      `<span class="prov-model-title"><span>${esc(label)}</span>${modelBadges(model)}</span>` +
      `<span class="prov-model-sub">${esc(model.id || "")}${meta.length ? ` · ${esc(meta.join(" · "))}` : ""}</span></button>` +
      `<button class="ui-icon-btn danger pm-del" type="button" data-act="del-model" data-i="${index}" aria-label="删除模型「${esc(label)}」" data-tip="删除">${ICONS.trash}</button></div>`;
  }).join("");
}

function renderEditorView() {
  pmBaseline = null;
  const d = pvDraft;
  const f = d.fields;
  const isEdit = !!d.editingId;
  const displayName = f.name || d.editingId || "";
  let body = subHead("API 供应商", isEdit ? `编辑「${displayName}」` : "手动添加供应商",
    isEdit ? `ID：${esc(d.editingId)}` : "完整配置接口、Key 与模型。想更快接入，可以返回用「添加供应商」自动识别。");
  body += `<div class="prov-section"><div class="prov-section-head"><h5>连接</h5></div><div class="prov-fields">` +
    (isEdit ? "" : fieldRow("供应商 ID", `<input type="text" id="pv-id" class="mono" placeholder="如 ollama / my-proxy" value="${esc(f.id)}">`)) +
    fieldRow("名称", `<input type="text" id="pv-name" placeholder="显示在模型选择器里，如 本地 Ollama" value="${esc(f.name)}">`) +
    fieldRow("接口地址", `<input type="text" id="pv-baseurl" class="mono" placeholder="如 http://localhost:11434/v1" value="${esc(f.baseUrl)}">`) +
    fieldRow("API 类型", `${renderApiSelect(f.api)}<button class="btn prov-small" type="button" data-act="redetect" id="pv-redetect" data-tip="按地址和 Key 自动判断接口类型">自动识别</button>`) +
    fieldRow(`API Key${d.keys.length > 1 ? `（${d.keys.length}）` : ""}`, keysHtml(), d.keys.length > 1 ? "请求失败时按顺序切换" : "") +
    `</div></div>`;
  body += `<div class="prov-section"><div class="prov-section-head"><h5>模型（${d.models.length}）</h5><div class="prov-section-actions">` +
    (d.models.some(modelNeedsMetadata) ? `<button class="btn prov-small" type="button" data-act="enrich" id="pm-enrich" data-tip="补全价格、上下文、输出上限与思考配置">补全参数</button>` : "") +
    `<button class="btn prov-small" type="button" data-act="discover" id="pm-discover" data-tip="从接口拉取模型列表，补全已有模型并添加新模型">同步模型</button>` +
    `<button class="btn prov-small" type="button" data-act="add-model" id="pm-add">添加模型</button></div></div>` +
    `<div class="prov-models" id="pm-list">${modelRowsHtml()}</div></div>`;
  body += `<details class="prov-details"${f.headersText || f.compatOff ? " open" : ""}><summary>高级</summary><div class="prov-details-body">` +
    `<label class="prov-check"><input type="checkbox" id="pv-compat"${f.compatOff ? " checked" : ""}> 兼容模式：不发送 developer 角色（已配置的思考强度映射仍然生效）</label>` +
    `<label class="prov-json">自定义请求头：每行一个 Key: Value，值可用 $ENV_VAR<textarea id="pv-headers" rows="3" placeholder="x-secret: $MY_SECRET">${esc(f.headersText)}</textarea></label>` +
    `</div></details>`;
  const actions = (isEdit ? `<div class="prov-actions-left"><button class="btn prov-danger" type="button" data-act="delete-provider" id="pv-delete">删除供应商</button></div>` : "") +
    `<button class="btn" type="button" data-act="back" id="pv-back">取消</button>` +
    `<button class="btn btn-send" type="button" data-act="save" id="pv-save">${isEdit ? "保存" : "添加"}</button>`;
  const panel = setPanel(body, actions);
  panel.onclick = onEditorClick;
  const bind = (selector, key, isCheck) => {
    const el = panel.querySelector(selector);
    if (el) el.addEventListener(isCheck ? "change" : "input", () => { f[key] = isCheck ? el.checked : el.value; });
  };
  bind("#pv-id", "id");
  bind("#pv-name", "name");
  bind("#pv-baseurl", "baseUrl");
  bind("#pv-headers", "headersText");
  bind("#pv-compat", "compatOff", true);
  panel.querySelectorAll(".pv-key-value").forEach((input) => input.addEventListener("input", () => { pvDraft.keys[Number(input.dataset.i)].apiKey = input.value; }));
  panel.querySelectorAll(".pv-key-label").forEach((input) => input.addEventListener("input", () => { pvDraft.keys[Number(input.dataset.i)].label = input.value; }));
}

async function onEditorClick(event) {
  const target = event.target.closest("[data-act]");
  if (!target || target.disabled) return;
  const index = Number(target.dataset.i);
  switch (target.dataset.act) {
    case "back":
      if (!(await confirmProviderDraft())) return;
      pvState.page = "providers";
      renderCurrentPage();
      return;
    case "save": await saveProvider(); return;
    case "delete-provider": await deleteProvider(pvDraft.editingId, { skipDraftCheck: true }); return;
    case "redetect": await redetectApi(target); return;
    case "discover": await discoverProviderModels(target); return;
    case "enrich": await enrichDraftModels(target); return;
    case "add-model": renderModelForm(null); return;
    case "edit-model": renderModelForm(index); return;
    case "del-model": {
      const model = pvDraft.models[index];
      const ok = await confirmDialog({ title: "删除模型", message: `确定从该供应商删除模型「${model.name || model.id}」吗？`, okText: "删除", danger: true });
      if (!ok) return;
      pvDraft.models.splice(index, 1);
      renderEditorView();
      return;
    }
    case "toggle-secret": toggleSecret(target); return;
    case "add-key":
      pvDraft.keys.push({ id: "", label: "", apiKey: "" });
      renderEditorView();
      [...providerPanel().querySelectorAll(".pv-key-value")].pop()?.focus();
      return;
    case "del-key":
      if (pvDraft.keys.length <= 1) return;
      pvDraft.keys.splice(index, 1);
      renderEditorView();
      return;
    default:
  }
}

async function redetectApi(button) {
  let config;
  try {
    config = providerAutomationConfig();
    if (!config.baseUrl) throw new Error("请先填写接口地址");
  } catch (error) {
    toast(error.message, "warning");
    return;
  }
  button.disabled = true;
  button.textContent = "识别中…";
  const res = await api.detectProvider({ baseUrl: config.baseUrl, apiKey: config.apiKey, headers: config.headers });
  if (!pvDraft) return;
  button.disabled = false;
  button.textContent = "自动识别";
  if (!res || !res.ok) {
    showErrorToast("自动识别失败", (res && res.error) || "未知错误");
    return;
  }
  pvDraft.fields.api = res.api;
  pvDraft.fields.baseUrl = res.baseUrl;
  const fresh = newDiscoveredModels(res.models).length;
  renderEditorView();
  toast(`识别为 ${apiShort(res.api)}${fresh ? `；接口还有 ${fresh} 个模型未添加，可点「同步模型」` : ""}`, "info", 4000);
}

async function enrichDraftModels(button) {
  if (!pvDraft.models.length) return;
  let config;
  try {
    config = providerAutomationConfig();
  } catch (error) {
    toast(error.message, "warning");
    return;
  }
  button.disabled = true;
  button.textContent = "补全中…";
  const res = await api.enrichProviderModels(config, pvDraft.models, { overwrite: false });
  if (!pvDraft) return;
  if (!res || !res.ok) {
    button.disabled = false;
    button.textContent = "补全参数";
    showErrorToast((res && res.error) || "模型参数补全失败", res && res.detail);
    return;
  }
  pvDraft.models = res.models;
  renderEditorView();
  if (!res.enrichedCount && res.catalogWarning) toast(`没有补全任何参数（${res.catalogWarning}）`, "warning");
  else toast(res.enrichedCount ? `已补全 ${res.enrichedCount} 项模型参数` : "模型参数已经完整", "info");
}

async function discoverProviderModels(button) {
  let config;
  try {
    config = providerAutomationConfig();
    if (!config.baseUrl) throw new Error("请先填写接口地址");
  } catch (error) {
    toast(error.message, "warning");
    return;
  }
  button.disabled = true;
  button.textContent = "同步中…";
  const res = await api.discoverProviderModels(config);
  if (!pvDraft) return;
  if (!res || !res.ok) {
    button.disabled = false;
    button.textContent = "同步模型";
    showErrorToast((res && res.error) || "同步模型失败", res && res.detail);
    return;
  }
  pvDraft.models = mergeDiscoveredMetadata(pvDraft.models, res.models);
  const fresh = newDiscoveredModels(res.models);
  if (!fresh.length) {
    renderEditorView();
    toast(`已同步 ${res.discoveredCount} 个模型，列表已是最新`, "info");
    return;
  }
  openDiscovery(fresh, res.discoveredCount);
}

function openDiscovery(models, discoveredCount, options = {}) {
  pvDiscovery = {
    models, discoveredCount, query: "", autoSave: !!options.autoSave,
    selected: new Set(models.length <= PICK_ALL_LIMIT ? models.map((model) => model.id) : []),
  };
  renderModelDiscovery();
}

function renderModelDiscovery() {
  const d = pvDiscovery;
  const providerName = pvDraft.fields.name || pvDraft.editingId || "供应商";
  const body = subHead(providerName, "选择要添加的模型",
    `接口共 ${d.discoveredCount} 个模型，其中 ${d.models.length} 个还没添加；价格与上下文已自动补全。`) +
    pickToolbar("pmd") + `<div class="prov-pick-list" id="pmd-list"></div>`;
  const actions = `<button class="btn" type="button" data-act="back" id="pmd-cancel">${d.autoSave ? "跳过" : "取消"}</button>` +
    `<button class="btn btn-send" type="button" data-act="apply" id="pmd-apply"></button>`;
  const panel = setPanel(body, actions);
  panel.onclick = (event) => {
    const target = event.target.closest("[data-act]");
    if (!target || target.disabled) return;
    if (target.dataset.act === "back") {
      pvDiscovery = null;
      renderEditorView();
    } else if (target.dataset.act === "apply") {
      void applyDiscoveredModels();
    }
  };
  bindPicker(panel, "pmd", {
    models: () => d.models, selected: d.selected, query: () => d.query, setQuery: (value) => { d.query = value; },
    onChange: () => {
      const apply = panel.querySelector("#pmd-apply");
      apply.textContent = d.autoSave ? `添加 ${d.selected.size} 个模型并保存` : `添加 ${d.selected.size} 个模型`;
      apply.disabled = d.selected.size === 0;
    },
  });
  panel.querySelector("#pmd-search").focus();
}

async function applyDiscoveredModels() {
  const d = pvDiscovery;
  const selected = d.models.filter((model) => d.selected.has(model.id));
  pvDraft.models.push(...selected);
  pvDiscovery = null;
  if (d.autoSave) {
    await saveProvider(`已同步「${pvDraft.fields.name || pvDraft.editingId}」，新增 ${selected.length} 个模型`);
    return;
  }
  renderEditorView();
  toast(`已添加 ${selected.length} 个模型（参数已自动补全），记得保存`, "info");
}

// ---------------------------------------------------------------------------
// 模型表单
// ---------------------------------------------------------------------------

const PV_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
const MODEL_COST_FIELDS = [
  ["input", "input"],
  ["output", "output"],
  ["cacheread", "cacheRead"],
  ["cachewrite", "cacheWrite"],
];
const MODEL_COST_LABELS = { input: "输入", output: "输出", cacheread: "缓存读取", cachewrite: "缓存写入" };
const MODEL_ADVANCED_KEYS = ["inputLimits", "promptCache", "samplingParams", "compat"];

/** 大小简写解析：258k / 1m / 1.5m / 131072 → 数字；无效返回 null */
function parseSizeInput(s) {
  const m = /^([\d.]+)\s*([kKmMbB]?)$/.exec(String(s || "").trim());
  if (!m) return null;
  let n = parseFloat(m[1]);
  if (!isFinite(n)) return null;
  const u = m[2].toLowerCase();
  if (u === "k") n *= 1e3;
  else if (u === "m") n *= 1e6;
  else if (u === "b") n *= 1e9;
  return Math.round(n);
}

/** 价格解析：非负小数；空 → null */
function parseCostInput(s) {
  const t = String(s || "").trim().replace(/^\$/, "");
  if (!t) return null;
  const n = Number(t);
  return isFinite(n) && n >= 0 ? n : undefined;
}

function isValidTimeZone(name) {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: name });
    return true;
  } catch {
    return false;
  }
}

/**
 * 读取模型表单价格（含峰谷）。返回 { cost }（undefined = 未配置）或 { error }。
 * 峰谷仅在开关开启时生效：低谷价与高峰时段需同时配置，高峰时段外按低谷价计费；
 * 关闭开关保存会删除 cost 上的峰谷字段。
 */
function readModelCostForm(m) {
  const enabled = m.querySelector("#pm-cost-peak-enabled").checked;
  const read = (prefix) => MODEL_COST_FIELDS.map(([idSuffix]) => parseCostInput(m.querySelector(`#pm-cost-${prefix}${idSuffix}`).value));
  const primary = read("");
  const offPeak = enabled ? read("offpeak-") : [];
  if (primary.some((value) => value === undefined) || offPeak.some((value) => value === undefined)) {
    return { error: "价格需为非负数字（可留空）" };
  }
  const hasPrimary = primary.some((value) => value != null);
  const base = { input: primary[0] ?? 0, output: primary[1] ?? 0, cacheRead: primary[2] ?? 0, cacheWrite: primary[3] ?? 0 };
  if (!enabled) return { cost: hasPrimary ? base : undefined };
  const peakHours = m.querySelector("#pm-cost-peakhours").value.trim();
  const tz = m.querySelector("#pm-cost-tz").value.trim();
  const hasOffPeak = offPeak.some((value) => value != null);
  if (!hasPrimary) return { error: "启用分时定价前请先填写价格" };
  if (!hasOffPeak && !peakHours) return { error: "已开启分时定价，请填写低谷价与高峰时段（或关闭开关）" };
  if (hasOffPeak !== !!peakHours) return { error: "低谷价与高峰时段需同时配置（高峰时段外按低谷价计费）" };
  if (!PiProviderCost.parsePeakHours(peakHours)) return { error: "高峰时段格式无效，示例：Mon-Fri 9:00-12:00,14:00-18:00" };
  if (tz && !isValidTimeZone(tz)) return { error: "时区无效，请填写 IANA 名称（如 Asia/Shanghai）" };
  const cost = {
    ...base,
    offPeak: { input: offPeak[0] ?? 0, output: offPeak[1] ?? 0, cacheRead: offPeak[2] ?? 0, cacheWrite: offPeak[3] ?? 0 },
    peakHours,
  };
  if (tz) cost.tz = tz;
  return { cost };
}

/** 价格展示：$20 / $2.5 / $0.0001（去尾零） */
function fmtCost(n) {
  if (n == null) return "";
  return "$" + String(Number(n.toFixed(6)));
}

/** 模型参数摘要：上下文 / 输出 + 价格 */
function modelMetaSummary(md) {
  const bits = [];
  if (md.contextWindow) bits.push(`上下文 ${fmtTokens(md.contextWindow)}`);
  if (md.maxTokens) bits.push(`输出 ${fmtTokens(md.maxTokens)}`);
  if (md.cost) {
    const c = md.cost;
    bits.push(`${fmtCost(c.input)} / ${fmtCost(c.output)} 每百万`);
    if (c.cacheRead || c.cacheWrite) bits.push(`缓存 ${fmtCost(c.cacheRead || 0)}/${fmtCost(c.cacheWrite || 0)}`);
    if (c.offPeak) bits.push(`低谷 ${fmtCost(c.offPeak.input)} / ${fmtCost(c.offPeak.output)}`);
    if (c.peakHours) bits.push(`高峰 ${c.peakHours}`);
  }
  return bits;
}

function costInputs(prefix, values, labelPrefix = "") {
  return `<div class="prov-cost-grid">` + MODEL_COST_FIELDS.map(([idSuffix, key]) =>
    `<label>${labelPrefix}${MODEL_COST_LABELS[idSuffix]}<input type="text" id="pm-cost-${prefix}${idSuffix}" placeholder="0" value="${esc(values[key] ?? "")}"></label>`
  ).join("") + `</div>`;
}

/** 模型子表单：ID 填好后自动补全价格、上下文与能力；高级项默认收起。 */
function renderModelForm(index) {
  const isEdit = index != null;
  // 以原模型为底（保留 api/baseUrl/headers/compat 等未暴露字段），编辑字段在提交时覆盖
  const md = isEdit ? JSON.parse(JSON.stringify(pvDraft.models[index])) : { id: "" };
  const tlm = md.thinkingLevelMap && typeof md.thinkingLevelMap === "object" ? md.thinkingLevelMap : {};
  const cost = md.cost && typeof md.cost === "object" ? md.cost : {};
  const offPeakCost = cost.offPeak && typeof cost.offPeak === "object" ? cost.offPeak : {};
  const hasPeakPricing = !!(cost.offPeak || cost.peakHours || cost.tz);
  const hasImage = Array.isArray(md.input) && md.input.includes("image");
  const hasImageGeneration = md.imageGeneration === true || IMAGE_MODEL_PATTERN.test(String(md.id || ""));
  const providerName = pvDraft.fields.name || pvDraft.editingId || "供应商";
  let body = subHead(providerName, isEdit ? "编辑模型" : "添加模型",
    isEdit ? esc(md.id) : "填好模型 ID 后自动补全价格、上下文与能力。",
    `<button class="btn prov-small" type="button" data-act="autofill" id="pm-autofill" data-tip="按模型 ID 从内置模型库和 models.dev 填写">自动填写</button>`);
  body += `<div class="prov-section"><div class="prov-fields">` +
    fieldRow("模型 ID", `<input type="text" id="pm-id" class="mono" placeholder="如 gpt-5.6-sol / llama3.1:8b" value="${esc(md.id || "")}">`) +
    fieldRow("显示名称", `<input type="text" id="pm-name" placeholder="默认与 ID 相同" value="${esc(md.name || "")}">`) +
    fieldRow("能力", `<div class="prov-caps">` +
      `<label class="prov-cap"><input type="checkbox" id="pm-reasoning"${md.reasoning ? " checked" : ""}>思考</label>` +
      `<label class="prov-cap"><input type="checkbox" id="pm-image"${hasImage ? " checked" : ""}>图片输入</label>` +
      `<label class="prov-cap"><input type="checkbox" id="pm-image-generation"${hasImageGeneration ? " checked" : ""}>生图</label></div>`) +
    fieldRow("上下文窗口", `<input type="text" id="pm-ctx" placeholder="如 258000 或 258k" value="${esc(md.contextWindow || "")}">`, "tokens，支持 k / m") +
    fieldRow("最大输出", `<input type="text" id="pm-maxout" placeholder="如 8192 或 100k" value="${esc(md.maxTokens || "")}">`, "tokens") +
    `</div></div>`;
  body += `<div class="prov-section"><div class="prov-section-head"><div><h5>价格（美元 / 百万 tokens）</h5><p>用于会话成本统计，全部留空则不记录。</p></div></div>` +
    costInputs("", cost) +
    `<label class="prov-check" style="margin-top:10px"><input type="checkbox" id="pm-cost-peak-enabled"${hasPeakPricing ? " checked" : ""}> 高峰 / 低谷分时定价（上方为高峰价，其余时段按低谷价）</label>` +
    `<div id="pm-cost-peak-fields" style="margin-top:10px${hasPeakPricing ? "" : ";display:none"}">${costInputs("offpeak-", offPeakCost, "低谷")}` +
    `<div class="prov-grid-2" style="margin-top:8px">` +
    `<label class="prov-json">高峰时段<input type="text" id="pm-cost-peakhours" placeholder="Mon-Fri 9:00-12:00,14:00-18:00" value="${esc(cost.peakHours || "")}"></label>` +
    `<label class="prov-json">时区<input type="text" id="pm-cost-tz" placeholder="Asia/Shanghai（默认本机）" value="${esc(cost.tz || "")}"></label>` +
    `</div></div></div>`;
  body += `<details class="prov-details" id="pm-tlm-section"${Object.keys(tlm).length ? " open" : ""}${md.reasoning ? "" : ' style="opacity:0.45;pointer-events:none"'}>` +
    `<summary>思考强度映射</summary><div class="prov-details-body"><p class="prov-hint">把 Pi 的思考级别映射为发给该接口的实际值。留空表示不映射；填 <code>null</code> 表示显式关闭该级别。</p>` +
    `<div class="prov-tlm-grid">` + PV_THINKING_LEVELS.map((level) =>
      `<label><span>${level}</span><input type="text" class="pm-tlm-input" data-level="${level}" placeholder="默认" value="${tlm[level] === null ? "null" : esc(tlm[level] ?? "")}"></label>`).join("") +
    `</div></div></details>`;
  body += `<details class="prov-details"${MODEL_ADVANCED_KEYS.some((key) => md[key]) ? " open" : ""}><summary>高级 · 图片限制、缓存、采样与兼容（JSON）</summary><div class="prov-details-body">` +
    MODEL_ADVANCED_KEYS.map((key) => `<label class="prov-json">${key}<textarea id="pm-advanced-${key}" spellcheck="false">${esc(md[key] ? JSON.stringify(md[key], null, 2) : "")}</textarea></label>`).join("") +
    `</div></details>`;
  const actions = `<button class="btn" type="button" data-act="back" id="pm-cancel">取消</button>` +
    `<button class="btn btn-send" type="button" data-act="done" id="pm-done">${isEdit ? "保存模型" : "添加模型"}</button>`;
  const panel = setPanel(body, actions);
  const m = panel;
  m.querySelector("#pm-cost-peak-enabled").addEventListener("change", (event) => {
    m.querySelector("#pm-cost-peak-fields").style.display = event.target.checked ? "" : "none";
  });
  m.querySelector("#pm-reasoning").addEventListener("change", (event) => {
    const section = m.querySelector("#pm-tlm-section");
    section.style.opacity = event.target.checked ? "" : "0.45";
    section.style.pointerEvents = event.target.checked ? "" : "none";
  });
  // 新模型：ID 填完离开输入框且还没填参数时，自动查一次模型库。
  if (!isEdit) {
    m.querySelector("#pm-id").addEventListener("change", () => {
      if (m.querySelector("#pm-id").value.trim() && !m.querySelector("#pm-ctx").value.trim()) void autofillModelForm({ quiet: true });
    });
  }
  pmBaseline = pmFormSnapshot();
  const focusField = (selector) => {
    const field = m.querySelector(selector);
    if (!field) return;
    for (let parent = field.parentElement; parent && parent !== m; parent = parent.parentElement) {
      if (parent.tagName === "DETAILS") parent.open = true;
    }
    field.focus();
    field.scrollIntoView({ block: "center", behavior: "smooth" });
  };
  m.onclick = async (event) => {
    const target = event.target.closest("[data-act]");
    if (!target || target.disabled) return;
    if (target.dataset.act === "autofill") return void autofillModelForm();
    if (target.dataset.act === "back") {
      if (pmBaseline !== pmFormSnapshot() && !await confirmDialog({ title: "未保存的模型设置", message: "模型设置尚未保存，确定放弃修改？", okText: "放弃修改", danger: true })) return;
      renderEditorView();
      return;
    }
    if (target.dataset.act !== "done") return;
    const id = m.querySelector("#pm-id").value.trim();
    if (!id) {
      toast("模型 ID 必填", "warning");
      focusField("#pm-id");
      return;
    }
    const dup = pvDraft.models.findIndex((x, i) => x.id === id && (x.type || "chat") === (md.type || "chat") && i !== index);
    if (dup >= 0) {
      toast(`模型 ID 与第 ${dup + 1} 个模型重复：${id}`, "warning");
      focusField("#pm-id");
      return;
    }
    const ctxRaw = m.querySelector("#pm-ctx").value.trim();
    const outRaw = m.querySelector("#pm-maxout").value.trim();
    const ctx = ctxRaw ? parseSizeInput(ctxRaw) : null;
    const maxOut = outRaw ? parseSizeInput(outRaw) : null;
    if (ctxRaw && ctx == null) {
      toast("上下文窗口格式错误（支持 258k / 1m 简写）", "warning");
      focusField("#pm-ctx");
      return;
    }
    if (outRaw && maxOut == null) {
      toast("最大输出格式错误", "warning");
      focusField("#pm-maxout");
      return;
    }
    const costResult = readModelCostForm(m);
    if (costResult.error) {
      toast(costResult.error, "warning");
      focusField("#pm-cost-input");
      return;
    }
    md.id = id;
    const advanced = {};
    let badAdvancedKey = "";
    try {
      for (const key of MODEL_ADVANCED_KEYS) {
        badAdvancedKey = key;
        const value = m.querySelector(`#pm-advanced-${key}`).value.trim();
        if (!value) continue;
        advanced[key] = JSON.parse(value);
        if (!advanced[key] || typeof advanced[key] !== "object" || Array.isArray(advanced[key])) throw new Error(`${key} 需要 JSON 对象`);
      }
    } catch (error) {
      toast(`高级配置无效：${error.message}`, "warning");
      if (badAdvancedKey) focusField(`#pm-advanced-${badAdvancedKey}`);
      return;
    }
    for (const key of MODEL_ADVANCED_KEYS) {
      if (advanced[key]) md[key] = advanced[key]; else delete md[key];
    }
    const name = m.querySelector("#pm-name").value.trim();
    if (name) md.name = name;
    else delete md.name;
    md.reasoning = m.querySelector("#pm-reasoning").checked;
    if (!md.reasoning) delete md.reasoning; // false 与缺省等价，保持文件干净
    if (m.querySelector("#pm-image").checked) md.input = ["text", "image"];
    else delete md.input;
    if (m.querySelector("#pm-image-generation").checked) md.imageGeneration = true;
    else delete md.imageGeneration;
    if (ctx) md.contextWindow = ctx;
    else delete md.contextWindow;
    if (maxOut) md.maxTokens = maxOut;
    else delete md.maxTokens;
    if (costResult.cost) md.cost = costResult.cost;
    else delete md.cost;
    // 思考强度映射：仅保留有值级别；"null" → null（显式关闭）
    if (md.reasoning) {
      const map = {};
      m.querySelectorAll(".pm-tlm-input").forEach((input) => {
        const v = input.value.trim();
        if (v) map[input.dataset.level] = /^null$/i.test(v) ? null : v;
      });
      if (Object.keys(map).length) md.thinkingLevelMap = map;
      else delete md.thinkingLevelMap;
    } else {
      delete md.thinkingLevelMap;
    }
    if (isEdit) pvDraft.models[index] = md;
    else pvDraft.models.push(md);
    renderEditorView();
  };
}

async function autofillModelForm({ quiet = false } = {}) {
  const m = providerPanel();
  const id = m.querySelector("#pm-id").value.trim();
  if (!id) {
    if (!quiet) toast("请先填写模型 ID", "warning");
    return;
  }
  let config;
  try {
    config = providerAutomationConfig();
  } catch (error) {
    if (!quiet) toast(error.message, "warning");
    return;
  }
  const button = m.querySelector("#pm-autofill");
  button.disabled = true;
  button.textContent = "填写中…";
  const res = await api.enrichProviderModels(config, [{ id }], { overwrite: true });
  if (!button.isConnected) return;
  button.disabled = false;
  button.textContent = "自动填写";
  if (!res || !res.ok) {
    if (!quiet) showErrorToast((res && res.error) || "自动填写失败", res && res.detail);
    return;
  }
  const model = res.models[0] || { id };
  if (model.name && !m.querySelector("#pm-name").value.trim()) m.querySelector("#pm-name").value = model.name;
  if (model.contextWindow) m.querySelector("#pm-ctx").value = model.contextWindow;
  if (model.maxTokens) m.querySelector("#pm-maxout").value = model.maxTokens;
  if (model.reasoning !== undefined) m.querySelector("#pm-reasoning").checked = !!model.reasoning;
  if (Array.isArray(model.input)) m.querySelector("#pm-image").checked = model.input.includes("image");
  if (model.imageGeneration !== undefined) m.querySelector("#pm-image-generation").checked = model.imageGeneration === true;
  const cost = model.cost || {};
  for (const [idSuffix, key] of MODEL_COST_FIELDS) {
    if (cost[key] !== undefined) m.querySelector(`#pm-cost-${idSuffix}`).value = cost[key];
  }
  const offPeak = cost.offPeak && typeof cost.offPeak === "object" ? cost.offPeak : {};
  for (const [idSuffix, key] of MODEL_COST_FIELDS) {
    if (offPeak[key] !== undefined) m.querySelector(`#pm-cost-offpeak-${idSuffix}`).value = offPeak[key];
  }
  if (typeof cost.peakHours === "string") m.querySelector("#pm-cost-peakhours").value = cost.peakHours;
  if (typeof cost.tz === "string") m.querySelector("#pm-cost-tz").value = cost.tz;
  const peakToggle = m.querySelector("#pm-cost-peak-enabled");
  peakToggle.checked = !!(cost.offPeak || cost.peakHours || cost.tz);
  peakToggle.dispatchEvent(new Event("change"));
  const map = model.thinkingLevelMap || {};
  m.querySelectorAll(".pm-tlm-input").forEach((input) => {
    const value = map[input.dataset.level];
    input.value = value === undefined ? "" : value === null ? "null" : value;
  });
  m.querySelector("#pm-reasoning").dispatchEvent(new Event("change"));
  const match = Array.isArray(res.matches) ? res.matches[0] : null;
  if (!res.enrichedCount) {
    if (!quiet) toast(res.catalogWarning ? `没有找到该模型的参数（${res.catalogWarning}）` : "没有找到该模型的参数", "warning");
    return;
  }
  const origin = match
    ? `（来源：${match.source === "models.dev" ? "models.dev" : "内置模型库"} · ${match.provider}${match.id !== id ? ` / ${match.id}` : ""}）`
    : "";
  toast(`已自动填写 ${res.enrichedCount} 项参数${origin}`, "info");
}

// ---------------------------------------------------------------------------
// 保存 / 删除
// ---------------------------------------------------------------------------

async function saveProvider(successMessage) {
  const d = pvDraft;
  const f = d.fields;
  const id = (d.editingId || f.id).trim();
  const baseUrl = f.baseUrl.trim();
  const name = f.name.trim();
  const models = d.models;
  if (!id || !/^[a-z0-9][a-z0-9._-]*$/i.test(id)) {
    toast("供应商 ID 只能包含字母、数字与 . _ -", "warning");
    return;
  }
  if (!d.editingId && pvState.data.providers[id]) {
    toast(`供应商 ID「${id}」已存在，请换一个`, "warning");
    return;
  }
  if (!baseUrl) {
    toast("请填写接口地址", "warning");
    return;
  }
  if (!models.length) {
    toast("至少添加一个模型", "warning");
    return;
  }
  const keys = pvNormalizeKeys(id, d.keys);
  let headers;
  try {
    headers = providerHeadersFromDraft();
  } catch (error) {
    toast(error.message, "warning");
    return;
  }
  const primaryBase = d.existingById[id] || Object.values(d.existingById)[0] || {};
  const multi = keys.length > 1;
  const members = {};
  for (const key of keys) {
    const base = d.existingById[key.id] || primaryBase;
    const cfg = { ...base, baseUrl, api: f.api, models };
    if (name) cfg.name = name;
    else delete cfg.name;
    const apiKey = String(key.apiKey || "").trim();
    if (apiKey) cfg.apiKey = apiKey;
    else delete cfg.apiKey;
    if (Object.keys(headers).length) cfg.headers = headers;
    else delete cfg.headers;
    const compat = { ...base.compat };
    if (f.compatOff) compat.supportsDeveloperRole = false;
    else delete compat.supportsDeveloperRole;
    if (Object.keys(compat).length) cfg.compat = compat;
    else delete cfg.compat;
    if (multi) cfg.keyLabel = String(key.label || "").trim() || (key.id === id ? "默认" : key.id);
    else delete cfg.keyLabel;
    members[key.id] = cfg;
  }
  const button = providerPanel().querySelector("#pv-save");
  if (button) button.disabled = true;
  const res = await api.saveProviderFamily(id, members);
  if (!res || !res.ok) {
    if (button) button.disabled = false;
    showErrorToast((res && res.error) || "保存失败", res && res.detail);
    return;
  }
  pvDraft = null;
  pvState.page = "providers";
  await afterModelsChange(res, successMessage || `已保存「${name || id}」`);
}

async function deleteProvider(id, options = {}) {
  const ok = await confirmDialog({
    title: options.title || "删除供应商",
    message: options.message || `确定从 models.json 删除「${id}」及其全部 Key 与模型吗？`,
    okText: options.okText || "删除",
    danger: true,
  });
  if (!ok) return;
  const res = await api.deleteProvider(id);
  if (!res || !res.ok) {
    toast((res && res.error) || "删除失败", "error");
    return;
  }
  pvState.probes.delete(id);
  if (options.skipDraftCheck) pvDraft = null;
  await afterModelsChange(res, options.done || `已删除「${id}」`);
}

// ---------------------------------------------------------------------------
// 从 CC Switch 导入
// ---------------------------------------------------------------------------

async function importCcSwitchProviders() {
  const res = await api.scanCcSwitchProviders();
  pvState.ccs = res;
  if (!res || !res.ok) {
    showErrorToast((res && res.error) || "读取 CC Switch 失败", res && res.detail);
    return;
  }
  if (!res.found) {
    toast("没有找到 CC Switch 数据库", "warning");
    return;
  }
  if (!res.candidates.length) {
    toast("CC Switch 里没有可转换的供应商配置", "warning");
    return;
  }
  const providers = pvState.data.providers;
  const fresh = res.candidates.filter((candidate) => !providers[candidate.id]);
  pvCcSwitchImport = { candidates: res.candidates, selected: new Set(fresh.map((candidate) => candidate.id)), skipped: res.skipped || 0 };
  renderCcSwitchImport();
}

function renderCcSwitchImport() {
  const providers = pvState.data.providers;
  const groups = new Map();
  for (const candidate of pvCcSwitchImport.candidates) {
    if (!groups.has(candidate.agent)) groups.set(candidate.agent, []);
    groups.get(candidate.agent).push(candidate);
  }
  const sections = Object.keys(CC_SWITCH_AGENTS).filter((agent) => groups.has(agent)).map((agent) =>
    `<div class="prov-pick-group" data-agent="${agent}"><span>${CC_SWITCH_AGENTS[agent]} · ${groups.get(agent).length} 个</span>` +
    `<button class="prov-link" type="button" data-act="toggle-agent" data-agent="${agent}"></button></div>` +
    groups.get(agent).map((candidate) => {
      const index = pvCcSwitchImport.candidates.indexOf(candidate);
      return `<label class="prov-pick"><input type="checkbox" data-index="${index}"${pvCcSwitchImport.selected.has(candidate.id) ? " checked" : ""}>` +
        `<span class="prov-pick-main"><span class="prov-pick-title"><span>${esc(candidate.name)}</span>${providers[candidate.id] ? '<span class="prov-tag">已导入</span>' : ""}</span>` +
        `<span class="prov-pick-sub">${esc(candidate.baseUrl)} · ${candidate.modelCount} 个模型</span></span></label>`;
    }).join("")
  ).join("");
  const skipped = pvCcSwitchImport.skipped ? `，另有 ${pvCcSwitchImport.skipped} 条配置不完整` : "";
  const body = subHead("API 供应商", "从 CC Switch 导入",
    `找到 ${pvCcSwitchImport.candidates.length} 个可导入的供应商${skipped}。已导入过的默认不勾选，再次导入会用 CC Switch 的配置覆盖；模型参数自动补全。`,
    `<button class="btn prov-small" type="button" data-act="toggle-all" id="ccs-toggle"></button>`) +
    `<div class="prov-pick-list">${sections}</div>`;
  const actions = `<button class="btn" type="button" data-act="back" id="ccs-cancel">取消</button><button class="btn btn-send" type="button" data-act="import" id="ccs-import"></button>`;
  const panel = setPanel(body, actions);
  panel.addEventListener("change", (event) => {
    const input = event.target.closest("input[data-index]");
    if (!input) return;
    const candidate = pvCcSwitchImport.candidates[Number(input.dataset.index)];
    if (input.checked) pvCcSwitchImport.selected.add(candidate.id);
    else pvCcSwitchImport.selected.delete(candidate.id);
    updateCcSwitchImportActions();
  });
  panel.onclick = (event) => {
    const target = event.target.closest("[data-act]");
    if (!target || target.disabled) return;
    if (target.dataset.act === "back") {
      pvCcSwitchImport = null;
      renderCurrentPage();
    } else if (target.dataset.act === "toggle-all") {
      toggleCcSwitchCandidates(pvCcSwitchImport.candidates);
    } else if (target.dataset.act === "toggle-agent") {
      toggleCcSwitchCandidates(pvCcSwitchImport.candidates.filter((candidate) => candidate.agent === target.dataset.agent));
    } else if (target.dataset.act === "import") {
      void applyCcSwitchImport(target);
    }
  };
  updateCcSwitchImportActions();
}

function updateCcSwitchImportActions() {
  const panel = providerPanel();
  const selected = pvCcSwitchImport.selected;
  const allSelected = pvCcSwitchImport.candidates.every((candidate) => selected.has(candidate.id));
  panel.querySelector("#ccs-toggle").textContent = allSelected ? "清空" : "全选";
  const submit = panel.querySelector("#ccs-import");
  submit.textContent = `导入 ${selected.size} 个供应商`;
  submit.disabled = selected.size === 0;
  panel.querySelectorAll("[data-act='toggle-agent']").forEach((button) => {
    const candidates = pvCcSwitchImport.candidates.filter((candidate) => candidate.agent === button.dataset.agent);
    button.textContent = candidates.every((candidate) => selected.has(candidate.id)) ? "清空" : "全选";
  });
}

function toggleCcSwitchCandidates(candidates) {
  const select = !candidates.every((candidate) => pvCcSwitchImport.selected.has(candidate.id));
  for (const candidate of candidates) {
    if (select) pvCcSwitchImport.selected.add(candidate.id);
    else pvCcSwitchImport.selected.delete(candidate.id);
  }
  renderCcSwitchImport();
}

async function applyCcSwitchImport(button) {
  button.disabled = true;
  button.textContent = "正在导入…";
  const res = await api.importCcSwitchProviders([...pvCcSwitchImport.selected]);
  if (!res || !res.ok) {
    button.disabled = false;
    updateCcSwitchImportActions();
    showErrorToast((res && res.error) || "CC Switch 导入失败", res && res.detail);
    return;
  }
  const skipped = res.skipped ? `，跳过 ${res.skipped} 条不完整配置` : "";
  pvCcSwitchImport = null;
  pvState.page = "providers";
  await afterModelsChange(res, `已从 CC Switch 导入 ${res.imported} 个供应商${skipped}`);
}

// ---------------------------------------------------------------------------
// 默认模型：识图 / 生图回退，与内核模型目录
// ---------------------------------------------------------------------------

function modelSelectMarkup(name, models, current, defaultLabel, ariaLabel) {
  const value = current && current.provider && current.model ? `${current.provider}|${current.model}` : "";
  const options = [{ value: "", label: defaultLabel }];
  if (value && !models.some((model) => `${model.provider}|${model.id}` === value)) options.push({ value, label: value.replace("|", " / ") });
  for (const model of models) {
    options.push({ value: `${model.provider}|${model.id}`, label: `${model.name} · ${state.providerNames?.[model.provider] || model.provider}` });
  }
  return UiSelect.markup({
    name, value, options, ariaLabel, valueTip: true, triggerId: `${name}-btn`,
    searchPlaceholder: models.length > 8 ? "搜索模型" : undefined,
  });
}

function renderDefaultsPage() {
  const { visionModels, imageModels, res, catalog } = pvState.data;
  let body = pageHead("默认模型", "当前会话的模型做不到识图或生图时，Agent 自动改用这里的模型。");
  body += `<div class="prov-setting"><div><span>识图模型</span><p>会话模型不支持图片时用它识别图片，也供 describe_image 工具使用。在模型编辑里勾选「图片输入」即可出现在这里。</p></div>` +
    `<div>${modelSelectMarkup("pv-vision", visionModels, res.visionModel, DEFAULT_VISION_LABEL, "识图模型")}</div></div>`;
  body += `<div class="prov-setting"><div><span>生图模型</span><p>Agent 生成图片素材并写入项目时使用。在模型编辑里勾选「生图」，或使用 GPT Image / DALL·E 等标准模型。</p></div>` +
    `<div>${modelSelectMarkup("pv-image", imageModels, res.imageModel, DEFAULT_IMAGE_LABEL, "生图模型")}</div></div>`;
  if (catalog?.ok) {
    body += `<details class="prov-details" style="margin-top:8px"><summary>内核模型目录 · ${catalog.models.length} 个</summary><div class="prov-details-body">` +
      `<p class="prov-hint">Pi 内核内置的全部模型（聊天 / 生图 / 分类），登录或配置对应供应商后即可使用。</p>` +
      `<label class="prov-search">${ICONS.search}<input type="search" id="pv-native-search" aria-label="搜索内核模型" placeholder="搜索模型或供应商"></label>` +
      `<div class="prov-catalog-list" id="pv-native-models"></div></div></details>`;
  }
  const panel = setPanel(body);
  const search = panel.querySelector("#pv-native-search");
  if (search) {
    const show = () => {
      const query = search.value.toLowerCase();
      const list = panel.querySelector("#pv-native-models");
      list.replaceChildren();
      for (const model of catalog.models.filter((entry) => `${entry.provider}/${entry.id} ${entry.type || "chat"}`.toLowerCase().includes(query)).slice(0, 60)) {
        const row = document.createElement("p");
        row.textContent = `${model.type || "chat"} · ${model.provider}/${model.id}`;
        list.appendChild(row);
      }
    };
    search.oninput = show;
    show();
  }
}

async function onProviderSelectChange(event) {
  const { name, value } = event.detail || {};
  if (name === "pv-api") {
    if (pvDraft) pvDraft.fields.api = value;
    return;
  }
  if (name !== "pv-vision" && name !== "pv-image") return;
  const label = name === "pv-vision" ? "识图模型" : "生图模型";
  const split = value ? value.indexOf("|") : -1;
  const selection = split > 0 ? { provider: value.slice(0, split), model: value.slice(split + 1) } : null;
  const res = name === "pv-vision" ? await api.setVisionModel(selection) : await api.setImageModel(selection);
  if (!res || !res.ok) {
    toast(`${label}保存失败：${(res && res.error) || "未知错误"}`, "error");
    return;
  }
  if (pvState.data?.res) pvState.data.res[name === "pv-vision" ? "visionModel" : "imageModel"] = selection;
  toast(selection ? `${label}已设为 ${selection.provider} / ${selection.model}` : `${label}已恢复${name === "pv-vision" ? "默认" : "自动选择"}`, "info", 3000);
}

// 懒加载入口显式注册，避免代理函数在不同 Chromium 全局环境下无法被替换。
window.openProviderManager = openProviderManager;
window.onAntigravityUsageUpdated = applyPushedAntigravityUsage;
