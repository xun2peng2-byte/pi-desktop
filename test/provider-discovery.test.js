"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const {
  ProviderAutomation,
  OPENCODE_GO,
  checkOpenCodeGoKey,
  convertCcSwitchRows,
  discoveryUrls,
  enrichFromCatalog,
  normalizeDiscoveryPayload,
  parseTomlAssignments,
  resolveConfigValue,
} = require("../src/main/provider-automation");

function jsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
  };
}

const catalog = [
  {
    id: "gpt-5.4",
    name: "GPT-5.4",
    provider: "openai",
    api: "openai-responses",
    reasoning: true,
    thinkingLevelMap: { off: "none", low: "low", medium: "medium", high: "high", xhigh: "xhigh" },
    input: ["text", "image"],
    cost: { input: 2.5, output: 15, cacheRead: 0.25, cacheWrite: 0 },
    contextWindow: 272000,
    maxTokens: 128000,
  },
];

test("checkOpenCodeGoKey validates the key with a minimal chat request", async () => {
  let request;
  const check = await checkOpenCodeGoKey(" op_123 ", {
    fetch: async (url, options) => {
      request = { url, options };
      return jsonResponse(200, { id: "chatcmpl-1" });
    },
  });
  assert.deepEqual(check, { valid: true });
  assert.equal(request.url, `${OPENCODE_GO.baseUrl}/chat/completions`);
  assert.equal(request.options.headers.authorization, "Bearer op_123");
  assert.equal(request.options.headers["x-opencode-session"], "pi-desktop");
  assert.equal(request.options.headers["x-opencode-client"], "pi-desktop");
  assert.equal(JSON.parse(request.options.body).model, OPENCODE_GO.validationModel);
  assert.equal(JSON.parse(request.options.body).max_tokens, 1);
});

test("checkOpenCodeGoKey reports rejected and unreachable keys distinctly", async () => {
  const rejected = await checkOpenCodeGoKey("op_bad", {
    fetch: async () => jsonResponse(401, { error: { message: "invalid api key" } }),
  });
  assert.equal(rejected.valid, false);
  assert.equal(rejected.status, 401);
  assert.equal(rejected.detail, "invalid api key");
  assert.equal(rejected.unreachable, undefined);

  const offline = await checkOpenCodeGoKey("op_x", {
    fetch: async () => {
      throw new Error("getaddrinfo ENOTFOUND opencode.ai");
    },
  });
  assert.equal(offline.valid, false);
  assert.equal(offline.unreachable, true);
  assert.match(offline.detail, /ENOTFOUND/);
});

test("provider discovery resolves authentication and enriches models from the bundled catalog", async () => {
  let request;
  const automation = new ProviderAutomation({ remoteCatalogLoader: false,
    env: { API_TOKEN: "secret-value", TENANT: "desktop" },
    catalogLoader: async () => catalog,
    fetch: async (url, options) => {
      request = { url, options };
      return jsonResponse(200, { data: [{ id: "gpt-5.4" }] });
    },
  });
  const result = await automation.discoverModels({
    baseUrl: "https://proxy.example/v1/",
    api: "openai-responses",
    apiKey: "$API_TOKEN",
    headers: { "x-tenant": "${TENANT}" },
  });

  assert.equal(request.url, "https://proxy.example/v1/models");
  assert.equal(request.options.headers.authorization, "Bearer secret-value");
  assert.equal(request.options.headers["x-opencode-session"], undefined, "非 opencode 不加头");
  assert.equal(request.options.headers["x-tenant"], "desktop");
  assert.equal(result.discoveredCount, 1);
  assert.deepEqual(result.models[0], {
    id: "gpt-5.4",
    name: "GPT-5.4",
    reasoning: true,
    thinkingLevelMap: { off: "none", low: "low", medium: "medium", high: "high", xhigh: "xhigh" },
    input: ["text", "image"],
    cost: { input: 2.5, output: 15, cacheRead: 0.25, cacheWrite: 0 },
    contextWindow: 272000,
    maxTokens: 128000,
  });
});

