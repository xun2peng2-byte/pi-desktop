// Chat turn separators and prompt navigation regression check.
// Run against an isolated app instance on port 9777.
"use strict";

const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");

const PORT = Number(process.env.CDP_PORT || 9777);
const AGENT_DIR = process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
const SWITCH_FIXTURE_CWD = path.join(os.tmpdir(), "chat-turn-navigation-e2e", "project");
const FIXTURE_USAGE = {
  input: 100,
  output: 20,
  cacheRead: 0,
  cacheWrite: 0,
  reasoning: 0,
  totalTokens: 120,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let socket;
let requestId = 0;
let failures = 0;
const pending = new Map();

function writeSwitchFixtures() {
  fs.mkdirSync(SWITCH_FIXTURE_CWD, { recursive: true });
  const dir = path.join(AGENT_DIR, "sessions", "--chat-turn-navigation-e2e--");
  fs.mkdirSync(dir, { recursive: true });
  for (const file of fs.readdirSync(dir)) fs.rmSync(path.join(dir, file), { recursive: true, force: true });

  const writeSession = (name, build) => {
    const sessionId = crypto.randomUUID();
    const entries = [{
      type: "session",
      version: 3,
      id: sessionId,
      timestamp: "2026-08-07T02:00:00.000Z",
      cwd: SWITCH_FIXTURE_CWD,
    }];
    let parentId = null;
    let tick = 0;
    const pushMessage = (message) => {
      tick += 1;
      const id = crypto.randomUUID();
      entries.push({
        type: "message",
        id,
        parentId,
        timestamp: new Date(Date.UTC(2026, 7, 7, 2, 0, tick)).toISOString(),
        message: { ...message, timestamp: Date.UTC(2026, 7, 7, 2, 0, tick) },
      });
      parentId = id;
    };
    build(pushMessage);
    const file = path.join(dir, `${name}_${sessionId}.jsonl`);
    fs.writeFileSync(file, entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
    return file;
  };

  const otherFile = writeSession("other", (push) => {
    push({ role: "user", content: [{ type: "text", text: "临时切换到另一个会话" }] });
    push({ role: "assistant", content: [{ type: "text", text: "另一个会话的回答" }], stopReason: "stop", usage: FIXTURE_USAGE });
  });
  const longFile = writeSession("long-running", (push) => {
    push({ role: "user", content: [{ type: "text", text: "较早一轮问题" }] });
    push({ role: "assistant", content: [{ type: "text", text: "较早一轮回答" }], stopReason: "stop", usage: FIXTURE_USAGE });
    push({ role: "user", content: [{ type: "text", text: "长会话切回后仍应显示" }] });
    for (let index = 0; index < 24; index++) {
      const callId = `switch-call-${index}`;
      push({
        role: "assistant",
        content: [{ type: "toolCall", id: callId, name: "read", arguments: { path: `src/fixture-${index}.js` } }],
        stopReason: "toolUse",
        usage: FIXTURE_USAGE,
      });
      push({
        role: "toolResult",
        toolCallId: callId,
        toolName: "read",
        content: [{ type: "text", text: `fixture result ${index}` }],
        isError: false,
      });
    }
    push({ role: "assistant", content: [{ type: "text", text: "长会话仍在处理中" }], stopReason: "stop", usage: FIXTURE_USAGE });
  });
  return { longFile, otherFile };
}

function check(label, condition, details) {
  if (condition) {
    console.log(`  OK ${label}`);
    return;
  }
  failures++;
  console.error(`  FAIL ${label}${details ? `: ${JSON.stringify(details)}` : ""}`);
}

function send(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = ++requestId;
    pending.set(id, { resolve, reject });
    socket.send(JSON.stringify({ id, method, params }));
  });
}

async function evaluate(expression) {
  const response = await send("Runtime.evaluate", {
    expression,
    awaitPromise: true,
    returnByValue: true,
  });
  if (response.exceptionDetails) throw new Error(JSON.stringify(response.exceptionDetails));
  return response.result && response.result.value;
}

