"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { createCdpClient } = require("./cdp-client");

const PORT = Number(process.env.CDP_PORT || 9899);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function connect() {
  const targets = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
  const target = targets.find((entry) => entry.type === "page" && entry.url.includes("index.html"));
  if (!target) throw new Error("找不到 PI Desktop 页面");
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  const client = createCdpClient(socket);
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
  return { ...client, socket };
}

async function waitFor(evaluate, expression, timeoutMs = 30000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await evaluate(expression)) return;
    await sleep(100);
  }
  throw new Error(`等待页面状态超时: ${expression}`);
}

async function main() {
  const { evaluate, socket } = await connect();
  let markerPath;
  try {
    await waitFor(evaluate, "document.getElementById('boot-screen')?.classList.contains('hidden')", 60000);
    await evaluate("document.getElementById('btn-extensions').click()");
    await waitFor(evaluate, "!!document.querySelector('#em-import-pycharm')");
    const importState = await evaluate(`(() => {
      const button = document.querySelector('#em-import-pycharm');
      const build = document.querySelector('#em-build-pycharm');
      return {
        label: button?.textContent.trim(),
        disabled: !!button?.disabled,
        buildLabel: build?.textContent.trim(),
        buildDisabled: !!build?.disabled,
        bar: !!document.querySelector('.em-pycharm-import'),
      };
    })()`);
    if (importState.label !== "一键导入 PyCharm" || importState.buildLabel !== "构建插件" || !importState.bar) {
      throw new Error(`PyCharm 导入条异常: ${JSON.stringify(importState)}`);
    }
    await evaluate("document.getElementById('em-close').click()");

    await waitFor(evaluate, "state.cwd && inspectorWorkspace.cwd === state.cwd && !inspectorWorkspace.loading", 60000);
    const cwd = await evaluate("state.cwd");
    const relative = `.pi-pycharm-cdp-${process.pid}.txt`;
    markerPath = path.join(cwd, relative);
    fs.writeFileSync(markerPath, "pycharm cdp check\n");
    await waitFor(evaluate, `inspectorWorkspace.files.some((file) => file.path === ${JSON.stringify(relative)})`);
    const buttons = await evaluate(`(() => {
      state.inspectorTab = "files";
      renderSessionInspector();
      return [...document.querySelectorAll('.session-inspector-pycharm')].map((button) => ({
        text: button.textContent.trim(),
        cwd: button.dataset.inspectorPycharmCwd || ""
      }));
    })()`);
    if (!buttons.some((button) => button.cwd === cwd && button.text.includes("在 PyCharm 中审阅"))) {
      throw new Error(`审阅栏缺少 PyCharm 按钮: ${JSON.stringify({ cwd, buttons })}`);
    }
    console.log("PYCHARM CDP PASS");
  } finally {
    if (markerPath && fs.existsSync(markerPath)) fs.unlinkSync(markerPath);
    socket.close();
  }
}

main().catch((error) => {
  console.error("PYCHARM CDP FAIL:", error.message || error);
  process.exitCode = 1;
});
