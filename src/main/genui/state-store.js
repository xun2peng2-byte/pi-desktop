"use strict";

// 智能界面的视图状态：用户在回答里的界面上做了什么（选中的页签、滑块的值……）。
// 按会话文件分别落盘，用于三件事：
//   1. 重新打开会话时把界面恢复到用户离开时的状态；
//   2. 下一轮开始前，把用户改动过且模型还没看到的状态交给模型（genui_state_snapshots）；
//   3. 同样在下一轮开始前，把桌面端发现、模型还没看到的界面问题交给模型（genui_diagnostics）。
// 键是编译器从 useState 变量名得到的语义键；值只接受纯 JSON。

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
// 一条问题的单行写法：界面状态条的详情、「让模型修复」消息与隐藏上下文共用。
const { formatProblem } = require("../../renderer/genui-problems");

const MAX_STATE_BYTES = 16 * 1024;
const MAX_VIEWS_PER_SESSION = 200;
const MAX_CONTEXT_CHARS = 8000;
const KEY_PATTERN = /^[\w:.-]{1,160}$/;
const REASONS = new Set(["initial", "shape", "event"]);
const MAX_PROBLEMS = 20;
const MAX_DELIVERED_PROBLEMS = 100;
const SEVERITIES = new Set(["error", "warning"]);

function sessionId(sessionFile) {
  return crypto.createHash("sha1").update(String(sessionFile)).digest("hex").slice(0, 24);
}

