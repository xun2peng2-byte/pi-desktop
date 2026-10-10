"use strict";

// test_run(ui=true)：智能界面（```dil）端到端检查——流式编译渲染、沙箱隔离、控件往返、
// GenUI.sendMessage、状态落盘与重建后恢复、主题跟随。数据与截图均位于本任务的隔离目录。
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { chromium } = require("playwright-core");
const { GENUI_EXAMPLE } = require("../src/main/genui/guidance");

const INTRO = "下面这个界面可以直接调整方案和席位，合计会实时变化：";
const OUTRO = "年付相当于少付两个月。";
const ANSWER = `${INTRO}\n\n\`\`\`dil\n${GENUI_EXAMPLE}\n\`\`\`\n\n${OUTRO}`;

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
  const emit = (event) => page.evaluate((event) => handleEvent(event), event);
  const ts = Date.now();
  const total = () => page.locator('#chat .genui-view [data-d-component="title"].dil-title-xl').textContent();
  try {
    await page.waitForFunction(() => typeof GenUI !== "undefined" && document.getElementById("boot-screen").classList.contains("hidden"), null, { timeout: 60000 });
    await page.setViewportSize({ width: 1120, height: 900 });
    await page.locator("#release-notes-close").waitFor({ state: "visible" });
    await page.evaluate((cwd) => {
      document.getElementById("release-notes-close")?.click();
      state.cwd = cwd;
      state.activeFile = `${cwd}/genui-fixture.jsonl`;
      clearChat();
      WorkspaceTabs.activateCurrentSession();
      window.__sent = [];
      window.sendTextPrompt = async (text) => { window.__sent.push(text); return true; };
    }, process.env.PI_TEST_ROOT);

    const user = { role: "user", content: "帮我估算团队订阅成本", timestamp: ts - 1 };
    await emit({ type: "agent_start" });
    await emit({ type: "message_start", message: user });
    await emit({ type: "message_start", message: { role: "assistant", content: [], timestamp: ts } });
    await emit({ type: "message_update", assistantMessageEvent: { type: "text_start", contentIndex: 0 } });
    // 流式：源码分段到达，界面在同一个沙箱里逐步成形
    const cut = ANSWER.indexOf("<segmented-control");
    await emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: ANSWER.slice(0, cut) } });
    await page.locator('#chat .genui-view [data-d-component="title"]').filter({ hasText: "团队订阅成本" }).waitFor({ timeout: 15000 });
    assert.equal(await page.locator("#chat .genui-block.genui-streaming").count(), 1);
    assert.equal(await page.getByText(INTRO, { exact: true }).isVisible(), true);
    assert.equal(await page.locator("#chat pre.code-block").count(), 0, "```dil 不能显示成代码块");
    await page.locator("#chat .genui-view").evaluate((el) => { el.__identity = "same"; });
    await shot("genui-streaming.png");
    const rest = ANSWER.slice(cut);
    for (let i = 0; i < rest.length; i += 180) {
      await emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: rest.slice(i, i + 180) } });
    }
    const final = { role: "assistant", content: [{ type: "text", text: ANSWER }], stopReason: "stop", timestamp: ts };
    await emit({ type: "message_end", message: final });
    await emit({ type: "agent_end", messages: [] });
    await emit({ type: "agent_settled" });
    await page.locator("#chat .genui-view").filter({ hasText: "$12,000" }).waitFor({ timeout: 15000 });
    assert.equal(await page.locator("#chat .genui-view").evaluate((el) => el.__identity), "same", "流式更新不能重建界面");
    assert.equal(await page.locator("#chat .genui-block.genui-streaming").count(), 0);
    assert.equal(await page.getByText(OUTRO, { exact: true }).isVisible(), true);
    assert.equal(await page.locator("#chat .genui-status:not([hidden])").count(), 0);
    assert.equal(await page.locator('#chat .genui-view [data-d-component="chart"] rect.dil-chart-bar').count(), 2);
    const preview = await page.evaluate(() => lastAssistantPreview());
    assert.ok(preview.includes("［交互界面：团队订阅成本］") && !preview.includes("{@body"), "完成通知不显示 DIL 源码");

    // 沙箱：opaque origin、禁网、拿不到宿主
    const sandbox = page.locator("iframe.genui-sandbox-frame");
    assert.equal(await sandbox.count(), 1);
    assert.equal(await sandbox.getAttribute("sandbox"), "allow-scripts");
    assert.equal(await sandbox.getAttribute("src"), "pi-genui://runner/");
    const runner = page.frames().find((frame) => frame.url().startsWith("pi-genui://runner"));
    assert.ok(runner, "runner frame loaded");
    const probe = await runner.evaluate(async () => {
      let network = "allowed";
      try { await fetch("https://example.invalid/"); } catch { network = "blocked"; }
      let host = "allowed";
      try { void window.parent.document.title; } catch { host = "blocked"; }
      let storage = "allowed";
      try { localStorage.setItem("x", "1"); } catch { storage = "blocked"; }
      return { network, host, storage, origin: String(window.origin) };
    });
    assert.deepEqual(probe, { network: "blocked", host: "blocked", storage: "blocked", origin: "null" });

    // 控件往返：滑块（键盘）、分段控件、复选框
    const slider = page.locator('#chat .genui-view [data-d-component="slider"] input[type=range]');
    await slider.focus();
    for (let i = 0; i < 5; i++) await page.keyboard.press("ArrowRight");
    await page.locator("#chat .genui-view").filter({ hasText: "$24,000" }).waitFor();
    await page.locator('#chat .genui-view .dil-segmented-item').filter({ hasText: "Plus" }).click();
    await page.locator("#chat .genui-view").filter({ hasText: "$2,400" }).waitFor();
    await page.locator('#chat .genui-view [data-d-component="checkbox"]').click();
    await page.locator("#chat .genui-view").filter({ hasText: "$2,000" }).waitFor();
    assert.equal(await total(), "$2,000");
    // 隐藏窗口里过渡动画推进得慢：等选中态背景落到应用强调色
    await page.waitForFunction(() => {
      const el = document.querySelector('#chat .genui-view [data-d-component="checkbox"]');
      const probe = document.createElement("span");
      probe.style.background = "var(--accent)";
      el.appendChild(probe);
      const accent = getComputedStyle(probe).backgroundColor;
      probe.remove();
      return el.classList.contains("dil-checked") && getComputedStyle(el.querySelector(".dil-checkbox-box")).backgroundColor === accent;
    }, null, { timeout: 5000 });
    assert.equal(await page.locator('#chat .genui-view [data-d-component="badge"]').textContent(), "年付省 2 个月");
    await page.mouse.move(5, 5);
    await shot("genui-interactive-dark.png");

    // GenUI.sendMessage：只在用户点击时以用户身份发送
    await page.locator('#chat .genui-view [data-d-component="button"]').filter({ hasText: "用这个方案写申请邮件" }).click();
    await page.waitForFunction(() => window.__sent.length === 1);
    assert.deepEqual(await page.evaluate(() => window.__sent), ["按 10 个席位、年付帮我写一封采购申请邮件"]);

    // 状态落盘，并在重建对话（切换会话后回来）时恢复
    await page.waitForFunction(async () => {
      const res = await window.piDesktop.genuiStateList(state.activeFile);
      const view = res && res.views && Object.values(res.views)[0];
      return !!view && view.state.plan === "plus" && view.state.seats === 10 && view.state.yearly === true;
    }, null, { timeout: 5000 });
    const history = [user, final];
    await page.evaluate((messages) => { buildBlocksFromMessages(messages); rebuildChat(); }, history);
    await page.locator("#chat .genui-view").filter({ hasText: "$2,000" }).waitFor({ timeout: 15000 });
    assert.equal(await page.locator('#chat .genui-view .dil-segmented-item.dil-active').textContent(), "Plus");
    assert.equal(await page.evaluate(() => GenUI.viewCount), 1, "重建后旧 Worker 已释放");

    // 查看源码与恢复初始状态
    await page.locator("#chat .genui-block").hover();
    await page.locator('#chat [data-genui-action="source"]').click();
    await page.locator("#chat .genui-source code").filter({ hasText: "DIL.useState(\"pro\")" }).waitFor();
    await page.locator('#chat [data-genui-action="source"]').click();
    await page.locator('#chat [data-genui-action="reset"]').click();
    await page.locator("#chat .genui-view").filter({ hasText: "$12,000" }).waitFor();

    // 主题跟随：浅色主题下组件取应用的主题变量
    await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
    // 正文颜色有过渡动画：等两者都落到浅色主题的文字色
    await page.waitForFunction(() => {
      const title = document.querySelector("#chat .genui-view .dil-title-xl");
      const text = document.querySelector("#chat .msg-assistant .md");
      return getComputedStyle(title).color === "rgb(29, 29, 31)" && getComputedStyle(text).color === "rgb(29, 29, 31)";
    }, null, { timeout: 5000 });
    assert.equal(await page.locator("#chat .genui-view .dil-title-xl").evaluate((el) =>
      getComputedStyle(el).fontFamily === getComputedStyle(document.querySelector("#chat .msg-assistant .md")).fontFamily), true);
    const chart = await page.locator("#chat .genui-view .dil-chart-svg").boundingBox();
    assert.ok(chart.width > 300 && chart.height > 200, "图表按容器宽度绘制，不受全局 svg 图标尺寸影响");
    await page.setViewportSize({ width: 640, height: 900 });
    await page.waitForTimeout(250);
    const rect = await page.locator("#chat .genui-block").boundingBox();
    assert.ok(rect.x >= 0 && rect.x + rect.width <= 642, "窄窗口下不溢出");
    await page.mouse.move(5, 5);
    await shot("genui-light-narrow.png");

    // 普通回答不受影响；会话清空后 Worker 全部释放
    await page.evaluate(() => { clearChat(); renderEmptyState(); });
    assert.equal(await page.evaluate(() => GenUI.viewCount), 0);
    assert.deepEqual(errors, []);
    console.log("GenUI checks passed: streaming render, sandbox isolation, controls, sendMessage, persistence, restore, reset, theme");
  } catch (error) {
    await shot("genui-failure.png").catch(() => {});
    const html = await page.locator("#chat").innerHTML().catch(() => "");
    fs.writeFileSync(path.join(process.env.PI_TEST_ARTIFACT_DIR, "genui-failure.json"), JSON.stringify({ errors, message: error.message, html: html.slice(0, 20000) }, null, 2));
    throw error;
  } finally {
    await browser.close();
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
