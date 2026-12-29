"use strict";

const path = require("node:path");
const git = require("./git");
const fs = require("node:fs/promises");

async function run(root, args) {
  const result = await git.runGit(args, root, { env: { GIT_LITERAL_PATHSPECS: "1" } });
  if (result.code !== 0) throw new Error(git.shortErr(result));
  return result.stdout + (result.truncated ? "\n… 输出过长，已截断" : "");
}

function relativeFile(root, raw) {
  if (typeof raw !== "string" || !raw || raw.includes("\0")) throw new Error("缺少文件路径");
  const file = path.relative(root, path.resolve(root, raw));
  if (!file || file.split(path.sep).some(part => part === ".." || part.toLowerCase() === ".git") || path.isAbsolute(file))
    throw new Error("文件不在仓库中");
  return file.split(path.sep).join("/");
}

function blameLines(text) {
  const lines = [];
  let entry = null;
  for (const line of text.split("\n")) {
    const match = /^([0-9a-f]{40,64}) (\d+) (\d+)(?: \d+)?$/.exec(line);
    if (match) entry = { hash: match[1], line: Number(match[3]) };
    else if (entry && line.startsWith("author ")) entry.author = line.slice(7);
    else if (entry && line.startsWith("summary ")) entry.subject = line.slice(8);
    else if (entry && line.startsWith("\t")) {
      lines.push({ ...entry, text: line.slice(1) });
      entry = null;
    }
  }
  return lines;
}

async function inspect(cwd, request) {
  const dir = await git.repoRoot(cwd);
  const root = dir && await fs.realpath(dir);
  if (!root || (request.repo && path.relative(root, await fs.realpath(request.repo)))) throw new Error("仓库不可用或已切换");
  const { action, hash, ref } = request;
  if (action === "branches") return git.branches(cwd);
  if (action === "checkout") {
    if (!request.repo || !(await git.branches(cwd)).local?.some(b => b.name === request.branch)) throw new Error("本地分支已变化");
    return require("./git-ops").checkout(cwd, request.branch);
  }
  if (action === "stashes") {
    const out = await run(root, ["stash", "list", "--format=%gd%x00%H%x00%at%x00%gs"]);
    const stashes = out.trimEnd().split("\n").filter(Boolean).map(line => {
      const [ref, hash, time, title] = line.split("\0");
      return { ref, hash, time: Number(time) * 1000, title };
    });
    return { ok: true, root, stashes };
  }
  if (action === "history" || action === "blame") {
    const raw = request.file;
    const file = relativeFile(root, path.isAbsolute(raw)
      ? path.join(await fs.realpath(path.dirname(raw)), path.basename(raw)) : raw);
    if (action === "blame") {
      const text = await run(root, ["blame", "--line-porcelain", "--", file]);
      return { ok: true, root, file, lines: blameLines(text), truncated: text.endsWith("已截断") };
    }
    const text = await run(root, ["log", "--follow", "-n", "200", "--format=%H%x00%an%x00%at%x00%s", "--", file]);
    const commits = text.trimEnd().split("\n").filter(Boolean).map(line => {
      const [hash, author, time, subject] = line.split("\0");
      return { hash, author, time: Number(time) * 1000, subject };
    });
    return { ok: true, root, file, commits };
  }
  if (typeof hash !== "string" || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(hash)) throw new Error("无效的 Git 对象");
  if (action === "commit") return { ok: true, root,
    patch: await run(root, ["show", "--no-ext-diff", "--no-textconv", "--format=medium", hash, "--"]) };
  if (!request.repo || !/^stash@\{\d+\}$/.test(ref)) throw new Error("无效的储藏记录");
  const validate = async () => {
    const current = await run(root, ["rev-parse", "--verify", ref]);
    if (current.trim() !== hash) throw new Error("储藏列表已变化，请刷新后重试");
  };
  return git.withRepoLock(root, async () => {
    await validate();
    if (action === "preview") return { ok: true, root, patch: await run(root,
      ["stash", "show", "--no-ext-diff", "--no-textconv", "--include-untracked", "-p", ref]) };
    if (!["apply", "pop", "drop"].includes(action)) throw new Error("无效的储藏操作");
    if (action !== "drop") await run(root, ["stash", "apply", hash]);
    if (action !== "apply") {
      await validate();
      await run(root, ["stash", "drop", ref]);
    }
    return { ok: true, root };
  });
}

module.exports = { inspect, blameLines, relativeFile };
