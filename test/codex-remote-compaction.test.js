"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const test = require("node:test");

const ROOT = path.join(__dirname, "..");
const EXTENSION_PATH = path.join(ROOT, "src", "main", "extensions", "codex-remote-compaction.ts");
const PI_DIR = fs.mkdtempSync(path.join(process.env.PI_TEST_ARTIFACT_DIR || os.tmpdir(), "pi-codex-runtime-"));
fs.cpSync(path.join(ROOT, "vendor", "pi"), PI_DIR, { recursive: true, verbatimSymlinks: true });
test.after(() => fs.rmSync(PI_DIR, { recursive: true, force: true }));
const REMOTE_KIND = "pi-desktop.codex-remote-compaction";
const REMOTE_SUMMARY = "[PI Desktop: OpenAI Codex remote compaction]";

const { applyCodexCompactionPatch } = require("../tools/pi-codex-compaction-patch");

function codexModel() {
  return {
    id: "gpt-5.4",
    name: "GPT-5.4",
    api: "openai-codex-responses",
    provider: "openai-codex",
    baseUrl: "https://chatgpt.com/backend-api",
    reasoning: true,
    input: ["text"],
    cost: { input: 5, output: 20, cacheRead: 0.5, cacheWrite: 0 },
    contextWindow: 200000,
    maxTokens: 32000,
  };
}

function oauthToken() {
  const claims = Buffer.from(JSON.stringify({
    "https://api.openai.com/auth": { chatgpt_account_id: "acct_test" },
  })).toString("base64url");
  return `header.${claims}.signature`;
}

function compactionResponse(id = "cmp_1") {
  const events = [
    { type: "response.output_item.done", item: { type: "compaction", id, encrypted_content: "opaque" } },
    {
      type: "response.completed",
      response: { service_tier: "default", usage: { input_tokens: 20, output_tokens: 4, total_tokens: 24 } },
    },
  ];
  return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), { status: 200 });
}

function preparation() {
  return {
    firstKeptEntryId: "keep-1",
    messagesToSummarize: [{
      role: "user",
      content: [{ type: "text", text: "old request" }],
      timestamp: 1,
    }],
    turnPrefixMessages: [],
    isSplitTurn: false,
    tokensBefore: 120000,
    fileOps: { read: new Set(["old.txt"]), edited: new Set(["new.txt"]) },
    settings: { enabled: true, reserveTokens: 16000, keepRecentTokens: 20000 },
  };
}

function bindRunner(runner, model, notifications) {
  runner.bindCore({
    sendMessage() {},
    sendUserMessage() {},
    appendEntry() {},
    setSessionName() {},
    getSessionName() { return undefined; },
    setLabel() {},
    getActiveTools() { return ["read"]; },
    getAllTools() {
      return [{ name: "read", description: "Read a file", parameters: { type: "object", properties: {} } }];
    },
    setActiveTools() {},
    refreshTools() {},
    getCommands() { return []; },
    async setModel() { return true; },
    getThinkingLevel() { return "high"; },
    setThinkingLevel() {},
  }, {
    getModel: () => model,
    getScopedModels: () => [],
    isIdle: () => true,
    isProjectTrusted: () => true,
    getSignal: () => undefined,
    abort() {},
    hasPendingMessages: () => false,
    shutdown() {},
    getContextUsage: () => undefined,
    compact() {},
    getSystemPrompt: () => "system instructions",
  });
  runner.setUIContext({
    notify(message, type) { notifications.push({ message, type }); },
  }, "rpc");
}

async function createRunner(options = {}) {
  const [{ loadExtensions }, { ExtensionRunner }] = await Promise.all([
    import(pathToFileURL(path.join(PI_DIR, "dist/core/extensions/loader.js"))),
    import(pathToFileURL(path.join(PI_DIR, "dist/core/extensions/runner.js"))),
  ]);
  const loaded = await loadExtensions([EXTENSION_PATH], ROOT);
  assert.deepEqual(loaded.errors, []);
  const branch = options.branch || [];
  const sessionManager = {
    getSessionId: () => "session-test",
    getBranch: () => branch,
    buildContextEntries: () => {
      const latest = [...branch].reverse().find((entry) => entry.type === "compaction");
      return latest ? [latest] : branch;
    },
    appendCompaction(summary, firstKeptEntryId, tokensBefore, details, fromHook, usage) {
      branch.push({
        type: "compaction",
        id: `remote-${branch.length}`,
        parentId: branch[branch.length - 1]?.id || null,
        timestamp: new Date().toISOString(),
        summary,
        firstKeptEntryId,
        tokensBefore,
        details,
        fromHook,
        usage,
      });
      return `remote-${branch.length - 1}`;
    },
  };
  const modelRegistry = {
    getApiKeyAndHeaders: async () => ({ ok: true, apiKey: oauthToken() }),
    registerProvider(_name, config) { this.subscriptionStream = config.streamSimple; },
  };
  const extensions = [...loaded.extensions, ...(options.extraExtensions || [])];
  const runner = new ExtensionRunner(extensions, loaded.runtime, ROOT, sessionManager, modelRegistry);
  const notifications = [];
  bindRunner(runner, options.model || codexModel(), notifications);
  return { runner, notifications, modelRegistry };
}