function isPlainObject(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** 只收纯 JSON 对象；函数、循环引用、超大内容一律拒绝。返回规范化后的副本。 */
function normalizeState(state) {
  if (!isPlainObject(state)) throw new Error("state 必须是对象");
  let json;
  try {
    json = JSON.stringify(state);
  } catch {
    throw new Error("state 不能序列化为 JSON");
  }
  if (Buffer.byteLength(json, "utf8") > MAX_STATE_BYTES) throw new Error("state 过大");
  return JSON.parse(json);
}

/** 渲染层报来的问题只留已知字段并限长：它们会原样写进下一轮的上下文。 */
function normalizeProblems(problems) {
  if (!Array.isArray(problems)) return [];
  const out = [];
  for (const p of problems) {
    if (!isPlainObject(p) || typeof p.message !== "string" || !p.message.trim()) continue;
    const item = { severity: SEVERITIES.has(p.severity) ? p.severity : "warning", message: p.message.trim().slice(0, 300) };
    if (Number.isInteger(p.line) && p.line > 0) item.line = Math.min(p.line, 1e6);
    if (typeof p.snippet === "string" && p.snippet.trim()) item.snippet = p.snippet.trim().slice(0, 80);
    out.push(item);
    if (out.length >= MAX_PROBLEMS) break;
  }
  return out;
}

const problemKey = (p) => `${p.line || 0}|${p.snippet || ""}|${p.message}`;

function emptyView(now) {
  return { initial: {}, state: {}, createdAt: now, updatedAt: 0, changeSeq: 0, deliveredSeq: 0 };
}

function same(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** 与初值不同的键：模型下一轮最关心的就是这些。 */
function changedKeys(view) {
  const initial = view.initial || {};
  return Object.keys(view.state || {}).filter((key) => !(key in initial) || !same(initial[key], view.state[key]));
}

class GenuiStateStore {
  constructor({ root }) {
    this.root = root;
    this.cache = new Map();
  }

  fileFor(sessionFile) {
    return path.join(this.root, `${sessionId(sessionFile)}.json`);
  }

  load(sessionFile) {
    const file = this.fileFor(sessionFile);
    if (this.cache.has(file)) return this.cache.get(file);
    let data = null;
    try {
      data = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
      data = null;
    }
    if (!isPlainObject(data) || !isPlainObject(data.views)) data = { version: 1, sessionFile: String(sessionFile), views: {} };
    if (!Number.isInteger(data.seq)) data.seq = 0;
    this.cache.set(file, data);
    return data;
  }

  write(sessionFile, data) {
    const file = this.fileFor(sessionFile);
    fs.mkdirSync(this.root, { recursive: true });
    const temp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(data));
    fs.renameSync(temp, file);
    this.cache.set(file, data);
  }

  /** 渲染层恢复界面用：每个界面的最新状态与源码指纹（时间戳对不上时按指纹匹配）。 */
  list(sessionFile) {
    if (!sessionFile) return {};
    const out = {};
    for (const [key, view] of Object.entries(this.load(sessionFile).views)) out[key] = { state: view.state, hash: view.hash || "" };
    return out;
  }

  /**
   * 记录一次状态上报。initial / shape 只补全基线（首次渲染、流式中新出现的键），
   * event 才代表用户操作；与基线不同即视为「用户改动过」。
   */
  save(sessionFile, { key, hash = "", label = "", state, reason = "event" } = {}) {
    if (!sessionFile) throw new Error("缺少会话文件");
    if (typeof key !== "string" || !KEY_PATTERN.test(key)) throw new Error("界面键无效");
    if (!REASONS.has(reason)) throw new Error("reason 无效");
    const next = normalizeState(state);
    const data = this.load(sessionFile);
    const now = Date.now();
    const view = data.views[key] || emptyView(now);
    const before = JSON.stringify(view);
    for (const name of Object.keys(next)) {
      if (!(name in view.initial)) view.initial[name] = reason === "event" && name in view.state ? view.state[name] : next[name];
    }
    // 用递增序号而不是时间戳判断「送达之后又变过」：同一毫秒内的改动也不会漏掉
    if (reason === "event" && !same(view.state, next)) {
      view.updatedAt = now;
      view.changeSeq = ++data.seq;
    }
    view.state = next;
    if (typeof hash === "string" && hash) view.hash = hash.slice(0, 64);
    if (typeof label === "string" && label.trim()) view.label = label.trim().slice(0, 80);
    data.views[key] = view;
    const modified = changedKeys(view).length > 0;
    if (JSON.stringify(view) !== before) this.commit(sessionFile, data);
    return { modified };
  }

  /** 超出每会话上限时先淘汰最久没动过的界面，再落盘。 */
  commit(sessionFile, data) {
    const keys = Object.keys(data.views);
    if (keys.length > MAX_VIEWS_PER_SESSION) {
      keys.sort((a, b) => (data.views[a].updatedAt || data.views[a].createdAt || 0) - (data.views[b].updatedAt || data.views[b].createdAt || 0));
      for (const old of keys.slice(0, keys.length - MAX_VIEWS_PER_SESSION)) delete data.views[old];
    }
    this.write(sessionFile, data);
  }

  /**
   * 记录一个界面当前的问题清单（整份替换）。delivered=true 表示这些问题已经由用户点「让模型修复」
   * 直接发给了模型，下一轮的隐藏上下文不必重复。同一条问题只送达一次。
   */
  reportProblems(sessionFile, { key, label = "", problems, delivered = false } = {}) {
    if (!sessionFile) throw new Error("缺少会话文件");
    if (typeof key !== "string" || !KEY_PATTERN.test(key)) throw new Error("界面键无效");
    const list = normalizeProblems(problems);
    const data = this.load(sessionFile);
    if (!data.views[key] && !list.length) return { pending: 0 }; // 没有问题的新界面不必建档
    const view = data.views[key] || emptyView(Date.now());
    const before = JSON.stringify(view);
    const seen = new Set(view.deliveredProblems || []);
    if (delivered) for (const p of list) seen.add(problemKey(p));
    view.problems = list;
    view.deliveredProblems = [...seen].slice(-MAX_DELIVERED_PROBLEMS);
    if (typeof label === "string" && label.trim()) view.label = label.trim().slice(0, 80);
    data.views[key] = view;
    if (JSON.stringify(view) !== before) this.commit(sessionFile, data);
    return { pending: list.filter((p) => !seen.has(problemKey(p))).length };
  }

  /** 取出还没交给模型的界面问题，并标记为已送达。 */
  takeProblems(sessionFile) {
    if (!sessionFile) return [];
    const data = this.load(sessionFile);
    const out = [];
    for (const [key, view] of Object.entries(data.views)) {
      if (!Array.isArray(view.problems) || !view.problems.length) continue;
      const seen = new Set(view.deliveredProblems || []);
      const pending = view.problems.filter((p) => !seen.has(problemKey(p)));
      if (!pending.length) continue;
      for (const p of pending) seen.add(problemKey(p));
      view.deliveredProblems = [...seen].slice(-MAX_DELIVERED_PROBLEMS);
      out.push({ key, label: view.label || "", problems: pending });
    }
    if (out.length) this.write(sessionFile, data);
    return out;
  }

  /** 取出用户改动过、且在上次交给模型之后又变化过的界面，并标记为已送达。 */
  takeChanges(sessionFile) {
    if (!sessionFile) return [];
    const data = this.load(sessionFile);
    const out = [];
    let dirty = false;
    for (const [key, view] of Object.entries(data.views)) {
      if (!view.changeSeq || view.changeSeq <= (view.deliveredSeq || 0)) continue;
      const changed = changedKeys(view);
      view.deliveredSeq = view.changeSeq;
      dirty = true;
      if (changed.length) out.push({ key, label: view.label || "", state: view.state, changed });
    }
    if (dirty) this.write(sessionFile, data);
    return out;
  }

  remove(sessionFile) {
    const file = this.fileFor(sessionFile);
    this.cache.delete(file);
    fs.rmSync(file, { force: true });
  }
}

/** 给模型的隐藏上下文：只写用户改过的界面，键名就是模型自己声明的 useState 变量名。 */
function changesToContext(changes) {
  if (!Array.isArray(changes) || !changes.length) return "";
  const lines = [];
  let size = 0;
  for (const item of changes) {
    const name = item.label ? `「${item.label}」` : `界面 ${item.key}`;
    const line = `- ${name}：${JSON.stringify(item.state)}（用户改动：${item.changed.join("、")}）`;
    if (size + line.length > MAX_CONTEXT_CHARS) {
      lines.push("- ……其余界面状态过长，已省略");
      break;
    }
    lines.push(line);
    size += line.length;
  }
  return [
    "genui_state_snapshots：用户在你之前回答里生成的智能界面（```dil）上做了操作，下面是这些界面的当前状态。",
    "键是你在 {@body} 中声明的 useState 变量名。把它们当作用户此刻看到的事实来回答，不要让用户复述自己调过什么：",
    ...lines,
  ].join("\n");
}

/** 给模型的隐藏上下文：桌面端运行界面时发现、模型还没看到的问题。 */
function problemsToContext(items) {
  if (!Array.isArray(items) || !items.length) return "";
  const lines = [];
  let size = 0;
  for (const item of items) {
    const block = [`- ${item.label ? `「${item.label}」` : `界面 ${item.key}`}`, ...item.problems.map((p) => `  - ${formatProblem(p)}`)];
    const length = block.join("\n").length;
    if (size + length > MAX_CONTEXT_CHARS) {
      lines.push("- ……其余界面问题过长，已省略");
      break;
    }
    lines.push(...block);
    size += length;
  }
  return [
    "genui_diagnostics：你之前回答里的智能界面（```dil）在桌面端运行时出了问题，用户看到的界面缺了内容或报了错。行号是该 ```dil 块内的行：",
    ...lines,
    "如果本轮请求与这些界面有关（包括用户要求修复），按诊断修正并给出完整的新 ```dil 块；无关时不必主动提起。",
  ].join("\n");
}

module.exports = {
  GenuiStateStore,
  changesToContext,
  problemsToContext,
  formatProblem,
  normalizeState,
  normalizeProblems,
  MAX_STATE_BYTES,
  MAX_VIEWS_PER_SESSION,
};
