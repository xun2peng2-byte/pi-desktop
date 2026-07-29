// Git 更改列表文件右键菜单端到端验证：
//   [1] 已跟踪（更改）文件右键 → 菜单出现，含 提交此文件/回滚/显示差异/暂存/删除 等项
//   [2] 菜单展开期间来源行高亮（.ctx-hl）
//   [3] 点击「显示差异」→ 切到差异标签并展示该文件
//   [4] 未跟踪文件右键 → 有「添加到 .gitignore」「暂存（git add）」，无「回滚」
//   [5] 「回滚…」弹出危险确认框（取消，不真的回滚）
//   [6] 「删除…」未跟踪临时文件（真删，验证后端 deleteFiles + 列表实时刷新）
//   [7] Escape 关闭菜单
// 前置：隔离实例，且仓库根存在临时未跟踪文件 .e2e-scratch.txt：
//   node tools/start.js --remote-debugging-port=9333 --user-data-dir=<dir>
// 安全性：只删除脚本自己创建的 .e2e-scratch.txt，其余操作全部取消或只读。
"use strict";
const PORT = process.env.CDP_PORT || 9333;
const fs = require("fs");
const path = require("path");

const REPO = path.resolve(__dirname, "..");
const SCRATCH = ".e2e-scratch.txt";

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

async function waitFor(expr, timeoutMs = 15000, label = expr) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try {
      if (await evaluate(expr)) return true;
    } catch {
      // 页面未就绪，继续等
    }
    await sleep(300);
  }
  throw new Error("waitFor 超时: " + label);
}

async function shot(name) {
  const r = await send("Page.captureScreenshot", { format: "png" });
  fs.writeFileSync(path.join(REPO, `${name}.png`), Buffer.from(r.data, "base64"));
  console.log(`  [截图] ${name}.png`);
}

/** 在指定选择器的行上触发右键，返回菜单项 act 列表 */
async function rightClick(rowExpr) {
  await evaluate(`(() => {
    const row = ${rowExpr};
    const r = row.getBoundingClientRect();
    row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: r.left + 60, clientY: r.top + 8, button: 2 }));
  })()`);
  await waitFor(`!!document.getElementById("gp-ctx")`, 5000, "右键菜单出现");
  await sleep(250); // 等弹出动画与边缘翻转定位
  return evaluate(`[...document.querySelectorAll("#gp-ctx [data-fctx]")].map((el) => el.dataset.fctx)`);
}

async function clickMenuItem(act) {
  await evaluate(`document.querySelector('#gp-ctx [data-fctx="${act}"]').click()`);
}

