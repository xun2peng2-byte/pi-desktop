"use strict";

// Git 工作树并行任务：在当前项目旁边开一个独立的工作树（新分支），会话在那里改代码，
// 不影响主工作区和其他会话；做完把改动提交并合并回来，或整个丢弃。
// 工作树放在仓库旁边的 <仓库名>.worktrees/<名字>：不在仓库里面（主项目的搜索、文件树和 git status 都不会扫到），
// 又和仓库在同一个文件系统上（WSL 下配合 --relative-paths，宿主和 WSL 里的 git 都能找到彼此）。

const fs = require("node:fs");
const path = require("node:path");
const { errorText } = require("./error-text");

const BRANCH_PREFIX = "pi/";
const NAME_RE = /^[a-z0-9][a-z0-9._-]{0,39}$/;
const UNTRACKED_COUNT_LIMIT = 200;
const UNTRACKED_SIZE_LIMIT = 1024 * 1024;

/** 文本文件的行数；过大或读不了的文件（二进制、权限）记 0。 */
async function countLines(file) {
  try {
    const stat = await fs.promises.lstat(file);
    if (!stat.isFile() || stat.size > UNTRACKED_SIZE_LIMIT) return 0;
    const text = await fs.promises.readFile(file);
    if (text.includes(0)) return 0;
    if (!text.length) return 0;
    let count = 0;
    for (const byte of text) if (byte === 10) count++;
    return text[text.length - 1] === 10 ? count : count + 1;
  } catch {
    return 0;
  }
}

async function existsOnDisk(file) {
  return fs.promises.access(file).then(() => true, () => false);
}

function slugify(value) {
  return String(value || "")
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^[-._]+|[-._]+$/g, "")
    .slice(0, 40);
}

function defaultName(time) {
  const date = new Date(time);
  const pad = (value) => String(value).padStart(2, "0");
  return `task-${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}`;
}

/** 已创建的工作树（按会话目录 cwd 索引），持久化在用户数据目录。 */
class WorktreeStore {
  constructor({ file }) {
    if (!file) throw new Error("WorktreeStore 需要存储文件");
    this.file = file;
    this.records = [];
    try {
      const data = JSON.parse(fs.readFileSync(file, "utf8"));
      this.records = (Array.isArray(data.worktrees) ? data.worktrees : []).filter((item) => item && typeof item.cwd === "string" && typeof item.dir === "string");
    } catch {
      this.records = [];
    }
  }

  list() {
    return this.records.map((record) => ({ ...record }));
  }

  get(cwd) {
    const record = this.records.find((item) => item.cwd === cwd);
    return record ? { ...record } : null;
  }

  add(record) {
    this.records = this.records.filter((item) => item.cwd !== record.cwd).concat({ ...record });
    this.save();
  }

  remove(cwd) {
    this.records = this.records.filter((item) => item.cwd !== cwd);
    this.save();
  }

  save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ worktrees: this.records }, null, 2));
    fs.renameSync(tmp, this.file);
  }
}

