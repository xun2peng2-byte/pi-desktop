// test_run(ui=true): real PTY, native transitions and isolated screenshots.
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { chromium } = require("playwright-core");

const PORT = process.env.CDP_PORT;
const ARTIFACT_DIR = process.env.PI_TEST_ARTIFACT_DIR;
const TIMEOUT_MS = 15000;
const RESIZE_DELTA = 70;
const OUTPUT_MARKER = "PI_TERMINAL_OK";
const panelSelector = "#terminal-panel";
const activeInput = ".terminal-instance:not([hidden]) .xterm-helper-textarea";

async function settle(page) {
  await page.waitForFunction(() => !document.getElementById("terminal-panel").getAnimations({ subtree: true })
    .some((animation) => animation instanceof CSSTransition));
}

async function panelState(page) {
  return page.locator(panelSelector).evaluate((root) => ({
    height: root.getBoundingClientRect().height,
    display: getComputedStyle(root).display,
    inert: root.inert,
    minimized: root.classList.contains("minimized"),
    maximized: root.classList.contains("maximized"),
    stageInert: document.getElementById("terminal-stage").inert,
    tabs: root.querySelectorAll(".terminal-tab").length,
  }));
}

async function screenshot(page, name) {
  await page.screenshot({ path: path.join(ARTIFACT_DIR, `${name}.png`), scale: "css" });
}

async function prepare(page) {
  page.setDefaultTimeout(TIMEOUT_MS);
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => document.getElementById("boot-screen")?.classList.contains("hidden"));
  await page.locator("#release-notes-close").click();
  await page.locator("#about-overlay").waitFor({ state: "hidden" });
  await page.emulateMedia({ reducedMotion: "no-preference" });
}

async function checkTerminal(page) {
  await page.locator("#btn-terminal").click();
  await page.locator(activeInput).waitFor({ state: "attached" });
  await settle(page);
  assert.equal(await page.locator("#btn-terminal").getAttribute("aria-expanded"), "true");
  assert.equal((await panelState(page)).inert, false);
  const label = await page.locator(".terminal-tab-label").textContent();
  assert.match(label, /PowerShell|Command Prompt|bash|zsh/);
  await page.waitForFunction(() => document.activeElement?.classList.contains("xterm-helper-textarea"));
  await page.keyboard.type(`echo ${OUTPUT_MARKER}`);
  await page.keyboard.press("Enter");
  await page.waitForFunction((marker) => [...document.querySelectorAll(".terminal-instance:not([hidden]) .xterm-rows > div")]
    .some((row) => row.textContent.trim() === marker), OUTPUT_MARKER);
  console.log("✓ 首次懒加载、自动聚焦及真实 PTY 命令输出");
}

async function checkAppearance(page) {
  for (const theme of ["dark", "light"]) {
    await page.evaluate((value) => { document.documentElement.dataset.theme = value; }, theme);
    await settle(page);
    const style = await page.locator(panelSelector).evaluate((root) => {
      const head = getComputedStyle(root.querySelector(".terminal-panel-head"));
      const tab = getComputedStyle(root.querySelector(".terminal-tab.active"));
      return { border: head.borderBottomWidth, radius: tab.borderRadius, underline: tab.borderBottomWidth,
        background: getComputedStyle(root).backgroundColor,
        viewport: getComputedStyle(root.querySelector(".xterm-viewport")).backgroundColor };
    });
    assert.equal(style.border, "0px");
    assert.equal(style.underline, "0px");
    assert.equal(style.radius, "10px");
    assert.equal(style.viewport, style.background, "未满一行的底部空隙不能露出 xterm 默认黑底");
    await screenshot(page, `terminal-${theme}`);
  }
  console.log("✓ 深浅主题、圆角标签及无下划线布局");
}

async function checkTabsAndResize(page) {
  await page.locator("#terminal-new").click();
  await page.waitForFunction(() => document.querySelectorAll(".terminal-tab").length === 2);
  const labels = await page.locator(".terminal-tab-label").allTextContents();
  assert.equal(new Set(labels).size, 2);
  const before = (await panelState(page)).height;
  const handle = await page.locator("#terminal-resizer").boundingBox();
  await page.mouse.move(handle.x + handle.width / 2, handle.y + 2);
  await page.mouse.down();
  await page.mouse.move(handle.x + handle.width / 2, handle.y + 2 - RESIZE_DELTA);
  assert.ok((await panelState(page)).height >= before + RESIZE_DELTA - 1, "拖拽应即时响应");
  await page.mouse.up();
  const saved = await page.evaluate(() => Number(localStorage.getItem("piDesktop.terminalPanelHeight")));
  assert.equal(saved, Math.round((await panelState(page)).height));
  await page.locator(".terminal-tab:not(.active)").click();
  await page.waitForFunction(() => document.activeElement?.classList.contains("xterm-helper-textarea"));
  await page.locator(".terminal-tab.active .terminal-tab-close").focus();
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => document.querySelectorAll(".terminal-tab").length === 1);
  assert.equal(await page.locator(".terminal-instance").count(), 1);
  console.log("✓ 多标签切换、键盘关闭、无延迟拖拽及高度保存");
}

