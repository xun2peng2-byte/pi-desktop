// Run against an isolated app instance; creates and removes one uniquely named untracked file.
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { createCdpClient } = require("./cdp-client");

const PORT = process.env.CDP_PORT || 9888;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function main() {
  const targets = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
  const target = targets.find((entry) => entry.type === "page" && entry.url.includes("index.html"));
  if (!target) throw new Error(`CDP ${PORT} 上没有 PI Desktop 页面`);
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  const client = createCdpClient(ws);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });

  const evaluate = client.evaluate;
  const waitFor = async (expression, timeoutMs = 8000) => {
    const startedAt = Date.now();
    while (!(await evaluate(expression))) {
      if (Date.now() - startedAt > timeoutMs) throw new Error(`等待页面状态超时: ${expression}`);
      await sleep(100);
    }
  };

  await waitFor("state.cwd && inspectorWorkspace.cwd === state.cwd && !inspectorWorkspace.loading", 15000);
  const cwd = await evaluate("state.cwd");
  await evaluate("setSessionInspectorOpen(true, false)");
  const relative = ".pi-inspector-realtime-check.txt";
  const file = path.join(cwd, relative);
  if (fs.existsSync(file)) throw new Error(`${file} 已存在，拒绝覆盖`);
  try {
    fs.writeFileSync(file, "realtime review\n");
    await waitFor(`inspectorWorkspace.files.some((file) => file.path === ${JSON.stringify(relative)})`);
    await evaluate(`(() => {
      state.inspectorTab = "files";
      renderSessionInspector();
      const index = inspectorWorkspace.files.findIndex((file) => file.path === ${JSON.stringify(relative)});
      document.querySelector('[data-inspector-file="' + index + '"]').click();
    })()`);
    await waitFor("document.querySelector('.session-inspector-file-detail')?.textContent.includes('realtime review')");

    fs.unlinkSync(file);
    await waitFor(`!inspectorWorkspace.files.some((file) => file.path === ${JSON.stringify(relative)})`);
    console.log("[session-inspector-realtime] PASS");
  } finally {
    if (fs.existsSync(file)) fs.unlinkSync(file);
    ws.close();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
