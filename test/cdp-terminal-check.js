// 内嵌终端端到端验证：真实 PTY 启动、xterm 键入/回显、多标签、调高与收起重开。
// 前置：node tools/start.js --remote-debugging-port=9777 --user-data-dir=C:/tmp/terminal-e2e
"use strict";

const { createCdpClient } = require("./cdp-client");

const fs = require("node:fs");

const PORT = process.env.CDP_PORT || 9777;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let ws;
let send;
let evaluate;
let failures = 0;

function check(name, condition, extra) {
  if (condition) console.log(`  ✓ ${name}`);
  else {
    failures += 1;
    console.log(`  ✗ ${name}${extra ? ` — ${JSON.stringify(extra).slice(0, 500)}` : ""}`);
  }
}

async function waitFor(expression, timeoutMs = 30000, label = expression) {
  const started = Date.now();
  while (!(await evaluate(expression))) {
    if (Date.now() - started > timeoutMs) throw new Error(`waitFor 超时: ${label}`);
    await sleep(200);
  }
}

async function main() {
  const response = await fetch(`http://127.0.0.1:${PORT}/json`);
  const target = (await response.json()).find((item) => item.type === "page" && item.url.includes("index.html"));
  if (!target) throw new Error("找不到 index.html 页面");
  ws = new WebSocket(target.webSocketDebuggerUrl);
  ({ send, evaluate } = createCdpClient(ws));
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  await send("Runtime.enable");
  await send("Page.enable");
  await send("Page.reload", { ignoreCache: true });
  await waitFor(`!!window.TerminalPanel && document.getElementById("boot-screen").classList.contains("hidden")`, 60000, "应用启动");
  await evaluate(`(() => {
    const close = document.getElementById("release-notes-close");
    if (close) close.click();
  })()`);
  await waitFor(`document.getElementById("about-overlay").classList.contains("hidden")`, 10000, "关闭版本说明");

  console.log("== 打开真实终端 ==");
  await evaluate(`document.getElementById("btn-terminal").click()`);
  await waitFor(`!document.getElementById("terminal-panel").classList.contains("hidden") && !!document.querySelector(".terminal-instance .xterm-helper-textarea")`, 20000, "终端启动");
  let state = await evaluate(`(() => ({
    expanded: document.getElementById("btn-terminal").getAttribute("aria-expanded"),
    tabs: [...document.querySelectorAll(".terminal-tab-label")].map((item) => item.textContent),
    cwd: document.querySelector(".terminal-tab").title,
    screen: (() => {
      const rect = document.querySelector(".terminal-instance .xterm-screen").getBoundingClientRect();
      return { width: rect.width, height: rect.height };
    })(),
  }))()`);
  check("入口与底部面板联动", state.expanded === "true" && state.tabs.length === 1, state);
  check("标签标题包含 shell 与项目上下文", /PowerShell|Command Prompt|bash|zsh/.test(state.tabs[0]) && state.tabs[0].includes("·"), state.tabs);
  check("xterm 已获得稳定可见尺寸", state.screen.width > 400 && state.screen.height > 100, state.screen);

  console.log("== 键入命令并读取 PTY 输出 ==");
  await evaluate(`document.querySelector(".terminal-instance:not([hidden]) .xterm-helper-textarea").focus()`);
  await send("Input.insertText", { text: "echo PI_TERMINAL_OK" });
  await send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
  await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
  await waitFor(`document.querySelector(".terminal-instance:not([hidden]) .xterm-rows").textContent.includes("PI_TERMINAL_OK")`, 15000, "命令输出");
  const output = await evaluate(`document.querySelector(".terminal-instance:not([hidden]) .xterm-rows").textContent`);
  check("命令经 PTY 执行并实时回显", output.includes("PI_TERMINAL_OK"), output.slice(-300));

  console.log("== 多标签与面板尺寸 ==");
  await evaluate(`document.getElementById("terminal-new").click()`);
  await waitFor(`document.querySelectorAll(".terminal-tab").length === 2`, 15000, "第二个终端");
  const labels = await evaluate(`[...document.querySelectorAll(".terminal-tab-label")].map((item) => item.textContent)`);
  check("可打开多个终端且标题可区分", new Set(labels).size === 2, labels);

  const heights = await evaluate(`(() => {
    const root = document.getElementById("terminal-panel");
    const handle = document.getElementById("terminal-resizer");
    const before = root.getBoundingClientRect().height;
    const y = handle.getBoundingClientRect().top + 2;
    handle.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, clientY: y }));
    document.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, clientY: y - 70 }));
    document.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, clientY: y - 70 }));
    return { before, after: root.getBoundingClientRect().height };
  })()`);
  check("向上拖拽可增大终端面板", heights.after >= heights.before + 60, heights);

  await evaluate(`document.querySelector(".terminal-tab:not(.active) .terminal-tab-close").click()`);
  await waitFor(`document.querySelectorAll(".terminal-tab").length === 1`, 10000, "关闭终端标签");
  check("关闭标签会释放对应终端", (await evaluate(`document.querySelectorAll(".terminal-instance").length`)) === 1);

  console.log("== 收起后保留终端 ==");
  console.log("== 最小化终端面板 ==");
  await evaluate(`document.getElementById("terminal-minimize").click()`);
  const minimizedPanel = await evaluate(`(() => {
    const root = document.getElementById("terminal-panel");
    return {
      minimized: root.classList.contains("minimized"),
      height: Math.round(root.getBoundingClientRect().height),
      stage: getComputedStyle(document.getElementById("terminal-stage")).display,
      tabs: document.querySelectorAll(".terminal-tab").length,
    };
  })()`);
  check("最小化只保留标题栏并保留会话", minimizedPanel.minimized && minimizedPanel.height <= 60 && minimizedPanel.stage === "none" && minimizedPanel.tabs === 1, minimizedPanel);
  await evaluate(`document.getElementById("terminal-minimize").click()`);
  const restoredPanel = await evaluate(`(() => {
    const root = document.getElementById("terminal-panel");
    return { minimized: root.classList.contains("minimized"), height: Math.round(root.getBoundingClientRect().height) };
  })()`);
  check("再次点击还原终端高度", !restoredPanel.minimized && restoredPanel.height >= 150, restoredPanel);

  await evaluate(`document.getElementById("terminal-hide").click()`);
  check("收起按钮隐藏面板", await evaluate(`document.getElementById("terminal-panel").classList.contains("hidden")`));
  await evaluate(`document.getElementById("btn-terminal").click()`);
  await waitFor(`!document.getElementById("terminal-panel").classList.contains("hidden")`);
  check("重新打开保留未关闭的终端", (await evaluate(`document.querySelectorAll(".terminal-tab").length`)) === 1);

  const screenshot = await send("Page.captureScreenshot", { format: "png" });
  fs.writeFileSync("test/terminal-panel.png", Buffer.from(screenshot.data, "base64"));

  console.log(failures ? `\n${failures} 项失败` : "\n全部通过");
  process.exit(failures ? 1 : 0);
}

main().catch((error) => {
  console.error("E2E 异常:", error);
  process.exit(1);
});
