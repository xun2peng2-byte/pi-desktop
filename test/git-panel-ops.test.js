"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

function loadOps(ui = {}) {
  const window = {};
  const context = {
    window,
    GitPanel: {
      _ui: {
        msgEl: () => ({ value: "fix: original message" }),
        checkedPaths: () => ["src/app.js"],
        updateCommitControls() {},
        ...ui,
      },
    },
    Event,
  };
  const source = fs.readFileSync(path.join(__dirname, "../src/renderer/git-panel-ops.js"), "utf8");
  vm.runInNewContext(source, context, { filename: "git-panel-ops.js" });
  return window.GitPanelOps;
}

test("提交失败提供 AI 修复、重新提交并推送操作", async () => {
  const ops = loadOps();
  let errorToast = null;
  let agentTask = null;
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
    showErrorToast: (...args) => { errorToast = args; },
    startAgentTask: async (payload) => { agentTask = payload; return true; },
  };
  const gp = { cwd: "C:\\repo", committing: false, generating: false, amend: false };

  await ops.doCommit(ctx, gp, () => {});

  assert.equal(errorToast[0], "提交失败：pre-commit hook failed");
  assert.equal(errorToast[1], "lint-js passed\nlint-vue failed");
  assert.equal(errorToast[2].length, 1);
  assert.equal(errorToast[2][0].label, "AI 处理并推送");

  await errorToast[2][0].run();
  assert.equal(agentTask.cwd, "C:\\repo");
  assert.match(agentTask.prompt, /Git 提交失败/);
  assert.match(agentTask.prompt, /pre-commit hook failed/);
  assert.match(agentTask.prompt, /lint-vue failed/);
  assert.doesNotMatch(agentTask.prompt, /\u001b\[/);
  assert.match(agentTask.prompt, /重新编写准确的提交信息/);
  assert.match(agentTask.prompt, /完成提交后执行 git push/);
  assert.match(agentTask.prompt, /不得使用 --no-verify/);
});

test("AI 恢复提示限制超长错误日志并保护无关改动", () => {
  const ops = loadOps();
  const prompt = ops._buildCommitRecoveryPrompt({
    cwd: "D:\\work",
    message: "feat: change",
    files: ["a.js"],
    amend: true,
    error: "hook failed",
    detail: `head-${"x".repeat(30000)}-tail`,
  });

  assert.match(prompt, /中间日志过长，已省略/);
  assert.match(prompt, /保留并尊重工作区中与本次提交无关的用户改动/);
  assert.match(prompt, /禁止自动 force push/);
  assert.ok(prompt.length < 30000);
});
