// 工作区标签溢出菜单端到端验证：窄视口收起多余标签 -> 菜单完整展示 ->
// 点击隐藏标签后激活且回到可见区 -> 宽视口恢复全部标签。
// 前置：node tools/start.js --remote-debugging-port=9555 --user-data-dir=C:/tmp/taboverflow-e2e
"use strict";

const PORT = process.env.CDP_PORT || 9555;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let ws;
let msgId = 0;
let failures = 0;
const pending = new Map();

function check(name, condition, extra) {
  if (condition) console.log(`  OK ${name}`);
  else {
    failures++;
    console.log(`  FAIL ${name}${extra ? " - " + JSON.stringify(extra).slice(0, 500) : ""}`);
  }
}

function send(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = ++msgId;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
}

async function evaluate(expression) {
  const response = await send("Runtime.evaluate", {
    expression,
    returnByValue: true,
    awaitPromise: true,
  });
  if (response.exceptionDetails) {
    throw new Error(`${JSON.stringify(response.exceptionDetails).slice(0, 600)}\nExpression: ${expression.slice(0, 400)}`);
  }
  return response.result ? response.result.value : undefined;
}

async function waitFor(expression, timeoutMs = 30000, label = expression) {
  const startedAt = Date.now();
  for (;;) {
    if (await evaluate(expression)) return;
    if (Date.now() - startedAt > timeoutMs) throw new Error(`waitFor timeout: ${label}`);
    await sleep(150);
  }
}

const SNAPSHOT = `(() => {
  const tabs = [...document.querySelectorAll("#wtabs .wtab")];
  return {
    all: tabs.map((tab) => tab.dataset.id),
    hidden: tabs.filter((tab) => tab.hidden).map((tab) => tab.dataset.id),
    visible: tabs.filter((tab) => !tab.hidden).map((tab) => tab.dataset.id),
    active: tabs.find((tab) => tab.classList.contains("active"))?.dataset.id || null,
    overflowHidden: document.getElementById("wtab-overflow").hidden,
    overflowTitle: document.getElementById("wtab-overflow").title,
  };
})()`;