async function waitFor(expression, timeoutMs, label) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    try {
      if (await evaluate(expression)) return;
    } catch {
      // Renderer may still be navigating during startup.
    }
    await sleep(120);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function connect() {
  const response = await fetch(`http://127.0.0.1:${PORT}/json`);
  const targets = await response.json();
  const target = targets.find((item) => item.type === "page" && item.url.includes("index.html"));
  if (!target) throw new Error("Electron renderer target not found");
  socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onerror = reject;
  });
  socket.onmessage = (event) => {
    const message = JSON.parse(event.data);
    const request = pending.get(message.id);
    if (!request) return;
    pending.delete(message.id);
    if (message.error) request.reject(new Error(message.error.message));
    else request.resolve(message.result || {});
  };
  await send("Page.enable");
}

function fixtureExpression(turnCount, longAnswers = false) {
  return `(() => {
    setTurnNavigatorOpen(false);
    const messages = [];
    const base = Date.now() - ${turnCount} * 60000;
    for (let i = 1; i <= ${turnCount}; i++) {
      messages.push({
        role: "user",
        content: [{ type: "text", text: "历史问题 " + i + "：检查第 " + i + " 个功能模块的实现状态" }],
        timestamp: base + i * 60000,
      });
      const paragraph = "这是第 " + i + " 轮回答，用于验证对话记录之间的视觉边界和滚动定位。";
      messages.push({
        role: "assistant",
        content: [{ type: "text", text: ${longAnswers ? "Array(9).fill(paragraph).join(\"\\n\\n\")" : "paragraph"} }],
        stopReason: "stop",
        timestamp: base + i * 60000 + 30000,
        usage: { cost: { total: 0 } },
      });
    }
    state.history = { cursor: 0, hasMore: false, total: messages.length, remaining: 0, loading: false, partialStart: false, partialEnd: false };
    buildBlocksFromMessages(messages, state.history);
    rebuildChat();
  })()`;
}

async function capture(name) {
  const result = await send("Page.captureScreenshot", { format: "png", fromSurface: true });
  const file = path.join(os.tmpdir(), name);
  fs.writeFileSync(file, Buffer.from(result.data, "base64"));
  console.log(`  screenshot ${file}`);
}

