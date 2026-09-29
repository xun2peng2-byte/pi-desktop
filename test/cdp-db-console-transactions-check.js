"use strict";

// 使用 test_run({ ui: true }) 的独立 Electron 实例与 PI_TEST_ROOT。
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { createCdpClient } = require("./cdp-client");

async function main() {
  assert.ok(process.env.PI_TEST_ROOT && process.env.CDP_PORT, "需要隔离的 test_run UI 环境");
  const file = path.join(process.env.PI_TEST_ROOT, "console.sqlite");
  const conn = new DatabaseSync(file);
  conn.exec("CREATE TABLE entries (id INTEGER PRIMARY KEY)");
  conn.close();
  const targets = await fetch(`http://127.0.0.1:${process.env.CDP_PORT}/json`).then((response) => response.json());
  const page = targets.find((target) => target.type === "page" && target.url.includes("index.html"));
  assert.ok(page, "找不到桌面页面");
  const socket = new WebSocket(page.webSocketDebuggerUrl);
  const { send, evaluate } = createCdpClient(socket);
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
  try {
    await send("Runtime.enable");
    const wait = async (expression, title) => {
      const until = Date.now() + 15000;
      while (!await evaluate(expression)) {
        if (Date.now() > until) throw new Error(`等待超时：${title}`);
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    };
    await wait(`document.getElementById("boot-screen").classList.contains("hidden")`, "桌面启动");
    const source = await evaluate(`window.piDesktop.dbSaveSource({ name: "tx-ui-check", type: "sqlite", filePath: ${JSON.stringify(file)} })`);
    assert.equal(source.ok, true, source.error);
    const id = source.source.id;
    await evaluate(`WorkspaceTabs.togglePanel("db")`);
    await wait(`!!document.querySelector('.dbt-node[data-source="${id}"]')`, "数据源出现在工作台");
    await evaluate(`document.querySelector('.dbt-node[data-source="${id}"]').click(); document.querySelector('[data-action="new-console"]').click()`);
    await wait(`!!document.querySelector('.dbc [data-caction="tx-begin"]')`, "SQL 控制台");
    const count = async () => {
      const result = await evaluate(`window.piDesktop.dbQuery(${JSON.stringify(id)}, "SELECT count(*) AS n FROM entries")`);
      assert.equal(result.ok, true, result.error);
      return result.rows[0].n;
    };
    const begin = async () => {
      await evaluate(`document.querySelector('[data-caction="tx-begin"]').click()`);
      await wait(`!document.querySelector('[data-caction="tx-commit"]').disabled`, "事务开始");
      assert.match(await evaluate(`document.querySelector(".dbc-tx-status").textContent`), /未提交/);
    };
    const insert = async (value) => {
      await evaluate(`(() => {
        const editor = document.querySelector(".dbc-input");
        editor.value = "INSERT INTO entries VALUES (${value})";
        editor.dispatchEvent(new Event("input", { bubbles: true }));
        document.querySelector('[data-caction="run-all"]').click();
      })()`);
      await wait(`!!document.querySelector(".dbr-tab") && !document.querySelector(".dbc").classList.contains("running")`, "插入结果");
    };
    await begin();
    await insert(1);
    assert.equal(await count(), 0, "未提交修改不能从连接池看到");
    await evaluate(`document.querySelector('[data-caction="tx-commit"]').click()`);
    await wait(`document.querySelector('[data-caction="tx-commit"]').disabled`, "事务提交");
    assert.equal(await count(), 1);
    await begin();
    await insert(2);
    await evaluate(`document.querySelector('[data-caction="tx-rollback"]').click()`);
    await wait(`document.querySelector('[data-caction="tx-rollback"]').disabled`, "事务回滚");
    assert.equal(await count(), 1);
    await begin();
    await insert(3);
    await evaluate(`document.querySelector(".dbp-tab-close").click()`);
    await wait(`!document.getElementById("app-modal-overlay").classList.contains("hidden")`, "关闭未提交控制台的提醒");
    await evaluate(`document.querySelector("#app-modal .modal-buttons .btn").click()`);
    assert.equal(await count(), 1);
    assert.equal(await evaluate(`document.querySelector('[data-caction="tx-commit"]').disabled`), false);
    await evaluate(`document.querySelector(".dbp-tab-close").click()`);
    await wait(`!document.getElementById("app-modal-overlay").classList.contains("hidden")`, "确认回滚并关闭");
    await evaluate(`document.querySelector("#app-modal .modal-buttons .btn-stop").click()`);
    await wait(`!document.querySelector(".dbc")`, "关闭控制台并回滚");
    assert.equal(await count(), 1);
    await evaluate(`document.querySelector('[data-action="new-console"]').click()`);
    await wait(`!!document.querySelector(".dbc")`, "重新打开 SQL 控制台");
    await begin();
    await insert(4);
    await evaluate(`WorkspaceTabs.togglePanel("db")`);
    await wait(`!document.getElementById("app-modal-overlay").classList.contains("hidden")`, "关闭数据库工作区的提醒");
    await evaluate(`document.querySelector("#app-modal .modal-buttons .btn").click()`);
    assert.equal(await evaluate(`document.getElementById("db-panel").classList.contains("hidden")`), false);
    await evaluate(`WorkspaceTabs.togglePanel("db")`);
    await wait(`!document.getElementById("app-modal-overlay").classList.contains("hidden")`, "确认关闭数据库工作区");
    await evaluate(`document.querySelector("#app-modal .modal-buttons .btn-stop").click()`);
    await wait(`document.getElementById("db-panel").classList.contains("hidden")`, "回滚并关闭数据库工作区");
    assert.equal(await count(), 1);
    console.log("SQL 控制台 UI：独占连接、未提交隔离、提交与回滚均通过");
  } finally { socket.close(); }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
