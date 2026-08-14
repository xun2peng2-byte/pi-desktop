"use strict";
// E2E 冒烟：渲染进程健康 + 空会话关闭后清理（用户主动关闭标签 = 放弃）。
const { createCdpClient } = require("./cdp-client");

const PORT = process.env.CDP_PORT || 9556;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let failures = 0;

function check(name, condition, detail) {
  if (condition) console.log(`  PASS ${name}`);
  else {
    failures++;
    console.log(`  FAIL ${name}${detail !== undefined ? `: ${JSON.stringify(detail)}` : ""}`);
  }
}

async function main() {
  const response = await fetch(`http://127.0.0.1:${PORT}/json`);
  const target = (await response.json()).find((item) => item.type === "page" && item.url.includes("index.html"));
  if (!target) throw new Error("index.html target not found");
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  const { send, evaluate } = createCdpClient(ws);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  await send("Runtime.enable");

  for (let i = 0; i < 120; i++) {
    if (await evaluate('!!window.piDesktop && !document.getElementById("boot-screen").classList.contains("hidden") === false && !!window.WorkspaceTabs')) break;
    await sleep(250);
  }
  check("app booted", await evaluate('!!window.piDesktop && !!window.WorkspaceTabs'));
  check("vision waiters exposed", await evaluate('!!window.__visionWaiters'));
  check("tabs ctx has onSessionTabClosed", await evaluate('typeof window.__tabsCtx.onSessionTabClosed === "function"'));
  check("workspace sidebar expose onSessionTabClosed", await evaluate('typeof onSessionTabClosed === "function"'));
  check("snapshotActiveSession supports ignorePending", await evaluate('typeof snapshotActiveSession === "function" && snapshotActiveSession({ignorePending:true}).file !== undefined'));

  // 场景：新建会话（空）→ 关闭标签 → 会话应被清理（列表无条目、无标签、DOM 无标签）
  const closeResult = await evaluate(`(async () => {
    const before = state.sessions.length;
    els.btnNewSession.click();
    for (let i = 0; i < 40 && !state.activeFile; i++) await new Promise((r) => setTimeout(r, 100));
    if (!state.activeFile) return { error: "no activeFile after new session" };
    const file = state.activeFile;
    const tabEl = document.querySelector('.wtab[data-id="session:' + CSS.escape(file) + '"]');
    // 等 new_session 完成（activeFile 变为真实文件而非 ephemeral）
    for (let i = 0; i < 60 && String(state.activeFile).startsWith("ephemeral-"); i++) await new Promise((r) => setTimeout(r, 200));
    const fileAfter = state.activeFile;
    const inList = state.sessions.some((s) => s.file === fileAfter);
    // 关闭标签（用户主动）
    const activeTab = document.querySelector(".wtab.active");
    if (!activeTab) return { error: "no active tab" };
    activeTab.querySelector(".wtab-close").click();
    await new Promise((r) => setTimeout(r, 600));
    const stillInList = state.sessions.some((s) => s.file === fileAfter);
    const tabStillThere = !!document.querySelector('.wtab[data-id="session:' + CSS.escape(fileAfter) + '"]');
    return { before, file, fileAfter, inList, stillInList, tabStillThere, sessionsNow: state.sessions.length };
  })()`);
  console.log("  close scenario:", JSON.stringify(closeResult));
  check("new session created", closeResult && !closeResult.error && closeResult.file);
  check("session in list before close", !!closeResult && closeResult.inList === true);
  check("session cleaned after close", !!closeResult && closeResult.stillInList === false && closeResult.tabStillThere === false);

  // 渲染进程是否有 JS 错误（检查窗口未显示错误遮罩）
  check("boot card not error", await evaluate('!document.querySelector(".boot-card").classList.contains("error")'));

  console.log(failures === 0 ? "ALL PASS" : `${failures} FAILURES`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error("E2E error:", error && error.stack ? error.stack : error);
  process.exit(1);
});
