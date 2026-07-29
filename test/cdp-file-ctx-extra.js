// 文件右键菜单补充验证（真实操作路径）：
//   [1] 「提交此文件…」→ 勾选集收窄为该文件且提交框聚焦
//   [2] 未跟踪文件「暂存（git add）」→ 进入已暂存分组（A 徽标）
//   [3] 已暂存新增文件「回滚…」→ 变回未跟踪且内容保留（rollback 的 notInHead 安全路径）
//   [4] 「添加到 .gitignore」→ 根 .gitignore 写入该行；验证后还原 .gitignore
// 前置同 cdp-file-ctx-check.js；仓库根存在 .e2e-scratch.txt。
"use strict";
const PORT = process.env.CDP_PORT || 9333;
const fs = require("fs");
const path = require("path");
const { execSync } = require("child_process");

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
      // 页面未就绪
    }
    await sleep(300);
  }
  throw new Error("waitFor 超时: " + label);
}

async function rightClick(rowExpr) {
  await evaluate(`(() => {
    const row = ${rowExpr};
    const r = row.getBoundingClientRect();
    row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: r.left + 60, clientY: r.top + 8, button: 2 }));
  })()`);
  await waitFor(`!!document.getElementById("gp-ctx")`, 5000, "右键菜单出现");
  await sleep(200);
}

async function clickMenuItem(act) {
  await evaluate(`document.querySelector('#gp-ctx [data-fctx="${act}"]').click()`);
}

const scratchRow = (kind) =>
  `[...document.querySelectorAll('#gp-changes .gp-file[data-kind="${kind}"]')].find((el) => el.dataset.key === "${kind === "untracked" ? "?? " : kind + ":"}${SCRATCH}")`;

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

  await waitFor(`!!(window.piDesktop && window.GitPanel && window.WorkspaceTabs)`, 20000, "应用就绪");
  await evaluate(`piDesktop.addProject(${JSON.stringify(REPO)})`);
  await sleep(500);
  await evaluate(`[...document.querySelectorAll(".project-item")].find((el) => (el.textContent || "").includes("pi-desktop")).click()`);
  await waitFor(`!!document.querySelector(".project-item.active")`, 10000, "项目激活");
  await evaluate(`WorkspaceTabs.openGitTab(window.__gitPanelCtx.state.cwd || null)`);
  await waitFor(`!!document.querySelector("#gp-changes .gp-file")`, 15000, "更改列表出现");

  // [1] 提交此文件…：勾选收窄 + 提交框聚焦
  await rightClick(`document.querySelector('#gp-changes .gp-file[data-kind="unstaged"]')`);
  const targetKey = await evaluate(`document.querySelector('#gp-changes .gp-file[data-kind="unstaged"]').dataset.key`);
  await clickMenuItem("commit");
  await sleep(400);
  const checked = await evaluate(`[...document.querySelectorAll("#gp-changes .gp-file-check:checked")].map((c) => c.closest(".gp-file").dataset.key)`);
  check("[1] 勾选集收窄为该文件", checked.length === 1 && checked[0] === targetKey, checked);
  check("[1] 提交框聚焦", await evaluate(`document.activeElement && document.activeElement.id === "gp-msg"`));

  // [2] 未跟踪 → 暂存（git add）
  await rightClick(scratchRow("untracked"));
  await clickMenuItem("stage");
  await waitFor(`!!${scratchRow("staged")}`, 8000, "进入已暂存分组");
  check("[2] 未跟踪文件已暂存", true);
  check("[2] 暂存徽标为 A", await evaluate(`${scratchRow("staged")}.querySelector(".gp-file-badge").textContent === "A"`));

  // [3] 已暂存新增文件 → 回滚：变回未跟踪且内容保留
  await rightClick(scratchRow("staged"));
  await clickMenuItem("rollback");
  await waitFor(`!document.querySelector("#app-modal-overlay").classList.contains("hidden")`, 5000, "回滚确认框");
  const dlgText = await evaluate(`document.querySelector("#app-modal-overlay .modal-message").textContent`);
  check("[3] 新增文件回滚提示保留内容", /保留为未跟踪/.test(dlgText), dlgText);
  await evaluate(`document.querySelector("#app-modal-overlay .btn-stop").click()`);
  await waitFor(`!!${scratchRow("untracked")}`, 8000, "变回未跟踪");
  check("[3] 回滚后内容保留", fs.readFileSync(path.join(REPO, SCRATCH), "utf8").includes("scratch for e2e"));

  // [4] 添加到 .gitignore → 写入后还原
  await rightClick(scratchRow("untracked"));
  await clickMenuItem("ignore");
  await waitFor(`![...document.querySelectorAll('#gp-changes .gp-file')].some((el) => el.dataset.key === "?? ${SCRATCH}")`, 8000, "文件被忽略后离开列表");
  const gi = fs.readFileSync(path.join(REPO, ".gitignore"), "utf8");
  check("[4] .gitignore 写入 /" + SCRATCH, gi.split(/\r?\n/).some((l) => l.trim() === `/${SCRATCH}`));
  execSync("git checkout -- .gitignore", { cwd: REPO });
  console.log("  [清理] .gitignore 已还原");

  console.log(failures ? `\n失败 ${failures} 项` : "\n全部通过");
  process.exit(failures ? 1 : 0);
}

main().catch((err) => {
  console.error("执行异常:", err.message);
  process.exit(2);
});
