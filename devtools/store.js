"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { atomicWrite } = require("./workspace");

class EvidenceStore {
  constructor(directory) {
    this.directory = directory;
    fs.mkdirSync(directory, { recursive: true });
    this.db = new DatabaseSync(path.join(directory, "evidence.sqlite"));
    this.db.exec("CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, updated TEXT NOT NULL, data TEXT NOT NULL)");
    this.db.exec("CREATE TABLE IF NOT EXISTS profiles (sha256 TEXT PRIMARY KEY, data TEXT NOT NULL)");
    // A prior process cannot have a live lease after restart. Never auto-resume writes.
    for (const run of this.list()) {
      if (["planning", "running", "awaiting_approval", "cancelling"].includes(run.state)) {
        this.save({ ...this.get(run.id), state: "interrupted", error: "应用已退出；需新建任务并重新批准", finishedAt: Date.now() });
      }
    }
  }
  runDir(id) {
    if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error("无效任务标识");
    const dir = path.join(this.directory, "runs", id);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }
  save(run) {
    atomicWrite(path.join(this.runDir(run.id), "run.json"), JSON.stringify(run, null, 2));
    const metadata = { id: run.id, state: run.state, mode: run.mode, prompt: run.prompt, startedAt: run.startedAt, finishedAt: run.finishedAt };
    this.db.prepare("INSERT OR REPLACE INTO runs VALUES (?, ?, ?)").run(run.id, new Date().toISOString(), JSON.stringify(metadata));
  }
  list() { return this.db.prepare("SELECT data FROM runs ORDER BY updated DESC LIMIT 50").all().map((r) => JSON.parse(r.data)); }
  get(id) {
    if (!this.db.prepare("SELECT id FROM runs WHERE id = ?").get(id)) return null;
    return JSON.parse(fs.readFileSync(path.join(this.runDir(id), "run.json"), "utf8"));
  }
  profile(value) { this.db.prepare("INSERT OR REPLACE INTO profiles VALUES (?, ?)").run(value.sha256, JSON.stringify(value)); }
  profiles() { return this.db.prepare("SELECT data FROM profiles ORDER BY rowid DESC LIMIT 50").all().map((r) => JSON.parse(r.data)); }
  close() { this.db.close(); }
}

module.exports = { EvidenceStore };
