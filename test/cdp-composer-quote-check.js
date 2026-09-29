"use strict";

// test_run(ui=true) 提供独立端口与产物目录；不连接用户会话或调用模型。
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const { chromium } = require("playwright-core");

const PORT = process.env.CDP_PORT;
const ARTIFACTS = process.env.PI_TEST_ARTIFACT_DIR;
const QUOTE = '#input blockquote[data-composer-quote="conversation"]';
const REMOVE = `${QUOTE} [data-composer-quote-remove]`;
const TIMEOUT_MS = 30000;

async function readComposer(page) {
  return page.evaluate(() => ({
    value: els.input.value,
    html: els.input.getRichHtml(),
    dom: els.input.innerHTML,
    empty: els.input.dataset.empty,
    sendDisabled: els.btnSend.disabled,
    draft: loadComposerDrafts()[composerDraftKey()] || "",
    richDraft: loadComposerRichDrafts()[composerDraftKey()] || "",
  }));
}

async function selectQuoteText(page, text) {
  await page.evaluate(({ selector, text }) => {
    const quote = document.querySelector(selector);
    const walker = document.createTreeWalker(quote, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      const start = node.data.indexOf(text);
      if (start < 0) continue;
      els.input.focus();
      const range = document.createRange();
      range.setStart(node, start);
      range.setEnd(node, start + text.length);
      getSelection().removeAllRanges();
      getSelection().addRange(range);
      return;
    }
    throw new Error(`引用中找不到文字：${text}`);
  }, { selector: QUOTE, text });
}

async function checkPartialDeletion(page) {
  await page.evaluate(() => {
    els.input.value = "请保留我的问题";
    ChatComposer.addQuote("计划：保留这句，删除这句。\n第二行保留");
  });
  await selectQuoteText(page, "删除这句");
  await page.keyboard.press("Backspace");
  const partial = await readComposer(page);
  assert.match(partial.value, /计划：保留这句，。\n> 第二行保留/);
  assert.match(partial.value, /请保留我的问题/);
  assert.equal(partial.draft, partial.value);
  await page.evaluate(() => document.execCommand("undo"));
  assert.match((await readComposer(page)).value, /删除这句/);
  await selectQuoteText(page, "删除这句");
  await page.keyboard.insertText("改成新内容");
  assert.match((await readComposer(page)).value, /改成新内容/);
  console.log("PASS 部分删除、撤销和替换引用文字");
}

async function checkRemoveButton(page) {
  assert.equal(await page.locator(REMOVE).count(), 1, "每段引用应有快捷删除按钮");
  await page.evaluate(() => ChatComposer.addQuote("另一段引用"));
  await page.locator(REMOVE).first().click();
  const removed = await readComposer(page);
  assert.doesNotMatch(removed.value, /计划：/);
  assert.match(removed.value, /请保留我的问题/);
  assert.match(removed.value, /另一段引用/);
  assert.equal(removed.draft, removed.value);
  await page.evaluate(() => document.execCommand("undo"));
  assert.equal(await page.locator(QUOTE).count(), 2, "快捷删除支持撤销");
  await page.evaluate(() => document.execCommand("redo"));
  assert.equal(await page.locator(QUOTE).count(), 1, "快捷删除支持重做");
  await page.evaluate(() => {
    saveComposerDraft();
    els.input.value = "";
    restoreComposerDraft();
  });
  assert.equal(await page.locator(REMOVE).count(), 1, "恢复草稿后删除按钮仍可用");
  await page.locator(REMOVE).focus();
  await page.keyboard.press("Enter");
  const cleared = await readComposer(page);
  assert.equal(await page.locator(QUOTE).count(), 0);
  assert.equal(cleared.value.trim(), "请保留我的问题", "键盘删除不能发送或清除正文");
  assert.doesNotMatch(cleared.richDraft, /composer-quote/);
  console.log("PASS 单段删除、撤销、草稿恢复与键盘操作");
}

