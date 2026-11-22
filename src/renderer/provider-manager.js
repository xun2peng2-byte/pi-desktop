"use strict";

// ---------------------------------------------------------------------------
// 自定义供应商与模型管理（~/.pi/agent/models.json）
// ---------------------------------------------------------------------------

const PROVIDER_APIS = [
  { id: "openai-completions", label: "OpenAI Completions（最兼容）" },
  { id: "openai-responses", label: "OpenAI Responses" },
  { id: "anthropic-messages", label: "Anthropic Messages" },
  { id: "google-generative-ai", label: "Google Generative AI" },
];

const CC_SWITCH_AGENTS = {
  claude: "Claude",
  codex: "Codex",
  gemini: "Gemini",
  opencode: "OpenCode",
  openclaw: "OpenClaw",
};
const OPENCODE_GO_PROVIDER_ID = "opencode-go";
const OPENCODE_GO_AUTH_URL = "https://opencode.ai/auth";
const CODEX_WEEK_MINUTES = 7 * 24 * 60;
let pvCcSwitchImport = null;
let pvProviderQuery = "";
let pvBaseline = null;
let pmBaseline = null;
let pvClosing = false;

function pvDraftSnapshot() {
  return JSON.stringify([pvDraft.fields, pvDraft.keys, pvDraft.models]);
}

function pmFormSnapshot() {
  return JSON.stringify([...els.providersModal.querySelectorAll("input, textarea")].map((input) => [input.value, input.checked]));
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

async function openProviderManager() {
  els.providersOverlay.classList.remove("hidden");
  await renderProviderList();
}

async function closeProviderManager() {
  if (pvClosing) return;
  pvClosing = true;
  try { if (!await confirmProviderDraft()) return; }
  finally { pvClosing = false; }
  pvDraft = null;
  pvBaseline = null;
  pmBaseline = null;
  pvProviderQuery = "";
  els.providersOverlay.classList.add("hidden");
  els.input.focus();
}

els.providersOverlay.addEventListener("click", (e) => {
  if (e.target === els.providersOverlay) closeProviderManager();
});

async function renderProviderList() {
  pvDraft = null;
  pvBaseline = null;
  pmBaseline = null;
  const m = els.providersModal;
  m.innerHTML = '<div class="pv-loading"><span class="spinner"></span><span>正在读取配置…</span></div>';
  const [res, codex, nativeCatalog] = await Promise.all([api.readModelsConfig(), api.getCodexAccountStatus(),
    typeof api.piModelCatalog === "function" ? api.piModelCatalog().catch(() => null) : null]);
  if (!res || !res.ok) {
    m.innerHTML = `<h3>自定义供应商与模型</h3><div class="modal-message">读取失败：${escapeHtml((res && res.error) || "未知错误")}</div>`;
    return;
  }
  const providers = res.providers || {};
  const ids = Object.keys(providers);
  state.providerNames = {};
  state.providerMeta = {};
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
    families.push({
      family,
      members,
      memberConfigs: members.map((memberId) => providers[memberId]),
      primary: providers[family] || provider,
    });
  }
  updatePickerLabels();

  let html = `<h3>自定义供应商与模型</h3>`;
  if (nativeCatalog?.ok) {
    const connected = nativeCatalog.credentials?.some((entry) => entry.providerId === "openai" && entry.type === "oauth");
    html += `<div class="em-row"><div class="em-row-main"><b>OpenAI · Sign in with ChatGPT</b><p>${connected ? "已登录" : "使用 ChatGPT 订阅登录"}；保留 Codex legacy 与 API Key 配置。</p></div>` +
      `<button class="btn" id="pv-openai-login">${connected ? "重新登录" : "登录"}</button><button class="btn" id="pv-openai-cancel">取消登录</button>` +
      (connected ? '<button class="btn" id="pv-openai-logout">登出</button>' : "") + '</div>';
  }
  html += `<div class="modal-message">保存在 <span class="mono">${escapeHtml(res.path)}</span>；保存后 pi 自动热重启，新供应商即刻可用。</div>`;
  if (res.error) {
    html += `<div class="pv-error">models.json 存在语法错误；请先修正文件，保存不会覆盖或重建原配置：${escapeHtml(res.error)}</div>`;
  }
  const goConnected = Object.keys(providers).some(
    (id) => pvProviderFamily(id, providers[id]) === OPENCODE_GO_PROVIDER_ID && String(providers[id]?.apiKey || "").trim()
  );
  const codexConnected = !!(codex && codex.ok && codex.connected);
  if (codexConnected) html += renderCodexCard(codex);
  if (goConnected) html += renderGoCard(true);
  // 识图模型卡片：列出所有供应商中支持图片输入的模型，供无视觉模型回退与 agent 识图工具使用
  const visionModels = [];
  const imageModels = [];
  for (const model of nativeCatalog?.models || []) {
    if (model.type === "image") imageModels.push({ provider: model.provider, id: model.id, name: model.name || model.id });
  }
  for (const id of ids) {
    const provider = providers[id] || {};
    const modelList = Array.isArray(provider.models) ? provider.models : [];
    for (const model of modelList) {
      if (model && (!model.type || model.type === "chat") && Array.isArray(model.input) && model.input.includes("image")) {
        visionModels.push({ provider: id, id: String(model.id), name: String(model.name || model.id) });
      }
      if (model && !imageModels.some((entry) => entry.provider === id && entry.id === String(model.id)) && (model.type === "image" || model.imageGeneration === true || /(?:gpt-image|dall-e|imagen|stable-diffusion|flux)/i.test(String(model.id || "")))) {
        imageModels.push({ provider: id, id: String(model.id), name: String(model.name || model.id) });
      }
    }
  }
  html += renderProviderSearch(families.length);
  html += renderProviderRows(families);
  html += `<details class="pv-advanced" id="pv-more-settings"><summary>更多设置 · ${!codexConnected || !goConnected ? "官方登录、" : ""}识图与生图模型</summary>`;
  if (!codexConnected) html += renderCodexCard(codex);
  if (!goConnected) html += renderGoCard(false);
  html += renderVisionModelCard(visionModels, res.visionModel || null);
  html += renderImageModelCard(imageModels, res.imageModel || null);
  if (nativeCatalog?.ok) html += `<details class="pv-advanced"><summary>原生模型目录 · chat / image / classifier</summary><p>按 operation 区分同名模型。非聊天自定义协议通过 Pi 扩展注册；models.json 当前只定义聊天模型。</p><input id="pv-native-search" aria-label="搜索原生模型" placeholder="搜索模型或供应商"><div id="pv-native-models"></div></details>`;
  html += `</details>`;
  html +=
    `<div class="modal-buttons pv-footer">` +
    `<button class="btn" id="pv-close">关闭</button>` +
    `<div class="pv-footer-actions">` +
    `<button class="btn" id="pv-import-cc" data-tip="从本机 CC Switch 导入供应商">从 CC Switch 导入</button>` +
    `<button class="btn btn-send" id="pv-add">添加供应商</button>` +
    `</div></div>`;
  m.innerHTML = html;
  const nativeSearch = m.querySelector("#pv-native-search");
  if (nativeSearch) {
    const show = () => {
      const query = nativeSearch.value.toLowerCase();
      m.querySelector("#pv-native-models").replaceChildren();
      for (const model of nativeCatalog.models.filter((entry) => `${entry.provider}/${entry.id} ${entry.type || "chat"}`.toLowerCase().includes(query)).slice(0, 40)) {
        const row = document.createElement("p"); row.textContent = `${model.type || "chat"} · ${model.provider}/${model.id}`;
        m.querySelector("#pv-native-models").appendChild(row);
      }
    };
    nativeSearch.oninput = show; show();
  }
  for (const [id, action] of [["pv-openai-login", "piLoginOpenai"], ["pv-openai-logout", "piLogoutOpenai"], ["pv-openai-cancel", "piCancelLogin"]]) {
    const button = m.querySelector(`#${id}`);
    if (button) button.onclick = async () => {
      button.disabled = true;
      try { const result = await api[action](); if (!result?.ok) throw new Error(result?.error || "操作失败");
        if (result.bundle) applyConnectData(result.bundle); if (action !== "piCancelLogin") await renderProviderList(); }
      catch (error) { showErrorToast("OpenAI 登录操作失败", String(error.message || error)); }
      finally { button.disabled = false; }
    };
  }

  m.querySelector("#pv-close").addEventListener("click", closeProviderManager);
  m.querySelector("#pv-import-cc").addEventListener("click", importCcSwitchProviders);
  m.querySelector("#pv-add").addEventListener("click", () => renderProviderForm(null, providers));
  const providerSearch = m.querySelector("#pv-search");
  providerSearch.addEventListener("input", () => {
    pvProviderQuery = providerSearch.value.trim().toLowerCase();
    m.querySelector("#pv-search-count").textContent = providerSearchCount(families);
    m.querySelector("#pv-list").outerHTML = renderProviderRows(families);
    bindProviderRows(m, providers);
  });
  bindProviderRows(m, providers);
  const codexLogin = m.querySelector("#pv-codex-login");
  if (codexLogin) codexLogin.addEventListener("click", connectCodex);
  const codexUsage = m.querySelector("#pv-codex-usage");
  if (codexUsage) {
    m.querySelector("#pv-codex-refresh").addEventListener("click", () => refreshCodexUsage(codexUsage));
    void refreshCodexUsage(codexUsage);
  }
  const codexLogout = m.querySelector("#pv-codex-logout");
  if (codexLogout) codexLogout.addEventListener("click", disconnectCodex);
  const codexFast = m.querySelector("#pv-codex-fast");
  if (codexFast) codexFast.addEventListener("change", async () => {
    codexFast.disabled = true;
    try {
      const result = await api.setCodexFastMode(codexFast.checked);
      if (!result || !result.ok) throw new Error((result && result.error) || "Fast 模式设置失败");
      await refreshCodexStatus();
    } catch (error) {
      codexFast.checked = !codexFast.checked;
      showErrorToast("Fast 模式设置失败", errorText(error));
    } finally {
      codexFast.disabled = false;
    }
    renderProviderList();
  });
  const goOpen = m.querySelector("#pv-go-open");
  if (goOpen) goOpen.addEventListener("click", () => api.openExternal(OPENCODE_GO_AUTH_URL));
  const visionBtn = m.querySelector("#pv-vision-btn");
  const visionPop = m.querySelector("#pv-vision-pop");
  const visionLabel = m.querySelector("#pv-vision-label");
  if (visionBtn && visionPop) {
    const closeVisionPop = () => {
      visionPop.classList.add("hidden");
      visionBtn.classList.remove("open");
      visionBtn.setAttribute("aria-expanded", "false");
    };
    visionBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      const open = !visionPop.classList.toggle("hidden");
      visionBtn.classList.toggle("open", open);
      visionBtn.setAttribute("aria-expanded", String(open));
    });
    visionPop.querySelectorAll(".picker-row").forEach((row) => {
      row.addEventListener("click", async () => {
        const value = row.dataset.value || "";
        const parts = value.split("|");
        const visionModel = value ? { provider: parts[0], model: parts[1] } : null;
        const res = await api.setVisionModel(visionModel);
        if (res && res.ok) {
          const matched = visionModels.find((mv) => `${mv.provider}|${mv.id}` === value);
          visionLabel.textContent = matched ? `${matched.provider} / ${matched.name}` : "默认（opencode / MiMo-V2.5）";
          visionPop.querySelectorAll(".picker-row").forEach((r) => r.classList.toggle("active", r === row));
          toast(visionModel ? `识图模型已设为：${visionModel.provider} / ${visionModel.model}` : "识图模型已恢复默认（opencode / MiMo-V2.5）", "info", 3000);
        } else {
          toast(`识图模型保存失败：${(res && res.error) || "未知错误"}`, "error");
        }
        closeVisionPop();
      });
    });
    visionBtn.addEventListener("keydown", (e) => {
      if (e.key === "Escape") closeVisionPop();
    });
    m.addEventListener("click", (e) => {
      if (!e.target.closest(".pv-vision-picker")) closeVisionPop();
    });
  }
  const imageBtn = m.querySelector("#pv-image-btn");
  const imagePop = m.querySelector("#pv-image-pop");
  const imageLabel = m.querySelector("#pv-image-label");
  if (imageBtn && imagePop) {
    const closeImagePop = () => {
      imagePop.classList.add("hidden");
      imageBtn.classList.remove("open");
      imageBtn.setAttribute("aria-expanded", "false");
    };
    imageBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      const open = !imagePop.classList.toggle("hidden");
      imageBtn.classList.toggle("open", open);
      imageBtn.setAttribute("aria-expanded", String(open));
    });
    imagePop.querySelectorAll(".picker-row").forEach((row) => {
      row.addEventListener("click", async () => {
        const value = row.dataset.value || "";
        const parts = value.split("|");
        const imageModel = value ? { provider: parts[0], model: parts[1] } : null;
        const res = await api.setImageModel(imageModel);
        if (res && res.ok) {
          const matched = imageModels.find((model) => `${model.provider}|${model.id}` === value);
          imageLabel.textContent = matched ? `${matched.provider} / ${matched.name}` : "自动（OpenAI / GPT Image）";
          imagePop.querySelectorAll(".picker-row").forEach((item) => item.classList.toggle("active", item === row));
          toast(imageModel ? `生图模型已设为：${imageModel.provider} / ${imageModel.model}` : "生图模型已恢复自动选择", "info", 3000);
        } else {
          toast(`生图模型保存失败：${(res && res.error) || "未知错误"}`, "error");
        }
        closeImagePop();
      });
    });
    imageBtn.addEventListener("keydown", (e) => {
      if (e.key === "Escape") closeImagePop();
    });
    m.addEventListener("click", (e) => {
      if (!e.target.closest(".pv-image-generation")) closeImagePop();
    });
  }
  const goLogin = m.querySelector("#pv-go-login");
  if (goLogin) goLogin.addEventListener("click", renderGoLoginDialog);
  const goLogout = m.querySelector("#pv-go-logout");
  if (goLogout) goLogout.addEventListener("click", () => deleteProvider(OPENCODE_GO_PROVIDER_ID));
}

