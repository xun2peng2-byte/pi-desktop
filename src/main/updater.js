// 应用自更新：检测 main 分支远端推送（git fetch + 比较 HEAD 与 upstream），
// 一键 git pull（工作区脏时先自动 stash，成功后尽量 pop 恢复），
// 完成后由 main.js 调 app.relaunch() 重启。
"use strict";

const { spawn } = require("child_process");

const FETCH_TIMEOUT_MS = 20000;
const PULL_TIMEOUT_MS = 120000;

function spawnGit(args, cwd, timeoutMs, useShell) {
  return new Promise((resolve) => {
    const proc = spawn("git", args, {
      cwd,
      shell: useShell,
      windowsHide: true,
      timeout: timeoutMs,
    });
    let stdout = "";
    let stderr = "";
    proc.stdout.on("data", (c) => (stdout += c.toString()));
    proc.stderr.on("data", (c) => (stderr += c.toString()));
    const done = (code, error) => resolve({ code: code ?? -1, stdout, stderr, error });
    proc.on("error", (err) => done(-1, err));
    proc.on("exit", (code) => done(code));
  });
}

/** 直接 spawn git（git.exe 在 PATH）；ENOENT（如 cmd shim 环境）时回退 shell 模式。 */
async function runGit(args, cwd, timeoutMs = FETCH_TIMEOUT_MS) {
  const r = await spawnGit(args, cwd, timeoutMs, false);
  if (r.code === -1 && r.error && /ENOENT/i.test(String(r.error.message || r.error))) {
    return spawnGit(args, cwd, timeoutMs, true);
  }
  return r;
}

function shortErr(r) {
  const text = (r.stderr || r.stdout || "").trim();
  if (text) return text.split("\n").pop().slice(0, 300);
  return r.error ? String(r.error.message || r.error) : `git 退出码 ${r.code}`;
}

/** 检查更新状态：fetch 并比较 HEAD 与 upstream */
async function checkForUpdates(appPath) {
  const base = { isRepo: false, behind: 0, ahead: 0, commits: [], branch: "", upstream: "", error: null, detail: null };

  const head = await runGit(["rev-parse", "--verify", "HEAD"], appPath);
  if (head.code !== 0) return { ...base, error: "不是 git 仓库", detail: head.stderr || null };
  base.isRepo = true;

  const branch = (await runGit(["branch", "--show-current"], appPath)).stdout.trim();
  base.branch = branch;
  const upRes = await runGit(["rev-parse", "--abbrev-ref", "@{upstream}"], appPath);
  base.upstream = upRes.code === 0 ? upRes.stdout.trim() : "";

  const fetchArgs = base.upstream
    ? ["fetch", ...base.upstream.split("/").slice(0, -1)]
    : ["fetch", "--all", "--prune"];
  const fetch = await runGit(fetchArgs, appPath);
  if (fetch.code !== 0) {
    return { ...base, error: `拉取远端信息失败：${shortErr(fetch)}`, detail: (fetch.stderr || fetch.stdout || "").trim() || null };
  }
  if (!base.upstream) {
    return { ...base, error: "当前分支未设置 upstream", detail: null };
  }

  const behind = parseInt((await runGit(["rev-list", "--count", `HEAD..${base.upstream}`], appPath)).stdout.trim(), 10);
  const ahead = parseInt((await runGit(["rev-list", "--count", `${base.upstream}..HEAD`], appPath)).stdout.trim(), 10);
  base.behind = isFinite(behind) ? behind : 0;
  base.ahead = isFinite(ahead) ? ahead : 0;

  if (base.behind > 0) {
    const log = await runGit(
      ["log", `HEAD..${base.upstream}`, "--pretty=format:%h%x09%an%x09%ar%x09%s", "--max-count=30"],
      appPath
    );
    base.commits = log.stdout
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean)
      .map((l) => {
        const [hash, author, ago, ...rest] = l.split("\t");
        return { hash, author, ago, subject: rest.join("\t") };
      });
  }
  return base;
}

/**
 * 执行更新：工作区脏 → stash → checkout main（若不在 main）→ pull --ff-only → stash pop。
 * @returns {Promise<{ok: boolean, error?: string, detail?: string|null, steps: string[], stashed: boolean, stashRestored?: boolean}>}
 */
async function pullAndUpdate(appPath) {
  const steps = [];
  let stashed = false;

  const dirtyRes = await runGit(["status", "--porcelain"], appPath);
  const dirty = dirtyRes.code === 0 && dirtyRes.stdout.trim().length > 0;

  if (dirty) {
    const stash = await runGit(["stash", "push", "-u", "-m", "pi-desktop auto-update"], appPath);
    if (stash.code !== 0) {
      return { ok: false, error: `暂存本地改动失败：${shortErr(stash)}`, detail: stash.stderr || null, steps, stashed: false };
    }
    // 没有本地改动可存时 stash 也返回 0（输出 "No local changes to save"），检查是否真的产生了 stash
    stashed = !/No local changes to save/i.test(stash.stdout);
    steps.push(stashed ? "已暂存本地改动（git stash）" : "无本地改动需要暂存");
  }

  let headMoved = false;
  const restore = async () => {
    if (headMoved) {
      const back = await runGit(["reset", "--hard", "ORIG_HEAD"], appPath);
      steps.push(back.code === 0 ? "已回退到更新前状态" : "回退失败，请手动检查 git 状态");
    }
    if (stashed) {
      const pop = await runGit(["stash", "pop"], appPath);
      steps.push(pop.code === 0 ? "已恢复本地改动" : "恢复本地改动失败，改动保留在 stash 中（git stash pop 手动恢复）");
    }
  };

  const branch = (await runGit(["branch", "--show-current"], appPath)).stdout.trim();
  if (branch && branch !== "main") {
    const checkout = await runGit(["checkout", "main"], appPath);
    if (checkout.code !== 0) {
      steps.push(`切换 main 分支失败：${shortErr(checkout)}`);
      await restore();
      return { ok: false, error: `切换 main 分支失败：${shortErr(checkout)}`, detail: checkout.stderr || null, steps, stashed };
    }
    steps.push("已切换到 main 分支");
  }

  const pull = await runGit(["pull", "--ff-only"], appPath, PULL_TIMEOUT_MS);
  if (pull.code !== 0) {
    steps.push(`更新失败：${shortErr(pull)}`);
    await restore();
    return { ok: false, error: `拉取最新代码失败：${shortErr(pull)}`, detail: (pull.stderr || pull.stdout || "").trim() || null, steps, stashed };
  }
  headMoved = true;
  steps.push("已拉取最新代码");

  let stashRestored;
  if (stashed) {
    const pop = await runGit(["stash", "pop"], appPath);
    stashRestored = pop.code === 0;
    steps.push(
      pop.code === 0
        ? "已恢复本地改动"
        : "恢复本地改动时发生冲突，改动保留在 stash 中（解决后可 git stash pop / git stash drop）"
    );
  }

  return { ok: true, steps, stashed, stashRestored };
}

module.exports = { checkForUpdates, pullAndUpdate };
