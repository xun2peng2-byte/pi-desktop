"use strict";

const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const { verifyNativeUsageParserBundle } = require("../src/main/usage-native");

const appRoot = path.resolve(process.env.PACKAGED_APP || "C:/tmp/pi-desktop-install-check");
const executable = path.join(appRoot, "pi-desktop.exe");
const userData = path.resolve(process.env.PACKAGED_USER_DATA || "C:/tmp/pi-desktop-packaged-check-udd");
const port = Number(process.env.PACKAGED_CDP_PORT || 9817);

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
  const required = [
    executable,
    path.join(appRoot, "resources", "app", "package.json"),
    path.join(appRoot, "resources", "app", "update.json"),
    path.join(appRoot, "resources", "app", "vendor", "pi", "dist", "cli.js"),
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
  const bundledNode = findFile(path.join(appRoot, "resources", "app", "vendor", "node", "win-x64"), "node.exe");
  if (!bundledNode) throw new Error("打包文件缺少便携 Node");

  const update = JSON.parse(fs.readFileSync(path.join(appRoot, "resources", "app", "update.json"), "utf8"));
  if (update.manifestUrl !== "http://175.16.7.116:10987/update/win32-x64/latest.json") {
    throw new Error(`更新地址不正确：${update.manifestUrl || "缺失"}`);
  }

  fs.rmSync(userData, { recursive: true, force: true });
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
  const child = spawn(executable, [`--remote-debugging-port=${port}`, `--user-data-dir=${userData}`], {
    detached: true,
    env: environment,
    stdio: "ignore",
    windowsHide: true,
  });
  child.unref();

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
    process.stdout.write(`打包应用已在无 Node PATH 环境启动：${pageTitles.join(", ")}\n`);
    process.stdout.write("Pi RPC 频道已完成 get_state 与首屏加载\n");
    process.stdout.write(`便携 Node：${bundledNode}\n`);
    process.stdout.write(`Rust 用量解析器：${nativeUsage.available ? "已校验" : "JavaScript 回退"}\n`);
  } finally {
    spawnSync("C:/Windows/System32/taskkill.exe", ["/F", "/T", "/PID", String(child.pid)], {
      stdio: "ignore",
      windowsHide: true,
    });
    fs.rmSync(userData, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
