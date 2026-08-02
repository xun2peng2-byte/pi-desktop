// todo 批量工具与统一执行记录端到端验证：
//   [1] 历史 batch 快照恢复到执行组标题，不再创建独立任务面板
//   [2] 展开执行组后直接显示任务正文，不生成任务子级 disclosure
//   [3] 实时 batch 一次更新多个任务，并在同一用户请求内保持一个执行组
//   [4] 原子 batch 失败不改任务状态，错误详情仍折叠在组内
//   [5] 新会话不残留旧任务执行组
// 前置（必须使用隔离实例）：
//   PI_CODING_AGENT_DIR=/tmp/todo-e2e/agent node tools/start.js \
//     --remote-debugging-port=9333 --user-data-dir=/tmp/todo-e2e/udd
"use strict";

const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");

const PORT = process.env.CDP_PORT || 9333;
const AGENT_DIR = process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
const FIXTURE_CWD = "/private/tmp/todo-e2e/proj";
const SCREENSHOT_PATH = process.env.TODO_SCREENSHOT || path.join(os.tmpdir(), "pi-todo-batch-e2e.png");
const USAGE = {
  input: 1200,
  output: 60,
  cacheRead: 0,
  cacheWrite: 0,
  reasoning: 0,
  totalTokens: 1260,
  cost: { input: 0.024, output: 0.006, cacheRead: 0, cacheWrite: 0, total: 0.03 },
};

const HISTORY_TASKS = [
  { id: 1, subject: "历史任务甲", status: "in_progress", activeForm: "正在处理甲" },
  { id: 2, subject: "历史任务乙", status: "completed" },
  { id: 3, subject: "历史任务丙", status: "pending", blockedBy: [1] },
];

function writeFixture() {
  fs.mkdirSync(FIXTURE_CWD, { recursive: true });
  const dir = path.join(AGENT_DIR, "sessions", "--private-tmp-todo-e2e-proj--");
  fs.mkdirSync(dir, { recursive: true });
  for (const file of fs.readdirSync(dir)) fs.rmSync(path.join(dir, file), { recursive: true, force: true });

  const sid = crypto.randomUUID();
  let parentId = null;
  let tick = 0;
  const entries = [{ type: "session", version: 3, id: sid, timestamp: "2026-07-28T11:30:00.000Z", cwd: FIXTURE_CWD }];
  const pushMessage = (message) => {
    tick++;
    const id = crypto.randomUUID().slice(0, 8);
    entries.push({
      type: "message",
      id,
      parentId,
      timestamp: new Date(Date.UTC(2026, 6, 28, 11, 30, tick)).toISOString(),
      message,
    });
    parentId = id;
  };
  const args = {
    action: "batch",
    operations: [
      { action: "clear" },
      { action: "create", subject: "历史任务甲", status: "in_progress", activeForm: "正在处理甲" },
      { action: "create", subject: "历史任务乙", status: "completed" },
      { action: "create", subject: "历史任务丙", blockedBy: [1] },
    ],
  };

  pushMessage({ role: "user", content: [{ type: "text", text: "建立三个任务并跟踪进度" }], timestamp: Date.UTC(2026, 6, 28, 11, 30, 1) });
  pushMessage({
    role: "assistant",
    content: [
      { type: "text", text: "我会一次建立这批任务。" },
      { type: "toolCall", id: "todo_batch_history", name: "todo", arguments: args },
    ],
    stopReason: "toolUse",
    usage: USAGE,
    timestamp: Date.UTC(2026, 6, 28, 11, 30, 2),
  });
  pushMessage({
    role: "toolResult",
    toolCallId: "todo_batch_history",
    toolName: "todo",
    content: [{ type: "text", text: "Applied 4 task operations" }],
    details: { action: "batch", params: args, tasks: HISTORY_TASKS, nextId: 4 },
    isError: false,
    timestamp: Date.UTC(2026, 6, 28, 11, 30, 3),
  });
  pushMessage({
    role: "assistant",
    content: [{ type: "text", text: "三个任务已建立。" }],
    stopReason: "stop",
    usage: USAGE,
    timestamp: Date.UTC(2026, 6, 28, 11, 30, 4),
  });

  const file = path.join(dir, `2026-07-28T11-30-00-000Z_${sid}.jsonl`);
  fs.writeFileSync(file, entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
  console.log("  fixture ->", file);
  return file;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let ws;
let messageId = 0;
let failures = 0;
const pending = new Map();

function check(name, condition, detail) {
  if (condition) console.log(`  PASS ${name}`);
  else {
    failures++;
    console.log(`  FAIL ${name}${detail ? `: ${JSON.stringify(detail).slice(0, 500)}` : ""}`);
  }
}

function send(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = ++messageId;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
}

async function evaluate(expression) {
  const response = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
  if (response.exceptionDetails) throw new Error(JSON.stringify(response.exceptionDetails).slice(0, 1000));
  return response.result ? response.result.value : undefined;
}

async function waitFor(expression, timeoutMs = 20000, label = expression) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    try {
      if (await evaluate(expression)) return;
    } catch {
      // 页面切换期间继续等待。
    }
    await sleep(200);
  }
  throw new Error(`waitFor 超时: ${label}`);
}

