// 数据库「激活库/schema 子集」端到端验证：
// PGlite 沙箱造 4 schema（public + app_a/b/c）→ 选择器出现 → 取消勾选 app_b 树中消失且持久化 →
// 树搜索遵守可见性 → 清空 = 0/4 → 全选回归 null（后续新增自动可见）→ 截图。
// 前置：node tools/start.js --remote-debugging-port=9555 --user-data-dir=C:/tmp/db-groups-e2e（独立实例！）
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

const TREE_SNAP = `(() => ({
  scope: document.querySelector(".dbt-scope") ? document.querySelector(".dbt-scope .dbt-label").textContent.trim() : null,
  schemas: [...document.querySelectorAll('.dbt-node[data-kind="schema"]')].map((n) => n.dataset.grp),
  tables: [...document.querySelectorAll('.dbt-node[data-kind="table"]')].map((n) => n.dataset.table),
  empties: [...document.querySelectorAll(".dbt-node.dbt-empty")].map((n) => n.textContent.trim()),
  popOpen: !!document.querySelector(".db-scope-pop"),
  checks: [...document.querySelectorAll(".db-scope-pop input[data-grp-name]")].map((i) => ({ name: i.dataset.grpName, on: i.checked })),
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
  // 重复运行时 localStorage 可能已恢复出 db 标签，toggle 会变关闭 → 仅在隐藏时打开
  await evaluate(`(() => { if (document.getElementById("db-panel").classList.contains("hidden")) WorkspaceTabs.togglePanel("db"); })()`);
  await waitFor(`document.getElementById("db-panel").classList.contains("hidden") === false && !!document.getElementById("dbp-tree")`);

  console.log("== 建沙箱并造 4 个 schema ==");
  // 幂等：同名沙箱存在则复用（上一次运行残留的 schema/表也保留，DDL 用 IF NOT EXISTS）
  const srcId = await evaluate(`(async () => {
    const api = window.__dbPanelCtx.api;
    const lst = await api.dbListSources();
    const old = lst.ok && lst.sources.find((s) => s.name === "e2e-sandbox");
    if (old) return old.id;
    const res = await api.dbSaveSource({ type: "pglite", name: "e2e-sandbox" });
    if (!res.ok) throw new Error(res.error);
    return res.source.id;
  })()`);
  check("沙箱数据源已创建", typeof srcId === "string" && srcId.length > 0, srcId);
  // 归位起点：清掉上一轮可能残留的可见性选择
  await evaluate(`window.__dbPanelCtx.api.dbSetActiveGroups(${JSON.stringify(srcId)}, null)`);

  await evaluate(`(async () => {
    const api = window.__dbPanelCtx.api;
    const r = await api.dbConnect(${JSON.stringify(srcId)});
    if (!r.ok) throw new Error(r.error);
    const stmts = [
      "CREATE SCHEMA IF NOT EXISTS app_a", "CREATE SCHEMA IF NOT EXISTS app_b", "CREATE SCHEMA IF NOT EXISTS app_c",
      "CREATE TABLE IF NOT EXISTS app_a.t_a1(id int primary key)",
      "CREATE TABLE IF NOT EXISTS app_b.t_b1(id int primary key)",
      "CREATE TABLE IF NOT EXISTS public.t_pub(id int primary key)",
    ];
    for (const sql of stmts) {
      const q = await api.dbQuery(${JSON.stringify(srcId)}, sql);
      if (!q.ok) throw new Error(sql + " -> " + q.error);
    }
    return true;
  })()`);
  check("schema 与表已建好", true);

  // 重载页面归零渲染进程内存态（重复运行时面板可能已展开/收起过，点击会变成反向切换）
  await evaluate(`location.reload()`);
  await sleep(1500);
  await waitFor(`!!window.WorkspaceTabs && document.getElementById("boot-screen").classList.contains("hidden")`, 60000);
  await evaluate(`(() => { if (document.getElementById("db-panel").classList.contains("hidden")) WorkspaceTabs.togglePanel("db"); })()`);
  await waitFor(`!!document.querySelector('.dbt-node.dbt-source[data-source=${JSON.stringify(srcId)}]')`);

  console.log("== 展开数据源：选择器出现 ==");
  await evaluate(`(() => {
    const row = document.querySelector('.dbt-node.dbt-source[data-source=${JSON.stringify(srcId)}]');
    if (row && !row.querySelector('.dbt-caret').classList.contains('open')) row.click();
  })()`);
  await waitFor(`document.querySelectorAll('.dbt-node[data-kind="schema"]').length >= 4`);
  let s = await evaluate(TREE_SNAP);
  check("4 个 schema 全部显示", s.schemas.length === 4, s.schemas);
  check("scope 行显示「全部 4 个」", !!s.scope && s.scope.includes("全部") && s.scope.includes("4"), s.scope);

  // 展开 app_a / app_b 加载表，供后面搜索验证（仅在未展开时点击）
  for (const grp of ["app_a", "app_b"]) {
    await evaluate(`(() => {
      const row = document.querySelector('.dbt-node[data-kind="schema"][data-grp="${grp}"]');
      if (row && !row.querySelector('.dbt-caret').classList.contains('open')) row.click();
    })()`);
  }
  await waitFor(`!!document.querySelector('.dbt-node[data-table="t_a1"]') && !!document.querySelector('.dbt-node[data-table="t_b1"]')`);

  console.log("== 打开选择器，取消勾选 app_b ==");
  await evaluate(`document.querySelector(".dbt-scope").click()`);
  await waitFor(`!!document.querySelector(".db-scope-pop")`);
  s = await evaluate(TREE_SNAP);
  check("弹层 4 项全勾选", s.checks.length === 4 && s.checks.every((c) => c.on), s.checks);

  await evaluate(`document.querySelector('.db-scope-pop input[data-grp-name="app_b"]').click()`);
  await waitFor(`!document.querySelector('.dbt-node[data-kind="schema"][data-grp="app_b"]')`);
  s = await evaluate(TREE_SNAP);
  check("app_b 从树中消失", s.schemas.length === 3 && !s.schemas.includes("app_b"), s.schemas);
  check("scope 行显示「已选 3/4」", !!s.scope && s.scope.includes("3/4"), s.scope);

  const persisted = await evaluate(`(async () => {
    const r = await window.__dbPanelCtx.api.dbListSources();
    const src = r.sources.find((x) => x.id === ${JSON.stringify(srcId)});
    return src ? src.activeGroups : "missing";
  })()`);
  check(
    "activeGroups 已持久化（3 项无 app_b）",
    Array.isArray(persisted) && persisted.length === 3 && !persisted.includes("app_b"),
    persisted
  );

  console.log("== 树搜索遵守可见性 ==");
  await evaluate(`(() => {
    const input = document.querySelector(".dbp-tree-filter");
    input.value = "t_b1";
    input.dispatchEvent(new Event("input", { bubbles: true }));
  })()`);
  await sleep(300);
  s = await evaluate(TREE_SNAP);
  check("被隐藏的 app_b.t_b1 搜不到", !s.tables.includes("t_b1"), s.tables);
  await evaluate(`(() => {
    const input = document.querySelector(".dbp-tree-filter");
    input.value = "t_a1";
    input.dispatchEvent(new Event("input", { bubbles: true }));
  })()`);
  await sleep(300);
  s = await evaluate(TREE_SNAP);
  check("可见的 app_a.t_a1 能搜到", s.tables.includes("t_a1"), s.tables);
  await evaluate(`(() => {
    const input = document.querySelector(".dbp-tree-filter");
    input.value = "";
    input.dispatchEvent(new Event("input", { bubbles: true }));
  })()`);
  await sleep(300);

  console.log("== 清空 ==");
  s = await evaluate(TREE_SNAP);
  if (!s.popOpen) await evaluate(`document.querySelector(".dbt-scope").click()`);
  await waitFor(`!!document.querySelector(".db-scope-pop")`);
  await evaluate(`document.querySelector('.db-scope-pop [data-scope="none"]').click()`);
  await waitFor(`document.querySelectorAll('.dbt-node[data-kind="schema"]').length === 0`);
  s = await evaluate(TREE_SNAP);
  check("清空后无 schema 节点", s.schemas.length === 0, s.schemas);
  check("空态提示出现", s.empties.some((t) => t.includes("未选中")), s.empties);
  check("scope 行显示「已选 0/4」", !!s.scope && s.scope.includes("0/4"), s.scope);
  check("弹层复选框同步为全不选", s.checks.length === 4 && s.checks.every((c) => !c.on), s.checks);

  console.log("== 全选回归 null ==");
  await evaluate(`document.querySelector('.db-scope-pop [data-scope="all"]').click()`);
  await waitFor(`document.querySelectorAll('.dbt-node[data-kind="schema"]').length === 4`);
  const restored = await evaluate(`(async () => {
    const r = await window.__dbPanelCtx.api.dbListSources();
    const src = r.sources.find((x) => x.id === ${JSON.stringify(srcId)});
    return src ? (src.activeGroups === undefined ? null : src.activeGroups) : "missing";
  })()`);
  check("全选后 activeGroups 归位 null", restored === null, restored);
  s = await evaluate(TREE_SNAP);
  check("scope 行恢复「全部 4 个」", !!s.scope && s.scope.includes("全部"), s.scope);

  console.log("== 刷新数据源后选择仍生效 ==");
  // 先取消勾选 app_c，再刷新，验证持久化状态驱动渲染
  await evaluate(`document.querySelector('.db-scope-pop input[data-grp-name="app_c"]').click()`);
  await waitFor(`!document.querySelector('.dbt-node[data-kind="schema"][data-grp="app_c"]')`);
  await evaluate(`document.querySelector('#db-panel [data-action="refresh-sources"]').click()`);
  await sleep(500);
  s = await evaluate(TREE_SNAP);
  check("刷新后 app_c 仍隐藏", !s.schemas.includes("app_c") && s.schemas.length === 3, s.schemas);
  check("刷新后 scope 行「已选 3/4」", !!s.scope && s.scope.includes("3/4"), s.scope);
  await shot("db-groups.png");

  // 收尾：还原为全部显示，避免污染后续手工使用（弹层可能仍开着，点击会反而关掉）
  s = await evaluate(TREE_SNAP);
  if (!s.popOpen) {
    await evaluate(`document.querySelector(".dbt-scope").click()`);
    await waitFor(`!!document.querySelector(".db-scope-pop")`);
  }
  await evaluate(`document.querySelector('.db-scope-pop [data-scope="all"]').click()`);
  await sleep(300);

  console.log(failures ? `\n共 ${failures} 项失败` : "\n全部通过");
  process.exit(failures ? 1 : 0);
}

main().catch((err) => {
  console.error("执行出错:", err.message || err);
  process.exit(2);
});
