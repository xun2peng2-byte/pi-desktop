"use strict";

// test_run(ui=true)，使用临时 Git 仓库和本地消息，不访问模型或用户项目。
// 以下全局由 Playwright 的 evaluate / waitForFunction 在桌面渲染进程中访问。
/* global document, getComputedStyle, buildBlocksFromMessages, rebuildChat, els, state, WorkspaceTabs,
          applyRunningSessions, setStreaming, resolveBusySendMode, SendMode, queueState, connectTo, sendCurrentInput */
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs/promises");
const path = require("node:path");
const { chromium } = require("playwright-core");

async function project(root) {
  const cwd = await fs.mkdtemp(path.join(root, "review-"));
  const git = (...args) => execFileSync("git", args, { cwd });
  git("init", "-q");
  await fs.writeFile(path.join(cwd, "local.txt"), "old\n");
  git("add", "local.txt");
  git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "initial");
  await fs.writeFile(path.join(cwd, "local.txt"), "new\n");
  return cwd;
}

function turn(file, patch) {
  const call = { type: "toolCall", id: file, name: "edit", arguments: { path: file, patch } };
  return [
    { role: "user", content: `修改 ${file}` },
    { role: "assistant", content: [call], stopReason: "toolUse" },
    { role: "toolResult", toolCallId: file, toolName: "edit", content: [], details: { patch } },
    { role: "assistant", content: [{ type: "text", text: `${file} 已更新。` }], stopReason: "stop" },
  ];
}

async function checkReview(page) {
  await page.locator("#btn-inspector").click();
  const scope = (tab) => page.locator(`[data-inspector-tab="${tab}"]`);
  const files = page.locator(".session-inspector-file-path > span");
  await files.filter({ hasText: "local.txt" }).waitFor();
  assert.deepEqual(await files.allTextContents(), ["local.txt"]);
  const background = (tab) => scope(tab).evaluate((el) => getComputedStyle(el).backgroundColor);
  assert.notEqual(await background("workspace"), await background("files"));
  await page.evaluate((messages) => {
    buildBlocksFromMessages(messages);
    rebuildChat();
  }, [...turn("first.js", "@@\n-old\n+first"), ...turn("last.js", "@@ -20,2 +40,2 @@\n keep\n-old\n+if (a < b) next()")]);
  await page.keyboard.press(process.platform === "darwin" ? "Meta+Shift+h" : "Control+Shift+h");
  await page.locator("#chat-turn-query").fill("first.js");
  assert.equal(await page.locator(".chat-turn-nav-item").count(), 1);
  await page.keyboard.press("Enter");
  await page.locator("#chat-turn-nav").waitFor({ state: "hidden" });
  assert.match(await page.locator(".turn-located").innerText(), /first\.js/);
  const reviews = page.locator("[data-turn-review]");
  await reviews.last().click();
  assert.deepEqual(await files.allTextContents(), ["last.js"]);
  const detail = page.locator(".session-inspector-file-detail");
  assert.equal(await detail.locator(".diff-del button").getAttribute("data-review-line"), "原文第 21 行");
  await page.locator("#input").fill("保留草稿");
  await detail.locator(".diff-add button").click();
  await page.keyboard.insertText("补一个边界测试");
  const draft = await page.evaluate(() => els.input.value);
  assert.ok(!draft.includes(process.env.PI_TEST_ROOT), "当前项目的审阅引用应使用相对路径");
  assert.match(draft, /保留草稿[\s\S]*last\.js · 新版第 41 行\n> \+if \(a < b\) next\(\)[\s\S]*补一个边界测试/);
  await scope("files").click();
  assert.deepEqual(await files.allTextContents(), ["first.js", "last.js"]);
  await reviews.first().click();
  assert.deepEqual(await files.allTextContents(), ["first.js"]);
  await detail.locator(".diff-add button").click();
  assert.match(await page.evaluate(() => els.input.value), /first\.js · 差异第 3 行/);
  await page.locator('[data-inspector-action="latest"]').click();
  assert.deepEqual(await files.allTextContents(), ["last.js"]);
  await page.locator("[data-inspector-file]").click();
  console.log("PASS 首次样式、工作区、会话累计、历史和最新回复、两条审阅意见");
}

