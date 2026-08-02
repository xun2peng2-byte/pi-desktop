// 数据库 Ctrl+F 快捷搜索端到端验证：
// 活动数据库标签 -> 表树搜索；库选择器打开 -> 库搜索；过滤不改变勾选状态并有空态。
// 前置：node tools/start.js --remote-debugging-port=9555 --user-data-dir=C:/tmp/db-search-e2e（独立实例！）
"use strict";

const fs = require("fs");
const PORT = process.env.CDP_PORT || 9555;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let ws;
let msgId = 0;
let failures = 0;
const pending = new Map();

function check(name, condition, extra) {
  if (condition) {
    console.log(`  ✓ ${name}`);
    return;
  }
  failures++;
  console.log(`  ✗ ${name}${extra === undefined ? "" : " — " + JSON.stringify(extra).slice(0, 500)}`);
}

function send(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = ++msgId;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
}

async function evaluate(expression) {
  const response = await send("Runtime.evaluate", {
    expression,
    returnByValue: true,
    awaitPromise: true,
  });
  if (response.exceptionDetails) {
    throw new Error(
      JSON.stringify(response.exceptionDetails).slice(0, 800) + "\n  表达式: " + expression.slice(0, 500)
    );
  }
  return response.result ? response.result.value : undefined;
}

async function waitFor(expression, timeoutMs = 30000, label = expression) {
  const startedAt = Date.now();
  for (;;) {
    if (await evaluate(expression)) return;
    if (Date.now() - startedAt > timeoutMs) throw new Error(`waitFor 超时: ${label}`);
    await sleep(150);
  }
}

async function screenshot(file) {
  const { data } = await send("Page.captureScreenshot", { format: "png" });
  fs.writeFileSync(file, Buffer.from(data, "base64"));
}

