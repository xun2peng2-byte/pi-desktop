// Codex account card and usage view regression check.
// Prerequisite: isolated app instance with CDP_PORT (default 9683).
"use strict";

const { createCdpClient } = require("./cdp-client");

const PORT = process.env.CDP_PORT || 9683;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let failures = 0;

function check(name, condition, detail) {
  if (condition) console.log(`  OK ${name}`);
  else {
    failures += 1;
    console.log(`  FAIL ${name}: ${JSON.stringify(detail).slice(0, 600)}`);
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
  check("connected card offers usage, Fast, and logout", connectedHtml.includes("已登录") && connectedHtml.includes("查看额度") && connectedHtml.includes('id="pv-codex-fast"') && connectedHtml.includes("checked") && connectedHtml.includes("退出"), connectedHtml);

  await evaluate(`renderCodexUsage({
    planType: "pro",
    credits: { hasCredits: true, unlimited: false, balance: "12.50" },
    limits: [{
      id: "codex", name: "Codex", limitReached: false,
      primary: { usedPercent: 42, windowMinutes: 300, resetsAt: 1735689600 },
      secondary: { usedPercent: 5, windowMinutes: 10080, resetsAt: 1736208000 }
    }]
  })`);
  const usage = await evaluate(`(() => ({
    text: document.getElementById("providers-modal").textContent,
    bars: [...document.querySelectorAll(".codex-window .usage-fill")].map((bar) => bar.style.width),
    fits: document.getElementById("providers-modal").scrollWidth <= document.getElementById("providers-modal").clientWidth + 1,
  }))()`);
  check("usage view shows plan, credits, windows, and progress", /套餐：pro/.test(usage.text) && /Credits：12.50/.test(usage.text) && /5 小时窗口/.test(usage.text) && /7 天窗口/.test(usage.text) && usage.bars.join(",") === "42%,5%", usage);
  check("desktop usage view has no horizontal overflow", usage.fits, usage);

  await send("Emulation.setDeviceMetricsOverride", {
    width: 420,
    height: 760,
    deviceScaleFactor: 1,
    mobile: true,
  });
  await sleep(200);
  const narrowFits = await evaluate(`document.getElementById("providers-modal").scrollWidth <= document.getElementById("providers-modal").clientWidth + 1`);
  check("narrow usage view has no horizontal overflow", narrowFits, {});

  await evaluate(`els.providersOverlay.classList.add("hidden")`);
  ws.close();
  console.log(failures ? `${failures} check(s) failed` : "All checks passed");
  process.exit(failures ? 1 : 0);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