function renderProviderSearch(total) {
  return (
    `<div class="pv-searchbar">` +
    `<div class="session-filter-wrap">` +
    `<svg class="filter-icon" viewBox="0 0 16 16" aria-hidden="true"><circle cx="7" cy="7" r="4"/><path d="M10.2 10.2L13.5 13.5" stroke-linecap="round"/></svg>` +
    `<input class="session-filter" type="search" id="pv-search" aria-label="搜索供应商或模型" placeholder="搜索供应商或模型…" value="${escapeHtml(pvProviderQuery)}">` +
    `</div>` +
    `<span id="pv-search-count" class="pv-search-count">${providerSearchCountValue(total)}</span>` +
    `</div>`
  );
}

function providerSearchCountValue(total, matched = total) {
  return pvProviderQuery ? `${matched} 个结果` : `${total} 个供应商`;
}

function providerSearchCount(families) {
  return providerSearchCountValue(families.length, providerSearchResults(families).length);
}

function providerSearchValues(row) {
  const values = [row.family, ...(row.members || [])];
  for (const config of [row.primary, ...(row.memberConfigs || [])]) {
    if (!config) continue;
    values.push(config.name, config.baseUrl, config.api, config.keyLabel);
  }
  return values.map((value) => String(value || "").toLowerCase());
}

function providerMatchesQuery(row) {
  if (!pvProviderQuery) return true;
  return providerSearchValues(row).some((value) => value.includes(pvProviderQuery));
}

function matchingProviderModels(row) {
  const models = Array.isArray(row.primary && row.primary.models) ? row.primary.models : [];
  return models.filter((model) => {
    const values = [model && model.id, model && model.name];
    return !pvProviderQuery || values.some((value) => String(value || "").toLowerCase().includes(pvProviderQuery));
  });
}

function providerSearchResults(families) {
  if (!pvProviderQuery) return families.map((row) => ({ type: "provider", row }));
  return families.flatMap((row) => [
    ...(providerMatchesQuery(row) ? [{ type: "provider", row }] : []),
    ...matchingProviderModels(row).map((model) => ({ type: "model", row, model })),
  ]);
}

function renderProviderRows(families) {
  const results = providerSearchResults(families);
  const body = results.map((result) => {
    if (result.type === "model") return renderModelSearchRow(result.row, result.model);
    return renderProviderRow(result.row);
  }).join("");
  const empty = families.length
    ? `<div class="pv-empty">没有匹配的供应商或模型</div>`
    : `<div class="pv-empty">还没有自定义供应商。<br>可添加 Ollama、vLLM、LM Studio 或任何 OpenAI / Anthropic / Google 兼容端点。</div>`;
  return `<div class="pv-list" id="pv-list">${body || empty}</div>`;
}

function renderProviderRow(row) {
  const p = row.primary || {};
  const models = Array.isArray(p.models) ? p.models : [];
  const keyNote = row.members.length > 1 ? `${row.members.length} 个 Key · ` : "";
  const modelNote = models.length ? `${models.length} 个模型` : "模型来自内置目录";
  return (
    `<div class="pv-row">` +
    `<div class="pv-row-main">` +
    `<div class="pv-row-title">${escapeHtml(p.name || row.family)}<span class="pv-badge">${escapeHtml(p.api || "openai-completions")}</span></div>` +
    `<div class="pv-row-sub">${escapeHtml(row.family)} · ${keyNote}${escapeHtml(p.baseUrl || "（无 baseUrl）")} · ${modelNote}</div>` +
    `</div>` +
    `<button class="btn pv-edit" data-id="${escapeHtml(row.family)}">编辑</button>` +
    `<button class="btn pv-del" data-id="${escapeHtml(row.family)}">删除</button>` +
    `</div>`
  );
}

function renderModelSearchRow(row, model) {
  const providerName = row.primary && row.primary.name ? row.primary.name : row.family;
  return (
    `<div class="pv-row pv-model-row">` +
    `<div class="pv-row-main">` +
    `<div class="pv-row-title">${escapeHtml(model.name || model.id)}<span class="pv-badge">模型</span></div>` +
    `<div class="pv-row-sub"><span class="pv-model-provider">供应商：${escapeHtml(providerName)}</span> · ${escapeHtml(model.id || "")}</div>` +
    `</div>` +
    `<button class="btn pv-edit" data-id="${escapeHtml(row.family)}">编辑</button>` +
    `</div>`
  );
}

