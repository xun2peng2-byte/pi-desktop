// 输入框「模型 + 推理等级」两级菜单与输入框下方运行指标行回归检查（对齐 dsh）。
// 通过 test_run(ui=true) 运行：CDP_PORT 由任务注入，截图写入 PI_TEST_ARTIFACT_DIR；
// 模型目录来自 modelsFile fixture（test/fixtures/composer-models.json）。
"use strict";

const { createCdpClient } = require("./cdp-client");
const fs = require("node:fs");
const path = require("node:path");

const PORT = process.env.CDP_PORT;
const ARTIFACTS = process.env.PI_TEST_ARTIFACT_DIR || __dirname;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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
      if (await evaluate(expression)) return;
    } catch {
      // 渲染进程可能正在重载
    }
    await sleep(250);
  }
  throw new Error(`waitFor timeout: ${label}`);
}

/** 截图只是回归证据；无头实例的 captureScreenshot 偶发超时，不影响检查结论 */
async function screenshot(name) {
  try {
    const shot = await send("Page.captureScreenshot", { format: "png" });
    fs.writeFileSync(path.join(ARTIFACTS, name), Buffer.from(shot.data, "base64"));
    console.log(`  screenshot -> ${path.join(ARTIFACTS, name)}`);
  } catch (error) {
    console.log(`  screenshot skipped (${name}): ${error.message}`);
  }
}

