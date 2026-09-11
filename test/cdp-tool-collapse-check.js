// 完成态过程总结、文件变更与工具分级折叠端到端验证：
//   [0] 完成后只展示最终答复，过程默认折叠，文件变更独立汇总
//   [1] 可见助手说明切分工具批次，连续纯工具消息仍合并
//   [2] 展开分段记录后，所有工具只保留一行摘要；完整详情在右侧审阅栏按需打开（对话流保持可见）
//   [3] 流式工具追加到当前批次，右侧详情实时刷新且不往对话里挂正文
//   [3.5] 下一段思考开始时，上一批执行记录自动收起
//   [4] 新的可见说明让后续失败命令进入新的执行记录
//   [5] 运行期间过程保持可见，仅在 settled 后切换为完成态
//   [6] 超长单轮 settled 后自动补齐分页并进入总结态
//   [7] toolCall / toolResult 跨历史分页边界时仍合成一个分级执行组
// 前置（必须使用隔离实例，禁止连接用户实例）：
//   PI_CODING_AGENT_DIR=C:/tmp/tool-collapse-e2e/agent node tools/start.js \
//     --remote-debugging-port=9555 --user-data-dir=C:/tmp/tool-collapse-e2e/udd
"use strict";

const { createCdpClient } = require("./cdp-client");

const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");

const PORT = process.env.CDP_PORT || 9555;
const AGENT_DIR = process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
// 隔离测试（test_run）会把会话根指到 PI_CODING_AGENT_SESSION_DIR，夹具必须写进同一个根。
const SESSION_ROOT = process.env.PI_CODING_AGENT_SESSION_DIR || path.join(AGENT_DIR, "sessions");
const FIXTURE_CWD = "/private/tmp/tool-collapse-e2e/proj";
const SCREENSHOT_PATH = process.env.TOOL_COLLAPSE_SCREENSHOT || null;
const EXPANDED_SCREENSHOT_PATH = process.env.TOOL_COLLAPSE_EXPANDED_SCREENSHOT || (SCREENSHOT_PATH ? SCREENSHOT_PATH.replace(/(\.png)?$/i, "-expanded.png") : null);
// 可选：操作行（展开历史批次）与运行中流式操作行的截图，便于人工核对样式。
const ROWS_SCREENSHOT_PATH = process.env.TOOL_COLLAPSE_ROWS_SCREENSHOT || null;
const LIVE_SCREENSHOT_PATH = process.env.TOOL_COLLAPSE_LIVE_SCREENSHOT || null;

