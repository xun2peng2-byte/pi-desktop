"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

function loadOps(ui = {}, updateOptions = async () => null) {
  const window = {};
  const context = {
    window,
    GitPanel: {
      _ui: {
        msgEl: () => ({ value: "fix: original message" }),
        checkedPaths: () => ["src/app.js"],
        updateCommitControls() {},
        renderHeader() {},
        ...ui,
      },
    },
    Event,
    GitConflictUi: { updateOptions },
  };
  const source = fs.readFileSync(path.join(__dirname, "../src/renderer/git-panel-ops.js"), "utf8");
  vm.runInNewContext(source, context, { filename: "git-panel-ops.js" });
  return window.GitPanelOps;
}

test("非当前分支更新和推送走独立 API 并刷新完整状态", async () => {
  const ops = loadOps();
  const calls = [];
  const toasts = [];
  const ctx = {
    api: {
      gitProjUpdateBranch: async (name) => { calls.push(["update", name]); return { ok: true }; },
      gitProjPushBranch: async (name) => { calls.push(["push", name]); return { ok: true }; },
    },
    toast: (...args) => toasts.push(args),
    showErrorToast() {},
  };
  const gp = { busy: null };
  const refreshes = [];

  await ops.doUpdateBranch(ctx, gp, (options) => refreshes.push(options), "feature/api");
  await ops.doPushBranch(ctx, gp, (options) => refreshes.push(options), "feature/api");

  assert.deepEqual(calls, [["update", "feature/api"], ["push", "feature/api"]]);
  assert.equal(toasts.length, 2);
  assert.deepEqual(refreshes.map((options) => options.full), [true, true]);
  assert.equal(gp.busy, null);
});

