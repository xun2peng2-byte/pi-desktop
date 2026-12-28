"use strict";

// Artifacts：模型产出的独立成品（HTML 页面 / Markdown 文档 / SVG 图）。
// 存在 pi 数据目录下，按项目和会话记录来源；每次修改落一个新版本，旧版本保留可回看。
// 目录结构：<root>/<id>/meta.json + v<N>.<ext>（+ 画廊缩略图 thumb-v<N>.png）。

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const ArtifactDoc = require("../renderer/artifact-doc");

const TYPES = Object.freeze({
  html: { extension: ".html", label: "HTML" },
  markdown: { extension: ".md", label: "文档" },
  svg: { extension: ".svg", label: "SVG" },
  diagram: { extension: ".json", label: "图解" },
});
const MAX_CONTENT_BYTES = 2 * 1024 * 1024;
const MAX_TITLE_LENGTH = 120;
// 单个 Artifact 最多保留的版本数（文档逐节填写会产生较多版本）；更早的版本文件被清理。
const MAX_VERSIONS = 100;
const ID_RE = /^[a-f0-9]{12}$/;

function assertId(id) {
  if (typeof id !== "string" || !ID_RE.test(id)) throw new Error("Artifact id 无效");
  return id;
}

function cleanTitle(value) {
  const title = String(value == null ? "" : value).replace(/\s+/g, " ").trim();
  if (!title) throw new Error("Artifact 需要标题");
  return title.length > MAX_TITLE_LENGTH ? title.slice(0, MAX_TITLE_LENGTH) : title;
}

function assertType(type) {
  if (!Object.hasOwn(TYPES, type)) throw new Error(`Artifact 类型只支持 ${Object.keys(TYPES).join(" / ")}`);
  return type;
}

function assertContent(content, type) {
  if (typeof content !== "string" || !content.trim()) throw new Error("Artifact 内容不能为空");
  const bytes = Buffer.byteLength(content, "utf8");
  if (bytes > MAX_CONTENT_BYTES) throw new Error(`Artifact 内容超过 ${MAX_CONTENT_BYTES / 1024 / 1024}MB 上限`);
  if (type === "svg" && !/<svg[\s>]/i.test(content)) throw new Error("SVG Artifact 必须包含 <svg> 根元素");
  if (type === "diagram") require("./diagram").graphOf(JSON.parse(content));
  return bytes;
}

function occurrences(text, needle) {
  let count = 0;
  for (let index = text.indexOf(needle); index !== -1; index = text.indexOf(needle, index + needle.length)) count++;
  return count;
}

function writeAtomic(file, data) {
  const temp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(temp, data);
  fs.renameSync(temp, file);
}

class ArtifactStore {
  constructor({ root, now = () => Date.now(), randomId = () => crypto.randomBytes(6).toString("hex") } = {}) {
    if (!root) throw new Error("ArtifactStore 需要存储目录");
    this.root = root;
    this.now = now;
    this.randomId = randomId;
  }

  dir(id) {
    return path.join(this.root, assertId(id));
  }

  metaFile(id) {
    return path.join(this.dir(id), "meta.json");
  }

  contentFile(meta, version) {
    return path.join(this.dir(meta.id), `v${version}${TYPES[meta.type].extension}`);
  }

  thumbnailFile(id, version) {
    return path.join(this.dir(id), `thumb-v${version}.png`);
  }

  readMeta(id) {
    try {
      const meta = JSON.parse(fs.readFileSync(this.metaFile(id), "utf8"));
      return meta && meta.id === id && Object.hasOwn(TYPES, meta.type) && Array.isArray(meta.versions) && meta.versions.length ? meta : null;
    } catch (error) {
      if (error.code === "ENOENT" || error instanceof SyntaxError) return null;
      throw error;
    }
  }

  requireMeta(id) {
    const meta = this.readMeta(assertId(id));
    if (!meta) throw new Error(`Artifact ${id} 不存在或已被删除`);
    return meta;
  }

  summary(meta) {
    const latest = meta.versions[meta.versions.length - 1];
    return {
      id: meta.id,
      title: meta.title,
      type: meta.type,
      typeLabel: TYPES[meta.type].label,
      cwd: meta.cwd || "",
      sessionFile: meta.sessionFile || "",
      createdAt: meta.createdAt,
      updatedAt: meta.updatedAt,
      version: latest.version,
      versions: meta.versions.map((item) => ({
        version: item.version, createdAt: item.createdAt, bytes: item.bytes, action: item.action, author: item.author || "agent",
      })),
      pending: meta.type === "markdown" ? (meta.pending || []) : [],
    };
  }

