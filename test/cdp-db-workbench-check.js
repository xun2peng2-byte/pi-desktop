// 数据库工作台新增能力端到端验证：
//   1) 单元格右键本地过滤（只看 / 排除）与 chip 清除
//   2) 页内查找（Ctrl+F 输入框）只显示命中行
//   3) Ctrl+C 按 TSV 复制到剪贴板
//   4) 控制台 / 表页视图持久化：刷新后标签与数据自动恢复
// 前置：独立实例（test_run 注入 CDP_PORT / PI_TEST_ROOT / PI_TEST_ARTIFACT_DIR）
"use strict";

const { createCdpClient } = require("./cdp-client");
const fs = require("fs");
const PORT = process.env.CDP_PORT || 9559;
const TEST_ROOT = process.env.PI_TEST_ROOT || "C:/tmp";
const SHOT_DIR = process.env.CDP_SCREENSHOT_DIR || process.env.PI_TEST_ARTIFACT_DIR || TEST_ROOT;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let ws;
let send;
let evaluate;
let failures = 0;

function check(name, cond, extra) {
  if (cond) console.log(`  ✓ ${name}`);
  else {
    failures++;
    console.log(`  ✗ ${name}${extra === undefined ? "" : " — " + JSON.stringify(extra).slice(0, 400)}`);
  }
}

async function waitFor(expr, timeoutMs = 30000, label = expr) {
  const t0 = Date.now();
  for (;;) {
    if (await evaluate(expr)) return true;
    if (Date.now() - t0 > timeoutMs) throw new Error(`waitFor 超时: ${label}`);
    await sleep(200);
  }
}

async function openDbPanel() {
  await evaluate(`(() => {
    if (window.WorkspaceTabs && !WorkspaceTabs.isActive("db")) WorkspaceTabs.togglePanel("db");
    if (document.getElementById("db-panel").classList.contains("hidden") && window.WorkspaceTabs) WorkspaceTabs.togglePanel("db");
  })()`);
  await waitFor(`document.getElementById("db-panel").classList.contains("hidden") === false && !!document.getElementById("dbp-tree")`, 30000, "数据库面板可见");
}

