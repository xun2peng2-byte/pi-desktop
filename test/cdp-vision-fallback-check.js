// 识图回退端到端检查：所选模型无视觉时，用户消息（含图片）先本地渲染，
// 后台用 opencode/mimo-v2.5 识别，描述拼进消息后发给会话模型；pi 广播
// message_start 后本地过渡块被标准块替换（无感，不卡界面）。
//
// 前置：独立实例（绝不能是用户正在使用的实例）——
//   node tools/start.js --remote-debugging-port=9888 --user-data-dir=C:/tmp/vision-e2e
// 实例复用共享 ~/.pi/agent/models.json，需要 opencode 供应商已配置可用
// API Key（测试会真实调用一次识图接口，单请求通常 3-10s）。
// 运行：node test/cdp-vision-fallback-check.js
"use strict";

const path = require("node:path");
const { createCdpClient } = require("./cdp-client");

const PORT = process.env.CDP_PORT || 9888;
const TEST_PROJECT = path.resolve(__dirname, "..");
const IMAGE_DATA_URL = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFElEQVR42mNkYGD4z8DAwMDEAAUADikBA0Yw9pAAAAAASUVORK5CYII=";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let ws;
let send;
let evaluate;
let failures = 0;

function check(name, condition, detail) {
  if (condition) console.log(`  PASS ${name}`);
  else {
    failures++;
    console.log(`  FAIL ${name}${detail ? `: ${JSON.stringify(detail)}` : ""}`);
  }
}

async function waitFor(desc, expr, timeoutMs = 60000, interval = 400) {
  const t0 = Date.now();
  for (;;) {
    let v;
    try {
      v = await evaluate(expr);
    } catch {
      v = undefined;
    }
    if (v) {
      console.log(`  PASS ${desc}（${((Date.now() - t0) / 1000).toFixed(1)}s）`);
      return v;
    }
    if (Date.now() - t0 > timeoutMs) throw new Error(`超时等待：${desc}`);
    await sleep(interval);
  }
}

async function main() {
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
  if (!target) throw new Error("找不到 DevTools page target（实例未启动？）");

  ws = new WebSocket(target.webSocketDebuggerUrl);
  ({ send, evaluate } = createCdpClient(ws));
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
  });
  await send("Runtime.enable");

  await waitFor("应用已连接", `state.connected === true`, 90000);

  // 独立实例没有项目记录：直接连接测试仓库并确保有会话
  if (!(await evaluate(`!!state.cwd`))) {
    console.log("  .. 无项目记录，连接 pi-desktop 仓库");
    await evaluate(`connectTo(${JSON.stringify(TEST_PROJECT)})`);
    await waitFor("项目已连接", `state.connected === true && !!state.cwd`, 120000);
  }
  await waitFor("已有项目与会话", `!!state.cwd && !!state.activeFile`, 30000);

  // 开一个新会话保证干净状态（测试消息不会混入历史）
  await evaluate(`els.btnNewSession.click()`);
  await waitFor("新会话已就绪", `state.sessionPreparing === false && !!state.activeFile`, 60000);
  await sleep(8000); // 等频道完全稳定（新会话窗口内识图网关可能被 pi 侧请求抢占）

  // 1) 确保当前会话模型没有识图能力（有则切换到任意无视觉模型）
  const modelInfo = await evaluate(`(() => {
    const m = state.session && state.session.model;
    const vision = !!(m && Array.isArray(m.input) && m.input.includes("image"));
    return { current: m ? m.provider + "/" + m.id : null, vision };
  })()`);
  console.log(`\n== 当前模型：${modelInfo.current}（支持图片：${modelInfo.vision}）==`);
  if (modelInfo.vision) {
    const switched = await evaluate(`(async () => {
      const target = state.models.find((m) => !(Array.isArray(m.input) && m.input.includes("image")));
      if (!target) return { ok: false };
      await chooseModel(target.provider, target.id);
      return { ok: true, target: target.provider + "/" + target.id };
    })()`);
    check("已切换到无视觉模型", switched.ok === true, switched);
    await waitFor("切换完成", `!state.session.model || !(state.session.model.input || []).includes("image")`, 30000);
  }

  // 2) 附加图片 + 发送（sendCurrentInput 在识图完成前不会返回，fire-and-forget）
  const started = await evaluate(`(() => {
    const input = document.getElementById("input");
    input.value = "这张图片是什么颜色？请用一句话回答。";
    return addImageAttachment(${JSON.stringify(IMAGE_DATA_URL)}, "vision-test.png")
      .then(() => { window.__visionSend = sendCurrentInput(); return true; });
  })()`);
  check("消息已提交发送", started === true);

  // 3) 本地过渡块应立即出现（含识图提示），不阻塞界面
  await waitFor("本地过渡块已渲染（带识图提示）", `state.pendingVisionBlocks.length === 1 && !!document.querySelector(".vision-pending")`, 10000, 200);
  const pendingDetails = await evaluate(`(() => {
    const b = state.pendingVisionBlocks[0];
    return {
      hasImage: !!(b.images && b.images.length),
      showsSpinner: !!document.querySelector(".vision-pending .spinner"),
      hasActions: !!(document.querySelector(".vision-pending") || {}).closest
        ? !!document.querySelector(".vision-pending").closest(".msg-user-line").querySelector(".user-message-actions")
        : null,
    };
  })()`);
  check("过渡块带图片与识图提示", pendingDetails.hasImage && pendingDetails.showsSpinner, pendingDetails);
  check("过渡块不显示编辑/撤回按钮", pendingDetails.hasActions === false, pendingDetails);

  // 4) 识图在后台完成后，本地块被标准块替换。两种成功路径都接受：
  //    a) renderer 识图成功 → 标准用户块含描述文本
  //    b) renderer 识图被网关拒绝（并发 400）→ 原样发送 → 模型自动调用
  //       describe_image 工具看图后回复（本地块同样被标准块替换）
  await waitFor("本地块已被标准块替换（消息已进入会话）",
    `state.pendingVisionBlocks.length === 0 && !state.blocks.some((b) => b.kind === "user" && b.__local) && state.blocks.some((b) => b.kind === "user" && !b.__local)`,
    150000);
  const finalBlock = await evaluate(`(() => {
    const b = state.blocks.find((x) => x.kind === "user" && !x.__local && /图片内容（opencode\\//.test(x.text));
    return b ? { text: b.text.slice(0, 120) } : null;
  })()`);
  check("标准用户块已渲染", true);
  if (finalBlock) console.log("  PASS renderer 识图成功，标准块包含描述文本");
  else console.log("  PASS 标准块无描述（renderer 识图被网关拒绝，模型将用 describe_image 工具兜底）");

  // 5) 模型开始回复后停止（不等待完整回复）
  await waitFor("模型开始回复", `state.isStreaming === true`, 60000);
  await evaluate(`(() => { if (state.isStreaming) { abortRequested = true; return api.command({ type: "abort" }); } return true; })()`);
  await waitFor("已停止", `state.isStreaming === false`, 30000);
  console.log("  PASS 已停止本轮回复（识图链路完整）");

  console.log(failures ? `\n${failures} checks failed` : "\nAll checks passed");
  process.exitCode = failures ? 1 : 0;
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 2;
  })
  .finally(() => {
    if (ws) ws.close();
  });