test("Codex remote compaction wins before later Magic Context handler", async () => {
  assert.equal(applyCodexCompactionPatch(PI_DIR).ok, true);
  let magicCalled = false;
  const magic = {
    path: "magic-context",
    handlers: new Map([["session_before_compact", [() => {
      magicCalled = true;
      return { cancel: true };
    }]]]),
  };
  const { runner } = await createRunner({ extraExtensions: [magic] });
  const originalFetch = global.fetch;
  let request;
  global.fetch = async (url, init) => {
    request = { url, init, body: JSON.parse(init.body) };
    return compactionResponse();
  };
  try {
    const result = await runner.emit({
      type: "session_before_compact",
      preparation: preparation(),
      branchEntries: [],
      reason: "threshold",
      willRetry: false,
      signal: new AbortController().signal,
    });
    assert.equal(magicCalled, true);
    assert.equal(result.compaction.summary, REMOTE_SUMMARY);
    assert.equal(result.compaction.details.kind, REMOTE_KIND);
    assert.deepEqual(result.compaction.details.readFiles, ["old.txt"]);
    assert.deepEqual(result.compaction.details.modifiedFiles, ["new.txt"]);
    assert.equal(request.url, "https://chatgpt.com/backend-api/codex/responses");
    assert.equal(request.body.model, "gpt-5.4");
    assert.equal(request.body.stream, true);
    assert.equal(request.body.store, false);
    assert.equal(request.body.instructions, "system instructions");
    assert.equal(request.body.input[0].role, "user");
    assert.equal(request.body.input.at(-1).type, "compaction_trigger");
    assert.equal(request.body.tools[0].name, "read");
    assert.equal(request.init.headers.get("chatgpt-account-id"), "acct_test");
    assert.equal(request.init.headers.get("x-codex-beta-features"), "remote_compaction_v2");
    assert.equal(request.init.headers.get("accept"), "text/event-stream");
  } finally {
    global.fetch = originalFetch;
  }
});

test("opaque compaction output replaces the marker in later Codex requests", async () => {
  const details = {
    kind: REMOTE_KIND,
    version: 1,
    provider: "openai-codex",
    model: "gpt-5.4",
    output: [{ type: "compaction", id: "cmp_1", encrypted_content: "opaque" }],
    readFiles: [],
    modifiedFiles: [],
  };
  const branch = [{ type: "compaction", summary: REMOTE_SUMMARY, details }];
  const { runner } = await createRunner({ branch });
  const payload = {
    model: "gpt-5.4",
    input: [
      { role: "user", content: [{ type: "input_text", text: `<summary>${REMOTE_SUMMARY}</summary>` }] },
      { role: "user", content: [{ type: "input_text", text: "recent" }] },
    ],
  };
  const replayed = await runner.emitBeforeProviderRequest(payload);
  assert.deepEqual(replayed.input, [details.output[0], payload.input[1]]);
});

test("remote failure cancels compaction visibly instead of falling back", async () => {
  let magicCalled = false;
  const magic = {
    path: "magic-context",
    handlers: new Map([["session_before_compact", [() => {
      magicCalled = true;
      return { compaction: { summary: "fallback" } };
    }]]]),
  };
  const { runner, notifications } = await createRunner({ extraExtensions: [magic] });
  const originalFetch = global.fetch;
  global.fetch = async () => new Response("backend unavailable", { status: 503 });
  try {
    const result = await runner.emit({
      type: "session_before_compact",
      preparation: preparation(),
      branchEntries: [],
      reason: "threshold",
      willRetry: false,
      signal: new AbortController().signal,
    });
    assert.deepEqual(result, { cancel: true });
    assert.equal(magicCalled, false);
    assert.match(notifications[0].message, /503.*backend unavailable/);
    assert.equal(notifications[0].type, "error");
  } finally {
    global.fetch = originalFetch;
  }
});

