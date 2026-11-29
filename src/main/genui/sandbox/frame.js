/* global window, document, Blob, Worker, URL */
// 智能界面沙箱 iframe 的启动脚本（pi-genui://runner/，opaque origin，CSP 禁止一切网络）。
// 一个 iframe 承载当前窗口的全部界面：每个 ```dil 块一个 Worker（runnerId 区分），
// iframe 自己不画任何东西，只在宿主页面与 Worker 之间转发消息并看门。
(function () {
  "use strict";

  var BOOT_TIMEOUT_MS = 1500;
  var RENDER_BUDGET_MS = 3000;
  var MAX_RESPAWNS = 1;
  var MAX_MESSAGES_PER_SECOND = 240;
  var runners = new Map();
  // blob: Worker 在 opaque origin 下可能静默失败，失败过一次后其余 Worker 直接走 data:。
  var transport = "blob";
  var cachedSource = null;

  function post(msg) {
    msg.__genui = true;
    try { window.parent.postMessage(msg, "*"); } catch (e) { /* 宿主已卸载 */ }
  }

  function workerSource() {
    if (cachedSource !== null) return cachedSource;
    var t = document.getElementById("genui-worker-source");
    cachedSource = t ? (t.content ? t.content.textContent : t.textContent) : "";
    return cachedSource;
  }

  function fail(runner, stage, message) {
    post({ kind: "failure", runnerId: runner.id, stage: stage, error: { name: "SandboxError", message: message } });
  }

  function clearTimer(runner, name) {
    if (runner[name]) { clearTimeout(runner[name]); runner[name] = null; }
  }

  function stop(runner) {
    clearTimer(runner, "bootTimer");
    clearTimer(runner, "watchdog");
    try { if (runner.worker) runner.worker.terminate(); } catch (e) { /* ignore */ }
    try { if (runner.url) URL.revokeObjectURL(runner.url); } catch (e) { /* ignore */ }
    runner.worker = null;
    runner.url = null;
  }

  function armWatchdog(runner, stage) {
    clearTimer(runner, "watchdog");
    runner.watchdog = setTimeout(function () {
      runner.watchdog = null;
      stop(runner);
      if (runner.respawns < MAX_RESPAWNS) {
        runner.respawns += 1;
        fail(runner, "timeout", "界面计算超时，已重启沙箱（" + stage + "）");
        spawn(runner);
      } else {
        runner.quarantined = true;
        fail(runner, "quarantine", "界面计算多次超时，已停止运行");
      }
    }, RENDER_BUDGET_MS);
  }

  function onWorkerMessage(runner, msg) {
    if (!msg || msg.__genui !== true || runner.disposed) return;
    var now = Date.now();
    if (now - runner.windowStart > 1000) { runner.windowStart = now; runner.windowCount = 0; }
    if (++runner.windowCount > MAX_MESSAGES_PER_SECOND) {
      stop(runner);
      runner.quarantined = true;
      fail(runner, "quarantine", "界面在短时间内产生了过多更新，已停止运行");
      return;
    }
    if (msg.kind === "ready") {
      clearTimer(runner, "bootTimer");
      return;
    }
    clearTimer(runner, "watchdog");
    if (msg.kind === "state" && msg.state && typeof msg.state === "object") runner.latest.initialState = msg.state;
    if (msg.kind === "snapshot") post({ kind: "snapshot", runnerId: runner.id, tree: msg.tree, version: msg.version, reason: msg.reason, error: msg.error, faults: Array.isArray(msg.faults) ? msg.faults.slice(0, 40) : [] });
    else if (msg.kind === "state") post({ kind: "state", runnerId: runner.id, state: msg.state, reason: msg.reason });
    else if (msg.kind === "failure") post({ kind: "failure", runnerId: runner.id, stage: msg.stage, error: msg.error });
    else if (msg.kind === "action") post({ kind: "action", runnerId: runner.id, name: msg.name, args: msg.args });
  }

  function spawn(runner) {
    var src = workerSource();
    if (!src) return fail(runner, "boot", "沙箱 Worker 源码为空");
    var mode = transport;
    var worker;
    try {
      if (mode === "blob") {
        runner.url = URL.createObjectURL(new Blob([src], { type: "text/javascript;charset=utf-8" }));
        worker = new Worker(runner.url, { name: "genui-" + runner.id });
      } else {
        worker = new Worker("data:text/javascript;charset=utf-8," + encodeURIComponent(src), { name: "genui-" + runner.id });
      }
    } catch (e) {
      if (mode === "blob") { transport = "data"; return spawn(runner); }
      return fail(runner, "boot", "无法创建沙箱 Worker：" + (e && e.message));
    }
    runner.worker = worker;
    worker.addEventListener("message", function (event) { if (runner.worker === worker) onWorkerMessage(runner, event.data); });
    worker.addEventListener("error", function (event) {
      if (runner.worker !== worker) return;
      fail(runner, "worker", String((event && event.message) || "沙箱 Worker 出错"));
    });
    // 是否真的启动只看 Worker 的 ready 回执：blob 地址被拒时 postMessage 不会报错，只会石沉大海。
    runner.bootTimer = setTimeout(function () {
      runner.bootTimer = null;
      if (runner.worker !== worker) return;
      stop(runner);
      if (mode === "blob") { transport = "data"; spawn(runner); } else fail(runner, "boot", "沙箱 Worker 未能启动");
    }, BOOT_TIMEOUT_MS);
    worker.postMessage({ __genui: true, kind: "create", program: runner.latest.program, constants: runner.latest.constants, initialState: runner.latest.initialState });
    armWatchdog(runner, "create");
  }

  function handle(msg) {
    var id = typeof msg.runnerId === "string" ? msg.runnerId : "";
    if (!id) return;
    var runner = runners.get(id);
    if (msg.kind === "create") {
      if (runner) { runner.disposed = true; stop(runner); }
      runner = {
        id: id, worker: null, url: null, bootTimer: null, watchdog: null, respawns: 0, quarantined: false, disposed: false,
        windowStart: 0, windowCount: 0,
        latest: { program: String(msg.program || ""), constants: msg.constants || {}, initialState: msg.initialState || null },
      };
      runners.set(id, runner);
      spawn(runner);
      return;
    }
    if (!runner || runner.quarantined) return;
    if (msg.kind === "update") {
      runner.latest.program = String(msg.program || "");
      runner.latest.constants = msg.constants || {};
      if (!runner.worker) return;
      runner.worker.postMessage({ __genui: true, kind: "update", program: runner.latest.program, constants: runner.latest.constants });
      armWatchdog(runner, "update");
    } else if (msg.kind === "trigger") {
      if (!runner.worker) return;
      runner.worker.postMessage({ __genui: true, kind: "trigger", fnId: String(msg.fnId || ""), args: Array.isArray(msg.args) ? msg.args : [], tick: msg.tick === true });
      armWatchdog(runner, msg.tick === true ? "tick" : "event");
    } else if (msg.kind === "dispose") {
      runner.disposed = true;
      stop(runner);
      runners.delete(id);
    }
  }

  window.addEventListener("message", function (event) {
    if (event.source !== window.parent) return;
    var msg = event.data;
    if (!msg || msg.__genui !== true) return;
    try { handle(msg); } catch (e) { post({ kind: "failure", runnerId: msg.runnerId, stage: "frame", error: { name: "SandboxError", message: String(e && e.message) } }); }
  });

  window.addEventListener("pagehide", function () {
    runners.forEach(stop);
    runners.clear();
  });

  post({ kind: "ready" });
})();
