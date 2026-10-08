"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const { verifyNativeUsageParserBundle } = require("../src/main/usage-native");
const { chromium } = require("playwright-core");
const { bundledRuntimeDir } = require("../src/main/runtime-root");

assert.ok(process.env.PI_TEST_ROOT && process.env.PI_TEST_ARTIFACT_DIR, "必须通过 test_run 隔离运行");
const payload = path.join(process.env.PI_TEST_ROOT, "payload");
const appRoot = path.resolve(process.env.PACKAGED_APP || path.join(payload, "pi-desktop-win32-x64"));
const relativeApp = path.relative(process.env.PI_TEST_ROOT, appRoot);
assert.ok(relativeApp && !relativeApp.startsWith("..") && !path.isAbsolute(relativeApp), "打包测试目录必须属于当前隔离任务");
const executable = path.join(appRoot, "pi-desktop.exe");
const userData = path.join(process.env.PI_TEST_ROOT, "packaged-user-data");
const artifacts = process.env.PI_TEST_ARTIFACT_DIR;
let port;

function findFile(root, name, depth = 5) {
  if (depth < 0 || !fs.existsSync(root)) return null;
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const file = path.join(root, entry.name);
    if (entry.isFile() && entry.name.toLowerCase() === name.toLowerCase()) return file;
    if (entry.isDirectory()) {
      const nested = findFile(file, name, depth - 1);
      if (nested) return nested;
    }
  }
  return null;
}

function fetchJson(url) {
  return new Promise((resolve, reject) => {
    const request = http.get(url, { timeout: 1500 }, (response) => {
      let body = "";
      response.on("data", (chunk) => { body += chunk; });
      response.on("end", () => {
        try { resolve(JSON.parse(body)); }
        catch (error) { reject(error); }
      });
    });
    request.on("timeout", () => request.destroy(new Error("timeout")));
    request.on("error", reject);
  });
}

