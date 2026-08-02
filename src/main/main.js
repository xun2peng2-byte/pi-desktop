"use strict";

const { app, BrowserWindow, ipcMain, dialog, shell, clipboard, nativeImage } = require("electron");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFile, spawn } = require("child_process");

const { resolvePiCli } = require("./pi-path");
const { resolveChatFile } = require("./chat-files");
const { PiRpcClient } = require("./rpc-client");
const { AsyncRevisionCache } = require("./async-revision-cache");
const { isChannelBusy, isChannelIdle } = require("./channel-state");
const { listSessions, readSessionCwd, sessionHasMessages, getAgentDir } = require("./sessions");
const { SessionHistoryStore } = require("./session-history");
const { UsageStore } = require("./usage");
const { launchProjectOpener, selectProjectOpenerCommand } = require("./project-openers");
const extManager = require("./extensions");
const updater = require("./updater");
const git = require("./git");
const gitOps = require("./git-ops");
const dbManager = require("./db");
const {
  MAX_CONSECUTIVE: AUTO_CONTINUE_MAX,
  detectPrematureEnd,
  continuePrompt,
  canScheduleRecovery,
} = require("./auto-continue");

const DEV = process.argv.includes("--dev");
const PROMPT_START_GRACE_MS = 10000;
const BUNDLE_MUTATING_COMMANDS = new Set([
  "prompt",
  "bash",
  "compact",
  "set_model",
  "cycle_model",
  "set_thinking_level",
  "cycle_thinking_level",
  "set_session_name",
  "set_auto_compaction",
  "set_auto_retry",
]);

// V8 编译缓存：pi 冷启动 ~2/3 耗在编译扩展 JS，缓存后 ~3.0s → ~1.7s。
// 子进程（RPC 频道、git AI 提交信息等）经 process.env 继承，统一生效。
if (!process.env.NODE_COMPILE_CACHE) {
  process.env.NODE_COMPILE_CACHE = path.join(app.getPath("userData"), "compile-cache");
}

// Optional smoke-test logging: set PI_DESKTOP_SMOKE_LOG to a file path to
// record milestones + renderer console output, PI_DESKTOP_SMOKE_QUIT_MS to
// auto-quit after N ms (used by automated smoke tests without a display).
const SMOKE_LOG = process.env.PI_DESKTOP_SMOKE_LOG;
function smokeLog(msg) {
  if (!SMOKE_LOG) return;
  try {
    fs.appendFileSync(SMOKE_LOG, `[${new Date().toISOString()}] ${msg}\n`);
  } catch {
    // ignore
  }
}

let win = null;

// ---------------------------------------------------------------------------
// Small persisted config (projects, pinned sessions, last cwd)
// ---------------------------------------------------------------------------

function configPath() {
  return path.join(app.getPath("userData"), "pi-desktop-config.json");
}

function loadConfig() {
  try {
    return JSON.parse(fs.readFileSync(configPath(), "utf8"));
  } catch {
    return {};
  }
}

function saveConfig(cfg) {
  try {
    fs.writeFileSync(configPath(), JSON.stringify(cfg, null, 2));
  } catch {
    // ignore
  }
}

function rememberCwd(cwd) {
  const cfg = loadConfig();
  cfg.lastCwd = cwd;
  cfg.recentCwds = [cwd, ...(cfg.recentCwds || []).filter((c) => c !== cwd)].slice(0, 12);
  cfg.projects = [cwd, ...(cfg.projects || []).filter((c) => c !== cwd)].slice(0, 20);
  saveConfig(cfg);
}

function getPinned() {
  const cfg = loadConfig();
  return Array.isArray(cfg.pinned) ? cfg.pinned.filter(Boolean) : [];
}

function getProjects() {
  const cfg = loadConfig();
  let projects = Array.isArray(cfg.projects) ? cfg.projects.filter(Boolean) : [];
  if (!projects.length) {
    projects = [cfg.lastCwd || process.cwd()];
    cfg.projects = projects;
    saveConfig(cfg);
  }
  return projects;
}

// ---------------------------------------------------------------------------
// Window
// ---------------------------------------------------------------------------

function createWindow() {
  const smokeHidden = !!process.env.PI_DESKTOP_SMOKE_HIDDEN;
  win = new BrowserWindow({
    width: 1400,
    height: 880,
    minWidth: 1000,
    minHeight: 640,
    backgroundColor: "#0c0c0e",
    title: "pi desktop",
    icon: path.join(__dirname, "..", "..", "assets", "icon.ico"), // 任务栏/窗口图标，与左上角 π 标识一致
    frame: false, // custom titlebar
    show: !smokeHidden, // 隐藏窗口冒烟：离屏渲染截图，不打扰用户
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
      paintWhenInitiallyHidden: true,
      autoplayPolicy: "no-user-gesture-required", // 完成提示音无需用户手势
    },
  });

  win.loadFile(path.join(__dirname, "..", "renderer", "index.html"), {
    hash: process.env.PI_DESKTOP_SMOKE_PROMPT
      ? "smoke:" + encodeURIComponent(process.env.PI_DESKTOP_SMOKE_PROMPT)
      : "",
  });
  if (DEV) win.webContents.openDevTools({ mode: "detach" });

  smokeLog("window created");
  win.webContents.on("did-finish-load", () => {
    smokeLog("did-finish-load");
    const smokeTheme = process.env.PI_DESKTOP_SMOKE_THEME;
    if (smokeTheme) {
      win.webContents.executeJavaScript(
        `document.documentElement.dataset.theme = ${JSON.stringify(smokeTheme)};`
      );
    }
  });
  win.webContents.on("did-fail-load", (_e, code, desc) => smokeLog(`did-fail-load ${code} ${desc}`));

  win.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: "deny" };
  });

  win.webContents.on("console-message", (_e, level, message) => {
    if (DEV) console.log("[renderer]", message);
    if (SMOKE_LOG) smokeLog(`[renderer:${level}] ${message}`);
  });
  win.webContents.on("render-process-gone", (_e, details) => {
    console.error("[renderer gone]", details);
  });

  win.on("focus", () => {
    if (win && !win.isDestroyed()) win.flashFrame(false); // 聚焦后停止任务栏闪烁
  });
  win.on("closed", () => {
    win = null;
    killAllChannels();
  });
}

// ---------------------------------------------------------------------------
// Git 标签的仓库上下文：主窗口同一时刻只展示一个 Git 标签，渲染层切换标签时
// 经 gitproj:setContext 绑定该标签的仓库目录；未绑定则回落到当前项目 cwd。
// ---------------------------------------------------------------------------

const contextCwds = new Map(); // webContents.id -> Git 标签绑定的仓库目录