async function checkEmptyQuote(page) {
  await page.evaluate(() => { els.input.value = ""; ChatComposer.addQuote("最后一句"); });
  await selectQuoteText(page, "最后一句");
  await page.keyboard.press("Backspace");
  const empty = await readComposer(page);
  assert.equal(await page.locator(QUOTE).count(), 0, "删光文字不能留下空引用壳");
  assert.equal(empty.value.trim(), "");
  assert.equal(empty.empty, "true");
  assert.equal(empty.sendDisabled, true);
  assert.equal(empty.draft, "");
  await page.evaluate(() => document.execCommand("undo"));
  assert.match((await readComposer(page)).value, /最后一句/);
  assert.equal(await page.locator(REMOVE).count(), 1);
  await page.locator(REMOVE).click();
  assert.equal((await readComposer(page)).value.trim(), "");
  console.log("PASS 删除全部引用文字、空态、草稿与撤销");
}

async function checkDeletionEdges(page) {
  for (const key of ["Backspace", "Delete"]) {
    await page.evaluate((key) => {
      els.input.value = "";
      ChatComposer.addQuote("字");
      const quote = els.input.querySelector("blockquote");
      const range = document.createRange();
      range.setStart(quote.lastChild, key === "Backspace" ? 1 : 0);
      range.collapse(true);
      getSelection().removeAllRanges();
      getSelection().addRange(range);
    }, key);
    await page.keyboard.press(key);
    assert.equal(await page.locator(QUOTE).count(), 0, `${key} 删除最后一个字`);
    await page.keyboard.insertText("继续输入");
    assert.equal((await readComposer(page)).value.trim(), "继续输入");
  }
  await page.evaluate(() => {
    ChatComposer.addQuote("整段引用");
    els.input.focus();
    document.execCommand("selectAll");
  });
  await page.keyboard.press("Backspace");
  assert.equal(await page.locator(QUOTE).count(), 0, "全选删除不留引用壳");
  assert.equal((await readComposer(page)).sendDisabled, true);
  await page.evaluate(() => {
    els.input.setRichHtml('<blockquote data-composer-quote="conversation"><br></blockquote>');
    els.input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  assert.equal(await page.locator(QUOTE).count(), 0, "旧草稿中的空引用也应清理");
  await page.evaluate(() => { ChatComposer.addQuote("发送期间保留"); els.input.readOnly = true; });
  await page.locator(REMOVE).click();
  assert.match((await readComposer(page)).value, /发送期间保留/);
  await page.evaluate(() => { els.input.readOnly = false; });
  const restored = await readComposer(page);
  assert.doesNotMatch(restored.html, /button|contenteditable|composer-quote-remove/);
  assert.doesNotMatch(restored.value, /×|删除整段引用/);
  console.log("PASS 逐字删除、全选、旧空草稿、只读与序列化");
}

async function capture(page, name) {
  await page.screenshot({ path: path.join(ARTIFACTS, `${name}.png`) });
  await fs.writeFile(path.join(ARTIFACTS, `${name}.json`), JSON.stringify(await readComposer(page), null, 2));
}

async function main() {
  if (!PORT || !ARTIFACTS) throw new Error("请通过 test_run(ui=true) 运行");
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
  const page = browser.contexts()[0].pages().find((candidate) => candidate.url().includes("index.html"));
  assert.ok(page, "未找到 PI Desktop 页面");
  page.setDefaultTimeout(TIMEOUT_MS);
  try {
    await page.waitForFunction(() => window.ChatComposer && document.getElementById("boot-screen").classList.contains("hidden"));
    await page.addLocatorHandler(page.locator("#about-overlay:not(.hidden)"), () => page.evaluate(() => closeAboutDialog()));
    await page.evaluate(() => { if (typeof closeAboutDialog === "function") closeAboutDialog(); });
    await page.waitForFunction(() => state.connected && !state.sessionPreparing && !state.projectConnecting);
    await checkPartialDeletion(page);
    await capture(page, "composer-quote-edit");
    await checkRemoveButton(page);
    await checkEmptyQuote(page);
    await checkDeletionEdges(page);
    await page.evaluate(() => {
      els.input.value = "请按引用计划继续，保留已经完成的部分。";
      ChatComposer.addQuote("计划：\n1. 检查输入框引用逻辑\n2. 支持删除部分文字或整段引用\n3. 验证草稿恢复");
    });
    await capture(page, "composer-quote-final");
  } catch (error) {
    await capture(page, "composer-quote-failure");
    throw error;
  } finally {
    await browser.close();
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
