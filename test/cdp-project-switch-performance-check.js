// 项目切换性能与竞态回归：
//   1) 冷项目点击后一帧内完成本地导航，聊天区不出现全屏 loading 遮罩
//   2) 已访问项目切回命中频道/首屏缓存
//   3) 冷项目启动途中立刻切回，迟到响应不能覆盖最后选择
// 前置：独立实例！detached 启动：
//   node tools/start.js --remote-debugging-port=9666 --user-data-dir=C:/tmp/project-switch-e2e
"use strict";

const PORT = Number(process.env.CDP_PORT || 9666);
const PROJECT_A = process.env.PROJECT_SWITCH_A || "E:\\pycharmProjects\\pi_service";
const PROJECT_B = process.env.PROJECT_SWITCH_B || "E:\\pycharmProjects\\pi-config";
const PROJECT_C = process.env.PROJECT_SWITCH_C || "E:\\pycharmProjects\\death_service";
const PROJECT_D = process.env.PROJECT_SWITCH_D || "E:\\pycharmProjects\\Web_Cloud_Smart_Healthcare";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let socket;
let messageId = 0;
let failures = 0;
const pending = new Map();

function check(name, condition, details) {
  if (condition) console.log(`  PASS ${name}`);
  else {
    failures += 1;
    console.log(`  FAIL ${name}${details == null ? "" : `: ${JSON.stringify(details).slice(0, 500)}`}`);
  }
}

function send(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = ++messageId;
    pending.set(id, { resolve, reject });
    socket.send(JSON.stringify({ id, method, params }));
  });
}

async function evaluate(expression) {
  const response = await send("Runtime.evaluate", {
    expression,
    returnByValue: true,
    awaitPromise: true,
  });
  if (response.exceptionDetails) {
    throw new Error(`${JSON.stringify(response.exceptionDetails).slice(0, 800)}\nExpression: ${expression.slice(0, 400)}`);
  }
  return response.result ? response.result.value : undefined;
}

async function waitFor(expression, timeoutMs = 30000, label = expression) {
  const started = Date.now();
  while (Date.now() - started <= timeoutMs) {
    if (await evaluate(expression)) return;
    await sleep(50);
  }
  throw new Error(`waitFor timeout: ${label}`);
}

function projectItemExpression(cwd) {
  return `[...document.querySelectorAll("#project-list .project-item")].find((item) => {
    const name = item.querySelector(".project-name");
    return name && name.title === ${JSON.stringify(cwd)};
  })`;
}

async function addProjects() {
  await evaluate(`(async () => {
    for (const cwd of ${JSON.stringify([PROJECT_A, PROJECT_B, PROJECT_C, PROJECT_D])}) {
      if (!state.projects.includes(cwd)) state.projects = await window.piDesktop.addProject(cwd);
    }
    renderProjects();
  })()`);
  await waitFor(`${projectItemExpression(PROJECT_A)} && ${projectItemExpression(PROJECT_B)} && ${projectItemExpression(PROJECT_C)} && ${projectItemExpression(PROJECT_D)}`);
}

async function clickAndWait(cwd) {
  const started = Date.now();
  const immediate = await evaluate(`(() => {
    const item = ${projectItemExpression(cwd)};
    if (!item) throw new Error("project item missing");
    const clickedAt = performance.now();
    item.click();
    return {
      cwd: state.cwd,
      active: (document.querySelector(".project-item.active .project-name") || {}).title || null,
      overlayHidden: document.getElementById("chat-loading").classList.contains("hidden"),
      pendingProject: (document.querySelector("#chat .chat-empty h2") || {}).textContent || null,
      inputReady: !document.getElementById("input").readOnly && !document.getElementById("input").disabled,
      elapsedMs: performance.now() - clickedAt,
    };
  })()`);
  // 在 Node 侧轮询；后台 Electron 会把渲染进程 setTimeout 钳制到约 1 秒，不能用于性能计时。
  await waitFor(
    `state.cwd === ${JSON.stringify(cwd)} && state.connected && !state.projectConnecting`,
    15000,
    `project ready: ${cwd}`
  );
  const finalState = await evaluate(`({
    finalCwd: state.cwd,
    connected: state.connected,
    connecting: state.projectConnecting,
  })`);
  return { immediate, totalMs: Date.now() - started, ...finalState };
}

