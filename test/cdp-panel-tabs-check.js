// Git / 数据库「多标签」端到端验证：
// 项目选择器 → 每仓库一个 Git 标签（标题带项目名、切换路由正确、状态隔离）→
// 非 Git 视图路由回当前项目 → 数据库标签多开（视图状态各自独立）→ 关闭回收。
// 前置：node tools/start.js --remote-debugging-port=9333 --user-data-dir=/tmp/paneltabs-e2e
"use strict";
const PORT = process.env.CDP_PORT || 9333;
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execSync } = require("child_process");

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
    throw new Error(JSON.stringify(res.exceptionDetails).slice(0, 500) + "\n  表达式: " + expression.slice(0, 300));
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

const TAB_SNAP = `[...document.querySelectorAll("#wtabs .wtab")].map((t) => ({ id: t.dataset.id, title: t.querySelector(".wtab-title").textContent.trim(), active: t.classList.contains("active") }))`;
// 注意：id 含 Windows 路径反斜杠，属性选择器会被 CSS 转义吃掉，一律按 dataset 匹配
const activateTab = (id) => `(() => { const el = [...document.querySelectorAll('#wtabs .wtab')].find((t) => t.dataset.id === ${JSON.stringify(id)}); el.click(); })()`;
const hasTab = (id) => `[...document.querySelectorAll('#wtabs .wtab')].some((t) => t.dataset.id === ${JSON.stringify(id)})`;
const branchOfActiveGitPanel = `document.querySelector("#gp-header .gp-branch-name") ? document.querySelector("#gp-header .gp-branch-name").textContent.trim() : null`;