  appendVersion(meta, content, { action, toolCallId, bytes, author = "agent" }) {
    const latest = meta.versions[meta.versions.length - 1];
    const version = latest ? latest.version + 1 : 1;
    const createdAt = this.now();
    writeAtomic(this.contentFile(meta, version), content);
    meta.versions.push({ version, createdAt, bytes, action, author, toolCallId: toolCallId || "" });
    meta.updatedAt = createdAt;
    // 模型自己写的版本它当然知道；用户的编辑要等模型下一次看到后才算「已读」。
    if (author === "agent") meta.agentSeenVersion = version;
    if (meta.type === "markdown") meta.pending = ArtifactDoc.pendingSections(content);
    while (meta.versions.length > MAX_VERSIONS) {
      const dropped = meta.versions.shift();
      fs.rmSync(this.contentFile(meta, dropped.version), { force: true });
      fs.rmSync(this.thumbnailFile(meta.id, dropped.version), { force: true });
    }
    writeAtomic(this.metaFile(meta.id), JSON.stringify(meta, null, 2));
    return { artifact: this.summary(meta), version, file: this.contentFile(meta, version) };
  }

  /** 文档可以只给大纲（outline）：先落一个带占位的骨架，之后逐节 fill。 */
  create({ title, type, content, outline, lead, cwd = "", sessionFile = "", toolCallId = "" } = {}) {
    if (type === "document") type = "markdown";
    if (type === "markdown" && Array.isArray(outline) && outline.length) content = ArtifactDoc.outlineDocument(cleanTitle(title), lead, outline);
    const meta = {
      id: "",
      title: cleanTitle(title),
      type: assertType(type),
      cwd: typeof cwd === "string" ? cwd : "",
      sessionFile: typeof sessionFile === "string" ? sessionFile : "",
      createdAt: this.now(),
      updatedAt: 0,
      versions: [],
    };
    const bytes = assertContent(content, meta.type);
    for (let attempt = 0; attempt < 8 && !meta.id; attempt++) {
      const id = assertId(this.randomId());
      if (!fs.existsSync(this.dir(id))) meta.id = id;
    }
    if (!meta.id) throw new Error("无法分配 Artifact id");
    fs.mkdirSync(this.dir(meta.id), { recursive: true });
    return this.appendVersion(meta, content, { action: "create", toolCallId, bytes });
  }

  /** 精确替换一处文本：old_str 必须在最新版本中恰好出现一次，避免模型改错位置。 */
  update({ id, oldStr, newStr = "", title, toolCallId = "" } = {}) {
    const meta = this.requireMeta(id);
    if (typeof oldStr !== "string" || !oldStr) throw new Error("update 需要非空的 old_str");
    if (typeof newStr !== "string") throw new Error("new_str 必须是字符串");
    const current = this.read(id).content;
    const count = occurrences(current, oldStr);
    if (count === 0) throw new Error("old_str 在当前版本中不存在，请先用 action=read 查看最新内容");
    if (count > 1) throw new Error(`old_str 在当前版本中出现了 ${count} 次，请带上更多上下文使其唯一`);
    const index = current.indexOf(oldStr);
    const content = current.slice(0, index) + newStr + current.slice(index + oldStr.length);
    const bytes = assertContent(content, meta.type);
    if (title != null && String(title).trim()) meta.title = cleanTitle(title);
    return this.appendVersion(meta, content, { action: "update", toolCallId, bytes });
  }

  /** 写一节：用正文替换大纲里对应的占位行。 */
  fill({ id, section, content, toolCallId = "" } = {}) {
    const meta = this.requireMeta(id);
    if (meta.type !== "markdown") throw new Error("只有文档类 Artifact 支持 fill");
    const next = ArtifactDoc.fillSection(this.read(id).content, String(section || ""), content);
    const bytes = assertContent(next, meta.type);
    return this.appendVersion(meta, next, { action: "fill", toolCallId, bytes });
  }

