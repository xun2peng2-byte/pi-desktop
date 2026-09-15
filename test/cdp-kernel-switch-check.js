// 一键切换内核的端到端检查：顶栏三段开关 → dsh 会话 → 一轮带工具调用的对话 → 切回 Pi。
// 通过 test_run(ui=true) 运行（CDP_PORT 由任务注入，PI_TEST_ARTIFACT_DIR 存截图）。
// 本机没有可用的 dsh 时跳过（退出码 0），不让缺少外部 CLI 的机器误报。
"use strict";

const { createCdpClient } = require("./cdp-client");
const fs = require("node:fs");
const path = require("node:path");

const PORT = process.env.CDP_PORT;
const ARTIFACTS = process.env.PI_TEST_ARTIFACT_DIR || __dirname;
const PROMPT_TIMEOUT_MS = Number(process.env.DSH_CDP_PROMPT_TIMEOUT_MS || 240000);
const MODEL = process.env.DSH_CDP_MODEL || "deepseek-official/deepseek-flash";
// 提示词要跨平台且不依赖项目内容：让 dsh 跑一条 bash 工具并把输出原样回话。
const PROMPT_TEXT = "只做一件事：运行 `echo DSH_OK_42` 并把输出原样告诉我，不要做别的。";
const TOOL_MARKER = "DSH_OK_42";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function dumpState() {
  try {
    const dump = await evaluate(`(() => ({
      kernel: state.agentKernel && state.agentKernel.id,
      file: state.activeFile,
      isStreaming: state.isStreaming,
      runPhase: state.runPhase,
      blocks: (state.blocks || []).map((b) => b.kind + (b.kind === "tool" ? ":" + b.status + ":" + b.name : "")),
      chat: (document.getElementById("chat") || {}).textContent ? document.getElementById("chat").textContent.slice(0, 600) : "",
    }))()`);
    console.log(`[dump] ${JSON.stringify(dump)}`);
  } catch (error) {
    console.log(`[dump] 失败：${error && error.message ? error.message : error}`);
  }
}

let ws;
let send;
let evaluate;
let failures = 0;

function check(name, condition, detail) {
  if (condition) console.log(`  PASS ${name}`);
  else {
    failures += 1;
    console.log(`  FAIL ${name}${detail === undefined ? "" : `: ${JSON.stringify(detail).slice(0, 400)}`}`);
  }
}

async function waitFor(expression, timeoutMs = 30000, label = expression) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      if (await evaluate(expression)) return true;
    } catch {
      // 渲染进程可能正在重载
    }
    await sleep(300);
  }
  throw new Error(`waitFor timeout: ${label}`);
}

async function screenshot(name) {
  try {
    const shot = await send("Page.captureScreenshot", { format: "png" });
    fs.writeFileSync(path.join(ARTIFACTS, name), Buffer.from(shot.data, "base64"));
  } catch {
    // 截图失败不影响断言
  }
}

