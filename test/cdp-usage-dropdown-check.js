// Token usage dashboard custom dropdown regression check.
// Prerequisite: isolated app instance on port 9555, never the user's running instance:
//   node tools/start.js --remote-debugging-port=9555 --user-data-dir=C:/tmp/usage-select-e2e
"use strict";

const fs = require("fs");
const path = require("path");
const os = require("os");

const PORT = process.env.CDP_PORT || 9555;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let ws;
let messageId = 0;
let failures = 0;
const pending = new Map();

function check(name, condition, detail) {
  if (condition) console.log(`  OK ${name}`);
  else {
    failures++;
    console.log(`  FAIL ${name}${detail ? `: ${JSON.stringify(detail).slice(0, 500)}` : ""}`);
  }
}

function send(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = ++messageId;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
}

async function evaluate(expression) {
  const response = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
  if (response.exceptionDetails) {
    throw new Error(`${JSON.stringify(response.exceptionDetails).slice(0, 500)}\nExpression: ${expression.slice(0, 300)}`);
  }
  return response.result ? response.result.value : undefined;
}

async function waitFor(expression, timeoutMs = 30000) {
  const started = Date.now();
  while (!(await evaluate(expression))) {
    if (Date.now() - started > timeoutMs) throw new Error(`waitFor timed out: ${expression}`);
    await sleep(200);
  }
}

async function screenshot(name, options = {}) {
  const response = await send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false, ...options });
  const file = path.join(os.tmpdir(), name);
  fs.writeFileSync(file, Buffer.from(response.data, "base64"));
  return file;
}

async function inspectPerformanceTable(tab) {
  await evaluate(`document.querySelector('[data-usage-tab="${tab}"]').click()`);
  return evaluate(`(() => {
    const table = document.querySelector(".usage-content .usage-table");
    const pairs = [...document.querySelectorAll(".usage-content .usage-latency-pair")];
    return {
      header: table && [...table.querySelectorAll("th")].map((item) => item.textContent.trim()),
      rows: table && table.querySelectorAll("tbody tr").length,
      pairs: pairs.length,
      labels: pairs[0] && [...pairs[0].querySelectorAll("span")].map((item) => item.textContent.trim()),
      fits: pairs.every((pair) => {
        const cell = pair.closest("td");
        const pairRect = pair.getBoundingClientRect();
        const cellRect = cell.getBoundingClientRect();
        return pair.scrollWidth <= pair.clientWidth + 1
          && pairRect.top >= cellRect.top - 1
          && pairRect.bottom <= cellRect.bottom + 1;
      }),
    };
  })()`);
}

