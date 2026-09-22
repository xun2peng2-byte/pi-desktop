// Extension manager tab-switch stability regression.
// Run via test_run(ui=true, modelsFile="test/fixtures/composer-models.json").
"use strict";

const { createCdpClient } = require("./cdp-client");

const fs = require("node:fs");
const path = require("node:path");

const PORT = Number(process.env.CDP_PORT);
const OUTPUT_DIR = process.env.PI_TEST_ARTIFACT_DIR;
if (!PORT || !OUTPUT_DIR || !process.env.PI_TEST_ROOT) throw new Error("必须通过 test_run 隔离运行");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let socket;
let send;
let evaluate;
let failures = 0;

function check(name, condition, details) {
  if (condition) console.log(`  PASS ${name}`);
  else {
    failures += 1;
    console.log(`  FAIL ${name}${details == null ? "" : `: ${JSON.stringify(details).slice(0, 500)}`}`);
  }
}

async function waitFor(expression, timeoutMs = 30000, label = expression) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await evaluate(expression)) return;
    await sleep(100);
  }
  throw new Error(`waitFor timeout: ${label}`);
}

async function switchTab(tab) {
  return evaluate(`(async () => {
    const modal = document.getElementById("extensions-modal");
    const shell = {
      title: modal.querySelector("h3"),
      message: modal.querySelector(".modal-message"),
      tabs: modal.querySelector(".em-tabs"),
      footer: modal.querySelector(".em-footer")
    };
    let loadingShown = false;
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        for (const node of record.addedNodes) {
          if (node.nodeType === Node.ELEMENT_NODE && (node.matches(".pv-loading") || node.querySelector(".pv-loading"))) {
            loadingShown = true;
          }
        }
      }
    });
    observer.observe(modal, { childList: true, subtree: true });
    const button = modal.querySelector('.em-tab[data-tab=${JSON.stringify(tab)}]');
    button.focus();
    button.click();
    await Promise.resolve();
    await new Promise((resolve) => requestAnimationFrame(() => resolve()));
    observer.disconnect();
    return {
      tab: ${JSON.stringify(tab)},
      shellStable:
        modal.querySelector("h3") === shell.title &&
        modal.querySelector(".modal-message") === shell.message &&
        modal.querySelector(".em-tabs") === shell.tabs &&
        modal.querySelector(".em-footer") === shell.footer,
      loadingShown,
      active: modal.querySelector(".em-tab.active")?.dataset.tab || "",
      focused: document.activeElement?.dataset?.tab || "",
      labelledBy: modal.querySelector("#em-content")?.getAttribute("aria-labelledby") || "",
      action: modal.querySelector(".em-tab-action")?.id || ""
    };
  })()`);
}

