// Provider automation end-to-end check.
// Prerequisite: isolated app instance, never the user's running instance:
//   PI_CODING_AGENT_DIR=C:/tmp/provider-automation-e2e/agent CC_SWITCH_DB_PATH=C:/tmp/provider-automation-e2e/cc-switch.db
//     node tools/start.js --remote-debugging-port=9691 --user-data-dir=C:/tmp/provider-automation-e2e/udd
"use strict";

const { createCdpClient } = require("./cdp-client");

const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");

const PORT = Number(process.env.CDP_PORT || 9691);
const MODEL_PORT = Number(process.env.MODEL_PORT || 18777);
const AGENT_DIR = process.env.PI_CODING_AGENT_DIR || path.join(os.tmpdir(), "provider-automation-e2e", "agent");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let failures = 0;
let ws;
let send;
let evaluate;

function check(name, condition, detail) {
  if (condition) console.log(`  OK ${name}`);
  else {
    failures += 1;
    console.log(`  FAIL ${name}${detail ? `: ${JSON.stringify(detail).slice(0, 600)}` : ""}`);
  }
}

async function waitFor(expression, timeoutMs = 30000) {
  const started = Date.now();
  while (!(await evaluate(expression))) {
    if (Date.now() - started > timeoutMs) throw new Error(`waitFor timed out: ${expression}`);
    await sleep(180);
  }
}

async function screenshot(name) {
  await send("Page.bringToFront");
  await sleep(120);
  const response = await send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
  const file = path.join(os.tmpdir(), name);
  fs.writeFileSync(file, Buffer.from(response.data, "base64"));
  return file;
}

function startModelServer() {
  const models = {
    data: [
      { id: "gpt-5.4" },
      {
        id: "local-vision-model",
        name: "Local Vision",
        context_window: 64000,
        max_output_tokens: 8192,
        supports_reasoning: true,
        architecture: { input_modalities: ["text", "image"] },
        pricing: { prompt: "0.000001", completion: "0.000004" },
      },
      { id: "local-text-model", context_window: 32000, max_output_tokens: 4096 },
    ],
  };
  const server = http.createServer((request, response) => {
    if (request.url === "/v1/models") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(models));
      return;
    }
    response.writeHead(404, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: { message: "not found" } }));
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(MODEL_PORT, "127.0.0.1", () => resolve(server));
  });
}

