// 数据库控制台「结果标签页」端到端验证：
// 内置 SQLite 开控制台 → 运行全部（2 条语句）→ 出现 2 个结果标签、仅 1 个激活面板 →
// 点击切换标签 → 关闭一个结果 → 运行错误语句出现错误标签与 AI 修复 → 截图。
// 前置：node tools/start.js --remote-debugging-port=9333 --user-data-dir=/tmp/db-rtabs-e2e
"use strict";
const PORT = process.env.CDP_PORT || 9333;
const fs = require("fs");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let ws;
let msgId = 0;
const pending = new Map();
let failures = 0;

function check(name, cond, extra) {
  if (cond) console.log(`  ✓ ${name}`);
  else {
    failures++;
    console.log(`  ✗ ${name}${extra ? " — " + JSON.stringify(extra).slice(0, 400) : ""}`);
  }
}

function send(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = ++msgId;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
}

async function evaluate(expression) {
  const res = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
  if (res.exceptionDetails) {
    throw new Error(
      JSON.stringify(res.exceptionDetails).slice(0, 500) + "\n  表达式: " + expression.slice(0, 300)
    );
  }
  return res.result ? res.result.value : undefined;
}

async function waitFor(expr, timeoutMs = 30000, label = expr) {
  const t0 = Date.now();
  for (;;) {
    if (await evaluate(expr)) return;
    if (Date.now() - t0 > timeoutMs) throw new Error(`waitFor 超时: ${label}`);
    await sleep(250);
  }
}

const SNAP = `(() => ({
  resultsHidden: document.querySelector(".dbc-results") ? document.querySelector(".dbc-results").hidden : null,
  tabs: [...document.querySelectorAll(".dbc-results .dbr-tab")].map((t) => ({
    sql: t.querySelector(".dbr-tab-sql").textContent,
    meta: t.querySelector(".dbr-tab-meta").textContent,
    active: t.classList.contains("active"),
    error: t.classList.contains("error"),
  })),
  panes: [...document.querySelectorAll(".dbc-results .dbr-pane")].map((p) => p.classList.contains("active")),
  activeErr: !!document.querySelector(".dbr-pane.active .dbr-error"),
  aiFix: !!document.querySelector('.dbr-pane.active [data-caction="ai-fix"]'),
  activeGridRows: document.querySelectorAll(".dbr-pane.active .dbr-body tbody tr").length,
  activeCount: document.querySelector(".dbr-pane.active .dbr-count") ? document.querySelector(".dbr-pane.active .dbr-count").textContent : null,
}))()`;

async function shot(file) {
  const { data } = await send("Page.captureScreenshot", { format: "png" });
  fs.writeFileSync(file, Buffer.from(data, "base64"));
}

