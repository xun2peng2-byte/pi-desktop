"use strict";

// test_run(ui=true): exercises /compact over real Pi RPC against a loopback Responses endpoint.
/* global api, composerSendPending, connectTo, els, state, switchToSession */
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const http = require("node:http");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { chromium } = require("playwright-core");

const PROVIDER = "compact-fixture";
const API = "openai-responses";
const MODEL = "codex/gpt-6.2-sol";
const OTHER_MODEL = "codex/gpt-6.2-astra";
const API_KEY = "loopback-test-key";
const INSTRUCTIONS = "保留本轮的实现决定";
const OLD_ANSWER = "old assistant history";
const ENCRYPTED = { type: "compaction", id: "cmp_fixture", encrypted_content: "encrypted-fixture" };
const USAGE = { input_tokens: 320, output_tokens: 24, total_tokens: 344 };

async function fixtureSession(root) {
  const cwd = path.join(root, "compact-project");
  const file = path.join(root, "sessions", "compact-fixture.jsonl");
  await fs.mkdir(cwd);
  await fs.mkdir(path.dirname(file), { recursive: true });
  const now = Date.now();
  const timestamp = new Date(now).toISOString();
  const entries = [{ type: "session", version: 3, id: randomUUID(), cwd, timestamp }];
  const append = (entry) => entries.push({ ...entry, id: randomUUID(), parentId: entries.at(-1).type === "session" ? null : entries.at(-1).id, timestamp });
  append({ type: "model_change", provider: PROVIDER, modelId: MODEL });
  append({ type: "message", message: { role: "user", content: "older user message", timestamp: now } });
  append({ type: "message", message: {
    role: "assistant", content: [{ type: "text", text: OLD_ANSWER }], api: API, provider: PROVIDER, model: MODEL,
    usage: { input: 20, output: 8, cacheRead: 0, cacheWrite: 0, totalTokens: 28, cost: { total: 0 } },
    stopReason: "stop", timestamp: now,
  } });
  append({ type: "message", message: { role: "user", content: "recent context ".repeat(7000), timestamp: now } });
  await fs.writeFile(file, entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
  return { cwd, file };
}

function responsesFixture() {
  const requests = [];
  const server = http.createServer(async (request, response) => {
    let data = "";
    for await (const chunk of request) data += chunk;
    const body = JSON.parse(data);
    requests.push({ path: request.url, authorization: request.headers.authorization, body });
    response.setHeader("content-type", "application/json");
    const successfulCompact = request.url === "/proxy/v1/responses/compact" && requests.length === 2;
    if (successfulCompact) {
      const kept = body.input.filter((item) => item.role === "user");
      response.end(JSON.stringify({ object: "response.compaction", output: [...kept, ENCRYPTED], usage: USAGE }));
    } else {
      response.writeHead(400);
      response.end(JSON.stringify({ error: { message: "compact-test-endpoint" } }));
    }
  });
  return { server, requests };
}

async function prepareConversation(page, root, baseUrl) {
  const session = await fixtureSession(root);
  const config = { api: API, apiKey: API_KEY, baseUrl, models: [MODEL, OTHER_MODEL].map((id) => ({
    id, name: id, contextWindow: 256000, maxTokens: 16000,
  })) };
  await page.waitForFunction(() => typeof connectTo === "function" && els.boot.classList.contains("hidden"));
  const saved = await page.evaluate(({ id, config }) => api.saveProvider(id, null, config), { id: PROVIDER, config });
  assert.equal(saved.ok, true, saved.error);
  assert.equal(await page.evaluate((cwd) => connectTo(cwd), session.cwd), true);
  assert.equal(await page.evaluate((file) => switchToSession(file), session.file), true);
  await page.waitForFunction((model) => state.session?.model?.id === model, MODEL);
  return session.file;
}

async function checkShortcut(page, requests) {
  const input = page.locator("#input");
  await input.fill("/c");
  await page.locator("#slash-popup .selected .slash-name").filter({ hasText: "/compact" }).waitFor();
  await input.press("Tab");
  assert.equal(await input.evaluate((element) => element.value), "/compact ");
  await input.fill(`/compact ${INSTRUCTIONS}`);
  await input.press("Enter");
  await page.waitForFunction((text) => !composerSendPending && els.input.value === text, `/compact ${INSTRUCTIONS}`);
  assert.equal(requests.length, 1, "失败后应恢复压缩指令");
  await input.press("Enter");
  await page.waitForFunction(() => !composerSendPending && !els.input.value && !state.runPhase);
  assert.deepEqual(requests.map((request) => request.path), ["/proxy/v1/responses/compact", "/proxy/v1/responses/compact"]);
  assert.equal(requests[1].authorization, `Bearer ${API_KEY}`);
  assert.equal(requests[1].body.model, MODEL);
  assert.ok(requests[1].body.instructions.includes(INSTRUCTIONS));
  assert.ok(JSON.stringify(requests[1].body.input).includes(OLD_ANSWER));
}

async function checkReplay(page, requests, file) {
  const input = page.locator("#input");
  await input.fill("Check checkpoint replay");
  await input.press("Enter");
  await page.waitForFunction(() => !composerSendPending && !state.isStreaming);
  assert.equal(requests[2]?.path, "/proxy/v1/responses");
  assert.deepEqual(requests[2].body.input.find((item) => item.type === "compaction"), ENCRYPTED);
  assert.ok(requests[2].body.input.some((item) => JSON.stringify(item).includes("older user message")));
  const change = await page.evaluate(({ provider, modelId, file }) =>
    api.command({ type: "set_model", provider, modelId, __sessionFile: file }), { provider: PROVIDER, modelId: OTHER_MODEL, file });
  assert.equal(change.success, true, change.error);
  const context = await page.evaluate((file) => api.command({ type: "get_messages", __sessionFile: file }), file);
  assert.equal(context.success, true, context.error);
  assert.ok(JSON.stringify(context.data.messages).includes(OLD_ANSWER), "切换 GPT 模型应恢复原历史");
  assert.ok(!context.data.messages.some((message) => message.role === "compactionSummary"));
}

async function main() {
  const { CDP_PORT: port, PI_TEST_ROOT: root } = process.env;
  assert.ok(port && root, "请通过 test_run(ui=true) 运行");
  const { server, requests } = responsesFixture();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
  try {
    const page = browser.contexts().flatMap((context) => context.pages()).find((item) => item.url().includes("index.html"));
    assert.ok(page, "没有找到桌面窗口");
    const file = await prepareConversation(page, root, `http://127.0.0.1:${server.address().port}/proxy/v1`);
    await checkShortcut(page, requests);
    await checkReplay(page, requests, file);
    console.log("/compact 菜单、失败恢复、专用接口、续聊回放及模型切换检查通过");
  } finally {
    await browser.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
