"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { createCdpClient } = require("./cdp-client");
const port = Number(process.env.CDP_PORT);
const artifacts = process.env.PI_TEST_ARTIFACT_DIR;
if (!port || !artifacts || !process.env.PI_TEST_ROOT) throw new Error("必须通过 test_run 隔离运行");

(async () => {
  const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
  const page = targets.find((item) => item.type === "page" && item.url.includes("index.html"));
  assert.ok(page, "缺少桌面页面");
  const socket = new WebSocket(page.webSocketDebuggerUrl);
  const { send, evaluate } = createCdpClient(socket);
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
  const wait = async (expression) => {
    for (let attempt = 0; attempt < 300; attempt++) {
      if (await evaluate(expression)) return;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error(`等待超时：${expression}`);
  };
  const screenshot = async (name) => {
    // Windows 隐藏窗口的第二次 GPU readback 可能不响应；保留真实 DOM 的无脚本快照，
    // 在浏览器中做可见布局截图，不为截图拉起可见 Electron 或复用固定 CDP 端口。
    const html = await evaluate(`(() => { const clone = document.documentElement.cloneNode(true); clone.querySelectorAll("script,iframe").forEach((node) => node.remove());
      clone.querySelectorAll("textarea").forEach((node) => { node.textContent = document.getElementById(node.id)?.value || node.textContent; });
      clone.querySelectorAll("input").forEach((node) => { const original = document.getElementById(node.id); if (original) node.setAttribute("value", node.type === "password" ? "" : original.value); });
      const base = document.createElement("base"); base.href = new URL("./", location.href).href; clone.querySelector("head").prepend(base); return "<!doctype html>" + clone.outerHTML; })()`);
    fs.writeFileSync(path.join(artifacts, `${name}.html`), html);
    console.log(`界面快照：${name}`);
  };
  try {
    await wait('document.getElementById("boot-screen").classList.contains("hidden")');
    await evaluate('document.getElementById("release-notes-close")?.click()');
    await evaluate('document.getElementById("btn-extensions").click()');
    await wait('!!document.querySelector("#extensions-modal .em-tabs")');
    await evaluate('selectEmTab("builtin")');
    assert.equal(await evaluate('document.querySelectorAll("[data-builtin]").length'), 4);
    assert.ok(await evaluate('!!document.querySelector("#em-trust")'));
    await screenshot("pi-builtin-trust");
    await evaluate('selectEmTab("mcp")');
    await wait('!!document.querySelector("#em-mcp-json")');
    await evaluate('document.querySelector("#em-mcp-json").value = JSON.stringify({mcpServers:{demo:{command:"node",args:["not-started.js"]}}}); document.querySelector("#em-mcp-preview").click()');
    await wait('document.querySelector("#em-mcp-log").textContent.includes("仅预览")');
    assert.equal(fs.existsSync(path.join(process.env.PI_CODING_AGENT_DIR, "mcp.json")), false);
    await screenshot("pi-mcp-preview");
    await evaluate('closeExtensionManager(); window.openProviderManager()');
    await wait('!!document.querySelector("#pv-openai-login")');
    assert.ok(await evaluate('!!document.querySelector("#pv-native-search")'));
    await screenshot("pi-model-catalog");
    await evaluate('document.getElementById("pv-add").click(); renderModelForm(null)');
    assert.ok(await evaluate('!!document.querySelector("#pm-advanced-inputLimits")'));
    await screenshot("pi-model-advanced");
  } finally { socket.close(); }
  console.log("Pi 内置/信任、MCP 只读预览和模型目录 UI 检查通过；未登录或执行外部服务");
})().catch((error) => { console.error(error); process.exitCode = 1; });
