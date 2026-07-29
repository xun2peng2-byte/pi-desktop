// 本轮耗时/成本状态行（runStats）端到端验证：
//   [1] 历史回放：每轮用户消息之后跟一个 runStats 块；时长/成本正确；中断轮带「已中断」
//   [2] 实时运行：发送后 runStats 立即出现在问题之下，圆点脉动、耗时跳动
//   [3] 定格：结束后圆点消失、显示最终耗时与成本
//   [4] 中断：停止后定格并带「已中断」标签
//   [5] 重挂：运行中刷新页面，接管统计块继续跳动（不清零、不回溯）
// 前置（隔离实例，不干扰用户正在运行的实例）：
//   PI_CODING_AGENT_DIR=/tmp/runstats-e2e/agent node tools/start.js \
//     --remote-debugging-port=9333 --user-data-dir=/tmp/runstats-e2e/udd
"use strict";
const PORT = process.env.CDP_PORT || 9333;
const fs = require("fs");
const path = require("path");
const os = require("os");
const crypto = require("crypto");

// 预制会话：重跑前覆盖重建。assistant 消息必须带完整 usage（含 totalTokens），
// 否则 pi 继续该会话时会因读不到上下文统计而报错（真实会话每条 assistant 都有 usage）。
const AGENT_DIR = process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
const FIXTURE_CWD = "/private/tmp/runstats-e2e/proj";
const T1 = 1785237001000; // 第一轮用户消息时间
const USAGE = (total) => ({
  input: 1200, output: 60, cacheRead: 0, cacheWrite: 0, reasoning: 0,
  totalTokens: 1260,
  cost: { input: total, output: 0, cacheRead: 0, cacheWrite: 0, total },
});

function writeFixture() {
  fs.mkdirSync(FIXTURE_CWD, { recursive: true });
  const dir = path.join(AGENT_DIR, "sessions", "--private-tmp-runstats-e2e-proj--");
  fs.mkdirSync(dir, { recursive: true });
  const sid = crypto.randomUUID();
  const eid = () => crypto.randomUUID().slice(0, 8);
  let prev = null;
  const entries = [{ type: "session", version: 3, id: sid, timestamp: "2026-07-28T11:30:00.000Z", cwd: FIXTURE_CWD }];
  const msg = (message, ts) => {
    const entry = { type: "message", id: eid(), parentId: prev, timestamp: new Date(ts).toISOString(), message };
    entries.push(entry);
    prev = entry.id;
  };
  // 第一轮：4.0s，$0.0300，正常结束
  msg({ role: "user", content: [{ type: "text", text: "第一轮问题" }], timestamp: T1 }, T1);
  msg({ role: "assistant", content: [{ type: "text", text: "第一轮回答。" }], stopReason: "stop", usage: USAGE(0.03), timestamp: T1 + 4000 }, T1 + 4000);
  // 第二轮：10s，$0.0100，被中断
  msg({ role: "user", content: [{ type: "text", text: "第二轮问题" }], timestamp: T1 + 10000 }, T1 + 10000);
  msg({ role: "assistant", content: [{ type: "text", text: "第二轮回答到一半。" }], stopReason: "aborted", usage: USAGE(0.01), timestamp: T1 + 20000 }, T1 + 20000);

  for (const f of fs.readdirSync(dir)) fs.rmSync(path.join(dir, f));
  const file = path.join(dir, `2026-07-28T11-30-00-000Z_${sid}.jsonl`);
  fs.writeFileSync(file, entries.map((e) => JSON.stringify(e)).join("\n") + "\n");
  console.log("  fixture ->", file);
}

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
      // 页面重载/导航途中 DOM 未就绪，继续等
    }
    await sleep(300);
  }
  throw new Error("waitFor 超时: " + label);
}

async function shot(name) {
  const s = await send("Page.captureScreenshot", { format: "png" });
  fs.writeFileSync(name, Buffer.from(s.data, "base64"));
  console.log("  screenshot ->", name);
}

/** 最后一个 runStats 块的信息 */
const lastStats = `(() => {
  const els = [...document.querySelectorAll(".run-stats")];
  const el = els[els.length - 1];
  if (!el) return null;
  return { text: el.textContent, live: !!el.querySelector(".rs-dot") };
})()`;

async function sendPromptRaw(text) {
  await evaluate(`(() => {
    const input = document.getElementById("input");
    input.value = ${JSON.stringify(text)};
    input.dispatchEvent(new Event("input"));
    document.getElementById("btn-send").click();
  })()`);
}

async function waitSettled() {
  await waitFor(`document.getElementById("streaming-indicator").classList.contains("hidden")`, 120000, "运行结束");
  await sleep(500);
}