async function main() {
  const targets = await fetch(`http://127.0.0.1:${PORT}/json`).then((r) => r.json());
  const target = targets.find((t) => t.type === "page" && t.url.includes("index.html"));
  if (!target) throw new Error("找不到 index.html 页面");
  ws = new WebSocket(target.webSocketDebuggerUrl);
  ({ send, evaluate } = createCdpClient(ws));
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  await send("Runtime.enable");
  await send("Page.enable");

  await waitFor(`!!window.WorkspaceTabs && document.getElementById("boot-screen").classList.contains("hidden")`, 60000, "应用启动");
  await evaluate(`localStorage.setItem("piDesktop.dbTxMode", "manual")`);

  const dbFile = (TEST_ROOT + "/db-workbench-e2e.sqlite").replace(/\\/g, "/");
  fs.mkdirSync(TEST_ROOT, { recursive: true });
  if (!fs.existsSync(dbFile)) fs.writeFileSync(dbFile, "");

  const srcId = await evaluate(`(async () => {
    const api = window.__dbPanelCtx.api;
    const lst = await api.dbListSources();
    const old = lst.ok && lst.sources.find((s) => s.name === "e2e-workbench");
    const id = old ? old.id : (await api.dbSaveSource({ type: "sqlite", name: "e2e-workbench", filePath: ${JSON.stringify(dbFile)} })).source.id;
    const c = await api.dbConnect(id);
    if (!c.ok) throw new Error(c.error);
    const t = await api.dbQuery(id, "CREATE TABLE IF NOT EXISTS wb_t(id INTEGER PRIMARY KEY, name TEXT)");
    if (!t.ok) throw new Error(t.error);
    await api.dbQuery(id, "DELETE FROM wb_t");
    const ins = await api.dbQuery(id, "INSERT INTO wb_t(id, name) VALUES (1,'row-1'),(2,'row-2'),(3,'row-3'),(4,'other-4'),(5,'row-5')");
    if (!ins.ok) throw new Error(ins.error);
    return id;
  })()`);
  check("SQLite 数据源与 wb_t 就绪", typeof srcId === "string" && srcId.length > 0, srcId);

  await evaluate(`location.reload()`);
  await sleep(1500);
  await waitFor(`!!window.WorkspaceTabs && document.getElementById("boot-screen").classList.contains("hidden")`, 60000, "重载后启动");
  await openDbPanel();

  console.log("== 打开 wb_t 表格 ==");
  await waitFor(`!!document.querySelector('.dbt-node.dbt-source[data-source=${JSON.stringify(srcId)}]')`, 60000, "数据源节点");
  await evaluate(`(() => {
    const row = document.querySelector('.dbt-node.dbt-source[data-source=${JSON.stringify(srcId)}]');
    if (row && !row.querySelector(".dbt-caret").classList.contains("open")) row.click();
  })()`);
  await waitFor(`!!document.querySelector('.dbt-node[data-kind="db"]')`, 30000, "库节点");
  await evaluate(`(() => {
    const row = document.querySelector('.dbt-node[data-kind="db"]');
    if (row && !row.querySelector(".dbt-caret").classList.contains("open")) row.click();
  })()`);
  await waitFor(`!!document.querySelector('.dbt-node[data-table="wb_t"]')`, 30000, "表节点");
  await evaluate(`document.querySelector('.dbt-node[data-table="wb_t"]').dispatchEvent(new MouseEvent("dblclick", { bubbles: true }))`);
  await waitFor(`document.querySelectorAll(".dbg-table tbody tr[data-row]").length === 5`, 30000, "5 行数据");
  await evaluate(`(() => {
    for (const m of document.querySelectorAll(".modal-overlay:not(.hidden)")) {
      const btn = [...m.querySelectorAll("button")].pop();
      if (btn) btn.click();
    }
  })()`);
  await sleep(300);

  const visibleRows = () => evaluate(`[...document.querySelectorAll(".dbg-table tbody tr[data-row]")].filter((tr) => !tr.hidden).length`);

  console.log("== 单元格右键本地过滤 ==");
  await evaluate(`(() => {
    const td = document.querySelector('.dbg-table tbody tr[data-row="0"] td[data-col="name"]');
    const r = td.getBoundingClientRect();
    td.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: r.left + 4, clientY: r.top + 4 }));
  })()`);
  await sleep(250);
  await evaluate(`document.querySelector('.db-ctx-wrap [data-ctx="filter-eq"]').click()`);
  await sleep(250);
  check("只看该值：仅剩 1 行", (await visibleRows()) === 1, await visibleRows());
  const chip = await evaluate(`(() => {
    const el = document.querySelector('.dbg-lf-chip[data-col="name"]');
    return el ? el.textContent : null;
  })()`);
  check("出现本地过滤 chip", typeof chip === "string" && chip.includes("name"), chip);

  await evaluate(`document.querySelector('.dbg-lf-chip[data-col="name"]').click()`);
  await sleep(250);
  check("清除 chip 后恢复 5 行", (await visibleRows()) === 5, await visibleRows());

  console.log("== 页内查找（Ctrl+F）==");
  const findFocused = await evaluate(`(() => {
    document.querySelector(".dbg").dispatchEvent(new KeyboardEvent("keydown", { key: "f", ctrlKey: true, bubbles: true }));
    return document.activeElement === document.querySelector(".dbg-find-input");
  })()`);
  check("Ctrl+F 聚焦页内查找框", findFocused === true, findFocused);
  await evaluate(`(() => {
    const input = document.querySelector(".dbg-find-input");
    input.value = "row-";
    input.dispatchEvent(new Event("input", { bubbles: true }));
  })()`);
  await sleep(250);
  check("查找 row- 命中 4 行", (await visibleRows()) === 4, await visibleRows());
  const countChip = await evaluate(`document.querySelector(".dbg-lf-chip.find") ? document.querySelector(".dbg-lf-chip.find").textContent : null`);
  check("显示命中数量 chip", typeof countChip === "string" && countChip.includes("4"), countChip);
  await evaluate(`(() => {
    const input = document.querySelector(".dbg-find-input");
    input.value = "";
    input.dispatchEvent(new Event("input", { bubbles: true }));
  })()`);
  await sleep(200);
  check("清空查找后恢复 5 行", (await visibleRows()) === 5, await visibleRows());

  console.log("== Ctrl+C 按 TSV 复制 ==");
  await evaluate(`(() => {
    const td = document.querySelector('.dbg-table tbody tr[data-row="0"] td.dbg-rn');
    const r = td.getBoundingClientRect();
    const opts = { bubbles: true, clientX: r.left + 4, clientY: r.top + 4 };
    td.dispatchEvent(new MouseEvent("pointerdown", opts));
    td.dispatchEvent(new MouseEvent("pointerup", opts));
    td.dispatchEvent(new MouseEvent("click", opts));
  })()`);
  await sleep(200);
  const copied = await evaluate(`(async () => {
    document.querySelector(".dbg").dispatchEvent(new KeyboardEvent("keydown", { key: "c", ctrlKey: true, bubbles: true }));
    await new Promise((r) => setTimeout(r, 250));
    const res = await window.__dbPanelCtx.api.readClipboardText();
    return res && res.ok ? res.text : "";
  })()`);
  check("剪贴板内容为 TSV 行", typeof copied === "string" && copied.includes("row-1") && copied.includes("\t"), copied);

  console.log("== 统一封装的下拉组件（.pv-select）==");
  const dropdown = await evaluate(`(() => {
    const wrap = [...document.querySelectorAll(".dbg-toolbar .db-select")].find((w) => w.querySelector("input.dbg-autorefresh"));
    if (!wrap) return { found: false };
    const trigger = wrap.querySelector(".pv-select-trigger");
    trigger.click();
    const openNow = !wrap.querySelector(".pv-select-menu").classList.contains("hidden");
    const renderedLikeApp = !!wrap.querySelector(".pv-select-caret") && !!wrap.querySelector(".pv-select-option .pv-select-check");
    const labels = [...wrap.querySelectorAll(".pv-select-option")].map((o) => o.dataset.label);
    [...wrap.querySelectorAll(".pv-select-option")].find((o) => o.dataset.value === "15").click();
    return {
      found: true,
      openNow,
      renderedLikeApp,
      labels,
      value: wrap.querySelector("input.dbg-autorefresh").value,
      label: wrap.querySelector(".pv-select-value").textContent,
      closed: wrap.querySelector(".pv-select-menu").classList.contains("hidden"),
      active: !!wrap.querySelector(".pv-select-option.active"),
    };
  })()`) || {};
  check("下拉点击展开并列出 4 个选项", dropdown.found && dropdown.openNow && dropdown.labels && dropdown.labels.length === 4, dropdown);
  check("使用统一 .pv-select 结构（caret / check）", dropdown.renderedLikeApp === true, dropdown);
  check("选择后回写隐藏输入与标签并关闭", dropdown.value === "15" && dropdown.label === "每 15 秒" && dropdown.closed === true, dropdown);
  check("选中项高亮", dropdown.active === true, dropdown);
  await evaluate(`(() => {
    const wrap = [...document.querySelectorAll(".dbg-toolbar .db-select")].find((w) => w.querySelector("input.dbg-autorefresh"));
    wrap.querySelector(".pv-select-trigger").click();
    [...wrap.querySelectorAll(".pv-select-option")].find((o) => o.dataset.value === "0").click();
  })()`);

  console.log("== 控制台默认库 / schema 下拉（统一 UiSelect）==");
  // 先选中数据源，再用面板工具栏新建控制台
  await evaluate(`(() => {
    const row = document.querySelector('.dbt-node.dbt-source[data-source=${JSON.stringify(srcId)}]');
    if (row) row.click();
  })()`);
  await sleep(400);
  await evaluate(`(() => {
    const btn = document.querySelector('.dbp-top [data-action="new-console"]');
    if (btn) btn.click();
  })()`);
  let scopeReady = await waitFor(`!!document.querySelector(".dbc-scope-select")`, 15000);
  if (!scopeReady) {
    // 回退：数据源节点上的悬停按钮直接开控制台
    await evaluate(`(() => {
      const row = document.querySelector('.dbt-node.dbt-source[data-source=${JSON.stringify(srcId)}]');
      const btn = row && row.querySelector('[data-action="new-console"]');
      if (btn) btn.click();
    })()`);
    scopeReady = await waitFor(`!!document.querySelector(".dbc-scope-select")`, 15000);
  }
  if (!scopeReady) {
    const diag = await evaluate(`({
      consoles: document.querySelectorAll(".dbc").length,
      hosts: document.querySelectorAll(".dbc-scope").length,
      html: (document.querySelector(".dbc-scope") || {}).innerHTML ? "has-html" : "empty",
      tabs: [...document.querySelectorAll(".dbp-tab-label")].map((t) => t.textContent),
      uiSelect: typeof (window.UiSelect && window.UiSelect.markup),
    })`);
    console.log("  诊断:", JSON.stringify(diag));
  }
  const scope = scopeReady
    ? await evaluate(`(() => {
        const host = document.querySelector(".dbc-scope");
        const input = host.querySelector("input[data-select-input]");
        const trigger = host.querySelector(".pv-select-trigger");
        trigger.click();
        const values = [...host.querySelectorAll(".pv-select-option")].map((o) => o.dataset.value);
        const first = host.querySelectorAll(".pv-select-option")[0];
        if (first) first.click();
        return {
          current: input.value,
          values,
          label: trigger.querySelector(".pv-select-value").textContent,
          closed: host.querySelector(".pv-select-menu").classList.contains("hidden"),
        };
      })()`)
    : null;
  check(
    "控制台显示默认库/schema 下拉并可切换",
    !!scope && scope.values.includes("main") && scope.current === "main" && scope.label === "main" && scope.closed === true,
    scope
  );

  console.log("== 视图持久化（刷新后恢复）==");
  const stored = await evaluate(`(() => {
    const key = Object.keys(localStorage).find((k) => k.startsWith("piDesktop.dbView."));
    return key ? localStorage.getItem(key) : "";
  })()`);
  check("已写入视图持久化", typeof stored === "string" && stored.includes("wb_t"), String(stored).slice(0, 160));

  await evaluate(`location.reload()`);
  await sleep(1500);
  await waitFor(`!!window.WorkspaceTabs && document.getElementById("boot-screen").classList.contains("hidden")`, 60000, "刷新后启动");
  await openDbPanel();
  await waitFor(`!!document.querySelector(".dbp-tab-label")`, 30000, "表页恢复");
  const restoredLabels = await evaluate(`[...document.querySelectorAll(".dbp-tab-label")].map((l) => l.textContent)`);
  check("刷新后表页标签恢复", Array.isArray(restoredLabels) && restoredLabels.some((l) => l.includes("wb_t")), restoredLabels);
  await evaluate(`(() => {
    const tab = [...document.querySelectorAll(".dbp-tab")].find((t) => (t.dataset.tip || t.textContent || "").includes("wb_t"));
    if (tab) tab.click();
  })()`);
  await waitFor(`document.querySelectorAll(".dbg-table tbody tr[data-row]").length === 5`, 30000, "wb_t 恢复后数据");
  const rowsAfterReload = await evaluate(`document.querySelectorAll(".dbg-table tbody tr[data-row]").length`);
  check("恢复后 wb_t 数据已加载（5 行）", rowsAfterReload === 5, rowsAfterReload);

  try {
    const { data } = await send("Page.captureScreenshot", { format: "png" });
    fs.writeFileSync(`${SHOT_DIR}/cdp-db-workbench-check.png`, Buffer.from(data, "base64"));
  } catch {
    // 截图仅作佐证，超时不影响功能结论
  }

  console.log(failures ? `\n共 ${failures} 项失败` : "\n全部通过");
  process.exit(failures ? 1 : 0);
}

main().catch((error) => {
  console.error("执行出错:", error.message || error);
  process.exit(2);
});