function bindProviderRows(container, providers) {
  container.querySelectorAll("#pv-list .pv-edit").forEach((btn) =>
    btn.addEventListener("click", () => renderProviderForm(btn.dataset.id, providers))
  );
  container.querySelectorAll("#pv-list .pv-del").forEach((btn) =>
    btn.addEventListener("click", () => deleteProvider(btn.dataset.id))
  );
}

function renderVisionModelCard(visionModels, current) {
  const currentKey = current && current.provider && current.model ? `${current.provider}|${current.model}` : "";
  const matched = visionModels.find((mv) => `${mv.provider}|${mv.id}` === currentKey);
  const label = matched
    ? `${matched.provider} / ${matched.name}`
    : currentKey
      ? currentKey.replace("|", " / ")
      : "默认（opencode / MiMo-V2.5）";
  const rows =
    `<div class="picker-row${currentKey ? "" : " active"}" data-value="">` +
    `<div class="row-main"><div class="row-title">默认（opencode / MiMo-V2.5）</div></div>` +
    `<span class="check">✓</span></div>` +
    visionModels
      .map(
        (mv) =>
          `<div class="picker-row${`${mv.provider}|${mv.id}` === currentKey ? " active" : ""}" data-value="${escapeHtml(mv.provider)}|${escapeHtml(mv.id)}">` +
          `<div class="row-main"><div class="row-title">${escapeHtml(mv.provider)} / ${escapeHtml(mv.name)}</div>` +
          (mv.id !== mv.name ? `<div class="row-desc">${escapeHtml(mv.id)}</div>` : "") +
          `</div><span class="check">✓</span></div>`
      )
      .join("");
  return (
    `<div class="pv-go pv-vision">` +
    `<div class="pv-go-main">` +
    `<div class="pv-go-title">` +
    `<svg class="pv-vision-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="1.5" y="3" width="13" height="10" rx="2.5"/><circle cx="10.5" cy="7" r="1.4"/><path d="M1.5 11l3.4-3.2a1.2 1.2 0 0 1 1.7.05L11 12"/></svg>` +
    `识图模型</div>` +
    `<div class="pv-go-sub">会话所选模型不支持图片时，自动用该模型识别图片（含 agent 执行中的 describe_image 工具）。未配置时默认 opencode / MiMo-V2.5。</div>` +
    `</div>` +
    `<div class="pv-vision-picker">` +
    `<div class="picker-anchor">` +
    `<button id="pv-vision-btn" class="picker-btn" type="button" data-tip="选择识图模型" aria-haspopup="listbox" aria-expanded="false">` +
    `<svg class="picker-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="1.5" y="3" width="13" height="10" rx="2.5"/><circle cx="10.5" cy="7" r="1.4"/><path d="M1.5 11l3.4-3.2a1.2 1.2 0 0 1 1.7.05L11 12"/></svg>` +
    `<span class="picker-label" id="pv-vision-label">${escapeHtml(label)}</span>` +
    `<svg class="picker-caret" viewBox="0 0 16 16"><path d="M4.5 6.5L8 10l3.5-3.5"/></svg>` +
    `</button>` +
    `<div id="pv-vision-pop" class="picker-popover hidden" role="listbox" aria-label="识图模型">` +
    (rows || '<div class="picker-empty">没有支持图片输入的模型（先在下方配置供应商模型）</div>') +
    `</div></div></div></div>`
  );
}

function renderImageModelCard(imageModels, current) {
  const currentKey = current && current.provider && current.model ? `${current.provider}|${current.model}` : "";
  const matched = imageModels.find((model) => `${model.provider}|${model.id}` === currentKey);
  const label = matched ? `${matched.provider} / ${matched.name}` : currentKey || "自动（OpenAI / GPT Image）";
  const rows =
    `<div class="picker-row${currentKey ? "" : " active"}" data-value="">` +
    `<div class="row-main"><div class="row-title">自动（OpenAI / GPT Image）</div></div>` +
    `<span class="check">✓</span></div>` +
    imageModels.map((model) => {
      const value = `${model.provider}|${model.id}`;
      return `<div class="picker-row${value === currentKey ? " active" : ""}" data-value="${escapeHtml(value)}">` +
        `<div class="row-main"><div class="row-title">${escapeHtml(model.provider)} / ${escapeHtml(model.name)}</div>` +
        (model.id !== model.name ? `<div class="row-desc">${escapeHtml(model.id)}</div>` : "") +
        `</div><span class="check">✓</span></div>`;
    }).join("");
  return (
    `<div class="pv-go pv-vision pv-image-generation">` +
    `<div class="pv-go-main"><div class="pv-go-title">生图模型</div>` +
    `<div class="pv-go-sub">Agent 可生成图片素材并直接写入当前项目。请在模型编辑中勾选「支持生图」，或使用标准 GPT Image / DALL-E 模型。</div></div>` +
    `<div class="pv-vision-picker"><div class="picker-anchor">` +
    `<button id="pv-image-btn" class="picker-btn" type="button" data-tip="选择生图模型" aria-haspopup="listbox" aria-expanded="false">` +
    `<svg class="picker-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="1.5" y="3" width="13" height="10" rx="2.5"/><circle cx="10.5" cy="7" r="1.4"/><path d="M1.5 11l3.4-3.2a1.2 1.2 0 0 1 1.7.05L11 12"/></svg>` +
    `<span class="picker-label" id="pv-image-label">${escapeHtml(label)}</span>` +
    `<svg class="picker-caret" viewBox="0 0 16 16"><path d="M4.5 6.5L8 10l3.5-3.5"/></svg></button>` +
    `<div id="pv-image-pop" class="picker-popover hidden" role="listbox" aria-label="生图模型">${rows || '<div class="picker-empty">没有可用的生图模型</div>'}</div>` +
    `</div></div></div>`
  );
}

function renderGoCard(connected) {
  return (
    `<div class="pv-go pv-opencode-go${connected ? " connected" : ""}">` +
    `<div class="pv-go-main">` +
    `<div class="pv-go-title">OpenCode Go 官方订阅${connected ? '<span class="pv-badge">已连接</span>' : ""}</div>` +
    `<div class="pv-go-sub">首月 $5 · 之后 $10/月 · 内置精选模型：Grok 4.5 / GPT-5.6 Luna / DeepSeek V4 / Kimi K3 / GLM-5.x / Qwen3.x / MiniMax / MiMo / Hy3 · API Key 保存在本机，重启后保持连接</div>` +
    `</div>` +
    `<div class="pv-go-actions">` +
    `<button class="btn" id="pv-go-open" data-tip="打开 opencode.ai/auth 官方登录页">打开官方登录页</button>` +
    `<button class="btn btn-send" id="pv-go-login">${connected ? "更新 API Key" : "粘贴 API Key 连接"}</button>` +
    (connected ? `<button class="btn pv-del" id="pv-go-logout">断开</button>` : "") +
    `</div></div>`
  );
}

function renderCodexCard(status) {
  const connected = !!(status && status.ok && status.connected);
  const error = status && !status.ok ? `账户状态读取失败：${status.error || "未知错误"}` : null;
  const fastMode = connected && status.fastMode === true;
  return (
    `<div class="pv-go pv-codex${connected ? " connected" : ""}">` +
    `<div class="pv-go-main">` +
    `<div class="pv-go-title">Codex · ChatGPT 订阅${connected ? '<span class="pv-badge">已登录</span>' : ""}</div>` +
    `<div class="pv-go-sub">${escapeHtml(error || (connected ? "ChatGPT OAuth · 凭据由 Pi 自动刷新" : "使用 ChatGPT Plus / Pro 账户登录"))}</div>` +
    `</div><div class="pv-go-actions">` +
    (connected ? `<label class="pv-codex-fast"><input type="checkbox" id="pv-codex-fast"${fastMode ? " checked" : ""}> Fast</label>` : "") +
    `<button class="btn${connected ? "" : " btn-send"}" id="pv-codex-login">${connected ? "重新登录" : "登录 Codex"}</button>` +
    (connected ? `<button class="btn pv-del" id="pv-codex-logout">退出</button>` : "") +
    `</div>` +
    (connected ? `<section class="pv-codex-quota" aria-label="Codex 官方账户额度">` +
      `<div class="pv-codex-quota-head"><strong>官方账户额度</strong><button class="btn" id="pv-codex-refresh">刷新</button></div>` +
      `<div id="pv-codex-usage" aria-live="polite"></div></section>` : "") +
    `</div>`
  );
}

async function connectCodex() {
  const button = els.providersModal.querySelector("#pv-codex-login");
  const idleLabel = button.textContent;
  button.disabled = true;
  button.textContent = "等待浏览器登录…";
  const res = await api.loginCodex();
  if (!res || !res.ok) {
    button.disabled = false;
    button.textContent = idleLabel;
    showErrorToast((res && res.error) || "Codex 登录失败", res && res.detail);
    return;
  }
  applyModelsChangeResult(res, "已登录 Codex");
}

