// 队列功能端到端测试：通过 Chrome DevTools Protocol 驱动运行中的 pi desktop。
// 前置：先以调试端口启动应用 ——
//   npx electron . --remote-debugging-port=9333
// 然后运行：node test/cdp-queue-test.js
"use strict";

const PORT = process.env.CDP_PORT || 9333;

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
  const res = await send("Runtime.evaluate", {
    expression,
    returnByValue: true,
    awaitPromise: true,
  });
  if (res.exceptionDetails) {
    throw new Error("evaluate failed: " + JSON.stringify(res.exceptionDetails).slice(0, 600));
  }
  return res.result ? res.result.value : undefined;
}

async function waitFor(desc, expr, timeoutMs = 60000, interval = 500) {
  const t0 = Date.now();
  for (;;) {
    let v;
    try {
      v = await evaluate(expr);
    } catch {
      v = undefined; // 页面尚未加载完（app.js 未执行）时继续等
    }
    if (v) {
      console.log(`  ✓ ${desc}（${((Date.now() - t0) / 1000).toFixed(1)}s）`);
      return v;
    }
    if (Date.now() - t0 > timeoutMs) throw new Error(`超时等待：${desc}`);
    await sleep(interval);
  }
}

function assert(cond, msg) {
  if (!cond) throw new Error(`断言失败：${msg}`);
  console.log(`  ✓ ${msg}`);
}

async function main() {
  // 1) 找到渲染进程页面
  let target = null;
  for (let i = 0; i < 60 && !target; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}/json`);
      const targets = await res.json();
      target = targets.find((t) => t.type === "page" && t.url.includes("index.html"));
    } catch {
      // devtools 端口还没起来
    }
    if (!target) await sleep(400);
  }
  if (!target) throw new Error("找不到 DevTools page target");

  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
  });
  ws.onmessage = (e) => {
    const msg = JSON.parse(e.data);
    if (msg.id && pending.has(msg.id)) {
      pending.get(msg.id).resolve(msg.result || {});
      pending.delete(msg.id);
    }
  };
  await send("Runtime.enable");
  console.log("已连接 DevTools");

  // 2) fmtDuration 单位换算
  console.log("\n== fmtDuration 单位换算 ==");
  await waitFor("app.js 已加载", `typeof fmtDuration === "function"`, 30000);
  const cases = [
    [0.4, "0.4s"],
    [9.4, "9.4s"],
    [42, "42s"],
    [60, "1m"],
    [83, "1m 23s"],
    [600, "10m"],
    [3723, "1h 2m"],
    [7200, "2h"],
  ];
  for (const [input, expected] of cases) {
    const got = await evaluate(`fmtDuration(${input})`);
    assert(got === expected, `fmtDuration(${input}) = "${got}"（期望 "${expected}"）`);
  }

  // 3) 等应用连上 pi
  await waitFor("应用已连接", `state.connected === true`, 60000);

  // 4) 发一个 ~30s 的长任务
  console.log("\n== 长任务 + 排队 ==");
  await evaluate(`(() => {
    const i = document.getElementById("input");
    i.value = '调用 bash 工具执行：node -e "setTimeout(()=>console.log(123),30000)"，等它结束后只回复一个词：done';
    return sendCurrentInput();
  })()`);
  await waitFor("进入流式", `state.isStreaming === true`, 30000);

  // 5) 流式中连发两条 → 都应进入本地队列
  await evaluate(`(() => {
    const i = document.getElementById("input");
    i.value = "第一条排队消息"; return sendCurrentInput();
  })()`);
  await evaluate(`(() => {
    const i = document.getElementById("input");
    i.value = "第二条排队消息"; return sendCurrentInput();
  })()`);
  await sleep(400);
  assert((await evaluate(`queueState().items.length`)) === 2, "两条消息都进入队列（length=2）");
  assert(
    (await evaluate(`document.querySelectorAll("#queue-chips .queue-chip").length`)) === 2,
    "渲染出 2 个队列 chip"
  );
  assert(
    (await evaluate(`document.querySelectorAll('#queue-chips [data-act="jump"]').length`)) === 2 &&
      (await evaluate(`document.querySelectorAll('#queue-chips [data-act="recall"]').length`)) === 2,
    "每个 chip 都有「插队」「取回」按钮"
  );
  assert(
    (await evaluate(`document.querySelector("#queue-chips .queue-chip .tag").textContent`)) === "排队",
    "chip 标记为「排队」"
  );

  // 6) 取回第二条 → 回到输入框
  console.log("\n== 取回 ==");
  await evaluate(`document.querySelectorAll('#queue-chips [data-act="recall"]')[1].click()`);
  await sleep(300);
  assert((await evaluate(`queueState().items.length`)) === 1, "取回后队列剩 1 条");
  assert(
    (await evaluate(`document.getElementById("input").value`)) === "第二条排队消息",
    "文本已回到输入框"
  );

  // 重新排队第二条
  await evaluate(`sendCurrentInput()`);
  await sleep(300);
  assert((await evaluate(`queueState().items.length`)) === 2, "重新排队后队列回到 2 条");

  // 7) 插队第一条 → 立即中断当前回复并发送
  console.log("\n== 插队 ==");
  const t0 = Date.now();
  await evaluate(`document.querySelectorAll('#queue-chips [data-act="jump"]')[0].click()`);
  await waitFor(
    "插队消息已作为用户消息发出（当前回复被中断）",
    `[...document.querySelectorAll(".block.user, .msg-user, [class*=user]")].some(el => el.textContent.includes("第一条排队消息")) || document.body.innerText.includes("第一条排队消息")`,
    30000
  );
  console.log(`  ✓ 中断到发出耗时 ${((Date.now() - t0) / 1000).toFixed(1)}s（远小于 30s 长任务）`);
  assert(
    (await evaluate(`queueState().items.length`)) === 1,
    "插队后队列剩 1 条（第二条仍等待）"
  );

  // 8) 等插队消息的回复结束 → 第二条应自动续发，最终队列清空
  console.log("\n== 自动续发 ==");
  await waitFor(
    "第二条排队消息自动发出",
    `document.body.innerText.includes("第二条排队消息") && !document.querySelector("#queue-chips .queue-chip")`,
    90000
  );
  await waitFor("全部运行结束且队列清空", `state.isStreaming === false && queueState().items.length === 0`, 90000);

  console.log("\n全部通过 ✅");
  process.exit(0);
}

main().catch((err) => {
  console.error("测试失败 ❌", err.message || err);
  process.exit(1);
});