async function main() {
  const res = await fetch(`http://127.0.0.1:${PORT}/json`);
  const target = (await res.json()).find((t) => t.type === "page" && t.url.includes("index.html"));
  if (!target) throw new Error("找不到 index.html 页面");
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  ws.onmessage = (e) => {
    const msg = JSON.parse(e.data);
    if (msg.id && pending.has(msg.id)) {
      pending.get(msg.id).resolve(msg.result || {});
      pending.delete(msg.id);
    }
  };
  await send("Runtime.enable");
  await send("Page.enable");

  console.log("== 启动并打开数据库面板 ==");
  await waitFor(`!!window.WorkspaceTabs && document.getElementById("boot-screen").classList.contains("hidden")`);
  await evaluate(`(() => { if (document.getElementById("db-panel").classList.contains("hidden")) WorkspaceTabs.togglePanel("db"); })()`);
  await waitFor(`document.getElementById("db-panel").classList.contains("hidden") === false && !!document.getElementById("dbp-tree")`);

  console.log("== 准备 SQLite 数据源并打开控制台 ==");
  const dbDir = require("path").join(__dirname, "..", ".tmp-e2e");
  fs.mkdirSync(dbDir, { recursive: true });
  const dbFile = require("path").join(dbDir, "e2e-rtabs.db").replace(/\\/g, "/");
  if (!fs.existsSync(dbFile)) fs.closeSync(fs.openSync(dbFile, "w")); // 空文件即可，node:sqlite 会初始化
  const srcId = await evaluate(`(async () => {
    const api = window.__dbPanelCtx.api;
    const lst = await api.dbListSources();
    const old = lst.ok && lst.sources.find((s) => s.name === "e2e-sqlite");
    if (old) return old.id;
    const r = await api.dbSaveSource({ type: "sqlite", name: "e2e-sqlite", filePath: ${JSON.stringify(dbFile)} });
    if (!r.ok) throw new Error(r.error);
    return r.source.id;
  })()`);
  check("SQLite 数据源就绪", typeof srcId === "string" && srcId.length > 0, srcId);
  await evaluate(`(async () => {
    const r = await window.__dbPanelCtx.api.dbConnect(${JSON.stringify(srcId)});
    if (!r.ok) throw new Error(r.error);
    return true;
  })()`);
  // 重复运行时控制台标签可能已存在 → 重载归零
  await evaluate(`location.reload()`);
  await sleep(1500);
  await waitFor(`!!window.WorkspaceTabs && document.getElementById("boot-screen").classList.contains("hidden")`, 60000);
  await evaluate(`(() => { if (document.getElementById("db-panel").classList.contains("hidden")) WorkspaceTabs.togglePanel("db"); })()`);
  await waitFor(`!!document.querySelector('.dbt-node.dbt-source[data-source=${JSON.stringify(srcId)}]')`);
  await evaluate(`document.querySelector('.dbt-node.dbt-source[data-source=${JSON.stringify(srcId)}] [data-action="new-console"]').click()`);
  await waitFor(`!!document.querySelector(".dbc-input")`);
  check("控制台已打开", true);

  console.log("== 运行全部：2 条语句 ==");
  await evaluate(`(() => {
    const ta = document.querySelector(".dbc-input");
    ta.value = "SELECT 1 AS a, 'hello' AS msg;\\nSELECT 2 AS b;";
    ta.dispatchEvent(new Event("input", { bubbles: true }));
    document.querySelector('[data-caction="run-all"]').click();
  })()`);
  await waitFor(`document.querySelectorAll(".dbc-results .dbr-tab").length === 2`);
  let s = await evaluate(SNAP);
  check("结果区可见", s.resultsHidden === false, s.resultsHidden);
  check("2 个结果标签", s.tabs.length === 2, s.tabs);
  check("仅 1 个激活标签/面板", s.tabs.filter((t) => t.active).length === 1 && s.panes.filter(Boolean).length === 1, s);
  check("最新结果在最左且激活", s.tabs[0].active && s.tabs[0].sql.includes("SELECT 2"), s.tabs);
  check("行数徽标正确", s.tabs.every((t) => t.meta === "1 行"), s.tabs.map((t) => t.meta));
  check("激活面板有网格行", s.activeGridRows === 1, s.activeGridRows);

  console.log("== 点击切换标签 ==");
  await evaluate(`document.querySelectorAll(".dbc-results .dbr-tab")[1].click()`);
  await sleep(200);
  s = await evaluate(SNAP);
  check("第二个标签激活", s.tabs[1].active && s.panes[1] === true && s.panes[0] === false, s);
  check("面板头部计数正确", !!s.activeCount && s.activeCount.includes("1 行"), s.activeCount);

  console.log("== 关闭一个结果 ==");
  await evaluate(`document.querySelectorAll(".dbc-results .dbr-tab .dbr-tab-close")[1].click()`);
  await sleep(200);
  s = await evaluate(SNAP);
  check("剩余 1 个标签", s.tabs.length === 1, s.tabs);
  check("仍有激活面板", s.tabs[0] && s.tabs[0].active && s.panes[0] === true, s);

  console.log("== 错误语句：错误标签 + AI 修复 ==");
  await evaluate(`(() => {
    const ta = document.querySelector(".dbc-input");
    ta.value = "SELECT * FROM no_such_table_xyz;";
    ta.dispatchEvent(new Event("input", { bubbles: true }));
    document.querySelector('[data-caction="run"]').click();
  })()`);
  await waitFor(`document.querySelectorAll(".dbc-results .dbr-tab").length === 2`);
  s = await evaluate(SNAP);
  check("错误标签出现在最左且激活", s.tabs[0].error && s.tabs[0].active, s.tabs);
  check("错误标签徽标为「错误」", s.tabs[0].meta === "错误", s.tabs[0]);
  check("激活面板显示错误体", s.activeErr, s.activeErr);
  check("AI 修复按钮仍在", s.aiFix, s.aiFix);
  await shot("db-result-tabs.png");

  console.log("== 全部关闭后结果区隐藏 ==");
  await evaluate(`document.querySelectorAll(".dbc-results .dbr-tab .dbr-tab-close").forEach((b) => b.click())`);
  await sleep(200);
  s = await evaluate(SNAP);
  check("结果区隐藏", s.resultsHidden === true, s.resultsHidden);

  console.log(failures ? `\n共 ${failures} 项失败` : "\n全部通过");
  process.exit(failures ? 1 : 0);
}

main().catch((err) => {
  console.error("执行出错:", err.message || err);
  process.exit(2);
});