async function disconnectCodex() {
  const confirmed = await confirmDialog({
    title: "退出 Codex",
    message: "确定退出当前 ChatGPT 账户吗？",
    okText: "退出",
    danger: true,
  });
  if (!confirmed) return;
  const res = await api.logoutCodex();
  if (!res || !res.ok) {
    showErrorToast((res && res.error) || "Codex 退出失败", res && res.detail);
    return;
  }
  applyModelsChangeResult(res, "已退出 Codex");
}

async function refreshCodexUsage(container) {
  const button = container.parentElement.querySelector("#pv-codex-refresh");
  if (button.disabled) return;
  button.disabled = true;
  button.textContent = "读取中…";
  container.setAttribute("aria-busy", "true");
  if (!container.innerHTML) container.innerHTML = '<div class="pv-loading"><span class="spinner"></span>正在读取官方额度…</div>';
  try {
    const res = await api.getCodexUsage();
    console.info("[codex-usage]", res && (res.timings || res.detail || res.error));
    if (!res || !res.ok) throw new Error((res && res.error) || "Codex 额度读取失败");
    if (!container.isConnected) return;
    container.innerHTML = renderCodexUsage(res);
  } catch (error) {
    if (!container.isConnected) return;
    container.innerHTML = `<div class="pv-error" role="alert">${escapeHtml(error.message)}；请点击刷新重试。</div>`;
  } finally {
    button.disabled = false;
    button.textContent = "刷新";
    container.setAttribute("aria-busy", "false");
  }
}

function codexWindowLabel(minutes) {
  if (!Number.isFinite(minutes)) return "额度窗口";
  if (minutes === CODEX_WEEK_MINUTES) return "周额度（7 天）";
  if (minutes % 1440 === 0) return `${minutes / 1440} 天窗口`;
  if (minutes % 60 === 0) return `${minutes / 60} 小时窗口`;
  return `${minutes} 分钟窗口`;
}

function codexResetLabel(timestamp) {
  if (!Number.isFinite(timestamp)) return "";
  const value = new Date(timestamp * 1000).toLocaleString("zh-CN", {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
  return `重置于 ${value}`;
}

function renderCodexWindow(window) {
  if (!window) return "";
  const used = window.usedPercent;
  const width = Math.max(0, Math.min(100, used));
  const tone = used >= 90 ? " danger" : used >= 75 ? " warn" : "";
  return (
    `<div class="codex-window">` +
    `<div class="codex-window-head"><span>${escapeHtml(codexWindowLabel(window.windowMinutes))}</span>` +
    `<strong>已用 ${escapeHtml(String(Number(used.toFixed(1))))}%</strong></div>` +
    `<div class="usage-bar"><span class="usage-fill${tone}" style="width:${width}%"></span></div>` +
    `<div class="codex-window-reset">${escapeHtml(codexResetLabel(window.resetsAt))}</div>` +
    `</div>`
  );
}

function renderCodexUsage(usage) {
  const limits = Array.isArray(usage.limits) ? usage.limits : [];
  const groups = limits.map((limit) => (
    `<section class="codex-limit">` +
    `<div class="codex-limit-title"><strong>${escapeHtml(limit.name || limit.id)}</strong>` +
    (limit.limitReached ? '<span class="pv-badge codex-limit-hit">已达上限</span>' : "") +
    `</div>${renderCodexWindow(limit.primary)}${renderCodexWindow(limit.secondary)}` +
    (!limit.primary && !limit.secondary ? '<div class="stats-empty">暂无窗口额度</div>' : "") +
    `</section>`
  )).join("");
  const credits = usage.credits && usage.credits.hasCredits
    ? `<span>Credits：${escapeHtml(usage.credits.unlimited ? "不限额" : usage.credits.balance || "0")}</span>`
    : "";
  return (
    `<div class="codex-usage-meta"><span>套餐：${escapeHtml(usage.planType || "未知")}</span>${credits}</div>` +
    `<div class="codex-usage-list">${groups}</div>` +
    `<div class="codex-window-reset">更新于 ${escapeHtml(new Date().toLocaleTimeString("zh-CN"))} · 以官方返回数据为准</div>`
  );
}

function renderGoLoginDialog() {
  const m = els.providersModal;
  m.innerHTML =
    `<h3>连接 OpenCode Go</h3>` +
    `<div class="modal-message">` +
    `1. 点击「打开官方登录页」，用 GitHub / Google 登录并订阅 Go（首月 $5）；<br>` +
    `2. 在控制台复制 API Key（形如 <span class="mono">op_...</span>），粘贴到下方；<br>` +
    `3. 点击「连接」，校验通过后立即生效。` +
    `</div>` +
    `<div class="pv-form">` +
    pvField("OpenCode Go API Key", `<input type="text" id="go-key" placeholder="op_..." autocomplete="off" spellcheck="false">`) +
    `</div>` +
    `<div class="modal-buttons">` +
    `<button class="btn" id="go-cancel">返回</button>` +
    `<button class="btn btn-send" id="go-open">打开官方登录页</button>` +
    `<button class="btn btn-send" id="go-connect">连接</button>` +
    `</div>`;
  const keyInput = m.querySelector("#go-key");
  keyInput.focus();
  m.querySelector("#go-cancel").addEventListener("click", renderProviderList);
  m.querySelector("#go-open").addEventListener("click", () => api.openExternal(OPENCODE_GO_AUTH_URL));
  m.querySelector("#go-connect").addEventListener("click", connectOpenCodeGo);
  keyInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") connectOpenCodeGo();
  });
}

async function connectOpenCodeGo() {
  const keyInput = els.providersModal.querySelector("#go-key");
  const key = (keyInput.value || "").trim();
  if (!key) {
    toast("请粘贴 OpenCode Go API Key", "warning");
    keyInput.focus();
    return;
  }
  const button = els.providersModal.querySelector("#go-connect");
  button.disabled = true;
  button.textContent = "连接中…";
  const res = await api.loginOpenCodeGo(key);
  if (!res || !res.ok) {
    button.disabled = false;
    button.textContent = "连接";
    showErrorToast((res && res.error) || "连接失败", res && res.detail);
    return;
  }
  applyModelsChangeResult(res, "已连接 OpenCode Go 官方订阅");
  if (res.warning) setTimeout(() => toast(res.warning, "warning", 6000), 500);
}

async function importCcSwitchProviders() {
  const btn = els.providersModal.querySelector("#pv-import-cc");
  if (!btn) return;
  btn.disabled = true;
  btn.textContent = "正在读取…";
  const res = await api.scanCcSwitchProviders();
  if (!res || !res.ok) {
    btn.disabled = false;
    btn.textContent = "从 CC Switch 导入";
    showErrorToast((res && res.error) || "CC Switch 导入失败", res && res.detail);
    return;
  }
  if (!res.found) {
    btn.disabled = false;
    btn.textContent = "从 CC Switch 导入";
    toast("未找到 CC Switch 数据库", "warning");
    return;
  }
  if (!res.candidates.length) {
    btn.disabled = false;
    btn.textContent = "从 CC Switch 导入";
    toast("CC Switch 中没有可转换的供应商配置", "warning");
    return;
  }
  pvCcSwitchImport = {
    candidates: res.candidates,
    selected: new Set(res.candidates.map((candidate) => candidate.id)),
    skipped: res.skipped || 0,
  };
  renderCcSwitchImport();
}

function renderCcSwitchImport() {
  const m = els.providersModal;
  const groups = new Map();
  for (const candidate of pvCcSwitchImport.candidates) {
    if (!groups.has(candidate.agent)) groups.set(candidate.agent, []);
    groups.get(candidate.agent).push(candidate);
  }
  const sections = Object.keys(CC_SWITCH_AGENTS)
    .filter((agent) => groups.has(agent))
    .map((agent) => {
      const candidates = groups.get(agent);
      return (
        `<section class="ccs-agent" data-agent="${agent}">` +
        `<div class="ccs-agent-head"><span class="ccs-agent-mark"></span>` +
        `<strong>${CC_SWITCH_AGENTS[agent]}</strong><span>${candidates.length} 个供应商</span>` +
        `<button type="button" class="ccs-agent-toggle btn" data-agent="${agent}"></button></div>` +
        candidates.map((candidate) => {
          const index = pvCcSwitchImport.candidates.indexOf(candidate);
          return (
            `<label class="ccs-row"><input type="checkbox" data-index="${index}" ${pvCcSwitchImport.selected.has(candidate.id) ? "checked" : ""}>` +
            `<span class="ccs-row-main"><span class="ccs-row-title">${escapeHtml(candidate.name)}</span>` +
            `<span class="ccs-row-sub">${escapeHtml(candidate.baseUrl)} · ${candidate.modelCount} 个模型</span>` +
            `</span></label>`
          );
        }).join("") +
        `</section>`
      );
    }).join("");
  const skipped = pvCcSwitchImport.skipped ? ` · ${pvCcSwitchImport.skipped} 条配置不完整` : "";
  m.innerHTML =
    `<h3>从 CC Switch 导入</h3>` +
    `<div class="modal-message">找到 ${pvCcSwitchImport.candidates.length} 个可导入供应商${skipped}</div>` +
    `<div class="ccs-toolbar"><span>按 Agent 选择</span><button class="btn" id="ccs-toggle" type="button"></button></div>` +
    `<div class="ccs-list">${sections}</div>` +
    `<div class="modal-buttons"><button class="btn" id="ccs-cancel">取消</button>` +
    `<button class="btn btn-send" id="ccs-import"></button></div>`;
  m.querySelectorAll('.ccs-row input[type="checkbox"]').forEach((input) => {
    input.addEventListener("change", () => {
      const candidate = pvCcSwitchImport.candidates[Number(input.dataset.index)];
      if (input.checked) pvCcSwitchImport.selected.add(candidate.id);
      else pvCcSwitchImport.selected.delete(candidate.id);
      updateCcSwitchImportActions();
    });
  });
  m.querySelectorAll(".ccs-agent-toggle").forEach((button) => {
    button.addEventListener("click", () => toggleCcSwitchAgent(button.dataset.agent));
  });
  m.querySelector("#ccs-toggle").addEventListener("click", toggleAllCcSwitchCandidates);
  m.querySelector("#ccs-cancel").addEventListener("click", renderProviderList);
  m.querySelector("#ccs-import").addEventListener("click", applyCcSwitchImport);
  updateCcSwitchImportActions();
}

