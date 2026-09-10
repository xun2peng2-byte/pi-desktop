// Provider API type themed dropdown regression check.
// Prerequisite: isolated app instance, never the user's running instance:
//   node tools/start.js --remote-debugging-port=9677 --user-data-dir=C:/tmp/provider-dropdown-e2e
"use strict";

const { createCdpClient } = require("./cdp-client");

const fs = require("fs");
const os = require("os");
const path = require("path");

const PORT = process.env.CDP_PORT || 9677;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let failures = 0;
let ws;
let send;
let evaluate;

function check(name, condition, detail) {
  if (condition) console.log(`  OK ${name}`);
  else {
    failures++;
    console.log(`  FAIL ${name}${detail ? `: ${JSON.stringify(detail).slice(0, 600)}` : ""}`);
  }
}

async function waitFor(expression, timeoutMs = 30000) {
  const started = Date.now();
  while (!(await evaluate(expression))) {
    if (Date.now() - started > timeoutMs) throw new Error(`waitFor timed out: ${expression}`);
    await sleep(150);
  }
}

async function screenshot(name, options = {}) {
  try {
    const response = await send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false, ...options });
    const file = path.join(os.tmpdir(), name);
    fs.writeFileSync(file, Buffer.from(response.data, "base64"));
    return file;
  } catch (error) {
    console.warn(`    screenshot skipped: ${error.message || error}`);
    return null;
  }
}

/** 隔离 profile 首次启动会弹出发行说明弹框（层级会遮住下拉菜单），截图/层级判定前先关掉 */
async function dismissStartupModals() {
  await evaluate(`(() => {
    for (const overlay of document.querySelectorAll(".modal-overlay:not(.hidden)")) {
      const btn = [...overlay.querySelectorAll("button")].pop();
      if (btn) btn.click();
    }
  })()`);
}

