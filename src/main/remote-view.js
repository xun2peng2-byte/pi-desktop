"use strict";

const path = require("node:path");
const { projectImage, messageImages } = require("./remote-images");
const { activityToolName, isLocalLookup } = require("../renderer/tool-visibility");
const { stripThinking, stripDcpTags } = require("../renderer/thinking-filter");
const { commandLabel } = require("./remote-debug");

// The phone only needs public transcript content, user interactions and model
// names. Keep provider configuration, hidden reasoning and full tool output local.
const MAX_PAGE_BYTES = 3 * 1024 * 1024;
const MAX_IMAGE = 2_100_000;
const MAX_TEXT = 110000;
const MAX_LABEL_CHARS = 120;
const MAX_PLAN_ITEMS = 64;
const MAX_PLAN_ITEM_CHARS = 300;
const SAFE_TOOL_KINDS = new Set(["read", "search", "edit", "execute", "fetch", "other"]);
const SAFE_PLAN_PRIORITIES = new Set(["high", "medium", "low"]);
const SAFE_PLAN_STATUSES = new Set(["pending", "in_progress", "completed"]);
const SAFE_LIVE_PHASES = new Set(["thinking", "responding", "tool", "waiting", "connecting", "loading_session", "retrying", "compacting"]);

function cleanInlineText(raw, maxChars = MAX_LABEL_CHARS) {
  if (typeof raw !== "string") return "";
  return raw.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, maxChars);
}

function stripInlineAssistantText(text, state = null) {
  if (typeof text !== "string" || !text) return "";
  if (state) return stripThinking(text, state);
  const local = { depth: 0, pending: "" };
  const out = stripThinking(text, local);
  return local.depth === 0 && local.pending ? out + local.pending : out;
}

function parseMcpToolName(name) {
  if (typeof name !== "string" || !name) return null;
  const dbl = name.match(/^mcp__([^_][^]*?)__(.+)$/);
  if (dbl) return { server: dbl[1].replace(/[-_]+/g, " ").trim(), tool: dbl[2] };
  const dotted = name.match(/^mcp[_-]([^.]+)\.(.+)$/);
  if (dotted) return { server: dotted[1], tool: dotted[2] };
  return null;
}

function argText(value) {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    for (const item of value) {
      if (typeof item === "string" && item) return item;
    }
  }
  return "";
}

function applyPatchTarget(patch) {
  if (typeof patch !== "string") return "";
  const paths = [];
  const seen = new Set();
  for (const line of patch.split(/\r?\n/)) {
    const match = line.match(/^\*\*\* (?:(?:Add|Delete|Update) File:|Move to:)\s*(.+?)\s*$/);
    if (!match || seen.has(match[1])) continue;
    seen.add(match[1]);
    paths.push(match[1]);
  }
  if (!paths.length) return "";
  if (paths.length === 1) return paths[0];
  return `${paths[0]} 等 ${paths.length} 个文件`;
}

function publicModel(model) {
  if (!model) return null;
  const { id, provider, name, input, reasoning, levels } = model;
  return {
    id, provider, name, input, reasoning,
    ...(Array.isArray(levels) && levels.length ? { levels } : {}),
    ...(provider === "codex-app-server" && { fastAvailable: !!model.fastTier }),
  };
}

function safeTarget(cwd, raw) {
  if (typeof raw !== "string") return "";
  const trimmed = raw.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  if (!trimmed || trimmed.length > 512) return "";
  if (cwd && path.isAbsolute(trimmed)) {
    const rel = path.relative(cwd, trimmed);
    if (!rel || rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel)) {
      return path.basename(trimmed).slice(0, MAX_LABEL_CHARS);
    }
    return rel.replace(/\\/g, "/").slice(0, MAX_LABEL_CHARS);
  }
  return trimmed.slice(0, MAX_LABEL_CHARS);
}

