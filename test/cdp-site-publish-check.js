// Git 页面一键发布端到端验证。
// 必须使用隔离 Electron 实例；测试只运行临时仓库中的假发布脚本，不建立 SSH 连接。
"use strict";

const { createCdpClient } = require("./cdp-client");

const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const { PUBLISH_TARGETS } = require("../tools/publish-targets");

const PORT = Number(process.env.CDP_PORT || 9688);
const TARGET_IDS = PUBLISH_TARGETS.map((target) => target.id);
const ARTIFACT_DIR = process.env.PI_TEST_ARTIFACT_DIR || os.tmpdir();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let failures = 0;
let ws;
let send;
let evaluate;

function check(name, condition, detail) {
  if (condition) console.log(`  OK ${name}`);
  else {
    failures += 1;
    console.log(`  FAIL ${name}${detail ? `: ${JSON.stringify(detail).slice(0, 700)}` : ""}`);
  }
}

async function waitFor(expression, timeoutMs = 30000) {
  const started = Date.now();
  while (!(await evaluate(expression))) {
    if (Date.now() - started > timeoutMs) throw new Error(`waitFor timed out: ${expression}`);
    await sleep(150);
  }
}

function createFixture() {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-desktop-site-publish-e2e-"));
  fs.mkdirSync(path.join(cwd, "tools"));
  fs.writeFileSync(path.join(cwd, "package.json"), `${JSON.stringify({ name: "pi-desktop", version: "0.0.1" }, null, 2)}\n`);
  fs.writeFileSync(path.join(cwd, "release-notes.js"), `"use strict";\n  const releases = [\n    { version: "0.0.1", date: "2026-01-01", title: "Fixture", highlights: ["Fixture"] },\n  ];\nmodule.exports = { currentVersion: releases[0].version, releases };\n`);
  fs.writeFileSync(path.join(cwd, "readme.md"), "fixture\n");
  fs.writeFileSync(
    path.join(cwd, "e2e-private-key"),
    "-----BEGIN OPENSSH PRIVATE KEY-----\nPI Desktop E2E fixture; never used for a real SSH connection\n-----END OPENSSH PRIVATE KEY-----\n",
  );
  fs.writeFileSync(path.join(cwd, "tools", "publish-site.js"), `"use strict";
const fs = require("fs");
const path = require("path");
const count = path.join(__dirname, "..", "spawn-count.txt");
fs.appendFileSync(count, "1\\n");
const targets = JSON.parse(process.env.PI_SITE_TARGETS || "[]");
if (JSON.stringify(targets.map((target) => target.id)) !== ${JSON.stringify(JSON.stringify(TARGET_IDS))} ||
    targets.some((target) => !fs.existsSync(target.identityFile || "")) ||
    process.env.PI_SITE_SSH_HOST || process.env.PI_SITE_REMOTE_ROOT ||
    process.env.PI_SITE_SSH_AUTH !== "key" ||
    process.env.PI_SITE_SSH_PASSWORD ||
    !fs.existsSync(process.env.PI_SITE_SSHPASS_PATH || "") || !fs.existsSync(process.env.PI_SITE_SSH_PATH || "")) {
  console.error("fixture environment mismatch");
  process.exit(2);
}
console.log("[site-publish] Running unit tests");
setTimeout(() => console.log("[site-publish] Building portable and update packages"), 250);
setTimeout(() => console.log("[site-publish] Creating the deployment archive"), 500);
setTimeout(() => console.log("[site-publish] Opening resumable SSH upload"), 750);
setTimeout(() => console.log("[site-publish] Public verification passed"), 1000);
setTimeout(() => process.exit(0), 1350);
`);
  const git = (args) => {
    const result = spawnSync("git", args, { cwd, encoding: "utf8", windowsHide: true });
    if (result.status !== 0) throw new Error(result.stderr || `git ${args.join(" ")} failed`);
  };
  git(["init", "-q"]);
  git(["config", "user.email", "e2e@pi-desktop.local"]);
  git(["config", "user.name", "PI Desktop E2E"]);
  git(["add", "."]);
  git(["commit", "-qm", "fixture release"]);
  return cwd;
}

async function screenshot(file) {
  const response = await send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
  fs.writeFileSync(file, Buffer.from(response.data, "base64"));
}

