"use strict";

// 通过 test_run(ui=true) 运行；验证网页富文本粘贴保留语义格式且剔除危险 HTML。
const fs = require("node:fs");
const assert = require("node:assert/strict");
const path = require("node:path");
const { createCdpClient } = require("./cdp-client");

const PORT = process.env.CDP_PORT;
const ARTIFACTS = process.env.PI_TEST_ARTIFACT_DIR;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

(async () => {
  if (!PORT || !ARTIFACTS) throw new Error("请通过 test_run(ui=true) 运行，以隔离端口和测试产物");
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

  const imageRequests = [];
  await client.evaluate(`window.__roundTripComposerDraft = () => {
    saveComposerDraft();
    const file = state.activeFile;
    state.activeFile = "rich-paste-other-session";
    restoreComposerDraft();
    state.activeFile = file;
    restoreComposerDraft();
  }`);
  await client.send("Network.enable");
  ws.addEventListener("message", (event) => {
    const message = JSON.parse(event.data);
    if (message.method === "Network.requestWillBeSent" && message.params.type === "Image") imageRequests.push(message.params.request.url);
  });
  const result = await client.evaluate(`(() => {
    const input = document.getElementById("input");
    input.value = "";
    input.focus();
    const data = new DataTransfer();
    data.setData("text/plain", "给你 nums 和一个正整数。\\n第二段");
    data.setData("text/html", '<div class="source"><p>给你 <code>nums</code> 和一个<strong>正整数</strong>。</p><p><em>第二段</em><script>bad()</script><img src=x onerror=bad()></p></div>');
    input.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: data }));
    const unsafeDom = [...input.querySelectorAll("*")].some((node) =>
      node.matches("script, style, iframe, object, embed") ||
      [...node.attributes].some((attr) => /^on/i.test(attr.name)) ||
      (node.tagName === "IMG" && (!node.hasAttribute("data-composer-boundary") || node.hasAttribute("src") || node.alt !== "" || node.width !== 0 || node.height !== 0)));
    const boundaryBoxes = [...input.querySelectorAll("[data-composer-boundary]")].map((node) => {
      const box = node.getBoundingClientRect();
      return [box.width, box.height];
    });
    const pastedHtml = input.getRichHtml();
    const pastedMarkdown = input.value;
    window.__roundTripComposerDraft();
    return {
      html: pastedHtml,
      markdown: pastedMarkdown,
      restoredHtml: input.getRichHtml(),
      empty: input.dataset.empty,
      editable: input.getAttribute("contenteditable"),
      unsafeDom,
      boundaryBoxes,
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
  assert.equal(result.unsafeDom, false, "原始编辑 DOM 不能包含危险节点/属性");
  assert.deepEqual(result.boundaryBoxes, [[0, 0]], "光标边界不能有可见图片占位");

  const prefix = "加一个可以自己选择是否要开始";
  const suffix = "指导的开关";
  await client.evaluate(`(() => {
    const input = els.input;
    input.value = ${JSON.stringify(prefix)};
    input.focus();
    input.setSelectionRange(input.value.length);
    const data = new DataTransfer();
    data.setData("text/plain", "advisor");
    data.setData("text/html", "<p><strong><code>advisor</code></strong></p>");
    input.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: data }));
  })()`);
  // 真实浏览器输入，不能用 value/setRichHtml 绕开光标格式继承。
  await client.send("Input.insertText", { text: suffix });
  result.continuation = await client.evaluate(`({ html: els.input.innerHTML, markdown: els.input.value, richHtml: els.input.getRichHtml() })`);
  result.sent = await client.evaluate(`(async () => {
    const ready = ensureConversationReady;
    const send = sendQueueItem;
    let sent;
    ensureConversationReady = async () => true;
    sendQueueItem = async (item) => { sent = item; return true; };
    state.isStreaming = false;
    state.pendingAttachments = [];
    try { await sendCurrentInput(); }
    finally { ensureConversationReady = ready; sendQueueItem = send; }
    clearChat();
    appendBlock({ kind: "user", text: sent.message });
    const liveHtml = document.querySelector(".user-copy").innerHTML;
    buildBlocksFromMessages([{ role: "user", content: [{ type: "text", text: sent.message }] }], {});
    rebuildChat();
    const historyHtml = document.querySelector(".user-copy").innerHTML;
    els.input.setRichHtml(sent.rawHtml);
    autogrow();
    return { message: sent.message, liveHtml, historyHtml };
  })()`);

  const shot = await client.send("Page.captureScreenshot", { format: "png" });
  const screenshot = path.join(ARTIFACTS, "composer-rich-paste.png");
  fs.writeFileSync(screenshot, Buffer.from(shot.data, "base64"));
  result.screenshot = screenshot;
  fs.writeFileSync(path.join(ARTIFACTS, "composer-rich-paste.json"), JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result, null, 2));
  assert.equal(result.continuation.markdown, prefix + "**`advisor`**" + suffix, "后续输入不能继承粘贴格式");
  assert.equal(result.sent.message, result.continuation.markdown, "发送不能改变编辑内容");
  assert.match(result.sent.liveHtml, /<strong><code>advisor<\/code><\/strong>/, "发送后应渲染格式，而不是显示 Markdown 标记");
  assert.equal(result.sent.historyHtml, result.sent.liveHtml, "历史重载与即时显示一致");

  // 不同格式、草稿恢复、Range 兜底、中文组合输入与中间插入共用相同检查。
  for (const [name, html, markdown] of [
    ["bold", "<strong>advisor</strong>", "**advisor**"],
    ["italic", "<em>advisor</em>", "_advisor_"],
    ["code", "<code>advisor</code>", "`advisor`"],
    ["paragraph", "<p><code>advisor</code></p>", "`advisor`"],
    ["div", "<div><code>advisor</code></div>", "`advisor`"],
    ["wrapped-paragraph", "<div><p><code>advisor</code></p></div>", "`advisor`"],
    ["explicit-break", "<p><code>advisor</code><br>第二行</p>", "`advisor`\n第二行"],
    ["link", '<a href="https://example.com">advisor</a>', "[advisor](https://example.com)"],
    ["draft", "<strong><code>advisor</code></strong>", "**`advisor`**"],
    ["fallback", "<strong><code>advisor</code></strong>", "**`advisor`**"],
    ["false-after-insert", "<strong><code>advisor</code></strong>", "**`advisor`**"],
    ["ime", "<strong><code>advisor</code></strong>", "**`advisor`**"],
    ["middle", "<strong><code>advisor</code></strong>", "**`advisor`**"],
  ]) {
    await client.evaluate(`(() => {
      const input = els.input;
      const name = ${JSON.stringify(name)};
      input.value = name === "middle" ? "前后" : "前";
      input.focus();
      const range = document.createRange();
      range.setStart(input.firstChild, 1);
      range.collapse(true);
      getSelection().removeAllRanges();
      getSelection().addRange(range);
      const command = document.execCommand;
      if (name === "fallback") document.execCommand = () => false;
      if (name === "false-after-insert") document.execCommand = (...args) => { command.apply(document, args); return false; };
      try { input.insertClipboardHtml(${JSON.stringify(html)}, "advisor"); }
      finally { document.execCommand = command; }
      if (name === "draft") {
        window.__roundTripComposerDraft();
        input.setSelectionRange(input.value.length);
      }
      if (name === "ime") {
        window.__composerImeInput = false;
        input.addEventListener("input", (event) => { window.__composerImeInput = event.isComposing; }, { once: true });
      }
    })()`);
    if (name === "ime") {
      await client.send("Input.imeSetComposition", { text: suffix, selectionStart: suffix.length, selectionEnd: suffix.length });
      assert.equal(await client.evaluate("window.__composerImeInput"), true, "浏览器确实走组合输入事件");
    } else {
      await client.send("Input.insertText", { text: suffix });
    }
    const value = await client.evaluate("els.input.value");
    assert.equal(value, "前" + markdown + suffix + (name === "middle" ? "后" : ""), name);
    assert.doesNotMatch(await client.evaluate("els.input.getRichHtml()"), /<img|composer-boundary|contenteditable|aria-hidden|[\u200b\ufeff]/, name + " 不泄漏光标辅助节点/字符");
    if (name === "code" || name === "middle") {
      const tail = name === "middle" ? "后" : "";
      assert.equal(await client.evaluate('document.execCommand("undo"); els.input.value'), "前" + markdown + tail, "撤销后续输入");
      assert.equal(await client.evaluate('document.execCommand("undo"); els.input.value'), "前" + tail, "一次撤销整个粘贴");
      await client.evaluate('document.execCommand("redo")');
      await client.send("Input.insertText", { text: suffix });
      assert.equal(await client.evaluate("els.input.value"), value, "重做后不继承格式");
    }
    if (name === "ime") {
      // 隐藏窗口可能立即提交组合；失焦明确结束它，避免污染下一个用例。
      await client.evaluate("els.input.blur()");
      await sleep(20);
      assert.equal(await client.evaluate("imeActive"), false, "组合输入已结束");
      await client.evaluate("els.input.focus(); els.input.setSelectionRange(els.input.value.length)");
      await client.send("Input.insertText", { text: "继续" });
      assert.equal(await client.evaluate("els.input.value"), value + "继续", "组合输入结束后继续普通输入");
    }
    console.log(`PASS ${name}`);
  }
  // 外部复制常在末尾附换行/空行（终端、编辑器、整段网页选择），粘贴后不应多出一行。
  for (const [name, text, html, expected] of [
    ["plain-trailing-newline", "hello\n", "", "hello"],
    ["plain-crlf", "a\r\nb\r\n", "", "a\nb"],
    ["trailing-empty-paragraph", "hello\n\n", "<p>hello</p><p><br></p>", "hello"],
    ["trailing-br-wrapper", "hello\n", "<div>hello<br></div>", "hello"],
  ]) {
    const value = await client.evaluate(`(() => {
      els.input.value = "前";
      els.input.focus();
      els.input.setSelectionRange(els.input.value.length);
      const data = new DataTransfer();
      data.setData("text/plain", ${JSON.stringify(text)});
      if (${JSON.stringify(html)}) data.setData("text/html", ${JSON.stringify(html)});
      els.input.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: data }));
      return els.input.value;
    })()`);
    assert.equal(value, "前" + expected, name);
  }
  // 新消息仍保持原样；发送端不靠删除 Markdown 字符掩盖显示问题。
  await client.evaluate('els.input.value = ""; els.input.focus()');
  const literal = "**保留手写标记** `code` C:\\work\\a_b.js\n普通文本";
  await client.send("Input.insertText", { text: literal });
  assert.equal(await client.evaluate("els.input.value"), literal);
  for (const text of ["第一行\n第二行", "第一行\n第二行\n第三行", "第一行\n\n\n第四行\n\n", "\n开头空行\n\n结尾"]) {
    await client.evaluate('els.input.value = ""; els.input.focus()');
    await client.send("Input.insertText", { text });
    const lines = await client.evaluate(`(() => {
      const value = els.input.value;
      const html = els.input.innerHTML;
      window.__roundTripComposerDraft();
      return { value, html, restored: els.input.value };
    })()`);
    assert.equal(lines.value, text, JSON.stringify(lines));
    assert.equal(lines.restored, text, "草稿恢复保留原生换行：" + JSON.stringify(lines));
  }
  for (const [html, expected] of [
    ["<p>第一段</p><p><br></p><p><strong>最后一段</strong></p>", "第一段\n\n\n\n**最后一段**"],
    ["<h2>标题</h2><p>段落</p><blockquote><p>引用</p></blockquote><ul><li>项目一</li><li>项目二</li></ul><pre><code>a\nb</code></pre><table><tr><th>列</th></tr><tr><td>值</td></tr></table>",
      "## 标题\n\n段落\n\n> 引用\n\n- 项目一\n- 项目二\n\n```\na\nb\n```\n\n| 列 |\n| --- |\n| 值 |"],
  ]) {
    const roundTrip = await client.evaluate(`(() => {
      els.input.setRichHtml(${JSON.stringify(html)});
      const value = els.input.value;
      window.__roundTripComposerDraft();
      return { value, restored: els.input.value };
    })()`);
    assert.equal(roundTrip.restored, roundTrip.value, "富文本段落草稿往返");
    assert.equal(roundTrip.value, expected, "富文本结构与段落间隔");
  }
  const unsafe = await client.evaluate(`buildBlockEl({ kind: "user", text: '<img src=x onerror=alert(1)> **安全**' }).querySelector(".user-copy").innerHTML`);
  assert.doesNotMatch(unsafe, /<img|<script/);
  assert.match(unsafe, /<strong>安全<\/strong>/);
  assert.deepEqual(imageRequests, [], "光标边界不发起图片请求");
  result.regressionsPassed = true;
  fs.writeFileSync(path.join(ARTIFACTS, "composer-rich-paste.json"), JSON.stringify(result, null, 2));
  console.log("PASS 原生换行、富文本结构、草稿往返、安全检查及无图片请求");
  ws.close();
})().catch((error) => {
  console.error(error && error.stack || error);
  process.exit(1);
});
