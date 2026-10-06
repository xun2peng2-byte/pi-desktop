"use strict";

// 通过 test_run(ui=true) 运行；验证输入框始终独占一行、输入后增高、超限后滚动。
const fs = require("node:fs");
const path = require("node:path");
const { createCdpClient } = require("./cdp-client");

const PORT = process.env.CDP_PORT;
const ARTIFACTS = process.env.PI_TEST_ARTIFACT_DIR || __dirname;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

(async () => {
  if (!PORT) throw new Error("CDP_PORT 未注入：请通过 test_run(ui=true) 运行");
  let target;
  for (let i = 0; i < 120 && !target; i += 1) {
    try {
      const targets = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json();
      target = targets.find((item) => item.type === "page" && item.url.includes("index.html"));
    } catch { /* 应用仍在启动 */ }
    if (!target) await sleep(250);
  }
  if (!target) throw new Error("pi desktop page target not found");

  const ws = new WebSocket(target.webSocketDebuggerUrl);
  const client = createCdpClient(ws);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  for (let i = 0; i < 120 && !(await client.evaluate("!!document.getElementById('input')")); i += 1) await sleep(250);

  await sleep(1200);
  for (let i = 0; i < 40; i += 1) {
    const dismissed = await client.evaluate(`(() => {
      const overlay = document.getElementById("about-overlay");
      if (!overlay || overlay.classList.contains("hidden")) return true;
      const close = document.getElementById("release-notes-close") || document.getElementById("about-close");
      if (close) close.click();
      return false;
    })()`);
    if (dismissed) break;
    await sleep(250);
  }

  const measure = (value) => client.evaluate(`(() => {
    const input = document.getElementById("input");
    input.value = ${JSON.stringify(value)};
    input.dispatchEvent(new Event("input", { bubbles: true }));
    const inputRect = input.getBoundingClientRect();
    const composerRect = document.getElementById("composer").getBoundingClientRect();
    const toolbarRect = document.querySelector("#composer .composer-toolbar").getBoundingClientRect();
    return {
      inputHeight: inputRect.height,
      inputWidth: inputRect.width,
      toolbarWidth: toolbarRect.width,
      inputAboveToolbar: inputRect.bottom <= toolbarRect.top + 1,
      composerHeight: composerRect.height,
      scrollHeight: input.scrollHeight,
    };
  })()`);

  const empty = await measure("");
  const single = await measure("一行内容");
  const multiline = await measure("第一行\n第二行\n第三行\n第四行");
  const long = await measure(Array.from({ length: 40 }, (_, i) => `第${i + 1}行`).join("\n"));
  const shrunk = await measure("缩回一行");
  const cleared = await measure("");

  // 空态也保持上下两层：输入区占满整行，不被工具栏挤窄；首字输入时不跳布局。
  if (!(empty.inputAboveToolbar && empty.inputWidth >= empty.toolbarWidth - 1)) throw new Error(`空态输入区被工具栏挤压：${JSON.stringify(empty)}`);
  if (!(empty.composerHeight === single.composerHeight)) throw new Error(`首字输入时布局跳动：${JSON.stringify({ empty, single })}`);
  if (!(multiline.inputHeight > single.inputHeight)) throw new Error(`输入框未随内容增高：${JSON.stringify({ single, multiline })}`);
  if (!(long.inputHeight <= 221 && long.scrollHeight > long.inputHeight)) throw new Error(`输入框未在上限后滚动：${JSON.stringify(long)}`);
  if (!(shrunk.inputHeight === single.inputHeight && cleared.composerHeight === empty.composerHeight)) {
    throw new Error(`删除内容后未缩回：${JSON.stringify({ empty, single, shrunk, cleared })}`);
  }

  const compactShot = await client.send("Page.captureScreenshot", { format: "png" });
  const compactScreenshot = path.join(ARTIFACTS, "composer-compact.png");
  fs.writeFileSync(compactScreenshot, Buffer.from(compactShot.data, "base64"));
  await measure("第一行\n第二行\n第三行\n第四行");
  const expandedShot = await client.send("Page.captureScreenshot", { format: "png" });
  const expandedScreenshot = path.join(ARTIFACTS, "composer-autogrow.png");
  fs.writeFileSync(expandedScreenshot, Buffer.from(expandedShot.data, "base64"));
  console.log(JSON.stringify({ empty, single, multiline, long, shrunk, cleared, compactScreenshot, expandedScreenshot }, null, 2));
  ws.close();
})().catch((error) => {
  console.error(error && error.stack || error);
  process.exit(1);
});
