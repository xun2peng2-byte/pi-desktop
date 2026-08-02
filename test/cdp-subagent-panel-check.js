// 子代理独立窗口端到端验证：历史卡片、标签工作区、实时刷新、跨重启恢复与窄屏布局。
// 前置（必须使用隔离实例）：
//   PI_CODING_AGENT_DIR=C:/tmp/subagent-e2e/agent node tools/start.js \
//     --remote-debugging-port=9555 --user-data-dir=C:/tmp/subagent-e2e/udd
"use strict";

const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");

const PORT = process.env.CDP_PORT || 9555;
const AGENT_DIR = process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
const FIXTURE_CWD = "/private/tmp/subagent-e2e/project";
const SCREENSHOT_PATH = process.env.SUBAGENT_SCREENSHOT || path.join(os.tmpdir(), "pi-subagent-e2e.png");
const USAGE = { input: 120, output: 32, cacheRead: 40, cacheWrite: 0, reasoning: 8, totalTokens: 200, cost: { input: 0.001, output: 0.002, cacheRead: 0.0001, cacheWrite: 0, total: 0.0031 } };

function writeFixture() {
  fs.mkdirSync(FIXTURE_CWD, { recursive: true });
  const dir = path.join(AGENT_DIR, "sessions", "--private-tmp-subagent-e2e-project--");
  fs.mkdirSync(dir, { recursive: true });
  for (const file of fs.readdirSync(dir)) fs.rmSync(path.join(dir, file), { recursive: true, force: true });

  const sessionId = crypto.randomUUID();
  const entries = [{ type: "session", version: 3, id: sessionId, timestamp: "2026-08-03T10:00:00.000Z", cwd: FIXTURE_CWD }];
  let parentId = null;
  let tick = 0;
  const push = (message) => {
    const id = crypto.randomUUID().slice(0, 8);
    entries.push({ type: "message", id, parentId, timestamp: new Date(Date.UTC(2026, 7, 3, 10, 0, ++tick)).toISOString(), message });
    parentId = id;
  };
  const assistantMessage = (content, stopReason = "stop") => ({ role: "assistant", content, stopReason, usage: USAGE, timestamp: Date.UTC(2026, 7, 3, 10, 0, tick + 1) });
  const result = (agent, task, finalOutput, exitCode, extra = {}) => ({
    agent, task, agentScope: "user", thinkingLevel: "high", cwd: FIXTURE_CWD,
    messages: [
      assistantMessage([{ type: "text", text: `${agent} 正在检查关键路径。` }, { type: "toolCall", id: `${agent}-read`, name: "read", arguments: { path: "src/renderer/app.js" } }], "toolUse"),
      { role: "toolResult", toolCallId: `${agent}-read`, toolName: "read", content: [{ type: "text", text: "renderToolCard(...)" }], isError: false },
      assistantMessage([{ type: "text", text: finalOutput }]),
    ],
    finalOutput, usage: { turns: 2, input: 1200, output: 260, cacheRead: 540, cacheWrite: 0, cost: 0.014 },
    actualProvider: "openai-codex", actualModel: "gpt-5.4", exitCode, timedOut: false,
    recentActivity: [{ type: "toolCall", name: "read", args: { path: "src/renderer/app.js" } }], recentActivityTotal: 3,
    ...extra,
  });

  push({ role: "user", content: [{ type: "text", text: "验证子代理独立窗口" }], timestamp: Date.UTC(2026, 7, 3, 10, 0, tick + 1) });
  push(assistantMessage([{
    type: "toolCall", id: "subagent-fixture", name: "subagent", arguments: {
      agent: "reviewer", agentScope: "user", cwd: FIXTURE_CWD, thinkingLevel: "high", timeoutMs: 600000,
      tasks: [
        { agent: "scout", task: "梳理子代理现有渲染链路", thinkingLevel: "medium", cwd: FIXTURE_CWD, timeoutMs: 600000 },
        { agent: "reviewer", task: "审查独立子代理窗口的交互与回归风险", thinkingLevel: "high", cwd: FIXTURE_CWD, timeoutMs: 600000 },
      ],
      chain: [],
      aggregator: { agent: "reviewer", task: "汇总两名代理的结论", thinkingLevel: "high", cwd: FIXTURE_CWD, timeoutMs: 600000 },
      confirmProjectAgents: true,
    },
  }], "toolUse"));
  push({
    role: "toolResult", toolCallId: "subagent-fixture", toolName: "subagent",
    content: [{ type: "text", text: "Parallel: 1/2 succeeded, 1 failed\n\n[scout]\n链路梳理完成。" }], isError: false,
    details: {
      mode: "parallel", agentScope: "user", cwd: FIXTURE_CWD,
      results: [
        result("scout", "梳理子代理现有渲染链路", "链路梳理完成，入口和事件数据均可复用。", 0),
        result("reviewer", "审查独立子代理窗口的交互与回归风险", "发现标签恢复需要覆盖 compaction。", 1, { stopReason: "error", errorMessage: "历史调用恢复测试缺失" }),
      ],
      aggregator: result("reviewer", "汇总两名代理的结论", "需要补齐历史恢复后再交付。", 0),
    },
  });
  push(assistantMessage([{ type: "text", text: "子代理审查结束。" }]));

  const file = path.join(dir, `2026-08-03T10-00-00-000Z_${sessionId}.jsonl`);
  fs.writeFileSync(file, entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
  console.log("  fixture ->", file);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let ws;
let messageId = 0;
let failures = 0;
const pending = new Map();

function check(name, condition, detail) {
  if (condition) console.log(`  PASS ${name}`);
  else {
    failures++;
    console.log(`  FAIL ${name}${detail ? `: ${JSON.stringify(detail).slice(0, 700)}` : ""}`);
  }
}

function send(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = ++messageId;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
}

async function evaluate(expression) {
  const response = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
  if (response.exceptionDetails) throw new Error(JSON.stringify(response.exceptionDetails).slice(0, 1200));
  return response.result ? response.result.value : undefined;
}

async function waitFor(expression, timeoutMs = 20000, label = expression) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    try {
      if (await evaluate(expression)) return;
    } catch {
      // 页面重载期间继续等待。
    }
    await sleep(200);
  }
  throw new Error(`waitFor 超时: ${label}`);
}

