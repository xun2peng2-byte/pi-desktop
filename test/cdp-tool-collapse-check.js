// 统一执行记录端到端验证：
//   [1] 同一用户请求中的命令、读取和任务只出现一个顶层折叠入口
//   [2] 展开执行记录后直接显示命令、输出和任务，不生成子级 disclosure
//   [3] 流式追加只更新同一执行组，收起时不保留子 DOM
//   [4] 失败命令与任务快照均直接留在执行组详情，收起 DOM 不泄露内容
//   [5] toolCall / toolResult 跨历史分页边界时仍只合成一个单层执行组
// 前置（必须使用隔离实例，禁止连接用户实例）：
//   PI_CODING_AGENT_DIR=C:/tmp/tool-collapse-e2e/agent node tools/start.js \
//     --remote-debugging-port=9555 --user-data-dir=C:/tmp/tool-collapse-e2e/udd
"use strict";

const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");

const PORT = process.env.CDP_PORT || 9555;
const AGENT_DIR = process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
const FIXTURE_CWD = "/private/tmp/tool-collapse-e2e/proj";
const SCREENSHOT_PATH = process.env.TOOL_COLLAPSE_SCREENSHOT || null;
const EXPANDED_SCREENSHOT_PATH = process.env.TOOL_COLLAPSE_EXPANDED_SCREENSHOT || (SCREENSHOT_PATH ? SCREENSHOT_PATH.replace(/(\.png)?$/i, "-expanded.png") : null);
const USAGE = {
  input: 100,
  output: 20,
  cacheRead: 0,
  cacheWrite: 0,
  reasoning: 0,
  totalTokens: 120,
  cost: { input: 0.001, output: 0.001, cacheRead: 0, cacheWrite: 0, total: 0.002 },
};

