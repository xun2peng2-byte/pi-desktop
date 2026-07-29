// 工作区标签「重命名 / 固定 / 拖拽排序 / 旧版 Git 标签标题回退」端到端验证：
// 双击重命名（Enter 提交、Esc 取消、清空恢复默认名）→ 右键菜单固定/取消固定（固定不可关、移到左侧）→
// DragEvent 拖拽排序 → 全部经 localStorage 持久化（重载后仍在）→
// 旧版 cwd=null 的 Git 标签标题回退当前项目名。
// 前置：node tools/start.js --remote-debugging-port=9555 --user-data-dir=C:/tmp/tabsfeat-e2e
"use strict";
const PORT = process.env.CDP_PORT || 9555;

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

const SNAP = `[...document.querySelectorAll("#wtabs .wtab")].map((t) => ({
  id: t.dataset.id,
  title: t.querySelector(".wtab-title") ? t.querySelector(".wtab-title").textContent.trim() : null,
  pinned: t.classList.contains("pinned"),
  pin: !!t.querySelector(".wtab-pin"),
  close: !!t.querySelector(".wtab-close"),
}))`;
const tabEl = (id) => `[...document.querySelectorAll('#wtabs .wtab')].find((t) => t.dataset.id === ${JSON.stringify(id)})`;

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

  await send("Page.reload", { ignoreCache: true });
  await waitFor(`!!window.WorkspaceTabs && document.getElementById("boot-screen").classList.contains("hidden")`);
  await evaluate(`localStorage.removeItem("piDesktop.workspaceTabs")`);
  await send("Page.reload", { ignoreCache: true });
  await waitFor(`!!window.WorkspaceTabs && document.getElementById("boot-screen").classList.contains("hidden")`);
  if (!(await evaluate(`document.querySelectorAll("#wtabs .wtab").length >= 1`))) {
    await evaluate(`document.getElementById("we-new-session").click()`);
  }
  await waitFor(`document.querySelectorAll("#wtabs .wtab").length >= 1`);

  // 造三个标签：会话 + Git + 数据库
  await evaluate(`WorkspaceTabs.togglePanel("git")`);
  await evaluate(`WorkspaceTabs.newDbTab()`);
  await sleep(400);
  let tabs = await evaluate(SNAP);
  check("备好 3 个标签", tabs.length === 3, tabs);
  const sessionId = tabs.find((t) => t.id.startsWith("session:")).id;
  const gitId = tabs.find((t) => t.id.startsWith("git:")).id;
  const dbId = tabs.find((t) => t.id.startsWith("db:")).id;

  console.log("== 双击重命名 ==");
  await evaluate(`${tabEl(dbId)}.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }))`);
  await waitFor(`!!document.querySelector(".wtab-rename")`);
  await evaluate(`(() => {
    const i = document.querySelector(".wtab-rename");
    i.value = "我的数据库";
    i.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  })()`);
  await sleep(200);
  tabs = await evaluate(SNAP);
  check("重命名生效", tabs.find((t) => t.id === dbId).title === "我的数据库", tabs);

  // Esc 取消
  await evaluate(`${tabEl(gitId)}.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }))`);
  await waitFor(`!!document.querySelector(".wtab-rename")`);
  await evaluate(`(() => {
    const i = document.querySelector(".wtab-rename");
    i.value = "不要这个名";
    i.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  })()`);
  await sleep(200);
  tabs = await evaluate(SNAP);
  check("Esc 取消重命名", tabs.find((t) => t.id === gitId).title.startsWith("Git — "), tabs);

  // 清空 = 恢复默认名
  await evaluate(`${tabEl(dbId)}.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }))`);
  await waitFor(`!!document.querySelector(".wtab-rename")`);
  await evaluate(`(() => {
    const i = document.querySelector(".wtab-rename");
    i.value = "  ";
    i.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  })()`);
  await sleep(200);
  tabs = await evaluate(SNAP);
  check("清空恢复默认名", tabs.find((t) => t.id === dbId).title === "数据库", tabs);
  // 再命名一次，供后续持久化验证
  await evaluate(`${tabEl(dbId)}.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }))`);
  await waitFor(`!!document.querySelector(".wtab-rename")`);
  await evaluate(`(() => {
    const i = document.querySelector(".wtab-rename");
    i.value = "生产库只读";
    i.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  })()`);
  await sleep(200);

  console.log("== 右键菜单 + 固定 ==");
  await evaluate(`${tabEl(sessionId)}.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 120, clientY: 20 }))`);
  await waitFor(`!!document.querySelector(".wtab-menu")`);
  check("右键菜单出现", true);
  check("菜单含固定/重命名/关闭", await evaluate(`[...document.querySelectorAll(".wtab-menu-item")].map((b) => b.textContent.trim()).join("|") === "固定标签页|重命名…|关闭标签页"`), await evaluate(`[...document.querySelectorAll(".wtab-menu-item")].map((b) => b.textContent.trim())`));
  await evaluate(`document.querySelector('.wtab-menu [data-act="pin"]').click()`);
  await sleep(200);
  tabs = await evaluate(SNAP);
  const pinnedTab = tabs.find((t) => t.id === sessionId);
  check("固定后显示图钉、无关闭按钮", pinnedTab.pinned && pinnedTab.pin && !pinnedTab.close, pinnedTab);
  check("固定标签移到最左", tabs[0].id === sessionId, tabs);

  // 固定标签不可关闭：中键 / API 都拒
  await evaluate(`${tabEl(sessionId)}.dispatchEvent(new MouseEvent("auxclick", { bubbles: true, button: 1 }))`);
  await sleep(200);
  await evaluate(`WorkspaceTabs.closeTab(${JSON.stringify(sessionId)})`);
  await sleep(200);
  tabs = await evaluate(SNAP);
  check("固定标签拒中键与 API 关闭", tabs.some((t) => t.id === sessionId), tabs);
  // 右键菜单上「关闭」禁用
  await evaluate(`${tabEl(sessionId)}.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 120, clientY: 20 }))`);
  await waitFor(`!!document.querySelector(".wtab-menu")`);
  check("固定标签菜单项：取消固定 + 关闭禁用", await evaluate(`document.querySelector('.wtab-menu [data-act="pin"]').textContent.trim() === "取消固定" && document.querySelector('.wtab-menu [data-act="close"]').disabled`));
  await evaluate(`document.querySelector('.wtab-menu [data-act="pin"]').click()`); // 取消固定
  await sleep(200);
  tabs = await evaluate(SNAP);
  check("取消固定恢复关闭按钮", tabs.find((t) => t.id === sessionId).close && !tabs.find((t) => t.id === sessionId).pinned, tabs);

  console.log("== 拖拽排序 ==");
  tabs = await evaluate(SNAP);
  const before = tabs.map((t) => t.id);
  // 把最后一个标签拖到第一个标签的前半区
  const srcId = before[before.length - 1];
  const dstId = before[0];
  await evaluate(`(() => {
    const src = ${tabEl(srcId)};
    const dst = ${tabEl(dstId)};
    const dt = new DataTransfer();
    src.dispatchEvent(new DragEvent("dragstart", { bubbles: true, dataTransfer: dt }));
    const r = dst.getBoundingClientRect();
    dst.dispatchEvent(new DragEvent("dragover", { bubbles: true, dataTransfer: dt, clientX: r.left + 2, clientY: r.top + 5 }));
    dst.dispatchEvent(new DragEvent("drop", { bubbles: true, dataTransfer: dt, clientX: r.left + 2, clientY: r.top + 5 }));
    src.dispatchEvent(new DragEvent("dragend", { bubbles: true, dataTransfer: dt }));
  })()`);
  await sleep(300);
  tabs = await evaluate(SNAP);
  check("拖拽后顺序改变（尾部移到最前）", tabs[0].id === srcId && tabs.length === before.length, { before, after: tabs.map((t) => t.id) });

  console.log("== 持久化：重载后自定义名 / 顺序仍在 ==");
  await evaluate(`(() => {
    // 固定一个标签验证 pinned 持久化
    ${tabEl(dbId)}.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 120, clientY: 20 }));
  })()`);
  await waitFor(`!!document.querySelector(".wtab-menu")`);
  await evaluate(`document.querySelector('.wtab-menu [data-act="pin"]').click()`);
  await sleep(200);
  const orderBefore = (await evaluate(SNAP)).map((t) => ({ id: t.id, title: t.title, pinned: t.pinned }));
  await send("Page.reload", { ignoreCache: true });
  await waitFor(`!!window.WorkspaceTabs && document.getElementById("boot-screen").classList.contains("hidden")`);
  await sleep(500);
  tabs = await evaluate(SNAP);
  const renamedAfter = tabs.find((t) => t.title === "生产库只读");
  check("重载后自定义名恢复", !!renamedAfter && renamedAfter.id.startsWith("db:"), tabs);
  check("重载后固定状态恢复", tabs.some((t) => t.pinned && t.title === "生产库只读"), tabs);
  // 本用例只有一个数据库标签，重载后重新编号仍为 db:1，顺序可精确比对
  check("重载后顺序恢复", tabs.map((t) => t.id).join() === orderBefore.map((t) => t.id).join(), { before: orderBefore.map((t) => t.id), after: tabs.map((t) => t.id) });

  console.log("== 旧版 cwd=null Git 标签：标题回退当前项目名 ==");
  await evaluate(`(() => {
    const saved = JSON.parse(localStorage.getItem("piDesktop.workspaceTabs"));
    saved.tabs.unshift({ id: "git:", kind: "git", cwd: null });
    localStorage.setItem("piDesktop.workspaceTabs", JSON.stringify(saved));
  })()`);
  await send("Page.reload", { ignoreCache: true });
  await waitFor(`!!window.WorkspaceTabs && document.getElementById("boot-screen").classList.contains("hidden")`);
  await sleep(500);
  tabs = await evaluate(SNAP);
  const legacyGit = tabs.find((t) => t.id === "git:");
  check("cwd=null Git 标签标题带当前项目名", !!legacyGit && legacyGit.title.startsWith("Git — "), legacyGit);

  console.log(failures === 0 ? "\n全部通过" : `\n${failures} 项失败`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error("E2E 异常:", err);
  process.exit(1);
});
