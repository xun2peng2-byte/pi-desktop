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
    const opened = browser.contexts()[0].waitForEvent("page", { timeout: 30000 });
    await page.locator("#dev-workbench-button").click();
    const workbench = await opened;
    await workbench.waitForURL(/\/devtools\/window\.html/, { timeout: 30000 });
    await workbench.locator("#dw-root").filter({ hasText: "pi-desktop" }).waitFor();
    assert.equal(await workbench.locator("#dw-error-box").isVisible(), false);
    await workbench.locator('[data-view="seep"]').click();
    assert.equal(await workbench.locator("#dw-seep-tools-page").isVisible(), true);
    await workbench.locator("#dw-seep-settings-open").click();
    assert.match(await workbench.locator("#dw-settings").innerText(), /Seep-Reverse-Lab/);
    await workbench.keyboard.press("Escape");
    fs.writeFileSync(path.join(process.env.PI_TEST_ARTIFACT_DIR, "seep-dom.html"), await workbench.locator("#dev-workbench").evaluate((el) => el.outerHTML));
    await workbench.locator('[data-view="research"]').click();
    assert.match(await workbench.locator('[data-page="research"]').innerText(), /SHA-256/);
    fs.writeFileSync(path.join(process.env.PI_TEST_ARTIFACT_DIR, "research-dom.html"), await workbench.locator("#dev-workbench").evaluate((el) => el.outerHTML));
    await workbench.locator('[data-view="pipeline"]').click();
    // Real IPC checks-only plan: no model call, writes, native approval or packaging.
    await workbench.locator("#dw-pack").uncheck();
    await workbench.locator("#dw-checks").click();
    await workbench.locator("#dw-run-state").filter({ hasText: "等待批准" }).waitFor();
    assert.equal(await workbench.locator("#dw-approve").isVisible(), true);
    assert.match(await workbench.locator("#dw-output").innerText(), /待执行/);
    fs.writeFileSync(path.join(process.env.PI_TEST_ARTIFACT_DIR, "pipeline-dom.html"), await workbench.locator("#dev-workbench").evaluate((el) => el.outerHTML));
    await workbench.locator("#dw-cancel").click();
    await workbench.locator("#dw-run-state").filter({ hasText: "已取消" }).waitFor();
    await workbench.evaluate(() => window.close());
    const reopening = browser.contexts()[0].waitForEvent("page", { timeout: 30000 });
    await page.locator("#dev-workbench-button").click();
    const reopened = await reopening;
    await reopened.waitForURL(/\/devtools\/window\.html/, { timeout: 30000 });
    await reopened.locator("#dw-run-state").filter({ hasText: "已取消" }).waitFor();
    await reopened.setViewportSize({ width: 1000, height: 720 });
    assert.equal(await reopened.locator("#dev-workbench").evaluate((el) => el.scrollWidth > el.clientWidth + 1), false);
    assert.equal(await reopened.locator("#dev-workbench").evaluate((el) => el.scrollHeight > el.clientHeight + 1), false, "只有内容区滚动，外层不得出现第二条滚动条");
    // Hidden Windows Electron has no guaranteed compositor frame. Keep real IPC
    // assertions here; the same panel assets get a browser-preview visual check.
    const status = await reopened.evaluate(() => window.piDevtools.request("status"));
    const run = await reopened.evaluate((id) => window.piDevtools.request("run", id), status.runs[0].id);
    const script = pathToFileURL(path.resolve(__dirname, "../devtools/panel.js")).href;
    const data = JSON.stringify({ status, run }).replace(/</g, "\\u003c");
    const style = pathToFileURL(path.resolve(__dirname, "../devtools/panel.css")).href;
    const preview = fs.readFileSync(path.resolve(__dirname, "../devtools/window.html"), "utf8")
      .replace('href="panel.css"', `href="${style}"`)
      .replace('src="../src/renderer/markdown.js"', `src="${pathToFileURL(path.resolve(__dirname, "../src/renderer/markdown.js")).href}"`)
      .replace('<script src="panel.js"></script>', `<script>const fixture=${data};window.piDevtools={request:async(action)=>action==='status'?fixture.status:fixture.run,subscribe:()=>()=>{}};</script><script src="${script}"></script>`);
    fs.writeFileSync(path.join(process.env.PI_TEST_ARTIFACT_DIR, "preview.html"), preview);
    fs.writeFileSync(path.join(process.env.PI_TEST_ARTIFACT_DIR, "workbench-result.json"), JSON.stringify({ devEntry: true, readOnlyPlan: true, cancellation: true, modelInvoked: false }, null, 2));
    console.log("独立工作台入口、真实 IPC、只读提案、取消、记录恢复、窄屏布局通过；未调用模型");
  } finally { await browser.close(); }
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
