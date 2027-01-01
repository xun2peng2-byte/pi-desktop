// 启动/新建会话性能冒烟：用隔离的 userData 与 agent 目录隐藏窗口启动应用，
// 从 smoke 日志拼出「进程拉起 → 窗口 → 页面就绪 → 频道就绪」与渲染层里的
// Ctrl+N / 项目切换耗时。CI 与每次打包后都能跑。
//
//   node tools/perf-smoke.js               # 默认跑当前平台的打包产物
//   node tools/perf-smoke.js --dev         # 仓库内 Electron + 散文件渲染层（对照 bundling 前后）
//   node tools/perf-smoke.js --runs=3 --app="/path/to/executable"
"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { buildTaskEnvironment } = require("../src/main/extensions/test-runner-core");

const ROOT = path.join(__dirname, "..");
const PKG = require(path.join(ROOT, "package.json"));
const PLATFORM_KEY = `${process.platform}-${process.arch}`;
const DEFAULT_RUNS = 1;
const SMOKE_QUIT_MS = 30000;
const PACKAGED_SMOKE_QUIT_MS = 45000;
const EXIT_TIMEOUT_MS = PACKAGED_SMOKE_QUIT_MS + 40000;

function parseArgs(argv) {
  const options = { runs: DEFAULT_RUNS, dev: false, app: null, keep: false };
  for (const arg of argv) {
    if (arg === "--dev") options.dev = true;
    else if (arg === "--keep") options.keep = true;
    else if (arg.startsWith("--runs=")) options.runs = Math.max(1, Number(arg.slice(7)) || DEFAULT_RUNS);
    else if (arg.startsWith("--app=")) options.app = arg.slice(6);
    else throw new Error(`未知参数：${arg}`);
  }
  return options;
}

function devRuntime() {
  const dir = path.join(ROOT, "vendor", "electron");
  if (process.platform === "darwin") {
    return { command: path.join(dir, "Electron.app", "Contents", "MacOS", "Electron"), args: ["."] };
  }
  return {
    command: process.platform === "win32" ? path.join(dir, "electron.exe") : path.join(dir, "electron"),
    args: ["."],
  };
}

function packagedRuntime() {
  const outDir = path.join(ROOT, "release", `${PKG.name}-${PLATFORM_KEY}`);
  const candidates = process.platform === "darwin"
    ? [path.join(outDir, "PI Desktop.app", "Contents", "MacOS", "PI Desktop")]
    : process.platform === "win32"
      ? [path.join(outDir, `${PKG.name}.exe`)]
      : [
        path.join(outDir, PKG.name),
        path.join(outDir, "PI Desktop.app", "Contents", "MacOS", "PI Desktop"),
      ];
  const command = candidates.find((file) => fs.existsSync(file));
  if (!command) throw new Error(`没有打包产物：先运行 pnpm run pack（找不到 ${candidates[0]}）`);
  return { command, args: [] };
}

function actionsSource({ closeWindow = true } = {}) {
  // 与 sidebar-layout.js 的 Ctrl+N 保持一致，在当前工作区操作。
  // domInteractive 取的是渲染层自己的时间线（脚本+样式解析执行完）——主进程的
  // did-finish-load 会被启动期的同步工作拖延，不能用来衡量渲染层。
  const closeLine = closeWindow
    ? `\n  await sleep(350);\n  if (typeof window !== "undefined" && typeof window.close === "function") window.close();`
    : "";
  return `
(async () => {
  const log = (...a) => console.log("[perf]", ...a);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const nav = performance.getEntriesByType("navigation")[0] || {};
  log("dom-interactive", Math.round(nav.domInteractive || 0));
  await sleep(3000);
  const readyDeadline = Date.now() + 15000;
  while (Date.now() < readyDeadline) {
    const appState = typeof state !== "undefined" ? state : globalThis.__gitPanelCtx?.state;
    if (appState && appState.cwd && appState.connected) break;
    await sleep(100);
  }
  const firstNew = performance.now();
  await beginNewSession();
  log("ctrl+n", Math.round(performance.now() - firstNew));
  await sleep(800);
  const secondNew = performance.now();
  await beginNewSession();
  log("ctrl+n-warm", Math.round(performance.now() - secondNew));
  log("done");${closeLine}
})().catch((error) => console.log("[perf] error", (error && error.message) || error));
`;
}