/** 更新内容弹窗会遮住输入框，截图前先关掉 */
async function dismissReleaseNotes() {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const status = await evaluate(`(() => {
      const overlay = document.getElementById("about-overlay");
      if (overlay.classList.contains("hidden")) return "clean";
      const close = document.getElementById("release-notes-close") || document.getElementById("about-close");
      if (close) {
        close.click();
        return "closing";
      }
      return "waiting";
    })()`);
    if (status === "clean") return;
    await sleep(250);
  }
  throw new Error("更新内容弹窗未关闭，无法截图：" + await evaluate(`JSON.stringify({
    overlay: document.getElementById("about-overlay").className,
    modal: document.getElementById("about-modal").innerHTML.slice(0, 300),
    close: !!document.getElementById("release-notes-close"),
  })`));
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

  await waitFor(`!!document.getElementById("model-picker") && typeof rebuildModelPicker === "function"`, 60000, "app boot");
  await sleep(1200);
  await dismissReleaseNotes();

  // --- 触发器结构：模型名 + 推理等级合并为一个按钮 -------------------------------
  const trigger = await evaluate(`(() => {
    const picker = document.getElementById("model-picker");
    return {
      hasLegacyThinkingPicker: !!document.getElementById("thinking-picker"),
      effortText: document.getElementById("model-picker-effort").textContent,
      modelText: document.getElementById("model-picker-label").textContent,
      inRightToolbar: !!document.querySelector(".composer-toolbar-right .composer-picker-anchor #model-picker"),
      pickerBeforeSend: picker.compareDocumentPosition(document.getElementById("btn-send")) === Node.DOCUMENT_POSITION_FOLLOWING,
      hasStatsButton: !!document.getElementById("stats") || !!document.querySelector(".composer-stats-anchor"),
      models: state.models.map((model) => ({ id: model.id, reasoning: !!model.reasoning })),
      sessionModel: state.session && state.session.model ? state.session.model.id : null,
      thinkingLevels: state.thinkingLevels,
    };
  })()`);
  check("推理等级并入模型选择器", trigger.hasLegacyThinkingPicker === false, trigger);
  check("触发器显示推理等级", typeof trigger.effortText === "string" && trigger.effortText.length > 0, trigger);
  check("fixture 模型目录已加载", trigger.models.length === 2, trigger.models);
  check("会话模型来自 fixture 且支持思考", trigger.sessionModel === "fixture-reasoner", trigger);
  check("输入框里的统计按钮已移除", trigger.hasStatsButton === false, trigger);
  check("模型与推理等级在输入框右下侧（发送按钮之前）", trigger.inRightToolbar && trigger.pickerBeforeSend, trigger);

  // --- 一级菜单：模型 / 推理等级 --------------------------------------------------
  await evaluate(`(() => { document.getElementById("model-picker").click(); })()`);
  await sleep(200);
  const rootPane = await evaluate(`(() => {
    const popover = document.getElementById("model-popover");
    const cells = [...popover.querySelectorAll(".picker-cell")];
    return {
      hidden: popover.classList.contains("hidden"),
      labels: cells.map((cell) => cell.querySelector(".cell-label").textContent),
      values: cells.map((cell) => cell.querySelector(".cell-value").textContent),
      rows: popover.querySelectorAll(".picker-row").length,
      drawerHidden: document.getElementById("model-drawer").classList.contains("hidden"),
      fastVisible: !document.getElementById("codex-fast-toggle").classList.contains("hidden"),
      rect: popover.getBoundingClientRect().toJSON(),
    };
  })()`);
  check("弹出根面板", !rootPane.hidden, rootPane);
  check("根面板为「模型 / 推理等级」两行", JSON.stringify(rootPane.labels) === JSON.stringify(["模型", "推理等级"]), rootPane);
  check("根面板显示当前模型与等级", rootPane.values[0] === "Fixture Reasoner" && rootPane.values[1] === trigger.effortText, rootPane);
  check("未开抽屉时列表不占位", rootPane.rows === 0 && rootPane.drawerHidden, rootPane);
  check("未登录 Codex 不显示 Fast", rootPane.fastVisible === false, rootPane);
  check(
    "弹层不出窗口",
    rootPane.rect.left >= 0 && rootPane.rect.right <= 1366 && rootPane.rect.top >= 0 && rootPane.rect.bottom <= 900,
    rootPane.rect,
  );
  await screenshot("composer-model-menu.png");

  // --- 抽屉：列表出现在两行右侧，不覆盖 ---------------------------------------------------
  await evaluate(`document.querySelector('#model-popover .picker-cell[data-pane="model"]').click()`);
  await sleep(350); // 等弹出动画结束，否则量到的是缩放中的矩形
  const drawer = await evaluate(`(() => {
    const root = document.getElementById("model-popover");
    const panel = document.getElementById("model-drawer");
    const rootRect = root.getBoundingClientRect();
    const drawerRect = panel.getBoundingClientRect();
    return {
      rootVisible: !root.classList.contains("hidden"),
      drawerVisible: !panel.classList.contains("hidden"),
      rootActive: document.querySelector('#model-popover .picker-cell[data-pane="model"]').classList.contains("active"),
      rightOfRoot: drawerRect.left >= rootRect.right,
      overlap: drawerRect.left < rootRect.right && drawerRect.right > rootRect.left,
      rootAnchored: Math.abs(rootRect.right - document.getElementById("model-picker").getBoundingClientRect().right) <= 1,
      compact: {
        trigger: Math.round(document.getElementById("model-picker").getBoundingClientRect().width),
        root: Math.round(rootRect.width),
        drawer: Math.round(drawerRect.width),
        animation: getComputedStyle(panel).animationName,
      },
      drawerFits: drawerRect.right <= window.innerWidth && drawerRect.bottom <= window.innerHeight,
      search: !!panel.querySelector(".picker-search"),
      models: [...panel.querySelectorAll(".picker-row")].map((row) => row.dataset.id),
      active: panel.querySelector(".picker-row.active")?.dataset.id || null,
    };
  })()`);
  check("抽屉与根面板同时可见", drawer.rootVisible && drawer.drawerVisible, drawer);
  check("列表抽屉出现在两行右侧且不遮挡", drawer.rightOfRoot && !drawer.overlap, drawer);
  check("两行面板仍贴在触发器正上方（未被挤到左边）", drawer.rootAnchored, drawer);
  check(
    "小尺寸只作用于弹出的两个列表：两行 196、抽屉 200，且从右侧滑出",
    drawer.compact.root === 196 && drawer.compact.drawer === 200 && drawer.compact.animation === "drawer-in",
    drawer.compact,
  );
  check("抽屉不越出窗口", drawer.drawerFits, drawer);
  check("已展开的行高亮", drawer.rootActive, drawer);
  check("模型抽屉按当前供应商列模型", drawer.search && drawer.models.length === 2 && drawer.active === "fixture-reasoner", drawer);
  await screenshot("composer-model-drawer.png");

  // --- 推理等级抽屉：档位数 = pi 档位 + 自动 ----------------------------------------
  await evaluate(`document.querySelector('#model-popover .picker-cell[data-pane="effort"]').click()`);
  await sleep(350);
  const effortDrawer = await evaluate(`(() => {
    const root = document.getElementById("model-popover");
    const panel = document.getElementById("model-drawer");
    return {
      levels: [...panel.querySelectorAll(".picker-row")].map((row) => row.dataset.level),
      active: panel.querySelector(".picker-row.active")?.dataset.level || null,
      sessionLevel: state.session && state.session.thinkingLevel,
      rightOfRoot: panel.getBoundingClientRect().left >= root.getBoundingClientRect().right,
      modelRowActive: document.querySelector('#model-popover .picker-cell[data-pane="model"]').classList.contains("active"),
    };
  })()`);
  check(
    "列出 pi 全部档位 + 自动",
    effortDrawer.levels[0] === "auto" && effortDrawer.levels.length === trigger.thinkingLevels.length + 1,
    effortDrawer,
  );
  check("切到另一行后抽屉内容与高亮同步", effortDrawer.active === effortDrawer.sessionLevel && !effortDrawer.modelRowActive && effortDrawer.rightOfRoot, effortDrawer);
  await screenshot("composer-effort-drawer.png");

  // 再点同一行收起抽屉，根面板保留
  const collapse = await evaluate(`(() => {
    document.querySelector('#model-popover .picker-cell[data-pane="effort"]').click();
    return {
      drawerHidden: document.getElementById("model-drawer").classList.contains("hidden"),
      rootVisible: !document.getElementById("model-popover").classList.contains("hidden"),
      rows: document.getElementById("model-popover").querySelectorAll(".picker-row").length,
    };
  })()`);
  check("再点同一行收起抽屉且根面板保留", collapse.drawerHidden && collapse.rootVisible && collapse.rows === 0, collapse);

  // --- 真实上报链路：切换模型触发 model_select，扩展回传真实构成 -------------------
  await evaluate(`chooseModel("fixture-local", "fixture-chat")`);
  await waitFor(`!!state.contextBreakdown`, 15000, "context-meter 上报").catch(() => {});
  const realBreakdown = await evaluate(`state.contextBreakdown`);
  check(
    "内置扩展回传系统提示词与工具定义",
    !!realBreakdown && realBreakdown.systemTokens > 0 && realBreakdown.toolsTokens > 0 && Number.isFinite(realBreakdown.messageTokens),
    realBreakdown,
  );
  await evaluate(`chooseModel("fixture-local", "fixture-reasoner")`);
  await waitFor(`state.session && state.session.model && state.session.model.id === "fixture-reasoner"`, 15000, "模型切回");

  // 非思考模型不应出现推理等级入口
  await evaluate(`chooseModel("fixture-local", "fixture-chat")`);
  await waitFor(`state.session && state.session.model && state.session.model.id === "fixture-chat"`, 15000, "非思考模型");
  const nonReasoning = await evaluate(`(() => {
    document.getElementById("model-picker").click();
    const popover = document.getElementById("model-popover");
    return {
      effortText: document.getElementById("model-picker-effort").textContent,
      effortRow: !!popover.querySelector('.picker-cell[data-pane="effort"]'),
    };
  })()`);
  check("非思考模型隐藏推理等级", nonReasoning.effortText === "" && nonReasoning.effortRow === false, nonReasoning);
  await evaluate(`closeAllPopovers(); chooseModel("fixture-local", "fixture-reasoner")`);
  await waitFor(`state.session && state.session.model && state.session.model.id === "fixture-reasoner"`, 15000, "模型切回");

  // 选择「自动」：抽屉里的选择动作会收起两层弹层并同步触发器
  const autoPick = await evaluate(`(async () => {
    const restore = ensureConversationReady;
    ensureConversationReady = async () => true;
    try {
      document.getElementById("model-picker").click();
      document.querySelector('#model-popover .picker-cell[data-pane="effort"]').click();
      document.querySelector('#model-drawer .picker-row[data-level="auto"]').click();
      await new Promise((resolve) => setTimeout(resolve, 50));
      return {
        autoThinking: state.autoThinking,
        effortText: document.getElementById("model-picker-effort").textContent,
        rootHidden: document.getElementById("model-popover").classList.contains("hidden"),
        drawerHidden: document.getElementById("model-drawer").classList.contains("hidden"),
      };
    } finally {
      ensureConversationReady = restore;
    }
  })()`);
  check(
    "选择自动后收起两层弹层并同步触发器",
    autoPick.autoThinking === true && autoPick.effortText === "自动" && autoPick.rootHidden && autoPick.drawerHidden,
    autoPick,
  );

  // --- 运行指标 dock：轮/步 · tok/s | tokens · 缓存命中 | 上下文 --------------------
  const metrics = await evaluate(`(async () => {
    // 新会话没有真实占用，这里注入一组构造值验证渲染；refreshStats 会在异步回包后
    // 覆写 state.stats，因此检查期间挂起它，保证读到的是确定状态。
    const restoreRefresh = refreshStats;
    refreshStats = async () => {};
    try {
      applyStats({ tokens: { input: 100, output: 200, cacheRead: 0, cacheWrite: 0, total: 300 }, contextUsage: { tokens: 183000, contextWindow: 1000000, percent: 18.3 }, userMessages: 1, assistantMessages: 1, toolCalls: 0, totalMessages: 2 });
      applyContextBreakdown({ systemTokens: 1700, toolsTokens: 6800, messageTokens: 134000 });
      await new Promise((resolve) => setTimeout(resolve, 150));
      const row = document.getElementById("composer-metrics");
      const rect = row.getBoundingClientRect();
      const composerRect = document.getElementById("composer").getBoundingClientRect();
      // 轮/步取 stats 与块计数的较大值：fixture 会话里可能已有历史块
      const turns = Math.max(1, state.blocks.filter((block) => block.kind === "user").length);
      const steps = Math.max(1, state.blocks.filter((block) => block.kind === "assistant").length);
      const snapshot = {
        hidden: row.hidden,
        expectedTurnText: turns + " 轮 " + steps + " 步",
        text: row.textContent.replace(/\\s+/g, " ").trim(),
        dash: row.querySelector(".cm-ring-fill")?.getAttribute("stroke-dasharray") || "",
        buttons: row.querySelectorAll("button.cm-pill").length,
        belowComposer: rect.top >= composerRect.bottom - 1,
        centered: Math.abs((rect.left + rect.right) / 2 - (composerRect.left + composerRect.right) / 2) <= 8,
        fits: rect.left >= 0 && rect.right <= window.innerWidth && rect.top >= 0 && rect.bottom <= window.innerHeight,
      };
      // 点开读数弹出明细面板（dsh 的 dock 同样如此）
      const openPanel = (stat) => {
        row.querySelector('.cm-anchor[data-stat="' + stat + '"] [data-cm-toggle]').click();
        const panel = row.querySelector('.cm-anchor[data-stat="' + stat + '"] .cm-panel');
        const details = [...panel.querySelectorAll(".cm-details dt")];
        const values = [...panel.querySelectorAll(".cm-details dd")];
        const panelRect = panel.getBoundingClientRect();
        return {
          open: !panel.classList.contains("hidden"),
          head: (panel.querySelector(".cm-panel-head")?.textContent || "").replace(/\\s+/g, " ").trim(),
          rows: details.map((dt, index) => dt.textContent + " " + (values[index] ? values[index].textContent : "")),
          segments: [...panel.querySelectorAll(".cm-segment")].map((segment) => ({
            cls: segment.className.replace("cm-segment", "").trim(),
            width: Number.parseFloat(segment.style.width),
          })),
          legend: [...panel.querySelectorAll(".cm-legend-row")].map((item) => item.textContent.replace(/\\s+/g, " ").trim()),
          insideWindow: panelRect.left >= 0 && panelRect.right <= window.innerWidth,
        };
      };
      const usagePanel = openPanel("usage");
      const contextPanel = openPanel("context");
      const openCount = row.querySelectorAll(".cm-panel:not(.hidden)").length;
      document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
      const closedOnOutside = row.querySelectorAll(".cm-panel:not(.hidden)").length;
      return { ...snapshot, usagePanel, contextPanel, openCount, closedOnOutside };
    } finally {
      refreshStats = restoreRefresh;
    }
  })()`);
  check("dock 显示轮/步、tokens、缓存命中与上下文",
    !metrics.hidden && metrics.text.includes(metrics.expectedTurnText) && metrics.text.includes("300 tok") &&
    metrics.text.includes("缓存命中 0%") && metrics.text.includes("18%"), metrics);
  check("dock 贴在输入框正下方并居中", metrics.belowComposer && metrics.centered && metrics.fits, metrics);
  // 构造值里没有步计时，会话统计退化为纯读数；Token 用量与上下文是可点开的按钮
  check("有明细的读数都是按钮", metrics.buttons === 2, metrics.buttons);
  check("Token 用量面板列出缓存与输入输出",
    metrics.usagePanel.open && metrics.usagePanel.head.includes("Token 用量") && metrics.usagePanel.head.includes("300 tok") &&
    metrics.usagePanel.rows.join(" | ").includes("未缓存输入 100 tok") &&
    metrics.usagePanel.rows.join(" | ").includes("缓存读取 0 tok") &&
    metrics.usagePanel.rows.join(" | ").includes("输出 200 tok"), metrics.usagePanel);
  check("上下文面板显示已用占比与总量",
    metrics.contextPanel.open && metrics.contextPanel.head.includes("上下文已用") &&
    metrics.contextPanel.head.includes("~183K / 1M"), metrics.contextPanel);
  const expectedSegments = [
    [18 * (1700 / 142500), "cm-system"],
    [18 * (6800 / 142500), "cm-tools"],
    [18 * (134000 / 142500), "cm-messages"],
  ];
  check(
    "上下文分段条按构成比例切段",
    metrics.contextPanel.segments.length === 3 &&
      metrics.contextPanel.segments.every((segment, index) => segment.cls === expectedSegments[index][1] && Math.abs(segment.width - expectedSegments[index][0]) < 0.05),
    metrics.contextPanel.segments,
  );
  check(
    "上下文图例列出三行构成与 token 数",
    metrics.contextPanel.legend.length === 3 &&
      metrics.contextPanel.legend[0].includes("系统提示词") && metrics.contextPanel.legend[0].includes("~1.7K") &&
      metrics.contextPanel.legend[1].includes("工具定义") && metrics.contextPanel.legend[1].includes("~6.8K") &&
      metrics.contextPanel.legend[2].includes("对话消息") && metrics.contextPanel.legend[2].includes("~134K"),
    metrics.contextPanel.legend,
  );
  check("面板不出窗口", metrics.usagePanel.insideWindow && metrics.contextPanel.insideWindow, metrics);
  check("同一时刻只开一个面板", metrics.openCount === 1, metrics.openCount);
  check("点面板外收起", metrics.closedOnOutside === 0, metrics.closedOnOutside);
  check("占用环弧长随百分比变化", Math.abs(Number.parseFloat(metrics.dash) - 34.5575 * 0.18) < 0.05, metrics.dash);
  await screenshot("composer-metrics.png");

  // 浅色主题下指标行仍在、上下文占比可读
  await evaluate(`document.documentElement.dataset.theme = "light"`);
  await sleep(400);
  const lightMetrics = await evaluate(`(() => {
    const row = document.getElementById("composer-metrics");
    return { text: row.textContent.replace(/\\s+/g, " ").trim(), visible: !row.hidden && row.getBoundingClientRect().height > 0 };
  })()`);
  check("浅色主题下指标行保持", lightMetrics.visible && lightMetrics.text.includes("18%"), lightMetrics);
  await screenshot("composer-metrics-light.png");
  await evaluate(`document.documentElement.dataset.theme = "dark"`);

  // --- 窄窗口（小窗尺寸）：抽屉不能越出窗口 ---------------------------------------
  await send("Emulation.setDeviceMetricsOverride", { width: 520, height: 720, deviceScaleFactor: 1, mobile: false });
  await sleep(500);
  await evaluate(`(() => {
    closeAllPopovers();
    document.getElementById("model-picker").click();
  })()`);
  await evaluate(`document.querySelector('#model-popover .picker-cell[data-pane="effort"]').click()`);
  await sleep(350);
  const narrowFit = await evaluate(`(() => {
    const root = document.getElementById("model-popover");
    const panel = document.getElementById("model-drawer");
    const rect = panel.getBoundingClientRect();
    const rootRect = root.getBoundingClientRect();
    return {
      visible: !panel.classList.contains("hidden"),
      drawer: { left: Math.round(rect.left), right: Math.round(rect.right), top: Math.round(rect.top), bottom: Math.round(rect.bottom) },
      root: { left: Math.round(rootRect.left), right: Math.round(rootRect.right), top: Math.round(rootRect.top), bottom: Math.round(rootRect.bottom) },
      viewport: window.innerWidth,
      inline: { right: panel.style.right, bottom: panel.style.bottom },
      overlap: rect.left < rootRect.right && rect.right > rootRect.left && rect.bottom > rootRect.top && rect.top < rootRect.bottom,
      inside: rect.left >= 0 && rect.right <= window.innerWidth && rect.top >= 0,
    };
  })()`);
  check("窄窗口下抽屉仍在窗口内且不覆盖两行", narrowFit.visible && narrowFit.inside && !narrowFit.overlap, narrowFit);
  await screenshot("composer-drawer-narrow.png");
  await send("Emulation.clearDeviceMetricsOverride");
  await sleep(300);

  await evaluate(`(() => { applyContextBreakdown(null); closeAllPopovers(); state.autoThinking = false; updatePickerLabels(); })()`);
  console.log(failures ? `\n${failures} check(s) failed` : "\nall checks passed");
  process.exit(failures ? 1 : 0);
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