async function main() {
  const { longFile, otherFile } = writeSwitchFixtures();
  await connect();
  await send("Page.reload");
  await waitFor(
    `document.getElementById("boot-screen") && document.getElementById("boot-screen").classList.contains("hidden")`,
    60000,
    "app startup"
  );
  await send("Emulation.setDeviceMetricsOverride", {
    width: 1540,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  });

  await evaluate(fixtureExpression(4, true));
  const separators = await evaluate(`(() => ({
    turns: document.querySelectorAll(".msg-user-line").length,
    separators: document.querySelectorAll(".msg-user-line.chat-turn-start").length,
    labels: [...document.querySelectorAll(".msg-user-line")].map((el) => el.dataset.turnDivider || ""),
    separatorPaint: getComputedStyle(document.querySelector(".msg-user-line.chat-turn-start")).contentVisibility,
    badge: document.getElementById("chat-turn-nav-badge").textContent,
    toggleHidden: document.getElementById("chat-turn-nav-toggle").hidden,
  }))()`);
  check("每轮用户提问都成为稳定锚点", separators.turns === 4, separators);
  check("首轮之外显示清晰分隔线", separators.separators === 3 && separators.labels.join("|") === "第 1 轮|第 2 轮|第 3 轮|第 4 轮" && separators.separatorPaint === "visible", separators);
  check("记录按钮立即显示轮次数", separators.badge === "4" && !separators.toggleHidden, separators);

  await evaluate(`document.getElementById("chat-turn-nav-toggle").click()`);
  const panel = await evaluate(`(() => ({
    hidden: document.getElementById("chat-turn-nav").hidden,
    items: document.querySelectorAll(".chat-turn-nav-item").length,
    prompts: [...document.querySelectorAll(".chat-turn-nav-prompt")].map((el) => el.textContent),
    active: document.querySelectorAll(".chat-turn-nav-item.active").length,
    count: document.getElementById("chat-turn-nav-count").textContent,
  }))()`);
  check("小窗口列出全部已载入提问", !panel.hidden && panel.items === 4 && panel.prompts[1].includes("历史问题 2"), panel);
  check("当前轮次只有一个高亮项", panel.active === 1 && panel.count === "共 4 轮", panel);

  const liveUpdate = await evaluate(`(() => {
    appendBlock({ kind: "user", text: "刚发送的实时问题", rawText: "刚发送的实时问题", images: [], databaseRefs: [], contextRefs: [], ts: Date.now() });
    return {
      items: document.querySelectorAll(".chat-turn-nav-item").length,
      badge: document.getElementById("chat-turn-nav-badge").textContent,
      count: document.getElementById("chat-turn-nav-count").textContent,
      prompt: document.querySelector(".chat-turn-nav-item:last-child .chat-turn-nav-prompt")?.textContent || "",
      divider: document.querySelector(".msg-user-line:last-of-type")?.dataset.turnDivider || "",
    };
  })()`);
  check("实时提问立即追加到记录窗口", liveUpdate.items === 5 && liveUpdate.badge === "5" && liveUpdate.count === "共 5 轮" && liveUpdate.prompt === "刚发送的实时问题" && liveUpdate.divider === "第 5 轮", liveUpdate);

  const secondId = await evaluate(`state.blocks.filter((block) => block.kind === "user")[1].id`);
  const jumped = await evaluate(`jumpToTurn(${JSON.stringify(secondId)})`);
  await sleep(500);
  const location = await evaluate(`(() => {
    const target = document.querySelector('[data-turn-anchor="${secondId}"]');
    return {
      jumped: ${JSON.stringify(jumped)},
      located: !!target && target.classList.contains("turn-located"),
      active: document.querySelector(".chat-turn-nav-item.active")?.dataset.turnTarget || "",
      distance: target ? Math.abs(target.getBoundingClientRect().top - document.getElementById("chat").getBoundingClientRect().top) : -1,
      atBottom: stickToBottom,
    };
  })()`);
  check("点击记录可定位并强调旧提问", location.jumped && location.located && location.active === secondId && location.distance < 40, location);
  check("定位旧提问后不会自动拉回底部", !location.atBottom, location);
  await capture("pi-desktop-chat-turn-navigation.png");

  await evaluate(fixtureExpression(55, false));
  const lazyBefore = await evaluate(`(() => ({
    turns: state.blocks.filter((block) => block.kind === "user").length,
    navItems: document.querySelectorAll(".chat-turn-nav-item").length,
    mounted: document.querySelectorAll(".msg-user-line").length,
    renderStart: state.renderStart,
  }))()`);
  const firstId = await evaluate(`state.blocks.find((block) => block.kind === "user").id`);
  const lazyJump = await evaluate(`jumpToTurn(${JSON.stringify(firstId)})`);
  const lazyAfter = await evaluate(`(() => ({
    mounted: !!document.querySelector('[data-turn-anchor="${firstId}"]'),
    active: document.querySelector(".chat-turn-nav-item.active")?.dataset.turnTarget || "",
    renderStart: state.renderStart,
  }))()`);
  check("记录窗口索引包含尚未挂载的首屏历史", lazyBefore.turns === 55 && lazyBefore.navItems === 55 && lazyBefore.mounted < 55 && lazyBefore.renderStart > 0, lazyBefore);
  check("点击懒渲染范围外的提问会先挂载再定位", lazyJump && lazyAfter.mounted && lazyAfter.active === firstId && lazyAfter.renderStart === 0, lazyAfter);

  await evaluate(fixtureExpression(4, true));
  await evaluate(`setTurnNavigatorOpen(true)`);
  await send("Emulation.setDeviceMetricsOverride", {
    width: 1000,
    height: 760,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await sleep(150);
  const narrow = await evaluate(`(() => {
    const region = document.querySelector(".chat-scroll-region").getBoundingClientRect();
    const panel = document.getElementById("chat-turn-nav").getBoundingClientRect();
    const prompts = [...document.querySelectorAll(".chat-turn-nav-prompt")];
    return {
      region: { left: region.left, right: region.right },
      panel: { left: panel.left, right: panel.right, width: panel.width },
      promptFits: prompts.every((el) => el.scrollWidth <= el.clientWidth + 1),
      bodyOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
    };
  })()`);
  check("最小窗口宽度内记录面板不越界", narrow.panel.left >= narrow.region.left && narrow.panel.right <= narrow.region.right && narrow.panel.width > 200, narrow);
  check("最小窗口宽度内文本与页面均无横向溢出", narrow.promptFits && !narrow.bodyOverflow, narrow);
  await capture("pi-desktop-chat-turn-navigation-narrow.png");

  await evaluate(`(() => {
    window.__turnNavOriginalLoadEarlierBlocks = loadEarlierBlocks;
    loadEarlierBlocks = async () => {};
    setTurnNavigatorOpen(true);
  })()`);
  const otherReady = await evaluate(`switchToSession(${JSON.stringify(otherFile)})`);
  const switchReady = await evaluate(`switchToSession(${JSON.stringify(longFile)})`);
  check("测试夹具可先切走再切回长会话", otherReady && switchReady, { otherReady, switchReady });
  await waitFor(
    `state.activeFile === ${JSON.stringify(longFile)} && !sessionSwitching && state.blocks.some((block) => block.kind === "user" && block.text === "长会话切回后仍应显示")`,
    30000,
    "long running session restore"
  );
  const switchReset = await evaluate(`(() => ({
    panelHidden: document.getElementById("chat-turn-nav").hidden,
    toggleHidden: document.getElementById("chat-turn-nav-toggle").hidden,
    expanded: document.getElementById("chat-turn-nav-toggle").getAttribute("aria-expanded"),
    prompts: state.blocks.filter((block) => block.kind === "user").map((block) => block.text),
    activityItems: state.blocks.filter((block) => block.kind === "activity").reduce((sum, block) => sum + block.items.length, 0),
    cursor: state.history.cursor,
    hasMore: state.history.hasMore,
    partialStart: state.history.partialStart,
  }))()`);
  check("切回长会话立即恢复当前提问与执行记录", switchReset.prompts.join("|") === "长会话切回后仍应显示" && switchReset.activityItems === 24, switchReset);
  check("切换会话自动关闭记录窗口但保留入口", switchReset.panelHidden && !switchReset.toggleHidden && switchReset.expanded === "false", switchReset);
  check("首屏从完整当前轮开始且仍可加载上一轮", switchReset.cursor === 2 && switchReset.hasMore && !switchReset.partialStart, switchReset);

  await evaluate(`document.getElementById("chat-turn-nav-toggle").click()`);
  const navBeforeOlder = await evaluate(`(() => ({
    hidden: document.getElementById("chat-turn-nav").hidden,
    items: [...document.querySelectorAll(".chat-turn-nav-prompt")].map((item) => item.textContent),
    errors: document.querySelectorAll(".toast.error").length,
  }))()`);
  check("右侧记录切回后立即列出当前轮", !navBeforeOlder.hidden && navBeforeOlder.items.join("|") === "长会话切回后仍应显示", navBeforeOlder);
  await evaluate(`document.getElementById("chat-turn-nav-older").click()`);
  await waitFor(`!state.history.loading && !state.history.hasMore`, 10000, "older turn load");
  const navAfterOlder = await evaluate(`(() => ({
    prompts: state.blocks.filter((block) => block.kind === "user").map((block) => block.text),
    items: [...document.querySelectorAll(".chat-turn-nav-prompt")].map((item) => item.textContent),
    errors: document.querySelectorAll(".toast.error").length,
  }))()`);
  check("载入更早记录补齐上一轮且不报错", navAfterOlder.prompts.join("|") === "较早一轮问题|长会话切回后仍应显示" && navAfterOlder.items.length === 2 && navAfterOlder.errors === navBeforeOlder.errors, navAfterOlder);
  await evaluate(`(() => {
    loadEarlierBlocks = window.__turnNavOriginalLoadEarlierBlocks;
    delete window.__turnNavOriginalLoadEarlierBlocks;
  })()`);

  console.log(failures ? `\n${failures} checks failed` : "\nAll checks passed");
  process.exitCode = failures ? 1 : 0;
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 2;
  })
  .finally(() => {
    if (socket) socket.close();
  });
