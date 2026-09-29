// 用户消息操作条布局回归：操作按钮不得压住正文，且鼠标从气泡滑到操作条时保持可见可点。
// 独立实例运行：node tools/start.js --remote-debugging-port=9788 --user-data-dir=<临时目录>
// 然后：CDP_PORT=9788 node test/cdp-user-message-actions-check.js
"use strict";

const { createCdpClient } = require("./cdp-client");

const fs = require("fs");
const os = require("os");
const path = require("path");

const PORT = Number(process.env.CDP_PORT || 9788);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let socket;
let send;
let evaluate;
let failures = 0;

function check(label, condition, details) {
  if (condition) {
    console.log(`  OK ${label}`);
    return;
  }
  failures++;
  console.error(`  FAIL ${label}${details ? `: ${JSON.stringify(details)}` : ""}`);
}

async function waitFor(expression, timeoutMs, label) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    try {
      if (await evaluate(expression)) return;
    } catch {
      // 启动期间渲染进程可能还在导航。
    }
    await sleep(120);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function connect() {
  const response = await fetch(`http://127.0.0.1:${PORT}/json`);
  const targets = await response.json();
  const target = targets.find((item) => item.type === "page" && item.url.includes("index.html"));
  if (!target) throw new Error("Electron renderer target not found");
  socket = new WebSocket(target.webSocketDebuggerUrl);
  ({ send, evaluate } = createCdpClient(socket));
  await new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onerror = reject;
  });
  await send("Page.enable");
}

const LONG_PROMPT =
  "禁止联网搜索，禁止调用外部工具，也不要依据此前对话或长期记忆。在一个黑色的袋子里放有三种口味的糖果，" +
  "每种糖果有两种不同的形状（圆形和五角星形，不同的形状靠手感分辨）。现在已知不同口味的糖和不同形状的数量统计如下表。" +
  "参赛者需要在活动前决定摸出的糖果数目，那么最少取出多少个糖果才能保证手中同时拥有不同形状的苹果味和桃子味的糖？";

function fixtureExpression() {
  return `(() => {
    const base = Date.now() - 120000;
    const messages = [
      { role: "user", content: [{ type: "text", text: ${JSON.stringify(LONG_PROMPT)} }], timestamp: base },
      { role: "assistant", content: [{ type: "text", text: "上面这段问题用于占位，验证操作条不会压住用户消息正文。" }], stopReason: "stop", timestamp: base + 30000, usage: { cost: { total: 0 } } },
      { role: "user", content: [{ type: "text", text: "短消息" }], timestamp: base + 60000 },
      { role: "assistant", content: [{ type: "text", text: "短消息的回答。" }], stopReason: "stop", timestamp: base + 90000, usage: { cost: { total: 0 } } },
    ];
    state.history = { cursor: 0, hasMore: false, total: messages.length, remaining: 0, loading: false, partialStart: false, partialEnd: false };
    buildBlocksFromMessages(messages, state.history);
    rebuildChat();
  })()`;
}

const geometryExpression = (index) => `(() => {
  const line = document.querySelectorAll(".msg-user-line")[${index}];
  if (!line) return { missing: true };
  const bar = line.querySelector(".user-message-actions");
  const copy = line.querySelector(".user-copy");
  const buttons = [...bar.querySelectorAll("button")];
  const r = (el) => { const b = el.getBoundingClientRect(); return { left: b.left, top: b.top, right: b.right, bottom: b.bottom, width: b.width, height: b.height }; };
  const text = r(copy);
  const barRect = r(bar);
  const overlapsText = !(barRect.left >= text.right || barRect.right <= text.left || barRect.top >= text.bottom || barRect.bottom <= text.top);
  const bubble = r(line);
  const scroll = document.getElementById("chat").getBoundingClientRect();
  return {
    text,
    bar: barRect,
    bubble,
    tinyTargets: buttons.filter((b) => b.getBoundingClientRect().width < 24 || b.getBoundingClientRect().height < 24).length,
    buttons: buttons.length,
    overlapsText,
    barHangsBelowBubble: +(barRect.bottom - bubble.bottom).toFixed(1),
    barTopInsideBubble: barRect.top < bubble.bottom,
    barInsideBubbleX: barRect.left >= bubble.left && barRect.right <= bubble.right,
    insideScroll: barRect.bottom <= scroll.bottom + 0.5 && barRect.right <= scroll.right + 0.5,
    hiddenOpacity: getComputedStyle(bar).opacity,
    pointerEvents: getComputedStyle(bar).pointerEvents,
    hitAtText: (() => {
      const hit = document.elementFromPoint((text.left + text.right) / 2, (text.top + text.bottom) / 2);
      return !!hit && !hit.closest(".user-message-actions");
    })(),
  };
})()`;

