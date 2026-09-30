// test_run(ui=true) supplies isolated CDP_PORT, PI_TEST_ROOT and PI_TEST_ARTIFACT_DIR.
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { createCdpClient } = require("./cdp-client");

async function main() {
  const { CDP_PORT, PI_TEST_ARTIFACT_DIR } = process.env;
  assert.ok(CDP_PORT && PI_TEST_ARTIFACT_DIR, "Run with test_run(ui=true)");
  const targets = await fetch(`http://127.0.0.1:${CDP_PORT}/json`).then((response) => response.json());
  const target = targets.find((item) => item.type === "page" && item.url.includes("index.html"));
  assert.ok(target, "index.html page not found");
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  const { send, evaluate } = createCdpClient(ws);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  await send("Page.enable");
  await send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
  const waitFor = async (expression) => {
    const deadline = Date.now() + 30000;
    while (!(await evaluate(expression))) {
      assert.ok(Date.now() < deadline, `Timed out: ${expression}`);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  };
  await waitFor(`!!window.WorkspaceTabs && document.getElementById("boot-screen").classList.contains("hidden")`);
  await waitFor(`typeof state !== "undefined" && state.connected === true`);
  await waitFor(`!!document.querySelector("#release-notes-close")`);
  await evaluate(`document.getElementById("release-notes-close").click(); WorkspaceTabs.newUsageTab()`);
  await waitFor(`!!window.UsagePanel && !!document.querySelector(".usage-summary")`);
  await evaluate(`(() => {
    const rows = ["priority", "default", undefined].map((serviceTier, index) => ({
      timestamp: Date.now() - index * 1000, provider: "openai-codex", providerName: "Codex 官方订阅", model: "gpt-6.1-sol",
      thinkingLevel: "high", success: true, sourceType: "assistant", sourceLabel: "会话请求",
      usage: { input: 100, output: 50, cacheRead: 40, cacheWrite: 0, totalTokens: 190, serviceTier, cost: { total: index ? 0.00152 : 0.0038 } }
    }));
    window.fastBillingData = { requests: rows, totalRequests: 3,
      summary: { input: 300, output: 150, cacheRead: 120, cacheWrite: 0, total: 570, cost: 0.00684, requests: 3, success: 3, successRate: 100, cacheRate: 28.57 },
      filters: { providers: [{ id: "openai-codex", name: "Codex 官方订阅" }], models: [] } };
    UsagePanel.init({ api: { usageQuery: async () => ({ ok: true, data: fastBillingData }), getCodexAccountStatus: async () => ({ ok: true, connected: true, fastMode: false }) }, toast: console.error });
  })()`);
  await evaluate(`UsagePanel.refresh()`);
  await waitFor(`document.querySelectorAll(".usage-request-table tbody tr").length === 3`);
  const result = await evaluate(`(() => ({
    badges: [...document.querySelectorAll(".usage-request-table .usage-fast-badge")].map((item) => item.textContent),
    rowCosts: [...document.querySelectorAll(".usage-request-table tbody td.money")].map((item) => item.textContent),
    summaryTip: document.querySelector(".usage-summary-side [data-tip]").dataset.tip,
    fits: document.getElementById("usage-panel").scrollWidth <= document.getElementById("usage-panel").clientWidth + 1,
  }))()`);
  assert.deepEqual(result.badges, ["Fast ×2.5"]);
  assert.equal(result.rowCosts[1], result.rowCosts[2]);
  assert.notEqual(result.rowCosts[0], result.rowCosts[1]);
  assert.match(result.summaryTip, /订阅套餐额度 ×2\.5 折算，非实际美元扣费/);
  assert.ok(result.fits);
  assert.ok(await evaluate(`document.getElementById("usage-panel").checkVisibility() && els.aboutOverlay.classList.contains("hidden")`));
  assert.ok(await evaluate(`!document.body.innerText.includes("pi 启动失败")`), "Pi must load the billing extension without errors");
  fs.writeFileSync(path.join(PI_TEST_ARTIFACT_DIR, "codex-fast-billing.json"), JSON.stringify(result, null, 2));
  const preview = await evaluate(`(() => {
    const clone = document.documentElement.cloneNode(true);
    clone.querySelectorAll("script").forEach((script) => script.remove());
    const base = document.createElement("base");
    base.href = document.baseURI;
    clone.querySelector("head").prepend(base);
    return "<!doctype html>" + clone.outerHTML;
  })()`);
  fs.writeFileSync(path.join(PI_TEST_ARTIFACT_DIR, "codex-fast-billing.html"), preview);
  console.log("Fast ×2.5 逐请求标记、普通/旧请求成本及折算说明通过", result);
  console.log(`Preview: ${path.join(PI_TEST_ARTIFACT_DIR, "codex-fast-billing.html")}`);
  ws.close();
}

main().catch((error) => { console.error(error); process.exit(1); });
