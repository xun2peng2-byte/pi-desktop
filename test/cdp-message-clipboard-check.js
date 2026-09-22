"use strict";

// test_run(ui=true) 提供独立 CDP 端口及产物目录；本检查会写系统剪贴板，不与其他剪贴板检查并行。
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { chromium } = require("playwright-core");

const PORT = process.env.CDP_PORT;
const ARTIFACTS = process.env.PI_TEST_ARTIFACT_DIR;
const TEXT = '文字和图片一起复制 **原始标记** <安全> & "引号"\n第二行\n\n最后一行';
const CLIPBOARD_TIMEOUT_MS = 5000;
const POLL_INTERVAL_MS = 25;
let browser;
let page;
let cdp;
const errors = [];

async function paste() {
  // Chromium 原生编辑命令触发可信 paste，读取真实系统剪贴板，不依赖隐藏窗口获得 OS 焦点。
  await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "v", code: "KeyV", commands: ["Paste"] });
  await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "v", code: "KeyV" });
}

async function fixture({ text, imageCount }) {
  return page.evaluate(({ text, imageCount }) => {
    state.pendingAttachments = [];
    renderAttachTray();
    els.input.value = "";
    const images = Array.from({ length: imageCount }, (_, index) => {
      const canvas = document.createElement("canvas");
      canvas.width = 320;
      canvas.height = 180;
      const ctx = canvas.getContext("2d");
      ctx.fillStyle = index ? "#b1dbc9" : "#bfd0f3";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.fillStyle = "#222";
      ctx.font = "28px sans-serif";
      ctx.fillText(`附件 ${index + 1}`, 30, 95);
      return { mimeType: "image/png", data: canvas.toDataURL().split(",")[1] };
    });
    const blockImages = images.map((image, index) => index
      ? { source: { mediaType: image.mimeType, data: image.data } } : image);
    els.chat.replaceChildren(buildBlockEl({ kind: "user", text, images: blockImages }));
    return images;
  }, { text, imageCount });
}

async function copyViaButton(text) {
  await page.locator(".msg-user-line").hover();
  await page.locator('[data-user-message-action="copy"]').click();
  const deadline = Date.now() + CLIPBOARD_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if ((await page.evaluate(() => api.readClipboardText())).text === text) return;
    await delay(POLL_INTERVAL_MS);
  }
  throw new Error("复制消息未更新系统剪贴板");
}

async function checkComposer({ text, images }) {
  await page.locator("#input").focus();
  await paste();
  await page.waitForFunction(({ text, count }) => els.input.value === text && state.pendingAttachments.length === count,
    { text, count: images.length });
  const actual = await page.evaluate(() => ({
    text: els.input.value,
    images: state.pendingAttachments.map(({ data, mimeType }) => ({ data, mimeType })),
    dangerous: !!els.input.querySelector("script, img[src]"),
  }));
  assert.deepEqual(actual, { text, images, dangerous: false });
  assert.equal(await page.locator("#attach-tray .attach-chip.image").count(), images.length);
}

async function checkExternalEditor(imageCount) {
  await page.evaluate(() => {
    const editor = document.createElement("div");
    editor.id = "clipboard-target";
    editor.contentEditable = "true";
    document.body.appendChild(editor);
    editor.focus();
  });
  await paste();
  const copied = await page.locator("#clipboard-target").evaluate((el) => ({
    count: el.querySelectorAll("img").length,
    embedded: [...el.querySelectorAll("img")].every((img) => img.src.startsWith("data:image/png;base64,")),
    script: !!el.querySelector("script"),
    text: el.innerText,
  }));
  assert.equal(copied.count, imageCount, "普通富文本目标也能收到全部图片");
  assert.equal(copied.embedded, true);
  assert.equal(copied.script, false);
  assert.ok(copied.text.includes("原始标记"));
  await page.locator("#clipboard-target").evaluate((el) => el.remove());
}

async function checkRoundTrips() {
  for (const options of [
    { text: TEXT, imageCount: 2 },
    { text: "单张图片和文字", imageCount: 1 },
    { text: "", imageCount: 1 },
    { text: "", imageCount: 2 },
    { text: "纯文字仍然复制", imageCount: 0 },
  ]) {
    const images = await fixture(options);
    // 空文字也要能等待到本次写入，不能命中上一轮剪贴板内容。
    await page.evaluate(() => api.writeClipboardText("等待本次复制"));
    await copyViaButton(options.text);
    if (options.imageCount === 1) {
      const native = await page.evaluate(() => api.readClipboardImage());
      assert.ok(native?.startsWith("data:image/png;base64,"));
    }
    if (options.text === TEXT) await checkExternalEditor(options.imageCount);
    await checkComposer({ text: options.text, images });
    if (options.text === TEXT) {
      await page.screenshot({ path: path.join(ARTIFACTS, "message-copy-paste.png"), animations: "disabled" });
    }
    console.log(`PASS 真实剪贴板往返：${options.text || "纯图片"} / ${options.imageCount} 张图片`);
  }
}

async function checkMixedFilePaste() {
  const images = await fixture({ text: "文件和文字", imageCount: 1 });
  await page.evaluate((image) => {
    els.input.focus();
    const bytes = Uint8Array.from(atob(image.data), (char) => char.charCodeAt(0));
    const cd = new DataTransfer();
    cd.items.add(new File([bytes], "image.png", { type: image.mimeType }));
    cd.setData("text/plain", "文件和文字");
    els.input.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: cd }));
  }, images[0]);
  await page.waitForFunction(() => state.pendingAttachments.length === 1);
  assert.equal(await page.evaluate(() => els.input.value), "文件和文字");
  console.log("PASS 文件项与文字同时粘贴不丢文字");
}

async function main() {
  assert.ok(PORT && ARTIFACTS, "请通过 test_run(ui=true) 运行");
  await fs.mkdir(ARTIFACTS, { recursive: true });
  browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
  page = browser.contexts()[0].pages().find((item) => item.url().includes("index.html"));
  assert.ok(page, "应用页面存在");
  page.on("pageerror", (error) => errors.push(error.message));
  cdp = await page.context().newCDPSession(page);
  await page.waitForFunction(() => window.piDesktop && document.getElementById("boot-screen").classList.contains("hidden"));
  await page.getByRole("button", { name: "知道了", exact: true }).click();
  await checkRoundTrips();
  await checkMixedFilePaste();
  assert.deepEqual(errors, []);
}

main().catch(async (error) => {
  if (page) {
    await page.screenshot({ path: path.join(ARTIFACTS, "message-copy-failure.png") });
    await fs.writeFile(path.join(ARTIFACTS, "message-copy-failure.json"), JSON.stringify({
      error: error.stack, errors,
      state: await page.evaluate(() => ({ html: els.input.innerHTML, text: els.input.value, count: state.pendingAttachments.length })),
    }, null, 2));
  }
  console.error(error);
  process.exitCode = 1;
}).finally(async () => { if (browser) await browser.close(); });
