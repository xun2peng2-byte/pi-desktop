// 验证侧边栏：分组渲染、折叠/展开、宽度拖拽后的持久化，并截图
"use strict";
const PORT = process.env.CDP_PORT || 9333;
const fs = require("fs");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let ws;
let msgId = 0;
const pending = new Map();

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

async function shot(name) {
  const s = await send("Page.captureScreenshot", { format: "png" });
  fs.writeFileSync(name, Buffer.from(s.data, "base64"));
  console.log("screenshot ->", name);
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
  await sleep(1500);

  // 1) 初始状态：分组标题 + 新会话项结构
  const initial = await evaluate(`(() => {
    const groups = [...document.querySelectorAll(".session-group-head")].map((h) => h.textContent);
    const first = document.querySelector("#session-list .session-item");
    return {
      groups,
      sidebarW: Math.round(document.getElementById("sidebar").getBoundingClientRect().width),
      itemHasActiveBar: !!first,
      liveDot: !!document.querySelector(".session-live"),
      resizerExists: !!document.getElementById("sidebar-resizer"),
      btnExists: !!document.getElementById("btn-sidebar"),
      savedW: localStorage.getItem("piDesktop.sidebarWidth"),
    };
  })()`);
  console.log("initial:", JSON.stringify(initial, null, 2));
  await shot("smoke-sidebar-1-normal.png");

  // 2) 折叠（点击按钮）
  await evaluate(`document.getElementById("btn-sidebar").click()`);
  await sleep(600);
  const collapsed = await evaluate(`(() => ({
    w: Math.round(document.getElementById("sidebar").getBoundingClientRect().width),
    cls: document.getElementById("sidebar").className,
    saved: localStorage.getItem("piDesktop.sidebarCollapsed"),
  }))()`);
  console.log("collapsed:", JSON.stringify(collapsed));
  await shot("smoke-sidebar-2-collapsed.png");

  // 3) Ctrl+B 展开
  await evaluate(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "b", ctrlKey: true, bubbles: true }))`);
  await sleep(600);
  const expanded = await evaluate(`(() => ({
    w: Math.round(document.getElementById("sidebar").getBoundingClientRect().width),
    saved: localStorage.getItem("piDesktop.sidebarCollapsed"),
  }))()`);
  console.log("expanded:", JSON.stringify(expanded));

  // 4) 模拟拖拽手柄调宽到 360
  const resized = await evaluate(`(() => {
    const r = document.getElementById("sidebar-resizer");
    const rect = r.getBoundingClientRect();
    const sx = rect.x + rect.width / 2, sy = 300;
    const opts = (x) => ({ bubbles: true, cancelable: true, button: 0, clientX: x, clientY: sy, pointerId: 1 });
    r.dispatchEvent(new PointerEvent("pointerdown", opts(sx)));
    r.dispatchEvent(new PointerEvent("pointermove", opts(sx + 80)));
    r.dispatchEvent(new PointerEvent("pointerup", opts(sx + 80)));
    return {
      w: Math.round(document.getElementById("sidebar").getBoundingClientRect().width),
      saved: localStorage.getItem("piDesktop.sidebarWidth"),
    };
  })()`);
  console.log("resized:", JSON.stringify(resized));
  await shot("smoke-sidebar-3-wide.png");

  // 5) 双击手柄恢复默认 280
  const reset = await evaluate(`(() => {
    const r = document.getElementById("sidebar-resizer");
    r.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    return new Promise((res) => setTimeout(() => res({
      w: Math.round(document.getElementById("sidebar").getBoundingClientRect().width),
      saved: localStorage.getItem("piDesktop.sidebarWidth"),
    }), 500));
  })()`);
  console.log("reset:", JSON.stringify(reset));

  ws.close();
  process.exit(0);
}

main().catch((e) => { console.error(e); process.exit(1); });
