"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { chromium } = require("playwright-core");

async function savePreview(page) {
  const dir = process.env.PI_TEST_ARTIFACT_DIR;
  await page.screenshot({ path: path.join(dir, "sqlserver-source.png") });
  const html = await page.locator(".db-dialog-overlay").evaluate((element) => element.outerHTML);
  const styles = ["styles.css", "styles-db.css"].map((file) => `<link rel="stylesheet" href="${pathToFileURL(path.join(__dirname, "../src/renderer", file)).href}">`).join("");
  fs.writeFileSync(path.join(dir, "sqlserver-source.html"), `<!doctype html><html lang="zh-CN"><meta charset="UTF-8">${styles}<body><div id="db-panel">${html}</div></body></html>`);
}

async function checkDialog(page) {
  await page.evaluate(() => { closeAboutDialog(); WorkspaceTabs.togglePanel("db"); });
  await page.locator('#db-panel [data-action="new-source"]').click();
  await page.locator('.db-newsrc-item[data-type="mssql"]').click();
  const dialog = page.locator(".db-dialog");
  assert.equal(await dialog.locator('[data-field="port"]').inputValue(), "1433");
  assert.equal(await dialog.locator('[data-field="ssl.enabled"]').isChecked(), true);
  assert.equal(await dialog.locator('[data-field="trustServerCertificate"]').isChecked(), false);
  await dialog.locator('[data-field="name"]').fill("SQL Server test");
  await dialog.locator('[data-field="database"]').fill("sales");
  await dialog.locator('[data-field="user"]').fill("reader");
  await dialog.locator('[data-field="trustServerCertificate"]').check();
  await dialog.locator('[data-action="test-connection"]').click();
  await dialog.locator('.db-test-result [data-driver="mssql"]').waitFor();
  await dialog.locator('[data-action="save-source"]').click();
  await dialog.waitFor({ state: "detached" });
  const source = await page.evaluate(async () => (await window.__dbPanelCtx.api.dbListSources()).sources.find((item) => item.name === "SQL Server test"));
  assert.equal(source.type, "mssql");
  assert.equal(source.port, 1433);
  assert.equal(source.database, "sales");
  assert.equal(source.ssl.enabled, true);
  assert.equal(source.trustServerCertificate, true);
  const row = page.locator(`.dbt-node[data-kind="source"][data-source="${source.id}"]`);
  await row.click({ button: "right" });
  await page.locator('.db-ctx-wrap [data-ctx="edit"]').click();
  assert.equal(await dialog.locator('[data-field="trustServerCertificate"]').isChecked(), true);
  assert.equal(await dialog.locator('[data-field="database"]').inputValue(), "sales");
  await savePreview(page);
  await dialog.getByRole("button", { name: "取消", exact: true }).click();
  await row.hover();
  await row.locator('[data-action="new-console"]').click();
  await page.locator('.dbc-dialect').filter({ hasText: "SQL Server" }).waitFor();
  assert.equal(await page.locator('[data-caction="tx-begin"]').isEnabled(), true);
  await page.evaluate((id) => window.__dbPanelCtx.api.dbDeleteSource(id), source.id);
}

async function main() {
  assert.ok(process.env.CDP_PORT && process.env.PI_TEST_ROOT && process.env.PI_TEST_ARTIFACT_DIR, "Use isolated test_run");
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${process.env.CDP_PORT}`);
  try {
    const page = browser.contexts()[0].pages().find((item) => item.url().includes("index.html"));
    assert.ok(page);
    await page.waitForFunction(() => window.WorkspaceTabs && document.getElementById("boot-screen").classList.contains("hidden"), null, { timeout: 60000 });
    await page.addLocatorHandler(page.locator("#about-overlay:not(.hidden)"), () => page.evaluate(() => closeAboutDialog()));
    await checkDialog(page);
    console.log("SQL Server 界面：创建、默认 TLS、缺驱动提示、保存、编辑回显、控制台与事务按钮验证通过；证据目录：" + process.env.PI_TEST_ARTIFACT_DIR);
  } finally { await browser.close(); }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
