"use strict";

const crypto = require("crypto");
const local = require("./checkpoint-files");

const MANIFEST_VERSION = 1;
const MAX_RECORDS_PER_SESSION = 80;
const MAX_GIT_FILE = 16 * 1024 * 1024;
const MAX_GIT_CHANGES = 64 * 1024 * 1024;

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
    if (result.truncated) throw new Error("Git 输出过大，无法安全创建或恢复检查点");
    if (result.code !== 0) throw new Error(this.git.shortErr(result));
    return result.stdout;
  }

  // 只检查将写入临时索引的文件。不能先 git add 再检查，否则大对象已经进入仓库。
  // 返回 { fits: boolean, dirtyCount: number }，工作区完全干净时可跳过 git add -A。
  async fitsGitBudget(root, pathspec, env) {
    const output = await this.gitCommand(
      ["ls-files", "-z", "--modified", "--others", "--exclude-standard", "--", pathspec],
      root, { env, timeoutMs: 1500 });
    const files = output.split("\0").filter(Boolean);
    if (files.length > 3000) return { fits: false, dirtyCount: files.length };
    if (!files.length) return { fits: true, dirtyCount: 0 };
    let total = 0;
    for (let start = 0; start < files.length; start += 32) {
      const entries = await Promise.all(files.slice(start, start + 32).map(async file => {
        try { return await this.fs.promises.lstat(this.path.join(root, file)); }
        catch (error) { if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error; }
      }));
      for (const entry of entries) {
        if (!entry?.isFile()) continue;
        total += entry.size;
        if (entry.size > MAX_GIT_FILE || total > MAX_GIT_CHANGES) return { fits: false, dirtyCount: files.length };
      }
    }
    return { fits: true, dirtyCount: files.length };
  }

  async resolveGitContext(cwd) {
    // 合并 --show-toplevel 与 --git-path index 为单次 git 调用，减少一次 Windows 子进程开销。
    const res = await this.git.runGit(["rev-parse", "--show-toplevel", "--git-path", "index"], cwd);
    if (res.code !== 0) return null;
    const lines = res.stdout.trim().split(/\r?\n/).filter(Boolean);
    if (!lines.length) return null;
    const root = lines[0].trim();
    const indexPath = (lines[1] || "").trim();
    return { root, indexPath };
  }

  async snapshot(cwd, label) {
    const gitCtx = await this.resolveGitContext(cwd);
    const root = gitCtx ? gitCtx.root : await this.git.repoRoot(cwd);
    if (!root) {
      return local.backup(cwd, this.dataDir).catch(error => { this.logger(error.message); return null; });
    }
    const [resolvedRoot, resolvedCwd] = await Promise.all([
      this.fs.promises.realpath(root).catch(() => this.path.resolve(root)),
      this.fs.promises.realpath(cwd).catch(() => this.path.resolve(cwd)),
    ]);
    const relative = this.path.relative(resolvedRoot, resolvedCwd);
    if (relative === ".." || relative.startsWith(`..${this.path.sep}`) || this.path.isAbsolute(relative)) return null;
    const pathspec = relative ? relative.replace(/\\/g, "/") : ".";
    await this.fs.promises.mkdir(this.dataDir, { recursive: true });
    const index = this.path.join(this.dataDir, `index-${process.pid}-${crypto.randomUUID()}`);
    const env = { GIT_INDEX_FILE: index, GIT_LITERAL_PATHSPECS: "1" };
    const ref = `refs/pi-desktop/checkpoints/${crypto.randomUUID().replace(/-/g, "")}`;
    try {
      const indexPath = gitCtx?.indexPath || (await this.gitCommand(["rev-parse", "--git-path", "index"], root)).trim();
      const sourceIndex = this.path.isAbsolute(indexPath)
        ? indexPath
        : this.path.resolve(gitCtx?.indexPath ? cwd : root, indexPath);
      try {
        await this.fs.promises.copyFile(sourceIndex, index);
      } catch (error) {
        if (!error || error.code !== "ENOENT") throw error;
        const head = await this.git.runGit(["rev-parse", "--verify", "HEAD"], root);
        await this.gitCommand(head.code === 0 ? ["read-tree", "HEAD"] : ["read-tree", "--empty"], root, { env });
      }
      const budget = await this.fitsGitBudget(root, pathspec, env);
      if (!budget.fits) {
        this.logger("工作区变更过大，跳过本次检查点");
        return null;
      }
      // 仅当有未暂存/已删除/未跟踪改动时才调用 git add -A（ls-files --modified 已包含已删除跟踪文件）。
      if (budget.dirtyCount > 0) {
        await this.gitCommand(["add", "-A", "--", pathspec], root, { env, timeoutMs: 2000 });
      }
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
    if (snapshot.local) {
      await this.fs.promises.rm(local.archivePath(this.dataDir, snapshot), { force: true });
      return;
    }
    if (!/^refs\/pi-desktop\/checkpoints\/[a-f0-9]{32}$/.test(snapshot.ref)) return;
    await this.git.runGit(["update-ref", "-d", snapshot.ref, snapshot.commit], snapshot.root).catch(() => {});
  }

  async deleteSession(file) {
    await this.flush();
    const key = Object.keys(this.state.sessions).find(name => name === file ||
      (process.platform === "win32" && name.toLowerCase() === file.toLowerCase()));
    if (!key) return;
    const session = this.state.sessions[key];
    if (!session) return;
    const snapshots = [session.head, session.undo?.from, session.undo?.to,
      ...session.records.flatMap(record => [record.before, record.after])].filter(Boolean);
    delete this.state.sessions[key];
    try { await this.save(); }
    catch (error) { this.state.sessions[key] = session; throw error; }
    for (const snap of new Map(snapshots.map(item => [item.ref, item])).values()) {
      if (!this.snapshotInUse(snap)) await this.removeSnapshot(snap);
    }
  }

  snapshotInUse(snapshot) {
    if (!snapshot || !snapshot.ref) return false;
    return Object.values(this.state.sessions).some((session) =>
      session.undo?.from?.ref === snapshot.ref || session.undo?.to?.ref === snapshot.ref || (session.head && session.head.ref === snapshot.ref)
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
      title: messageText(message).trim().replace(/\s+/g, " ").slice(0, 100),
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
      // A new tab or switch can reuse the channel before snapshot I/O ends.
      const file = typeof getSessionFile === "function" ? getSessionFile() : turn.sessionFile;
      let after;
      try { after = await this.snapshot(turn.cwd, "PI Desktop: after agent turn"); }
      catch (error) { await this.removeSnapshot(turn.before); throw error; }
      if (!after) {
        await this.removeSnapshot(turn.before);
        return null;
      }
      await this.load();
      const session = this.session(file, true, turn.cwd);
      session.cwd = turn.cwd;
      let files, gapFiles;
      try {
        files = await this.changedPaths(turn.before, after);
        gapFiles = session.head ? await this.changedPaths(session.head, turn.before) : [];
      } catch (error) {
        await Promise.all([turn.before, after].map(snap => this.removeSnapshot(snap)));
        throw error;
      }
      session.records.push({
        id: crypto.randomUUID(),
        entryId: turn.entryId || "",
        timestamp: turn.timestamp,
        title: turn.title,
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
    if (!from || !to || from.root !== to.root || from.pathspec !== to.pathspec || !!from.local !== !!to.local)
      throw new Error("项目路径或版本管理方式已变化，无法比较检查点");
    if (from.local) return local.compare(this.dataDir, from, to);
    const output = await this.gitCommand(
      ["diff", "--name-status", "-z", "--no-renames", from.commit, to.commit, "--", from.pathspec],
      from.root,
      { timeoutMs: 120000, env: { GIT_LITERAL_PATHSPECS: "1" } }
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
    if (!current) return { available: false, reason: "当前项目无法创建安全快照" };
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
      id: record.id,
      files: plan.files || [],
      count: (plan.files || []).length,
      conflicts: plan.conflicts || [],
      conflictCount: (plan.conflicts || []).length,
    };
  }

  async treePaths(snapshot, paths) {
    const present = new Set();
    for (let index = 0; index < paths.length; index += 100) {
      const chunk = paths.slice(index, index + 100);
      const output = await this.gitCommand(["ls-tree", "-rz", snapshot.commit, "--", ...chunk], snapshot.root, { env: { GIT_LITERAL_PATHSPECS: "1" } });
      for (const field of output.split("\0")) {
        const tab = field.indexOf("\t");
        if (tab >= 0) present.add(field.slice(tab + 1));
      }
    }
    return present;
  }

  async applyRestore(from, to, files) {
    if (to.local) return local.restore(this.dataDir, from, to, files);
    for (const file of files) await local.safeTarget(to.root, file);
    const present = await this.treePaths(to, files);
    const restore = files.filter((file) => present.has(file));
    for (let index = 0; index < restore.length; index += 100) {
      await this.gitCommand(["restore", `--source=${to.commit}`, "--worktree", "--", ...restore.slice(index, index + 100)], to.root, { timeoutMs: 120000, env: { GIT_LITERAL_PATHSPECS: "1" } });
    }
    for (const relative of files.filter((file) => !present.has(file))) {
      const target = this.path.resolve(to.root, relative);
      const back = this.path.relative(to.root, target);
      const withinRoot = !!back && back !== ".." && !back.startsWith(`..${this.path.sep}`) && !this.path.isAbsolute(back);
      if (withinRoot) await this.fs.promises.rm(target, { force: true });
    }
  }

  async restoreBeforeMessage({ sessionFile, message, selection }) {
    await this.flush();
    const session = this.session(sessionFile);
    const record = this.resolveRecord(session, message);
    if (!record) throw new Error("这条消息发送时尚未创建工作区检查点");
    const plan = await this.restorePlan(session, record);
    if (!plan.available) throw new Error(plan.reason);
    if (selection !== undefined) {
      const allowed = new Set(plan.files);
      if (!Array.isArray(selection) || !selection.length || selection.some(file => !allowed.has(file))) throw new Error("请选择有效的回退文件");
      plan.files = [...new Set(selection)];
      plan.conflicts = plan.conflicts.filter(file => plan.files.includes(file));
    }
    if (plan.conflicts.length) {
      const error = new Error(`有 ${plan.conflicts.length} 个相关文件在会话结束后又被修改，已停止恢复`);
      error.code = "WORKSPACE_CHECKPOINT_CONFLICT";
      error.files = plan.conflicts;
      throw error;
    }
    await this.applyRestore(plan.from, plan.to, plan.files);
    return { from: plan.from, to: plan.to, files: plan.files, recordId: record.id };
  }

  async timeline(sessionFile, message) {
    await this.flush();
    const session = this.session(sessionFile);
    const focus = message ? this.resolveRecord(session, message) : null;
    if (message && !focus) throw new Error("这轮会话没有可用的工作区检查点");
    return {
      sessionFile, focus: focus?.id, undo: session?.undo?.files || [],
      records: (session?.records || []).slice().reverse().map(({ id, title, createdAt, files, before }) =>
        ({ id, title, createdAt, files, local: !!before.local })),
    };
  }

  async diff(sessionFile, id, file, throughHead = false) {
    await this.flush();
    const session = this.session(sessionFile);
    const index = session?.records.findIndex(item => item.id === id) ?? -1;
    if (index < 0 || !session.records.slice(index, throughHead ? undefined : index + 1).some(item => item.files?.includes(file)))
      throw new Error("文件不属于此检查点");
    const record = session.records[index];
    const before = record.before;
    const after = throughHead ? session.head : record.after;
    if (before.local) {
      const read = async snap => {
        const entry = (await local.unpack(this.dataDir, snap)).get(file);
        if (entry?.hash === null) return "文件超过轻量备份上限";
        const text = Buffer.from(entry?.data || "", "base64").toString("utf8");
        return text.includes("\0") ? "二进制文件" : text.slice(0, 150000);
      };
      return { before: await read(before), after: await read(after) };
    }
    const patch = await this.gitCommand(["diff", "--no-ext-diff", "--no-textconv", "--no-renames",
      before.commit, after.commit, "--", file], before.root, { env: { GIT_LITERAL_PATHSPECS: "1" } });
    return { patch: patch.length > 300000 ? patch.slice(0, 300000) + "\n… 预览已截断" : patch };
  }

  async undoTurn(sessionFile) {
    await this.flush();
    const session = this.session(sessionFile);
    if (!session?.undo) throw new Error("没有可撤销的回退");
    const token = session.undo;
    await this.undoRestore(token);
    delete session.undo;
    await this.save();
    for (const snap of [token.from, token.to]) if (!this.snapshotInUse(snap)) await this.removeSnapshot(snap);
    return { count: token.files.length };
  }

  async restoreTurn({ sessionFile, message, id, selection }) {
    await this.flush();
    const session = this.session(sessionFile);
    const record = id ? session?.records.find(item => item.id === id) : this.resolveRecord(session, message);
    if (!record) throw new Error("这轮会话没有可用的工作区检查点");
    let files = Array.isArray(record.files) ? record.files : await this.changedPaths(record.before, record.after);
    if (selection !== undefined) {
      if (!Array.isArray(selection) || !selection.length || selection.some(file => !files.includes(file))) throw new Error("请选择检查点内的文件");
      files = [...new Set(selection)];
    }
    if (!files.length) throw new Error("这轮会话没有可回退的文件改动");
    const current = await this.snapshot(session.cwd, "PI Desktop: turn rollback safety check");
    if (!current) throw new Error("当前项目无法创建安全快照");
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
      const previous = session.undo;
      session.undo = { from: record.after, to: record.before, files: pending, recordId: record.id };
      await this.save();
      if (previous) {
        for (const snap of [previous.from, previous.to]) if (!this.snapshotInUse(snap)) await this.removeSnapshot(snap);
      }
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
      if (conflicts.length) throw new Error("工作区恢复后文件已被修改，无法安全撤销");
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
    const head = restoredToken && record
      ? await this.snapshot(source.cwd, "PI Desktop: restored branch") || record.before
      : source.head;
    const last = records[records.length - 1];
    this.state.sessions[targetFile] = {
      file: targetFile,
      ...(restoredToken ? { undo: restoredToken } : {}),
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
