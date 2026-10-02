// test_run(ui=true): 标题栏入口、真实点击/快捷键、拖拽持久化及隔离截图。
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { chromium } = require("playwright-core");

const PORT = process.env.CDP_PORT;
const ARTIFACT_DIR = process.env.PI_TEST_ARTIFACT_DIR;
const TIMEOUT_MS = 15000;
const DEFAULT_WIDTH = 280;
const RESIZE_DELTA = 80;
const COMPACT_VIEWPORT = { width: 460, height: 740 };
const MOD = process.platform === "darwin" ? "Meta" : "Control"; // 主修饰键：macOS ⌘，其他 Ctrl

async function screenshot(page, name) {
  await page.screenshot({ path: path.join(ARTIFACT_DIR, `${name}.png`), scale: "css" });
}

async function settle(page) {
  await page.waitForFunction(() => !document.getElementById("sidebar").getAnimations().length
    && !document.getElementById("btn-sidebar").getAnimations().length);
}

async function checkState(page, collapsed) {
  await settle(page);
  const actual = await page.evaluate(() => ({
    width: document.getElementById("sidebar").getBoundingClientRect().width,
    borderWidth: parseFloat(getComputedStyle(document.getElementById("sidebar")).borderRightWidth),
    collapsed: document.getElementById("sidebar").classList.contains("collapsed"),
    expanded: document.getElementById("btn-sidebar").getAttribute("aria-expanded"),
    label: document.getElementById("btn-sidebar").getAttribute("aria-label"),
    saved: localStorage.getItem("piDesktop.sidebarCollapsed"),
  }));
  assert.equal(actual.collapsed, collapsed);
  assert.equal(actual.width <= actual.borderWidth, collapsed, JSON.stringify(actual));
  assert.equal(actual.expanded, String(!collapsed));
  assert.equal(actual.label, collapsed ? "展开侧边栏" : "折叠侧边栏");
  assert.equal(actual.saved, collapsed ? "1" : "0");
  assert.ok(await page.locator("#btn-sidebar").isVisible());
}

async function prepare(page) {
  page.setDefaultTimeout(TIMEOUT_MS);
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.locator("#boot-screen").waitFor({ state: "hidden" });
  await page.locator("#release-notes-close").click();
  await page.locator("#about-overlay").waitFor({ state: "hidden" });
  await page.emulateMedia({ reducedMotion: "no-preference" });
}

async function checkPlacementAndToggle(page) {
  const button = page.locator("#btn-sidebar");
  assert.equal(await button.count(), 1);
  const layout = await button.evaluate((element) => ({
    parent: element.parentElement.id,
    first: element.parentElement.firstElementChild === element,
    region: getComputedStyle(element).getPropertyValue("-webkit-app-region"),
    controls: element.getAttribute("aria-controls"),
    dragRegion: getComputedStyle(document.getElementById("titlebar-drag")).getPropertyValue("-webkit-app-region"),
  }));
  assert.deepEqual(layout, { parent: "titlebar", first: true, region: "no-drag", controls: "sidebar", dragRegion: "drag" });
  const original = await button.boundingBox();
  const titlebar = await page.locator("#titlebar").boundingBox();
  // macOS 左侧为系统红黄绿按钮预留约 70px，按钮紧随其后
  const leftLimit = process.platform === "darwin" ? titlebar.height + 80 : titlebar.height;
  assert.ok(original.x < leftLimit && original.y >= 0 && original.y + original.height <= titlebar.height, JSON.stringify(original));
  for (const theme of ["dark", "light"]) {
    await page.evaluate((value) => { document.documentElement.dataset.theme = value; }, theme);
    await button.click();
    await checkState(page, true);
    assert.deepEqual(await button.boundingBox(), original, "收起后入口不能移动");
    await screenshot(page, `sidebar-${theme}-collapsed`);
    await page.keyboard.press(`${MOD}+b`);
    await checkState(page, false);
    await button.hover();
    await page.locator(".pi-tooltip").waitFor({ state: "visible" });
    await screenshot(page, `sidebar-${theme}-expanded`);
  }
  await button.focus();
  await page.keyboard.press("Space");
  await checkState(page, true);
  await page.keyboard.press("Enter");
  await checkState(page, false);
  console.log("✓ 标题栏最左侧常驻、独立拖拽区域、鼠标/键盘切换及深浅主题");
}