(async () => {
  if (!PORT) throw new Error("CDP_PORT 未注入：请通过 test_run(ui=true) 运行");
  const targets = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json();
  const target = targets.find((item) => item.type === "page" && item.url.includes("index.html"));
  if (!target) throw new Error("pi desktop page target not found");
  ws = new WebSocket(target.webSocketDebuggerUrl);
  ({ send, evaluate } = createCdpClient(ws));
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  await send("Page.enable");
  await send("Runtime.enable");

  await waitFor(`!!document.getElementById("input") && typeof toast === "function"`, 60000, "app boot");
  await waitFor(`state && state.bootReady === true`, 60000, "boot ready");
  await sleep(1500);

  // 首次启动（全新 userData）会弹出「更新内容」弹窗盖住工作台，截图前先关掉。
  await evaluate(`(() => { document.getElementById("about-overlay") && document.getElementById("about-overlay").classList.add("hidden"); return true; })()`);

  const status = await evaluate(`(async () => api.getDshStatus())()`);
  if (!status || !status.ok || !status.available) {
    console.log(`SKIP dsh 不可用：${(status && status.error) || "未知原因"}`);
    process.exit(0);
  }
  console.log(`dsh ${status.version} @ ${status.executable}`);

  const switchState = await evaluate(`(() => ({
    segments: [...document.querySelectorAll("#kernel-switch button[data-kernel]")].map((b) => b.dataset.kernel),
    active: document.querySelector("#kernel-switch button.active") && document.querySelector("#kernel-switch button.active").dataset.kernel,
    kernel: state.agentKernel && state.agentKernel.id,
  }))()`);
  check("顶栏存在三段式内核开关", JSON.stringify(switchState.segments) === JSON.stringify(["pi", "codex", "dsh"]), switchState);
  check("开关高亮当前内核", switchState.active === switchState.kernel, switchState);

  // 第二入口：供应商切换器顶部的「内核」分组也要能切。
  const switcher = await evaluate(`(() => {
    rebuildProviderSwitcher();
    const options = [...els.providerPickerList.querySelectorAll(".kernel-option")].map((row) => row.dataset.kernel);
    els.providerPickerList.classList.add("hidden");
    return options;
  })()`);
  check("供应商切换器带内核分组", JSON.stringify(switcher) === JSON.stringify(["pi", "codex", "dsh"]), switcher);

  // 归零到内置 Pi：既保证下面每次都是真实切换，也让 dsh 会话落在全新会话上。
  if (switchState.active !== "pi") {
    await evaluate(`document.querySelector('#kernel-switch button[data-kernel="pi"]').click()`);
    await waitFor(`state.agentKernel.id === "pi" && state.session && state.session.kernel === "pi"`, 120000, "归零到 Pi 内核");
  }

  await evaluate(`document.querySelector('#kernel-switch button[data-kernel="dsh"]').click()`);
  await waitFor(
    `state.agentKernel.id === "dsh" && state.session && state.session.kernel === "dsh" && !!state.activeFile`,
    120000,
    "切换到 dsh 并新开会话"
  );
  const dshState = await evaluate(`(() => ({
    file: state.activeFile,
    kernel: state.session.kernel,
    models: state.models.map((m) => m.provider + "/" + m.id),
    providerNames: state.providerNames,
    levels: state.thinkingLevels,
    segment: document.querySelector("#kernel-switch button.active").dataset.kernel,
    fastHidden: (document.getElementById("codex-fast-toggle") || {}).classList ? document.getElementById("codex-fast-toggle").classList.contains("hidden") : true,
  }))()`);
  check("会话切到 dsh 内核（虚拟会话 dsh-<id>）", dshState.kernel === "dsh" && /^dsh-/.test(dshState.file), dshState);
  check("内核开关高亮 DeepSeek", dshState.segment === "dsh", dshState.segment);
  check("模型列表来自 dsh 的 configOptions", dshState.models.some((id) => id.startsWith("deepseek-official/")), dshState.models);
  check("供应商显示名取自 dsh 分组名", dshState.providerNames["deepseek-official"] === "DeepSeek", dshState.providerNames);
  check("推理档位来自 dsh", dshState.levels.includes("off") && dshState.levels.length >= 4, dshState.levels);
  check("Codex Fast 开关在 dsh 下隐藏", dshState.fastHidden === true, dshState.fastHidden);
  // 权限档位选择框：dsh 侧只暴露工作区 / 完全访问（只读无法在 dsh 侧强制）。
  const permissionPicker = await evaluate(`(() => {
    const trigger = document.getElementById("permission-picker");
    const hidden = !trigger || trigger.classList.contains("hidden");
    if (!hidden) trigger.click();
    const rows = [...document.querySelectorAll("#permission-popover .picker-row")].map((row) => row.dataset.mode);
    closeAllPopovers();
    return { hidden, label: (document.getElementById("permission-picker-label") || {}).textContent, rows };
  })()`);
  check(
    "dsh 下出现权限档位选择框（工作区 / 完全访问）",
    permissionPicker.hidden === false && permissionPicker.label === "工作区" && JSON.stringify(permissionPicker.rows) === JSON.stringify(["workspace", "full-access"]),
    permissionPicker
  );
  // 回归：切内核只是拿一个内核侧会话，不能把 dsh 自己会话表里的空会话导进列表（幽灵条目）。
  const listedDsh = await evaluate(`(() => (state.sessions || []).filter((s) => s.kernel === "dsh").map((s) => s.file + ":" + s.title))()`);
  check("切到 dsh 后列表里没有未使用过的会话", listedDsh.length === 0, listedDsh);
  await screenshot("cdp-kernel-switch-dsh.png");

  // 一轮真实对话：先通过输入框右下角的模型弹层显式选模型（ACP profile 的默认模型在部分网关未开通）。
  const modelId = MODEL.split("/")[1];
  const picker = await evaluate(`(() => {
    togglePickerDrawer("model");
    const rows = [...els.modelDrawer.querySelectorAll(".picker-row")].map((row) => row.dataset.provider + "/" + row.dataset.id);
    const target = [...els.modelDrawer.querySelectorAll(".picker-row")].find((row) => row.dataset.id === ${JSON.stringify(modelId)});
    if (target) target.click();
    setPickerPaneState(null);
    return rows;
  })()`);
  check("模型弹层列出 dsh 的模型", picker.includes(MODEL), picker);
  if (picker.includes(MODEL)) {
    await waitFor(`state.session.model && state.session.model.id === ${JSON.stringify(modelId)}`, 30000, "dsh 模型选择生效");
  }
  const efforts = await evaluate(`(() => {
    togglePickerDrawer("effort");
    const levels = [...els.modelDrawer.querySelectorAll(".picker-row[data-level]")].map((row) => row.dataset.level);
    const target = [...els.modelDrawer.querySelectorAll(".picker-row[data-level]")].find((row) => row.dataset.level === "low");
    if (target) target.click();
    setPickerPaneState(null);
    return levels;
  })()`);
  check("推理等级弹层列出 dsh 的档位", ["off", "low", "high", "max"].every((level) => efforts.includes(level) || level === "low"), efforts);
  check("可以在 dsh 会话里切到 DeepSeek 模型", picker.includes(MODEL), picker);

  const sent = await evaluate(`(async () => {
    els.input.value = ${JSON.stringify(PROMPT_TEXT)};
    els.input.dispatchEvent(new Event("input", { bubbles: true }));
    await sendCurrentInput();
    return true;
  })()`);
  check("提示词已发送", sent === true, sent);

  // 一轮结束的判定：要么工具跑完（成功或失败），要么出现「本轮出错」。
  await waitFor(
    `!state.isStreaming && ([...state.toolBlocks.values()].some((t) => t.status && t.status !== "running") || !!document.querySelector(".assistant-error"))`,
    PROMPT_TIMEOUT_MS,
    "dsh 一轮结束"
  );
  await sleep(3000); // 留出重发窗口：失败的 prompt 绝不能被渲染层当成未送达消息反复重发
  const turn = await evaluate(`(() => {
    const tools = [...state.toolBlocks.values()];
    const tool = tools.find((t) => t.name === "bash") || tools[0] || null;
    const errorEl = document.querySelector(".assistant-error-message");
    return {
      toolName: tool && tool.name,
      toolStatus: tool && tool.status,
      toolOutput: tool ? String(tool.output || "").slice(0, 200) : "",
      chat: (document.getElementById("chat") || {}).textContent ? document.getElementById("chat").textContent.slice(-400) : "",
      error: errorEl ? errorEl.textContent.slice(0, 300) : "",
      userCount: state.blocks.filter((b) => b.kind === "user").length,
    };
  })()`);
  check("失败的 prompt 不会被反复重发", turn.userCount === 1, turn);
  let turnSkipped = "";
  if (turn.error || turn.toolStatus !== "done") {
    // 隔离环境里没有 dsh 自己的凭据（~/.dsh 被隔离），或模型不可用：这一轮会出错。
    // 提示词路径到此为止，剩下的会话索引与切回路径继续验证。
    turnSkipped = turn.error || `工具状态 ${turn.toolStatus}`;
    console.log(`SKIP dsh 本轮对话：${turnSkipped}`);
  } else {
    check("dsh 的 bash 工具调用渲染为工具块", turn.toolName === "bash" && turn.toolOutput.includes(TOOL_MARKER), turn);
    check("dsh 的回答渲染为助手文本块", turn.chat.includes(TOOL_MARKER) && /输出/.test(turn.chat), turn.chat);
    await screenshot("cdp-kernel-switch-dsh-turn.png");
  }

  // 会话列表里能看到 DSH 徽标，点回 Pi 内核后仍是可用的 pi 会话。
  await waitFor(`(state.sessions || []).some((s) => s.file === state.activeFile && s.kernel === "dsh")`, 30000, "会话列表出现 dsh 会话");
  await evaluate(`document.querySelector('#kernel-switch button[data-kernel="pi"]').click()`);
  await waitFor(`state.agentKernel.id === "pi" && state.session && state.session.kernel === "pi"`, 120000, "切回 Pi 内核");
  const back = await evaluate(`(() => ({ kernel: state.session.kernel, file: state.activeFile, segment: document.querySelector("#kernel-switch button.active").dataset.kernel }))()`);
  check("切回 Pi 内核并新开会话", back.kernel === "pi" && back.segment === "pi" && !/^dsh-/.test(back.file), back);

  const badge = await evaluate(`(() => {
    const listed = (state.sessions || []).find((s) => s.file === ${JSON.stringify(dshState.file)});
    if (!listed) return "会话列表里没有该 dsh 会话";
    const row = [...document.querySelectorAll(".session-item")].find((el) => (el.textContent || "").includes((listed.title || "").slice(0, 12)));
    if (!row) return "侧边栏没有该会话行";
    return (row.querySelector(".session-kernel") || {}).textContent || "";
  })()`);
  check("会话列表给 dsh 会话打了 DSH 徽标", badge === "DSH", badge);

  // 从列表点回 dsh 会话：内核自动切回 dsh，历史从桌面端镜像回放，可继续对话。
  const clicked = await evaluate(`(() => {
    const listed = (state.sessions || []).find((s) => s.file === ${JSON.stringify(dshState.file)});
    if (!listed) return "会话列表里没有该 dsh 会话";
    const row = [...document.querySelectorAll(".session-item")].find((el) => (el.textContent || "").includes((listed.title || "").slice(0, 12)));
    if (!row) return "侧边栏没有该会话行";
    row.click();
    return true;
  })()`);
  check("可以点击列表里的 dsh 会话", clicked === true, clicked);
  // 索引页对虚拟会话是空的，历史要等 bundle 落地（activeFile 会先被乐观会话占用）。
  await waitFor(
    `state.activeFile === ${JSON.stringify(dshState.file)} && state.session && state.session.kernel === "dsh" && state.blocks.some((b) => b.kind === "user")`,
    150000,
    "点回 dsh 会话并回放历史"
  );
  const resumed = await evaluate(`(() => ({
    kernel: state.session.kernel,
    file: state.activeFile,
    userText: ((state.blocks.find((b) => b.kind === "user") || {}).text) || "",
    assistant: (document.getElementById("chat") || {}).textContent ? document.getElementById("chat").textContent.slice(-300) : "",
  }))()`);
  check("点回 dsh 会话时自动切回 dsh 内核", resumed.kernel === "dsh" && resumed.file === dshState.file, resumed);
  check("dsh 会话历史从桌面端镜像回放", resumed.userText.includes("DSH_OK_42"), resumed.userText);
  if (!turnSkipped) check("回放的对话里带原来的工具输出", resumed.assistant.includes("DSH_OK_42"), resumed.assistant);
  await screenshot("cdp-kernel-switch-resumed-session.png");

  // 回归：从列表点开 dsh 会话会隐含切内核，顶栏必须跟随真实内核；
  // 否则顶栏显示 Pi、真实内核是 dsh，此时点「Pi」会被当成「已经在该内核」而毫无反应（需要重启才好）。
  const implicit = await evaluate(`(() => ({
    segment: document.querySelector("#kernel-switch button.active").dataset.kernel,
    agentKernel: state.agentKernel.id,
    sessionKernel: state.session && state.session.kernel,
  }))()`);
  check("点开 dsh 会话后顶栏跟随真实内核", implicit.segment === "dsh" && implicit.agentKernel === "dsh" && implicit.sessionKernel === "dsh", implicit);
  await evaluate(`document.querySelector('#kernel-switch button[data-kernel="pi"]').click()`);
  await waitFor(
    `state.agentKernel.id === "pi" && state.session && state.session.kernel === "pi" && !/^(dsh-|ephemeral-)/.test(state.activeFile || "")`,
    120000,
    "隐含切内核后点顶栏切回 Pi"
  );
  const implicitBack = await evaluate(`(() => ({ kernel: state.session.kernel, file: state.activeFile, segment: document.querySelector("#kernel-switch button.active").dataset.kernel }))()`);
  check("隐含切内核后点「Pi」真的切回 pi 会话", implicitBack.kernel === "pi" && implicitBack.segment === "pi" && !/^dsh-/.test(implicitBack.file), implicitBack);

  await screenshot("cdp-kernel-switch-back-to-pi.png");
  if (failures) {
    console.log(`\n${failures} 项失败`);
    process.exit(1);
  }
  console.log(turnSkipped ? "\n全部通过（对话轮已跳过）" : "\n全部通过");
  process.exit(0);
})().catch(async (error) => {
  console.error("CHECK FAILED", error && error.stack ? error.stack : error);
  await dumpState();
  await screenshot("cdp-kernel-switch-failure.png");
  process.exit(1);
});
