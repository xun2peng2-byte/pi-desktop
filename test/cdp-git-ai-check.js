// Git 面板 AI 提交信息端到端验证：
//   [1] 点击「AI 生成」按钮的文字区域（span#gp-ai-label，原事件委托死区）能触发生成
//   [2] 生成在合理时间内完成并填入提交框（--thinking off 提速）
//   [3] 忙碌标记复位（按钮恢复可点，不会卡死在「生成中…」）
//   [4] 设置弹层可打开
// 前置：隔离实例，且当前项目有未提交改动：
//   node tools/start.js --remote-debugging-port=9333 --user-data-dir=/tmp/git-ai-e2e/udd
// 注意：只读验证 —— 生成结果只填入输入框，不会真的提交。
"use strict";
const PORT = process.env.CDP_PORT || 9333;
const fs = require("fs");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let ws;
let msgId = 0;
const pending = new Map();
let failures = 0;

function check(name, cond, extra) {
  if (cond) console.log(`  ✓ ${name}`);
  else {
    failures++;
    console.log(`  ✗ ${name}${extra ? " — " + JSON.stringify(extra).slice(0, 300) : ""}`);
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
  const res = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
  if (res.exceptionDetails) throw new Error(JSON.stringify(res.exceptionDetails).slice(0, 800));
  return res.result ? res.result.value : undefined;
}

async function waitFor(expr, timeoutMs = 15000, label = expr) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try {
      if (await evaluate(expr)) return true;
    } catch {
      // 页面未就绪，继续等
    }
    await sleep(300);
  }
  throw new Error("waitFor 超时: " + label);
}

async function main() {
  const res = await fetch(`http://127.0.0.1:${PORT}/json`);
  const target = (await res.json()).find((t) => t.type === "page" && t.url.includes("index.html"));
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  ws.onmessage = (e) => {
    const msg = JSON.parse(e.data);
    if (msg.id && pending.has(msg.id)) {
      pending.get(msg.id).resolve(msg.result || {});
      pending.delete(msg.id);
    }
  };
  await send("Page.enable");
  await waitFor(`document.getElementById("boot-screen") && document.getElementById("boot-screen").classList.contains("hidden")`, 60000, "应用启动");
  // 起点归零：Git 标签按仓库持久化，上次运行可能留下已失效仓库的标签
  await evaluate(`localStorage.removeItem("piDesktop.workspaceTabs")`);
  await send("Page.reload", { ignoreCache: true });
  await waitFor(`document.getElementById("boot-screen") && document.getElementById("boot-screen").classList.contains("hidden")`, 60000, "应用重启");
  await sleep(800);

  // 打开 Git 面板
  await evaluate(`document.getElementById("btn-git").click()`);
  await waitFor(`document.getElementById("gp-ai-gen") && !document.getElementById("gp-ai-gen").disabled`, 30000, "AI 按钮可用");

  console.log("[1] 点击按钮文字区域（原死区）触发生成");
  const t0 = Date.now();
  // 直接点 span#gp-ai-label —— 修复前该点击命中内部 id，静默无效
  await evaluate(`document.getElementById("gp-ai-label").click()`);
  await sleep(400);
  const busy = await evaluate(`document.getElementById("gp-ai-label").textContent`);
  check("点击后进入「生成中…」", busy === "生成中…", busy);

  console.log("[2] 等待生成完成");
  await waitFor(`document.getElementById("gp-ai-label").textContent === "AI 生成" && document.getElementById("gp-msg").value.trim().length > 0`, 60000, "生成完成");
  const elapsed = (Date.now() - t0) / 1000;
  const msg = await evaluate(`document.getElementById("gp-msg").value`);
  check("提交框已填入信息", typeof msg === "string" && msg.trim().length > 4, msg);
  check("首行像提交标题（≤72 字符）", msg.split("\n")[0].length <= 72, msg.split("\n")[0]);
  console.log(`  生成耗时 ${elapsed.toFixed(1)}s`);
  check("生成耗时 < 30s（思考已关闭）", elapsed < 30, elapsed);

  console.log("[3] 忙碌标记复位");
  check("按钮恢复可点", await evaluate(`!document.getElementById("gp-ai-gen").disabled`));
  // 复位后再点一次仍应工作（不永久卡死）
  await evaluate(`document.getElementById("gp-msg").value = ""`);
  await evaluate(`document.getElementById("gp-ai-label").click()`);
  const again = await waitFor(`document.getElementById("gp-ai-label").textContent === "生成中…"`, 5000, "二次点击触发").then(() => true).catch(() => false);
  check("二次点击仍可触发", again);
  await waitFor(`document.getElementById("gp-ai-label").textContent === "AI 生成" && document.getElementById("gp-msg").value.trim().length > 0`, 60000, "二次生成完成");

  console.log("[4] 设置弹层");
  await evaluate(`document.getElementById("gp-ai-settings").click()`);
  await sleep(400);
  check("弹层打开", await evaluate(`!document.getElementById("gp-ai-pop").classList.contains("hidden")`));
  check("模型下拉有跟随会话项", await evaluate(`[...document.querySelectorAll("#gp-ai-model option")].some(o => o.textContent.includes("跟随当前会话"))`));

  const s = await send("Page.captureScreenshot", { format: "png" });
  fs.writeFileSync("git-ai-check.png", Buffer.from(s.data, "base64"));
  console.log("  screenshot -> git-ai-check.png");

  console.log(failures ? `\n${failures} 项失败` : "\n全部通过");
  process.exit(failures ? 1 : 0);
}

main().catch((e) => {
  console.error("FATAL:", e.message);
  process.exit(1);
});
