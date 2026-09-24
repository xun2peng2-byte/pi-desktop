"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");

const {
  CODEX_USAGE_URL,
  createCodexAccountService,
  normalizeCodexUsage,
} = require("../src/main/codex-account");

function accessToken(accountId) {
  const claim = { "https://api.openai.com/auth": { chatgpt_account_id: accountId } };
  return `header.${Buffer.from(JSON.stringify(claim)).toString("base64url")}.signature`;
}

test("Codex account uses Pi OAuth and reads official usage windows", async () => {
  const token = accessToken("account-123");
  const calls = [];
  const runtime = {
    listCredentials: async () => [{ providerId: "openai-codex", type: "oauth" }],
    login: async (providerId, type, interaction) => {
      calls.push(["login", providerId, type, await interaction.prompt({
        type: "select",
        options: [{ id: "browser", label: "Browser" }],
      })]);
      interaction.notify({ type: "auth_url", url: "https://auth.openai.com/oauth/authorize" });
    },
    logout: async (providerId) => calls.push(["logout", providerId]),
    getAuth: async () => ({ auth: { apiKey: token } }),
  };
  const service = createCodexAccountService({
    resolvePiCli: () => "/unused/dist/cli.js",
    getAgentDir: () => "/agent",
    createRuntime: async ({ authPath }) => {
      calls.push(["runtime", authPath]);
      return runtime;
    },
    openExternal: async (url) => calls.push(["open", url]),
    isBrowserCallbackAvailable: async () => true,
    fetch: async (url, options) => {
      calls.push(["fetch", url, options.headers]);
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          plan_type: "pro",
          rate_limit: {
            allowed: true,
            limit_reached: false,
            primary_window: { used_percent: 42, limit_window_seconds: 18000, reset_at: 1735689600 },
            secondary_window: { used_percent: 5, limit_window_seconds: 604800, reset_at: 1736208000 },
          },
          credits: { has_credits: true, unlimited: false, balance: "12.50" },
          additional_rate_limits: [{
            limit_name: "codex_spark",
            metered_feature: "codex_spark",
            rate_limit: {
              allowed: true,
              limit_reached: false,
              primary_window: { used_percent: 10, limit_window_seconds: 86400, reset_at: 1735776000 },
            },
          }],
        }),
      };
    },
  });

  assert.deepEqual(await service.status(), { connected: true });
  assert.deepEqual(await service.login(), { connected: true });
  const usage = await service.usage();
  assert.equal(usage.planType, "pro");
  assert.deepEqual(usage.limits.map((limit) => limit.id), ["codex", "codex_spark"]);
  assert.deepEqual(usage.limits[0].primary, {
    usedPercent: 42,
    windowMinutes: 300,
    resetsAt: 1735689600,
  });
  assert.deepEqual(usage.credits, { hasCredits: true, unlimited: false, balance: "12.50" });
  const marks = Object.values(usage.timings);
  assert.equal(marks.length, 4);
  assert.deepEqual(marks, [...marks].sort((a, b) => a - b));
  assert.deepEqual(await service.logout(), { connected: false });

  assert.deepEqual(calls.find((call) => call[0] === "login"), ["login", "openai-codex", "oauth", "browser"]);
  assert.deepEqual(calls.find((call) => call[0] === "open"), ["open", "https://auth.openai.com/oauth/authorize"]);
  const request = calls.find((call) => call[0] === "fetch");
  assert.equal(request[1], CODEX_USAGE_URL);
  assert.equal(request[2].Authorization, `Bearer ${token}`);
  assert.equal(request[2]["ChatGPT-Account-Id"], "account-123");
});

test("Codex usage rejects malformed window data", () => {
  assert.throws(
    () => normalizeCodexUsage({ rate_limit: { primary_window: { used_percent: "42" } } }),
    /used_percent/
  );
});

for (const stage of ["获取登录凭据", "读取额度响应正文"]) {
  test(`Codex usage shares its deadline with ${stage}`, async (t) => {
    const controller = new AbortController();
    t.mock.method(AbortSignal, "timeout", (ms) => {
      assert.equal(ms, 15000);
      return controller.signal;
    });
    let reachedStage;
    const ready = new Promise(resolve => { reachedStage = resolve; });
    const waitForAbort = (signal) => new Promise((_resolve, reject) => {
      assert.equal(signal, controller.signal);
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      reachedStage();
    });
    const service = createCodexAccountService({
      getAgentDir: () => "/unused",
      createRuntime: async () => ({
        getAuth: async (_provider, { signal }) => stage === "获取登录凭据"
          ? waitForAbort(signal) : { auth: { apiKey: accessToken("account") } },
      }),
      fetch: async (_url, { signal }) => {
        assert.equal(stage, "读取额度响应正文", "Must not fetch before authentication completes");
        return { ok: true, text: () => waitForAbort(signal) };
      },
    });
    const pending = service.usage();
    await ready;
    controller.abort(new Error("diagnostic deadline"));
    await assert.rejects(pending, error => {
      assert.equal(error.message, `读取 Codex 额度超时（${stage}）`);
      const detail = JSON.parse(error.detail);
      assert.equal(detail.stage, stage);
      assert.ok(detail.elapsedMs >= 0);
      return true;
    });
  });
}