  /**
   * 用户在查看页里改了一块：基于打开时的版本精确替换那一段；期间模型又写了新版本时，
   * 原文仍唯一存在就落到最新版本上，否则报冲突（以对方的改动为准，不覆盖）。
   */
  editBlock({ id, baseVersion, start, end, oldText, newText } = {}) {
    const meta = this.requireMeta(id);
    if (typeof oldText !== "string" || typeof newText !== "string") throw new Error("编辑内容无效");
    const current = this.read(id).content;
    const latest = meta.versions[meta.versions.length - 1].version;
    let next = null;
    if (latest === Number(baseVersion) && Number.isSafeInteger(start) && Number.isSafeInteger(end) && current.slice(start, end) === oldText) {
      next = current.slice(0, start) + newText + current.slice(end);
    } else if (oldText && occurrences(current, oldText) === 1) {
      const index = current.indexOf(oldText);
      next = current.slice(0, index) + newText + current.slice(index + oldText.length);
    } else {
      throw new Error(`文档已更新到 v${latest}，这一段已被改动，请刷新后再编辑`);
    }
    if (next === current) return { artifact: this.summary(meta), version: latest, unchanged: true };
    const bytes = assertContent(next, meta.type);
    return this.appendVersion(meta, next, { action: "edit", bytes, author: "user" });
  }

  /** 用户整篇保存（源码编辑）：必须基于最新版本，避免覆盖模型刚写的内容。 */
  save({ id, baseVersion, content } = {}) {
    const meta = this.requireMeta(id);
    const latest = meta.versions[meta.versions.length - 1].version;
    if (latest !== Number(baseVersion)) throw new Error(`Artifact 已更新到 v${latest}，请刷新后再保存`);
    const bytes = assertContent(content, meta.type);
    if (content === this.read(id).content) return { artifact: this.summary(meta), version: latest, unchanged: true };
    return this.appendVersion(meta, content, { action: "edit", bytes, author: "user" });
  }

  /** 模型读取过最新内容：之前的用户编辑不再需要提醒。 */
  markAgentSeen(id) {
    const meta = this.requireMeta(id);
    const latest = meta.versions[meta.versions.length - 1].version;
    if (meta.agentSeenVersion === latest) return;
    meta.agentSeenVersion = latest;
    writeAtomic(this.metaFile(id), JSON.stringify(meta, null, 2));
  }

  /** 某个会话产出的 Artifact 里，有用户改过而模型还没看到的：返回列表并记为已提醒。 */
  takeUserEdits(sessionFile) {
    if (!sessionFile) return [];
    const edited = [];
    for (const summary of this.list()) {
      if (summary.sessionFile !== sessionFile) continue;
      const meta = this.readMeta(summary.id);
      const latest = meta.versions[meta.versions.length - 1];
      const seen = Number(meta.agentSeenVersion) || 0;
      if (!meta.versions.some((item) => item.version > seen && item.author === "user")) continue;
      edited.push({ id: meta.id, title: meta.title, version: latest.version, typeLabel: TYPES[meta.type].label });
      this.markAgentSeen(meta.id);
    }
    return edited;
  }

  rewrite({ id, content, title, toolCallId = "" } = {}) {
    const meta = this.requireMeta(id);
    const bytes = assertContent(content, meta.type);
    if (title != null && String(title).trim()) meta.title = cleanTitle(title);
    return this.appendVersion(meta, content, { action: "rewrite", toolCallId, bytes });
  }

  read(id, version) {
    const meta = this.requireMeta(id);
    const latest = meta.versions[meta.versions.length - 1].version;
    const wanted = version == null || version === "latest" ? latest : Number(version);
    if (!meta.versions.some((item) => item.version === wanted)) throw new Error(`Artifact ${id} 没有版本 v${version}`);
    const file = this.contentFile(meta, wanted);
    return { artifact: this.summary(meta), version: wanted, file, content: fs.readFileSync(file, "utf8") };
  }

  get(id) {
    return this.summary(this.requireMeta(id));
  }

  list() {
    let names = [];
    try {
      names = fs.readdirSync(this.root);
    } catch (error) {
      if (error.code === "ENOENT") return [];
      throw error;
    }
    return names
      .filter((name) => ID_RE.test(name))
      .map((name) => this.readMeta(name))
      .filter(Boolean)
      .map((meta) => this.summary(meta))
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  remove(id) {
    this.requireMeta(id);
    fs.rmSync(this.dir(id), { recursive: true, force: true });
  }
}

module.exports = { ArtifactStore, MAX_CONTENT_BYTES, TYPES };