async function main() {
  const targets = await fetch(`http://127.0.0.1:${PORT}/json`).then((response) => response.json());
  const target = targets.find((item) => item.type === "page" && item.url.includes("index.html"));
  if (!target) throw new Error("index.html page not found");

  ws = new WebSocket(target.webSocketDebuggerUrl);

  ({ send, evaluate } = createCdpClient(ws));
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
  });

  await send("Runtime.enable");
  await send("Page.enable");
  await send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await send("Page.reload", { ignoreCache: true });
  await waitFor(`!!document.getElementById("boot-screen") && document.getElementById("boot-screen").classList.contains("hidden")`);
  // provider-manager.js 是懒加载的：先触发一次面板打开，再等全局函数就绪
  await evaluate(`if (typeof renderProviderForm !== "function" && window.openProviderManager) window.openProviderManager()`);
  await waitFor(`typeof renderProviderForm === "function"`);
  // 隔离 profile 首次启动会弹出发行说明弹框：先关闭，否则会遮住下拉菜单的层级判定
  await dismissStartupModals();

  const originalTheme = await evaluate(`getTheme()`);
  try {
    await evaluate(`(() => {
      applyTheme("dark");
      els.providersOverlay.classList.remove("hidden");
      renderProviderForm(null, {});
    })()`);
    await waitFor(`!!document.querySelector(".pv-select-trigger")`);
    const formLayout = await evaluate(`(() => {
      const modal = document.getElementById("providers-modal");
      const advanced = modal.querySelector(".pv-advanced");
      return {
        headersCollapsed: !advanced.open,
        headersAtBottom: advanced === modal.querySelector(".pv-form").lastElementChild,
        keyLabelInputs: modal.querySelectorAll(".pv-key-label").length,
        addKeyButton: !!modal.querySelector("#pv-add-key"),
        deleteKeyButtons: modal.querySelectorAll(".pv-key-del").length,
        keyInputs: modal.querySelectorAll(".pv-key-value").length,
      };
    })()`);
    check("provider form keeps headers collapsed at the bottom", formLayout.headersCollapsed && formLayout.headersAtBottom, formLayout);
    check("provider form uses one unlabeled API key input", formLayout.keyLabelInputs === 0 && !formLayout.addKeyButton && formLayout.deleteKeyButtons === 0 && formLayout.keyInputs === 1, formLayout);
    await evaluate(`pvDraft.fields.headersText = "x-secret: value"; renderProviderFormUI()`);
    const existingHeaders = await evaluate(`document.querySelector(".pv-advanced").open`);
    check("existing headers reopen for editing", existingHeaders);
    await evaluate(`pvDraft.fields.headersText = ""; renderProviderFormUI()`);
    await sleep(350);

    console.log("Dark theme");
    await dismissStartupModals();
    // 发行说明弹框可能在启动后延迟出现，层级判定前再清一次
    await sleep(600);
    await dismissStartupModals();
    check("native select is removed", await evaluate(`document.querySelectorAll("#providers-modal select").length === 0`));
    const triggerHeight = await evaluate(`getComputedStyle(document.querySelector(".pv-select-trigger")).height`);
    check("themed trigger has a stable height", triggerHeight === "37px", { triggerHeight });
    await evaluate(`document.querySelector(".pv-select-trigger").click()`);

    const dark = await evaluate(`(() => {
      const modal = document.getElementById("providers-modal");
      const trigger = modal.querySelector(".pv-select-trigger");
      const menu = modal.querySelector(".pv-select-menu");
      const active = menu.querySelector(".pv-select-option.active");
      const rect = menu.getBoundingClientRect();
      const topElement = document.elementFromPoint(rect.left + 18, rect.top + 18);
      return {
        theme: document.documentElement.dataset.theme,
        expanded: trigger.getAttribute("aria-expanded"),
        hidden: menu.classList.contains("hidden"),
        optionCount: menu.querySelectorAll('[role="option"]').length,
        selectedCount: menu.querySelectorAll('[aria-selected="true"]').length,
        menuBg: getComputedStyle(menu).backgroundColor,
        modalBg: getComputedStyle(modal).backgroundColor,
        activeBg: getComputedStyle(active).backgroundColor,
        topmost: !!topElement && !!topElement.closest(".pv-select-menu"),
        fits: rect.left >= 0 && rect.right <= innerWidth && rect.bottom <= innerHeight,
      };
    })()`);
    check("menu opens with four options and one selection", dark.expanded === "true" && !dark.hidden && dark.optionCount === 4 && dark.selectedCount === 1, dark);
    check("dark menu uses a non-native themed surface", dark.theme === "dark" && dark.menuBg !== "rgb(255, 255, 255)" && dark.activeBg !== "rgba(0, 0, 0, 0)", dark);
    check("menu stays above the form and inside the viewport", dark.topmost && dark.fits, dark);
    const darkShot = await screenshot("pi-desktop-provider-dropdown-dark.png");

    await evaluate(`document.querySelector('[data-pv-api="openai-responses"]').click()`);
    const clickSelection = await evaluate(`({
      value: document.querySelector(".pv-select-value").textContent.trim(),
      draft: pvDraft.fields.api,
      expanded: document.querySelector(".pv-select-trigger").getAttribute("aria-expanded"),
      focused: document.activeElement === document.querySelector(".pv-select-trigger"),
    })`);
    check("pointer selection updates the draft and closes the menu", clickSelection.value === "OpenAI Responses" && clickSelection.draft === "openai-responses" && clickSelection.expanded === "false" && clickSelection.focused, clickSelection);

    const keyboardSelection = await evaluate(`(() => {
      const trigger = document.querySelector(".pv-select-trigger");
      trigger.focus();
      trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }));
      const focusedValue = document.activeElement.dataset.pvApi;
      document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      return { focusedValue, draft: pvDraft.fields.api, expanded: trigger.getAttribute("aria-expanded") };
    })()`);
    check("arrow keys and Enter select an option", keyboardSelection.focusedValue === "google-generative-ai" && keyboardSelection.draft === "google-generative-ai" && keyboardSelection.expanded === "false", keyboardSelection);

    const escapeResult = await evaluate(`(() => {
      const trigger = document.querySelector(".pv-select-trigger");
      trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
      document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      return { expanded: trigger.getAttribute("aria-expanded"), focused: document.activeElement === trigger };
    })()`);
    check("Escape closes the menu and restores focus", escapeResult.expanded === "false" && escapeResult.focused, escapeResult);

    const outsideResult = await evaluate(`(() => {
      const trigger = document.querySelector(".pv-select-trigger");
      trigger.click();
      document.querySelector("#pv-name").dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
      return trigger.getAttribute("aria-expanded");
    })()`);
    check("outside pointer press closes the menu", outsideResult === "false", { expanded: outsideResult });

    console.log("Light and narrow themes");
    await dismissStartupModals();
    await evaluate(`applyTheme("light"); document.querySelector(".pv-select-trigger").click()`);
    const light = await evaluate(`(() => {
      const menu = document.querySelector(".pv-select-menu");
      const rect = menu.getBoundingClientRect();
      return {
        theme: document.documentElement.dataset.theme,
        menuBg: getComputedStyle(menu).backgroundColor,
        color: getComputedStyle(menu.querySelector(".pv-select-option")).color,
        rect: [rect.left, rect.top, rect.right, rect.bottom],
      };
    })()`);
    check("menu responds to the light theme", light.theme === "light" && light.menuBg !== dark.menuBg, { dark, light });
    const lightShot = await screenshot("pi-desktop-provider-dropdown-light.png");

    await send("Emulation.setDeviceMetricsOverride", { width: 620, height: 720, deviceScaleFactor: 1, mobile: false });
    await sleep(150);
    const narrow = await evaluate(`(() => {
      const menu = document.querySelector(".pv-select-menu");
      const rect = menu.getBoundingClientRect();
      const modal = document.getElementById("providers-modal");
      return {
        menuFits: rect.left >= 0 && rect.right <= innerWidth + 1,
        modalFits: modal.scrollWidth <= modal.clientWidth + 1,
        textFits: [...menu.querySelectorAll(".pv-select-option")].every((item) => item.scrollWidth <= item.clientWidth + 1),
        viewport: innerWidth,
        menu: [rect.left, rect.right],
      };
    })()`);
    check("narrow layout has no horizontal overflow", narrow.menuFits && narrow.modalFits && narrow.textFits, narrow);
    const narrowShot = await screenshot("pi-desktop-provider-dropdown-narrow.png", { fromSurface: false });

    console.log(`Dark screenshot: ${darkShot}`);
    console.log(`Light screenshot: ${lightShot}`);
    console.log(`Narrow screenshot: ${narrowShot}`);
  } finally {
    await evaluate(`applyTheme(${JSON.stringify(originalTheme)}); els.providersOverlay.classList.add("hidden")`).catch(() => {});
  }

  console.log(failures ? `${failures} check(s) failed` : "All checks passed");
  process.exit(failures ? 1 : 0);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
