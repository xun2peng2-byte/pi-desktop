"use strict";

// 只能通过 test_run(ui=true) 运行；仓库与截图均使用该任务的隔离路径，不启动 AI 会话。
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { chromium } = require("playwright-core");
const { git, commit, repository } = require("./helpers/git-repository");

async function checkFlow(page, repos, artifacts) {
  const { local, remote } = repos;
  await page.waitForFunction(() => document.getElementById("boot-screen")?.classList.contains("hidden"));
  await page.locator("#about-overlay button").filter({ hasText: /^知道了$/ }).click();
  await page.evaluate((cwd) => WorkspaceTabs.openGitTab(cwd), local);
  await page.locator("#gp-push").waitFor();
  await page.locator("#gp-push").click();
  await page.locator("#gp-update-ok").waitFor();
  assert.match(await page.locator("#app-modal").innerText(), /推送被拒绝/);
  await page.screenshot({ path: path.join(artifacts, "git-update-dialog.png") });
  await page.locator("#gp-update-ok").click();
  await page.locator('[data-conflict-file="file.txt"]').waitFor();
  assert.equal(await page.locator("#gp-continue").isDisabled(), true);
  await page.locator('[data-conflict-file="file.txt"]').click();
  await page.locator("#gp-conflict-result").waitFor();
  assert.match(await page.locator("#gp-conflict-result").inputValue(), /<<<<<<< HEAD/);
  await page.screenshot({ path: path.join(artifacts, "git-conflict-editor.png") });
  await page.locator("#gp-conflict-result").fill("local and remote\n");
  await page.locator('[data-conflict-choice="edited"]').click();
  await page.waitForFunction(() => !document.getElementById("gp-continue")?.disabled);
  await page.locator("#gp-continue").click();
  await page.locator("#app-modal button").filter({ hasText: /^继续操作$/ }).click();
  await page.waitForFunction(() => !document.getElementById("gp-continue"));
  assert.equal(git(local, "show", "-s", "--format=%P").split(" ").length, 2);
  assert.equal(fs.readFileSync(path.join(local, "file.txt"), "utf8"), "local and remote\n");
  assert.notEqual(git(remote, "rev-parse", "main"), git(local, "rev-parse", "HEAD"));
  await page.locator("#gp-push").click();
  await page.waitForFunction(() => !document.getElementById("gp-push")?.disabled);
  assert.equal(git(remote, "rev-parse", "main"), git(local, "rev-parse", "HEAD"));
  await page.screenshot({ path: path.join(artifacts, "git-sync-complete.png") });
}

async function checkRebaseRetry(page, repos) {
  const { local, remote } = repos;
  await page.evaluate((cwd) => WorkspaceTabs.openGitTab(cwd), local);
  await page.locator("#gp-push").waitFor();
  await page.locator("#gp-push").click();
  await page.locator("#gp-update-strategy-trigger").click();
  await page.locator('#app-modal .pv-select-option[data-value="rebase"]').click();
  await page.locator("#gp-update-ok").click();
  await page.waitForFunction(() => !document.getElementById("gp-push")?.disabled);
  assert.equal(git(remote, "rev-parse", "main"), git(local, "rev-parse", "HEAD"));
  assert.equal(git(local, "show", "-s", "--format=%P").split(" ").length, 1);
  assert.ok(fs.existsSync(path.join(local, "remote.txt")));
  const before = git(local, "rev-parse", "HEAD");
  await page.locator("#gp-pull").click();
  await page.locator("#gp-update-cancel").click();
  assert.equal(git(local, "rev-parse", "HEAD"), before);
}

async function main() {
  assert.ok(process.env.PI_TEST_ROOT && process.env.PI_TEST_ARTIFACT_DIR && process.env.CDP_PORT, "需要 test_run 隔离环境");
  const cleanups = [];
  const repos = repository({ after: (fn) => cleanups.push(fn) });
  commit(repos.peer, "file.txt", "remote\n");
  git(repos.peer, "push");
  commit(repos.local, "file.txt", "local\n");
  const rebaseRepos = repository({ after: (fn) => cleanups.push(fn) });
  commit(rebaseRepos.peer, "remote.txt", "remote\n");
  git(rebaseRepos.peer, "push");
  commit(rebaseRepos.local, "local.txt", "local\n");
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${process.env.CDP_PORT}`);
  const page = browser.contexts()[0].pages().find((item) => item.url().includes("index.html"));
  assert.ok(page, "找不到应用页面");
  page.setDefaultTimeout(20000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  try {
    await checkFlow(page, repos, process.env.PI_TEST_ARTIFACT_DIR);
    await checkRebaseRetry(page, rebaseRepos);
    assert.deepEqual(errors, []);
    console.log("真实 UI 验证通过：合并冲突编辑并继续推送、选择 Rebase 自动更新重试、取消拉取不改变仓库");
  } catch (error) {
    await page.screenshot({ path: path.join(process.env.PI_TEST_ARTIFACT_DIR, "git-sync-failure.png") });
    fs.writeFileSync(path.join(process.env.PI_TEST_ARTIFACT_DIR, "git-sync-failure.html"), await page.content());
    fs.writeFileSync(path.join(process.env.PI_TEST_ARTIFACT_DIR, "git-sync-errors.json"), JSON.stringify(errors));
    throw error;
  } finally {
    await browser.close();
    cleanups.forEach((cleanup) => cleanup());
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
