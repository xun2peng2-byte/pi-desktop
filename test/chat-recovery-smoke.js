const fs = require("node:fs");
/* global state, queueState, els, sendTextPrompt, api, document, handleEvent, beginNewSession, switchToSession */
const http = require("node:http");
const assert = require("node:assert/strict");
const { chromium } = require("playwright-core");
const { runIsolatedTest } = require("../src/main/extensions/test-runner-core");
async function main() {
  const calls = [];
  const server = http.createServer(async (req, res) => {
    if (req.url === "/calls") return res.end(JSON.stringify(calls));
    let data = "";
    for await (const chunk of req) data += chunk;
    const user = JSON.parse(data)
      .messages.filter((x) => x.role === "user")
      .at(-1);
    const label = JSON.stringify(user).match(/QA-\w+/)?.[0] || "unknown";
    console.log("model", label);
    calls.push(label);
    res.writeHead(200, { "content-type": "text/event-stream" });
    const send = (delta, finish_reason = null) =>
      res.write(
        "data: " +
          JSON.stringify({
            id: "chatcmpl_" + calls.length,
            object: "chat.completion.chunk",
            model: "fixture",
            created: 1,
            choices: [{ index: 0, delta, finish_reason }],
          }) +
          "\n\n",
      );
    send({ role: "assistant" });
    send({ content: "answer " + label });
    const timer = setTimeout(
      () => {
        send({}, "stop");
        res.end("data: [DONE]\n\n");
      },
      label.includes("slow") ? 11000 : label.includes("background") ? 1400 : 50,
    );
    res.on("close", () => clearTimeout(timer));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const modelsFile = "test/chat-smoke-" + process.pid + ".json";
  const baseUrl = "http://127.0.0.1:" + server.address().port;
  fs.writeFileSync(
    modelsFile,
    JSON.stringify({
      providers: {
        fixture: {
          baseUrl: baseUrl + "/v1",
          api: "openai-completions",
          apiKey: "test",
          models: [{ id: "fixture", name: "Fixture", input: ["text"], reasoning: true }],
        },
      },
    }),
  );
  delete process.env.PI_DESKTOP_SMOKE_PROMPT;
  try {
    const run = await runIsolatedTest({
      cwd: process.cwd(),
      ui: true,
      modelsFile,
      command: "node test/chat-recovery-smoke.js child " + baseUrl,
      timeoutMs: 105000,
    });
    console.log(run.artifactDir, run.output);
    assert.equal(run.exitCode, 0);
  } finally {
    server.closeAllConnections();
    server.close();
    fs.unlinkSync(modelsFile);
  }
}
async function child() {
  const browser = await chromium.connectOverCDP("http://127.0.0.1:" + process.env.CDP_PORT);
  let page;
  try {
    for (let i = 0; i < 160 && !page; i++) {
      page = browser
        .contexts()[0]
        .pages()
        .find((p) => p.url().includes("index.html"));
      if (!page) await new Promise((r) => setTimeout(r, 100));
    }
    page.setDefaultTimeout(10000);
    page.on("pageerror", (e) => console.error("UI error", e.message));
    const info = () =>
      page.evaluate(() => [
        state.activeFile,
        state.isStreaming,
        state.connected,
        state.request.status,
        state.blocks.map((b) => [b.kind, b.text?.slice(0, 48), b.status]),
        queueState().items.map((i) => i.message),
        queueState().paused,
        els.input.value,
      ]);
    const sent = async (name) => {
      for (let i = 0; i < 100; i++) {
        const calls = await (await fetch(process.argv[3] + "/calls")).json();
        if (calls.includes(name)) return;
        await page.waitForTimeout(80);
      }
      throw Error("not sent " + name);
    };
    const send = (s) =>
      page.evaluate((msg) => {
        if (
          state.session?.model?.provider !== "fixture" ||
          state.session.model.id !== "fixture" ||
          state.session.backend !== "pi"
        )
          throw Error("unexpected provider");
        return sendTextPrompt(msg);
      }, s);
    const idle = () =>
      page.waitForFunction(() => state.connected && !state.isStreaming && state.request.status !== "sending");
    await page.waitForFunction(() => typeof state !== "undefined" && state.connected, null, { timeout: 25000 });
    await send("QA-first");
    await sent("QA-first");
    await idle();
    const [file] = await info();
    console.log("initial", await info());
    await page.locator("#input").fill("draft-123");
    const result = await page.evaluate(() => api.setSystemProxy(!state.systemProxyEnabled));
    console.log("proxy", result.ok, result.error, result.enabled, result.canceled);
    if (result.ok && !result.canceled) {
      await page.waitForFunction(() => !state.connected);
      await idle();
      assert.equal((await info())[0], file);
      assert.equal((await info()).at(-1), "draft-123");
      await page.evaluate(() => api.setSystemProxy(false));
      await page.waitForFunction(() => !state.connected);
      await idle();
    }
    await send("QA-slow1");
    await sent("QA-slow1");
    await send("QA-paused");
    await page.evaluate(() => document.activeElement.blur());
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => !state.isStreaming);
    await send("QA-direct");
    await sent("QA-direct");
    await idle();
    assert.deepEqual((await info())[5], ["QA-paused"]);
    await page.locator('[data-act="remove"]').first().click();
    await send("QA-slow2");
    await sent("QA-slow2");
    await send("QA-jump");
    assert.equal(await page.locator('[data-act="steer"]').count(), 1);
    await page.locator('[data-act="jump"]').first().click();
    await sent("QA-jump");
    await idle();
    console.log("jump done");
    await page.evaluate(() =>
      handleEvent({ type: "extension_ui_request", id: "mock-ui", method: "confirm", title: "approve?" }),
    );
    assert.equal(await page.evaluate(() => document.activeElement.id), "modal");
    await page.locator("#modal-overlay").click({ position: { x: 5, y: 5 } });
    assert.ok(await page.locator("#modal").isVisible());
    await page.keyboard.press("Escape");
    assert.ok(!(await page.locator("#modal").isVisible()));
    await page.evaluate(() => handleEvent({ type: "compaction_end", error: "QA-compact-error" }));
    console.log(
      "notices",
      await page.evaluate(() => [
        state.blocks.at(-1).kind,
        state.blocks.at(-1).text,
        document.querySelector(".notice.error")?.outerHTML?.slice(0, 200),
      ]),
    );
    await page
      .locator("#chat .notice.error")
      .filter({ hasText: "QA-compact-error" })
      .waitFor({ state: "visible", timeout: 2000 });
    await send("QA-background");
    await sent("QA-background");
    await send("QA-next");
    await send("QA-last");
    await page.evaluate(() => beginNewSession());
    await page.waitForFunction((f) => state.connected && state.activeFile !== f && !state.sessionPreparing, file);
    await sent("QA-last");
    assert.equal(await page.evaluate(() => state.blocks.length), 0);
    await page.waitForTimeout(400);
    await page.evaluate((f) => switchToSession(f), file);
    console.log("background done", await info());
    assert.equal((await info())[0], file);
    const calls = await (await fetch(process.argv[3] + "/calls")).json();
    assert.deepEqual(calls, [
      "QA-first",
      "QA-slow1",
      "QA-direct",
      "QA-slow2",
      "QA-jump",
      "QA-background",
      "QA-next",
      "QA-last",
    ]);
  } catch (e) {
    console.log(
      "failure",
      await page?.evaluate(() => [
        document.body.innerText.slice(-650),
        state.activeFile,
        state.connected,
        state.isStreaming,
        state.request,
        queueState().items.map((i) => i.message),
      ]),
    );
    throw e;
  } finally {
    await browser.close();
  }
}
(process.argv.includes("child") ? child() : main()).catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