async function main() {
  const res = await fetch(`http://127.0.0.1:${PORT}/json`);
  const target = (await res.json()).find((t) => t.type === "page" && t.url.includes("index.html"));
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  ws.onmessage = (e) => {
    const msg = JSON.parse(e.data);
    if (msg.id && pending.has(msg.id)) {
      const p = pending.get(msg.id);
      pending.delete(msg.id);
      msg.error ? p.reject(new Error(msg.error.message)) : p.resolve(msg.result);
    }
  };
  await send("Runtime.enable");
  await send("Page.enable");

  // 准备：加入项目并切到该项目（Git 标签绑定当前项目）
  await waitFor(`!!(window.piDesktop && window.GitPanel && window.WorkspaceTabs)`, 20000, "应用就绪");
  await evaluate(`piDesktop.addProject(${JSON.stringify(REPO)})`);
  await sleep(500);
  await evaluate(`[...document.querySelectorAll(".project-item")].find((el) => (el.textContent || "").includes("pi-desktop")).click()`);
  await waitFor(`!!document.querySelector(".project-item.active")`, 10000, "项目激活");
  await evaluate(`WorkspaceTabs.openGitTab(window.__gitPanelCtx.state.cwd || null)`); // openGitTab 幂等激活（togglePanel 在已激活时会关闭）
  await waitFor(`!!document.querySelector("#gp-changes .gp-file")`, 15000, "更改列表出现");

  // [1][2] 已跟踪文件（更改分组）右键
  const acts = await rightClick(`document.querySelector('#gp-changes .gp-file[data-kind="unstaged"]')`);
  console.log("  跟踪文件菜单项:", acts.join(", "));
  for (const need of ["commit", "rollback", "diff", "stage", "open", "reveal", "copy", "delete"]) {
    check(`[1] 菜单包含 ${need}`, acts.includes(need), acts);
  }
  check("[2] 来源行高亮 .ctx-hl", await evaluate(`!!document.querySelector(".gp-file.ctx-hl")`));
  await shot("file-ctx-tracked");

  // [3] 显示差异 → 差异标签
  await clickMenuItem("diff");
  await waitFor(`document.querySelector(".gp-tab[data-tab='diff']").classList.contains("active") && !!document.querySelector(".gp-diff-head")`, 8000, "差异视图");
  check("[3] 点击「显示差异」进入差异标签", true);

  // [5] 回滚 → 危险确认框（取消）
  await rightClick(`document.querySelector('#gp-changes .gp-file[data-kind="unstaged"]')`);
  await clickMenuItem("rollback");
  await waitFor(`!document.querySelector("#app-modal-overlay").classList.contains("hidden")`, 5000, "回滚确认框");
  const dlgText = await evaluate(`document.querySelector("#app-modal-overlay .modal-message").textContent`);
  check("[5] 回滚确认框提示不可恢复", /永久丢失/.test(dlgText), dlgText);
  await evaluate(`[...document.querySelectorAll("#app-modal-overlay .btn")].find((b) => b.textContent === "取消").click()`);
  await sleep(300);

  // [4] 未跟踪文件右键（临时文件）
  const uacts = await rightClick(`[...document.querySelectorAll('#gp-changes .gp-file[data-kind="untracked"]')].find((el) => el.dataset.key === "?? ${SCRATCH}")`);
  console.log("  未跟踪文件菜单项:", uacts.join(", "));
  check("[4] 未跟踪菜单包含 ignore", uacts.includes("ignore"), uacts);
  check("[4] 未跟踪菜单包含 stage", uacts.includes("stage"), uacts);
  check("[4] 未跟踪菜单无 rollback", !uacts.includes("rollback"), uacts);
  await shot("file-ctx-untracked");

  // [6] 删除未跟踪临时文件（真删）
  check("[6] 删除前临时文件存在", fs.existsSync(path.join(REPO, SCRATCH)));
  await clickMenuItem("delete");
  await waitFor(`!document.querySelector("#app-modal-overlay").classList.contains("hidden")`, 5000, "删除确认框");
  const delText = await evaluate(`document.querySelector("#app-modal-overlay .modal-message").textContent`);
  check("[6] 删除确认框提示不可恢复", /不可恢复/.test(delText), delText);
  await evaluate(`document.querySelector("#app-modal-overlay .btn-stop").click()`);
  await waitFor(`![...document.querySelectorAll('#gp-changes .gp-file')].some((el) => el.dataset.key === "?? ${SCRATCH}")`, 8000, "列表刷新移除文件");
  check("[6] 临时文件已从磁盘删除", !fs.existsSync(path.join(REPO, SCRATCH)));

  // [7] Escape 关闭菜单（先确保 Git 标签处于激活态：项目切换可能异步把焦点带回会话标签）
  await evaluate(`WorkspaceTabs.openGitTab(window.__gitPanelCtx.state.cwd || null)`);
  await sleep(400);
  await rightClick(`document.querySelector('#gp-changes .gp-file[data-kind="unstaged"]')`);
  await evaluate(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`);
  await sleep(300);
  check("[7] Escape 关闭菜单", await evaluate(`!document.getElementById("gp-ctx")`));
  check("[7] 高亮已清除", await evaluate(`!document.querySelector(".gp-file.ctx-hl")`));

  console.log(failures ? `\n失败 ${failures} 项` : "\n全部通过");
  process.exit(failures ? 1 : 0);
}

main().catch((err) => {
  console.error("执行异常:", err.message);
  process.exit(2);
});
