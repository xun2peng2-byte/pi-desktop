// 可折叠命令行端到端验证：
//   [1] 历史 bash 工具与直接 bashExecution 都默认收起并显示摘要
//   [2] 直接命令正文首次展开时懒加载，按钮 aria-expanded 同步
//   [3] 流式命令自动展开；用户手动收起后，后续更新不强制展开
//   [4] 未手动干预的失败命令自动展开并显示错误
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
const SCREENSHOT_PATH = process.env.TOOL_COLLAPSE_SCREENSHOT || path.join(os.tmpdir(), "pi-tool-collapse-e2e.png");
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
  const toolResult = (id, name, text, isError = false) => pushMessage({
    role: "toolResult",
    toolCallId: id,
    toolName: name,
    content: [{ type: "text", text }],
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
  assistant([{ type: "text", text: "命令检查完成。" }], "stop");

  const file = path.join(dir, `2026-08-01T10-00-00-000Z_${sessionId}.jsonl`);
  fs.writeFileSync(file, entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
  console.log("  fixture ->", file);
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
  writeFixture();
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
  await evaluate(`(() => {
    const item = [...document.querySelectorAll(".project-item .project-name")]
      .find((el) => (el.title || "").includes("tool-collapse-e2e"));
    if (item) item.closest(".project-item").click();
  })()`);
  await waitFor(`[...document.querySelectorAll(".session-item .session-title")].some((el) => el.textContent.includes("验证命令输出折叠"))`, 20000, "夹具会话出现");
  await evaluate(`(() => {
    const item = [...document.querySelectorAll(".session-item")]
      .find((el) => (el.querySelector(".session-title") || {}).textContent.includes("验证命令输出折叠"));
    if (item) item.click();
  })()`);
  await waitFor(`document.querySelectorAll(".tool-card").length === 4`, 20000, "四条工具记录出现");

  console.log("[1] 历史命令默认折叠");
  const history = await evaluate(`(() => [...document.querySelectorAll(".tool-card")].map((card) => ({
    command: (card.querySelector(".tool-keyarg") || {}).textContent,
    name: (card.querySelector(".tool-name") || {}).textContent,
    meta: (card.querySelector(".tool-meta") || {}).textContent,
    status: card.className,
    expanded: card.classList.contains("expanded"),
    aria: (card.querySelector(".tool-header") || {}).getAttribute("aria-expanded"),
    headerTag: (card.querySelector(".tool-header") || {}).tagName,
    body: (card.querySelector(".tool-body") || {}).textContent,
  })))()`);
  check("历史工具全部默认收起", history.every((item) => !item.expanded && item.aria === "false"), history);
  check("标题使用原生按钮", history.every((item) => item.headerTag === "BUTTON"), history);
  check("bash 摘要使用 $ 前缀", history.filter((item) => item.command.includes("rg -n") || item.command.includes("printf")).every((item) => item.name === "$"), history);
  check("成功命令显示输出行数", history.some((item) => item.command.includes("rg -n") && item.meta.includes("3 行")), history);
  check("直接命令显示输出行数但不预载正文", history.some((item) => item.command.includes("printf") && item.meta.includes("2 行") && item.body === ""), history);
  check("失败命令保留错误状态", history.some((item) => item.command.includes("missing-script") && item.status.includes("st-error")), history);
  check("旧 bash 大卡片已消失", await evaluate(`document.querySelectorAll(".bash-card").length === 0`));

  console.log("[2] 首次展开懒加载与键盘操作");
  await send("Page.bringToFront");
  await send("Emulation.setFocusEmulationEnabled", { enabled: true });
  await evaluate(`(() => {
    window.focus();
    const card = [...document.querySelectorAll(".tool-card")]
      .find((item) => item.querySelector(".tool-keyarg").textContent.includes("printf"));
    card.querySelector(".tool-header").focus();
  })()`);
  await pressEnter();
  await waitFor(`(() => {
    const card = [...document.querySelectorAll(".tool-card")]
      .find((item) => item.querySelector(".tool-keyarg").textContent.includes("printf"));
    return card.classList.contains("expanded") && card.querySelector(".tool-body").textContent.includes("direct-two");
  })()`, 10000, "直接命令展开并读取正文");
  const direct = await evaluate(`(() => {
    const card = [...document.querySelectorAll(".tool-card")]
      .find((item) => item.querySelector(".tool-keyarg").textContent.includes("printf"));
    return {
      aria: card.querySelector(".tool-header").getAttribute("aria-expanded"),
      body: card.querySelector(".tool-body").textContent,
      title: card.querySelector(".tool-header").title,
    };
  })()`);
  check("Enter 可展开且 aria 同步", direct.aria === "true" && direct.title === "收起命令输出", direct);
  check("展开后显示输出与退出码", direct.body.includes("direct-one") && direct.body.includes("退出码 0"), direct);
  await pressEnter();
  await waitFor(`document.activeElement && document.activeElement.getAttribute("aria-expanded") === "false"`, 3000, "Enter 收起");

  console.log("[3] 流式更新尊重用户折叠");
  const stream = await evaluate(`(() => {
    const id = "collapse_stream_test";
    handleEvent({ type: "tool_execution_start", toolCallId: id, toolName: "bash", args: { command: "streaming-command" } });
    let card = state.toolBlocks.get(id).el;
    const started = {
      expanded: card.classList.contains("expanded"),
      aria: card.querySelector(".tool-header").getAttribute("aria-expanded"),
    };
    handleEvent({
      type: "tool_execution_update",
      toolCallId: id,
      partialResult: { content: [{ type: "text", text: "partial-one" }] },
    });
    const partial = card.querySelector(".tool-body").textContent;
    card.querySelector(".tool-header").click();
    handleEvent({
      type: "tool_execution_update",
      toolCallId: id,
      partialResult: { content: [{ type: "text", text: "partial-one\\npartial-two" }] },
    });
    const afterUpdate = {
      expanded: card.classList.contains("expanded"),
      aria: card.querySelector(".tool-header").getAttribute("aria-expanded"),
      bodyChildren: card.querySelector(".tool-body").childElementCount,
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
      afterUpdate,
      finalExpanded: card.classList.contains("expanded"),
      finalAria: card.querySelector(".tool-header").getAttribute("aria-expanded"),
      finalStatus: card.className,
      finalMeta: (card.querySelector(".tool-meta") || {}).textContent || "",
      connected: card.isConnected,
    };
  })()`);
  check("流式开始自动展开", stream.started.expanded && stream.started.aria === "true", stream);
  check("展开态实时显示部分输出", stream.partial.includes("partial-one"), stream);
  check("手动收起后更新不重开", !stream.afterUpdate.expanded && stream.afterUpdate.aria === "false" && stream.afterUpdate.bodyChildren === 0, stream);
  check("完成后仍保持用户选择", !stream.finalExpanded && stream.finalAria === "false" && stream.finalStatus.includes("st-done"), stream);
  check("完成摘要显示实时输出行数", stream.finalMeta.includes("2 行"), stream);

  console.log("[4] 失败命令自动展开");
  const failed = await evaluate(`(() => {
    const id = "collapse_error_test";
    handleEvent({ type: "tool_execution_start", toolCallId: id, toolName: "bash", args: { command: "failing-command" } });
    handleEvent({
      type: "tool_execution_end",
      toolCallId: id,
      toolName: "bash",
      isError: true,
      result: { content: [{ type: "text", text: "synthetic failure" }] },
    });
    const card = state.toolBlocks.get(id).el;
    return {
      expanded: card.classList.contains("expanded"),
      aria: card.querySelector(".tool-header").getAttribute("aria-expanded"),
      status: card.className,
      body: card.querySelector(".tool-body").textContent,
      widthOk: card.scrollWidth <= card.clientWidth + 1,
    };
  })()`);
  check("未干预的失败命令自动展开", failed.expanded && failed.aria === "true", failed);
  check("失败正文可见", failed.status.includes("st-error") && failed.body.includes("synthetic failure"), failed);
  check("命令行没有横向溢出", failed.widthOk, failed);

  const screenshot = await send("Page.captureScreenshot", { format: "png" });
  fs.writeFileSync(SCREENSHOT_PATH, Buffer.from(screenshot.data, "base64"));
  console.log("  screenshot ->", SCREENSHOT_PATH);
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
