// 上下文文件管理（扩展与插件面板「上下文」标签页）端到端验证：
// 列表渲染 → 编辑加载内容 → 创建 CLAUDE.md → 覆盖态徽标 → 删除（含确认框），并截图。
// 前置：以 --remote-debugging-port=9333 启动应用。
"use strict";
const PORT = process.env.CDP_PORT || 9333;
const fs = require("fs");
const os = require("os");
const path = require("path");

const AGENT_DIR = process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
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
    if (await evaluate(expr)) return true;
    await sleep(300);
  }
  throw new Error("waitFor 超时: " + label);
}

async function shot(name) {
  const s = await send("Page.captureScreenshot", { format: "png" });
  fs.writeFileSync(name, Buffer.from(s.data, "base64"));
  console.log("  screenshot ->", name);
}

async function main() {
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
  await sleep(1500);

  // 1) 打开扩展与插件面板
  await evaluate(`document.getElementById("btn-extensions").click()`);
  await waitFor(`!!document.querySelector("#extensions-modal .em-tabs")`, 20000, "面板加载");
  await waitFor(`!document.querySelector("#extensions-modal .pv-loading")`, 20000, "扫描完成");

  const diagnosis = await evaluate(`api.extDiagnose()`);
  check("扩展诊断 IPC 成功", diagnosis && diagnosis.ok && Array.isArray(diagnosis.errors), diagnosis);

  console.log("[1] 标签页与默认选中");
  const tabs = await evaluate(`[...document.querySelectorAll("#extensions-modal .em-tab")].map(b => ({
    id: b.dataset.tab, active: b.classList.contains("active"),
    count: (b.querySelector(".em-count") || {}).textContent }))`);
  check("首个标签为 上下文", tabs[0] && tabs[0].id === "context", tabs);
  check("上下文为默认选中", tabs[0] && tabs[0].active === true, tabs);
  check("上下文计数 = 1（仅 AGENTS.md）", tabs[0] && tabs[0].count === "1", tabs);

  console.log("[2] 列表行：AGENTS.md 生效中 + CLAUDE.md 可创建");
  const rows = await evaluate(`[...document.querySelectorAll("#em-content .em-row")].map(r => ({
    title: (r.querySelector(".em-row-title") || {}).textContent || "",
    hasEdit: !!r.querySelector(".em-edit-ctx"),
    hasCreate: !!r.querySelector(".em-create-ctx") }))`);
  const agents = rows.find((r) => r.title.includes("AGENTS.md"));
  const claude = rows.find((r) => r.title.includes("CLAUDE.md"));
  check("AGENTS.md 行存在且带「生效中」", !!agents && agents.title.includes("生效中"), rows);
  check("AGENTS.md 行有编辑按钮", !!agents && agents.hasEdit, rows);
  check("CLAUDE.md 创建行存在且标「未创建」", !!claude && claude.title.includes("未创建") && claude.hasCreate, rows);
  await shot("/tmp/em-1-context-list.png");

  console.log("[3] 编辑器加载 AGENTS.md 实际内容");
  await evaluate(`document.querySelector(".em-edit-ctx").click()`);
  await waitFor(`!!document.querySelector("#em-context-content")`, 5000, "编辑器打开");
  const head = await evaluate(`document.querySelector("#em-context-content").value.slice(0, 30)`);
  check("文本域含真实文件内容", typeof head === "string" && head.includes("Global Agent Rules"), head);
  await shot("/tmp/em-2-context-editor.png");
  await evaluate(`document.getElementById("em-back").click()`);
  await waitFor(`!!document.querySelector("#em-content .em-list")`, 10000, "返回列表");

  console.log("[4] 创建 CLAUDE.md（保存真实写入）");
  await evaluate(`document.querySelector(".em-create-ctx").click()`);
  await waitFor(`!!document.querySelector("#em-context-content")`, 5000, "创建编辑器");
  const tpl = await evaluate(`document.querySelector("#em-context-content").value`);
  check("创建带骨架模板", typeof tpl === "string" && tpl.includes("CLAUDE.md"), (tpl || "").slice(0, 60));
  await shot("/tmp/em-3-context-create.png");
  await evaluate(`document.getElementById("em-save-ctx").click()`);
  await waitFor(`[...document.querySelectorAll("#em-content .em-row-title")].some(t => t.textContent.includes("CLAUDE.md") && t.textContent.includes("被 AGENTS.md 覆盖"))`, 15000, "CLAUDE.md 行出现且标覆盖");
  check("磁盘文件已写入", fs.existsSync(path.join(AGENT_DIR, "CLAUDE.md")));
  check("CLAUDE.md 行标注「未生效 · 被 AGENTS.md 覆盖」", true);
  await shot("/tmp/em-4-context-overridden.png");

  console.log("[5] 删除 CLAUDE.md（确认框 + 回收站）");
  await evaluate(`[...document.querySelectorAll(".em-del-ctx")].find(b => b.dataset.name === "CLAUDE.md").click()`);
  await waitFor(`!document.getElementById("app-modal-overlay").classList.contains("hidden")`, 5000, "确认框弹出");
  await shot("/tmp/em-5-context-delete-confirm.png");
  await evaluate(`document.querySelector("#app-modal .btn-stop").click()`);
  await waitFor(`![...document.querySelectorAll("#em-content .em-row-title")].some(t => t.textContent.includes("CLAUDE.md") && t.textContent.includes("生效") && !t.textContent.includes("未创建"))`, 15000, "CLAUDE.md 行消失");
  check("磁盘文件已删除", !fs.existsSync(path.join(AGENT_DIR, "CLAUDE.md")));
  const finalRows = await evaluate(`[...document.querySelectorAll("#em-content .em-row-title")].map(t => t.textContent)`);
  check("仅剩 AGENTS.md 生效行 + CLAUDE.md 创建行", finalRows.length === 2, finalRows);

  console.log(failures === 0 ? "\nCONTEXT UI TEST PASS" : `\nCONTEXT UI TEST FAIL (${failures})`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error("TEST ERROR:", e.message || e);
  process.exit(1);
});
