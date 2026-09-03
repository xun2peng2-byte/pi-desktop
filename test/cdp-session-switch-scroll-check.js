"use strict";
// E2E：切回「后台刚跑完长回答」的会话时必须停在最新消息处。
//
// 回归的是这个 bug：聊天块用 content-visibility: auto，屏幕外的块先按占位高度参与
// 布局，重建聊天后同步读到的 scrollHeight 还是占位值，贴底因此贴不到真正的底部。
// 后台会话跑完再切回去时 bundle 与乐观首屏的 isStreaming 不一致，会多重建一次聊天，
// 三次贴底全部落在占位高度上 → 用户停在会话开头，看不到模型输出。
//
// 前置：node tools/start.js --remote-debugging-port=9411 --user-data-dir=/tmp/pi-scroll-e2e
//       CDP_PORT=9411 node test/cdp-session-switch-scroll-check.js

const { createCdpClient } = require("./cdp-client");

const PORT = process.env.CDP_PORT || 9411;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let failures = 0;

function check(name, condition, detail) {
  if (condition) console.log(`  PASS ${name}`);
  else {
    failures++;
    console.log(`  FAIL ${name}${detail !== undefined ? `: ${JSON.stringify(detail)}` : ""}`);
  }
}

// 当前会话的贴底情况：距底距离 + 最后一条回答的结尾是否在视口内。
const MEASURE = `(() => {
  const chat = document.getElementById("chat");
  const answers = [...document.querySelectorAll(".msg-assistant")];
  const last = answers[answers.length - 1];
  const chatRect = chat.getBoundingClientRect();
  const lastRect = last ? last.getBoundingClientRect() : null;
  return {
    file: state.activeFile,
    scrollTop: Math.round(chat.scrollTop),
    scrollHeight: Math.round(chat.scrollHeight),
    clientHeight: Math.round(chat.clientHeight),
    distFromBottom: Math.round(chat.scrollHeight - chat.scrollTop - chat.clientHeight),
    scrollable: chat.scrollHeight > chat.clientHeight * 2,
    answerTailVisible: lastRect ? lastRect.bottom - chatRect.top <= chatRect.height + 4 : null,
    scrollButtonHidden: document.getElementById("chat-scroll-bottom").classList.contains("hidden"),
  };
})()`;

async function main() {
  const response = await fetch(`http://127.0.0.1:${PORT}/json`);
  const target = (await response.json()).find((item) => item.type === "page" && item.url.includes("index.html"));
  if (!target) throw new Error("index.html target not found");
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  const { send, evaluate } = createCdpClient(ws);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  await send("Runtime.enable");
  await send("Input.enable").catch(() => {});

  for (let i = 0; i < 120; i++) {
    if (await evaluate('!!window.WorkspaceTabs && document.getElementById("boot-screen").classList.contains("hidden")')) break;
    await sleep(250);
  }
  check("应用已启动", await evaluate("!!window.WorkspaceTabs"));
  check("贴底补偿已装载", await evaluate('typeof settleScrollToBottom === "function"'));

  const files = await evaluate(`state.sessions.filter((s) => !s.cwd || s.cwd === state.cwd).slice(0, 12).map((s) => s.file)`);
  if (!files || files.length < 2) {
    console.log("  SKIP 当前项目会话不足两条，无法验证切换");
    ws.close();
    return;
  }

  // 找一条回答足够长（能滚动）的会话当作 long，另一条当作 other。
  let long = null;
  let other = null;
  for (const file of files) {
    await evaluate(`WorkspaceTabs.openSession(${JSON.stringify(file)})`);
    await sleep(2500);
    const info = await evaluate(MEASURE);
    if (!long && info.scrollable) long = file;
    else if (!other) other = file;
    if (long && other) break;
  }
  if (!long || !other) {
    console.log("  SKIP 没找到内容足够长的会话");
    ws.close();
    return;
  }
  console.log(`  长会话: ${long}`);

  const switchTo = async (file, { asJustFinished = false } = {}) => {
    await evaluate(`WorkspaceTabs.openSession(${JSON.stringify(other)})`);
    await sleep(2500);
    if (asJustFinished) {
      // 后台跑完瞬间：__pool_status__ 还没把它从运行集合里摘掉，
      // 首屏因此按「流式中」乐观渲染，随后 bundle 会再重建一次聊天。
      await evaluate(`state.runningSessions.set(${JSON.stringify(file)}, state.cwd); WorkspaceTabs.markDone(${JSON.stringify(file)})`);
    } else {
      await evaluate(`state.runningSessions.delete(${JSON.stringify(file)})`);
    }
    await evaluate(`WorkspaceTabs.openSession(${JSON.stringify(file)})`);
    await sleep(3000);
    return evaluate(MEASURE);
  };

  console.log("== 后台刚跑完的会话切回来 ==");
  const afterBackground = await switchTo(long, { asJustFinished: true });
  check("停在最新消息处", afterBackground.distFromBottom <= 4, afterBackground);
  check("最后一条回答的结尾可见", afterBackground.answerTailVisible === true, afterBackground);
  check("回到底部按钮隐藏", afterBackground.scrollButtonHidden === true, afterBackground);

  console.log("== 普通切换 ==");
  const afterPlain = await switchTo(long);
  check("停在最新消息处", afterPlain.distFromBottom <= 4, afterPlain);

  console.log("== 贴底期间用户主动滚动 ==");
  await evaluate(`WorkspaceTabs.openSession(${JSON.stringify(other)})`);
  await sleep(2500);
  await evaluate(`state.runningSessions.set(${JSON.stringify(long)}, state.cwd)`);
  await evaluate(`WorkspaceTabs.openSession(${JSON.stringify(long)})`);
  await sleep(120); // 还在贴底补偿窗口内
  // 真实滚轮走的是浏览器输入链路，CDP 在无头/后台窗口里不一定能投递；
  // 这里直接派发 wheel 事件并自己改 scrollTop，等价地模拟「用户开始滚动」。
  await evaluate(`(() => {
    const chat = document.getElementById("chat");
    chat.dispatchEvent(new WheelEvent("wheel", { deltaY: -300, bubbles: true, cancelable: true }));
    chat.scrollTop = 0;
  })()`);
  await sleep(2500);
  const afterWheel = await evaluate(MEASURE);
  check("用户向上滚动后不被拽回底部", afterWheel.distFromBottom > 100, afterWheel);
  check("回到底部按钮出现", afterWheel.scrollButtonHidden === false, afterWheel);

  ws.close();
  if (failures) {
    console.log(`\n${failures} 项失败`);
    process.exit(1);
  }
  console.log("\n全部通过");
}

main().catch((error) => {
  console.error(String((error && error.stack) || error));
  process.exit(1);
});