function makeRepo(dir, branch) {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  execSync(`git init -b ${branch} -q`, { cwd: dir });
  execSync(`git config user.email e2e@test && git config user.name e2e`, { cwd: dir });
  fs.writeFileSync(path.join(dir, "a.txt"), "hello\n");
  execSync(`git add . && git commit -qm init`, { cwd: dir });
  return dir;
}

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "paneltabs-"));
  const repoA = makeRepo(path.join(tmp, "repo-a"), "main-a");
  const repoB = makeRepo(path.join(tmp, "repo-b"), "feature-b");
  console.log(`沙箱目录: ${tmp}`);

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

  // 起点归零：重跑时 localStorage 恢复的旧标签/面板状态会干扰断言
  // 注意必须 ignoreCache 重载：Chromium 会缓存 file:// 的渲染脚本，普通 reload 可能跑旧代码
  await send("Page.reload", { ignoreCache: true });
  await waitFor(`!!window.WorkspaceTabs && document.getElementById("boot-screen").classList.contains("hidden")`);
  await evaluate(`localStorage.removeItem("piDesktop.workspaceTabs")`);
  await send("Page.reload", { ignoreCache: true });
  await waitFor(`!!window.WorkspaceTabs && document.getElementById("boot-screen").classList.contains("hidden")`);

  const mainBranch = (await evaluate(`window.__gitPanelCtx.api.gitProjStatus()`)).branch;
  check("当前项目是 git 仓库", !!mainBranch, mainBranch);

  console.log("== 「+」菜单 Git… → 项目选择器 → 打开 repo-b 标签 ==");
  await evaluate(`window.__gitPanelCtx.api.addProject(${JSON.stringify(repoA)})`);
  await evaluate(`window.__gitPanelCtx.api.addProject(${JSON.stringify(repoB)})`);
  await evaluate(`document.getElementById("wtab-add").click()`);
  await waitFor(`!!document.querySelector('#wtab-add-pop [data-kind="git"]')`);
  await evaluate(`document.querySelector('#wtab-add-pop [data-kind="git"]').click()`);
  await waitFor(`!!document.querySelector("#app-modal-overlay:not(.hidden) .gitwin-item")`);
  const items = await evaluate(`[...document.querySelectorAll(".gitwin-item")].map((b) => b.dataset.cwd)`);
  check("选择器列出项目（含 repo-a/repo-b）", items.includes(repoA) && items.includes(repoB), items);
  await evaluate(`[...document.querySelectorAll(".gitwin-item")].find((b) => b.dataset.cwd === ${JSON.stringify(repoB)}).click()`);
  await waitFor(hasTab(`git:${repoB}`));
  let tabs = await evaluate(TAB_SNAP);
  const repoBTab = tabs.find((t) => t.id === `git:${repoB}`);
  check("repo-b Git 标签标题带项目名", repoBTab && repoBTab.title === "Git — repo-b", tabs);
  check("repo-b 标签已激活", repoBTab && repoBTab.active, tabs);
  await waitFor(`document.querySelector("#gp-header .gp-branch-name") && document.querySelector("#gp-header .gp-branch-name").textContent.trim() === "feature-b"`);
  check("面板显示 repo-b 分支", (await evaluate(branchOfActiveGitPanel)) === "feature-b", await evaluate(branchOfActiveGitPanel));
  const st1 = await evaluate(`window.__gitPanelCtx.api.gitProjStatus()`);
  check("路由指向 repo-b", st1.ok && st1.branch === "feature-b", st1.branch);

  console.log("== 顶栏按钮打开当前项目 Git 标签，来回切换验证路由 ==");
  await evaluate(`WorkspaceTabs.togglePanel("git")`);
  await waitFor(`document.querySelector("#gp-header .gp-branch-name") && document.querySelector("#gp-header .gp-branch-name").textContent.trim() === ${JSON.stringify(mainBranch)}`);
  tabs = await evaluate(TAB_SNAP);
  const curTab = tabs.find((t) => t.id.startsWith("git:") && t.active);
  check("当前项目 Git 标签已激活", !!curTab, tabs);
  check("标题带当前项目名", curTab && curTab.title.startsWith("Git — "), curTab);
  const st2 = await evaluate(`window.__gitPanelCtx.api.gitProjStatus()`);
  check("路由切回当前项目", st2.ok && st2.branch === mainBranch, st2.branch);
  check("顶栏按钮显示当前项目分支", (await evaluate(`document.getElementById("btn-git-label").textContent.trim()`)) === mainBranch);

  await evaluate(activateTab(`git:${repoB}`));
  await waitFor(`document.querySelector("#gp-header .gp-branch-name") && document.querySelector("#gp-header .gp-branch-name").textContent.trim() === "feature-b"`);
  const st3 = await evaluate(`window.__gitPanelCtx.api.gitProjStatus()`);
  check("激活 repo-b 标签 → 路由跟到 repo-b", st3.ok && st3.branch === "feature-b", st3.branch);
  check("顶栏按钮显示 repo-b 分支", (await evaluate(`document.getElementById("btn-git-label").textContent.trim()`)) === "feature-b");

  console.log("== 新开数据库标签（同时充当非 Git 视图）==");
  await evaluate(`WorkspaceTabs.newDbTab()`);
  await waitFor(`!!document.querySelector(".dbp-top")`);
  tabs = await evaluate(TAB_SNAP);
  const dbTab1Id = tabs.filter((t) => t.id.startsWith("db:"))[0].id;
  await sleep(600); // clearContext 是异步 IPC
  const st4 = await evaluate(`window.__gitPanelCtx.api.gitProjStatus()`);
  check("离开 Git 视图 → 路由回当前项目", st4.ok && st4.branch === mainBranch, st4.branch);
  check("顶栏按钮恢复当前项目分支", (await evaluate(`document.getElementById("btn-git-label").textContent.trim()`)) === mainBranch);

  console.log("== Git 标签状态隔离：repo-b 输入提交草稿 → 切走切回还在 ==");
  await evaluate(activateTab(`git:${repoB}`));
  await waitFor(`!!document.getElementById("gp-msg")`);
  await evaluate(`(() => { const ta = document.getElementById("gp-msg"); ta.value = "repo-b 草稿"; ta.dispatchEvent(new Event("input", { bubbles: true })); })()`);
  await evaluate(activateTab(dbTab1Id));
  await sleep(300);
  await evaluate(activateTab(`git:${repoB}`));
  await waitFor(`!!document.getElementById("gp-msg")`);
  check("提交草稿随上下文恢复", (await evaluate(`document.getElementById("gp-msg").value`)) === "repo-b 草稿", await evaluate(`document.getElementById("gp-msg").value`));

  console.log("== 数据库标签多开 + 视图状态隔离 ==");
  // 先备一个已连接的沙箱数据源（资源树是全局的，隔离的是右侧内容区/选择/过滤）
  await evaluate(`(async () => {
    const api = window.__dbPanelCtx.api;
    const lst = await api.dbListSources();
    let s = lst.sources.find((x) => x.name === "e2e-tabs-sandbox");
    if (!s) {
      const r = await api.dbSaveSource({ type: "pglite", name: "e2e-tabs-sandbox" });
      if (!r.ok) throw new Error(r.error);
      s = r.source;
    }
    await api.dbConnect(s.id);
  })()`);

  await evaluate(activateTab(dbTab1Id));
  await waitFor(`!!document.querySelector(".dbp-top") && !!document.querySelector(".dbt-node")`);
  tabs = await evaluate(TAB_SNAP);
  const dbTabs1 = tabs.filter((t) => t.id.startsWith("db:"));
  check("空数据库标签标题回退「数据库」", dbTabs1[0].title === "数据库", dbTabs1[0]);

  // 标签 1：点击数据源行（选中 + 展开），开一个 SQL 控制台，输点过滤词
  await evaluate(`(() => { const n = document.querySelector('.dbt-node[data-kind="source"]'); n.click(); })()`);
  await sleep(800);
  check("标签 1 展开数据源", await evaluate(`!!document.querySelector(".dbt-caret.open")`));
  await evaluate(`document.querySelector('#db-panel [data-action="new-console"]').click()`);
  await waitFor(`!!document.querySelector("#dbp-tabs .dbp-tab")`);
  check("标签 1 打开 SQL 控制台", true);
  tabs = await evaluate(TAB_SNAP);
  const dbTab1After = tabs.find((t) => t.id === dbTab1Id);
  check("工作区标签名跟随控制台内页（PyCharm 逻辑）", dbTab1After && dbTab1After.title.includes("控制台"), dbTab1After);
  await evaluate(`(() => { const i = document.querySelector(".dbp-tree-filter"); i.value = "zzz过滤"; i.dispatchEvent(new Event("input", { bubbles: true })); })()`);

  // 「+」菜单新开标签 2：无内容标签、无过滤词（视图隔离）；树展开态共享（全局连接状态）
  await evaluate(`document.getElementById("wtab-add").click()`);
  await evaluate(`document.querySelector('#wtab-add-pop [data-kind="db"]').click()`);
  await waitFor(`!!document.querySelector(".dbp-top")`);
  tabs = await evaluate(TAB_SNAP);
  const dbTabs2 = tabs.filter((t) => t.id.startsWith("db:"));
  check("存在 2 个数据库标签", dbTabs2.length === 2, dbTabs2);
  const dbTab2Id = dbTabs2.find((t) => t.active).id;
  check("新标签标题回退「数据库」", dbTabs2.find((t) => t.active).title === "数据库", dbTabs2);
  check("新标签无内容标签页（隔离）", await evaluate(`!document.querySelector("#dbp-tabs .dbp-tab")`));
  check("新标签过滤词为空（隔离）", (await evaluate(`document.querySelector(".dbp-tree-filter").value`)) === "");
  check("新标签树展开态共享", await evaluate(`!!document.querySelector(".dbt-caret.open")`));

  // 切回标签 1：控制台与过滤词恢复
  await evaluate(activateTab(dbTab1Id));
  await waitFor(`!!document.querySelector(".dbp-top")`);
  await sleep(500);
  check("切回标签 1 控制台恢复", await evaluate(`!!document.querySelector("#dbp-tabs .dbp-tab")`));
  check("切回标签 1 过滤词恢复", (await evaluate(`document.querySelector(".dbp-tree-filter").value`)) === "zzz过滤");
  await shot("test/panel-tabs-db.png");

  console.log("== 关闭回收 ==");
  await evaluate(`WorkspaceTabs.closeTab(${JSON.stringify(dbTab2Id)})`);
  tabs = await evaluate(TAB_SNAP);
  check("关闭后剩 1 个数据库标签", tabs.filter((t) => t.id.startsWith("db:")).length === 1, tabs);
  // repoB 含反斜杠，直接拼进 evaluate 源码会被 JS 字符串转义吃掉，必须 JSON.stringify
  await evaluate(`WorkspaceTabs.closeTab(${JSON.stringify(`git:${repoB}`)})`);
  tabs = await evaluate(TAB_SNAP);
  check("关闭 repo-b Git 标签", !tabs.some((t) => t.id === `git:${repoB}`), tabs);

  console.log("== 标签布局持久化（重载后 Git/数据库标签仍在） ==");
  await send("Page.reload", { ignoreCache: true });
  await waitFor(`!!window.WorkspaceTabs && document.getElementById("boot-screen").classList.contains("hidden")`);
  await sleep(500);
  tabs = await evaluate(TAB_SNAP);
  check("重载后 Git 标签恢复", tabs.some((t) => t.id.startsWith("git:")), tabs);
  check("重载后数据库标签恢复", tabs.some((t) => t.id.startsWith("db:")), tabs);

  console.log(failures === 0 ? "\n全部通过" : `\n${failures} 项失败`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error("E2E 异常:", err);
  process.exit(1);
});