function updateCcSwitchImportActions() {
  const selected = pvCcSwitchImport.selected;
  const allSelected = pvCcSwitchImport.candidates.every((candidate) => selected.has(candidate.id));
  const toggle = els.providersModal.querySelector("#ccs-toggle");
  const submit = els.providersModal.querySelector("#ccs-import");
  toggle.textContent = allSelected ? "清空" : "全选";
  submit.textContent = `导入 ${selected.size} 个供应商`;
  submit.disabled = selected.size === 0;
  els.providersModal.querySelectorAll(".ccs-agent-toggle").forEach((button) => {
    const candidates = pvCcSwitchImport.candidates.filter((candidate) => candidate.agent === button.dataset.agent);
    button.textContent = candidates.every((candidate) => selected.has(candidate.id)) ? "清空" : "全选";
  });
}

function toggleCcSwitchAgent(agent) {
  const candidates = pvCcSwitchImport.candidates.filter((candidate) => candidate.agent === agent);
  const shouldSelect = !candidates.every((candidate) => pvCcSwitchImport.selected.has(candidate.id));
  for (const candidate of candidates) {
    if (shouldSelect) pvCcSwitchImport.selected.add(candidate.id);
    else pvCcSwitchImport.selected.delete(candidate.id);
  }
  renderCcSwitchImport();
}

function toggleAllCcSwitchCandidates() {
  const shouldSelect = !pvCcSwitchImport.candidates.every((candidate) => pvCcSwitchImport.selected.has(candidate.id));
  pvCcSwitchImport.selected = shouldSelect
    ? new Set(pvCcSwitchImport.candidates.map((candidate) => candidate.id))
    : new Set();
  renderCcSwitchImport();
}

async function applyCcSwitchImport() {
  const button = els.providersModal.querySelector("#ccs-import");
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
  applyModelsChangeResult(res, `已从 CC Switch 导入 ${res.imported} 个供应商${skipped}`);
}

function pvField(label, controlHtml) {
  return `<label class="pv-field"><span class="pv-label">${label}</span>${controlHtml}</label>`;
}

function renderPvApiField(value) {
  const selected = PROVIDER_APIS.find((apiType) => apiType.id === value) || PROVIDER_APIS[0];
  return (
    `<div class="pv-field">` +
    `<span class="pv-label" id="pv-api-label">API 类型</span>` +
    UiSelect.markup({
      triggerId: "pv-api",
      valueId: "pv-api-value",
      menuId: "pv-api-menu",
      labelledBy: "pv-api-label pv-api-value",
      name: "pv-api",
      value: selected.id,
      valueTip: true,
      options: PROVIDER_APIS.map((apiType) => ({
        value: apiType.id,
        label: apiType.label,
        attrs: { "data-pv-api": apiType.id },
      })),
    }) +
    `</div>`
  );
}

/** 统一绑定：UiSelect 接管 API 下拉的开关/选中/键盘，这里只同步表单草稿 */
function bindPvApiSelect() {
  const modal = els.providersModal;
  if (!modal || typeof window === "undefined" || !window.UiSelect) return;
  window.UiSelect.bind(modal);
  if (modal.dataset.pvSelectWired === "1") return;
  modal.dataset.pvSelectWired = "1";
  modal.addEventListener("ui-select:change", (e) => {
    if (e.detail && e.detail.name === "pv-api" && pvDraft) pvDraft.fields.api = e.detail.value;
  });
}

// ---------------------------------------------------------------------------
// 供应商表单草稿：表单字段与模型列表（含未暴露字段）全量保真编辑
// 模型用可视化子表单编辑（思考 / 图片 / 上下文 / 思考强度映射 / 价格）
// ---------------------------------------------------------------------------

/** @type {{editingId: string|null, existing: object|null, fields: object, models: object[]}|null} */
let pvDraft = null;
let pvDiscovery = null;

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
  return {
    baseUrl: fields.baseUrl.trim(),
    api: fields.api,
    apiKey: String(firstKey.apiKey || "").trim(),
    headers: providerHeadersFromDraft(),
  };
}

const PV_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
const PV_LEVEL_LABEL = {
  off: "off（关闭）",
  minimal: "minimal",
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: "xhigh",
  max: "max",
};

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

const MODEL_COST_FIELDS = [
  ["input", "input"],
  ["output", "output"],
  ["cacheread", "cacheRead"],
  ["cachewrite", "cacheWrite"],
];

/**
 * 读取模型表单价格（含峰谷）。返回 { cost }（undefined = 未配置）或 { error }。
 * 峰谷仅在开关开启时生效：低谷价与高峰时段需同时配置，高峰时段外按低谷价计费；
 * 关闭开关保存会删除 cost 上的峰谷字段。
 */
