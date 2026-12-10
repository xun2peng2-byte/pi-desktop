"use strict";

// xterm.js 6.0 通用运行时保护与 ConPTY 缩放过渡缓冲（UMD，供终端工作区、快捷终端面板、SSH 工作区与 Node 单测共用）：
// 1. 修复 @xterm/xterm@6.0.0 在 CSI 3 J / RIS / terminal.clear() / resize 后未复位 bufferService.isUserScrolling
//    以及 Viewport._latestYDisp 缓存过期，导致后续 /new、清屏或新输出时视口永久锁死在旧内容处的缺陷；
// 2. 统一处理 Windows ConPTY resize 过渡期原子缓冲与 DEC 2026 同步包裹，避免中间错位重绘撕裂画面。

((root, factory) => {
  const api = factory();
  if (typeof module === "object" && module && module.exports) module.exports = api;
  if (root) root.TerminalXterm = api;
})(typeof window !== "undefined" ? window : globalThis, () => {
  const SYNC_BEGIN = "\x1b[?2026h";
  const SYNC_END = "\x1b[?2026l";
  const SYNC_TOGGLE_RE = /\x1b\[\?2026[hl]/g;

  const OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
  const DCS_STR_RE = /\x1b[PX^_][\s\S]*?(?:\x1b\\|\x07)/g;
  const CSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]/g;
  const ESC_SHORT_RE = /\x1b[()*+#].|\x1b[@-Z\\-_=>78]/g;
  const CTRL_CHAR_RE = /[\x00-\x1f\x7f]/g;

  // xterm 自动回复（DA1/DA2/XTVERSION/DSR/DECRPM/OSC 10-12/Kitty 键盘）与焦点/鼠标报告，不视为用户键入。
  const TERM_AUTO_REPLY_RE = /^(?:\x1b\[[IO]|\x1b\[<[\d;]+[Mm]|\x1b\[M[\s\S]{3}|\x1b\[\d+;\d+;\d+M|\x1b\[\d+;\d+R|\x1b\[[?>=]?[\d;]*c|\x1bP>\|[\s\S]*?\x1b\\|\x1b\[\?\d+;\d+\$y|\x1b\]1[012];[\s\S]*?(?:\x07|\x1b\\)|\x1b\[\?\d+u)+$/;
  const KITTY_ENTER_RE = /\x1b\[13(?:;\d+)?u/;

  const CLEAR_PATTERNS = [
    "\x1b[2J",
    "\x1b[3J",
    "\x1bc",
    "\x1b[H\x1b[0J",
    "\x1b[H\x1b[J",
    "\x1b[1;1H\x1b[0J",
    "\x1b[1;1H\x1b[J",
  ];

  const DEFAULT_CONPTY_HOLD_MS = 220;
  const DEFAULT_CONPTY_CLEAR_SETTLE_MS = 24;
  const DEFAULT_CONPTY_SYNC_SETTLE_MS = 56;
  const DEFAULT_CONPTY_HOLD_MAX_BYTES = 128 * 1024;
  const DEFAULT_SUBMIT_CLEAR_WINDOW_MS = 3000;

  function isTerminalAutoReply(data) {
    return typeof data === "string" && data.length > 0 && TERM_AUTO_REPLY_RE.test(data);
  }

  function hasIncompleteTrailingEscape(str) {
    const len = str.length;
    if (!len) return false;
    const lastCode = str.charCodeAt(len - 1);
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) return true;
    const escIdx = str.lastIndexOf("\x1b");
    if (escIdx < 0) return false;
    if (escIdx === len - 1) return true;
    const next = str.charCodeAt(escIdx + 1);
    if (next === 0x5b) { // CSI
      if (len - escIdx > 64) return false;
      for (let i = escIdx + 2; i < len; i += 1) {
        const code = str.charCodeAt(i);
        if (code >= 0x40 && code <= 0x7e) return false;
      }
      return true;
    }
    if (next === 0x5d || next === 0x50 || next === 0x58 || next === 0x5e || next === 0x5f) {
      if (len - escIdx > 1024) return false;
      return str.indexOf("\x07", escIdx + 2) === -1;
    }
    if (next === 0x28 || next === 0x29 || next === 0x2a || next === 0x2b || next === 0x23) {
      return len - escIdx < 3;
    }
    return false;
  }

  function stripControlForVisibility(str) {
    if (!str) return "";
    return str
      .replace(OSC_RE, "")
      .replace(DCS_STR_RE, "")
      .replace(CSI_RE, "")
      .replace(ESC_SHORT_RE, "")
      .replace(CTRL_CHAR_RE, "");
  }

  function updateSyncState(prevInSync, str) {
    const lastBegin = str.lastIndexOf(SYNC_BEGIN);
    const lastEnd = str.lastIndexOf(SYNC_END);
    if (lastBegin === -1 && lastEnd === -1) return prevInSync;
    return lastBegin > lastEnd;
  }

  function resetStuckUserScrolling(terminal, { force = false } = {}) {
    const core = terminal && terminal._core;
    const buf = terminal && terminal.buffer && terminal.buffer.active;
    const bufSvc = core && core._bufferService;
    if (!buf || !bufSvc) return false;
    if (!force && buf.viewportY < buf.baseY) return false;
    if (bufSvc.isUserScrolling) {
      bufSvc.isUserScrolling = false;
      return true;
    }
    return false;
  }

  function syncViewport(terminal, { forceLine } = {}) {
    const core = terminal && terminal._core;
    const vp = core && core._viewport;
    const buf = terminal && terminal.buffer && terminal.buffer.active;
    if (!vp || !buf) return;
    const targetY = typeof forceLine === "number" ? forceLine : buf.viewportY;
    try {
      // 清除过期的 _latestYDisp 缓存，确保 _sync 重新同步 ScrollableElement 高度与滑块位置
      vp._latestYDisp = undefined;
      if (typeof vp._sync === "function") {
        vp._sync(targetY);
      }
    } catch {
      // 忽略已销毁终端
    }
  }

  function snapToBottom(terminal) {
    if (!terminal) return;
    const buf = terminal.buffer && terminal.buffer.active;
    if (!buf || buf.type !== "normal") return;
    resetStuckUserScrolling(terminal, { force: true });
    if (buf.viewportY !== buf.baseY && typeof terminal.scrollToBottom === "function") {
      try {
        terminal.scrollToBottom();
      } catch {
        // 忽略已销毁终端
      }
    }
    resetStuckUserScrolling(terminal, { force: true });
    syncViewport(terminal, { forceLine: buf.baseY });
  }

  /**
   * 为 xterm 6.0 实例挂载滚屏与清屏保护：
   * - 捕获 CSI 3 J / RIS / CSI 2 J，并在 onWriteParsed 阶段清除残留的 isUserScrolling 与过期滚动条状态；
   * - 对任意真实用户输入（含 Rich Input / 粘贴 / 工作流执行）统一复位滚底并记录提交窗口，
   *   使 /new、/clear、clear、cls 等指令执行后视口始终干净落在最新屏幕顶部。
   */
  function attachScrollGuard(terminal, { now = () => Date.now(), submitClearWindowMs = DEFAULT_SUBMIT_CLEAR_WINDOW_MS } = {}) {
    if (!terminal) {
      return {
        noteUserInput() {},
        clearTerminal() {},
        snapToBottom() {},
        syncViewport() {},
        dispose() {},
      };
    }

    let pendingScrollbackClear = false;
    let pendingScreenClear = false;
    let lastSubmitAt = 0;
    let disposed = false;
    const disposables = [];

    if (terminal.parser && typeof terminal.parser.registerCsiHandler === "function") {
      disposables.push(terminal.parser.registerCsiHandler({ final: "J" }, (params) => {
        const mode = params && params.length ? params[0] : 0;
        if (mode === 3) {
          pendingScrollbackClear = true;
          const buf = terminal.buffer && terminal.buffer.active;
          if (buf && buf.type === "normal") resetStuckUserScrolling(terminal, { force: true });
        } else if (mode === 2) {
          pendingScreenClear = true;
        }
        return false;
      }));
    }
    if (terminal.parser && typeof terminal.parser.registerEscHandler === "function") {
      disposables.push(terminal.parser.registerEscHandler({ final: "c" }, () => {
        pendingScrollbackClear = true;
        const buf = terminal.buffer && terminal.buffer.active;
        if (buf && buf.type === "normal") resetStuckUserScrolling(terminal, { force: true });
        return false;
      }));
    }
    if (typeof terminal.onWriteParsed === "function") {
      disposables.push(terminal.onWriteParsed(() => {
        if (disposed) return;
        const sawScrollbackClear = pendingScrollbackClear;
        const sawScreenClear = pendingScreenClear;
        pendingScrollbackClear = false;
        pendingScreenClear = false;

        const buf = terminal.buffer && terminal.buffer.active;
        if (!buf || buf.type !== "normal") return;

        if (sawScrollbackClear) {
          snapToBottom(terminal);
          return;
        }
        if (sawScreenClear) {
          const recentlySubmitted = lastSubmitAt > 0 && (now() - lastSubmitAt) <= submitClearWindowMs;
          if (buf.viewportY >= buf.baseY || recentlySubmitted) {
            snapToBottom(terminal);
            return;
          }
        }
        if (buf.viewportY >= buf.baseY) {
          resetStuckUserScrolling(terminal, { force: false });
        }
      }));
    }
    if (typeof terminal.onResize === "function") {
      disposables.push(terminal.onResize(() => {
        if (disposed) return;
        const buf = terminal.buffer && terminal.buffer.active;
        if (buf && buf.type === "normal" && buf.viewportY >= buf.baseY) {
          resetStuckUserScrolling(terminal, { force: false });
        }
      }));
    }

    return {
      noteUserInput(data) {
        if (disposed || typeof data !== "string" || !data) return;
        if (isTerminalAutoReply(data)) return;
        snapToBottom(terminal);
        if (data.includes("\r") || data.includes("\n") || KITTY_ENTER_RE.test(data)) {
          lastSubmitAt = now();
        }
      },
      clearTerminal() {
        if (disposed) return;
        pendingScrollbackClear = false;
        pendingScreenClear = false;
        if (typeof terminal.clear === "function") terminal.clear();
        snapToBottom(terminal);
      },
      snapToBottom() {
        if (disposed) return;
        snapToBottom(terminal);
      },
      syncViewport(opts) {
        if (disposed) return;
        syncViewport(terminal, opts);
      },
      dispose() {
        if (disposed) return;
        disposed = true;
        for (const item of disposables) {
          try {
            item?.dispose?.();
          } catch {
            // 忽略重复释放
          }
        }
        disposables.length = 0;
      },
    };
  }

  function inspectResizeClearRedraw(combined, chunk, alreadySawClear, prevTailLen = 0) {
    let clearEnd = -1;
    for (const seq of CLEAR_PATTERNS) {
      const idx = combined.lastIndexOf(seq);
      if (idx !== -1) {
        const end = idx + seq.length;
        if (end > clearEnd) clearEnd = end;
      }
    }
    if (clearEnd > prevTailLen) {
      const tail = combined.slice(clearEnd);
      const hasVisible = stripControlForVisibility(tail).length > 0;
      return { sawClear: true, hasRedrawBody: hasVisible, isNewClear: true };
    }
    if (alreadySawClear) {
      const hasVisible = stripControlForVisibility(chunk).length > 0;
      return { sawClear: true, hasRedrawBody: hasVisible, isNewClear: false };
    }
    return { sawClear: false, hasRedrawBody: false, isNewClear: false };
  }

  /**
   * Windows ConPTY resize 过渡期缓冲器：
   * - 持续追踪流级 DEC 2026 状态（避免读取异步滞后的 terminal.modes.synchronizedOutputMode）；
   * - 支持跨分片清屏检测、剥离 OSC/CSI 后判断可见正文，并在包裹 DEC 2026 原子帧时清理内部闭合标记，
   *   防止中间帧提前冲刷到画布导致重影或闪烁。
   */
  function createConptyResizeHold({
    write,
    onAck = () => {},
    holdMs = DEFAULT_CONPTY_HOLD_MS,
    clearSettleMs = DEFAULT_CONPTY_CLEAR_SETTLE_MS,
    syncSettleMs = DEFAULT_CONPTY_SYNC_SETTLE_MS,
    maxBytes = DEFAULT_CONPTY_HOLD_MAX_BYTES,
  }) {
    let active = false;
    let sawClear = false;
    let sawRedrawBody = false;
    let wasInSyncAtBegin = false;
    let streamInSync = false;
    let tailCarry = "";
    let timer = 0;
    const chunks = [];
    let ackBytes = 0;

    function clearTimer() {
      if (timer) {
        clearTimeout(timer);
        timer = 0;
      }
    }

    function scheduleFlush(delayMs) {
      clearTimer();
      timer = setTimeout(() => {
        timer = 0;
        flush();
      }, delayMs);
    }

    function updateStreamTracking(data) {
      const prevTailLen = tailCarry.length;
      const combined = tailCarry + data;
      streamInSync = updateSyncState(streamInSync, combined);
      tailCarry = data.length >= 16 ? data.slice(-16) : combined.slice(-16);
      return { combined, prevTailLen };
    }

    function flush() {
      clearTimer();
      active = false;
      sawClear = false;
      sawRedrawBody = false;
      if (!chunks.length) {
        const pendingAck = ackBytes;
        ackBytes = 0;
        if (pendingAck > 0) onAck(pendingAck);
        return false;
      }
      const payload = chunks.length === 1 ? chunks[0] : chunks.join("");
      const pendingAck = ackBytes;
      chunks.length = 0;
      ackBytes = 0;
      if (!payload) {
        if (pendingAck > 0) onAck(pendingAck);
        return false;
      }
      // 仅当进入与退出过渡窗时都未处于外部 DEC 2026 同步块，才把整批过渡帧原子包裹在单对 2026h/2026l 中，
      // 同时剥离中间块自带的 2026h/2026l，避免内层 2026l 提前打破外层原子同步并闪出错位过渡帧。
      const wrapped = !wasInSyncAtBegin && !streamInSync
        ? `${SYNC_BEGIN}${payload.replace(SYNC_TOGGLE_RE, "")}${SYNC_END}`
        : payload;
      write(wrapped, pendingAck);
      return true;
    }

    return {
      isActive() {
        return active;
      },
      observePassthrough(data) {
        if (typeof data !== "string" || !data) return;
        updateStreamTracking(data);
      },
      begin() {
        if (!active && !chunks.length) {
          wasInSyncAtBegin = streamInSync;
        }
        active = true;
        sawClear = false;
        sawRedrawBody = false;
        scheduleFlush(holdMs);
      },
      push(data, byteLen = data.length) {
        if (typeof data !== "string" || !data) return;
        const { combined, prevTailLen } = updateStreamTracking(data);
        chunks.push(data);
        ackBytes += byteLen;
        if (ackBytes >= maxBytes) {
          flush();
          return;
        }
        const inspected = inspectResizeClearRedraw(combined, data, sawClear, prevTailLen);
        if (inspected.sawClear) {
          sawClear = true;
          if (inspected.isNewClear) sawRedrawBody = inspected.hasRedrawBody;
          else if (inspected.hasRedrawBody) sawRedrawBody = true;
          if (sawRedrawBody && !streamInSync && !hasIncompleteTrailingEscape(data)) {
            flush();
            return;
          }
          scheduleFlush(streamInSync ? syncSettleMs : clearSettleMs);
        }
      },
      flush,
      dispose() {
        clearTimer();
        active = false;
        sawClear = false;
        sawRedrawBody = false;
        chunks.length = 0;
        ackBytes = 0;
        tailCarry = "";
        streamInSync = false;
        wasInSyncAtBegin = false;
      },
    };
  }

  return {
    isTerminalAutoReply,
    stripControlForVisibility,
    resetStuckUserScrolling,
    syncViewport,
    snapToBottom,
    attachScrollGuard,
    inspectResizeClearRedraw,
    createConptyResizeHold,
    DEFAULT_CONPTY_HOLD_MS,
    DEFAULT_CONPTY_CLEAR_SETTLE_MS,
    DEFAULT_CONPTY_SYNC_SETTLE_MS,
    DEFAULT_CONPTY_HOLD_MAX_BYTES,
  };
});