async function main() {
  const fixtureFile = writeFixture();
  const response = await fetch(`http://127.0.0.1:${PORT}/json`);
  const target = (await response.json()).find((item) => item.type === "page" && item.url.includes("index.html"));
  if (!target) throw new Error("index.html target not found");

  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  ws.onmessage = (event) => {
    const message = JSON.parse(event.data);
    if (!message.id || !pending.has(message.id)) return;
    const item = pending.get(message.id);
    pending.delete(message.id);
    message.error ? item.reject(new Error(message.error.message)) : item.resolve(message.result || {});
  };
  await send("Page.enable");
  await send("Page.bringToFront");
  await waitFor(`document.getElementById("boot-screen").classList.contains("hidden")`, 60000, "应用启动");

  const projects = await evaluate(`window.piDesktop.listProjects()`);
  if (!(projects || []).includes(FIXTURE_CWD)) {
    await evaluate(`window.piDesktop.addProject(${JSON.stringify(FIXTURE_CWD)})`);
    await sleep(300);
  }
  await send("Page.reload");
  await waitFor(`document.getElementById("boot-screen") && document.getElementById("boot-screen").classList.contains("hidden")`, 60000, "重载完成");
  const projectReady = await evaluate(`switchProject(${JSON.stringify(FIXTURE_CWD)})`);
  if (!projectReady) throw new Error("夹具项目连接失败");
  await waitFor(`state.connected && !state.projectConnecting && state.cwd === ${JSON.stringify(FIXTURE_CWD)}`, 30000, "夹具项目连接稳定");
  const sessionReady = await evaluate(`switchToSession(${JSON.stringify(fixtureFile)})`);
  if (!sessionReady) throw new Error("夹具会话切换失败");
  await waitFor(`state.activeFile === ${JSON.stringify(fixtureFile)} && !sessionSwitching && document.querySelectorAll(".activity-group").length === 1`, 30000, "任务执行组出现");

  console.log("[1] 历史 batch 快照折叠在执行组");
  const history = await evaluate(`(() => {
    const group = document.querySelector(".activity-group");
    return {
      groups: document.querySelectorAll(".activity-group").length,
      tools: document.querySelectorAll(".tool-card").length,
      summary: group.querySelector(".activity-summary").textContent,
      task: group.querySelector(".activity-todo-meta").textContent,
      aria: group.querySelector(".activity-header").getAttribute("aria-expanded"),
      text: group.textContent,
      panelExists: !!document.getElementById("todo-panel"),
    };
  })()`);
  check("只有一个收起执行组", history.groups === 1 && history.tools === 0 && history.aria === "false", history);
  check("标题显示任务 1/3", history.task === "任务 1/3", history);
  check("收起 DOM 不含任务正文", !history.text.includes("历史任务甲") && !history.text.includes("历史任务乙"), history);
  check("不再存在独立任务面板", history.panelExists === false, history);

  console.log("[2] 展开唯一 disclosure 后直接显示任务正文");
  const taskBody = await evaluate(`(() => {
    document.querySelector(".activity-header").click();
    const card = document.querySelector('[data-tool-call-id="todo_batch_history"]');
    const body = card.querySelector(".tool-body");
    return {
      cards: document.querySelectorAll(".activity-body > .tool-card").length,
      keyarg: card.querySelector(".tool-keyarg").textContent,
      rows: body.querySelectorAll(".todo-row").length,
      text: body.textContent,
      hasJson: body.textContent.includes('"tasks"'),
      nested: card.querySelectorAll("[aria-expanded], .tool-chevron").length,
    };
  })()`);
  check("执行组内只有一个 batch 任务详情", taskBody.cards === 1 && taskBody.keyarg.startsWith("批量"), taskBody);
  check("任务直接显示三行且无子级 disclosure", taskBody.rows === 3 && taskBody.text.includes("历史任务甲") && taskBody.text.includes("历史任务丙") && !taskBody.hasJson && taskBody.nested === 0, taskBody);

  console.log("[3] 实时 batch 一次更新多个任务");
  await evaluate(`document.querySelector(".activity-header").click()`);
  const live = await evaluate(`(() => {
    const updated = [
      { id: 1, subject: "历史任务甲", status: "completed" },
      { id: 2, subject: "历史任务乙", status: "completed" },
      { id: 3, subject: "历史任务丙", status: "in_progress", activeForm: "正在处理丙" },
    ];
    handleEvent({ type: "message_start", message: { role: "user", content: [{ type: "text", text: "完成甲并开始丙" }], timestamp: Date.now() } });
    const args = { action: "batch", operations: [
      { action: "update", id: 1, status: "completed" },
      { action: "update", id: 3, status: "in_progress", activeForm: "正在处理丙" },
    ] };
    handleEvent({ type: "tool_execution_start", toolCallId: "todo_batch_live", toolName: "todo_batch", args });
    handleEvent({ type: "tool_execution_end", toolCallId: "todo_batch_live", toolName: "todo_batch", isError: false, result: {
      content: [{ type: "text", text: "Applied 2 task operations" }],
      details: { action: "batch", params: args, tasks: updated, nextId: 4 },
    } });
    const groups = [...document.querySelectorAll(".activity-group")];
    const current = groups[groups.length - 1];
    return {
      groups: groups.length,
      tools: document.querySelectorAll(".tool-card").length,
      summary: current.querySelector(".activity-summary").textContent,
      task: current.querySelector(".activity-todo-meta").textContent,
      state: state.todo,
      currentItems: state.currentActivityGroup.items.length,
    };
  })()`);
  check("新用户请求只新增一个执行组", live.groups === 2 && live.tools === 0 && live.currentItems === 1, live);
  check("一次 batch 同步多个状态并实时显示 2/3", live.task === "任务 2/3" && live.state.tasks[0].status === "completed" && live.state.tasks[2].status === "in_progress", live);

  console.log("[4] 原子失败保留旧状态并折叠错误");
  const failed = await evaluate(`(() => {
    const args = { action: "batch", operations: [
      { action: "update", id: 3, status: "completed" },
      { action: "update", id: 999, status: "completed" },
    ] };
    const unchanged = state.todo.tasks.map((task) => ({ ...task }));
    handleEvent({ type: "tool_execution_start", toolCallId: "todo_batch_error", toolName: "todo_batch", args });
    handleEvent({ type: "tool_execution_end", toolCallId: "todo_batch_error", toolName: "todo_batch", isError: false, result: {
      content: [{ type: "text", text: "Error: batch operation 2" }],
      details: { action: "batch", params: args, tasks: unchanged, nextId: 4, error: "batch operation 2 (update): #999 not found; no changes applied" },
    } });
    const groups = [...document.querySelectorAll(".activity-group")];
    const group = groups[groups.length - 1];
    const collapsed = {
      groups: groups.length,
      items: state.currentActivityGroup.items.length,
      summary: group.querySelector(".activity-summary").textContent,
      task: group.querySelector(".activity-todo-meta").textContent,
      status: group.className,
      state: state.todo,
    };
    group.querySelector(".activity-header").click();
    const card = document.querySelector('[data-tool-call-id="todo_batch_error"]');
    return {
      collapsed,
      inline: card.classList.contains("tool-card-inline"),
      nested: card.querySelectorAll("[aria-expanded], .tool-chevron").length,
      status: card.className,
      body: card.querySelector(".tool-body").textContent,
    };
  })()`);
  check("失败仍留在同一请求执行组", failed.collapsed.groups === 2 && failed.collapsed.items === 2 && failed.collapsed.summary.includes("1 项失败") && failed.collapsed.status.includes("st-error"), failed);
  check("失败 batch 未提交第一步更新", failed.collapsed.state.tasks[2].status === "in_progress" && failed.collapsed.task === "任务 2/3", failed);
  check("错误任务无需二次点击即可显示回滚原因", failed.inline && failed.nested === 0 && failed.status.includes("st-error") && failed.body.includes("#999") && failed.body.includes("no changes applied"), failed);

  const groups = await evaluate(`document.querySelectorAll(".activity-group").length`);
  await evaluate(`document.querySelectorAll(".activity-group")[${groups - 1}].querySelector(".activity-header").click()`);
  await waitFor(`document.querySelectorAll(".tool-card").length === 0`, 3000, "任务组最终收起");
  const collapsedText = await evaluate(`document.querySelectorAll(".activity-group")[${groups - 1}].textContent`);
  check("最终收起后 DOM 无任务与错误详情", !collapsedText.includes("历史任务丙") && !collapsedText.includes("#999"), collapsedText);

  const screenshot = await send("Page.captureScreenshot", { format: "png" });
  fs.writeFileSync(SCREENSHOT_PATH, Buffer.from(screenshot.data, "base64"));
  console.log("  screenshot ->", SCREENSHOT_PATH);

  console.log("[5] 新会话不残留旧执行组");
  await evaluate(`document.getElementById("btn-new-session").click()`);
  await waitFor(`state.activeMsgCount === 0 && document.querySelectorAll(".activity-group").length === 0`, 15000, "新会话清空任务执行组");

  console.log(failures ? `\n${failures} checks failed` : "\nAll checks passed");
  process.exitCode = failures ? 1 : 0;
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 2;
  })
  .finally(() => {
    if (ws) ws.close();
  });
