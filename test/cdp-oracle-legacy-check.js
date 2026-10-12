"use strict";

// Run with test_run(ui=true); no real database or Oracle Client is required.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { chromium } = require("playwright-core");

async function main() {
  assert.ok(process.env.CDP_PORT && process.env.PI_TEST_ROOT && process.env.PI_TEST_ARTIFACT_DIR, "Use isolated test_run");
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${process.env.CDP_PORT}`);
  try {
    const page = browser.contexts()[0].pages().find((p) => p.url().includes("index.html"));
    assert.ok(page);
    await page.waitForFunction(() => window.WorkspaceTabs && document.getElementById("boot-screen").classList.contains("hidden"), null, { timeout: 60000 });
    await page.addLocatorHandler(page.locator("#about-overlay:not(.hidden)"), () => page.evaluate(() => closeAboutDialog()));
    await page.evaluate(() => { closeAboutDialog(); WorkspaceTabs.togglePanel("db"); });
    await page.locator('#db-panel [data-action="new-source"]').click();
    await page.locator('.db-newsrc-item[data-type="oracle"]').click();
    const dialog = page.locator(".db-dialog");
    await dialog.locator('[data-field="name"]').fill("Oracle legacy test");
    assert.equal(await dialog.locator('[data-field="oracleAutoLegacy"]').isChecked(), true);
    assert.equal(await dialog.locator(".db-oracle-client-body").isVisible(), false);
    await dialog.locator('[data-field="oracleThick"]').check();
    assert.equal(await dialog.locator(".db-oracle-client-body").isVisible(), true);
    await dialog.locator('[data-field="oracleClientDir"]').fill("C:\\oracle\\instantclient_19_27");
    await dialog.locator('[data-action="save-source"]').click();
    await dialog.waitFor({ state: "detached" });
    const saved = await page.evaluate(async () => (await window.__dbPanelCtx.api.dbListSources()).sources.find((s) => s.name === "Oracle legacy test"));
    assert.equal(saved.oracleThick, true);
    assert.equal(saved.oracleAutoLegacy, true);
    assert.equal(saved.oracleClientDir, "C:\\oracle\\instantclient_19_27");
    const row = page.locator(`.dbt-node[data-kind="source"][data-source="${saved.id}"]`);
    await row.click({ button: "right" });
    await page.locator('.db-ctx-wrap [data-ctx="edit"]').click();
    assert.equal(await dialog.locator('[data-field="oracleThick"]').isChecked(), true);
    assert.equal(await dialog.locator('[data-field="oracleClientDir"]').inputValue(), saved.oracleClientDir);
    const dir = process.env.PI_TEST_ARTIFACT_DIR;
    await page.screenshot({ path: path.join(dir, "oracle-legacy.png") });
    const html = await page.locator(".db-dialog-overlay").evaluate((el) => el.outerHTML);
    const styles = ["styles.css", "styles-db.css"].map((file) => `<link rel="stylesheet" href="${pathToFileURL(path.join(__dirname, "..", "src", "renderer", file)).href}">`).join("");
    fs.writeFileSync(path.join(dir, "oracle-legacy.html"), `<!doctype html><html lang="zh-CN"><meta charset="UTF-8">${styles}<body><div id="db-panel">${html}</div></body></html>`);
    await dialog.locator('[data-field="oracleThick"]').uncheck();
    await dialog.locator('[data-field="oracleAutoLegacy"]').uncheck();
    await dialog.locator('[data-action="save-source"]').click();
    await dialog.waitFor({ state: "detached" });
    const disabled = await page.evaluate(async (id) => (await window.__dbPanelCtx.api.dbListSources()).sources.find((s) => s.id === id), saved.id);
    assert.equal(disabled.oracleThick, false);
    assert.equal(disabled.oracleAutoLegacy, false);
    await page.evaluate((id) => window.__dbPanelCtx.api.dbDeleteSource(id), saved.id);
    console.log("Oracle 兼容配置：显隐、保存、编辑回显、关闭兼容模式均通过；截图与预览位于 " + dir);
  } finally {
    await browser.close();
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
