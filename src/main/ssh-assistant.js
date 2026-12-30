"use strict";

// SSH 工作区的终端 AI 助手：每个打开的终端一个独立的 pi RPC 进程（会话单独存放，不加载用户
// 扩展与技能），只开放 terminal_run / terminal_read 两个工具。工具经本机令牌桥回到主进程，
// 按权限模式决定直接执行、弹出审批卡片还是拒绝，命令在用户眼前的终端里执行。

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { LocalBridge } = require("./local-bridge");
const { classifyCommand, decide, normalizeMode, DEFAULT_MODE, MODE_LABELS } = require("./ssh-permissions");
const { reviewer, assess } = require("./tool-review");
const { errorText } = require("./error-text");
const { historyDirectory, titleFromFile, listConversations, extractText, toolEndEvent, readConversation, prepareConversation } = require("./ssh-assistant-history");

const EXTENSION_PATH = path.join(__dirname, "extensions", "ssh-assistant-tools.ts");
const TOOL_NAMES = ["terminal_run", "terminal_read"];
const THINKING_LEVELS = new Set(["off", "minimal", "low", "medium", "high", "xhigh"]);
const MAX_MESSAGE_CHARS = 20000;
const CONTEXT_OUTPUT_CHARS = 3000;
const MAX_RESULT_CHARS = 30000;
const DEFAULT_COMMAND_TIMEOUT_SECONDS = 120;

const SYSTEM_PROMPT = [
  "你是 pi desktop 内置的 SSH 运维助手，直接操作用户当前打开的一个远程终端（左侧是这台服务器的文件，中间是终端，你在右侧边栏）。",
  "",
  "工具：",
  "- terminal_run：在这个终端里执行一条 shell 命令。命令会出现在用户眼前的终端中，输出、退出码和执行后的当前目录会返回给你。",
  "- terminal_read：读取终端最近的输出，例如用户自己刚执行过的命令和报错。",
  "",
  "工作方式：",
  "- 每条消息开头的 <terminal_context> 是终端的实时状态（连接、系统、当前目录、权限模式、最近输出），以它为准。",
  "- 先用只读命令调查（状态、日志、配置、资源占用），找到原因再修改；每次只执行一条目的明确的命令，给出 purpose 说明为什么执行它。",
  "- 不要运行需要交互或不会自行结束的程序：vim/nano/less/top/htop/man、tail -f、watch、不带 -c 的 ping、交互式 mysql/psql/python。改用 cat、head、tail -n、top -b -n 1、systemctl status --no-pager、journalctl --no-pager -n 200、git --no-pager、mysql -e、psql -c、python3 -c。",
  "- 修改配置前先备份（cp file file.bak.$(date +%Y%m%d%H%M%S)），改完先校验（nginx -t、sshd -t、systemd-analyze verify 等）再重载服务。",
  "- 不要做会让用户失去连接的操作（停掉 sshd、改防火墙默认策略、改 SSH 端口），除非用户明确要求。",
  "- 命令要经过权限检查：用户可能修改命令、拒绝并给出说明、或者当前模式不允许修改。被拒绝时不要换个写法绕过，向用户说明需要做什么，必要时给出命令让用户自己执行。",
  "- 不要读取或输出私钥、密码、令牌等机密内容；需要时只说明位置。",
  "- 下方 <cwd> 是本机的辅助目录，与远程服务器无关。",
  "",
  "回答用用户使用的语言（默认中文），简洁，用 Markdown。排查类问题最后给出结论和下一步建议。",
].join("\n");

function parseModelKey(value) {
  const text = typeof value === "string" ? value.trim() : "";
  const index = text.indexOf("/");
  if (index <= 0 || index === text.length - 1 || text.length > 200 || /[\u0000-\u001f]/.test(text)) return null;
  return { key: text, provider: text.slice(0, index), modelId: text.slice(index + 1) };
}

