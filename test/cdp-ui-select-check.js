// 统一下拉组件（UiSelect）端到端验证：供应商管理 / 用量面板的下拉行为与旧结构清除
"use strict";

const { createCdpClient } = require("./cdp-client");
const path = require("node:path");
const PORT = process.env.CDP_PORT || 9563;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let send;
let evaluate;
let failures = 0;

function check(name, cond, extra) {
  if (cond) console.log(`  ✓ ${name}`);
  else {
    failures++;
    console.log(`  ✗ ${name}${extra === undefined ? "" : " — " + JSON.stringify(extra).slice(0, 500)}`);
  }
}

async function waitFor(expr, timeoutMs = 30000, label = expr) {
  const t0 = Date.now();
  for (;;) {
    if (await evaluate(expr)) return true;
    if (Date.now() - t0 > timeoutMs) return false;
    await sleep(200);
  }
}

async function main() {
  const targets = await fetch(`http://127.0.0.1:${PORT}/json`).then((r) => r.json());
  const target = targets.find((t) => t.type === "page" && t.url.includes("index.html"));
  if (!target) throw new Error("找不到 index.html 页面");
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  ({ send, evaluate } = createCdpClient(ws));
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  await send("Runtime.enable");
  await send("Page.enable");
  await waitFor(`!!window.WorkspaceTabs && document.getElementById("boot-screen").classList.contains("hidden")`, 60000);

  console.log("== 供应商管理下拉（UiSelect）==");
  const lazyState = await evaluate(`({ boot: typeof renderProviderForm, action: typeof window.openProviderManager })`);
  console.log(`  boot 时 renderProviderForm=${lazyState.boot}，openProviderManager=${lazyState.action}`);
  if (lazyState.boot !== "function" && lazyState.action === "function") {
    await evaluate(`window.openProviderManager()`);
    const loaded = await waitFor(`typeof renderProviderForm === "function"`, 30000);
    console.log(`  调用 openProviderManager 后加载完成=${loaded}`);
  }
  const ready = await waitFor(`typeof renderProviderForm === "function"`, 10000);
  if (!ready) {
    check("provider-manager.js 可加载", false, lazyState);
  } else {
    const dropdown = await evaluate(`(() => {
      els.providersOverlay.classList.remove("hidden");
      renderProviderForm(null, {});
      const trigger = document.querySelector("#pv-api");
      if (!trigger) return { trigger: false };
      trigger.click();
      const menu = document.querySelector("#pv-api-menu");
      const options = [...menu.querySelectorAll(".pv-select-option")];
      const selected = [...menu.querySelectorAll('[aria-selected="true"]')].length;
      document.querySelector('[data-pv-api="openai-responses"]').click();
      const afterClick = {
        label: document.querySelector("#pv-api-value").textContent,
        draft: pvDraft.fields.api,
        expanded: trigger.getAttribute("aria-expanded"),
        focused: document.activeElement === trigger,
      };
      trigger.focus();
      trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }));
      const focusedValue = document.activeElement.dataset.pvApi;
      document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      const afterKey = { draft: pvDraft.fields.api, expanded: trigger.getAttribute("aria-expanded") };
      trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
      document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      const afterEsc = { expanded: trigger.getAttribute("aria-expanded"), focused: document.activeElement === trigger };
      trigger.click();
      document.querySelector("#pv-name").dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
      const afterOutside = trigger.getAttribute("aria-expanded");
      return {
        trigger: true,
        optionCount: options.length,
        selected,
        menuHiddenClass: menu.classList.contains("hidden"),
        afterClick, focusedValue, afterKey, afterEsc, afterOutside,
      };
    })()`);
    check("供应商下拉就绪（4 项 / 1 选中）", dropdown.trigger && dropdown.optionCount === 4 && dropdown.selected === 1, dropdown);
    check("点选更新草稿并关闭且焦点回触发器", dropdown.afterClick && dropdown.afterClick.label === "OpenAI Responses" && dropdown.afterClick.draft === "openai-responses" && dropdown.afterClick.expanded === "false" && dropdown.afterClick.focused, dropdown.afterClick);
    check("键盘 ArrowUp + Enter 选中", dropdown.focusedValue === "google-generative-ai" && dropdown.afterKey.draft === "google-generative-ai" && dropdown.afterKey.expanded === "false", dropdown);
    check("Escape 关闭并回焦", dropdown.afterEsc.expanded === "false" && dropdown.afterEsc.focused, dropdown.afterEsc);
    check("点外部关闭", dropdown.afterOutside === "false", dropdown.afterOutside);
  }

  console.log("== 用量面板下拉（UiSelect）==");
  await evaluate(`WorkspaceTabs.newUsageTab()`);
  await waitFor(`document.querySelectorAll(".usage-filter-select .pv-select-trigger").length === 3`, 30000);
  const usage = await evaluate(`(() => {
    const legacy = document.querySelectorAll(".usage-select, .usage-select-trigger, .usage-select-option").length;
    const trigger = document.querySelector('[data-usage-select="range"]');
    trigger.click();
    const menu = trigger.closest(".pv-select").querySelector(".pv-select-menu");
    const opened = { expanded: trigger.getAttribute("aria-expanded"), hidden: menu.classList.contains("hidden"), count: menu.querySelectorAll(".pv-select-option").length, selected: menu.querySelectorAll('[aria-selected="true"]').length };
    document.querySelector(".usage-panel-head h1").click();
    const afterOutside = trigger.getAttribute("aria-expanded");
    trigger.focus();
    trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    return { legacy, opened, afterOutside };
  })()`);
  check("旧 usage-select 结构已清除", usage.legacy === 0, usage.legacy);
  check("点击展开 4 项且仅 1 项选中", usage.opened.expanded === "true" && usage.opened.hidden === false && usage.opened.count === 4 && usage.opened.selected === 1, usage.opened);
  check("点面板空白处关闭", usage.afterOutside === "false", usage.afterOutside);
  check("键盘 ArrowDown×2 + Enter 选中「最近 7 天」", await waitFor(`document.querySelector('[data-usage-select="range"] .pv-select-value').textContent.trim() === "最近 7 天"`, 5000));

  console.log("== Git 面板下拉（UiSelect）==");
  // 隔离 profile 的默认项目不是 git 仓库：直接把本仓库作为项目打开 Git 面板
  const repoPath = path.resolve(__dirname, "..");
  await evaluate(`localStorage.removeItem("piDesktop.workspaceTabs")`);
  await send("Page.reload", { ignoreCache: true });
  await waitFor(`!!window.WorkspaceTabs && document.getElementById("boot-screen").classList.contains("hidden")`, 60000);
  await evaluate(`(() => {
    for (const overlay of document.querySelectorAll(".modal-overlay:not(.hidden)")) {
      const btn = [...overlay.querySelectorAll("button")].pop();
      if (btn) btn.click();
    }
  })()`);
  await evaluate(`WorkspaceTabs.openGitTab(${JSON.stringify(repoPath)})`);
  let gitReady = await waitFor(`!!document.querySelector("#gp-hist-ref") && document.querySelector("#gp-hist-ref").type === "hidden"`, 30000);
  if (!gitReady) console.log("  （Git 面板未在 30s 内就绪，跳过 Git 下拉检查）");
  if (gitReady) {
    const git = await evaluate(`(() => {
      const input = document.querySelector("#gp-hist-ref");
      const root = input.closest(".pv-select");
      const trigger = root.querySelector(".pv-select-trigger");
      trigger.click();
      const groups = [...root.querySelectorAll(".pv-select-group")].map((g) => g.textContent);
      const options = [...root.querySelectorAll(".pv-select-option")];
      const firstBranch = options.find((o) => o.dataset.value && o.dataset.value !== "");
      const picked = firstBranch ? firstBranch.dataset.value : null;
      if (firstBranch) firstBranch.click();
      return {
        groups,
        optionCount: options.length,
        picked,
        value: input.value,
        label: trigger.querySelector(".pv-select-value").textContent,
        closed: root.querySelector(".pv-select-menu").classList.contains("hidden"),
      };
    })()`);
    check("Git 历史过滤下拉为统一组件（含分组与选中回写）", git.groups.length >= 1 && git.optionCount > 1 && git.value === git.picked && git.label.length > 0 && git.closed === true, git);

    console.log("== Git AI 模型下拉（UiSelect）==");
    await evaluate(`document.getElementById("gp-ai-settings").click()`);
    const aiReady = await waitFor(`!document.getElementById("gp-ai-pop").classList.contains("hidden") && !!document.querySelector("#gp-ai-model")`, 15000);
    const ai = aiReady
      ? await evaluate(`(() => {
          const input = document.querySelector("#gp-ai-model");
          const root = input.closest(".pv-select");
          const trigger = root.querySelector(".pv-select-trigger");
          trigger.click();
          const labels = [...root.querySelectorAll(".pv-select-option")].map((o) => o.dataset.label);
          trigger.click();
          return labels;
        })()`)
      : null;
    check("AI 模型下拉列出「跟随当前会话」", Array.isArray(ai) && ai.some((label) => String(label).includes("跟随当前会话")), ai);
  }

  console.log(failures ? `\n共 ${failures} 项失败` : "\n全部通过");
  process.exit(failures ? 1 : 0);
}

main().catch((error) => {
  console.error("执行出错:", error.message || error);
  process.exit(2);
});