test("provider discovery adds the opencode session header only for opencode hosts", async () => {
  const requests = [];
  const automation = new ProviderAutomation({ remoteCatalogLoader: false,
    catalogLoader: async () => [],
    fetch: async (url, options) => {
      requests.push({ url, options });
      return jsonResponse(200, { data: [{ id: "m" }] });
    },
  });
  await automation.discoverModels({ baseUrl: OPENCODE_GO.baseUrl, api: "openai-completions", apiKey: "op_1" });
  assert.equal(requests[0].options.headers["x-opencode-session"], "pi-desktop");

  await automation.discoverModels({
    baseUrl: OPENCODE_GO.baseUrl,
    api: "openai-completions",
    apiKey: "op_1",
    headers: { "X-OpenCode-Session": "user-session" },
  });
  assert.equal(requests[1].options.headers["X-OpenCode-Session"], "user-session");
  assert.equal(requests[1].options.headers["x-opencode-session"], undefined, "用户显式配置不覆盖");
});

test("provider discovery falls back from /v1/models to legacy /models only when missing", async () => {
  const requests = [];
  const automation = new ProviderAutomation({ remoteCatalogLoader: false,
    catalogLoader: async () => [],
    fetch: async (url) => {
      requests.push(url);
      return requests.length === 1
        ? jsonResponse(404, { error: { message: "not found" } })
        : jsonResponse(200, { data: [{ id: "local-model" }] });
    },
  });
  const result = await automation.discoverModels({
    baseUrl: "https://gateway.example",
    api: "openai-completions",
    apiKey: "",
  });

  assert.deepEqual(requests, ["https://gateway.example/v1/models", "https://gateway.example/models"]);
  assert.equal(result.models[0].id, "local-model");
  assert.deepEqual(discoveryUrls("https://generativelanguage.googleapis.com", "google-generative-ai"), [
    "https://generativelanguage.googleapis.com/v1beta/models",
    "https://generativelanguage.googleapis.com/v1/models",
    "https://generativelanguage.googleapis.com/models",
  ]);
  assert.deepEqual(discoveryUrls("https://api.example.com/api/anthropic", "anthropic-messages"), [
    "https://api.example.com/api/anthropic/v1/models",
    "https://api.example.com/api/anthropic/models",
    "https://api.example.com/v1/models",
    "https://api.example.com/models",
  ]);
});

test("model discovery normalizes Google limits and OpenRouter per-token pricing", () => {
  const models = normalizeDiscoveryPayload({
    models: [
      {
        name: "models/gemini-2.5-pro",
        displayName: "Gemini 2.5 Pro",
        inputTokenLimit: 1048576,
        outputTokenLimit: 65536,
      },
      {
        id: "vendor/reasoner",
        name: "Vendor Reasoner",
        context_length: 131072,
        pricing: { prompt: "0.000002", completion: "0.000008", input_cache_read: "0.0000002" },
        architecture: { input_modalities: ["text", "image"] },
        supports_reasoning: true,
      },
    ],
  });

  assert.deepEqual(models[0], {
    id: "gemini-2.5-pro",
    name: "Gemini 2.5 Pro",
    contextWindow: 1048576,
    maxTokens: 65536,
  });
  assert.deepEqual(models[1], {
    id: "vendor/reasoner",
    name: "Vendor Reasoner",
    contextWindow: 131072,
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 2, output: 8, cacheRead: 0.2, cacheWrite: 0 },
  });
});

test("catalog enrichment preserves manual values unless overwrite is explicit", () => {
  const source = [{ id: "gpt-5.4", name: "Internal GPT", cost: { input: 9, output: 9 } }];
  const preserved = enrichFromCatalog(source, { api: "openai-responses", baseUrl: "https://api.openai.com/v1" }, catalog);
  assert.equal(preserved.models[0].name, "Internal GPT");
  assert.deepEqual(preserved.models[0].cost, { input: 9, output: 9 });
  assert.equal(preserved.models[0].contextWindow, 272000);

  const replaced = enrichFromCatalog(
    source,
    { api: "openai-responses", baseUrl: "https://api.openai.com/v1" },
    catalog,
    { overwrite: true }
  );
  assert.equal(replaced.models[0].name, "GPT-5.4");
  assert.equal(replaced.models[0].cost.input, 2.5);
});