function sendToRenderer(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

// 数据库管理（数据源 / 连接 / 驱动 / AI SQL）
dbManager.registerIpc({ loadConfig, saveConfig, sendToRenderer });

// ---------------------------------------------------------------------------
// Session channel pool: one `pi --mode rpc` process per session.
// Switching sessions never interrupts a running one — background channels
// keep streaming and are re-attached when the user comes back.
// ---------------------------------------------------------------------------

/** @type {Map<string, {client: PiRpcClient, cwd: string, sessionFile: string, streaming: boolean, dead: boolean, lastActive: number}>} */
const pool = new Map();
const startingChannels = new Set();
const projectStartInflight = new Map();
/** 每个项目最近使用的频道（切回项目时直接重挂，秒开） */
const lastByProject = new Map();
let activeKey = null;
let currentCwd = null;
let channelSeq = 0;
let projectConnectSeq = 0;
const MAX_POOL = 5; // 活动频道、运行中后台频道与最近空闲频道的总上限
const configuredIdleChannels = Number.parseInt(process.env.PI_DESKTOP_MAX_IDLE_CHANNELS || "", 10);
const memoryBasedIdleChannels = os.totalmem() >= 32 * 1024 ** 3 ? 3 : os.totalmem() >= 16 * 1024 ** 3 ? 2 : 1;
// pi RPC 实测常驻约 300MB；高内存机器多留几个热项目，低内存机器仍保持克制。
const MAX_IDLE_CHANNELS = Number.isSafeInteger(configuredIdleChannels)
  ? Math.max(1, Math.min(MAX_POOL - 1, configuredIdleChannels))
  : memoryBasedIdleChannels;
const historyStore = new SessionHistoryStore();
const usageStore = new UsageStore({
  getRoot: () => require("./sessions").getSessionsRoot(),
  getProviderName: (provider) => {
    const config = readModelsConfig();
    const entry = config.providers && config.providers[provider];
    return (entry && entry.name) || provider;
  },
});

function activeChannel() {
  return activeKey ? pool.get(activeKey) : null;
}

// ---------------------------------------------------------------------------
// 自动续跑：识别「网关丢工具调用导致的伪结束」（详见 auto-continue.js），
// agent_settled 后自动补发一条续跑 prompt，让中断的任务接着跑。
// ---------------------------------------------------------------------------

function clearPromptPending(channel) {
  if (!channel) return;
  channel.promptPending = false;
  if (channel.promptPendingTimer) {
    clearTimeout(channel.promptPendingTimer);
    channel.promptPendingTimer = null;
  }
}

function markPromptPending(channel) {
  clearPromptPending(channel);
  channel.bundleCache.invalidate();
  channel.promptPending = true;
  channel.promptPendingTimer = setTimeout(() => {
    channel.promptPendingTimer = null;
    channel.promptPending = false;
    pushPoolStatus();
    reapPool();
  }, PROMPT_START_GRACE_MS);
}

/** 重置频道的自动续跑状态（用户发消息/新建/切换会话/健康结束时调用）。 */
function resetAutoContinue(channel) {
  if (!channel) return;
  if (channel.autoContinueTimer) {
    clearTimeout(channel.autoContinueTimer);
    channel.autoContinueTimer = null;
  }
  channel.pendingContinue = null;
  channel.autoContinueCount = 0;
}

/** agent_settled 后如判定需要恢复，延时补发 prompt（延时内若有新 run 启动则取消）。 */
function scheduleAutoContinue(channel) {
  const verdict = channel.pendingContinue;
  channel.pendingContinue = null;
  if (!verdict || channel.dead) return false;
  if (channel.autoContinueCount >= AUTO_CONTINUE_MAX) {
    smokeLog(`auto-continue give up after ${channel.autoContinueCount} attempts sf=${channel.sessionFile}`);
    return false;
  }
  const attempt = channel.autoContinueCount;
  channel.autoContinueCount += 1;
  smokeLog(`auto-continue scheduled (${verdict.reason}, attempt ${attempt + 1}) sf=${channel.sessionFile}`);
  const fail = (err) => {
    smokeLog(`auto-continue prompt failed: ${err && err.message ? err.message : err}`);
    if (channel.dead) return;
    channel.streaming = false;
    pushPoolStatus();
    reapPool();
    sendToRenderer("pi:event", { __sf: channel.sessionFile, type: "auto_retry_failed" });
  };
  channel.autoContinueTimer = setTimeout(() => {
    channel.autoContinueTimer = null;
    if (channel.dead) return;
    if (!channel.client.running) {
      fail(new Error("pi process is not running"));
      return;
    }
    channel.client
      .sendCommand({ type: "prompt", message: continuePrompt(verdict.reason, attempt) })
      .then((res) => {
        if (!res || res.success === false) fail(new Error((res && res.error) || "prompt rejected"));
      })
      .catch(fail);
  }, 350);
  return true;
}

function forwardChannelEvent(channel, msg) {
  // 任何会话事件都可能改变消息、统计或 get_state；下次重挂必须重新取一次。
  channel.bundleCache.invalidate();
  if (msg && msg.type === "message_end" && msg.message && msg.message.usage) {
    usageStore.observeEvent(channel.sessionFile, { ...msg, cwd: channel.cwd });
    sendToRenderer("pi:event", { type: "__usage_updated__", __sf: channel.sessionFile });
  } else if (msg && msg.type === "compaction_end" && msg.result && msg.result.usage) {
    usageStore.observeEvent(channel.sessionFile, { ...msg, cwd: channel.cwd });
    sendToRenderer("pi:event", { type: "__usage_updated__", __sf: channel.sessionFile });
  } else if (msg && msg.type === "session_tree" && msg.summaryEntry && msg.summaryEntry.usage) {
    usageStore.observeEvent(channel.sessionFile, { ...msg, cwd: channel.cwd });
    sendToRenderer("pi:event", { type: "__usage_updated__", __sf: channel.sessionFile });
  }
  if (msg && msg.type === "agent_start") {
    clearPromptPending(channel);
    channel.streaming = true;
    // 新 run 启动（用户输入/渲染进程队列/续跑自身）→ 取消未发射的续跑
    if (channel.autoContinueTimer) {
      clearTimeout(channel.autoContinueTimer);
      channel.autoContinueTimer = null;
      channel.pendingContinue = null;
    }
    pushPoolStatus();
  }
  if (msg && msg.type === "agent_end") {
    if (msg.willRetry) {
      channel.pendingContinue = null; // pi 自己会重试，不插手
    } else {
      const verdict = detectPrematureEnd(msg.messages);
      const hasRecoveryBudget = canScheduleRecovery(verdict, channel.autoContinueCount, AUTO_CONTINUE_MAX);
      channel.pendingContinue = hasRecoveryBudget ? verdict : null;
      if (!verdict.trigger) channel.autoContinueCount = 0; // 健康结束 → 连续计数清零
      else if (!hasRecoveryBudget) {
        smokeLog(`auto-continue give up after ${channel.autoContinueCount} attempts sf=${channel.sessionFile}`);
      }
    }
  }
  let autoRetryPending = false;
  if (msg && msg.type === "agent_settled") {
    clearPromptPending(channel);
    autoRetryPending = scheduleAutoContinue(channel);
    channel.streaming = autoRetryPending;
    pushPoolStatus();
    if (!autoRetryPending) reapPool();
  }
  // 打上会话标记转发给渲染进程（渲染进程据此区分前台/后台事件）
  sendToRenderer("pi:event", {
    __sf: channel.sessionFile,
    ...msg,
    ...(msg && msg.type === "agent_end" && channel.pendingContinue ? { autoRetryPending: true } : {}),
    ...(autoRetryPending ? { autoRetryPending: true } : {}),
  });
  // 运行结束后在后台重建首屏缓存，用户稍后切回来时不再等待历史与 RPC 聚合。
  if (msg && msg.type === "agent_settled" && !autoRetryPending) {
    setTimeout(() => {
      if (!channel.dead && isChannelIdle(channel) && pool.get(channel.sessionFile) === channel) {
        channelBundle(channel).catch(() => {});
      }
    }, 120);
  }
}

/** 正在运行的会话（供侧边栏指示器）：[{ file, cwd }] */
function poolStatus() {
  const out = [];
  for (const ch of pool.values()) {
    if (!isChannelBusy(ch) || !ch.sessionFile || ch.sessionFile.startsWith("ephemeral-")) continue;
    out.push({ file: ch.sessionFile, cwd: ch.cwd });
  }
  return out;
}

function pushPoolStatus() {
  sendToRenderer("pi:event", { type: "__pool_status__", running: poolStatus() });
}

async function spawnChannel(cwd) {
  const cliPath = resolvePiCli();
  if (!cliPath) {
    throw new Error(
      "找不到 pi CLI（dist/cli.js）。请先全局安装：npm i -g @earendil-works/pi-coding-agent"
    );
  }
  const client = new PiRpcClient();
  const channel = {
    client,
    cwd,
    sessionFile: null,
    streaming: false,
    promptPending: false,
    promptPendingTimer: null,
    dead: false,
    lastActive: Date.now(),
    id: ++channelSeq,
    bundleCache: new AsyncRevisionCache({ maxAgeMs: 30000 }),
    autoContinueCount: 0, // 连续自动续跑次数（健康结束/用户干预时清零）
    pendingContinue: null, // agent_end 判定出的伪结束结论，settled 时消费
    autoContinueTimer: null, // 延时发射的续跑定时器
  };
  client.on("event", (msg) => forwardChannelEvent(channel, msg));
  client.on("exit", (info) => {
    startingChannels.delete(channel);
    channel.dead = true;
    channel.streaming = false;
    clearPromptPending(channel);
    if (channel.autoContinueTimer) {
      clearTimeout(channel.autoContinueTimer);
      channel.autoContinueTimer = null;
    }
    channel.pendingContinue = null;
    if (channel.sessionFile && pool.get(channel.sessionFile) === channel) {
      pool.delete(channel.sessionFile);
    }
    // 主动停止（切换项目/进程回收/删除会话）属于正常行为，不通知渲染进程
    if (!info.intentional) {
      sendToRenderer("pi:event", { type: "__rpc_exit__", __sf: channel.sessionFile, ...info });
    }
    pushPoolStatus();
  });
  if (DEV) client.on("stderr", (text) => process.stderr.write(`[pi stderr] ${text}`));

  startingChannels.add(channel);
  try {
    client.start({ cwd, cliPath });
    smokeLog(`rpc started cwd=${cwd}`);

    const stateRes = await client.sendCommand({ type: "get_state" }, { timeoutMs: 30000 });
    if (!stateRes.success) throw new Error(stateRes.error || "pi 启动失败");
    channel.sessionFile = stateRes.data.sessionFile || `ephemeral-${channel.id}`;
    pool.set(channel.sessionFile, channel);
    return channel;
  } catch (err) {
    client.stop();
    throw err;
  } finally {
    startingChannels.delete(channel);
  }
}

function setActive(channel) {
  activeKey = channel.sessionFile;
  currentCwd = channel.cwd;
  channel.lastActive = Date.now();
  lastByProject.set(channel.cwd, channel.sessionFile);
}

/** 回收多余的空闲后台进程 */
function reapPool() {
  const idle = [...pool.values()].filter(
    (channel) => channel.sessionFile !== activeKey && isChannelIdle(channel)
  );
  if (pool.size <= MAX_POOL && idle.length <= MAX_IDLE_CHANNELS) return;
  idle.sort((a, b) => a.lastActive - b.lastActive);
  while ((pool.size > MAX_POOL || idle.length > MAX_IDLE_CHANNELS) && idle.length) {
    const victim = idle.shift();
    pool.delete(victim.sessionFile);
    victim.client.stop();
    smokeLog(`reaped channel ${victim.sessionFile}`);
  }
}

function stopStartingChannels() {
  for (const channel of startingChannels) channel.client.stop();
  startingChannels.clear();
  projectStartInflight.clear();
}

function killAllChannels() {
  for (const channel of pool.values()) channel.client.stop();
  stopStartingChannels();
  pool.clear();
  activeKey = null;
}

/**
 * 读取会话首屏历史。
 * 已落盘会话走文件分页；尚未落盘的新会话读取 RPC 内存消息。
 */
async function initialChannelHistory(channel) {
  const file = channel.sessionFile;
  if (file && file.endsWith(".jsonl") && fs.existsSync(file)) {
    return historyStore.readInitialPage(file);
  }
  const response = await channel.client.sendCommand({ type: "get_messages" }, { timeoutMs: 30000 });
  if (!response.success) throw new Error(response.error || "读取会话消息失败");
  const messages = response.data.messages || [];
  return { messages, cursor: 0, hasMore: false, total: messages.length, remaining: 0 };
}

/** 实际拉取一个会话的首屏界面数据。 */
async function buildChannelBundle(channel) {
  const c = channel.client;
  // 模型列表 / 思考级别 / 斜杠命令对同一进程是常量，按频道缓存：
  // 重挂会话时省掉 3 条 RPC 往返（切换明显更快）
  if (!channel.extrasPromise) {
    channel.extrasPromise = Promise.all([
      c.sendCommand({ type: "get_available_models" }, { timeoutMs: 30000 }),
      c.sendCommand({ type: "get_available_thinking_levels" }, { timeoutMs: 30000 }),
      c.sendCommand({ type: "get_commands" }, { timeoutMs: 30000 }),
    ])
      .then(([modelsRes, levelsRes, commandsRes]) => ({
        models: modelsRes.success ? modelsRes.data.models : [],
        thinkingLevels: levelsRes.success ? levelsRes.data.levels : ["off"],
        commands: commandsRes.success ? commandsRes.data.commands : [],
      }))
      .catch(() => {
        channel.extrasPromise = null; // 失败下次重试
        return { models: [], thinkingLevels: ["off"], commands: [] };
      });
  }
  const [stateRes, history, statsRes, extras] = await Promise.all([
    c.sendCommand({ type: "get_state" }, { timeoutMs: 30000 }),
    initialChannelHistory(channel),
    c.sendCommand({ type: "get_session_stats" }, { timeoutMs: 30000 }),
    channel.extrasPromise,
  ]);
  return {
    cwd: channel.cwd,
    state: stateRes.success ? stateRes.data : null,
    messages: history.messages,
    history: {
      cursor: history.cursor,
      hasMore: history.hasMore,
      total: history.total,
      remaining: history.remaining,
      partialStart: history.partialStart,
      partialEnd: history.partialEnd,
    },
    models: extras.models,
    thinkingLevels: extras.thinkingLevels,
    commands: extras.commands,
    stats: statsRes.success ? statsRes.data : null,
    errors: [stateRes]
      .filter((r) => !r.success)
      .map((r) => r.error || "unknown error"),
  };
}

/** 命中缓存时不再重复读历史和发送状态 RPC；并发调用共享同一次构建。 */
function channelBundle(channel) {
  const cached = channel.bundleCache.hasValue();
  const startedAt = Date.now();
  return channel.bundleCache.get(() => buildChannelBundle(channel)).then((bundle) => {
    smokeLog(`channel bundle ${cached ? "hit" : "miss"} ${Date.now() - startedAt}ms sf=${channel.sessionFile}`);
    return bundle;
  });
}

function findProjectChannel(cwd) {
  const lastFile = lastByProject.get(cwd);
  let channel = lastFile ? pool.get(lastFile) : null;
  if (channel && channel.dead) channel = null;
  for (const candidate of pool.values()) {
    if (candidate.cwd !== cwd || candidate.dead) continue;
    if (!channel || candidate.lastActive > channel.lastActive) channel = candidate;
  }
  return channel;
}

/** 同一项目的 hover 预备与正式切换共享冷启动，避免重复起两个大进程。 */
function getOrStartProjectChannel(cwd) {
  const existing = findProjectChannel(cwd);
  if (existing) return Promise.resolve(existing);
  const inflight = projectStartInflight.get(cwd);
  if (inflight) return inflight;
  const pending = spawnChannel(cwd).finally(() => {
    if (projectStartInflight.get(cwd) === pending) projectStartInflight.delete(cwd);
  });
  projectStartInflight.set(cwd, pending);
  return pending;
}

/** 鼠标移入项目时后台准备频道和首屏；不改变当前活动项目。 */
async function prepareProject(cwd) {
  if (typeof cwd !== "string" || !cwd) throw new TypeError("项目路径无效");
  const channel = await getOrStartProjectChannel(cwd);
  channel.lastActive = Date.now();
  await channelBundle(channel);
  reapPool();
  return { ready: true, sessionFile: channel.sessionFile };
}

/** 启动/切换项目：优先重挂该项目最近的频道；没有可复用频道时才启动进程。 */
async function connectProject(cwd) {
  const requestSeq = ++projectConnectSeq;
  currentCwd = cwd;
  rememberCwd(cwd);

  const channel = await getOrStartProjectChannel(cwd);
  if (requestSeq !== projectConnectSeq) {
    reapPool();
    const err = new Error("项目切换请求已过期");
    err.stale = true;
    throw err;
  }

  setActive(channel);
  reapPool();
  const bundle = await channelBundle(channel);
  if (requestSeq !== projectConnectSeq) {
    reapPool();
    const err = new Error("项目切换请求已过期");
    err.stale = true;
    throw err;
  }
  return bundle;
}

/** 切换到指定会话文件：
 *  1) 进程池里已有 → 直接重挂（不打断后台运行）
 *  2) 同项目且当前频道空闲 → 在原进程内 switch_session（与 CLI /resume 同路径，省去冷启动）
 *  3) 否则按需启动一个新进程加载目标会话 */
async function switchToSession(file) {
  const pooled = pool.get(file);
  if (pooled && !pooled.dead) {
    setActive(pooled);
    reapPool();
    return channelBundle(pooled);
  }

  // 用会话自己的 cwd 起进程（跨项目重挂时工具才能在正确目录执行）
  const sessionCwd = await readSessionCwd(file);
  const targetCwd = sessionCwd || currentCwd;

  // 热路径：当前频道空闲且同项目 → 进程内切换，不起新进程
  const active = activeChannel();
  if (isChannelIdle(active) && active.cwd === targetCwd) {
    const res = await active.client.sendCommand({ type: "switch_session", sessionPath: file });
    if (res.success && !(res.data && res.data.cancelled)) {
      // 重新挂到目标会话文件
      pool.delete(active.sessionFile);
      active.sessionFile = file;
      pool.set(file, active);
      active.bundleCache.invalidate();
      resetAutoContinue(active);
      setActive(active);
      return channelBundle(active);
    }
    if (res.data && res.data.cancelled) {
      const err = new Error("切换被取消");
      err.cancelled = true;
      throw err;
    }
    // 失败则回退到独立进程路径（当前频道保持原会话不动）
    smokeLog(`in-place switch_session failed: ${res.error || "unknown"}`);
  }

  const channel = await spawnChannel(targetCwd);
  const res = await channel.client.sendCommand({ type: "switch_session", sessionPath: file });
  if (!res.success) {
    pool.delete(channel.sessionFile);
    channel.client.stop();
    throw new Error(res.error || "switch_session 失败");
  }
  if (res.data && res.data.cancelled) {
    pool.delete(channel.sessionFile);
    channel.client.stop();
    const err = new Error("切换被取消");
    err.cancelled = true;
    throw err;
  }
  // 重新挂到目标会话文件
  pool.delete(channel.sessionFile);
  channel.sessionFile = file;
  pool.set(file, channel);
  channel.bundleCache.invalidate();
  resetAutoContinue(channel);
  setActive(channel);
  reapPool();
  return channelBundle(channel);
}

/** 新建会话：当前会话空闲则复用其进程，否则另起进程（不中断运行中的会话） */
async function newSession() {
  const channel = activeChannel();
  if (isChannelIdle(channel)) {
    const res = await channel.client.sendCommand({ type: "new_session" });
    if (!res.success) throw new Error(res.error || "new_session 失败");
    if (res.data && res.data.cancelled) return { cancelled: true };
    resetAutoContinue(channel);
    // 会话文件已更换，重新挂 key
    const st = await channel.client.sendCommand({ type: "get_state" });
    if (st.success && st.data.sessionFile && st.data.sessionFile !== channel.sessionFile) {
      pool.delete(channel.sessionFile);
      channel.sessionFile = st.data.sessionFile;
      pool.set(channel.sessionFile, channel);
    }
    channel.bundleCache.invalidate();
    setActive(channel);
    return { bundle: await channelBundle(channel) };
  }
  const fresh = await spawnChannel(currentCwd);
  setActive(fresh);
  reapPool();
  return { bundle: await channelBundle(fresh) };
}

// ---------------------------------------------------------------------------
// IPC
// ---------------------------------------------------------------------------

ipcMain.handle("app:init", () => {
  const cfg = loadConfig();
  const cliPath = resolvePiCli();
  return {
    piFound: !!cliPath,
    cliPath,
    cwd: cfg.lastCwd || process.cwd(),
    recentCwds: cfg.recentCwds || [],
    projects: getProjects(),
    home: app.getPath("home"),
    versions: { electron: process.versions.electron, node: process.versions.node },
  };
});

ipcMain.handle("folder:pick", async (e) => {
  const parent = BrowserWindow.fromWebContents(e.sender) || win;
  const result = await dialog.showOpenDialog(parent, {
    title: "选择项目文件夹",
    defaultPath: currentCwd || undefined,
    properties: ["openDirectory", "createDirectory"],
  });
  if (result.canceled || !result.filePaths[0]) return null;
  return result.filePaths[0];
});



ipcMain.handle("pi:connect", async (_e, cwd) => {
  try {
    return { ok: true, data: await connectProject(cwd) };
  } catch (err) {
    return {
      ok: false,
      error: String(err && err.message ? err.message : err),
      stale: !!(err && err.stale),
    };
  }
});

ipcMain.handle("pi:prepareProject", async (_e, cwd) => {
  try {
    return { ok: true, ...(await prepareProject(cwd)) };
  } catch (err) {
    return { ok: false, error: String(err && err.message ? err.message : err) };
  }
});

ipcMain.handle("pi:switchSession", async (_e, file) => {
  try {
    return { ok: true, data: await switchToSession(file) };
  } catch (err) {
    return { ok: false, error: String(err && err.message ? err.message : err), cancelled: !!err.cancelled };
  }
});

ipcMain.handle("pi:newSession", async () => {
  try {
    return { ok: true, ...(await newSession()) };
  } catch (err) {
    return { ok: false, error: String(err && err.message ? err.message : err) };
  }
});

ipcMain.handle("pi:cmd", async (_e, cmd) => {
  const channel = activeChannel();
  if (!channel || channel.dead || !channel.client.running) {
    return { type: "response", success: false, error: "pi 进程未运行" };
  }
  const isPrompt = !!(cmd && cmd.type === "prompt");
  try {
    // prompt 写入到 agent_start 之间也视为运行中，防止快速切换时被空闲回收。
    if (isPrompt) {
      resetAutoContinue(channel);
      markPromptPending(channel);
      pushPoolStatus();
    }
    const response = await channel.client.sendCommand(cmd);
    if (response && response.success && cmd && BUNDLE_MUTATING_COMMANDS.has(cmd.type)) {
      channel.bundleCache.invalidate();
      if (cmd.type === "set_model" || cmd.type === "cycle_model") channel.extrasPromise = null;
    }
    if (isPrompt && (!response || response.success === false)) {
      clearPromptPending(channel);
      pushPoolStatus();
      reapPool();
    }
    return response;
  } catch (err) {
    if (isPrompt) {
      clearPromptPending(channel);
      pushPoolStatus();
      reapPool();
    }
    return { type: "response", success: false, error: String(err && err.message ? err.message : err) };
  }
});

ipcMain.handle("sessions:list", async () => {
  try {
    return { ok: true, sessions: await listSessions(), pinned: getPinned() };
  } catch (err) {
    return { ok: false, error: String(err && err.message ? err.message : err), sessions: [], pinned: [] };
  }
});

ipcMain.handle("sessions:historyPage", async (_e, file, cursor) => {
  const active = activeChannel();
  if (!active || active.dead || active.sessionFile !== file) {
    return { ok: false, error: "会话已切换，历史分页请求已失效" };
  }
  try {
    return { ok: true, page: await historyStore.readOlderPage(file, cursor) };
  } catch (err) {
    return { ok: false, error: String(err && err.message ? err.message : err) };
  }
});

ipcMain.handle("sessions:historyMessage", async (_e, file, entryId) => {
  const active = activeChannel();
  if (!active || active.dead || active.sessionFile !== file) {
    return { ok: false, error: "会话已切换，工具输出请求已失效" };
  }
  try {
    return { ok: true, message: await historyStore.readMessage(file, entryId) };
  } catch (err) {
    return { ok: false, error: String(err && err.message ? err.message : err) };
  }
});

ipcMain.handle("sessions:subagent", async (_e, file, toolCallId) => {
  try {
    if (typeof file !== "string" || typeof toolCallId !== "string") throw new TypeError("子代理请求无效");
    const known = await listSessions();
    const normalized = path.resolve(file);
    if (!known.some((session) => path.resolve(session.file) === normalized)) {
      throw new Error("子代理所属会话不存在");
    }
    return { ok: true, exchange: await historyStore.readToolExchange(file, toolCallId) };
  } catch (err) {
    return { ok: false, error: String(err && err.message ? err.message : err) };
  }
});

// ---------------------------------------------------------------------------
// 自定义供应商与模型（~/.pi/agent/models.json）
// pi 进程只在启动时读取 models.json，因此保存后热重启空闲频道让配置立即生效
// ---------------------------------------------------------------------------

function modelsConfigPath() {
  return path.join(getAgentDir(), "models.json");
}

function readModelsConfig() {
  const file = modelsConfigPath();
  try {
    const json = JSON.parse(fs.readFileSync(file, "utf8"));
    return { providers: json.providers || {}, path: file, error: null };
  } catch (err) {
    if (err && err.code === "ENOENT") return { providers: {}, path: file, error: null };
    return { providers: {}, path: file, error: String(err && err.message ? err.message : err) };
  }
}

function writeModelsConfig(providers) {
  const file = modelsConfigPath();
  let json = {};
  try {
    json = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    // 文件不存在或损坏 → 重建
  }
  if (providers && Object.keys(providers).length) json.providers = providers;
  else delete json.providers;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(json, null, 2) + "\n");
}

