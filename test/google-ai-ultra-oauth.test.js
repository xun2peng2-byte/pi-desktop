"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const { SUPPORTED_PI_VERSION, compatibilityStatus } = require("../tools/pi-compatibility");
const { resolvePiCli } = require("../tools/pi-runtime");
const { PiServices } = require("../src/main/pi-services");
const { BUILTIN_PROVIDER_NAMES, applyBuiltinProviderNames } = require("../src/main/channel-bundle");
const { resolveInitialCapabilities } = require("../src/main/app-ipc");
const { registerRuntimeIpc } = require("../src/main/runtime-ipc");

const ROOT = path.join(__dirname, "..");
const PI_DIR = path.join(ROOT, "vendor/pi");

test("vendor/pi 已升级至 1.9.0 并通过兼容自检，catalog 暴露 google-ai-ultra 官方订阅", async (t) => {
  assert.equal(SUPPORTED_PI_VERSION, "1.9.0");
  const status = compatibilityStatus(PI_DIR);
  assert.equal(status.verified, true);
  assert.equal(status.version, "1.9.0");

  const agentDir = fs.mkdtempSync(path.join(process.env.PI_TEST_ROOT || os.tmpdir(), "pi-google-ultra-"));
  t.after(() => fs.rmSync(agentDir, { recursive: true, force: true }));

  const services = new PiServices({
    resolvePiCli: () => resolvePiCli().cli,
    getAgentDir: () => agentDir,
    getCwd: () => ROOT,
  });

  const catalog = await services.catalog();
  assert.deepEqual(catalog.oauthLogins["google-ai-ultra"], {
    label: "Google AI Ultra",
    name: "Google AI Ultra plan",
    subscription: true,
  });

  const ultraIds = catalog.models
    .filter((model) => model.provider === "google-ai-ultra")
    .map((model) => model.id)
    .sort();
  assert.deepEqual(ultraIds, [
    "gemini-3.5-flash-lite",
    "gemini-4-carbon",
    "gemini-4-hydrogen",
    "gemini-4-neon",
  ]);

  // 未登录时 availableModels 不包含 google-ai-ultra
  const beforeModels = await services.availableModels();
  assert.equal(beforeModels.some((model) => model.provider === "google-ai-ultra"), false);

  // 写入 google-ai-ultra OAuth 凭据后 availableModels 立即包含 4 个官方订阅模型，登出后消失
  fs.writeFileSync(
    path.join(agentDir, "auth.json"),
    JSON.stringify({
      "google-ai-ultra": {
        type: "oauth",
        access: "test-access-token",
        refresh: "test-refresh-token",
        expires: Date.now() + 3600_000,
      },
    }, null, 2),
  );
  const afterLoginModels = await services.availableModels();
  assert.deepEqual(
    afterLoginModels.filter((model) => model.provider === "google-ai-ultra").map((model) => model.id).sort(),
    ultraIds,
  );

  await services.logoutOAuth("google-ai-ultra");
  const afterLogoutModels = await services.availableModels();
  assert.equal(afterLogoutModels.some((model) => model.provider === "google-ai-ultra"), false);
});

test("PiServices.loginOAuth 走真实 google-ai-ultra 回调服务器，支持启动授权与取消清理", async (t) => {
  const agentDir = fs.mkdtempSync(path.join(process.env.PI_TEST_ROOT || os.tmpdir(), "pi-google-ultra-cancel-"));
  t.after(() => fs.rmSync(agentDir, { recursive: true, force: true }));

  let openedUrl = null;
  let onAuthUrl;
  const authUrlReady = new Promise((resolve) => { onAuthUrl = resolve; });

  const services = new PiServices({
    resolvePiCli: () => resolvePiCli().cli,
    getAgentDir: () => agentDir,
    getCwd: () => ROOT,
    openExternal: (url) => {
      openedUrl = url;
      onAuthUrl(url);
    },
  });

  const loginPromise = services.loginOAuth("google-ai-ultra");
  await authUrlReady;
  assert.ok(openedUrl);
  const parsed = new URL(openedUrl);
  assert.equal(parsed.origin, "https://accounts.google.com");
  assert.equal(parsed.pathname, "/o/oauth2/v2/auth");
  assert.equal(parsed.searchParams.get("code_challenge_method"), "S256");
  assert.match(parsed.searchParams.get("scope") || "", /generative-language\.peruserquota/);
  assert.match(parsed.searchParams.get("redirect_uri") || "", /^http:\/\/127\.0\.0\.1:\d+\/oauth2callback$/);

  services.loginController.abort();
  await assert.rejects(loginPromise, /取消|cancel|abort/i);
  assert.equal(services.loginController, null);
});

