// @ conversation/project reference end-to-end check. Always use an isolated instance:
//   PI_CODING_AGENT_DIR=C:/tmp/chat-reference-e2e/agent node tools/start.js \
//     --remote-debugging-port=9811 --user-data-dir=C:/tmp/chat-reference-e2e/udd
"use strict";

const { createCdpClient } = require("./cdp-client");

const fs = require("node:fs");
const path = require("node:path");

const PORT = Number(process.env.CDP_PORT || 9811);
const ROOT = process.env.PI_TEST_ROOT || process.env.CHAT_REFERENCE_E2E_DIR || path.join(require("node:os").tmpdir(), "chat-reference-e2e");
const AGENT_DIR = process.env.PI_CODING_AGENT_DIR || path.join(ROOT, "agent");
const SESSIONS_DIR = process.env.PI_CODING_AGENT_SESSION_DIR || path.join(AGENT_DIR, "sessions");
const FIXTURE_CWD = path.join(ROOT, "reference-project");
const FIXTURE_FILE = path.join(SESSIONS_DIR, "--chat-reference-e2e--", "reference-session.jsonl");
const SCREENSHOT = path.join(process.env.PI_TEST_ARTIFACT_DIR || ROOT, "chat-reference.png");
const TITLE = "评估双 L20 部署模型";
const REFERENCED_CONCLUSION = "建议使用双卡张量并行，并先验证显存余量";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let socket;
let send;
let evaluate;
let failures = 0;
const exceptions = [];
let workspaceFile = "";
let workspaceDirectory = "";

function check(name, condition, detail) {
  if (condition) console.log(`  ok - ${name}`);
  else {
    failures += 1;
    console.log(`  FAIL - ${name}${detail ? `: ${JSON.stringify(detail).slice(0, 800)}` : ""}`);
  }
}

async function waitFor(expression, timeoutMs = 30000, label = expression) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await evaluate(expression)) return;
    await sleep(120);
  }
  throw new Error(`waitFor timeout: ${label}`);
}

async function dismissStartupDialogs() {
  for (let index = 0; index < 8; index++) {
    await evaluate(`(() => {
      if (typeof closeAboutDialog === "function") closeAboutDialog();
      document.querySelectorAll(".toast").forEach((toast) => toast.remove());
    })()`);
    await sleep(250);
  }
}

