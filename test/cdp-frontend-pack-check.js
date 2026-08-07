// Git 页面前端一键打包端到端验证。
// 必须使用隔离 Electron 实例；测试只在临时仓库执行本地 fixture build 脚本。
"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const zlib = require("node:zlib");
const { spawnSync } = require("node:child_process");

const PORT = Number(process.env.CDP_PORT || 9699);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const pending = new Map();
let messageId = 0;
let failures = 0;
let ws;

function check(name, condition, detail) {
  if (condition) console.log(`  OK ${name}`);
  else {
    failures += 1;
    console.log(`  FAIL ${name}${detail ? `: ${JSON.stringify(detail).slice(0, 700)}` : ""}`);
  }
}

function send(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = ++messageId;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
}

async function evaluate(expression) {
  const response = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
  if (response.exceptionDetails) throw new Error(`${JSON.stringify(response.exceptionDetails).slice(0, 800)}\n${expression.slice(0, 500)}`);
  return response.result ? response.result.value : undefined;
}

async function waitFor(expression, timeoutMs = 30000) {
  const started = Date.now();
  while (!(await evaluate(expression))) {
    if (Date.now() - started > timeoutMs) throw new Error(`waitFor timed out: ${expression}`);
    await sleep(150);
  }
}

function createFixture() {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-desktop-frontend-pack-e2e-"));
  const packageJson = {
    name: "frontend-pack-e2e",
    private: true,
    scripts: { build: "node build.js" },
  };
  fs.writeFileSync(path.join(cwd, "package.json"), `${JSON.stringify(packageJson, null, 2)}\n`);
  fs.writeFileSync(path.join(cwd, "dist.zip"), "previous artifact");
  fs.writeFileSync(path.join(cwd, "build.js"), `"use strict";
const fs = require("node:fs");
const path = require("node:path");
console.log("fixture build started");
setTimeout(() => {
  fs.mkdirSync(path.join(__dirname, "dist", "assets"), { recursive: true });
  fs.writeFileSync(path.join(__dirname, "dist", "index.html"), "<main>fresh build</main>\\n");
  fs.writeFileSync(path.join(__dirname, "dist", "assets", "app.js"), "console.log('fresh');\\n");
  console.log("fixture build completed");
}, 450);
setTimeout(() => process.exit(0), 700);
`);
  const git = (args) => {
    const result = spawnSync("git", args, { cwd, encoding: "utf8", windowsHide: true });
    if (result.status !== 0) throw new Error(result.stderr || `git ${args.join(" ")} failed`);
  };
  git(["init", "-q"]);
  git(["config", "user.email", "e2e@pi-desktop.local"]);
  git(["config", "user.name", "PI Desktop E2E"]);
  git(["add", "."]);
  git(["commit", "-qm", "frontend fixture"]);
  return cwd;
}

