"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }).trim();
}

function commit(cwd, file, text) {
  fs.writeFileSync(path.join(cwd, file), text);
  git(cwd, "add", "--", file);
  git(cwd, "commit", "-m", `change ${file}`);
  return git(cwd, "rev-parse", "HEAD");
}

function repository(t) {
  const root = fs.mkdtempSync(path.join(process.env.PI_TEST_ROOT || os.tmpdir(), "git-sync-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const remote = path.join(root, "remote.git");
  const local = path.join(root, "local");
  const peer = path.join(root, "peer");
  git(root, "init", "--bare", "-b", "main", remote);
  // 在首次 checkout 前固定测试仓库换行，避免继承系统 autocrlf/eol。
  git(root, "clone", "-c", "core.autocrlf=false", "-c", "core.eol=lf", remote, local);
  const identity = (cwd) => {
    git(cwd, "config", "user.name", "Git Test");
    git(cwd, "config", "user.email", "git@example.invalid");
  };
  identity(local);
  commit(local, "file.txt", "base\n");
  git(local, "push", "-u", "origin", "main");
  git(root, "clone", "-c", "core.autocrlf=false", "-c", "core.eol=lf", remote, peer);
  identity(peer);
  return { root, remote, local, peer };
}

module.exports = { git, commit, repository };
