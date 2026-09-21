// 通知自动已读端到端验证：真实渲染进程里的角标必须先「未读」、再在用户已经
// 看到该会话（正在看 / 打开它 / 回到前台）时自动清零，不需要点铃铛。
// 前置：CDP_PORT 指向一个真实 PI Desktop 实例（test_run ui=true 会注入）。
"use strict";

const { createCdpClient } = require("./cdp-client");

const PORT = process.env.CDP_PORT || 9561;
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

/** 角标 = 通知按钮上的未读数字（DOM）+ store 里的未读任务数（状态），两者必须一致 */
const BADGE_STATE = `(() => {
  const badge = els.notifBadge;
  return { dom: badge.hidden ? "" : badge.textContent, store: NotificationCenter.store.unreadTaskCount() };
})()`;

/** 每个阶段前清空历史，让断言只针对本阶段产生的通知 */
const RESET = "NotificationCenter.store.clear()";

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
  check("通知中心已接入活动会话", await evaluate("typeof NotificationCenter.markSessionSeen === 'function'"));

  await waitFor("!state.sessionPreparing && !!state.activeFile");
  const active = await evaluate("state.activeFile");
  check("存在活动会话用于验证", typeof active === "string" && !!active, String(active));

  // 隐藏实例拿不到系统焦点，用假的 hasFocus 只替换「窗口在不在前台」这一个输入，
  // 其余链路（bootstrap 注入的活动会话 → 通知中心 → store → 角标 DOM）都是真的。
  const focused = await evaluate("document.hasFocus()");
  await evaluate("document.hasFocus = () => true");

  const viewing = await evaluate(`(() => {
    ${RESET};
    NotificationCenter.showTaskDone({ sessionFile: state.activeFile, sessionTitle: "前台会话" });
    return ${BADGE_STATE};
  })()`);
  check("正在看的会话跑完：不点亮未读角标", viewing.store === 0 && viewing.dom === "", JSON.stringify(viewing));

  const staged = await evaluate(`(() => {
    ${RESET};
    NotificationCenter.showTaskDone({ sessionFile: "seen-check://other.jsonl", sessionTitle: "后台会话" });
    return ${BADGE_STATE};
  })()`);
  check("后台会话跑完：点亮未读角标", staged.store === 1 && staged.dom === "1", JSON.stringify(staged));

  // 用户点开那个会话（标签 / 侧栏，而不是铃铛）：未读立即清零
  const opened = await evaluate(`(() => {
    NotificationCenter.markSessionSeen("seen-check://other.jsonl");
    return { ...${BADGE_STATE}, tip: document.getElementById("btn-notifications").getAttribute("aria-label") };
  })()`);
  check("看过该会话：角标自动清零，不必点铃铛", opened.store === 0 && opened.dom === "", JSON.stringify(opened));
  check("铃铛提示回到「通知中心」", opened.tip === "通知中心", String(opened.tip));

  // 已读按会话记：没看过的那条不能被顺手清掉
  const partial = await evaluate(`(() => {
    ${RESET};
    NotificationCenter.showTaskDone({ sessionFile: "seen-check://a.jsonl", sessionTitle: "A" });
    NotificationCenter.showTaskDone({ sessionFile: "seen-check://b.jsonl", sessionTitle: "B" });
    NotificationCenter.markSessionSeen("seen-check://a.jsonl");
    return { ...${BADGE_STATE}, history: NotificationCenter.store.list().length };
  })()`);
  check("只看过其中一条：另一条仍是未读", partial.store === 1 && partial.dom === "1", JSON.stringify(partial));
  check("历史条目仍完整保留（只是已读）", partial.history === 2, String(partial.history));

  // 打开面板 = 全部看过：未读清零（原有行为不能被这次改动破坏）
  const panelOpen = await evaluate(`(() => {
    NotificationCenter.togglePanel(true);
    const panel = { ...${BADGE_STATE}, visible: !document.getElementById("notif-panel").hidden };
    NotificationCenter.togglePanel(false);
    return panel;
  })()`);
  check("打开面板仍会清零未读", panelOpen.visible && panelOpen.store === 0 && panelOpen.dom === "", JSON.stringify(panelOpen));

  await evaluate(`${RESET}`);
  console.log(`\n窗口自身有焦点：${focused}`);
  console.log(failures ? `${failures} 项失败` : "全部通过");
  process.exit(failures ? 1 : 0);
}

main().catch((error) => {
  console.error("测试异常:", error.message);
  process.exit(1);
});