async function main() {
  const targets = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json();
  const target = targets.find((item) => item.type === "page" && item.url.includes("index.html"));
  if (!target) throw new Error("index.html page not found");

  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
  });
  ws.onmessage = (event) => {
    const message = JSON.parse(event.data);
    if (!message.id || !pending.has(message.id)) return;
    pending.get(message.id).resolve(message.result || {});
    pending.delete(message.id);
  };
  await send("Runtime.enable");
  await send("Page.enable");

  await evaluate(`localStorage.removeItem("piDesktop.workspaceTabs")`);
  await send("Page.reload", { ignoreCache: true });
  await waitFor(`!!window.WorkspaceTabs && document.getElementById("boot-screen").classList.contains("hidden")`, 30000, "application boot");

  await waitFor(`!document.getElementById("session-view").classList.contains("hidden")`, 10000, "session view");
  await evaluate(`document.documentElement.dataset.hasBackground = "true"; document.getElementById("wtab-add").click()`);
  await waitFor(`!document.getElementById("wtab-add-pop").classList.contains("hidden")`);
  const addMenuHit = await evaluate(`(() => {
    const menu = document.getElementById("wtab-add-pop");
    const items = [...menu.querySelectorAll(".wtab-add-menu")].map((item) => {
      const rect = item.getBoundingClientRect();
      const topElement = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
      return {
        label: item.textContent.trim(),
        topElement: topElement ? topElement.tagName.toLowerCase() + "#" + topElement.id + "." + topElement.className : null,
        onTop: Boolean(topElement && menu.contains(topElement)),
      };
    });
    return {
      allItemsOnTop: items.length === 4 && items.every((item) => item.onTop),
      items,
    };
  })()`);
  check("wallpaper session view keeps every add-menu item topmost", addMenuHit.allItemsOnTop, addMenuHit);
  await evaluate(`document.getElementById("wtab-add").click()`);

  // A wide viewport keeps the setup deterministic; the final database tab is active.
  await send("Emulation.setDeviceMetricsOverride", { width: 1600, height: 900, deviceScaleFactor: 1, mobile: false });
  for (let i = 0; i < 9; i++) await evaluate(`WorkspaceTabs.newDbTab()`);
  await waitFor(`document.querySelectorAll("#wtabs .wtab").length >= 9`, 10000, "create tabs");

  await send("Emulation.setDeviceMetricsOverride", { width: 720, height: 800, deviceScaleFactor: 1, mobile: false });
  await evaluate(`WorkspaceTabs.render()`);
  await waitFor(`!document.getElementById("wtab-overflow").hidden && document.querySelectorAll("#wtabs .wtab[hidden]").length > 0`, 10000, "overflow layout");

  let snapshot = await evaluate(SNAPSHOT);
  check("narrow viewport hides only part of the tabs", snapshot.hidden.length > 0 && snapshot.visible.length > 0, snapshot);
  check("active tab remains visible", snapshot.active && snapshot.visible.includes(snapshot.active), snapshot);
  check("overflow button reports the hidden count", snapshot.overflowTitle.startsWith(`${snapshot.hidden.length} `), snapshot);
  check("overflow arrow is the rightmost tab-bar control", await evaluate(`document.getElementById("wtab-overflow").getBoundingClientRect().right > document.getElementById("wtab-add").getBoundingClientRect().right`));

  await evaluate(`document.documentElement.dataset.hasBackground = "true"; document.getElementById("wtab-overflow").click()`);
  await waitFor(`!document.getElementById("wtab-overflow-pop").hidden`);
  const menuIds = await evaluate(`[...document.querySelectorAll("#wtab-overflow-pop .wtab-overflow-item")].map((item) => item.dataset.id)`);
  check("menu entries exactly match hidden tabs", menuIds.join("|") === snapshot.hidden.join("|"), { hidden: snapshot.hidden, menuIds });
  const menuHit = await evaluate(`(() => {
    const menu = document.getElementById("wtab-overflow-pop");
    const item = menu.querySelector(".wtab-overflow-item");
    const rect = item.getBoundingClientRect();
    const topElement = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
    return {
      menuRect: { left: menu.getBoundingClientRect().left, top: menu.getBoundingClientRect().top, width: menu.offsetWidth, height: menu.offsetHeight },
      topElement: topElement ? topElement.tagName.toLowerCase() + "#" + topElement.id + "." + topElement.className : null,
      menuOnTop: Boolean(topElement && menu.contains(topElement)),
    };
  })()`);
  check("wallpaper mode keeps the overflow menu above the workspace", menuHit.menuOnTop, menuHit);

  const targetId = snapshot.hidden[0];
  await evaluate(`(() => {
    const id = ${JSON.stringify(targetId)};
    [...document.querySelectorAll("#wtab-overflow-pop .wtab-overflow-item")].find((item) => item.dataset.id === id).click();
  })()`);
  await waitFor(`(() => {
    const id = ${JSON.stringify(targetId)};
    const tab = [...document.querySelectorAll("#wtabs .wtab")].find((item) => item.dataset.id === id);
    return tab && tab.classList.contains("active") && !tab.hidden;
  })()`, 10000, "activate hidden tab");
  snapshot = await evaluate(SNAPSHOT);
  check("selecting a hidden tab activates it and brings it into view", snapshot.active === targetId && snapshot.visible.includes(targetId), snapshot);
  check("menu closes after selection", await evaluate(`document.getElementById("wtab-overflow-pop").hidden`));

  await send("Emulation.setDeviceMetricsOverride", { width: 1600, height: 900, deviceScaleFactor: 1, mobile: false });
  await evaluate(`WorkspaceTabs.render()`);
  await waitFor(`document.getElementById("wtab-overflow").hidden && document.querySelectorAll("#wtabs .wtab[hidden]").length === 0`, 10000, "restore wide layout");
  snapshot = await evaluate(SNAPSHOT);
  check("wide viewport restores all tabs and hides the arrow", snapshot.hidden.length === 0 && snapshot.overflowHidden, snapshot);

  await send("Emulation.clearDeviceMetricsOverride");
  console.log(failures ? `\n${failures} checks failed` : "\nAll checks passed");
  process.exit(failures ? 1 : 0);
}

main().catch((error) => {
  console.error("E2E failed:", error);
  process.exit(1);
});
