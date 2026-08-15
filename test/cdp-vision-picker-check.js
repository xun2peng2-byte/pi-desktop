// 识图模型选择器（供应商管理弹窗内）回归检查：与顶部 #model-picker 统一的自定义下拉，
// 验证结构、展开、选中持久化、重开高亮、外部点击关闭、明暗主题。
// 独立实例（绝不能对用户的在跑实例运行）：
//   1. 预置带 image 输入模型的供应商：
//      mkdir -p C:/tmp/vision-picker-e2e-agent && 写入 models.json（providers 含 input:["text","image"] 的模型）
//   2. node tools/start.js --remote-debugging-port=9444 --user-data-dir=C:/tmp/vision-picker-e2e
//      （环境变量 PI_CODING_AGENT_DIR=C:/tmp/vision-picker-e2e-agent 指向该预置目录）
//   3. node test/cdp-vision-picker-check.js（CDP_PORT 可覆盖端口）
"use strict";

const { createCdpClient } = require("./cdp-client");

const fs = require("fs");
const os = require("os");
const path = require("path");

const PORT = process.env.CDP_PORT || 9444;
const AGENT_DIR = process.env.PI_CODING_AGENT_DIR;
const MODELS_FILE = AGENT_DIR ? path.join(AGENT_DIR, "models.json") : null;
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

async function screenshot(name) {
  const response = await send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
  const file = path.join(os.tmpdir(), name);
  fs.writeFileSync(file, Buffer.from(response.data, "base64"));
  return file;
}