function writeFixture() {
  fs.mkdirSync(FIXTURE_CWD, { recursive: true });
  const dir = path.join(AGENT_DIR, "sessions", "--private-tmp-tool-collapse-e2e-proj--");
  fs.mkdirSync(dir, { recursive: true });
  for (const file of fs.readdirSync(dir)) fs.rmSync(path.join(dir, file), { recursive: true, force: true });

  const sessionId = crypto.randomUUID();
  const entries = [{
    type: "session",
    version: 3,
    id: sessionId,
    timestamp: "2026-08-01T10:00:00.000Z",
    cwd: FIXTURE_CWD,
  }];
  let parentId = null;
  let tick = 0;
  const pushMessage = (message) => {
    tick++;
    const id = crypto.randomUUID().slice(0, 8);
    entries.push({
      type: "message",
      id,
      parentId,
      timestamp: new Date(Date.UTC(2026, 7, 1, 10, 0, tick)).toISOString(),
      message,
    });
    parentId = id;
  };
  const assistant = (content, stopReason = "toolUse") => pushMessage({
    role: "assistant",
    content,
    stopReason,
    usage: USAGE,
    timestamp: Date.UTC(2026, 7, 1, 10, 0, tick + 1),
  });
  const toolResult = (id, name, text, isError = false, details = null) => pushMessage({
    role: "toolResult",
    toolCallId: id,
    toolName: name,
    content: [{ type: "text", text }],
    ...(details ? { details } : {}),
    isError,
    timestamp: Date.UTC(2026, 7, 1, 10, 0, tick + 1),
  });

  pushMessage({
    role: "user",
    content: [{ type: "text", text: "验证命令输出折叠" }],
    timestamp: Date.UTC(2026, 7, 1, 10, 0, 1),
  });
  assistant([{ type: "toolCall", id: "bash_ok", name: "bash", arguments: { command: "rg -n tool src/renderer | head -n 3" } }]);
  toolResult("bash_ok", "bash", "src/renderer/app.js:1\nsrc/renderer/app.js:2\nsrc/renderer/app.js:3");
  assistant([{ type: "toolCall", id: "read_ok", name: "read", arguments: { path: "src/renderer/app.js" } }]);
  toolResult("read_ok", "read", "line one\nline two\nline three\nline four");
  assistant([{ type: "toolCall", id: "bash_fail", name: "bash", arguments: { command: "node missing-script.js" } }]);
  toolResult("bash_fail", "bash", "Error: Cannot find module 'missing-script.js'", true);
  pushMessage({
    role: "bashExecution",
    command: "printf 'direct-one\\ndirect-two\\n'",
    output: "direct-one\ndirect-two",
    exitCode: 0,
    cancelled: false,
    truncated: false,
    timestamp: Date.UTC(2026, 7, 1, 10, 0, tick + 1),
  });
  const todoArgs = {
    action: "batch",
    operations: [
      { action: "create", subject: "检查聚合", status: "in_progress", activeForm: "正在检查聚合" },
      { action: "create", subject: "验证折叠", blockedBy: [1] },
    ],
  };
  const todoDetails = {
    action: "batch",
    params: todoArgs,
    tasks: [
      { id: 1, subject: "检查聚合", status: "in_progress", activeForm: "正在检查聚合" },
      { id: 2, subject: "验证折叠", status: "pending", blockedBy: [1] },
    ],
    nextId: 3,
  };
  assistant([{ type: "toolCall", id: "todo_batch", name: "todo_batch", arguments: todoArgs }]);
  toolResult("todo_batch", "todo_batch", "Applied 2 task operations", false, todoDetails);
  assistant([{ type: "text", text: "命令检查完成。" }], "stop");

  const file = path.join(dir, `2026-08-01T10-00-00-000Z_${sessionId}.jsonl`);
  fs.writeFileSync(file, entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
  console.log("  fixture ->", file);

  // 44 个可显示条目让首屏 40 条恰好从 read 的 toolResult 开始，
  // 用于验证 assistant toolCall / toolResult 跨页时仍合成同一个执行组。
  const paginatedSessionId = crypto.randomUUID();
  const paginatedEntries = [{
    type: "session",
    version: 3,
    id: paginatedSessionId,
    timestamp: "2026-08-02T10:00:00.000Z",
    cwd: FIXTURE_CWD,
  }];
  let paginatedParentId = null;
  let paginatedTick = 0;
  const pushPaginatedMessage = (message) => {
    paginatedTick++;
    const id = crypto.randomUUID().slice(0, 8);
    paginatedEntries.push({
      type: "message",
      id,
      parentId: paginatedParentId,
      timestamp: new Date(Date.UTC(2026, 7, 2, 10, 0, paginatedTick)).toISOString(),
      message,
    });
    paginatedParentId = id;
  };
  const paginatedAssistant = (content, stopReason = "toolUse") => pushPaginatedMessage({
    role: "assistant",
    content,
    stopReason,
    usage: USAGE,
    timestamp: Date.UTC(2026, 7, 2, 10, 0, paginatedTick + 1),
  });
  pushPaginatedMessage({ role: "user", content: [{ type: "text", text: "验证分页执行记录" }] });
  paginatedAssistant([{ type: "toolCall", id: "page_command", name: "bash", arguments: { command: "printf 'page-one\\npage-two\\n'" } }]);
  pushPaginatedMessage({
    role: "toolResult",
    toolCallId: "page_command",
    toolName: "bash",
    content: [{ type: "text", text: "page-one\npage-two" }],
    isError: false,
  });
  paginatedAssistant([{ type: "toolCall", id: "page_read", name: "read", arguments: { path: "src/main/session-history.js" } }]);
  pushPaginatedMessage({
    role: "toolResult",
    toolCallId: "page_read",
    toolName: "read",
    content: [{ type: "text", text: "history line one\nhistory line two" }],
    isError: false,
  });
  paginatedAssistant([{ type: "text", text: "分页检查完成。" }], "stop");
  for (let index = 0; index < 19; index++) {
    pushPaginatedMessage({ role: "user", content: [{ type: "text", text: `填充分页 ${index + 1}` }] });
    paginatedAssistant([{ type: "text", text: `填充回复 ${index + 1}` }], "stop");
  }
  const paginatedFile = path.join(dir, `2026-08-02T10-00-00-000Z_${paginatedSessionId}.jsonl`);
  fs.writeFileSync(paginatedFile, paginatedEntries.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
  console.log("  paginated fixture ->", paginatedFile);
  return { fixtureFile: file, paginatedFile };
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
      // 页面重载期间继续等待。
    }
    await sleep(200);
  }
  throw new Error(`waitFor 超时: ${label}`);
}

