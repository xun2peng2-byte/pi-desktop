// OpenCode Go official login card regression check.
// Prerequisite: isolated app instance, never the user's running instance:
//   node tools/start.js --remote-debugging-port=9681 --user-data-dir=C:/tmp/opencode-go-e2e
"use strict";

const { createCdpClient } = require("./cdp-client");

const fs = require("fs");
const os = require("os");
const path = require("path");

const PORT = process.env.CDP_PORT || 9681;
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
  await waitFor(
    `!!document.getElementById("boot-screen") && document.getElementById("boot-screen").classList.contains("hidden") && typeof openProviderManager === "function"`
  );

  // 打开供应商管理，验证 OpenCode Go 官方登录卡片（未连接态）
  await evaluate(`openProviderManager()`);
  await waitFor(`!!document.querySelector("#providers-modal .pv-opencode-go")`);
  const card = await evaluate(`(() => {
    const card = document.querySelector("#providers-modal .pv-opencode-go");
    const title = card.querySelector(".pv-go-title").textContent.trim();
    const sub = card.querySelector(".pv-go-sub").textContent.trim();
    const open = card.querySelector("#pv-go-open");
    const login = card.querySelector("#pv-go-login");
    return {
      title,
      sub,
      hasOpenButton: !!open && open.textContent.trim() === "打开官方登录页",
      hasLoginButton: !!login && /粘贴 API Key 连接/.test(login.textContent.trim()),
      noLogout: !card.querySelector("#pv-go-logout"),
    };
  })()`);
  check("card shows the not-connected official login state", card.title === "OpenCode Go 官方订阅" && card.hasOpenButton && card.hasLoginButton && card.noLogout, card);
  check("card describes the subscription", /首月 \$5/.test(card.sub) && /Grok 4.5/.test(card.sub), card);

  const modelSearch = await evaluate(`(() => {
    const previous = pvProviderQuery;
    const rows = [
      { family: "alpha", members: ["alpha"], primary: { name: "Alpha", models: [{ id: "gpt-alpha" }] } },
      { family: "beta", members: ["beta"], primary: { name: "Beta", models: [{ id: "kimi-k3" }] } },
    ];
    pvProviderQuery = "kimi";
    const html = renderProviderRows(rows);
    pvProviderQuery = previous;
    return {
      hasBeta: html.includes('data-id="beta"'),
      hasAlpha: html.includes('data-id="alpha"'),
      isModel: html.includes('class="pv-row pv-model-row"'),
      hasProvider: html.includes("供应商：Beta"),
    };
  })()`);
  check("provider search shows matching models with their provider", modelSearch.hasBeta && !modelSearch.hasAlpha && modelSearch.isModel && modelSearch.hasProvider, modelSearch);

  // 已连接态渲染（纯函数冒烟，不写配置）
  const connectedHtml = await evaluate(`renderGoCard(true)`);
  check(
    "connected card shows 已连接 + 更新 API Key + 断开",
    connectedHtml.includes("已连接") && connectedHtml.includes("更新 API Key") && connectedHtml.includes("断开"),
    connectedHtml
  );

  // 打开粘贴 Key 对话框
  await evaluate(`document.querySelector("#pv-go-login").click()`);
  await waitFor(`!!document.querySelector("#go-key")`);
  const dialog = await evaluate(`(() => {
    const keyInput = document.querySelector("#go-key");
    return {
      placeholder: keyInput.placeholder,
      hasConnect: !!document.querySelector("#go-connect") && document.querySelector("#go-connect").textContent.trim() === "连接",
      hasOpen: !!document.querySelector("#go-open"),
      steps: (document.querySelector("#providers-modal .modal-message") || {}).textContent || "",
      focused: document.activeElement === keyInput,
    };
  })()`);
  check("dialog asks for the official API key", dialog.placeholder === "op_..." && dialog.hasConnect && dialog.hasOpen, dialog);
  check("dialog explains the official login steps", /打开官方登录页/.test(dialog.steps) && /API Key/.test(dialog.steps), dialog);
  check("dialog autofocuses the key input", dialog.focused, dialog);

  // 空 Key 连接：本地拦截，不触网
  await evaluate(`document.querySelector("#go-connect").click()`);
  await waitFor(`!!document.querySelector(".toast")`);
  const emptyKey = await evaluate(`(() => {
    const toast = document.querySelector(".toast");
    const text = (toast && toast.textContent) || "";
    return { text, dialogStillOpen: !!document.querySelector("#go-key"), connectEnabled: !document.querySelector("#go-connect").disabled };
  })()`);
  check("empty key shows a warning and keeps the dialog open", /API Key/.test(emptyKey.text) && emptyKey.dialogStillOpen && emptyKey.connectEnabled, emptyKey);

  // 返回列表：卡片仍在
  await evaluate(`document.querySelector("#go-cancel").click()`);
  await waitFor(`!!document.querySelector("#providers-modal .pv-opencode-go")`);
  check("cancel returns to the provider list", await evaluate(`document.querySelectorAll("#providers-modal .pv-opencode-go").length === 1`));

  await evaluate(`els.providersOverlay.classList.add("hidden")`);
  console.log(failures ? `${failures} check(s) failed` : "All checks passed");
  process.exit(failures ? 1 : 0);
}

main().catch((error) => {
  console.error(error);
  try { fs.writeFileSync(path.join(os.tmpdir(), "cdp-opencode-go-login-check-error.txt"), String(error && error.stack || error)); } catch {}
  process.exit(1);
});
