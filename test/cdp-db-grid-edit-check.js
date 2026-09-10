// 表网格批量操作回归验证（DataGrip 式交互）：
//   1) 点行号选中；Shift 连选；Ctrl 多选；删除按钮文案带数量
//   2) Delete 键标记删除（手动提交模式），再按一次取消标记
//   3) 添加行即添即输：编辑器自动打开，Tab 顺序跳格，提交后落库
//   4) 右键菜单出现，克隆行生成预填新行
// 前置：独立实例（test_run 注入 CDP_PORT / PI_TEST_ROOT / PI_TEST_ARTIFACT_DIR）
"use strict";

const { createCdpClient } = require("./cdp-client");
const fs = require("fs");
const PORT = process.env.CDP_PORT || 9557;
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
    console.log(`  ✗ ${name}${extra ? " — " + JSON.stringify(extra).slice(0, 400) : ""}`);
  }
}

async function waitFor(expr, timeoutMs = 30000, label = expr) {
  const t0 = Date.now();
  for (;;) {
    if (await evaluate(expr)) return;
    if (Date.now() - t0 > timeoutMs) throw new Error(`waitFor 超时: ${label}`);
    await sleep(250);
  }
}

/** 在行号单元格上模拟一次真实点击（pointerdown/up/click，可带修饰键） */
async function clickRowNo(ri, mods = {}) {
  await evaluate(`(() => {
    const td = document.querySelector('.dbg-table tbody tr[data-row="${ri}"] td.dbg-rn');
    const r = td.getBoundingClientRect();
    const opts = { bubbles: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, ...${JSON.stringify(mods)} };
    td.dispatchEvent(new MouseEvent("pointerdown", opts));
    td.dispatchEvent(new MouseEvent("pointerup", opts));
    td.dispatchEvent(new MouseEvent("click", opts));
  })()`);
  await sleep(150);
}

