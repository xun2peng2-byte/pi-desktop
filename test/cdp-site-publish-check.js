// Git 页面一键发布端到端验证。
// 必须使用隔离 Electron 实例；测试只运行临时仓库中的假发布脚本，不建立 SSH 连接。
"use strict";

const { createCdpClient } = require("./cdp-client");

const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const PORT = Number(process.env.CDP_PORT || 9688);
const PUBLISH_HOST = "deploy.e2e.test";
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
if (process.env.PI_SITE_SSH_HOST !== "${PUBLISH_HOST}" || process.env.PI_SITE_SSH_AUTH !== "key" ||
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

    const saved = await evaluate(`(async () => {
      const listed = await window.piDesktop.sshList();
      const existing = listed.ok && listed.connections.find((item) => item.name === "发布服务器 E2E" && item.authType === "key");
      if (existing) return { ok: true, connection: existing, reused: true };
      return window.piDesktop.sshSave({
        name: "发布服务器 E2E",
        host: ${JSON.stringify(PUBLISH_HOST)},
        port: 22,
        username: "root",
        authType: "key",
        keyPath: ${JSON.stringify(path.join(fixture, "e2e-private-key"))}
      });
    })()`);
    check("isolated key-authenticated publish server is saved", saved && saved.ok && saved.connection && saved.connection.authType === "key", saved);

    await evaluate(`window.GitPanel.openContext(${JSON.stringify(fixture)})`);
    await waitFor(`!!document.getElementById("gp-site-publish")`);
    const header = await evaluate(`(() => {
      const button = document.getElementById("gp-site-publish");
      const rect = button.getBoundingClientRect();
      return { text: button.textContent.trim(), title: button.title, width: rect.width, visible: rect.width > 0 && rect.height > 0 };
    })()`);
    check("PI Desktop repository gets one publish button", header.visible && header.text === "发布" && header.width >= 70, header);

    await evaluate(`document.getElementById("gp-site-publish").click()`);
    await waitFor(`!!document.getElementById("gp-publish-start")`);
    const form = await evaluate(`(() => ({
      heading: document.querySelector("#app-modal h3").textContent,
      baseUrl: document.getElementById("gp-publish-base-url").value,
      version: document.getElementById("gp-publish-version").value,
      notes: document.getElementById("gp-publish-notes").value,
      connection: document.getElementById("gp-publish-connection").textContent,
      configuredConnection: document.getElementById("gp-publish-connection").dataset.value,
      target: document.getElementById("gp-publish-target").textContent,
      startDisabled: document.getElementById("gp-publish-start").disabled,
      overflow: document.getElementById("app-modal").scrollWidth > document.getElementById("app-modal").clientWidth + 1,
      passwordOption: document.getElementById("gp-publish-connection-menu").textContent.includes("密码"),
    }))()`);
    check("unconfigured form keeps a valid local version until the website is verified", form.heading === "发布 PI Desktop" && form.version === "0.0.1", form);
    check("an unconfigured direct click opens settings without publishing", form.startDisabled && !fs.existsSync(path.join(fixture, "spawn-count.txt")), form);
    check("settings prefill the website and available SSH server", form.baseUrl === "http://175.16.7.116:10987" && form.connection.includes("发布服务器 E2E") && form.configuredConnection === saved.connection.id && form.target.includes(`root@${PUBLISH_HOST}:22`) && !form.passwordOption, form);
    check("desktop release form has no horizontal overflow", !form.overflow, form);

    const configShot = path.join(os.tmpdir(), "pi-desktop-site-publish-config.png");
    await screenshot(configShot);
    await evaluate(`document.getElementById("gp-publish-connection").click()`);
    await waitFor(`document.getElementById("gp-publish-connection").getAttribute("aria-expanded") === "true"`);
    const picker = await evaluate(`(() => ({
      role: document.getElementById("gp-publish-connection-menu").getAttribute("role"),
      options: document.querySelectorAll("#gp-publish-connection-menu [role=option]").length,
      selected: document.querySelectorAll("#gp-publish-connection-menu [aria-selected=true]").length,
    }))()`);
    check("server picker is a themed single-select listbox", picker.role === "listbox" && picker.options === 1 && picker.selected === 1, picker);
    await evaluate(`document.getElementById("gp-publish-connection").dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`);
    check("Escape closes the server picker and restores focus", await evaluate(`document.getElementById("gp-publish-connection").getAttribute("aria-expanded") === "false" && document.activeElement === document.getElementById("gp-publish-connection")`));

    const dirty = await evaluate(`(() => {
      const input = document.getElementById("gp-publish-base-url");
      input.value += "/";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      return document.getElementById("gp-publish-start").disabled;
    })()`);
    check("changing the target blocks publication until it is saved", dirty);
    await evaluate(`document.getElementById("gp-publish-save-config").click()`);
    await waitFor(`document.getElementById("gp-publish-save-config").textContent.trim() === "保存设置" && !document.getElementById("gp-publish-start").disabled`);
    const persisted = await evaluate(`(() => ({
      baseUrl: document.getElementById("gp-publish-base-url").value,
      connectionId: document.getElementById("gp-publish-connection").dataset.value,
      version: document.getElementById("gp-publish-version").value,
    }))()`);
    check("saved target is normalized and becomes the direct-publish default", persisted.baseUrl === "http://175.16.7.116:10987" && persisted.connectionId === saved.connection.id && /^\d+\.\d+\.\d+$/.test(persisted.version) && persisted.version !== "0.0.1", persisted);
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
    check("one header click starts the running task", await evaluate(`document.getElementById("gp-site-publish").textContent.trim() === "发布中"`));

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
    check("successful fixture returns the UI to idle", finished.phase === "发布完成" && finished.header === "发布", finished);
    const publishedVersion = JSON.parse(fs.readFileSync(path.join(fixture, "package.json"), "utf8")).version;
    check("GUI atomically updates package.json to the selected release version", publishedVersion === persisted.version, { publishedVersion, selected: persisted.version });

    const desktopShot = path.join(os.tmpdir(), "pi-desktop-site-publish-desktop.png");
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
    const narrowShot = path.join(os.tmpdir(), "pi-desktop-site-publish-narrow.png");
    await screenshot(narrowShot);
    console.log(`Desktop screenshot: ${desktopShot}`);
    console.log(`Narrow screenshot: ${narrowShot}`);

    await evaluate(`document.getElementById("gp-publish-done").click()`);
    const other = fs.mkdtempSync(path.join(os.tmpdir(), "pi-desktop-other-git-e2e-"));
    try {
      spawnSync("git", ["init", "-q"], { cwd: other, windowsHide: true });
      await evaluate(`window.GitPanel.openContext(${JSON.stringify(other)})`);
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
