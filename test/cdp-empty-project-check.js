// 空项目对话测试：须连接到独立的 PI Desktop CDP 实例。
// 验证固定入口、项目数据隔离，以及空项目中新建会话的完整 RPC 链路。
"use strict";

const PORT = process.env.CDP_PORT || 9561;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let ws;
let messageId = 0;
const pending = new Map();

function send(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = ++messageId;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
}

async function evaluate(expression) {
  const response = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
  if (response.exceptionDetails) throw new Error(JSON.stringify(response.exceptionDetails).slice(0, 800));
  return response.result ? response.result.value : undefined;
}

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

  check("应用启动完成", await waitFor("state.bootReady === true"));
  const initial = await evaluate(`(() => {
    const item = document.querySelector('[data-project-kind="empty"]');
    return {
      cwd: state.emptyProjectCwd,
      label: item && item.querySelector('.project-name').textContent,
      removable: !!(item && item.querySelector('.project-del')),
      listed: state.projects.includes(state.emptyProjectCwd),
    };
  })()`);
  check("侧栏显示固定空项目入口", !!initial.cwd && initial.label === "空项目", JSON.stringify(initial));
  check("空项目不可移除且不混入项目数据", !initial.removable && !initial.listed, JSON.stringify(initial));

  await evaluate(`document.querySelector('[data-project-kind="empty"]').click()`);
  check(
    "空项目工作区连接成功",
    await waitFor("state.connected === true && state.cwd === state.emptyProjectCwd"),
    await evaluate("state.cwd")
  );
  const emptyUi = await evaluate(`({
    status: document.getElementById('status-right').textContent,
    body: (document.querySelector('#chat .chat-empty p') || {}).textContent || '',
  })`);
  check("界面隐藏内部工作目录", emptyUi.status.startsWith("空项目  ·") && emptyUi.body.includes("不绑定项目目录"), JSON.stringify(emptyUi));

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

  console.log(failures ? `\n${failures} 项失败` : "\n全部通过");
  process.exit(failures ? 1 : 0);
}

main().catch((error) => {
  console.error("测试异常:", error.message);
  process.exit(1);
});