test("catalog enrichment preserves Anthropic adaptive thinking compatibility", () => {
  const result = enrichFromCatalog(
    [{ id: "claude-sonnet-4-6" }],
    { api: "anthropic-messages", baseUrl: "https://anthropic.example" },
    [{
      id: "claude-sonnet-4-6",
      provider: "anthropic",
      api: "anthropic-messages",
      reasoning: true,
      thinkingLevelMap: { max: "max" },
      compat: { forceAdaptiveThinking: true },
    }]
  );

  assert.equal(result.models[0].reasoning, true);
  assert.deepEqual(result.models[0].thinkingLevelMap, { max: "max" });
  assert.deepEqual(result.models[0].compat, { forceAdaptiveThinking: true });
});

test("CC Switch conversion handles Codex TOML and Claude environment models", () => {
  const codexSettings = {
    auth: { OPENAI_API_KEY: "codex-key" },
    config: [
      'model = "gpt-5.4"',
      'model_provider = "proxy"',
      "model_context_window = 272000",
      "[model_providers.proxy]",
      'base_url = "https://proxy.example/v1"',
      'wire_api = "responses"',
    ].join("\n"),
  };
  const rows = [
    { id: "codex-1", app_type: "codex", name: "Work", settings_config: JSON.stringify(codexSettings) },
    {
      id: "claude-1",
      app_type: "claude",
      name: "Claude Proxy",
      meta: JSON.stringify({ apiFormat: "openai_responses" }),
      settings_config: JSON.stringify({
        env: {
          ANTHROPIC_BASE_URL: "https://anthropic.example",
          ANTHROPIC_AUTH_TOKEN: "claude-key",
          ANTHROPIC_MODEL: "claude-sonnet-4-6",
          ANTHROPIC_DEFAULT_HAIKU_MODEL: "claude-haiku-4-5",
        },
      }),
    },
    {
      id: "opencode-1",
      app_type: "opencode",
      name: "OpenCode Proxy",
      settings_config: JSON.stringify({
        npm: "@ai-sdk/openai-compatible",
        options: { baseURL: "https://opencode.example/v1", apiKey: "opencode-key" },
        models: {
          "vision-reasoner": {
            name: "Vision Reasoner",
            limit: { context: 131072, output: 32768 },
            modalities: { input: ["text", "image"] },
            variants: { low: { reasoningEffort: "low" } },
          },
        },
      }),
    },
    {
      id: "openclaw-1",
      app_type: "openclaw",
      name: "OpenClaw Proxy",
      settings_config: JSON.stringify({
        baseUrl: "https://openclaw.example/v1",
        apiKey: "openclaw-key",
        api: "openai-responses",
        models: [{ id: "gpt-5.4", contextWindow: 200000 }],
      }),
    },
  ];
  const converted = convertCcSwitchRows(rows);

  assert.equal(converted.length, 4);
  assert.equal(converted[0].id, "ccswitch-codex-codex-1");
  assert.equal(converted[0].agent, "codex");
  assert.equal(converted[0].config.name, "Work");
  assert.equal(converted[0].config.api, "openai-responses");
  assert.equal(converted[0].config.models[0].contextWindow, 272000);
  assert.deepEqual(converted[1].config.models.map((model) => model.id), ["claude-sonnet-4-6", "claude-haiku-4-5"]);
  assert.equal(converted[1].config.apiKey, "claude-key");
  assert.equal(converted[1].config.api, "openai-responses");
  assert.equal(converted[2].config.api, "openai-completions");
  assert.deepEqual(converted[2].config.models[0], {
    id: "vision-reasoner",
    name: "Vision Reasoner",
    contextWindow: 131072,
    maxTokens: 32768,
    reasoning: true,
    input: ["text", "image"],
  });
  assert.equal(converted[3].config.api, "openai-responses");
  assert.equal(converted[3].config.models[0].contextWindow, 200000);
});

