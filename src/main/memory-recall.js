"use strict";

const { Worker, isMainThread, parentPort } = require("node:worker_threads");
const fs = require("node:fs/promises");

function tokens(text) {
  const terms = new Set();
  for (const match of String(text || "").normalize("NFKC").toLowerCase().matchAll(/\p{Script=Han}+|[\p{L}\p{N}_-]+/gu)) {
    const word = match[0];
    if (/^\p{Script=Han}/u.test(word)) {
      for (let i = 0; i + 1 < word.length && terms.size < 500; i++) terms.add(word.slice(i, i + 2));
      if (word.length === 1) terms.add(word);
    } else if (word.length > 1) terms.add(word.slice(0, 64));
    if (terms.size > 500) break;
  }
  return [...terms];
}

function rank(items, query, vectors, requireMatch = false) {
  const terms = tokens(query).slice(0, 40);
  const documents = terms.length ? items.map(item => tokens(item.title + " " + item.text)) : [];
  const scores = items.map(() => 0);
  if (terms.length && items.length) {
    let db;
    try {
      const { DatabaseSync } = require("node:sqlite");
      db = new DatabaseSync(":memory:");
      db.exec("CREATE VIRTUAL TABLE docs USING fts5(title, body)");
      const add = db.prepare("INSERT INTO docs(rowid, title, body) VALUES (?, ?, ?)");
      db.exec("BEGIN");
      items.forEach((item, i) => add.run(i + 1, tokens(item.title).join(" "), documents[i].join(" ")));
      db.exec("COMMIT");
      const matches = db.prepare("SELECT rowid, bm25(docs, 3.0, 1.0) AS weight FROM docs WHERE docs MATCH ? ORDER BY weight")
        .all(terms.map(term => '"' + term + '"').join(" OR "));
      matches.forEach(({ rowid }, i) => { scores[rowid - 1] = 1 / (1 + i * 0.25); });
    } catch {
      // Older runtimes may omit SQLite or FTS5.
      documents.forEach((doc, i) => { scores[i] = terms.filter(word => doc.includes(word)).length / terms.length; });
    } finally { db?.close(); }
    if (vectors) {
      // Cosine similarity of sparse local term vectors. No model downloads or network calls.
      documents.forEach((doc, i) => {
        const intersection = terms.filter(term => doc.includes(term)).length;
        scores[i] += intersection / Math.sqrt(terms.length * Math.max(1, doc.length));
      });
    }
  }
  return items.map((item, i) => ({ item, score: scores[i] * (item.source === "history" ? 0.55 : 1) }))
    .filter(({ item, score }) => score > 0 || (!requireMatch && item.source !== "history" && (!terms.length || item.scope === "global")))
    .sort((a, b) => b.score - a.score || Number(b.item.scope === "project") - Number(a.item.scope === "project")
      || Date.parse(b.item.updatedAt) - Date.parse(a.item.updatedAt))
    .slice(0, 8).map(({ item }) => item);
}

async function summary(file) {
  const handle = await fs.open(file, "r");
  try {
    const stat = await handle.stat();
    const bytes = Buffer.alloc(Math.min(65536, stat.size));
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, stat.size - bytes.length);
    const lines = bytes.subarray(0, bytesRead).toString("utf8").split("\n").reverse();
    for (const line of lines) {
      let row;
      try { row = JSON.parse(line); } catch { continue; }
      const body = row?.type === "compaction" || row?.type === "branch_summary" ? row.summary
        : row?.type === "message" && row.message?.role === "assistant" ? row.message.content : "";
      const text = (Array.isArray(body) ? body.filter(p => p?.type === "text").map(p => p.text).join(" ") : String(body || "")).trim();
      if (text) return text.replace(/```[\s\S]*?```/g, "").slice(0, 450);
    }
    return "";
  } finally { await handle.close(); }
}

if (!isMainThread && require("node:worker_threads").workerData?.memoryRecall) {
  parentPort.on("message", ({ id, items, query, vectors, requireMatch }) => {
    try { parentPort.postMessage({ id, items: rank(items, query, vectors, requireMatch) }); }
    catch (error) { parentPort.postMessage({ id, error: error.message }); }
  });
}

class MemoryRecall {
  constructor(listSessions) {
    this.listSessions = listSessions;
    this.pending = new Map();
    this.sequence = 0;
    this.cache = new Map();
  }

  async history(store, data, ctx) {
    const project = store.project(ctx.cwd);
    if (!project || !this.listSessions || !data.history || !ctx.query) return [];
    const paused = new Set(data.pausedSessions);
    if (ctx.sessionFile) paused.add(store.key(ctx.sessionFile));
    const sessions = (await this.listSessions()).filter(s => s.cwd && store.project(s.cwd) === project && !paused.has(store.key(s.file))).slice(0, 32);
    const result = [];
    for (let i = 0; i < sessions.length; i += 4) {
      await Promise.all(sessions.slice(i, i + 4).map(async session => {
        let text = this.cache.get(session.file);
        if (!text || text.mtime !== session.mtime) {
          text = { mtime: session.mtime, summary: await summary(session.file).catch(() => "") };
          this.cache.set(session.file, text);
          if (this.cache.size > 96) this.cache.delete(this.cache.keys().next().value);
        }
        const title = String(session.title || "历史会话").slice(0, 80);
        if (!text.summary || require("./memory-store").SECRET.test(title + "\n" + text.summary)) return;
        result.push({ title, text: text.summary, source: "history", scope: "project", updatedAt: new Date(session.mtime).toISOString() });
      }));
    }
    return result;
  }

  search(items, query, vectors, requireMatch = false) {
    if (!items.length || !query) return Promise.resolve(rank(items, "", false, requireMatch));
    if (!this.worker) {
      const worker = new Worker(__filename, { workerData: { memoryRecall: true } });
      this.worker = worker;
      worker.on("message", data => this.pending.get(data.id)?.(data.items));
      worker.on("error", () => { if (worker === this.worker) this.stop(); });
      worker.unref();
    }
    return new Promise(resolve => {
      this.worker.ref();
      const id = ++this.sequence;
      const timer = setTimeout(() => this.pending.get(id)?.(), 1500);
      this.pending.set(id, result => {
        clearTimeout(timer);
        this.pending.delete(id);
        if (!this.pending.size) this.worker?.unref();
        resolve(result || (requireMatch ? [] : rank(items.filter(i => i.scope === "global"), "", false)));
      });
      this.worker.postMessage({ id, items, query: query.slice(0, 4096), vectors, requireMatch });
    });
  }

  stop() {
    const previous = this.worker;
    this.worker = null;
    for (const finish of this.pending.values()) finish();
    this.cache.clear();
    return previous?.terminate();
  }
}

module.exports = { MemoryRecall, rank, tokens };