function readZipFile(archiveFile, expectedName) {
  const archive = fs.readFileSync(archiveFile);
  let offset = 0;
  while (offset + 46 <= archive.length && archive.readUInt32LE(offset) !== 0x02014b50) offset += 1;
  while (offset + 46 <= archive.length && archive.readUInt32LE(offset) === 0x02014b50) {
    const method = archive.readUInt16LE(offset + 10);
    const compressedSize = archive.readUInt32LE(offset + 20);
    const nameLength = archive.readUInt16LE(offset + 28);
    const extraLength = archive.readUInt16LE(offset + 30);
    const commentLength = archive.readUInt16LE(offset + 32);
    const localOffset = archive.readUInt32LE(offset + 42);
    const name = archive.subarray(offset + 46, offset + 46 + nameLength).toString("utf8");
    if (name === expectedName) {
      const localNameLength = archive.readUInt16LE(localOffset + 26);
      const localExtraLength = archive.readUInt16LE(localOffset + 28);
      const dataOffset = localOffset + 30 + localNameLength + localExtraLength;
      const compressed = archive.subarray(dataOffset, dataOffset + compressedSize);
      return (method === 8 ? zlib.inflateRawSync(compressed) : compressed).toString("utf8");
    }
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return null;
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
    await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
    ws.onmessage = (event) => {
      const message = JSON.parse(event.data);
      const request = pending.get(message.id);
      if (!request) return;
      pending.delete(message.id);
      request.resolve(message.result || {});
    };
    await send("Runtime.enable");
    await send("Page.enable");
    await send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await send("Page.reload", { ignoreCache: true });
    await waitFor(`document.getElementById("boot-screen")?.classList.contains("hidden") && !!window.GitPanel`, 60000);

    await evaluate(`window.GitPanel.openContext(${JSON.stringify(fixture)})`);
    await waitFor(`!!document.getElementById("gp-frontend-pack")`);
    const idle = await evaluate(`(() => {
      const button = document.getElementById("gp-frontend-pack");
      const rect = button.getBoundingClientRect();
      return { text: button.textContent.trim(), title: button.title, visible: rect.width > 0 && rect.height > 0 };
    })()`);
    check("frontend repository gets the package action", idle.visible && idle.text === "打包" && idle.title.includes("dist.zip"), idle);

    await evaluate(`document.getElementById("gp-frontend-pack").click()`);
    await waitFor(`!!document.getElementById("gp-frontend-pack-log")`);
    await waitFor(`document.getElementById("gp-frontend-pack-log").textContent.includes("fixture build started")`);
    const running = await evaluate(`(() => ({
      button: document.getElementById("gp-frontend-pack").textContent.trim(),
      phase: document.getElementById("gp-frontend-pack-phase").textContent.trim(),
      overflow: document.getElementById("app-modal").scrollWidth > document.getElementById("app-modal").clientWidth + 1,
    }))()`);
    check("one click starts npm build with live state", running.button === "打包中" && running.phase.includes("构建") && !running.overflow, running);

    await evaluate(`document.getElementById("gp-frontend-pack-background").click(); document.getElementById("gp-frontend-pack").click()`);
    await waitFor(`!!document.getElementById("gp-frontend-pack-log")`);
    await waitFor(`!!document.getElementById("gp-frontend-pack-done")`, 30000);
    const finished = await evaluate(`(() => ({
      phase: document.getElementById("gp-frontend-pack-phase").textContent.trim(),
      button: document.getElementById("gp-frontend-pack").textContent.trim(),
      log: document.getElementById("gp-frontend-pack-log").textContent,
      artifact: document.querySelector(".gp-frontend-pack-artifact")?.textContent || "",
    }))()`);
    check("build and compression finish in the same task", finished.phase === "打包完成" && finished.log.includes("旧文件已覆盖"), finished);
    check("header returns to idle and shows the artifact", finished.button === "打包" && finished.artifact.includes("dist.zip"), finished);
    check("dist.zip is replaced with the fresh build", readZipFile(path.join(fixture, "dist.zip"), "index.html") === "<main>fresh build</main>\n");

    const desktopShot = path.join(os.tmpdir(), "pi-desktop-frontend-pack-desktop.png");
    await screenshot(desktopShot);
    await send("Emulation.setDeviceMetricsOverride", { width: 1000, height: 760, deviceScaleFactor: 1, mobile: false });
    await sleep(250);
    const narrow = await evaluate(`(() => {
      const modal = document.getElementById("app-modal");
      const rect = modal.getBoundingClientRect();
      const button = document.getElementById("gp-frontend-pack");
      return {
        modalVisible: rect.width > 0 && rect.height > 0,
        modalOverflow: modal.scrollWidth > modal.clientWidth + 1,
        buttonVisible: button.getBoundingClientRect().width > 0,
        bodyOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
      };
    })()`);
    check("narrow Git view keeps the action and progress readable", narrow.modalVisible && narrow.buttonVisible && !narrow.modalOverflow && !narrow.bodyOverflow, narrow);
    const narrowShot = path.join(os.tmpdir(), "pi-desktop-frontend-pack-narrow.png");
    await screenshot(narrowShot);
    console.log(`  screenshots: ${desktopShot}, ${narrowShot}`);
  } finally {
    try { ws?.close(); } catch { /* ignore */ }
    fs.rmSync(fixture, { recursive: true, force: true, maxRetries: 3 });
  }
  if (failures) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