const POINTER_STATE = (index) => `(() => {
  const line = document.querySelectorAll(".msg-user-line")[${index}];
  const bar = line.querySelector(".user-message-actions");
  return { hovered: line.matches(":hover"), opacity: getComputedStyle(bar).opacity };
})()`;

// 隐藏实例里的 CDP 鼠标事件偶尔会丢失一次，这里带抖动重试；
// 每步都是新坐标，跟真实「从上往下滑」一致。
async function drivePointer(index, x, y, attempts = 5) {
  for (let attempt = 0; attempt < attempts; attempt++) {
    const px = Math.round(x) + attempt;
    const py = Math.round(y) + (attempt % 2);
    await send("Page.bringToFront");
    await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: px, y: py, button: "none", buttons: 0 });
    for (let wait = 0; wait < 5; wait++) {
      await sleep(120);
      const state = await evaluate(POINTER_STATE(index));
      if (state.hovered) {
        const hitIsBar = await evaluate(`(() => {
          const hit = document.elementFromPoint(${px}, ${py});
          return !!hit && !!hit.closest(".user-message-actions");
        })()`);
        return { x: px, y: py, hovered: true, opacity: state.opacity, hitIsBar };
      }
    }
  }
  return { x: Math.round(x), y: Math.round(y), hovered: false, opacity: "0", hitIsBar: false };
}

async function hover(x, y) {
  await send("Page.bringToFront");
  await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: Math.round(x), y: Math.round(y), button: "none", buttons: 0 });
  await sleep(280);
}

async function dismissStartupDialogs() {
  // 全新 userData 启动会弹发布说明/关于弹窗（且可能晚于首屏再弹一次），它会盖住整个聊天区。
  let quiet = 0;
  for (let i = 0; i < 30 && quiet < 3; i++) {
    const visible = await evaluate(`(() => {
      const overlay = document.getElementById("about-overlay");
      if (overlay && !overlay.classList.contains("hidden") && typeof closeAboutDialog === "function") closeAboutDialog();
      return [...document.querySelectorAll(".modal-overlay:not(.hidden)")].map((el) => el.id);
    })()`);
    quiet = visible.length ? 0 : quiet + 1;
    if (visible.length) console.log(`  dismissed dialog(s): ${visible.join(", ")}`);
    await sleep(400);
  }
  const blocked = await evaluate(`[...document.querySelectorAll(".modal-overlay:not(.hidden)")].map((el) => el.id)`);
  if (blocked.length) throw new Error(`启动弹窗未关闭（${blocked.join(", ")}），无法测试悬停`);
}

async function freezeTransitions() {
  // 隐藏窗口里合成器不推进过渡/动画时钟：淡入会停在初始帧，
  // 启动时 .chat-inner > * 的 rise 动画也会把绘制与命中区域错开。
  // 关掉全部动画后，断言与截图取的都是最终态。
  await evaluate(`(() => {
    const style = document.createElement("style");
    style.textContent = "*, *::before, *::after { animation: none !important; transition: none !important; }";
    document.head.append(style);
    return true;
  })()`);
}

async function waitForStableLayout() {
  // 启动后会话区还会滚动/重排几百毫秒，等几何连续两次读数一致再量。
  let previous = "";
  for (let i = 0; i < 40; i++) {
    await sleep(250);
    const current = await evaluate(`(() => {
      const line = document.querySelector(".msg-user-line");
      if (!line) return "";
      const r = line.getBoundingClientRect();
      return [r.left, r.top, r.right, r.bottom, document.getElementById("chat").scrollTop].join(",");
    })()`);
    if (current && current === previous) return;
    previous = current;
  }
}

async function capture(name) {
  const result = await send("Page.captureScreenshot", { format: "png", fromSurface: true });
  const file = path.join(process.env.PI_TEST_ARTIFACT_DIR || os.tmpdir(), name);
  fs.writeFileSync(file, Buffer.from(result.data, "base64"));
  console.log(`  screenshot ${file}`);
}

