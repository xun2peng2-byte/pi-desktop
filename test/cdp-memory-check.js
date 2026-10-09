"use strict";

// 仅由 test_run(ui=true) 执行；不使用共享目录、固定 CDP 端口或真实模型。
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { chromium } = require("playwright-core");

async function main() {
  assert.ok(process.env.PI_TEST_ROOT && process.env.PI_TEST_ARTIFACT_DIR && process.env.CDP_PORT);
  console.log("Connecting to isolated Electron", process.env.CDP_PORT);
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${process.env.CDP_PORT}`);
  const page = browser.contexts().flatMap((context) => context.pages()).find((page) => page.url().includes("index.html"));
  assert.ok(page);
  page.setDefaultTimeout(10000);
  const errors = [];
  console.log("Renderer target", page.url());
  page.on("pageerror", (error) => errors.push(error.message));
  const cdp = await page.context().newCDPSession(page);
  const shot = async (name) => {
    console.log("Capturing", name);
    let timer;
    try {
      // 隐藏窗口在滚动后偶尔不提交合成帧；截图不能阻断实际的 IPC/DOM 检查。
      const result = await Promise.race([
        cdp.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false }).catch(() => null),
        new Promise((resolve) => { timer = setTimeout(() => resolve(null), 3000); }),
      ]);
      if (result) fs.writeFileSync(path.join(process.env.PI_TEST_ARTIFACT_DIR, name), Buffer.from(result.data, "base64"));
      else console.log("Screenshot unavailable in hidden compositor:", name);
    } finally { clearTimeout(timer); }
  };
  const ctx = { cwd: path.join(process.env.PI_TEST_ROOT, "project-a"), sessionFile: path.join(process.env.PI_TEST_ROOT, "chat-a.jsonl") };
  const wait = (fn) => page.waitForFunction(fn, null, { polling: 50, timeout: 60000 });
  const open = async (context = ctx) => {
    await page.evaluate((context) => { state.cwd = context.cwd; state.activeFile = context.sessionFile; document.getElementById("release-notes-close")?.click(); }, context);
    await page.locator("#btn-general-settings").evaluate((el) => el.click());
    await page.locator("#general-tab-memory").evaluate((el) => el.click());
    await wait(() => document.getElementById("memory-status")?.textContent.includes("已"));
    await shot("memory-open.png");
  };
  const read = (context = ctx) => page.evaluate((context) => window.piDesktop.memoryRequest({ action: "list", ...context }), context);
  // 隐藏 Electron 的动画帧不连续；DOM click 走真实事件处理，键盘另行检查。
  const click = (locator) => locator.evaluate((el) => el.click());
  const add = async (title, text, global = false) => {
    console.log("Adding memory", title);
    await click(page.locator("#memory-add"));
    await page.locator("#memory-title").fill(title);
    await page.locator("#memory-text").fill(text);
    if (global) {
      await click(page.getByRole("button", { name: "记忆范围", exact: true }));
      assert.equal(await page.getByRole("button", { name: "记忆范围", exact: true }).getAttribute("aria-expanded"), "true", "范围下拉只应处理一次点击");
      await click(page.getByRole("option", { name: "全局偏好（所有项目）", exact: true }));
    }
    await click(page.locator("#memory-save"));
    await page.locator("#memory-form").waitFor({ state: "hidden" });
    await page.locator(".memory-item strong").filter({ hasText: title }).waitFor();
  };
  try {
    await shot("memory-before-boot.png");
    await wait(() => typeof MemorySettings !== "undefined" && document.getElementById("boot-screen").classList.contains("hidden"));
    console.log("Renderer ready");
    await page.setViewportSize({ width: 1120, height: 900 });
    await open();
    assert.equal(await page.locator("#memory-enabled").isChecked(), false);
    await page.locator("#memory-enabled").focus();
    await page.keyboard.press("Space");
    await wait(() => document.getElementById("memory-status").textContent.includes("已启用"));
    await add("回答偏好", "偏好中文；<img src=x onerror=alert(1)> 仅是文本", true);
    await add("技术栈", "当前项目使用 Electron 和 Node.js");
    assert.equal(await page.locator(".memory-item img").count(), 0);
    assert.deepEqual((await read()).items.map((item) => item.scope), ["global", "project"]);

    await click(page.getByRole("button", { name: "编辑 回答偏好", exact: true }));
    await page.locator("#memory-text").fill("偏好简短的中文回答");
    await click(page.locator("#memory-save"));
    await page.locator("#memory-form").waitFor({ state: "hidden" });
    assert.equal((await read()).items[0].revision, 2);
    await page.locator("#memory-automatic").focus();
    await page.keyboard.press("Space");
    await wait(() => !document.getElementById("memory-automatic").checked && document.getElementById("memory-status").textContent.includes("已启用"));
    assert.equal((await read()).autoSave, false);
    await page.locator("#memory-paused").focus();
    await page.keyboard.press("Space");
    await wait(() => document.getElementById("memory-status").textContent.includes("已暂停"));
    assert.equal((await read()).paused, true);
    assert.equal((await read({ ...ctx, sessionFile: path.join(process.env.PI_TEST_ROOT, "chat-b.jsonl") })).paused, false);
    await shot("memory-desktop.png");

    await click(page.getByRole("button", { name: "编辑 回答偏好", exact: true }));
    await page.locator("#memory-text").fill("未保存的修改");
    await click(page.locator("#general-close"));
    await page.getByRole("button", { name: "放弃修改", exact: true }).waitFor();
    await click(page.locator("#app-modal").getByRole("button", { name: "取消", exact: true }));
    assert.equal(await page.locator("#memory-text").inputValue(), "未保存的修改");
    await click(page.locator("#memory-cancel"));
    await click(page.getByRole("button", { name: "放弃修改", exact: true }));
    await click(page.locator("#general-close"));
    await page.locator("#general-settings-overlay").waitFor({ state: "hidden" });

    await page.reload();
    await wait(() => document.getElementById("boot-screen").classList.contains("hidden"));
    await open({ ...ctx, sessionFile: path.join(process.env.PI_TEST_ROOT, "chat-b.jsonl") });
    assert.equal(await page.locator("#memory-enabled").isChecked(), true);
    assert.equal(await page.locator("#memory-paused").isChecked(), false);
    assert.equal(await page.locator("#memory-automatic").isChecked(), false);
    assert.equal(await page.locator(".memory-item").count(), 2);
    assert.equal((await read()).items[0].text, "偏好简短的中文回答");
    const other = await read({ cwd: path.join(process.env.PI_TEST_ROOT, "project-b") });
    assert.equal(other.items.length, 1);
    assert.equal(other.items[0].scope, "global");

    await click(page.getByRole("button", { name: "删除 技术栈", exact: true }));
    await click(page.getByRole("button", { name: "删除", exact: true }));
    await wait(() => document.querySelectorAll(".memory-item").length === 1);
    await click(page.locator("#memory-add"));
    await page.locator("#memory-title").fill("凭据");
    await page.locator("#memory-text").fill("password=notallowed123");
    await click(page.locator("#memory-save"));
    await page.locator("#memory-error").filter({ hasText: "请勿保存" }).waitFor();
    assert.equal((await read()).items.length, 1);
    await page.locator("#memory-text").fill("");
    await page.locator("#memory-title").fill("");
    await click(page.locator("#memory-cancel"));

    await page.setViewportSize({ width: 620, height: 860 });
    await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
    await page.waitForTimeout(250);
    const rect = await page.locator(".general-settings").boundingBox();
    assert.ok(rect.x >= 0 && rect.x + rect.width <= 622);
    assert.equal(await page.locator(".general-settings").evaluate((el) => el.scrollWidth <= el.clientWidth), true);
    await shot("memory-narrow-light.png");
    await click(page.locator("#memory-clear"));
    await click(page.getByRole("button", { name: "清空", exact: true }));
    await wait(() => document.querySelectorAll(".memory-item").length === 0);
    assert.deepEqual((await read()).items, []);
    assert.deepEqual(errors, []);
    console.log("Memory UI checks passed: opt-in, scope isolation, edit/delete/clear, pause, auto-save, persistence, secrets, unsaved edits, XSS and responsive layout");
  } catch (error) {
    console.error("Memory UI failure", error);
    fs.writeFileSync(path.join(process.env.PI_TEST_ARTIFACT_DIR, "memory-failure.json"), JSON.stringify({ message: error.message, errors, state: await read().catch(() => null), html: await page.content() }, null, 2));
    await Promise.race([shot("memory-failure.png").catch(() => {}), new Promise((resolve) => setTimeout(resolve, 5000))]);
    throw error;
  } finally { await browser.close(); }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
