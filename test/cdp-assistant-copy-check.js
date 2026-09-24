// Completed-answer copy action regression check.
// Run against an isolated app instance on port 9666.
"use strict";

const { createCdpClient } = require("./cdp-client");

const fs = require("fs");
const os = require("os");
const path = require("path");

const PORT = Number(process.env.CDP_PORT || 9666);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let socket;
let send;
let evaluate;
let failures = 0;

function check(label, condition, details) {
  if (condition) {
    console.log(`  OK ${label}`);
    return;
  }
  failures++;
  console.error(`  FAIL ${label}${details ? `: ${JSON.stringify(details)}` : ""}`);
}

async function waitFor(expression, timeoutMs, label) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    try {
      if (await evaluate(expression)) return;
    } catch {
      // The renderer may still be navigating during startup.
    }
    await sleep(200);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function connect() {
  const response = await fetch(`http://127.0.0.1:${PORT}/json`);
  const targets = await response.json();
  const target = targets.find((item) => item.type === "page" && item.url.includes("index.html"));
  if (!target) throw new Error("Electron renderer target not found");

  socket = new WebSocket(target.webSocketDebuggerUrl);

  ({ send, evaluate } = createCdpClient(socket));
  await new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onerror = reject;
  });

  await send("Page.enable");
}

async function capture(name) {
  const result = await send("Page.captureScreenshot", { format: "png", fromSurface: true });
  const file = process.env.ASSISTANT_COPY_SCREENSHOT || path.join(process.env.PI_TEST_ARTIFACT_DIR || os.tmpdir(), name);
  fs.writeFileSync(file, Buffer.from(result.data, "base64"));
  console.log(`  screenshot ${file}`);
}