async function main() {
  const targets = await fetch(`http://127.0.0.1:${PORT}/json`).then((response) => response.json());
  const target = targets.find((item) => item.type === "page" && item.url.includes("index.html"));
  if (!target) throw new Error("找不到独立 Electron 的 index.html 页面");

  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
  });
  ws.onmessage = (event) => {
    const message = JSON.parse(event.data);
    if (!message.id || !pending.has(message.id)) return;
    pending.get(message.id).resolve(message.result || {});
    pending.delete(message.id);
  };
  await send("Runtime.enable");
  await send("Page.enable");

  console.log("== 注入固定数据库元数据 ==");
  await waitFor(
    `!!window.DbPanel && !!window.WorkspaceTabs && !!window.__dbPanelCtx && document.getElementById("boot-screen").classList.contains("hidden")`,
    60000,
    "应用启动"
  );

  await evaluate(`(() => {
    const original = window.__dbPanelCtx;
    const source = {
      id: "db-search-e2e",
      name: "Search MySQL",
      type: "mysql",
      activeGroups: null,
      runtime: { connected: true, serverVersion: "8.4.5" },
    };
    const databases = ["analytics", "archive_db", "billing", "customer_service"];
    const tables = {
      analytics: [
        { name: "orders", kind: "table", comment: "订单", rows: 1280 },
        { name: "order_items", kind: "table", comment: "订单明细", rows: 6400 },
        { name: "daily_revenue", kind: "view", comment: "日收入" },
      ],
      archive_db: [{ name: "orders_2024", kind: "table", comment: "历史订单", rows: 9200 }],
      billing: [{ name: "invoices", kind: "table", comment: "账单", rows: 320 }],
      customer_service: [{ name: "tickets", kind: "table", comment: "工单", rows: 86 }],
    };
    const overrides = {
      dbListSources: async () => ({ ok: true, sources: [source], drivers: [] }),
      dbConnect: async () => ({ ok: true }),
      dbListDatabases: async () => ({
        ok: true,
        data: databases.map((name) => ({ name })),
      }),
      dbListTables: async (_id, db) => ({ ok: true, tables: tables[db] || [] }),
      dbListColumns: async () => ({ ok: true, columns: [] }),
      dbSetActiveGroups: async (_id, groups) => {
        source.activeGroups = Array.isArray(groups) ? groups.slice() : null;
        return { ok: true, source };
      },
    };
    const fakeApi = { ...original.api, ...overrides };
    window.__dbSearchE2e = { source, databases, tables };
    window.DbPanel.init({ ...original, api: fakeApi });
    window.WorkspaceTabs.newDbTab();
  })()`);

  await waitFor(`!!document.querySelector('.dbt-source[data-source="db-search-e2e"]')`, 30000, "模拟数据源渲染");
  await evaluate(`document.querySelector('.dbt-source[data-source="db-search-e2e"]').click()`);
  await waitFor(`document.querySelectorAll('.dbt-node[data-kind="db"]').length === 4`, 30000, "四个库渲染");
  await evaluate(`document.querySelector('.dbt-node[data-kind="db"][data-grp="analytics"]').click()`);
  await waitFor(`!!document.querySelector('.dbt-node[data-table="orders"]')`, 30000, "表列表渲染");

  console.log("== Ctrl+F 搜索表 ==");
  const tableShortcut = await evaluate(`(() => {
    const input = document.querySelector(".dbp-tree-filter");
    input.value = "order";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    const event = new KeyboardEvent("keydown", {
      key: "f", code: "KeyF", ctrlKey: true, bubbles: true, cancelable: true,
    });
    document.dispatchEvent(event);
    return {
      defaultPrevented: event.defaultPrevented,
      focused: document.activeElement === input,
      selectionStart: input.selectionStart,
      selectionEnd: input.selectionEnd,
      length: input.value.length,
      tables: [...document.querySelectorAll('.dbt-node[data-kind="table"]')].map((node) => node.dataset.table),
    };
  })()`);
  check("Ctrl+F 阻止浏览器查找", tableShortcut.defaultPrevented, tableShortcut);
  check("Ctrl+F 聚焦表搜索", tableShortcut.focused, tableShortcut);
  check(
    "已有表搜索词被全选",
    tableShortcut.selectionStart === 0 && tableShortcut.selectionEnd === tableShortcut.length,
    tableShortcut
  );
  check(
    "表搜索即时筛选已加载对象",
    tableShortcut.tables.length === 2 && tableShortcut.tables.includes("orders") && tableShortcut.tables.includes("order_items"),
    tableShortcut.tables
  );

  await evaluate(`(() => {
    const input = document.querySelector(".dbp-tree-filter");
    input.value = "";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    document.querySelector(".dbt-scope").click();
  })()`);
  await waitFor(`!!document.querySelector(".db-scope-pop .db-scope-filter")`, 10000, "库选择器打开");

  console.log("== Ctrl+F 搜索库 ==");
  const pickerShortcut = await evaluate(`(() => {
    const input = document.querySelector(".db-scope-filter");
    const event = new KeyboardEvent("keydown", {
      key: "f", code: "KeyF", ctrlKey: true, bubbles: true, cancelable: true,
    });
    document.dispatchEvent(event);
    return {
      defaultPrevented: event.defaultPrevented,
      focused: document.activeElement === input,
      treeFocused: document.activeElement === document.querySelector(".dbp-tree-filter"),
    };
  })()`);
  check("库选择器接管 Ctrl+F", pickerShortcut.defaultPrevented && pickerShortcut.focused, pickerShortcut);
  check("快捷键未错误聚焦表搜索", !pickerShortcut.treeFocused, pickerShortcut);

  const filtered = await evaluate(`(() => {
    const input = document.querySelector(".db-scope-filter");
    input.value = "ARCHIVE";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    const rows = [...document.querySelectorAll(".db-scope-pop .db-pop-check")];
    const checks = [...document.querySelectorAll(".db-scope-pop input[data-grp-name]")];
    const panelRect = document.getElementById("db-panel").getBoundingClientRect();
    const popRect = document.querySelector(".db-scope-pop").getBoundingClientRect();
    const inputRect = input.getBoundingClientRect();
    return {
      visible: rows.filter((row) => !row.hidden).map((row) => row.querySelector("input").dataset.grpName),
      hiddenDisplay: rows.filter((row) => row.hidden).map((row) => getComputedStyle(row).display),
      checked: checks.map((check) => check.checked),
      emptyHidden: document.querySelector(".db-scope-empty").hidden,
      layout: {
        insidePanel:
          popRect.left >= panelRect.left - 1 && popRect.top >= panelRect.top - 1 &&
          popRect.right <= panelRect.right + 1 && popRect.bottom <= panelRect.bottom + 1,
        inputWidth: inputRect.width,
        inputHeight: inputRect.height,
      },
    };
  })()`);
  check("库搜索大小写不敏感且只显示匹配库", filtered.visible.length === 1 && filtered.visible[0] === "archive_db", filtered);
  check("隐藏候选遵守 hidden 全局规则", filtered.hiddenDisplay.every((display) => display === "none"), filtered.hiddenDisplay);
  check("过滤不改变库勾选状态", filtered.checked.length === 4 && filtered.checked.every(Boolean), filtered.checked);
  check("匹配结果下不显示空态", filtered.emptyHidden, filtered);
  check(
    "库搜索框与弹层完整位于数据库面板内",
    filtered.layout.insidePanel && filtered.layout.inputWidth > 160 && filtered.layout.inputHeight >= 24,
    filtered.layout
  );
  await screenshot("test/cdp-db-search-check.png");

  const noResult = await evaluate(`(() => {
    const input = document.querySelector(".db-scope-filter");
    input.value = "missing_database";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    return {
      visible: [...document.querySelectorAll(".db-scope-pop .db-pop-check")].filter((row) => !row.hidden).length,
      emptyVisible: !document.querySelector(".db-scope-empty").hidden,
      checked: [...document.querySelectorAll(".db-scope-pop input[data-grp-name]")].map((check) => check.checked),
    };
  })()`);
  check("库搜索无结果显示空态", noResult.visible === 0 && noResult.emptyVisible, noResult);
  check("无结果仍保留勾选状态", noResult.checked.every(Boolean), noResult.checked);

  console.log("== 离开数据库后恢复会话搜索 ==");
  const sessionFallback = await evaluate(`(() => {
    const sessionTab = document.querySelector('.wtab[data-id^="session:"]');
    if (!sessionTab) return { hasSessionTab: false };
    sessionTab.click();
    const event = new KeyboardEvent("keydown", {
      key: "f", code: "KeyF", ctrlKey: true, bubbles: true, cancelable: true,
    });
    document.dispatchEvent(event);
    return {
      hasSessionTab: true,
      defaultPrevented: event.defaultPrevented,
      dbHidden: document.getElementById("db-panel").classList.contains("hidden"),
      sessionFocused: document.activeElement === document.getElementById("session-filter"),
    };
  })()`);
  check(
    "非数据库标签的 Ctrl+F 恢复会话搜索",
    sessionFallback.hasSessionTab && sessionFallback.defaultPrevented &&
      sessionFallback.dbHidden && sessionFallback.sessionFocused,
    sessionFallback
  );

  console.log("== 清理隔离页面 ==");
  await evaluate(`location.reload()`);
  console.log(failures ? `\n共 ${failures} 项失败` : "\n全部通过");
  process.exit(failures ? 1 : 0);
}

main().catch((error) => {
  console.error("执行出错:", error.message || error);
  process.exit(2);
});
