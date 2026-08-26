// 默认空工作区测试：须连接到独立的 PI Desktop CDP 实例。
// 验证空工作区不作为项目行展示，以及默认和项目快捷入口的新建会话链路。
"use strict";

const path = require("node:path");
const { createCdpClient } = require("./cdp-client");

const PORT = process.env.CDP_PORT || 9561;
const TEST_PROJECT = path.resolve(__dirname, "..");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let ws;
let send;
let evaluate;

let failures = 0;
function check(name, condition, details) {
  console.log(`${condition ? "PASS" : "FAIL"}  ${name}${details ? `  | ${details}` : ""}`);
  if (!condition) failures += 1;
}

async function waitFor(expression, attempts = 120) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (await evaluate(expression)) return true;
    await sleep(250);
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
    await sleep(500);
  }
  if (!target) throw new Error("找不到 CDP 页面目标");

  ws = new WebSocket(target.webSocketDebuggerUrl);

  ({ send, evaluate } = createCdpClient(ws));
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
  });
  check("应用启动完成", await waitFor("typeof state !== 'undefined' && state.bootReady === true"));
  const initial = await evaluate(`(() => {
    const items = [...document.querySelectorAll('#project-list .project-item')];
    return {
      cwd: state.emptyProjectCwd,
      emptyRow: !!document.querySelector('[data-project-kind="empty"]'),
      quickButtons: items.filter((item) => item.querySelector('.project-new-session')).length,
      projectRows: items.length,
      listed: state.projects.includes(state.emptyProjectCwd),
    };
  })()`);
  check("默认连接到空工作区且不显示空项目行", !!initial.cwd && !initial.emptyRow, JSON.stringify(initial));
  check("每个项目都有快捷新建按钮", initial.quickButtons === initial.projectRows, JSON.stringify(initial));
  check("空工作区不混入项目数据", !initial.listed, JSON.stringify(initial));

  check(
    "默认空工作区连接成功",
    await waitFor("state.connected === true && state.cwd === state.emptyProjectCwd"),
    await evaluate("state.cwd")
  );
  const emptyUi = await evaluate(`({
    status: document.getElementById('status-right').textContent,
    body: (document.querySelector('#chat .chat-empty p') || {}).textContent || '',
  })`);
  check(
    "界面隐藏内部工作目录",
    !emptyUi.status.includes(initial.cwd) && !emptyUi.body.includes(initial.cwd) && emptyUi.body.includes("不绑定项目目录"),
    JSON.stringify(emptyUi)
  );

  await evaluate(`document.getElementById('btn-new-session').click()`);
  check(
    "空项目中可新建真实会话",
    await waitFor("!state.sessionPreparing && !!state.activeFile && !state.activeFile.startsWith('ephemeral-ui-new-')"),
    await evaluate("state.activeFile")
  );
  check(
    "新会话仍绑定空项目上下文",
    await evaluate("state.connected === true && state.cwd === state.emptyProjectCwd && state.session.sessionFile === state.activeFile")
  );

  await evaluate(`(async () => {
    if (!state.projects.includes(${JSON.stringify(TEST_PROJECT)})) {
      state.projects = await window.piDesktop.addProject(${JSON.stringify(TEST_PROJECT)});
    }
    renderProjects();
  })()`);
  await waitFor(`!![...document.querySelectorAll("#project-list .project-item")]
    .find((item) => item.dataset.cwd === ${JSON.stringify(TEST_PROJECT)})?.querySelector(".project-new-session")`);
  await evaluate(`([...document.querySelectorAll("#project-list .project-item")]
    .find((item) => item.dataset.cwd === ${JSON.stringify(TEST_PROJECT)}))?.querySelector(".project-new-session")?.click()`);
  check(
    "项目快捷按钮创建当前项目会话",
    await waitFor(`state.connected === true && state.cwd === ${JSON.stringify(TEST_PROJECT)} && !state.sessionPreparing && !!state.activeFile`),
    await evaluate("({ cwd: state.cwd, file: state.activeFile })")
  );

  const projectSessionFile = await evaluate("state.activeFile");
  await evaluate(`document.getElementById("btn-new-session").click()`);
  check(
    "最近加号创建无项目会话",
    await waitFor(`state.connected === true && state.cwd === state.emptyProjectCwd && !state.sessionPreparing &&
      !!state.activeFile && state.activeFile !== ${JSON.stringify(projectSessionFile)}`),
    await evaluate("({ cwd: state.cwd, emptyProjectCwd: state.emptyProjectCwd, file: state.activeFile })")
  );

  console.log(failures ? `\n${failures} 项失败` : "\n全部通过");
  process.exit(failures ? 1 : 0);
}

main().catch((error) => {
  console.error("测试异常:", error.message);
  process.exit(1);
});