test("Codex usage follows fetch changes after service creation (proxy on/off)", async () => {
  const originalFetch = globalThis.fetch;
  const requests = [];
  const fetchFor = (name) => async (url) => {
    requests.push([name, url]);
    return { ok: true, text: async () => JSON.stringify({ plan_type: name, rate_limit: {} }) };
  };
  try {
    globalThis.fetch = fetchFor("initial");
    const service = createCodexAccountService({
      getAgentDir: () => "/agent",
      createRuntime: async () => ({ getAuth: async () => ({ auth: { apiKey: accessToken("account") } }) }),
    });
    globalThis.fetch = fetchFor("proxy");
    assert.equal((await service.usage()).planType, "proxy");
    globalThis.fetch = fetchFor("direct");
    assert.equal((await service.usage()).planType, "direct");
    assert.deepEqual(requests, [["proxy", CODEX_USAGE_URL], ["direct", CODEX_USAGE_URL]]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Codex account surfaces malformed credentials and API responses", async () => {
  const validPayload = {
    rate_limit: { primary_window: null, secondary_window: null },
    additional_rate_limits: [],
  };
  assert.throws(() => normalizeCodexUsage(null), /不是 JSON 对象/);
  assert.throws(() => normalizeCodexUsage({ rate_limit: null }), /rate_limit/);
  assert.throws(() => normalizeCodexUsage({ ...validPayload, credits: "bad" }), /credits/);
  assert.throws(() => normalizeCodexUsage({ ...validPayload, additional_rate_limits: {} }), /additional_rate_limits/);
  assert.throws(() => normalizeCodexUsage({ ...validPayload, additional_rate_limits: [null] }), /additional_rate_limits/);

  const createService = (auth, response, openExternal = async () => {}) => createCodexAccountService({
    getAgentDir: () => "/agent",
    createRuntime: async () => ({
      listCredentials: async () => [],
      getAuth: async () => auth,
      login: async () => {},
      logout: async () => {},
    }),
    openExternal,
    isBrowserCallbackAvailable: async () => true,
    fetch: async () => response,
  });
  assert.deepEqual(await createService(undefined, {}).status(), { connected: false });
  await assert.rejects(createService(undefined, {}).usage(), /尚未登录/);
  await assert.rejects(createService({ auth: { apiKey: "bad" } }, {}).usage(), /账户 ID/);
  await assert.rejects(
    createService({ auth: { apiKey: accessToken("account") } }, { ok: false, status: 429, text: async () => "busy" }).usage(),
    /HTTP 429/
  );
  await assert.rejects(
    createService({ auth: { apiKey: accessToken("account") } }, { ok: true, status: 200, text: async () => "{" }).usage(),
    /无效 JSON/
  );

  const browserService = createCodexAccountService({
    getAgentDir: () => "/agent",
    createRuntime: async () => ({
      login: async (_provider, _type, interaction) => interaction.prompt({ type: "select", options: [] }),
    }),
    openExternal: async () => {},
    isBrowserCallbackAvailable: async () => true,
  });
  await assert.rejects(browserService.login(), /浏览器登录/);

  const cancelledService = createCodexAccountService({
    getAgentDir: () => "/agent",
    createRuntime: async () => ({
      login: async (_provider, _type, interaction) => {
        const abort = new AbortController();
        const pending = interaction.prompt({ type: "manual_code", signal: abort.signal });
        abort.abort();
        return pending;
      },
    }),
    openExternal: async () => {},
    isBrowserCallbackAvailable: async () => true,
  });
  await assert.rejects(cancelledService.login(), /Login cancelled/);

  const openFailureService = createCodexAccountService({
    getAgentDir: () => "/agent",
    createRuntime: async () => ({
      login: async (_provider, _type, interaction) => interaction.notify({ type: "auth_url", url: "https://auth.openai.com" }),
    }),
    openExternal: () => {
      throw new Error("blocked");
    },
    isBrowserCallbackAvailable: async () => true,
  });
  await assert.rejects(openFailureService.login(), /无法打开 Codex 登录页/);

  const deviceCode = [];
  const deviceService = createCodexAccountService({
    getAgentDir: () => "/agent",
    createRuntime: async () => ({
      login: async (_provider, _type, interaction) => {
        assert.equal(await interaction.prompt({
          type: "select",
          options: [{ id: "device_code", label: "Device code" }],
        }), "device_code");
        interaction.notify({
          type: "device_code",
          userCode: "ABCD-EFGH",
          verificationUri: "https://auth.openai.com/codex/device",
        });
      },
    }),
    openExternal: async (url) => deviceCode.push(url),
    isBrowserCallbackAvailable: async () => false,
    onDeviceCode: (event) => deviceCode.push(event.userCode),
  });
  assert.deepEqual(await deviceService.login(), { connected: true });
  assert.deepEqual(deviceCode, ["ABCD-EFGH", "https://auth.openai.com/codex/device"]);
});