function toolTargetFromArgs(cwd, args, toolName = "") {
  if (!args || typeof args !== "object") return "";
  const name = activityToolName({ name: toolName });
  if (name === "apply_patch") return safeTarget(cwd, applyPatchTarget(args.patch));
  if (name === "exit_plan_mode") return "";
  if (name === "enter_plan_mode") return safeTarget(cwd, argText(args.reason));
  if (name === "swarm") {
    return safeTarget(cwd, [argText(args.action), argText(args.name) || argText(args.title)].filter(Boolean).join(" "));
  }
  if (name === "read_board") {
    if (args.status) return "status";
    if (args.since != null) return `since #${args.since}`;
    if (Array.isArray(args.seqs) && args.seqs.length) return `#${args.seqs.slice(0, 8).join(",")}`;
    return "";
  }
  if (name === "database") {
    return safeTarget(cwd, [argText(args.source), argText(args.action), argText(args.table)].filter(Boolean).join(" · "));
  }
  if (name === "ssh_exec") {
    return safeTarget(cwd, argText(args.connection));
  }
  if (name === "ssh_transfer") {
    return safeTarget(cwd, [argText(args.connection), argText(args.direction), argText(args.remotePath || args.localPath)].filter(Boolean).join(" · "));
  }
  if (name === "artifact" || name === "draw_diagram") {
    return safeTarget(cwd, argText(args.title) || argText(args.id) || argText(args.section));
  }
  const preferred = [
    "path", "Path", "TargetFile", "AbsolutePath", "DirectoryPath",
    "file_path", "filePath", "directory", "SearchPath",
    "pattern", "Pattern", "query", "Query", "url", "Url",
    "command", "CommandLine",
  ];
  for (const key of preferred) {
    const candidate = argText(args[key]);
    if (candidate) return safeTarget(cwd, candidate);
  }
  return "";
}

function friendlyToolLabelForName(name, kind) {
  if (["read", "read_file", "view_file", "view_file_outline", "view_code_item", "read_text_file", "read_multiple_files", "read_many_files", "read_image", "view_image", "get_file_info"].includes(name)) return "正在查阅文件";
  if (["ls", "list_dir", "list_files", "list_directory", "directory_tree", "find_by_name", "glob", "find"].includes(name)) return "正在浏览目录";
  if (["grep", "grep_search", "search", "search_files", "search_code", "file_search"].includes(name)) return "正在检索代码";
  if (["edit", "edit_file", "replace_file_content", "multi_replace_file_content", "apply_patch"].includes(name)) return "正在修改文件";
  if (["write", "write_file", "write_to_file"].includes(name)) return "正在写入文件";
  if (["web_search", "search_web", "web_fetch", "read_url", "read_url_content", "fetch"].includes(name)) return "正在检索资料";
  if (["bash", "shell", "exec", "exec_command", "run_command", "powershell", "pwsh", "send_command_input"].includes(name)) return "正在执行命令";
  if (name === "command_status") return "正在查看命令状态";
  if (name === "manage_task") return "正在管理后台任务";
  if (name === "schedule") return "正在管理定时任务";
  if (name === "run_workflow") return "正在执行工作流";
  if (name === "generate_image") return "正在生成图片";
  if (name === "describe_image") return "正在识别图片";
  if (name === "window_debug") return "正在调试窗口";
  if (name === "remote_pc") return "正在远程控制";
  if (name === "memory") return "正在检索记忆";
  if (name === "todo" || name === "todo_batch" || name === "checklist") return "正在更新任务清单";
  if (name === "code" || name === "run_code") return "正在执行代码";
  if (name === "subagent") return "正在调用子代理";
  if (name === "swarm") return "蜂群调度";
  if (name === "post_message") return "蜂群发帖";
  if (name === "read_board") return "读取蜂群板";
  if (name === "swarm_wait") return "等待蜂群回复";
  if (name === "database" || name.startsWith("db_")) return "正在查询数据库";
  if (name.startsWith("ssh_")) return "正在执行远程操作";
  if (name.startsWith("pi_worker_")) return "正在调度协作任务";
  if (name === "browser" || name.startsWith("browser_")) return "正在操作浏览器";
  if (name === "artifact" || name === "draw_diagram") return "正在生成内容";
  if (name === "enter_plan_mode") return "正在进入计划模式";
  if (name === "exit_plan_mode") return "正在提交方案";
  if (kind === "read") return "正在查阅文件";
  if (kind === "search") return "正在检索资料";
  if (kind === "edit") return "正在修改文件";
  if (kind === "execute") return "正在执行命令";
  if (kind === "fetch") return "正在获取资料";
  return "";
}