test("Codex replaces a Magic Context compaction marker before provider request", async () => {
  const timestamp = "2026-01-01T00:00:00.000Z";
  const branch = [
    { type: "model_change", id: "m1", parentId: null, timestamp, provider: "openai-codex", modelId: "gpt-5.4" },
    { type: "message", id: "old", parentId: "m1", timestamp, message: { role: "user", content: [{ type: "text", text: "old" }], timestamp: 1 } },
    { type: "message", id: "keep", parentId: "old", timestamp, message: { role: "user", content: [{ type: "text", text: "keep" }], timestamp: 2 } },
    {
      type: "compaction",
      id: "magic",
      parentId: "keep",
      timestamp,
      summary: "MAGIC SUMMARY",
      firstKeptEntryId: "keep",
      tokensBefore: 100,
      details: { source: "magic-context" },
      fromHook: true,
    },
  ];
  const { runner } = await createRunner({ branch });
  const originalFetch = global.fetch;
  global.fetch = async () => compactionResponse("cmp_magic");
  try {
    const payload = {
      model: "gpt-5.4",
      input: [{ role: "user", content: [{ type: "input_text", text: "MAGIC SUMMARY" }] }],
    };
    const replaced = await runner.emitBeforeProviderRequest(payload);
    assert.equal(replaced.input[0].type, "compaction");
    assert.equal(branch.at(-1).details.kind, REMOTE_KIND);
    assert.equal(branch.at(-1).firstKeptEntryId, "keep");
    const replayed = await runner.emitBeforeProviderRequest({
      input: [{ role: "user", content: [{ type: "input_text", text: REMOTE_SUMMARY }] }],
    });
    assert.equal(replayed.input[0].type, "compaction");
  } finally {
    global.fetch = originalFetch;
  }
});

test("session context applies opaque compaction only to its provider", async () => {
  const { buildSessionContext } = await import(pathToFileURL(path.join(PI_DIR, "dist/core/session-manager.js")));
  const timestamp = "2026-01-01T00:00:00.000Z";
  const details = {
    kind: REMOTE_KIND,
    version: 1,
    provider: "openai-codex",
    model: "gpt-5.4",
    output: [{ type: "compaction", encrypted_content: "opaque" }],
  };
  const base = [
    { type: "model_change", id: "m1", parentId: null, timestamp, provider: "openai-codex", modelId: "gpt-5.4" },
    { type: "message", id: "u1", parentId: "m1", timestamp, message: { role: "user", content: [{ type: "text", text: "old" }], timestamp: 1 } },
    { type: "message", id: "u2", parentId: "u1", timestamp, message: { role: "user", content: [{ type: "text", text: "kept" }], timestamp: 2 } },
    { type: "compaction", id: "c1", parentId: "u2", timestamp, summary: REMOTE_SUMMARY, firstKeptEntryId: "u2", tokensBefore: 100, details },
  ];
  const codexEntries = [
    ...base,
    { type: "model_change", id: "m2", parentId: "c1", timestamp, provider: "openai-codex", modelId: "gpt-5.4" },
  ];
  const otherEntries = [
    ...base,
    { type: "model_change", id: "m3", parentId: "c1", timestamp, provider: "anthropic", modelId: "claude" },
  ];

  const codex = buildSessionContext(codexEntries);
  assert.equal(codex.messages[0].role, "compactionSummary");
  assert.equal(codex.messages.some((message) => message.role === "user" && message.content[0].text === "old"), false);

  const other = buildSessionContext(otherEntries);
  assert.equal(other.messages.some((message) => message.role === "compactionSummary"), false);
  assert.equal(other.messages.some((message) => message.role === "user" && message.content[0].text === "old"), true);
  assert.equal(other.model.provider, "anthropic");
});