class SshAssistant {
  /**
   * @param {object} options
   * @param {() => object} options.createClient 新建 PiRpcClient
   * @param {() => string|null} options.resolveCliPath pi CLI 路径
   * @param {string} options.cwd RPC 进程工作目录（本机辅助目录）
   * @param {string} options.historyDir 独立的 SSH 会话目录
   * @param {() => {model?:string, thinking?:string}} [options.settings] 常规设置里的终端 AI 模型 / 思考
   * @param {(shellId:string) => object|null} options.getShell 取 ShellSession
   * @param {(ownerId:number, channel:string, payload:object) => void} options.send 推送到所属窗口
   */
  constructor(options) {
    this.createClient = options.createClient;
    this.resolveCliPath = options.resolveCliPath;
    this.cwd = options.cwd;
    this.historyDir = options.historyDir;
    this.settings = options.settings || (() => ({}));
    this.getEnv = typeof options.getEnv === "function" ? options.getEnv : () => ({});
    this.getShell = options.getShell;
    this.send = options.send;
    this.extensionPath = options.extensionPath || EXTENSION_PATH;
    this.states = new Map(); // shellId → state
    this.byKey = new Map(); // 进程令牌 → shellId
    this.stopping = new Map(); // 会话文件 → 上一个写入进程退出
    this.bridge = new LocalBridge({
      routes: ["/run", "/read"],
      limit: 256 * 1024,
      tokenBytes: 32,
      messages: { tooLarge: "request too large", invalid: "invalid JSON" },
      envKeys: { url: "PI_SSH_ASSISTANT_BRIDGE", token: "PI_SSH_ASSISTANT_TOKEN" },
      handle: (body, { route, signal }) => this.handleBridge(route, body, signal),
    });
  }

  state(shellId, ownerId) {
    let state = this.states.get(shellId);
    if (!state) {
      state = {
        shellId,
        ownerId,
        key: crypto.randomBytes(16).toString("hex"),
        client: null,
        starting: null,
        model: "",
        thinking: "off",
        modelLabel: "",
        mode: DEFAULT_MODE,
        rules: new Set(),
        busy: false,
        approvals: new Map(),
        controller: new AbortController(),
        text: "",
      };
      this.states.set(shellId, state);
      this.byKey.set(state.key, shellId);
    }
    return state;
  }

  availableConversations(connection) {
    const directory = historyDirectory(this.historyDir, connection);
    const activeFiles = new Set(this.stopping.keys());
    for (const state of this.states.values()) activeFiles.add(state.sessionFile);
    return listConversations(directory, activeFiles);
  }

  history(connection) {
    return this.availableConversations(connection).map(({ id, file, updatedAt }) => ({ id, title: titleFromFile(file), updatedAt }));
  }

  async openConversation(shell, { restore, historyId }) {
    const directory = historyDirectory(this.historyDir, shell.connection);
    let available = [];
    if (restore === true || historyId !== undefined) {
      const pending = [...this.stopping].filter(([file]) => path.dirname(file) === directory);
      await Promise.all(pending.map(([, exit]) => exit));
      available = this.availableConversations(shell.connection);
    }
    const saved = historyId === undefined ? available[0] : available.find((entry) => entry.id === historyId);
    if (historyId !== undefined && !saved) throw new Error("这条 SSH 对话已打开或已删除");
    const events = saved ? readConversation(saved.file) : [];
    this.state(shell.id, shell.ownerId).sessionFile = saved?.file || path.join(directory, `${shell.id}.jsonl`);
    return events;
  }

  ownedShell(ownerId, shellId) {
    const shell = this.getShell(String(shellId || ""));
    if (!shell || shell.ownerId !== ownerId) throw new Error("终端已关闭");
    return shell;
  }

  emit(state, event) {
    this.send(state.ownerId, "ssh:aiEvent", { shellId: state.shellId, ...event });
  }

