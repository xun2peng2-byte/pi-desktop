"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { errorText } = require("./error-text");

const MAX_SESSIONS = 500;

/**
 * 哪些会话开着计划模式（按会话文件记录，重启后保持）。
 * 会话里的计划模式扩展在每次发消息前经 Artifact 桥来查这里。
 */
class PlanModeStore {
  constructor({ file }) {
    if (!file) throw new Error("PlanModeStore 需要存储文件");
    this.file = file;
    this.sessions = new Set();
    try {
      const data = JSON.parse(fs.readFileSync(file, "utf8"));
      for (const item of Array.isArray(data.sessions) ? data.sessions : []) {
        if (typeof item === "string" && item) this.sessions.add(item);
      }
    } catch {
      // 首次运行或文件损坏：从空开始
    }
  }

  isOn(sessionFile) {
    return typeof sessionFile === "string" && this.sessions.has(sessionFile);
  }

  set(sessionFile, on) {
    if (typeof sessionFile !== "string" || !sessionFile) throw new Error("需要会话文件");
    this.sessions.delete(sessionFile);
    if (on) this.sessions.add(sessionFile);
    while (this.sessions.size > MAX_SESSIONS) this.sessions.delete(this.sessions.values().next().value);
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ sessions: [...this.sessions] }, null, 2));
    fs.renameSync(tmp, this.file);
    return this.isOn(sessionFile);
  }
}

function registerPlanModeIpc({ ipcMain, store, onChange = () => {} }) {
  ipcMain.handle("planMode:get", (_event, { sessionFile } = {}) => ({ ok: true, on: store.isOn(sessionFile) }));
  ipcMain.handle("planMode:set", (_event, { sessionFile, on } = {}) => {
    try {
      const result = store.set(sessionFile, on === true);
      onChange({ sessionFile, on: result });
      return { ok: true, on: result };
    } catch (error) {
      return { ok: false, error: errorText(error) };
    }
  });
}

module.exports = { MAX_SESSIONS, PlanModeStore, registerPlanModeIpc };
