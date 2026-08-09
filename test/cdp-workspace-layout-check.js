// 验证会话工作台重组：顶部收纳、右侧审阅、状态分组和窄窗口互斥。
"use strict";

const fs = require("fs");
const PORT = process.env.CDP_PORT || 9666;
const SCREENSHOT_DIR = process.env.CDP_SCREENSHOT_DIR || "C:/tmp";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let ws;
let messageId = 0;
const pending = new Map();
const runtimeErrors = [];

function assert(condition, message) {
  if (!condition) throw new Error(message);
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
  if (response.exceptionDetails) throw new Error(JSON.stringify(response.exceptionDetails).slice(0, 1200));
  return response.result?.value;
}

async function screenshot(name) {
  const image = await send("Page.captureScreenshot", { format: "png" });
  const path = `${SCREENSHOT_DIR}/${name}`;
  fs.writeFileSync(path, Buffer.from(image.data, "base64"));
  return path;
}

async function setViewport(width, height) {
  await send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
  await sleep(420);
}

async function main() {
  const targets = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
  const target = targets.find((entry) => entry.type === "page" && entry.url.includes("index.html"));
  assert(target, `CDP ${PORT} 上没有 PI Desktop 页面`);

  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  ws.onmessage = (event) => {
    const message = JSON.parse(event.data);
    if (message.id && pending.has(message.id)) {
      const request = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) request.reject(new Error(message.error.message));
      else request.resolve(message.result || {});
      return;
    }
    if (message.method === "Runtime.exceptionThrown") {
      runtimeErrors.push(message.params.exceptionDetails.exception?.description || message.params.exceptionDetails.text);
    }
  };

  await send("Runtime.enable");
  await send("Page.enable");
  await send("Page.reload", { ignoreCache: true });
  await sleep(2200);
  await setViewport(1600, 1000);
  await evaluate(`(() => {
    document.getElementById("release-notes-close")?.click();
    document.getElementById("about-overlay")?.classList.add("hidden");
    localStorage.setItem("piDesktop.sessionInspectorOpen", "1");
    setSidebarCollapsed(false, false);
    setSessionInspectorOpen(true, false);
    return true;
  })()`);
  await sleep(300);

  const wide = await evaluate(`(() => {
    const rect = (element) => {
      const value = element.getBoundingClientRect();
      return { x: Math.round(value.x), width: Math.round(value.width), height: Math.round(value.height) };
    };
    return {
      topbar: rect(document.getElementById("topbar")),
      chat: rect(document.querySelector(".chat-surface")),
      inspector: rect(document.getElementById("session-inspector")),
      composer: rect(document.getElementById("composer")),
      topbarActions: [...document.querySelectorAll(".topbar-right > button, .topbar-right > .global-tools-anchor > button")]
        .filter((button) => getComputedStyle(button).display !== "none")
        .map((button) => button.id),
      composerControls: [...document.querySelectorAll(".composer-session-controls > *")].map((item) => item.id || item.className),
    };
  })()`);
  assert(wide.topbar.height <= 44, `顶部栏过高: ${wide.topbar.height}px`);
  assert(wide.topbarActions.join(",") === "btn-inspector,btn-global-tools", `顶部主要动作异常: ${wide.topbarActions}`);
  assert(wide.chat.width >= 760, `宽屏聊天区过窄: ${wide.chat.width}px`);
  assert(wide.inspector.width >= 290 && wide.inspector.width <= 330, `审阅栏宽度异常: ${wide.inspector.width}px`);
  assert(wide.composer.width <= 820, `输入框超过阅读宽度: ${wide.composer.width}px`);
  assert(wide.composerControls.length === 3, "模型、思考强度、上下文未全部移入输入框");

  const menu = await evaluate(`(() => {
    document.getElementById("btn-global-tools").click();
    const popover = document.getElementById("global-tools-popover");
    const rect = popover.getBoundingClientRect();
    return {
      hidden: popover.classList.contains("hidden"),
      rows: [...popover.querySelectorAll(".global-tool-row")].map((row) => row.id),
      right: Math.round(rect.right),
      width: Math.round(rect.width),
    };
  })()`);
  assert(!menu.hidden, "全局工具菜单未打开");
  assert(menu.rows.length === 9, `全局工具数量异常: ${menu.rows.length}`);
  assert(menu.right <= 1600 && menu.width >= 220, "全局工具菜单越界或宽度异常");
  await evaluate(`document.getElementById("btn-global-tools").click()`);

  const inspector = await evaluate(`(() => {
    state.todo = { nextId: 3, tasks: [
      { id: 1, subject: "重整顶部工具层级", status: "completed", activeForm: "", blockedBy: [] },
      { id: 2, subject: "验证右侧审阅栏", status: "in_progress", activeForm: "正在验证审阅栏", blockedBy: [] },
    ] };
    state.blocks = state.blocks.filter((block) => !block.__layoutCheck);
    state.blocks.push(
      { id: "layout-activity", kind: "activity", __layoutCheck: true, items: [
        { name: "read", args: { path: "src/renderer/index.html" }, status: "done" },
        { name: "bash", args: { command: "node --check" }, status: "running" },
      ] },
      { id: "layout-files", kind: "turnFiles", __layoutCheck: true, files: [
        { path: "src/renderer/session-inspector.js", status: "added", add: 238, del: 0, diffs: [] },
        { path: "src/renderer/index.html", status: "modified", add: 92, del: 61, diffs: [] },
      ] },
    );
    state.inspectorTab = "files";
    renderSessionInspector();
    const labels = [...document.querySelectorAll(".session-inspector-tab")].map((tab) => tab.textContent.trim());
    document.querySelector('[data-inspector-tab="todo"]').click();
    const todoRows = document.querySelectorAll(".session-inspector-todo .todo-row").length;
    document.querySelector('[data-inspector-tab="activity"]').click();
    const activityRows = document.querySelectorAll(".session-inspector-activity-row").length;
    document.querySelector('[data-inspector-tab="files"]').click();
    return {
      labels,
      files: document.querySelectorAll(".session-inspector-file-row").length,
      todoRows,
      activityRows,
      badge: document.getElementById("inspector-badge").textContent,
    };
  })()`);
  assert(inspector.files === 2, `审阅文件数异常: ${inspector.files}`);
  assert(inspector.todoRows === 2, `审阅任务数异常: ${inspector.todoRows}`);
  assert(inspector.activityRows === 2, `审阅活动数异常: ${inspector.activityRows}`);
  assert(inspector.badge === "2", `审阅徽标异常: ${inspector.badge}`);
  await evaluate(`document.querySelector('[data-inspector-tab="todo"]').click()`);
  const todoScreenshot = await screenshot("pi-workspace-layout-todo.png");
  await evaluate(`document.querySelector('[data-inspector-tab="activity"]').click()`);
  const activityScreenshot = await screenshot("pi-workspace-layout-activity.png");
  await evaluate(`document.querySelector('[data-inspector-tab="files"]').click()`);
  const wideScreenshot = await screenshot("pi-workspace-layout-wide.png");

  const sidebar = await evaluate(`(() => {
    const cwd = state.cwd || "C:/tmp/layout-check";
    state.cwd = cwd;
    state.sessions = [
      { file: "C:/tmp/layout-running.jsonl", cwd, title: "后台执行中的会话", mtime: Date.now(), size: 164000 },
      { file: "C:/tmp/layout-attention.jsonl", cwd, title: "已完成等待查看的会话", mtime: Date.now() - 1000, size: 982000 },
      { file: "C:/tmp/layout-recent.jsonl", cwd, title: "最近完成的普通会话", mtime: Date.now() - 2000, size: 12800 },
    ];
    state.runningSessions.clear();
    state.runningSessions.set("C:/tmp/layout-running.jsonl", { startedAt: Date.now() });
    WorkspaceTabs.isDone = (file) => file === "C:/tmp/layout-attention.jsonl";
    renderSessionList();
    return {
      groups: [...document.querySelectorAll("#session-list .session-group-head")].map((head) => head.textContent.trim()),
      running: document.querySelectorAll("#session-list .session-item.running").length,
      attention: document.querySelectorAll("#session-list .session-item.needs-attention").length,
      sizes: [...document.querySelectorAll("#session-list .session-item .session-meta")].map((item) => item.textContent.trim()),
    };
  })()`);
  assert(sidebar.groups[0] === "运行中1", `运行中分组异常: ${sidebar.groups}`);
  assert(sidebar.groups[1] === "待查看1", `待查看分组异常: ${sidebar.groups}`);
  assert(sidebar.running === 1 && sidebar.attention === 1, "会话状态样式未渲染");
  assert(sidebar.sizes.every((text) => !text.includes("kKB")), `文件大小格式未修正: ${sidebar.sizes}`);
  const sidebarScreenshot = await screenshot("pi-workspace-layout-status-sidebar.png");

  await setViewport(900, 760);
  const narrow = await evaluate(`(() => {
    const rect = (element) => {
      const value = element.getBoundingClientRect();
      return { x: Math.round(value.x), right: Math.round(value.right), width: Math.round(value.width) };
    };
    return {
      sidebar: rect(document.getElementById("sidebar")),
      inspector: rect(document.getElementById("session-inspector")),
      workspace: rect(document.getElementById("session-workspace")),
      chat: rect(document.querySelector(".chat-surface")),
      composer: rect(document.getElementById("composer")),
      inspectorOpen: state.inspectorOpen,
      sidebarCollapsed: state.sidebarCollapsed,
    };
  })()`);
  assert(narrow.inspectorOpen, "窄窗口下审阅栏意外关闭");
  assert(narrow.sidebarCollapsed && narrow.sidebar.width <= 1, "窄窗口下左侧栏未自动收起");
  assert(narrow.inspector.right <= 900 && narrow.inspector.width <= 320, "窄窗口审阅栏越界");
  assert(narrow.workspace.width === 900, `窄窗口主区未占满: ${narrow.workspace.width}px`);
  assert(narrow.chat.right <= narrow.inspector.x, "窄窗口聊天区延伸到了审阅栏下方");
  assert(narrow.composer.right <= narrow.inspector.x, "窄窗口输入框被审阅栏遮挡");

  const mutual = await evaluate(`(() => {
    document.getElementById("btn-sidebar").click();
    const sidebarOpened = !state.sidebarCollapsed;
    const inspectorClosed = !state.inspectorOpen;
    document.getElementById("btn-inspector").click();
    return {
      sidebarOpened,
      inspectorClosed,
      inspectorOpened: state.inspectorOpen,
      sidebarClosed: state.sidebarCollapsed,
    };
  })()`);
  assert(Object.values(mutual).every(Boolean), `窄窗口左右面板未互斥: ${JSON.stringify(mutual)}`);
  const narrowScreenshot = await screenshot("pi-workspace-layout-narrow.png");

  await evaluate(`(() => {
    localStorage.setItem("piDesktop.sidebarCollapsed", "0");
    localStorage.setItem("piDesktop.sessionInspectorOpen", "1");
    return true;
  })()`);
  await send("Page.reload", { ignoreCache: true });
  await sleep(1800);
  const coldNarrow = await evaluate(`(() => ({
    inspectorOpen: state.inspectorOpen,
    sidebarCollapsed: state.sidebarCollapsed,
    sidebarWidth: Math.round(document.getElementById("sidebar").getBoundingClientRect().width),
  }))()`);
  assert(coldNarrow.inspectorOpen && coldNarrow.sidebarCollapsed && coldNarrow.sidebarWidth <= 1,
    `窄窗口冷启动未保持面板互斥: ${JSON.stringify(coldNarrow)}`);

  await sleep(100);
  assert(runtimeErrors.length === 0, `页面存在运行时异常: ${runtimeErrors.join(" | ")}`);
  console.log(JSON.stringify({ wide, menu, inspector, sidebar, narrow, mutual, coldNarrow,
    screenshots: [wideScreenshot, todoScreenshot, activityScreenshot, sidebarScreenshot, narrowScreenshot] }, null, 2));
  ws.close();
}

main().catch((error) => {
  console.error(error);
  try { ws?.close(); } catch {}
  process.exit(1);
});
