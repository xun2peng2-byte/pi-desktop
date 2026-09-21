"use strict";

const crypto = require("crypto");

const MANIFEST_VERSION = 1;
const MAX_RECORDS_PER_SESSION = 80;

function messageText(message) {
  if (!message) return "";
  if (typeof message === "string") return message;
  if (typeof message.content === "string") return message.content;
  if (!Array.isArray(message.content)) return "";
  return message.content
    .filter((part) => part && typeof part.text === "string")
    .map((part) => part.text)
    .join("\n");
}

function textHash(value) {
  return crypto.createHash("sha256").update(String(value || "")).digest("hex");
}

function messageTimestamp(message) {
  const value = message && message.timestamp;
  if (Number.isFinite(value)) return value;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

class WorkspaceCheckpoints {
  constructor({ dataDir, fs, path, git, logger = () => {} }) {
    this.dataDir = dataDir;
    this.fs = fs;
    this.path = path;
    this.git = git;
    this.logger = logger;
    this.file = path.join(dataDir, "index.json");
    this.state = { version: MANIFEST_VERSION, sessions: {} };
    this.loadPromise = null;
    this.pending = new Set();
    this.saveTail = Promise.resolve();
  }

  async load() {
    if (!this.loadPromise) {
      this.loadPromise = this.fs.promises.readFile(this.file, "utf8")
        .then((text) => JSON.parse(text))
        .then((value) => {
          if (value && value.version === MANIFEST_VERSION && value.sessions && typeof value.sessions === "object") {
            this.state = value;
          }
        })
        .catch((error) => {
          if (error && error.code !== "ENOENT") this.logger(`workspace checkpoint manifest ignored: ${error.message}`);
        });
    }
    await this.loadPromise;
  }

  session(file, create = false, cwd = "") {
    const key = String(file || "");
    if (!key) return null;
    if (!this.state.sessions[key] && create) {
      this.state.sessions[key] = { file: key, cwd: String(cwd || ""), records: [], head: null, updatedAt: Date.now() };
    }
    return this.state.sessions[key] || null;
  }

  async save() {
    this.saveTail = this.saveTail.catch(() => {}).then(async () => {
      await this.fs.promises.mkdir(this.dataDir, { recursive: true });
      const temporary = `${this.file}.${process.pid}.${crypto.randomUUID()}.tmp`;
      await this.fs.promises.writeFile(temporary, JSON.stringify(this.state), "utf8");
      try {
        await this.fs.promises.rename(temporary, this.file);
      } catch (error) {
        if (!error || !["EEXIST", "EPERM"].includes(error.code)) throw error;
        await this.fs.promises.rm(this.file, { force: true });
        await this.fs.promises.rename(temporary, this.file);
      }
    });
    await this.saveTail;
  }

  track(promise) {
    this.pending.add(promise);
    promise.then(() => this.pending.delete(promise), () => this.pending.delete(promise));
    return promise;
  }

  async flush() {
    await this.load();
    while (this.pending.size) await Promise.allSettled([...this.pending]);
  }

  async gitCommand(args, cwd, options = {}) {
    const result = await this.git.runGit(args, cwd, options);
    if (result.code !== 0) throw new Error(this.git.shortErr(result));
    return result.stdout;
  }

  async snapshot(cwd, label) {
    const root = await this.git.repoRoot(cwd);
    if (!root) return null;
    const resolvedRoot = await this.fs.promises.realpath(root).catch(() => this.path.resolve(root));
    const resolvedCwd = await this.fs.promises.realpath(cwd).catch(() => this.path.resolve(cwd));
    const relative = this.path.relative(resolvedRoot, resolvedCwd);
    if (relative === ".." || relative.startsWith(`..${this.path.sep}`) || this.path.isAbsolute(relative)) return null;
    const pathspec = relative ? relative.replace(/\\/g, "/") : ".";
    await this.fs.promises.mkdir(this.dataDir, { recursive: true });
    const index = this.path.join(this.dataDir, `index-${process.pid}-${crypto.randomUUID()}`);
    const env = { GIT_INDEX_FILE: index };
    const ref = `refs/pi-desktop/checkpoints/${crypto.randomUUID().replace(/-/g, "")}`;
    try {
      const indexPath = (await this.gitCommand(["rev-parse", "--git-path", "index"], root)).trim();
      const sourceIndex = this.path.isAbsolute(indexPath) ? indexPath : this.path.resolve(root, indexPath);
      try {
        await this.fs.promises.copyFile(sourceIndex, index);
      } catch (error) {
        if (!error || error.code !== "ENOENT") throw error;
        const head = await this.git.runGit(["rev-parse", "--verify", "HEAD"], root);
        await this.gitCommand(head.code === 0 ? ["read-tree", "HEAD"] : ["read-tree", "--empty"], root, { env });
      }
      await this.gitCommand(["add", "-A", "--", pathspec], root, { env, timeoutMs: 120000 });
      const tree = (await this.gitCommand(["write-tree"], root, { env })).trim();
      const identity = {
        ...env,
        GIT_AUTHOR_NAME: "PI Desktop",
        GIT_AUTHOR_EMAIL: "checkpoint@pi.desktop",
        GIT_COMMITTER_NAME: "PI Desktop",
        GIT_COMMITTER_EMAIL: "checkpoint@pi.desktop",
      };
      const commit = (await this.gitCommand(["commit-tree", tree, "-m", label], root, { env: identity })).trim();
      await this.gitCommand(["update-ref", ref, commit], root);
      return { root, cwd: resolvedCwd, pathspec, commit, ref };
    } finally {
      await this.fs.promises.rm(index, { force: true }).catch(() => {});
    }
  }

  async removeSnapshot(snapshot) {
    if (!snapshot || !snapshot.ref || !snapshot.root) return;
    await this.git.runGit(["update-ref", "-d", snapshot.ref], snapshot.root).catch(() => {});
  }

  snapshotInUse(snapshot) {
    if (!snapshot || !snapshot.ref) return false;
    return Object.values(this.state.sessions).some((session) =>
      (session.head && session.head.ref === snapshot.ref)
      || (session.records || []).some((record) =>
        (record.before && record.before.ref === snapshot.ref) || (record.after && record.after.ref === snapshot.ref)
      )
    );
  }

  async beginTurn({ sessionFile, cwd, message }) {
    await this.load();
    const before = await this.snapshot(cwd, "PI Desktop: before user message");
    if (!before) return null;
    return {
      sessionFile: String(sessionFile || ""),
      cwd: String(cwd || ""),
      before,
      textHash: textHash(messageText(message)),
      timestamp: messageTimestamp(message),
      entryId: message && message.__historyEntryId || "",
      createdAt: Date.now(),
    };
  }

  noteUserMessage(turn, message) {
    if (!turn || !message) return;
    turn.textHash = textHash(messageText(message)) || turn.textHash;
    turn.timestamp = messageTimestamp(message) || turn.timestamp;
    turn.entryId = message.__historyEntryId || turn.entryId;
  }

  finishTurn(turn, getSessionFile) {
    const operation = (async () => {
      if (!turn) return null;
      const after = await this.snapshot(turn.cwd, "PI Desktop: after agent turn");
      if (!after) {
        await this.removeSnapshot(turn.before);
        return null;
      }
      await this.load();
      const file = typeof getSessionFile === "function" ? getSessionFile() : turn.sessionFile;
      const session = this.session(file, true, turn.cwd);
      session.cwd = turn.cwd;
      const files = await this.changedPaths(turn.before, after);
      const gapFiles = session.head ? await this.changedPaths(session.head, turn.before) : [];
      session.records.push({
        id: crypto.randomUUID(),
        entryId: turn.entryId || "",
        timestamp: turn.timestamp,
        textHash: turn.textHash,
        before: turn.before,
        after,
        files,
        gapFiles,
        createdAt: turn.createdAt,
      });
      const removed = session.records.length > MAX_RECORDS_PER_SESSION
        ? session.records.splice(0, session.records.length - MAX_RECORDS_PER_SESSION)
        : [];
      session.head = after;
      session.headGapFiles = [];
      session.updatedAt = Date.now();
      await this.save();
      for (const snapshot of removed.flatMap((record) => [record.before, record.after])) {
        if (!this.snapshotInUse(snapshot)) await this.removeSnapshot(snapshot);
      }
      return session.records[session.records.length - 1];
    })();
    return this.track(operation);
  }

  cancelTurn(turn) {
    if (!turn) return Promise.resolve();
    return this.removeSnapshot(turn.before);
  }

  rekeySession(previousFile, nextFile) {
    if (!previousFile || !nextFile || previousFile === nextFile) return;
    this.track((async () => {
      await this.load();
      const previous = this.session(previousFile);
      if (!previous) return;
      const existing = this.session(nextFile);
      this.state.sessions[nextFile] = existing
        ? {
            ...previous,
            ...existing,
            file: nextFile,
            records: [...previous.records, ...existing.records],
            head: existing.head || previous.head,
            updatedAt: Date.now(),
          }
        : { ...previous, file: nextFile, updatedAt: Date.now() };
      delete this.state.sessions[previousFile];
      await this.save();
    })());
  }

  resolveRecord(session, message) {
    if (!session || !Array.isArray(session.records)) return null;
    const entryId = message && message.__historyEntryId;
    if (entryId) {
      const byId = session.records.find((record) => record.entryId === entryId);
      if (byId) return byId;
    }
    const hash = textHash(messageText(message));
    const candidates = session.records.filter((record) => record.textHash === hash);
    if (candidates.length === 1) return candidates[0];
    const timestamp = messageTimestamp(message);
    if (!candidates.length || !Number.isFinite(timestamp)) return null;
    const nearest = candidates
      .map((record) => ({ record, distance: Math.abs((record.timestamp || 0) - timestamp) }))
      .sort((left, right) => left.distance - right.distance)[0];
    return nearest && nearest.distance <= 5000 ? nearest.record : null;
  }

  async changedPaths(from, to) {
    if (!from || !to || from.root !== to.root || from.pathspec !== to.pathspec) return [];
    const output = await this.gitCommand(
      ["diff", "--name-status", "-z", "--no-renames", from.commit, to.commit, "--", from.pathspec],
      from.root,
      { timeoutMs: 120000 }
    );
    const fields = output.split("\0").filter(Boolean);
    const paths = [];
    for (let index = 0; index + 1 < fields.length; index += 2) paths.push(fields[index + 1]);
    return [...new Set(paths)];
  }

  async restorePlan(session, record) {
    const from = session && session.head;
    const to = record && record.before;
    if (!from || !to) return { available: false, reason: "这条消息没有可用的工作区检查点" };
    const recordIndex = session.records.indexOf(record);
    if (recordIndex < 0) return { available: false, reason: "这条消息没有可用的工作区检查点" };
    const records = session.records.slice(recordIndex);
    const fileSet = new Set();
    for (const item of records) {
      const changed = Array.isArray(item.files) ? item.files : await this.changedPaths(item.before, item.after);
      changed.forEach((file) => fileSet.add(file));
    }
    const files = [...fileSet];
    if (!files.length) return { available: false, reason: "这条消息之后没有可恢复的文件改动" };
    const conflictSet = new Set();
    for (let index = 1; index < records.length; index++) {
      const item = records[index];
      const gap = Array.isArray(item.gapFiles)
        ? item.gapFiles
        : await this.changedPaths(records[index - 1].after, item.before);
      gap.filter((file) => fileSet.has(file)).forEach((file) => conflictSet.add(file));
    }
    const last = records[records.length - 1];
    const headGap = Array.isArray(session.headGapFiles)
      ? session.headGapFiles
      : await this.changedPaths(last.after, from);
    headGap.filter((file) => fileSet.has(file)).forEach((file) => conflictSet.add(file));
    const current = await this.snapshot(session.cwd, "PI Desktop: rollback safety check");
    if (!current) return { available: false, reason: "当前项目不是 Git 工作区" };
    try {
      const edited = new Set(await this.changedPaths(from, current));
      files.filter((file) => edited.has(file)).forEach((file) => conflictSet.add(file));
      return { available: true, from, to, files, conflicts: [...conflictSet] };
    } finally {
      await this.removeSnapshot(current);
    }
  }

  async preview({ sessionFile, message }) {
    await this.flush();
    const session = this.session(sessionFile);
    const record = this.resolveRecord(session, message);
    if (!record) return { available: false, reason: "这条消息发送时尚未创建工作区检查点" };
    if (message && message.__historyEntryId && !record.entryId) {
      record.entryId = message.__historyEntryId;
      await this.save();
    }
    const plan = await this.restorePlan(session, record);
    return {
      available: plan.available,
      reason: plan.reason || "",
      files: (plan.files || []).slice(0, 20),
      count: (plan.files || []).length,
      conflicts: (plan.conflicts || []).slice(0, 20),
      conflictCount: (plan.conflicts || []).length,
    };
  }

  async treePaths(snapshot, paths) {
    const present = new Set();
    for (let index = 0; index < paths.length; index += 100) {
      const chunk = paths.slice(index, index + 100);
      const output = await this.gitCommand(["ls-tree", "-rz", snapshot.commit, "--", ...chunk], snapshot.root);
      for (const field of output.split("\0")) {
        const tab = field.indexOf("\t");
        if (tab >= 0) present.add(field.slice(tab + 1));
      }
    }
    return present;
  }

  async applyRestore(from, to, files) {
    const present = await this.treePaths(to, files);
    const restore = files.filter((file) => present.has(file));
    for (let index = 0; index < restore.length; index += 100) {
      await this.gitCommand(["restore", `--source=${to.commit}`, "--worktree", "--", ...restore.slice(index, index + 100)], to.root, { timeoutMs: 120000 });
    }
    for (const relative of files.filter((file) => !present.has(file))) {
      const target = this.path.resolve(to.root, relative);
      const back = this.path.relative(to.root, target);
      const withinRoot = !!back && back !== ".." && !back.startsWith(`..${this.path.sep}`) && !this.path.isAbsolute(back);
      if (withinRoot) await this.fs.promises.rm(target, { force: true, recursive: true });
    }
  }

  async restoreBeforeMessage({ sessionFile, message }) {
    await this.flush();
    const session = this.session(sessionFile);
    const record = this.resolveRecord(session, message);
    if (!record) throw new Error("这条消息发送时尚未创建工作区检查点");
    const plan = await this.restorePlan(session, record);
    if (!plan.available) throw new Error(plan.reason);
    if (plan.conflicts.length) {
      const error = new Error(`有 ${plan.conflicts.length} 个相关文件在会话结束后又被修改，已停止恢复`);
      error.code = "WORKSPACE_CHECKPOINT_CONFLICT";
      error.files = plan.conflicts;
      throw error;
    }
    await this.applyRestore(plan.from, plan.to, plan.files);
    return { from: plan.from, to: plan.to, files: plan.files, recordId: record.id };
  }

  async restoreTurn({ sessionFile, message }) {
    await this.flush();
    const session = this.session(sessionFile);
    const record = this.resolveRecord(session, message);
    if (!record) throw new Error("这轮会话没有可用的工作区检查点");
    const files = Array.isArray(record.files) ? record.files : await this.changedPaths(record.before, record.after);
    if (!files.length) throw new Error("这轮会话没有可回退的文件改动");
    const current = await this.snapshot(session.cwd, "PI Desktop: turn rollback safety check");
    if (!current) throw new Error("当前项目不是 Git 工作区");
    try {
      const changedFromBefore = new Set(await this.changedPaths(record.before, current));
      const pending = files.filter((file) => changedFromBefore.has(file));
      if (!pending.length) return { files: [], count: 0, alreadyRestored: true };
      const changedAfterTurn = new Set(await this.changedPaths(record.after, current));
      const conflicts = pending.filter((file) => changedAfterTurn.has(file));
      if (conflicts.length) {
        throw new Error(`有 ${conflicts.length} 个相关文件在本轮结束后又被修改，已停止回退`);
      }
      await this.applyRestore(current, record.before, pending);
      return { files: pending, count: pending.length, alreadyRestored: false };
    } finally {
      await this.removeSnapshot(current);
    }
  }

  async undoRestore(token) {
    if (!token || !token.from || !token.to) return;
    const current = await this.snapshot(token.to.cwd || token.to.root, "PI Desktop: rollback undo safety check");
    if (!current) throw new Error("无法撤销工作区恢复");
    try {
      const edited = new Set(await this.changedPaths(token.to, current));
      const conflicts = token.files.filter((file) => edited.has(file));
      if (conflicts.length) throw new Error("会话分叉失败，且工作区恢复后又发生了文件修改，无法自动还原");
    } finally {
      await this.removeSnapshot(current);
    }
    await this.applyRestore(token.to, token.from, token.files);
  }

  async forkSession({ sourceFile, targetFile, message, restoredToken }) {
    await this.flush();
    const source = this.session(sourceFile);
    if (!source || !targetFile) return;
    const record = restoredToken
      ? source.records.find((item) => item.id === restoredToken.recordId)
      : this.resolveRecord(source, message);
    const index = record ? source.records.indexOf(record) : 0;
    const records = restoredToken && record ? source.records.slice(0, index) : source.records.slice();
    const head = restoredToken && record ? record.before : source.head;
    const last = records[records.length - 1];
    this.state.sessions[targetFile] = {
      file: targetFile,
      cwd: source.cwd,
      records,
      head,
      headGapFiles: last && head ? await this.changedPaths(last.after, head) : [],
      updatedAt: Date.now(),
    };
    await this.save();
  }
}

module.exports = { WorkspaceCheckpoints, messageText, textHash };
