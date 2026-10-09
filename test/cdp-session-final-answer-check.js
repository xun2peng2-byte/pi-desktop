"use strict";

// Run with test_run(ui=true); fixtures and screenshots stay in the isolated task directories.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { SessionHistoryStore } = require("../src/main/session-history");
const { createCdpClient } = require("./cdp-client");

async function main() {
  assert.ok(process.env.CDP_PORT && process.env.PI_TEST_ROOT && process.env.PI_TEST_ARTIFACT_DIR);
  const root = process.env.PI_TEST_ROOT;
  const { loadExtensions } = await import("../vendor/pi/dist/core/extensions/loader.js");
  const { SessionManager } = await import("../vendor/pi/dist/core/session-manager.js");
  const loaded = await loadExtensions([path.resolve("src/main/extensions/desktop-integration.ts")], root);
  assert.deepEqual(loaded.errors, []);
  loaded.runtime.getActiveTools = () => [];
  const sessionManager = SessionManager.create(root, path.join(root, "final-answer-sessions"));
  let integration;
  const ctx = { cwd: root, model: { api: "pi-virtual" }, sessionManager,
    ui: { setStatus: (key, text) => { if (key === "pi-desktop:integration") integration = JSON.parse(text); } } };
  const emit = async (type, message) => {
    for (const handler of loaded.extensions[0].handlers.get(type) || []) await handler({ type, message }, ctx);
  };
  sessionManager.appendMessage({ role: "user", content: "检查会话首次打开时的最终总结", timestamp: Date.now() - 4000 });
  sessionManager.appendMessage({ role: "assistant", content: [{ type: "text", text: "正在检查会话历史同步。" }], stopReason: "stop", timestamp: Date.now() - 3000 });
  sessionManager.appendMessage({ role: "assistant", content: [{ type: "thinking", thinking: "检查最终回答的落盘位置" }], stopReason: "stop", timestamp: Date.now() - 1000 });
  const answer = { role: "assistant", content: [{ type: "text", text: "最终总结：首次打开即可显示完整回答，无需反复切换刷新。" }],
    stopReason: "stop", timestamp: Date.now(), provider: "fixture", model: "fixture" };
  await emit("message_end", answer);
  sessionManager.appendMessage(answer);
  await emit("agent_settled");
  const file = sessionManager.getSessionFile();
  const page = await new SessionHistoryStore().readInitialPage(file, { leafId: integration.leafId });
  const { messages, ...history } = page;
  const bundle = { cwd: root, kernel: "pi", integration, messages, history, models: [], commands: [],
    state: { sessionFile: file, sessionName: "最终总结首次加载验证", isStreaming: false } };
  const targets = await (await fetch(`http://127.0.0.1:${process.env.CDP_PORT}/json`)).json();
  const target = targets.find((item) => item.type === "page" && item.url.includes("index.html"));
  assert.ok(target);
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  const { send, evaluate } = createCdpClient(socket);
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
  try {
    for (let attempt = 0; attempt < 240; attempt++) {
      if (await evaluate('typeof unresolvedFileRefs !== "undefined" && document.getElementById("boot-screen").classList.contains("hidden")')) break;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    await send("Emulation.setDeviceMetricsOverride", { width: 1200, height: 850, deviceScaleFactor: 1, mobile: false });
    await evaluate(`(() => {
      localStorage.setItem("pi-desktop.release-notes.seen-version", window.PI_RELEASE_NOTES.currentVersion);
      document.getElementById("release-notes-close")?.click();
      document.getElementById("boot-screen").classList.add("hidden");
      document.documentElement.dataset.theme = "light";
      applyConnectData(${JSON.stringify(bundle)});
    })()`);
    await new Promise((resolve) => setTimeout(resolve, 300));
    await evaluate('document.getElementById("release-notes-close")?.click()');
    const snapshot = await evaluate(`(() => {
      const final = document.querySelector("#chat .turn-final");
      const rect = final?.getBoundingClientRect();
      return { text: final?.textContent || "", hidden: final?.hidden, total: state.history.total,
        visible: !!rect && document.elementFromPoint(rect.left + 10, rect.top + 10)?.closest(".turn-final") === final,
        assistantCount: state.blocks.filter((block) => block.kind === "assistant").length };
    })()`);
    const prefix = process.env.PI_FINAL_ANSWER_BASELINE === "1" ? "session-final-answer-before" : "session-final-answer-after";
    fs.writeFileSync(path.join(process.env.PI_TEST_ARTIFACT_DIR, `${prefix}.json`), JSON.stringify(snapshot, null, 2));
    const shot = await send("Page.captureScreenshot", { format: "png" });
    fs.writeFileSync(path.join(process.env.PI_TEST_ARTIFACT_DIR, `${prefix}.png`), Buffer.from(shot.data, "base64"));
    if (process.env.PI_FINAL_ANSWER_BASELINE === "1") {
      console.log("修复前证据已保存", snapshot);
      return;
    }
    assert.match(snapshot.text, /最终总结：首次打开即可显示完整回答/);
    assert.equal(snapshot.hidden, false);
    assert.equal(snapshot.visible, true);
    assert.equal(snapshot.total, 4);
    console.log("首次加载最终回答界面验证通过", snapshot);
  } finally {
    socket.close();
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
