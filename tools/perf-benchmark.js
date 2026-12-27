// 全维度性能与资源量化基准：
// 覆盖启动里程碑、进程树 RSS、渲染进程 JS Heap 与 DOM 节点、全页面冷/热切换耗时、
// 核心高频交互（侧栏列表重绘、DB 500 行大表渲染与排序、流式对话分片、设置/命令面板/右侧栏）
// 以及多轮切换内存/DOM 增长检测。
//
//   node tools/perf-benchmark.js --dev
//   node tools/perf-benchmark.js --dev --runs=2 --json
"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync, spawn } = require("node:child_process");
const { benchmarkEnvironment, devRuntime, packagedRuntime, median, seedConfig } = require("./perf-smoke");
const { bundleRenderer } = require("./renderer-bundle");

const ROOT = path.join(__dirname, "..");
const SMOKE_QUIT_MS = 35000;
const EXIT_TIMEOUT_MS = SMOKE_QUIT_MS + 35000;
const IDLE_SAMPLE_DELAY_MS = 10000;

function parseArgs(argv) {
  const options = { runs: 1, dev: false, bundled: false, app: null, keep: false, json: false, out: null };
  for (const arg of argv) {
    if (arg === "--dev") options.dev = true;
    else if (arg === "--bundled") options.bundled = true;
    else if (arg === "--keep") options.keep = true;
    else if (arg === "--json") options.json = true;
    else if (arg.startsWith("--runs=")) options.runs = Math.max(1, Number(arg.slice(7)) || 1);
    else if (arg.startsWith("--app=")) options.app = arg.slice(6);
    else if (arg.startsWith("--out=")) options.out = arg.slice(6);
    else throw new Error(`未知参数：${arg}`);
  }
  return options;
}

/** 生成临时打包态副本（renderer.bundle.js + styles.bundle.css）以直接对比打包后冷启动耗时。 */
function createBundledRuntime(baseDir) {
  const dev = devRuntime();
  const appCopy = path.join(baseDir, "bundled-app");
  fs.mkdirSync(appCopy, { recursive: true });
  fs.cpSync(path.join(ROOT, "src"), path.join(appCopy, "src"), { recursive: true });
  for (const entry of fs.readdirSync(ROOT, { withFileTypes: true })) {
    if (entry.name === "src" || entry.name === ".git" || entry.name === "dist" || entry.name === "out") continue;
    const src = path.join(ROOT, entry.name);
    const dst = path.join(appCopy, entry.name);
    if (entry.isDirectory()) fs.symlinkSync(src, dst, process.platform === "win32" ? "junction" : "dir");
    else if (entry.isFile()) fs.copyFileSync(src, dst);
  }
  bundleRenderer({ appDir: appCopy });
  return { command: dev.command, args: [appCopy], cwd: appCopy };
}