  publicState(state) {
    return {
      shellId: state.shellId,
      mode: state.mode,
      rules: [...state.rules],
      busy: state.busy,
      model: state.modelLabel || state.model || "",
      approvals: [...state.approvals.values()].map((approval) => approval.payload),
    };
  }

  resolveModel(requested) {
    const settings = this.settings() || {};
    const configured = parseModelKey(settings.model);
    const chosen = configured || parseModelKey(requested);
    const thinking = THINKING_LEVELS.has(settings.thinking) ? settings.thinking : "off";
    return { model: chosen ? chosen.key : "", thinking };
  }

  buildArgs(cliPath, mapPath, { model, thinking, sessionFile }) {
    const args = [
      mapPath(cliPath), "--mode", "rpc",
      "--no-extensions", "--no-skills", "--no-prompt-templates", "--no-themes", "--no-context-files",
      "--extension", mapPath(this.extensionPath),
      "--tools", TOOL_NAMES.join(","),
      "--system-prompt", SYSTEM_PROMPT,
      "--thinking", thinking,
    ];
    if (sessionFile) args.push("--session-dir", mapPath(path.dirname(sessionFile)), "--session", mapPath(sessionFile));
    else args.push("--no-session");
    if (model) args.push("--model", model);
    return args;
  }

  async ensureClient(state, { model, thinking }) {
    if (state.starting) return state.starting;
    if (state.client && state.client.running) {
      if (model && model !== state.model) {
        const parsed = parseModelKey(model);
        const response = await state.client.sendCommand({ type: "set_model", provider: parsed.provider, modelId: parsed.modelId }, { timeoutMs: 15000 });
        if (!response.success) throw new Error(response.error || `无法切换到模型 ${model}`);
        state.model = model;
        state.modelLabel = model;
      }
      return state.client;
    }
    state.starting = (async () => {
      await this.bridge.start();
      await this.stopping.get(state.sessionFile);
      if (state.controller.signal.aborted) throw new Error("AI 请求已停止");
      const cliPath = this.resolveCliPath();
      if (!cliPath) throw new Error("找不到 pi CLI，无法启动终端 AI 助手");
      if (state.sessionFile) prepareConversation(state.sessionFile);
      const client = this.createClient();
      client.on("event", (message) => this.onRpcEvent(state, client, message));
      client.on("exit", (info) => {
        if (state.client !== client) return;
        state.client = null;
        this.cancelApprovals(state);
        if (state.busy) {
          state.busy = false;
          this.emit(state, { type: "error", error: `AI 进程已退出${info && info.stderr ? `：${String(info.stderr).trim().slice(-400)}` : ""}` });
          this.emit(state, { type: "busy", busy: false });
        }
      });
      client.start({
        cwd: this.cwd,
        cliPath,
        env: { ...(this.getEnv() || {}), ...this.bridge.environment(), PI_SSH_ASSISTANT_SESSION: state.key },
        buildArgs: (cli, mapPath) => this.buildArgs(cli, mapPath, { model, thinking, sessionFile: state.sessionFile }),
      });
      state.client = client;
      try {
        const response = await client.sendCommand({ type: "get_state" }, { timeoutMs: 30000 });
        if (!response.success) throw new Error(response.error || "pi 启动失败");
        if (state.controller.signal.aborted) throw new Error("AI 请求已停止");
        const current = response.data && response.data.model;
        state.modelLabel = current && current.provider && current.id ? `${current.provider}/${current.id}` : model;
      } catch (error) {
        if (state.client === client) this.stopClient(state);
        throw error;
      }
      state.model = model;
      state.thinking = thinking;
      return client;
    })();
    try {
      return await state.starting;
    } finally {
      state.starting = null;
    }
  }