async function waitForCdp(child) {
  const started = Date.now();
  while (Date.now() - started < 60000) {
    if (child.exitCode !== null) throw new Error(`应用提前退出，代码 ${child.exitCode}`);
    try {
      port = Number(fs.readFileSync(path.join(userData, "DevToolsActivePort"), "utf8").split(/\r?\n/)[0]);
      const pages = await fetchJson(`http://127.0.0.1:${port}/json/list`);
      if (Array.isArray(pages) && pages.some((page) => page.type === "page")) return pages;
    } catch {
      // Startup is still in progress.
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error("等待打包应用启动超时");
}

async function waitForPiChannel(child, smokeLog) {
  const started = Date.now();
  while (Date.now() - started < 60000) {
    if (child.exitCode !== null) throw new Error(`应用提前退出，代码 ${child.exitCode}`);
    const log = fs.existsSync(smokeLog) ? fs.readFileSync(smokeLog, "utf8") : "";
    if (/channel bundle (?:hit|miss)/.test(log)) return;
    if (/startup prewarm failed/.test(log)) throw new Error(`Pi 频道启动失败：\n${log}`);
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error("等待打包应用 Pi 频道就绪超时");
}

async function main() {
  const archive = path.resolve(process.env.PACKAGED_ZIP || "release/pi-desktop-win32-x64.zip");
  if (!process.env.PACKAGED_APP) {
    fs.mkdirSync(payload, { recursive: true });
    const extracted = spawnSync("C:/Windows/System32/tar.exe", ["-xf", archive.replace(/\\/g, "/"), "-C", payload.replace(/\\/g, "/")], {
      encoding: "utf8", windowsHide: true,
    });
    assert.equal(extracted.status, 0, extracted.stderr || "绿色包解压失败");
  }
  const application = path.join(appRoot, "resources", "app");
  const required = [
    executable,
    path.join(appRoot, "resources", "app", "package.json"),
    path.join(appRoot, "resources", "app", "update.json"),
    path.join(bundledRuntimeDir(application, "pi"), "dist", "cli.js"),
    path.join(appRoot, "resources", "app", "runtime", "ssh", "win32-x64", "sshpass.exe"),
    path.join(appRoot, "resources", "app", "runtime", "ssh", "win32-x64", "ssh.exe"),
    path.join(appRoot, "resources", "app", "runtime", "ssh", "win32-x64", "sftp.exe"),
  ];
  for (const file of required) {
    if (!fs.existsSync(file)) throw new Error(`打包文件缺失：${file}`);
  }
  const nativeUsage = verifyNativeUsageParserBundle({
    appRoot: path.join(appRoot, "resources", "app"),
    platform: "win32",
    arch: "x64",
  });
  const bundledNode = findFile(path.join(bundledRuntimeDir(application, "node"), "win-x64"), "node.exe");
  if (!bundledNode) throw new Error("打包文件缺少便携 Node");

  const update = JSON.parse(fs.readFileSync(path.join(appRoot, "resources", "app", "update.json"), "utf8"));
  if (update.manifestUrl !== "http://175.16.7.116:10987/update/win32-x64/latest.json") {
    throw new Error(`更新地址不正确：${update.manifestUrl || "缺失"}`);
  }

  fs.mkdirSync(userData, { recursive: true });
  const smokeLog = path.join(userData, "packaged-startup.log");
  const environment = {
    ...process.env,
    PATH: "C:\\Windows\\System32",
    Path: "C:\\Windows\\System32",
    PI_DESKTOP_SMOKE_LOG: smokeLog,
  };
  delete environment.NODE;
  delete environment.NODE_PATH;
  delete environment.ELECTRON_RUN_AS_NODE;
  delete environment.PI_CLI_PATH;
  delete environment.PI_DESKTOP_RUNTIME_ROOT;
  delete environment.PI_DESKTOP_BUNDLED_ROOT;
  const child = spawn(executable, ["--remote-debugging-port=0", `--user-data-dir=${userData}`], {
    detached: true,
    env: environment,
    stdio: "ignore",
    windowsHide: true,
  });
  let browser;
  try {
    const pages = await waitForCdp(child);
    await waitForPiChannel(child, smokeLog);
    const pageTitles = pages.filter((page) => page.type === "page").map((page) => page.title);
    if (!pageTitles.includes("PI Desktop")) {
      throw new Error(`打包应用标题不正确：${pageTitles.join(", ") || "缺失"}`);
    }
    if (fs.existsSync(path.join(userData, "runtime"))) {
      throw new Error("打包应用仍创建了跨安装共享的旧 runtime 目录");
    }
    const packageJson = JSON.parse(fs.readFileSync(path.join(appRoot, "resources", "app", "package.json"), "utf8"));
    assert.equal(packageJson.version, require("../package.json").version);
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
    const page = browser.contexts()[0].pages().find((item) => item.url().includes("index.html"));
    assert.ok(page, "未找到打包应用页面");
    assert.doesNotMatch(await page.locator("body").innerText(), /pi 启动失败|ERR_MODULE_NOT_FOUND|Cannot find package/);
    const acknowledged = page.getByRole("button", { name: "知道了", exact: true });
    if (await acknowledged.isVisible()) await acknowledged.click();
    if (process.env.PACKAGED_EXPECT_REPAIR === "1") {
      assert.match(fs.readFileSync(smokeLog, "utf8"), /startup Pi runtime ready: repaired/);
      const actual = await page.evaluate(() => window.piDesktop.versionInfo());
      const restoredPi = path.dirname(path.dirname(actual.pi.cliPath));
      assert.ok(fs.existsSync(path.join(restoredPi, "node_modules", "cross-spawn", "package.json")), "Pi 直接依赖未恢复");
      assert.ok(fs.existsSync(path.join(restoredPi, "node_modules", "chalk", "source", "vendor", "ansi-styles", "index.js")), "Pi 内部 vendor 依赖未恢复");
      const nodeRoot = path.join(path.dirname(restoredPi), "node");
      const { nodeExeAt, npmCliPath } = require("../tools/node-runtime");
      const node = nodeExeAt(nodeRoot);
      const npm = spawnSync(node, [npmCliPath(node), "--version"], { cwd: nodeRoot, env: environment, encoding: "utf8", windowsHide: true });
      assert.equal(npm.status, 0, npm.stderr || "包内完整 npm 未恢复");
    }
    if (process.env.PACKAGED_EXPECT_FILES) {
      for (const [file, value] of JSON.parse(fs.readFileSync(process.env.PACKAGED_EXPECT_FILES, "utf8"))) {
        assert.equal(fs.readFileSync(file, "utf8"), value, `用户数据被修改：${file}`);
      }
    }
    await page.screenshot({ path: path.join(artifacts, "packaged-startup.png") });
    fs.writeFileSync(path.join(artifacts, "packaged-startup.json"), JSON.stringify({ version: packageJson.version, archive, appRoot, node: bundledNode, port, rpc: true }, null, 2));
    process.stdout.write(`打包应用已在无 Node PATH 环境启动：${pageTitles.join(", ")}\n`);
    process.stdout.write("Pi RPC 频道已完成 get_state 与首屏加载\n");
    process.stdout.write(`便携 Node：${bundledNode}\n`);
    process.stdout.write(`Rust 用量解析器：${nativeUsage.available ? "已校验" : "JavaScript 回退"}\n`);
  } finally {
    if (fs.existsSync(smokeLog)) fs.copyFileSync(smokeLog, path.join(artifacts, "packaged-startup.log"));
    const stopped = child.exitCode === null ? new Promise((resolve) => child.once("close", resolve)) : Promise.resolve();
    spawnSync("C:/Windows/System32/taskkill.exe", ["/F", "/T", "/PID", String(child.pid)], {
      stdio: "ignore",
      windowsHide: true,
    });
    await stopped;
    if (browser) await browser.close();
    fs.rmSync(userData, { recursive: true, force: true });
    fs.rmSync(payload, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