test("Pi Codex Fast follows persisted settings on normal and compaction requests", async (t) => {
  const root = fs.mkdtempSync(path.join(process.env.PI_TEST_ROOT || os.tmpdir(), "pi-codex-fast-"));
  const configFile = path.join(root, "desktop.json");
  const previousPath = process.env.PI_DESKTOP_CODEX_CONFIG_PATH;
  process.env.PI_DESKTOP_CODEX_CONFIG_PATH = configFile;
  t.after(() => {
    if (previousPath === undefined) delete process.env.PI_DESKTOP_CODEX_CONFIG_PATH;
    else process.env.PI_DESKTOP_CODEX_CONFIG_PATH = previousPath;
    fs.rmSync(root, { recursive: true, force: true });
  });
  const saveFast = (enabled) => fs.writeFileSync(configFile, JSON.stringify({ codexFastMode: enabled }));
  const { runner, notifications, modelRegistry } = await createRunner();
  const sendRequest = async (onRequest) => {
    let body;
    const stream = modelRegistry.subscriptionStream(codexModel(), { messages: [{ role: "user", content: [{ type: "text", text: "fixture" }], timestamp: 1 }] }, {
      apiKey: oauthToken(),
      transport: "sse",
      onPayload: (payload) => runner.emitBeforeProviderRequest(payload),
      fetch: async (_url, init) => {
        const json = init.headers.get("content-encoding") === "zstd"
          ? require("node:zlib").zstdDecompressSync(init.body).toString("utf8") : init.body;
        body = JSON.parse(json);
        await onRequest?.();
        return compactionResponse();
      },
    });
    const result = await stream.result();
    assert.notEqual(result.stopReason, "error", result.errorMessage);
    return { body, result };
  };
  let releaseFast;
  let notifyFastSent;
  const holdFastResponse = new Promise((resolve) => { releaseFast = resolve; });
  const fastSent = new Promise((resolve) => { notifyFastSent = resolve; });
  saveFast(true);
  const pendingFast = sendRequest(async () => { notifyFastSent(); await holdFastResponse; });
  await fastSent;
  saveFast(false);
  const standardRequest = await sendRequest();
  releaseFast();
  const fastRequest = await pendingFast;
  assert.equal(fastRequest.body.service_tier, "priority", "必须在实际 HTTP 请求中发送 priority");
  assert.equal(fastRequest.result.usage.serviceTier, "priority");
  assert.equal(fastRequest.result.usage.cost.total, 0.00045, "订阅额度折算 ×2.5");
  assert.equal(standardRequest.body.service_tier, undefined, "关闭后同一 Pi 频道的下一次请求恢复普通模式");
  assert.equal(fastRequest.result.usage.serviceTier, "priority", "并发普通请求和开关切换不能改动已发 Fast 请求");
  assert.equal(standardRequest.result.usage.serviceTier, "default");
  assert.equal(standardRequest.result.usage.cost.total, 0.00018);

  saveFast(true);
  const other = await createRunner({ model: { ...codexModel(), provider: "openai", api: "openai-responses" } });
  const payload = { input: [] };
  assert.deepEqual(await other.runner.emitBeforeProviderRequest(payload), payload, "不能影响 API Key 供应商");
  const originalFetch = global.fetch;
  let compactBody;
  global.fetch = async (_url, init) => {
    compactBody = JSON.parse(init.body);
    return compactionResponse();
  };
  try {
    const result = await runner.emit({ type: "session_before_compact", preparation: preparation(), branchEntries: [], signal: new AbortController().signal });
    assert.equal(compactBody.service_tier, "priority", "远程压缩也必须跟随 Fast");
    assert.equal(result.compaction.usage.serviceTier, "priority");
    assert.equal(result.compaction.usage.cost.total, 0.00045, "远程压缩同样折算 ×2.5");
  } finally {
    global.fetch = originalFetch;
  }

  fs.rmSync(configFile);
  assert.deepEqual(await runner.emitBeforeProviderRequest(payload), payload, "缺少设置文件默认关闭");
  fs.writeFileSync(configFile, "invalid JSON");
  await runner.emitBeforeProviderRequest(payload);
  assert.equal(notifications.at(-1).type, "error", "损坏配置必须给出可见错误");

  const modelsPath = path.join(root, "models.json");
  fs.writeFileSync(modelsPath, JSON.stringify({ providers: { "openai-codex": { modelOverrides: { "gpt-6.1-sol": { contextWindow: 1000000 } } } } }));
  const { ModelRuntime } = await import(pathToFileURL(path.join(PI_DIR, "dist/core/model-runtime.js")));
  const runtime = await ModelRuntime.create({ modelsPath, authPath: path.join(root, "auth.json"), refreshOnCreate: false, allowModelNetwork: false });
  const modelCount = runtime.getModels("openai-codex").length;
  runtime.registerProvider("openai-codex", { api: "openai-codex-responses", streamSimple: modelRegistry.subscriptionStream });
  assert.equal(runtime.getModels("openai-codex").length, modelCount, "只装饰请求流，保留官方模型目录");
  assert.equal(runtime.getError(), undefined);
  const model = runtime.getModel("openai-codex", "gpt-6.1-sol");
  assert.equal(model.contextWindow, 1000000);
  assert.equal(model.maxTokens, 128000, "覆盖上下文不能改动最大输出");
});