async function checkPanelSizes(page) {
  const before = (await panelState(page)).height;
  await page.locator("#terminal-minimize").click();
  await settle(page);
  const minimized = await panelState(page);
  assert.ok(minimized.minimized && minimized.stageInert && minimized.height === 48 && minimized.tabs === 1);
  await page.locator("#terminal-minimize").click();
  await settle(page);
  assert.equal((await panelState(page)).height, before);
  await page.locator("#terminal-maximize").click();
  await settle(page);
  const maximized = await panelState(page);
  assert.ok(maximized.maximized && maximized.height > before);
  await page.locator("#terminal-minimize").click();
  await settle(page);
  await page.locator("#terminal-minimize").click();
  await settle(page);
  assert.equal((await panelState(page)).height, maximized.height);
  await page.locator("#terminal-maximize").click();
  await settle(page);
  assert.equal((await panelState(page)).height, before);
  console.log("✓ 最小化、最大化及原高度还原");
}

async function sampleToggle(page, buttonId) {
  return page.evaluate(async (id) => {
    const root = document.getElementById("terminal-panel");
    const stage = document.getElementById("terminal-stage");
    const from = root.getBoundingClientRect().height;
    document.getElementById(id).click();
    const animations = root.getAnimations();
    const properties = animations.map((animation) => animation.transitionProperty);
    const samples = [];
    while (root.getAnimations().length) {
      await new Promise(requestAnimationFrame);
      samples.push({ height: root.getBoundingClientRect().height, stage: stage.getBoundingClientRect().height });
    }
    return { from, properties, samples, to: root.getBoundingClientRect().height };
  }, buttonId);
}

async function checkMotion(page) {
  const id = await page.locator(".terminal-tab.active").getAttribute("data-terminal-id");
  await page.locator(activeInput).focus();
  for (const button of ["terminal-hide", "btn-terminal"]) {
    const motion = await sampleToggle(page, button);
    assert.ok(motion.properties.includes("flex-basis"), JSON.stringify(motion));
    assert.ok(motion.samples.some(({ height }) => height > 0 && height < Math.max(motion.from, motion.to)));
    const visibleStages = motion.samples.filter(({ height }) => height > 0).map(({ stage }) => stage);
    assert.equal(new Set(visibleStages).size, 1, "过渡不能逐帧挤压 PTY");
    if (button === "terminal-hide") {
      assert.equal((await panelState(page)).display, "none");
      assert.ok((await panelState(page)).inert);
      assert.equal(await page.evaluate(() => document.activeElement.id), "btn-terminal");
    }
  }
  assert.equal(await page.locator(".terminal-tab.active").getAttribute("data-terminal-id"), id);
  await page.waitForFunction(() => document.activeElement?.classList.contains("xterm-helper-textarea"));
  await page.evaluate(async () => {
    window.TerminalPanel.hide();
    await new Promise(requestAnimationFrame);
    window.TerminalPanel.show();
    window.TerminalPanel.hide();
    window.TerminalPanel.show();
  });
  await settle(page);
  assert.ok(!(await panelState(page)).inert && (await panelState(page)).height > 150);
  await page.keyboard.press("Control+Backquote");
  await settle(page);
  assert.equal((await panelState(page)).display, "none");
  await page.keyboard.press("Control+Backquote");
  await settle(page);
  console.log("✓ 展开/收起双向过渡、稳定 PTY 尺寸、焦点恢复、快速反转及快捷键");
}

async function checkReducedMotionAndLayout(page) {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.locator("#terminal-hide").click();
  assert.equal((await panelState(page)).display, "none");
  await page.locator("#btn-terminal").click();
  assert.equal(await page.locator(panelSelector).evaluate((root) => root.getAnimations().length), 0);
  await page.locator("#btn-sidebar").click();
  await page.waitForFunction(() => !document.getElementById("sidebar").getAnimations().length);
  await page.setViewportSize({ width: 820, height: 620 });
  await page.waitForFunction(() => {
    const root = document.getElementById("terminal-panel").getBoundingClientRect();
    const screen = document.querySelector(".terminal-instance:not([hidden]) .xterm-screen").getBoundingClientRect();
    return screen.width > 0 && screen.right <= root.right;
  });
  const bounds = await page.locator(panelSelector).evaluate((root) => {
    const screen = root.querySelector(".terminal-instance:not([hidden]) .xterm-screen").getBoundingClientRect();
    return { right: root.getBoundingClientRect().right, screen: screen.right,
      close: document.getElementById("terminal-hide").getBoundingClientRect().right };
  });
  assert.ok(bounds.close <= bounds.right && bounds.screen <= bounds.right, JSON.stringify(bounds));
  await screenshot(page, "terminal-compact");
  await page.locator("#terminal-resizer").dblclick();
  const reset = await page.evaluate(() => Number(localStorage.getItem("piDesktop.terminalPanelHeight")));
  assert.equal(reset, 300);
  await page.locator(".terminal-tab.active .terminal-tab-close").click();
  await page.waitForFunction(() => document.querySelectorAll(".terminal-instance").length === 0);
  assert.equal((await panelState(page)).display, "none");
  console.log("✓ 减少动态效果、窄窗口布局、双击重置及关闭最后一个会话");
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
    await checkTerminal(page);
    await checkAppearance(page);
    await checkTabsAndResize(page);
    await checkPanelSizes(page);
    await checkMotion(page);
    await checkReducedMotionAndLayout(page);
    assert.deepEqual(errors, []);
    console.log("终端检查全部通过");
  } catch (error) {
    await screenshot(page, "terminal-failure");
    const state = await panelState(page);
    const focus = await page.evaluate(() => document.activeElement?.outerHTML);
    fs.writeFileSync(path.join(ARTIFACT_DIR, "terminal-errors.json"), JSON.stringify({ error: error.stack, errors, state, focus }, null, 2));
    throw error;
  } finally {
    await browser.close();
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
