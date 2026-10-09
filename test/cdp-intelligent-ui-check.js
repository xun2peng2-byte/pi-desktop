"use strict";

// test_run(ui=true)：随机 CDP 端口，所有数据与截图均位于本任务的隔离目录。
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { chromium } = require("playwright-core");
const { ArtifactStore } = require("../src/main/artifact-store");

const HTML = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><style>
:root{color-scheme:light dark}body{margin:0;padding:24px;background:#fff;color:#17232e;font:15px/1.7 system-ui}main{max-width:620px;margin:0 auto;padding:24px;border:1px solid #bcc6ce;border-radius:14px;background:#fff;box-shadow:0 4px 16px #0002}h1{font-size:23px;margin:0 0 8px}p{color:#687482}label{display:block;margin:18px 0 8px}input[type=number]{padding:8px;border:1px solid #bcc6ce;border-radius:7px;font:inherit;width:110px}input[type=range]{display:block;width:100%;accent-color:#28736c}output{display:block;font-size:36px;color:#28736c;font-weight:700;margin:18px 0}button{padding:9px 16px;border:1px solid #cad2da;border-radius:8px;background:transparent;color:inherit}a{color:#28736c}@media(prefers-color-scheme:dark){body{background:#1d242b;color:#e5ebf1}input{background:#29333c;color:#e5ebf1}}
</style></head><body><main><h1>聚餐 AA 计算器</h1><p>调整参数，无需重新发送消息。</p>
<label for="amount">账单金额（元）</label><input id="amount" type="number" value="940" min="0" step="0.01">
<label for="people">参与人数</label><input id="people" type="number" value="7" min="1" max="100" step="1"><input id="range" type="range" aria-label="参与人数滑块" min="1" max="100" value="7">
<output id="answer" aria-live="polite">¥134.29</output><button id="reset">恢复示例</button> <a href="https://example.invalid/">外部链接</a>
<script>
document.body.dataset.executed='true';
try{localStorage.setItem('x','1');document.body.dataset.storage='allowed'}catch{document.body.dataset.storage='blocked'}
document.body.dataset.host=typeof window.piDesktop==='undefined'?'blocked':'allowed';
const amount=document.getElementById('amount'),people=document.getElementById('people'),range=document.getElementById('range');
const update=()=>{document.getElementById('answer').textContent=people.validity.valid&&amount.validity.valid?'¥'+(Number(amount.value)/Number(people.value)).toFixed(2):'人数必须大于零';range.value=people.value};
amount.oninput=update;people.oninput=update;range.oninput=()=>{people.value=range.value;update()};
document.getElementById('reset').onclick=()=>{people.value=7;amount.value=940;update()};
fetch('https://example.invalid/data').then(()=>document.body.dataset.network='allowed',()=>document.body.dataset.network='blocked');
</script></main></body></html>`;
const INTRO = "下面可以直接调整人数，观察每个人需要支付的金额。";

async function main() {
  assert.ok(process.env.CDP_PORT && process.env.PI_TEST_ROOT && process.env.PI_TEST_ARTIFACT_DIR);
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${process.env.CDP_PORT}`);
  const page = browser.contexts().flatMap((context) => context.pages()).find((item) => item.url().includes("index.html"));
  assert.ok(page);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const cdp = await page.context().newCDPSession(page);
  const shot = async (name) => {
    const { data } = await cdp.send("Page.captureScreenshot", { format: "png" });
    fs.writeFileSync(path.join(process.env.PI_TEST_ARTIFACT_DIR, name), Buffer.from(data, "base64"));
  };
  const store = new ArtifactStore({ root: path.join(process.env.PI_CODING_AGENT_DIR, "artifacts") });
  const args = { action: "create", title: "聚餐 AA 计算器", type: "html", content: HTML };
  const emit = (event) => page.evaluate((event) => handleEvent(event), event);
  const assistant = (content, stopReason = "stop") => ({ role: "assistant", content, stopReason, timestamp: Date.now() });
  try {
    await page.waitForFunction(() => typeof IntelligentUI !== "undefined" && document.getElementById("boot-screen").classList.contains("hidden"), null, { timeout: 60000 });
    await page.setViewportSize({ width: 1120, height: 900 });
    await page.locator("#release-notes-close").waitFor({ state: "visible" });
    await page.evaluate((cwd) => {
      document.getElementById("release-notes-close")?.click();
      state.cwd = cwd;
      state.activeFile = "intelligent-ui-fixture.jsonl";
      clearChat();
      WorkspaceTabs.activateCurrentSession();
    }, process.env.PI_TEST_ROOT);
    const user = { role: "user", content: "做一个能在回答里直接调整的聚餐 AA 计算器", timestamp: Date.now() };
    await emit({ type: "agent_start" });
    await emit({ type: "message_start", message: user });
    await emit({ type: "message_start", message: assistant([]) });
    await emit({ type: "message_update", assistantMessageEvent: { type: "text_start", contentIndex: 0 } });
    await emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: INTRO } });
    await emit({ type: "message_update", assistantMessageEvent: { type: "toolcall_start", contentIndex: 1, id: "create-ui", toolName: "artifact" } });
    const json = JSON.stringify(args);
    const cut = json.indexOf("document.body.dataset.executed") + 20;
    await emit({ type: "message_update", assistantMessageEvent: { type: "toolcall_delta", contentIndex: 1, delta: json.slice(0, cut) } });
    const preview = page.frameLocator("#chat .av-draft-frame");
    await preview.getByRole("heading", { name: "聚餐 AA 计算器" }).waitFor();
    assert.equal(await page.locator("#artifact-dock").evaluate((el) => el.hidden), true);
    assert.equal(await page.locator("#chat .av-code").count(), 0);
    assert.equal(await page.locator("#chat .av-draft-frame").getAttribute("sandbox"), "allow-scripts");
    assert.match(await preview.locator('meta[http-equiv="Content-Security-Policy"]').getAttribute("content"), /script-src 'nonce-/);
    assert.equal(await preview.locator("body script,meta[http-equiv=refresh],a[href]").count(), 0);
    assert.equal(await preview.locator("body").getAttribute("data-executed"), null);
    assert.equal(await page.locator("#chat .av-title,#chat .av-segment,#chat .av-version").count(), 0);
    await preview.locator("body").evaluate(() => { window.__previewIdentity = "same-window"; });
    await shot("intelligent-ui-streaming.png");

    await page.evaluate((content) => ArtifactDock.onToolCallPart({ type: "toolCall", id: "create-ui", name: "artifact", arguments: {
      action: "create", title: "安全预览", type: "html", content,
    } }, false), '<meta http-equiv="refresh" content="0;url=https://example.invalid/"><noscript><meta http-equiv="refresh" content="0;url=https://example.invalid/"></noscript><h1>预览安全自检</h1><script>document.body.dataset.executed="bad"</script><a href="https://example.invalid/">链接</a>');
    await preview.getByRole("heading", { name: "预览安全自检" }).waitFor();
    assert.equal(await preview.locator("body script,noscript,meta[http-equiv=refresh],a[href]").count(), 0);
    assert.equal(await preview.locator("body").getAttribute("data-executed"), null);
    assert.equal(await preview.locator("body").evaluate(() => window.__previewIdentity), "same-window", "streaming updates must not navigate the preview iframe");

    await emit({ type: "message_update", assistantMessageEvent: { type: "toolcall_delta", contentIndex: 1, delta: json.slice(cut) } });
    const call = { type: "toolCall", id: "create-ui", name: "artifact", arguments: args };
    await emit({ type: "message_update", assistantMessageEvent: { type: "toolcall_end", contentIndex: 1, toolCall: call } });
    const introMessage = assistant([{ type: "text", text: INTRO }, call], "toolUse");
    await emit({ type: "message_end", message: introMessage });
    await emit({ type: "tool_execution_start", toolCallId: call.id, toolName: "artifact", args });
    const created = store.create({ ...args, cwd: process.env.PI_TEST_ROOT }).artifact;
    const details = { action: "create", id: created.id, title: created.title, type: "html", version: 1 };
    await emit({ type: "tool_execution_end", toolCallId: call.id, toolName: "artifact", result: { content: [], details }, isError: false });
    const frame = page.frameLocator("#chat .chat-interactive .av-frame:not(.av-draft-frame)");
    await frame.locator("body[data-executed=true]").waitFor();
    await page.waitForFunction(() => !document.querySelector("#chat .av-frame:not(.av-draft-frame)").classList.contains("av-frame-pending"));
    await frame.getByLabel("参与人数", { exact: true }).fill("10");
    assert.equal(await frame.locator("#answer").textContent(), "¥94.00");
    await frame.getByLabel("参与人数滑块").focus();
    await page.keyboard.press("ArrowLeft");
    assert.equal(await frame.locator("#answer").textContent(), "¥104.44");
    await frame.getByLabel("参与人数", { exact: true }).fill("0");
    assert.equal(await frame.locator("#answer").textContent(), "人数必须大于零");
    // 隐藏 Electron 不持续绘制：先捕获实际布局，刷新进程外 iframe 的命中区域。
    await shot("intelligent-ui-controls.png");
    await frame.getByRole("button", { name: "恢复示例" }).click();
    await frame.locator("#answer").filter({ hasText: "¥134.29" }).waitFor();
    assert.equal(await frame.locator("#answer").textContent(), "¥134.29");
    await frame.locator("body[data-network=blocked]").waitFor();
    assert.equal(await frame.locator("body").getAttribute("data-storage"), "blocked");
    assert.equal(await frame.locator("body").getAttribute("data-host"), "blocked");
    await frame.getByLabel("参与人数", { exact: true }).fill("10");

    const answer = assistant([{ type: "text", text: "可以直接在上面的界面调整金额和人数。" }]);
    await emit({ type: "message_start", message: answer });
    await emit({ type: "message_end", message: answer });
    await emit({ type: "agent_end", messages: [] });
    await emit({ type: "agent_settled" });
    await page.waitForFunction(() => state.blocks.some((block) => block.isTurnFinal));
    assert.equal(await page.locator("#chat .chat-interactive").count(), 1);
    assert.equal(await page.locator("#chat [data-artifact-open]").count(), 0, "交互回答不能退化成需要点击打开的卡片");
    assert.equal(await page.getByText(INTRO, { exact: true }).isVisible(), true, "UI 前的说明不能被折叠隐藏");
    assert.equal(await page.locator("#chat .chat-interactive").evaluate((el) => el.hidden), false);
    assert.equal(await frame.locator("#answer").textContent(), "¥94.00", "final presentation must not reload the running UI");
    assert.equal(await page.locator("#artifact-dock").evaluate((el) => el.hidden), true);
    const presentation = await page.locator("#chat .av-inline").evaluate((el) => ({ border: getComputedStyle(el).borderWidth, background: getComputedStyle(el).backgroundColor,
      textFont: getComputedStyle(document.querySelector("#chat .msg-assistant .md")).fontFamily,
      textSize: getComputedStyle(document.querySelector("#chat .msg-assistant .md")).fontSize,
      textColor: getComputedStyle(document.querySelector("#chat .msg-assistant .md")).color,
    }));
    const bodyStyle = await frame.locator("body").evaluate((el) => ({ font: getComputedStyle(el).fontFamily, size: getComputedStyle(el).fontSize, color: getComputedStyle(el).color, padding: getComputedStyle(el).padding, background: getComputedStyle(el).backgroundColor }));
    assert.equal(presentation.border, "0px");
    assert.equal(presentation.background, "rgba(0, 0, 0, 0)");
    assert.equal(bodyStyle.padding, "0px");
    assert.equal(bodyStyle.background, "rgba(0, 0, 0, 0)");
    assert.equal(bodyStyle.font, presentation.textFont);
    assert.equal(bodyStyle.size, presentation.textSize);
    assert.equal(bodyStyle.color, presentation.textColor);
    const legacyContainer = await frame.locator("main").evaluate((el) => ({ padding: getComputedStyle(el).padding, maxWidth: getComputedStyle(el).maxWidth, border: getComputedStyle(el).borderWidth, shadow: getComputedStyle(el).boxShadow }));
    assert.deepEqual(legacyContainer, { padding: "0px", maxWidth: "none", border: "0px", shadow: "none" }, "旧演示的居中卡片也应融入正文");
    const headingRect = await frame.getByRole("heading", { name: "聚餐 AA 计算器" }).boundingBox();
    const textRect = await page.locator("#chat .msg-assistant .md").last().boundingBox();
    assert.ok(Math.abs(headingRect.x - textRect.x) < 1, "UI content aligns with ordinary text, not an inset card");
    await page.mouse.move(5, 5);
    await shot("intelligent-ui-inline.png");
    await frame.getByRole("link", { name: "外部链接" }).click();
    await page.getByRole("button", { name: "在浏览器中打开", exact: true }).waitFor();
    await page.getByRole("button", { name: "取消", exact: true }).click();

    const more = page.locator('#chat [data-av-act="menu"]');
    await more.focus();
    await page.keyboard.press("Enter");
    await page.locator('.av-menu [data-act="view-source"]').click();
    await page.locator("#chat .av-code code").filter({ hasText: "账单金额" }).waitFor();
    await more.focus();
    await page.keyboard.press("Enter");
    await page.locator('.av-menu [data-act="view-preview"]').click();
    await frame.locator("body[data-executed=true]").waitFor();
    await frame.locator("body").evaluate((body) => { const tall = document.createElement("div"); tall.id = "tall-fixture"; tall.style.height = "1400px"; body.appendChild(tall); });
    await page.waitForFunction(() => document.querySelector("#chat .av-frame").clientHeight > 1400);
    assert.ok(await frame.locator("body").evaluate(() => document.documentElement.scrollHeight <= innerHeight + 1), "tall content expands the conversation instead of creating an inner scrollbar");
    await frame.locator("#tall-fixture").evaluate((el) => el.remove());
    await page.waitForFunction(() => document.querySelector("#chat .av-frame").clientHeight < 1000);

    const history = [user, introMessage, { role: "toolResult", toolCallId: call.id, toolName: "artifact", details, content: [], timestamp: Date.now() }, answer];
    await page.evaluate((messages) => { buildBlocksFromMessages(messages); rebuildChat(); }, history);
    await frame.locator("body[data-executed=true]").waitFor();
    assert.equal(await page.locator("#chat .chat-interactive").count(), 1);
    assert.equal(await frame.locator("#answer").textContent(), "¥134.29");
    await frame.getByLabel("参与人数", { exact: true }).fill("9");
    await page.setViewportSize({ width: 620, height: 860 });
    await page.evaluate(() => { setSidebarCollapsed(true, false); document.documentElement.dataset.theme = "light"; });
    await frame.locator("body").evaluate(() => new Promise((resolve) => {
      const poll = () => getComputedStyle(document.body).color === "rgb(29, 29, 31)" ? resolve() : setTimeout(poll, 25); poll();
    }));
    assert.equal(await frame.locator("#answer").textContent(), "¥104.44", "切换主题不能重置控件值");
    await page.waitForTimeout(300);
    const rect = await page.locator("#chat .chat-interactive").boundingBox();
    assert.ok(rect.width > 250 && rect.x >= 0 && rect.x + rect.width <= 622);
    await shot("intelligent-ui-narrow.png");

    await emit({ type: "agent_start" });
    await emit({ type: "message_start", message: { ...user, content: "更新这个计算器" } });
    await emit({ type: "tool_execution_start", toolCallId: "bad-update", toolName: "artifact", args: { action: "update", id: created.id, old_str: "missing", new_str: "2" } });
    await emit({ type: "tool_execution_end", toolCallId: "bad-update", toolName: "artifact", isError: true, result: { content: [], details: { error: "old_str 不存在" } } });
    await page.locator("#chat .chat-interactive").last().getByRole("alert").filter({ hasText: "更新失败，显示上一版本" }).waitFor();
    assert.equal(await page.locator("#artifact-dock").evaluate((el) => el.hidden), true);

    await page.evaluate(() => { clearChat(); setStreaming(false); renderEmptyState(); });
    const svg = store.create({ title: "交互图示", type: "svg", content: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 100"><rect width="200" height="100" fill="#28736c"/></svg>' }).artifact;
    await emit({ type: "tool_execution_start", toolCallId: "svg", toolName: "artifact", args: { action: "create", title: "交互图示", type: "svg", content: "<svg>" } });
    await emit({ type: "tool_execution_end", toolCallId: "svg", toolName: "artifact", result: { content: [], details: { action: "create", id: svg.id, title: svg.title, type: "svg", version: 1 } } });
    await page.frameLocator("#chat .av-frame:not(.av-draft-frame)").locator("svg rect").waitFor();
    assert.equal(await page.locator("#artifact-dock").evaluate((el) => el.hidden), true);

    await page.evaluate(() => { clearChat(); renderEmptyState(); });
    assert.equal(await page.locator("#chat .av-frame").count(), 0);
    const doc = store.create({ title: "计划", type: "document", outline: [{ intent: "目标" }] }).artifact;
    await emit({ type: "tool_execution_start", toolCallId: "doc", toolName: "artifact", args: { action: "create", type: "document", title: "计划", outline: [{ intent: "目标" }] } });
    await emit({ type: "tool_execution_end", toolCallId: "doc", toolName: "artifact", result: { content: [], details: { action: "create", id: doc.id, title: "计划", type: "markdown", version: 1 } } });
    await page.locator("#artifact-dock .ad-pending").waitFor();
    assert.equal(await page.locator("#artifact-dock").evaluate((el) => el.hidden), false);
    await page.evaluate(() => ArtifactDock.close({ byUser: true }));
    await emit({ type: "tool_execution_start", toolCallId: "inline-after-close", toolName: "artifact", args });
    await emit({ type: "tool_execution_end", toolCallId: "inline-after-close", toolName: "artifact", result: { content: [], details } });
    await frame.locator("body[data-executed=true]").waitFor();
    assert.equal(await page.locator("#artifact-dock").evaluate((el) => el.hidden), true, "关闭文档面板不能影响下一份 UI 的自动内嵌展示");
    await frame.getByLabel("参与人数", { exact: true }).fill("10");
    assert.equal(await frame.locator("#answer").textContent(), "¥94.00");
    assert.deepEqual(errors, []);
    console.log("Intelligent UI checks passed: frameless text alignment, theme, stable preview window, controls, source menu, full-height flow, sandbox, history and document compatibility");
  } catch (error) {
    await shot("intelligent-ui-failure.png").catch(() => {});
    const frames = await Promise.all(page.frames().map(async (frame) => ({ url: frame.url(), state: await frame.evaluate(() => ({
      answer: document.getElementById("answer")?.textContent, people: document.getElementById("people")?.value,
      reset: String(document.getElementById("reset")?.onclick), height: document.body?.scrollHeight,
    })).catch(() => null) })));
    fs.writeFileSync(path.join(process.env.PI_TEST_ARTIFACT_DIR, "intelligent-ui-failure.json"), JSON.stringify({ errors, message: error.message, frames }, null, 2));
    throw error;
  } finally {
    await browser.close();
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