/** 配置（models.json / settings.json 资源开关 / 包）变更后：
 *  停掉所有空闲频道（它们持有旧的资源快照），运行中的不动；
 *  当前频道被停掉时自动重挂同一会话并返回新 bundle。 */
async function restartIdleChannels() {
  const active = activeChannel();
  const activeRestarted = isChannelIdle(active);
  const activeFile = activeRestarted ? active.sessionFile : null;

  stopStartingChannels();
  for (const ch of [...pool.values()]) {
    if (!isChannelIdle(ch)) continue;
    pool.delete(ch.sessionFile);
    ch.client.stop();
  }

  if (activeFile && !activeFile.startsWith("ephemeral-")) {
    return { restarted: true, bundle: await switchToSession(activeFile) };
  }
  if (activeFile) {
    return { restarted: true, bundle: await connectProject(currentCwd) };
  }
  return { restarted: false, bundle: null };
}

ipcMain.handle("pool:status", () => poolStatus());

ipcMain.handle("usage:query", async (_e, filters) => {
  try {
    return { ok: true, data: await usageStore.query(filters || {}) };
  } catch (err) {
    return { ok: false, error: String(err && err.message ? err.message : err) };
  }
});

// ---------------------------------------------------------------------------
// 扩展与插件管理（extensions / skills / prompts / themes / packages）
// 变更资源开关或包后热重启空闲频道，让 pi 进程重新加载资源
// ---------------------------------------------------------------------------