async function main() {
  const response = await fetch(`http://127.0.0.1:${PORT}/json`);
  const targets = await response.json();
  const target = targets.find((item) => item.type === "page" && item.url.includes("index.html"));
  if (!target) throw new Error("index.html target not found");

  socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onerror = reject;
  });
  socket.onmessage = (event) => {
    const message = JSON.parse(event.data);
    if (!message.id || !pending.has(message.id)) return;
    const request = pending.get(message.id);
    pending.delete(message.id);
    message.error ? request.reject(new Error(message.error.message)) : request.resolve(message.result);
  };
  await send("Runtime.enable");
  await waitFor(`document.getElementById("boot-screen").classList.contains("hidden")`, 60000, "application boot");
  await addProjects();

  await evaluate(`(() => {
    window.__projectSwitchOverlayShown = false;
    const loading = document.getElementById("chat-loading");
    window.__projectSwitchObserver = new MutationObserver(() => {
      if (!loading.classList.contains("hidden")) window.__projectSwitchOverlayShown = true;
    });
    window.__projectSwitchObserver.observe(loading, { attributes: true, attributeFilter: ["class"] });
  })()`);

  console.log("== Cold project navigation ==");
  const coldA = await clickAndWait(PROJECT_A);
  check("project highlight changes synchronously", coldA.immediate.cwd === PROJECT_A && coldA.immediate.active === PROJECT_A, coldA);
  check("chat loading overlay stays hidden on click", coldA.immediate.overlayHidden, coldA);
  check("cold project frontend appears synchronously", coldA.immediate.pendingProject === PROJECT_A.split(/[\\/]/).pop() && coldA.immediate.inputReady, coldA);
  check("cold project eventually connects", coldA.connected && !coldA.connecting && coldA.finalCwd === PROJECT_A, coldA);
  console.log(`  cold A: ${Math.round(coldA.totalMs)}ms`);

  const coldB = await clickAndWait(PROJECT_B);
  check("second cold project connects", coldB.connected && coldB.finalCwd === PROJECT_B, coldB);
  console.log(`  cold B: ${Math.round(coldB.totalMs)}ms`);

  console.log("== Warm project round trip ==");
  const warmA = await clickAndWait(PROJECT_A);
  const warmB = await clickAndWait(PROJECT_B);
  check("warm A switch is under 500ms", warmA.connected && warmA.totalMs < 500, warmA);
  check("warm B switch is under 500ms", warmB.connected && warmB.totalMs < 500, warmB);
  console.log(`  warm A/B: ${Math.round(warmA.totalMs)}ms / ${Math.round(warmB.totalMs)}ms`);

  console.log("== Hover preparation ==");
  await evaluate(`(() => {
    const item = ${projectItemExpression(PROJECT_C)};
    item.dispatchEvent(new PointerEvent("pointerenter"));
  })()`);
  // pointerenter 的 80ms 防抖在后台窗口会被 Chromium 节流到约 1 秒。
  await sleep(3800);
  const preparedC = await clickAndWait(PROJECT_C);
  check("hovered cold project is ready before click", preparedC.connected && preparedC.totalMs < 500, preparedC);
  console.log(`  prepared C: ${Math.round(preparedC.totalMs)}ms`);

  console.log("== Rapid switch race ==");
  await evaluate(`(${projectItemExpression(PROJECT_D)}).click()`);
  await sleep(25);
  await evaluate(`(${projectItemExpression(PROJECT_A)}).click()`);
  await waitFor(`state.cwd === ${JSON.stringify(PROJECT_A)} && state.connected && !state.projectConnecting`, 15000, "latest project ready");
  await sleep(2500); // let the stale cold start finish and attempt to return
  const race = await evaluate(`({
    cwd: state.cwd,
    active: (document.querySelector(".project-item.active .project-name") || {}).title || null,
    connected: state.connected,
    connecting: state.projectConnecting,
    overlayShown: window.__projectSwitchOverlayShown,
    status: document.getElementById("status-text").textContent,
  })`);
  check("late response cannot override the latest project", race.cwd === PROJECT_A && race.active === PROJECT_A && race.connected && !race.connecting, race);
  check("project switches never show the full chat overlay", race.overlayShown === false, race);
  check("project preparation status is cleared", !race.status.includes("正在准备项目"), race);

  console.log(failures ? `\n${failures} checks failed` : "\nAll project switch checks passed");
  process.exitCode = failures ? 1 : 0;
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 2;
  })
  .finally(() => {
    if (socket) socket.close();
  });