async function main() {
  if (!MODELS_FILE || !fs.existsSync(MODELS_FILE)) {
    throw new Error("PI_CODING_AGENT_DIR 必须指向预置了带 image 模型供应商的 models.json 的目录");
  }
  // 清理上次运行的选择，保证初始为默认状态
  const json = JSON.parse(fs.readFileSync(MODELS_FILE, "utf8"));
  delete json.visionModel;
  fs.writeFileSync(MODELS_FILE, JSON.stringify(json, null, 2) + "\n");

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

  const originalTheme = await evaluate(`getTheme()`);
  try {
    await evaluate(`(() => {
      els.aboutOverlay.classList.add("hidden");
      applyTheme("dark");
      openProviderManager();
    })()`);
    await waitFor(`!!document.getElementById("pv-vision-btn")`);
    await sleep(400);

    console.log("Structure (dark)");
    const structure = await evaluate(`(() => {
      const btn = document.getElementById("pv-vision-btn");
      const pop = document.getElementById("pv-vision-pop");
      return {
        label: document.getElementById("pv-vision-label").textContent,
        btnClass: btn.className,
        hasIcon: !!btn.querySelector(".picker-icon"),
        hasCaret: !!btn.querySelector(".picker-caret"),
        popHidden: pop.classList.contains("hidden"),
        selectGone: !document.getElementById("pv-vision-model"),
      };
    })()`);
    check("native select is gone", structure.selectGone, structure);
    check("picker-btn matches the unified style (icon + label + caret)", structure.hasIcon && structure.hasCaret && structure.btnClass.includes("picker-btn"), structure);
    check("default label shown", structure.label === "默认（opencode / MiMo-V2.5）", structure);
    check("popover closed initially", structure.popHidden, structure);

    console.log("Open popover (dark)");
    await evaluate(`(() => {
      const pop = document.getElementById("pv-vision-pop");
      // detached 窗口冻结 rAF 导致入场动画停在首帧；真实窗口可见时动画正常
      pop.style.animation = "none";
      pop.style.opacity = "1";
      document.getElementById("pv-vision-btn").click();
    })()`);
    await sleep(250);
    const open = await evaluate(`(() => {
      const pop = document.getElementById("pv-vision-pop");
      const rows = [...pop.querySelectorAll(".picker-row")];
      const btn = document.getElementById("pv-vision-btn");
      const rect = pop.getBoundingClientRect();
      const hit = document.elementFromPoint(rect.left + 20, rect.top + 20);
      return {
        expanded: btn.getAttribute("aria-expanded"),
        btnOpenClass: btn.classList.contains("open"),
        rowCount: rows.length,
        titles: rows.map((r) => r.querySelector(".row-title").textContent),
        activeCount: rows.filter((r) => r.classList.contains("active")).length,
        activeTitle: rows.find((r) => r.classList.contains("active"))?.querySelector(".row-title").textContent,
        fits: rect.left >= 0 && rect.right <= innerWidth && rect.bottom <= innerHeight,
        bg: getComputedStyle(pop).backgroundColor,
        topmost: !!hit && !!hit.closest("#pv-vision-pop"),
      };
    })()`);
    check("popover opens with default + configured vision models", open.expanded === "true" && open.btnOpenClass && open.rowCount >= 2, open);
    check("default row is active initially", open.activeCount === 1 && open.activeTitle === "默认（opencode / MiMo-V2.5）", open);
    check("rows list provider / model names", open.titles[0] === "默认（opencode / MiMo-V2.5）" && open.titles.slice(1).every((t) => /^.+ \/ .+$/.test(t)), open);
    check("popover is themed, topmost, inside viewport", open.bg && open.topmost && open.fits, open);

    console.log("Selection flow");
    await evaluate(`(() => {
      const pop = document.getElementById("pv-vision-pop");
      const row = [...pop.querySelectorAll(".picker-row")].find((r) => r.dataset.value && r.dataset.value.split("|").length === 2);
      row.click();
    })()`);
    await sleep(600);
    const after = await evaluate(`(() => {
      const btn = document.getElementById("pv-vision-btn");
      return {
        label: document.getElementById("pv-vision-label").textContent,
        expanded: btn.getAttribute("aria-expanded"),
        popHidden: document.getElementById("pv-vision-pop").classList.contains("hidden"),
      };
    })()`);
    check("label updates to picked model", /^.+ \/ .+$/.test(after.label), after);
    check("popover closes after pick", after.expanded === "false" && after.popHidden, after);
    const savedJson = JSON.parse(fs.readFileSync(MODELS_FILE, "utf8"));
    check(
      "visionModel persisted in models.json",
      !!(savedJson.visionModel && savedJson.visionModel.provider && savedJson.visionModel.model),
      savedJson.visionModel
    );

    console.log("Reopen shows active state");
    await evaluate(`document.getElementById("pv-vision-btn").click()`);
    await sleep(250);
    const reopened = await evaluate(`(() => {
      const pop = document.getElementById("pv-vision-pop");
      const active = pop.querySelector(".picker-row.active");
      return { activeValue: active.dataset.value, activeCount: pop.querySelectorAll(".picker-row.active").length };
    })()`);
    check("saved pick is active on reopen", reopened.activeCount === 1 && reopened.activeValue === `${savedJson.visionModel.provider}|${savedJson.visionModel.model}`, reopened);

    console.log("Outside click closes");
    await evaluate(`document.querySelector(".pv-vision .pv-go-title").dispatchEvent(new PointerEvent("click", { bubbles: true }))`);
    await sleep(150);
    const outside = await evaluate(`document.getElementById("pv-vision-pop").classList.contains("hidden")`);
    check("outside click closes the popover", outside, {});

    console.log("Light theme");
    await evaluate(`applyTheme("light")`);
    await sleep(200);
    const light = await evaluate(`(() => {
      const card = document.querySelector(".pv-go.pv-vision");
      const btn = document.getElementById("pv-vision-btn");
      return {
        cardBg: getComputedStyle(card).backgroundColor,
        btnBg: getComputedStyle(btn).backgroundColor,
        btnColor: getComputedStyle(btn).color,
      };
    })()`);
    check("vision card and button restyle in light theme", light.cardBg && light.btnBg && light.btnColor, light);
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
