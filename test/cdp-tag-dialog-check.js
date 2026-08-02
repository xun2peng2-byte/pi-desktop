// Git 面板点击与创建标签弹窗端到端验证：
//   [1] 点击「分支」标签 → 分支列表出现
//   [2] 点击提交行 → 选中态与提交详情出现
//   [3] 提交行右键 → 创建标签 弹窗打开
//   [4] 弹窗展示最新正式版标签（v1.1.8）
//   [5] 弹窗展示最新 dev 标签（dev1.1.10，且 dev 前缀命名也被识别）
//   [6] 点击标签名可填入输入框
// 前置：隔离实例（连接到一个带标签的临时 git 仓库）：
//   node tools/start.js --remote-debugging-port=9333 --user-data-dir=/tmp/tag-dlg-e2e/udd
// 注意：只读验证 —— 不会真的创建标签。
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

function makeRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tag-dlg-repo-"));
  const git = (args) => execSync(`git ${args}`, { cwd: dir, stdio: "pipe" });
  git("init -b master");
  git("config user.email t@t.t");
  git("config user.name t");
  fs.writeFileSync(path.join(dir, "a.txt"), "1");
  git("add .");
  git("commit -m init");
  git("tag v1.1.8");
  git("tag v1.1.9-dev.2");
  git("tag dev1.1.10");
  fs.writeFileSync(path.join(dir, "a.txt"), "2");
  git("add .");
  git('commit -m "second"');
  return dir;
}

async function main() {
  const repo = makeRepo();
  console.log("临时仓库:", repo);
  const res = await fetch(`http://127.0.0.1:${PORT}/json`);
  const target = (await res.json()).find((t) => t.type === "page" && t.url.includes("index.html"));
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  ws.onmessage = (e) => {
    const msg = JSON.parse(e.data);
    if (msg.id && pending.has(msg.id)) {
      pending.get(msg.id).resolve(msg.result || {});
      pending.delete(msg.id);
    }
  };
  await send("Page.enable");
  await waitFor(`document.getElementById("boot-screen") && document.getElementById("boot-screen").classList.contains("hidden")`, 60000, "应用启动");
  await sleep(500);

  // 连接到带标签的临时仓库
  const conn = await evaluate(`window.piDesktop.connect(${JSON.stringify(repo)}).then(r => r.ok)`);
  check("连接临时仓库", conn === true, conn);
  await sleep(1200);

  // 显式打开绑定临时仓库的 Git 标签，避免复用启动时恢复的当前项目标签。
  await evaluate(`WorkspaceTabs.openGitTab(${JSON.stringify(repo)})`);
  await waitFor(`document.querySelector(".gp-commit-row")`, 20000, "提交历史行出现");

  console.log("[1] 点击分支标签 → 分支列表");
  await evaluate(`document.querySelector('.gp-tab[data-tab="branches"]').click()`);
  await waitFor(`document.querySelector('.gp-tab[data-tab="branches"].active') && document.querySelector(".gp-branch-row")`, 5000, "分支列表出现");
  check("分支标签已激活", true);

  console.log("[2] 点击提交行 → 提交详情");
  await evaluate(`document.querySelector('.gp-tab[data-tab="history"]').click()`);
  await waitFor(`document.querySelector(".gp-commit-row")`, 5000, "返回提交历史");
  await evaluate(`document.querySelector(".gp-commit-row").click()`);
  await waitFor(`document.querySelector(".gp-commit-row.sel") && document.querySelector("#gp-hist-detail .gp-cd-subject")`, 5000, "提交详情出现");
  check("提交行已选中且详情已打开", true);

  console.log("[3] 右键提交行 → 创建标签");
  await evaluate(`
    (() => {
      const row = document.querySelector(".gp-commit-row");
      const r = row.getBoundingClientRect();
      row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: r.left + 30, clientY: r.top + 6 }));
    })()
  `);
  await waitFor(`document.querySelector('#gp-ctx [data-ctx="tag"]')`, 5000, "右键菜单出现");
  await evaluate(`document.querySelector('#gp-ctx [data-ctx="tag"]').click()`);
  await waitFor(`document.getElementById("gp-tag-name") && !document.getElementById("app-modal-overlay").classList.contains("hidden")`, 5000, "创建标签弹窗打开");
  check("弹窗打开", true);

  console.log("[4] 最新正式版标签展示");
  const latestHtml = await evaluate(`(document.querySelector(".gp-tag-latest") || {}).innerText || ""`);
  check("存在最新标签区域", !!latestHtml, latestHtml);
  check("展示最新正式 v1.1.8", await evaluate(`[...document.querySelectorAll(".gp-tag-latest-item")].some(el => el.innerText.includes("最新正式") && el.innerText.includes("v1.1.8"))`), latestHtml);

  console.log("[5] 最新 dev 标签展示（dev 前缀命名）");
  check("展示最新 dev dev1.1.10", await evaluate(`[...document.querySelectorAll(".gp-tag-latest-item")].some(el => el.innerText.includes("最新 dev") && el.innerText.includes("dev1.1.10"))`), latestHtml);

  console.log("[6] 点击标签名填入输入框");
  await evaluate(`[...document.querySelectorAll(".gp-tag-latest-name")].find(b => b.dataset.tag === "dev1.1.10").click()`);
  const filled = await evaluate(`document.getElementById("gp-tag-name").value`);
  check("输入框已填入 dev1.1.10", filled === "dev1.1.10", filled);

  // 弹窗开着时截图，再关闭（不创建）
  const s = await send("Page.captureScreenshot", { format: "png" });
  fs.writeFileSync("tag-dialog-check.png", Buffer.from(s.data, "base64"));
  console.log("  screenshot -> tag-dialog-check.png");
  await evaluate(`document.getElementById("gp-tag-cancel").click()`);

  console.log(failures ? `\n${failures} 项失败` : "\n全部通过");
  process.exit(failures ? 1 : 0);
}

main().catch((e) => {
  console.error("FATAL:", e.message);
  process.exit(1);
});
