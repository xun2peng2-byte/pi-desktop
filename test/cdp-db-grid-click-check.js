// 数据表格「前面一部分点击不了」回归验证：
// 根因是 .dbg-empty（absolute inset:0 覆盖层）的 hidden 属性被类选择器 display:flex 覆盖失效，
// 透明遮罩挡住表格第一屏。本脚本验证：
//   1) .dbg-empty 有数据时 computed display 为 none（hidden 生效）
//   2) 第一屏每行的 elementFromPoint 命中 td（不再被遮罩拦截）
//   3) 点击行能选中、双击单元格能打开编辑器
// 前置：node tools/start.js --remote-debugging-port=9555 --user-data-dir=C:/tmp/dbgrid-e2e（独立实例！）
"use strict";
const PORT = process.env.CDP_PORT || 9555;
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

  console.log("== 打开数据库面板并造数据 ==");
  await waitFor(`!!window.WorkspaceTabs && document.getElementById("boot-screen").classList.contains("hidden")`, 60000);
  await evaluate(`(() => { if (document.getElementById("db-panel").classList.contains("hidden")) WorkspaceTabs.togglePanel("db"); })()`);
  await waitFor(`document.getElementById("db-panel").classList.contains("hidden") === false && !!document.getElementById("dbp-tree")`);

  const srcId = await evaluate(`(async () => {
    const api = window.__dbPanelCtx.api;
    const lst = await api.dbListSources();
    const old = lst.ok && lst.sources.find((s) => s.name === "e2e-gridclick");
    if (old && old.type === "sqlite") return old.id;
    if (old) await api.dbDeleteSource(old.id); // 早期运行残留的 pglite 同名源
    const r = await api.dbSaveSource({ type: "sqlite", name: "e2e-gridclick", filePath: "C:/tmp/dbgrid-e2e.sqlite" });
    if (!r.ok) throw new Error(r.error);
    return r.source.id;
  })()`);
  check("SQLite 数据源就绪", typeof srcId === "string" && srcId.length > 0, srcId);

  await evaluate(`(async () => {
    const api = window.__dbPanelCtx.api;
    const r = await api.dbConnect(${JSON.stringify(srcId)});
    if (!r.ok) throw new Error(r.error);
    const q1 = await api.dbQuery(${JSON.stringify(srcId)}, "CREATE TABLE IF NOT EXISTS click_t(id INTEGER PRIMARY KEY, name TEXT)");
    if (!q1.ok) throw new Error(q1.error);
    const q2 = await api.dbQuery(${JSON.stringify(srcId)},
      "WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n < 200) INSERT INTO click_t(name) SELECT 'row-' || n FROM seq WHERE n NOT IN (SELECT id FROM click_t)");
    if (!q2.ok) throw new Error(q2.error);
    return true;
  })()`);
  check("click_t 200 行就绪", true);

  await evaluate(`location.reload()`);
  await sleep(1500);
  await waitFor(`!!window.WorkspaceTabs && document.getElementById("boot-screen").classList.contains("hidden")`, 60000);
  await evaluate(`(() => { if (document.getElementById("db-panel").classList.contains("hidden")) WorkspaceTabs.togglePanel("db"); })()`);
  await waitFor(`!!document.querySelector('.dbt-node.dbt-source[data-source=${JSON.stringify(srcId)}]')`);

  console.log("== 打开 click_t 表格 ==");
  await evaluate(`(() => {
    const row = document.querySelector('.dbt-node.dbt-source[data-source=${JSON.stringify(srcId)}]');
    if (row && !row.querySelector('.dbt-caret').classList.contains('open')) row.click();
  })()`);
  await waitFor(`!!document.querySelector('.dbt-node[data-kind="db"]')`);
  await evaluate(`(() => {
    const row = document.querySelector('.dbt-node[data-kind="db"]');
    if (row && !row.querySelector('.dbt-caret').classList.contains('open')) row.click();
  })()`);
  await waitFor(`!!document.querySelector('.dbt-node[data-table="click_t"]')`);
  // 双击打开表格标签
  await evaluate(`(() => {
    const n = document.querySelector('.dbt-node[data-table="click_t"]');
    n.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
  })()`);
  await waitFor(`!!document.querySelector(".dbg-table tbody tr td[data-ri]")`, 30000, "表格行渲染");
  await sleep(400);

  console.log("== 遮挡与点击验证 ==");
  const env = await evaluate(`(() => {
    const empty = document.querySelector(".dbg-empty");
    const scroll = document.querySelector(".dbg-scroll");
    return {
      emptyDisplay: getComputedStyle(empty).display,
      emptyHiddenAttr: empty.hidden,
      emptyText: empty.textContent,
      rows: document.querySelectorAll(".dbg-table tbody tr").length,
      scrollH: scroll.clientHeight,
    };
  })()`);
  check(".dbg-empty computed display 为 none（hidden 生效）", env.emptyDisplay === "none", env);
  check(".dbg-empty 无残留文字", env.emptyText === "", env.emptyText);
  check("表格已渲染行", env.rows > 10, env.rows);

  // 第一屏内抽样若干行：元素命中测试必须落在 td 上（而不是 .dbg-empty 遮罩）
  const hits = await evaluate(`(() => {
    const out = [];
    const rows = [...document.querySelectorAll(".dbg-table tbody tr")].slice(0, 8);
    for (const tr of rows) {
      const td = tr.querySelector('td[data-ri][data-col="name"]') || tr.querySelector("td[data-ri]");
      const r = td.getBoundingClientRect();
      const el = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      out.push({ ri: td.dataset.ri, hit: el ? (el.closest("td") === td ? "td" : el.className || el.tagName) : "null" });
    }
    return out;
  })()`);
  check("前 8 行 elementFromPoint 全部命中 td", hits.every((h) => h.hit === "td"), hits);

  // 真实鼠标事件点击第二行的行号单元格 → 行被选中
  await evaluate(`(() => {
    const td = document.querySelector('.dbg-table tbody tr[data-row="1"] td.dbg-rn');
    const r = td.getBoundingClientRect();
    const opts = { bubbles: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 };
    td.dispatchEvent(new MouseEvent("pointerdown", opts));
    td.dispatchEvent(new MouseEvent("click", opts));
  })()`);
  await sleep(200);
  const selected = await evaluate(`(() => {
    const tr = document.querySelector(".dbg-table tbody tr.selected");
    return tr ? tr.dataset.row : null;
  })()`);
  check("点击后行被选中", selected === "1", selected);

  // 双击单元格 → 内联编辑器出现
  await evaluate(`(() => {
    const td = document.querySelector('.dbg-table tbody tr[data-row="2"] td[data-col="name"]');
    const r = td.getBoundingClientRect();
    const opts = { bubbles: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 };
    td.dispatchEvent(new MouseEvent("dblclick", opts));
  })()`);
  await sleep(200);
  const editor = await evaluate(`!!document.querySelector(".dbg-editor input, .dbg-editor textarea")`);
  check("双击后内联编辑器打开", editor === true);

  await shot("test/cdp-db-grid-click-check.png");
  console.log(failures ? `\n有 ${failures} 项失败` : "\n全部通过");
  process.exit(failures ? 1 : 0);
}

main().catch((e) => {
  console.error("执行出错:", e.message);
  process.exit(2);
});