/** 写入一份含 20 轮真实 Markdown/代码块对话的 JSONL 会话，用于实测会话切换与历史渲染耗时。 */
function seedSampleSession(agentDir, projectDir) {
  const sessDir = path.join(agentDir, "sessions", "bench-proj");
  fs.mkdirSync(sessDir, { recursive: true });
  const file = path.join(sessDir, "2026-01-01T10-00-00_bench.jsonl");
  const lines = [
    JSON.stringify({ type: "session", version: 3, id: "bench-s1", timestamp: "2026-01-01T10:00:00.000Z", cwd: projectDir }),
  ];
  let parentId = null;
  const fence = "```";
  for (let i = 1; i <= 20; i++) {
    const uid = `u-${i}`;
    const aid = `a-${i}`;
    const tsU = new Date(1767261600000 + i * 2000).toISOString();
    const tsA = new Date(1767261600000 + i * 2000 + 1000).toISOString();
    lines.push(JSON.stringify({
      type: "message",
      id: uid,
      parentId,
      timestamp: tsU,
      message: { role: "user", content: `第 ${i} 轮：请分析 src/index.js 的渲染耗时与内存占用。`, timestamp: Date.parse(tsU) },
    }));
    lines.push(JSON.stringify({
      type: "message",
      id: aid,
      parentId: uid,
      timestamp: tsA,
      message: {
        role: "assistant",
        content: [{
          type: "text",
          text: `### 第 ${i} 轮分析\n\n- 检查 **长任务** 与 DOM 重排\n- 文件引用 \`src/index.js\`\n\n${fence}js\nfunction step${i}(n) { return n * ${i}; }\n${fence}\n`,
        }],
        stopReason: "stop",
        usage: { input: 250, output: 80, cacheRead: 0, cacheWrite: 0, totalTokens: 330,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        timestamp: Date.parse(tsA),
      },
    }));
    parentId = aid;
  }
  fs.writeFileSync(file, lines.join("\n") + "\n");
  return file;
}

function removeDir(target) {
  try {
    // Windows 下先解绑临时 bundled-app 内的目录联接，避免 rmSync 偶发 EBUSY。
    const bundledApp = path.join(target, "bundled-app");
    if (fs.existsSync(bundledApp)) {
      for (const entry of fs.readdirSync(bundledApp, { withFileTypes: true })) {
        const full = path.join(bundledApp, entry.name);
        try {
          if (fs.lstatSync(full).isSymbolicLink()) fs.unlinkSync(full);
        } catch { /* ignore */ }
      }
    }
    fs.rmSync(target, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
  } catch (error) {
    process.stderr.write(`[perf-bench] 清理 ${target} 失败：${error.message}\n`);
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 初始化一个轻量 Git 仓库，使 Git 面板与右侧栏文件树走真实路径而非空状态。 */
function seedGitProject(projectDir) {
  fs.mkdirSync(path.join(projectDir, "src"), { recursive: true });
  fs.writeFileSync(path.join(projectDir, "README.md"), "# Perf Bench Repo\n");
  fs.writeFileSync(path.join(projectDir, "src", "index.js"), "console.log('hello');\n");
  try {
    execFileSync("git", ["init", "-q"], { cwd: projectDir, windowsHide: true });
    execFileSync("git", ["config", "user.email", "bench@example.com"], { cwd: projectDir, windowsHide: true });
    execFileSync("git", ["config", "user.name", "Bench"], { cwd: projectDir, windowsHide: true });
    execFileSync("git", ["add", "."], { cwd: projectDir, windowsHide: true });
    execFileSync("git", ["commit", "-q", "-m", "initial commit"], { cwd: projectDir, windowsHide: true });
    fs.writeFileSync(path.join(projectDir, "src", "index.js"), "console.log('hello world');\n");
  } catch {
    // 无 git 环境时跳过，不影响其余基准
  }
}

/** 采集目标根进程及其全部子进程的内存占用（按主进程/渲染/GPU/Utility/Pi子进程归类）。 */
function sampleProcessTree(rootPid) {
  if (!rootPid) return null;
  try {
    if (process.platform === "win32") {
      const script = [
        "$all = Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,WorkingSetSize,PrivatePageCount,CommandLine;",
        "$byId = @{}; $byParent = @{};",
        "foreach ($p in $all) {",
        "  $id = [int]$p.ProcessId; $ppid = [int]$p.ParentProcessId;",
        "  $byId[$id] = $p;",
        "  if (-not $byParent.ContainsKey($ppid)) { $byParent[$ppid] = [System.Collections.ArrayList]::new() }",
        "  [void]$byParent[$ppid].Add($id);",
        "}",
        `$queue = [System.Collections.Generic.Queue[int]]::new(); $queue.Enqueue([int]${rootPid});`,
        "$seen = @{}; $result = [System.Collections.ArrayList]::new();",
        "while ($queue.Count -gt 0) {",
        "  $cur = $queue.Dequeue(); if ($seen.ContainsKey($cur)) { continue }; $seen[$cur] = $true;",
        "  if ($byId.ContainsKey($cur)) { [void]$result.Add($byId[$cur]) };",
        "  if ($byParent.ContainsKey($cur)) { foreach ($ch in $byParent[$cur]) { $queue.Enqueue([int]$ch) } }",
        "}",
        "$result | ConvertTo-Json -Compress",
      ].join(" ");
      const out = execFileSync("powershell", ["-NoProfile", "-Command", script], {
        encoding: "utf8",
        timeout: 8000,
        windowsHide: true,
      }).trim();
      if (!out) return null;
      const parsed = JSON.parse(out);
      const list = Array.isArray(parsed) ? parsed : [parsed];
      return classifyProcesses(rootPid, list.map((p) => ({
        pid: Number(p.ProcessId),
        name: String(p.Name || ""),
        rssMB: (Number(p.WorkingSetSize) || 0) / (1024 * 1024),
        privateBytes: Number(p.PrivatePageCount),
        cmd: String(p.CommandLine || ""),
      })));
    }
    const out = execFileSync("ps", ["-axo", "pid=,ppid=,rss=,comm=,args="], { encoding: "utf8", timeout: 5000 });
    const rows = out.trim().split("\n").map((line) => {
      const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s*(.*)$/.exec(line);
      if (!m) return null;
      return { pid: Number(m[1]), ppid: Number(m[2]), rssMB: Number(m[3]) / 1024, name: m[4], cmd: m[5] };
    }).filter(Boolean);
    const byParent = new Map();
    const byPid = new Map();
    for (const row of rows) {
      byPid.set(row.pid, row);
      if (!byParent.has(row.ppid)) byParent.set(row.ppid, []);
      byParent.get(row.ppid).push(row);
    }
    const tree = [];
    const queue = [rootPid];
    const seen = new Set();
    while (queue.length) {
      const cur = queue.shift();
      if (seen.has(cur)) continue;
      seen.add(cur);
      const item = byPid.get(cur);
      if (item) tree.push(item);
      for (const ch of byParent.get(cur) || []) queue.push(ch.pid);
    }
    return classifyProcesses(rootPid, tree);
  } catch {
    return null;
  }
}

function classifyProcesses(rootPid, list) {
  const buckets = { mainMB: 0, rendererMB: 0, gpuMB: 0, utilityMB: 0, piMB: 0, otherMB: 0, totalMB: 0, count: list.length, piCount: 0 };
  for (const item of list) {
    const mb = item.rssMB || 0;
    buckets.totalMB += mb;
    if (item.pid === rootPid) buckets.mainMB += mb;
    else if (item.cmd.includes("--type=renderer")) buckets.rendererMB += mb;
    else if (item.cmd.includes("--type=gpu-process")) buckets.gpuMB += mb;
    else if (item.cmd.includes("--type=utility")) buckets.utilityMB += mb;
    else if (/\bnode(\.exe)?\b/i.test(item.name) || /\bpi\b/i.test(item.cmd)) {
      buckets.piMB += mb;
      buckets.piCount += 1;
    } else buckets.otherMB += mb;
  }
  // Windows 的进程树工作集会重复计入共享页。另记专用提交量，便于横向比较。
  if (list.length && list.every(p => Number.isFinite(p.privateBytes))) {
    buckets.privateMB = Math.round(list.reduce((bytes, p) => bytes + p.privateBytes, 0) * 10 / 1048576) / 10;
  }
  for (const key of ["mainMB", "rendererMB", "gpuMB", "utilityMB", "piMB", "otherMB", "totalMB"]) {
    buckets[key] = Math.round(buckets[key] * 10) / 10;
  }
  return buckets;
}

function benchmarkActionsSource() {
  return `
(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const nextFrames = async () => {
    await new Promise((r) => setTimeout(r, 0));
    void document.body.offsetHeight;
  };
  const round1 = (v) => Math.round(v * 10) / 10;
  const domCount = () => document.getElementsByTagName("*").length;
  const heapMB = () => (performance.memory ? round1(performance.memory.usedJSHeapSize / 1048576) : null);
  const longTasks = [];
  let ltObserver = null;
  if (typeof PerformanceObserver === "function") {
    try {
      ltObserver = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) longTasks.push(round1(entry.duration));
      });
      ltObserver.observe({ entryTypes: ["longtask"] });
    } catch { /* ignore unsupported */ }
  }

  const nav = performance.getEntriesByType("navigation")[0] || {};
  const bootMark = performance.getEntriesByName("pi-desktop-boot-ready")[0] || null;
  const resources = performance.getEntriesByType("resource") || [];
  const initialScripts = document.querySelectorAll("script[src]").length;
  const initialStyles = document.querySelectorAll('link[rel="stylesheet"]').length;

  const report = {
    startup: {
      domInteractive: Math.round(nav.domInteractive || 0),
      domContentLoaded: Math.round(nav.domContentLoadedEventEnd || 0),
      loadEventEnd: Math.round(nav.loadEventEnd || 0),
      bootReady: bootMark ? Math.round(bootMark.startTime) : null,
      initialScripts,
      initialStyles,
      resourceCount: resources.length,
      initialDomNodes: domCount(),
      initialJsHeapMB: heapMB(),
    },
    ctrlN: {},
    panels: {},
    overlays: {},
    workloads: {},
    longTasks: { count: 0, maxMs: 0, totalMs: 0 },
    leakCheck: { domNodes: [], heapMB: [] },
  };

  // Ctrl+N 走当前项目。已有空白会话时实际操作只需聚焦编辑框。
  const tNew1 = performance.now();
  await beginNewSession();
  await nextFrames();
  report.ctrlN.cold = round1(performance.now() - tNew1);
  await sleep(300);
  const tNew2 = performance.now();
  await beginNewSession();
  await nextFrames();
  report.ctrlN.warm = round1(performance.now() - tNew2);
  // “无项目”是单独入口，分别记录乐观首屏和后端就绪时间。
  const startEmpty = performance.now();
  const preparing = createUnscopedSession();
  await nextFrames();
  report.unscoped = { view: round1(performance.now() - startEmpty) };
  if (!await preparing) throw new Error("新建无项目会话失败");
  report.unscoped.ready = round1(performance.now() - startEmpty);

  // 确保切回原始项目，使 Git/右侧栏等指向真实仓库
  const projectCwd = (state.projects && state.projects[0]) || state.cwd;
  if (projectCwd && projectCwd !== state.cwd) {
    await connectTo(projectCwd);
    await nextFrames();
  }

  // 2. 全面板冷/热切换耗时（含首次懒加载脚本 + 两帧渲染上屏）
  const panelKinds = ["git", "db", "ssh", "artifacts", "usage", "terminal"];
  const panelGlobal = {
    git: () => window.GitPanel,
    db: () => window.DbPanel,
    ssh: () => window.SshWorkspace,
    artifacts: () => window.ArtifactsPanel,
    usage: () => window.UsagePanel,
    terminal: () => window.TerminalWorkspace,
  };

  async function measureSwitchTo(kind) {
    const start = performance.now();
    WorkspaceTabs.showPanel(kind);
    const mod = panelGlobal[kind]();
    if (mod && typeof mod.load === "function") {
      try { await mod.load(); } catch { /* ignore */ }
    }
    await nextFrames();
    return round1(performance.now() - start);
  }

  async function measureBackToSession() {
    const start = performance.now();
    WorkspaceTabs.activateCurrentSession();
    await nextFrames();
    return round1(performance.now() - start);
  }

  for (const kind of panelKinds) {
    const coldMs = await measureSwitchTo(kind);
    const back1 = await measureBackToSession();
    const warmMs = await measureSwitchTo(kind);
    const back2 = await measureBackToSession();
    report.panels[kind] = { coldMs, warmMs, backMs: round1((back1 + back2) / 2) };
  }

  // 3. 弹层与右侧栏（设置页、命令面板、右侧栏审阅）
  {
    const t0 = performance.now();
    await openGeneralSettings();
    await nextFrames();
    const coldMs = round1(performance.now() - t0);
    // 切换设置子页
    const tSub = performance.now();
    const memTab = document.querySelector('[data-general-page="memory"]');
    const mcpTab = document.querySelector('[data-general-page="external-mcp"]');
    const wsTab = document.querySelector('[data-general-page="workspace"]');
    memTab?.click();
    await nextFrames();
    mcpTab?.click();
    await nextFrames();
    wsTab?.click();
    await nextFrames();
    const subTabsMs = round1(performance.now() - tSub);
    document.getElementById("general-close")?.click();
    await nextFrames();
    const t1 = performance.now();
    await openGeneralSettings();
    await nextFrames();
    const warmMs = round1(performance.now() - t1);
    document.getElementById("general-close")?.click();
    await nextFrames();
    report.overlays.settings = { coldMs, warmMs, subTabsMs };
  }

  {
    const t0 = performance.now();
    await LazyPanels.loadSequential(["command-palette.js"]);
    CommandPalette.open();
    await nextFrames();
    const coldMs = round1(performance.now() - t0);
    const input = document.getElementById("command-palette-input");
    const tFilter = performance.now();
    if (input) {
      for (const q of ["g", "gi", "git", "db", ""]) {
        input.value = q;
        input.dispatchEvent(new Event("input", { bubbles: true }));
      }
    }
    await nextFrames();
    const filterMs = round1(performance.now() - tFilter);
    CommandPalette.close(false);
    await nextFrames();
    const t1 = performance.now();
    CommandPalette.open();
    await nextFrames();
    const warmMs = round1(performance.now() - t1);
    CommandPalette.close(false);
    await nextFrames();
    report.overlays.commandPalette = { coldMs, warmMs, filterMs };
  }

  {
    const t0 = performance.now();
    setSessionInspectorOpen(true, false);
    await nextFrames();
    const openMs = round1(performance.now() - t0);
    const tTabs = performance.now();
    selectInspectorTab("tree", false);
    await nextFrames();
    selectInspectorTab("todo", false);
    await nextFrames();
    selectInspectorTab("activity", false);
    await nextFrames();
    selectInspectorTab("workspace", false);
    await nextFrames();
    const tabsMs = round1(performance.now() - tTabs);
    setSessionInspectorOpen(false, false);
    await nextFrames();
    report.overlays.inspector = { openMs, tabsMs };
  }

  // 4. 多轮切换内存/DOM 增长检测（先等待各面板首次异步回填落地，再跑 5 轮完整循环）
  await sleep(300);
  for (let cycle = 1; cycle <= 5; cycle++) {
    for (const kind of panelKinds) {
      WorkspaceTabs.showPanel(kind);
      await nextFrames();
    }
    WorkspaceTabs.activateCurrentSession();
    await nextFrames();
    report.leakCheck.domNodes.push(domCount());
    report.leakCheck.heapMB.push(heapMB());
  }

  // 4b. 文件预览与真实 20 轮会话切换耗时
  {
    const tFp = performance.now();
    const opened = window.FilePreviewDock ? await FilePreviewDock.open({ path: "README.md", cwd: projectCwd }) : false;
    await nextFrames();
    const openMs = round1(performance.now() - tFp);
    if (window.FilePreviewDock) FilePreviewDock.close();
    await nextFrames();
    report.workloads.filePreview = { opened: !!opened, openMs };
  }
  {
    await refreshSessions();
    const target = (state.sessions || []).find((s) => s && s.file && s.file.includes("bench.jsonl"));
    if (target) {
      const tSw = performance.now();
      await switchToSession(target.file);
      await nextFrames();
      report.workloads.sessionSwitch = { ms: round1(performance.now() - tSw), blocks: (state.blocks || []).length };
    }
  }

  // 5. 高频核心交互基准（在真实 Chromium 渲染层内实测）
  // 5a. 侧边栏列表渲染（8 个项目 × 20 个会话 = 160 条）
  {
    const origProjects = state.projects.slice();
    const origSessions = state.sessions.slice();
    const origRunning = new Map(state.runningSessions);
    const origDetails = new Map(state.runDetails);
    const fakeProjects = Array.from({ length: 8 }, (_, i) => projectCwd + "/proj-" + i);
    const fakeSessions = [];
    const now = Date.now();
    for (let p = 0; p < 8; p++) {
      for (let s = 0; s < 20; s++) {
        fakeSessions.push({
          file: fakeProjects[p] + "/sess-" + s + ".jsonl",
          cwd: fakeProjects[p],
          title: "Benchmark Session " + p + "-" + s + " 审查代码性能与内存占用",
          mtime: now - (p * 20 + s) * 60000,
          size: 16384 + s * 512,
        });
      }
    }
    state.projects = fakeProjects;
    state.sessions = fakeSessions;
    for (let i = 0; i < 8; i++) {
      if (typeof expandedProjectCwds !== "undefined") expandedProjectCwds.add(fakeProjects[i]);
      if (typeof sidebarPageLimits !== "undefined") sidebarPageLimits.set(fakeProjects[i], 20);
      else if (typeof expandedProjectSessionCwds !== "undefined") expandedProjectSessionCwds.add(fakeProjects[i]);
    }
    const runs = [];
    for (let i = 0; i < 10; i++) {
      // 模拟会话切换与运行状态变更：使侧栏执行真实的树更新而非完全空命中
      if (state.session) state.session.sessionFile = fakeSessions[(i * 7) % fakeSessions.length].file;
      fakeSessions[i].mtime = now + i * 1000;
      const t0 = performance.now();
      renderSessionList();
      runs.push(performance.now() - t0);
    }
    const avgRenderMs = round1(runs.reduce((a, b) => a + b, 0) / runs.length);
    const maxRenderMs = round1(Math.max(...runs));
    // 模拟筛选输入
    const tSearch = performance.now();
    state.sessionFilter = "性能";
    renderSessionList();
    state.sessionFilter = "";
    renderSessionList();
    const filterRenderMs = round1(performance.now() - tSearch);
    for (let i = 0; i < 8; i++) {
      if (typeof expandedProjectCwds !== "undefined") expandedProjectCwds.delete(fakeProjects[i]);
      if (typeof sidebarPageLimits !== "undefined") sidebarPageLimits.delete(fakeProjects[i]);
      else if (typeof expandedProjectSessionCwds !== "undefined") expandedProjectSessionCwds.delete(fakeProjects[i]);
    }
    state.projects = origProjects;
    state.sessions = origSessions;
    state.runningSessions = origRunning;
    state.runDetails = origDetails;
    renderSessionList();
    report.workloads.sidebar160 = { avgRenderMs, maxRenderMs, filterRenderMs };
  }

  // 5b. 数据库大表渲染与排序（500 行 × 12 列，含 JSON 与长文本）
  {
    if (window.DbPanel && typeof window.DbPanel.load === "function") await window.DbPanel.load();
    if (window.DbGrid) {
      const host = document.createElement("div");
      host.style.cssText = "position:fixed;display:flex;flex-direction:column;left:-9999px;top:0;width:1000px;height:600px;";
      document.body.appendChild(host);
      const cols = Array.from({ length: 12 }, (_, i) => ({ name: "col_" + i, type: i === 0 ? "INTEGER" : "TEXT" }));
      const longText = "这是一段超长数据库字段内容用于测试单元格截断与悬浮提示渲染开销，".repeat(12);
      const jsonText = JSON.stringify({ id: 1, nested: { active: true, tags: ["alpha", "beta", "gamma"], metrics: [1, 2, 3, 4] } });
      const rows = Array.from({ length: 500 }, (_, r) => {
        const row = { col_0: 500 - r, col_1: "row-name-" + r, col_2: r % 3 === 0 ? jsonText : "plain-" + r, col_3: longText + r };
        for (let c = 4; c < 12; c++) row["col_" + c] = c % 2 === 0 ? (r * 17 + c) : ("value_" + r + "_" + c);
        return row;
      });
      const tab = {
        id: "bench-grid", kind: "table", mode: "result", sourceId: "bench", dialect: "sqlite",
        table: "bench", sql: "SELECT * FROM bench", readonly: true, targetResolved: true,
        orderBy: [], hiddenCols: new Set(), edits: new Map(), newRows: [], deleted: new Set(),
      };
      // 用同一操作比较完整渲染与虚拟滚动：从首行滚到末行，再回到顶部。
      const waitForLastRow = async (limitMs = 3000) => {
        const start = performance.now();
        const scroller = ctrl.el.querySelector(".dbg-scroll");
        const move = y => {
          scroller.scrollTop = y;
          scroller.dispatchEvent(new Event("scroll"));
          void scroller.offsetHeight;
        };
        move(scroller.scrollHeight);
        while (!scroller.querySelector("tr[data-row='499']") && performance.now() - start < limitMs) await sleep(16);
        // 分批渲染会在第一次滚底后继续增高，等最后一行可见才算抵达。
        move(scroller.scrollHeight);
        const tail = scroller.querySelector("tr[data-row='499']")?.getBoundingClientRect();
        const bottom = scroller.getBoundingClientRect().top + scroller.clientHeight;
        if (!tail || tail.top >= bottom || tail.bottom > bottom + 2) throw new Error("末行不可达");
        move(0);
        if (!scroller.querySelector("tr[data-row='0']")) throw new Error("未回到首行");
      };
      const t0 = performance.now();
      const ctrl = window.DbGrid.create({
        ctx: window.__dbPanelCtx || { api, state, els, toast, confirmDialog, showErrorToast },
        panel: { updateTabDirty: () => {} },
        tab,
        result: { columns: cols, rows, truncated: false },
      });
      host.appendChild(ctrl.el);
      await nextFrames();
      const firstFrameMs = round1(performance.now() - t0);
      const firstFrameCells = ctrl.el.querySelectorAll("tr[data-row] td").length;
      await waitForLastRow();
      const traverseMs = round1(performance.now() - t0);
      const retainedCellCount = ctrl.el.querySelectorAll("tr[data-row] td").length;
      // 第 0 列是倒序数字，升序应实际移动所有行，而非对已排序的文本再次排序。
      const th = ctrl.el.querySelector('th[data-col="col_0"]');
      const tSort = performance.now();
      th?.click();
      await nextFrames();
      const sortFirstFrameMs = round1(performance.now() - tSort);
      if (tab.rows[0].col_0 !== 1) throw new Error("本地排序未生效");
      await waitForLastRow();
      const sortTraverseMs = round1(performance.now() - tSort);
      ctrl.dispose?.();
      host.remove();
      report.workloads.dbGrid500 = {
        renderMs: firstFrameMs,
        traverseMs,
        sortMs: sortFirstFrameMs,
        sortTraverseMs,
        firstFrameCells,
        cellCount: retainedCellCount,
      };
    }
  }

  // 5c. 流式输出基准（150 个增量分片累计 ~18 KB Markdown）
  {
    clearChat();
    const fence = String.fromCharCode(96).repeat(3);
    const bt = String.fromCharCode(96);
    const chunks = [];
    for (let i = 0; i < 150; i++) {
      if (i % 15 === 0) chunks.push("\\n\\n### 第 " + (i / 15 + 1) + " 节性能分析\\n\\n");
      else if (i % 15 === 5) chunks.push("\\n" + fence + "js\\nfunction benchStep" + i + "(x) { return x * 2 + " + i + "; }\\n" + fence + "\\n");
      else chunks.push("- 流式增量片段 #" + i + "：检查渲染耗时、**Markdown 增量解析**与 " + bt + "chat-events" + bt + " 分片合并开销。\\n");
    }
    const msg = { role: "assistant", content: [{ type: "text", text: "" }], timestamp: Date.now() };
    handleMessageStartEvent({ type: "message_start", message: { ...msg, content: [{ type: "text", text: "" }] } });
    const t0 = performance.now();
    let maxChunkMs = 0;
    let accum = "";
    let renderFrames = 0;
    for (let i = 0; i < chunks.length; i++) {
      accum += chunks[i];
      const tc = performance.now();
      handleMessageUpdateEvent({
        type: "message_update",
        message: { role: "assistant", content: [{ type: "text", text: accum }], timestamp: msg.timestamp },
        assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: chunks[i] },
      });
      // 每 5 个分片触发一次真实合帧渲染（等价 30fps 流式输出，共 30 帧）
      if ((i + 1) % 5 === 0 && typeof flushPendingRenderBatch === "function") {
        flushPendingRenderBatch();
        renderFrames++;
      }
      const dt = performance.now() - tc;
      if (dt > maxChunkMs) maxChunkMs = dt;
    }
    handleMessageEndEvent({
      type: "message_end",
      message: { role: "assistant", content: [{ type: "text", text: accum }], stopReason: "stop", timestamp: msg.timestamp },
    });
    await nextFrames();
    const totalMs = round1(performance.now() - t0);
    report.workloads.chatStream150 = {
      totalMs,
      avgChunkMs: round1(totalMs / chunks.length),
      maxChunkMs: round1(maxChunkMs),
      renderFrames,
      finalChars: accum.length,
    };
    clearChat();
    await nextFrames();
  }

  ltObserver?.disconnect();
  report.longTasks = {
    count: longTasks.length,
    maxMs: longTasks.length ? round1(Math.max(...longTasks)) : 0,
    totalMs: round1(longTasks.reduce((sum, d) => sum + d, 0)),
  };

  console.log("[perf-bench] JSON " + JSON.stringify(report));
  console.log("[perf-bench] done");
})().catch((error) => {
  console.log("[perf-bench] error " + ((error && error.stack) || (error && error.message) || error));
});
`;
}

function extractBenchReport(lines) {
  for (const line of lines) {
    const idx = line.indexOf("[perf-bench] JSON ");
    if (idx !== -1) {
      try {
        return JSON.parse(line.slice(idx + "[perf-bench] JSON ".length));
      } catch {
        return null;
      }
    }
  }
  return null;
}

function milestoneMs(lines, pattern, startedAt) {
  for (const line of lines) {
    const match = /^\[([^\]]+)\] (.*)$/.exec(line);
    if (!match || !pattern.test(match[2])) continue;
    return new Date(match[1]).getTime() - startedAt;
  }
  return null;
}

async function runOnce({ runtime, index, baseDir, keep }) {
  const runDir = path.join(baseDir, `bench-${index}`);
  removeDir(runDir);
  fs.mkdirSync(path.join(runDir, "agent"), { recursive: true });
  const projectDir = path.join(runDir, "project");
  fs.mkdirSync(projectDir, { recursive: true });
  seedGitProject(projectDir);
  seedSampleSession(path.join(runDir, "agent"), projectDir);
  fs.mkdirSync(path.join(runDir, "udd"), { recursive: true });
  seedConfig(runDir, projectDir);
  const smokeLog = path.join(runDir, "smoke.log");
  const env = benchmarkEnvironment(runDir, benchmarkActionsSource(), SMOKE_QUIT_MS);

  const startedAt = Date.now();
  const child = spawn(runtime.command, [...runtime.args, "--enable-precise-memory-info", `--user-data-dir=${path.join(runDir, "udd")}`], {
    cwd: runtime.cwd || ROOT,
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

  let idleMemory = null;
  let postMemory = null;
  let sampledIdle = false;
  let sampledPost = false;

  const deadline = Date.now() + EXIT_TIMEOUT_MS;
  while (!exitState.exited && Date.now() < deadline) {
    await sleep(400);
    const elapsed = Date.now() - startedAt;
    if (!sampledIdle && elapsed >= IDLE_SAMPLE_DELAY_MS) {
      sampledIdle = true;
      idleMemory = sampleProcessTree(child.pid);
    }
    if (fs.existsSync(smokeLog)) {
      const text = fs.readFileSync(smokeLog, "utf8");
      if (!sampledPost && (text.includes("[perf-bench] done") || text.includes("[perf-bench] error"))) {
        sampledPost = true;
        postMemory = sampleProcessTree(child.pid);
        // 基准已完成，提前结束进程避免白等 quitMs
        await sleep(300);
        if (!exitState.exited) {
          child.kill("SIGTERM");
          await Promise.race([exitedPromise, sleep(4000)]);
        }
        break;
      }
    }
  }
  if (!exitState.exited) {
    child.kill("SIGKILL");
    await exitedPromise;
  }

  const lines = fs.existsSync(smokeLog) ? fs.readFileSync(smokeLog, "utf8").split("\n") : [];
  if (!keep) removeDir(runDir);

  const report = extractBenchReport(lines);
  const benchError = lines.find((line) => line.includes("[perf-bench] error")) || null;
  const rendererErrors = lines.filter((line) => /\[renderer:[23]\]/.test(line) && !line.includes("[perf-bench]"));
  return {
    exitCode: exitState.code,
    milestones: {
      windowAt: milestoneMs(lines, /^window created$/, startedAt),
      readyAt: milestoneMs(lines, /did-finish-load/, startedAt),
      channelAt: milestoneMs(lines, /^channel bundle (hit|miss)/, startedAt),
    },
    memory: { idle: idleMemory, post: postMemory },
    report,
    benchError,
    rendererErrors: rendererErrors.length,
    rendererErrorSamples: rendererErrors.slice(0, 5),
    logTail: lines.filter(Boolean).slice(-12),
    stderr: stderr.trim().split("\n").slice(-3).join(" | "),
  };
}

function summarize(runs) {
  const valid = runs.filter((r) => r.report);
  if (!valid.length) return null;
  const pick = (fn) => median(valid.map(fn).filter((v) => typeof v === "number"));
  const panels = {};
  for (const kind of ["git", "db", "ssh", "artifacts", "usage", "terminal"]) {
    panels[kind] = {
      coldMs: pick((r) => r.report.panels[kind]?.coldMs),
      warmMs: pick((r) => r.report.panels[kind]?.warmMs),
      backMs: pick((r) => r.report.panels[kind]?.backMs),
    };
  }
  const last = valid[valid.length - 1];
  const leak = last.report.leakCheck;
  const domGrowth = leak.domNodes.length >= 2 ? leak.domNodes[leak.domNodes.length - 1] - leak.domNodes[0] : null;
  const heapGrowthMB = leak.heapMB.length >= 2 && leak.heapMB[0] != null
    ? Math.round((leak.heapMB[leak.heapMB.length - 1] - leak.heapMB[0]) * 10) / 10
    : null;
  return {
    milestones: {
      windowAt: pick((r) => r.milestones.windowAt),
      readyAt: pick((r) => r.milestones.readyAt),
      channelAt: pick((r) => r.milestones.channelAt),
      domInteractive: pick((r) => r.report.startup.domInteractive),
      bootReady: pick((r) => r.report.startup.bootReady),
      initialScripts: pick((r) => r.report.startup.initialScripts),
      initialStyles: pick((r) => r.report.startup.initialStyles),
      initialDomNodes: pick((r) => r.report.startup.initialDomNodes),
      initialJsHeapMB: pick((r) => r.report.startup.initialJsHeapMB),
    },
    ctrlN: {
      cold: pick((r) => r.report.ctrlN.cold),
      warm: pick((r) => r.report.ctrlN.warm),
    },
    unscoped: {
      view: pick(r => r.report.unscoped?.view),
      ready: pick(r => r.report.unscoped?.ready),
    },
    memoryIdle: medianMemory(valid, "idle"),
    memoryPost: medianMemory(valid, "post"),
    panels,
    overlays: {
      settingsColdMs: pick((r) => r.report.overlays.settings?.coldMs),
      settingsWarmMs: pick((r) => r.report.overlays.settings?.warmMs),
      settingsSubTabsMs: pick((r) => r.report.overlays.settings?.subTabsMs),
      paletteColdMs: pick((r) => r.report.overlays.commandPalette?.coldMs),
      paletteWarmMs: pick((r) => r.report.overlays.commandPalette?.warmMs),
      paletteFilterMs: pick((r) => r.report.overlays.commandPalette?.filterMs),
      inspectorOpenMs: pick((r) => r.report.overlays.inspector?.openMs),
      inspectorTabsMs: pick((r) => r.report.overlays.inspector?.tabsMs),
    },
    workloads: {
      sidebar160AvgMs: pick((r) => r.report.workloads.sidebar160?.avgRenderMs),
      sidebar160FilterMs: pick((r) => r.report.workloads.sidebar160?.filterRenderMs),
      dbGrid500RenderMs: pick((r) => r.report.workloads.dbGrid500?.renderMs),
      dbGrid500TraverseMs: pick((r) => r.report.workloads.dbGrid500?.traverseMs),
      dbGrid500SortMs: pick((r) => r.report.workloads.dbGrid500?.sortMs),
      dbGrid500SortTraverseMs: pick((r) => r.report.workloads.dbGrid500?.sortTraverseMs),
      dbGrid500FirstFrameCells: pick((r) => r.report.workloads.dbGrid500?.firstFrameCells),
      dbGrid500Cells: pick((r) => r.report.workloads.dbGrid500?.cellCount),
      chatStream150TotalMs: pick((r) => r.report.workloads.chatStream150?.totalMs),
      chatStream150MaxChunkMs: pick((r) => r.report.workloads.chatStream150?.maxChunkMs),
      filePreviewOpenMs: pick((r) => r.report.workloads.filePreview?.openMs),
      sessionSwitch20Ms: pick((r) => r.report.workloads.sessionSwitch?.ms),
    },
    longTasks: {
      count: pick((r) => r.report.longTasks?.count),
      maxMs: pick((r) => r.report.longTasks?.maxMs),
      totalMs: pick((r) => r.report.longTasks?.totalMs),
    },
    leakCheck: {
      domNodes: leak.domNodes,
      heapMB: leak.heapMB,
      domGrowth,
      heapGrowthMB,
    },
    rendererErrors: valid.reduce((sum, r) => sum + r.rendererErrors, 0),
  };
}

function medianMemory(runs, stage) {
  const samples = runs.map(r => r.memory[stage]).filter(Boolean);
  if (!samples.length) return null;
  return Object.fromEntries(Object.keys(samples[0]).map(key => [key, median(samples.map(s => s[key]))]));
}

function printHumanSummary(summary) {
  const m = summary.milestones;
  process.stdout.write("\n=== PI Desktop 全维度性能与资源基准 ===\n");
  process.stdout.write(
    `[启动] 窗口 ${m.windowAt}ms · 页面就绪 ${m.readyAt}ms · DOM可交互 ${m.domInteractive}ms · Boot就绪 ${m.bootReady}ms · 频道就绪 ${m.channelAt}ms\n` +
    `[首屏] 初始脚本 ${m.initialScripts} 个 · 初始样式 ${m.initialStyles} 份 · 初始DOM ${m.initialDomNodes} 节点 · 初始JS堆 ${m.initialJsHeapMB} MB\n` +
    `[Ctrl+N 当前项目空会话] 首次 ${summary.ctrlN.cold}ms · 重复 ${summary.ctrlN.warm}ms\n` +
    `[首次新建无项目会话] 界面 ${summary.unscoped.view}ms · 后端 ${summary.unscoped.ready}ms\n`
  );
  if (summary.memoryIdle) {
    const i = summary.memoryIdle;
    process.stdout.write(`[进程树内存·启动空闲] 总计 ${i.totalMB} MB (主进程 ${i.mainMB} · 渲染 ${i.rendererMB} · GPU ${i.gpuMB} · Utility ${i.utilityMB} · Pi(${i.piCount}) ${i.piMB} MB)\n`);
  }
  if (summary.memoryPost) {
    const p = summary.memoryPost;
    process.stdout.write(`[进程树内存·全巡检后] 总计 ${p.totalMB} MB (主进程 ${p.mainMB} · 渲染 ${p.rendererMB} · GPU ${p.gpuMB} · Utility ${p.utilityMB} · Pi(${p.piCount}) ${p.piMB} MB)\n`);
  }
  process.stdout.write("[页面切换 (冷/热/返回会话 ms)]\n");
  for (const [kind, v] of Object.entries(summary.panels)) {
    process.stdout.write(`  - ${kind.padEnd(10)} 冷 ${String(v.coldMs).padStart(6)} · 热 ${String(v.warmMs).padStart(6)} · 返回 ${String(v.backMs).padStart(6)}\n`);
  }
  const o = summary.overlays;
  process.stdout.write(
    `[弹层/右侧栏] 设置(冷/热/子页) ${o.settingsColdMs}/${o.settingsWarmMs}/${o.settingsSubTabsMs}ms · ` +
    `命令面板(冷/热/过滤) ${o.paletteColdMs}/${o.paletteWarmMs}/${o.paletteFilterMs}ms · ` +
    `右侧栏(开/切页) ${o.inspectorOpenMs}/${o.inspectorTabsMs}ms\n`
  );
  const w = summary.workloads;
  process.stdout.write(
    `[核心交互] 侧栏160会话重绘 ${w.sidebar160AvgMs}ms (过滤 ${w.sidebar160FilterMs}ms) · ` +
    `DB 500行 首屏 ${w.dbGrid500RenderMs}ms → 首尾往返 ${w.dbGrid500TraverseMs}ms/驻留 ${w.dbGrid500Cells}格 (倒序重排 ${w.dbGrid500SortMs}ms → 含往返 ${w.dbGrid500SortTraverseMs}ms) · ` +
    `流式150分片 ${w.chatStream150TotalMs}ms (峰值 ${w.chatStream150MaxChunkMs}ms) · ` +
    `文件预览 ${w.filePreviewOpenMs}ms · 20轮会话切换 ${w.sessionSwitch20Ms}ms\n`
  );
  if (summary.longTasks) {
    process.stdout.write(`[长任务监测] ${summary.longTasks.count} 次 · 最大 ${summary.longTasks.maxMs}ms · 累计 ${summary.longTasks.totalMs}ms\n`);
  }
  const l = summary.leakCheck;
  process.stdout.write(
    `[5轮切换稳定性] DOM: ${l.domNodes.join(" -> ")} (Δ ${l.domGrowth}) · JS堆(MB): ${l.heapMB.join(" -> ")} (Δ ${l.heapGrowthMB} MB) · 渲染报错 ${summary.rendererErrors}\n`
  );
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const baseDir = path.join(process.env.PI_TEST_ARTIFACT_DIR || os.tmpdir(), `pi-perf-bench-${process.pid}`);
  fs.mkdirSync(baseDir, { recursive: true });
  const runtime = options.app
    ? { command: options.app, args: [] }
    : options.bundled
      ? createBundledRuntime(baseDir)
      : options.dev
        ? devRuntime()
        : packagedRuntime();
  const runs = [];
  for (let i = 1; i <= options.runs; i++) {
    const result = await runOnce({ runtime, index: i, baseDir, keep: options.keep });
    runs.push(result);
    if (!result.report) {
      process.stderr.write(`[perf-bench] run ${i} 失败（进程退出码 ${result.exitCode}）: ${result.benchError || result.stderr || "无基准报告"}\n`);
      if (result.logTail && result.logTail.length) {
        process.stderr.write(`[perf-bench] smoke.log tail:\n  ${result.logTail.join("\n  ")}\n`);
      }
    }
  }
  if (!options.keep) removeDir(baseDir);
  const summary = summarize(runs);
  if (!summary) {
    process.exitCode = 1;
    return;
  }
  if (options.out) fs.writeFileSync(options.out, JSON.stringify({ summary, runs }, null, 2));
  if (options.json) process.stdout.write(JSON.stringify(summary, null, 2) + "\n");
  else printHumanSummary(summary);
}

if (require.main === module) {
  main().catch((error) => {
    process.stderr.write(`[perf-bench] ${error.message || error}\n`);
    process.exitCode = 1;
  });
}

module.exports = { parseArgs, benchmarkActionsSource, classifyProcesses, summarize, seedSampleSession };
