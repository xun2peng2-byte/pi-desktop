"use strict";

// 终端输出自适应合并器（Leading-Edge Coalescer）：
// - 空闲态首个小块零延迟直发（保证交互打字、Ctrl+C 回显 0ms 附加延迟）；
// - 突发流式输出（TUI 重绘 / 构建日志 / cat 大文件）按 8ms 帧窗或 64KB 上限合并，
//   将每秒数千条 Chromium Mojo IPC 消息压缩至 120Hz 批帧，避免渲染线程与输入事件被洪峰饿死。

const DEFAULT_INTERVAL_MS = 8;
const DEFAULT_MAX_BYTES = 64 * 1024;
const DEFAULT_SYNC_MAX_WAIT_MS = 48;
const SYNC_BEGIN = "\x1b[?2026h";
const SYNC_END = "\x1b[?2026l";
const CURSOR_HIDE = "\x1b[?25l";
const CURSOR_SHOW = "\x1b[?25h";
const OSC_SEQ_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const CSI_SEQ_RE = /\x1b\[[0-?]*[ -/]*[@-~]/g;
const SCREEN_CLEAR_SEQS = ["\x1b[2J", "\x1b[3J", "\x1b[0J", "\x1b[J", "\x1bc", "\x1b[?1049h", "\x1b[?1049l"];

/** 判断 chunk 末尾是否停在未闭合的 ESC/CSI/OSC/DCS/APC 控制序列或 UTF-16 高代理码元，避免跨帧劈断。 */
function hasIncompleteTrailingEscape(str) {
  const len = str.length;
  if (!len) return false;
  const lastCode = str.charCodeAt(len - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) return true;
  const escIdx = str.lastIndexOf("\x1b");
  if (escIdx < 0) return false;
  if (escIdx === len - 1) return true;
  const next = str.charCodeAt(escIdx + 1);
  if (next === 0x5b) { // '[' -> CSI，终结字节在 0x40..0x7e
    if (len - escIdx > 64) return false;
    for (let i = escIdx + 2; i < len; i += 1) {
      const code = str.charCodeAt(i);
      if (code >= 0x40 && code <= 0x7e) return false;
    }
    return true;
  }
  // ']' -> OSC / 'P' -> DCS / 'X' -> SOS / '^' -> PM / '_' -> APC（以 BEL 或 ST '\x1b\\' 终结；
  // 若以 ST 终结则最后的 ESC 位于 '\x1b\\'，next 为 '\\'，不会落入此分支）
  if (next === 0x5d || next === 0x50 || next === 0x58 || next === 0x5e || next === 0x5f) {
    if (len - escIdx > 1024) return false;
    return str.indexOf("\x07", escIdx + 2) === -1;
  }
  if (next === 0x28 || next === 0x29 || next === 0x2a || next === 0x2b || next === 0x23) {
    return len - escIdx < 3;
  }
  return false;
}

/**
 * 判断 chunk 是否以清屏 / 清至屏底 / 切屏序列收尾且之后尚无正文内容（例如 `\x1b[2J\x1b[H` 单独先到，
 * 紧跟着 0.1ms 后才是 2KB 正文重绘）：此类块禁止 leading-edge 直发，必须与后续正文合并成单帧。
 */
function endsWithScreenClear(str) {
  let clearEnd = -1;
  for (const seq of SCREEN_CLEAR_SEQS) {
    const idx = str.lastIndexOf(seq);
    if (idx >= 0) {
      const end = idx + seq.length;
      if (end > clearEnd) clearEnd = end;
    }
  }
  if (clearEnd < 0) return false;
  const tail = str.slice(clearEnd);
  if (!tail) return true;
  const stripped = tail.replace(OSC_SEQ_RE, "").replace(CSI_SEQ_RE, "").replace(/[\r\n]/g, "");
  return stripped.length === 0;
}

function updateSyncOutputState(prevInSync, str) {
  const lastBegin = str.lastIndexOf(SYNC_BEGIN);
  const lastEnd = str.lastIndexOf(SYNC_END);
  if (lastBegin === -1 && lastEnd === -1) return prevInSync;
  return lastBegin > lastEnd;
}

function leavesCursorHidden(str) {
  const lastHide = str.lastIndexOf(CURSOR_HIDE);
  if (lastHide === -1) return false;
  const lastShow = str.lastIndexOf(CURSOR_SHOW);
  return lastHide > lastShow;
}

class OutputCoalescer {
  constructor({
    onFlush,
    intervalMs = DEFAULT_INTERVAL_MS,
    maxBytes = DEFAULT_MAX_BYTES,
    syncMaxWaitMs = DEFAULT_SYNC_MAX_WAIT_MS,
    now = () => Date.now(),
  }) {
    if (typeof onFlush !== "function") throw new TypeError("onFlush 必须是函数");
    this.onFlush = onFlush;
    this.intervalMs = Math.max(1, Number(intervalMs) || DEFAULT_INTERVAL_MS);
    this.maxBytes = Math.max(1024, Number(maxBytes) || DEFAULT_MAX_BYTES);
    this.syncMaxWaitMs = Math.max(this.intervalMs, Number(syncMaxWaitMs) || DEFAULT_SYNC_MAX_WAIT_MS);
    this.now = now;
    this.chunks = [];
    this.bufferedBytes = 0;
    this.timer = null;
    this.timerIsSync = false;
    this.inSyncOutput = false;
    this.tailCarry = "";
    this.lastFlushAt = 0;
    this.disposed = false;
  }

  _scheduleTimer(delayMs, isSync) {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.timerIsSync = isSync;
    this.timer = setTimeout(() => {
      const wasSyncTimer = this.timerIsSync;
      this.timer = null;
      this.timerIsSync = false;
      this.flush({ resetSync: wasSyncTimer });
    }, delayMs);
    if (typeof this.timer.unref === "function") this.timer.unref();
  }

  push(data) {
    if (this.disposed || typeof data !== "string" || !data) return;

    const wasInSync = this.inSyncOutput;
    const scanWindow = this.tailCarry ? this.tailCarry + data : data;
    const nextInSync = updateSyncOutputState(wasInSync, scanWindow);
    this.tailCarry = data.length >= 16 ? data.slice(-16) : scanWindow.slice(-16);

    // 单个超大 chunk（如超过 64KB）：先刷出已有缓冲，再按 maxBytes 切片直发，避免单条 IPC 阻塞。
    // 切片时避开 UTF-16 代理对边界，避免把 emoji 劈成孤立代理码元导致终端列宽错乱。
    if (data.length >= this.maxBytes) {
      if (this.bufferedBytes > 0) this.flush({ resetSync: false });
      for (let offset = 0; offset < data.length;) {
        if (this.disposed) return;
        let end = Math.min(data.length, offset + this.maxBytes);
        if (end < data.length) {
          const lastCode = data.charCodeAt(end - 1);
          if (lastCode >= 0xd800 && lastCode <= 0xdbff) end += 1;
        }
        this._emit(data.slice(offset, end));
        offset = end;
      }
      this.inSyncOutput = nextInSync;
      return;
    }

    this.inSyncOutput = nextInSync;
    const clearTail = endsWithScreenClear(scanWindow);
    const incompleteTail = hasIncompleteTrailingEscape(scanWindow);
    const shouldDeferLeadingEdge = this.inSyncOutput
      || clearTail
      || leavesCursorHidden(scanWindow)
      || incompleteTail;

    // 空闲态 leading-edge 直发：打字回显和 Ctrl+C 响应不引入任何定时等待；
    // 若当前块处于未闭合的同步输出/隐藏光标重绘/清屏开头/半截转义序列，则延后一个极短帧窗合并完整帧，
    // 避免把单次 TUI 重绘劈成两帧导致 8ms 空白或画面撕裂。
    if (
      this.bufferedBytes === 0
      && !this.timer
      && !shouldDeferLeadingEdge
      && (this.now() - this.lastFlushAt >= this.intervalMs)
    ) {
      this._emit(data);
      return;
    }

    this.chunks.push(data);
    this.bufferedBytes += data.length;

    if (this.bufferedBytes >= this.maxBytes) {
      // 超阈值分段刷出时保留 inSyncOutput，等待真正的 2026l 闭合再立即刷尾帧
      this.flush({ resetSync: false });
      return;
    }

    // 显式 DEC 2026 同步输出块闭合时立即整帧刷出，不额外等待剩余定时窗。
    if (wasInSync && !this.inSyncOutput && !clearTail && !incompleteTail) {
      this.flush({ resetSync: true });
      return;
    }

    if (this.inSyncOutput) {
      if (!this.timer || !this.timerIsSync) {
        this._scheduleTimer(this.syncMaxWaitMs, true);
      }
      return;
    }

    if (!this.timer || this.timerIsSync) {
      this._scheduleTimer(this.intervalMs, false);
    }
  }

  /** 允许下一条输出立即直发（例如收到 Ctrl+C 等控制输入后降低反馈延迟）。 */
  prioritizeNext() {
    if (this.bufferedBytes > 0) this.flush({ resetSync: true });
    this.inSyncOutput = false;
    this.tailCarry = "";
    this.lastFlushAt = 0;
  }

  flush({ resetSync = true } = {}) {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.timerIsSync = false;
    if (resetSync) this.inSyncOutput = false;
    if (this.disposed || this.bufferedBytes === 0) return;
    const payload = this.chunks.length === 1 ? this.chunks[0] : this.chunks.join("");
    this.chunks.length = 0;
    this.bufferedBytes = 0;
    this._emit(payload);
  }

  dispose() {
    this.disposed = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.timerIsSync = false;
    this.inSyncOutput = false;
    this.tailCarry = "";
    this.chunks.length = 0;
    this.bufferedBytes = 0;
  }

  _emit(payload) {
    if (this.disposed || !payload) return;
    this.lastFlushAt = this.now();
    this.onFlush(payload);
  }
}

module.exports = {
  OutputCoalescer,
  DEFAULT_INTERVAL_MS,
  DEFAULT_MAX_BYTES,
  DEFAULT_SYNC_MAX_WAIT_MS,
  hasIncompleteTrailingEscape,
  endsWithScreenClear,
};
