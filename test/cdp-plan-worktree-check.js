// End-to-end check for three workflow features:
//   1. select text in an Artifact document → ask the model to change it (toolbar, prompt, inline edit shortcut)
//   2. plan mode (Claude Code style): Shift+Tab / toggle / "/plan", per-session persistence, the plan card
//      streamed into the chat by exit_plan_mode with "approve / edit then approve / keep refining" answers
//   3. Git worktree sessions: create from a project, worktree bar, sidebar grouping, merge back, discard
// Prerequisite: an isolated app instance whose pi data dir is a throwaway directory, never the user's:
//   PI_CODING_AGENT_DIR=/tmp/pi-e2e node tools/start.js --remote-debugging-port=9555 --user-data-dir=/tmp/pi-e2e-profile
//   PI_CODING_AGENT_DIR=/tmp/pi-e2e E2E_REPO=/tmp/pi-e2e-repo node test/cdp-plan-worktree-check.js
"use strict";

const { execFileSync } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { createCdpClient } = require("./cdp-client");
const { ArtifactStore } = require("../src/main/artifact-store");
const { getSessionsRoot } = require("../src/main/sessions");

const PORT = process.env.CDP_PORT || 9555;
const AGENT_DIR = process.env.PI_CODING_AGENT_DIR;
const REPO = process.env.E2E_REPO;
const SHOTS = process.env.SHOTS_DIR || "";
if (!AGENT_DIR || AGENT_DIR === path.join(os.homedir(), ".pi", "agent") || !REPO) {
  console.error("请把 PI_CODING_AGENT_DIR 指向一次性目录（与被测实例相同），并用 E2E_REPO 指定一个可以随意改动的临时仓库路径");
  process.exit(2);
}

const sh = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
fs.rmSync(REPO, { recursive: true, force: true });
fs.rmSync(`${REPO}.worktrees`, { recursive: true, force: true });
fs.mkdirSync(path.join(REPO, "src"), { recursive: true });
sh(REPO, "init", "-q", "-b", "main");
sh(REPO, "config", "user.name", "E2E");
sh(REPO, "config", "user.email", "e2e@example.com");
sh(REPO, "config", "commit.gpgsign", "false");
fs.writeFileSync(path.join(REPO, "README.md"), "# demo\n");
fs.writeFileSync(path.join(REPO, "src", "app.js"), "console.log(1);\n");
sh(REPO, "add", "-A");
sh(REPO, "commit", "-q", "-m", "init");

const store = new ArtifactStore({ root: path.join(AGENT_DIR, "artifacts") });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let failures = 0;
function check(name, condition, detail) {
  if (condition) console.log(`  PASS ${name}`);
  else {
    failures++;
    console.log(`  FAIL ${name}${detail !== undefined ? `: ${JSON.stringify(detail)}` : ""}`);
  }
}

async function connect(url) {
  const ws = new WebSocket(url);
  const client = createCdpClient(ws);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
  });
  return { ws, ...client };
}

async function waitFor(evaluate, expression, timeout = 10000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    const value = await evaluate(expression);
    if (value) return value;
    await sleep(100);
  }
  return null;
}

async function shot(page, name) {
  if (!SHOTS) return;
  await sleep(350);
  const { data } = await page.send("Page.captureScreenshot", { format: "png" });
  fs.writeFileSync(path.join(SHOTS, `${name}.png`), Buffer.from(data, "base64"));
}

/** 在文档里选中包含 needle 的那段文字的前 length 个字，并像用户松开鼠标一样触发 mouseup。 */
const selectText = (needle, length) => `(() => {
  const doc = document.querySelector('#artifact-dock .ad-doc');
  const walker = document.createTreeWalker(doc, NodeFilter.SHOW_TEXT);
  let node;
  while ((node = walker.nextNode()) && !node.textContent.includes(${JSON.stringify(needle)}));
  if (!node) return false;
  const start = node.textContent.indexOf(${JSON.stringify(needle)});
  const range = document.createRange();
  range.setStart(node, start);
  range.setEnd(node, Math.min(node.textContent.length, start + ${length}));
  const selection = window.getSelection();
  selection.removeAllRanges();
  selection.addRange(range);
  node.parentElement.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 0 }));
  return true;
})()`;

