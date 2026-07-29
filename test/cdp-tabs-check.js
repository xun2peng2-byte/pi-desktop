// 工作区标签页端到端验证：标签栏渲染 → Git/DB 标签开关 → 会话标签切换 →
// 关闭回落 → 空状态 → 持久化 → 快捷键（Ctrl+G / Esc），并截图。
// 前置：以 --remote-debugging-port=9333 启动应用。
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
    console.log(`  ✗ ${name}${extra ? " — " + JSON.stringify(extra).slice(0, 300) : ""}`);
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
  if (res.exceptionDetails) throw new Error(JSON.stringify(res.exceptionDetails).slice(0, 800));
  return res.result ? res.result.value : undefined;
}

async function waitFor(expr, timeoutMs = 20000, label = expr) {
  const t0 = Date.now();
  for (;;) {
    if (await evaluate(expr)) return;
    if (Date.now() - t0 > timeoutMs) throw new Error(`waitFor 超时: ${label}`);
    await sleep(250);
  }
}

// 读取标签栏状态快照
const SNAP = `(() => ({
  tabs: [...document.querySelectorAll("#wtabs .wtab")].map((t) => ({
    id: t.dataset.id,
    active: t.classList.contains("active"),
    title: t.querySelector(".wtab-title").textContent,
  })),
  sessionHidden: document.getElementById("session-view").classList.contains("hidden"),
  gitHidden: document.getElementById("git-panel").classList.contains("hidden"),
  dbHidden: document.getElementById("db-panel").classList.contains("hidden"),
  emptyHidden: document.getElementById("workspace-empty").classList.contains("hidden"),
  gitOpen: window.GitPanel ? window.GitPanel.isOpen() : null,
  dbOpen: window.DbPanel ? window.DbPanel.isOpen() : null,
  saved: localStorage.getItem("piDesktop.workspaceTabs"),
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

  console.log("== 启动与初始标签 ==");
  await waitFor(`!!window.WorkspaceTabs && document.getElementById("boot-screen").classList.contains("hidden")`);
  // 起点归零：清掉上次运行持久化的标签布局（ignoreCache 防止 file:// 缓存旧脚本）
  await evaluate(`localStorage.removeItem("piDesktop.workspaceTabs")`);
  await send("Page.reload", { ignoreCache: true });
  await waitFor(`!!window.WorkspaceTabs && document.getElementById("boot-screen").classList.contains("hidden")`);
  // 当前会话是临时会话（未落盘）时启动可能没有任何标签：从空状态补建一个
  if (!(await evaluate(`document.querySelectorAll("#wtabs .wtab").length >= 1`))) {
    await evaluate(`document.getElementById("we-new-session").click()`);
  }
  await waitFor(`document.querySelectorAll("#wtabs .wtab").length >= 1`);
  let s = await evaluate(SNAP);
  check("启动后至少一个标签", s.tabs.length >= 1, s.tabs);
  check("初始活动标签是会话", s.tabs.some((t) => t.active && t.id.startsWith("session:")), s.tabs);
  check("会话视图可见", s.sessionHidden === false);
  check("Git/DB 面板隐藏", s.gitHidden && s.dbHidden);
  const cwd = await evaluate(`window.__tabsCtx.state.cwd`);
  const gitId = `git:${cwd}`;

  console.log("== Git 标签 ==");
  await evaluate(`WorkspaceTabs.togglePanel("git")`);
  await waitFor(`document.getElementById("git-panel").classList.contains("hidden") === false`);
  s = await evaluate(SNAP);
  check("Git 标签出现且激活", s.tabs.some((t) => t.id === gitId && t.active), s.tabs);
  check("Git 标签标题带项目名", s.tabs.some((t) => t.id === gitId && t.title.startsWith("Git — ")), s.tabs);
  check("会话标签仍在", s.tabs.some((t) => t.id.startsWith("session:")), s.tabs);
  check("Git 面板可见 / 会话视图隐藏", !s.gitHidden && s.sessionHidden, s);
  check("GitPanel.isOpen()", s.gitOpen === true);

  console.log("== 数据库标签 ==");
  await evaluate(`WorkspaceTabs.togglePanel("db")`);
  await waitFor(`document.getElementById("db-panel").classList.contains("hidden") === false`);
  s = await evaluate(SNAP);
  check("DB 标签出现且激活", s.tabs.some((t) => t.id.startsWith("db:") && t.active), s.tabs);
  check("三标签共存（会话+Git+DB）", s.tabs.length === 3, s.tabs);
  check("DB 面板可见 / Git 面板隐藏", !s.dbHidden && s.gitHidden, s);
  check("GitPanel 保持 open 状态（状态保留）", s.gitOpen === true);
  const dbId = s.tabs.find((t) => t.id.startsWith("db:")).id;
  await shot("tabs-db.png");

  console.log("== 切回会话标签 ==");
  // 直接点击会话标签元素，走真实点击路径
  await evaluate(`document.querySelector('#wtabs .wtab[data-id^="session:"]').click()`);
  await sleep(400);
  s = await evaluate(SNAP);
  check("会话标签重新激活", s.tabs.some((t) => t.active && t.id.startsWith("session:")), s.tabs);
  check("会话视图恢复可见", s.sessionHidden === false && s.gitHidden && s.dbHidden, s);

  console.log("== 标签关闭与回落 ==");
  await evaluate(`WorkspaceTabs.closeTab(${JSON.stringify(dbId)})`);
  s = await evaluate(SNAP);
  check("关闭 DB 标签后剩下 2 个", s.tabs.length === 2, s.tabs);
  check("DbPanel.isOpen() 复位", s.dbOpen === false);
  // gitId 含 Windows 路径反斜杠，属性选择器会被 CSS 转义吃掉，按 dataset 匹配
  await evaluate(`[...document.querySelectorAll('#wtabs .wtab')].find((t) => t.dataset.id === ${JSON.stringify(gitId)}).click()`);
  await sleep(300);
  await evaluate(`[...document.querySelectorAll('#wtabs .wtab')].find((t) => t.dataset.id === ${JSON.stringify(gitId)}).querySelector('.wtab-close').click()`);
  await sleep(300);
  s = await evaluate(SNAP);
  check("× 关闭活动的 Git 标签 → 回落到会话标签", s.tabs.length === 1 && s.tabs[0].active && s.tabs[0].id.startsWith("session:"), s.tabs);
  check("会话视图可见", s.sessionHidden === false);

  console.log("== 快捷键 ==");
  await evaluate(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "g", ctrlKey: true, bubbles: true }))`);
  await sleep(400);
  s = await evaluate(SNAP);
  check("Ctrl+G 打开 Git 标签", s.tabs.some((t) => t.id === gitId && t.active), s.tabs);
  await evaluate(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`);
  await sleep(300);
  s = await evaluate(SNAP);
  check("Esc 关闭 Git 标签", !s.tabs.some((t) => t.id === gitId), s.tabs);

  console.log("== Ctrl+Tab 循环 ==");
  await evaluate(`WorkspaceTabs.togglePanel("git")`);
  await sleep(200);
  await evaluate(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", ctrlKey: true, bubbles: true }))`);
  await sleep(300);
  s = await evaluate(SNAP);
  check("Ctrl+Tab 切到下一个标签", s.tabs.some((t) => t.active && t.id.startsWith("session:")), s.tabs);
  await evaluate(`WorkspaceTabs.closeTab(${JSON.stringify(gitId)})`);

  console.log("== 空状态 ==");
  await evaluate(`document.querySelector('#wtabs .wtab .wtab-close').click()`);
  await sleep(300);
  s = await evaluate(SNAP);
  check("全部关闭后显示空状态", s.tabs.length === 0 && s.emptyHidden === false, s);
  await shot("tabs-empty.png");
  await evaluate(`document.getElementById("we-new-session").click()`);
  await waitFor(`document.querySelectorAll("#wtabs .wtab").length >= 1`);
  s = await evaluate(SNAP);
  check("空状态新建会话 → 会话标签恢复", s.tabs.some((t) => t.active && t.id.startsWith("session:")), s.tabs);

  console.log("== 持久化 ==");
  await evaluate(`WorkspaceTabs.togglePanel("git")`);
  await sleep(200);
  s = await evaluate(SNAP);
  const saved = s.saved ? JSON.parse(s.saved) : null;
  check("localStorage 已保存标签", !!saved && Array.isArray(saved.tabs) && saved.tabs.length === 2, saved);
  check("保存的活动标签是 git", saved && saved.active === gitId, saved);
  check("git 标签持久化带 cwd", saved && saved.tabs.some((t) => t.kind === "git" && t.cwd === cwd), saved);
  await evaluate(`WorkspaceTabs.closeTab(${JSON.stringify(gitId)})`);
  await shot("tabs-final.png");

  console.log(failures ? `\n共 ${failures} 项失败` : "\n全部通过");
  process.exit(failures ? 1 : 0);
}

main().catch((e) => {
  console.error("测试异常:", e.message);
  process.exit(2);
});
