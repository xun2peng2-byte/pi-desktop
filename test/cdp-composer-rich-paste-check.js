"use strict";

// 通过 test_run(ui=true) 运行；验证网页富文本粘贴保留语义格式且剔除危险 HTML。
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
  for (let i = 0; i < 120 && !(await client.evaluate("!!document.getElementById('input')?.insertClipboardHtml")); i += 1) await sleep(250);
  for (let i = 0; i < 120 && !(await client.evaluate(`document.getElementById("boot-screen").classList.contains("hidden")`)); i += 1) await sleep(250);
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

  const result = await client.evaluate(`(() => {
    const input = document.getElementById("input");
    input.value = "";
    input.focus();
    const data = new DataTransfer();
    data.setData("text/plain", "给你 nums 和一个正整数。\\n第二段");
    data.setData("text/html", '<div class="source"><p>给你 <code>nums</code> 和一个<strong>正整数</strong>。</p><p><em>第二段</em><script>bad()</script><img src=x onerror=bad()></p></div>');
    input.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: data }));
    const pastedHtml = input.innerHTML;
    const pastedMarkdown = input.value;
    saveComposerDraft();
    input.value = "";
    restoreComposerDraft();
    return {
      html: pastedHtml,
      markdown: pastedMarkdown,
      restoredHtml: input.innerHTML,
      empty: input.dataset.empty,
      editable: input.getAttribute("contenteditable"),
    };
  })()`);

  if (!result.html.includes("<code>nums</code>") || !result.html.includes("<strong>正整数</strong>") || !result.html.includes("<em>第二段</em>")) {
    throw new Error(`富文本格式未保留：${JSON.stringify(result)}`);
  }
  if (/<(?:script|img)|onerror/i.test(result.html)) throw new Error(`危险 HTML 未清理：${result.html}`);
  if (!result.markdown.includes("`nums`") || !result.markdown.includes("**正整数**") || !result.markdown.includes("_第二段_")) {
    throw new Error(`发送文本未转成 Markdown：${result.markdown}`);
  }
  if (result.restoredHtml !== result.html) throw new Error(`草稿恢复丢失格式：${JSON.stringify(result)}`);
  if (result.empty !== "false" || result.editable !== "true") throw new Error(`编辑区状态异常：${JSON.stringify(result)}`);

  const shot = await client.send("Page.captureScreenshot", { format: "png" });
  const screenshot = path.join(ARTIFACTS, "composer-rich-paste.png");
  fs.writeFileSync(screenshot, Buffer.from(shot.data, "base64"));
  result.screenshot = screenshot;
  console.log(JSON.stringify(result, null, 2));
  ws.close();
})().catch((error) => {
  console.error(error && error.stack || error);
  process.exit(1);
});