function friendlyToolLabel(toolName, args, kind, title) {
  if (typeof title === "string" && title.trim()) {
    return cleanInlineText(title, MAX_LABEL_CHARS);
  }
  const cmdLabel = commandLabel(toolName, args)
    || (activityToolName({ name: toolName }) === "run_command" && typeof args?.CommandLine === "string" && args.CommandLine.trim()
      ? commandLabel("bash", { command: args.CommandLine })
      : "");
  if (cmdLabel) return cmdLabel;
  const mcp = parseMcpToolName(toolName);
  if (mcp) {
    const innerName = activityToolName({ name: mcp.tool });
    const mapped = friendlyToolLabelForName(innerName, kind);
    if (mapped) return mapped;
    if (innerName.includes("sql")) return "正在查询数据库";
    return cleanInlineText(`正在调用 ${mcp.tool}`, MAX_LABEL_CHARS) || "正在执行工具";
  }
  const name = activityToolName({ name: toolName });
  const mapped = friendlyToolLabelForName(name, kind);
  return mapped || "正在执行工具";
}

function sanitizedToolMeta(event, cwd) {
  const out = {};
  if (typeof event.title === "string" && event.title.trim()) {
    out.title = cleanInlineText(event.title, MAX_LABEL_CHARS);
  }
  if (typeof event.kind === "string" && SAFE_TOOL_KINDS.has(event.kind)) {
    out.kind = event.kind;
  }
  const target = safeTarget(cwd, event.target) || toolTargetFromArgs(cwd, event.args, event.toolName);
  if (target && !/secret|token|password|api[-_]?key|pair=/i.test(target)) {
    out.target = target;
  }
  return out;
}

function sanitizePlanEntries(entries) {
  if (!Array.isArray(entries)) return null;
  const out = [];
  for (const item of entries) {
    if (!item || typeof item.content !== "string") continue;
    const content = cleanInlineText(stripInlineAssistantText(item.content), MAX_PLAN_ITEM_CHARS);
    if (!content) continue;
    const rawPriority = String(item.priority || "medium").toLowerCase();
    const rawStatus = String(item.status || "pending").toLowerCase();
    out.push({
      content,
      priority: SAFE_PLAN_PRIORITIES.has(rawPriority) ? rawPriority : "medium",
      status: SAFE_PLAN_STATUSES.has(rawStatus) ? rawStatus : "pending",
    });
    if (out.length >= MAX_PLAN_ITEMS) break;
  }
  return out;
}

function sanitizeLiveTurn(liveTurn, cwd, describe, options = null) {
  if (!liveTurn || typeof liveTurn !== "object") return null;
  const rawPhase = typeof liveTurn.phase === "string" ? liveTurn.phase : "";
  const phase = SAFE_LIVE_PHASES.has(rawPhase) ? rawPhase : "thinking";
  const assistantMessage = liveTurn.assistantMessage
    ? mobileMessage(liveTurn.assistantMessage, cwd, true, false, null, describe, options)
    : null;
  const activeTools = [];
  if (Array.isArray(liveTurn.activeTools)) {
    for (const tool of liveTurn.activeTools) {
      if (!tool || typeof tool !== "object") continue;
      if (isLocalLookup({ name: tool.toolName, args: tool.args })) continue;
      const toolCallId = typeof tool.toolCallId === "string" && tool.toolCallId ? tool.toolCallId : "";
      const toolName = typeof tool.toolName === "string" ? tool.toolName : "";
      const status = typeof tool.status === "string" ? cleanInlineText(tool.status, 32) : "";
      activeTools.push({
        ...(toolCallId ? { toolCallId } : {}),
        toolName,
        label: friendlyToolLabel(toolName, tool.args, tool.kind, tool.title),
        ...sanitizedToolMeta(tool, cwd),
        ...(status ? { status } : {}),
        ...(Number.isFinite(tool.startedAt) ? { startedAt: tool.startedAt } : {}),
      });
    }
  }
  const plan = Array.isArray(liveTurn.plan) ? sanitizePlanEntries(liveTurn.plan) : null;
  return {
    phase,
    ...(assistantMessage ? { assistantMessage } : {}),
    activeTools,
    ...(plan ? { plan } : {}),
  };
}

