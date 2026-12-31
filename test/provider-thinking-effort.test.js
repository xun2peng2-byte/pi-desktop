"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const { pathToFileURL } = require("node:url");
const { ModelsStore } = require("../src/main/models-store");

const ROOT = path.join(__dirname, "..");
const TIMEOUT_MS = 60000;
const legacyProvider = {
  name: "电信",
  api: "openai-completions",
  baseUrl: "https://ai.ctaigw.cn/v1",
  apiKey: "$TEST_PROVIDER_KEY",
  compat: { supportsDeveloperRole: false, supportsReasoningEffort: false },
  models: [{ id: "deepseek-v4.1-flash", reasoning: true, thinkingLevelMap: { max: "max", low: "low" } }],
};

function fixture(t, providers = { dianxin: structuredClone(legacyProvider) }) {
  const dir = fs.mkdtempSync(path.join(process.env.PI_TEST_ROOT || os.tmpdir(), "provider-effort-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new ModelsStore(dir);
  const config = { providers, visionModel: { provider: "other", model: "vision" }, custom: { preserve: true } };
  fs.writeFileSync(store.file, JSON.stringify(config));
  return { store, config };
}

async function loadModel(file) {
  const importPi = (relative) => import(pathToFileURL(path.join(ROOT, "vendor/pi", relative)).href);
  const { ModelConfig } = await importPi("dist/core/model-config.js");
  const { composeModelProvider } = await importPi("dist/core/provider-composer.js");
  const config = await ModelConfig.load(file);
  assert.equal(config.getError(), undefined);
  return composeModelProvider("dianxin", undefined, config).getModels()[0];
}

async function requestPayload(model, reasoning) {
  const url = pathToFileURL(path.join(ROOT, "vendor/pi/node_modules/@earendil-works/pi-ai/dist/api/openai-completions.js"));
  const { streamSimple } = await import(url.href);
  const stop = "test: payload captured before network";
  let payload;
  const stream = streamSimple(model, { messages: [
    { role: "system", content: "Test instruction", timestamp: 0 },
    { role: "user", content: "Test input", timestamp: 0 },
  ] }, {
    apiKey: "unused-test-key",
    reasoning,
    onPayload(body) { payload = body; throw new Error(stop); },
    fetch() { throw new Error("Unexpected network request"); },
  });
  const result = await stream.result();
  assert.equal(result.stopReason, "error");
  assert.match(result.errorMessage, new RegExp(stop));
  assert.ok(payload);
  return payload;
}

test("legacy max mapping reaches the real Pi request payload while developer role stays disabled", { timeout: TIMEOUT_MS }, async (t) => {
  const { store, config } = fixture(t);
  assert.equal((await requestPayload(await loadModel(store.file), "max")).reasoning_effort, undefined);
  assert.deepEqual(store.migrateThinkingEffort(), { changed: true });
  const saved = JSON.parse(fs.readFileSync(store.file, "utf8"));
  assert.deepEqual(saved.providers.dianxin.compat, config.providers.dianxin.compat);
  assert.equal(saved.providers.dianxin.models[0].compat.supportsReasoningEffort, true);
  assert.deepEqual(saved.visionModel, config.visionModel);
  assert.deepEqual(saved.custom, config.custom);
  const model = await loadModel(store.file);
  for (const level of ["max", "low"]) {
    const payload = await requestPayload(model, level);
    assert.equal(payload.reasoning_effort, level);
    assert.equal(payload.messages[0].role, "system");
    assert.equal(payload.messages.some((message) => message.role === "developer"), false);
  }
  const offPayload = await requestPayload(model, "off");
  assert.equal(offPayload.reasoning_effort, undefined);
  const unchanged = fs.readFileSync(store.file, "utf8");
  assert.deepEqual(store.migrateThinkingEffort(), { changed: false });
  assert.equal(fs.readFileSync(store.file, "utf8"), unchanged);
});

test("all provider save paths repair explicit mappings without changing unrelated models", { timeout: TIMEOUT_MS }, (t) => {
  const { store } = fixture(t, {});
  const provider = structuredClone(legacyProvider);
  provider.models.push(
    { id: "no-map", reasoning: true },
    { id: "disabled-map", reasoning: true, thinkingLevelMap: { max: null } },
    { id: "not-reasoning", thinkingLevelMap: { max: "max" } },
    { id: "other-api", api: "anthropic-messages", reasoning: true, thinkingLevelMap: { max: "max" } },
    { id: "model-compat", reasoning: true, thinkingLevelMap: { max: "max" }, compat: { supportsReasoningEffort: false, supportsStore: false } },
  );
  const saves = [
    () => store.saveProvider("dianxin", null, provider),
    () => store.saveProviders({ dianxin: provider }),
    () => store.saveProviderFamily("dianxin", { dianxin: provider, dianxin__k2: provider }),
  ];
  for (const save of saves) {
    save();
    const providers = store.read().providers;
    for (const saved of Object.values(providers)) {
      assert.deepEqual(saved.compat, provider.compat);
      assert.equal(saved.models[0].compat.supportsReasoningEffort, true);
      assert.deepEqual(saved.models.slice(1, 5), provider.models.slice(1, 5));
      assert.deepEqual(saved.models[5].compat, { supportsReasoningEffort: true, supportsStore: false });
    }
  }
  assert.equal(provider.models[0].compat, undefined, "must not mutate caller input");
  assert.equal(provider.models[5].compat.supportsReasoningEffort, false);
});

test("migration preserves missing and malformed configuration files", { timeout: TIMEOUT_MS }, (t) => {
  const { store } = fixture(t);
  fs.unlinkSync(store.file);
  assert.deepEqual(store.migrateThinkingEffort(), { changed: false });
  assert.equal(fs.existsSync(store.file), false);
  const broken = '{"providers":';
  fs.writeFileSync(store.file, broken);
  assert.ok(store.migrateThinkingEffort().error);
  assert.equal(fs.readFileSync(store.file, "utf8"), broken);
});

function rendererHarness() {
  const context = vm.createContext({
    window: {},
    els: { providersOverlay: { addEventListener() {} }, providersModal: { querySelector: () => ({ querySelector: () => ({ disabled: false }) }) } },
    api: {},
    toast(message) { throw new Error(message); },
  });
  vm.runInContext(fs.readFileSync(path.join(ROOT, "src/renderer/provider-manager.js"), "utf8"), context);
  vm.runInContext("afterModelsChange = () => {};", context);
  return context;
}

test("saving the compatibility checkbox never disables or erases reasoning effort", { timeout: TIMEOUT_MS }, async () => {
  const context = rendererHarness();
  const provider = { ...structuredClone(legacyProvider), compat: { supportsStore: false } };
  let saved;
  context.api.saveProviderFamily = async (_id, members) => { saved = members.dianxin; return { ok: true }; };
  context.providers = { dianxin: provider };
  vm.runInContext("pvState.data = { providers };", context);
  for (const compatOff of [true, false]) {
    vm.runInContext(`createProviderDraft("dianxin"); pvDraft.fields.compatOff = ${compatOff};`, context);
    await vm.runInContext("saveProvider()", context);
    assert.equal(saved.compat.supportsDeveloperRole, compatOff ? false : undefined);
    assert.equal(saved.compat.supportsReasoningEffort, undefined);
    assert.equal(saved.compat.supportsStore, false);
  }
  provider.compat.supportsReasoningEffort = true;
  vm.runInContext('createProviderDraft("dianxin"); pvDraft.fields.compatOff = false;', context);
  await vm.runInContext("saveProvider()", context);
  assert.equal(saved.compat.supportsReasoningEffort, true);
});
