"use strict";

// Independent hidden Electron profile; never touches the user's projects or settings.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { _electron: electron } = require("playwright-core");
const { createLayout, buildTaskEnvironment } = require("../src/main/extensions/test-runner-core");

// 启动后「更新内容」弹窗异步打开（可能晚于 bootReady）：等它出现并正常关闭，避免挡住后续点击。
async function dismissReleaseNotes(page) {
  await page.evaluate(async () => {
    for (let attempt = 0; attempt < 30; attempt += 1) {
      if (!document.querySelector("#about-overlay").classList.contains("hidden")) return closeAboutDialog();
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  });
}

async function main() {
  const root = path.resolve(__dirname, "..");
  const layout = createLayout();
  const env = buildTaskEnvironment(process.env, layout);
  for (const directory of [env.APPDATA, env.LOCALAPPDATA].filter(Boolean)) fs.mkdirSync(directory, { recursive: true });
  delete env.ELECTRON_RUN_AS_NODE;
  const launch = () => electron.launch({ executablePath: require("electron"),
    args: [root, "--remote-debugging-port=0", `--user-data-dir=${layout.userData}`], cwd: root, env, timeout: 60000,
  });
  let app;
  const errors = [];
  try {
    app = await launch();
    let page = await app.firstWindow();
    page.on("pageerror", (error) => errors.push(error.message));
    await page.waitForFunction(() => typeof state !== "undefined" && state.bootReady, null, { timeout: 60000 });
    await dismissReleaseNotes(page);
    const initial = await page.evaluate(() => api.getGeneralSettings());
    await page.click("#btn-general-settings");
    await page.waitForSelector("#general-directory");
    assert.equal(await page.locator("#general-save").count(), 0, "设置自动保存，不再需要保存按钮");
    assert.equal(initial.settings.agentEnvironment, "native");
    assert.equal(initial.restartRequired, false);
    const newCwd = path.join(layout.root, "我的 空项目");
    fs.mkdirSync(newCwd);
    await page.fill("#general-directory", newCwd);
    const moved = ["btn-theme", "btn-sound", "btn-provider-manager", "kernel-switch-settings", "btn-system-proxy", "btn-extensions", "btn-remote-control", "btn-about", "settings-relaunch"];
    assert.equal(await page.evaluate((ids) => ids.every((id) => document.getElementById(id)?.closest("#general-settings-overlay")), moved), true);
    assert.equal(await page.locator("#btn-more-actions").count(), 0);
    await page.click("#general-tab-appearance");
    const initialSound = await page.getAttribute("#btn-sound", "aria-pressed");
    await page.click("#btn-sound");
    assert.notEqual(await page.getAttribute("#btn-sound", "aria-pressed"), initialSound);
    await page.click("#btn-theme");
    await page.waitForSelector("#appearance-overlay:not(.hidden)");
    assert.equal(await page.locator("#general-settings-overlay").isVisible(), false);
    await page.click("#appearance-close");
    await page.waitForSelector("#general-settings-overlay:not(.hidden)");
    assert.equal(await page.getAttribute("#general-tab-appearance", "aria-selected"), "true");
    await page.click("#general-tab-agents");
    await page.screenshot({ path: path.join(layout.artifactDir, "general-settings-agents.png") });
    for (const [button, panel, close] of [["btn-provider-manager", "providers-overlay", "pv-close"], ["btn-extensions", "extensions-overlay", "em-close"], ["kernel-switch-settings", "kernel-settings-overlay", "kernel-settings-close"]]) {
      await page.click(`#${button}`);
      await page.waitForSelector(`#${panel}:not(.hidden)`);
      assert.equal(await page.locator("#general-settings-overlay").isVisible(), false);
      await page.click(`#${close}`);
      await page.waitForSelector("#general-settings-overlay:not(.hidden)");
    }
    await page.click("#btn-remote-control");
    await page.waitForSelector("#remote-control-overlay:not(.hidden)");
    await page.locator("#remote-control-modal").getByRole("button", { name: "关闭", exact: true }).click();
    await page.waitForSelector("#general-settings-overlay:not(.hidden)");
    await page.click("#general-tab-application");
    await page.click("#btn-about");
    await page.waitForSelector("#about-close");
    await page.click("#about-close");
    await page.waitForSelector("#general-settings-overlay:not(.hidden)");
    await page.click("#general-tab-workspace");
    assert.equal(await page.inputValue("#general-directory"), newCwd, "child settings preserve the workspace value");
    // 目录输入框失焦（切换分类）时已自动保存
    await page.waitForFunction(() => document.querySelector("#general-status").textContent.includes("重启后应用"));
    assert.equal((await page.evaluate(() => api.getGeneralSettings())).settings.emptyProjectCwd, newCwd);
    assert.equal((await page.evaluate(() => api.init())).emptyProjectCwd, initial.activeSettings.emptyProjectCwd);
    await page.click("#general-close");
    await page.click("#btn-general-settings");
    await page.waitForSelector("#general-directory");
    assert.equal(await page.inputValue("#general-directory"), newCwd);
    await page.fill("#general-directory", "relative-path");
    await page.press("#general-directory", "Enter");
    await page.waitForSelector("#general-error:not([hidden])");
    assert.equal((await page.evaluate(() => api.getGeneralSettings())).settings.emptyProjectCwd, newCwd);
    await page.fill("#general-directory", newCwd);
    await page.press("#general-directory", "Enter");
    await page.waitForSelector("#general-error[hidden]", { state: "attached" });
    await page.screenshot({ path: path.join(layout.artifactDir, "general-settings.png") });
    // Verify selection widgets are interactive and conditionally reveal the distro picker.
    if (initial.platform === "win32") {
      await page.click('[aria-label="智能体环境"].pv-select-trigger');
      await page.click('#pv-select-menu-general-environment [data-value="wsl"]');
      assert.equal(await page.locator("#general-wsl-row").isVisible(), true);
      await page.click('[aria-label="智能体环境"].pv-select-trigger');
      await page.click('#pv-select-menu-general-environment [data-value="native"]');
    }
    await page.click('[aria-label="默认文件打开应用"].pv-select-trigger');
    await page.click('#pv-select-menu-general-opener [data-value="custom"]');
    assert.equal(await page.locator("#general-custom-row").isVisible(), true);
    await page.fill("#general-custom", process.execPath);
    await page.press("#general-custom", "Enter");
    await page.waitForFunction(() => document.querySelector("#general-status").textContent.includes("保存"));
    assert.equal((await page.evaluate(() => api.getGeneralSettings())).settings.defaultFileOpener, "custom");
    await app.close();
    app = await launch();
    page = await app.firstWindow();
    page.on("pageerror", (error) => errors.push(error.message));
    await page.waitForFunction(() => typeof state !== "undefined" && state.bootReady, null, { timeout: 60000 });
    await dismissReleaseNotes(page);
    const restarted = await page.evaluate(() => api.init());
    assert.equal(restarted.emptyProjectCwd, newCwd);
    assert.equal(restarted.cwd, newCwd);
    assert.equal(restarted.projects.includes(newCwd), false);
    assert.equal((await page.evaluate(() => api.getGeneralSettings())).restartRequired, false);
    assert.notEqual(await page.getAttribute("#btn-sound", "aria-pressed"), initialSound);
    for (const id of ["btn-command-palette", "btn-terminal", "btn-notifications", "btn-general-settings"]) {
      assert.equal(await page.locator(`#titlebar #tabbar #${id}`).isVisible(), true);
    }
    assert.equal(await page.locator("#general-settings-overlay #btn-session-manager").count(), 1);
    await page.click("#wtab-add");
    await page.click('#wtab-add-pop [data-kind="usage"]');
    await page.waitForFunction(() => UsagePanel.isOpen());
    await page.keyboard.press(process.platform === "darwin" ? "Meta+K" : "Control+K");
    await page.fill("#command-palette-input", "数据库");
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => DbPanel.isOpen());
    await page.click("#btn-new-session");
    await page.waitForFunction((cwd) => state.cwd === cwd, newCwd);
    assert.deepEqual(errors, []);
    console.log(JSON.stringify({ ok: true, checks: ["settings categories", "all settings entries", "child dialog return", "unsaved draft preserved", "sound toggle persists", "page buttons", "invalid directory rejected", "WSL selector", "custom opener", "persistence", "workspace after restart", "new empty session"], artifactDir: layout.artifactDir }));
  } finally { await app?.close().catch(() => {}); }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