test("CC Switch scan identifies agents and import writes only selected providers in one batch", async (t) => {
  let DatabaseSync;
  try {
    ({ DatabaseSync } = require("node:sqlite"));
  } catch {
    t.skip("node:sqlite is unavailable");
    return;
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-provider-automation-"));
  const dbPath = path.join(dir, "cc-switch.db");
  const db = new DatabaseSync(dbPath);
  db.exec("CREATE TABLE providers (id TEXT PRIMARY KEY, app_type TEXT, name TEXT, settings_config TEXT, sort_index INTEGER, cost_multiplier TEXT)");
  db.exec("CREATE TABLE model_pricing (model_id TEXT PRIMARY KEY, display_name TEXT, input_cost_per_million TEXT, output_cost_per_million TEXT, cache_read_cost_per_million TEXT, cache_creation_cost_per_million TEXT)");
  const settings = JSON.stringify({
    auth: { OPENAI_API_KEY: "stored-key" },
    config: 'model = "gpt-5.4"\nmodel_provider = "proxy"\n[model_providers.proxy]\nbase_url = "https://proxy.example/v1"\nwire_api = "responses"',
  });
  db.prepare("INSERT INTO providers VALUES (?, ?, ?, ?, ?, ?)").run("row-1", "codex", "Imported", settings, 1, "1.2");
  db.prepare("INSERT INTO providers VALUES (?, ?, ?, ?, ?, ?)").run("row-2", "gemini", "Gemini Work", JSON.stringify({
    model: "gemini-2.5-pro",
    env: { GEMINI_BASE_URL: "https://gemini.example", GEMINI_API_KEY: "gemini-key" },
  }), 2, "1");
  db.prepare("INSERT INTO model_pricing VALUES (?, ?, ?, ?, ?, ?)").run("gpt-5.4", "GPT-5.4 CC", "2.75", "16", "0.3", "3.5");
  db.close();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  let saved;
  let saveCalls = 0;
  const store = {
    saveProviders(providers) {
      saveCalls += 1;
      saved = providers;
    },
  };
  const automation = new ProviderAutomation({ remoteCatalogLoader: false, ccSwitchDbPath: dbPath, catalogLoader: async () => catalog });
  const scan = automation.scanCcSwitch();
  const result = await automation.importCcSwitch(store, ["ccswitch-codex-row-1"]);

  assert.deepEqual(scan.candidates.map(({ id, agent, name }) => ({ id, agent, name })), [
    { id: "ccswitch-codex-row-1", agent: "codex", name: "Imported" },
    { id: "ccswitch-gemini-row-2", agent: "gemini", name: "Gemini Work" },
  ]);
  assert.equal(result.imported, 1);
  assert.equal(saveCalls, 1);
  assert.deepEqual(Object.keys(saved), ["ccswitch-codex-row-1"]);
  assert.equal(saved["ccswitch-codex-row-1"].apiKey, "stored-key");
  assert.equal(saved["ccswitch-codex-row-1"].models[0].cost.input, 3.3);
  assert.equal(saved["ccswitch-codex-row-1"].models[0].cost.cacheWrite, 4.2);
});

test("config interpolation does not execute command secrets", () => {
  assert.equal(resolveConfigValue("$TOKEN/$$literal", { TOKEN: "value" }), "value/$literal");
  assert.throws(() => resolveConfigValue("$MISSING", {}), /未设置环境变量：MISSING/);
  assert.throws(() => resolveConfigValue("!security find-generic-password"), /暂不执行命令型密钥/);
  const parsed = parseTomlAssignments('model = "gpt-5.4"\n[model_providers.proxy]\nwire_api = "responses"');
  assert.equal(parsed.root.model, "gpt-5.4");
  assert.equal(parsed.sections.get("model_providers.proxy").wire_api, "responses");
});