async function checkResizeAndPersistence(page) {
  const handle = await page.locator("#sidebar-resizer").boundingBox();
  const x = handle.x + handle.width / 2;
  const y = handle.y + handle.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + RESIZE_DELTA, y);
  await page.mouse.up();
  await settle(page);
  assert.equal((await page.locator("#sidebar").boundingBox()).width, DEFAULT_WIDTH + RESIZE_DELTA);
  assert.equal(await page.evaluate(() => Number(localStorage.getItem("piDesktop.sidebarWidth"))), DEFAULT_WIDTH + RESIZE_DELTA);
  await page.locator("#btn-sidebar").click();
  await checkState(page, true);
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.locator("#boot-screen").waitFor({ state: "hidden" });
  await checkState(page, true);
  await page.locator("#btn-sidebar").click();
  await checkState(page, false);
  assert.equal((await page.locator("#sidebar").boundingBox()).width, DEFAULT_WIDTH + RESIZE_DELTA);
  await page.locator("#sidebar-resizer").dblclick();
  await settle(page);
  assert.equal((await page.locator("#sidebar").boundingBox()).width, DEFAULT_WIDTH);
  console.log("✓ 真实拖拽、双击重置及重载后的宽度/折叠状态恢复");
}

async function checkOtherViews(page) {
  const original = await page.locator("#btn-sidebar").boundingBox();
  await page.evaluate(() => WorkspaceTabs.togglePanel("db"));
  await page.locator("#db-panel").waitFor({ state: "visible" });
  assert.ok(!(await page.locator("#session-view").isVisible()));
  await page.locator("#btn-sidebar").click();
  await checkState(page, true);
  assert.deepEqual(await page.locator("#btn-sidebar").boundingBox(), original);
  await screenshot(page, "sidebar-database");
  await page.locator("#btn-sidebar").click();
  await checkState(page, false);
  await page.evaluate(() => WorkspaceTabs.togglePanel("db"));
  await page.locator("#session-view").waitFor({ state: "visible" });
  await page.setViewportSize(COMPACT_VIEWPORT);
  await page.locator("#btn-sidebar").click();
  await checkState(page, true);
  assert.deepEqual(await page.locator("#btn-sidebar").boundingBox(), original);
  await screenshot(page, "sidebar-compact");
  await page.locator("#btn-sidebar").click();
  await checkState(page, false);
  await page.evaluate(() => { document.documentElement.dataset.immersive = "true"; });
  assert.ok(!(await page.locator("#btn-sidebar").isVisible()), "沉浸模式不应留下无效入口");
  await page.evaluate(() => { delete document.documentElement.dataset.immersive; });
  console.log("✓ 非会话页面与窄窗口入口可用，沉浸模式保持原有隐藏行为");
}

async function main() {
  assert.ok(PORT && ARTIFACT_DIR, "请通过 test_run(ui=true) 运行");
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
  const page = browser.contexts().flatMap((context) => context.pages()).find((item) => item.url().includes("index.html"));
  assert.ok(page, "找不到 PI Desktop 页面");
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  try {
    await prepare(page);
    await checkPlacementAndToggle(page);
    await checkResizeAndPersistence(page);
    await checkOtherViews(page);
    assert.deepEqual(errors, []);
    console.log("侧边栏检查全部通过");
  } catch (error) {
    await screenshot(page, "sidebar-failure");
    fs.writeFileSync(path.join(ARTIFACT_DIR, "sidebar-errors.json"), JSON.stringify({ error: error.stack, errors }, null, 2));
    throw error;
  } finally {
    await browser.close();
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