function mobileMessage(message, cwd, withImages = true, complete = true, outcomes, describe, options = null) {
  const { role, timestamp, __historyEntryId, stopReason, errorMessage, model, provider } = message || {};
  if (role !== "assistant" && role !== "user") return null;
  const source = message.content;
  const limit = s => typeof s === "string" ? s.length > MAX_TEXT ? s.slice(0, MAX_TEXT) + "\n… 请在电脑端查看完整内容" : s : "";
  const scan = role === "assistant" && complete && cwd;
  const commands = [];
  const thinkingState = role === "assistant" ? { depth: 0, pending: "" } : null;
  const sanitizeText = (raw) => {
    if (typeof raw !== "string") return "";
    if (role === "assistant") return stripThinking(raw, thinkingState);
    return stripDcpTags(raw);
  };
  let content;
  if (Array.isArray(source)) {
    content = source.flatMap(part => {
      if (part?.type === "text") {
        const cleaned = sanitizeText(part.text);
        const text = limit(cleaned);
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
        const imagePath = projectImage(cwd, args.path || args.file_path || args.Path || args.TargetFile);
        return imagePath ? [{ type: "remoteImage", path: imagePath }] : [];
      }
      if (part?.type === "image") {
        const mimeType = part.mimeType || part.mediaType;
        const imagePath = projectImage(cwd, part.path);
        if (withImages && /^image\/(jpeg|webp|png|gif)$/i.test(mimeType) && typeof part.data === "string" && part.data.length <= MAX_IMAGE) {
          return [{ type: "image", data: part.data, mimeType, ...(imagePath && { path: imagePath }) }];
        }
        if (imagePath) return [{ type: "remoteImage", path: imagePath }];
        return [{ type: "text", text: "[图片，请在电脑查看]" }];
      }
      return [];
    });
    if (thinkingState && thinkingState.depth === 0 && thinkingState.pending) {
      const trailing = limit(thinkingState.pending);
      if (trailing) {
        const last = content.at(-1);
        if (last && last.type === "text") last.text = limit(last.text + trailing);
        else content.push({ type: "text", text: trailing });
      }
    }
  } else {
    const cleaned = role === "assistant" ? stripInlineAssistantText(source) : stripDcpTags(source);
    const text = limit(cleaned);
    content = (scan && messageImages(text, cwd)) || text;
  }
  const clientMsgId = typeof message.clientMsgId === "string" && message.clientMsgId
    ? message.clientMsgId
    : (typeof message.__clientMessageId === "string" && message.__clientMessageId ? message.__clientMessageId : "");
  const result = {
    role, content, timestamp, __historyEntryId, stopReason, errorMessage: limit(errorMessage), model, provider,
    ...(clientMsgId ? { clientMsgId } : {}),
  };
  if (commands.length) result.commands = commands;
  if (role === "user" && !options?.omitSelector) {
    const rawText = Array.isArray(content) ? content.filter(p => p.type === "text").map(p => p.text).join("\n") : content;
    result.remoteSelector = { entryId: __historyEntryId || "", rawText };
  }
  return result;
}

function roughMessageBytes(view) {
  let total = 256;
  const content = view.content;
  if (typeof content === "string") {
    total += Buffer.byteLength(content, "utf8") + 16;
  } else if (Array.isArray(content)) {
    for (const part of content) {
      if (!part) continue;
      if (typeof part.text === "string") total += Buffer.byteLength(part.text, "utf8") + 48;
      else if (typeof part.data === "string") total += part.data.length + 128;
      else if (typeof part.path === "string") total += Buffer.byteLength(part.path, "utf8") + 64;
      else total += 64;
    }
  }
  if (view.remoteSelector?.rawText) total += Buffer.byteLength(view.remoteSelector.rawText, "utf8") + 64;
  if (view.errorMessage) total += Buffer.byteLength(view.errorMessage, "utf8") + 32;
  if (Array.isArray(view.commands)) total += view.commands.length * 160;
  return total;
}

