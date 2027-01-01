"use strict";

const { projectImage, messageImages } = require("./remote-images");
const { activityToolName, isLocalLookup } = require("../renderer/tool-visibility");
const { commandLabel } = require("./remote-debug");

// The phone only needs public transcript content, user interactions and model
// names. Keep provider configuration, hidden reasoning and full tool output local.
const MAX_PAGE_BYTES = 3 * 1024 * 1024;
const MAX_IMAGE = 2_100_000;
const MAX_TEXT = 110000;

function publicModel(model) {
  if (!model) return null;
  const { id, provider, name, input, reasoning } = model;
  return { id, provider, name, input, reasoning,
    ...(provider === "codex-app-server" && { fastAvailable: !!model.fastTier }) };
}

function mobileMessage(message, cwd, withImages = true, complete = true, outcomes, describe) {
  const { role, timestamp, __historyEntryId, stopReason, errorMessage, model, provider } = message || {};
  if (role !== "assistant" && role !== "user") return null;
  const source = message.content;
  const limit = s => typeof s === "string" ? s.length > MAX_TEXT ? s.slice(0, MAX_TEXT) + "\n… 请在电脑端查看完整内容" : s : "";
  const scan = role === "assistant" && complete && cwd;
  const commands = [];
  const content = Array.isArray(source) ? source.flatMap(part => {
    if (part?.type === "text") {
      const text = limit(part.text);
      return (scan && messageImages(text, cwd)) || [{ type: "text", text }];
    }
    if (role === "assistant" && part?.type === "toolCall") {
      const args = part.arguments || part.input || {};
      const outcome = outcomes?.get(part.id);
      if (describe) {
        const summary = describe(part, outcome, timestamp);
        if (summary) commands.push(summary);
      } else if (outcome) {
        const label = commandLabel(part.name, args);
        if (label) commands.push({ label, failed: !!outcome.isError });
      }
      if (!scan || !["view_image", "read_image"].includes(activityToolName(part))) return [];
      const path = projectImage(cwd, args.path || args.file_path);
      return path ? [{ type: "remoteImage", path }] : [];
    }
    if (part?.type === "image") {
      const mimeType = part.mimeType || part.mediaType;
      const path = projectImage(cwd, part.path);
      if (withImages && /^image\/(jpeg|webp|png|gif)$/i.test(mimeType) && typeof part.data === "string" && part.data.length <= MAX_IMAGE) {
        return [{ type: "image", data: part.data, mimeType, ...(path && { path }) }];
      }
      if (path) return [{ type: "remoteImage", path }];
      return [{ type: "text", text: "[图片，请在电脑查看]" }];
    }
    return [];
  }) : (scan && messageImages(limit(source), cwd)) || limit(source);
  const result = { role, content, timestamp, __historyEntryId, stopReason, errorMessage: limit(errorMessage), model, provider };
  if (commands.length) result.commands = commands;
  if (role === "user") {
    const rawText = Array.isArray(content) ? content.filter(p => p.type === "text").map(p => p.text).join("\n") : content;
    result.remoteSelector = { entryId: __historyEntryId || "", rawText };
  }
  return result;
}

function mobilePage(messages, cwd, describe) {
  const rows = [];
  let left = MAX_PAGE_BYTES;
  const outcomes = new Map();
  const items = Array.isArray(messages) ? messages : [];
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const item = items[i];
    if (item?.role === "toolResult" && item.toolCallId) {
      outcomes.set(item.toolCallId, item);
      continue;
    }
    let view = mobileMessage(item, cwd, true, true, outcomes, describe);
    if (!view) continue;
    let bytes = Buffer.byteLength(JSON.stringify(view));
    if (bytes > left) {
      view = mobileMessage(item, cwd, false, true, outcomes, describe);
      bytes = Buffer.byteLength(JSON.stringify(view));
      if (bytes > left) {
        rows.unshift({ role: "assistant", content: "较早内容过长，请在电脑上查看完整记录。" });
        break;
      }
    }
    rows.unshift(view);
    left -= bytes;
  }
  return rows;
}

