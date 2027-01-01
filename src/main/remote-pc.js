"use strict";

// remote_pc 工具的执行层。Codex 和 Antigravity 经 DesktopTools 调用，Pi 经本机桥调用。
const { LocalBridge } = require("./local-bridge");
const { desktopPolicy } = require("./desktop-policy");
const { ACTIONS, MAX_MESSAGE_CHARS, DEFAULT_WAIT_SECONDS, MAX_WAIT_SECONDS } = require("./extensions/remote-pc-spec");

const MAX_REQUEST_BYTES = 128 * 1024;
const MAX_SESSIONS = 20;
const MAX_REPLY_CHARS = 30000;
const MS = 1000;

function compact(result) {
  const { reply } = result;
  if (!reply || reply.length <= MAX_REPLY_CHARS) return result;
  return { ...result, reply: "[前部内容已省略]\n" + reply.slice(-MAX_REPLY_CHARS) };
}

class RemotePc {
  constructor({ hosts, askSession, isPlan, isFullAccess }) {
    this.hosts = hosts;
    this.askSession = askSession;
    this.isPlan = isPlan;
    this.isFullAccess = isFullAccess;
    this.bridge = new LocalBridge({
      routes: ["/remote-pc"], limit: MAX_REQUEST_BYTES,
      envKeys: { url: "PI_DESKTOP_REMOTE_PC_BRIDGE", token: "PI_DESKTOP_REMOTE_PC_TOKEN" },
      handle: async (body, { signal }) => ({ ok: true, data: await this.handlePi(body, signal) }),
    });
  }

  environment() { return this.bridge.environment(); }
  startBridge() { return this.bridge.start(); }

  validate({ action, computer, project, session, message, timeoutSeconds }) {
    if (!ACTIONS.includes(action)) throw new Error("无效的操作");
    if (action === "list") return;
    this.hosts.find(computer);
    if (["wait", "abort"].includes(action) && !session) throw new Error("请提供会话标识 session");
    if (action === "wait" && timeoutSeconds != null && !(timeoutSeconds >= 1 && timeoutSeconds <= MAX_WAIT_SECONDS)) throw new Error("等待时间无效");
    if (action !== "send") return;
    if (!project === !session) throw new Error("请提供 project 或 session 其中一项");
    if (typeof message !== "string" || !message.trim() || message.length > MAX_MESSAGE_CHARS) throw new Error(`任务内容需为 1 到 ${MAX_MESSAGE_CHARS} 个字符`);
  }

  /** 完整展示将要发出的内容，用户不会批准看不到的部分。 */
  approval(args) {
    this.validate(args);
    const name = this.hosts.find(args.computer).name;
    return { method: "confirm", title: args.action === "send" ? `允许让「${name}」执行任务？` : `允许中止「${name}」上的任务？`,
      message: [args.project || args.session, args.message].filter(Boolean).join("\n\n") };
  }

  async handlePi({ args, sessionFile }, signal) {
    const check = () => desktopPolicy({ backend: "pi", plan: this.isPlan(sessionFile), fullAccess: this.isFullAccess() }).check("remote_pc", args);
    const ask = (form, cancel = signal) => {
      const reply = this.askSession(sessionFile, form, cancel);
      if (!reply) throw new Error("当前会话无法向用户确认，不能操控其他电脑");
      return reply;
    };
    if (check()) {
      const reply = await ask(this.approval(args));
      if (reply.confirmed !== true) throw new Error("用户未授权本次操作");
      check();
    }
    return this.run(args, { ask, signal });
  }

  async run(args, { ask, signal }) {
    this.validate(args);
    signal?.throwIfAborted();
    if (args.action === "list") return { computers: this.hosts.list() };
    const client = this.hosts.client(args.computer);
    const { session } = args;
    switch (args.action) {
      case "inspect": return session ? this.inspectSession(client, session) : this.inspect(client, args.project);
      case "send": return client.send(args);
      case "abort":
        await client.abort(session);
        return { session, status: "aborted" };
      default: {
        const timeoutMs = (args.timeoutSeconds ?? DEFAULT_WAIT_SECONDS) * MS;
        return { session, ...compact(await client.wait(session, { timeoutMs, ask, signal })) };
      }
    }
  }

  async inspect(client, project) {
    const { projects, sessions } = await client.index();
    return { projects, sessions: sessions.filter(item => !project || item.cwd === project).slice(0, MAX_SESSIONS)
      .map(({ file, cwd, title, backend, state, preview }) => ({ session: file, project: cwd, title, backend, state, preview })) };
  }

  async inspectSession(client, session) {
    const { running, questions, messages } = await client.status(session);
    if (questions.length) return { session, status: "waiting_for_user" };
    if (running) return { session, status: "running" };
    const { latestReply } = require("./remote-host-client");
    return { session, ...compact(latestReply(messages)) };
  }

  async shutdown() {
    this.hosts.shutdown();
    await this.bridge.close();
  }
}

module.exports = { RemotePc };