ipcMain.handle("ext:scan", () => {
  try {
    return { ok: true, ...extManager.scanAll() };
  } catch (err) {
    return { ok: false, error: String(err && err.message ? err.message : err) };
  }
});

ipcMain.handle("ext:setEnabled", async (_e, type, filePath, enabled) => {
  try {
    extManager.setResourceEnabled(type, filePath, !!enabled);
    const r = await restartIdleChannels();
    return { ok: true, ...r };
  } catch (err) {
    return { ok: false, error: String(err && err.message ? err.message : err) };
  }
});

ipcMain.handle("ext:delete", async (_e, deletePath) => {
  try {
    await extManager.deleteResource(deletePath);
    const r = await restartIdleChannels();
    return { ok: true, ...r };
  } catch (err) {
    return { ok: false, error: String(err && err.message ? err.message : err) };
  }
});

ipcMain.handle("ext:create", async (_e, name) => {
  try {
    const file = extManager.createExtension(name);
    const r = await restartIdleChannels();
    return { ok: true, file, ...r };
  } catch (err) {
    return { ok: false, error: String(err && err.message ? err.message : err) };
  }
});

ipcMain.handle("ext:createPrompt", async (_e, name, payload) => {
  try {
    const file = extManager.createPrompt(name, payload || {});
    const r = await restartIdleChannels();
    return { ok: true, file, ...r };
  } catch (err) {
    return { ok: false, error: String(err && err.message ? err.message : err) };
  }
});