async function main() {
  await connect();
  await send("Page.reload");
  await waitFor(
    `document.getElementById("boot-screen") && document.getElementById("boot-screen").classList.contains("hidden")`,
    60000,
    "app startup"
  );
  await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 820, deviceScaleFactor: 1, mobile: false });
  await dismissStartupDialogs();
  await freezeTransitions();
  await evaluate(fixtureExpression());
  await waitForStableLayout();

  // 长消息：操作条整体在正文之外
  await hover(8, 8);
  const long = await evaluate(geometryExpression(0));
  check("长消息渲染出完整操作条", !long.missing && long.buttons === 4, long);
  check("操作条不覆盖正文", long && !long.overlapsText, long);
  check("操作条与气泡垂直重叠且在气泡横向范围内（悬停区连续）", !!long && long.barHangsBelowBubble > 0 && long.barTopInsideBubble && long.barInsideBubbleX, long);
  check("操作条不超出聊天可视区", !!long && long.insideScroll, long);
  check("按钮点击区域不小于 24px", !!long && long.tinyTargets === 0, long);
  check("未悬停时操作条隐藏且不吃点击", !!long && long.hiddenOpacity === "0" && long.pointerEvents === "none" && long.hitAtText, long);

  // 从气泡内部一路滑到操作条：每一步都必须保持显示，最后一步能命中按钮
  const walk = [];
  // 沿操作条所在的竖线从上往下滑：不会经过气泡右侧空白以外的区域
  const barX = (long.bar.left + long.bar.right) / 2;
  const steps = [long.text.bottom - 2, long.bubble.bottom - 5, long.bubble.bottom - 1, long.bubble.bottom + 4, (long.bar.top + long.bar.bottom) / 2];
  for (const stepY of steps) walk.push(await drivePointer(0, barX, stepY));
  check("悬停气泡后操作条显示", walk[0].opacity === "1", walk[0]);
  check("从气泡滑到操作条全程不丢失悬停", walk.every((step) => step.opacity === "1"), walk);
  check("操作条位置可命中按钮", walk[walk.length - 1].hitIsBar, walk[walk.length - 1]);
  await capture("pi-desktop-user-message-actions.png");

  // 短消息：同一套规则
  await hover(8, 8);
  await sleep(150);
  const short = await evaluate(geometryExpression(1));
  check("短消息操作条同样不压正文", !short.missing && !short.overlapsText && short.insideScroll, short);
  const shortWalk = await drivePointer(1, (short.text.left + short.text.right) / 2, (short.text.top + short.text.bottom) / 2);
  check("短消息悬停也能浮出操作条", shortWalk.opacity === "1", shortWalk);
  const shortBar = await drivePointer(1, (short.bar.left + short.bar.right) / 2, (short.bar.top + short.bar.bottom) / 2);
  check("短消息操作条同样可点击（下移后不消失）", shortBar.opacity === "1", shortBar);

  const selection = await evaluate(`(async () => {
    const body = [...document.querySelectorAll(".msg-assistant .assistant-body")].at(-1);
    body.scrollIntoView({ block: "center" });
    const range = document.createRange();
    range.selectNodeContents(body);
    const selected = window.getSelection();
    selected.removeAllRanges();
    selected.addRange(range);
    body.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 50));
    const button = document.querySelector(".chat-selection-add:not([hidden])");
    return {
      buttonVisible: !!button,
      before: document.getElementById("input").value,
    };
  })()`);
  selection.after = await evaluate(`(() => {
    document.querySelector(".chat-selection-add:not([hidden])")?.click();
    const input = document.getElementById("input");
    const quote = input.querySelector('blockquote[data-composer-quote="conversation"]');
    const html = input.getRichHtml();
    const style = quote && getComputedStyle(quote);
    const border = style?.borderLeftWidth;
    const background = style?.backgroundImage;
    input.setRichHtml(html);
    return {
      markdown: input.value,
      quoteText: quote?.textContent,
      restored: !!input.querySelector('blockquote[data-composer-quote="conversation"]'),
      border,
      background,
    };
  })()`);
  check("选中会话内容后显示手动添加按钮", selection.buttonVisible, selection);
  check("引用卡片保留发送内容与草稿样式", selection.before === "" && /引用会话内容：\s*> 短消息的回答。/.test(selection.after.markdown) && selection.after.quoteText === "短消息的回答。" && selection.after.restored, selection);
  check("引用卡片有独立的视觉边界", Number.parseFloat(selection.after.border) >= 2.5 && selection.after.background !== "none", selection.after);
  const appendedQuote = await evaluate(`(() => {
    const input = document.getElementById("input");
    input.value = "请结合这段内容回答";
    ChatComposer.addQuote("第一行\\n<第二行>");
    return { markdown: input.value, html: input.getRichHtml(), quote: input.querySelector('blockquote[data-composer-quote="conversation"]')?.textContent };
  })()`);
  check("已有提问后追加多行引用且安全转义", /请结合这段内容回答\s+引用会话内容：\n> 第一行\n> <第二行>/.test(appendedQuote.markdown) && appendedQuote.quote === "第一行\n<第二行>" && appendedQuote.html.includes("&lt;第二行&gt;"), appendedQuote);

  if (failures) throw new Error(`${failures} check(s) failed`);
  console.log("  user message action bar checks passed");
}

main()
  .then(() => {
    if (socket) socket.close();
    process.exit(0);
  })
  .catch((error) => {
    console.error(`  FAILED ${error && error.message ? error.message : error}`);
    if (socket) socket.close();
    process.exit(1);
  });