/** 预置配置：让应用启动时就停在项目里（真实使用姿势），而不是空项目。 */
function seedConfig(runDir, projectDir) {
  fs.writeFileSync(path.join(runDir, "udd", "pi-desktop-config.json"), JSON.stringify({
    chatKernelMode: "pi",
    projects: [projectDir],
    pinnedProjects: [],
    lastCwd: projectDir,
  }, null, 2));
}

// 固定离线 Pi 内核与干净的用户目录，避免机器上已登录的其它 CLI 改变基准负载。
function benchmarkEnvironment(runDir, script, quitMs) {
  const agentDir = path.join(runDir, "agent");
  const layout = {
    root: runDir, agentDir, sessionDir: path.join(agentDir, "sessions"),
    temp: path.join(runDir, "tmp"), home: path.join(runDir, "home"),
    codexHome: path.join(runDir, "codex"), artifactDir: path.join(runDir, "artifacts"),
  };
  for (const dir of Object.values(layout)) fs.mkdirSync(dir, { recursive: true });
  const env = buildTaskEnvironment(process.env, layout, {
    PI_DESKTOP_SMOKE_LOG: path.join(runDir, "smoke.log"),
    PI_DESKTOP_SMOKE_QUIT_MS: String(quitMs),
    PI_DESKTOP_SMOKE_JS: script,
  });
  for (const key of ["NODE_COMPILE_CACHE", "PI_CLI_PATH", "PI_DESKTOP_RUNTIME_ROOT", "PI_DESKTOP_BUNDLED_ROOT",
    "JITI_FS_CACHE", "ELECTRON_RUN_AS_NODE"]) delete env[key];
  return env;
}

function milestoneSeconds(lines, pattern) {
  for (const line of lines) {
    const match = /^\[([^\]]+)\] (.*)$/.exec(line);
    if (!match || !pattern.test(match[2])) continue;
    return new Date(match[1]).getTime();
  }
  return null;
}

function firstMatch(lines, pattern) {
  for (const line of lines) {
    const match = pattern.exec(line);
    if (match) return match;
    pattern.lastIndex = 0;
  }
  return null;
}