ipcMain.handle("ext:saveContext", async (_e, name, content) => {
  try {
    const file = extManager.saveContextFile(name, content);
    const r = await restartIdleChannels();
    return { ok: true, file, ...r };
  } catch (err) {
    return { ok: false, error: String(err && err.message ? err.message : err) };
  }
});

/** 诊断扩展加载错误（短命 RPC 探测进程，几秒） */
ipcMain.handle("ext:diagnose", async () => {
  try {
    const r = await extManager.diagnoseExtensions();
    return { ok: true, ...r };
  } catch (err) {
    return { ok: false, error: String(err && err.message ? err.message : err) };
  }
});

ipcMain.handle("ext:reveal", (_e, p) => {
  if (typeof p === "string" && p) shell.showItemInFolder(p);
});

ipcMain.handle("ext:openDir", (_e, p) => {
  if (typeof p === "string" && p) shell.openPath(p);
});

ipcMain.handle("pkg:run", async (_e, action, source, opId) => {
  try {
    await extManager.runPackageCommand(action, source || null, (line) => {
      sendToRenderer("ext:pkgOutput", { opId, action, source, line });
    });
    const r = await restartIdleChannels();
    return { ok: true, ...r };
  } catch (err) {
    return {
      ok: false,
      error: String(err && err.message ? err.message : err),
      detail: err && err.detail ? String(err.detail) : null,
    };
  }
});

// ---------------------------------------------------------------------------
// 项目 git 管理（当前项目 cwd 的仓库）：状态/分支/历史/暂存/提交/合并 + AI 提交信息
// 所有写操作包装统一返回 { ok, error?, detail?, ... }，失败原样透传 git 错误
// ---------------------------------------------------------------------------

// cwd 路由：Git 标签绑定的仓库目录优先，否则用当前项目
function gitCwdFor(webContents) {
  return contextCwds.get(webContents.id) || currentCwd || process.cwd();
}

// 渲染层切换 Git 标签时绑定/解绑仓库目录（null = 回到当前项目）
ipcMain.handle("gitproj:setContext", (e, cwd) => {
  if (typeof cwd === "string" && cwd.trim()) contextCwds.set(e.sender.id, cwd.trim());
  else contextCwds.delete(e.sender.id);
  return { ok: true };
});

async function gitQuery(event, fn, args = []) {
  try {
    return await fn(gitCwdFor(event.sender), ...args);
  } catch (err) {
    return { ok: false, error: String(err && err.message ? err.message : err) };
  }
}

ipcMain.handle("gitproj:status", (e) => gitQuery(e, git.status));
ipcMain.handle("gitproj:branches", (e) => gitQuery(e, git.branches));
ipcMain.handle("gitproj:log", (e, opts) => gitQuery(e, git.log, [opts || {}]));
ipcMain.handle("gitproj:commitDetail", (e, hash) => gitQuery(e, git.commitDetail, [hash]));
ipcMain.handle("gitproj:diff", (e, opts) => gitQuery(e, git.diff, [opts || {}]));
ipcMain.handle("gitproj:stage", (e, files) => gitQuery(e, gitOps.stage, [files]));
ipcMain.handle("gitproj:unstage", (e, files) => gitQuery(e, gitOps.unstage, [files]));
ipcMain.handle("gitproj:discard", (e, files) => gitQuery(e, gitOps.discard, [files]));
ipcMain.handle("gitproj:rollback", (e, files) => gitQuery(e, gitOps.rollback, [files]));
ipcMain.handle("gitproj:deleteFiles", (e, files) => gitQuery(e, gitOps.deleteFiles, [files]));
ipcMain.handle("gitproj:addToGitignore", (e, file) => gitQuery(e, gitOps.addToGitignore, [file]));
ipcMain.handle("gitproj:commit", (e, payload) => gitQuery(e, gitOps.commit, [payload || {}]));
ipcMain.handle("gitproj:checkout", (e, name) => gitQuery(e, gitOps.checkout, [name]));
ipcMain.handle("gitproj:checkoutWithStash", (e, name) => gitQuery(e, gitOps.checkoutWithStash, [name]));
ipcMain.handle("gitproj:checkoutRemote", (e, name) => gitQuery(e, gitOps.checkoutRemote, [name]));
ipcMain.handle("gitproj:createBranch", (e, payload) => gitQuery(e, gitOps.createBranch, [payload || {}]));
ipcMain.handle("gitproj:renameBranch", (e, payload) => gitQuery(e, gitOps.renameBranch, [payload || {}]));
ipcMain.handle("gitproj:createTag", (e, payload) => gitQuery(e, gitOps.createTag, [payload || {}]));
ipcMain.handle("gitproj:pushTag", (e, name) => gitQuery(e, gitOps.pushTag, [name]));
ipcMain.handle("gitproj:deleteBranch", (e, payload) => gitQuery(e, gitOps.deleteBranch, [payload || {}]));
ipcMain.handle("gitproj:merge", (e, name) => gitQuery(e, gitOps.merge, [name]));
ipcMain.handle("gitproj:fetch", (e) => gitQuery(e, gitOps.fetchAll));
ipcMain.handle("gitproj:pull", (e) => gitQuery(e, gitOps.pull));
ipcMain.handle("gitproj:push", (e) => gitQuery(e, gitOps.push));
ipcMain.handle("gitproj:genCommitMsg", (e, opts) => gitQuery(e, gitOps.generateCommitMessage, [opts || {}]));
ipcMain.handle("gitproj:aiDefaults", () => ({ ok: true, prompt: gitOps.COMMIT_MSG_PROMPT }));

// 渲染进程销毁时顺带清理其 Git 上下文绑定
app.on("web-contents-destroyed", (_e, contents) => contextCwds.delete(contents.id));

// ---------------------------------------------------------------------------
// 应用自更新：开发环境走 git（main 分支拉取），绿色版走 http（latest.json + zip）
// ---------------------------------------------------------------------------

let lastUpdateStatus = { isRepo: false, behind: 0, ahead: 0, commits: [] };
let updateCheckRunning = false;
let pendingHttpRestart = false; // http 更新已就绪：退出后由辅助脚本替换文件并重启
let relaunchScheduled = false;

function scheduleAppRelaunch() {
  if (relaunchScheduled) return { ok: true, alreadyScheduled: true };
  relaunchScheduled = true;
  // 给渲染进程一帧时间显示重启遮罩，同时阻止连点启动多个实例。
  setTimeout(() => {
    killAllChannels();
    // http 更新：辅助脚本在进程退出后替换文件并负责拉起新实例，不能再 relaunch
    if (!pendingHttpRestart) app.relaunch();
    app.exit(0);
  }, 400);
  return { ok: true, alreadyScheduled: false };
}

