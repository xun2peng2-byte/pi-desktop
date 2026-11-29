"use strict";

// 智能界面沙箱的宿主端：整个窗口共用一个隐藏的 pi-genui://runner/ iframe（opaque origin、禁网），
// 每个 ```dil 界面在其中占一个 Worker（runnerId 区分）。这里只负责收发消息，不渲染任何东西。
//
//   host ──create/update/trigger──► iframe ──► Worker（执行编译后的程序）
//   host ◄──snapshot/state/failure/action── iframe ◄── Worker
window.GenuiSandbox = (() => {
  const RUNNER_URL = "pi-genui://runner/";
  const BOOT_TIMEOUT_MS = 10000;
  // 沙箱请求宿主能力（复制、打开链接、发消息）必须紧跟一次用户真实操作，且一次操作只放行一次。
  const ACTION_WINDOW_MS = 1500;
  const runners = new Map();
  let frame = null;
  let ready = null;
  let resolveReady = null;
  let seq = 0;

  function onMessage(event) {
    if (!frame || event.source !== frame.contentWindow) return;
    const msg = event.data;
    if (!msg || msg.__genui !== true) return;
    if (msg.kind === "ready") {
      resolveReady?.();
      return;
    }
    const runner = runners.get(msg.runnerId);
    if (!runner) return;
    if (msg.kind === "snapshot") runner.handlers.onSnapshot?.(msg);
    else if (msg.kind === "state") runner.handlers.onState?.(msg.state, msg.reason);
    else if (msg.kind === "failure") runner.handlers.onFailure?.(msg.error || {}, msg.stage);
    else if (msg.kind === "action") {
      const fresh = runner.gesture && performance.now() - runner.gesture.at < ACTION_WINDOW_MS && !runner.gesture.used;
      if (!fresh) return;
      runner.gesture.used = true;
      runner.handlers.onAction?.(String(msg.name || ""), Array.isArray(msg.args) ? msg.args : []);
    }
  }

  function connect() {
    if (ready) return ready;
    window.addEventListener("message", onMessage);
    ready = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        frame?.remove();
        frame = null;
        ready = null;
        reject(new Error("智能界面沙箱未能启动"));
      }, BOOT_TIMEOUT_MS);
      resolveReady = () => {
        clearTimeout(timer);
        resolveReady = null;
        resolve();
      };
      frame = document.createElement("iframe");
      frame.className = "genui-sandbox-frame";
      // 没有 allow-same-origin：iframe 是 opaque origin，拿不到宿主页面、存储或 Cookie。
      frame.setAttribute("sandbox", "allow-scripts");
      frame.setAttribute("referrerpolicy", "no-referrer");
      frame.setAttribute("aria-hidden", "true");
      frame.tabIndex = -1;
      frame.title = "智能界面沙箱";
      frame.src = RUNNER_URL;
      document.body.appendChild(frame);
    });
    return ready;
  }

  function send(msg) {
    if (!frame?.contentWindow) return;
    frame.contentWindow.postMessage({ ...msg, __genui: true }, "*");
  }

  /**
   * handlers: { onSnapshot(msg), onState(state, reason), onFailure(error, stage), onAction(name, args) }
   * 返回的 runner 在 start 之前不占用 Worker。
   */
  function createRunner(handlers) {
    const id = `r${++seq}-${Math.random().toString(36).slice(2, 8)}`;
    const runner = { id, handlers, gesture: null, started: false, disposed: false };
    runners.set(id, runner);
    return {
      id,
      async start({ program, constants, initialState }) {
        await connect();
        if (runner.disposed) return;
        runner.started = true;
        send({ kind: "create", runnerId: id, program, constants, initialState: initialState || null });
      },
      update({ program, constants }) {
        if (runner.started && !runner.disposed) send({ kind: "update", runnerId: id, program, constants });
      },
      trigger(fnId, args) {
        if (!runner.started || runner.disposed) return;
        runner.gesture = { at: performance.now(), used: false };
        send({ kind: "trigger", runnerId: id, fnId, args });
      },
      /** <timer> 的节拍：不是用户操作，不放行 GenUI.* 宿主能力。 */
      tick(fnId, args) {
        if (!runner.started || runner.disposed) return false;
        send({ kind: "trigger", runnerId: id, fnId, args, tick: true });
        return true;
      },
      dispose() {
        if (runner.disposed) return;
        runner.disposed = true;
        runners.delete(id);
        if (runner.started) send({ kind: "dispose", runnerId: id });
      },
    };
  }

  return { connect, createRunner, RUNNER_URL };
})();