async function main() {
  writeFixture();
  const response = await fetch(`http://127.0.0.1:${PORT}/json`);
  const target = (await response.json()).find((item) => item.type === "page" && item.url.includes("index.html"));
  if (!target) throw new Error("index.html target not found");

  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  ws.onmessage = (event) => {
    const message = JSON.parse(event.data);
    if (!message.id || !pending.has(message.id)) return;
    const item = pending.get(message.id);
    pending.delete(message.id);
    message.error ? item.reject(new Error(message.error.message)) : item.resolve(message.result || {});
  };
  await send("Page.enable");
  await send("Page.bringToFront");
  await waitFor(`document.getElementById("boot-screen").classList.contains("hidden")`, 60000, "应用启动");
  await evaluate(`localStorage.removeItem("piDesktop.workspaceTabs")`);
  await send("Page.reload");
  await sleep(700);
  await waitFor(`document.getElementById("boot-screen") && document.getElementById("boot-screen").classList.contains("hidden")`, 60000, "清理隔离标签状态");

  const projects = await evaluate(`window.piDesktop.listProjects()`);
  if (!(projects || []).includes(FIXTURE_CWD)) {
    await evaluate(`window.piDesktop.addProject(${JSON.stringify(FIXTURE_CWD)})`);
    await sleep(300);
  }
  await send("Page.reload");
  await sleep(700);
  await waitFor(`document.getElementById("boot-screen") && document.getElementById("boot-screen").classList.contains("hidden")`, 60000, "重载完成");
  await evaluate(`(() => {
    const item = [...document.querySelectorAll(".project-item .project-name")]
      .find((el) => (el.title || "").includes("subagent-e2e"));
    if (item) item.closest(".project-item").click();
  })()`);
  await waitFor(`[...document.querySelectorAll(".session-item .session-title")].some((el) => el.textContent.includes("验证子代理独立窗口"))`, 20000, "夹具会话出现");
  const fixtureFile = await evaluate(`(() => {
    const item = [...document.querySelectorAll(".session-item")]
      .find((el) => (el.querySelector(".session-title") || {}).textContent.includes("验证子代理独立窗口"));
    if (!item) return null;
    item.click();
    const session = window.__tabsCtx.state.sessions.find((entry) => (entry.title || "").includes("验证子代理独立窗口"));
    return session ? session.file : null;
  })()`);
  await waitFor(`window.__tabsCtx.state.activeFile === ${JSON.stringify(fixtureFile)}`, 20000, "夹具会话切换完成");
  await waitFor(`document.querySelectorAll(".subagent-launch").length === 1`, 20000, "子代理运行条出现");

  console.log("[1] 聊天运行条");
  const card = await evaluate(`(() => {
    const el = document.querySelector(".subagent-launch");
    return {
      tag: (el.querySelector(".tool-header") || {}).tagName,
      mode: (el.querySelector(".subagent-mode") || {}).textContent,
      task: (el.querySelector(".tool-keyarg") || {}).textContent,
      meta: (el.querySelector(".tool-meta") || {}).textContent,
      raw: el.textContent.includes('"aggregator"') || el.textContent.includes('"timeoutMs"'),
      body: !!el.querySelector(".tool-body"),
    };
  })()`);
  check("运行条使用可键盘操作的按钮", card.tag === "BUTTON", card);
  check("显示并行代理摘要", card.mode.includes("2 个并行代理") && card.task.includes("梳理"), card);
  check("不再内嵌原始 JSON", !card.raw && !card.body, card);
  check("显示子任务完成/失败状态", card.meta.includes("2/2") && card.meta.includes("1 失败"), card);

  await evaluate(`document.querySelector(".subagent-launch .tool-header").click()`);
  await waitFor(`!document.getElementById("subagent-panel").classList.contains("hidden") && document.querySelectorAll(".sa-agent-item").length === 3`, 10000, "独立子代理窗口打开");

  console.log("[2] 独立窗口内容与标签能力");
  const panel = await evaluate(`(() => ({
    heading: document.querySelector(".sa-heading-row h1").textContent,
    status: document.querySelector(".sa-heading-row .sa-status").textContent,
    agents: [...document.querySelectorAll(".sa-agent-copy strong")].map((el) => el.textContent),
    task: document.querySelector(".sa-task").textContent,
    activity: document.querySelector(".sa-timeline").textContent,
    output: document.querySelector(".sa-final").textContent,
    metrics: [...document.querySelectorAll(".sa-metric strong")].map((el) => el.textContent),
    tab: document.querySelector(".wtab.active .wtab-title").textContent,
    tabIcon: !!document.querySelector(".wtab.active .wtab-icon svg"),
  }))()`);
  check("标签标题包含代理上下文", panel.tab.includes("并行") && !panel.tab.endsWith("子代理"), panel);
  check("并行任务和汇总代理可切换", panel.agents.length === 3 && panel.agents.includes("scout") && panel.agents.includes("reviewer"), panel);
  check("执行过程渲染工具调用", panel.activity.includes("读取") && panel.activity.includes("src/renderer/app.js"), panel);
  check("结果与 token 指标完整", panel.output.includes("链路梳理完成") && panel.metrics.includes("2"), panel);
  check("失败子任务提升到整体状态", panel.status.includes("失败"), panel);

  await evaluate(`document.querySelectorAll(".sa-agent-item")[1].click()`);
  await waitFor(`document.querySelector(".sa-error") && document.querySelector(".sa-task").textContent.includes("回归风险")`, 5000, "切换失败子代理");
  check("失败代理展示具体错误", await evaluate(`document.querySelector(".sa-error").textContent.includes("历史调用恢复测试缺失")`));
  await waitFor(`(localStorage.getItem("piDesktop.workspaceTabs") || "").includes("subagent-fixture")`, 5000, "子代理标签已持久化");
  console.log("  persisted ->", await evaluate(`localStorage.getItem("piDesktop.workspaceTabs")`));

  console.log("[3] 活动标签跨页面重载恢复");
  await send("Page.reload");
  await sleep(700);
  await waitFor(`document.getElementById("boot-screen") && document.getElementById("boot-screen").classList.contains("hidden")`, 60000, "子代理标签重载");
  await waitFor(`!document.getElementById("subagent-panel").classList.contains("hidden") && document.querySelector(".sa-final")`, 20000, "历史子代理快照恢复");
  check("重载后仍为子代理活动标签", await evaluate(`document.querySelector(".wtab.active .wtab-title").textContent.includes("并行")`));
  check("重载后完整 details 已恢复", await evaluate(`document.querySelectorAll(".sa-agent-item").length === 3 && document.querySelector(".sa-final").textContent.includes("链路梳理完成")`));

  console.log("[4] 运行中事件实时刷新");
  await evaluate(`(() => {
    const file = window.__tabsCtx.state.activeFile;
    window.WorkspaceTabs.openSubagentTab(file, {
      kind: "tool", toolCallId: "subagent-live", name: "subagent", status: "running", startedAt: Date.now(),
      args: { agent: "builder", task: "实时刷新子代理视图", agentScope: "user" },
      details: { mode: "single", results: [{ agent: "builder", task: "实时刷新子代理视图", exitCode: -1, messages: [], usage: {} }] }, output: ""
    });
    window.SubagentPanel.updateFromEvent(file, {
      type: "tool_execution_update", toolCallId: "subagent-live",
      partialResult: { content: [{ type: "text", text: "处理中" }], details: { mode: "single", results: [{ agent: "builder", task: "实时刷新子代理视图", exitCode: -1, messages: [{ role: "assistant", content: [{ type: "text", text: "正在同步事件。" }] }], usage: { turns: 1 } }] } }
    });
  })()`);
  await waitFor(`document.querySelector(".wtab.active .wtab-spin") && document.querySelector(".sa-final").textContent.includes("正在同步事件")`, 5000, "运行中快照刷新");
  check("运行状态同步到标签和窗口", await evaluate(`document.querySelector(".sa-status.running") && document.querySelector(".wtab.active .wtab-spin")`));
  await evaluate(`(() => {
    const file = window.__tabsCtx.state.activeFile;
    window.SubagentPanel.updateFromEvent(file, { type: "tool_execution_end", toolCallId: "subagent-live", isError: false, result: {
      content: [{ type: "text", text: "实时刷新完成" }], details: { mode: "single", results: [{ agent: "builder", task: "实时刷新子代理视图", exitCode: 0, finalOutput: "实时刷新完成", messages: [], usage: { turns: 1, output: 12 } }] }
    }});
  })()`);
  await waitFor(`!document.querySelector(".wtab.active .wtab-spin") && document.querySelector(".sa-final").textContent.includes("实时刷新完成")`, 5000, "完成事件刷新");
  check("结束事件立即更新结果", true);

  console.log("[5] 窄屏布局无溢出遮挡");
  await send("Emulation.setDeviceMetricsOverride", { width: 480, height: 820, deviceScaleFactor: 1, mobile: false });
  await sleep(400);
  const layout = await evaluate(`(() => {
    const panel = document.getElementById("subagent-panel");
    const header = document.querySelector(".sa-header").getBoundingClientRect();
    const list = document.querySelector(".sa-agent-list").getBoundingClientRect();
    const detail = document.querySelector(".sa-detail").getBoundingClientRect();
    return {
      viewport: innerWidth,
      scrollWidth: panel.scrollWidth,
      headerBottom: header.bottom,
      listTop: list.top,
      listBottom: list.bottom,
      detailTop: detail.top,
      taskOverflow: document.querySelector(".sa-task").scrollWidth > document.querySelector(".sa-task").clientWidth + 1,
    };
  })()`);
  check("窗口不产生横向溢出", layout.scrollWidth <= layout.viewport + 1 && !layout.taskOverflow, layout);
  check("代理列表和正文按行排列且不重叠", layout.listTop >= layout.headerBottom - 1 && layout.detailTop >= layout.listBottom - 1, layout);

  const shot = await send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
  fs.writeFileSync(SCREENSHOT_PATH, Buffer.from(shot.data, "base64"));
  console.log("  screenshot ->", SCREENSHOT_PATH);

  await send("Emulation.clearDeviceMetricsOverride");
  await evaluate(`window.WorkspaceTabs.closeTab("subagent:subagent-live")`);
  ws.close();
  if (failures) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error);
  if (ws) ws.close();
  process.exitCode = 1;
});