async function main() {
  const fixture = createFixture();
  try {
    const targets = await fetch(`http://127.0.0.1:${PORT}/json`).then((response) => response.json());
    const target = targets.find((item) => item.type === "page" && item.url.includes("index.html"));
    if (!target) throw new Error("index.html page not found");
    ws = new WebSocket(target.webSocketDebuggerUrl);
    ({ send, evaluate } = createCdpClient(ws));
    await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
    await send("Runtime.enable");
    await send("Page.enable");
    await send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await send("Page.reload", { ignoreCache: true });
    await waitFor(`!!document.getElementById("boot-screen") && document.getElementById("boot-screen").classList.contains("hidden") && !!window.GitPanel`);

    for (const publishTarget of PUBLISH_TARGETS) {
      const saved = await evaluate(`(async () => {
        const name = ${JSON.stringify(`发布服务器 E2E ${publishTarget.id}`)};
        const listed = await window.piDesktop.sshList();
        const existing = listed.ok && listed.connections.find((item) => item.name === name && item.authType === "key");
        return window.piDesktop.sshSave({
          name,
          host: ${JSON.stringify(publishTarget.host)},
          port: ${publishTarget.port},
          username: ${JSON.stringify(publishTarget.user)},
          authType: "key",
          keyPath: ${JSON.stringify(path.join(fixture, "e2e-private-key"))}
        }, existing ? existing.id : undefined);
      })()`);
      check(`isolated key-authenticated ${publishTarget.id} server is saved`, saved && saved.ok && saved.connection && saved.connection.authType === "key", saved);
    }

    await evaluate(`window.WorkspaceTabs.openGitTab(${JSON.stringify(fixture)})`);
    await waitFor(`!!document.getElementById("gp-site-publish") && document.getElementById("gp-site-publish").getBoundingClientRect().width > 0`);
    const header = await evaluate(`(() => {
      const button = document.getElementById("gp-site-publish");
      const rect = button.getBoundingClientRect();
      return { text: button.textContent.trim(), title: button.title, width: rect.width, visible: rect.width > 0 && rect.height > 0 };
    })()`);
    check("PI Desktop repository gets one publish button", header.visible && header.text === "发布" && header.width >= 70, header);

    await evaluate(`document.getElementById("gp-site-publish-options").click()`);
    await waitFor(`!!document.getElementById("gp-publish-start")`);
    const form = await evaluate(`(() => ({
      heading: document.querySelector("#app-modal h3").textContent,
      targets: [...document.querySelectorAll("[data-publish-target]")].map((row) => ({ id: row.dataset.publishTarget, text: row.textContent })),
      version: document.getElementById("gp-publish-version").value,
      notes: document.getElementById("gp-publish-notes").value,
      startDisabled: document.getElementById("gp-publish-start").disabled,
      overflow: document.getElementById("app-modal").scrollWidth > document.getElementById("app-modal").clientWidth + 1,
      hasSaveSettings: !!document.getElementById("gp-publish-save-config"),
    }))()`);
    check("release options show the next public version", form.heading === "发布 PI Desktop 更新包" && /^\d+\.\d+\.\d+$/.test(form.version) && form.version !== "0.0.1", form);
    check("fixed target is ready without a save-settings step", !form.startDisabled && !form.hasSaveSettings && !fs.existsSync(path.join(fixture, "spawn-count.txt")), form);
    check("every fixed release site and its SSH server are shown", PUBLISH_TARGETS.every((publishTarget) => form.targets.some((row) => (
      row.id === publishTarget.id && row.text.includes(publishTarget.baseUrl) && row.text.includes(`${publishTarget.user}@${publishTarget.host}:${publishTarget.port}`)
    ))), form);
    check("desktop release form has no horizontal overflow", !form.overflow, form);

    const selection = await evaluate(`(() => {
      const checks = [...document.querySelectorAll("[data-publish-target-check]")];
      const start = document.getElementById("gp-publish-start");
      const error = document.getElementById("gp-publish-form-error");
      const toggle = (check, value) => { check.checked = value; check.dispatchEvent(new Event("change")); };
      const before = checks.map((check) => check.checked);
      checks.forEach((check) => toggle(check, false));
      const none = { disabled: start.disabled, error: error.classList.contains("hidden") ? "" : error.textContent };
      toggle(checks[checks.length - 1], true);
      const single = start.disabled;
      checks.forEach((check) => toggle(check, true));
      return { count: checks.length, before, none, single, all: start.disabled };
    })()`);
    check("server checkboxes default to every site and gate the start button", (
      selection.count === PUBLISH_TARGETS.length && selection.before.every(Boolean) &&
      selection.none.disabled && selection.none.error.includes("至少选择一台") && !selection.single && !selection.all
    ), selection);

    const configShot = path.join(ARTIFACT_DIR, "pi-desktop-site-publish-config.png");
    await screenshot(configShot);
    const persisted = await evaluate(`(() => ({
      version: document.getElementById("gp-publish-version").value,
    }))()`);
    check("version is ready for direct publication", /^\d+\.\d+\.\d+$/.test(persisted.version) && persisted.version !== "0.0.1", persisted);
    console.log(`Configuration screenshot: ${configShot}`);

    await evaluate(`document.getElementById("gp-publish-cancel").click(); document.getElementById("gp-site-publish").click()`);
    await waitFor(`!!document.getElementById("gp-publish-log") || !!document.querySelector("#toasts .toast.error")`, 15000);
    const launchError = await evaluate(`document.querySelector("#toasts .toast.error")?.textContent || ""`);
    let launchDetail = "";
    if (launchError) {
      launchDetail = await evaluate(`(() => {
        document.querySelector("#toasts .toast.error .toast-detail-link")?.click();
        return document.getElementById("app-modal").textContent;
      })()`);
    }
    check("saved configuration starts without a launch error", !launchError, { launchError, launchDetail });
    if (launchError) throw new Error(launchDetail || launchError);
    await waitFor(`document.getElementById("gp-publish-log").textContent.includes("Running unit tests")`);
    const headerState = await evaluate(`(() => ({
      text: document.getElementById("gp-site-publish")?.textContent.trim(),
      log: document.getElementById("gp-publish-log")?.textContent.slice(-200),
    }))()`);
    check("one header click starts the running task", headerState.text === "发布中", headerState);

    await evaluate(`document.getElementById("gp-publish-background").click(); document.getElementById("gp-site-publish").click(); document.getElementById("gp-site-publish").click()`);
    await sleep(500);
    const countDuringRun = fs.readFileSync(path.join(fixture, "spawn-count.txt"), "utf8").trim().split(/\r?\n/).filter(Boolean).length;
    check("repeated clicks reopen progress without spawning a second publisher", countDuringRun === 1, { countDuringRun });

    await waitFor(`document.getElementById("gp-publish-log").textContent.includes("Opening resumable SSH upload")`);
    const running = await evaluate(`(() => ({
      phase: document.getElementById("gp-publish-phase").textContent.trim(),
      log: document.getElementById("gp-publish-log").textContent,
    }))()`);
    check("streaming log reaches the resumable upload phase", running.phase.includes("上传"), running);

    await waitFor(`!!document.getElementById("gp-publish-done")`, 10000);
    const finished = await evaluate(`(() => ({
      phase: document.getElementById("gp-publish-phase").textContent.trim(),
      header: document.getElementById("gp-site-publish").textContent.trim(),
      log: document.getElementById("gp-publish-log").textContent,
    }))()`);
    check("successful fixture returns the UI to idle", finished.phase === "更新包发布完成" && finished.header === "发布", finished);
    const publishedVersion = JSON.parse(fs.readFileSync(path.join(fixture, "package.json"), "utf8")).version;
    check("GUI atomically updates package.json to the selected release version", publishedVersion === persisted.version, { publishedVersion, selected: persisted.version });

    const desktopShot = path.join(ARTIFACT_DIR, "pi-desktop-site-publish-desktop.png");
    await screenshot(desktopShot);
    await send("Emulation.setDeviceMetricsOverride", { width: 1000, height: 760, deviceScaleFactor: 1, mobile: false });
    await sleep(250);
    const narrow = await evaluate(`(() => {
      const modal = document.getElementById("app-modal");
      const log = document.getElementById("gp-publish-log");
      const rect = modal.getBoundingClientRect();
      return {
        modalFits: rect.left >= 0 && rect.right <= innerWidth + 1,
        modalContentFits: modal.scrollWidth <= modal.clientWidth + 1,
        logFits: log.scrollWidth <= log.clientWidth + 1,
      };
    })()`);
    check("minimum supported viewport keeps modal and log inside the screen", narrow.modalFits && narrow.modalContentFits && narrow.logFits, narrow);
    const narrowShot = path.join(ARTIFACT_DIR, "pi-desktop-site-publish-narrow.png");
    await screenshot(narrowShot);
    console.log(`Desktop screenshot: ${desktopShot}`);
    console.log(`Narrow screenshot: ${narrowShot}`);

    await evaluate(`document.getElementById("gp-publish-done").click()`);
    const other = fs.mkdtempSync(path.join(os.tmpdir(), "pi-desktop-other-git-e2e-"));
    try {
      spawnSync("git", ["init", "-q"], { cwd: other, windowsHide: true });
      await evaluate(`window.WorkspaceTabs.openGitTab(${JSON.stringify(other)})`);
      await sleep(600);
      check("unrelated Git repositories do not show the release button", await evaluate(`!document.getElementById("gp-site-publish")`));
    } finally {
      fs.rmSync(other, { recursive: true, force: true });
    }

    console.log(failures ? `${failures} check(s) failed` : "All checks passed");
    process.exitCode = failures ? 1 : 0;
  } finally {
    try { ws?.close(); } catch { /* already closed */ }
    fs.rmSync(fixture, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