async function main() {
  const modelServer = await startModelServer();
  try {
    const targets = await fetch(`http://127.0.0.1:${PORT}/json`).then((response) => response.json());
    const target = targets.find((item) => item.type === "page" && item.url.includes("index.html"));
    if (!target) throw new Error("index.html page not found");

    ws = new WebSocket(target.webSocketDebuggerUrl);

    ({ send, evaluate } = createCdpClient(ws));
    await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });

    await send("Runtime.enable");
    await send("Page.enable");
    await send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await send("Page.reload", { ignoreCache: true });
    await waitFor(`!!document.getElementById("boot-screen") && document.getElementById("boot-screen").classList.contains("hidden") && typeof openProviderManager === "function"`);

    await evaluate(`document.querySelectorAll(".modal-overlay").forEach(overlay => overlay.classList.add("hidden")); document.getElementById("toasts").innerHTML = ""; openProviderManager()`);
    await waitFor(`!!document.getElementById("pv-import-cc")`);
    check("provider list exposes CC Switch import", await evaluate(`document.getElementById("pv-import-cc").textContent.includes("CC Switch")`));

    await evaluate(`document.getElementById("pv-add").click()`);
    await waitFor(`!!document.getElementById("pm-discover")`);
    const automationButtons = await evaluate(`({
      discover: document.getElementById("pm-discover").textContent.trim(),
      enrich: document.getElementById("pm-enrich").textContent.trim(),
      enrichDisabled: document.getElementById("pm-enrich").disabled,
      fits: document.getElementById("providers-modal").scrollWidth <= document.getElementById("providers-modal").clientWidth + 1,
    })`);
    check("provider editor renders discovery and enrichment commands", automationButtons.discover === "获取模型" && automationButtons.enrich === "智能补全", automationButtons);
    check("enrichment is disabled until models exist", automationButtons.enrichDisabled, automationButtons);

    await evaluate(`(() => {
      const input = document.getElementById("pv-baseurl");
      input.value = ${JSON.stringify(`http://127.0.0.1:${MODEL_PORT}/v1`)};
      input.dispatchEvent(new Event("input", { bubbles: true }));
      document.getElementById("pm-discover").click();
    })()`);
    await waitFor(`!!document.getElementById("pmd-list") && document.querySelectorAll(".pmd-row").length === 3`);
    const discoveryState = await evaluate(`({
      rows: document.querySelectorAll(".pmd-row").length,
      selected: document.querySelectorAll('.pmd-row input:checked').length,
      button: document.getElementById("pmd-apply").textContent.trim(),
      hasReasoning: [...document.querySelectorAll(".pmd-row")].some(row => row.textContent.includes("思考")),
      hasContext: [...document.querySelectorAll(".pmd-row")].some(row => row.textContent.includes("上下文 272.0k")),
    })`);
    check("model endpoint results render selected without immediate persistence", discoveryState.rows === 3 && discoveryState.selected === 3 && discoveryState.button === "添加 3 个模型", discoveryState);
    check("discovered models show enriched capability and context metadata", discoveryState.hasReasoning && discoveryState.hasContext, discoveryState);
    const discoveryShot = await screenshot("pi-desktop-provider-automation-discovery.png");

    await evaluate(`(() => {
      const input = document.getElementById("pmd-search");
      input.value = "gpt-5.4";
      input.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);
    check("discovery search narrows the visible result", await evaluate(`document.querySelectorAll(".pmd-row").length === 1`));
    await evaluate(`document.getElementById("pmd-toggle").click()`);
    check("clear affects the filtered result and preserves other selections", await evaluate(`document.getElementById("pmd-apply").textContent.trim() === "添加 2 个模型"`));
    await evaluate(`document.getElementById("pmd-toggle").click(); document.getElementById("pmd-apply").click()`);
    await waitFor(`!!document.getElementById("pm-list") && document.querySelectorAll(".pm-row").length === 3`);

    await evaluate(`document.querySelector('.pm-edit[data-i="0"]').click()`);
    await waitFor(`!!document.getElementById("pm-autofill")`);
    const initialMetadata = await evaluate(`({
      id: document.getElementById("pm-id").value,
      context: document.getElementById("pm-ctx").value,
      output: document.getElementById("pm-maxout").value,
      inputCost: document.getElementById("pm-cost-input").value,
      reasoning: document.getElementById("pm-reasoning").checked,
      xhigh: document.querySelector('.pm-tlm-input[data-level="xhigh"]').value,
    })`);
    check("discovery automatically fills price and token limits", initialMetadata.id === "gpt-5.4" && initialMetadata.context === "272000" && initialMetadata.output === "128000" && initialMetadata.inputCost === "2.5", initialMetadata);
    check("discovery automatically fills reasoning strength mapping", initialMetadata.reasoning && initialMetadata.xhigh === "xhigh", initialMetadata);

    await evaluate(`document.getElementById("pm-ctx").value = ""; document.getElementById("pm-cost-input").value = ""; document.getElementById("pm-autofill").click()`);
    await waitFor(`document.getElementById("pm-ctx").value === "272000" && document.getElementById("pm-cost-input").value === "2.5"`);
    check("single-model auto-fill restores metadata in one click", true);
    const desktopShot = await screenshot("pi-desktop-provider-automation-desktop.png");

    await evaluate(`document.getElementById("pm-cancel").click()`);
    await waitFor(`!!document.getElementById("pm-discover")`);
    await send("Emulation.setDeviceMetricsOverride", { width: 620, height: 760, deviceScaleFactor: 1, mobile: false });
    await sleep(180);
    const narrow = await evaluate(`(() => {
      const modal = document.getElementById("providers-modal");
      const actions = [...document.querySelectorAll(".pm-head-actions .btn")].map(button => button.getBoundingClientRect());
      return {
        modalFits: modal.scrollWidth <= modal.clientWidth + 1,
        actionsFit: actions.every(rect => rect.left >= 0 && rect.right <= innerWidth + 1),
        buttonsStable: actions.every(rect => rect.height >= 30 && rect.width >= 76),
        viewport: innerWidth,
        modal: [modal.clientWidth, modal.scrollWidth],
      };
    })()`);
    check("narrow provider editor has no horizontal overflow", narrow.modalFits && narrow.actionsFit, narrow);
    check("narrow automation controls keep stable dimensions", narrow.buttonsStable, narrow);
    const narrowShot = await screenshot("pi-desktop-provider-automation-narrow.png");

    await evaluate(`document.getElementById("pv-back").click()`);
    await waitFor(`!!document.getElementById("pv-import-cc")`);
    await evaluate(`document.getElementById("pv-import-cc").click()`);
    await waitFor(`!!document.getElementById("ccs-import")`);
    const ccSwitchSelection = await evaluate(`({
      agents: [...document.querySelectorAll(".ccs-agent")].map(section => section.dataset.agent),
      rows: document.querySelectorAll(".ccs-row").length,
      selected: document.querySelectorAll(".ccs-row input:checked").length,
      button: document.getElementById("ccs-import").textContent.trim(),
      leaksId: document.getElementById("providers-modal").textContent.includes("ccswitch-"),
      fits: document.getElementById("providers-modal").scrollWidth <= document.getElementById("providers-modal").clientWidth + 1,
    })`);
    check("CC Switch candidates are grouped by agent and selected by default",
      ccSwitchSelection.agents.includes("codex") && ccSwitchSelection.agents.includes("opencode") && ccSwitchSelection.rows === ccSwitchSelection.selected && ccSwitchSelection.button === `导入 ${ccSwitchSelection.rows} 个供应商`,
      ccSwitchSelection);
    check("CC Switch selection shows names without internal ids", !ccSwitchSelection.leaksId && ccSwitchSelection.fits, ccSwitchSelection);
    await evaluate(`document.querySelector('.ccs-agent[data-agent="opencode"] .ccs-agent-toggle').click()`);
    check("agent group toggle changes only that agent selection", await evaluate(`document.querySelectorAll(".ccs-row input:checked").length === 1 && document.getElementById("ccs-import").textContent.trim() === "导入 1 个供应商"`));
    await evaluate(`document.querySelector('.ccs-agent[data-agent="opencode"] .ccs-agent-toggle').click()`);
    const importShot = await screenshot("pi-desktop-provider-automation-cc-switch.png");
    await evaluate(`document.getElementById("ccs-import").click()`);
    await waitFor(`[...document.querySelectorAll(".pv-row-title")].some(row => row.textContent.includes("E2E CC Provider")) && [...document.querySelectorAll(".pv-row-title")].some(row => row.textContent.includes("E2E OpenCode Provider"))`);
    const imported = JSON.parse(fs.readFileSync(path.join(AGENT_DIR, "models.json"), "utf8"));
    const importedProvider = Object.values(imported.providers || {}).find((provider) => provider.name.includes("E2E CC Provider"));
    const importedOpenCode = Object.values(imported.providers || {}).find((provider) => provider.name.includes("E2E OpenCode Provider"));
    check("CC Switch import updates the provider list immediately", Boolean(importedProvider && importedOpenCode));
    check("CC Switch import uses its price library before one batch write", importedProvider && importedProvider.models[0].contextWindow === 272000 && importedProvider.models[0].cost.input === 2.75, importedProvider && importedProvider.models[0]);
    check("CC Switch import converts OpenCode model capabilities", importedOpenCode && importedOpenCode.api === "openai-completions" && importedOpenCode.models[0].contextWindow === 131072 && importedOpenCode.models[0].input.includes("image"), importedOpenCode && importedOpenCode.models[0]);

    check("discovery screenshot is nonblank", fs.statSync(discoveryShot).size > 20000, { discoveryShot });
    check("desktop screenshot is nonblank", fs.statSync(desktopShot).size > 20000, { desktopShot });
    check("narrow screenshot is nonblank", fs.statSync(narrowShot).size > 15000, { narrowShot });
    check("CC Switch selection screenshot is nonblank", fs.statSync(importShot).size > 15000, { importShot });
    console.log(`Discovery screenshot: ${discoveryShot}`);
    console.log(`Desktop screenshot: ${desktopShot}`);
    console.log(`Narrow screenshot: ${narrowShot}`);
    console.log(`CC Switch screenshot: ${importShot}`);
    console.log(failures ? `${failures} check(s) failed` : "All checks passed");
    process.exitCode = failures ? 1 : 0;
  } finally {
    if (ws) ws.close();
    modelServer.close();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