async function checkForUpdatesAndNotify({ manual = false } = {}) {
  if (updateCheckRunning) return lastUpdateStatus;
  updateCheckRunning = true;
  try {
    const status = await updater.checkForUpdates(app.getAppPath(), { currentVersion: app.getVersion() });
    status.checkedAt = Date.now();
    const isNew = status.behind > 0 && status.behind !== (lastUpdateStatus.behind || 0);
    lastUpdateStatus = status;
    sendToRenderer("git:updateStatus", status);
    // 定时检查发现新提交 → toast 提醒（手动检查由弹窗自己展示）
    if (!manual && isNew) {
      sendToRenderer("git:updateToast", status);
    }
    return status;
  } finally {
    updateCheckRunning = false;
  }
}

ipcMain.handle("git:checkUpdates", () => checkForUpdatesAndNotify({ manual: true }));
ipcMain.handle("git:getStatus", () => lastUpdateStatus);

ipcMain.handle("git:update", async () => {
  try {
    const result = await updater.applyUpdate(app.getAppPath(), lastUpdateStatus, { currentVersion: app.getVersion() });
    if (result && result.ok && result.http) pendingHttpRestart = true;
    return result;
  } catch (err) {
    return { ok: false, error: String(err && err.message ? err.message : err), detail: err && err.stack ? String(err.stack) : null, steps: [] };
  }
});

ipcMain.handle("app:relaunch", scheduleAppRelaunch);
// 兼容旧版渲染进程在热更新期间发出的重启请求。
ipcMain.handle("git:relaunch", scheduleAppRelaunch);

// ---------------------------------------------------------------------------
// 关于窗口：版本信息 + 主动检查更新（应用 git 更新 / pi 版本更新）
// ---------------------------------------------------------------------------

/** 读取 pi 包的版本号（cli 路径 → 包根 package.json） */
function piCliVersion(cliPath) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(path.dirname(cliPath), "..", "package.json"), "utf8"));
    return pkg.version || null;
  } catch {
    return null;
  }
}

function piSourceLabel(cliPath) {
  if (!cliPath) return null;
  const normalized = cliPath.replace(/\\/g, "/");
  if (normalized.includes("/vendor/pi/")) return "内置";
  return "自定义"; // resolvePiCli 只返回内置或 PI_CLI_PATH 显式指定
}

ipcMain.handle("app:versionInfo", () => {
  const cliPath = resolvePiCli();
  return {
    appVersion: app.getVersion(),
    electron: process.versions.electron,
    node: process.versions.node,
    chrome: process.versions.chrome,
    platform: process.platform,
    arch: process.arch,
    pi: cliPath
      ? { version: piCliVersion(cliPath), source: piSourceLabel(cliPath), cliPath }
      : null,
  };
});

/** 检查 pi 最新版本（npm registry / 镜像） */
ipcMain.handle("pi:checkUpdate", async () => {
  try {
    const pr = require(path.join(__dirname, "..", "..", "tools", "pi-runtime.js"));
    const latest = await pr.latestVersion();
    const cliPath = resolvePiCli();
    const current = cliPath ? piCliVersion(cliPath) : null;
    return { ok: true, latest, current, hasUpdate: !!(latest && current && latest !== current) };
  } catch (err) {
    return { ok: false, error: String(err && err.message ? err.message : err) };
  }
});

/** 立即更新 pi（装到 vendor/pi 并热重启空闲频道）。
 *  注意顺序：先停空闲频道释放 vendor/pi 文件锁（Windows 上 .node 模块被进程占用时无法删除），
 *  装完再重挂当前会话；运行中的频道不动（更新对新进程生效）。 */
ipcMain.handle("pi:update", async () => {
  try {
    const pr = require(path.join(__dirname, "..", "..", "tools", "pi-runtime.js"));
    const active = activeChannel();
    const activeFile =
      isChannelIdle(active) && active.sessionFile && !active.sessionFile.startsWith("ephemeral-")
        ? active.sessionFile
        : null;
    stopStartingChannels();
    for (const ch of [...pool.values()]) {
      if (!isChannelIdle(ch)) continue;
      pool.delete(ch.sessionFile);
      ch.client.stop();
    }
    const r = await pr.installOrUpdatePi();
    let restarted = false;
    let bundle = null;
    if (r.updated) {
      if (activeFile) {
        bundle = await switchToSession(activeFile);
        restarted = true;
      } else {
        const rr = await restartIdleChannels();
        restarted = rr.restarted;
        bundle = rr.bundle;
      }
    }
    return { ok: true, ...r, restarted, bundle };
  } catch (err) {
    return { ok: false, error: String(err && err.message ? err.message : err) };
  }
});

ipcMain.handle("modelsConfig:read", () => {
  try {
    return { ok: true, ...readModelsConfig() };
  } catch (err) {
    return { ok: false, error: String(err && err.message ? err.message : err) };
  }
});

ipcMain.handle("modelsConfig:saveProvider", async (_e, id, prevId, cfg) => {
  try {
    const { providers } = readModelsConfig();
    if (prevId && prevId !== id) delete providers[prevId];
    providers[id] = cfg;
    writeModelsConfig(providers);
    const r = await restartIdleChannels();
    return { ok: true, ...r };
  } catch (err) {
    return { ok: false, error: String(err && err.message ? err.message : err) };
  }
});

ipcMain.handle("modelsConfig:deleteProvider", async (_e, id) => {
  try {
    const { providers } = readModelsConfig();
    delete providers[id];
    writeModelsConfig(providers);
    const r = await restartIdleChannels();
    return { ok: true, ...r };
  } catch (err) {
    return { ok: false, error: String(err && err.message ? err.message : err) };
  }
});

ipcMain.handle("sessions:setPinned", (_e, file, pinned) => {
  const cfg = loadConfig();
  const set = new Set(Array.isArray(cfg.pinned) ? cfg.pinned : []);
  if (pinned) set.add(file);
  else set.delete(file);
  cfg.pinned = [...set];
  saveConfig(cfg);
  return cfg.pinned;
});

ipcMain.handle("sessions:delete", async (_e, file) => {
  try {
    // 若在进程池中，先停掉对应进程
    const channel = pool.get(file);
    if (channel) {
      pool.delete(file);
      channel.client.stop();
    }
    // 文件可能从未落盘（pi 首条助手消息才写盘），不存在时视为已删除
    if (fs.existsSync(file)) await shell.trashItem(file);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: String(err && err.message ? err.message : err) };
  }
});

// 空会话自动清理：仅当会话没有任何消息时才删除（文件未落盘则只清池子）
ipcMain.handle("sessions:deleteIfEmpty", async (_e, file) => {
  try {
    if (typeof file !== "string" || !file) return { ok: false, error: "bad file" };
    // 当前活动频道正在使用的会话绝不删（如断线重连后 prev == current）
    const active = activeChannel();
    if (active && active.sessionFile === file) return { ok: true, deleted: false };
    if (!fs.existsSync(file)) return { ok: true, deleted: false }; // 从未落盘：磁盘上本就不存在
    if (await sessionHasMessages(file)) return { ok: true, deleted: false };
    const channel = pool.get(file);
    if (channel) {
      pool.delete(file);
      channel.client.stop();
    }
    await shell.trashItem(file);
    return { ok: true, deleted: true };
  } catch (err) {
    return { ok: false, error: String(err && err.message ? err.message : err) };
  }
});