function mobilePage(messages, cwd, describe, options = null) {
  const rows = [];
  let left = MAX_PAGE_BYTES;
  let exactSynced = false;
  const outcomes = new Map();
  const items = Array.isArray(messages) ? messages : [];
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const item = items[i];
    if (item?.role === "toolResult" && item.toolCallId) {
      outcomes.set(item.toolCallId, item);
      continue;
    }
    let view = mobileMessage(item, cwd, true, true, outcomes, describe, options);
    if (!view) continue;
    let bytes = roughMessageBytes(view);
    if (bytes > left) {
      if (!exactSynced && rows.length) {
        let used = 0;
        for (const existing of rows) used += Buffer.byteLength(JSON.stringify(existing));
        left = MAX_PAGE_BYTES - used;
        exactSynced = true;
      }
      bytes = Buffer.byteLength(JSON.stringify(view));
      if (bytes > left) {
        view = mobileMessage(item, cwd, false, true, outcomes, describe, options);
        bytes = Buffer.byteLength(JSON.stringify(view));
        if (bytes > left) {
          rows.unshift({ role: "assistant", content: "较早内容过长，请在电脑上查看完整记录。" });
          break;
        }
      }
    }
    rows.unshift(view);
    left -= bytes;
  }
  return rows;
}

function remoteSettings(state, thinkingLevels, { partial = false } = {}) {
  if (!state || typeof state !== "object") return null;
  const permissionMode = state.fullAccess && state.backend === "codex" ? "danger-full-access" : state.permissionMode;
  const acpMode = state.fullAccess && state.acpMode && state.acpMode !== "plan" ? "auto" : state.acpMode;
  const hasModel = !partial || state.model !== undefined;
  const hasPlan = !partial || state.planMode !== undefined;
  const hasFull = !partial || state.fullAccess !== undefined;
  const hasFast = !partial || state.fastMode !== undefined;
  const hasSwarm = !partial || state.swarmMode !== undefined;
  const hasSwarmSupported = !partial || state.swarmModeSupported !== undefined || state.backend !== undefined;
  const swarmSupported = state.backend !== undefined
    ? state.backend === "antigravity-acp"
    : state.swarmModeSupported === true;
  const allowSwarm = (!partial || state.backend !== undefined || state.swarmModeSupported !== undefined)
    ? swarmSupported
    : true;
  return {
    ...(state.backend !== undefined ? { backend: state.backend } : {}),
    ...(hasModel ? { model: publicModel(state.model) } : {}),
    ...(state.thinkingLevel !== undefined ? { thinkingLevel: state.thinkingLevel } : {}),
    ...(Array.isArray(thinkingLevels) ? { thinkingLevels } : {}),
    ...(state.selectionError !== undefined ? { selectionError: state.selectionError } : {}),
    ...(permissionMode !== undefined ? { permissionMode } : {}),
    ...(acpMode !== undefined ? { acpMode } : {}),
    ...(Array.isArray(state.acpModes) ? { acpModes: state.acpModes.map(m => ({ id: m.id, name: m.name })) } : {}),
    ...(hasPlan ? { planMode: !!state.planMode } : {}),
    ...(hasFull ? { fullAccess: state.fullAccess === true } : {}),
    ...(hasFast ? { fastMode: state.fastMode === true && state.model?.provider === "codex-app-server" && !!state.model?.fastTier } : {}),
    ...(hasSwarm ? { swarmMode: state.swarmMode === true && allowSwarm } : {}),
    ...(hasSwarmSupported ? { swarmModeSupported: swarmSupported } : {}),
  };
}

function remoteBundle(bundle, describe, options = null) {
  if (!bundle || typeof bundle !== "object") return null;
  const { cwd, state, history, providerNames, thinkingLevels } = bundle;
  const swarmModeSupported = state?.backend === "antigravity-acp";
  const liveTurn = sanitizeLiveTurn(bundle.liveTurn, cwd, describe, options);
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
      swarmMode: state.swarmMode === true && swarmModeSupported,
      swarmModeSupported,
    },
    models: Array.isArray(bundle.models) ? bundle.models.map(publicModel).filter(Boolean) : [],
    messages: mobilePage(bundle.messages, cwd, describe, options),
    ...(liveTurn ? { liveTurn } : {}),
  };
}

function hasVisualMedia(content) {
  return Array.isArray(content) && content.some(part => part && (part.type === "image" || part.type === "remoteImage"));
}