test("所有项目提交失败后自动恢复对应仓库并尊重是否推送", async () => {
  const ops = loadOps();
  const errorToasts = [];
  const agentTasks = [];
  const ctx = {
    state: { cwd: "C:\\fallback" },
    api: {
      gitProjCommit: async () => ({
        ok: false,
        error: "pre-commit hook failed",
        detail: "lint-js passed\n\u001b[31mlint-vue failed\u001b[0m",
      }),
    },
    toast() {},
    showErrorToast: (...args) => { errorToasts.push(args); },
    startAgentTask: async (payload) => { agentTasks.push(payload); return true; },
  };
  const projects = [
    { cwd: "C:\\repo-a", push: false },
    { cwd: "D:\\repo-b", push: true },
  ];

  for (const { cwd, push } of projects) {
    const gp = { cwd, committing: false, generating: false, amend: false };
    await ops.doCommit(ctx, gp, () => {}, { push });
  }

  assert.equal(errorToasts.length, 2);
  assert.equal(errorToasts[0][0], "提交失败，正在由 AI 自动处理：pre-commit hook failed");
  assert.equal(errorToasts[0][1], "lint-js passed\nlint-vue failed");
  assert.equal(errorToasts[0][2].length, 0);
  assert.deepEqual(agentTasks.map((task) => task.cwd), projects.map((project) => project.cwd));

  const [commitTask, pushTask] = agentTasks;
  assert.match(commitTask.prompt, /Git 提交失败/);
  assert.match(commitTask.prompt, /pre-commit hook failed/);
  assert.match(commitTask.prompt, /lint-vue failed/);
  assert.doesNotMatch(commitTask.prompt, /\u001b\[/);
  assert.match(commitTask.prompt, /重新编写准确的提交信息/);
  assert.match(commitTask.prompt, /未授权推送，不得执行 git push/);
  assert.match(commitTask.prompt, /不得使用 --no-verify/);
  assert.match(pushTask.prompt, /用户执行了“提交并推送”/);
  assert.match(pushTask.prompt, /完成提交后执行 git push/);
});

test("自动启动 AI 失败时明确报错并提供重试操作", async () => {
  const ops = loadOps();
  const errorToasts = [];
  const ctx = {
    state: { cwd: "C:\\repo" },
    api: { gitProjCommit: async () => ({ ok: false, error: "hook failed" }) },
    toast() {},
    showErrorToast: (...args) => { errorToasts.push(args); },
    startAgentTask: async () => { throw new Error("agent unavailable"); },
  };

  await ops.doCommit(ctx, { cwd: "C:\\repo", committing: false, generating: false, amend: false }, () => {});

  assert.equal(errorToasts.length, 2);
  assert.equal(errorToasts[1][0], "AI 自动处理启动失败：agent unavailable");
  assert.equal(errorToasts[1][2][0].label, "重试 AI 处理并重新提交");
});

test("AI 恢复提示限制超长错误日志并保护无关改动", () => {
  const ops = loadOps();
  const prompt = ops._buildCommitRecoveryPrompt({
    cwd: "D:\\work",
    message: "feat: change",
    files: ["a.js"],
    amend: true,
    push: true,
    error: "hook failed",
    detail: `head-${"x".repeat(30000)}-tail`,
  });

  assert.match(prompt, /中间日志过长，已省略/);
  assert.match(prompt, /保留并尊重工作区中与本次提交无关的用户改动/);
  assert.match(prompt, /禁止自动 force push/);
  assert.ok(prompt.length < 30000);
});

test("推送拒绝后确认更新同一目标并只重试一次，固定原仓库", async () => {
  const target = { branch: "main", remote: "publish", remoteRef: "refs/heads/review" };
  const gp = { cwd: "/original", busy: null };
  const ops = loadOps({}, async (_ctx, destination) => {
    assert.deepEqual(destination, target);
    gp.cwd = "/another-tab";
    return { strategy: "merge", target: destination };
  });
  const calls = [];
  const ctx = {
    state: { cwd: "/fallback" },
    api: {
      gitProjPush: async (payload, cwd) => {
        calls.push(["push", payload, cwd]);
        return { ok: false, nonFastForward: true, target, error: "fetch first" };
      },
      gitProjPull: async (payload, cwd) => { calls.push(["pull", payload, cwd]); return { ok: true }; },
    },
    toast() {}, showErrorToast: (title) => calls.push(["error", title]),
  };
  await ops.doPush(ctx, gp, () => {});
  assert.deepEqual(calls.map((call) => call[0]), ["push", "pull", "push", "error"]);
  assert.ok(calls.slice(0, 3).every((call) => call[2] === "/original"));
  assert.deepEqual(calls[2][1].target, target);
});

test("取消更新、认证失败或更新冲突时不会重试推送", async () => {
  const target = { branch: "main", remote: "origin", remoteRef: "refs/heads/main" };
  for (const mode of ["cancel", "auth", "conflict"]) {
    const calls = [];
    const ops = loadOps({}, async () => {
      calls.push("dialog");
      return mode === "cancel" ? null : { strategy: "rebase", target };
    });
    const ctx = {
      state: { cwd: "/repo" },
      api: {
        gitProjPush: async () => { calls.push("push"); return { ok: false, nonFastForward: mode !== "auth", target }; },
        gitProjPull: async () => { calls.push("pull"); return { ok: false, conflict: true }; },
      },
      toast() {}, showErrorToast() {},
    };
    await ops.doPush(ctx, { busy: null }, () => {});
    assert.equal(calls.filter((call) => call === "push").length, 1);
    assert.equal(calls.includes("dialog"), mode !== "auth");
    assert.equal(calls.includes("pull"), mode === "conflict");
  }
});

test("提交遇到 Git 冲突状态只展示原生处理入口，不启动 AI", async () => {
  const ops = loadOps();
  let refreshed = false;
  await ops.doCommit({ state: { cwd: "/repo" }, toast() {}, showErrorToast() {},
    api: { gitProjCommit: async () => ({ ok: false, conflict: true, error: "unmerged" }) },
    startAgentTask() { assert.fail("冲突不应委派给 AI"); },
  }, {}, () => { refreshed = true; });
  assert.equal(refreshed, true);
});

test("切换标签后失败提交仍保留原仓库和 amend 意图", async () => {
  const ops = loadOps();
  const gp = { cwd: "/original", amend: true };
  let captured;
  await ops.doCommit({ state: { cwd: "/fallback" }, toast() {}, showErrorToast() {},
    api: { gitProjCommit: async (_payload, cwd) => {
      assert.equal(cwd, "/original");
      gp.cwd = "/new-tab";
      gp.amend = false;
      return { ok: false, error: "hook failed" };
    } },
    startAgentTask(payload) { captured = payload; },
  }, gp, () => {});
  assert.equal(captured.cwd, "/original");
  assert.match(captured.prompt, /修订上一条提交/);
});