async function checkActivity(page) {
  assert.equal(await page.locator("#btn-sidebar-tools").getAttribute("aria-expanded"), "false");
  await page.locator("#btn-sidebar-tools").click();
  assert.equal(await page.locator(".sidebar-nav-item:visible").count(), 7);
  await page.locator("#btn-sidebar-tools").click();
  await page.evaluate(() => {
    state.sessions = ["确认计划", "执行测试", "检查改动"].map((title, index) => ({
      file: title, title, cwd: index === 0 ? state.emptyProjectCwd : state.cwd, mtime: Date.now(),
    }));
    WorkspaceTabs.markDone("检查改动");
    applyRunningSessions(state.sessions.slice(0, 2));
    applyRunningSessions([{ ...state.sessions[0], phase: "waiting" }, state.sessions[1]]);
  });
  assert.deepEqual(await page.locator(".session-update:visible b").allTextContents(), ["确认计划", "执行测试", "检查改动"]);
  await page.locator("#show-session-updates").click();
  assert.deepEqual(await page.locator(".session-status-group span:first-child").allTextContents(), ["待确认", "运行中", "待查看"]);
  await page.locator("#btn-clear-sidebar-filter").click();
  console.log("PASS 工具开合、等待状态实时迁移和跨项目分组");
}

async function checkSend(page) {
  await page.evaluate(() => setStreaming(true));
  const input = page.locator("#input");
  const modes = page.locator("#composer-send-mode");
  await modes.locator('[data-mode="steer"]').click();
  assert.deepEqual(await page.evaluate(() => [resolveBusySendMode(false), resolveBusySendMode(true), SendMode.get()]), ["steer", "queue", "queue"]);
  await page.screenshot({ path: path.join(process.env.PI_TEST_ARTIFACT_DIR, "review.png"), scale: "css" });
  await input.press("Control+Enter");
  await page.waitForFunction(() => queueState().items.length === 1);
  assert.match(await page.evaluate(() => queueState().items[0].message), /代码审阅/);
  await input.fill("下个任务");
  assert.equal(await modes.locator('[aria-pressed="true"]').getAttribute("data-mode"), "queue");
  await input.press("Enter");
  await page.waitForFunction(() => queueState().items.length === 2);
  assert.equal(await modes.isHidden(), true);
  assert.equal(await page.evaluate(() => document.activeElement === els.input), true, "回车排队后应能直接继续打字");
  const submitted = await page.evaluate(() => {
    els.input.value = "下个任务";
    return Promise.all([sendCurrentInput(), sendCurrentInput()]);
  });
  assert.deepEqual(submitted, [true, false], "重新输入允许再次提交，同一次双击只提交一次");
  assert.equal(await page.evaluate(() => queueState().items.length), 3);
  await input.fill("后续草稿");
  await page.locator('.queue-chip [data-act="recall"]').last().click();
  assert.equal(await page.evaluate(() => els.input.value), "下个任务\n\n后续草稿");
  console.log("PASS 草稿保留、单条切换、快捷键互换与默认排队");
}

async function main() {
  const { CDP_PORT, PI_TEST_ROOT } = process.env;
  assert.ok(CDP_PORT && PI_TEST_ROOT);
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${CDP_PORT}`);
  try {
    const page = browser.contexts().flatMap((ctx) => ctx.pages()).find((p) => p.url().includes("index.html"));
    page.setDefaultTimeout(8000);
    page.on("pageerror", (error) => { throw error; });
    await page.waitForFunction(() => state.connected && els.boot.classList.contains("hidden"));
    const cwd = await project(PI_TEST_ROOT);
    assert.ok(await page.evaluate((dir) => connectTo(dir), cwd));
    await page.waitForFunction(() => document.getElementById("btn-git-count").textContent === "1");
    assert.deepEqual(await page.locator(".sidebar-primary button").allInnerTexts(), ["新会话"]);
    assert.ok(await page.locator("#btn-new-chat").evaluate((btn) => btn.offsetWidth === btn.parentElement.clientWidth));
    await checkReview(page);
    await checkActivity(page);
    await checkSend(page);
  } finally {
    await browser.close();
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
