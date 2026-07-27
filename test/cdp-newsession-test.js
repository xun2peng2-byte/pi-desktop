// 新会话即时可见性测试：通过 CDP 驱动运行中的 pi desktop。
// 前置：npx electron . --remote-debugging-port=9334（或 vendor/electron/electron.exe）
// 验证：
//   1) 点击「新建会话」后，会话立即出现在左侧列表（占位条目）
//   2) 发送首条消息后，条目立即显示消息标题（不等 agent_settled）
//   3) 回复结束后条目仍在（已被磁盘真实数据替换）
"use strict";

const PORT = process.env.CDP_PORT || 9334;
const PROMPT = "只回复一个词：ok";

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
  if (res.exceptionDetails) throw new Error(JSON.stringify(res.exceptionDetails).slice(0, 600));
  return res.result ? res.result.value : undefined;
}

let failures = 0;
function check(name, cond, extra) {
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${extra ? "  | " + extra : ""}`);
  if (!cond) failures++;
}

async function main() {
  // 等页面目标出现
  let target;
  for (let i = 0; i < 60; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}/json`);
      target = (await res.json()).find((t) => t.type === "page" && t.url.includes("index.html"));
      if (target) break;
    } catch {}
    await sleep(500);
  }
  if (!target) throw new Error("找不到 CDP 页面目标");

  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  ws.onmessage = (e) => {
    const msg = JSON.parse(e.data);
    if (msg.id && pending.has(msg.id)) {
      pending.get(msg.id).resolve(msg.result || {});
      pending.delete(msg.id);
    }
  };

  // 等应用连上 pi
  for (let i = 0; i < 120; i++) {
    if (await evaluate(`!!(typeof state !== "undefined" && state.connected)`)) break;
    await sleep(500);
  }
  check("应用已连接", await evaluate(`state.connected === true`));

  // 1) 新建会话 → 立即出现在列表
  await evaluate(`document.getElementById("btn-new-session").click()`);
  await sleep(2500); // 等 newSession RPC 往返
  const activeFile = await evaluate(`state.activeFile`);
  check("新会话已取得 sessionFile", !!activeFile, activeFile);
  check(
    "新会话立即在列表中（占位）",
    await evaluate(`state.sessions.some(s => s.file === state.activeFile)`)
  );

  // 2) 发送首条消息 → 立即出现标题（不等到回复结束）
  await evaluate(`els.input.value = ${JSON.stringify(PROMPT)}`);
  await evaluate(`sendCurrentInput()`);
  await sleep(600); // 命令已发出，回复多半还没结束
  const entry = await evaluate(
    `(() => { const s = state.sessions.find(x => x.file === state.activeFile); return s ? { title: s.title, streaming: state.isStreaming } : null; })()`
  );
  check("发送后条目立即带标题", !!entry && entry.title === PROMPT, entry && entry.title);

  // 3) 等回复结束 + 防抖刷新后，条目仍在（真实磁盘数据）
  for (let i = 0; i < 240; i++) {
    const done = await evaluate(`state.isStreaming === false`);
    if (done && i > 4) break; // 至少跑过一轮 streaming
    await sleep(500);
  }
  await sleep(2500); // 等 1.2s 防抖刷新落盘数据
  const final = await evaluate(
    `(() => { const s = state.sessions.find(x => x.file === state.activeFile); return s ? { title: s.title, size: s.size } : null; })()`
  );
  check("回复结束后条目仍在（真实数据）", !!final && final.title === PROMPT && final.size > 0, final && JSON.stringify(final));

  console.log(failures ? `\n${failures} 项失败` : "\n全部通过");
  process.exit(failures ? 1 : 0);
}

main().catch((e) => {
  console.error("测试异常:", e.message);
  process.exit(1);
});
