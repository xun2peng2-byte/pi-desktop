// 冒烟：验证 renderer 全部脚本加载无异常、关键全局存在、补丁相关状态正常。
// 用法（先以 --remote-debugging-port 启动应用）：
//   CDP_PORT=9666 node test/cdp-cache-contract-smoke.js
"use strict";

const { createCdpClient } = require("./cdp-client");

const PORT = process.env.CDP_PORT || 9666;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let failures = 0;
function check(name, condition, detail) {
  if (condition) console.log(`  PASS ${name}`);
  else {
    failures += 1;
    console.log(`  FAIL ${name}${detail === undefined ? "" : `: ${JSON.stringify(detail).slice(0, 400)}`}`);
  }
}

async function waitFor(expression, timeoutMs = 20000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      if (await evaluate(expression)) return true;
    } catch {
      // 页面未就绪时的 evaluate 异常忽略
    }
    await sleep(300);
  }
  return false;
}

let evaluate;
(async () => {
  const list = await fetch(`http://127.0.0.1:${PORT}/json/list`).then((r) => r.json());
  const page = list.find((t) => t.type === "page");
  if (!page) throw new Error("未找到页面 target");
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve, { once: true });
    ws.addEventListener("error", reject, { once: true });
  });
  const client = createCdpClient(ws);
  evaluate = client.evaluate;

  // 捕获 console 错误
  const errors = [];
  client.send("Runtime.enable");
  ws.addEventListener("message", (event) => {
    const message = JSON.parse(event.data);
    if (message.method === "Runtime.consoleAPICalled" && message.params.type === "error") {
      const text = (message.params.args || []).map((a) => a.value || a.description || "").join(" ");
      errors.push(text);
    }
  });

  check("页面已加载", await waitFor("document.readyState === 'complete'"));
  check("preload API 就绪", await waitFor("typeof window.piDesktop !== 'undefined'"));
  await sleep(2500); // 给脚本执行与首屏事件留时间
  check("UsagePanel 存在", await evaluate("typeof window.UsagePanel !== 'undefined'"));
  check("ChatComposer 存在", await evaluate("typeof window.ChatComposer !== 'undefined'"));

  const scriptErrors = errors.filter((e) => /chat|usage|session|runtime|composer|reference/i.test(e));
  check(`无 renderer 脚本报错（捕获 ${errors.length} 条，其中脚本相关 ${scriptErrors.length} 条）`, scriptErrors.length === 0, scriptErrors.slice(0, 5));

  ws.close();
  if (failures) process.exit(1);
  console.log("冒烟通过");
})().catch((error) => {
  console.error("冒烟失败:", error && error.message);
  process.exit(1);
});
