"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const test = require("node:test");
const { resolvePiCli, resolvePiSdk } = require("../src/main/pi-path");
const { createLayout } = require("../src/main/extensions/test-runner-core");
const { createChatGPTStore, PROVIDER, modelCatalog } = require("../src/main/chatgpt-account");
const id = "gpt-6.3-astra";

test("Pi SDK uses the subscription catalog for chat, tools, Fast and compression without the old Codex endpoint", async t => {
  const { root: cwd, agentDir, sessionDir } = createLayout();
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const orig = globalThis.fetch;
  let session;
  t.after(async () => {
    if (session) await session.dispose();
    globalThis.fetch = orig;
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    fs.rmSync(cwd, { recursive: true, force: true });
  });
  const { ModelRuntime, createAgentSession, DefaultResourceLoader, SettingsManager, SessionManager } =
    await import(pathToFileURL(resolvePiSdk(resolvePiCli())).href);
  const store = createChatGPTStore(agentDir);
  const authPath = path.join(agentDir, "auth.json");
  fs.writeFileSync(authPath, JSON.stringify({
    "openai-codex": { type: "oauth", access: "unused", refresh: "unused", expires: Date.now() + 3600000 },
    openai: { type: "api_key", key: "sk-unrelated-test" },
  }));
  await store.change(data => {
    data.active = "test";
    data.accounts = [{ id: "test", tokens: { access: "subscription-test", expires: Date.now() + 3600000 },
      models: modelCatalog({ models: [{ slug: id, display_name: "GPT-6.3 Astra", visibility: "list",
        context_window: 272000, service_tiers: [{ id: "priority" }], supported_reasoning_levels: [{ effort: "low" }, { effort: "high" }] }] }) }];
  });
  const calls = [];
  globalThis.fetch = async (url, options) => {
    const body = JSON.parse(options.body);
    calls.push({ body, url: String(url), authorization: new Headers(options.headers).get("authorization") });
    const item = { id: "msg_test", type: "message", role: "assistant", content: [{ type: "output_text", text: "Summary OK" }] };
    const response = { id: "resp_test", status: "completed", service_tier: body.service_tier ? "fast" : "default", output: [item],
      usage: { input_tokens: 100, output_tokens: 3, total_tokens: 103 } };
    const events = [{ type: "response.created", response: { id: response.id, service_tier: "auto" } },
      { type: "response.output_item.added", output_index: 0, item: { ...item, content: [] } },
      { type: "response.output_item.done", output_index: 0, item },
      { type: "response.completed", response }];
    return new Response(events.map(e => "data: " + JSON.stringify(e) + "\n\n").join("") + "data: [DONE]\n\n",
      { headers: { "content-type": "text/event-stream" } });
  };
  const runtime = await ModelRuntime.create({ authPath, modelsPath: path.join(agentDir, "models.json"), allowModelNetwork: false });
  const settingsManager = SettingsManager.inMemory({ compaction: { enabled: true, keepRecentTokens: 6, reserveTokens: 16000 },
    retry: { enabled: false }, providerRetry: { maxRetries: 0 } });
  const resourceLoader = new DefaultResourceLoader({
    cwd, agentDir, settingsManager, noContextFiles: true, noExtensions: true, noSkills: true, noThemes: true, noPromptTemplates: true,
    additionalExtensionPaths: ["chatgpt.ts", "codex-remote-compaction.ts"].map(f => path.resolve(__dirname, "../src/main/extensions", f)),
    systemPrompt: "Test only.",
  });
  await resourceLoader.reload();
  const sessionManager = SessionManager.create(cwd, sessionDir);
  const result = await createAgentSession({ cwd, agentDir, modelRuntime: runtime, settingsManager, resourceLoader, sessionManager,
    thinkingLevel: "low" });
  session = result.session;
  assert.deepEqual(result.extensionsResult.errors, []);
  await session.bindExtensions({ uiContext: { notify: () => {} } });
  const model = runtime.getModel(PROVIDER, id);
  assert.ok(model);
  assert.equal(model.contextWindow, 512_000);
  assert.deepEqual((await runtime.getAvailable(PROVIDER)).map(m => m.id), [id]);
  assert.equal((await runtime.getAvailable("openai-codex")).length, 0);
  assert.ok((await runtime.getAvailable("openai")).length > 0);
  await session.setModel(model);
  await session.prompt("Remember that this is a local test.");
  assert.equal(session.messages.at(-1).stopReason, "stop", session.messages.at(-1).errorMessage);
  assert.equal(session.messages.at(-1).provider, PROVIDER);
  assert.equal(calls[0].body.service_tier, undefined);
  assert.ok(calls[0].body.input.some(i => i.type === "additional_tools"));
  await store.change(d => { d.accounts[0].fast = true; });
  await session.prompt("Please retain this second test message.");
  const usage = session.messages.at(-1).usage;
  assert.equal(usage.requestedServiceTier, "priority");
  assert.equal(usage.serviceTier, "fast");
  assert.equal(usage.tierSource, "response");
  await session.compact();
  assert.match(sessionManager.getBranch().findLast(e => e.type === "compaction").summary, /Summary OK/);
  await session.prompt("Only reply OK.");
  assert.equal(session.messages.at(-1).stopReason, "stop");
  assert.equal(calls.length, 4);
  for (const [index, call] of calls.entries()) {
    assert.equal(call.url, "https://api.openai.com/v1/responses");
    assert.equal(call.authorization, "Bearer subscription-test");
    assert.equal(call.body.model, id);
    assert.equal(call.body.service_tier, index ? "priority" : undefined);
    assert.equal(call.body.store, false);
    assert.equal(call.body.stream, true);
    assert.equal(call.body.tools, undefined);
    assert.equal(call.body.max_output_tokens, undefined);
    assert.equal(call.body.temperature, undefined);
    assert.ok(!call.body.input.some(i => i.role === "system" || i.type === "configuration_update"));
  }
  await store.change(d => { d.active = null; });
  await assert.rejects(session.prompt("Do not send."), /No API key|退出|not configured/);
  assert.equal(calls.length, 4);
});