async function capture(path, { scrollTo = null } = {}) {
  if (!path) return;
  await evaluate(scrollTo ? `${scrollTo}.scrollIntoView({ block: "start" })` : `scrollToBottom(true)`);
  await sleep(150);
  const shot = await send("Page.captureScreenshot", { format: "png" });
  fs.writeFileSync(path, Buffer.from(shot.data, "base64"));
  console.log("  screenshot ->", path);
}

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
  const dir = path.join(SESSION_ROOT, "--private-tmp-tool-collapse-e2e-proj--");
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
  const longCommand = "rg -n tool src/renderer | head -n 3" + " --glob src/renderer/very-long-command-segment-*.js".repeat(24);
  const searchOutput = Array.from({ length: 69 }, (_, index) => `search result ${index + 1}`).join("\n");
  assistant([
    { type: "thinking", thinking: "用户要验证命令输出折叠，先看渲染层里的工具实现。\n再挑一个长命令确认摘要会截断。" },
    { type: "text", text: "先检查渲染层中的工具实现。" },
    { type: "toolCall", id: "bash_ok", name: "bash", arguments: { command: longCommand } },
    { type: "toolCall", id: "edit_ok", name: "edit", arguments: { path: "src/renderer/tool-activity.js", edits: [{ oldText: "const before = true;", newText: "const after = true;" }] } },
    { type: "toolCall", id: "write_ok", name: "write", arguments: { path: "C:/tmp/generated.js", content: "generated-one\ngenerated-two\n" } },
  ]);
  toolResult("bash_ok", "bash", "src/renderer/app.js:1\nsrc/renderer/app.js:2\nsrc/renderer/app.js:3");
  toolResult("edit_ok", "edit", "Successfully replaced 1 block", false, {
    patch: "--- src/renderer/tool-activity.js\n+++ src/renderer/tool-activity.js\n@@ -1,1 +1,1 @@\n-const before = true;\n+const after = true;",
  });
  toolResult("write_ok", "write", "Wrote 2 lines to C:/tmp/generated.js");
  assistant([
    { type: "toolCall", id: "read_ok", name: "read", arguments: { path: "src/renderer/app.js" } },
    { type: "toolCall", id: "search_ok", name: "web_search", arguments: { queries: ["tool disclosure defaults", "tool output lazy loading"], includeContent: false, numResults: 5, provider: "auto", query: "", recencyFilter: "year", workflow: "none", domainFilter: ["github.com"] } },
  ]);
  toolResult("read_ok", "read", "line one\nline two\nline three\nline four");
  toolResult("search_ok", "web_search", searchOutput);
  assistant([
    { type: "text", text: "基础路径已确认，接着验证错误命令与直接执行记录。" },
    { type: "toolCall", id: "bash_fail", name: "bash", arguments: { command: "node missing-script.js" } },
  ]);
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
  assistant([
    { type: "text", text: "命令路径已覆盖，最后核对任务快照。" },
    { type: "toolCall", id: "todo_batch", name: "todo_batch", arguments: todoArgs },
  ]);
  toolResult("todo_batch", "todo_batch", "Applied 2 task operations", false, todoDetails);
  assistant([{ type: "text", text: "[Completion review / completion-review] 审查结论：命令检查完成。" }], "stop");

  const file = path.join(dir, `2026-08-01T10-00-00-000Z_${sessionId}.jsonl`);
  fs.writeFileSync(file, entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
  console.log("  fixture ->", file);

  // 前一轮超过 40 条记录，末尾再放一个完整轮次。首屏应直接从末轮用户消息
  // 开始；第一次补页落在 read 的 toolResult，第二次补页再恢复对应 toolCall。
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
  for (let index = 0; index < 38; index++) {
    paginatedAssistant([{ type: "text", text: `分页前阶段 ${index + 1}` }], "stop");
  }
  pushPaginatedMessage({ role: "user", content: [{ type: "text", text: "当前轮次必须首屏可见" }] });
  paginatedAssistant([{ type: "text", text: "当前轮次回答" }], "stop");
  const paginatedFile = path.join(dir, `2026-08-02T10-00-00-000Z_${paginatedSessionId}.jsonl`);
  fs.writeFileSync(paginatedFile, paginatedEntries.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
  console.log("  paginated fixture ->", paginatedFile);

  // 单轮超过首屏两页：结束事件必须自动向前补到用户消息，不能依赖右上角手动加载。
  const longSessionId = crypto.randomUUID();
  const longEntries = [{
    type: "session",
    version: 3,
    id: longSessionId,
    timestamp: "2026-08-03T10:00:00.000Z",
    cwd: FIXTURE_CWD,
  }];
  let longParentId = null;
  let longTick = 0;
  const pushLongMessage = (message) => {
    longTick++;
    const id = crypto.randomUUID().slice(0, 8);
    longEntries.push({
      type: "message",
      id,
      parentId: longParentId,
      timestamp: new Date(Date.UTC(2026, 7, 3, 10, 0, longTick)).toISOString(),
      message,
    });
    longParentId = id;
  };
  pushLongMessage({ role: "user", content: [{ type: "text", text: "验证长会话自动总结" }] });
  for (let index = 0; index < 42; index++) {
    const id = `long_tool_${index}`;
    const name = index === 0 ? "edit" : "read";
    const arguments_ = index === 0
      ? { path: "src/long-settled.js", edits: [{ oldText: "before", newText: "after" }] }
      : { path: `src/read-${index}.js` };
    pushLongMessage({
      role: "assistant",
      content: [{ type: "toolCall", id, name, arguments: arguments_ }],
      stopReason: "toolUse",
      usage: USAGE,
    });
    pushLongMessage({
      role: "toolResult",
      toolCallId: id,
      toolName: name,
      content: [{ type: "text", text: index === 0 ? "Successfully replaced 1 block" : `read ${index}` }],
      isError: false,
    });
  }
  pushLongMessage({
    role: "assistant",
    content: [{ type: "text", text: "长会话已完成。" }],
    stopReason: "stop",
    usage: USAGE,
  });
  const longSettledFile = path.join(dir, `2026-08-03T10-00-00-000Z_${longSessionId}.jsonl`);
  fs.writeFileSync(longSettledFile, longEntries.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
  console.log("  long settled fixture ->", longSettledFile);
  return { fixtureFile: file, paginatedFile, longSettledFile };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let ws;
let send;
let evaluate;
let failures = 0;

function check(name, condition, detail) {
  if (condition) console.log(`  PASS ${name}`);
  else {
    failures++;
    console.log(`  FAIL ${name}${detail ? `: ${JSON.stringify(detail).slice(0, 500)}` : ""}`);
  }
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

/** 收起仍展开的最新执行组；自动收起后不要再用点击把它翻回展开。 */
async function collapseLastActivityGroup() {
  await evaluate(`(() => {
    const group = [...document.querySelectorAll(".activity-group")].at(-1);
    if (group.classList.contains("expanded")) group.querySelector(".activity-header").click();
  })()`);
}

/** 当前是否显示在右侧审阅栏的操作详情（对话流始终留在左侧）。 */
const TOOL_DETAIL_OPEN = `!document.getElementById("session-inspector").hidden && !!document.querySelector("#session-inspector-body .session-inspector-tool-body")`;

/** 点击操作行 → 右侧审阅栏打开该操作详情，左侧对话流保持可见。 */
async function openToolDetail(toolCallId, selector = ".tool-item-header") {
  await evaluate(`document.querySelector('[data-tool-call-id="${toolCallId}"] ${selector}').click()`);
  await waitFor(TOOL_DETAIL_OPEN, 5000, `操作详情打开 ${toolCallId}`);
}

/** 收起审阅栏：后续断言仍按「审阅栏默认关闭」的既有语义继续。 */
async function closeToolDetail() {
  await evaluate(`setSessionInspectorOpen(false)`);
  await waitFor(`document.getElementById("session-inspector").hidden`, 5000, "审阅栏收起");
}

/** 操作详情快照：标题/正文/状态 + 对话流是否仍然可见。 */
async function toolDetailState() {
  return evaluate(`(() => {
    const panel = document.getElementById("session-inspector");
    const title = panel.querySelector(".session-inspector-tool-title");
    const body = panel.querySelector(".session-inspector-tool-body");
    const status = panel.querySelector(".session-inspector-tool-status");
    return {
      open: !panel.hidden,
      chatVisible: !document.getElementById("session-view").classList.contains("hidden"),
      title: title ? title.textContent : "",
      body: body ? body.textContent : "",
      status: status ? status.textContent : "",
    };
  })()`);
}

async function pressEnter() {
  const params = { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 };
  await send("Input.dispatchKeyEvent", { type: "rawKeyDown", ...params });
  await send("Input.dispatchKeyEvent", { type: "char", ...params, text: "\r", unmodifiedText: "\r" });
  await send("Input.dispatchKeyEvent", { type: "keyUp", ...params });
}

async function main() {
  const { fixtureFile, paginatedFile, longSettledFile } = writeFixture();
  const response = await fetch(`http://127.0.0.1:${PORT}/json`);
  const target = (await response.json()).find((item) => item.type === "page" && item.url.includes("index.html"));
  if (!target) throw new Error("index.html target not found");

  ws = new WebSocket(target.webSocketDebuggerUrl);

  ({ send, evaluate } = createCdpClient(ws));
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });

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
  await evaluate(`(() => {
    const releaseNotesClose = document.getElementById("release-notes-close");
    if (releaseNotesClose) releaseNotesClose.click();
  })()`);
  const projectReady = await evaluate(`switchProject(${JSON.stringify(FIXTURE_CWD)})`);
  if (!projectReady) throw new Error("夹具项目连接失败");
  await waitFor(`state.connected && !state.projectConnecting && state.cwd === ${JSON.stringify(FIXTURE_CWD)}`, 30000, "夹具项目连接稳定");
  const sessionReady = await evaluate(`switchToSession(${JSON.stringify(fixtureFile)})`);
  if (!sessionReady) throw new Error("夹具会话切换失败");
  await waitFor(`state.activeFile === ${JSON.stringify(fixtureFile)} && !sessionSwitching && document.querySelectorAll(".activity-group").length === 3 && document.querySelectorAll(".tool-card").length === 0`, 30000, "三段执行记录稳定出现");
  await sleep(250);

  console.log("[0] 完成后折叠过程并汇总文件变更");
  const completedTurn = await evaluate(`(() => {
    const process = document.querySelector(".turn-process");
    const files = document.querySelector(".turn-files");
    return {
      processAria: process?.querySelector(".turn-process-header")?.getAttribute("aria-expanded") || "",
      processLabel: process?.textContent || "",
      hiddenProcessItems: document.querySelectorAll(".turn-process-item[hidden]").length,
      visibleAssistants: [...document.querySelectorAll(".msg-assistant")].filter((item) => !item.hidden).map((item) => item.textContent.trim()),
      fileCount: files?.querySelector(".turn-files-count")?.textContent || "",
      filePaths: [...(files?.querySelectorAll(".turn-file code") || [])].map((item) => item.textContent),
      fileStats: [...(files?.querySelectorAll(".turn-file-stats") || [])].map((item) => item.textContent),
      totalStats: files?.querySelector(".turn-files-stats")?.textContent || "",
      gitProjects: [...(files?.querySelectorAll(".turn-files-git") || [])].map((item) => item.dataset.turnGitCwd),
      fileAria: [...(files?.querySelectorAll(".turn-file-header") || [])].map((item) => item.getAttribute("aria-expanded")),
      diffLines: files?.querySelectorAll(".turn-file-detail .diff > div").length || 0,
    };
  })()`);
  check("完成态默认只展示最终答复", completedTurn.processAria === "false" && completedTurn.hiddenProcessItems === 6 && completedTurn.visibleAssistants.length === 1 && completedTurn.visibleAssistants[0] === "Completion review", completedTurn);
  const collapsedReview = await evaluate(`(() => {
    const review = document.querySelector(".completion-review-header");
    return { aria: review?.getAttribute("aria-expanded"), body: document.querySelectorAll(".completion-review-body").length };
  })()`);
  check("Completion review 默认收起且不挂载正文", collapsedReview.aria === "false" && collapsedReview.body === 0, collapsedReview);
  await evaluate(`document.querySelector(".completion-review-header").click()`);
  await waitFor(`document.querySelector(".completion-review-header").getAttribute("aria-expanded") === "true"`, 3000, "展开 Completion review");
  const expandedReview = await evaluate(`(() => document.querySelector(".completion-review-body")?.textContent.trim() || "")()`);
  check("Completion review 展开后显示审阅正文", expandedReview === "[Completion review / completion-review] 审查结论：命令检查完成。", expandedReview);
  await evaluate(`document.querySelector(".completion-review-header").click()`);
  check("过程摘要包含说明与操作数量且不显示失败", completedTurn.processLabel.includes("3 条说明") && completedTurn.processLabel.includes("8 项操作") && !completedTurn.processLabel.includes("项失败"), completedTurn);
  check("文件变更独立汇总且去重", completedTurn.fileCount === "2 个文件" && completedTurn.filePaths.join("|") === "src/renderer/tool-activity.js|C:/tmp/generated.js", completedTurn);
  check("每个文件和总计均显示增删行数", completedTurn.fileStats.join("|") === "+1-1|+2-0" && completedTurn.totalStats === "+3-1", completedTurn);
  check("文件汇总提供当前改动项目的 Git 快捷按钮", completedTurn.gitProjects.join("|") === FIXTURE_CWD, completedTurn);
  check("文件详情默认收起且 diff 不进入 DOM", completedTurn.fileAria.every((aria) => aria === "false") && completedTurn.diffLines === 0, completedTurn);
  const openedGitProject = await evaluate(`(() => {
    const original = WorkspaceTabs.openGitTab;
    let opened = null;
    WorkspaceTabs.openGitTab = (cwd) => { opened = cwd; };
    document.querySelector(".turn-files-git").click();
    WorkspaceTabs.openGitTab = original;
    return opened;
  })()`);
  check("Git 快捷按钮打开对应项目标签", openedGitProject === FIXTURE_CWD, openedGitProject);
  await evaluate(`document.querySelectorAll(".turn-file-header")[0].click()`);
  await waitFor(`document.querySelectorAll(".turn-file-detail .diff > div").length > 0`, 3000, "展开单文件差异");
  const expandedFile = await evaluate(`(() => {
    const files = document.querySelector(".turn-files");
    const rows = [...files.querySelectorAll(".turn-file")];
    return {
      arias: rows.map((row) => row.querySelector(".turn-file-header").getAttribute("aria-expanded")),
      firstDiff: rows[0].querySelector(".turn-file-detail").textContent,
      secondDiff: rows[1].querySelector(".turn-file-detail").textContent,
    };
  })()`);
  check("点击文件行只展开该文件的更改详情", expandedFile.arias.join("|") === "true|false" && expandedFile.firstDiff.includes("const before") && expandedFile.firstDiff.includes("const after") && expandedFile.secondDiff === "", expandedFile);
  await evaluate(`document.querySelectorAll(".turn-file-header")[0].click()`);
  await waitFor(`document.querySelectorAll(".turn-file-detail .diff > div").length === 0`, 3000, "收起单文件差异");

  console.log("[0.1] 文件列表默认只展示前三项，其余按需展开");
  const filePreview = await evaluate(`(() => {
    const block = state.blocks.find((item) => item.kind === "turnFiles");
    window.__toolCollapseOriginalTurnFiles = block.files;
    block.expandedFiles.clear();
    block.showAllFiles = false;
    block.files = [
      ...block.files,
      { path: "src/preview-3.js", status: "added", add: 3, del: 1, diffs: [] },
      { path: "src/preview-4.js", status: "modified", add: 4, del: 2, diffs: ["--- src/preview-4.js\\n+++ src/preview-4.js\\n@@\\n-old\\n+new"] },
      { path: "src/preview-5.js", status: "modified", add: 5, del: 0, diffs: [] },
      { path: "src/preview-6.js", status: "deleted", add: 6, del: 3, diffs: [] },
    ];
    renderTurnFiles(block.el, block);
    const toggle = block.el.querySelector(".turn-files-toggle");
    return {
      totalFiles: block.files.length,
      count: block.el.querySelector(".turn-files-count").textContent,
      totalStats: block.el.querySelector(".turn-files-stats").textContent,
      rows: block.el.querySelectorAll(".turn-file").length,
      paths: [...block.el.querySelectorAll(".turn-file code")].map((item) => item.textContent),
      indexes: [...block.el.querySelectorAll(".turn-file-header")].map((item) => item.dataset.turnFileIndex),
      toggleText: toggle && toggle.textContent.trim(),
      toggleAria: toggle && toggle.getAttribute("aria-expanded"),
    };
  })()`);
  check("六个修改文件默认只挂载前三项", filePreview.totalFiles === 6 && filePreview.count === "6 个文件" && filePreview.rows === 3 && filePreview.paths.join("|") === "src/renderer/tool-activity.js|C:/tmp/generated.js|src/preview-3.js" && filePreview.indexes.join("|") === "0|1|2", filePreview);
  check("折叠时仍按全部文件汇总并提示剩余数量", filePreview.totalStats === "+21-7" && filePreview.toggleText === "再显示 3 个文件" && filePreview.toggleAria === "false", filePreview);

  await evaluate(`document.querySelector(".turn-files-toggle").click()`);
  await waitFor(`document.querySelectorAll(".turn-file").length === 6 && document.querySelector(".turn-files-toggle").getAttribute("aria-expanded") === "true"`, 3000, "展开其他文件");
  const expandedFiles = await evaluate(`(() => {
    const card = document.querySelector(".turn-files");
    const toggle = card.querySelector(".turn-files-toggle");
    return {
      rows: card.querySelectorAll(".turn-file").length,
      paths: [...card.querySelectorAll(".turn-file code")].map((item) => item.textContent),
      toggleText: toggle.textContent.trim(),
      toggleAria: toggle.getAttribute("aria-expanded"),
    };
  })()`);
  check("展开后展示全部文件并提供收起入口", expandedFiles.rows === 6 && expandedFiles.paths.at(-1) === "src/preview-6.js" && expandedFiles.toggleText === "收起其他 3 个文件" && expandedFiles.toggleAria === "true", expandedFiles);

  await evaluate(`document.querySelectorAll(".turn-file-header")[3].click()`);
  await waitFor(`!!document.querySelector('[data-turn-file-detail="3"] .diff > div')`, 3000, "展开折叠区文件差异");
  await evaluate(`document.querySelector(".turn-files-toggle").click()`);
  await waitFor(`document.querySelectorAll(".turn-file").length === 3`, 3000, "再次收起其他文件");
  await evaluate(`document.querySelector(".turn-files-toggle").click()`);
  await waitFor(`document.querySelectorAll(".turn-file").length === 6`, 3000, "再次展开其他文件");
  const restoredFile = await evaluate(`(() => {
    const row = document.querySelectorAll(".turn-file")[3];
    return {
      aria: row.querySelector(".turn-file-header").getAttribute("aria-expanded"),
      diff: row.querySelector(".turn-file-detail").textContent,
    };
  })()`);
  check("列表收起再展开后保留单文件差异状态", restoredFile.aria === "true" && restoredFile.diff.includes("old") && restoredFile.diff.includes("new"), restoredFile);
  await evaluate(`document.querySelector(".turn-files-toggle").click()`);
  await waitFor(`document.querySelectorAll(".turn-file").length === 3`, 3000, "截图前恢复默认文件数量");
  if (SCREENSHOT_PATH) {
    const completedScreenshot = await send("Page.captureScreenshot", { format: "png" });
    fs.writeFileSync(SCREENSHOT_PATH, Buffer.from(completedScreenshot.data, "base64"));
    console.log("  completed turn screenshot ->", SCREENSHOT_PATH);
  }
  await send("Emulation.setDeviceMetricsOverride", { width: 720, height: 900, deviceScaleFactor: 1, mobile: false });
  const narrowFiles = await evaluate(`(() => {
    const card = document.querySelector(".turn-files");
    const rows = [...card.querySelectorAll(".turn-file-header")];
    return {
      cardOverflow: card.scrollWidth - card.clientWidth,
      rowOverflows: rows.map((row) => row.scrollWidth - row.clientWidth),
      statsVisible: rows.every((row) => row.querySelector(".turn-file-stats").getBoundingClientRect().width > 0),
      chevronsVisible: rows.every((row) => row.querySelector(".turn-file-chevron").getBoundingClientRect().width > 0),
      toggleOverflow: card.querySelector(".turn-files-toggle").scrollWidth - card.querySelector(".turn-files-toggle").clientWidth,
    };
  })()`);
  check("窄窗口下路径截断且行数与展开入口保持可见", narrowFiles.cardOverflow <= 1 && narrowFiles.rowOverflows.every((value) => value <= 1) && narrowFiles.statsVisible && narrowFiles.chevronsVisible && narrowFiles.toggleOverflow <= 1, narrowFiles);
  await send("Emulation.clearDeviceMetricsOverride");
  await evaluate(`(() => {
    const block = state.blocks.find((item) => item.kind === "turnFiles");
    block.files = window.__toolCollapseOriginalTurnFiles;
    block.showAllFiles = false;
    block.expandedFiles.clear();
    delete window.__toolCollapseOriginalTurnFiles;
    renderTurnFiles(block.el, block);
  })()`);
  await evaluate(`document.querySelector(".turn-process-header").click()`);
  await waitFor(`document.querySelector(".turn-process-header").getAttribute("aria-expanded") === "true" && document.querySelectorAll(".turn-process-item:not([hidden])").length === 6`, 3000, "展开分析与执行过程");

  console.log("[1] 可见说明把同一用户请求切成三段执行记录");
  const collapsedGroups = await evaluate(`(() => {
    const groups = [...document.querySelectorAll(".activity-group")];
    const sequence = state.blocks
      .filter((block) => block.kind === "assistant" || block.kind === "activity")
      .map((block) => block.kind);
    return {
      groups: groups.length,
      tools: document.querySelectorAll(".tool-card").length,
      summaries: groups.map((group) => group.querySelector(".activity-summary").textContent),
      tasks: groups.map((group) => (group.querySelector(".activity-todo-meta") || {}).textContent || ""),
      arias: groups.map((group) => group.querySelector(".activity-header").getAttribute("aria-expanded")),
      headerTags: groups.map((group) => group.querySelector(".activity-header").tagName),
      texts: groups.map((group) => group.textContent),
      sequence,
      panel: (() => {
        const panel = document.getElementById("todo-panel");
        return {
          hidden: panel.classList.contains("hidden"),
          aria: panel.querySelector(".todo-header").getAttribute("aria-expanded"),
          progress: panel.querySelector(".todo-progress").textContent,
          rows: panel.querySelectorAll(".todo-row").length,
          directAboveComposer: panel.nextElementSibling === document.getElementById("composer"),
        };
      })(),
    };
  })()`);
  const privateFragments = ["rg -n tool", "src/renderer/app.js", "generated-one", "missing-script", "printf", "检查聚合", "验证折叠"];
  check("三段说明后各有一条执行记录", collapsedGroups.groups === 3 && collapsedGroups.tools === 0 && collapsedGroups.sequence.join(",") === "assistant,activity,assistant,activity,assistant,activity,assistant", collapsedGroups);
  check("连续纯工具消息合并为 5/2/1 三个批次", collapsedGroups.summaries.join("|") === "已执行 5 项操作|已执行 2 项操作|已执行 1 项操作" && collapsedGroups.tasks[2] === "任务 0/2", collapsedGroups);
  check("三组均使用原生收起按钮", collapsedGroups.headerTags.every((tag) => tag === "BUTTON") && collapsedGroups.arias.every((aria) => aria === "false"), collapsedGroups);
  check("收起 DOM 不含任何工具详情", collapsedGroups.texts.every((text) => privateFragments.every((fragment) => !text.includes(fragment))), collapsedGroups);
  check("任务面板在输入框上方默认折叠", !collapsedGroups.panel.hidden && collapsedGroups.panel.aria === "false" && collapsedGroups.panel.progress === "0/2" && collapsedGroups.panel.rows === 0 && collapsedGroups.panel.directAboveComposer, collapsedGroups);
  check("旧 bash 大卡片已消失", await evaluate(`document.querySelectorAll(".bash-card").length === 0`));

  console.log("[2] 展开分段记录后，所有工具正文保持第二层收起");
  await evaluate(`[...document.querySelectorAll(".activity-header")].forEach((header) => header.click())`);
  await waitFor(`document.querySelectorAll(".activity-body > .tool-card").length === 8`, 10000, "八项工具详情挂载");
  const history = await evaluate(`(() => [...document.querySelectorAll(".activity-body > .tool-card")].map((card) => {
    const header = card.querySelector(".tool-item-header");
    return {
    id: card.dataset.toolCallId || "",
    isCommand: card.classList.contains("tool-card-command"),
    inline: card.classList.contains("tool-card-inline"),
    command: (card.querySelector(".tool-command-detail") || {}).textContent || "",
    header: (card.querySelector(".tool-inline-header") || {}).textContent || "",
    rowText: header ? header.textContent : "",
    rowTip: header ? header.getAttribute("data-tip") || "" : "",
    rowAria: header ? header.getAttribute("aria-label") || "" : "",
    label: (card.querySelector(".tool-name") || {}).textContent || "",
    preview: (card.querySelector(".tool-preview") || {}).textContent || "",
    iconName: card.querySelector(".tool-leading-icon svg") ? "svg" : "",
    iconPaths: card.querySelectorAll(".tool-leading-icon svg path").length,
    body: (card.querySelector(".tool-body") || {}).textContent || "",
    inlineBody: !!card.querySelector(".tool-body"),
    itemButtons: card.querySelectorAll(".tool-item-header").length,
    itemWhiteSpace: card.querySelector(".tool-item-header") ? getComputedStyle(card.querySelector(".tool-item-header")).whiteSpace : "",
    commandButtons: card.querySelectorAll(".tool-command-header").length,
    commandClipped: (() => {
      const preview = card.querySelector(".tool-command-detail");
      return !!preview && preview.scrollWidth > preview.clientWidth && getComputedStyle(preview).whiteSpace === "nowrap";
    })(),
    commandTip: header ? header.getAttribute("data-tip") || "" : "",
    editButtons: card.querySelectorAll(".tool-detail-header").length,
    badge: (card.querySelector(".diff-badge") || {}).textContent || "",
    taskRows: card.querySelectorAll(".todo-row").length,
  }; }))()`);
  const commandHistory = history.filter((item) => item.isCommand);
  const editHistory = history.find((item) => item.id === "edit_ok");
  const writeHistory = history.find((item) => item.id === "write_ok");
  const readHistory = history.find((item) => item.id === "read_ok");
  const searchHistory = history.find((item) => item.id === "search_ok");
  const todoHistory = history.find((item) => item.id === "todo_batch");
  check("八项工具分布在三段执行记录中", history.length === 8 && history.every((item) => item.inline), history);
  check("操作行只保留单行摘要，聊天里不挂正文 DOM", history.every((item) => item.itemButtons === 1 && !item.inlineBody && item.itemWhiteSpace === "nowrap" && item.body === ""), history);
  check("每个操作行首都有类型图标、动作名与目标预览", history.every((item) => item.iconName === "svg" && item.iconPaths > 0 && item.label && item.preview), history);
  check("三条命令各提供一个行入口", commandHistory.length === 3 && commandHistory.every((item) => item.commandButtons === 1), commandHistory);
  const longCommandRow = commandHistory.find((item) => item.id === "bash_ok");
  check("长命令收起时仅显示单行开头摘要", !!longCommandRow && longCommandRow.command.startsWith("rg -n tool") && longCommandRow.command.endsWith("…") && longCommandRow.commandTip.includes("very-long-command-segment") && longCommandRow.commandTip.length > longCommandRow.command.length, longCommandRow);
  check("编辑行显示增删行数且不挂 diff DOM", editHistory && editHistory.itemButtons === 1 && editHistory.preview.includes("tool-activity.js") && editHistory.badge.includes("+1") && editHistory.badge.includes("−1") && !editHistory.inlineBody, editHistory);
  check("写入行显示准确新增行数且不挂内容 DOM", writeHistory && writeHistory.itemButtons === 1 && writeHistory.preview.includes("C:/tmp/generated.js") && writeHistory.badge.includes("+2") && !writeHistory.badge.includes("−") && !writeHistory.inlineBody, writeHistory);
  check("收起的命令行可见但输出不进入 DOM", ["rg -n tool", "missing-script", "printf"].every((fragment) => commandHistory.some((item) => item.command.includes(fragment))) && commandHistory.every((item) => !item.inlineBody), commandHistory);
  check("读取操作默认只保留单行摘要", readHistory && readHistory.preview.includes("src/renderer/app.js") && !readHistory.inlineBody, readHistory);
  check("搜索操作默认只保留动作、行数与行入口", searchHistory && searchHistory.label === "搜索" && searchHistory.rowText.includes("69 行") && (searchHistory.rowText.match(/69 行/g) || []).length === 1 && !searchHistory.inlineBody, searchHistory);
  check("任务操作默认不挂任务正文", todoHistory && todoHistory.preview.includes("批量") && todoHistory.taskRows === 0 && !todoHistory.inlineBody, todoHistory);
  await capture(ROWS_SCREENSHOT_PATH, { scrollTo: "document.querySelector('.turn-process')" });

  await openToolDetail("search_ok", ".tool-detail-header");
  await waitFor(`document.querySelector("#session-inspector-body .session-inspector-tool-body").textContent.includes("search result 69")`, 10000, "搜索参数与结果按需懒加载");
  const searchDetail = await toolDetailState();
  check("点击搜索摘要在右侧显示多行参数与输出", searchDetail.open && searchDetail.chatVisible && searchDetail.title.includes("搜索") && searchDetail.body.includes("tool disclosure defaults") && searchDetail.body.includes("search result 69"), searchDetail);
  await closeToolDetail();

  await openToolDetail("todo_batch", ".tool-detail-header");
  const todoDetail = await evaluate(`(() => {
    const panel = document.getElementById("session-inspector-body");
    return { rows: panel.querySelectorAll(".todo-row").length, body: panel.querySelector(".session-inspector-tool-body").textContent };
  })()`);
  check("点击任务摘要在右侧显示任务列表", todoDetail.rows === 2 && todoDetail.body.includes("检查聚合") && todoDetail.body.includes("验证折叠") && !todoDetail.body.includes('"tasks"'), todoDetail);
  await closeToolDetail();

  await openToolDetail("edit_ok", ".tool-detail-header");
  await waitFor(`document.querySelector("#session-inspector-body .session-inspector-tool-body").textContent.includes("const after")`, 10000, "编辑 diff 按需懒加载");
  const editDetail = await toolDetailState();
  check("点击编辑行在右侧显示 diff", editDetail.open && editDetail.chatVisible && editDetail.body.includes("const before") && editDetail.body.includes("const after"), editDetail);
  await closeToolDetail();

  await openToolDetail("write_ok", ".tool-detail-header");
  await waitFor(`document.querySelector("#session-inspector-body .session-inspector-tool-body").textContent.includes("generated-one")`, 10000, "写入内容按需懒加载");
  const writeDetail = await toolDetailState();
  check("点击写入行在右侧显示写入内容", writeDetail.open && writeDetail.chatVisible && writeDetail.body.includes("generated-one") && writeDetail.body.includes("generated-two"), writeDetail);
  await closeToolDetail();

  await openToolDetail("bash_ok", ".tool-command-header");
  await waitFor(`document.querySelector("#session-inspector-body .session-inspector-tool-body").textContent.includes("src/renderer/app.js:3")`, 10000, "单条历史命令输出懒加载");
  const oneDetail = await evaluate(`(() => ({
    open: !document.getElementById("session-inspector").hidden,
    chatVisible: !document.getElementById("session-view").classList.contains("hidden"),
    title: document.querySelector("#session-inspector-body .session-inspector-tool-title").textContent,
    loaded: document.querySelector("#session-inspector-body .session-inspector-tool-body").textContent,
    failedInline: !!document.querySelector('[data-tool-call-id="bash_fail"] .tool-body'),
    directInline: !!(() => {
      const card = [...document.querySelectorAll(".tool-card-command")].find((item) => (item.querySelector(".tool-command-detail") || {}).textContent.includes("printf"));
      return card && card.querySelector(".tool-body");
    })(),
    previewWhiteSpace: getComputedStyle(document.querySelector('[data-tool-call-id="bash_ok"] .tool-command-detail')).whiteSpace,
  }))()`);
  check("只读取被点击命令的输出，其余操作不产生正文", oneDetail.open && oneDetail.chatVisible && oneDetail.loaded.includes("src/renderer/app.js:3") && !oneDetail.failedInline && !oneDetail.directInline && oneDetail.previewWhiteSpace === "nowrap", oneDetail);
  await closeToolDetail();

  await send("Page.bringToFront");
  await send("Emulation.setFocusEmulationEnabled", { enabled: true });
  await evaluate(`(() => { window.focus(); document.querySelector(".activity-header").focus(); })()`);
  await pressEnter();
  await waitFor(`document.querySelector(".activity-header").getAttribute("aria-expanded") === "false" && document.querySelectorAll(".tool-card").length === 3`, 3000, "Enter 收起第一段");
  await pressEnter();
  await waitFor(`document.querySelector(".activity-header").getAttribute("aria-expanded") === "true" && document.querySelectorAll(".activity-body > .tool-card").length === 8`, 3000, "Enter 展开第一段");
  await evaluate(`document.querySelector('[data-tool-call-id="bash_ok"] .tool-command-header').focus()`);
  await pressEnter();
  await waitFor(TOOL_DETAIL_OPEN, 5000, "键盘回车打开工具详情");
  check("键盘在操作行上回车同样在右侧打开详情", await evaluate(`!document.querySelector('[data-tool-call-id="bash_ok"] .tool-body') && document.querySelector("#session-inspector-body .session-inspector-tool-title").textContent.includes("Bash")`));
  await closeToolDetail();

  console.log("[3] 流式命令以单行操作行直接出现在对话里");
  await evaluate(`[...document.querySelectorAll(".activity-group.expanded .activity-header")].forEach((header) => header.click())`);
  await waitFor(`document.querySelectorAll(".tool-card").length === 0`, 3000, "历史执行组全部收起");
  const streamStarted = await evaluate(`(() => {
    const id = "collapse_stream_test";
    handleEvent({ type: "tool_execution_start", toolCallId: id, toolName: "bash", args: { command: "streaming-command" } });
    const groups = [...document.querySelectorAll(".activity-group")];
    const group = groups.at(-1);
    const summary = group.querySelector(".activity-summary");
    const card = state.toolBlocks.get(id).el;
    return {
      groups: groups.length,
      tools: document.querySelectorAll(".tool-card").length,
      expanded: group.classList.contains("expanded"),
      aria: group.querySelector(".activity-header").getAttribute("aria-expanded"),
      summary: summary.textContent,
      header: group.querySelector(".activity-header").textContent,
      current: (group.querySelector(".activity-current") || {}).textContent || "",
      currentHidden: !!(group.querySelector(".activity-current") || {}).hidden,
      animation: getComputedStyle(summary).animationName,
      rowInlineBody: !!(card && card.querySelector(".tool-body")),
      rowIcon: card && card.querySelector(".tool-leading-icon svg") ? card.querySelectorAll(".tool-leading-icon svg path").length : 0,
      sweep: card ? getComputedStyle(card.querySelector(".tool-item-header"), "::after").animationName : "",
      entered: card ? card.classList.contains("tool-row-enter") : false,
    };
  })()`);
  check("总结后的流式命令形成新的展开执行组，操作行直接可见", streamStarted.groups === 4 && streamStarted.tools === 1 && streamStarted.expanded && streamStarted.aria === "true" && streamStarted.summary === "正在执行 1 项操作" && streamStarted.animation.includes("command-breathe"), streamStarted);
  check("操作行自带类型图标、不挂正文并带入场动效", streamStarted.rowIcon > 0 && !streamStarted.rowInlineBody && streamStarted.entered, streamStarted);
  check("运行中的操作行有 DSH 扫光动效", streamStarted.sweep.includes("tool-row-sweep"), streamStarted);
  check("展开态不再重复显示当前操作", streamStarted.currentHidden && streamStarted.current === "", streamStarted);
  await capture(LIVE_SCREENSHOT_PATH);

  await openToolDetail("collapse_stream_test", ".tool-command-header");
  const streamStartedDetail = await toolDetailState();
  check("运行中的操作行在右侧打开详情，命令单行仍留在对话里", streamStartedDetail.open && streamStartedDetail.chatVisible && streamStartedDetail.status.includes("运行中") && streamStartedDetail.body.includes("streaming-command") && streamStartedDetail.body.includes("执行中"), streamStartedDetail);

  const stream = await evaluate(`(() => {
    const groupHeader = [...document.querySelectorAll(".activity-header")].at(-1);
    const id = "collapse_stream_test";
    const card = state.toolBlocks.get(id).el;
    handleEvent({
      type: "tool_execution_update",
      toolCallId: id,
      partialResult: { content: [{ type: "text", text: "partial-one" }] },
    });
    groupHeader.click();
    handleEvent({
      type: "tool_execution_update",
      toolCallId: id,
      partialResult: { content: [{ type: "text", text: "partial-one\\npartial-two" }] },
    });
    const whileCollapsed = {
      tools: document.querySelectorAll(".tool-card").length,
      header: groupHeader.textContent,
      inlineBodies: document.querySelectorAll(".tool-body").length,
    };
    groupHeader.click();
    const reopenedCard = state.toolBlocks.get(id).el;
    return {
      whileCollapsed,
      reopened: { command: reopenedCard.querySelector(".tool-command-detail").textContent },
      groupCount: document.querySelectorAll(".activity-group").length,
      operationCount: document.querySelectorAll(".activity-body > .tool-card").length,
    };
  })()`);
  await waitFor(`document.querySelector("#session-inspector-body .session-inspector-tool-body").textContent.includes("partial-two")`, 5000, "工具详情跟随流式输出更新");
  check("流式输出实时更新到右侧工具详情", (await toolDetailState()).body.includes("partial-one") && (await toolDetailState()).body.includes("partial-two"), await toolDetailState());
  check("最外层收起时更新不创建子 DOM", stream.whileCollapsed.tools === 0 && stream.whileCollapsed.inlineBodies === 0 && !stream.whileCollapsed.header.includes("partial-one"), stream);
  check("运行中折叠摘要实时显示当前操作", stream.whileCollapsed.header.includes("正在执行 1 项操作"), stream.whileCollapsed);
  check("重新展开后命令仍保持单行摘要", stream.reopened.command.includes("streaming-command"), stream);
  await evaluate(`handleEvent({
    type: "tool_execution_end",
    toolCallId: "collapse_stream_test",
    toolName: "bash",
    isError: false,
    result: { content: [{ type: "text", text: "partial-one\\npartial-two" }] },
  })`);
  await waitFor(`document.querySelector("#session-inspector-body .session-inspector-tool-status").textContent.includes("已完成")`, 5000, "面板状态完成");
  const streamDone = await evaluate(`(() => ({
    panelBody: document.querySelector("#session-inspector-body .session-inspector-tool-body").textContent,
    panelStatus: document.querySelector("#session-inspector-body .session-inspector-tool-status").textContent,
    rowClass: state.toolBlocks.get("collapse_stream_test").el.className,
    inlineBodies: document.querySelectorAll(".tool-body").length,
  }))()`);
  check("完成后右侧详情定格输出与状态，对话仍无正文 DOM", streamDone.panelBody.includes("partial-two") && streamDone.panelStatus.includes("已完成") && streamDone.rowClass.includes("st-done") && streamDone.inlineBodies === 0, streamDone);
  check("完成后仍在总结后的执行组内", stream.groupCount === 4 && stream.operationCount === 1, stream);
  await closeToolDetail();

  const liveWrite = await evaluate(`(() => {
    const id = "collapse_write_test";
    handleEvent({ type: "tool_execution_start", toolCallId: id, toolName: "write", args: { path: "C:/tmp/live-write.js", content: "live-one\\nlive-two\\n" } });
    handleEvent({
      type: "tool_execution_end",
      toolCallId: id,
      toolName: "write",
      isError: false,
      result: { content: [{ type: "text", text: "Wrote 2 lines" }] },
    });
    const card = state.toolBlocks.get(id).el;
    const header = card.querySelector(".tool-detail-header");
    return {
      aria: header.getAttribute("aria-expanded") || "",
      inlineBody: !!card.querySelector(".tool-body"),
      header: header.textContent,
      title: header.getAttribute("data-tip"),
    };
  })()`);
  check("实时写入完成后仍是单行摘要且不挂正文", liveWrite.aria === "" && !liveWrite.inlineBody && liveWrite.header.includes("C:/tmp/live-write.js") && liveWrite.header.includes("+2") && liveWrite.title.startsWith("写入") && liveWrite.title.includes("C:/tmp/live-write.js"), liveWrite);
  await openToolDetail("collapse_write_test", ".tool-detail-header");
  const liveWriteDetail = await toolDetailState();
  check("实时写入点击后在右侧显示内容", !liveWriteDetail.hidden && liveWriteDetail.body.includes("live-one") && liveWriteDetail.body.includes("live-two"), liveWriteDetail);
  await closeToolDetail();

  console.log("[3.5] 进入下一段思考时上一批执行记录自动收起");
  const autoCollapse = await evaluate(`(() => {
    const group = state.currentActivityGroup;
    const before = {
      expanded: group.expanded,
      rows: document.querySelectorAll(".tool-card").length,
      summary: group.el.querySelector(".activity-summary").textContent,
    };
    const thinkingStart = { role: "assistant", content: [], stopReason: "toolUse", timestamp: Date.now() };
    handleEvent({ type: "message_start", message: thinkingStart });
    const onStart = group.expanded;
    handleEvent({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "先收起上一批操作。" } });
    const collapsed = {
      expanded: group.expanded,
      aria: group.el.querySelector(".activity-header").getAttribute("aria-expanded"),
      rows: document.querySelectorAll(".tool-card").length,
      currentCleared: state.currentActivityGroup === null,
    };
    handleEvent({
      type: "message_end",
      message: { role: "assistant", content: [{ type: "thinking", thinking: "先收起上一批操作。" }], stopReason: "toolUse", timestamp: Date.now() },
    });
    return { before, onStart, collapsed, staysCollapsed: !group.expanded };
  })()`);
  check("下一段思考开始时上一批执行记录自动收起", autoCollapse.before.expanded && autoCollapse.before.rows === 2 && autoCollapse.onStart && !autoCollapse.collapsed.expanded && autoCollapse.collapsed.aria === "false", autoCollapse);
  check("收起后释放操作行 DOM 并定格批次摘要", autoCollapse.before.summary === "已执行 2 项操作" && autoCollapse.collapsed.rows === 0 && autoCollapse.collapsed.currentCleared && autoCollapse.staysCollapsed, autoCollapse);

  console.log("[4] 新说明让失败命令进入新的执行记录");
  await collapseLastActivityGroup();
  const failedCollapsed = await evaluate(`(() => {
    const summaryMessage = {
      role: "assistant",
      content: [{ type: "text", text: "流式检查完成，接着单独验证失败路径。" }],
      stopReason: "toolUse",
      timestamp: Date.now(),
    };
    handleEvent({ type: "message_start", message: summaryMessage });
    handleEvent({ type: "message_end", message: summaryMessage });
    const id = "collapse_error_test";
    handleEvent({ type: "tool_execution_start", toolCallId: id, toolName: "bash", args: { command: "failing-command" } });
    handleEvent({
      type: "tool_execution_end",
      toolCallId: id,
      toolName: "bash",
      isError: true,
      result: { content: [{ type: "text", text: "synthetic failure" }] },
    });
    const groups = [...document.querySelectorAll(".activity-group")];
    const group = groups.at(-1);
    return {
      groups: groups.length,
      tools: document.querySelectorAll(".tool-card").length,
      summary: group.querySelector(".activity-summary").textContent,
      header: group.querySelector(".activity-header").textContent,
      summaryColor: getComputedStyle(group.querySelector(".activity-summary")).color,
      normalSummaryColor: getComputedStyle(groups[0].querySelector(".activity-summary")).color,
      status: group.className,
      previousKind: state.blocks[state.blocks.indexOf(state.currentActivityGroup) - 1]?.kind || "",
    };
  })()`);
  check("失败命令不污染外层摘要，操作行单独显示错误", failedCollapsed.groups === 5 && failedCollapsed.tools === 1 && failedCollapsed.summary === "已执行 1 项操作" && failedCollapsed.summaryColor === failedCollapsed.normalSummaryColor && !failedCollapsed.header.includes("failing-command") && failedCollapsed.status.includes("st-error") && failedCollapsed.previousKind === "assistant", failedCollapsed);

  const failed = await evaluate(`(() => {
    const card = state.toolBlocks.get("collapse_error_test").el;
    return {
      command: card.querySelector(".tool-command-detail").textContent,
      inlineBody: !!card.querySelector(".tool-body"),
      status: card.className,
    };
  })()`);
  check("失败命令行保留错误状态且输出不进对话 DOM", failed.command.includes("failing-command") && !failed.inlineBody && failed.status.includes("st-error"), failed);
  await openToolDetail("collapse_error_test", ".tool-command-header");
  const failedDetail = await evaluate(`(() => {
    const panel = document.getElementById("session-inspector");
    const body = panel.querySelector(".session-inspector-tool-body");
    return {
      status: panel.querySelector(".session-inspector-tool-status").textContent,
      outputColor: getComputedStyle(panel.querySelector(".tool-output.error")).color,
      outerColor: getComputedStyle(document.querySelector(".activity-summary")).color,
      widthOk: body.scrollWidth <= body.clientWidth + 1,
    };
  })()`);
  check("失败命令在右侧详情里单独显示红色", failedDetail.status.includes("失败") && failedDetail.outputColor !== failedDetail.outerColor && failedDetail.widthOk, failedDetail);
  await closeToolDetail();

  await evaluate(`(() => { applyTheme("dark"); if (document.activeElement) document.activeElement.blur(); })()`);
  await sleep(100);
  if (EXPANDED_SCREENSHOT_PATH) {
    const expandedScreenshot = await send("Page.captureScreenshot", { format: "png" });
    fs.writeFileSync(EXPANDED_SCREENSHOT_PATH, Buffer.from(expandedScreenshot.data, "base64"));
    console.log("  expanded screenshot ->", EXPANDED_SCREENSHOT_PATH);
  }

  await collapseLastActivityGroup();
  await waitFor(`document.querySelectorAll(".tool-card").length === 0`, 3000, "最终收起");
  const finalCollapsed = await evaluate(`[...document.querySelectorAll(".activity-group")].at(-1).textContent`);
  check("最终收起 DOM 再次清除所有具体内容", ["streaming-command", "failing-command", "synthetic failure", "检查聚合"].every((fragment) => !finalCollapsed.includes(fragment)), finalCollapsed);

  await evaluate(`applyTheme("light")`);
  await send("Emulation.setDeviceMetricsOverride", { width: 760, height: 900, deviceScaleFactor: 1, mobile: false });
  await sleep(100);
  const narrow = await evaluate(`(() => {
    const group = [...document.querySelectorAll(".activity-group")].at(-1);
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

  console.log("[5] 实时轮次仅在完成后折叠");
  const liveCompletion = await evaluate(`(() => {
    handleEvent({ type: "agent_start" });
    const user = { role: "user", content: [{ type: "text", text: "验证实时完成态" }], timestamp: Date.now() };
    handleEvent({ type: "message_start", message: user });
    const analysis = { role: "assistant", content: [{ type: "text", text: "先执行实时编辑。" }], stopReason: "toolUse", timestamp: Date.now() };
    handleEvent({ type: "message_start", message: analysis });
    handleEvent({ type: "message_end", message: analysis });
    handleEvent({ type: "tool_execution_start", toolCallId: "live_complete_edit", toolName: "edit", args: { path: "src/live-complete.js", edits: [] } });
    handleEvent({ type: "tool_execution_end", toolCallId: "live_complete_edit", toolName: "edit", isError: false, result: { content: [{ type: "text", text: "updated" }] } });
    const final = { role: "assistant", content: [{ type: "text", text: "实时轮次完成。" }], stopReason: "stop", timestamp: Date.now() };
    handleEvent({ type: "message_start", message: final });
    handleEvent({ type: "message_end", message: final });
    const userIndex = state.blocks.map((block) => block.kind).lastIndexOf("user");
    const beforeBlocks = state.blocks.slice(userIndex + 1);
    const before = {
      process: beforeBlocks.filter((block) => block.kind === "turnProcess").length,
      files: beforeBlocks.filter((block) => block.kind === "turnFiles").length,
      visibleAnalysis: !beforeBlocks.find((block) => block.kind === "assistant").el.hidden,
    };
    const historyAnalysis = {
      ...analysis,
      content: [...analysis.content, {
        type: "toolCall",
        id: "live_complete_edit",
        name: "edit",
        arguments: { path: "src/live-complete.js", edits: [] },
      }],
    };
    buildBlocksFromMessages([
      user,
      historyAnalysis,
      { role: "toolResult", toolCallId: "live_complete_edit", toolName: "edit", content: [{ type: "text", text: "updated" }], timestamp: Date.now() },
      final,
    ], { cursor: 4, total: 4, remaining: 0, isStreaming: true });
    rebuildChat();
    adoptLiveRunStats();
    setSessionInspectorOpen(false, false);
    const reattachedUserIndex = state.blocks.map((block) => block.kind).lastIndexOf("user");
    const reattachedBlocks = state.blocks.slice(reattachedUserIndex + 1);
    const reattached = {
      process: reattachedBlocks.filter((block) => block.kind === "turnProcess").length,
      files: reattachedBlocks.filter((block) => block.kind === "turnFiles").length,
      visibleAnalysis: !reattachedBlocks.find((block) => block.kind === "assistant").el.hidden,
    };
    handleEvent({ type: "agent_end" });
    const lowLevelEnd = {
      streaming: state.isStreaming,
      process: state.blocks.filter((block) => block.kind === "turnProcess").length,
      files: state.blocks.filter((block) => block.kind === "turnFiles").length,
    };
    handleEvent({ type: "agent_settled", autoRetryPending: true });
    const retryPendingBlocks = state.blocks.slice(reattachedUserIndex + 1);
    const retryPending = {
      process: retryPendingBlocks.filter((block) => block.kind === "turnProcess").length,
      files: retryPendingBlocks.filter((block) => block.kind === "turnFiles").length,
      visibleAnalysis: !retryPendingBlocks.find((block) => block.kind === "assistant").el.hidden,
    };
    handleEvent({ type: "agent_settled" });
    const afterBlocks = state.blocks.slice(reattachedUserIndex + 1);
    const process = afterBlocks.find((block) => block.kind === "turnProcess");
    const files = afterBlocks.find((block) => block.kind === "turnFiles");
    const settledInspector = {
      open: state.inspectorOpen,
      tab: state.inspectorTab,
      attention: els.btnInspector.classList.contains("needs-attention"),
    };
    els.btnInspector.click();
    return {
      before,
      reattached,
      lowLevelEnd,
      retryPending,
      processAria: process.el.querySelector(".turn-process-header").getAttribute("aria-expanded"),
      processItemsHidden: process.items.every((item) => item.el.hidden),
      liveRowCount: afterBlocks.filter((block) => block.kind === "activity").reduce((sum, block) => sum + block.el.querySelectorAll(".tool-card").length, 0),
      liveGroupCollapsed: afterBlocks.filter((block) => block.kind === "activity").every((block) => !block.expanded),
      finalVisible: !afterBlocks.filter((block) => block.kind === "assistant").at(-1).el.hidden,
      settledInspector,
      inspectorOpenedByUser: state.inspectorOpen,
      attentionCleared: !els.btnInspector.classList.contains("needs-attention"),
      files: files.files.map((file) => file.path),
    };
  })()`);
  check("运行期间分析和执行过程保持可见", liveCompletion.before.process === 0 && liveCompletion.before.files === 0 && liveCompletion.before.visibleAnalysis, liveCompletion);
  check("运行中重挂历史不提前生成文件变更", liveCompletion.reattached.process === 0 && liveCompletion.reattached.files === 0 && liveCompletion.reattached.visibleAnalysis, liveCompletion);
  check("低层 agent_end 不提前结束运行或生成总结", liveCompletion.lowLevelEnd.streaming && liveCompletion.lowLevelEnd.process === 0 && liveCompletion.lowLevelEnd.files === 0, liveCompletion);
  check("自动续跑等待期间不提前生成文件变更", liveCompletion.retryPending.process === 0 && liveCompletion.retryPending.files === 0 && liveCompletion.retryPending.visibleAnalysis, liveCompletion);
  check("settled 后过程默认折叠且最终答复可见", liveCompletion.processAria === "false" && liveCompletion.processItemsHidden && liveCompletion.finalVisible, liveCompletion);
  check("settled 后运行中展开的操作行收回折叠并释放 DOM", liveCompletion.liveGroupCollapsed && liveCompletion.liveRowCount === 0, liveCompletion);
  check("settled 后审阅栏保持关闭并提示待审阅", !liveCompletion.settledInspector.open && liveCompletion.settledInspector.tab === "files" && liveCompletion.settledInspector.attention, liveCompletion);
  check("手动打开审阅栏后清除提示", liveCompletion.inspectorOpenedByUser && liveCompletion.attentionCleared, liveCompletion);
  check("实时完成态汇总本轮修改文件", liveCompletion.files.join("|") === "src/live-complete.js", liveCompletion);

  const staleSettled = await evaluate(`(() => {
    handleEvent({ type: "agent_start" });
    handleEvent({ type: "agent_end" });
    handleEvent({ type: "agent_start" });
    handleEvent({ type: "agent_settled" });
    return { streaming: state.isStreaming, settlingRevision: state.settlingTurnRevision };
  })()`);
  check("旧 settled 不得结束随后启动的新一轮", staleSettled.streaming && staleSettled.settlingRevision !== null, staleSettled);
  await evaluate(`(() => { handleEvent({ type: "agent_end" }); handleEvent({ type: "agent_settled" }); })()`);

  console.log("[6] 超长单轮结束后自动进入总结态");
  const longReady = await evaluate(`switchToSession(${JSON.stringify(longSettledFile)})`);
  if (!longReady) throw new Error("超长单轮夹具会话切换失败");
  await waitFor(`state.activeFile === ${JSON.stringify(longSettledFile)} && !sessionSwitching && state.blocks.some((block) => block.kind === "turnProcess")`, 30000, "空闲长会话自动总结完成");
  await evaluate(`(async () => {
    const response = await api.loadInitialHistory(${JSON.stringify(longSettledFile)});
    if (!response || !response.ok) throw new Error((response && response.error) || "索引首屏加载失败");
    resetConversationView(${JSON.stringify(longSettledFile)}, {
      retainCapabilities: true,
      session: { ...state.session, sessionFile: ${JSON.stringify(longSettledFile)}, isStreaming: true },
      historyPage: response.page,
    });
  })()`);
  await waitFor(`state.activeFile === ${JSON.stringify(longSettledFile)} && !sessionSwitching && state.history.partialStart && !state.blocks.some((block) => block.kind === "user")`, 30000, "超长单轮首屏保持分页");
  const longBefore = await evaluate(`(() => ({
    process: state.blocks.filter((block) => block.kind === "turnProcess").length,
    cursor: state.history.cursor,
    partialStart: state.history.partialStart,
  }))()`);
  check("超长单轮结束前没有提前总结", longBefore.process === 0 && longBefore.cursor > 40 && longBefore.partialStart, longBefore);
  const settleDuringSwitch = await evaluate(`(() => {
    state.sessionPreparing = true;
    setSessionInspectorOpen(false, false);
    handleEvent({ type: "agent_settled" });
    return {
      inspectorOpen: state.inspectorOpen,
      inspectorTab: state.inspectorTab,
      inspectorAttention: els.btnInspector.classList.contains("needs-attention"),
      partialStart: state.history.partialStart,
      hasUser: !!turnUserBefore(latestAssistantBlock()),
      process: state.blocks.filter((block) => block.kind === "turnProcess").length,
    };
  })()`);
  check("切换落地前 settled 保持审阅栏关闭", !settleDuringSwitch.inspectorOpen && settleDuringSwitch.inspectorTab === "files" && settleDuringSwitch.inspectorAttention, settleDuringSwitch);
  check("会话准备期间不强行生成不完整总结", settleDuringSwitch.partialStart && !settleDuringSwitch.hasUser && settleDuringSwitch.process === 0, settleDuringSwitch);
  await evaluate(`(async () => {
    state.sessionPreparing = false;
    const response = await api.switchSession(${JSON.stringify(longSettledFile)});
    if (!response || !response.ok) throw new Error((response && response.error) || "会话 bundle 加载失败");
    applyConnectData(response.data, { retainConversation: true });
  })()`);
  await waitFor(`state.activeFile === ${JSON.stringify(longSettledFile)} && state.blocks.some((block) => block.kind === "turnProcess") && state.blocks.some((block) => block.kind === "user" && block.text === "验证长会话自动总结")`, 30000, "自动补页总结完成");
  const longAfter = await evaluate(`(() => {
    const process = state.blocks.find((block) => block.kind === "turnProcess");
    const files = state.blocks.find((block) => block.kind === "turnFiles");
    return {
      cursor: state.history.cursor,
      processAria: process.el.querySelector(".turn-process-header").getAttribute("aria-expanded"),
      processLabel: process.el.textContent,
      itemsHidden: process.items.every((item) => !item.el || item.el.hidden),
      files: files ? files.files.map((file) => file.path) : [],
      finalVisible: !state.blocks.filter((block) => block.kind === "assistant").at(-1).el.hidden,
    };
  })()`);
  check("settled 自动补到当前轮起点", longAfter.cursor === 0, longAfter);
  check("复用索引首屏的空闲 bundle 会补做总结", longAfter.processAria === "false", longAfter);
  check("自动总结包含完整操作数", longAfter.processAria === "false" && longAfter.processLabel.includes("42 项操作") && longAfter.itemsHidden, longAfter);
  check("自动总结保留最终答复和文件变更", longAfter.finalVisible && longAfter.files.join("|") === "src/long-settled.js", longAfter);

  console.log("[7] 分页边界仍合成一个分级执行记录");
  await evaluate(`(() => {
    window.__toolCollapseOriginalLoadEarlierBlocks = loadEarlierBlocks;
    loadEarlierBlocks = async () => {};
  })()`);
  const paginationReady = await evaluate(`switchToSession(${JSON.stringify(paginatedFile)})`);
  if (!paginationReady) throw new Error("分页夹具会话切换失败");
  await waitFor(`state.activeFile === ${JSON.stringify(paginatedFile)} && !sessionSwitching && state.history.hasMore && !state.history.partialStart && state.blocks.filter((block) => block.kind === "user").length === 1`, 30000, "完整末轮首屏稳定");
  const pageInitial = await evaluate(`(() => ({
    prompts: state.blocks.filter((block) => block.kind === "user").map((block) => block.text),
    groups: state.blocks.filter((block) => block.kind === "activity").length,
    hasMore: state.history.hasMore,
    partialStart: state.history.partialStart,
  }))()`);
  check("分页首屏直接展示完整的最新用户轮次", pageInitial.prompts.join("|") === "当前轮次必须首屏可见" && pageInitial.groups === 0 && pageInitial.hasMore && !pageInitial.partialStart, pageInitial);

  await evaluate(`loadEarlierHistoryPage()`);
  await waitFor(`!state.history.loading && state.history.hasMore && state.history.partialStart && state.blocks.filter((block) => block.kind === "activity").length === 1`, 10000, "第一段更早历史稳定");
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
  check("第一次补页只有结果侧的半个执行组", pageBefore.groups === 1 && pageBefore.stateItems === 1 && pageBefore.tools === 1 && pageBefore.partialStart && !pageBefore.text.includes("page-one"), pageBefore);

  await evaluate(`loadEarlierHistoryPage()`);
  await waitFor(`!state.history.loading && !state.history.hasMore && state.toolBlocks.has("page_command") && state.toolBlocks.has("page_read") && state.blocks.filter((block) => block.kind === "activity").length === 1 && state.blocks.find((block) => block.kind === "activity").items.length === 2`, 10000, "跨页执行组合并");
  await evaluate(`(() => {
    loadEarlierBlocks = window.__toolCollapseOriginalLoadEarlierBlocks;
    delete window.__toolCollapseOriginalLoadEarlierBlocks;
  })()`);
  const pageCollapsed = await evaluate(`(() => {
    const group = document.querySelector(".activity-group");
    const process = document.querySelector(".turn-process");
    return {
      groups: document.querySelectorAll(".activity-group").length,
      summary: group.querySelector(".activity-summary").textContent,
      tools: document.querySelectorAll(".tool-card").length,
      text: group.textContent,
      processAria: process?.querySelector(".turn-process-header")?.getAttribute("aria-expanded") || "",
      groupHidden: group.hidden,
    };
  })()`);
  check("跨页后仍只有一个收起入口", pageCollapsed.groups === 1 && pageCollapsed.summary === "已执行 2 项操作" && pageCollapsed.tools === 0 && !pageCollapsed.text.includes("printf"), pageCollapsed);
  check("跨页完整轮次恢复完成态折叠", pageCollapsed.processAria === "false" && pageCollapsed.groupHidden, pageCollapsed);
  await evaluate(`document.querySelector(".activity-header").click()`);
  await waitFor(`document.querySelector('[data-tool-call-id="page_command"] .tool-command-header')`, 5000, "跨页命令折叠行挂载");
  const pageCommandCollapsed = await evaluate(`(() => {
    const card = document.querySelector('[data-tool-call-id="page_command"]');
    return {
      inlineBody: !!card.querySelector(".tool-body"),
      preview: card.querySelector(".tool-command-detail").textContent,
    };
  })()`);
  check("跨页命令仍只显示单行摘要", !pageCommandCollapsed.inlineBody && pageCommandCollapsed.preview.includes("printf"), pageCommandCollapsed);
  await openToolDetail("page_command", ".tool-command-header");
  await waitFor(`document.querySelector("#session-inspector-body .session-inspector-tool-body").textContent.includes("page-two")`, 10000, "跨页命令按需懒加载");
  const pageExpanded = await evaluate(`(() => {
    const panel = document.getElementById("session-inspector-body");
    const read = document.querySelector('[data-tool-call-id="page_read"]');
    return {
      cards: document.querySelectorAll(".activity-body > .tool-card").length,
      title: panel.querySelector(".session-inspector-tool-title").textContent,
      meta: panel.querySelector(".session-inspector-tool-meta") ? panel.querySelector(".session-inspector-tool-meta").textContent : "",
      body: panel.querySelector(".session-inspector-tool-body").textContent,
      read: read.querySelector(".tool-inline-header").textContent,
      itemExpandedAttrs: document.querySelectorAll(".activity-body .tool-item-header[aria-expanded]").length,
    };
  })()`);
  check("跨页调用与结果恢复为行摘要 + 右侧完整详情", pageExpanded.cards === 2 && pageExpanded.title.includes("Bash") && pageExpanded.meta.includes("printf") && pageExpanded.body.includes("page-two") && pageExpanded.read.includes("src/main/session-history.js") && pageExpanded.itemExpandedAttrs === 0, pageExpanded);
  await closeToolDetail();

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
