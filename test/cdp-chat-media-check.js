// Run with test_run(ui=true): CDP_PORT and all artifacts belong to that isolated task.
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const { chromium } = require("playwright-core");

const PORT = process.env.CDP_PORT;
const ARTIFACTS = process.env.PI_TEST_ARTIFACT_DIR;
const IMAGE_WIDTH = 2400;
const IMAGE_HEIGHT = 1600;
let browser;
let page;

async function checkChatScroll() {
  await page.evaluate(() => {
    const filler = document.createElement("div");
    filler.style.cssText = "height:2400px;flex:none";
    els.chat.replaceChildren(filler);
    cancelBottomSettle();
    stickToBottom = false;
    els.chat.scrollTop = 0;
    els.chat.dispatchEvent(new Event("scroll"));
  });
  await page.locator("#chat-scroll-bottom").click();
  await page.waitForFunction(() => els.chat.scrollHeight - els.chat.scrollTop - els.chat.clientHeight <= 2);
  assert.ok(await page.locator("#chat-scroll-bottom").evaluate((el) => el.classList.contains("hidden")));
  console.log("PASS 聊天一键滚动到底部");
}

async function addMessageFixture() {
  // 用应用真实页面截图作为已发送图片，方便核对大图布局和原始像素。
  await page.evaluate(() => { renderEmptyState(); });
  const screenshot = await page.screenshot({ animations: "disabled" });
  const dataUrl = await page.evaluate(async ({ base64, width, height }) => {
    const source = new Image();
    source.src = `data:image/png;base64,${base64}`;
    await source.decode();
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    canvas.getContext("2d").drawImage(source, 0, 0, width, height);
    const dataUrl = canvas.toDataURL("image/png");
    const message = buildBlockEl({ kind: "user", text: "查看已发送的图片", images: [{ mimeType: "image/png", data: dataUrl.split(",")[1] }] });
    els.chat.replaceChildren(message);
    return dataUrl;
  }, { base64: screenshot.toString("base64"), width: IMAGE_WIDTH, height: IMAGE_HEIGHT });
  const trigger = page.locator("#chat [data-image-preview]");
  assert.equal(await trigger.evaluate((el) => el.tagName), "BUTTON");
  return dataUrl;
}

async function openMessage() {
  await page.locator("#chat [data-image-preview]").click();
  await page.waitForFunction(() => !document.getElementById("image-preview-copy").disabled);
}

async function checkZoomAndPan() {
  const fit = await page.locator("#image-preview-image").boundingBox();
  const stage = await page.locator("#image-preview-stage").boundingBox();
  assert.ok(fit.width <= stage.width + 1 && fit.height <= stage.height + 1);
  assert.ok(Math.abs(fit.width / fit.height - IMAGE_WIDTH / IMAGE_HEIGHT) < 0.01);
  await page.screenshot({ path: path.join(ARTIFACTS, "image-preview-fit.png"), animations: "disabled" });
  const input = page.locator("#image-preview-scale");
  await page.locator("#image-preview-zoom-in").click();
  assert.ok((await page.locator("#image-preview-image").boundingBox()).width > fit.width);
  await page.locator("#image-preview-zoom-out").click();
  assert.ok(Math.abs((await page.locator("#image-preview-image").boundingBox()).width - fit.width) < 1);
  await input.fill("125");
  await input.press("Enter");
  assert.equal((await page.locator("#image-preview-image").boundingBox()).width, IMAGE_WIDTH * 1.25);
  const scrollBefore = await page.locator("#image-preview-stage").evaluate((el) => el.scrollLeft);
  const center = { x: stage.x + stage.width / 2, y: stage.y + stage.height / 2 };
  await page.mouse.move(center.x, center.y);
  await page.mouse.down();
  await page.mouse.move(center.x - 80, center.y - 50, { steps: 5 });
  await page.mouse.up();
  assert.ok(await page.locator("#image-preview-stage").evaluate((el) => el.scrollLeft) > scrollBefore);
  assert.equal(await input.inputValue(), "125", "拖动不能误触发原始大小切换");
  await page.keyboard.press("1");
  assert.equal(await input.inputValue(), "100");
  await page.keyboard.press("0");
  const restored = await page.locator("#image-preview-image").boundingBox();
  assert.ok(Math.abs(restored.width - fit.width) < 1);
  console.log("PASS 自适应、按钮缩放、输入比例、拖动、原始大小和适应窗口快捷键");
}

