// Codex 配置导入端到端验证。
// 前置：使用独立配置启动：
//   PI_CODING_AGENT_DIR=C:/tmp/codex-import-e2e/agent CODEX_HOME=C:/tmp/codex-import-e2e/codex \
//     HOME=C:/tmp/codex-import-e2e/home USERPROFILE=C:/tmp/codex-import-e2e/home \
//     node tools/start.js --remote-debugging-port=9888 --user-data-dir=C:/tmp/codex-import-e2e/udd
"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");

const PORT = Number(process.env.CDP_PORT || 9888);
const AGENT_DIR = process.env.PI_CODING_AGENT_DIR || path.join(os.tmpdir(), "codex-import-e2e", "agent");
const CODEX_HOME = process.env.CODEX_HOME || path.join(os.tmpdir(), "codex-import-e2e", "codex");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let ws;
let nextId = 0;
let failures = 0;
const pending = new Map();

function check(name, condition, detail) {
  if (condition) console.log(`  PASS ${name}`);
  else {
    failures++;
    console.log(`  FAIL ${name}${detail ? `: ${JSON.stringify(detail).slice(0, 400)}` : ""}`);
  }
}

function send(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = ++nextId;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
}

async function evaluate(expression) {
  const response = await send("Runtime.evaluate", {
    expression,
    returnByValue: true,
    awaitPromise: true,
  });
  if (response.exceptionDetails) throw new Error(JSON.stringify(response.exceptionDetails).slice(0, 800));
  return response.result ? response.result.value : undefined;
}

async function waitFor(expression, timeoutMs = 20000, label = expression) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await evaluate(expression)) return;
    await sleep(250);
  }
  throw new Error(`waitFor timeout: ${label}`);
}

