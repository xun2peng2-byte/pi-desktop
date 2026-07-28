// todo 面板（rpiv-todo 扩展支持）端到端验证：
//   [1] 历史重放恢复面板（预制含 todo 记录的会话）
//   [2] 真实运行：模型调用 todo → 面板随 tool_execution_end 快照更新
//   [3] 错误结果（#999 不存在）不改面板状态；工具卡显示错误
//   [4] 折叠/展开 + localStorage 持久化
//   [5] todo 工具卡正文：任务列表而非原始 JSON
//   [6] 新建会话后面板隐藏
// 前置（隔离实例，不干扰用户正在运行的实例）：
//   PI_CODING_AGENT_DIR=/tmp/todo-e2e/agent node tools/start.js \
//     --remote-debugging-port=9333 --user-data-dir=/tmp/todo-e2e/udd
"use strict";
const PORT = process.env.CDP_PORT || 9333;
const fs = require("fs");
const path = require("path");
const os = require("os");
const crypto = require("crypto");

// 预制会话：重跑前覆盖重建，保证 [1] 的重放断言不受上次真实运行追加的影响。
// 注意：assistant 消息必须带完整 usage（含 totalTokens），否则 pi 继续该会话时
// 会因读不到上下文统计而报错（真实会话每条 assistant 都有 usage）。
const AGENT_DIR = process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
const FIXTURE_CWD = "/private/tmp/todo-e2e/proj";
const USAGE = { input: 1200, output: 60, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: 1260, cost: { input: 0.024, output: 0.006, cacheRead: 0, cacheWrite: 0, total: 0.03 } };

function writeFixture() {
  const dir = path.join(AGENT_DIR, "sessions", "--private-tmp-todo-e2e-proj--");
  fs.mkdirSync(dir, { recursive: true });
  const sid = crypto.randomUUID();
  const eid = () => crypto.randomUUID().slice(0, 8);
  let prev = null;
  const entries = [{ type: "session", version: 3, id: sid, timestamp: "2026-07-28T11:30:00.000Z", cwd: FIXTURE_CWD }];
  const msg = (message) => {
    const entry = { type: "message", id: eid(), parentId: prev, timestamp: "2026-07-28T11:30:01.000Z", message };
    entries.push(entry);
    prev = entry.id;
  };
  const todoResult = (toolCallId, args, text, tasks, nextId) =>
    msg({ role: "toolResult", toolCallId, toolName: "todo", content: [{ type: "text", text }], details: { action: args.action, params: args, tasks, nextId }, isError: false, timestamp: 1785237003000 });
  const assistant = (content, stopReason) => msg({ role: "assistant", content, stopReason, usage: USAGE, timestamp: 1785237002000 });

  msg({ role: "user", content: [{ type: "text", text: "建立三个任务并跟踪进度" }], timestamp: 1785237001000 });
  const T1 = [{ id: 1, subject: "历史任务甲", status: "pending" }];
  const T2 = [...T1, { id: 2, subject: "历史任务乙", status: "pending", blockedBy: [1] }];
  const T3 = [...T2, { id: 3, subject: "历史任务丙", status: "pending" }];
  const T4 = [
    { id: 1, subject: "历史任务甲", status: "in_progress", activeForm: "正在处理甲" },
    { id: 2, subject: "历史任务乙", status: "completed" },
    { id: 3, subject: "历史任务丙", status: "pending" },
  ];
  assistant([{ type: "text", text: "好的，先建三个任务。" }, { type: "toolCall", id: "todo_0", name: "todo", arguments: { action: "create", subject: "历史任务甲" } }], "toolUse");
  todoResult("todo_0", { action: "create", subject: "历史任务甲" }, "Created #1: 历史任务甲 (pending)", T1, 2);
  assistant([{ type: "toolCall", id: "todo_1", name: "todo", arguments: { action: "create", subject: "历史任务乙", blockedBy: [1] } }], "toolUse");
  todoResult("todo_1", { action: "create", subject: "历史任务乙" }, "Created #2: 历史任务乙 (pending)", T2, 3);
  assistant([{ type: "toolCall", id: "todo_2", name: "todo", arguments: { action: "create", subject: "历史任务丙" } }], "toolUse");
  todoResult("todo_2", { action: "create", subject: "历史任务丙" }, "Created #3: 历史任务丙 (pending)", T3, 4);
  assistant([{ type: "toolCall", id: "todo_3", name: "todo", arguments: { action: "update", id: 1, status: "in_progress", activeForm: "正在处理甲" } }], "toolUse");
  todoResult("todo_3", { action: "update", id: 1, status: "in_progress", activeForm: "正在处理甲" }, "Updated #1 (pending → in_progress)", T4, 4);
  assistant([{ type: "text", text: "三个任务已建好，#1 进行中、#2 已完成、#3 待办。" }], "stop");

  for (const f of fs.readdirSync(dir)) fs.rmSync(path.join(dir, f));
  const file = path.join(dir, `2026-07-28T11-30-00-000Z_${sid}.jsonl`);
  fs.writeFileSync(file, entries.map((e) => JSON.stringify(e)).join("\n") + "\n");
  console.log("  fixture ->", file);
}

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
      // 页面重载/导航途中 DOM 未就绪，继续等
    }
    await sleep(300);
  }
  throw new Error("waitFor 超时: " + label);
}