async function main() {
  await connect();
  await send("Page.reload");
  await waitFor(
    `document.getElementById("boot-screen") && document.getElementById("boot-screen").classList.contains("hidden")`,
    60000,
    "app startup"
  );
  await waitFor(
    `state.connected && !state.projectConnecting && !state.sessionPreparing`,
    60000,
    "session ready"
  );
  await send("Page.bringToFront");
  await evaluate(`(() => {
    window.focus();
    const releaseNotesClose = document.getElementById("release-notes-close");
    if (releaseNotesClose) releaseNotesClose.click();
  })()`);
  await send("Emulation.setDeviceMetricsOverride", {
    width: 920,
    height: 860,
    deviceScaleFactor: 1,
    mobile: false,
  });

  const expected = "**已完成**\n\n- 保留 Markdown\n\n地址：\n\n```\nHP = 0x12345678\n```\n\n> 题目：\n>\n> | 形状 | 苹果味 |\n> | --- | --- |\n> | 圆形 | 7 |";
  const fixture = await evaluate(`(() => {
    state.activeFile = state.activeFile || "copy-fixture";
    clearChat();
    handleEvent({ type: "agent_start" });
    handleEvent({
      type: "message_start",
      message: { role: "user", content: [{ type: "text", text: "实现复制回答" }], timestamp: Date.now() - 4000 }
    });
    const interim = {
      role: "assistant",
      content: [{ type: "text", text: "先完成文件修改。" }],
      stopReason: "toolUse",
      timestamp: Date.now() - 3000,
    };
    handleEvent({ type: "message_start", message: interim });
    handleEvent({ type: "message_end", message: interim });
    handleEvent({
      type: "tool_execution_start",
      toolCallId: "copy_edit",
      toolName: "edit",
      args: { path: "src/copied.js", edits: [{ oldText: "false", newText: "true" }] },
    });
    handleEvent({
      type: "tool_execution_end",
      toolCallId: "copy_edit",
      toolName: "edit",
      isError: false,
      result: { content: [{ type: "text", text: "updated" }] },
    });
    const final = {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "native-secret" },
        { type: "text", text: "<analysis>inline-secret</analysis>**已完成**\\n\\n- 保留 Markdown" },
        { type: "text", text: "\\n\\n<thinking>cross-part-secret" },
        { type: "text", text: "</thinking>地址：\\n\\n\`\`\`\\nHP = 0x12345678\\n\`\`\`\\n\\n> 题目：\\n>\\n> | 形状 | 苹果味 |\\n> | --- | --- |\\n> | 圆形 | 7 |" },
      ],
      stopReason: "stop",
      timestamp: Date.now() - 1000,
    };
    handleEvent({ type: "message_start", message: final });
    handleEvent({ type: "message_end", message: final });
    return {
      actionsBeforeSettle: document.querySelectorAll(".assistant-actions").length,
      userCopyBeforeSettle: document.querySelectorAll('[data-user-message-action="copy"]').length,
      rows: document.querySelectorAll(".reasoning-row").length,
      rowAria: [...document.querySelectorAll(".reasoning-header")].map((header) => header.getAttribute("aria-expanded")),
      rowBodies: [...document.querySelectorAll(".reasoning-body")].map((body) => body.textContent).join("|"),
      summaries: [...document.querySelectorAll(".reasoning-summary-text")].map((item) => item.textContent).join("|"),
      titles: [...document.querySelectorAll(".reasoning-title")].map((item) => item.textContent).join("|"),
      icons: document.querySelectorAll(".reasoning-header .tool-leading-icon svg path").length,
      answerText: [...document.querySelectorAll(".msg-assistant .md")].map((item) => item.textContent).join("\\n"),
      chatText: els.chat.textContent,
    };
  })()`);
  check("copy action stays hidden while the turn is still running", fixture.actionsBeforeSettle === 0, fixture);
  check("user message has a copy action", fixture.userCopyBeforeSettle === 1, fixture);
  check("思考以单行折叠行展示，行首带图标", fixture.rows === 1 && fixture.titles === "思考" && fixture.icons > 0 && fixture.rowAria.join("|") === "false", fixture);
  check("思考正文默认不挂载 DOM", fixture.rowBodies === "", fixture);
  check("答案正文不出现思考内容", !/native-secret|inline-secret|cross-part-secret/.test(fixture.answerText), fixture);
  check("内联思考标签不进入思考行摘要", !/inline-secret|cross-part-secret/.test(fixture.chatText), fixture);

  const completed = await evaluate(`(() => {
    handleEvent({ type: "agent_settled" });
    const blocks = state.blocks.map((block) => block.kind);
    const button = document.querySelector('[data-assistant-action="copy"]');
    const actions = button && button.closest(".assistant-actions");
    const codeBlock = document.querySelector(".code-block");
    const codeButton = codeBlock && codeBlock.querySelector("[data-copy]");
    const codeRect = codeBlock && codeBlock.getBoundingClientRect();
    const codeButtonRect = codeButton && codeButton.getBoundingClientRect();
    return {
      blocks,
      actionCount: document.querySelectorAll(".assistant-actions").length,
      buttonLabel: button && button.getAttribute("aria-label"),
      buttonWidth: button && button.getBoundingClientRect().width,
      actionsOverflow: actions && actions.scrollWidth - actions.clientWidth,
      codeBlockClass: codeBlock && codeBlock.className,
      codeBlockRadius: codeBlock && parseFloat(getComputedStyle(codeBlock).borderRadius),
      codeButtonLabel: codeButton && codeButton.getAttribute("aria-label"),
      codeButtonWidth: codeButtonRect && codeButtonRect.width,
      codeButtonInTopRight: !!(codeRect && codeButtonRect && codeButtonRect.top - codeRect.top <= 10 && codeRect.right - codeButtonRect.right <= 10),
      codeToolbarRole: codeButton && codeButton.closest(".code-actions").getAttribute("role"),
      codeText: codeBlock && codeBlock.querySelector("code").textContent,
      codeColor: codeBlock && getComputedStyle(codeBlock.querySelector("code")).color,
      reasoningRows: document.querySelectorAll(".reasoning-row").length,
      reasoningAria: [...document.querySelectorAll(".reasoning-header")].map((header) => header.getAttribute("aria-expanded")),
      reasoningBodies: [...document.querySelectorAll(".reasoning-body")].map((body) => body.textContent).join("|"),
      answerText: [...document.querySelectorAll(".msg-assistant .md")].map((item) => item.textContent).join("\\n"),
    };
  })()`);
  const finalIndex = completed.blocks.lastIndexOf("assistant");
  const filesIndex = completed.blocks.lastIndexOf("turnFiles");
  const actionsIndex = completed.blocks.lastIndexOf("turnActions");
  check("one copy action appears after completion", completed.actionCount === 1 && completed.buttonLabel === "复制回答", completed);
  check("copy action follows the final answer and file summary", finalIndex < filesIndex && filesIndex < actionsIndex, completed.blocks);
  check("copy control has stable dimensions without overflow", completed.buttonWidth === 28 && completed.actionsOverflow <= 1, completed);
  check("无语言内容使用圆角复制卡片", completed.codeBlockClass.includes("code-block-plain") && completed.codeBlockRadius >= 12, completed);
  check("复制按钮位于卡片右上角并留有操作工具栏", completed.codeButtonLabel === "复制内容" && completed.codeButtonWidth === 30 && completed.codeButtonInTopRight && completed.codeToolbarRole === "toolbar", completed);
  check("卡片正文保持可见", completed.codeText === "HP = 0x12345678" && completed.codeColor !== "rgba(0, 0, 0, 0)", completed);
  await evaluate(`document.querySelector(".assistant-body blockquote").scrollIntoView({ block: "center", behavior: "instant" })`);
  await sleep(200);
  const quote = await evaluate(`(() => {
    const quote = document.querySelector(".assistant-body blockquote");
    const button = quote.querySelector("[data-quote-copy]");
    const rect = quote.getBoundingClientRect();
    const buttonRect = button.getBoundingClientRect();
    return {
      label: button.getAttribute("aria-label"),
      opacity: getComputedStyle(button).opacity,
      topRight: buttonRect.top - rect.top <= 13 && rect.right - buttonRect.right <= 10,
      x: rect.right - 45,
      y: rect.top + rect.height / 2,
    };
  })()`);
  check("引用块右上角有默认隐藏的复制按钮", quote.label === "复制引用" && quote.opacity === "0" && quote.topRight, quote);
  // 隐藏的 Electron 测试窗口可能不绘制过渡帧，直接断言悬停终态。
  await evaluate(`document.head.insertAdjacentHTML("beforeend", "<style>.quote-copy { transition: none !important }</style>")`);
  await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: quote.x, y: quote.y });
  await sleep(200);
  const hoverOpacity = await evaluate(`getComputedStyle(document.querySelector("[data-quote-copy]")).opacity`);
  check("悬停引用块时浮现复制按钮", hoverOpacity === "1", { hoverOpacity });
  await capture("pi-desktop-quote-copy-hover.png");
  await evaluate(`document.querySelector("[data-quote-copy]").click()`);
  await waitFor(
    `document.querySelector("[data-quote-copy]").getAttribute("aria-label") === "引用已复制"`,
    3000,
    "quote copy success feedback"
  );
  const copiedQuote = await evaluate(`navigator.clipboard.readText().catch((error) => "READ_FAILED:" + error.message)`);
  check("只复制引用正文和表格而不复制整条回答", copiedQuote.includes("题目：") && copiedQuote.includes("圆形") && copiedQuote.includes("7") && !copiedQuote.includes("HP ="), { copiedQuote });
  check("完成后思考行仍默认折叠且正文不入 DOM", completed.reasoningRows === 1 && completed.reasoningAria.join("|") === "false" && completed.reasoningBodies === "", completed);
  check("完成后答案正文仍不含思考内容", !/native-secret|inline-secret|cross-part-secret/.test(completed.answerText), completed);

  const expandedReasoning = await evaluate(`(() => {
    const header = document.querySelector(".reasoning-header");
    header.click();
    const opened = {
      aria: header.getAttribute("aria-expanded"),
      body: document.querySelector(".reasoning-body").textContent,
      classes: document.querySelector(".reasoning-row").className,
    };
    header.click();
    return {
      opened,
      closed: {
        aria: header.getAttribute("aria-expanded"),
        body: document.querySelector(".reasoning-body").textContent,
      },
    };
  })()`);
  check("点击思考行展开完整思考", expandedReasoning.opened.aria === "true" && expandedReasoning.opened.body === "native-secret" && expandedReasoning.opened.classes.includes("expanded"), expandedReasoning);
  check("再次点击思考行收起并释放正文", expandedReasoning.closed.aria === "false" && expandedReasoning.closed.body === "", expandedReasoning);

  const reasoningRunning = await evaluate(`(() => {
    const streaming = {
      role: "assistant",
      content: [{ type: "thinking", thinking: "第一行思考\\n第二行正在继续" }],
      stopReason: "toolUse",
      timestamp: Date.now(),
    };
    handleEvent({ type: "message_start", message: streaming });
    const row = [...document.querySelectorAll(".reasoning-row")].at(-1);
    const running = {
      classes: row.className,
      summary: row.querySelector(".reasoning-summary-text").textContent,
      followEnd: row.querySelector(".reasoning-summary").hasAttribute("data-follow-end"),
      sweep: getComputedStyle(row.querySelector(".reasoning-header"), "::after").animationName,
      body: row.querySelector(".reasoning-body").textContent,
    };
    handleEvent({ type: "message_end", message: streaming });
    const settled = [...document.querySelectorAll(".reasoning-row")].at(-1);
    const done = {
      classes: settled.className,
      summary: settled.querySelector(".reasoning-summary-text").textContent,
      followEnd: settled.querySelector(".reasoning-summary").hasAttribute("data-follow-end"),
      sweep: getComputedStyle(settled.querySelector(".reasoning-header"), "::after").animationName,
    };
    return { running, done, rows: document.querySelectorAll(".reasoning-row").length };
  })()`);
  check("运行中的思考行显示最新一行并有扫光", reasoningRunning.running.classes.includes("st-running") && reasoningRunning.running.summary === "第二行正在继续" && reasoningRunning.running.followEnd && reasoningRunning.running.sweep.includes("tool-row-sweep") && reasoningRunning.running.body === "", reasoningRunning);
  check("思考结束后摘要回到第一行并停止扫光", !reasoningRunning.done.classes.includes("st-running") && reasoningRunning.done.summary === "第一行思考" && !reasoningRunning.done.followEnd && reasoningRunning.done.sweep === "none", reasoningRunning);
  check("只有思考的消息也保留为一行操作", reasoningRunning.rows === 2, reasoningRunning);

  await send("Page.bringToFront");
  await evaluate(`window.focus()`);
  await evaluate(`document.querySelector('[data-user-message-action="copy"]').click()`);
  await sleep(150);
  const copiedUser = await evaluate(`navigator.clipboard.readText().catch((error) => "READ_FAILED:" + error.message)`);
  check("copy action preserves the visible user message", copiedUser === "实现复制回答", { copiedUser });
  await evaluate(`document.querySelector('[data-copy]').click()`);
  await waitFor(
    `document.querySelector('[data-copy]').getAttribute("aria-label") === "内容已复制"`,
    3000,
    "code copy success feedback"
  );
  const copiedCode = await evaluate(`navigator.clipboard.readText().catch((error) => "READ_FAILED:" + error.message)`);
  check("卡片复制按钮只复制内容", copiedCode === "HP = 0x12345678", { copiedCode });
  await evaluate(`document.querySelector('[data-assistant-action="copy"]').click()`);
  await waitFor(
    `document.querySelector('[data-assistant-action="copy"]').getAttribute("aria-label") === "回答已复制"`,
    3000,
    "copy success feedback"
  );
  const copied = await evaluate(`navigator.clipboard.readText().catch((error) => "READ_FAILED:" + error.message)`);
  check("clipboard preserves answer Markdown and excludes thinking", copied === expected, { copied, expected });
  await capture("pi-desktop-assistant-copy.png");

  await evaluate(`(() => {
    buildBlocksFromMessages([
      { role: "user", content: [{ type: "text", text: "历史回答" }], timestamp: Date.now() - 1000 },
      { role: "assistant", content: "历史最终回答", stopReason: "stop", timestamp: Date.now() },
    ]);
    rebuildChat();
  })()`);
  const historyCount = await evaluate(`document.querySelectorAll('[data-assistant-action="copy"]').length`);
  check("completed history also shows the copy action", historyCount === 1, { historyCount });

  console.log(failures ? `${failures} check(s) failed` : "All assistant copy checks passed");
  if (socket) socket.close();
  process.exit(failures ? 1 : 0);
}

main().catch((error) => {
  console.error(error.stack || error.message || String(error));
  if (socket) socket.close();
  process.exit(1);
});