function remoteSettings(state, thinkingLevels) {
  if (!state || typeof state !== "object") return null;
  const permissionMode = state.fullAccess && state.backend === "codex" ? "danger-full-access" : state.permissionMode;
  const acpMode = state.fullAccess && state.acpMode && state.acpMode !== "plan" ? "auto" : state.acpMode;
  return {
    ...(state.backend !== undefined ? { backend: state.backend } : {}),
    model: publicModel(state.model),
    ...(state.thinkingLevel !== undefined ? { thinkingLevel: state.thinkingLevel } : {}),
    ...(Array.isArray(thinkingLevels) ? { thinkingLevels } : {}),
    ...(state.selectionError !== undefined ? { selectionError: state.selectionError } : {}),
    ...(permissionMode !== undefined ? { permissionMode } : {}),
    ...(acpMode !== undefined ? { acpMode } : {}),
    ...(Array.isArray(state.acpModes) ? { acpModes: state.acpModes.map(m => ({ id: m.id, name: m.name })) } : {}),
    planMode: !!state.planMode,
    fullAccess: state.fullAccess === true,
    fastMode: state.fastMode === true && state.model?.provider === "codex-app-server" && !!state.model?.fastTier,
  };
}

function remoteBundle(bundle, describe) {
  if (!bundle || typeof bundle !== "object") return null;
  const { cwd, state, history, providerNames, thinkingLevels } = bundle;
  return {
    cwd, history, providerNames, thinkingLevels,
    state: state && {
      sessionFile: state.sessionFile, sessionName: state.sessionName, backend: state.backend, model: publicModel(state.model),
      isStreaming: state.isStreaming, thinkingLevel: state.thinkingLevel, selectionError: state.selectionError,
      permissionMode: state.fullAccess && state.backend === "codex" ? "danger-full-access" : state.permissionMode,
      acpMode: state.fullAccess && state.acpMode && state.acpMode !== "plan" ? "auto" : state.acpMode, planMode: !!state.planMode,
      acpModes: state.acpModes?.map(m => ({ id: m.id, name: m.name })),
      fullAccess: state.fullAccess === true,
      fastMode: state.fastMode === true && state.model?.provider === "codex-app-server" && !!state.model?.fastTier,
    },
    models: Array.isArray(bundle.models) ? bundle.models.map(publicModel).filter(Boolean) : [],
    messages: mobilePage(bundle.messages, cwd, describe),
  };
}

function mobileEvent(event, cwd, session, command) {
  if (command) return { type: event.type, toolName: event.toolName, command, isError: event.isError };
  switch (event.type) {
    case "plan_mode":
    case "fast_mode":
      return { type: event.type, enabled: event.enabled === true };
    case "message_start":
    case "message_end":
    case "message_update": {
      const message = mobileMessage(event.message, cwd, true, event.type === "message_end");
      const change = event.assistantMessageEvent;
      if (message) return { type: event.type, message };
      if (!change || !["text_start", "text_delta", "text_end"].includes(change.type)) return null;
      const { type, contentIndex, delta, content } = change;
      return { type: event.type, assistantMessageEvent: { type, contentIndex, delta, content } };
    }
    case "agent_start":
    case "agent_end":
    case "agent_settled":
    case "prompt_sent":
    case "__rpc_exit__":
      return { type: event.type };
    case "tool_execution_start": {
      if (isLocalLookup({ name: event.toolName, args: event.args })) return null;
      const label = commandLabel(event.toolName, event.args);
      if (session && label && event.toolCallId) (session.commands ??= new Map()).set(event.toolCallId, label);
      return { type: event.type, toolName: event.toolName };
    }
    case "tool_execution_end": {
      const label = session?.commands?.get(event.toolCallId);
      if (label) session.commands.delete(event.toolCallId);
      return { type: event.type, toolName: event.toolName, isError: event.isError,
        ...(label && { command: { label, failed: !!event.isError } }) };
    }
    case "extension_ui_request":
    case "extension_ui_resolved":
    case "codex_ui_resolved":
      return event;
    default: return null;
  }
}

/** 只合并相邻的同一段输出，消息边界、审批和工具状态必须保持顺序。 */
function appendMobileEvent(events, event) {
  const previous = events.at(-1);
  if (event.type === "message_update" && previous?.type === "message_update") {
    if (previous.message?.role === "assistant" && event.message?.role === "assistant"
      && previous.message.timestamp === event.message.timestamp) {
      events[events.length - 1] = event;
      return;
    }
    const a = previous.assistantMessageEvent;
    const b = event.assistantMessageEvent;
    if (a?.type === "text_delta" && b?.type === "text_delta" && a.contentIndex === b.contentIndex
      && typeof a.delta === "string" && typeof b.delta === "string") {
      a.delta += b.delta;
      return;
    }
  }
  events.push(event);
}

module.exports = { mobilePage, mobileEvent, remoteBundle, remoteSettings, appendMobileEvent };