async function main() {
  // Only package metadata is needed to exercise the real configuration IPC; no model calls.
  const packageDir = path.join(process.env.PI_CODING_AGENT_DIR, "npm", "node_modules", "@juicesharp", "rpiv-advisor");
  fs.mkdirSync(packageDir, { recursive: true });
  fs.writeFileSync(path.join(packageDir, "package.json"), "{}\n");
  const configFile = path.join(process.env.XDG_CONFIG_HOME, "rpiv-advisor", "advisor.json");
  const targets = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json();
  const target = targets.find((item) => item.type === "page" && item.url.includes("index.html"));
  if (!target) throw new Error("PI Desktop CDP page not found");
  socket = new WebSocket(target.webSocketDebuggerUrl);
  ({ send, evaluate } = createCdpClient(socket));
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
  await send("Page.enable");
  await waitFor(`document.getElementById("boot-screen").classList.contains("hidden")`, 60000, "application boot");
  await evaluate(`document.getElementById("release-notes-close")?.click()`);

  await evaluate(`document.getElementById("btn-extensions").click()`);
  await waitFor(`!!document.querySelector("#extensions-modal .em-tabs")`, 30000, "extension manager scan");
  await evaluate(`(() => {
    const modal = document.getElementById("extensions-modal");
    window.__extensionShell = {
      title: modal.querySelector("h3"),
      tabs: modal.querySelector(".em-tabs"),
      footer: modal.querySelector(".em-footer")
    };
  })()`);
  await waitFor(`typeof emDiagRunning === "boolean" && !emDiagRunning`, 30000, "extension diagnosis");
  await sleep(300);
  const diagnosisState = await evaluate(`(() => {
    const modal = document.getElementById("extensions-modal");
    return {
      stable:
        modal.querySelector("h3") === window.__extensionShell.title &&
        modal.querySelector(".em-tabs") === window.__extensionShell.tabs &&
        modal.querySelector(".em-footer") === window.__extensionShell.footer,
      loading: !!modal.querySelector(".pv-loading")
    };
  })()`);
  check("Background diagnosis keeps the modal shell stable", diagnosisState.stable && !diagnosisState.loading, diagnosisState);

  const expectedActions = { extensions: "em-new", prompts: "em-new-prompt" };
  for (const tab of ["extensions", "skills", "prompts", "themes", "packages", "context"]) {
    const state = await switchTab(tab);
    check(`${tab}: shell remains mounted`, state.shellStable, state);
    check(`${tab}: no scanning placeholder`, !state.loadingShown, state);
    check(`${tab}: selection and focus are retained`, state.active === tab && state.focused === tab, state);
    check(`${tab}: panel labelling and action are current`, state.labelledBy === `em-tab-${tab}` && state.action === (expectedActions[tab] || ""), state);
  }

  await switchTab("packages");
  const magicConfig = await evaluate(`(() => {
    const button = document.querySelector('.em-pkg-config[data-id="magic-context"]');
    if (!button) return { found: false };
    button.click();
    return { found: true };
  })()`);
  if (!magicConfig.found) console.log("  SKIP Magic Context package is not installed in this isolated profile");
  if (magicConfig.found) {
    check("Magic Context package exposes a configuration entry", true, magicConfig);
    await waitFor(`document.querySelector("#extensions-modal #em-magic-historian-model")`, 30000, "Magic Context config form");
    const configState = await evaluate(`(() => ({
      title: document.querySelector("#extensions-modal h3")?.textContent,
      modelSelect: !!document.querySelector("#em-magic-historian-model"),
      hasBack: !!document.querySelector("#em-back"),
      hasSave: !!document.querySelector("#em-save-package")
    }))()`);
    check("Magic Context configuration form renders", configState.title === "Magic Context" && configState.modelSelect && configState.hasBack && configState.hasSave, configState);
  }

  await evaluate(`renderPackageConfig("rpiv-advisor")`);
  const advisorInitial = await evaluate(`(() => ({
    title: document.querySelector("#extensions-modal h3")?.textContent,
    enabled: document.querySelector("#em-advisor-enabled")?.checked,
    hasModel: !!document.querySelector("#em-advisor-model"),
    hasEffort: !!document.querySelector("#em-advisor-effort"),
    effortDisabled: document.querySelector("#em-advisor-effort")?.closest(".pv-select")?.querySelector(".pv-select-trigger")?.disabled
  }))()`);
  check(
    "RPIV Advisor configuration form renders",
    advisorInitial.title === "RPIV Advisor" && advisorInitial.enabled === false && advisorInitial.hasModel && advisorInitial.hasEffort && advisorInitial.effortDisabled,
    advisorInitial,
  );
  await evaluate(`(() => {
    document.querySelector("#em-advisor-enabled").click();
    document.querySelector("#em-save-package").click();
  })()`);
  check("Enabling requires a model and does not write invalid configuration", !fs.existsSync(configFile));
  const advisorReasoning = await evaluate(`(() => {
    UiSelect.choose(document.querySelector('.pv-select-option[data-value="fixture-local/fixture-reasoner"]'));
    const effort = document.querySelector("#em-advisor-effort");
    return {
      enabled: document.querySelector("#em-advisor-enabled").checked,
      model: document.querySelector("#em-advisor-model").value,
      effort: effort.value,
      disabled: effort.closest(".pv-select").querySelector(".pv-select-trigger").disabled,
      levels: [...effort.closest(".pv-select").querySelectorAll(".pv-select-option")].map((item) => item.dataset.value)
    };
  })()`);
  check(
    "Advisor reasoning levels follow the selected model",
    advisorReasoning.enabled && advisorReasoning.model === "fixture-local/fixture-reasoner" && advisorReasoning.effort === "high" && !advisorReasoning.disabled &&
      advisorReasoning.levels.join(",") === ",minimal,low,medium,high",
    advisorReasoning,
  );

  // Round-trip through renderer → IPC → disk → reopened form in both directions.
  for (const enabled of [true, false, true]) {
    if (!enabled || fs.existsSync(configFile)) {
      await evaluate(`document.querySelector("#em-advisor-enabled").focus()`);
      await send("Input.dispatchKeyEvent", { type: "keyDown", key: " ", code: "Space", windowsVirtualKeyCode: 32 });
      await send("Input.dispatchKeyEvent", { type: "keyUp", key: " ", code: "Space", windowsVirtualKeyCode: 32 });
    }
    await evaluate(`document.querySelector("#em-save-package").click()`);
    await waitFor(`!!document.querySelector("#extensions-modal .em-tabs")`, 30000, "advisor save and reload");
    const stored = JSON.parse(fs.readFileSync(configFile, "utf8"));
    check(`Advisor ${enabled ? "enabled" : "disabled"} state reaches upstream configuration`, enabled
      ? stored.modelKey === "fixture-local/fixture-reasoner" && stored.effort === "high" && !stored.desktopSelection
      : !Object.hasOwn(stored, "modelKey") && !Object.hasOwn(stored, "effort") && stored.desktopSelection?.modelKey === "fixture-local/fixture-reasoner",
    stored);
    await evaluate(`renderPackageConfig("rpiv-advisor")`);
    const reopened = await evaluate(`({
      enabled: document.querySelector("#em-advisor-enabled").checked,
      model: document.querySelector("#em-advisor-model").value,
      effort: document.querySelector("#em-advisor-effort").value
    })`);
    check("Reopening retains the switch, model and effort", reopened.enabled === enabled &&
      reopened.model === "fixture-local/fixture-reasoner" && reopened.effort === "high", reopened);
  }
  await evaluate(`(() => {
    const modal = document.getElementById("extensions-modal").cloneNode(true);
    const style = document.createElement("style");
    style.textContent = "body{display:flex;align-items:center;justify-content:center;background:var(--bg);padding:24px}.modal{backdrop-filter:none!important;-webkit-backdrop-filter:none!important}";
    document.head.appendChild(style);
    document.body.replaceChildren(modal);
  })()`);
  fs.mkdirSync(OUTPUT_DIR, { recursive: true });
  const preview = await evaluate(`(() => {
    const styles = [...document.styleSheets].map((sheet) => [...sheet.cssRules].map((rule) => rule.cssText).join("\\n")).join("\\n");
    return '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>Advisor 配置预览</title><style>' + styles + '</style><body>' + document.getElementById("extensions-modal").outerHTML + '</body></html>';
  })()`);
  fs.writeFileSync(path.join(OUTPUT_DIR, "rpiv-advisor-config.html"), preview);
  const screenshot = await send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
  const screenshotPath = path.join(OUTPUT_DIR, "rpiv-advisor-config.png");
  fs.writeFileSync(screenshotPath, Buffer.from(screenshot.data, "base64"));
  console.log(`  screenshot: ${screenshotPath}`);
  console.log(failures ? `EXTENSION TABS E2E FAIL (${failures})` : "EXTENSION TABS E2E PASS");
  process.exit(failures ? 1 : 0);
}

main().catch((error) => {
  console.error("EXTENSION TABS E2E ERROR:", error.message || error);
  process.exit(1);
});
