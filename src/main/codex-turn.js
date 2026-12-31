"use strict";

const { CODEX } = require("./chat-kernels");
const { codexError } = require("./codex-server");

function promptInput(cmd) {
  const text = typeof cmd.message === "string" ? cmd.message : "";
  const input = [], content = [];
  if (text) {
    input.push({ type: "text", text, text_elements: [] });
    content.push({ type: "text", text });
  }
  for (const image of cmd.images || []) {
    const mimeType = image.mimeType || image.mediaType || "image/png";
    if (!/^image\/(?:png|jpeg|webp|gif)$/i.test(mimeType) || !image.data || typeof image.data !== "string") {
      throw new Error("Codex 不支持此图片格式。");
    }
    input.push({ type: "image", url: "data:" + mimeType + ";base64," + image.data });
    content.push({ type: "image", data: image.data, mimeType });
  }
  if (!input.length) throw new Error("消息内容不能为空。");
  return { input, message: { role: "user", content: content.length === 1 && text ? text : content, timestamp: Date.now() } };
}

function codexUserMessage(item) {
  const content = [];
  for (const part of item.content || []) {
    if (part.type === "text" && part.text) content.push({ type: "text", text: part.text });
    if (part.type === "image") {
      const match = /^data:(image\/(?:png|jpe?g|webp|gif));base64,([a-zA-Z0-9+/=]+)$/.exec(part.url || "");
      if (match) content.push({ type: "image", mimeType: match[1], data: match[2] });
      else content.push({ type: "text", text: "[远程图片]" });
    }
    if (part.type === "localImage" && part.path) content.push({ type: "text", text: "[图片] " + part.path });
  }
  return { role: "user", content: content.length === 1 && content[0].type === "text" ? content[0].text : content,
    timestamp: item.startedAtMs || Date.now() };
}

function asTool(item) {
  switch (item.type) {
    case "imageView":
      return { name: "view_image", args: { path: item.path } };
    case "commandExecution":
      return { name: "bash", args: { command: item.command, cwd: item.cwd }, output: item.aggregatedOutput || "",
        failed: item.status === "declined" || item.status === "failed" || !!item.exitCode };
    case "fileChange": {
      const changes = item.changes || [];
      const patch = changes.map(row => "*** " + ({ add: "Add", delete: "Delete" }[row.kind?.type] || "Update")
        + " File: " + row.path + "\n" + (row.kind?.movePath ? "*** Move to: " + row.kind.movePath + "\n" : "")
        + (row.diff || "")).join("\n");
      const args = { patch: "*** Begin Patch\n" + patch + "\n*** End Patch" };
      return { name: "apply_patch", args,
        output: changes.map(row => row.path).join("\n"), failed: ["failed", "declined"].includes(item.status) };
    }
    case "webSearch":
      return { name: "web_search", args: { query: item.query || item.action?.query }, output: item.action?.url || item.query };
    case "mcpToolCall":
    case "dynamicToolCall": {
      const localTool = (item.type === "dynamicToolCall" && !item.namespace) || item.server === "pi_desktop_session";
      if (localTool && ["draw_diagram", "artifact", "exit_plan_mode"].includes(item.tool)) {
        const output = item.contentItems?.[0]?.text || item.result?.content?.[0]?.text || "";
        let details;
        if (item.status === "completed" && item.success !== false && output) {
          try { details = JSON.parse(output)?.details; } catch { /* Old or foreign thread result. */ }
        }
        return { name: item.tool, args: item.arguments || {}, output, details,
          failed: item.status === "failed" || item.success === false || (item.status === "completed" && !details) };
      }
      return { name: [item.server || item.namespace, item.tool].filter(Boolean).join("/") || "tool",
        args: item.arguments || {}, failed: !!item.error || item.status === "failed" || item.success === false,
        output: item.error?.message || (item.result?.content || item.contentItems || []).map(i => i.text).filter(Boolean).join("\n") };
    }
    default: return null;
  }
}

