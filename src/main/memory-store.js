"use strict";

const fs = require("node:fs/promises");
const path = require("node:path");
const { randomUUID } = require("node:crypto");

const MAX_ITEMS = 2000;
const MAX_TEXT = 1000;
const MAX_CONTEXT = 5000;
const MAX_FILE_BYTES = 6 * 1024 * 1024;
const SECRET = /-----BEGIN [\w ]*PRIVATE KEY-----|\b(?:sk-[a-zA-Z0-9_-]{16,}|gh[pousr]_[a-zA-Z0-9]{20,}|AKIA[A-Z0-9]{16})\b|\bBearer\s+[a-zA-Z0-9._~-]{16,}|(?:api[_ -]?key|password|passwd|token|secret|密码|密钥)\s*[:=：]\s*["']?[^\s"']{6,}/i;

function text(value, name, max) {
  if (typeof value !== "string" || !value.trim() || value.length > max || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(value)) throw new Error(`${name}需为 1–${max} 字符的文本`);
  return value.trim();
}

class MemoryStore {
  constructor({ file, excludedCwds = [] }) {
    this.file = file;
    this.revision = 0;
    this.excluded = new Set(excludedCwds.map((cwd) => this.key(cwd)));
    this._readCache = null;
  }

  key(value) {
    if (typeof value !== "string" || !value || value.length > 4096 || value.includes("\0")) throw new Error("记忆上下文路径无效");
    const resolved = path.resolve(value);
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
  }

  project(cwd) { return cwd && !this.excluded.has(this.key(cwd)) ? this.key(cwd) : ""; }

  async _readRaw() {
    try {
      const stat = await fs.stat(this.file);
      if (stat.size > MAX_FILE_BYTES) throw new Error("记忆文件超过大小上限");
      if (this._readCache && this._readCache.mtimeMs === stat.mtimeMs && this._readCache.size === stat.size) {
        return this._readCache.data;
      }
      const data = JSON.parse(await fs.readFile(this.file, "utf8"));
      if (data.version !== 1 || typeof data.enabled !== "boolean" || typeof data.autoSave !== "boolean" || !Array.isArray(data.items) || data.items.length > MAX_ITEMS || !Array.isArray(data.pausedSessions) || data.pausedSessions.length > 1000) throw new Error("记忆文件结构无效");
      const ids = new Set();
      for (const item of data.items) {
        if (!item || typeof item.id !== "string" || !/^[a-f0-9-]{36}$/.test(item.id) || ids.has(item.id) || !Number.isSafeInteger(item.revision) || item.revision < 1 || !["global", "project"].includes(item.scope) || typeof item.cwd !== "string" || item.cwd.length > 4096 || (item.scope === "project" ? !item.cwd : !!item.cwd) || !Number.isFinite(Date.parse(item.updatedAt)) || !["user", "agent"].includes(item.source)) throw new Error("记忆条目无效");
        text(item.title, "标题", 80); text(item.text, "记忆内容", MAX_TEXT);
        ids.add(item.id);
      }
      if (data.pausedSessions.some((file) => typeof file !== "string" || file.length > 4096)) throw new Error("记忆暂停列表无效");
      this._readCache = { mtimeMs: stat.mtimeMs, size: stat.size, data };
      return data;
    } catch (error) {
      if (error.code === "ENOENT") {
        this._readCache = null;
        return { version: 1, enabled: false, autoSave: true, items: [], pausedSessions: [] };
      }
      this._readCache = null;
      throw new Error(`记忆文件无法读取，已停止使用且不会覆盖原文件：${error.message}`);
    }
  }

  async read() {
    return structuredClone(await this._readRaw());
  }

  async write(data) {
    const content = JSON.stringify(data, null, 2);
    if (Buffer.byteLength(content) > MAX_FILE_BYTES) throw new Error("记忆文件已满，请删除不再需要的条目");
    await fs.mkdir(path.dirname(this.file), { recursive: true });
    const tmp = this.file + "." + randomUUID() + ".tmp";
    try {
      await fs.writeFile(tmp, content, { flag: "wx", mode: 0o600 });
      await fs.rename(tmp, this.file);
      this.revision++;
      this._readCache = null;
    } finally { await fs.rm(tmp, { force: true }).catch(() => {}); }
  }

  visible(data, cwd) {
    const project = this.project(cwd);
    return data.items.filter((item) => item.scope === "global" || (project && item.cwd === project));
  }

  status(data, sessionFile) {
    const paused = !!sessionFile && data.pausedSessions.includes(this.key(sessionFile));
    return { enabled: data.enabled, autoSave: data.autoSave, history: data.history === true, vectors: data.vectors === true, paused, active: data.enabled && !paused };
  }

  async view({ cwd = "", sessionFile = "" } = {}) {
    const data = await this._readRaw();
    return { ...this.status(data, sessionFile), items: this.visible(data, cwd).map((item) => ({ ...item })), project: this.project(cwd), file: this.file };
  }

  async configure(patch, { sessionFile = "" } = {}) {
    if (!patch || typeof patch !== "object" || Array.isArray(patch) || Object.keys(patch).some((key) => !["enabled", "autoSave", "paused", "history", "vectors"].includes(key) || typeof patch[key] !== "boolean")) throw new Error("记忆设置无效");
    const data = await this.read();
    for (const key of ["enabled", "autoSave", "history", "vectors"]) if (key in patch) data[key] = patch[key];
    if ("paused" in patch) {
      const file = this.key(sessionFile);
      const paused = new Set(data.pausedSessions);
      if (patch.paused) paused.add(file); else paused.delete(file);
      if (paused.size > 1000) throw new Error("暂停会话数量已达上限");
      data.pausedSessions = [...paused];
    }
    await this.write(data);
  }

  async context(ctx, recall) {
    const revision = this.revision;
    const data = await this._readRaw();
    const status = this.status(data, ctx.sessionFile);
    if (!status.active) return { ...status, items: [], omitted: 0 };
    const visible = this.visible(data, ctx.cwd);
    const history = recall ? await recall.history(this, data, ctx) : [];
    const candidates = recall ? await recall.search([...visible, ...history], ctx.query, data.vectors, ctx.requireMatch)
      : require("./memory-recall").rank(visible, ctx.query, data.vectors, ctx.requireMatch);
    const items = [];
    let size = 0;
    for (const item of candidates) {
      const value = { id: item.id, revision: item.revision, scope: item.scope, source: item.source, title: item.title, text: item.text };
      const length = JSON.stringify(value).length;
      if (size + length > MAX_CONTEXT) continue;
      items.push(value); size += length;
    }
    if (revision !== this.revision) return { active: false, items: [], omitted: 0 };
    return { ...status, items, omitted: visible.length + history.length - items.length };
  }

  async mutate(action, payload, ctx, agent = false) {
    const data = await this.read();
    const status = this.status(data, ctx.sessionFile);
    if (agent && !status.active) throw new Error("跨会话记忆已关闭或此会话已暂停记忆");
    if (agent && action === "save" && !status.autoSave && payload.explicit !== true) throw new Error("自动记忆已关闭，只有用户明确要求记住时才能保存");
    const visible = this.visible(data, ctx.cwd);
    if (action === "clear") {
      if (agent) throw new Error("清空记忆仅能在设置中操作");
      const ids = new Set(visible.map((item) => item.id));
      data.items = data.items.filter((item) => !ids.has(item.id));
      await this.write(data);
      return { deleted: ids.size };
    }
    const existing = payload.id ? visible.find((item) => item.id === payload.id) : null;
    if (payload.id && !existing) throw new Error("记忆不存在或不属于当前项目");
    if (existing && payload.revision !== existing.revision) throw new Error("记忆已被修改，请先刷新或 list 后再操作");
    if (action === "delete") {
      if (!existing) throw new Error("删除记忆需要 id 和 revision");
      data.items = data.items.filter((item) => item.id !== existing.id);
      await this.write(data);
      return { deleted: existing.id };
    }
    if (action !== "save") throw new Error("记忆操作无效");
    const title = text(payload.title, "标题", 80);
    const content = text(payload.text, "记忆内容", MAX_TEXT);
    if (SECRET.test(`${title}\n${content}`)) throw new Error("请勿保存密码、令牌、API Key 或私钥");
    const scope = existing ? existing.scope : payload.scope;
    if (!["global", "project"].includes(scope)) throw new Error("记忆范围需为 global 或 project");
    const cwd = scope === "project" ? this.project(ctx.cwd) : "";
    if (scope === "project" && !cwd) throw new Error("无项目会话只能保存全局记忆");
    if (visible.some((item) => item.id !== existing?.id && item.scope === scope && item.title.normalize("NFKC").toLowerCase() === title.normalize("NFKC").toLowerCase())) throw new Error("同范围已有该主题，请先 list 获取 id 和 revision 后更新");
    if (!existing && data.items.length >= MAX_ITEMS) throw new Error(`记忆已达 ${MAX_ITEMS} 条上限，请先清理`);
    const item = { id: existing?.id || randomUUID(), scope, cwd, title, text: content, revision: (existing?.revision || 0) + 1, updatedAt: new Date().toISOString(), source: agent ? "agent" : "user" };
    if (existing) data.items[data.items.indexOf(existing)] = item; else data.items.push(item);
    await this.write(data);
    return { item };
  }
}

module.exports = { MemoryStore, SECRET, MAX_ITEMS, MAX_TEXT, MAX_CONTEXT, MAX_FILE_BYTES };
