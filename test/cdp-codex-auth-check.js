// Codex account card and usage view regression check.
// Run via test_run(ui=true); all artifacts stay in PI_TEST_ARTIFACT_DIR.
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { createCdpClient } = require("./cdp-client");

const PORT = process.env.CDP_PORT;
const ARTIFACTS = process.env.PI_TEST_ARTIFACT_DIR;
if (!PORT || !ARTIFACTS) throw new Error("Run with test_run(ui=true)");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let failures = 0;

function check(name, condition, detail) {
  if (condition) console.log(`  OK ${name}`);
  else {
    failures += 1;
    console.log(`  FAIL ${name}: ${JSON.stringify(detail).slice(0, 600)}`);
  }
}

async function checkCollapsedSettings(evaluate) {
  const layout = await evaluate(`(() => {
    const details = document.getElementById("pv-more-settings");
    const list = document.getElementById("pv-list");
    return {
      closed: !details.open,
      belowList: !!(list.compareDocumentPosition(details) & Node.DOCUMENT_POSITION_FOLLOWING),
      codexVisible: document.querySelector(".pv-codex").checkVisibility(),
      hiddenSettings: [".pv-opencode-go", ".pv-vision", ".pv-image-generation"].every(selector => !document.querySelector(selector).checkVisibility()),
      footerOutside: !details.contains(document.getElementById("pv-add")),
    };
  })()`);
  check("only connected account stays above list; other settings collapse below", Object.values(layout).every(Boolean), layout);
  await evaluate(`document.querySelector("#pv-more-settings summary").click(); document.getElementById("pv-vision-btn").click()`);
  check("expanded vision picker remains interactive", await evaluate(`!document.getElementById("pv-vision-pop").classList.contains("hidden") && document.getElementById("pv-go-login").checkVisibility()`), {});
  await evaluate(`document.querySelector('#pv-vision-pop [data-value="sample|image-model"]').click()`);
  check("vision selection saves", await evaluate(`quotaFixture.visionSelection.provider === "sample" && quotaFixture.visionSelection.model === "image-model"`), {});
  await evaluate(`document.getElementById("pv-image-btn").click(); document.querySelector('#pv-image-pop [data-value="sample|image-model"]').click()`);
  check("image generation selection saves", await evaluate(`quotaFixture.imageSelection.provider === "sample" && quotaFixture.imageSelection.model === "image-model"`), {});
  await evaluate(`document.querySelector("#pv-more-settings summary").click()`);
}

async function checkAccountGroups(evaluate) {
  for (const [codex, go] of [[false, false], [false, true], [true, true], [true, false]]) {
    await evaluate(`quotaFixture.getCodexAccountStatus = async () => ({ ok: true, connected: ${codex} });
      quotaFixture.readModelsConfig = async () => ({ ok: true, path: "isolated fixture", providers: ${go ? '{ "opencode-go": { apiKey: "test-fixture", models: [] } }' : '{}'} });
      quotaRenderer.renderProviderList()`);
    if (codex) await evaluate(`quotaFixture.resolve(quotaResponse)`);
    const grouping = await evaluate(`(() => {
      const details = document.getElementById("pv-more-settings");
      const cards = [document.querySelector(".pv-codex"), document.querySelector(".pv-opencode-go")];
      return { closed: !details.open, folded: cards.map(card => details.contains(card)), counts: [".pv-codex", ".pv-opencode-go"].map(selector => document.querySelectorAll(selector).length) };
    })()`);
    check(`account grouping Codex=${codex}, Go=${go}`, grouping.closed && grouping.folded[0] === !codex && grouping.folded[1] === !go && grouping.counts.every(count => count === 1), grouping);
  }
}