async function pressEnter() {
  const params = { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 };
  await send("Input.dispatchKeyEvent", { type: "rawKeyDown", ...params });
  await send("Input.dispatchKeyEvent", { type: "char", ...params, text: "\r", unmodifiedText: "\r" });
  await send("Input.dispatchKeyEvent", { type: "keyUp", ...params });
}

async function main() {
  const { fixtureFile, paginatedFile } = writeFixture();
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
  await waitFor(`state.activeFile === ${JSON.stringify(fixtureFile)} && !sessionSwitching && document.querySelectorAll(".activity-group").length === 1 && document.querySelectorAll(".tool-card").length === 0`, 30000, "单条执行记录稳定出现");
  await sleep(250);

  console.log("[1] 同一用户请求只有一个顶层执行记录");
  const collapsedGroup = await evaluate(`(() => {
    const group = document.querySelector(".activity-group");
    return {
      groups: document.querySelectorAll(".activity-group").length,
      tools: document.querySelectorAll(".tool-card").length,
      summary: (group.querySelector(".activity-summary") || {}).textContent || "",
      task: (group.querySelector(".activity-todo-meta") || {}).textContent || "",
      header: (group.querySelector(".activity-header") || {}).textContent || "",
      aria: group.querySelector(".activity-header").getAttribute("aria-expanded"),
      headerTag: group.querySelector(".activity-header").tagName,
      panelExists: !!document.getElementById("todo-panel"),
      text: group.textContent,
    };
  })()`);
  const privateFragments = ["rg -n tool", "src/renderer/app.js", "missing-script", "printf", "检查聚合", "验证折叠"];
  check("只出现一个执行记录", collapsedGroup.groups === 1 && collapsedGroup.tools === 0, collapsedGroup);
  check("执行记录使用原生折叠按钮", collapsedGroup.headerTag === "BUTTON" && collapsedGroup.aria === "false", collapsedGroup);
  check("组标题汇总操作与任务进度", collapsedGroup.summary.startsWith("已执行 5 项操作") && collapsedGroup.summary.includes("1 项失败") && collapsedGroup.task === "任务 0/2", collapsedGroup);
  check("收起 DOM 不含任何工具详情", privateFragments.every((fragment) => !collapsedGroup.text.includes(fragment)), collapsedGroup);
  check("独立任务面板已移除", collapsedGroup.panelExists === false, collapsedGroup);
  check("旧 bash 大卡片已消失", await evaluate(`document.querySelectorAll(".bash-card").length === 0`));

  console.log("[2] 展开最外层后直接显示命令、输出和任务");
  await evaluate(`document.querySelector(".activity-header").click()`);
  await waitFor(`(() => {
    const cards = [...document.querySelectorAll(".activity-body > .tool-card")];
    const direct = cards.find((card) => card.querySelector(".tool-command-detail")?.textContent.includes("printf"));
    return cards.length === 5 && direct && direct.querySelector(".tool-body").textContent.includes("direct-two");
  })()`, 10000, "五项单层详情与历史命令输出挂载");
  const history = await evaluate(`(() => [...document.querySelectorAll(".activity-body > .tool-card")].map((card) => ({
    id: card.dataset.toolCallId || "",
    isCommand: card.classList.contains("tool-card-command"),
    inline: card.classList.contains("tool-card-inline"),
    command: (card.querySelector(".tool-command-detail") || {}).textContent || "",
    header: (card.querySelector(".tool-inline-header") || {}).textContent || "",
    body: (card.querySelector(".tool-body") || {}).textContent || "",
    nestedDisclosures: card.querySelectorAll("[aria-expanded], .tool-chevron, .command-summary").length,
    taskRows: card.querySelectorAll(".todo-row").length,
  })))()`);
  const commandHistory = history.filter((item) => item.isCommand);
  check("五项工具全部使用单层详情", history.length === 5 && history.every((item) => item.inline && item.nestedDisclosures === 0), history);
  check("三条命令直接显示具体命令", commandHistory.length === 3 && ["rg -n tool", "missing-script", "printf"].every((fragment) => commandHistory.some((item) => item.command.includes(fragment))), commandHistory);
  check("命令输出随最外层一次展开加载", commandHistory.some((item) => item.body.includes("src/renderer/app.js:3")) && commandHistory.some((item) => item.body.includes("missing-script.js")) && commandHistory.some((item) => item.body.includes("direct-two") && item.body.includes("退出码 0")), commandHistory);
  check("不再出现‘命令已运行’子标题", commandHistory.every((item) => !item.command.includes("命令已运行") && !item.body.includes("命令已运行")), commandHistory);
  check("读取操作直接保留摘要且不倾倒全文", history.some((item) => item.id === "read_ok" && item.header.includes("src/renderer/app.js") && item.body === ""), history);
  check("任务直接显示两行且无二次折叠", history.some((item) => item.id === "todo_batch" && item.taskRows === 2 && item.body.includes("检查聚合") && item.body.includes("验证折叠") && !item.body.includes('"tasks"')), history);

  await send("Page.bringToFront");
  await send("Emulation.setFocusEmulationEnabled", { enabled: true });
  await evaluate(`(() => { window.focus(); document.querySelector(".activity-header").focus(); })()`);
  await pressEnter();
  await waitFor(`document.querySelector(".activity-header").getAttribute("aria-expanded") === "false" && document.querySelectorAll(".tool-card").length === 0`, 3000, "Enter 收起唯一 disclosure");
  await pressEnter();
  await waitFor(`document.querySelector(".activity-header").getAttribute("aria-expanded") === "true" && document.querySelectorAll(".activity-body > .tool-card").length === 5`, 3000, "Enter 展开唯一 disclosure");
  check("键盘只操作最外层 disclosure", await evaluate(`document.activeElement === document.querySelector(".activity-header") && document.querySelectorAll(".activity-body [aria-expanded]").length === 0`));

  console.log("[3] 流式命令在最外层展开后直接更新");
  await evaluate(`document.querySelector(".activity-header").click()`);
  await waitFor(`document.querySelectorAll(".tool-card").length === 0`, 3000, "执行组收起");
  const streamStarted = await evaluate(`(() => {
    const id = "collapse_stream_test";
    handleEvent({ type: "tool_execution_start", toolCallId: id, toolName: "bash", args: { command: "streaming-command" } });
    const group = document.querySelector(".activity-group");
    const summary = group.querySelector(".activity-summary");
    return {
      groups: document.querySelectorAll(".activity-group").length,
      tools: document.querySelectorAll(".tool-card").length,
      expanded: group.classList.contains("expanded"),
      aria: group.querySelector(".activity-header").getAttribute("aria-expanded"),
      summary: summary.textContent,
      header: group.querySelector(".activity-header").textContent,
      animation: getComputedStyle(summary).animationName,
    };
  })()`);
  check("运行中收起态仍只有一条弱化摘要", streamStarted.groups === 1 && streamStarted.tools === 0 && !streamStarted.expanded && streamStarted.aria === "false" && streamStarted.summary === "正在执行 6 项操作" && !streamStarted.header.includes("streaming-command") && streamStarted.animation.includes("command-breathe"), streamStarted);

  const stream = await evaluate(`(() => {
    const groupHeader = document.querySelector(".activity-header");
    groupHeader.click();
    const id = "collapse_stream_test";
    let card = state.toolBlocks.get(id).el;
    const started = {
      command: card.querySelector(".tool-command-detail").textContent,
      body: card.querySelector(".tool-body").textContent,
      nested: card.querySelectorAll("[aria-expanded], .tool-chevron, .command-summary").length,
    };
    handleEvent({
      type: "tool_execution_update",
      toolCallId: id,
      partialResult: { content: [{ type: "text", text: "partial-one" }] },
    });
    const partial = card.querySelector(".tool-body").textContent;
    groupHeader.click();
    handleEvent({
      type: "tool_execution_update",
      toolCallId: id,
      partialResult: { content: [{ type: "text", text: "partial-one\\npartial-two" }] },
    });
    const whileCollapsed = {
      tools: document.querySelectorAll(".tool-card").length,
      header: groupHeader.textContent,
    };
    groupHeader.click();
    card = state.toolBlocks.get(id).el;
    const reopened = {
      command: card.querySelector(".tool-command-detail").textContent,
      body: card.querySelector(".tool-body").textContent,
    };
    handleEvent({
      type: "tool_execution_end",
      toolCallId: id,
      toolName: "bash",
      isError: false,
      result: { content: [{ type: "text", text: "partial-one\\npartial-two" }] },
    });
    return {
      started,
      partial,
      whileCollapsed,
      reopened,
      finalStatus: card.className,
      finalBody: card.querySelector(".tool-body").textContent,
      groupCount: document.querySelectorAll(".activity-group").length,
      operationCount: document.querySelectorAll(".activity-body > .tool-card").length,
    };
  })()`);
  check("最外层展开后立即显示流式命令", stream.started.command.includes("streaming-command") && stream.started.body.includes("执行中") && stream.started.nested === 0, stream);
  check("流式输出直接更新", stream.partial.includes("partial-one"), stream);
  check("最外层收起时更新不创建子 DOM", stream.whileCollapsed.tools === 0 && !stream.whileCollapsed.header.includes("streaming-command"), stream);
  check("重新展开后恢复最新命令输出", stream.reopened.command.includes("streaming-command") && stream.reopened.body.includes("partial-two"), stream);
  check("完成后仍在原执行组内", stream.groupCount === 1 && stream.operationCount === 6 && stream.finalStatus.includes("st-done") && stream.finalBody.includes("partial-two"), stream);

  console.log("[4] 失败命令与任务都直接留在外层详情中");
  await evaluate(`document.querySelector(".activity-header").click()`);
  const failedCollapsed = await evaluate(`(() => {
    const id = "collapse_error_test";
    handleEvent({ type: "tool_execution_start", toolCallId: id, toolName: "bash", args: { command: "failing-command" } });
    handleEvent({
      type: "tool_execution_end",
      toolCallId: id,
      toolName: "bash",
      isError: true,
      result: { content: [{ type: "text", text: "synthetic failure" }] },
    });
    const group = document.querySelector(".activity-group");
    return {
      groups: document.querySelectorAll(".activity-group").length,
      tools: document.querySelectorAll(".tool-card").length,
      summary: group.querySelector(".activity-summary").textContent,
      header: group.querySelector(".activity-header").textContent,
      status: group.className,
    };
  })()`);
  check("失败后收起态仍只有一条汇总", failedCollapsed.groups === 1 && failedCollapsed.tools === 0 && failedCollapsed.summary.startsWith("已执行 7 项操作") && failedCollapsed.summary.includes("2 项失败") && !failedCollapsed.header.includes("failing-command") && failedCollapsed.status.includes("st-error"), failedCollapsed);

  const failed = await evaluate(`(() => {
    document.querySelector(".activity-header").click();
    const card = state.toolBlocks.get("collapse_error_test").el;
    return {
      command: card.querySelector(".tool-command-detail").textContent,
      body: card.querySelector(".tool-body").textContent,
      nested: card.querySelectorAll("[aria-expanded], .tool-chevron, .command-summary").length,
      status: card.className,
      widthOk: card.scrollWidth <= card.clientWidth + 1,
    };
  })()`);
  check("失败命令无需二次点击即可看到详情", failed.command.includes("failing-command") && failed.body.includes("synthetic failure") && failed.nested === 0 && failed.status.includes("st-error"), failed);
  check("执行记录内部没有横向溢出", failed.widthOk, failed);

  await evaluate(`(() => { applyTheme("dark"); if (document.activeElement) document.activeElement.blur(); })()`);
  await sleep(100);
  if (EXPANDED_SCREENSHOT_PATH) {
    const expandedScreenshot = await send("Page.captureScreenshot", { format: "png" });
    fs.writeFileSync(EXPANDED_SCREENSHOT_PATH, Buffer.from(expandedScreenshot.data, "base64"));
    console.log("  expanded screenshot ->", EXPANDED_SCREENSHOT_PATH);
  }

  await evaluate(`document.querySelector(".activity-header").click()`);
  await waitFor(`document.querySelectorAll(".tool-card").length === 0`, 3000, "最终收起");
  const finalCollapsed = await evaluate(`document.querySelector(".activity-group").textContent`);
  check("最终收起 DOM 再次清除所有具体内容", ["streaming-command", "failing-command", "synthetic failure", "检查聚合"].every((fragment) => !finalCollapsed.includes(fragment)), finalCollapsed);

  await evaluate(`applyTheme("light")`);
  await send("Emulation.setDeviceMetricsOverride", { width: 760, height: 900, deviceScaleFactor: 1, mobile: false });
  await sleep(100);
  const narrow = await evaluate(`(() => {
    const group = document.querySelector(".activity-group");
    const header = group.querySelector(".activity-header");
    return {
      groupOverflow: group.scrollWidth - group.clientWidth,
      headerOverflow: header.scrollWidth - header.clientWidth,
      summaryWidth: group.querySelector(".activity-summary").getBoundingClientRect().width,
      viewport: document.documentElement.clientWidth,
    };
  })()`);
  check("浅色窄窗口下汇总行无横向溢出", narrow.groupOverflow <= 1 && narrow.headerOverflow <= 1 && narrow.summaryWidth > 0, narrow);
  await send("Emulation.clearDeviceMetricsOverride");
  await sleep(100);

  console.log("[5] 分页边界仍合成一个单层执行记录");
  const paginationReady = await evaluate(`switchToSession(${JSON.stringify(paginatedFile)})`);
  if (!paginationReady) throw new Error("分页夹具会话切换失败");
  await waitFor(`state.activeFile === ${JSON.stringify(paginatedFile)} && !sessionSwitching && state.history.partialStart`, 30000, "分页首屏稳定");
  await evaluate(`(() => { while (state.renderStart > 0) insertEarlierBlocks(); })()`);
  await waitFor(`document.querySelectorAll(".activity-group").length === 1`, 5000, "首屏半组挂载");
  const pageBefore = await evaluate(`(() => {
    const group = document.querySelector(".activity-group");
    return {
      groups: document.querySelectorAll(".activity-group").length,
      stateItems: state.blocks.find((block) => block.kind === "activity").items.length,
      tools: state.toolBlocks.size,
      partialStart: state.history.partialStart,
      text: group.textContent,
    };
  })()`);
  check("分页首屏只有结果侧的半个执行组", pageBefore.groups === 1 && pageBefore.stateItems === 1 && pageBefore.tools === 1 && pageBefore.partialStart && !pageBefore.text.includes("page-one"), pageBefore);

  await evaluate(`loadEarlierBlocks()`);
  await waitFor(`!state.history.loading && !state.history.hasMore && state.toolBlocks.has("page_command") && state.toolBlocks.has("page_read") && state.blocks.filter((block) => block.kind === "activity").length === 1 && state.blocks.find((block) => block.kind === "activity").items.length === 2`, 10000, "跨页执行组合并");
  const pageCollapsed = await evaluate(`(() => {
    const group = document.querySelector(".activity-group");
    return {
      groups: document.querySelectorAll(".activity-group").length,
      summary: group.querySelector(".activity-summary").textContent,
      tools: document.querySelectorAll(".tool-card").length,
      text: group.textContent,
    };
  })()`);
  check("跨页后仍只有一个收起入口", pageCollapsed.groups === 1 && pageCollapsed.summary === "已执行 2 项操作" && pageCollapsed.tools === 0 && !pageCollapsed.text.includes("printf"), pageCollapsed);
  await evaluate(`document.querySelector(".activity-header").click()`);
  await waitFor(`(() => {
    const card = document.querySelector('[data-tool-call-id="page_command"]');
    return card && card.querySelector(".tool-body").textContent.includes("page-two");
  })()`, 10000, "跨页命令懒加载");
  const pageExpanded = await evaluate(`(() => {
    const command = document.querySelector('[data-tool-call-id="page_command"]');
    const read = document.querySelector('[data-tool-call-id="page_read"]');
    return {
      cards: document.querySelectorAll(".activity-body > .tool-card").length,
      command: command.querySelector(".tool-command-detail").textContent,
      output: command.querySelector(".tool-body").textContent,
      read: read.querySelector(".tool-inline-header").textContent,
      nested: document.querySelectorAll(".activity-body [aria-expanded], .activity-body .tool-chevron").length,
    };
  })()`);
  check("跨页调用与结果恢复为单层完整详情", pageExpanded.cards === 2 && pageExpanded.command.includes("printf") && pageExpanded.output.includes("page-two") && pageExpanded.read.includes("src/main/session-history.js") && pageExpanded.nested === 0, pageExpanded);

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