async function checkClipboard(dataUrl) {
  await page.locator("#image-preview-copy").click();
  await page.waitForFunction(() => document.getElementById("image-preview-status").textContent === "已复制图像");
  const copied = await page.evaluate(async (expected) => {
    const actual = await api.readClipboardImage();
    const decode = async (src) => { const img = new Image(); img.src = src; await img.decode(); return img; };
    const [source, clipboard] = await Promise.all([decode(expected), decode(actual)]);
    const pixels = (image) => {
      const canvas = document.createElement("canvas");
      canvas.width = image.naturalWidth;
      canvas.height = image.naturalHeight;
      const ctx = canvas.getContext("2d");
      ctx.drawImage(image, 0, 0);
      return ctx.getImageData(0, 0, canvas.width, canvas.height).data;
    };
    const left = pixels(source);
    const right = pixels(clipboard);
    return { width: clipboard.naturalWidth, height: clipboard.naturalHeight, equal: left.length === right.length && left.every((value, index) => value === right[index]) };
  }, dataUrl);
  assert.deepEqual(copied, { width: IMAGE_WIDTH, height: IMAGE_HEIGHT, equal: true });
  console.log("PASS 系统剪贴板保存原始分辨率、逐像素一致（非缩放截图或文本）");
}

async function checkFocusAndReopen(dataUrl) {
  await page.locator("#image-preview-copy").focus();
  await page.keyboard.press("Shift+Tab");
  assert.ok(await page.locator("#image-preview-zoom-in").evaluate((el) => document.activeElement === el));
  await page.keyboard.press("Tab");
  assert.ok(await page.locator("#image-preview-copy").evaluate((el) => document.activeElement === el));
  await page.keyboard.press("Escape");
  assert.ok(await page.locator("#image-preview-overlay").evaluate((el) => el.classList.contains("hidden")));
  assert.ok(await page.locator("#chat [data-image-preview]").evaluate((el) => document.activeElement === el));
  await page.evaluate(async (url) => { state.pendingAttachments = []; await addImageAttachment(url, "preview.png"); }, dataUrl);
  await page.locator("#attach-tray [data-image-preview]").click();
  await page.waitForFunction(() => !document.getElementById("image-preview-copy").disabled);
  await page.locator("#image-preview-image").click();
  assert.equal(await page.locator("#image-preview-scale").inputValue(), "100");
  await page.locator("#image-preview-close").click();
  assert.ok(await page.locator("#attach-tray [data-image-preview]").evaluate((el) => document.activeElement === el));
  await openMessage();
  await page.mouse.click(20, 150);
  assert.ok(await page.locator("#image-preview-overlay").evaluate((el) => el.classList.contains("hidden")));
  console.log("PASS Tab 焦点约束、Esc、关闭、遮罩关闭及再次打开重置；附件和已发送图片共用查看器");
}

async function checkSmallViewport() {
  await openMessage();
  await page.setViewportSize({ width: 460, height: 740 });
  await page.waitForFunction(() => document.getElementById("image-preview-image").getBoundingClientRect().width <= 460);
  const image = await page.locator("#image-preview-image").boundingBox();
  const close = await page.locator("#image-preview-close").boundingBox();
  const zoom = await page.locator(".image-preview-zoom").boundingBox();
  assert.ok(image.x >= 0 && image.x + image.width <= 460);
  assert.ok(close.x + close.width <= 460 && close.y + close.height < image.y);
  assert.ok(zoom.y > image.y + image.height && zoom.y + zoom.height <= 740);
  await page.screenshot({ path: path.join(ARTIFACTS, "image-preview-small.png"), animations: "disabled" });
  await page.keyboard.press("Escape");
  await page.setViewportSize({ width: 1400, height: 880 });
  console.log("PASS 小窗布局，工具栏与图片不重叠");
}

async function main() {
  assert.ok(PORT && ARTIFACTS, "使用 test_run(ui=true) 提供隔离端口和输出目录");
  await fs.mkdir(ARTIFACTS, { recursive: true });
  browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
  page = browser.contexts()[0].pages().find((item) => item.url().includes("index.html"));
  assert.ok(page, "应用页面存在");
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.waitForFunction(() => window.piDesktop && document.getElementById("boot-screen").classList.contains("hidden"));
  // boot-screen 先于后台连接隐藏；首次更新说明出现时，启动刷新才全部结束。
  await page.getByRole("button", { name: "知道了", exact: true }).click();
  await checkChatScroll();
  const dataUrl = await addMessageFixture();
  await openMessage();
  await checkZoomAndPan();
  await checkClipboard(dataUrl);
  await checkFocusAndReopen(dataUrl);
  await checkSmallViewport();
  assert.deepEqual(errors, []);
  console.log(`全部通过；页面：${page.url()}；截图：${ARTIFACTS}`);
}

main().catch(async (error) => {
  if (page) await page.screenshot({ path: path.join(ARTIFACTS, "image-preview-failure.png") });
  console.error(error);
  process.exitCode = 1;
}).finally(async () => { if (browser) await browser.close(); });