  contextBlock(state, shell) {
    const connection = shell.connection || {};
    const info = shell.info || {};
    const port = Number(connection.port) && Number(connection.port) !== 22 ? `:${connection.port}` : "";
    const shellName = String(info.shell || "").replace(/^.*\//, "") || "未知";
    const lines = [
      "<terminal_context>",
      `连接：${connection.name || ""}（${connection.username || info.user || ""}@${connection.host || ""}${port}）`,
    ];
    const system = [info.os, info.uname].filter(Boolean).join(" · ");
    if (system) lines.push(`系统：${system}`);
    if (info.user) lines.push(`登录用户：${info.user}${info.host ? ` @ ${info.host}` : ""}`);
    lines.push(`Shell：${shellName}${shell.integration ? "（已启用命令跟踪：能拿到退出码与当前目录）" : "（未启用命令跟踪：命令结束按输出静默判断，拿不到退出码）"}`);
    lines.push(`当前目录：${shell.cwd || info.home || "未知"}`);
    lines.push(`终端状态：${shell.busy() ? `忙（${shell.busy()}）` : "空闲，停在提示符"}`);
    lines.push(`权限模式：${reviewer.fullAccess ? "完全权限，命令直接执行" : MODE_LABELS[state.mode]}`);
    const recent = shell.recentText(CONTEXT_OUTPUT_CHARS).trim();
    lines.push(`最近终端输出（末尾 ${CONTEXT_OUTPUT_CHARS} 字符内）：`);
    lines.push("```", recent || "（空）", "```", "</terminal_context>");
    return lines.join("\n");
  }

  // -------------------------------------------------------------------------
  // 渲染层操作
  // -------------------------------------------------------------------------

  async sendMessage(ownerId, shellId, text, options = {}) {
    const shell = this.ownedShell(ownerId, shellId);
    const message = String(text || "").trim();
    if (!message) throw new Error("请输入内容");
    if (message.length > MAX_MESSAGE_CHARS) throw new Error("消息过长");
    const state = this.state(shell.id, ownerId);
    if (state.busy || state.resetting) throw new Error("AI 正在处理上一条消息，请稍候或先停止");
    state.busy = true;
    state.userGoal = message;
    state.controller = new AbortController();
    this.emit(state, { type: "busy", busy: true });
    let client;
    try {
      client = await this.ensureClient(state, this.resolveModel(options.model));
      if (state.controller.signal.aborted) throw new Error("AI 请求已停止");
    } catch (error) {
      state.busy = false;
      this.emit(state, { type: "busy", busy: false });
      throw error;
    }
    state.text = "";
    const prompt = `${JSON.stringify({ terminalContext: this.contextBlock(state, shell) })}\n${message}`;
    client.sendCommand({ type: "prompt", message: prompt }).then((response) => {
      if (state.client === client && response?.success === false) this.failTurn(state, response.error || "AI 请求失败");
    }, (error) => { if (state.client === client) this.failTurn(state, errorText(error)); });
    return { state: this.publicState(state) };
  }

  failTurn(state, error) {
    if (!state.busy) return;
    state.busy = false;
    this.cancelApprovals(state);
    this.emit(state, { type: "error", error });
    this.emit(state, { type: "busy", busy: false });
  }

  async abort(ownerId, shellId) {
    const shell = this.ownedShell(ownerId, shellId);
    const state = this.states.get(shell.id);
    if (!state) return { aborted: false };
    state.controller.abort();
    this.cancelApprovals(state);
    if (state.client && state.client.running) {
      try { await state.client.sendCommand({ type: "abort" }, { timeoutMs: 10000 }); } catch { /* 进程已退出 */ }
    }
    return { aborted: true };
  }

  async reset(ownerId, shellId) {
    const shell = this.ownedShell(ownerId, shellId);
    const state = this.states.get(shell.id);
    if (!state) return { reset: true };
    if (state.resetting) throw new Error("正在清空对话");
    state.resetting = true;
    try {
      if (state.busy) await this.abort(ownerId, shellId);
      // 若进程正在启动，等这次启动退出，避免它重新创建已清空的会话。
      await state.starting?.catch(() => {});
      const client = state.client;
      if (client?.running) {
        const response = await client.sendCommand({ type: "new_session" }, { timeoutMs: 15000 });
        if (!response.success || response.data?.cancelled) throw new Error(response.error || "无法清空对话");
        if (state.sessionFile) this.stopClient(state);
      }
      if (state.sessionFile) fs.rmSync(state.sessionFile, { force: true });
      state.rules.clear();
      state.busy = false;
      return { reset: true, state: this.publicState(state) };
    } finally {
      state.resetting = false;
    }
  }

  setMode(ownerId, shellId, mode) {
    const shell = this.ownedShell(ownerId, shellId);
    const state = this.state(shell.id, ownerId);
    state.mode = normalizeMode(mode);
    return { state: this.publicState(state) };
  }

  removeRule(ownerId, shellId, key) {
    const shell = this.ownedShell(ownerId, shellId);
    const state = this.state(shell.id, ownerId);
    state.rules.delete(String(key || ""));
    return { state: this.publicState(state) };
  }

  getState(ownerId, shellId) {
    const shell = this.ownedShell(ownerId, shellId);
    return { state: this.publicState(this.state(shell.id, ownerId)) };
  }

  /** 审批结果：action = run | always | reject；run / always 可带用户改过的 command，reject 可带 note。 */
  decideApproval(ownerId, shellId, approvalId, decision = {}) {
    const shell = this.ownedShell(ownerId, shellId);
    const state = this.states.get(shell.id);
    const approval = state && state.approvals.get(String(approvalId || ""));
    if (!approval) return { accepted: false };
    const action = ["run", "always", "reject"].includes(decision.action) ? decision.action : "reject";
    const command = typeof decision.command === "string" ? decision.command.replace(/\r\n?/g, "\n").trim() : "";
    const note = typeof decision.note === "string" ? decision.note.trim().slice(0, 2000) : "";
    if (action !== "reject" && command.length > 64 * 1024) throw new Error("命令过长");
    state.approvals.delete(approval.id);
    approval.resolve({ action, command: command || approval.payload.command, note });
    this.send(state.ownerId, "ssh:aiApprovalDone", { shellId: state.shellId, id: approval.id, action });
    return { accepted: true };
  }

  cancelApprovals(state) {
    for (const approval of [...state.approvals.values()]) {
      state.approvals.delete(approval.id);
      approval.resolve({ action: "reject", note: "", cancelled: true });
      this.send(state.ownerId, "ssh:aiApprovalDone", { shellId: state.shellId, id: approval.id, action: "cancelled" });
    }
  }

  requestApproval(state, payload, signal) {
    const id = crypto.randomBytes(8).toString("hex");
    return new Promise((resolve) => {
      const approval = { id, payload: { ...payload, id, shellId: state.shellId }, resolve };
      state.approvals.set(id, approval);
      const onAbort = () => {
        if (!state.approvals.has(id)) return;
        state.approvals.delete(id);
        this.send(state.ownerId, "ssh:aiApprovalDone", { shellId: state.shellId, id, action: "cancelled" });
        resolve({ action: "reject", note: "", cancelled: true });
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      state.controller.signal.addEventListener("abort", onAbort, { once: true });
      this.send(state.ownerId, "ssh:aiApproval", approval.payload);
    });
  }

  // -------------------------------------------------------------------------
  // RPC 事件 → 渲染层
  // -------------------------------------------------------------------------

  onRpcEvent(state, client, message) {
    if (state.client !== client) return;
    if (!message || typeof message !== "object") return;
    switch (message.type) {
      case "message_update": {
        const event = message.assistantMessageEvent;
        if (event && event.type === "text_delta" && typeof event.delta === "string") {
          state.text += event.delta;
          this.emit(state, { type: "delta", delta: event.delta });
        } else if (event && event.type === "thinking_delta") {
          this.emit(state, { type: "thinking" });
        }
        break;
      }
      case "message_end": {
        const msg = message.message;
        if (!msg || msg.role !== "assistant") break;
        if (msg.errorMessage && msg.stopReason !== "aborted") this.emit(state, { type: "error", error: msg.errorMessage });
        this.emit(state, { type: "message_end", text: extractText(msg), aborted: msg.stopReason === "aborted" });
        state.text = "";
        break;
      }
      case "tool_execution_start":
        this.emit(state, { type: "tool_start", toolCallId: message.toolCallId, toolName: message.toolName, args: message.args || {} });
        break;
      case "tool_execution_end":
        this.emit(state, toolEndEvent(message));
        break;
      case "agent_end":
        if (state.busy) {
          state.busy = false;
          this.cancelApprovals(state);
          this.emit(state, { type: "busy", busy: false });
        }
        break;
      default:
        break;
    }
  }

  // -------------------------------------------------------------------------
  // 工具桥
  // -------------------------------------------------------------------------

  async handleBridge(route, body, signal) {
    const shellId = this.byKey.get(String(body && body.session || ""));
    const state = shellId && this.states.get(shellId);
    const shell = shellId && this.getShell(shellId);
    if (!state || !shell) throw new Error("终端已关闭");
    if (route === "/read") {
      return {
        ok: true,
        text: shell.recentText(Number(body.maxChars) || 4000),
        cwd: shell.cwd,
        busy: shell.busy(),
        integration: shell.integration,
      };
    }
    return this.runTool(state, shell, body, signal);
  }

  async runTool(state, shell, body, signal) {
    const command = typeof body.command === "string" ? body.command.replace(/\r\n?/g, "\n").trim() : "";
    if (!command) throw new Error("命令不能为空");
    if (command.length > 64 * 1024) throw new Error("命令过长");
    const purpose = typeof body.purpose === "string" ? body.purpose.trim().slice(0, 300) : "";
    const toolCallId = typeof body.toolCallId === "string" ? body.toolCallId.slice(0, 200) : "";
    const timeoutSeconds = Math.max(1, Math.min(1800, Number(body.timeoutSeconds) || DEFAULT_COMMAND_TIMEOUT_SECONDS));
    const classification = classifyCommand(command);
    if (classification.interactive) {
      return { ok: true, status: "interactive", message: `该命令需要交互或不会自行结束，未执行。${classification.interactive}` };
    }
    const busy = shell.busy();
    if (busy) return { ok: true, status: "busy", message: `终端暂时不能执行命令：${busy}。可以先用 terminal_read 查看终端在做什么。` };

    const input = { tool: "SSH", command, classification, intent: state.userGoal };
    const review = state.mode === "readonly" && !reviewer.fullAccess ? assess(input) : await reviewer.review(input);
    if (signal?.aborted || state.controller.signal.aborted) return { ok: true, status: "cancelled", message: "已取消" };
    const verdict = review.fullAccess ? { action: "allow" } : decide(state.mode, classification, state.rules);
    if (verdict.action === "deny") {
      reviewer.record(review, "denied");
      return { ok: true, status: "denied", message: `${verdict.reason}（${classification.reasons.join("；") || classification.level}）。如需执行，请用户切换权限模式或自己在终端里执行。` };
    }
    let finalCommand = command;
    let approvedBy = "auto";
    if (verdict.action === "ask" || review.ask) {
      const decision = await this.requestApproval(state, {
        toolCallId,
        command,
        purpose,
        level: classification.level,
        sensitive: classification.sensitive,
        reasons: classification.reasons,
        ruleKeys: classification.level === "write" && !review.ask ? classification.keys : [],
        reason: review.reason + " · " + verdict.reason,
        mode: state.mode,
      }, signal);
      if (decision.cancelled || decision.action === "reject") reviewer.record(review, decision.cancelled ? "cancelled" : "rejected");
      if (decision.cancelled) return { ok: true, status: "cancelled", message: "命令审批已取消（用户停止了 AI 或终端已关闭）" };
      if (decision.action === "reject") {
        return { ok: true, status: "rejected", message: decision.note ? `用户拒绝执行该命令，并说明：${decision.note}` : "用户拒绝执行该命令。不要换个写法绕过，先询问用户想怎么做。" };
      }
      if (!review.ask && decision.action === "always" && (!decision.command || decision.command === command))
        for (const key of classification.keys) state.rules.add(key);
      finalCommand = decision.command || command;
      approvedBy = finalCommand === command ? "user" : "edited";
    }
    if (signal?.aborted || state.controller.signal.aborted) return { ok: true, status: "cancelled", message: "已取消" };
    const finalReview = finalCommand === command ? review : assess({ tool: "SSH", command: finalCommand, intent: state.userGoal });
    const updated = review.fullAccess ? { action: reviewer.fullAccess ? "allow" : "deny" }
      : decide(state.mode, classifyCommand(finalCommand), state.rules);
    if (updated.action === "deny" || (approvedBy === "auto" && updated.action === "ask")) {
      reviewer.record(finalReview, "denied");
      return { ok: true, status: "denied", message: "当前权限不允许执行该命令" };
    }
    const audit = reviewer.record(finalReview, approvedBy === "user" ? "approved" : approvedBy);
    this.emit(state, { type: "command_start", toolCallId, command: finalCommand, approvedBy, review: audit });
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal?.addEventListener("abort", abort, { once: true });
    state.controller.signal.addEventListener("abort", abort, { once: true });
    let result;
    try {
      result = await shell.runCommand(finalCommand, { timeoutMs: timeoutSeconds * 1000, signal: controller.signal });
    } catch (error) {
      return { ok: true, status: "busy", message: errorText(error) };
    } finally {
      signal?.removeEventListener("abort", abort);
      state.controller.signal.removeEventListener("abort", abort);
    }
    if (result.reason === "start-failed" || result.reason === "disconnected") {
      return { ok: true, status: result.reason, message: result.reason === "disconnected"
        ? "SSH 连接已断开，远程命令结果未知，请先核实后再操作。" : "命令启动失败：" + result.error };
    }
    const output = result.output.length > MAX_RESULT_CHARS ? `[前部输出已截断，仅保留最后 ${MAX_RESULT_CHARS} 个字符]\n${result.output.slice(-MAX_RESULT_CHARS)}` : result.output;
    return {
      ok: true,
      status: "done",
      command: finalCommand,
      review: audit,
      edited: approvedBy === "edited",
      approvedBy,
      output,
      exitCode: result.exitCode,
      timedOut: result.timedOut,
      cancelled: result.cancelled,
      tracked: result.tracked,
      durationMs: result.durationMs,
      cwd: result.cwd,
    };
  }

  // -------------------------------------------------------------------------
  // 生命周期
  // -------------------------------------------------------------------------

  stopClient(state) {
    const client = state.client;
    state.client = null;
    if (!client?.running) return;
    const file = state.sessionFile;
    if (file) {
      const exit = new Promise((resolve) => client.once("exit", resolve)).then(() => this.stopping.delete(file));
      this.stopping.set(file, exit);
    }
    client.stop();
  }

  shellClosed(shellId) {
    const state = this.states.get(shellId);
    if (!state) return;
    state.controller.abort();
    this.cancelApprovals(state);
    this.states.delete(shellId);
    this.byKey.delete(state.key);
    this.stopClient(state);
  }

  async shutdown() {
    for (const shellId of [...this.states.keys()]) this.shellClosed(shellId);
    await this.bridge.close();
  }
}

module.exports = { SshAssistant, SYSTEM_PROMPT, TOOL_NAMES, parseModelKey };