async function main() {
  const targets = await fetch(`http://127.0.0.1:${PORT}/json`).then((response) => response.json());
  const target = targets.find((item) => item.type === "page" && item.url.includes("index.html"));
  if (!target) throw new Error("index.html page not found");

  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
  });
  ws.onmessage = (event) => {
    const message = JSON.parse(event.data);
    const request = pending.get(message.id);
    if (!request) return;
    pending.delete(message.id);
    request.resolve(message.result || {});
  };

  await send("Runtime.enable");
  await send("Page.enable");
  await send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await send("Page.reload", { ignoreCache: true });
  await waitFor(`!!window.WorkspaceTabs && document.getElementById("boot-screen").classList.contains("hidden")`);
  check("cold start keeps optional panel and xterm scripts unloaded", await evaluate(`
    !document.querySelector("script[data-lazy-panel-script]") && !window.Terminal
  `));
  await evaluate(`document.getElementById("release-notes-close")?.click()`);
  await evaluate(`WorkspaceTabs.newUsageTab()`);
  await waitFor(`!document.getElementById("usage-panel").classList.contains("hidden") && document.querySelectorAll(".usage-select-trigger").length === 3`);
  await waitFor(`!document.querySelector(".usage-loading") && !document.getElementById("usage-panel").classList.contains("is-refreshing")`);
  await sleep(100);

  console.log("Desktop dropdown");
  check("native selects are removed", await evaluate(`document.querySelectorAll(".usage-filterbar select").length === 0`));
  check("three themed triggers render", await evaluate(`document.querySelectorAll(".usage-select-trigger").length === 3`));
  check("trigger dimensions stay stable", await evaluate(`[...document.querySelectorAll(".usage-select-trigger")].every((el) => Math.round(el.getBoundingClientRect().height) === 34)`));
  const latencyLayout = await evaluate(`(() => {
    const pair = document.querySelector(".usage-metric-card.latency .usage-latency-pair");
    if (!pair) return null;
    const labels = [...pair.querySelectorAll("span")].map((item) => item.textContent.trim());
    const values = [...pair.querySelectorAll("strong")].map((item) => item.textContent.trim());
    return { labels, values, fits: pair.scrollWidth <= pair.clientWidth + 1 };
  })()`);
  check("performance summary includes first-token, total-duration and TPS rows", latencyLayout && latencyLayout.labels.join("/") === "首字/总耗时/TPS" && latencyLayout.values.length === 3, latencyLayout);
  check("latency summary does not clip", latencyLayout && latencyLayout.fits, latencyLayout);

  const requestPerformance = await inspectPerformanceTable("requests");
  check("request rows render three performance metrics without clipping", requestPerformance.rows > 0 && requestPerformance.pairs === requestPerformance.rows && requestPerformance.labels.join("/") === "首字/总耗时/TPS" && requestPerformance.fits, requestPerformance);
  check("request performance header names latency and TPS", requestPerformance.header.includes("延迟 / TPS"), requestPerformance.header);
  check("request details are bounded to one 50-row page", requestPerformance.rows <= 50, requestPerformance.rows);
  check("request pagination reports the total result count", await evaluate(`
    document.querySelector(".usage-table-foot > span:first-child")?.textContent.includes("共")
  `));
  const providerPerformance = await inspectPerformanceTable("providers");
  check("provider rows render average performance without clipping", providerPerformance.rows > 0 && providerPerformance.pairs === providerPerformance.rows && providerPerformance.labels.join("/") === "首字/总耗时/TPS" && providerPerformance.fits, providerPerformance);
  const modelPerformance = await inspectPerformanceTable("models");
  check("model rows render average performance without clipping", modelPerformance.rows > 0 && modelPerformance.pairs === modelPerformance.rows && modelPerformance.labels.join("/") === "首字/总耗时/TPS" && modelPerformance.fits, modelPerformance);
  await evaluate(`document.querySelector('[data-usage-tab="requests"]').click()`);

  await evaluate(`document.querySelector('[data-usage-select="range"]').click()`);
  check("range menu opens with selected state", await evaluate(`(() => {
    const trigger = document.querySelector('[data-usage-select="range"]');
    const menu = document.getElementById(trigger.getAttribute("aria-controls"));
    return trigger.getAttribute("aria-expanded") === "true" && !menu.classList.contains("hidden") && menu.querySelectorAll('[role="option"]').length === 4 && menu.querySelectorAll('[aria-selected="true"]').length === 1;
  })()`));
  check("menu stays above dashboard content", await evaluate(`(() => {
    const menu = document.querySelector('[data-usage-select="range"]').closest(".usage-select").querySelector(".usage-select-menu");
    const rect = menu.getBoundingClientRect();
    const topElement = document.elementFromPoint(rect.left + 18, rect.bottom - 14);
    return !!topElement && topElement.closest(".usage-select-menu") === menu;
  })()`));
  const desktopShot = await screenshot("pi-desktop-usage-dropdown-desktop.png");
  const originalTheme = await evaluate(`getTheme()`);
  await evaluate(`applyTheme("light")`);
  await sleep(500);
  await send("Page.reload", { ignoreCache: true });
  await waitFor(`!!window.WorkspaceTabs && document.getElementById("boot-screen").classList.contains("hidden")`);
  await evaluate(`WorkspaceTabs.newUsageTab()`);
  await waitFor(`document.querySelectorAll(".usage-select-trigger").length === 3`);
  await evaluate(`document.querySelector('[data-usage-select="range"]').click()`);
  const lightColors = await evaluate(`(() => ({
    theme: document.documentElement.dataset.theme,
    rootBg: getComputedStyle(document.documentElement).getPropertyValue("--bg").trim(),
    rootText: getComputedStyle(document.documentElement).getPropertyValue("--text").trim(),
    body: getComputedStyle(document.body).color,
    heading: getComputedStyle(document.querySelector(".usage-panel-head h1")).color,
    trigger: getComputedStyle(document.querySelector(".usage-select-trigger")).backgroundColor,
  }))()`);
  check("light theme colors render after reload", lightColors.heading === "rgb(29, 29, 31)" && lightColors.trigger === "rgb(255, 255, 255)", lightColors);
  const lightShot = await screenshot("pi-desktop-usage-dropdown-light.png");

  await evaluate(`applyTheme(${JSON.stringify(originalTheme)})`);
  await sleep(500);
  await send("Page.reload", { ignoreCache: true });
  await waitFor(`!!window.WorkspaceTabs && document.getElementById("boot-screen").classList.contains("hidden")`);
  await evaluate(`WorkspaceTabs.newUsageTab()`);
  await waitFor(`document.querySelectorAll(".usage-select-trigger").length === 3`);
  await evaluate(`document.querySelector('[data-usage-select="range"]').click()`);
  await evaluate(`document.querySelector(".usage-panel-head h1").click()`);
  check("outside click closes menu", await evaluate(`document.querySelector('[data-usage-select="range"]').getAttribute("aria-expanded") === "false"`));

  await evaluate(`document.querySelector('[data-usage-select="provider"]').click()`);
  const refreshProbe = await evaluate(`(async () => {
    const panel = document.getElementById("usage-panel");
    const stable = {
      shell: panel.querySelector(".usage-panel-inner"),
      head: panel.querySelector(".usage-panel-head"),
      filters: panel.querySelector('[data-usage-region="filters"]'),
      summary: panel.querySelector('[data-usage-region="summary"]'),
      tabs: panel.querySelector('[data-usage-region="tabs"]'),
      content: panel.querySelector('[data-usage-region="content"]'),
      providerTrigger: panel.querySelector('[data-usage-select="provider"]'),
    };
    let loadingSeen = !!panel.querySelector(".usage-loading");
    const observer = new MutationObserver(() => {
      if (panel.querySelector(".usage-loading")) loadingSeen = true;
    });
    observer.observe(panel, { childList: true, subtree: true });
    const maxScroll = Math.max(0, panel.scrollHeight - panel.clientHeight);
    panel.scrollTop = Math.min(180, maxScroll);
    const expectedScroll = panel.scrollTop;
    await UsagePanel.refresh();
    await new Promise((resolve) => setTimeout(resolve, 50));
    observer.disconnect();
    return {
      shellStable: stable.shell === panel.querySelector(".usage-panel-inner"),
      headStable: stable.head === panel.querySelector(".usage-panel-head"),
      regionNodesStable: stable.filters === panel.querySelector('[data-usage-region="filters"]')
        && stable.summary === panel.querySelector('[data-usage-region="summary"]')
        && stable.tabs === panel.querySelector('[data-usage-region="tabs"]')
        && stable.content === panel.querySelector('[data-usage-region="content"]'),
      unchangedFilterStable: stable.providerTrigger === panel.querySelector('[data-usage-select="provider"]'),
      menuOpen: panel.querySelector('[data-usage-select="provider"]').getAttribute("aria-expanded") === "true",
      loadingSeen,
      scrollStable: Math.abs(panel.scrollTop - expectedScroll) <= 1,
      refreshingFinished: !panel.classList.contains("is-refreshing") && panel.getAttribute("aria-busy") === "false",
    };
  })()`);
  check("live refresh keeps the dashboard shell mounted", refreshProbe.shellStable && refreshProbe.headStable, refreshProbe);
  check("live refresh keeps stable region containers mounted", refreshProbe.regionNodesStable, refreshProbe);
  check("unchanged filters are not rebuilt", refreshProbe.unchangedFilterStable, refreshProbe);
  check("live refresh never swaps data for a loading screen", !refreshProbe.loadingSeen, refreshProbe);
  check("live refresh preserves panel scroll position", refreshProbe.scrollStable, refreshProbe);
  check("live refresh preserves the open menu", refreshProbe.menuOpen, refreshProbe);
  check("live refresh clears its local busy state", refreshProbe.refreshingFinished, refreshProbe);
  await evaluate(`document.querySelector(".usage-panel-head h1").click()`);

  await evaluate(`(() => {
    const trigger = document.querySelector('[data-usage-select="range"]');
    trigger.focus();
    trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  })()`);
  await waitFor(`document.querySelector('[data-usage-select="range"] .usage-select-value').textContent.trim() === "最近 7 天"`);
  check("arrow keys and Enter select an option", true);

  await evaluate(`(() => {
    document.querySelector('[data-usage-select="range"]').click();
    document.querySelector('[data-usage-option="range"][data-usage-value="custom"]').click();
  })()`);
  check("custom range reveals two date fields", await evaluate(`document.querySelectorAll('.usage-date-fields input[type="date"]').length === 2`));
  await evaluate(`(() => {
    document.querySelector('[data-usage-select="range"]').click();
    document.querySelector('[data-usage-option="range"][data-usage-value="today"]').click();
  })()`);

  console.log("Narrow viewport");
  await send("Emulation.setDeviceMetricsOverride", { width: 540, height: 900, deviceScaleFactor: 1, mobile: false });
  await evaluate(`if (!document.getElementById("sidebar").classList.contains("collapsed")) document.getElementById("btn-sidebar").click()`);
  await sleep(300);
  await evaluate(`document.querySelector('[data-usage-select="model"]').click()`);
  const narrowLayout = await evaluate(`(() => {
    const panel = document.getElementById("usage-panel");
    const menu = document.querySelector('[data-usage-select="model"]').closest(".usage-select").querySelector(".usage-select-menu");
    const rect = menu.getBoundingClientRect();
    const filterbar = document.querySelector(".usage-filterbar").getBoundingClientRect();
    const groups = [...document.querySelectorAll(".usage-filter-group")].map((el) => el.getBoundingClientRect());
    const topElement = document.elementFromPoint(rect.left + 18, Math.min(rect.top + 18, rect.bottom - 2));
    return {
      panelFits: panel.scrollWidth <= panel.clientWidth + 1,
      menuFits: rect.left >= 0 && rect.right <= innerWidth + 1,
      menuVisible: getComputedStyle(menu).display !== "none" && getComputedStyle(menu).visibility === "visible" && rect.width > 0 && rect.height > 0,
      menuOnTop: !!topElement && topElement.closest(".usage-select-menu") === menu,
      fullWidthGroups: groups.every((item) => item.width >= filterbar.width - 34),
      viewport: innerWidth,
      panel: [panel.clientWidth, panel.scrollWidth],
      filterbar: [filterbar.left, filterbar.top, filterbar.right, filterbar.bottom],
      menu: [rect.left, rect.top, rect.right, rect.bottom],
      groups: groups.map((item) => item.width),
    };
  })()`);
  check("narrow layout has no horizontal overflow", narrowLayout.panelFits, narrowLayout);
  check("open menu stays inside viewport", narrowLayout.menuFits, narrowLayout);
  check("open menu is visible and topmost", narrowLayout.menuVisible && narrowLayout.menuOnTop, narrowLayout);
  check("filters become full-width rows", narrowLayout.fullWidthGroups, narrowLayout);
  const narrowShot = await screenshot("pi-desktop-usage-dropdown-narrow.png", { fromSurface: false });

  await evaluate(`WorkspaceTabs.closeTab("usage:dashboard")`);
  check("closing the usage tab destroys its retained DOM", await evaluate(`
    document.getElementById("usage-panel").childElementCount === 0
  `));

  console.log(`Desktop screenshot: ${desktopShot}`);
  console.log(`Light screenshot: ${lightShot}`);
  console.log(`Narrow screenshot: ${narrowShot}`);
  console.log(failures ? `${failures} check(s) failed` : "All checks passed");
  process.exit(failures ? 1 : 0);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
