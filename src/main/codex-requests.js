"use strict";

const { randomUUID } = require("node:crypto");

// Server initiated requests are independent of outgoing JSON-RPC ids.
// Global full access only applies to the matching local turn, never to user input.
class CodexRequests {
  constructor(reply, emit) {
    this.reply = reply;
    this.emit = emit;
    this.pending = new Map();
  }

  ask(wireId, form, answer) {
    const id = "codex-" + randomUUID();
    this.pending.set(id, { wireId, answer });
    this.emit({ type: "extension_ui_request", id, ...form });
  }

  receive({ method, id, params }, threadId, permissionMode, desktopTurnId, fullAccessTurnId) {
    const p = params || {};
    if (p.threadId && p.threadId !== threadId) return false;
    const auto = permissionMode === "danger-full-access" && fullAccessTurnId &&
      p.threadId === threadId && p.turnId === fullAccessTurnId;
    if (method === "item/commandExecution/requestApproval" || method === "item/fileChange/requestApproval") {
      if (auto || permissionMode === "read-only") {
        this.reply(id, { decision: auto ? "accept" : "decline" });
        return true;
      }
      const command = method.includes("commandExecution");
      const info = [p.reason, p.command, p.cwd, p.grantRoot, p.networkApprovalContext?.host].filter(Boolean).join("\n");
      this.ask(id, { method: "confirm", title: command ? "允许 Codex 执行这条命令？" : "允许 Codex 修改文件？",
        message: info || "本次操作需要额外权限。" },
      response => this.reply(id, { decision: response.confirmed === true && !response.cancelled ? "accept" : "decline" }));
    } else if (method === "item/permissions/requestApproval") {
      if (auto || permissionMode === "read-only") {
        this.reply(id, { permissions: auto ? p.permissions || {} : {}, scope: "turn" });
        return true;
      }
      this.ask(id, { method: "confirm", title: "仅在本轮允许 Codex 使用这些权限？",
        message: [p.reason, JSON.stringify(p.permissions || {}, null, 2)].filter(Boolean).join("\n") },
      response => this.reply(id, { permissions: response.confirmed === true && !response.cancelled ? p.permissions : {}, scope: "turn" }));
    } else if (method === "item/tool/requestUserInput") {
      const questions = (p.questions || []).filter(q => q.id && !q.isSecret);
      const answers = Object.create(null);
      const next = () => {
        const question = questions.shift();
        if (!question) return this.reply(id, { answers });
        const options = (question.options || []).map(option => [option.label, option.description].filter(Boolean).join(" · "));
        const custom = question.isOther && options.length ? "填写其他回答…" : null;
        const form = { title: question.header || "Codex 需要你的回答", message: question.question };
        const record = value => {
          if (value) answers[question.id] = { answers: [value] };
          next();
        };
        this.ask(id, { ...form, method: options.length ? "select" : "input", options: custom ? [...options, custom] : options },
          response => {
            if (response.cancelled) return this.reply(id, { answers });
            if (custom && response.value === custom) return this.ask(id, { ...form, method: "input" }, r => record(r.value));
            const index = options.indexOf(response.value);
            record(index >= 0 ? question.options[index].label : response.value);
          });
      };
      next();
    } else if (method === "mcpServer/elicitation/request") {
      // A resumed legacy thread uses an ephemeral PI Desktop MCP server.
      // Only the CLI's empty-schema, single tool approval is supported. Do
      // not grant persistent access or accept arbitrary requests for input.
      if (desktopTurnId && p.threadId === threadId && p.turnId === desktopTurnId &&
          p.serverName === "pi_desktop_session" && p.mode === "form" &&
          p._meta?.codex_approval_kind === "mcp_tool_call" &&
          p.requestedSchema?.type === "object" && !Object.keys(p.requestedSchema.properties || {}).length &&
          !p.requestedSchema.required?.length) {
        if (auto) {
          this.reply(id, { action: "accept", content: {} });
          return true;
        }
        this.ask(id, { method: "confirm", title: "允许 Codex 本次调用桌面工具？",
          message: [p.message, JSON.stringify(p._meta.tool_params || {}, null, 2)].filter(Boolean).join("\n").slice(0, 3500) },
        response => this.reply(id, response.confirmed === true && !response.cancelled
          ? { action: "accept", content: {} } : { action: "decline", content: null }));
      } else this.reply(id, { action: "decline", content: null });
    } else return false;
    return true;
  }

  respond(cmd) {
    const item = this.pending.get(cmd.id);
    if (!item) return;
    this.pending.delete(cmd.id);
    item.answer(cmd);
  }

  clear(wireId) {
    for (const [id, item] of this.pending) {
      if (wireId != null && wireId !== item.wireId) continue;
      this.pending.delete(id);
      this.emit({ type: "extension_ui_resolved", id });
    }
  }
}

module.exports = { CodexRequests };