async function confirmModal(evaluate, okText, value) {
  await waitFor(evaluate, "!document.getElementById('app-modal-overlay').classList.contains('hidden')", 8000);
  if (value !== undefined) {
    await evaluate(`(() => { const input = document.querySelector('#app-modal .modal-input'); input.value = ${JSON.stringify(value)}; return true; })()`);
  }
  return evaluate(`(() => { const b = [...document.querySelectorAll('#app-modal button')].find((x) => x.textContent.trim() === ${JSON.stringify(okText)}); if (!b) return false; b.click(); return true; })()`);
}

async function main() {
  const targets = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json();
  const target = targets.find((item) => item.type === "page" && item.url.includes("index.html"));
  if (!target) throw new Error("index.html target not found");
  const page = await connect(target.webSocketDebuggerUrl);
  const { evaluate } = page;
  await page.send("Runtime.enable");
  await page.send("Page.enable");
  await waitFor(evaluate, "!!window.Worktrees && !!window.PlanMode && document.getElementById('boot-screen')?.classList.contains('hidden') && !!state.activeFile", 30000);
  await sleep(1200);
  await evaluate("[...document.querySelectorAll('button')].find((b) => b.textContent.trim() === '知道了')?.click(), true");
  // 复用的测试配置可能停在 Artifacts 标签页上：先回到会话视图
  await evaluate("WorkspaceTabs.activateCurrentSession()");
  await waitFor(evaluate, "!document.getElementById('session-view').classList.contains('hidden')");
  // 代用户发出的消息先截下来检查，不真的发给模型
  await evaluate("window.__sentPrompts = []; sendTextPrompt = async (text) => { window.__sentPrompts.push(text); return true; }; true");
  const sessionFile = await evaluate("state.activeFile");

  console.log("select text → ask the model");
  const doc = store.create({ title: "季度计划", type: "document", content: "# 季度计划\n\n## 目标\n\n上线**新版本**，把 7 日留存从 38% 提到 42%。\n\n## 风险\n\n供应商接口可能延期两周。\n", sessionFile }).artifact;
  await evaluate(`ArtifactDock.open(${JSON.stringify(doc.id)}), true`);
  await waitFor(evaluate, "document.querySelectorAll('#artifact-dock .ad-block.ad-editable').length >= 4");
  await evaluate(selectText("把 7 日留存", 14));
  const toolbar = await waitFor(evaluate, "[...document.querySelectorAll('.av-sel-bar [data-sel-act]')].map((b) => b.textContent || b.dataset.selAct).join('|')", 3000);
  check("selecting text shows the ask-AI toolbar", toolbar === "改写|精简|扩写|AI 修改…|edit", toolbar);
  const placement = await evaluate(`(() => {
    const bar = document.querySelector('.av-sel-bar').getBoundingClientRect();
    const rect = window.getSelection().getRangeAt(0).getBoundingClientRect();
    return { above: bar.bottom <= rect.top + 1, inView: bar.left >= 0 && bar.right <= window.innerWidth };
  })()`);
  check("the toolbar floats just above the selection", placement.above && placement.inView, placement);
  await shot(page, "selection-toolbar");
  await evaluate("document.querySelector('.av-sel-bar [data-sel-act=\"shorten\"]').click(), true");
  let prompt = await waitFor(evaluate, "window.__sentPrompts[0]", 3000);
  check("a preset sends the selection, its Markdown source and the instruction to the session",
    !!prompt && prompt.includes(`id: ${doc.id}`) && prompt.includes("> 把 7 日留存从 38% 提\n") &&
    prompt.includes("上线**新版本**，把 7 日留存从 38% 提到 42%。") && prompt.includes("要求：精简") && prompt.includes("action=update"), prompt);
  check("the toolbar closes and the selection clears after sending", await evaluate("!document.querySelector('.av-sel-bar') && window.getSelection().isCollapsed"));

  await evaluate(selectText("供应商接口", 5));
  await waitFor(evaluate, "!!document.querySelector('.av-sel-bar')");
  await evaluate("document.querySelector('.av-sel-bar [data-sel-act=\"custom\"]').click(), true");
  check("AI 修改… turns the toolbar into an instruction box", await waitFor(evaluate, "document.activeElement && document.activeElement.matches('.av-sel-input')", 2000) === true);
  await shot(page, "selection-custom");
  await evaluate(`(() => {
    const input = document.querySelector('.av-sel-input');
    input.value = '语气更正式';
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    return true;
  })()`);
  prompt = await waitFor(evaluate, "window.__sentPrompts[1]", 3000);
  check("a custom instruction is sent with the selected text", !!prompt && prompt.includes("要求：语气更正式") && prompt.includes("> 供应商接口"), prompt);

  await evaluate(selectText("供应商接口", 5));
  await waitFor(evaluate, "!!document.querySelector('.av-sel-bar')");
  await evaluate("document.querySelector('.av-sel-bar [data-sel-act=\"edit\"]').click(), true");
  const editor = await waitFor(evaluate, "document.querySelector('#artifact-dock .ad-editor')?.value", 2000);
  check("the pencil opens that block for direct editing", editor === "供应商接口可能延期两周。", editor);
  await evaluate("document.querySelector('#artifact-dock .ad-editor').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })), true");

  console.log("plan mode");
  const planOn = () => evaluate("document.getElementById('plan-mode-toggle').getAttribute('aria-checked')");
  const composerLook = () => evaluate("({ composer: document.getElementById('composer').classList.contains('composer-plan-mode'), placeholder: els.input.dataset.placeholder, label: document.querySelector('#plan-mode-toggle .picker-label').textContent })");
  const shiftTab = () => evaluate("(() => { els.input.focus(); const e = new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true }); els.input.dispatchEvent(e); return e.defaultPrevented; })()");
  check("the plan toggle is offered for the Pi kernel", await evaluate("!document.getElementById('plan-mode-toggle').classList.contains('hidden')") === true && await planOn() === "false");
  check("Shift+Tab in the composer is taken by plan mode", await shiftTab() === true);
  check("Shift+Tab turns plan mode on for this session", await waitFor(evaluate, "document.getElementById('plan-mode-toggle').getAttribute('aria-checked') === 'true'") === true);
  let look = await composerLook();
  check("the composer shows plan mode (accent border, label, placeholder)", look.composer && look.label === "计划模式" && /^计划模式：.*批准后再动手$/.test(look.placeholder), look);
  check("the flag is stored per session in the main process", (await evaluate(`piDesktop.getPlanMode(${JSON.stringify(sessionFile)})`)).on === true);
  await shot(page, "plan-composer");
  await shiftTab();
  check("Shift+Tab again turns it off", await waitFor(evaluate, "document.getElementById('plan-mode-toggle').getAttribute('aria-checked') === 'false'") === true);
  look = await composerLook();
  check("the composer goes back to normal", !look.composer && look.label === "计划" && !look.placeholder.startsWith("计划模式"), look);
  const userBlocks = await evaluate("state.blocks.filter((b) => b.kind === 'user').length");
  await evaluate("els.input.value = '/plan'; sendCurrentInput(), true");
  check("/plan alone switches plan mode on", await waitFor(evaluate, "document.getElementById('plan-mode-toggle').getAttribute('aria-checked') === 'true'") === true);
  check("…and sends nothing", await evaluate(`els.input.value === '' && state.blocks.filter((b) => b.kind === 'user').length === ${userBlocks}`) === true);
  check("/plan <task> keeps the task as the message", await evaluate("PlanMode.consumeCommand('/plan  把登录拆出去 ')") === "把登录拆出去");
  check("the slash menu offers /plan first", await evaluate("(() => { els.input.value = '/pl'; updateSlashPopup(); const first = els.slashPopup.querySelector('.slash-item .slash-name')?.textContent; els.input.value = ''; updateSlashPopup(); return first; })()") === "/plan");

  // 模拟一轮：模型调研后用 exit_plan_mode 提交方案，审批请求挂到聊天里的方案卡片上
  await evaluate("window.__uiResponses = []; respondExtUi = (id, payload) => { window.__uiResponses.push({ id, ...payload }); }; true");
  const emit = (event) => evaluate(`handleEvent(${JSON.stringify(event)}), true`);
  const planText = "## 目标\n\n把登录拆成独立模块。\n\n## 改动\n\n1. `src/auth.js`：新增 `login()`\n2. `src/app.js`：改为调用 `login()`\n\n## 验证\n\n- 跑 `pnpm test`";
  const planArgs = { plan: planText };
  const planJson = JSON.stringify(planArgs);
  const submitPlan = async (id, uiId, { skipStream = false } = {}) => {
    await emit({ type: "message_start", message: { role: "assistant", content: [], timestamp: Date.now() } });
    if (!skipStream) {
      await emit({ type: "message_update", assistantMessageEvent: { type: "toolcall_start", contentIndex: 0, id, toolName: "exit_plan_mode" } });
      await emit({ type: "message_update", assistantMessageEvent: { type: "toolcall_delta", contentIndex: 0, delta: planJson.slice(0, planJson.indexOf("## 改动")) } });
    }
    return {
      finish: async () => {
        await emit({ type: "message_update", assistantMessageEvent: { type: "toolcall_end", contentIndex: 0, toolCall: { type: "toolCall", id, name: "exit_plan_mode", arguments: planArgs } } });
        await emit({ type: "message_end", message: { role: "assistant", content: [{ type: "toolCall", id, name: "exit_plan_mode", arguments: planArgs }], stopReason: "toolUse", timestamp: Date.now() } });
        await emit({ type: "tool_execution_start", toolCallId: id, toolName: "exit_plan_mode", args: planArgs });
        await emit({ type: "extension_ui_request", id: uiId, method: "select", title: "pi-desktop:plan-review", options: ["按方案执行", "继续完善方案"] });
      },
    };
  };
  const card = (id) => `state.toolBlocks.get(${JSON.stringify(id)})?.el`;
  await emit({ type: "agent_start" });
  await emit({ type: "message_start", message: { role: "assistant", content: [], timestamp: Date.now() } });
  await emit({ type: "message_end", message: { role: "assistant", content: [{ type: "toolCall", id: "call-read", name: "read", arguments: { path: "src/app.js" } }], stopReason: "toolUse", timestamp: Date.now() } });
  await emit({ type: "tool_execution_start", toolCallId: "call-read", toolName: "read", args: { path: "src/app.js" } });
  await emit({ type: "tool_execution_end", toolCallId: "call-read", toolName: "read", isError: false, result: { content: [{ type: "text", text: "console.log(1);" }] } });

  let round = await submitPlan("call-plan-1", "ui-plan-1");
  const streaming = await waitFor(evaluate, `(() => { const el = ${card("call-plan-1")}; return el && el.classList.contains('plan-card--writing') && el.querySelector('.plan-card-body h2') ? { status: el.querySelector('.plan-card-status').textContent, body: el.querySelector('.plan-card-body').textContent, options: !!el.querySelector('.plan-opt') } : null; })()`, 3000);
  check("the plan card appears while the model is still writing it", !!streaming && streaming.status === "正在撰写方案…" && streaming.body.includes("把登录拆成独立模块") && !streaming.body.includes("src/auth.js") && !streaming.options, streaming);
  check("the card stands on its own, not inside the activity group", await evaluate(`!${card("call-plan-1")}.closest('.activity-group, .tool-group')`) === true);
  await round.finish();
  const waiting = await waitFor(evaluate, `(() => { const el = ${card("call-plan-1")}; return el && el.classList.contains('plan-card--waiting') ? {
    status: el.querySelector('.plan-card-status').textContent,
    headings: [...el.querySelectorAll('.plan-card-body h2')].map((h) => h.textContent),
    options: [...el.querySelectorAll('.plan-opt')].map((b) => b.querySelector('kbd').textContent + b.querySelector('span').textContent),
    focused: document.activeElement && document.activeElement.dataset.planAct,
    modal: !document.getElementById('app-modal-overlay').classList.contains('hidden'),
  } : null; })()`, 3000);
  if (waiting) waiting.focused = await waitFor(evaluate, "document.activeElement && document.activeElement.dataset.planAct", 1500);
  // 焦点刚自动移过来时用户可能还在打字：这一下不算选择
  await evaluate(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: '1', bubbles: true })), true`);
  await sleep(100);
  check("a digit typed right as focus moves over is not taken as a choice", await evaluate(`window.__uiResponses.length === 0 && ${card("call-plan-1")}.classList.contains('plan-card--waiting')`) === true);
  check("the review request lands on the card instead of a modal", !!waiting && waiting.status === "等待你确认" && !waiting.modal, waiting);
  check("the card renders the plan as Markdown", !!waiting && waiting.headings.join("|") === "目标|改动|验证", waiting);
  check("three numbered choices like Claude Code, the first one focused", !!waiting && waiting.options.join("|") === "1按方案执行|2编辑方案后执行|3继续完善…" && waiting.focused === "approve", waiting);
  check("the session shows it is waiting for you", await evaluate("state.runPhase") === "waiting");
  await shot(page, "plan-card-waiting");

  await sleep(600);

  // 3 → 继续完善：写意见，Enter 发送
  await evaluate(`${card("call-plan-1")}.dispatchEvent(new KeyboardEvent('keydown', { key: '3', bubbles: true })), true`);
  check("pressing 3 opens the feedback box", await waitFor(evaluate, "document.activeElement && document.activeElement.matches('.plan-card-feedback-input')", 2000) === true);
  await shot(page, "plan-card-feedback");
  await evaluate(`(() => { const input = document.activeElement; input.value = '先别动数据库，拆成两步上线'; input.dispatchEvent(new Event('input', { bubbles: true })); input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); return true; })()`);
  let response = await waitFor(evaluate, "window.__uiResponses[0]", 2000);
  check("feedback answers the review with revise + the text", !!response && response.id === "ui-plan-1" && JSON.stringify(JSON.parse(response.value)) === JSON.stringify({ decision: "revise", feedback: "先别动数据库，拆成两步上线" }), response);
  await emit({ type: "extension_ui_resolved", id: "ui-plan-1" });
  await emit({ type: "tool_execution_end", toolCallId: "call-plan-1", toolName: "exit_plan_mode", isError: false, result: { content: [{ type: "text", text: "用户希望继续完善方案" }], details: { decision: "revise", feedback: "先别动数据库，拆成两步上线" } } });
  const revised = await evaluate(`(() => { const el = ${card("call-plan-1")}; return { cls: el.className, status: el.querySelector('.plan-card-status').textContent, body: !!el.querySelector('.plan-card-body'), options: !!el.querySelector('.plan-opt') }; })()`);
  check("the sent-back plan collapses to a one-line card", revised.cls.includes("plan-card--revise") && revised.cls.includes("collapsed") && revised.status === "已退回修改" && !revised.body && !revised.options, revised);
  check("plan mode stays on while refining", await planOn() === "true");

  // 第二版：2 → 编辑方案后执行
  round = await submitPlan("call-plan-2", "ui-plan-2");
  await round.finish();
  await waitFor(evaluate, `${card("call-plan-2")}?.classList.contains('plan-card--waiting')`, 3000);
  await evaluate(`${card("call-plan-2")}.querySelector('[data-plan-act="edit"]').click(), true`);
  const editorValue = await waitFor(evaluate, `document.activeElement && document.activeElement.matches('.plan-card-editor') && document.activeElement.value`, 2000);
  check("编辑方案 turns the plan into an editor with the Markdown source", editorValue === planText, editorValue);
  await shot(page, "plan-card-edit");
  await evaluate(`(() => { const ta = document.activeElement; ta.value = ta.value.replace('- 跑 \`pnpm test\`', '- 跑 \`pnpm test\` 和手动登录一次'); ta.dispatchEvent(new Event('input', { bubbles: true })); ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true })); return true; })()`);
  response = await waitFor(evaluate, "window.__uiResponses[1]", 2000);
  const editedAnswer = response && JSON.parse(response.value);
  check("⌘Enter approves with the edited plan", !!editedAnswer && response.id === "ui-plan-2" && editedAnswer.decision === "approve" && editedAnswer.plan.endsWith("和手动登录一次"), response);
  // 会话那头：批准后关闭计划模式并广播，工具返回结果
  await evaluate(`piDesktop.setPlanMode(${JSON.stringify(sessionFile)}, false)`);
  await emit({ type: "extension_ui_resolved", id: "ui-plan-2" });
  await emit({ type: "tool_execution_end", toolCallId: "call-plan-2", toolName: "exit_plan_mode", isError: false, result: { content: [{ type: "text", text: "用户批准了方案" }], details: { decision: "approve", edited: true, plan: editedAnswer.plan } } });
  const approved = await evaluate(`(() => { const el = ${card("call-plan-2")}; return { cls: el.className, status: el.querySelector('.plan-card-status').textContent, result: el.querySelector('.plan-card-result')?.textContent, body: el.querySelector('.plan-card-body')?.textContent }; })()`);
  check("the approved card shows the edited plan and that implementation starts", approved.cls.includes("plan-card--approve") && approved.status === "已批准 · 开始实施" && /按你修改后的方案执行/.test(approved.result) && approved.body.includes("和手动登录一次"), approved);
  check("approval turns plan mode off in the composer", await waitFor(evaluate, "document.getElementById('plan-mode-toggle').getAttribute('aria-checked') === 'false'", 3000) === true);
  await shot(page, "plan-card-approved");

  // 1 → 直接批准；没写完就被中断的卡片标为未执行
  await evaluate(`piDesktop.setPlanMode(${JSON.stringify(sessionFile)}, true)`);
  round = await submitPlan("call-plan-3", "ui-plan-3");
  await evaluate("els.input.value = '顺便看看'; els.input.focus(), true");
  await round.finish();
  await waitFor(evaluate, `${card("call-plan-3")}?.classList.contains('plan-card--waiting')`, 3000);
  await sleep(200);
  check("the card does not take focus while you are typing in the composer", await evaluate("document.activeElement === els.input") === true);
  await evaluate("els.input.value = ''; true");
  await evaluate(`${card("call-plan-3")}.dispatchEvent(new KeyboardEvent('keydown', { key: '1', bubbles: true })), true`);
  response = await waitFor(evaluate, "window.__uiResponses[2]", 2000);
  check("pressing 1 approves the plan as written", !!response && response.id === "ui-plan-3" && response.value === JSON.stringify({ decision: "approve" }), response);
  check("answered cards hide their choices right away", await evaluate(`!${card("call-plan-3")}.querySelector('.plan-opt')`) === true);
  await submitPlan("call-plan-4", "ui-plan-4");
  await evaluate("PlanMode.settle(), true");
  check("a plan cut off mid-writing ends as not executed", await evaluate(`(() => { const el = ${card("call-plan-4")}; return el.classList.contains('plan-card--cancel') && el.querySelector('.plan-card-status').textContent === '未执行'; })()`) === true);
  // 在别处作答 / 超时：卡片上的选项收起
  round = await submitPlan("call-plan-5", "ui-plan-5", { skipStream: true });
  await round.finish();
  await waitFor(evaluate, `${card("call-plan-5")}?.classList.contains('plan-card--waiting')`, 3000);
  await emit({ type: "extension_ui_resolved", id: "ui-plan-5" });
  check("a review resolved elsewhere stops waiting on the card", await evaluate(`!${card("call-plan-5")}.querySelector('.plan-opt') && !${card("call-plan-5")}.classList.contains('plan-card--waiting')`) === true);
  await evaluate(`piDesktop.setPlanMode(${JSON.stringify(sessionFile)}, false)`);

  console.log("worktree sessions");
  await evaluate(`piDesktop.addProject(${JSON.stringify(REPO)}).then(() => reloadProjects ? reloadProjects() : null), true`);
  await evaluate(`switchProject(${JSON.stringify(REPO)}), true`);
  await waitFor(evaluate, `state.cwd === ${JSON.stringify(REPO)} && state.connected`, 30000);
  check("the worktree bar stays hidden in the main checkout", await evaluate("document.getElementById('worktree-bar').hidden") === true);
  await evaluate(`Worktrees.createSession(${JSON.stringify(REPO)}), true`);
  await waitFor(evaluate, "!!document.querySelector('#app-modal .modal-input')", 8000);
  const dialog = await evaluate("({ value: document.querySelector('#app-modal .modal-input').value, text: document.querySelector('#app-modal .modal-message').textContent })");
  check("the dialog suggests a name and explains where the worktree goes", /^task-\d{4}-\d{4}$/.test(dialog.value) && dialog.text.includes("repo.worktrees"), dialog);
  await shot(page, "worktree-dialog");
  await confirmModal(evaluate, "创建并新建会话", "e2e-task");
  const worktreeDir = `${REPO}.worktrees/e2e-task`;
  const realWorktree = await waitFor(evaluate, `state.cwd && state.cwd.endsWith('e2e-task') && state.connected && state.cwd`, 30000);
  check("a new session opens inside the new worktree", !!realWorktree && fs.existsSync(path.join(worktreeDir, "src", "app.js")), realWorktree);
  check("the worktree is on its own pi/ branch", sh(worktreeDir, "rev-parse", "--abbrev-ref", "HEAD") === "pi/e2e-task");
  const barText = await waitFor(evaluate, "!document.getElementById('worktree-bar').hidden && document.getElementById('worktree-bar').textContent", 8000);
  check("the worktree bar shows the branch, its base and that nothing changed yet", !!barText && barText.includes("pi/e2e-task") && barText.includes("基于 main") && barText.includes("还没有改动") && barText.includes("合并到 main"), barText);
  check("the header names the worktree after its project", await evaluate("document.getElementById('session-project-label').textContent") === `${path.basename(REPO)} ⎇ e2e-task`);
  const projects = await evaluate("piDesktop.listProjects()");
  check("the worktree folder is not added to the project list", Array.isArray(projects) && projects.includes(REPO) && !projects.some((item) => item.includes(".worktrees")), projects);

  // 模拟 Agent 在工作树里改了代码，并有一个写进历史的会话（侧栏才会列出）
  fs.writeFileSync(path.join(worktreeDir, "src", "feature.js"), "export const feature = 1;\n");
  const sessionsDir = path.join(getSessionsRoot(), "--e2e-worktree--");
  fs.mkdirSync(sessionsDir, { recursive: true });
  const worktreeCwd = await evaluate("state.cwd");
  const now = new Date().toISOString();
  fs.writeFileSync(path.join(sessionsDir, `${now.replace(/[:.]/g, "-")}_e2e.jsonl`),
    `${JSON.stringify({ type: "session", version: 3, id: "e2e-wt-session", timestamp: now, cwd: worktreeCwd })}\n` +
    `${JSON.stringify({ type: "message", id: "m1", parentId: null, timestamp: now, message: { role: "user", content: [{ type: "text", text: "在工作树里加个功能" }], timestamp: Date.now() } })}\n`);
  await evaluate("refreshSessions(), Worktrees.refresh(0), true");
  const stats = await waitFor(evaluate, "document.getElementById('worktree-bar').textContent.includes('1 个文件') && document.getElementById('worktree-bar').textContent", 8000);
  check("the bar counts the agent's changes in the worktree", !!stats && stats.includes("+1"), stats);
  // 侧栏里的项目要展开才列出会话；点击项目行还会切换项目，这里只展开分组
  await evaluate(`(expandedProjectCwds.add(${JSON.stringify(REPO)}), renderProjects(), true)`);
  const grouped = await waitFor(evaluate, `(() => {
    const badge = [...document.querySelectorAll('.session-item .session-worktree')].find((el) => el.textContent.includes('e2e-task'));
    const item = badge && badge.closest('.session-item');
    return item ? item.querySelector('.session-title').textContent : null;
  })()`, 8000);
  check("worktree sessions are listed under their project with a branch badge", grouped === "在工作树里加个功能", grouped);
  check("the parent project stays highlighted while in its worktree", await evaluate(`[...document.querySelectorAll('.project-item.active')].some((el) => el.textContent.includes('repo'))`));
  await shot(page, "worktree-bar");

  await evaluate("document.querySelector('#worktree-bar [data-wt-act=\"changes\"]').click(), true");
  check("查看改动 opens the Git panel on the worktree", await waitFor(evaluate, "!document.getElementById('git-panel').classList.contains('hidden')", 8000) === true);
  await evaluate("WorkspaceTabs.activateCurrentSession(), true");
  await waitFor(evaluate, "!document.getElementById('session-view').classList.contains('hidden')");

  await evaluate("document.querySelector('#worktree-bar [data-wt-act=\"merge\"]').click(), true");
  await confirmModal(evaluate, "合并");
  const merged = await waitFor(evaluate, `state.cwd === ${JSON.stringify(REPO)} && document.getElementById('worktree-bar').hidden && Worktrees.list().length === 0`, 30000);
  check("merging returns to the project and removes the worktree", merged === true && !fs.existsSync(worktreeDir));
  check("the change landed on main through a merge commit", fs.readFileSync(path.join(REPO, "src", "feature.js"), "utf8") === "export const feature = 1;\n" &&
    /^合并工作树 pi\/e2e-task/.test(sh(REPO, "log", "-1", "--format=%s")), sh(REPO, "log", "-3", "--format=%s"));
  check("the worktree branch is deleted", sh(REPO, "branch", "--list", "pi/e2e-task") === "");

  console.log("discarding a worktree");
  await evaluate(`Worktrees.createSession(${JSON.stringify(REPO)}), true`);
  await confirmModal(evaluate, "创建并新建会话", "e2e-throwaway");
  const throwaway = `${REPO}.worktrees/e2e-throwaway`;
  await waitFor(evaluate, "state.cwd && state.cwd.endsWith('e2e-throwaway') && state.connected", 30000);
  fs.writeFileSync(path.join(throwaway, "junk.txt"), "junk\n");
  await evaluate("Worktrees.refresh(0), true");
  await waitFor(evaluate, "document.getElementById('worktree-bar').textContent.includes('1 个文件')", 8000);
  await evaluate("document.querySelector('#worktree-bar [data-wt-act=\"discard\"]').click(), true");
  const warning = await waitFor(evaluate, "!document.getElementById('app-modal-overlay').classList.contains('hidden') && document.querySelector('#app-modal .modal-message').textContent", 5000);
  check("discarding warns how many changed files will be lost", !!warning && warning.includes("1 个文件的改动会全部丢失"), warning);
  await shot(page, "worktree-discard");
  await confirmModal(evaluate, "丢弃");
  const discarded = await waitFor(evaluate, `state.cwd === ${JSON.stringify(REPO)} && Worktrees.list().length === 0`, 30000);
  check("discarding deletes the worktree and branch without touching main", discarded === true && !fs.existsSync(throwaway) &&
    sh(REPO, "branch", "--list", "pi/e2e-throwaway") === "" && !fs.existsSync(path.join(REPO, "junk.txt")));
  check("the empty .worktrees folder is removed", !fs.existsSync(`${REPO}.worktrees`));

  page.ws.close();
  console.log(failures ? `\n${failures} check(s) failed` : "\nAll checks passed");
  process.exitCode = failures ? 1 : 0;
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
