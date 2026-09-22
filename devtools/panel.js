"use strict";

(() => {
  if (!window.piDevtools || document.getElementById("dev-workbench-button")) return;
  const api = window.piDevtools;
  const css = document.createElement("link");
  css.rel = "stylesheet";
  css.href = new URL("panel.css", document.currentScript.src).href;
  document.head.appendChild(css);
  const button = document.createElement("button");
  button.id = "dev-workbench-button";
  button.className = "icon-btn dw-entry";
  button.textContent = "DEV";
  button.title = "开发者工作台 · Ctrl+Shift+F12";
  button.setAttribute("aria-label", "开发者工作台（仅开发版）");
  document.querySelector(".wtabs-right")?.prepend(button);
  const panel = document.createElement("dialog");
  panel.id = "dev-workbench";
  panel.innerHTML = `
    <header class="dw-header"><div><span class="dw-eyebrow">PI DESKTOP / LOCAL ENGINEERING</span><h1>开发者工作台 <small>DEV ONLY</small></h1></div>
      <button type="button" id="dw-close" aria-label="关闭开发者工作台">关闭</button></header>
    <div class="dw-body">
      <nav class="dw-nav" aria-label="开发工具模块">
        <button type="button" data-view="pipeline" aria-current="page">01 · 研发流水线</button>
        <button type="button" data-view="research">02 · 离线研究</button>
        <button type="button" data-view="history">03 · 证据与记录</button>
        <div class="dw-nav-note"><strong>本地执行 · 明确授权</strong><p>独立 Agent / 默认只读<br>写入审批 / 哈希校验<br>隔离测试 / 故障取消</p><p>本模块及入口不会进入生产包。</p></div>
      </nav>
      <main class="dw-content">
        <p id="dw-error" role="alert" hidden></p>
        <section data-page="pipeline">
          <div class="dw-section-head"><div><h2>从需求到可验证产物</h2><p>提案 → 人工批准 → 写入 → 静态检查 → 测试 → 构建 → 打包</p></div><span class="dw-pill">工作区串行</span></div>
          <p id="dw-root" class="dw-path"></p>
          <div class="dw-form-grid">
            <div><label for="dw-prompt">研发需求</label><textarea id="dw-prompt" rows="5" maxlength="16000" placeholder="描述要实现的功能、约束与验收条件。Agent 只生成提案，不会直接执行代码。"></textarea></div>
            <div><label for="dw-paths">授权的源码文件 · 每行一个，最多 12 个</label><textarea id="dw-paths" rows="5" placeholder="src/renderer/app.js&#10;test/example.test.js"></textarea><p class="dw-hint">只发送列出的文件；新增文件也需列出。总上下文上限 768 KiB。</p></div>
          </div>
          <div class="dw-options"><label>研发模型<select id="dw-model" aria-label="研发模型"><option value="">请刷新模型列表</option></select></label>
            <button type="button" id="dw-model-refresh">刷新模型</button>
            <label class="dw-check"><input type="checkbox" id="dw-pack" checked> 通过后打包 ZIP</label></div>
          <p class="dw-hint">复用供应商设置；源码仅在确认后发给所选模型。流水线执行本仓库代码，并非操作系统沙箱；不会自动提交、发布或上传。</p>
          <div class="dw-actions"><button type="button" id="dw-generate" class="dw-primary">生成研发提案</button><button type="button" id="dw-checks">仅验证当前代码</button></div>
          <section class="dw-run" id="dw-run" hidden>
            <div class="dw-section-head"><h2 id="dw-run-title">当前任务</h2><span id="dw-run-state" class="dw-pill" role="status"></span></div>
            <div id="dw-stages" class="dw-stages"></div><p id="dw-summary"></p>
            <div id="dw-changes"></div><p id="dw-run-error" role="alert"></p>
            <div class="dw-actions"><button type="button" id="dw-approve" class="dw-primary">批准并一键执行</button><button type="button" id="dw-cancel">取消任务</button><button type="button" id="dw-restore">条件恢复源码</button><button type="button" id="dw-evidence">打开证据目录</button></div>
            <details open><summary>执行日志与产物</summary><pre id="dw-output" tabindex="0"></pre></details>
          </section>
        </section>
        <section data-page="research" hidden>
          <div class="dw-section-head"><div><h2>离线游戏研究 · 证据先行</h2><p>仅针对你有权研究的本地副本；不会附加或修改进程。</p></div><span class="dw-pill">只读</span></div>
          <div class="dw-architecture"><article><b>控制台 / 外接 Agent</b><p>自然语言需求、结构化提案</p></article><span>↓</span><article><b>统一工具与策略网关</b><p>目标身份 / 白名单 / 人工批准 / 任务租约</p></article><span>↓</span><div class="dw-worker-grid">
            <article><b>PE 静态 Worker</b><p>可用 · SHA-256、架构、节表</p></article><article class="dw-unavailable"><b>Ghidra / CDB</b><p>未接入 · 不执行图片中的示意命令</p></article><article class="dw-unavailable"><b>内存 / 修改事务 Worker</b><p>未接入 · 无进程写入、注入或调试</p></article>
          </div><span>↓</span><article><b>版本化 Profile + 本地证据</b><p>SQLite 元数据 / 文件备份 / 测试结果 / Watchdog</p></article></div>
          <button type="button" id="dw-inspect" class="dw-primary">选择离线 EXE / DLL 并采集证据</button>
          <p class="dw-hint">重新选择文件会重新计算哈希。指纹不等于行为验证；本版本不宣称可生成或验证游戏修改器。</p>
          <div id="dw-profiles"></div>
        </section>
        <section data-page="history" hidden>
          <div class="dw-section-head"><div><h2>每次执行都有证据</h2><p>保留最近 50 条任务入口；完整记录存放在本机 userData/dev-workbench。</p></div><button type="button" id="dw-refresh">刷新</button></div>
          <div id="dw-history"></div>
          <p class="dw-hint">关闭界面不停止任务。应用退出会取消执行；异常中断不自动续跑。原文件、提案、日志可能含私有源码，请勿直接公开上传。</p>
        </section>
      </main>
    </div>`;
  document.body.appendChild(panel);
  const $ = (id) => panel.querySelector(`#${id}`);
  const stateNames = { planning: "生成提案中", awaiting_approval: "等待批准", running: "执行中", cancelling: "取消中",
    cancelled: "已取消", interrupted: "已中断", failed: "失败", succeeded: "完成", pending: "待执行", passed: "通过" };
  const stepNames = { lint: "静态检查", test: "单元测试", build: "生产构建", pack: "打包 ZIP" };
  let runs = [];
  let selected = null;
  let profileHash = null;
  let active = false;
  let requesting = false;

  function error(message = "") { $("dw-error").textContent = message; $("dw-error").hidden = !message; }
  async function request(action, value) {
    try { return await api.request(action, value); }
    catch (e) { error(e.message || String(e)); throw e; }
  }
  function view(name) {
    panel.querySelector(".dw-content").scrollTop = 0;
    panel.querySelectorAll("[data-page]").forEach((el) => { el.hidden = el.dataset.page !== name; });
    panel.querySelectorAll("[data-view]").forEach((el) => {
      if (el.dataset.view === name) el.setAttribute("aria-current", "page"); else el.removeAttribute("aria-current");
    });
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
    if (!run) return;
    $("dw-run").hidden = false;
    $("dw-run-title").textContent = `任务 ${run.id.slice(0, 8)}`;
    $("dw-run-state").textContent = stateNames[run.state] || run.state;
    $("dw-summary").textContent = run.summary || "正在生成结构化提案，尚未修改文件…";
    $("dw-run-error").textContent = run.error || "";
    $("dw-stages").replaceChildren(...run.steps.map((step) => {
      const el = document.createElement("div"); el.dataset.state = step.state;
      el.textContent = `${stepNames[step.name]} · ${stateNames[step.state] || step.state}`; return el;
    }));
    // Keep opened review folds and scroll position during log updates.
    if ($("dw-changes").dataset.run !== run.id || $("dw-changes").dataset.count !== String(run.changes?.length)) {
      $("dw-changes").dataset.run = run.id;
      $("dw-changes").dataset.count = String(run.changes?.length);
      $("dw-changes").replaceChildren(...(run.changes || []).map((change) => {
        const detail = document.createElement("details");
        const title = document.createElement("summary"); title.textContent = `${change.path} · 点击审阅修改前后`;
        const before = document.createElement("pre"); before.textContent = `修改前（${change.hash || "新文件"}）\n${change.content ?? "不存在"}`;
        const after = document.createElement("pre"); after.textContent = `修改后\n${change.after}`;
        detail.append(title, before, after); return detail;
      }));
    }
    $("dw-output").textContent = run.steps.map((s) => `[${stepNames[s.name]}] ${stateNames[s.state]}${s.artifactDir ? `\n产物/完整日志：${s.artifactDir}` : ""}\n${s.output || s.error || ""}`).join("\n\n");
    controls();
  }
  function renderHistory() {
    $("dw-history").replaceChildren();
    if (!runs.length) { $("dw-history").textContent = "暂无执行记录。开始一个任务后，提案、审批状态与测试结果会保留在这里。"; return; }
    for (const run of runs) {
      const row = document.createElement("button"); row.className = "dw-history-row";
      row.textContent = `${new Date(run.startedAt).toLocaleString()} · ${stateNames[run.state]} · ${run.prompt?.slice(0, 60) || "验证当前源码"}`;
      row.onclick = () => act(async () => { showRun(await request("run", run.id)); view("pipeline"); });
      $("dw-history").appendChild(row);
    }
  }
  function renderProfiles(profiles) {
    $("dw-profiles").replaceChildren();
    for (const profile of profiles) {
      const detail = document.createElement("details");
      const title = document.createElement("summary"); title.textContent = `${profile.name} · ${profile.sha256.slice(0, 16)} · 仅指纹证据`;
      const content = document.createElement("pre"); content.textContent = JSON.stringify(profile, null, 2);
      const use = document.createElement("button"); use.textContent = "加入下一次研发上下文";
      use.onclick = () => { profileHash = profile.sha256; view("pipeline"); $("dw-prompt").value = `基于已采集的 ${profile.name} 静态 Profile，${$("dw-prompt").value}`; $("dw-prompt").focus(); };
      detail.append(title, content, use); $("dw-profiles").appendChild(detail);
    }
  }
  async function refresh() {
    const status = await request("status");
    $("dw-root").textContent = `固定工作区：${status.root}`;
    runs = status.runs;
    active = runs.some((r) => ["planning", "awaiting_approval", "running", "cancelling"].includes(r.state));
    if (runs.length) showRun(await request("run", selected && runs.some((r) => r.id === selected.id) ? selected.id : runs[0].id));
    renderHistory(); renderProfiles(status.profiles); controls();
  }
  async function act(fn) {
    if (requesting) return;
    error(); requesting = true; controls();
    try { await fn(); } catch (e) { error(e.message || String(e)); }
    finally { requesting = false; controls(); }
  }
  async function start(mode) {
    const choice = $("dw-model").value;
    const [provider, model] = choice ? JSON.parse(choice) : ["", ""];
    const run = await request("start", { mode, pack: $("dw-pack").checked, prompt: $("dw-prompt").value,
      paths: $("dw-paths").value.split(/\r?\n/).map((s) => s.trim()).filter(Boolean), provider, model, profileHash });
    if (run) { active = true; showRun(run); }
    await refresh();
  }
  button.onclick = () => { panel.showModal(); act(refresh); };
  $("dw-close").onclick = () => panel.close();
  panel.addEventListener("keydown", (e) => e.stopPropagation());
  document.addEventListener("keydown", (e) => {
    if (e.ctrlKey && e.shiftKey && e.code === "F12") { e.preventDefault(); button.click(); }
  });
  panel.querySelectorAll("[data-view]").forEach((el) => { el.onclick = () => view(el.dataset.view); });
  $("dw-refresh").onclick = () => act(refresh);
  $("dw-generate").onclick = () => act(() => start("ai"));
  $("dw-checks").onclick = () => act(() => start("checks"));
  $("dw-model-refresh").onclick = () => act(async () => {
    $("dw-model-refresh").disabled = true;
    try {
      const models = await request("models");
      $("dw-model").replaceChildren(...models.map((m) => {
        const option = document.createElement("option"); option.value = JSON.stringify([m.provider, m.id]); option.textContent = `${m.provider} / ${m.name || m.id}`; return option;
      }));
      if (!models.length) error("没有可用模型，请先在供应商设置中配置或登录。");
    } finally { $("dw-model-refresh").disabled = false; }
  });
  for (const [id, action] of [["dw-approve", "approve"], ["dw-cancel", "cancel"], ["dw-restore", "restore"], ["dw-evidence", "reveal"]]) {
    $(id).onclick = () => act(async () => { await request(action, selected.id); await refresh(); });
  }
  $("dw-inspect").onclick = () => act(async () => { await request("inspect"); await refresh(); });
  api.subscribe((run) => {
    runs = [run, ...runs.filter((r) => r.id !== run.id)].slice(0, 50);
    active = runs.some((r) => ["planning", "awaiting_approval", "running", "cancelling"].includes(r.state));
    if (!selected || selected.id === run.id) showRun(run);
    renderHistory(); controls();
  });
})();