async function main() {
  const res = await fetch(`http://127.0.0.1:${PORT}/json`);
  const target = (await res.json()).find((t) => t.type === "page" && t.url.includes("index.html"));
  if (!target) throw new Error("找不到 index.html 页面");
  ws = new WebSocket(target.webSocketDebuggerUrl);
  ({ send, evaluate } = createCdpClient(ws));
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  await send("Runtime.enable");
  await send("Page.enable");

  console.log("== 面板与数据源 ==");
  await waitFor(`!!window.WorkspaceTabs && document.getElementById("boot-screen").classList.contains("hidden")`, 60000);
  await evaluate(`localStorage.setItem("piDesktop.dbTxMode", "manual")`);
  await evaluate(`(() => { if (document.getElementById("db-panel").classList.contains("hidden")) WorkspaceTabs.togglePanel("db"); })()`);
  await waitFor(`document.getElementById("db-panel").classList.contains("hidden") === false && !!document.getElementById("dbp-tree")`);

  const dbFile = (TEST_ROOT + "/dbgrid-edit-e2e.sqlite").replace(/\\/g, "/"); // 统一正斜杠，避免 JSON 转义反斜杠
  fs.mkdirSync(TEST_ROOT, { recursive: true });
  if (!fs.existsSync(dbFile)) fs.writeFileSync(dbFile, ""); // sqlite 源要求文件已存在，0 字节文件合法

  const srcId = await evaluate(`(async () => {
    const api = window.__dbPanelCtx.api;
    const lst = await api.dbListSources();
    const old = lst.ok && lst.sources.find((s) => s.name === "e2e-gridedit");
    if (old) return old.id;
    const r = await api.dbSaveSource({ type: "sqlite", name: "e2e-gridedit", filePath: ${JSON.stringify(dbFile)} });
    if (!r.ok) throw new Error(r.error);
    return r.source.id;
  })()`);
  check("SQLite 数据源就绪", typeof srcId === "string" && srcId.length > 0, srcId);

  await evaluate(`(async () => {
    const api = window.__dbPanelCtx.api;
    const r = await api.dbConnect(${JSON.stringify(srcId)});
    if (!r.ok) throw new Error(r.error);
    const q1 = await api.dbQuery(${JSON.stringify(srcId)}, "CREATE TABLE IF NOT EXISTS edit_t(id INTEGER PRIMARY KEY, name TEXT, note TEXT)");
    if (!q1.ok) throw new Error(q1.error);
    await api.dbQuery(${JSON.stringify(srcId)}, "DELETE FROM edit_t");
    const q2 = await api.dbQuery(${JSON.stringify(srcId)},
      "WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n < 10) INSERT INTO edit_t(name, note) SELECT 'row-' || n, 'note-' || n FROM seq");
    if (!q2.ok) throw new Error(q2.error);
    return true;
  })()`);
  check("edit_t 10 行就绪", true);

  console.log("== 打开 edit_t 表格 ==");
  await evaluate(`location.reload()`); // 重载让树带上已连接状态（与既有 grid-click 脚本一致）
  await sleep(1500);
  await waitFor(`!!window.WorkspaceTabs && document.getElementById("boot-screen").classList.contains("hidden")`, 60000);
  await evaluate(`(() => { if (document.getElementById("db-panel").classList.contains("hidden")) WorkspaceTabs.togglePanel("db"); })()`);
  await waitFor(`!!document.querySelector('.dbt-node.dbt-source[data-source=${JSON.stringify(srcId)}]')`, 60000, "数据源节点");
  await evaluate(`(() => {
    const row = document.querySelector('.dbt-node.dbt-source[data-source=${JSON.stringify(srcId)}]');
    if (row && !row.querySelector('.dbt-caret').classList.contains('open')) row.click();
  })()`);
  await waitFor(`!!document.querySelector('.dbt-node[data-kind="db"]')`);
  await evaluate(`(() => {
    const row = document.querySelector('.dbt-node[data-kind="db"]');
    if (row && !row.querySelector('.dbt-caret').classList.contains('open')) row.click();
  })()`);
  await waitFor(`!!document.querySelector('.dbt-node[data-table="edit_t"]')`);
  await evaluate(`(() => {
    document.querySelector('.dbt-node[data-table="edit_t"]').dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
  })()`);
  await waitFor(`!!document.querySelector(".dbg-table tbody tr td[data-ri]")`, 30000, "表格行渲染");
  await sleep(400);
  // 关闭可能弹出的发行说明模态框
  await evaluate(`(() => {
    for (const m of document.querySelectorAll(".modal-overlay:not(.hidden)")) {
      const btn = [...m.querySelectorAll("button")].pop();
      if (btn) btn.click();
    }
  })()`);
  await sleep(300);

  const env = await evaluate(`(() => ({
    addLabel: document.querySelector('[data-gaction="add-row"] span:last-child').textContent,
    keysHint: !!document.querySelector(".dbg-keys"),
    delDisabled: document.querySelector('[data-gaction="delete-row"]').disabled,
  }))()`);
  check("添加行按钮文案", env.addLabel === "添加行", env);
  check("底部快捷键提示存在", env.keysHint === true, env);
  check("未选中时删除按钮禁用", env.delDisabled === true, env);

  console.log("== 多选：点选 / Shift 连选 / Ctrl 加选 ==");
  await clickRowNo(0);
  let sel = await evaluate(`[...document.querySelectorAll(".dbg-table tbody tr.selected")].map((t) => t.dataset.row)`);
  check("点选第 1 行", sel.join() === "0", sel);

  await clickRowNo(3, { shiftKey: true });
  sel = await evaluate(`[...document.querySelectorAll(".dbg-table tbody tr.selected")].map((t) => t.dataset.row)`);
  check("Shift 连选 0-3", sel.join() === "0,1,2,3", sel);

  await clickRowNo(5, { ctrlKey: true });
  sel = await evaluate(`[...document.querySelectorAll(".dbg-table tbody tr.selected")].map((t) => t.dataset.row)`);
  check("Ctrl 加选第 6 行", sel.join() === "0,1,2,3,5", sel);

  const delLabel = await evaluate(`document.querySelector('[data-gaction="delete-row"] .dbg-del-label').textContent`);
  check("删除按钮显示数量", delLabel === "删除 5 行", delLabel);

  console.log("== Delete 键标记 / 再按取消 ==");
  await evaluate(`document.querySelector(".dbg").dispatchEvent(new KeyboardEvent("keydown", { key: "Delete", bubbles: true }))`);
  await sleep(250);
  let marked = await evaluate(`document.querySelectorAll(".dbg-table tbody tr.row-deleted").length`);
  check("Delete 标记 5 行删除", marked === 5, marked);
  const pending = await evaluate(`document.querySelector(".dbg-pending-n") ? document.querySelector(".dbg-pending-n").textContent : ""`);
  check("待定更改计数 5", pending.includes("5"), pending);

  await evaluate(`document.querySelector(".dbg").dispatchEvent(new KeyboardEvent("keydown", { key: "Delete", bubbles: true }))`);
  await sleep(250);
  marked = await evaluate(`document.querySelectorAll(".dbg-table tbody tr.row-deleted").length`);
  check("再按 Delete 取消标记", marked === 0, marked);

  console.log("== 添加行：即添即输 + Tab 连续录入 ==");
  await evaluate(`document.querySelector('[data-gaction="add-row"]').click()`);
  await sleep(250);
  let st = await evaluate(`(() => {
    const ed = document.querySelector(".dbg-editor input, .dbg-editor textarea");
    const newTr = document.querySelector("tr[data-new]");
    return { editorOpen: !!ed, newRow: !!newTr, firstCell: ed && ed.closest("td").dataset.col };
  })()`);
  check("新行出现且编辑器自动打开在首列", st.editorOpen && st.newRow && st.firstCell === "id", st);

  // 输入 id=100，Tab 到 name
  await evaluate(`(() => {
    const ed = document.querySelector(".dbg-editor input");
    ed.value = "100";
    ed.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true }));
  })()`);
  await sleep(300);
  st = await evaluate(`(() => {
    const ed = document.querySelector(".dbg-editor input, .dbg-editor textarea");
    return { col: ed && ed.closest("td").dataset.col };
  })()`);
  check("Tab 跳到 name 列", st.col === "name", st);

  await evaluate(`(() => {
    const ed = document.querySelector(".dbg-editor input");
    ed.value = "bulk-added";
    ed.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true }));
  })()`);
  await sleep(300);
  st = await evaluate(`(() => {
    const ed = document.querySelector(".dbg-editor input, .dbg-editor textarea");
    const tr = document.querySelector("tr[data-new]");
    return { col: ed && ed.closest("td").dataset.col, cells: tr ? [...tr.querySelectorAll("td")].map((td) => td.textContent.trim()) : [] };
  })()`);
  check("Tab 跳到 note 列", st.col === "note", st);
  check("新行已带录入值", st.cells.some((c) => c.includes("bulk-added")), st.cells);

  // note 留空（Escape 取消）→ 该列保持 <默认>
  await evaluate(`(() => {
    document.querySelector(".dbg-editor input").dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  })()`);
  await sleep(200);
  st = await evaluate(`(() => {
    const td = document.querySelector('tr[data-new] td[data-col="note"]');
    return { note: td ? td.textContent.trim() : null };
  })()`);
  check("未填列显示 <默认>", st.note === "<默认>", st);

  console.log("== 提交新行落库 ==");
  await evaluate(`document.querySelector('[data-gaction="submit"]').click()`);
  await waitFor(`!document.querySelector("tr[data-new]") && !document.querySelector(".dbg-pending-n")`, 15000, "提交完成");
  const cnt = await evaluate(`(async () => {
    const r = await window.__dbPanelCtx.api.dbQuery(${JSON.stringify(srcId)}, "SELECT note FROM edit_t WHERE id = 100");
    if (!r.ok) throw new Error(r.error);
    return r.rows.length ? r.rows[0].note : "<无行>";
  })()`);
  check("新行已落库且 note 为 NULL（DEFAULT）", cnt === null, cnt);

  console.log("== 右键菜单 + 克隆行 ==");
  await evaluate(`(() => {
    const td = document.querySelector('.dbg-table tbody tr[data-row="1"] td[data-col="name"]');
    const r = td.getBoundingClientRect();
    td.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: r.left + 5, clientY: r.top + 5 }));
  })()`);
  await sleep(250);
  const menuItems = await evaluate(`[...document.querySelectorAll(".db-ctx-wrap [data-ctx]")].map((b) => b.dataset.ctx)`);
  check(
    "右键菜单出现（添加/克隆/删除 + 本地过滤）",
    menuItems.slice(0, 3).join() === "add,clone,del" && menuItems.includes("filter-eq") && menuItems.includes("filter-ne"),
    menuItems
  );

  await evaluate(`document.querySelector('.db-ctx-wrap [data-ctx="clone"]').click()`);
  await sleep(300);
  st = await evaluate(`(() => {
    const tr = document.querySelector("tr[data-new]");
    if (!tr) return {};
    // 克隆会顺带打开首列编辑器，按 Esc 关掉再读文本
    document.querySelector(".dbg-editor input, .dbg-editor textarea")?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    return { name: tr.querySelector('td[data-col="name"]').textContent.trim() };
  })()`);
  check("克隆行预填了原行 name", st.name === "row-2", st);

  // 清理：刷新丢弃未提交的克隆行；截图
  await evaluate(`document.querySelector('[data-gaction="refresh"]').click()`);
  await sleep(400);
  const { data } = await send("Page.captureScreenshot", { format: "png" });
  fs.writeFileSync(`${SHOT_DIR}/cdp-db-grid-edit-check.png`, Buffer.from(data, "base64"));

  console.log(failures ? `\n有 ${failures} 项失败` : "\n全部通过");
  process.exit(failures ? 1 : 0);
}

main().catch((e) => {
  console.error("执行出错:", e.message);
  process.exit(2);
});
