"use strict";

const { randomUUID } = require("node:crypto");

/** 主进程在会话内向用户提问。桌面和手机都能回答，模型没有应答入口。 */
class SessionPrompts {
  constructor(emit) {
    this.emit = emit;
    this.questions = new Map();
  }

  /** internal 表示问题被程序撤回，不是用户作出的决定。 */
  ask(form, signal) {
    if (signal?.aborted) return Promise.resolve({ cancelled: true, internal: true });
    const id = "desktop-" + randomUUID();
    return new Promise(resolve => {
      const cancel = () => this.respond({ id, cancelled: true, internal: true });
      this.questions.set(id, reply => {
        signal?.removeEventListener("abort", cancel);
        if (reply.internal) this.emit({ type: "extension_ui_resolved", id });
        resolve(reply);
      });
      signal?.addEventListener("abort", cancel, { once: true });
      this.emit({ type: "extension_ui_request", id, ...form });
    });
  }

  respond(reply) {
    const answer = this.questions.get(reply.id);
    if (!answer) return false;
    this.questions.delete(reply.id);
    answer(reply);
    return true;
  }

  cancelAll() {
    for (const id of this.questions.keys()) this.respond({ id, cancelled: true, internal: true });
  }
}

module.exports = { SessionPrompts };
