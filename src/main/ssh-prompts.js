"use strict";

// ---------------------------------------------------------------------------
// SSH 交互提示中转：主进程里的连接需要用户参与（确认主机指纹、输入私钥口令、
// keyboard-interactive 验证码）时，经 ssh:prompt 事件交给界面弹窗，界面用
// ssh:promptRespond 回答。超时或没有窗口时按「取消」处理，连接随之失败，不会挂起。
// 对应 rssh core/src/ssh/prompt.rs 的 waiter 机制。
// ---------------------------------------------------------------------------

const crypto = require("node:crypto");

const DEFAULT_TIMEOUT_MS = 3 * 60 * 1000;
const MAX_ANSWER_LENGTH = 4096;
const MAX_PROMPTS = 10;
const KINDS = new Set(["hostKey", "passphrase", "keyboardInteractive"]);

function sanitizeAnswer(kind, answer, request) {
  if (answer === null || answer === undefined || answer === false) return null;
  if (kind === "hostKey") return answer === true;
  if (kind === "passphrase") return typeof answer === "string" && answer.length <= MAX_ANSWER_LENGTH ? answer : null;
  if (kind === "keyboardInteractive") {
    if (!Array.isArray(answer)) return null;
    const expected = Array.isArray(request.prompts) ? request.prompts.length : 0;
    if (answer.length !== expected) return null;
    return answer.map((item) => String(item == null ? "" : item).slice(0, MAX_ANSWER_LENGTH));
  }
  return null;
}

class SshPromptBroker {
  /**
   * @param {object} options
   * @param {Function} options.send       (channel, payload) => void，广播给界面
   * @param {Function} [options.hasWindow] () => boolean；没有窗口时立即按取消处理
   * @param {number} [options.timeoutMs]
   */
  constructor(options) {
    this.send = options.send;
    this.hasWindow = options.hasWindow || (() => true);
    this.timeoutMs = Number(options.timeoutMs) || DEFAULT_TIMEOUT_MS;
    this.pending = new Map();
  }

  ask(request) {
    const kind = request && request.kind;
    if (!KINDS.has(kind)) return Promise.reject(new Error(`未知的 SSH 提示类型：${kind}`));
    if (!this.hasWindow()) return Promise.resolve(null);
    const id = crypto.randomBytes(12).toString("hex");
    const payload = { ...request, id };
    if (kind === "keyboardInteractive") payload.prompts = (request.prompts || []).slice(0, MAX_PROMPTS);
    return new Promise((resolve) => {
      const timer = setTimeout(() => this.finish(id, null, "timeout"), this.timeoutMs);
      timer.unref?.();
      this.pending.set(id, { request: payload, resolve, timer });
      this.send("ssh:prompt", payload);
    });
  }

  respond(id, answer) {
    const entry = this.pending.get(String(id || ""));
    if (!entry) return false;
    this.finish(entry.request.id, sanitizeAnswer(entry.request.kind, answer, entry.request), "answered");
    return true;
  }

  finish(id, value, reason) {
    const entry = this.pending.get(id);
    if (!entry) return;
    this.pending.delete(id);
    clearTimeout(entry.timer);
    // 多个窗口都可能弹了同一个提示：任一窗口作答后，其余窗口据此关闭弹窗。
    this.send("ssh:promptDone", { id, reason });
    entry.resolve(value);
  }

  /** 界面重新加载后补发仍在等待的提示。 */
  pendingRequests() {
    return [...this.pending.values()].map((entry) => entry.request);
  }

  cancelAll() {
    for (const id of [...this.pending.keys()]) this.finish(id, null, "cancelled");
  }
}

module.exports = { SshPromptBroker, sanitizeAnswer };
