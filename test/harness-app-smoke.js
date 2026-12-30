"use strict";

/* global window, document, getComputedStyle, CSS, els, ChatFind, api, state, openGeneralSettings, AcpOrchestrator, buildBlockEl, queueState, appendPendingQueue, hasPendingQueue, removeQueuedItem, renderToolCard, revealSearchField, createBlocksFromMessages */
const assert = require("node:assert/strict");
const { chromium } = require("playwright-core");
const { runIsolatedTest } = require("../src/main/extensions/test-runner-core");

async function check() {
  const browser = await chromium.connectOverCDP("http://127.0.0.1:" + process.env.CDP_PORT);
  try {
    const context = browser.contexts()[0];
    let page;
    for (let attempt = 0; attempt < 120 && !page; attempt++) {
      page = context.pages().find(p => p.url().includes("index.html"));
      if (!page) await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.ok(page);
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.waitForFunction(() => typeof queueState === "function" && !!window.AcpOrchestrator && typeof openGeneralSettings === "function");
    const result = await page.evaluate(async () => {
      const el = buildBlockEl({ kind: "notice", level: "error", text: "请求失败", errorDetails: "<b>raw</b>" });
      const tool = document.createElement("div");
      renderToolCard(tool, { name: "ssh_exec", args: { command: "ls" }, status: "done", details: { review:
        { risk: "low", label: "SSH · 低风险", decision: "auto" } } });
      const queue = queueState();
      queue.paused = true;
      queue.items.push({ id: 7001, rawText: "first", message: "first" });
      const pending = hasPendingQueue();
      appendPendingQueue({ id: 7002, rawText: "second", message: "second" });
      const items = queue.items.map(x => x.message);
      const editable = !!document.querySelector('[data-qid="7002"] [data-act="edit"]:not([disabled])');
      const paused = queue.paused;
      removeQueuedItem(7002);
      removeQueuedItem(7001);
      await AcpOrchestrator.refresh();
      const policy = AcpOrchestrator.renderSubviewHtml();
      const prefs = await api.piWorkerConfigure({ allowedProviders: ["fixture"], allowParentModel: false });
      const built = createBlocksFromMessages([
        { role: "assistant", content: [{ type: "toolCall", id: "shell-fixture", name: "ssh_exec", arguments: { command: "du -sh /opt/example" } }] },
        { role: "toolResult", toolCallId: "shell-fixture", toolName: "ssh_exec", content: [{ type: "text", text: "done" }] },
      ]);
      const command = built.toolBlocks.get("shell-fixture");
      const group = command.group;
      state.toolBlocks.set(command.toolCallId, command);
      group.el = buildBlockEl(group);
      els.chat.append(group.el);
      state.sessionFilter = "example";
      await revealSearchField(state.activeFile, "example", "tool", command.toolCallId);
      const revealed = !!command.el?.classList.contains("expanded");
      await ChatFind.open({ query: "example", keepPosition: true });
      const hits = CSS.highlights.get("pi-chat-find")?.size || 0;
      ChatFind.close();
      group.el.remove();
      const thought = createBlocksFromMessages([{ role: "assistant", content: [
        { type: "thinking", thinking: "检查内部记录" },
      ] }]).blocks.find(b => b.kind === "assistant");
      state.blocks.push(thought);
      thought.el = buildBlockEl(thought);
      els.chat.append(thought.el);
      state.sessionFilter = "内部记录";
      await revealSearchField(state.activeFile, state.sessionFilter, "thinking");
      await ChatFind.open({ query: state.sessionFilter, keepPosition: true });
      const reasoning = thought.el.querySelector(".reasoning-row");
      const foundThinking = getComputedStyle(reasoning).display !== "none" && CSS.highlights.get("pi-chat-find")?.size > 0;
      ChatFind.close();
      thought.el.remove();
      state.blocks.pop();
      state.sessionFilter = "";
      await openGeneralSettings();
      return { pending, items, paused, editable, revealed, hits, foundThinking, prefs: prefs.allowedProviders, controls: policy.includes('data-worker-policy="lock"'),
        reviewModel: document.querySelector("#general-review-model")?.value,
        low: tool.querySelector(".tool-review-badge")?.textContent, folded: !el.querySelector("details").open,
        escaped: el.querySelector("pre").textContent, copy: !!el.querySelector(".copy-request-error"), file: !!state.activeFile };
    });
    console.log(JSON.stringify(result));
    assert.deepEqual(result.items, ["first", "second"]);
    assert.ok(result.revealed && result.hits > 0 && result.foundThinking);
    assert.ok(result.pending && result.paused && result.editable);
    assert.ok(result.folded && result.copy && result.controls);
    assert.equal(result.escaped, "<b>raw</b>");
    assert.equal(result.reviewModel, "");
    assert.match(result.low, /低风险/);
    assert.deepEqual(result.prefs, ["fixture"]);
    const access = page.locator("#general-full-access");
    assert.equal(await access.getAttribute("aria-pressed"), "false");
    await access.click();
    await page.locator("#app-modal-overlay").getByRole("button", { name: "取消" }).click();
    assert.equal(await page.evaluate(async () => (await api.getGeneralSettings()).settings.fullAccess), false);
    await access.click();
    await page.locator("#app-modal-overlay").getByRole("button", { name: "开启完全权限" }).click();
    await page.waitForSelector('#general-full-access[aria-pressed="true"]:enabled');
    assert.equal(await page.evaluate(async () => (await api.getGeneralSettings()).settings.fullAccess), true);
    await page.screenshot({ clip: await page.locator(".general-settings").boundingBox(), timeout: 6000,
      path: require("node:path").join(process.env.PI_TEST_ARTIFACT_DIR, "full-access.png") });
    await page.locator("#general-tab-terminal").click();
    assert.ok(await page.locator('#general-terminal-settings [aria-label="辅助审查模型"].pv-select-trigger').isDisabled());
    await page.locator("#general-close").click();
    await page.locator("#full-access-settings").click();
    await access.click();
    await page.waitForSelector('#general-full-access[aria-pressed="false"]:enabled');
    assert.equal(await page.evaluate(async () => (await api.getGeneralSettings()).settings.fullAccess), false);
    assert.ok(await page.locator("#full-access-settings").isHidden());
    console.log("完全权限：取消、开启、暂停辅助审查、从聊天返回和关闭均通过");
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
}

async function main() {
  if (process.argv[2] === "child") return check();
  const result = await runIsolatedTest({ cwd: process.cwd(), ui: true, command: "node test/harness-app-smoke.js child", timeoutMs: 70000 });
  console.log(result.output, result.artifactDir);
  assert.equal(result.exitCode, 0);
}
main().catch(error => { console.error(error); process.exitCode = 1; });
