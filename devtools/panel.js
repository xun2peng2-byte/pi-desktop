"use strict";

(() => {
  const api = window.piDevtools;
  if (!api) return;
  if (!document.body.hasAttribute("data-workbench-window")) {
    if (document.getElementById("dev-workbench-button")) return;
    const css = document.createElement("link");
    css.rel = "stylesheet"; css.href = new URL("panel.css", document.currentScript.src).href;
    document.head.append(css);
    const button = document.createElement("button");
    button.id = "dev-workbench-button"; button.className = "icon-btn dw-entry"; button.textContent = "DEV";
    button.title = "开发者工作台 · Ctrl+Shift+F12"; button.setAttribute("aria-label", "在独立窗口打开开发者工作台");
    button.onclick = () => api.open().catch((e) => console.error("工作台打开失败", e));
    document.querySelector(".wtabs-right")?.prepend(button);
    document.addEventListener("keydown", (e) => {
      if (e.ctrlKey && e.shiftKey && e.code === "F12") { e.preventDefault(); button.click(); }
    });
    return;
  }

  document.body.dataset.platform = api.platform || "win32";
  const panel = document.getElementById("dev-workbench");
  const $ = (id) => document.getElementById(id);
  const request = (action, input) => api.request(action, input);
  const storage = {
    get(key, fallback) { try { return JSON.parse(localStorage.getItem("pi-workbench:" + key)) ?? fallback; } catch { return fallback; } },
    set(key, value) { try { localStorage.setItem("pi-workbench:" + key, JSON.stringify(value)); } catch { /* storage may be disabled */ } },
  };
  const stateNames = { planning: "生成提案中", awaiting_approval: "等待批准", running: "执行中", cancelling: "取消中",
    cancelled: "已取消", interrupted: "已中断", failed: "失败", succeeded: "完成", pending: "待执行", passed: "通过" };
  const stepNames = { lint: "静态检查", test: "单元测试", build: "构建", pack: "打包 ZIP" };
  const toolLabels = {
    seep_status: "环境状态", seep_ida_status: "IDA 连接状态", seep_r2_info: "二进制信息",
    seep_r2_strings: "提取字符串", seep_r2_functions: "函数与符号", seep_r2_disasm: "反汇编",
    seep_r2_decompile: "反编译", seep_r2_xrefs: "交叉引用", seep_r2_diff: "二进制对比",
    seep_r2_asm: "汇编与反汇编", seep_r2_cmd: "Radare2 命令", seep_apk_info: "APK 信息",
    seep_apk_decompile: "APK 反编译", seep_apk_unpack: "APK 解包", seep_apk_smali_search: "Smali 检索",
    seep_apk_gen_hook: "生成 Hook", seep_kb_search: "知识库检索", seep_kb_read: "读取文档",
    seep_kb_checklist: "研究检查清单", seep_kb_payloads: "测试模板", seep_task_init: "初始化任务",
    seep_auto_triage: "样本识别", seep_gen_security_report: "生成研究报告",
  };
  const fieldLabels = { file_path: "文件路径", binary_path: "样本文件", apk_path: "APK 文件", path: "路径",
    query: "关键词", filter_text: "筛选文本", all_sections: "包含全部节", limit: "返回条数", offset: "偏移",
    address: "地址", output_mode: "输出格式", category: "分类", topic: "主题", command: "命令", output_dir: "输出目录" };
  let runs = [], selected = null, profileHash = null, active = false, requesting = false;
  let currentView = "pipeline", seepTab = "tools", seepStatus = null;
  let seepTools = [], selectedTool = null, toolsLoading = false, toolsAttempted = false, settingsBusy = false;
  let toolRunning = null, runningTimer = null, kbQueryToken = 0, kbReadToken = 0, currentDocument = "", kbSource = false;
  const toolDrafts = new Map(), toolResults = new Map();
  const taskDraft = storage.get("task-draft", {});

  function element(tag, className, text) {
    const el = document.createElement(tag);
    if (className) el.className = className;
    if (text !== undefined) el.textContent = text;
    return el;
  }
  function error(message = "") {
    $("dw-error").textContent = message;
    $("dw-error-box").hidden = !message || $("dw-settings").open;
    $("dw-settings-status").textContent = $("dw-settings").open ? message : "";
  }
  function status(message = "就绪") { $("dw-operation-status").textContent = message; }
  function saveTaskDraft() {
    storage.set("task-draft", { prompt: $("dw-prompt").value, paths: $("dw-paths").value, pack: $("dw-pack").checked,
      model: $("dw-model").value || taskDraft.model || "" });
  }
  function view(name) {
    if (!["pipeline", "seep", "research", "history"].includes(name)) name = "pipeline";
    currentView = name;
    panel.querySelectorAll("[data-page]").forEach((el) => { el.hidden = el.dataset.page !== name; });
    panel.querySelectorAll("[data-view]").forEach((el) => {
      if (el.dataset.view === name) el.setAttribute("aria-current", "page"); else el.removeAttribute("aria-current");
    });
    $("dw-shortcut-hint").textContent = name === "seep" ? "Ctrl K 搜索 · Ctrl Enter 运行" : "Alt 1–4 切换模块";
    storage.set("view", name);
    if (name === "seep" && seepStatus?.installed && !toolsAttempted && seepTab === "tools") loadTools();
  }
  function setSeepTab(name) {
    seepTab = name === "knowledge" ? "knowledge" : "tools";
    $("dw-seep-tools-page").hidden = seepTab !== "tools";
    $("dw-seep-knowledge-page").hidden = seepTab !== "knowledge";
    panel.querySelectorAll("[data-seep-tab]").forEach((el) => {
      const selected = el.dataset.seepTab === seepTab;
      el.setAttribute("aria-selected", String(selected)); el.tabIndex = selected ? 0 : -1;
    });
    storage.set("seep-tab", seepTab);
    if (currentView === "seep" && seepTab === "tools" && seepStatus?.installed && !toolsAttempted) loadTools();
  }
  function controls() {
    $("dw-generate").disabled = active || requesting;
    $("dw-checks").disabled = active || requesting;
    $("dw-approve").hidden = selected?.state !== "awaiting_approval";
    $("dw-cancel").hidden = !selected || !["planning", "awaiting_approval", "running", "cancelling"].includes(selected.state);
    $("dw-restore").hidden = !selected?.applied || !!selected.restoredAt || active;
    $("dw-approve").disabled = requesting;
    $("dw-cancel").disabled = selected?.state === "cancelling";
  }
  function showRun(run) {
    selected = run;
    $("dw-run").hidden = !run; $("dw-run-empty").hidden = !!run;
    if (!run) return;
    $("dw-run-title").textContent = "任务 " + run.id.slice(0, 8);
    $("dw-run-state").textContent = stateNames[run.state] || run.state;
    $("dw-run-state").dataset.state = run.state;
    $("dw-summary").textContent = run.summary || "正在生成提案…";
    $("dw-run-error").textContent = run.error || "";
    $("dw-stages").replaceChildren(...run.steps.map((step) => {
      const el = element("div", "", stepNames[step.name] + " · " + (stateNames[step.state] || step.state));
      el.dataset.state = step.state; return el;
    }));
    if ($("dw-changes").dataset.run !== run.id || $("dw-changes").dataset.count !== String(run.changes?.length)) {
      $("dw-changes").dataset.run = run.id; $("dw-changes").dataset.count = String(run.changes?.length);
      $("dw-changes").replaceChildren(...(run.changes || []).map((change) => {
        const detail = element("details");
        detail.append(element("summary", "", change.path + " · 审阅修改"),
          element("pre", "", "修改前（" + (change.hash || "新文件") + "）\n" + (change.content ?? "不存在")),
          element("pre", "", "修改后\n" + change.after));
        return detail;
      }));
    }
    $("dw-output").textContent = run.steps.map((s) => "[" + stepNames[s.name] + "] " + stateNames[s.state]
      + (s.artifactDir ? "\n产物/完整日志：" + s.artifactDir : "") + "\n" + (s.output || s.error || "")).join("\n\n");
    controls();
  }
  function renderHistory() {
    const query = $("dw-history-filter").value.trim().toLowerCase();
    const filtered = runs.filter((run) => [run.prompt, run.id, stateNames[run.state]].join(" ").toLowerCase().includes(query));
    $("dw-history-count").textContent = runs.length + " 条记录";
    $("dw-history").replaceChildren();
    if (!filtered.length) { $("dw-history").append(element("p", "dw-list-empty", query ? "没有匹配的任务。" : "暂无执行记录。")); return; }
    for (const run of filtered) {
      const row = element("button", "dw-history-row"); row.type = "button";
      const title = element("span", "dw-history-title", run.prompt?.slice(0, 100) || "验证当前源码");
      title.title = run.prompt || "验证当前源码";
      const badge = element("span", "dw-status", stateNames[run.state] || run.state); badge.dataset.state = run.state;
      row.append(title, element("time", "", new Date(run.startedAt).toLocaleString()), badge);
      row.onclick = () => act(async () => { showRun(await request("run", run.id)); view("pipeline"); });
      $("dw-history").append(row);
    }
  }
  function renderProfiles(profiles) {
    $("dw-profile-count").textContent = profiles.length + " 个样本";
    $("dw-profiles").replaceChildren();
    if (!profiles.length) { $("dw-profiles").append(element("p", "dw-list-empty", "暂无样本。选择本地 EXE 或 DLL，采集文件指纹。")); return; }
    for (const profile of profiles) {
      const detail = element("details", "dw-profile");
      detail.append(element("summary", "", profile.name + " · " + profile.sha256.slice(0, 16)), element("pre", "", JSON.stringify(profile, null, 2)));
      const use = element("button", "", "加入研发需求");
      use.onclick = () => {
        profileHash = profile.sha256; view("pipeline");
        $("dw-prompt").value = "基于 " + profile.name + " 静态 Profile，" + $("dw-prompt").value;
        saveTaskDraft(); $("dw-prompt").focus();
      };
      detail.append(use); $("dw-profiles").append(detail);
    }
  }
  function renderSeep(value) {
    if (seepStatus && (value.root !== seepStatus.root || value.python !== seepStatus.python)) {
      seepTools = []; selectedTool = null; toolsAttempted = false; toolDrafts.clear(); toolResults.clear();
      renderToolList(); selectTool(null);
      ++kbQueryToken; ++kbReadToken; currentDocument = "";
      $("dw-kb-results").replaceChildren(element("p", "dw-list-empty", "输入关键词检索本地资料。"));
      $("dw-kb-document").hidden = true; $("dw-kb-empty").hidden = false; $("dw-kb-count").textContent = "本地知识库";
    }
    seepStatus = value;
    $("dw-seep-state").textContent = value.installed ? "项目已就绪" : "未配置项目";
    $("dw-seep-state").dataset.state = value.installed ? "succeeded" : "pending";
    $("dw-seep-root").textContent = value.root; $("dw-seep-root").title = value.root;
    $("dw-seep-python").textContent = value.python; $("dw-seep-python").title = value.python;
    $("dw-seep-revision").textContent = value.installed ? "版本 " + (value.revision || "本地副本") : "项目还未获取。";
    $("dw-seep-clone").hidden = value.installed;
    $("dw-kb-search").disabled = !value.kbAvailable;
    if (!selectedTool && !toolsLoading) {
      $("dw-tool-empty-title").textContent = value.installed ? "选择工具开始工作" : "连接 Seep 工具";
      $("dw-tool-empty-message").textContent = value.installed ? "加载工具列表后，可填写参数并查看运行结果。" : "在连接设置中选择项目和 Python 环境。";
      $("dw-tool-empty-action").textContent = value.installed ? "加载工具" : "打开连接设置";
    }
    toolControls();
  }
  async function refresh() {
    const data = await request("status");
    $("dw-root").textContent = data.root; $("dw-root").title = data.root;
    $("dw-project-name").textContent = data.root.split(/[\\/]/).filter(Boolean).pop();
    runs = data.runs;
    active = runs.some((run) => ["planning", "awaiting_approval", "running", "cancelling"].includes(run.state));
    if (runs.length) showRun(await request("run", selected && runs.some((run) => run.id === selected.id) ? selected.id : runs[0].id));
    renderHistory(); renderProfiles(data.profiles); renderSeep(data.seep); controls();
  }
  async function act(fn, message = "处理中…") {
    if (requesting) return;
    requesting = true; error(); status(message); controls();
    try { await fn(); status(); } catch (e) { error(e.message || String(e)); status("操作失败"); }
    finally { requesting = false; controls(); }
  }
  async function start(mode) {
    const [provider, model] = $("dw-model").value ? JSON.parse($("dw-model").value) : ["", ""];
    if (mode === "ai") {
      if (!$("dw-prompt").value.trim()) { $("dw-prompt").focus(); throw new Error("请填写研发需求。"); }
      if (!$("dw-paths").value.trim()) { $("dw-paths").focus(); throw new Error("请列出允许读取和修改的源码文件。"); }
      if (!model) throw new Error("请先加载并选择模型。");
    }
    saveTaskDraft();
    const run = await request("start", { mode, provider, model, pack: $("dw-pack").checked, prompt: $("dw-prompt").value,
      paths: $("dw-paths").value.split(/\r?\n/).map((s) => s.trim()).filter(Boolean), profileHash });
    if (run) { active = true; showRun(run); }
    await refresh();
  }
  async function loadModels() {
    const button = $("dw-model-refresh"); button.disabled = true; button.classList.add("is-loading");
    try {
      const chosen = $("dw-model").value || taskDraft.model;
      const models = await request("models");
      $("dw-model").replaceChildren(...models.map((m) => {
        const option = element("option", "", m.provider + " / " + (m.name || m.id));
        option.value = JSON.stringify([m.provider, m.id]); return option;
      }));
      if (chosen && Array.from($("dw-model").options).some((o) => o.value === chosen)) $("dw-model").value = chosen;
      if (!models.length) { const option = element("option", "", "请先配置供应商模型"); option.value = ""; $("dw-model").append(option); }
    } finally { button.disabled = false; button.classList.remove("is-loading"); }
  }
  function toolGroup(name) {
    if (name.startsWith("seep_r2_")) return "二进制";
    if (name.startsWith("seep_apk_")) return "Android";
    if (name.startsWith("seep_kb_")) return "知识库";
    return name.includes("status") ? "环境" : "任务";
  }
  function renderToolList() {
    const query = $("dw-tool-filter").value.trim().toLowerCase();
    const filtered = seepTools.filter((tool) => [tool.name, toolLabels[tool.name], tool.description].join(" ").toLowerCase().includes(query));
    $("dw-tool-count").textContent = query ? filtered.length + " / " + seepTools.length : String(seepTools.length);
    $("dw-tool-list").replaceChildren();
    if (!filtered.length) {
      $("dw-tool-list").append(element("p", "dw-list-empty", toolsLoading ? "正在加载工具…" : query ? "没有匹配的工具。" : "加载工具后显示在这里。"));
      return;
    }
    for (const group of ["环境", "二进制", "Android", "知识库", "任务"]) {
      const items = filtered.filter((tool) => toolGroup(tool.name) === group);
      if (!items.length) continue;
      $("dw-tool-list").append(element("h3", "dw-tool-group", group));
      for (const tool of items) {
        const row = element("button", "dw-tool-row"); row.type = "button"; row.dataset.tool = tool.name;
        row.setAttribute("aria-pressed", String(tool.name === selectedTool?.name));
        row.append(element("span", "", toolLabels[tool.name] || tool.name), element("code", "", tool.name.replace(/^seep_/, "")));
        row.onclick = () => selectTool(tool);
        $("dw-tool-list").append(row);
      }
    }
  }
  function fieldSchema(schema) {
    const variant = (schema.anyOf || schema.oneOf || []).find((item) => item.type !== "null");
    return { ...schema, ...variant, type: variant?.type || (Array.isArray(schema.type) ? schema.type.find((t) => t !== "null") : schema.type) || "string" };
  }
  function fieldValue(value) { return value === undefined || value === null ? "" : typeof value === "object" ? JSON.stringify(value, null, 2) : String(value); }
  function draftFor(tool) {
    if (!toolDrafts.has(tool.name)) toolDrafts.set(tool.name, { mode: "form", raw: "{}", extra: {},
      fields: Object.fromEntries(Object.entries(tool.inputSchema?.properties || {}).map(([key, spec]) => [key, fieldValue(spec.default)])) });
    return toolDrafts.get(tool.name);
  }
  function selectTool(tool) {
    selectedTool = tool;
    const workspace = panel.querySelector(".dw-tool-workspace");
    workspace.classList.remove("dw-output-expanded");
    workspace.dataset.noParams = String(!!tool && !Object.keys(tool.inputSchema?.properties || {}).length);
    $("dw-output-expand").setAttribute("aria-pressed", "false");
    $("dw-output-expand").setAttribute("aria-label", "展开输出");
    $("dw-output-expand").title = "展开输出";
    $("dw-tool-empty").hidden = !!tool; $("dw-tool-detail").hidden = !tool;
    panel.querySelectorAll("[data-tool]").forEach((row) => row.setAttribute("aria-pressed", String(row.dataset.tool === tool?.name)));
    $("dw-tool-validation").hidden = true;
    if (tool) {
      storage.set("selected-tool", tool.name);
      $("dw-tool-title").textContent = toolLabels[tool.name] || tool.name;
      $("dw-tool-name").textContent = tool.name;
      $("dw-tool-description").textContent = (tool.description || "").split(/\n\s*(?:Args|Arguments|参数)\s*:/)[0].trim();
      renderFields(tool); renderArgMode(); renderOutput();
    } else renderOutput();
    toolControls();
  }
  function renderFields(tool) {
    const draft = draftFor(tool), properties = tool.inputSchema?.properties || {}, required = tool.inputSchema?.required || [];
    $("dw-tool-fields").replaceChildren();
    if (!Object.keys(properties).length) { $("dw-tool-fields").append(element("p", "dw-no-params", "此工具无需参数，可直接运行。")); return; }
    for (const [key, rawSpec] of Object.entries(properties)) {
      const spec = fieldSchema(rawSpec), row = element("div", "dw-field"), label = element("label");
      label.htmlFor = "dw-field-" + key;
      label.append(element("span", "", fieldLabels[key] || spec.title || key));
      if (required.includes(key)) label.append(element("span", "dw-required", " *"));
      if (fieldLabels[key] || spec.title) label.append(element("code", "", key));
      let input;
      if (spec.enum || spec.type === "boolean") {
        input = element("select");
        input.append(element("option", "", "未指定")); input.firstChild.value = "";
        for (const value of spec.enum || [true, false]) { const option = element("option", "", typeof value === "boolean" ? value ? "是" : "否" : String(value)); option.value = String(value); input.append(option); }
      } else if (["object", "array"].includes(spec.type) || (!/filter|query/.test(key) && /(?:code|text|script|report|commands)$/.test(key))) {
        input = element("textarea"); input.rows = 3; input.spellcheck = false;
      } else {
        input = element("input"); input.type = ["number", "integer"].includes(spec.type) ? "number" : "text";
        if (input.type === "number") { input.step = spec.type === "integer" ? "1" : "any"; if (spec.minimum !== undefined) input.min = spec.minimum; if (spec.maximum !== undefined) input.max = spec.maximum; }
        input.autocomplete = "off"; input.spellcheck = false;
      }
      input.id = label.htmlFor; input.dataset.field = key; input.value = draft.fields[key] || "";
      input.required = required.includes(key); input.placeholder = spec.type === "object" ? "{}" : spec.type === "array" ? "[]" : required.includes(key) ? "必填" : "可选";
      input.oninput = () => { draft.fields[key] = input.value; $("dw-tool-validation").hidden = true; };
      const control = element("div", "dw-field-control"); control.append(input);
      if (spec.type === "string" && /(?:binary|apk|file|sample)_path$/.test(key)) {
        const browse = element("button", "dw-icon-button"); browse.type = "button"; browse.title = "选择文件…"; browse.setAttribute("aria-label", "选择" + (fieldLabels[key] || key));
        browse.innerHTML = '<svg class="dw-icon" aria-hidden="true"><use href="#dw-i-folder"/></svg>';
        browse.onclick = async () => {
          try { const file = await request("seep:pick-file"); if (file) { input.value = file; draft.fields[key] = file; validation(""); } }
          catch (e) { validation(e.message); }
        };
        control.append(browse);
      }
      row.append(label, control);
      if (spec.description) { const hint = element("p", "dw-hint", spec.description); hint.id = input.id + "-hint"; input.setAttribute("aria-describedby", hint.id); row.append(hint); }
      $("dw-tool-fields").append(row);
    }
  }
  function collectArgs(checkRequired = true) {
    const draft = draftFor(selectedTool), properties = selectedTool.inputSchema?.properties || {};
    let args;
    if (draft.mode === "json") {
      try { args = JSON.parse(draft.raw); } catch { throw new Error("JSON 格式有误，请检查引号、逗号和括号。"); }
      if (!args || typeof args !== "object" || Array.isArray(args)) throw new Error("参数必须是 JSON 对象。");
    } else {
      const pairs = Object.entries(draft.extra);
      for (const [key, rawSpec] of Object.entries(properties)) {
        const value = draft.fields[key];
        if (value === "" || value === undefined) continue;
        const spec = fieldSchema(rawSpec);
        let parsed = value;
        if (["object", "array"].includes(spec.type)) {
          try { parsed = JSON.parse(value); } catch { throw new Error(key + " 必须是有效的 JSON。"); }
          if (spec.type === "array" ? !Array.isArray(parsed) : !parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error(key + " 类型应为 " + spec.type + "。");
        } else if (spec.type === "boolean") parsed = value === "true";
        else if (["number", "integer"].includes(spec.type)) {
          parsed = Number(value);
          if (!Number.isFinite(parsed) || (spec.type === "integer" && !Number.isInteger(parsed))) throw new Error(key + " 必须是有效的" + (spec.type === "integer" ? "整数。" : "数字。"));
          if ((spec.minimum !== undefined && parsed < spec.minimum) || (spec.maximum !== undefined && parsed > spec.maximum)) throw new Error(key + " 超出允许范围。");
        }
        pairs.push([key, parsed]);
      }
      args = Object.fromEntries(pairs);
    }
    if (checkRequired) for (const key of selectedTool.inputSchema?.required || []) {
      if (!Object.hasOwn(args, key) || args[key] === "") throw new Error("请填写必填参数：" + (fieldLabels[key] || key));
    }
    return args;
  }
  function renderArgMode() {
    if (!selectedTool) return;
    const draft = draftFor(selectedTool);
    $("dw-tool-fields").hidden = draft.mode !== "form"; $("dw-tool-arguments").hidden = draft.mode !== "json";
    $("dw-tool-arguments").value = draft.raw;
    panel.querySelectorAll("[data-arg-mode]").forEach((el) => el.setAttribute("aria-pressed", String(el.dataset.argMode === draft.mode)));
  }
  function argMode(mode) {
    if (!selectedTool) return;
    const draft = draftFor(selectedTool);
    if (draft.mode === mode) return;
    try {
      const args = collectArgs(false);
      if (mode === "json") draft.raw = JSON.stringify(args, null, 2);
      else {
        const properties = selectedTool.inputSchema?.properties || {};
        draft.fields = Object.fromEntries(Object.keys(properties).map((key) => [key, fieldValue(args[key])]));
        draft.extra = Object.fromEntries(Object.entries(args).filter(([key]) => !Object.hasOwn(properties, key)));
      }
      draft.mode = mode; renderFields(selectedTool); renderArgMode(); $("dw-tool-validation").hidden = true;
    } catch (e) { validation(e.message); }
  }
  function validation(message) {
    $("dw-tool-validation").textContent = message; $("dw-tool-validation").hidden = !message;
    if (message) $("dw-tool-validation").scrollIntoView({ block: "nearest" });
  }
  function toolControls() {
    $("dw-seep-tools").disabled = !seepStatus?.mcpAvailable || toolsLoading || !!toolRunning || settingsBusy;
    $("dw-seep-tools").classList.toggle("is-loading", toolsLoading);
    $("dw-seep-tools").querySelector("span").textContent = toolsLoading ? "加载中…" : seepTools.length ? "刷新工具" : "加载工具";
    for (const id of ["dw-seep-choose", "dw-seep-python-choose", "dw-seep-clone"]) $(id).disabled = settingsBusy || !!toolRunning || toolsLoading;
    $("dw-tool-empty-action").disabled = toolsLoading || settingsBusy;
    $("dw-tool-call").disabled = !selectedTool || !!toolRunning || settingsBusy;
    $("dw-tool-call").classList.toggle("is-loading", !!toolRunning);
    $("dw-tool-call").querySelector("span").textContent = toolRunning ? "运行中…" : "运行工具";
    $("dw-tool-execution-note").textContent = toolRunning ? "正在运行 " + (toolLabels[toolRunning] || toolRunning) : "Ctrl Enter 运行当前工具";
  }
  async function loadTools() {
    if (toolsLoading || toolRunning || !seepStatus?.installed) return;
    toolsAttempted = true; toolsLoading = true; error(); toolControls(); status("正在加载 Seep 工具…");
    $("dw-tool-empty-title").textContent = "正在加载工具…"; renderToolList();
    try {
      const tools = await request("seep:tools");
      seepTools = Array.isArray(tools) ? tools : [];
      const name = selectedTool?.name || storage.get("selected-tool", "seep_status");
      renderToolList(); selectTool(seepTools.find((tool) => tool.name === name) || seepTools[0] || null);
      status("已加载 " + seepTools.length + " 个工具");
      if (!seepTools.length) { $("dw-tool-empty-title").textContent = "没有可用工具"; $("dw-tool-empty-message").textContent = "服务没有返回工具定义，请检查项目版本。"; }
    } catch (e) {
      error(e.message); status("工具加载失败");
      $("dw-tool-empty-title").textContent = "工具加载失败";
      $("dw-tool-empty-message").textContent = "检查连接设置中的项目和 Python 环境后重试。";
      $("dw-tool-empty-action").textContent = "重试";
    } finally { toolsLoading = false; toolControls(); renderToolList(); }
  }
  function renderOutput() {
    const result = selectedTool && toolResults.get(selectedTool.name);
    $("dw-tool-output").hidden = !result?.text; $("dw-tool-output-empty").hidden = !!result?.text;
    $("dw-tool-output").textContent = result?.text || "";
    $("dw-tool-copy").disabled = !result?.text;
    $("dw-tool-output-empty").textContent = result?.state === "running" ? "正在等待工具返回…" : "运行结果会显示在这里";
    $("dw-tool-result-state").dataset.state = result?.state || "";
    $("dw-tool-result-state").textContent = result ? (result.state === "running" ? "运行中" : result.state === "failed" ? "失败" : "完成")
      + " · " + (((result.finishedAt || Date.now()) - result.startedAt) / 1000).toFixed(1) + " 秒" : "";
  }
  async function callTool() {
    if (!selectedTool || toolRunning) return;
    let args;
    try { args = collectArgs(); validation(""); } catch (e) { validation(e.message); return; }
    const tool = selectedTool, startedAt = Date.now();
    toolRunning = tool.name; toolResults.set(tool.name, { state: "running", startedAt, text: "" });
    toolControls(); renderOutput(); status("正在运行 " + (toolLabels[tool.name] || tool.name));
    runningTimer = setInterval(renderOutput, 250);
    try {
      const result = await request("seep:call", { name: tool.name, args });
      let text = (result.content || []).map((item) => item.text || JSON.stringify(item)).join("\n\n") || JSON.stringify(result, null, 2);
      try { text = JSON.stringify(JSON.parse(text), null, 2); } catch { /* plain text output */ }
      toolResults.set(tool.name, { state: result.isError ? "failed" : "succeeded", startedAt, finishedAt: Date.now(), text });
      status((result.isError ? "执行失败：" : "执行完成：") + (toolLabels[tool.name] || tool.name));
    } catch (e) {
      toolResults.set(tool.name, { state: "failed", startedAt, finishedAt: Date.now(), text: e.message || String(e) });
      status("工具执行失败");
    } finally { clearInterval(runningTimer); toolRunning = null; toolControls(); renderOutput(); }
  }
  async function copy(text) {
    if (!text) return;
    try { await request("copy", text); status("已复制到剪贴板"); } catch (e) { error(e.message); }
  }
  function openSettings() { error(); $("dw-settings").showModal(); }
  async function configureSeep(action) {
    if (settingsBusy || toolRunning || toolsLoading) return;
    settingsBusy = true; toolControls(); error();
    $("dw-settings-status").textContent = action === "seep:clone" ? "正在获取项目，可能需要几分钟…" : "等待选择…";
    try {
      const result = await request(action);
      if (result) { renderSeep(result); $("dw-settings-status").textContent = "配置已保存。"; status("Seep 配置已保存"); }
      else $("dw-settings-status").textContent = "";
    } catch (e) { $("dw-settings-status").textContent = e.message; }
    finally { settingsBusy = false; toolControls(); }
  }
  async function searchKnowledge() {
    const query = $("dw-kb-query").value.trim();
    if (query.length < 2 || !seepStatus?.kbAvailable) return;
    const token = ++kbQueryToken; ++kbReadToken;
    $("dw-kb-count").textContent = "搜索中…";
    $("dw-kb-document").hidden = true; $("dw-kb-empty").hidden = false;
    $("dw-kb-results").replaceChildren(element("p", "dw-list-empty", "正在检索…"));
    try {
      const results = await request("seep:search", query);
      if (token !== kbQueryToken) return;
      $("dw-kb-count").textContent = results.length + " 篇文档";
      $("dw-kb-results").replaceChildren();
      if (!results.length) { $("dw-kb-results").append(element("p", "dw-list-empty", "没有找到匹配文档，试试其他关键词。")); return; }
      for (const result of results) {
        const row = element("button", "dw-kb-result"); row.type = "button";
        row.append(element("strong", "", result.title), element("small", "", result.path), element("span", "", result.excerpt));
        row.onclick = () => readKnowledge(result.path, row);
        $("dw-kb-results").append(row);
      }
      await readKnowledge(results[0].path, $("dw-kb-results").firstElementChild);
    } catch (e) { if (token === kbQueryToken) { $("dw-kb-count").textContent = "搜索失败"; $("dw-kb-results").replaceChildren(element("p", "dw-list-empty", e.message)); } }
  }
  async function readKnowledge(path, row) {
    const token = ++kbReadToken;
    $("dw-kb-results").querySelectorAll("button").forEach((el) => el.setAttribute("aria-pressed", String(el === row)));
    $("dw-kb-empty").hidden = true; $("dw-kb-document").hidden = false;
    $("dw-kb-title").textContent = path; $("dw-kb-title").title = path; $("dw-kb-content").textContent = "正在读取…";
    $("dw-kb-rendered").textContent = "正在读取…";
    $("dw-kb-copy").disabled = true;
    try {
      const doc = await request("seep:read", path);
      if (token !== kbReadToken) return;
      currentDocument = doc.content + (doc.truncated ? "\n\n[文档已截断]" : "");
      $("dw-kb-content").textContent = currentDocument; $("dw-kb-content").scrollTop = 0; $("dw-kb-copy").disabled = false;
      const body = currentDocument.replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, "").trim() || currentDocument;
      if (window.Markdown) $("dw-kb-rendered").innerHTML = window.Markdown.render(body);
      else $("dw-kb-rendered").textContent = body;
      $("dw-kb-rendered").scrollTop = 0;
    } catch (e) { if (token === kbReadToken) { $("dw-kb-content").textContent = e.message; $("dw-kb-rendered").textContent = e.message; } }
  }

  $("dw-prompt").value = typeof taskDraft.prompt === "string" ? taskDraft.prompt : "";
  $("dw-paths").value = typeof taskDraft.paths === "string" ? taskDraft.paths : "";
  $("dw-pack").checked = taskDraft.pack !== false;
  for (const id of ["dw-prompt", "dw-paths", "dw-pack", "dw-model"]) $(id).addEventListener("input", saveTaskDraft);
  panel.querySelectorAll("[data-view]").forEach((el) => { el.onclick = () => view(el.dataset.view); });
  panel.querySelectorAll("[data-go]").forEach((el) => { el.onclick = () => view(el.dataset.go); });
  panel.querySelectorAll("[data-seep-tab]").forEach((el) => {
    el.onclick = () => setSeepTab(el.dataset.seepTab);
    el.onkeydown = (e) => { if (["ArrowLeft", "ArrowRight"].includes(e.key)) { e.preventDefault(); setSeepTab(seepTab === "tools" ? "knowledge" : "tools"); panel.querySelector('[data-seep-tab="' + seepTab + '"]').focus(); } };
  });
  $("dw-error-dismiss").onclick = () => error();
  $("dw-task-form").onsubmit = (e) => { e.preventDefault(); act(() => start("ai"), "正在生成提案…"); };
  $("dw-checks").onclick = () => act(() => start("checks"));
  $("dw-model-refresh").onclick = () => act(loadModels, "正在加载模型…");
  $("dw-model").addEventListener("focus", () => { if (!$("dw-model").value && !$("dw-model-refresh").disabled) act(loadModels, "正在加载模型…"); }, { once: true });
  for (const [id, action] of [["dw-approve", "approve"], ["dw-cancel", "cancel"], ["dw-restore", "restore"], ["dw-evidence", "reveal"]]) {
    $(id).onclick = () => { if (selected) act(async () => { await request(action, selected.id); await refresh(); }); };
  }
  $("dw-refresh").onclick = () => act(refresh);
  $("dw-history-filter").oninput = renderHistory;
  $("dw-inspect").onclick = () => act(async () => { await request("inspect"); await refresh(); });
  $("dw-seep-settings-open").onclick = openSettings;
  $("dw-settings-close").onclick = $("dw-settings-done").onclick = () => $("dw-settings").close();
  $("dw-settings").addEventListener("close", () => { if (currentView === "seep" && seepTab === "tools" && seepStatus?.installed && !toolsAttempted) loadTools(); });
  for (const [id, action] of [["dw-seep-clone", "seep:clone"], ["dw-seep-choose", "seep:choose"], ["dw-seep-python-choose", "seep:python"]]) $(id).onclick = () => configureSeep(action);
  $("dw-seep-tools").onclick = loadTools;
  $("dw-tool-empty-action").onclick = () => seepStatus?.installed ? loadTools() : openSettings();
  $("dw-tool-filter").oninput = renderToolList;
  $("dw-tool-filter").onkeydown = (e) => { if (e.key === "ArrowDown") { e.preventDefault(); $("dw-tool-list").querySelector("button")?.focus(); } };
  $("dw-tool-list").onkeydown = (e) => {
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) return;
    const rows = Array.from($("dw-tool-list").querySelectorAll("button"));
    const index = rows.indexOf(document.activeElement);
    const next = e.key === "Home" ? 0 : e.key === "End" ? rows.length - 1 : Math.max(0, Math.min(rows.length - 1, index + (e.key === "ArrowDown" ? 1 : -1)));
    e.preventDefault(); rows[next]?.focus();
  };
  panel.querySelectorAll("[data-arg-mode]").forEach((el) => { el.onclick = () => argMode(el.dataset.argMode); });
  $("dw-tool-arguments").oninput = () => { if (selectedTool) draftFor(selectedTool).raw = $("dw-tool-arguments").value; validation(""); };
  $("dw-tool-reset").onclick = () => { if (selectedTool) { toolDrafts.delete(selectedTool.name); selectTool(selectedTool); } };
  $("dw-tool-call").onclick = callTool;
  $("dw-tool-copy").onclick = () => copy(selectedTool && toolResults.get(selectedTool.name)?.text);
  $("dw-output-expand").onclick = () => {
    const expanded = panel.querySelector(".dw-tool-workspace").classList.toggle("dw-output-expanded");
    $("dw-output-expand").setAttribute("aria-pressed", String(expanded));
    $("dw-output-expand").setAttribute("aria-label", expanded ? "还原输出布局" : "展开输出");
    $("dw-output-expand").title = expanded ? "还原输出布局" : "展开输出";
  };
  $("dw-kb-copy").onclick = () => copy(currentDocument);
  $("dw-kb-source").onclick = () => {
    kbSource = !kbSource;
    $("dw-kb-source").setAttribute("aria-pressed", String(kbSource));
    $("dw-kb-source").textContent = kbSource ? "阅读" : "源码";
    $("dw-kb-content").hidden = !kbSource; $("dw-kb-rendered").hidden = kbSource;
  };
  $("dw-kb-rendered").onclick = (e) => {
    const button = e.target.closest("button[data-copy]");
    if (button) copy(button.closest("pre")?.querySelector("code")?.textContent);
  };
  $("dw-kb-search-form").onsubmit = (e) => { e.preventDefault(); searchKnowledge(); };
  document.addEventListener("keydown", (e) => {
    if ($("dw-settings").open) return;
    if (e.altKey && /^[1-4]$/.test(e.key)) { e.preventDefault(); view(["pipeline", "seep", "research", "history"][Number(e.key) - 1]); }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k" && currentView === "seep") {
      e.preventDefault(); const field = $(seepTab === "tools" ? "dw-tool-filter" : "dw-kb-query"); field.focus(); field.select();
    }
    if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
      e.preventDefault();
      if (currentView === "seep" && seepTab === "tools") callTool();
      else if (currentView === "pipeline" && !active && !requesting) act(() => start("ai"), "正在生成提案…");
    }
  });
  const unsubscribe = api.subscribe((run) => {
    runs = [run, ...runs.filter((r) => r.id !== run.id)].slice(0, 50);
    active = runs.some((r) => ["planning", "awaiting_approval", "running", "cancelling"].includes(r.state));
    if (!selected || selected.id === run.id) showRun(run);
    renderHistory(); controls();
  });
  window.addEventListener("beforeunload", () => { unsubscribe?.(); clearInterval(runningTimer); });
  setSeepTab(storage.get("seep-tab", "tools")); view(storage.get("view", "pipeline"));
  act(async () => { await refresh(); view(currentView); }, "正在读取工作台…");
})();
