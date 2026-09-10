// 视觉核对：打开数据库面板的自动刷新下拉，截图留证（下拉使用统一 .pv-select 外观）
"use strict";

const { createCdpClient } = require("./cdp-client");
const fs = require("fs");
const PORT = process.env.CDP_PORT || 9561;
const TEST_ROOT = process.env.PI_TEST_ROOT || "C:/tmp";
const SHOT_DIR = process.env.CDP_SCREENSHOT_DIR || process.env.PI_TEST_ARTIFACT_DIR || TEST_ROOT;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let send;
let evaluate;

async function waitFor(expr, timeoutMs = 60000, label = expr) {
  const t0 = Date.now();
  for (;;) {
    if (await evaluate(expr)) return;
    if (Date.now() - t0 > timeoutMs) throw new Error(`waitFor 超时: ${label}`);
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

  await waitFor(`!!window.WorkspaceTabs && document.getElementById("boot-screen").classList.contains("hidden")`);
  // 关闭启动时可能弹出的发行说明弹框，避免遮住待截图区域
  await evaluate(`(() => {
    for (const m of document.querySelectorAll(".modal-overlay:not(.hidden)")) {
      const btn = [...m.querySelectorAll("button")].pop();
      if (btn) btn.click();
    }
  })()`);
  await sleep(400);
  const dbFile = (TEST_ROOT + "/db-dropdown-shot.sqlite").replace(/\\/g, "/");
  fs.mkdirSync(TEST_ROOT, { recursive: true });
  if (!fs.existsSync(dbFile)) fs.writeFileSync(dbFile, "");
  const srcId = await evaluate(`(async () => {
    const api = window.__dbPanelCtx.api;
    const lst = await api.dbListSources();
    const old = lst.ok && lst.sources.find((s) => s.name === "e2e-dropdown");
    const id = old ? old.id : (await api.dbSaveSource({ type: "sqlite", name: "e2e-dropdown", filePath: ${JSON.stringify(dbFile)} })).source.id;
    await api.dbConnect(id);
    await api.dbQuery(id, "CREATE TABLE IF NOT EXISTS shot_t(id INTEGER PRIMARY KEY, name TEXT)");
    await api.dbQuery(id, "DELETE FROM shot_t");
    await api.dbQuery(id, "INSERT INTO shot_t(id, name) VALUES (1,'alpha'),(2,'beta'),(3,'gamma')");
    return id;
  })()`);

  await evaluate(`(() => { if (!WorkspaceTabs.isActive("db")) WorkspaceTabs.togglePanel("db"); })()`);
  await waitFor(`!document.getElementById("db-panel").classList.contains("hidden")`);
  await waitFor(`!!document.querySelector('.dbt-node.dbt-source[data-source=${JSON.stringify(srcId)}]')`);
  await evaluate(`(() => {
    const row = document.querySelector('.dbt-node.dbt-source[data-source=${JSON.stringify(srcId)}]');
    if (!row.querySelector(".dbt-caret").classList.contains("open")) row.click();
  })()`);
  await waitFor(`!!document.querySelector('.dbt-node[data-kind="db"]')`);
  await evaluate(`(() => {
    const row = document.querySelector('.dbt-node[data-kind="db"]');
    if (!row.querySelector(".dbt-caret").classList.contains("open")) row.click();
  })()`);
  await waitFor(`!!document.querySelector('.dbt-node[data-table="shot_t"]')`);
  await evaluate(`document.querySelector('.dbt-node[data-table="shot_t"]').dispatchEvent(new MouseEvent("dblclick", { bubbles: true }))`);
  await waitFor(`document.querySelectorAll(".dbg-table tbody tr[data-row]").length === 3`);
  await sleep(400);
  await evaluate(`(() => {
    const wrap = [...document.querySelectorAll(".dbg-toolbar .db-select")].find((w) => w.querySelector("input.dbg-autorefresh"));
    wrap.querySelector(".pv-select-trigger").click();
  })()`);
  await sleep(400);
  const { data } = await send("Page.captureScreenshot", { format: "png" });
  const file = `${SHOT_DIR}/cdp-db-dropdown-shot.png`;
  fs.writeFileSync(file, Buffer.from(data, "base64"));
  console.log(`截图已保存: ${file}`);

  // 控制台工具栏的默认库 / schema 下拉（同一 UiSelect 组件）
  await evaluate(`document.querySelector(".dbg-toolbar .pv-select-trigger").click()`);
  await evaluate(`(() => {
    const row = document.querySelector('.dbt-node.dbt-source[data-source=${JSON.stringify(srcId)}]');
    const btn = row && row.querySelector('[data-action="new-console"]');
    if (btn) btn.click();
  })()`);
  await waitFor(`!!document.querySelector(".dbc-scope-select")`, 20000);
  await evaluate(`document.querySelector(".dbc-scope-select .pv-select-trigger").click()`);
  await sleep(400);
  const shot2 = await send("Page.captureScreenshot", { format: "png" });
  const file2 = `${SHOT_DIR}/cdp-db-console-scope-shot.png`;
  fs.writeFileSync(file2, Buffer.from(shot2.data, "base64"));
  console.log(`截图已保存: ${file2}`);
  process.exit(0);
}

main().catch((error) => {
  console.error("执行出错:", error.message || error);
  process.exit(2);
});