test("PiServices.loginOAuth 在打开浏览器失败时立即中止并给出可读错误", async () => {
  const runtime = {
    getProvider: () => ({ auth: { oauth: { name: "Google AI Ultra plan", isSubscription: true } } }),
    login: (_providerId, _type, interaction) => new Promise((_resolve, reject) => {
      interaction.signal.addEventListener("abort", () => reject(new Error("Login cancelled")), { once: true });
      interaction.notify({ type: "auth_url", url: "https://accounts.google.com/o/oauth2/v2/auth?state=x" });
    }),
  };

  for (const openExternal of [
    () => { throw new Error("shell unavailable"); },
    async () => { throw new Error("async open error"); },
  ]) {
    const services = new PiServices({
      getAgentDir: () => os.tmpdir(),
      openExternal,
      loadSdk: async () => ({ ModelRuntime: { create: async () => runtime } }),
    });
    await assert.rejects(
      () => services.loginOAuth("google-ai-ultra"),
      /无法打开 Google AI Ultra 登录页/,
    );
    assert.equal(services.loginController, null);
  }
});

test("内置供应商显示名映射与 runtime-ipc 登录后缓存同步", async () => {
  assert.equal(BUILTIN_PROVIDER_NAMES["google-ai-ultra"], "Google AI Ultra");
  const names = { custom: "自定义" };
  applyBuiltinProviderNames(names, [
    { provider: "google-ai-ultra", id: "gemini-4-neon" },
    { provider: "custom", id: "x" },
  ]);
  assert.equal(names["google-ai-ultra"], "Google AI Ultra");
  assert.equal(names.custom, "自定义");

  const caps = resolveInitialCapabilities(
    { piModelsCache: { models: [{ provider: "google-ai-ultra", id: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" }] } },
    { read: () => ({ providers: {} }) },
    null,
  );
  assert.equal(caps.providerNames["google-ai-ultra"], "Google AI Ultra");

  // 验证 runtime-ipc 在 pi:loginOAuth / pi:logoutOAuth 之后同步 channelManager 缓存再热重启
  const handlers = new Map();
  const order = [];
  let cached = [];
  registerRuntimeIpc({
    ipcMain: { handle: (name, fn) => handlers.set(name, fn) },
    app: { getVersion: () => "1.5.25" },
    resolvePiCli: () => resolvePiCli().cli,
    modelsStore: { read: () => ({ providers: {} }) },
    providerAutomation: {},
    resourceReloader: {
      restartIdleChannels: async () => {
        order.push("restart");
        return { restarted: true, bundle: { models: cached } };
      },
    },
    piMaintenance: {},
    sendToRenderer: () => {},
    channelManager: {
      setCachedPiModels: (models) => {
        order.push("syncCache");
        cached = models;
      },
    },
    piServices: {
      loginOAuth: async (providerId) => {
        order.push(`login:${providerId}`);
        return { connected: true };
      },
      logoutOAuth: async (providerId) => {
        order.push(`logout:${providerId}`);
      },
      availableModels: async () => [{ provider: "google-ai-ultra", id: "gemini-4-neon", name: "Gemini 4 Neon" }],
    },
  });

  const loginRes = await handlers.get("pi:loginOAuth")({}, "google-ai-ultra");
  assert.equal(loginRes.ok, true);
  assert.equal(loginRes.connected, true);
  assert.deepEqual(order, ["login:google-ai-ultra", "syncCache", "restart"]);
  assert.equal(loginRes.bundle.models[0].provider, "google-ai-ultra");

  order.length = 0;
  const logoutRes = await handlers.get("pi:logoutOAuth")({}, "google-ai-ultra");
  assert.equal(logoutRes.ok, true);
  assert.deepEqual(order, ["logout:google-ai-ultra", "syncCache", "restart"]);
});

test("provider-manager 订阅账号页独立渲染 Google AI Ultra 卡片并支持登录与条款链接", async () => {
  const elements = new Map();
  const makeNode = (id = "") => {
    const node = {
      id,
      innerHTML: "",
      disabled: false,
      isConnected: true,
      textContent: "",
      attributes: new Map(),
      classList: {
        set: new Set(),
        add(cls) { this.set.add(cls); },
        remove(cls) { this.set.delete(cls); },
        contains(cls) { return this.set.has(cls); },
      },
      setAttribute(k, v) { this.attributes.set(k, String(v)); },
      getAttribute(k) { return this.attributes.get(k) || null; },
      addEventListener() {},
      querySelector(sel) {
        if (sel.startsWith("#")) return elements.get(sel.slice(1)) || null;
        if (sel === ".prov-nav") return makeNode("prov-nav");
        return null;
      },
      querySelectorAll() { return []; },
    };
    if (id) elements.set(id, node);
    return node;
  };

  const panel = makeNode("prov-panel");
  makeNode("pv-close");
  const overlay = makeNode("providers-overlay");
  const modal = makeNode("providers-modal");

  let connected = false;
  const externalUrls = [];
  let loginCalls = 0;
  let collabRefreshes = 0;

  const context = vm.createContext({
    window: {
      AcpOrchestrator: { refresh: () => { collabRefreshes += 1; } },
    },
    state: {},
    els: { providersOverlay: overlay, providersModal: modal, input: { focus() {} } },
    escapeHtml: (s) => String(s),
    updatePickerLabels: () => {},
    applyConnectData: () => {},
    rebuildModelPicker: () => {},
    refreshChatGPTStatus: () => {},
    toast: () => {},
    showErrorToast: (title, msg) => { throw new Error(`${title}: ${msg}`); },
    api: {
      readModelsConfig: async () => ({ ok: true, providers: {} }),
      getChatGPTStatus: async () => ({ ok: true, connected: false }),
      piModelCatalog: async () => ({
        ok: true,
        oauthLogins: {
          "google-ai-ultra": { label: "Google AI Ultra", name: "Google AI Ultra plan", subscription: true },
        },
        credentials: connected ? [{ providerId: "google-ai-ultra", type: "oauth" }] : [],
        models: [
          { provider: "google-ai-ultra", id: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen", type: "chat" },
          { provider: "google-ai-ultra", id: "gemini-4-neon", name: "Gemini 4 Neon", type: "chat" },
          { provider: "google-ai-ultra", id: "gemini-4-carbon", name: "Gemini 4 Carbon", type: "chat" },
          { provider: "google-ai-ultra", id: "gemini-3.5-flash-lite", name: "Gemini 3.5 Flash-Lite", type: "chat" },
        ],
      }),
      getAntigravityAcpStatus: async () => ({ ok: true, installed: false, connected: false }),
      piLoginOAuth: async (providerId) => {
        loginCalls += 1;
        assert.equal(providerId, "google-ai-ultra");
        connected = true;
        return { ok: true, connected: true, bundle: { models: [] } };
      },
      openExternal: (url) => externalUrls.push(url),
    },
  });

  vm.runInContext(fs.readFileSync(path.join(ROOT, "src/renderer/provider-manager.js"), "utf8"), context);
  await context.window.openProviderManager({ page: "accounts" });

  // 1. 未登录状态：卡片独立展示（同时保留 Antigravity ACP 卡片），包含登录按钮和 Google 条款链接
  assert.match(panel.innerHTML, /data-account="google-ai-ultra" data-state="idle"/);
  assert.match(panel.innerHTML, /data-account="google" data-state="unavailable"/);
  assert.match(panel.innerHTML, /id="pv-google-ultra-login"/);
  assert.match(panel.innerHTML, /data-act="oauth-login" data-provider="google-ai-ultra"/);
  assert.match(panel.innerHTML, /data-act="google-ultra-terms"/);
  assert.equal(context.state.providerNames["google-ai-ultra"], "Google AI Ultra");

  // 2. 点击条款链接调用 openExternal
  panel.onclick({
    target: {
      closest: () => ({ disabled: false, dataset: { act: "google-ultra-terms" } }),
    },
  });
  assert.deepEqual(externalUrls, ["https://ai.google.dev/gemini-api/terms#unpaid-services"]);

  // 3. 点击登录触发 piLoginOAuth("google-ai-ultra")，成功后切为已连接并展示 4 个模型与退出按钮
  await panel.onclick({
    target: {
      closest: () => ({ disabled: false, dataset: { act: "oauth-login", provider: "google-ai-ultra" } }),
    },
  });
  assert.equal(loginCalls, 1);
  assert.equal(collabRefreshes, 1);
  assert.match(panel.innerHTML, /data-account="google-ai-ultra" data-state="connected"/);
  assert.match(panel.innerHTML, /已登录 · Pi 官方/);
  assert.match(panel.innerHTML, /Gemini 4 Hydrogen、Gemini 4 Neon、Gemini 4 Carbon、Gemini 3\.5 Flash-Lite/);
  assert.match(panel.innerHTML, /id="pv-google-ultra-logout"/);
});