async function main() {
  writeFixture();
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
  await waitFor(`document.getElementById("boot-screen").classList.contains("hidden")`, 60000, "应用启动");
  await sleep(800);

  // 隔离实例可能残留上次运行的会话列表（fixture 已被本run重建、旧文件已删）：
  // 无条件整页重载，让 boot 重新从磁盘扫描会话，保证后续点击命中新 fixture。
  const projs = await evaluate(`window.piDesktop.listProjects()`);
  if (!(projs || []).includes(FIXTURE_CWD)) {
    await evaluate(`window.piDesktop.addProject(${JSON.stringify(FIXTURE_CWD)})`);
    await sleep(300);
  }
  await send("Page.reload");
  await waitFor(`document.getElementById("boot-screen") && document.getElementById("boot-screen").classList.contains("hidden")`, 60000, "重启后启动完成");
  await sleep(500);
  await evaluate(`(() => {
    const el = [...document.querySelectorAll(".project-item .project-name")].find((i) => (i.title || "").includes("runstats-e2e"));
    if (el) el.closest(".project-item").click();
  })()`);
  await waitFor(`[...document.querySelectorAll(".session-item .session-title")].some(e => e.textContent.includes("第一轮问题"))`, 20000, "预制会话出现在列表");

  // ---- [1] 历史回放：统计块锚在每轮用户消息之后 ----
  console.log("[1] 历史回放锚定与定格");
  await evaluate(`(() => {
    const items = [...document.querySelectorAll(".session-item")];
    const el = items.find((i) => (i.querySelector(".session-title") || {}).textContent.includes("第一轮问题"));
    if (el) el.click();
  })()`);
  await waitFor(`document.querySelectorAll(".run-stats").length === 2`, 15000, "出现 2 个统计块");
  const hist = await evaluate(`(() => {
    const stats = [...document.querySelectorAll(".run-stats")].map((el) => ({
      text: el.textContent,
      live: !!el.querySelector(".rs-dot"),
      afterUser: !!(el.previousElementSibling && el.previousElementSibling.classList.contains("msg-user-line")),
      beforeAssistant: !!(el.nextElementSibling && el.nextElementSibling.classList.contains("msg-assistant")),
    }));
    return stats;
  })()`);
  check("两个块都紧跟用户消息、位于回答之前", hist.every((s) => s.afterUser && s.beforeAssistant), hist);
  check("历史块无脉动圆点", hist.every((s) => !s.live), hist);
  check("第一轮 4.0s · $0.0300", hist[0] && hist[0].text === "4.0s · $0.0300", hist[0]);
  check("第二轮 10s · $0.0100 · 已中断", hist[1] && hist[1].text === "10s · $0.0100 · 已中断", hist[1]);
  await shot("runstats-1-history.png");

  // ---- [2] 实时运行：立即出现并跳动 ----
  console.log("[2] 实时跳动");
  await evaluate(`document.getElementById("btn-new-session").click()`);
  await waitFor(`document.querySelectorAll(".run-stats").length === 0`, 15000, "新会话无统计块");
  await sendPromptRaw("只回复一个词：ok");
  await waitFor(`(() => {
    const els = [...document.querySelectorAll(".run-stats")];
    return els.length === 1 && els[0].querySelector(".rs-dot");
  })()`, 15000, "统计块随提问立即出现");
  const pos = await evaluate(`(() => {
    const el = document.querySelector(".run-stats");
    return {
      afterUser: el.previousElementSibling && el.previousElementSibling.classList.contains("msg-user-line"),
    };
  })()`);
  check("统计块紧跟本轮问题", !!pos.afterUser, pos);
  const t1 = (await evaluate(lastStats)).text;
  await sleep(700);
  const t2 = (await evaluate(lastStats)).text;
  check("耗时持续跳动", t1 !== t2, { t1, t2 });
  await shot("runstats-2-live.png");

  // ---- [3] 定格：最终耗时与成本 ----
  console.log("[3] 结束后定格");
  await waitSettled();
  const fin = await evaluate(lastStats);
  check("圆点消失（定格）", fin && !fin.live, fin);
  check("含最终成本 $", fin && /\$\d+\.\d{4}/.test(fin.text), fin);
  check("无中断/出错标签", fin && !fin.text.includes("已中断") && !fin.text.includes("出错"), fin);
  await shot("runstats-3-final.png");

  // ---- [4] 中断：定格并带「已中断」 ----
  console.log("[4] 中断标签");
  await sendPromptRaw("写一篇不少于 800 字的长文，主题随意，中途不要停");
  await waitFor(`(() => {
    const els = [...document.querySelectorAll(".run-stats")];
    return els.length && els[els.length - 1].querySelector(".rs-dot");
  })()`, 15000, "新一轮统计块出现");
  await sleep(2000);
  await evaluate(`document.getElementById("btn-stop").click()`);
  await waitSettled();
  const ab = await evaluate(lastStats);
  check("中断后定格并带「已中断」", ab && !ab.live && ab.text.includes("已中断"), ab);
  await shot("runstats-4-aborted.png");

  // ---- [5] 重挂：运行中刷新页面，统计块继续跳动 ----
  console.log("[5] 刷新重挂");
  await sendPromptRaw("再写一篇不少于 800 字的长文，主题随意，中途不要停");
  await waitFor(`(() => {
    const els = [...document.querySelectorAll(".run-stats")];
    return els.length && els[els.length - 1].querySelector(".rs-dot");
  })()`, 15000, "新一轮统计块出现");
  await sleep(2500); // 让真实耗时累积到可区分（>2s），验证重挂后不回溯
  await send("Page.reload");
  await waitFor(`document.getElementById("boot-screen") && document.getElementById("boot-screen").classList.contains("hidden")`, 60000, "刷新后启动完成");
  await waitFor(`(() => {
    const els = [...document.querySelectorAll(".run-stats")];
    return els.length && els[els.length - 1].querySelector(".rs-dot");
  })()`, 30000, "重挂后统计块恢复跳动");
  const r1 = (await evaluate(lastStats)).text;
  await sleep(700);
  const r2 = (await evaluate(lastStats)).text;
  check("重挂后耗时继续跳动", r1 !== r2, { r1, r2 });
  const secs = parseFloat(((r1 || "").match(/([\d.]+)\s*s/) || [])[1]);
  check("重挂后计时未清零（>2s）", secs > 2, r1);
  await shot("runstats-5-reattach.png");
  await evaluate(`document.getElementById("btn-stop").click()`); // 收尾，不留后台运行
  await waitSettled();

  console.log(failures ? `\n${failures} 项失败` : "\n全部通过");
  process.exit(failures ? 1 : 0);
}

main().catch((e) => {
  console.error("FATAL:", e.message);
  process.exit(1);
});