function turnUsage(raw, prior, tier) {
  const totals = raw?.total;
  if (!totals && !raw?.last) return null;
  const cumulative = totals && totals.totalTokens >= prior.total;
  const source = cumulative ? totals : raw.last;
  if (!source) return null;
  const delta = (key, used = 0) => Math.max(0, (source[key] || 0) - (cumulative ? used : 0));
  const cacheRead = delta("cachedInputTokens", prior.cacheRead);
  const cacheWrite = delta("cacheWriteInputTokens", prior.cacheWrite);
  const input = Math.max(0, delta("inputTokens", prior.input + prior.cacheRead + prior.cacheWrite) - cacheRead - cacheWrite);
  const output = delta("outputTokens", prior.output);
  const totalTokens = delta("totalTokens", prior.total) || input + output + cacheRead + cacheWrite;
  if (!totalTokens) return null;
  return { input, output, cacheRead, cacheWrite, totalTokens,
    ...(tier ? { requestedServiceTier: tier, serviceTier: tier, tierSource: "request" } : {}) };
}

// Translate only public model output and reasoning summaries. Raw reasoning
// events and duplicate compatibility notifications never enter the transcript.
class CodexTurn {
  constructor({ session, emit, id, tier, user, clientId }) {
    this.session = session;
    this.emit = emit;
    this.id = id;
    this.tier = tier;
    this.messages = [];
    this.tools = new Map();
    this.toolReviews = new Map();
    this.steers = new Map();
    this.completed = new Set();
    this.clientId = clientId;
    this.expectEcho = !!user;
    this.userItems = new Set();
    this.emit({ type: "agent_start" });
    if (user) this.user(user);
  }

  user(message) {
    this.finishAssistant("stop");
    this.append(message);
    this.emit({ type: "message_start", message });
    this.emit({ type: "message_end", message });
  }

  append(message) {
    this.messages.push(message);
    this.session.message(message);
  }

  assistant() {
    if (!this.message) {
      this.message = { role: "assistant", content: [], provider: CODEX, api: CODEX, model: this.session.modelId,
        timestamp: this.replayTime || Date.now(), thinkingLevel: this.session.thinkingLevel };
      this.emit({ type: "message_start", message: { ...this.message, content: [] } });
    }
    return this.message;
  }

  delta(type, text, itemId) {
    if (!text || typeof text !== "string") return;
    if (this.itemId && itemId && this.itemId !== itemId && type === "text" && this.message?.content.some(p => p.type === "text")) {
      this.finishAssistant("stop");
    }
    this.itemId = itemId;
    const { content } = this.assistant();
    if (content.at(-1)?.type !== type) {
      content.push({ type, [type]: "" });
      this.emit({ type: "message_update", assistantMessageEvent: { type: type + "_start", contentIndex: content.length - 1 } });
    }
    content.at(-1)[type] += text;
    this.emit({ type: "message_update", assistantMessageEvent: { type: type + "_delta", contentIndex: content.length - 1, delta: text } });
  }

  finishAssistant(stopReason, usage, error) {
    if (!this.message && !usage && !error) return;
    const message = this.assistant();
    message.stopReason = stopReason;
    if (usage) message.usage = usage;
    if (error) message.errorMessage = codexError(error);
    this.append(message);
    this.emit({ type: "message_end", message });
    this.message = null;
    this.itemId = null;
  }

  tool(item, tool, done) {
    const id = item.id;
    if (!this.tools.has(id)) {
      this.tools.set(id, tool);
      const message = this.assistant();
      const toolCall = { type: "toolCall", name: tool.name, arguments: tool.args, id };
      const contentIndex = message.content.push(toolCall) - 1;
      this.emit({ type: "message_update", assistantMessageEvent: { type: "toolcall_end", contentIndex, toolCall } });
      this.emit({ type: "tool_execution_start", toolCallId: id, toolName: tool.name, args: tool.args });
      this.finishAssistant("toolUse");
    }
    if (done) {
      // 开始事件可能还没有补丁。变更卡片和历史回放都优先使用完成时的最终差异。
      if (item.type === "fileChange" && item.changes?.length && tool.args.patch !== this.tools.get(id).args.patch) {
        tool.details = { patch: tool.args.patch };
      }
      this.tools.delete(id);
      if (this.toolReviews.has(id)) tool.details = { ...tool.details, review: this.toolReviews.get(id) };
      this.toolReviews.delete(id);
      const content = [{ type: "text", text: String(tool.output || "").slice(0, 100000) }];
      const result = { content, ...(tool.details && { details: tool.details }) };
      this.append({ role: "toolResult", toolCallId: id, toolName: tool.name, ...result, isError: !!tool.failed, timestamp: this.replayTime || Date.now() });
      this.emit({ type: "tool_execution_end", toolCallId: id, toolName: tool.name, result, isError: !!tool.failed });
    }
  }