async function main() {
  const targets = await fetch(`http://127.0.0.1:${PORT}/json`).then((response) => response.json());
  const target = targets.find((item) => item.type === "page" && item.url.includes("index.html"));
  if (!target) throw new Error("index.html page not found");

  const ws = new WebSocket(target.webSocketDebuggerUrl);
  const { send, evaluate } = createCdpClient(ws);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
  });
  await send("Runtime.enable");
  await send("Page.enable");
  await evaluate(`localStorage.removeItem("piDesktop.workspaceTabs")`);
  await evaluate(`localStorage.setItem("pi-desktop.release-notes.seen-version", ${JSON.stringify(require("../package.json").version)})`);
  await send("Page.reload", { ignoreCache: true });

  const started = Date.now();
  while (!(await evaluate(`(() => { const boot = document.getElementById("boot-screen"); return !!boot && boot.classList.contains("hidden"); })()`))) {
    if (Date.now() - started > 30000) throw new Error("app boot timed out");
    await sleep(150);
  }

  await send("Emulation.setDeviceMetricsOverride", {
    width: 1440,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await evaluate(`openProviderManager()`);
  await sleep(300);
  const disconnected = await evaluate(`(() => {
    const card = document.querySelector(".pv-codex");
    return {
      title: card.querySelector(".pv-go-title").textContent.trim(),
      login: card.querySelector("#pv-codex-login").textContent.trim(),
      hasUsage: !!card.querySelector("#pv-codex-usage"),
      hasFast: !!card.querySelector("#pv-codex-fast"),
    };
  })()`);
  check("disconnected card offers Codex login", disconnected.title.includes("Codex") && disconnected.login === "登录 Codex" && !disconnected.hasUsage && !disconnected.hasFast, disconnected);

  const connectedHtml = await evaluate(`renderCodexCard({ ok: true, connected: true, fastMode: true })`);
  check("connected card embeds quota, Fast, and logout", connectedHtml.includes("已登录") && connectedHtml.includes("官方账户额度") && !connectedHtml.includes("查看额度") && connectedHtml.includes('id="pv-codex-fast"') && connectedHtml.includes("checked") && connectedHtml.includes("退出"), connectedHtml);

  // Inject only the IPC boundary: execute the real renderer against controlled responses.
  const source = fs.readFileSync(path.join(__dirname, "../src/renderer/provider-manager.js"), "utf8");
  await evaluate(`window.quotaFixture = {
    calls: 0,
    getCodexAccountStatus: async () => ({ ok: true, connected: true, fastMode: true }),
    readModelsConfig: async () => ({ ok: true, providers: { sample: { models: [{ id: "image-model", input: ["image"], imageGeneration: true }] } }, path: "isolated fixture",
      visionModel: { provider: "sample", model: "image-model" }, imageModel: { provider: "sample", model: "image-model" } }),
    async setVisionModel(value) { this.visionSelection = value; return { ok: true }; },
    async setImageModel(value) { this.imageSelection = value; return { ok: true }; },
    getCodexUsage() { this.calls++; return new Promise((resolve, reject) => { this.resolve = resolve; this.reject = reject; }); }
  };
  window.quotaRenderer = new Function("api", ${JSON.stringify(source + "\nreturn { renderProviderList, refreshCodexUsage };")})(window.quotaFixture);
  window.quotaRenderer.renderProviderList()`);
  const loading = await evaluate(`({ calls: quotaFixture.calls, text: els.providersModal.textContent, disabled: document.getElementById("pv-codex-refresh").disabled })`);
  check("opening connected providers automatically loads quota without blocking list", loading.calls === 1 && loading.text.includes("正在读取官方额度") && loading.text.includes("添加供应商") && loading.disabled, loading);
  await evaluate(`window.quotaResponse = {
    ok: true,
    planType: "pro",
    credits: { hasCredits: true, unlimited: false, balance: "12.50" },
    limits: [{
      id: "codex", name: "Codex", limitReached: false,
      primary: { usedPercent: 42, windowMinutes: 300, resetsAt: 1735689600 },
      secondary: { usedPercent: 5, windowMinutes: 10080, resetsAt: 1736208000 }
    }]
  }; quotaFixture.resolve(quotaResponse)`);
  const usage = await evaluate(`(() => ({
    text: document.getElementById("providers-modal").textContent,
    bars: [...document.querySelectorAll(".codex-window .usage-fill")].map((bar) => bar.style.width),
    fits: document.getElementById("providers-modal").scrollWidth <= document.getElementById("providers-modal").clientWidth + 1,
  }))()`);
  check("inline quota shows plan, credits, week, reset, and progress", /套餐：pro/.test(usage.text) && /Credits：12.50/.test(usage.text) && /5 小时窗口/.test(usage.text) && /周额度（7 天）/.test(usage.text) && /重置于/.test(usage.text) && /添加供应商/.test(usage.text) && usage.bars.join(",") === "42%,5%", usage);
  check("desktop usage view has no horizontal overflow", usage.fits, usage);
  await checkCollapsedSettings(evaluate);
  const desktopShot = await send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
  fs.mkdirSync(ARTIFACTS, { recursive: true });
  fs.writeFileSync(path.join(ARTIFACTS, "codex-quota-desktop.png"), Buffer.from(desktopShot.data, "base64"));
  const preview = await evaluate(`"<!doctype html><html><head><meta charset='utf-8'><style>" + [...document.styleSheets].map(sheet => [...sheet.cssRules].map(rule => rule.cssText).join("\\n")).join("\\n") + "</style></head><body>" + els.providersOverlay.outerHTML + "</body></html>"`);
  fs.writeFileSync(path.join(ARTIFACTS, "codex-quota-preview.html"), preview);

  await send("Emulation.setDeviceMetricsOverride", {
    width: 420,
    height: 760,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await sleep(200);
  const narrowFits = await evaluate(`document.getElementById("providers-modal").scrollWidth <= document.getElementById("providers-modal").clientWidth + 1`);
  check("narrow usage view has no horizontal overflow", narrowFits, {});
  check("narrow account actions wrap below title", await evaluate(`document.querySelector(".pv-codex .pv-go-actions").getBoundingClientRect().top >= document.querySelector(".pv-codex .pv-go-main").getBoundingClientRect().bottom`), {});

  await evaluate(`document.getElementById("pv-codex-refresh").click(); quotaFixture.resolve({ ok: false, error: "额度测试错误" })`);
  check("API error stays inline and allows retry", await evaluate(`document.querySelector("#pv-codex-usage [role=alert]").textContent.includes("额度测试错误") && !document.getElementById("pv-codex-refresh").disabled`), {});
  await evaluate(`document.getElementById("pv-codex-refresh").click(); quotaFixture.reject(new Error("IPC 测试错误"))`);
  check("IPC rejection is visible", await evaluate(`document.querySelector("#pv-codex-usage [role=alert]").textContent.includes("IPC 测试错误")`), {});
  await evaluate(`document.getElementById("pv-codex-refresh").click(); quotaFixture.resolve(quotaResponse)`);
  check("refresh recovers after failure", await evaluate(`document.querySelectorAll(".codex-window .usage-fill").length === 2`), {});
  await evaluate(`document.getElementById("pv-codex-refresh").click(); els.providersModal.innerHTML = "<h3>其他页面</h3>"; quotaFixture.resolve(quotaResponse)`);
  check("late response does not replace another page", await evaluate(`els.providersModal.textContent === "其他页面"`), {});

  await evaluate(`quotaFixture.getCodexAccountStatus = async () => ({ ok: true, connected: false }); window.quotaCallsBeforeLogout = quotaFixture.calls; quotaRenderer.renderProviderList()`);
  check("logged out page does not fetch or retain quota", await evaluate(`quotaFixture.calls === quotaCallsBeforeLogout && !document.getElementById("pv-codex-usage") && document.getElementById("pv-codex-login").textContent === "登录 Codex"`), {});
  await checkAccountGroups(evaluate);

  await evaluate(`els.providersOverlay.classList.add("hidden")`);
  await send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await sleep(200);
  const fast = await evaluate(`(() => {
    const model = { id: "gpt-6.1-sol", name: "GPT-6.1 Sol", provider: "openai-codex", api: "openai-codex-responses", contextWindow: 1000000, reasoning: true };
    state.session = { kernel: "pi", model, thinkingLevel: "high" };
    state.models = [model];
    state.codexAccountConnected = true;
    state.codexFastMode = true;
    updatePickerLabels();
    const toggle = document.getElementById("codex-fast-toggle");
    return { visible: toggle.checkVisibility(), active: toggle.classList.contains("active"), checked: toggle.getAttribute("aria-checked"), model: document.getElementById("model-picker-label").textContent };
  })()`);
  check("Pi 官方 Codex 模型显示已开启 Fast", fast.visible && fast.active && fast.checked === "true" && fast.model === "GPT-6.1 Sol", fast);
  const fastShot = await send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
  fs.writeFileSync(path.join(ARTIFACTS, "pi-codex-fast.png"), Buffer.from(fastShot.data, "base64"));
  const switched = await evaluate(`(() => {
    state.session.model = { ...state.session.model, provider: "openai", api: "openai-responses" };
    updatePickerLabels();
    return document.getElementById("codex-fast-toggle").classList.contains("hidden");
  })()`);
  check("切换到 API Key 模型立即隐藏 Fast", switched, {});
  const loggedOut = await evaluate(`(() => {
    state.session.model = { ...state.session.model, provider: "openai-codex", api: "openai-codex-responses" };
    state.codexAccountConnected = false;
    updatePickerLabels();
    return document.getElementById("codex-fast-toggle").classList.contains("hidden");
  })()`);
  check("退出官方登录后立即隐藏 Fast", loggedOut, {});
  ws.close();
  console.log(failures ? `${failures} check(s) failed` : "All checks passed");
  process.exit(failures ? 1 : 0);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
