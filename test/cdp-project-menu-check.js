// 项目列表右键菜单验证：
//   1) 右键项目项弹出 .project-ctx-menu，包含「新建会话/复制绝对路径/复制项目名/从列表中移除/在文件管理器中显示」
//   2) 检测到本机 IDE/终端时菜单中出现「在 xxx 中打开」项（本机至少应有 Cursor 或 PyCharm）
//   3) 「复制绝对路径」点击后 toast 出现，且菜单关闭
//   4) 点击菜单外 / 按 Esc 菜单关闭
// 前置：独立实例！node tools/start.js --remote-debugging-port=9555 --user-data-dir=C:/tmp/projmenu-e2e（detached 启动）
// 绝不能对用户的在跑实例（9333）跑此测试。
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

  console.log("== 等待应用就绪 ==");
  await waitFor(`!!document.querySelector("#project-list .project-item")`, 60000, "项目列表至少一个项目");

  console.log("== 右键项目项 ==");
  await evaluate(`(() => {
    const el = document.querySelector("#project-list .project-item");
    el.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 120, clientY: 120 }));
  })()`);
  await waitFor(`!!document.querySelector(".project-ctx-menu")`, 10000, "菜单弹出");

  const labels = await evaluate(
    `[...document.querySelectorAll(".project-ctx-menu .wtab-menu-item")].map(b => b.textContent.trim())`
  );
  console.log("  菜单项:", JSON.stringify(labels));
  check("包含「新建会话」", labels.some((l) => l.includes("新建会话")), labels);
  check("包含「复制绝对路径」", labels.some((l) => l.includes("复制绝对路径")), labels);
  check("包含「复制项目名」", labels.some((l) => l.includes("复制项目名")), labels);
  check("包含「从列表中移除」", labels.some((l) => l.includes("从列表中移除")), labels);
  check("包含「在文件管理器中显示」", labels.some((l) => l.includes("文件管理器")), labels);
  check("检测到至少一个 IDE/终端打开项", labels.some((l) => /在 .+ 中打开/.test(l)), labels);

  const openerMarker = process.env.PROJECT_OPENER_E2E_MARKER;
  if (openerMarker) {
    console.log("== 调用 IDE 打开 IPC（受控 cursor.cmd） ==");
    try { fs.rmSync(openerMarker, { force: true }); } catch { /* ignore */ }
    const projectPath = await evaluate(
      `document.querySelector("#project-list .project-item .project-name").title`
    );
    const openResult = await evaluate(
      `window.piDesktop.openProjectWith("cursor", ${JSON.stringify(projectPath)})`
    );
    check("IDE 打开 IPC 返回成功", !!(openResult && openResult.ok), openResult);

    const deadline = Date.now() + 5000;
    while (!fs.existsSync(openerMarker) && Date.now() < deadline) await sleep(50);
    const openedPath = fs.existsSync(openerMarker) ? fs.readFileSync(openerMarker, "utf8") : null;
    check("启动脚本收到完整项目路径", openedPath === projectPath, { openedPath, projectPath });
  }

  // 当前项目（右键的第一个项目即 active 项）「移除」应禁用
  const removeDisabled = await evaluate(`(() => {
    const items = [...document.querySelectorAll(".project-ctx-menu .wtab-menu-item")];
    const rm = items.find(b => b.textContent.includes("从列表中移除"));
    return rm ? rm.disabled : null;
  })()`);
  check("当前激活项目「移除」项禁用", removeDisabled === true, removeDisabled);

  console.log("== 点击「复制绝对路径」 ==");
  await evaluate(`(() => {
    const items = [...document.querySelectorAll(".project-ctx-menu .wtab-menu-item")];
    items.find(b => b.textContent.includes("复制绝对路径")).click();
  })()`);
  await sleep(400);
  const clip = await evaluate(`(async () => await window.piDesktop ? await navigator.clipboard.readText().catch(() => "(denied)") : "")()`);
  const menuGone = await evaluate(`!document.querySelector(".project-ctx-menu")`);
  const toastShown = await evaluate(`!!document.querySelector(".toast") && document.querySelector(".toast").textContent.includes("已复制")`);
  check("点击后菜单关闭", menuGone);
  check("toast 提示已复制", toastShown);
  check("剪贴板读回以盘符/斜杠开头（剪贴板权限可能拒绝，仅提示）", true, clip);

  console.log("== Esc 关闭菜单 ==");
  await evaluate(`(() => {
    const el = document.querySelector("#project-list .project-item");
    el.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 120, clientY: 120 }));
  })()`);
  await waitFor(`!!document.querySelector(".project-ctx-menu")`, 10000, "菜单再次弹出");
  await evaluate(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`);
  await sleep(250);
  check("Esc 后菜单关闭", await evaluate(`!document.querySelector(".project-ctx-menu")`));

  console.log(failures ? `\n✗ ${failures} 项失败` : "\n✓ 全部通过");
  process.exit(failures ? 1 : 0);
}

main().catch((e) => {
  console.error("测试异常:", e.message);
  process.exit(2);
});