function removeDir(target) {
  // 应用退出后少数子进程仍可能短暂持有文件：重试几次而不是让清理失败终止冒烟。
  try {
    fs.rmSync(target, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
  } catch (error) {
    process.stdout.write(`[perf-smoke] 清理 ${target} 失败：${error.message}\n`);
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function actionsFinished(smokeLog) {
  if (!fs.existsSync(smokeLog)) return false;
  const text = fs.readFileSync(smokeLog, "utf8");
  return text.includes("[perf] done") || text.includes("[perf] error");
}

function actionsCleanlyDone(smokeLog) {
  if (!fs.existsSync(smokeLog)) return false;
  const text = fs.readFileSync(smokeLog, "utf8");
  return text.includes("[perf] done") && !text.includes("[perf] error");
}

/** 等应用在动作完成后自行退出；留出 6s 优雅关机宽限（高于 SHUTDOWN_TIMEOUT_MS=2.5s），不再盲等 30+ 秒。 */
async function waitForSettle({ child, smokeLog, exitState, exitedPromise, startedAt, quitMs = SMOKE_QUIT_MS }) {
  const deadline = Date.now() + EXIT_TIMEOUT_MS;
  const quitDeadline = startedAt + quitMs + 8000;
  let doneSince = null;
  let stoppedAfterDone = false;
  while (!exitState.exited && Date.now() < deadline) {
    await sleep(200);
    if (doneSince == null && actionsFinished(smokeLog)) doneSince = Date.now();
    const settledGrace = doneSince != null && Date.now() - doneSince >= 6000;
    if (!settledGrace && Date.now() < quitDeadline) continue;
    if (exitState.exited) break;
    if (doneSince == null) process.stdout.write("[perf-smoke] 应用未自行退出，主动结束\n");
    else if (actionsCleanlyDone(smokeLog)) stoppedAfterDone = true;
    child.kill("SIGTERM");
    await Promise.race([exitedPromise, sleep(4000)]);
    break;
  }
  if (!exitState.exited) {
    stoppedAfterDone = false;
    child.kill("SIGKILL");
    await exitedPromise;
  }
  return { stoppedAfterDone };
}

// Keep executable input outside the packaged app. The harness owns a fresh
// private user-data directory and discovers Chromium's ephemeral debug port.
async function runPackagedActions(userData, source, state, smokeLog) {
  const portFile = path.join(userData, "DevToolsActivePort");
  const deadline = Date.now() + 30000;
  let port;
  while (!state.exited && Date.now() < deadline) {
    const value = await fs.promises.readFile(portFile, "utf8").catch(() => "");
    port = Number(value.split("\n")[0]);
    if (port) break;
    await sleep(100);
  }
  if (!port) throw new Error("未找到独立冒烟窗口的调试端口");
  const browser = await require("playwright-core").chromium.connectOverCDP("http://127.0.0.1:" + port, { timeout: 10000 });
  try {
    const ctx = browser.contexts()[0];
    const page = ctx.pages()[0] || await ctx.waitForEvent("page", { timeout: 10000 });
    await page.waitForFunction(() => typeof globalThis.beginNewSession === "function", null, { timeout: 20000 });
    await page.evaluate(source);
    // 等待主进程 console-message IPC 把 [perf] ctrl+n-warm / [perf] done 落盘后再关窗，
    // 避免慢速 Intel Mac 上同 tick 关窗导致末尾日志丢失。
    if (smokeLog) {
      const flushDeadline = Date.now() + 3000;
      while (!state.exited && Date.now() < flushDeadline && !actionsFinished(smokeLog)) {
        await sleep(50);
      }
    } else {
      await sleep(300);
    }
    await page.close().catch(() => {});
  } finally { await browser.close(); }
}

async function runOnce({ runtime, index, baseDir, keep }) {
  const runDir = path.join(baseDir, `run-${index}`);
  removeDir(runDir);
  fs.mkdirSync(path.join(runDir, "agent"), { recursive: true });
  const projectDir = path.join(runDir, "project");
  fs.mkdirSync(projectDir, { recursive: true });
  fs.mkdirSync(path.join(runDir, "udd"), { recursive: true });
  seedConfig(runDir, projectDir);
  const smokeLog = path.join(runDir, "smoke.log");
  const packaged = !runtime.args.includes(".");
  const quitMs = packaged ? PACKAGED_SMOKE_QUIT_MS : SMOKE_QUIT_MS;
  const env = benchmarkEnvironment(runDir, actionsSource({ closeWindow: !packaged }), quitMs);

  if (packaged) delete env.PI_DESKTOP_SMOKE_JS;
  const startedAt = Date.now();
  const child = spawn(runtime.command, [...runtime.args, ...(packaged ? ["--remote-debugging-port=0"] : []), `--user-data-dir=${path.join(runDir, "udd")}`], {
    cwd: ROOT,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stdout.on("data", () => {});
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const exitState = { code: null, exited: false };
  const exitedPromise = new Promise((resolve) => child.once("exit", (code) => {
    exitState.code = code;
    exitState.exited = true;
    resolve();
  }));
  if (packaged) await runPackagedActions(path.join(runDir, "udd"), actionsSource({ closeWindow: false }), exitState, smokeLog)
    .catch(error => { stderr += (stderr ? "\n" : "") + error.message; });
  const settle = await waitForSettle({ child, smokeLog, exitState, exitedPromise, startedAt, quitMs });
  const code = exitState.code === 0 || (settle.stoppedAfterDone && exitState.code === null) ? 0 : exitState.code;
  const lines = fs.existsSync(smokeLog) ? fs.readFileSync(smokeLog, "utf8").split("\n") : [];
  if (!keep) removeDir(runDir);

  const ms = (timestamp) => (timestamp == null ? null : timestamp - startedAt);
  const windowAt = ms(milestoneSeconds(lines, /^window created$/));
  const readyAt = ms(milestoneSeconds(lines, /did-finish-load/));
  const channelAt = ms(milestoneSeconds(lines, /^channel bundle (hit|miss)/));
  const domInteractive = firstMatch(lines, /\[perf\] dom-interactive (\d+)/);
  const ctrlN = firstMatch(lines, /\[perf\] ctrl\+n (\d+)/);
  const ctrlNWarm = firstMatch(lines, /\[perf\] ctrl\+n-warm (\d+)/);
  const rendererErrorLines = lines.filter((line) => /\[renderer:\d\]/.test(line) && /error/i.test(line));
  const smokeTail = lines.filter((line) => line.trim()).slice(-12);

  return {
    exitCode: code,
    windowAt,
    readyAt,
    domInteractive: domInteractive ? Number(domInteractive[1]) : null,
    channelAt,
    ctrlN: ctrlN ? Number(ctrlN[1]) : null,
    ctrlNWarm: ctrlNWarm ? Number(ctrlNWarm[1]) : null,
    rendererErrors: rendererErrorLines.length,
    rendererErrorLines,
    smokeTail,
    stderr: stderr.trim().split("\n").slice(-5).join(" | "),
  };
}

function median(values) {
  const numbers = values.filter((value) => typeof value === "number");
  if (!numbers.length) return null;
  const sorted = [...numbers].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : Math.round((sorted[middle - 1] + sorted[middle]) / 2);
}

function format(value) {
  return typeof value === "number" ? `${value} ms` : "—";
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const runtime = options.app ? { command: options.app, args: [] } : options.dev ? devRuntime() : packagedRuntime();
  const baseDir = path.join(process.env.PI_TEST_ARTIFACT_DIR || os.tmpdir(), `pi-perf-smoke-${process.pid}`);
  fs.mkdirSync(baseDir, { recursive: true });
  process.stdout.write(`[perf-smoke] ${runtime.command}${runtime.args.length ? ` ${runtime.args.join(" ")}` : ""}\n`);

  const runs = [];
  for (let index = 1; index <= options.runs; index += 1) {
    const result = await runOnce({ runtime, index, baseDir, keep: options.keep });
    runs.push(result);
    const failed = result.exitCode !== 0 || result.channelAt == null || result.ctrlN == null || result.ctrlNWarm == null || result.rendererErrors > 0;
    process.stdout.write(
      `[perf-smoke] run ${index}: 窗口 ${format(result.windowAt)} · 页面就绪 ${format(result.readyAt)}` +
      ` · DOM 可交互 ${format(result.domInteractive)} · 频道就绪 ${format(result.channelAt)}` +
      ` · Ctrl+N ${format(result.ctrlN)} · Ctrl+N(热) ${format(result.ctrlNWarm)}` +
      ` · 渲染错误 ${result.rendererErrors} · 退出码 ${result.exitCode ?? "null"}${failed ? " · 不完整" : ""}\n`
    );
    if (failed) {
      if (result.stderr) process.stdout.write(`[perf-smoke]   stderr: ${result.stderr}\n`);
      for (const line of (result.rendererErrorLines || []).slice(0, 5)) {
        process.stdout.write(`[perf-smoke]   renderer-error: ${line}\n`);
      }
      if (result.smokeTail?.length) {
        process.stdout.write(`[perf-smoke]   smoke.log tail:\n${result.smokeTail.map((l) => `[perf-smoke]     ${l}`).join("\n")}\n`);
      }
    }
  }
  if (!options.keep) removeDir(baseDir);

  // 第一次运行带 OS/编译缓存冷启动效应，中位数只用后续运行，避免把它当噪声混进去。
  const measured = runs.length > 2 ? runs.slice(1) : runs;
  const summary = {
    窗口创建: median(measured.map((run) => run.windowAt)),
    "渲染层脚本+样式（DOM 可交互）": median(measured.map((run) => run.domInteractive)),
    频道就绪: median(measured.map((run) => run.channelAt)),
    "Ctrl+N（当前项目）": median(measured.map((run) => run.ctrlN)),
    "Ctrl+N（热）": median(measured.map((run) => run.ctrlNWarm)),
  };
  for (const [label, value] of Object.entries(summary)) {
    process.stdout.write(`[perf-smoke] 中位数 ${label}: ${format(value)}\n`);
  }
  const incomplete = runs.filter(run => run.exitCode !== 0 || run.channelAt == null || run.ctrlN == null || run.ctrlNWarm == null || run.rendererErrors > 0);
  if (incomplete.length) {
    process.exitCode = 1;
    process.stdout.write(`[perf-smoke] ${incomplete.length}/${runs.length} 次运行没有跑到频道就绪或 Ctrl+N\n`);
  }
}

if (require.main === module) {
  main().catch((error) => {
    process.stderr.write(`[perf-smoke] ${error.message || error}\n`);
    process.exitCode = 1;
  });
}

module.exports = { actionsSource, benchmarkEnvironment, parseArgs, median, devRuntime, packagedRuntime, waitForSettle, seedConfig };
