"use strict";

// 终端输出自适应合并器（Leading-Edge Coalescer）：
// - 空闲态首个小块零延迟直发（保证交互打字、Ctrl+C 回显 0ms 附加延迟）；
// - 突发流式输出（TUI 重绘 / 构建日志 / cat 大文件）按 8ms 帧窗或 64KB 上限合并，
//   将每秒数千条 Chromium Mojo IPC 消息压缩至 120Hz 批帧，避免渲染线程与输入事件被洪峰饿死。

const DEFAULT_INTERVAL_MS = 8;
const DEFAULT_MAX_BYTES = 64 * 1024;

class OutputCoalescer {
  constructor({
    onFlush,
    intervalMs = DEFAULT_INTERVAL_MS,
    maxBytes = DEFAULT_MAX_BYTES,
    now = () => Date.now(),
  }) {
    if (typeof onFlush !== "function") throw new TypeError("onFlush 必须是函数");
    this.onFlush = onFlush;
    this.intervalMs = Math.max(1, Number(intervalMs) || DEFAULT_INTERVAL_MS);
    this.maxBytes = Math.max(1024, Number(maxBytes) || DEFAULT_MAX_BYTES);
    this.now = now;
    this.chunks = [];
    this.bufferedBytes = 0;
    this.timer = null;
    this.lastFlushAt = 0;
    this.disposed = false;
  }

  push(data) {
    if (this.disposed || typeof data !== "string" || !data) return;

    // 单个超大 chunk（如超过 64KB）：先刷出已有缓冲，再按 maxBytes 切片直发，避免单条 IPC 阻塞。
    // 切片时避开 UTF-16 代理对边界，避免把 emoji 劈成孤立代理码元导致终端列宽错乱。
    if (data.length >= this.maxBytes) {
      if (this.bufferedBytes > 0) this.flush();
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
      return;
    }

    // 空闲态 leading-edge 直发：打字回显和 Ctrl+C 响应不引入任何定时等待。
    if (this.bufferedBytes === 0 && !this.timer && (this.now() - this.lastFlushAt >= this.intervalMs)) {
      this._emit(data);
      return;
    }

    this.chunks.push(data);
    this.bufferedBytes += data.length;

    if (this.bufferedBytes >= this.maxBytes) {
      this.flush();
      return;
    }

    if (!this.timer) {
      this.timer = setTimeout(() => {
        this.timer = null;
        this.flush();
      }, this.intervalMs);
      if (typeof this.timer.unref === "function") this.timer.unref();
    }
  }

  /** 允许下一条输出立即直发（例如收到 Ctrl+C 等控制输入后降低反馈延迟）。 */
  prioritizeNext() {
    if (this.bufferedBytes > 0) this.flush();
    this.lastFlushAt = 0;
  }

  flush() {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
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
};