function mobileEvent(event, cwd, session, command, options = null) {
  if (!event || typeof event !== "object") return null;
  const toolCallId = typeof event.toolCallId === "string" && event.toolCallId ? event.toolCallId : "";
  if (command) {
    return {
      type: event.type,
      ...(toolCallId ? { toolCallId } : {}),
      toolName: event.toolName,
      command,
      isError: event.isError,
      ...sanitizedToolMeta(event, cwd),
    };
  }
  switch (event.type) {
    case "plan_mode":
    case "fast_mode":
    case "swarm_mode":
      return { type: event.type, enabled: event.enabled === true };
    case "acp_plan_update": {
      const entries = sanitizePlanEntries(event.entries);
      if (!entries) return null;
      return { type: "acp_plan_update", entries };
    }
    case "message_start":
    case "message_end":
    case "message_update": {
      const change = event.assistantMessageEvent;
      if (event.type === "message_update" && change) {
        if (["text_start", "text_delta", "text_end"].includes(change.type)) {
          const { type, contentIndex } = change;
          let delta = change.delta;
          let content = change.content;
          if (type === "text_delta" && typeof delta === "string") {
            delta = stripInlineAssistantText(delta, options?.thinkingState || null);
            if (!delta) return null;
          }
          if (type === "text_end" && typeof content === "string") {
            content = stripInlineAssistantText(content);
          }
          return { type: event.type, assistantMessageEvent: { type, contentIndex, delta, content } };
        }
        if (options?.streamThinking === true && ["thinking_start", "thinking_delta", "thinking_end"].includes(change.type)) {
          const { type, contentIndex, delta } = change;
          return {
            type: event.type,
            assistantMessageEvent: { type, contentIndex, ...(typeof delta === "string" ? { delta } : {}) },
            timestamp: event.timestamp || Date.now(),
          };
        }
        return null;
      }
      const message = mobileMessage(event.message, cwd, true, event.type === "message_end", null, null, options);
      if (message) {
        const eventClientId = typeof event.clientMsgId === "string" && event.clientMsgId
          ? event.clientMsgId
          : (typeof event.__clientMessageId === "string" && event.__clientMessageId ? event.__clientMessageId : "");
        if (eventClientId && !message.clientMsgId) message.clientMsgId = eventClientId;
        if (event.type === "message_end" && options?.lightEvents === true && options?.deltaComplete === true
            && message.role === "assistant" && !message.errorMessage && !hasVisualMedia(message.content)) {
          const compact = { ...message, content: "" };
          return { type: event.type, deltaComplete: true, message: compact };
        }
        return { type: event.type, message };
      }
      return null;
    }
    case "agent_settled":
      return { type: event.type, ...(event.aborted === true ? { aborted: true } : {}) };
    case "agent_start":
    case "agent_end":
    case "prompt_sent":
    case "__rpc_exit__":
      return { type: event.type };
    case "tool_execution_start": {
      if (isLocalLookup({ name: event.toolName, args: event.args })) return null;
      const cmdLabel = commandLabel(event.toolName, event.args);
      if (session && cmdLabel && toolCallId) (session.commands ??= new Map()).set(toolCallId, cmdLabel);
      const label = friendlyToolLabel(event.toolName, event.args, event.kind, event.title);
      return {
        type: event.type,
        ...(toolCallId ? { toolCallId } : {}),
        toolName: event.toolName,
        ...(label ? { label } : {}),
        ...sanitizedToolMeta(event, cwd),
      };
    }
    case "tool_execution_update": {
      if (isLocalLookup({ name: event.toolName, args: event.args })) return null;
      const status = typeof event.status === "string" ? cleanInlineText(event.status, 32) : "";
      const label = friendlyToolLabel(event.toolName, event.args, event.kind, event.title);
      return {
        type: event.type,
        ...(toolCallId ? { toolCallId } : {}),
        toolName: event.toolName,
        ...(label ? { label } : {}),
        ...(status ? { status } : {}),
        ...sanitizedToolMeta(event, cwd),
      };
    }
    case "tool_execution_end": {
      if (isLocalLookup({ name: event.toolName, args: event.args })) return null;
      const label = session?.commands?.get(toolCallId);
      if (label) session.commands.delete(toolCallId);
      return {
        type: event.type,
        ...(toolCallId ? { toolCallId } : {}),
        toolName: event.toolName,
        isError: event.isError,
        ...(label && { command: { label, failed: !!event.isError } }),
        ...sanitizedToolMeta(event, cwd),
      };
    }
    case "extension_ui_request":
    case "extension_ui_resolved":
    case "codex_ui_resolved":
      return event;
    default: return null;
  }
}