  notify(method, params) {
    if (method === "thread/tokenUsage/updated") {
      const raw = params.tokenUsage;
      this.usage = turnUsage(raw, this.session.tokens, this.tier) || this.usage;
      const contextWindow = Number(raw?.modelContextWindow);
      const tokens = Number(raw?.last?.totalTokens);
      if (contextWindow > 0 && tokens >= 0) this.session.contextUsage = { tokens, contextWindow, percent: tokens * 100 / contextWindow };
    } else if (method === "error" && !params.willRetry) {
      this.error = params.error?.message;
    } else if (method === "item/agentMessage/delta" || method === "item/plan/delta") {
      if (!this.completed.has(params.itemId)) this.delta("text", params.delta, params.itemId);
    } else if (method === "item/reasoning/summaryTextDelta") {
      if (!this.completed.has(params.itemId)) this.delta("thinking", params.delta, params.itemId);
    } else if (method === "item/commandExecution/outputDelta" || method === "item/fileChange/outputDelta") {
      const tool = this.tools.get(params.itemId);
      if (tool) {
        tool.output = (tool.output + (params.delta || "")).slice(-100000);
        this.emit({ type: "tool_execution_update", toolCallId: params.itemId, toolName: tool.name,
          partialResult: { content: [{ type: "text", text: tool.output.slice(-8000) }] } });
      }
    } else if (method === "item/started" || method === "item/completed") {
      const item = params.item;
      if (!item || this.completed.has(item.id)) return;
      const done = method === "item/completed";
      if (done) this.completed.add(item.id);
      if (item.type === "userMessage") {
        if (this.userItems.has(item.id)) return;
        this.userItems.add(item.id);
        const echo = this.expectEcho && (!item.clientId || item.clientId === this.clientId);
        this.expectEcho = false;
        if (echo) return;
        const user = this.steers.get(item.clientId);
        this.steers.delete(item.clientId);
        this.user(user || codexUserMessage(item));
      } else if (done && ["agentMessage", "plan"].includes(item.type)) {
        const text = this.itemId === item.id && this.message?.content.findLast(part => part.type === "text");
        if (text && item.text) text.text = item.text;
        else if (!text && item.text) this.delta("text", item.text, item.id);
        if (this.message && item.phase) this.message.phase = item.phase;
      } else if (done && item.type === "reasoning" && item.id !== this.itemId) {
        this.delta("thinking", item.summary?.join("\n"), item.id);
      } else {
        const tool = asTool(item);
        if (tool) this.tool(item, tool, done);
      }
    }
  }

  async settle(turn) {
    const failed = turn.status === "failed";
    const aborted = turn.status === "interrupted";
    const error = failed ? codexError(turn.error?.message || this.error || "Codex 执行失败") : null;
    for (const [id, tool] of this.tools) this.tool({ id }, { ...tool, failed: true }, true);
    this.finishAssistant(aborted ? "aborted" : failed ? "error" : "stop", this.usage, error);
    this.session.completedTurn(this.id);
    await this.session.writes;
    if (this.session.writeError) this.emit({ type: "extension_ui_request", method: "notify", notifyType: "error",
      message: "本地对话保存失败，请检查存储路径。原始会话仍由 Codex 管理。" });
    this.emit({ type: "agent_end", messages: this.messages, ...(error ? { error } : {}) });
    this.emit({ type: "agent_settled", ...(error ? { error } : {}) });
  }
}

async function restoreTurn(session, turn) {
  const restored = new CodexTurn({ id: turn.id, session, emit: () => {} });
  for (const item of turn.items || []) {
    restored.replayTime = item.startedAtMs || (turn.startedAt * 1000) || Date.now();
    restored.notify("item/completed", { item: { ...item, startedAtMs: restored.replayTime } });
  }
  restored.replayTime = null;
  if (turn.status === "inProgress") return restored;
  await restored.settle(turn);
  return null;
}

module.exports = { CodexTurn, promptInput, turnUsage, restoreTurn };
