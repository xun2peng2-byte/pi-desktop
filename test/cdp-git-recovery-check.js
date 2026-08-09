// Git 提交失败交给 AI 的隔离实例验证：
//   1) 真实 GitPanelOps 提交失败路径打开带「AI 处理并推送」的错误详情；
//   2) ANSI 控制符不会污染错误详情，恢复提示包含修复、重新提交和推送约束；
//   3) startAgentTask 创建新会话并自动发送任务，运行状态实时出现。
// 仅用于独立实例，不得连接用户正在运行的窗口：
//   node tools/start.js --remote-debugging-port=9666 --user-data-dir=C:/tmp/git-recovery-e2e
"use strict";

const PORT = process.env.CDP_PORT || 9666;
const fs = require("node:fs");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let socket;
let messageId = 0;
let failures = 0;
const pending = new Map();

function check(name, condition, detail) {
  if (condition) console.log(`  OK ${name}`);
  else {
    failures += 1;
    console.log(`  FAIL ${name}${detail ? `: ${JSON.stringify(detail).slice(0, 500)}` : ""}`);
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
  const response = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
  if (response.exceptionDetails) throw new Error(JSON.stringify(response.exceptionDetails).slice(0, 1200));
  return response.result ? response.result.value : undefined;
}

async function waitFor(expression, timeoutMs = 15000, label = expression) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    try {
      if (await evaluate(expression)) return;
    } catch {
      // Renderer navigation can briefly invalidate an evaluation context.
    }
    await sleep(200);
  }
  throw new Error(`waitFor timeout: ${label}`);
}

async function main() {
  const targets = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json();
  const target = targets.find((item) => item.type === "page" && item.url.includes("index.html"));
  if (!target) throw new Error("PI Desktop page target not found");
  socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
  socket.onmessage = (event) => {
    const message = JSON.parse(event.data);
    const request = pending.get(message.id);
    if (!request) return;
    pending.delete(message.id);
    request.resolve(message.result || {});
  };
  await send("Page.enable");
  await waitFor(
    `document.getElementById("boot-screen")?.classList.contains("hidden")`,
    60000,
    "application boot"
  );

  console.log("[1] Commit failure action and prompt");
  const failureState = await evaluate(`(async () => {
    await GitPanel.load();
    window.__gitRecoveryE2e = { agentTask: null };
    const ui = GitPanel._ui;
    const original = {
      msgEl: ui.msgEl,
      checkedPaths: ui.checkedPaths,
      updateCommitControls: ui.updateCommitControls,
    };
    ui.msgEl = () => ({ value: "feat: attempted commit", focus() {} });
    ui.checkedPaths = () => ["src/feature.js"];
    ui.updateCommitControls = () => {};
    const testContext = {
      state,
      api: {
        gitProjCommit: async () => ({
          ok: false,
          error: "pre-commit hook failed",
          detail: "lint-js passed\\n\\u001b[31mlint-vue failed\\u001b[0m",
        }),
      },
      toast() {},
      showErrorToast(title, detail, actions) {
        window.__gitRecoveryE2e.title = title;
        window.__gitRecoveryE2e.detail = detail;
        showErrorDetail(title, detail, actions);
      },
      async startAgentTask(payload) {
        window.__gitRecoveryE2e.agentTask = payload;
        return true;
      },
    };
    try {
      await GitPanelOps.doCommit(
        testContext,
        { cwd: state.cwd, committing: false, generating: false, amend: false },
        () => {}
      );
    } finally {
      Object.assign(ui, original);
    }
    const modal = document.getElementById("app-modal");
    return {
      title: window.__gitRecoveryE2e.title,
      detail: window.__gitRecoveryE2e.detail,
      buttons: [...modal.querySelectorAll("button")].map((button) => button.textContent),
      visible: !document.getElementById("app-modal-overlay").classList.contains("hidden"),
      overflow: modal.scrollWidth > modal.clientWidth + 1,
    };
  })()`);
  check("error detail is visible", failureState.visible, failureState);
  check("AI recovery button is present", failureState.buttons.includes("AI 处理并推送"), failureState.buttons);
  check("ANSI sequences are removed", failureState.detail === "lint-js passed\nlint-vue failed", failureState.detail);
  check("modal has no horizontal overflow", !failureState.overflow, failureState);

  const modalShot = await send("Page.captureScreenshot", { format: "png" });
  fs.writeFileSync("git-recovery-modal-check.png", Buffer.from(modalShot.data, "base64"));
  await evaluate(`[...document.querySelectorAll("#app-modal button")].find((button) => button.textContent === "AI 处理并推送").click()`);
  await waitFor(`!!window.__gitRecoveryE2e.agentTask`, 5000, "recovery action");
  const captured = await evaluate(`({
    cwd: window.__gitRecoveryE2e.agentTask.cwd,
    prompt: window.__gitRecoveryE2e.agentTask.prompt,
    modalClosed: document.getElementById("app-modal-overlay").classList.contains("hidden"),
  })`);
  check("action targets the failed repository", captured.cwd === await evaluate(`state.cwd`), captured.cwd);
  check("action closes the error modal after dispatch", captured.modalClosed, captured);
  check("prompt requires a fresh commit message", captured.prompt.includes("重新编写准确的提交信息"));
  check("prompt requires push", captured.prompt.includes("git push"));
  check("prompt forbids hook bypass", captured.prompt.includes("不得使用 --no-verify"));

  console.log("[2] Real task session dispatch");
  const marker = `PI_GIT_RECOVERY_E2E_${Date.now()}`;
  const beforeFile = await evaluate(`state.activeFile`);
  await evaluate(`startAgentTask({
    cwd: state.cwd,
    prompt: ${JSON.stringify(`这是隔离 E2E 验证。不要调用任何工具，只回复 ${marker}`)},
  })`);
  await waitFor(
    `[...document.querySelectorAll(".msg-user-line .user-text")].some((element) => element.textContent.includes(${JSON.stringify(marker)}))`,
    15000,
    "automatic user message"
  );
  const dispatched = await evaluate(`({
    activeFile: state.activeFile,
    streaming: state.isStreaming,
    running: state.runningSessions.has(state.activeFile),
    activeTab: document.querySelector("#wtabs .wtab.active")?.dataset.id || "",
  })`);
  check("a new session is active", dispatched.activeFile && dispatched.activeFile !== beforeFile, dispatched);
  check("the new session tab is active", dispatched.activeTab === "session:" + dispatched.activeFile, dispatched);
  check("running state appears immediately", dispatched.streaming || dispatched.running, dispatched);

  await evaluate(`window.piDesktop.command({ type: "abort" })`);
  await waitFor(`!state.isStreaming && !state.runningSessions.has(state.activeFile)`, 30000, "agent settles after abort");
  check("agent run is fully settled", await evaluate(`!state.isStreaming && !state.runningSessions.has(state.activeFile)`));

  const sessionShot = await send("Page.captureScreenshot", { format: "png" });
  fs.writeFileSync("git-recovery-session-check.png", Buffer.from(sessionShot.data, "base64"));
  console.log(failures ? `\n${failures} checks failed` : "\nAll checks passed");
  socket.close();
  process.exit(failures ? 1 : 0);
}

main().catch((error) => {
  console.error("FATAL:", error.message);
  if (socket) socket.close();
  process.exit(1);
});