async function shot(name) {
  const s = await send("Page.captureScreenshot", { format: "png" });
  fs.writeFileSync(name, Buffer.from(s.data, "base64"));
  console.log("  screenshot ->", name);
}

const panelTitle = `document.querySelector("#todo-panel .todo-title").textContent`;

async function sendPrompt(text) {
  await evaluate(`(() => {
    const input = document.getElementById("input");
    input.value = ${JSON.stringify(text)};
    input.dispatchEvent(new Event("input"));
    document.getElementById("btn-send").click();
  })()`);
  // 等流式结束：streaming-indicator 先出现后消失
  await sleep(2500);
  await waitFor(`document.getElementById("streaming-indicator").classList.contains("hidden")`, 120000, "运行结束");
  await sleep(800);
}

async function main() {
  writeFixture();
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
  await waitFor(`document.getElementById("boot-screen").classList.contains("hidden")`, 60000, "应用启动");
  await sleep(800);

  // 隔离实例默认落在仓库项目上；确保测试项目已添加后整页重载，boot 会连到
  // projects[0]（新添加的项目排最前）。若当前活动项目已是测试项目则跳过，保证可重跑。
  const activeProj = await evaluate(`(document.querySelector(".project-item.active .project-name") || {}).title || ""`);
  if (!activeProj.includes("todo-e2e")) {
    const projs = await evaluate(`window.piDesktop.listProjects()`);
    if (!(projs || []).includes("/private/tmp/todo-e2e/proj")) {
      await evaluate(`window.piDesktop.addProject("/private/tmp/todo-e2e/proj")`);
      await sleep(300);
    }
    await send("Page.reload");
    await waitFor(`document.getElementById("boot-screen") && document.getElementById("boot-screen").classList.contains("hidden")`, 60000, "重启后启动完成");
    await sleep(500);
  }
  // 点击测试项目条目（switchProject → connectTo）
  await evaluate(`(() => {
    const el = [...document.querySelectorAll(".project-item .project-name")].find((i) => (i.title || "").includes("todo-e2e"));
    if (el) el.closest(".project-item").click();
  })()`);
  await waitFor(`[...document.querySelectorAll(".session-item .session-title")].some(e => e.textContent.includes("建立三个任务"))`, 20000, "预制会话出现在列表");

  // ---- [1] 历史重放：切到含 todo 记录的预制会话 ----
  console.log("[1] 历史重放恢复面板");
  const file = await evaluate(`(async () => {
    const res = await window.piDesktop.listSessions();
    const s = ((res && res.sessions) || []).find((x) => x.title && x.title.includes("建立三个任务"));
    return s ? s.file : null;
  })()`);
  check("找到预制会话", !!file, file);
  if (!file) throw new Error("预制会话未出现在会话列表");
  await evaluate(`(async () => {
    // 经标签页管理器打开（与真实点击一致）
    const items = [...document.querySelectorAll(".session-item")];
    const el = items.find((i) => (i.querySelector(".session-title") || {}).textContent.includes("建立三个任务"));
    if (el) el.click();
  })()`);
  await waitFor(`!document.getElementById("todo-panel").classList.contains("hidden")`, 15000, "面板出现");
  check("标题 任务 (1/3)", (await evaluate(panelTitle)) === "任务 (1/3)", await evaluate(panelTitle));
  const rows = await evaluate(`[...document.querySelectorAll("#todo-panel .todo-row")].map(r => ({ cls: r.className, text: r.textContent.trim() }))`);
  check("3 行任务", rows.length === 3, rows);
  check("甲 = 进行中+activeForm", !!rows[0] && rows[0].cls.includes("active") && rows[0].text.includes("◐") && rows[0].text.includes("正在处理甲"), rows[0]);
  check("乙 = 已完成", !!rows[1] && rows[1].cls.includes("done") && rows[1].text.includes("✓"), rows[1]);
  check("丙 = 待办 ○", !!rows[2] && rows[2].cls.includes("pending") && rows[2].text.includes("○"), rows[2]);
  const todoCards = await evaluate(`[...document.querySelectorAll(".tool-card")].map(c => ({
    name: (c.querySelector(".tool-name") || {}).textContent,
    keyarg: (c.querySelector(".tool-keyarg") || {}).textContent,
  })).filter(c => c.name === "任务")`);
  check("todo 工具卡显示「任务」+ 动作语义", todoCards.length === 4 && todoCards.every((c) => /^(新建|更新|列表|查看|删除|清空)/.test(c.keyarg)), todoCards);
  await shot("todo-1-replay.png");

  // ---- [2] 真实运行：模型调用 todo，面板实时更新 ----
  console.log("[2] 实时快照更新（真实模型调用）");
  await sendPrompt("用 todo 工具把任务 #1 标记为 completed。完成后只回复两个字：好了");
  await waitFor(`${panelTitle} === "任务 (2/3)"`, 30000, "标题变为 (2/3)");
  const row1 = await evaluate(`document.querySelectorAll("#todo-panel .todo-row")[0].className`);
  check("甲变为已完成", row1.includes("done"), row1);
  await shot("todo-2-live.png");

  // ---- [3] 错误结果不改状态；工具卡显示错误 ----
  console.log("[3] 错误快照不改状态");
  await sendPrompt("用 todo 工具把任务 #999 标记为 completed。这个 id 不存在，工具会返回错误，这是预期行为，不要重试。之后只回复两个字：收到");
  const titleAfterErr = await evaluate(panelTitle);
  check("面板仍为 (2/3)", titleAfterErr === "任务 (2/3)", titleAfterErr);
  const errCard = await evaluate(`(() => {
    const cards = [...document.querySelectorAll(".tool-card")].filter(c => (c.querySelector(".tool-name") || {}).textContent === "任务");
    const last = cards[cards.length - 1];
    if (!last) return { fail: "no card" };
    last.querySelector(".tool-header").click();
    return new Promise((r) => setTimeout(() => r({
      cls: last.className,
      body: (last.querySelector(".tool-body") || {}).textContent || "",
    }), 400));
  })()`);
  check("错误工具卡正文含 not found", /not found|#999/.test(errCard.body), errCard);
  // 展开后顺手收起，保持界面整洁
  await shot("todo-3-error-card.png");

  // ---- [4] 折叠 / 展开与持久化 ----
  console.log("[4] 折叠持久化");
  await evaluate(`document.querySelector("#todo-panel .todo-header").click()`);
  await sleep(250);
  check("折叠后无任务行", (await evaluate(`document.querySelectorAll("#todo-panel .todo-row").length`)) === 0);
  check("localStorage 记录折叠", (await evaluate(`localStorage.getItem("piDesktop.todoCollapsed")`)) === "1");
  check("折叠后标题仍在", (await evaluate(panelTitle)) === "任务 (2/3)");
  await shot("todo-4-collapsed.png");
  await evaluate(`document.querySelector("#todo-panel .todo-header").click()`);
  await sleep(250);
  check("展开后恢复 3 行", (await evaluate(`document.querySelectorAll("#todo-panel .todo-row").length`)) === 3);
  check("localStorage 记录展开", (await evaluate(`localStorage.getItem("piDesktop.todoCollapsed")`)) === "0");

  // ---- [5] todo 工具卡正文：任务列表而非 JSON ----
  console.log("[5] 工具卡正文渲染");
  const bodyCheck = await evaluate(`(async () => {
    const cards = [...document.querySelectorAll(".tool-card")].filter(c => (c.querySelector(".tool-name") || {}).textContent === "任务");
    // 取最后一个非错误卡：其快照含全部 3 条任务（首个「新建」卡快照只有 1 条，不能代表）
    const candidates = cards.filter((c) => !(c.querySelector(".tool-body") || {}).textContent.includes("not found"));
    const card = candidates[candidates.length - 1] || cards[0];
    if (!card.classList.contains("expanded")) card.querySelector(".tool-header").click();
    await new Promise((r) => setTimeout(r, 400));
    const body = card.querySelector(".tool-body");
    return {
      keyarg: (card.querySelector(".tool-keyarg") || {}).textContent,
      rows: body.querySelectorAll(".todo-row").length,
      hasJson: body.textContent.includes('"tasks"'),
    };
  })()`);
  check("工具卡正文显示任务行", bodyCheck.rows === 3, bodyCheck);
  check("工具卡正文无原始 JSON", bodyCheck.hasJson === false, bodyCheck);

  // ---- [6] 新建会话：面板隐藏 ----
  console.log("[6] 新会话隐藏面板");
  await evaluate(`document.getElementById("btn-new-session").click()`);
  await waitFor(`document.getElementById("todo-panel").classList.contains("hidden")`, 15000, "新会话面板隐藏");

  console.log(failures ? `\n${failures} 项失败` : "\n全部通过");
  process.exit(failures ? 1 : 0);
}

main().catch((e) => {
  console.error("FATAL:", e.message);
  process.exit(1);
});
