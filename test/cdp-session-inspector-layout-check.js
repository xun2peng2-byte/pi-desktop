// Verifies the session inspector docks as a right-side drawer of .session-workspace
// (not a bottom strip under the composer) and saves a screenshot for eyeballing.
"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createCdpClient } = require("./cdp-client");

const PORT = process.env.CDP_PORT || 9888;
const OUT_DIR = process.env.PI_TEST_ARTIFACT_DIR || path.join(os.tmpdir(), "pi-inspector-layout");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function main() {
  const targets = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
  const target = targets.find((entry) => entry.type === "page" && entry.url.includes("index.html"));
  if (!target) throw new Error(`CDP ${PORT} 上没有 PI Desktop 页面`);
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  const client = createCdpClient(ws);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  const { send, evaluate } = client;

  const waitFor = async (expression, timeoutMs = 10000) => {
    const startedAt = Date.now();
    while (!(await evaluate(expression))) {
      if (Date.now() - startedAt > timeoutMs) throw new Error(`等待页面状态超时: ${expression}`);
      await sleep(100);
    }
  };

  // 等更新弹窗出现并关掉它，再测布局
  await sleep(1500);
  await evaluate("document.getElementById('release-notes-close')?.click()");
  await waitFor("document.getElementById('about-overlay').classList.contains('hidden')", 5000).catch(() => {});
  await waitFor("typeof setSessionInspectorOpen === 'function' && document.getElementById('session-inspector')");
  await evaluate("setSessionInspectorOpen(true, false)");
  await waitFor("!document.getElementById('session-inspector').hidden");
  await sleep(300);

  const geo = await evaluate(`(() => {
    const aside = document.getElementById('session-inspector').getBoundingClientRect();
    const chat = document.querySelector('.chat-surface').getBoundingClientRect();
    const workspace = document.getElementById('session-workspace').getBoundingClientRect();
    return {
      innerWidth, innerHeight,
      aside: { left: aside.left, right: aside.right, top: aside.top, bottom: aside.bottom, width: aside.width },
      chatRight: chat.right,
      workspaceTop: workspace.top,
      workspaceBottom: workspace.bottom,
      parentIsWorkspace: document.getElementById('session-inspector').parentElement.id === 'session-workspace',
    };
  })()`);

  const failures = [];
  const expect = (name, ok, detail) => { console.log(`  ${ok ? "PASS" : "FAIL"} ${name}${ok ? "" : `: ${JSON.stringify(detail)}`}`); if (!ok) failures.push(name); };
  expect("inspector 是 session-workspace 子元素", geo.parentIsWorkspace, geo.parentIsWorkspace);
  expect("inspector 右缘贴齐窗口右缘", Math.abs(geo.aside.right - geo.innerWidth) < 2, geo.aside);
  expect("inspector 纵向撑满工作区", Math.abs(geo.aside.bottom - geo.workspaceBottom) < 2 && Math.abs(geo.aside.top - geo.workspaceTop) < 2, { aside: geo.aside, workspaceTop: geo.workspaceTop, workspaceBottom: geo.workspaceBottom });
  expect("inspector 宽度在抽屉范围内", geo.aside.width >= 260 && geo.aside.width <= 900, geo.aside.width);
  expect("chat-surface 在 inspector 左侧", geo.chatRight <= geo.aside.left + 1, { chatRight: geo.chatRight, asideLeft: geo.aside.left });

  fs.mkdirSync(OUT_DIR, { recursive: true });
  const shot = await send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
  const file = path.join(OUT_DIR, "inspector-layout.png");
  fs.writeFileSync(file, Buffer.from(shot.data, "base64"));
  console.log(`  screenshot: ${file}`);

  await evaluate("setSessionInspectorOpen(false, false)");
  ws.close();
  if (failures.length) throw new Error(`布局断言失败: ${failures.join(", ")}`);
  console.log("[session-inspector-layout] PASS");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