function readModelCostForm(m) {
  const enabled = m.querySelector("#pm-cost-peak-enabled").checked;
  const read = (prefix) =>
    MODEL_COST_FIELDS.map(([idSuffix]) => parseCostInput(m.querySelector(`#pm-cost-${prefix}${idSuffix}`).value));
  const primary = read("");
  const offPeak = enabled ? read("offpeak-") : [];
  if (primary.some((value) => value === undefined) || offPeak.some((value) => value === undefined)) {
    return { error: "价格需为非负数字（可留空）" };
  }
  const hasPrimary = primary.some((value) => value != null);
  const base = {
    input: primary[0] ?? 0,
    output: primary[1] ?? 0,
    cacheRead: primary[2] ?? 0,
    cacheWrite: primary[3] ?? 0,
  };
  if (!enabled) return { cost: hasPrimary ? base : undefined };
  const peakHours = m.querySelector("#pm-cost-peakhours").value.trim();
  const tz = m.querySelector("#pm-cost-tz").value.trim();
  const hasOffPeak = offPeak.some((value) => value != null);
  if (!hasPrimary) return { error: "启用分时定价前请先填写价格" };
  if (!hasOffPeak && !peakHours) return { error: "已开启分时定价，请填写低谷价与高峰时段（或关闭开关）" };
  if (hasOffPeak !== !!peakHours) return { error: "低谷价与高峰时段需同时配置（高峰时段外按低谷价计费）" };
  if (!PiProviderCost.parsePeakHours(peakHours)) {
    return { error: "高峰时段格式无效，示例：Mon-Fri 9:00-12:00,14:00-18:00" };
  }
  if (tz && !isValidTimeZone(tz)) return { error: "时区无效，请填写 IANA 名称（如 Asia/Shanghai）" };
  const cost = {
    ...base,
    offPeak: {
      input: offPeak[0] ?? 0,
      output: offPeak[1] ?? 0,
      cacheRead: offPeak[2] ?? 0,
      cacheWrite: offPeak[3] ?? 0,
    },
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

/** 模型 meta 摘要：思考/图片徽标 + ctx/输出 + 价格 + 思考映射 */
function modelMetaSummary(md) {
  const bits = [];
  if (md.contextWindow) bits.push(`上下文 ${fmtTokens(md.contextWindow)}`);
  if (md.maxTokens) bits.push(`输出 ${fmtTokens(md.maxTokens)}`);
  if (md.cost) {
    const c = md.cost;
    bits.push(`价格 ${fmtCost(c.input)}/M 入 · ${fmtCost(c.output)}/M 出`);
    if (c.cacheRead || c.cacheWrite) bits.push(`缓存 ${fmtCost(c.cacheRead || 0)}/${fmtCost(c.cacheWrite || 0)}`);
    if (c.offPeak) bits.push(`低谷 ${fmtCost(c.offPeak.input)}/M 入 · ${fmtCost(c.offPeak.output)}/M 出`);
    if (c.peakHours) bits.push(`高峰 ${c.peakHours}`);
  }
  return bits;
}

function modelBadges(md) {
  const badges = [];
  if (md.reasoning) badges.push('<span class="pv-badge">思考</span>');
  if (Array.isArray(md.input) && md.input.includes("image")) badges.push('<span class="pv-badge">图片</span>');
  if (md.imageGeneration === true || /(?:gpt-image|dall-e|imagen|stable-diffusion|flux)/i.test(String(md.id || ""))) badges.push('<span class="pv-badge">生图</span>');
  const mapKeys = md.thinkingLevelMap
    ? Object.entries(md.thinkingLevelMap).filter(([, value]) => value !== null && value !== undefined).map(([key]) => key)
    : [];
  if (mapKeys.length) {
    badges.push(`<span class="pv-badge" data-tip="思考强度映射">映射 ${escapeHtml(mapKeys.join("/"))}</span>`);
  }
  return badges.join("");
}

function renderProviderForm(editingId, providers) {
  const all = providers || {};
  const familyId = editingId || "";
  const members = familyId
    ? Object.entries(all).filter(([id, config]) => pvProviderFamily(id, config) === familyId)
    : [];
  const primary = (familyId && all[familyId]) || (members[0] && members[0][1]) || {};
  pvDraft = {
    editingId: familyId || null,
    existingById: Object.fromEntries(members), // 保存时合并，保留 oauth / modelOverrides 等未暴露字段
    fields: {
      id: familyId,
      name: primary.name || "",
      baseUrl: primary.baseUrl || "",
      api: primary.api || "openai-completions",
      headersText:
        primary.headers && typeof primary.headers === "object"
          ? Object.entries(primary.headers).map(([k, v]) => `${k}: ${v}`).join("\n")
          : "",
      compatOff: !!(primary.compat && primary.compat.supportsDeveloperRole === false),
    },
    keys: pvLoadKeys(all, familyId, primary.apiKey || ""),
    models: Array.isArray(primary.models) ? JSON.parse(JSON.stringify(primary.models)) : [], // 深拷贝保真
  };
  pvBaseline = pvDraftSnapshot();
  renderProviderFormUI();
}

function renderProviderFormUI() {
  pmBaseline = null;
  const m = els.providersModal;
  const d = pvDraft;
  const f = d.fields;
  const isEdit = !!d.editingId;

  m.innerHTML =
    `<h3>${isEdit ? "编辑供应商" : "添加供应商"}</h3>` +
    `<div class="pv-form">` +
    `<div class="pv-grid-2">` +
    pvField("供应商 ID", `<input type="text" id="pv-id" placeholder="如 ollama / my-proxy" value="${escapeHtml(f.id)}" ${isEdit ? "disabled" : ""}>`) +
    pvField("显示名称（可选）", `<input type="text" id="pv-name" placeholder="如 本地 Ollama" value="${escapeHtml(f.name)}">`) +
    `</div>` +
    `<div class="pv-grid-2">` +
    pvField("Base URL", `<input type="text" id="pv-baseurl" placeholder="如 http://localhost:11434/v1" value="${escapeHtml(f.baseUrl)}">`) +
    renderPvApiField(f.api) +
    `</div>` +
    `<div class="pv-field"><div class="pm-head"><span class="pv-label">API Key${d.keys.length > 1 ? `（${d.keys.length}）` : ""}</span></div>` +
    `<div class="pv-keys" id="pv-keys"></div></div>` +
    `<div class="pm-head"><span class="pv-label">模型（${d.models.length}）</span>` +
    `<div class="pm-head-actions">` +
    `<button class="btn" id="pm-enrich" data-tip="补全价格、上下文、输出上限与思考配置" ${d.models.length ? "" : "disabled"}>智能补全</button>` +
    `<button class="btn" id="pm-discover" data-tip="从供应商接口获取可用模型">获取模型</button>` +
    `<button class="btn" id="pm-add">+ 添加模型</button>` +
    `</div></div>` +
    `<div class="pm-list" id="pm-list"></div>` +
    `<label class="pv-check"><input type="checkbox" id="pv-compat" ${f.compatOff ? "checked" : ""}> 兼容模式：不使用 developer 角色（不屏蔽已配置的思考强度映射）</label>` +
    `<details class="pv-advanced"${f.headersText ? " open" : ""}>` +
    `<summary>自定义请求头（可选）</summary>` +
    `<textarea id="pv-headers" rows="2" placeholder="每行一个 Key: Value，例如 x-secret: $MY_SECRET">${escapeHtml(f.headersText)}</textarea>` +
    `</details>` +
    `</div>` +
    `<div class="modal-buttons">` +
    `<button class="btn" id="pv-back">返回</button>` +
    `<button class="btn btn-send" id="pv-save">${isEdit ? "保存" : "添加"}</button>` +
    `</div>`;

  // 字段双向绑定到 draft（切换模型子表单不丢输入）
  const bind = (id, key, isCheck) => {
    const el = m.querySelector(id);
    el.addEventListener(isCheck ? "change" : "input", () => {
      f[key] = isCheck ? el.checked : el.value;
    });
  };
  bind("#pv-id", "id");
  bind("#pv-name", "name");
  bind("#pv-baseurl", "baseUrl");
  bind("#pv-headers", "headersText");
  bind("#pv-compat", "compatOff", true);
  bindPvApiSelect();

  renderPvKeys();
  renderPmList();
  m.querySelector("#pm-enrich").addEventListener("click", enrichDraftModels);
  m.querySelector("#pm-discover").addEventListener("click", discoverProviderModels);
  m.querySelector("#pm-add").addEventListener("click", () => renderModelForm(null));
  m.querySelector("#pv-back").addEventListener("click", async () => { if (await confirmProviderDraft()) renderProviderList(); });
  m.querySelector("#pv-save").addEventListener("click", () => saveProvider());
}

function renderPvKeys() {
  const list = els.providersModal.querySelector("#pv-keys");
  if (!list) return;
  const keys = pvDraft.keys;
  list.innerHTML = keys
    .map((key, index) => (
      `<div class="pv-key-row">` +
      `<input type="text" class="pv-key-value" data-i="${index}" placeholder="sk-... 或 $ENV_VAR" value="${escapeHtml(key.apiKey || "")}">` +
      (keys.length > 1 ? `<button class="btn pv-key-del" type="button" data-i="${index}">删除</button>` : "") +
      `</div>`
    ))
    .join("");
  list.querySelectorAll(".pv-key-value").forEach((input) => {
    input.addEventListener("input", () => {
      pvDraft.keys[Number(input.dataset.i)].apiKey = input.value;
    });
  });
  list.querySelectorAll(".pv-key-del").forEach((button) => {
    button.addEventListener("click", () => {
      if (pvDraft.keys.length <= 1) return;
      pvDraft.keys.splice(Number(button.dataset.i), 1);
      renderProviderFormUI();
    });
  });
}

/** 模型列表（供应商表单内） */
function renderPmList() {
  const list = els.providersModal.querySelector("#pm-list");
  if (!list) return;
  const models = pvDraft.models;
  if (!models.length) {
    list.innerHTML = '<div class="pm-empty">还没有模型，点击「+ 添加模型」。</div>';
    return;
  }
  list.innerHTML = models
    .map((md, i) => {
      const meta = modelMetaSummary(md);
      return (
        `<div class="pm-row">` +
        `<div class="pm-row-main">` +
        `<div class="pm-row-title">${escapeHtml(md.name || md.id || "（未命名）")}${modelBadges(md)}</div>` +
        `<div class="pm-row-sub">${escapeHtml(md.id || "")}${meta.length ? " · " + escapeHtml(meta.join(" · ")) : ""}</div>` +
        `</div>` +
        `<button class="btn pm-edit" data-i="${i}">编辑</button>` +
        `<button class="btn pm-del" data-i="${i}">删除</button>` +
        `</div>`
      );
    })
    .join("");
  list.querySelectorAll(".pm-edit").forEach((btn) =>
    btn.addEventListener("click", () => renderModelForm(Number(btn.dataset.i)))
  );
  list.querySelectorAll(".pm-del").forEach((btn) =>
    btn.addEventListener("click", async () => {
      const md = pvDraft.models[Number(btn.dataset.i)];
      const ok = await confirmDialog({
        title: "删除模型",
        message: `确定从该供应商删除模型「${md.name || md.id}」吗？`,
        okText: "删除",
        danger: true,
      });
      if (!ok) return;
      pvDraft.models.splice(Number(btn.dataset.i), 1);
      renderProviderFormUI();
    })
  );
}

async function enrichDraftModels() {
  const button = els.providersModal.querySelector("#pm-enrich");
  if (!button || !pvDraft.models.length) return;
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
  if (!res || !res.ok) {
    button.disabled = false;
    button.textContent = "智能补全";
    showErrorToast((res && res.error) || "模型配置补全失败", res && res.detail);
    return;
  }
  pvDraft.models = res.models;
  renderProviderFormUI();
  if (!res.enrichedCount && res.catalogWarning) toast(`未补全任何配置（${res.catalogWarning}）`, "warning");
  else toast(res.enrichedCount ? `已自动补全 ${res.enrichedCount} 项模型配置` : "现有模型配置已完整", "info");
}

async function discoverProviderModels() {
  const button = els.providersModal.querySelector("#pm-discover");
  let config;
  try {
    config = providerAutomationConfig();
    if (!config.baseUrl) throw new Error("请先填写 Base URL");
  } catch (error) {
    toast(error.message, "warning");
    return;
  }
  button.disabled = true;
  button.textContent = "获取中…";
  const res = await api.discoverProviderModels(config);
  if (!res || !res.ok) {
    button.disabled = false;
    button.textContent = "获取模型";
    showErrorToast((res && res.error) || "获取模型失败", res && res.detail);
    return;
  }
  const discoveredById = new Map(res.models.map((model) => [model.id, model]));
  pvDraft.models = pvDraft.models.map((model) => ({ ...(discoveredById.get(model.id) || {}), ...model }));
  const existingIds = new Set(pvDraft.models.map((model) => model.id));
  const newModels = res.models.filter((model) => !existingIds.has(model.id));
  if (!newModels.length) {
    renderProviderFormUI();
    toast(`已同步 ${res.discoveredCount} 个模型，当前列表已是最新`, "info");
    return;
  }
  pvDiscovery = {
    models: newModels,
    selected: new Set(newModels.map((model) => model.id)),
    discoveredCount: res.discoveredCount,
    query: "",
  };
  renderModelDiscovery();
}

function renderModelDiscovery() {
  const m = els.providersModal;
  const discovery = pvDiscovery;
  m.innerHTML =
    `<h3>选择模型</h3>` +
    `<div class="modal-message">发现 ${discovery.discoveredCount} 个模型 · ${discovery.models.length} 个尚未添加</div>` +
    `<div class="pmd-toolbar">` +
    `<input type="text" id="pmd-search" placeholder="搜索模型 ID 或名称">` +
    `<button class="btn" id="pmd-toggle">清空</button>` +
    `</div>` +
    `<div class="pmd-list" id="pmd-list"></div>` +
    `<div class="modal-buttons">` +
    `<button class="btn" id="pmd-cancel">取消</button>` +
    `<button class="btn btn-send" id="pmd-apply"></button>` +
    `</div>`;
  const search = m.querySelector("#pmd-search");
  search.addEventListener("input", () => {
    discovery.query = search.value.trim().toLowerCase();
    renderModelDiscoveryRows();
  });
  m.querySelector("#pmd-toggle").addEventListener("click", toggleVisibleDiscoveryModels);
  m.querySelector("#pmd-cancel").addEventListener("click", renderProviderFormUI);
  m.querySelector("#pmd-apply").addEventListener("click", applyDiscoveredModels);
  renderModelDiscoveryRows();
  search.focus();
}

function visibleDiscoveryModels() {
  const query = pvDiscovery.query;
  return pvDiscovery.models.filter((model) => {
    if (!query) return true;
    return model.id.toLowerCase().includes(query) || String(model.name || "").toLowerCase().includes(query);
  });
}

function renderModelDiscoveryRows() {
  const list = els.providersModal.querySelector("#pmd-list");
  if (!list) return;
  const matches = visibleDiscoveryModels();
  const visible = matches.slice(0, 300);
  list.innerHTML = visible.length
    ? visible.map((model) => {
      const index = pvDiscovery.models.indexOf(model);
      const meta = modelMetaSummary(model);
      return (
        `<label class="pmd-row">` +
        `<input type="checkbox" data-i="${index}" ${pvDiscovery.selected.has(model.id) ? "checked" : ""}>` +
        `<span class="pmd-row-main">` +
        `<span class="pmd-row-title">${escapeHtml(model.name || model.id)}${modelBadges(model)}</span>` +
        `<span class="pmd-row-sub">${escapeHtml(model.id)}${meta.length ? " · " + escapeHtml(meta.join(" · ")) : ""}</span>` +
        `</span></label>`
      );
    }).join("") +
      (matches.length > visible.length ? `<div class="pmd-limit">仅显示前 ${visible.length} 个结果，请缩小搜索范围</div>` : "")
    : `<div class="pm-empty">没有匹配的模型</div>`;
  list.querySelectorAll('input[type="checkbox"]').forEach((input) => {
    input.addEventListener("change", () => {
      const model = pvDiscovery.models[Number(input.dataset.i)];
      if (input.checked) pvDiscovery.selected.add(model.id);
      else pvDiscovery.selected.delete(model.id);
      updateDiscoveryActions();
    });
  });
  updateDiscoveryActions();
}

function updateDiscoveryActions() {
  const visible = visibleDiscoveryModels();
  const allVisible = visible.length > 0 && visible.every((model) => pvDiscovery.selected.has(model.id));
  const toggle = els.providersModal.querySelector("#pmd-toggle");
  const apply = els.providersModal.querySelector("#pmd-apply");
  if (toggle) toggle.textContent = allVisible ? "清空" : "全选";
  if (apply) {
    apply.textContent = `添加 ${pvDiscovery.selected.size} 个模型`;
    apply.disabled = pvDiscovery.selected.size === 0;
  }
}

function toggleVisibleDiscoveryModels() {
  const visible = visibleDiscoveryModels();
  const shouldSelect = !visible.length || !visible.every((model) => pvDiscovery.selected.has(model.id));
  for (const model of visible) {
    if (shouldSelect) pvDiscovery.selected.add(model.id);
    else pvDiscovery.selected.delete(model.id);
  }
  renderModelDiscoveryRows();
}

function applyDiscoveredModels() {
  const selected = pvDiscovery.models.filter((model) => pvDiscovery.selected.has(model.id));
  pvDraft.models.push(...selected);
  pvDiscovery = null;
  renderProviderFormUI();
  toast(`已添加 ${selected.length} 个模型并自动补全配置`, "info");
}

/** 模型编辑子表单：思考 / 图片 / 上下文 / 思考强度映射 / 价格，全部图形化 */
function renderModelForm(index) {
  const m = els.providersModal;
  const isEdit = index != null;
  // 以原模型为底（保留 api/baseUrl/headers/compat 等未暴露字段），编辑字段在提交时覆盖
  const md = isEdit ? JSON.parse(JSON.stringify(pvDraft.models[index])) : { id: "" };
  const tlm = md.thinkingLevelMap && typeof md.thinkingLevelMap === "object" ? md.thinkingLevelMap : {};
  const cost = md.cost && typeof md.cost === "object" ? md.cost : {};
  const offPeakCost = cost.offPeak && typeof cost.offPeak === "object" ? cost.offPeak : {};
  const hasPeakPricing = !!(cost.offPeak || cost.peakHours || cost.tz);
  const hasImage = Array.isArray(md.input) && md.input.includes("image");
  const hasImageGeneration = md.imageGeneration === true || /(?:gpt-image|dall-e|imagen|stable-diffusion|flux)/i.test(String(md.id || ""));

  m.innerHTML =
    `<div class="pm-form-head">` +
    `<h3>${isEdit ? "编辑模型" : "添加模型"}</h3>` +
    `<button class="btn" id="pm-autofill" data-tip="自动填写价格、上下文、图片与思考配置">自动填写</button>` +
    `</div>` +
    `<div class="pv-form">` +
    `<div class="pv-grid-2">` +
    pvField("模型 ID", `<input type="text" id="pm-id" placeholder="如 gpt-5.6-sol / llama3.1:8b" value="${escapeHtml(md.id || "")}">`) +
    pvField("显示名称（可选）", `<input type="text" id="pm-name" placeholder="默认与 ID 相同" value="${escapeHtml(md.name || "")}">`) +
    `</div>` +
    `<div class="pm-checks">` +
    `<label class="pv-check"><input type="checkbox" id="pm-reasoning" ${md.reasoning ? "checked" : ""}> 支持思考（reasoning）</label>` +
    `<label class="pv-check"><input type="checkbox" id="pm-image" ${hasImage ? "checked" : ""}> 支持图片输入</label>` +
    `<label class="pv-check"><input type="checkbox" id="pm-image-generation" ${hasImageGeneration ? "checked" : ""}> 支持生图</label>` +
    `</div>` +
    `<div class="pv-grid-2">` +
    pvField("上下文窗口（tokens，支持 258k / 1m 简写）", `<input type="text" id="pm-ctx" placeholder="如 258000 或 258k" value="${md.contextWindow || ""}">`) +
    pvField("最大输出（tokens）", `<input type="text" id="pm-maxout" placeholder="如 8192 或 100k" value="${md.maxTokens || ""}">`) +
    `</div>` +
    `<div class="pm-section">` +
    `<div class="pm-section-title">价格（USD / 百万 tokens）</div>` +
    `<div class="pm-section-hint">用于会话成本统计；全部留空则不记录价格。开启分时定价后，上方为高峰价，其余时段按低谷价计费。</div>` +
    `<div class="pm-cost-grid">` +
    `<label class="pm-cost-field"><span>输入</span><input type="text" id="pm-cost-input" placeholder="0" value="${cost.input ?? ""}"></label>` +
    `<label class="pm-cost-field"><span>输出</span><input type="text" id="pm-cost-output" placeholder="0" value="${cost.output ?? ""}"></label>` +
    `<label class="pm-cost-field"><span>缓存读取</span><input type="text" id="pm-cost-cacheread" placeholder="0" value="${cost.cacheRead ?? ""}"></label>` +
    `<label class="pm-cost-field"><span>缓存写入</span><input type="text" id="pm-cost-cachewrite" placeholder="0" value="${cost.cacheWrite ?? ""}"></label>` +
    `</div>` +
    `<label class="pv-check" style="margin-top:8px"><input type="checkbox" id="pm-cost-peak-enabled" ${hasPeakPricing ? "checked" : ""}> 高峰/低谷分时定价</label>` +
    `<div id="pm-cost-peak-fields" ${hasPeakPricing ? "" : "style=\"display:none\""}>` +
    `<div class="pm-cost-grid">` +
    `<label class="pm-cost-field"><span>低谷输入</span><input type="text" id="pm-cost-offpeak-input" placeholder="0" value="${offPeakCost.input ?? ""}"></label>` +
    `<label class="pm-cost-field"><span>低谷输出</span><input type="text" id="pm-cost-offpeak-output" placeholder="0" value="${offPeakCost.output ?? ""}"></label>` +
    `<label class="pm-cost-field"><span>低谷缓存读取</span><input type="text" id="pm-cost-offpeak-cacheread" placeholder="0" value="${offPeakCost.cacheRead ?? ""}"></label>` +
    `<label class="pm-cost-field"><span>低谷缓存写入</span><input type="text" id="pm-cost-offpeak-cachewrite" placeholder="0" value="${offPeakCost.cacheWrite ?? ""}"></label>` +
    `</div>` +
    `<div class="pv-grid-2" style="margin-top:8px">` +
    pvField("高峰时段", `<input type="text" id="pm-cost-peakhours" placeholder="如 Mon-Fri 9:00-12:00,14:00-18:00" value="${escapeHtml(cost.peakHours || "")}">`) +
    pvField("时段时区", `<input type="text" id="pm-cost-tz" placeholder="IANA 名，如 Asia/Shanghai（默认本机）" value="${escapeHtml(cost.tz || "")}">`) +
    `</div>` +
    `</div>` +
    `</div>` +
    `<div class="pm-section" id="pm-tlm-section" ${md.reasoning ? "" : "style=\"opacity:0.45;pointer-events:none\""}>` +
    `<div class="pm-section-title">思考强度映射（thinkingLevelMap）</div>` +
    `<div class="pm-section-hint">把 pi 的思考级别映射为发送给该供应商的实际值（如供应商只认 <span class="mono">max</span>，就给 max 级填 <span class="mono">max</span>）。显式映射优先于禁用 reasoning_effort 的兼容设置。留空 = 不映射；填 <span class="mono">null</span> = 显式关闭该级别。</div>` +
    `<div class="pm-tlm-grid">` +
    PV_THINKING_LEVELS.map(
      (lv) =>
        `<label class="pm-tlm-field"><span>${PV_LEVEL_LABEL[lv]}</span>` +
        `<input type="text" class="pm-tlm-input" data-level="${lv}" placeholder="默认" value="${tlm[lv] === null ? "null" : escapeHtml(tlm[lv] ?? "")}"></label>`
    ).join("") +
    `</div></div>` +
    '<details class="pm-section"><summary>高级配置 · 图片限制、缓存生命周期、采样与兼容</summary>' +
    ["inputLimits", "promptCache", "samplingParams", "compat"].map((key) => `<label class="pv-field">${key}（JSON 对象）<textarea id="pm-advanced-${key}" spellcheck="false">${escapeHtml(md[key] ? JSON.stringify(md[key], null, 2) : "")}</textarea></label>`).join("") + '</details>' +
    `</div>` +
    `<div class="modal-buttons">` +
    `<button class="btn" id="pm-cancel">取消</button>` +
    `<button class="btn btn-send" id="pm-done">${isEdit ? "保存模型" : "添加模型"}</button>` +
    `</div>`;

  m.querySelector("#pm-autofill").addEventListener("click", autofillModelForm);

  // 分时定价开关：关闭时隐藏低谷价与时段字段（保存时删除对应配置）
  m.querySelector("#pm-cost-peak-enabled").addEventListener("change", (e) => {
    m.querySelector("#pm-cost-peak-fields").style.display = e.target.checked ? "" : "none";
  });

  // 勾选「支持思考」时才可编辑思考强度映射
  m.querySelector("#pm-reasoning").addEventListener("change", (e) => {
    const sec = m.querySelector("#pm-tlm-section");
    sec.style.opacity = e.target.checked ? "" : "0.45";
    sec.style.pointerEvents = e.target.checked ? "" : "none";
  });

  pmBaseline = pmFormSnapshot();
  m.querySelector("#pm-cancel").addEventListener("click", async () => {
    if (pmBaseline !== pmFormSnapshot() && !await confirmDialog({ title: "未保存的模型设置", message: "模型设置尚未保存，确定放弃修改？", okText: "放弃修改", danger: true })) return;
    renderProviderFormUI();
  });
  const focusField = (selector) => {
    const field = m.querySelector(selector);
    if (!field) return;
    let parent = field.parentElement;
    while (parent && parent !== m) {
      if (parent.tagName === "DETAILS") parent.open = true;
      parent = parent.parentElement;
    }
    field.focus();
    field.scrollIntoView({ block: "center", behavior: "smooth" });
  };
  m.querySelector("#pm-done").addEventListener("click", () => {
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
      focusField("#pm-cost-in");
      return;
    }

    md.id = id;
    const advanced = {};
    let badAdvancedKey = "";
    try {
      for (const key of ["inputLimits", "promptCache", "samplingParams", "compat"]) {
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
    for (const key of ["inputLimits", "promptCache", "samplingParams", "compat"]) {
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

    // 价格：任一非空 → 写 cost（缺省 0）；全空 → 删除
    if (costResult.cost) md.cost = costResult.cost;
    else delete md.cost;

    // 思考强度映射：仅保留有值级别；"null" → null（显式关闭）
    if (md.reasoning) {
      const map = {};
      m.querySelectorAll(".pm-tlm-input").forEach((input) => {
        const v = input.value.trim();
        if (!v) return;
        map[input.dataset.level] = /^null$/i.test(v) ? null : v;
      });
      if (Object.keys(map).length) md.thinkingLevelMap = map;
      else delete md.thinkingLevelMap;
    } else {
      delete md.thinkingLevelMap;
    }

    if (isEdit) pvDraft.models[index] = md;
    else pvDraft.models.push(md);
    renderProviderFormUI();
  });
}

async function autofillModelForm() {
  const m = els.providersModal;
  const id = m.querySelector("#pm-id").value.trim();
  if (!id) {
    toast("请先填写模型 ID", "warning");
    return;
  }
  let config;
  try {
    config = providerAutomationConfig();
  } catch (error) {
    toast(error.message, "warning");
    return;
  }
  const button = m.querySelector("#pm-autofill");
  button.disabled = true;
  button.textContent = "填写中…";
  const res = await api.enrichProviderModels(config, [{ id }], { overwrite: true });
  if (!res || !res.ok) {
    button.disabled = false;
    button.textContent = "自动填写";
    showErrorToast((res && res.error) || "自动填写失败", res && res.detail);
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
  button.disabled = false;
  button.textContent = "自动填写";
  const match = Array.isArray(res.matches) ? res.matches[0] : null;
  if (!res.enrichedCount) {
    toast(res.catalogWarning ? `未找到该模型的元数据（${res.catalogWarning}）` : "未找到该模型的元数据", "warning");
    return;
  }
  const origin = match
    ? `（来源：${match.source === "models.dev" ? "models.dev" : "内置模型库"} · ${match.provider}${match.id !== id ? ` / ${match.id}` : ""}）`
    : "";
  toast(`已自动填写 ${res.enrichedCount} 项配置${origin}`, "info");
}

async function saveProvider() {
  const m = els.providersModal;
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
  if (!baseUrl) {
    toast("请填写 Base URL", "warning");
    return;
  }
  if (!models.length) {
    toast("至少添加一个模型", "warning");
    return;
  }
  const keys = pvNormalizeKeys(id, d.keys);
  if (!keys.length) {
    toast("至少保留一个 API Key", "warning");
    return;
  }
  const headers = {};
  for (const raw of f.headersText.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    const i = line.indexOf(":");
    if (i <= 0) {
      toast(`请求头格式错误：${line}`, "warning");
      return;
    }
    headers[line.slice(0, i).trim()] = line.slice(i + 1).trim();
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

  m.querySelector("#pv-save").disabled = true;
  const res = await api.saveProviderFamily(id, members);
  if (!res || !res.ok) {
    m.querySelector("#pv-save").disabled = false;
    showErrorToast((res && res.error) || "保存失败", res && res.detail);
    return;
  }
  pvDraft = null;
  applyModelsChangeResult(res, `已保存供应商「${name || id}」`);
}

async function deleteProvider(id) {
  const ok = await confirmDialog({
    title: "删除供应商",
    message: `确定从 models.json 删除「${id}」及其全部 Key 与模型吗？`,
    okText: "删除",
    danger: true,
  });
  if (!ok) return;
  const res = await api.deleteProvider(id);
  if (!res || !res.ok) {
    toast((res && res.error) || "删除失败", "error");
    return;
  }
  applyModelsChangeResult(res, `已删除供应商「${id}」`);
}

/** 保存/删除后统一处理：热重启返回的 bundle 直接应用 + 刷新模型选择器 */
function applyModelsChangeResult(res, msg) {
  if (res.bundle) {
    applyConnectData(res.bundle);
    toast(`${msg}，pi 已热重启`, "info", 3500);
  } else {
    toast(`${msg}；运行中的会话结束后生效，新会话立即生效`, "info", 4500);
  }
  rebuildModelPicker();
  refreshCodexStatus();
  renderProviderList();
}

// 懒加载入口显式注册，避免代理函数在不同 Chromium 全局环境下无法被替换。
window.openProviderManager = openProviderManager;