ipcMain.handle("shell:openExternal", (_e, url) => {
  if (typeof url === "string" && /^https?:\/\//i.test(url)) shell.openExternal(url);
});

ipcMain.handle("shell:showItem", (_e, p) => {
  // 渲染层可能拼接 root/相对路径（混用斜杠），先归一化再交给系统
  if (typeof p === "string") shell.showItemInFolder(path.normalize(p));
});

// ---------------------------------------------------------------------------
// 聊天文件引用（Codex 风格文件 chip）：解析相对会话目录的路径并打开/校验
// ---------------------------------------------------------------------------

/** Open only a path that resolves to one exact, existing filesystem entry. */
ipcMain.handle("files:openPath", async (_e, payload) => {
  try {
    const info = resolveChatFile(
      payload && payload.path,
      payload && payload.cwd,
      payload && payload.context
    );
    if (!info.exists) {
      return {
        ok: false,
        exists: false,
        resolved: info.resolved,
        ambiguous: !!info.ambiguous,
      };
    }
    const err = await shell.openPath(info.resolved);
    return err
      ? { ok: false, error: err, resolved: info.resolved }
      : { ok: true, resolved: info.resolved, isDir: info.isDir };
  } catch (err) {
    return { ok: false, error: String(err && err.message ? err.message : err) };
  }
});

/** Resolve each candidate independently so identical names in different messages cannot collide. */
ipcMain.handle("files:resolvePaths", (_e, payload) => {
  const list = (payload && payload.paths) || [];
  const cwd = payload && payload.cwd;
  return list.map((reference) => {
    const input = typeof reference === "string" ? reference : reference && reference.path;
    const context = typeof reference === "object" && reference ? reference.context : "";
    return { input, ...resolveChatFile(input, cwd, context) };
  });
});

// ---------------------------------------------------------------------------
// 附件：剪贴板文件 / 文件读取 / 文件选择
// ---------------------------------------------------------------------------

/** 解析 Windows CF_HDROP 剪贴板格式（资源管理器 Ctrl+C 复制的文件）
 *  DROPFILES 结构：DWORD pFiles(0) + POINT pt(4,8字节) + BOOL fNC(12) + BOOL fWide(16)
 *  pFiles 偏移处为 null 分隔的文件名列表（fWide 时 UTF-16LE），以双 null 结尾 */
function parseHDrop(buf) {
  try {
    if (!buf || buf.length < 21) return [];
    const pFiles = buf.readUInt32LE(0);
    const fWide = buf.readUInt32LE(16) !== 0;
    const files = [];
    if (fWide) {
      let pos = pFiles;
      while (pos + 1 < buf.length) {
        let end = pos;
        while (end + 1 < buf.length && buf.readUInt16LE(end) !== 0) end += 2;
        if (end >= buf.length - 1) break;
        const name = buf.toString("utf16le", pos, end);
        if (!name) break;
        files.push(name);
        pos = end + 2;
      }
    } else {
      let pos = pFiles;
      while (pos < buf.length) {
        let end = pos;
        while (end < buf.length && buf[end] !== 0) end++;
        if (end >= buf.length) break;
        const name = buf.toString("utf8", pos, end);
        if (!name) break;
        files.push(name);
        pos = end + 1;
      }
    }
    return files;
  } catch {
    return [];
  }
}

/** 从系统剪贴板读取文件路径列表（资源管理器/访达中复制的文件） */
function readClipboardFiles() {
  try {
    const formats = clipboard.availableFormats();
    if (process.platform === "win32") {
      if (formats.includes("CF_HDROP")) {
        return parseHDrop(clipboard.readBuffer("CF_HDROP")).filter((f) => fs.existsSync(f));
      }
    } else if (process.platform === "darwin") {
      if (formats.includes("NSFilenamesPboardType")) {
        const raw = clipboard.read("NSFilenamesPboardType");
        const files = [];
        const re = /<string>([^<]+)<\/string>/g;
        let m;
        while ((m = re.exec(raw))) files.push(m[1]);
        return files.filter((f) => fs.existsSync(f));
      }
    } else {
      // Linux: text/uri-list
      for (const fmt of ["text/uri-list", "x-special/gnome-copied-files"]) {
        if (!formats.includes(fmt)) continue;
        const raw = clipboard.read(fmt) || "";
        return raw
          .split("\n")
          .map((l) => l.trim())
          .filter((l) => l.startsWith("file://"))
          .map((l) => decodeURIComponent(l.replace(/^file:\/\//, "/")))
          .filter((f) => fs.existsSync(f));
      }
    }
  } catch {
    // ignore
  }
  return [];
}

ipcMain.handle("clipboard:readFiles", () => readClipboardFiles());

ipcMain.handle("clipboard:readImage", () => {
  try {
    const img = clipboard.readImage();
    if (img && !img.isEmpty()) return img.toDataURL();
  } catch {
    // ignore
  }
  return null;
});

const MAX_FILE_READ = 30 * 1024 * 1024; // 30MB 原始文件上限

ipcMain.handle("files:readBase64", (_e, filePath) => {
  try {
    if (typeof filePath !== "string" || !filePath) return { ok: false, error: "无效路径" };
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return { ok: false, error: "不是文件" };
    if (stat.size > MAX_FILE_READ) return { ok: false, error: "文件过大（>30MB）", size: stat.size };
    const data = fs.readFileSync(filePath);
    return { ok: true, data: data.toString("base64"), size: stat.size };
  } catch (err) {
    return { ok: false, error: String(err && err.message ? err.message : err) };
  }
});

ipcMain.handle("files:stat", (_e, filePath) => {
  try {
    if (typeof filePath !== "string" || !filePath) return null;
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return null;
    return { size: stat.size, name: path.basename(filePath) };
  } catch {
    return null;
  }
});

ipcMain.handle("files:pick", async (e) => {
  const parent = BrowserWindow.fromWebContents(e.sender) || win;
  const result = await dialog.showOpenDialog(parent, {
    title: "添加附件",
    defaultPath: currentCwd || undefined,
    properties: ["openFile", "multiSelections"],
  });
  if (result.canceled) return [];
  return result.filePaths;
});

// ---------------------------------------------------------------------------
// Window controls (custom titlebar)
// ---------------------------------------------------------------------------

ipcMain.handle("window:minimize", () => {
  if (win) win.minimize();
});
ipcMain.handle("window:maximize", () => {
  if (!win) return;
  if (win.isMaximized()) win.unmaximize();
  else win.maximize();
});
ipcMain.handle("window:close", () => {
  if (win) win.close();
});
ipcMain.handle("window:flash", () => {
  // 任务完成时窗口不在前台 → 闪烁任务栏图标提醒
  if (win && !win.isDestroyed() && !win.isFocused()) win.flashFrame(true);
});

// ---------------------------------------------------------------------------
// Projects (Codex-style multi-project sidebar)
// ---------------------------------------------------------------------------

ipcMain.handle("projects:list", () => getProjects());

ipcMain.handle("projects:add", (_e, p) => {
  const cfg = loadConfig();
  if (typeof p === "string" && p) {
    cfg.projects = [p, ...(cfg.projects || []).filter((x) => x !== p)].slice(0, 20);
    saveConfig(cfg);
  }
  return getProjects();
});

ipcMain.handle("projects:remove", (_e, p) => {
  const cfg = loadConfig();
  cfg.projects = (cfg.projects || []).filter((x) => x !== p);
  saveConfig(cfg);
  return getProjects();
});

// ---------------------------------------------------------------------------
// 项目右键菜单：检测本机可用的 IDE / 终端，并可一键用其打开项目目录
// ---------------------------------------------------------------------------

/** 候选 opener 清单：探测到才出现在「在 IDE 中打开」子菜单里 */
const PROJECT_OPENER_DEFS = [
  { id: "vscode", label: "Visual Studio Code", bins: ["code"] },
  { id: "vscode-insiders", label: "VS Code - Insiders", bins: ["code-insiders"] },
  { id: "cursor", label: "Cursor", bins: ["cursor"] },
  { id: "windsurf", label: "Windsurf", bins: ["windsurf"] },
  { id: "zed", label: "Zed", bins: ["zed"] },
  { id: "sublime", label: "Sublime Text", bins: ["subl", "sublime_text"] },
  { id: "pycharm", label: "PyCharm", bins: ["pycharm", "pycharm64"], toolboxScript: /^pycharm/i },
  { id: "idea", label: "IntelliJ IDEA", bins: ["idea", "idea64"], toolboxScript: /^idea/i },
  { id: "webstorm", label: "WebStorm", bins: ["webstorm", "webstorm64"], toolboxScript: /^webstorm/i },
  { id: "goland", label: "GoLand", bins: ["goland", "goland64"], toolboxScript: /^goland/i },
  { id: "clion", label: "CLion", bins: ["clion", "clion64"], toolboxScript: /^clion/i },
  { id: "rider", label: "Rider", bins: ["rider"], toolboxScript: /^rider/i },
  { id: "notepadpp", label: "Notepad++", bins: ["notepad++"] },
];

const PROJECT_TERMINAL_DEFS =
  process.platform === "win32"
    ? [
        { id: "wt", label: "Windows Terminal", bins: ["wt"] },
        { id: "powershell", label: "PowerShell", bins: ["powershell"] },
        { id: "cmd", label: "命令提示符 (cmd)", bins: ["cmd"] },
      ]
    : process.platform === "darwin"
      ? [{ id: "iterm", label: "iTerm", bins: ["iterm"] }]
      : [];

function commandsOnPath(bin) {
  return new Promise((resolve) => {
    const cmd = process.platform === "win32" ? "where" : "which";
    execFile(cmd, [bin], { windowsHide: true, timeout: 4000 }, (err, stdout) => {
      if (err || !stdout) return resolve([]);
      resolve(stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean));
    });
  });
}

/** Windows: JetBrains Toolbox 会在 %LOCALAPPDATA%\\JetBrains\\Toolbox\\scripts 下生成启动脚本。 */
function toolboxScriptFor(pattern) {
  if (process.platform !== "win32" || !pattern) return null;
  const roots = [process.env.LOCALAPPDATA, app.getPath("appData")].filter(Boolean);
  for (const root of [...new Set(roots)]) {
    try {
      const dir = path.join(root, "JetBrains", "Toolbox", "scripts");
      const names = fs.readdirSync(dir).filter((n) => pattern.test(n) && n.toLowerCase().endsWith(".cmd"));
      // 多版本共存时取排序靠后的（通常是较新版本）
      names.sort();
      if (names.length) return path.join(dir, names[names.length - 1]);
    } catch {
      // 继续检查兼容目录
    }
  }
  return null;
}

/** 探测一次并缓存（OpenFileInfo 很少变化）；force 可强制重扫 */
let openersCache = null;
async function detectProjectOpeners(force) {
  if (openersCache && !force) return openersCache;
  const defs = [
    ...PROJECT_OPENER_DEFS.map((d) => ({ ...d, group: "ide" })),
    ...PROJECT_TERMINAL_DEFS.map((d) => ({ ...d, group: "terminal" })),
  ];
  const found = await Promise.all(
    defs.map(async (d) => {
      const candidates = [];
      for (const b of d.bins) {
        // Windows 要检查全部别名，以便让 pycharm64.exe 优先于 pycharm.bat。
        // eslint-disable-next-line no-await-in-loop
        candidates.push(...(await commandsOnPath(b)));
        if (process.platform !== "win32" && candidates.length) break;
      }
      let bin = selectProjectOpenerCommand(candidates);
      if (!bin && d.toolboxScript) bin = toolboxScriptFor(d.toolboxScript);
      return bin ? { id: d.id, label: d.label, group: d.group, bin } : null;
    })
  );
  openersCache = found.filter(Boolean);
  return openersCache;
}

function shellQuote(s) {
  return `'"'"'${String(s).replace(/'/g, `'"\\''`)}'"'"'`;
}

/** 在目标目录打开终端（各平台差异化处理） */
function openTerminalIn(id, dir) {
  if (process.platform === "win32") {
    if (id === "wt") spawn("wt", ["-d", dir], { detached: true, stdio: "ignore", windowsHide: true }).unref();
    else if (id === "powershell") spawn("powershell", ["-NoExit", "-Command", `Set-Location -LiteralPath '${dir.replace(/'/g, "''")}'`], { detached: true, stdio: "ignore", windowsHide: false }).unref();
    else spawn("cmd", ["/c", "start", "pi Desktop", "/d", dir, "cmd"], { detached: true, stdio: "ignore", windowsHide: true }).unref();
    return;
  }
  if (process.platform === "darwin") {
    const script =
      id === "iterm"
        ? `tell application "iTerm" to activate\ntell application "iTerm" to create window with default profile command "cd ${shellQuote(dir)}; exec $SHELL"`
        : `tell application "Terminal" to activate\ntell application "Terminal" to do script "cd ${shellQuote(dir)}"`;
    spawn("osascript", ["-e", script], { detached: true, stdio: "ignore" }).unref();
    return;
  }
  // Linux：挨个尝试常见终端
  const tries = [
    ["x-terminal-emulator", ["--working-directory=" + dir]],
    ["gnome-terminal", ["--working-directory=" + dir]],
    ["konsole", ["--workdir", dir]],
    ["xfce4-terminal", ["--working-directory=" + dir]],
  ];
  const attempt = (i) => {
    if (i >= tries.length) return;
    const [cmd, args] = tries[i];
    const cp = spawn(cmd, args, { detached: true, stdio: "ignore" });
    cp.on("error", () => attempt(i + 1));
    cp.unref();
  };
  attempt(0);
}

ipcMain.handle("projects:listOpeners", async (_e, payload) => {
  const list = await detectProjectOpeners(!!(payload && payload.force));
  // 不向前台暴露内部 bin 路径；打开时由主进程按 id 查缓存，避免渲染层伪造命令路径
  return list.map(({ id, label, group }) => ({ id, label, group }));
});

ipcMain.handle("projects:openWith", async (_e, payload) => {
  const id = payload && payload.id;
  const dir = payload && payload.dir;
  if (typeof dir !== "string" || !dir) return { ok: false, error: "无效目录" };
  const resolved = path.resolve(dir);
  try {
    const st = fs.statSync(resolved);
    if (!st.isDirectory()) return { ok: false, error: "目录不存在" };
  } catch {
    return { ok: false, error: "目录不存在" };
  }
  const list = await detectProjectOpeners(false);
  const opener = list.find((o) => o.id === id);
  if (!opener) return { ok: false, error: "该程序未检测到或已被移除" };
  try {
    if (opener.group === "terminal") openTerminalIn(opener.id, resolved);
    else await launchProjectOpener(opener.bin, resolved);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: String(err && err.message ? err.message : err) };
  }
});

ipcMain.handle("clipboard:writeText", (_e, text) => {
  if (typeof text !== "string") return { ok: false };
  clipboard.writeText(text);
  return { ok: true };
});

// ---------------------------------------------------------------------------
// App lifecycle
// ---------------------------------------------------------------------------

app.whenReady().then(() => {
  // macOS Dock 图标：BrowserWindow 的 icon 选项在 mac 上不生效，开发模式下
  // Dock 默认显示 Electron 自带图标，需用 app.dock.setIcon 显式覆盖。
  if (process.platform === "darwin") {
    const dockIcon = nativeImage.createFromPath(path.join(__dirname, "..", "..", "assets", "icon.png"));
    if (!dockIcon.isEmpty()) app.dock.setIcon(dockIcon);
  }
  createWindow();
  // 内置 pi 自愈 + 每日静默更新（绿色版不经 start.js，在这里补齐同样的引导逻辑）：
  // vendor/pi 缺失时自动安装（无系统 Node 会自动下载便携 Node，离线回退 assets tgz）
  setTimeout(async () => {
    try {
      const pr = require(path.join(__dirname, "..", "..", "tools", "pi-runtime.js"));
      // 自愈：vendor/pi 缺失或冒烟失败（更新中断/并发导致的新旧混杂）→ 强制重装
      const h = await pr.ensureHealthyVendored();
      if (h.action && h.action !== "none") smokeLog(`vendored pi ${h.action}: v${h.version || "?"}`);
      const r = await pr.backgroundUpdate();
      if (r && r.updated) smokeLog(`pi background-updated to v${r.version}`);
    } catch (err) {
      smokeLog(`pi bootstrap failed: ${err && err.message}`);
    }
  }, 3000);
  // 自更新：启动 8 秒后首次检查，之后每 10 分钟轮询 main 分支远端
  setTimeout(() => checkForUpdatesAndNotify(), 8000);
  setInterval(() => checkForUpdatesAndNotify(), 10 * 60 * 1000);
  const quitMs = Number(process.env.PI_DESKTOP_SMOKE_QUIT_MS || 0);
  const shotPath = process.env.PI_DESKTOP_SMOKE_SHOT;
  if (quitMs > 0 && shotPath) {
    setTimeout(() => {
      if (win && !win.isDestroyed()) {
        win.webContents.capturePage().then((img) => {
          try {
            fs.writeFileSync(shotPath, img.toPNG());
            smokeLog(`screenshot saved ${shotPath}`);
          } catch (err) {
            smokeLog(`screenshot failed ${err}`);
          }
        });
      }
    }, Math.max(quitMs - 6000, 5000));
  }
  const switchFile = process.env.PI_DESKTOP_SMOKE_SWITCH;
  if (quitMs > 0 && switchFile) {
    setTimeout(() => {
      if (win && !win.isDestroyed()) {
        smokeLog(`smoke switch ${switchFile}`);
        win.webContents.executeJavaScript(
          `window.__piSmoke && window.__piSmoke.switchTo(${JSON.stringify(switchFile)})`
        );
      }
    }, Math.max(quitMs - 55000, 20000));
  }
  const switchProject = process.env.PI_DESKTOP_SMOKE_PROJECT;
  if (quitMs > 0 && switchProject) {
    setTimeout(() => {
      if (win && !win.isDestroyed()) {
        smokeLog(`smoke project ${switchProject}`);
        win.webContents.executeJavaScript(
          `window.__piSmoke && window.__piSmoke.connectTo(${JSON.stringify(switchProject)})`
        );
      }
    }, Math.max(quitMs - 30000, 15000));
  }
  const smokeJs = process.env.PI_DESKTOP_SMOKE_JS;
  if (quitMs > 0 && smokeJs) {
    setTimeout(() => {
      if (win && !win.isDestroyed()) win.webContents.executeJavaScript(smokeJs);
    }, Math.max(quitMs - 15000, 10000));
  }
  if (quitMs > 0) {
    setTimeout(() => {
      smokeLog("smoke quit");
      app.quit();
    }, quitMs);
  }
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

app.on("before-quit", () => {
  dbManager.shutdown();
  killAllChannels();
});
