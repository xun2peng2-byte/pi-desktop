"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { chromium } = require("playwright-core");

async function main() {
  if (!process.env.CDP_PORT || !process.env.PI_TEST_ARTIFACT_DIR) throw new Error("必须由隔离 UI 测试运行");
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${process.env.CDP_PORT}`);
  try {
    const page = browser.contexts()[0].pages().find((p) => p.url().includes("src/renderer/index.html"));
    assert.ok(page);
    await page.waitForFunction(() => !!window.piDesktop, { timeout: 60000 });
    if (!process.argv.includes("--workbench")) {
      assert.equal(await page.evaluate(() => typeof window.piDevtools), "undefined");
      assert.equal(await page.locator("#dev-workbench-button").count(), 0);
      console.log("普通启动无开发入口与桥接");
      return;
    }
    await page.locator("#dev-workbench-button").waitFor({ state: "visible", timeout: 60000 });
    // A fresh isolated profile opens the release notes on first boot.
    await page.locator("#release-notes-close").waitFor({ state: "visible", timeout: 15000 });
    await page.locator("#release-notes-close").click();
    await page.locator("#dev-workbench-button").click();
    await page.locator("#dw-root").filter({ hasText: "固定工作区" }).waitFor();
    assert.equal(await page.locator("#dw-error").isVisible(), false);
    await page.locator('[data-view="research"]').click();
    assert.match(await page.locator('[data-page="research"]').innerText(), /未接入/);
    fs.writeFileSync(path.join(process.env.PI_TEST_ARTIFACT_DIR, "research-dom.html"), await page.locator("#dev-workbench").evaluate((el) => el.outerHTML));
    await page.locator('[data-view="pipeline"]').click();
    // Real IPC checks-only plan: no model call, writes, native approval or packaging.
    await page.locator("#dw-pack").uncheck();
    await page.locator("#dw-checks").click();
    await page.locator("#dw-run-state").filter({ hasText: "等待批准" }).waitFor();
    assert.equal(await page.locator("#dw-approve").isVisible(), true);
    assert.match(await page.locator("#dw-output").innerText(), /待执行/);
    fs.writeFileSync(path.join(process.env.PI_TEST_ARTIFACT_DIR, "pipeline-dom.html"), await page.locator("#dev-workbench").evaluate((el) => el.outerHTML));
    await page.locator("#dw-cancel").click();
    await page.locator("#dw-run-state").filter({ hasText: "已取消" }).waitFor();
    await page.locator("#dw-close").click();
    await page.locator("#dev-workbench-button").click();
    await page.locator("#dw-run-state").filter({ hasText: "已取消" }).waitFor();
    await page.setViewportSize({ width: 1000, height: 720 });
    assert.equal(await page.locator("#dev-workbench").evaluate((el) => el.scrollWidth > el.clientWidth + 1), false);
    assert.equal(await page.locator("#dev-workbench").evaluate((el) => el.scrollHeight > el.clientHeight + 1), false, "只有内容区滚动，外层不得出现第二条滚动条");
    // Hidden Windows Electron has no guaranteed compositor frame. Keep real IPC
    // assertions here; the same panel assets get a browser-preview visual check.
    const status = await page.evaluate(() => window.piDevtools.request("status"));
    const run = await page.evaluate((id) => window.piDevtools.request("run", id), status.runs[0].id);
    const script = pathToFileURL(path.resolve(__dirname, "../devtools/panel.js")).href;
    const data = JSON.stringify({ status, run }).replace(/</g, "\\u003c");
    fs.writeFileSync(path.join(process.env.PI_TEST_ARTIFACT_DIR, "preview.html"), `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>工作台 UI 测试预览（不执行任务）</title><body style="background:#10151e"><div class="wtabs-right"></div><script>const fixture=${data};window.piDevtools={request:async(action)=>action==='status'?fixture.status:fixture.run,subscribe:()=>()=>{}};</script><script src="${script}"></script><script>document.getElementById('dev-workbench-button').click();</script></body></html>`);
    fs.writeFileSync(path.join(process.env.PI_TEST_ARTIFACT_DIR, "workbench-result.json"), JSON.stringify({ devEntry: true, readOnlyPlan: true, cancellation: true, modelInvoked: false }, null, 2));
    console.log("独立工作台入口、真实 IPC、只读提案、取消、记录恢复、窄屏布局通过；未调用模型");
  } finally { await browser.close(); }
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
