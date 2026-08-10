// @ Skill reference end-to-end check. Always use an isolated instance:
//   HOME=C:/tmp/chat-skill-reference-e2e/home USERPROFILE=C:/tmp/chat-skill-reference-e2e/home \
//     PI_CODING_AGENT_DIR=C:/tmp/chat-skill-reference-e2e/agent node tools/start.js \
//     --remote-debugging-port=9812 --user-data-dir=C:/tmp/chat-skill-reference-e2e/udd
"use strict";

const { createCdpClient } = require("./cdp-client");

const fs = require("node:fs");
const path = require("node:path");

const PORT = Number(process.env.CDP_PORT || 9812);
const ROOT = process.env.CHAT_SKILL_REFERENCE_E2E_DIR || "C:/tmp/chat-skill-reference-e2e";
const AGENT_DIR = process.env.PI_CODING_AGENT_DIR || path.join(ROOT, "agent");
const HOME_DIR = path.join(ROOT, "home");
const SKILL_NAME = "e2e-deployment-review";
const SKILL_DIR = path.join(HOME_DIR, ".agents", "skills", SKILL_NAME);
const SKILL_FILE = path.join(SKILL_DIR, "SKILL.md");
const SKILL_DESCRIPTION = "Review deployment plans for capacity and rollback risks";
const SKILL_SECRET = "E2E_SKILL_BODY_MUST_STAY_HIDDEN";
const SCREENSHOT = path.join(ROOT, "chat-skill-reference.png");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let socket;
let send;
let evaluate;
let failures = 0;
const exceptions = [];

