"use strict";

// pi 扩展里的 artifact 工具经这个本机 HTTP 桥把内容交给主进程落盘：
// 存储只由主进程管理（WSL 内核下扩展看到的路径与桌面不同），写完立即通知渲染层刷新。

const crypto = require("node:crypto");
const http = require("node:http");
const { changesToContext } = require("./genui/state-store");

// 内容上限 2MB，JSON 转义后会略大一些。
const BODY_LIMIT = 4 * 1024 * 1024;
// 回给模型的 read 结果上限：太长时截断并提示用 update 精确修改。
const READ_LIMIT = 200 * 1024;

function readJson(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    request.on("data", (chunk) => {
      size += chunk.length;
      if (size > BODY_LIMIT) {
        reject(new Error("Artifact 请求体过大"));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => {
      try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {}); } catch { reject(new Error("Artifact 请求不是有效 JSON")); }
    });
    request.on("error", reject);
  });
}

function sendJson(response, status, payload) {
  response.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(payload));
}

class ArtifactBridge {
  constructor({ store, planModes = null, genuiStates = null, mapAgentPath = (value) => value, onChange = () => {}, onPlanChange = () => {} } = {}) {
    this.store = store;
    this.genuiStates = genuiStates;
    this.planModes = planModes;
    this.onPlanChange = onPlanChange;
    this.mapAgentPath = mapAgentPath;
    this.onChange = onChange;
    this.server = null;
    this.bridge = null;
    this.token = crypto.randomBytes(24).toString("hex");
  }

  isPlanSession(sessionFile) {
    return !!(this.planModes && sessionFile && this.planModes.isOn(this.mapAgentPath(sessionFile)));
  }

  environment() {
    return this.bridge ? { PI_DESKTOP_ARTIFACT_BRIDGE: this.bridge, PI_DESKTOP_ARTIFACT_TOKEN: this.token } : {};
  }

  /** 执行一次工具请求；返回值原样回给扩展。 */
  handle(body) {
    const action = body && body.action;
    if (action === "read") {
      const { artifact, version, content } = this.store.read(body.id);
      this.store.markAgentSeen(body.id);
      const truncated = Buffer.byteLength(content, "utf8") > READ_LIMIT;
      return { ok: true, action, artifact, version, content: truncated ? content.slice(0, READ_LIMIT) : content, truncated };
    }
    // 计划模式扩展读写本会话的计划模式开关（同一个按会话文件查询的本地桥顺带回答）
    if (action === "plan-state") {
      return { ok: true, action, plan: this.isPlanSession(body.sessionFile) };
    }
    if (action === "plan-set") {
      if (!this.planModes || !body.sessionFile) throw new Error("计划模式不可用");
      const sessionFile = this.mapAgentPath(body.sessionFile);
      const plan = this.planModes.set(sessionFile, body.on === true);
      this.onPlanChange({ sessionFile, on: plan });
      return { ok: true, action, plan };
    }
    // 新一轮开始前：用户在本会话的智能界面上改过、模型还没看到的状态（genui_state_snapshots）
    if (action === "genui-state") {
      const changes = this.genuiStates && body.sessionFile ? this.genuiStates.takeChanges(this.mapAgentPath(body.sessionFile)) : [];
      return { ok: true, action, count: changes.length, context: changesToContext(changes) };
    }
    // 新一轮开始前：本会话的 Artifact 里有哪些被用户直接改过（提醒模型先读再改）
    if (action === "user-edits") {
      return { ok: true, action, edits: this.store.takeUserEdits(this.mapAgentPath(body.sessionFile || "")) };
    }
    let result;
    if (action === "create") {
      result = this.store.create({
        title: body.title,
        type: body.type,
        content: body.content,
        outline: body.outline,
        lead: body.lead,
        cwd: this.mapAgentPath(body.cwd || ""),
        sessionFile: this.mapAgentPath(body.sessionFile || ""),
        toolCallId: body.toolCallId,
      });
    } else if (action === "fill") {
      result = this.store.fill({ id: body.id, section: body.section, content: body.content, toolCallId: body.toolCallId });
    } else if (action === "update") {
      result = this.store.update({ id: body.id, oldStr: body.old_str, newStr: body.new_str, title: body.title, toolCallId: body.toolCallId });
    } else if (action === "rewrite") {
      result = this.store.rewrite({ id: body.id, content: body.content, title: body.title, toolCallId: body.toolCallId });
    } else {
      throw new Error("action 只能是 create / fill / update / rewrite / read");
    }
    this.onChange({ id: result.artifact.id, version: result.version, action });
    return { ok: true, action, artifact: result.artifact, version: result.version };
  }

  async startBridge() {
    if (this.server) return this.bridge;
    this.server = http.createServer(async (request, response) => {
      if (request.method !== "POST" || request.url !== "/artifact" || request.headers.authorization !== `Bearer ${this.token}`) {
        sendJson(response, 404, { ok: false, error: "not found" });
        return;
      }
      try {
        sendJson(response, 200, this.handle(await readJson(request)));
      } catch (error) {
        sendJson(response, 400, { ok: false, error: String(error && error.message ? error.message : error) });
      }
    });
    await new Promise((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(0, "127.0.0.1", resolve);
    });
    this.bridge = `http://127.0.0.1:${this.server.address().port}`;
    return this.bridge;
  }

  async shutdown() {
    if (!this.server) return;
    const server = this.server;
    this.server = null;
    this.bridge = null;
    await new Promise((resolve) => server.close(resolve));
  }
}

module.exports = { ArtifactBridge, BODY_LIMIT, READ_LIMIT };
