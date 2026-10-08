"use strict";

// Run via test_run(ui=true); all output stays in the per-task artifact directory.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { createCdpClient } = require("./cdp-client");

async function main() {
  assert.ok(process.env.CDP_PORT && process.env.PI_TEST_ROOT && process.env.PI_TEST_ARTIFACT_DIR);
  const targets = await (await fetch(`http://127.0.0.1:${process.env.CDP_PORT}/json`)).json();
  const target = targets.find((item) => item.type === "page" && item.url.includes("index.html"));
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  const { send, evaluate } = createCdpClient(socket);
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
  try {
    for (let attempt = 0; attempt < 240; attempt++) {
      if (await evaluate('typeof unresolvedFileRefs !== "undefined" && document.getElementById("boot-screen").classList.contains("hidden")')) break;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    await send("Emulation.setDeviceMetricsOverride", { width: 1100, height: 800, deviceScaleFactor: 1, mobile: false });
    await evaluate(`(() => {
      document.getElementById("boot-screen").classList.add("hidden");
      localStorage.setItem("pi-desktop.release-notes.seen-version", window.PI_RELEASE_NOTES.currentVersion);
      document.getElementById("release-notes-close")?.click();
      state.cwd = ${JSON.stringify(process.env.PI_TEST_ROOT)};
      state.activeFile = "activity-fixture.jsonl";
      clearChat();
      handleEvent({ type: "agent_start" });
      handleEvent({ type: "message_start", message: { role: "user", content: [{ type: "text", text: "构建安装包并运行测试" }], timestamp: Date.now() } });
      handleEvent({ type: "tool_execution_start", toolCallId: "build", toolName: "bash", args: { command: "pnpm pack --installer" } });
      state.toolBlocks.get("build").startedAt = Date.now() - 65000;
      state.toolBlocks.get("build").lastActivityAt = Date.now() - 23000;
      state.runLastActivityAt = Date.now() - 23000;
      updateRunIndicator();
    })()`);
    const inspect = `(() => {
      const el = document.getElementById("streaming-indicator");
      const rect = el.getBoundingClientRect();
      return { text: el.textContent, hidden: el.classList.contains("hidden"),
        aboveInput: rect.bottom <= document.getElementById("input").getBoundingClientRect().top,
        fits: rect.left >= document.getElementById("chat").getBoundingClientRect().left && rect.right <= innerWidth && rect.bottom <= innerHeight,
        fullWidth: Math.abs(rect.width - document.getElementById("composer").getBoundingClientRect().width) < 2,
        unobscured: document.elementFromPoint(rect.left + 20, rect.top + 20)?.closest("#streaming-indicator") === el,
        toolRows: document.querySelectorAll(".tool-card").length };
    })()`;
    const baseline = process.env.PI_ACTIVITY_BASELINE === "1";
    const snapshot = await evaluate(inspect);
    const prefix = baseline ? "task-activity-before" : "task-activity-waiting";
    fs.writeFileSync(path.join(process.env.PI_TEST_ARTIFACT_DIR, `${prefix}.json`), JSON.stringify(snapshot, null, 2));
    const shot = await send("Page.captureScreenshot", { format: "png" });
    fs.writeFileSync(path.join(process.env.PI_TEST_ARTIFACT_DIR, `${prefix}.png`), Buffer.from(shot.data, "base64"));
    if (baseline) { console.log("Baseline evidence saved", snapshot); return; }
    assert.match(snapshot.text, /等待工具结果/);
    assert.match(snapshot.text, /pnpm pack --installer/);
    assert.match(snapshot.text, /暂无新输出/);
    assert.ok(snapshot.aboveInput && snapshot.fits && snapshot.fullWidth && snapshot.unobscured && !snapshot.hidden);

    await evaluate(`handleEvent({ type: "tool_execution_start", toolCallId: "test", toolName: "test_run", args: { command: "node --test" } }); updateRunIndicator()`);
    assert.match((await evaluate(inspect)).text, /2 项操作/);
    await evaluate(`handleEvent({ type: "tool_execution_end", toolCallId: "test", toolName: "test_run", result: { content: [], details: {} } }); updateRunIndicator()`);
    assert.match((await evaluate(inspect)).text, /pnpm pack --installer/);
    await evaluate(`handleEvent({ type: "tool_execution_update", toolCallId: "build", toolName: "bash", partialResult: { content: [{ type: "text", text: "packing" }] } }); updateRunIndicator()`);
    assert.doesNotMatch((await evaluate(inspect)).text, /暂无新输出/);
    await evaluate(`handleEvent({ type: "tool_execution_end", toolCallId: "build", toolName: "bash", result: { content: [], details: {} } }); updateRunIndicator()`);
    assert.doesNotMatch((await evaluate(inspect)).text, /pnpm pack --installer/);
    await evaluate('setStreaming(false); setRunPhase(null); finalizeRunStats({})');
    assert.equal((await evaluate(inspect)).hidden, true);

    await evaluate(`handleExtensionUi({ method: "setStatus", statusKey: "pi-desktop:test-jobs", statusText: JSON.stringify([{ jobId: "job", status: "running", command: "node --test <unsafe>", startedAt: Date.now() - 42000 }]) })`);
    const background = await evaluate(inspect);
    assert.match(background.text, /后台测试运行中/);
    assert.match(background.text, /node --test <unsafe>/);
    assert.equal(background.hidden, false);
    assert.equal(await evaluate('!!document.querySelector("#streaming-indicator unsafe")'), false);
    const t1 = background.text;
    await new Promise((resolve) => setTimeout(resolve, 1200));
    assert.notEqual((await evaluate(inspect)).text, t1);
    await send("Emulation.setDeviceMetricsOverride", { width: 620, height: 760, deviceScaleFactor: 1, mobile: false });
    await evaluate('document.documentElement.dataset.theme = "light"; setSidebarCollapsed(true, false)');
    await new Promise((resolve) => setTimeout(resolve, 250));
    const narrow = await evaluate(inspect);
    assert.ok(narrow.fits && narrow.fullWidth && narrow.unobscured);
    const narrowShot = await send("Page.captureScreenshot", { format: "png" });
    fs.writeFileSync(path.join(process.env.PI_TEST_ARTIFACT_DIR, "task-activity-narrow.png"), Buffer.from(narrowShot.data, "base64"));
    await evaluate('applyBackgroundTasks([])');
    assert.equal((await evaluate(inspect)).hidden, true);
    await evaluate(`(() => {
      handleEvent({ type: "message_start", message: { role: "user", content: "检查任务完成后的面板", timestamp: Date.now() } });
      state.todoCollapsed = false;
      const tasks = [1, 2, 3].map((id) => ({ id, subject: "任务 " + id, status: id === 3 ? "in_progress" : "completed" }));
      handleEvent({ type: "tool_execution_start", toolCallId: "todo-partial", toolName: "todo_batch", args: { action: "update", id: 3, status: "in_progress" } });
      handleEvent({ type: "tool_execution_end", toolCallId: "todo-partial", toolName: "todo_batch", result: { content: [], details: { tasks, nextId: 4 } } });
    })()`);
    assert.equal(await evaluate('els.todoPanel.classList.contains("hidden")'), false);
    assert.equal(await evaluate('els.todoPanel.querySelector(".todo-progress").textContent'), "2/3");
    await evaluate(`(() => {
      const tasks = state.todo.tasks.map((task) => ({ ...task, status: "completed" }));
      handleEvent({ type: "tool_execution_start", toolCallId: "todo-complete", toolName: "todo_batch", args: { action: "update", id: 3, status: "completed" } });
      handleEvent({ type: "tool_execution_end", toolCallId: "todo-complete", toolName: "todo_batch", result: { content: [], details: { tasks, nextId: 4 } } });
    })()`);
    const todoSnapshot = await evaluate(`({ hidden: els.todoPanel.classList.contains("hidden"), children: els.todoPanel.childElementCount,
      tasks: state.todo.tasks.length, historyProgress: state.currentActivityGroup.el.querySelector(".activity-todo-meta").textContent })`);
    const todoBaseline = process.env.PI_TODO_BASELINE === "1";
    const todoPrefix = todoBaseline ? "todo-complete-before" : "todo-complete-after";
    fs.writeFileSync(path.join(process.env.PI_TEST_ARTIFACT_DIR, `${todoPrefix}.json`), JSON.stringify(todoSnapshot, null, 2));
    const todoShot = await send("Page.captureScreenshot", { format: "png" });
    fs.writeFileSync(path.join(process.env.PI_TEST_ARTIFACT_DIR, `${todoPrefix}.png`), Buffer.from(todoShot.data, "base64"));
    if (todoBaseline) { console.log("Completed todo baseline saved", todoSnapshot); return; }
    assert.equal(todoSnapshot.hidden, true);
    assert.equal(todoSnapshot.children, 0);
    assert.equal(todoSnapshot.tasks, 3);
    assert.equal(todoSnapshot.historyProgress, "任务 3/3");
    await evaluate(`(() => {
      window.__completedTodoDetails = state.todo;
      replayTodoFromMessages([{ role: "toolResult", toolName: "todo_batch", details: window.__completedTodoDetails }], { reset: true });
    })()`);
    assert.equal(await evaluate('els.todoPanel.classList.contains("hidden")'), true);
    await evaluate('applyTodoDetails({ nextId: 4, tasks: state.todo.tasks.map((task) => ({ ...task, status: task.id === 3 ? "pending" : "completed" })) })');
    assert.equal(await evaluate('els.todoPanel.classList.contains("hidden")'), false);
    await evaluate('applyTodoDetails(window.__completedTodoDetails); delete window.__completedTodoDetails');
    await evaluate(`(() => {
      setStreaming(true);
      buildBlocksFromMessages([
        { role: "user", content: "恢复运行中的会话", timestamp: Date.now() - 60000 },
        { role: "assistant", content: [{ type: "toolCall", id: "restored", name: "bash", arguments: { command: "pnpm pack --restored" } }], timestamp: Date.now() - 45000 }
      ], { isStreaming: true });
      rebuildChat();
      updateRunIndicator();
    })()`);
    assert.match((await evaluate(inspect)).text, /pnpm pack --restored/);
    await evaluate('state.connected = true; handleEvent({ type: "__rpc_exit__", code: 1 })');
    assert.equal((await evaluate(inspect)).hidden, true);
    console.log("Task activity UI checks passed");
  } finally {
    socket.close();
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
