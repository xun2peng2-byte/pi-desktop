"use strict";
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { resolveGitBashPath } = require("./desktop-tools-core");
const DEFAULT_TIMEOUT_MS = 120000;
const APP_START_TIMEOUT_MS = 60000;
const OUTPUT_TAIL_CHARS = 50000;
const PROCESS_STOP_TIMEOUT_MS = 5000;
const DEVTOOLS_PORT_FILE = "DevToolsActivePort";
const PRIVATE_ENV_PATTERN = /(?:API[_-]?KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL)/i;
function ensureDir(dir) { fs.mkdirSync(dir, { recursive: true }); }
function createLayout(tempBase = os.tmpdir()) {
  ensureDir(tempBase);
  const root = fs.mkdtempSync(path.join(tempBase, "pi-desktop-test-"));
  const artifactDir = path.join(tempBase, "pi-desktop-test-artifacts", path.basename(root));
  const layout = {
    root,
    userData: path.join(root, "user-data"),
    agentDir: path.join(root, "agent"),
    sessionDir: path.join(root, "sessions"),
    home: path.join(root, "home"),
    codexHome: path.join(root, "codex"),
    temp: path.join(root, "tmp"),
    artifactDir,
  };
  for (const dir of Object.values(layout)) ensureDir(dir);
  return layout;
}
function buildTaskEnvironment(source, layout, extra = {}) {
  const env = {};
  for (const [key, value] of Object.entries(source || process.env)) {
    if (!PRIVATE_ENV_PATTERN.test(key)) env[key] = value;
  }
  const home = layout.home;
  Object.assign(env, {
    PI_CODING_AGENT_DIR: layout.agentDir,
    PI_CODING_AGENT_SESSION_DIR: layout.sessionDir,
    PI_TEST_ROOT: layout.root,
    PI_TEST_ARTIFACT_DIR: layout.artifactDir,
    PI_DESKTOP_TEST_RUN: "1",
    PI_DESKTOP_SMOKE_HIDDEN: "1",
    PI_SKIP_VERSION_CHECK: "1",
    PI_OFFLINE: "1",
    HOME: home,
    USERPROFILE: home,
    APPDATA: path.join(home, "AppData", "Roaming"),
    LOCALAPPDATA: path.join(home, "AppData", "Local"),
    CODEX_HOME: layout.codexHome,
    TMP: layout.temp,
    TEMP: layout.temp,
    TMPDIR: layout.temp,
    XDG_CONFIG_HOME: path.join(home, ".config"),
    XDG_CACHE_HOME: path.join(home, ".cache"),
    XDG_DATA_HOME: path.join(home, ".local", "share"),
    ...extra,
  });
  return env;
}
function isInside(root, target) {
  const relative = path.relative(root, target);
  return relative === "" || (relative && !relative.startsWith("..") && !path.isAbsolute(relative));
}
function seedModelsFile(cwd, modelsFile, agentDir) {
  if (!modelsFile) return;
  if (path.isAbsolute(modelsFile)) throw new Error("modelsFile 必须是项目内的相对路径");
  const source = path.resolve(cwd, modelsFile);
  const projectRoot = fs.realpathSync(cwd);
  const realSource = fs.realpathSync(source);
  if (!isInside(projectRoot, realSource)) throw new Error("modelsFile 必须位于项目目录内");
  const parsed = JSON.parse(fs.readFileSync(realSource, "utf8"));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("modelsFile 必须是 JSON 对象");
  }
  fs.copyFileSync(realSource, path.join(agentDir, "models.json"));
  return parsed;
}
function preferDirectGitBash(shellPath) {
  if (process.platform !== "win32" || !shellPath) return shellPath;
  const normalized = path.win32.normalize(shellPath);
  const binDir = path.win32.dirname(normalized);
  const parentDir = path.win32.dirname(binDir);
  // Git\bin\bash.exe 是薄启动器，会再起 Git\usr\bin\bash.exe；快速 taskkill /F /T 时
  // 容易只杀掉启动器并遗留持有管道的孤儿 usr\bin\bash.exe，直接起真实 bash.exe 可消除竞态。
  if (path.win32.basename(binDir).toLowerCase() === "bin"
    && path.win32.basename(parentDir).toLowerCase() !== "usr") {
    const direct = path.win32.join(parentDir, "usr", "bin", "bash.exe");
    if (fs.existsSync(direct)) return direct;
  }
  return shellPath;
}
function shellSpec(command) {
  if (process.platform === "win32") {
    const shellPath = preferDirectGitBash(resolveGitBashPath());
    if (!shellPath) throw new Error("静默测试需要 Git Bash；不会回退到 PowerShell、WSL 或 Cygwin");
    return { file: shellPath, args: ["-lc", command] };
  }
  return { file: "/bin/sh", args: ["-lc", command] };
}
function appendTail(state, label, chunk) {
  state.text += `[${label}] ${chunk.toString()}`;
  if (state.text.length > OUTPUT_TAIL_CHARS) state.text = state.text.slice(-OUTPUT_TAIL_CHARS);
}
function spawnLogged(file, args, options, logFile) {
  const log = fs.createWriteStream(logFile, { flags: "a" });
  const tail = { text: "" };
  const child = spawn(file, args, {
    ...options,
    detached: process.platform !== "win32",
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  let spawnError = null;
  child.stdout.on("data", (chunk) => {
    log.write(chunk);
    appendTail(tail, "stdout", chunk);
  });
  child.stderr.on("data", (chunk) => {
    log.write(chunk);
    appendTail(tail, "stderr", chunk);
  });
  const done = new Promise((resolve) => {
    child.once("error", (error) => { spawnError = error; });
    child.once("close", (code, signal) => resolve({ code, signal, error: spawnError }));
  });
  return { child, done, tail: () => tail.text, closeLog: () => new Promise((resolve) => log.end(resolve)) };
}
function abortError(reason) {
  const error = new Error(reason === "timeout" ? "测试超时" : "测试已取消");
  error.code = reason === "timeout" ? "TEST_TIMEOUT" : "TEST_CANCELLED";
  return error;
}
function createRunControl(timeoutMs, signal) {
  const controller = new AbortController();
  let reason = null;
  const abort = (value) => {
    if (reason) return;
    reason = value;
    controller.abort();
  };
  const onAbort = () => abort("cancelled");
  if (signal) {
    if (signal.aborted) abort("cancelled");
    else signal.addEventListener("abort", onAbort, { once: true });
  }
  const timer = setTimeout(() => abort("timeout"), timeoutMs);
  return {
    signal: controller.signal,
    get reason() { return reason; },
    dispose() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    },
  };
}
function delay(ms, signal) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(done, ms);
    function done() {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }
    function onAbort() {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      reject(abortError("cancelled"));
    }
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    }
  });
}
function abortPromise(signal) {
  return new Promise((_, reject) => {
    if (signal.aborted) reject(abortError("cancelled"));
    else signal.addEventListener("abort", () => reject(abortError("cancelled")), { once: true });
  });
}
function readDevToolsPort(userData) {
  try {
    const [port] = fs.readFileSync(path.join(userData, DEVTOOLS_PORT_FILE), "utf8").split(/\r?\n/);
    const value = Number(port);
    return Number.isInteger(value) && value > 0 && value < 65536 ? value : null;
  } catch {
    return null;
  }
}
async function waitForDevToolsPort(app, userData, signal) {
  const deadline = Date.now() + APP_START_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (signal.aborted) throw abortError("cancelled");
    const port = readDevToolsPort(userData);
    if (port) return port;
    if (app.child.exitCode !== null) {
      const result = await app.done;
      throw new Error(`隐藏 Electron 启动失败：${app.tail()}${result.error ? `\n${result.error.message}` : ""}`);
    }
    await delay(100, signal);
  }
  throw new Error(`等待 DevToolsActivePort 超时：${userData}`);
}
function killTree(child, force = false) {
  if (!child || child.exitCode !== null) return;
  if (process.platform === "win32") {
    const taskkill = spawn("taskkill.exe", ["/F", "/T", "/PID", String(child.pid)], {
      stdio: "ignore",
      windowsHide: true,
    });
    taskkill.once("error", () => child.kill());
    taskkill.unref?.();
    return;
  }
  try {
    process.kill(-child.pid, force ? "SIGKILL" : "SIGTERM");
  } catch {
    // 进程组已退出
  }
}
async function stopLogged(capture) {
  if (!capture) return;
  killTree(capture.child);
  let timer;
  const stopped = await Promise.race([
    capture.done,
    new Promise((resolve) => { timer = setTimeout(() => resolve(null), PROCESS_STOP_TIMEOUT_MS); }),
  ]).finally(() => clearTimeout(timer));
  if (!stopped) {
    const stillAlive = capture.child.exitCode === null;
    if (stillAlive) killTree(capture.child, true);
    // 若子进程已退出但孙进程仍持有继承的管道，主动销毁流防止 Node 测试进程事件循环永不退出。
    capture.child.stdout?.destroy();
    capture.child.stderr?.destroy();
    await capture.closeLog();
    if (stillAlive) {
      throw new Error(`测试子进程未能在 ${PROCESS_STOP_TIMEOUT_MS} ms 内退出：${capture.child.pid}`);
    }
    return;
  }
  await capture.closeLog();
}
async function cleanupTask(task, layout, control) {
  let failure;
  for (const capture of [task?.test, task?.app]) {
    try { await stopLogged(capture); } catch (error) { failure ||= error; }
  }
  control.dispose();
  fs.rmSync(layout.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  if (failure) throw failure;
}
async function executeTask(options) {
  const {
    cwd,
    command,
    ui = false,
    development = false,
    workbench = false,
    modelsFile,
    nodePath = process.execPath,
    onReady,
    layout,
    control,
    env,
  } = options;
  let app = null;
  let test = null;
  let outcome = null;
  let cdpPort = null;
  try {
    const fixture = seedModelsFile(cwd, modelsFile, layout.agentDir);
    if (ui) {
      // 空白配置的自动模式会探测宿主机已登录的 CLI。隔离测试默认只用 Pi，
      // 传入模型文件时将首个测试模型固定到本次临时配置。
      const config = { chatKernelMode: "pi" };
      for (const [provider, settings] of Object.entries(fixture?.providers || {})) {
        const modelId = settings?.models?.[0]?.id;
        if (!modelId) continue;
        config.lastSelectedModel = { provider, modelId };
        break;
      }
      fs.writeFileSync(path.join(layout.userData, "pi-desktop-config.json"), JSON.stringify(config));
      const startScript = path.join(cwd, "tools", "start.js");
      if (!fs.existsSync(startScript)) throw new Error("ui 测试需要项目内的 tools/start.js");
      const modeArgs = development ? ["--dev"] : workbench ? ["--workbench"] : [];
      app = spawnLogged(nodePath, [startScript, ...modeArgs, "--remote-debugging-port=0", `--user-data-dir=${layout.userData}`], {
        cwd,
        env,
      }, path.join(layout.artifactDir, "electron.log"));
      cdpPort = await waitForDevToolsPort(app, layout.userData, control.signal);
      env.CDP_PORT = String(cdpPort);
    }
    const shell = shellSpec(command);
    test = spawnLogged(shell.file, shell.args, { cwd, env }, path.join(layout.artifactDir, "test.log"));
    onReady?.({ cdpPort, isolation: { ...layout } });
    const winner = await Promise.race([
      test.done.then((value) => ({ source: "test", value })),
      ...(app ? [app.done.then((value) => ({ source: "app", value }))] : []),
      abortPromise(control.signal).then(() => ({ source: "abort" })),
    ]);
    if (winner.source === "abort") throw abortError(control.reason);
    if (winner.source === "app") throw new Error(`隐藏 Electron 提前退出：${app.tail()}`);
    outcome = winner.value;
  } catch (error) {
    return { app, test, outcome, cdpPort, failure: control.reason ? null : error };
  }
  return { app, test, outcome, cdpPort, failure: null };
}
async function runIsolatedTest(options) {
  const { cwd, command, timeoutMs = DEFAULT_TIMEOUT_MS, signal, tempBase = os.tmpdir() } = options;
  if (!cwd || !command) throw new Error("测试需要 cwd 和 command");
  const layout = createLayout(tempBase);
  const control = createRunControl(timeoutMs, signal);
  const startedAt = Date.now();
  const taskOptions = { ...options, layout, control, env: buildTaskEnvironment(process.env, layout) };
  let task;
  try {
    task = await executeTask(taskOptions);
  } finally {
    await cleanupTask(task, layout, control);
  }
  if (task.failure) throw task.failure;
  return {
    exitCode: task.outcome ? task.outcome.code : null,
    signal: task.outcome ? task.outcome.signal : null,
    output: task.test ? task.test.tail() : "",
    durationMs: Date.now() - startedAt,
    artifactDir: layout.artifactDir,
    isolation: { ...layout },
    cdpPort: task.cdpPort,
    cancelled: control.reason === "cancelled",
    timedOut: control.reason === "timeout",
  };
}
module.exports = {
  DEFAULT_TIMEOUT_MS,
  buildTaskEnvironment,
  createLayout,
  runIsolatedTest,
};