function createWorktreeService({
  git,
  store,
  now = () => Date.now(),
  isCwdBusy = () => false,
  releaseCwd = () => ({ ok: true }),
  copyTrust = async () => {},
  onChange = () => {},
}) {
  const fail = (message, result) => new Error(`${message}：${git.shortErr(result)}`);

  async function currentBranch(cwd) {
    const result = await git.runGit(["symbolic-ref", "--short", "-q", "HEAD"], cwd);
    return result.code === 0 ? result.stdout.trim() : "";
  }

  async function changedLines(cwd) {
    const result = await git.runGit(["status", "--porcelain"], cwd);
    if (result.code !== 0) throw fail("读取工作区状态失败", result);
    return result.stdout.split("\n").filter(Boolean);
  }

  async function branchExists(root, branch) {
    return (await git.runGit(["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], root)).code === 0;
  }

  const worktreeDir = (root, name) => path.join(path.dirname(root), `${path.basename(root)}.worktrees`, name);

  async function uniqueName(root, base) {
    for (let index = 1; index < 100; index++) {
      const name = index === 1 ? base : `${base}-${index}`;
      if (!(await branchExists(root, BRANCH_PREFIX + name)) && !await existsOnDisk(worktreeDir(root, name))) return name;
    }
    throw new Error("找不到可用的工作树名字");
  }

  function requireRecord(cwd) {
    const record = store.get(cwd);
    if (!record) throw new Error("这个目录不是由应用创建的工作树");
    return record;
  }

  /** 创建前的检查：仓库根目录、当前分支、主工作区是否有未提交改动（不会带进工作树）、建议的名字。 */
  async function inspect(project) {
    if (!project) throw new Error("请先选择项目");
    if (!await existsOnDisk(project)) throw new Error("工作树项目目录不存在");
    const top = await git.repoRoot(project);
    if (!top) throw new Error("当前项目不是 Git 仓库，无法创建工作树");
    const root = path.resolve(top);
    const head = await git.runGit(["rev-parse", "--verify", "-q", "HEAD"], root);
    if (head.code !== 0) throw new Error("仓库还没有任何提交，先提交一次再创建工作树");
    return {
      root,
      branch: await currentBranch(root),
      commit: head.stdout.trim(),
      dirty: (await changedLines(root)).length,
      suggestedName: await uniqueName(root, defaultName(now())),
    };
  }

  async function create({ project, name } = {}) {
    const info = await inspect(project);
    const slug = name ? slugify(name) : info.suggestedName;
    if (!NAME_RE.test(slug)) throw new Error("名字只能包含小写字母、数字、点、横线和下划线");
    const branch = BRANCH_PREFIX + slug;
    if (await branchExists(info.root, branch)) throw new Error(`分支 ${branch} 已存在，换个名字`);
    const dir = worktreeDir(info.root, slug);
    if (await existsOnDisk(dir)) throw new Error(`目录已存在：${dir}`);
    await fs.promises.mkdir(path.dirname(dir), { recursive: true });
    // --relative-paths（git 2.48+）让 .git 指针用相对路径，WSL 与宿主的 git 都能解析；旧版本退回绝对路径
    let added = await git.runGit(["worktree", "add", "--relative-paths", "-b", branch, dir, "HEAD"], info.root);
    if (added.code !== 0 && /relative-paths|unknown option|usage:/i.test(`${added.stderr}${added.stdout}`)) {
      added = await git.runGit(["worktree", "add", "-b", branch, dir, "HEAD"], info.root);
    }
    if (added.code !== 0) throw fail("创建工作树失败", added);
    // 项目是仓库的子目录时，会话也开在工作树里对应的子目录
    const relative = path.relative(await fs.promises.realpath(info.root), await fs.promises.realpath(project));
    const nested = relative && !relative.startsWith("..") && !path.isAbsolute(relative) ? path.join(dir, relative) : dir;
    const cwd = await existsOnDisk(nested) ? nested : dir;
    const record = {
      cwd, dir, root: info.root, project, branch, name: slug,
      base: info.branch, baseCommit: info.commit, createdAt: now(),
    };
    store.add(record);
    await Promise.resolve(copyTrust(project, cwd)).catch(() => {});
    onChange({ action: "create", cwd });
    return record;
  }

  /** 工作树相对分叉点的改动：文件数、增删行、提交数、未提交的文件数，以及合并的目标分支。 */
  async function status(cwd) {
    const record = store.get(cwd);
    if (!record) return null;
    if (!await existsOnDisk(record.dir)) return { ...record, missing: true };
    const lines = await changedLines(record.dir);
    const target = await currentBranch(record.root);
    const forkPoint = (await git.runGit(["merge-base", target || record.baseCommit, "HEAD"], record.dir)).stdout.trim() || record.baseCommit;
    const commits = Number((await git.runGit(["rev-list", "--count", `${forkPoint}..HEAD`], record.dir)).stdout.trim()) || 0;
    const numstat = await git.runGit(["diff", "--numstat", forkPoint], record.dir);
    let additions = 0;
    let deletions = 0;
    const files = new Set();
    for (const line of numstat.stdout.split("\n")) {
      const match = line.match(/^(\d+|-)\t(\d+|-)\t(.+)$/);
      if (!match) continue;
      additions += Number(match[1]) || 0;
      deletions += Number(match[2]) || 0;
      files.add(match[3]);
    }
    // 新建还没纳入 git 的文件不在 diff 里：逐个算行数（Agent 新建文件很常见）
    const others = await git.runGit(["ls-files", "--others", "--exclude-standard", "-z"], record.dir);
    const untracked = others.code === 0 ? others.stdout.split("\0").filter(Boolean) : [];
    for (const file of untracked.slice(0, UNTRACKED_COUNT_LIMIT)) {
      files.add(file);
      additions += await countLines(path.join(record.dir, file));
    }
    for (const file of untracked.slice(UNTRACKED_COUNT_LIMIT)) files.add(file);
    return { ...record, missing: false, target, files: files.size, additions, deletions, commits, uncommitted: lines.length };
  }

  /**
   * 合并回主工作区：先把工作树里未提交的改动提交到工作树分支，再在主工作区当前分支上 merge --no-ff。
   * 有冲突时停在合并中的状态，交给 Git 面板的冲突处理；工作树保留，解决后再清理。
   */
  async function merge({ cwd, message = "" } = {}) {
    const record = requireRecord(cwd);
    if (isCwdBusy(cwd)) throw new Error("工作树里有会话正在运行，等它结束（或先停止）再合并");
    if (!await existsOnDisk(record.dir)) throw new Error("工作树目录已不存在，只能清理");
    const target = await currentBranch(record.root);
    if (!target) throw new Error("主工作区处于游离 HEAD，先切到一个分支再合并");
    if ((await git.runGit(["rev-parse", "-q", "--verify", "MERGE_HEAD"], record.root)).code === 0) {
      throw new Error("主工作区有未完成的合并，先在 Git 面板里处理完");
    }
    const summary = String(message || "").replace(/\s+/g, " ").trim().slice(0, 120);
    const dirty = (await changedLines(record.dir)).length > 0;
    if (dirty) {
      const staged = await git.runGit(["add", "-A"], record.dir);
      if (staged.code !== 0) throw fail("暂存工作树改动失败", staged);
      const committed = await git.runGit(["commit", "-m", summary || `${record.name}：工作树改动`], record.dir);
      if (committed.code !== 0) throw fail("提交工作树改动失败", committed);
    }
    const ahead = Number((await git.runGit(["rev-list", "--count", `${target}..${record.branch}`], record.root)).stdout.trim()) || 0;
    if (!ahead) return { ok: true, merged: false, nothing: true, target, committed: dirty };
    const merged = await git.runGit(
      ["merge", "--no-ff", "-m", `合并工作树 ${record.branch}${summary ? `：${summary}` : ""}`, record.branch],
      record.root,
      { env: { GIT_EDITOR: "true" } },
    );
    if (merged.code === 0) {
      onChange({ action: "merge", cwd });
      return { ok: true, merged: true, target, committed: dirty };
    }
    if ((await git.runGit(["rev-parse", "-q", "--verify", "MERGE_HEAD"], record.root)).code === 0) {
      onChange({ action: "conflict", cwd });
      return { ok: false, conflict: true, target, root: record.root, project: record.project, committed: dirty };
    }
    throw fail("合并失败", merged);
  }

  /** 删除工作树和它的分支。discard=false 时要求改动都已合并，避免误删。 */
  async function remove({ cwd, discard = false } = {}) {
    const record = requireRecord(cwd);
    if (isCwdBusy(cwd)) throw new Error("工作树里有会话正在运行，先停止它");
    const exists = await existsOnDisk(record.dir);
    if (!discard && exists) {
      if ((await changedLines(record.dir)).length) throw new Error("工作树里还有未提交的改动，先合并，或选择丢弃");
      const target = await currentBranch(record.root);
      const merged = !!target && (await git.runGit(["merge-base", "--is-ancestor", record.branch, target], record.root)).code === 0;
      if (!merged) throw new Error(`分支 ${record.branch} 还没有合并到 ${target || "主工作区"}，先合并，或选择丢弃`);
    }
    const released = releaseCwd(cwd) || { ok: true };
    if (!released.ok) throw new Error(released.active ? "先切换到其他会话，再清理这个工作树" : "工作树里有会话正在运行，先停止它");
    if (exists) {
      const removed = await git.runGit(["worktree", "remove", "--force", record.dir], record.root);
      if (removed.code !== 0) throw fail("删除工作树失败", removed);
    } else {
      await git.runGit(["worktree", "prune"], record.root);
    }
    const deleted = await git.runGit(["branch", discard ? "-D" : "-d", record.branch], record.root);
    git.invalidateRoot(cwd);
    git.invalidateRoot(record.dir);
    try {
      await fs.promises.rmdir(path.dirname(record.dir)); // 最后一个工作树清掉后，顺手删掉空的 <仓库名>.worktrees
    } catch {
      // 还有其他工作树，或目录不为空
    }
    store.remove(cwd);
    onChange({ action: discard ? "discard" : "remove", cwd });
    return { ok: true, branchDeleted: deleted.code === 0, warning: deleted.code === 0 ? "" : `分支 ${record.branch} 未删除：${git.shortErr(deleted)}` };
  }

  return { inspect, create, status, merge, remove };
}

function registerWorktreeIpc({ ipcMain, service, store }) {
  const handle = (channel, run) => ipcMain.handle(channel, async (_event, payload) => {
    try {
      return { ok: true, ...(await run(payload || {})) };
    } catch (error) {
      return { ok: false, error: errorText(error) };
    }
  });
  handle("worktrees:list", () => ({ items: store.list() }));
  handle("worktrees:inspect", async ({ project }) => ({ info: await service.inspect(project) }));
  handle("worktrees:create", async ({ project, name }) => ({ worktree: await service.create({ project, name }) }));
  handle("worktrees:status", async ({ cwd }) => ({ status: await service.status(cwd) }));
  handle("worktrees:merge", ({ cwd, message }) => service.merge({ cwd, message }));
  handle("worktrees:remove", ({ cwd, discard }) => service.remove({ cwd, discard: discard === true }));
}

module.exports = { BRANCH_PREFIX, WorktreeStore, createWorktreeService, defaultName, registerWorktreeIpc, slugify };