function check(name, condition, detail) {
  if (condition) console.log(`  ok - ${name}`);
  else {
    failures += 1;
    console.log(`  FAIL - ${name}${detail ? `: ${JSON.stringify(detail).slice(0, 900)}` : ""}`);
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

function writeSkill() {
  fs.mkdirSync(SKILL_DIR, { recursive: true });
  fs.writeFileSync(SKILL_FILE, [
    "---",
    `name: ${SKILL_NAME}`,
    `description: ${SKILL_DESCRIPTION}`,
    "---",
    "",
    "# Deployment Review",
    "",
    SKILL_SECRET,
    "",
  ].join("\n"));
}

async function applySkillEnabled(enabled) {
  return evaluate(`(async () => {
    const result = await api.extSetEnabled("skills", ${JSON.stringify(SKILL_FILE)}, ${enabled});
    if (result && result.bundle) applyConnectData(result.bundle);
    return { ok: !!(result && result.ok), restarted: !!(result && result.bundle), error: result && result.error };
  })()`);
}

async function setInput(value) {
  await evaluate(`(() => {
    const input = document.getElementById("input");
    input.value = ${JSON.stringify(value)};
    input.setSelectionRange(input.value.length, input.value.length);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  })()`);
}

async function main() {
  fs.mkdirSync(ROOT, { recursive: true });
  writeSkill();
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

  console.log("== active Pi skill discovery ==");
  const scanned = await evaluate(`api.extScan()`);
  check(
    "standard ~/.agents skill is listed without a pi-local copy",
    scanned.ok && scanned.resources.skills.some((skill) => skill.path === SKILL_FILE && skill.origin === "agents") &&
      !scanned.resources.skills.some((skill) => skill.path.includes(path.join(AGENT_DIR, "skills"))),
    scanned,
  );
  await evaluate(`document.getElementById("btn-extensions").click()`);
  await waitFor(`!!document.querySelector('.em-tab[data-tab="skills"]')`, 10000, "extension manager");
  await evaluate(`document.querySelector('.em-tab[data-tab="skills"]').click()`);
  await waitFor(
    `[...document.querySelectorAll(".em-row-path")].some((row) => row.textContent === ${JSON.stringify(SKILL_FILE)})`,
    10000,
    "standard skill row",
  );
  const managerState = await evaluate(`(() => {
    const row = [...document.querySelectorAll(".em-row")]
      .find((item) => item.querySelector(".em-row-path")?.textContent === ${JSON.stringify(SKILL_FILE)});
    return {
      title: row?.querySelector(".em-row-title")?.textContent || "",
      hint: document.querySelector("#em-content .em-hint")?.textContent || "",
      hasDelete: !!row?.querySelector(".em-del"),
    };
  })()`);
  check(
    "Skill manager shows the standard source and keeps it externally managed",
    managerState.title.includes("Agent Skills") && managerState.hint.includes(path.join(HOME_DIR, ".agents", "skills")) && !managerState.hasDelete,
    managerState,
  );
  await evaluate(`document.querySelector("#extensions-modal #em-close").click()`);
  const enabled = await applySkillEnabled(true);
  check("enabling the isolated skill hot-restarts the idle active channel", enabled.ok && enabled.restarted, enabled);
  await waitFor(
    `state.commands.some((command) => command.source === "skill" && command.name === ${JSON.stringify(`skill:${SKILL_NAME}`)})`,
    30000,
    "skill command after resource reload",
  );

  console.log("== normal @ search and @skills mode ==");
  await setInput(`@${SKILL_NAME.slice(4, 14)}`);
  await waitFor(`!!document.querySelector("#context-ref-popup .context-ref-icon.skill")`, 5000, "skill in normal search");
  const normalSearch = await evaluate(`(() => {
    const row = document.querySelector("#context-ref-popup .context-ref-icon.skill").closest(".context-ref-item");
    return { name: row.querySelector(".context-ref-name")?.textContent, description: row.querySelector(".context-ref-description")?.textContent };
  })()`);
  check("ordinary @keyword search includes active Skills", normalSearch.name === SKILL_NAME && normalSearch.description === SKILL_DESCRIPTION, normalSearch);

  await setInput("@skills");
  await waitFor(`!!document.querySelector("#context-ref-popup .context-ref-icon.skill")`, 5000, "@skills results");
  const skillMode = await evaluate(`(() => {
    const popup = document.getElementById("context-ref-popup");
    const box = popup.getBoundingClientRect();
    return {
      text: popup.textContent,
      skills: popup.querySelectorAll(".context-ref-icon.skill").length,
      sessions: popup.querySelectorAll(".context-ref-icon.session").length,
      projects: popup.querySelectorAll(".context-ref-icon.project").length,
      selected: popup.querySelector(".context-ref-item.selected")?.textContent,
      inViewport: box.left >= 0 && box.right <= innerWidth && box.top >= 0 && box.bottom <= innerHeight,
    };
  })()`);
  check("@skills opens a Skill-only picker", skillMode.skills >= 1 && skillMode.sessions === 0 && skillMode.projects === 0, skillMode);
  check("Skill row shows description and keyboard selection", skillMode.text.includes(SKILL_DESCRIPTION) && skillMode.selected.includes(SKILL_NAME) && skillMode.inViewport, skillMode);

  await send("Emulation.setDeviceMetricsOverride", { width: 1000, height: 640, deviceScaleFactor: 1, mobile: false });
  const compact = await evaluate(`(() => {
    const popup = document.getElementById("context-ref-popup").getBoundingClientRect();
    const composer = document.getElementById("composer").getBoundingClientRect();
    const topbar = document.getElementById("topbar").getBoundingClientRect();
    const topbarLeft = document.querySelector(".topbar-left").getBoundingClientRect();
    const topbarRight = document.querySelector(".topbar-right").getBoundingClientRect();
    return {
      left: popup.left, right: popup.right, top: popup.top, bottom: popup.bottom,
      composerTop: composer.top, width: innerWidth, height: innerHeight,
      topbar: { left: topbar.left, right: topbar.right },
      topbarLeft: { left: topbarLeft.left, right: topbarLeft.right },
      topbarRight: { left: topbarRight.left, right: topbarRight.right },
    };
  })()`);
  check("Skill picker fits above the composer at the minimum desktop viewport", compact.left >= 0 && compact.right <= compact.width && compact.top >= 0 && compact.bottom <= compact.height && compact.bottom <= compact.composerTop, compact);
  check("top bar controls do not overlap at the minimum desktop viewport", compact.topbarLeft.right <= compact.topbarRight.left && compact.topbarRight.right <= compact.topbar.right, compact);
  const screenshot = await send("Page.captureScreenshot", { format: "png", fromSurface: true });
  fs.writeFileSync(SCREENSHOT, Buffer.from(screenshot.data, "base64"));
  await evaluate(`document.getElementById("input").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }))`);
  await send("Emulation.clearDeviceMetricsOverride");
  await waitFor(`document.querySelectorAll(".attach-chip.context-reference .attach-context-badge.skill").length === 1`, 5000, "skill attachment");
  const selected = await evaluate(`({
    input: document.getElementById("input").value,
    chip: document.querySelector(".attach-chip.context-reference")?.textContent,
    duplicateAccepted: ChatComposer.addContextReference({ kind: "skill", target: "skill:other", label: "other", description: "other" }),
    chipCount: document.querySelectorAll(".attach-chip.context-reference").length
  })`);
  check("selection creates a removable Skill reference chip", selected.input === "" && selected.chip.includes(SKILL_NAME), selected);
  check("a second Skill is rejected without replacing the selected one", selected.duplicateAccepted === false && selected.chipCount === 1, selected);

  console.log("== validated send envelope and visible rendering ==");
  const packaged = await evaluate(`(async () => {
    const input = document.getElementById("input");
    input.value = "检查部署与回滚方案";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    state.isStreaming = true;
    await sendCurrentInput();
    const item = queueState().items.pop();
    renderQueueChips();
    state.isStreaming = false;
    if (!item) return null;
    const envelope = item.message.replace(/^\\/skill:${SKILL_NAME}\\s*/, "");
    const expanded = [
      ${JSON.stringify(`<skill name="${SKILL_NAME}" location="${SKILL_FILE}">`)},
      "References are relative to the Skill directory.",
      ${JSON.stringify(SKILL_SECRET)},
      "</skill>",
      "",
      envelope,
    ].join("\\n");
    const parsed = parseUserMessage(expanded);
    appendBlock({ kind: "user", text: parsed.text, databaseRefs: [], contextRefs: parsed.contextReferences, images: [] });
    const blocks = [...document.querySelectorAll("#chat .msg-user-line")];
    const block = blocks[blocks.length - 1];
    return {
      message: item.message,
      parsed,
      renderedText: block?.querySelector(".user-copy")?.textContent,
      renderedRefs: [...(block?.querySelectorAll(".user-context-ref.skill") || [])].map((ref) => ref.textContent),
      renderedAll: block?.textContent,
    };
  })()`);
  check("send path places the standard /skill:name command first", packaged && packaged.message.startsWith(`/skill:${SKILL_NAME} `), packaged);
  check("main-side validation contributes the trusted Skill path and description", packaged && packaged.message.includes(SKILL_FILE) && packaged.message.includes(SKILL_DESCRIPTION), packaged);
  check("expanded Skill renders as one compact label with the user prompt", packaged && packaged.parsed.contextReferences.length === 1 && packaged.renderedText === "检查部署与回滚方案" && packaged.renderedRefs[0] === SKILL_NAME, packaged);
  check("expanded SKILL.md body is hidden from chat", packaged && !packaged.renderedAll.includes(SKILL_SECRET), packaged);

  console.log("== real-time removal ==");
  const disabled = await applySkillEnabled(false);
  check("disabling the Skill hot-restarts the active channel", disabled.ok && disabled.restarted, disabled);
  await waitFor(
    `!state.commands.some((command) => command.source === "skill" && command.name === ${JSON.stringify(`skill:${SKILL_NAME}`)})`,
    30000,
    "skill removed after resource reload",
  );
  await setInput("@skills");
  await waitFor(`document.getElementById("context-ref-popup").textContent.includes("没有可用或匹配的 Skill")`, 5000, "empty @skills state");
  check("@skills updates immediately after disabling the resource", await evaluate(`!document.querySelector("#context-ref-popup .context-ref-icon.skill")`));

  check("renderer raised no uncaught exception", exceptions.length === 0, exceptions);
  console.log(failures ? `\n${failures} Skill reference checks failed` : `\nCHAT SKILL REFERENCE PASS\nScreenshot: ${SCREENSHOT}`);
  process.exitCode = failures ? 1 : 0;
}

main()
  .catch((error) => {
    console.error("TEST ERROR:", error.stack || error);
    process.exitCode = 2;
  })
  .finally(() => {
    if (socket) socket.close();
    try { fs.rmSync(SKILL_DIR, { recursive: true, force: true }); } catch { /* cleanup only */ }
  });