function writeFixture() {
  fs.mkdirSync(path.dirname(FIXTURE_FILE), { recursive: true });
  fs.mkdirSync(FIXTURE_CWD, { recursive: true });
  const entries = [
    { type: "session", id: "chat-reference-session", timestamp: "2026-03-01T08:00:00.000Z", cwd: FIXTURE_CWD },
    { type: "message", id: "user", parentId: null, timestamp: "2026-03-01T08:00:01.000Z", message: { role: "user", content: TITLE, timestamp: Date.now() - 2000 } },
    { type: "message", id: "assistant", parentId: "user", timestamp: "2026-03-01T08:00:02.000Z", message: { role: "assistant", content: [{ type: "text", text: `<analysis>引用中不可见的推理</analysis>${REFERENCED_CONCLUSION}` }], timestamp: Date.now() - 1000, stopReason: "stop" } },
  ];
  fs.writeFileSync(FIXTURE_FILE, entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
}

async function main() {
  fs.mkdirSync(ROOT, { recursive: true });
  writeFixture();
  const targets = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json();
  const target = targets.find((item) => item.type === "page" && item.url.includes("index.html"));
  if (!target) throw new Error("index.html target not found");

  socket = new WebSocket(target.webSocketDebuggerUrl);

  ({ send, evaluate } = createCdpClient(socket));
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
  socket.onmessage = (event) => {
    const message = JSON.parse(event.data);
    if (message.method === "Runtime.exceptionThrown") {
      const detail = message.params && message.params.exceptionDetails;
      exceptions.push(detail && (detail.exception && detail.exception.description || detail.text));
    }
  };

  await send("Runtime.enable");
  await send("Page.enable");
  await waitFor(
    `!!window.ChatComposer && !!window.ChatReference && document.getElementById("boot-screen").classList.contains("hidden")`,
    60000,
    "application boot",
  );
  await dismissStartupDialogs();
  const activeCwd = await evaluate("state.cwd");
  workspaceDirectory = path.join(activeCwd, "reference-folder");
  workspaceFile = path.join(activeCwd, "context-reference-demo.js");
  fs.mkdirSync(workspaceDirectory, { recursive: true });
  fs.writeFileSync(workspaceFile, "module.exports = true;\n");
  fs.writeFileSync(path.join(workspaceDirectory, "notes.md"), "reference directory\n");
  await evaluate(`(async () => {
    state.projects = await api.addProject(${JSON.stringify(FIXTURE_CWD)});
    renderProjects();
  })()`);
  await evaluate("refreshSessions()");
  await waitFor(`state.sessions.some((session) => session.title === ${JSON.stringify(TITLE)})`, 10000, "fixture session scan");

  console.log("== @ conversation picker ==");
  await evaluate(`(() => {
    const input = document.getElementById("input");
    input.value = "@L20";
    input.setSelectionRange(input.value.length, input.value.length);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  })()`);
  await waitFor(`!!document.querySelector("#context-ref-popup .context-ref-item")`, 5000, "conversation result");
  const conversationPicker = await evaluate(`(() => {
    const popup = document.getElementById("context-ref-popup");
    const box = popup.getBoundingClientRect();
    return {
      text: popup.textContent,
      selected: popup.querySelector(".context-ref-item.selected")?.textContent,
      sessionRows: popup.querySelectorAll(".context-ref-icon.session").length,
      projectRows: popup.querySelectorAll(".context-ref-icon.project").length,
      inViewport: box.left >= 0 && box.right <= innerWidth && box.top >= 0 && box.bottom <= innerHeight,
    };
  })()`);
  check("typing @ filters cross-project conversations", conversationPicker.text.includes(TITLE) && conversationPicker.sessionRows === 1, conversationPicker);
  check("picker has keyboard selection and stays in the viewport", conversationPicker.selected.includes(TITLE) && conversationPicker.inViewport, conversationPicker);
  await evaluate(`document.getElementById("input").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }))`);
  await waitFor(`document.querySelectorAll(".attach-chip.context-reference").length === 1`, 5000, "conversation attachment");
  const conversationSelected = await evaluate(`({
    input: document.getElementById("input").value,
    chip: document.querySelector(".attach-chip.context-reference")?.textContent,
    popupHidden: document.getElementById("context-ref-popup").classList.contains("hidden")
  })`);
  check("Enter turns the trigger into a removable conversation reference", conversationSelected.input === "" && conversationSelected.chip.includes(TITLE) && conversationSelected.popupHidden, conversationSelected);

  console.log("== @ project picker ==");
  const project = await evaluate(`state.projects.find((cwd) => cwd === ${JSON.stringify(FIXTURE_CWD)})`);
  const projectName = String(project || "").replace(/[\\/]+$/, "").split(/[\\/]/).pop();
  if (!project) throw new Error("isolated instance has no project");
  await evaluate(`(() => {
    const input = document.getElementById("input");
    input.value = ${JSON.stringify(`@${projectName}`)};
    input.setSelectionRange(input.value.length, input.value.length);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  })()`);
  await waitFor(`!!document.querySelector("#context-ref-popup .context-ref-icon.project")`, 5000, "project result");
  const projectPicker = await evaluate(`(() => {
    const row = document.querySelector("#context-ref-popup .context-ref-icon.project").closest(".context-ref-item");
    return { text: row.textContent, description: row.querySelector(".context-ref-description")?.textContent };
  })()`);
  check("project result shows its name and absolute path", projectPicker.text.includes(projectName) && projectPicker.description === project, projectPicker);
  await evaluate(`(() => {
    const row = document.querySelector("#context-ref-popup .context-ref-icon.project").closest(".context-ref-item");
    row.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
  })()`);
  await waitFor(`document.querySelectorAll(".attach-chip.context-reference").length === 2`, 5000, "project attachment");
  check("mouse selection adds the project without replacing the conversation", await evaluate(`(() => {
    const text = [...document.querySelectorAll(".attach-chip.context-reference")].map((chip) => chip.textContent).join("|");
    return text.includes(${JSON.stringify(TITLE)}) && text.includes(${JSON.stringify(projectName)});
  })()`));

  console.log("== @ file and directory picker ==");
  await evaluate(`(() => {
    const input = document.getElementById("input");
    input.value = "@context-reference-demo";
    input.setSelectionRange(input.value.length, input.value.length);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  })()`);
  await waitFor(`!!document.querySelector("#context-ref-popup .context-ref-icon.file")`, 5000, "file result");
  const fileRow = await evaluate(`(() => {
    const row = document.querySelector("#context-ref-popup .context-ref-icon.file").closest(".context-ref-item");
    return { text: row.textContent, description: row.querySelector(".context-ref-description")?.textContent };
  })()`);
  check("@ can find a workspace file", fileRow.text.includes("context-reference-demo.js") && fileRow.description.includes("context-reference-demo.js"), fileRow);
  await evaluate(`document.querySelector("#context-ref-popup .context-ref-icon.file").closest(".context-ref-item").dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }))`);

  await evaluate(`(() => {
    const input = document.getElementById("input");
    input.value = "@reference-folder";
    input.setSelectionRange(input.value.length, input.value.length);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  })()`);
  await waitFor(`!!document.querySelector("#context-ref-popup .context-ref-icon.directory")`, 5000, "directory result");
  const directoryRow = await evaluate(`document.querySelector("#context-ref-popup .context-ref-icon.directory").closest(".context-ref-item").textContent`);
  check("@ can find a workspace directory", directoryRow.includes("reference-folder"), directoryRow);
  await evaluate(`document.querySelector("#context-ref-popup .context-ref-icon.directory").closest(".context-ref-item").dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }))`);
  check("file and directory become removable references", await evaluate(`document.querySelectorAll(".attach-chip.context-reference").length === 4`));

  console.log("== packaging and visible rendering ==");
  const packaged = await evaluate(`(async () => {
    const input = document.getElementById("input");
    input.value = "继续给出实施步骤";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    state.isStreaming = true;
    await sendCurrentInput();
    const item = queueState().items.pop();
    renderQueueChips();
    state.isStreaming = false;
    if (!item) return null;
    const parsed = parseUserMessage(item.message);
    appendBlock({ kind: "user", text: parsed.text, databaseRefs: parsed.databaseReferences, contextRefs: parsed.contextReferences, images: [] });
    const blocks = [...document.querySelectorAll("#chat .msg-user-line")];
    const block = blocks[blocks.length - 1];
    return {
      message: item.message,
      visibleText: parsed.text,
      refs: parsed.contextReferences,
      renderedText: block?.querySelector(".user-copy")?.textContent,
      renderedRefs: [...(block?.querySelectorAll(".user-context-ref") || [])].map((ref) => ref.textContent),
      renderedAll: block?.textContent,
    };
  })()`);
  check("send path appends the structured reference envelope", packaged && packaged.message.includes("<pi-desktop-chat-references>"), packaged);
  check("conversation, project, file and directory paths reach the model prompt", packaged && packaged.message.includes(REFERENCED_CONCLUSION) && packaged.message.includes(project) && packaged.message.includes(workspaceFile) && packaged.message.includes(workspaceDirectory), packaged);
  check("referenced reasoning stays out of the model prompt", packaged && !packaged.message.includes("引用中不可见的推理"), packaged);
  check("main process returns all four explicit reference kinds", packaged && packaged.refs.length === 4 && ["session", "project", "file", "directory"].every((kind) => packaged.refs.some((ref) => ref.kind === kind)), packaged);
  check("chat renders only prompt text and compact reference labels", packaged && packaged.renderedText === "继续给出实施步骤" && packaged.renderedRefs.some((text) => text.includes(TITLE)) && packaged.renderedRefs.some((text) => text.includes(projectName)) && packaged.renderedRefs.some((text) => text.includes("context-reference-demo.js")) && packaged.renderedRefs.some((text) => text.includes("reference-folder")) && !packaged.renderedAll.includes(REFERENCED_CONCLUSION), packaged);

  console.log("== keyboard dismissal and compact viewport ==");
  await send("Emulation.setDeviceMetricsOverride", { width: 1000, height: 640, deviceScaleFactor: 1, mobile: false });
  await evaluate(`(() => {
    const input = document.getElementById("input");
    input.value = "@";
    input.setSelectionRange(1, 1);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  })()`);
  await waitFor(`!document.getElementById("context-ref-popup").classList.contains("hidden")`, 5000, "compact picker");
  const compact = await evaluate(`(() => {
    const popup = document.getElementById("context-ref-popup").getBoundingClientRect();
    const composer = document.getElementById("composer").getBoundingClientRect();
    return { popup: { left: popup.left, right: popup.right, top: popup.top, bottom: popup.bottom }, composerTop: composer.top, width: innerWidth, height: innerHeight };
  })()`);
  check("picker fits the minimum viewport above the composer", compact.popup.left >= 0 && compact.popup.right <= compact.width && compact.popup.top >= 0 && compact.popup.bottom <= compact.height && compact.popup.bottom <= compact.composerTop, compact);
  const screenshot = await send("Page.captureScreenshot", { format: "png", fromSurface: true });
  fs.writeFileSync(SCREENSHOT, Buffer.from(screenshot.data, "base64"));
  await evaluate(`document.getElementById("input").dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`);
  check("Escape closes the picker without sending", await evaluate(`document.getElementById("context-ref-popup").classList.contains("hidden") && document.getElementById("input").value === "@"`));
  await send("Emulation.clearDeviceMetricsOverride");

  check("renderer raised no uncaught exception", exceptions.length === 0, exceptions);
  console.log(failures ? `\n${failures} chat reference checks failed` : `\nCHAT REFERENCE PASS\nScreenshot: ${SCREENSHOT}`);
  process.exitCode = failures ? 1 : 0;
}

main()
  .catch((error) => {
    console.error("TEST ERROR:", error.stack || error);
    process.exitCode = 2;
  })
  .finally(() => {
    if (socket) socket.close();
    try { fs.rmSync(FIXTURE_FILE, { force: true }); } catch { /* cleanup only */ }
    try { fs.rmSync(workspaceFile, { force: true }); } catch { /* cleanup only */ }
    try { fs.rmSync(workspaceDirectory, { recursive: true, force: true }); } catch { /* cleanup only */ }
  });
