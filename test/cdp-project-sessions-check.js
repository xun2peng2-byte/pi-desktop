// 验证项目列表：空工作区不占项目行，点击项目会展开其会话子列表。
"use strict";

const { createCdpClient } = require("./cdp-client");

const PORT = process.env.CDP_PORT || 9556;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let ws;
let evaluate;
let failures = 0;

function check(name, condition, details) {
  console.log(`${condition ? "PASS" : "FAIL"}  ${name}${details ? `  | ${details}` : ""}`);
  if (!condition) failures += 1;
}

async function waitFor(expression, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await evaluate(expression)) return true;
    await sleep(100);
  }
  return false;
}

async function main() {
  let target;
  for (let attempt = 0; attempt < 60; attempt += 1) {
    try {
      const response = await fetch(`http://127.0.0.1:${PORT}/json`);
      target = (await response.json()).find((item) => item.type === "page" && item.url.includes("index.html"));
      if (target) break;
    } catch {}
    await sleep(250);
  }
  if (!target) throw new Error("找不到 CDP 页面目标");

  ws = new WebSocket(target.webSocketDebuggerUrl);
  ({ evaluate } = createCdpClient(ws));
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
  });

  check("项目列表已渲染", await waitFor("document.querySelectorAll('#project-list .project-item').length > 0"));
  const order = await evaluate(`(() => {
    const items = [...document.querySelectorAll("#project-list .project-item")];
    return {
      names: items.map((item) => item.querySelector(".project-name")?.textContent || ""),
      emptyRows: items.filter((item) => item.dataset.projectKind === "empty").length,
      quickButtons: items.filter((item) => item.querySelector(".project-new-session")).length,
    };
  })()`);
  check("项目列表不显示空项目行", order.emptyRows === 0, JSON.stringify(order));
  check("每个项目都有快捷新建按钮", order.quickButtons === order.names.length, JSON.stringify(order));

  const project = await evaluate(`document.querySelector("#project-list .project-item")?.dataset.cwd || ""`);
  if (project) {
    await evaluate(`document.querySelector('#project-list .project-item[data-cwd=' + JSON.stringify(${JSON.stringify(project)}) + ']')?.click()`);
    const expanded = await waitFor(`(() => {
      const item = [...document.querySelectorAll("#project-list .project-item")]
        .find((candidate) => candidate.dataset.cwd === ${JSON.stringify(project)});
      return !!(item && item.dataset.expanded === "true");
    })()`);
    check("点击项目后进入展开状态", expanded);
    check(
      "展开项目包含对应会话子列表",
      await evaluate(`!!document.querySelector('#project-list .project-sessions[data-cwd=' + JSON.stringify(${JSON.stringify(project)}) + ']')`)
    );
  }

  ws.close();
  console.log(failures ? `\n${failures} 项失败` : "\n全部通过");
  process.exit(failures ? 1 : 0);
}

main().catch((error) => {
  console.error("测试异常:", error.message);
  process.exit(2);
});