async function main() {
  const targets = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json();
  const target = targets.find((item) => item.type === "page" && item.url.includes("index.html"));
  if (!target) throw new Error("pi desktop CDP page not found");
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  ws.onmessage = (event) => {
    const message = JSON.parse(event.data);
    if (!message.id || !pending.has(message.id)) return;
    pending.get(message.id).resolve(message.result || {});
    pending.delete(message.id);
  };
  await send("Page.enable");

  await evaluate(`document.getElementById("btn-extensions").click()`);
  await waitFor(`!!document.querySelector('.em-import-codex[data-import-type="context"]')`, 20000, "context import button");
  const contextState = await evaluate(`({
    title: document.querySelector(".em-import-title").textContent,
    desc: document.querySelector(".em-import-desc").textContent,
    button: document.querySelector('.em-import-codex[data-import-type="context"]').textContent
  })`);
  check("Codex override context is discovered", contextState.title.includes("AGENTS.override.md"), contextState);
  check("Context import starts as a non-overwrite action", contextState.button.includes("从 Codex 导入"), contextState);

  await evaluate(`document.querySelector('.em-import-codex[data-import-type="context"]').click()`);
  await waitFor(`document.querySelector('.em-import-codex[data-import-type="context"]').textContent.includes("覆盖导入") && [...document.querySelectorAll(".em-row-title")].some(el => el.textContent.includes("AGENTS.md") && el.textContent.includes("生效中"))`, 25000, "imported context row");
  check("Context file was copied", fs.readFileSync(path.join(AGENT_DIR, "AGENTS.md"), "utf8").includes("Codex override E2E"));
  check(
    "Context UI immediately switches to overwrite state",
    await evaluate(`document.querySelector('.em-import-codex[data-import-type="context"]').textContent.includes("覆盖导入")`)
  );

  const switchState = await evaluate(`(async () => {
    const tabs = document.querySelector("#extensions-modal .em-tabs");
    const modal = document.getElementById("extensions-modal");
    let loadingShown = false;
    const observer = new MutationObserver(() => {
      if (modal.querySelector(".pv-loading")) loadingShown = true;
    });
    observer.observe(modal, { childList: true, subtree: true });
    const skillsTab = document.querySelector('.em-tab[data-tab="skills"]');
    skillsTab.focus();
    skillsTab.click();
    await Promise.resolve();
    observer.disconnect();
    return {
      sameTabs: document.querySelector("#extensions-modal .em-tabs") === tabs,
      loadingShown,
      active: document.querySelector(".em-tab.active")?.dataset.tab || "",
      focused: document.activeElement?.dataset?.tab || ""
    };
  })()`);
  check("Tab switch keeps the modal shell stable", switchState.sameTabs, switchState);
  check("Tab switch does not show the scanning placeholder", !switchState.loadingShown, switchState);
  check("Tab switch updates selection without losing focus", switchState.active === "skills" && switchState.focused === "skills", switchState);
  await waitFor(`!!document.querySelector('.em-import-codex[data-import-type="skills"]')`, 20000, "skills import button");
  const skillState = await evaluate(`({
    title: document.querySelector(".em-import-title").textContent,
    desc: document.querySelector(".em-import-desc").textContent,
    paths: [...document.querySelectorAll(".em-import-main .em-row-path")].map(el => el.textContent),
    button: document.querySelector('.em-import-codex[data-import-type="skills"]').textContent
  })`);
  check("Two user skills are discovered", skillState.title.includes("2 项"), skillState);
  check("Duplicate source path is reported", skillState.title.includes("1 项来源重复"), skillState);
  check("Standard and legacy skill directories are both shown", skillState.paths.some(text => text.includes("~/.agents/skills")) && skillState.paths.some(text => text.includes("$CODEX_HOME/skills")), skillState);
  check("One same-name skill is reported", skillState.title.includes("1 项同名"), skillState);
  check("Only the new skill is offered on the first import", skillState.button.includes("导入 1 个新技能"), skillState);
  check("System skills are explicitly excluded", skillState.desc.includes(".system") && skillState.desc.includes("不会导入"), skillState);

  await evaluate(`document.querySelector('.em-import-codex[data-import-type="skills"]').click()`);
  await waitFor(`[...document.querySelectorAll(".em-row-title")].some(el => el.textContent.includes("review")) && [...document.querySelectorAll(".em-row-title")].some(el => el.textContent.includes("deploy")) && document.querySelector('.em-import-codex[data-import-type="skills"]').textContent.includes("覆盖导入")`, 25000, "imported skills list");
  check("Initial import does not overwrite a same-name skill", fs.readFileSync(path.join(AGENT_DIR, "skills", "review", "SKILL.md"), "utf8").includes("Existing review E2E"));
  check("New skill was copied from ~/.agents/skills", fs.readFileSync(path.join(AGENT_DIR, "skills", "collections", "deploy", "SKILL.md"), "utf8").includes("Deploy from agents"));
  check("Codex system skills were not copied", !fs.existsSync(path.join(AGENT_DIR, "skills", ".system")));

  fs.writeFileSync(path.join(CODEX_HOME, "skills", "review", "SKILL.md"), "# Review E2E v2\n");
  await evaluate(`document.querySelector('.em-import-codex[data-import-type="skills"]').click()`);
  await waitFor(`!document.getElementById("app-modal-overlay").classList.contains("hidden")`, 5000, "overwrite confirmation");
  const confirmText = await evaluate(`document.getElementById("app-modal").textContent`);
  check("Same-name skills require overwrite confirmation", confirmText.includes("2 个同名技能") && confirmText.includes("完整替换"), confirmText);
  await evaluate(`document.querySelector("#app-modal .btn-stop").click()`);
  await waitFor(`document.getElementById("app-modal-overlay").classList.contains("hidden")`, 5000, "confirmation closed");
  await waitFor(`!document.querySelector('.em-import-codex[data-import-type="skills"]').disabled`, 25000, "skills refreshed");
  check("Confirmed overwrite updates skill contents", fs.readFileSync(path.join(AGENT_DIR, "skills", "review", "SKILL.md"), "utf8").includes("v2"));
  check("Confirmed overwrite copies the complete skill directory", fs.existsSync(path.join(AGENT_DIR, "skills", "review", "scripts", "run.js")));

  console.log(failures ? `CODEX IMPORT E2E FAIL (${failures})` : "CODEX IMPORT E2E PASS");
  process.exit(failures ? 1 : 0);
}

main().catch((error) => {
  console.error("CODEX IMPORT E2E ERROR:", error.message || error);
  process.exit(1);
});
