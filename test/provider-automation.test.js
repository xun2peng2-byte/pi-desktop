"use strict";

const assert = require("node:assert/strict");
const path = require("node:path");
const test = require("node:test");

const { ProviderAutomation } = require("../src/main/provider-automation");

test("loadCatalog returns non-empty builtin catalog and enriches model metadata", async () => {
  const automation = new ProviderAutomation({ remoteCatalogLoader: false, appRoot: path.join(__dirname, "..") });
  const catalog = await automation.loadCatalog();
  assert.ok(catalog.length > 1000, `catalog 应包含大量内置模型，实际 ${catalog.length}`);
  assert.ok(catalog.every((entry) => entry.provider), "目录条目应带 provider 字段");

  const fixture = catalog.find(m => m.provider === "anthropic" && m.id.includes("sonnet") && m.contextWindow && m.cost?.input);
  assert.ok(fixture, "内置 Anthropic 目录缺少 Sonnet 元数据");
  const { models, enrichedCount } = await automation.enrichModels(
    { baseUrl: "https://api.anthropic.com", api: "anthropic-messages" },
    [{ id: fixture.id }]
  );
  assert.ok(enrichedCount > 0, "应至少补全一个字段");
  assert.equal(models[0].contextWindow, fixture.contextWindow);
  assert.ok(models[0].cost && models[0].cost.input > 0, "应补全 cost 元信息");
});