/** Emit privacy-safe, content-free turn progress signals (zero raw reasoning text or tool output). */
function mobileTurnPhase(event, cwd, now = Date.now()) {
  if (!event || typeof event !== "object") return null;
  const timestamp = Number.isFinite(event.timestamp) ? event.timestamp : now;
  if (event.type === "acp_phase") {
    if (event.phase === "connecting") {
      return { type: "turn_phase", phase: "connecting", label: "正在连接 Antigravity", timestamp };
    }
    if (event.phase === "loading_session") {
      return { type: "turn_phase", phase: "loading_session", label: "正在恢复会话", timestamp };
    }
    if (event.phase === "ready") {
      return { type: "turn_phase", phase: "ready", label: "", timestamp };
    }
    return null;
  }
  if (event.type === "message_update" && event.assistantMessageEvent) {
    const kind = event.assistantMessageEvent.type;
    if (kind === "thinking_start" || kind === "thinking_delta") {
      return { type: "turn_phase", phase: "thinking", label: "正在思考", timestamp };
    }
    if (kind === "text_start") {
      return { type: "turn_phase", phase: "responding", timestamp };
    }
    return null;
  }
  if (event.type === "tool_execution_start") {
    const meta = sanitizedToolMeta(event, cwd);
    const label = friendlyToolLabel(event.toolName, event.args, event.kind, event.title);
    return {
      type: "turn_phase",
      phase: "tool",
      label,
      toolName: typeof event.toolName === "string" ? event.toolName : "",
      ...(meta.target ? { target: meta.target } : {}),
      timestamp,
    };
  }
  if (event.type === "auto_retry_start") {
    return { type: "turn_phase", phase: "retrying", label: "正在重试", timestamp };
  }
  if (event.type === "compaction_start") {
    return { type: "turn_phase", phase: "compacting", label: "正在整理上下文", timestamp };
  }
  if (event.type === "auto_retry_end" || event.type === "compaction_end") {
    return { type: "turn_phase", phase: "thinking", label: "正在思考", timestamp };
  }
  return null;
}

/** 只合并相邻的同一段输出，消息边界、审批和工具状态必须保持顺序。 */
function appendMobileEvent(events, event) {
  const previous = events.at(-1);
  if (event.type === "acp_plan_update" && previous?.type === "acp_plan_update") {
    events[events.length - 1] = event;
    return;
  }
  if (event.type === "tool_execution_update" && previous?.type === "tool_execution_update"
      && event.toolCallId && previous.toolCallId === event.toolCallId) {
    events[events.length - 1] = event;
    return;
  }
  if (event.type === "turn_phase" && previous?.type === "turn_phase") {
    if (previous.phase === event.phase && previous.label === event.label) {
      previous.count = (previous.count || 1) + (event.count || 1);
      if (event.target) previous.target = event.target;
      if (event.toolName) previous.toolName = event.toolName;
      previous.timestamp = event.timestamp;
      return;
    }
    events[events.length - 1] = event;
    return;
  }
  if (event.type === "message_end" && previous?.type === "message_start"
      && previous.message?.role === "user" && event.message?.role === "user"
      && previous.message.timestamp && previous.message.timestamp === event.message.timestamp) {
    if (event.message.clientMsgId && !previous.message.clientMsgId) {
      previous.message.clientMsgId = event.message.clientMsgId;
    }
    return;
  }
  if (event.type === "message_update" && previous?.type === "message_update") {
    if (previous.message?.role === "assistant" && event.message?.role === "assistant"
      && previous.message.timestamp === event.message.timestamp) {
      events[events.length - 1] = event;
      return;
    }
    const a = previous.assistantMessageEvent;
    const b = event.assistantMessageEvent;
    if ((a?.type === "text_delta" || a?.type === "thinking_delta") && a.type === b?.type
      && a.contentIndex === b.contentIndex
      && typeof a.delta === "string" && typeof b.delta === "string") {
      a.delta += b.delta;
      return;
    }
  }
  events.push(event);
}

module.exports = { mobilePage, mobileEvent, mobileTurnPhase, publicModel, remoteBundle, remoteSettings, appendMobileEvent };
