// test_run(ui=true)：真实项目 IPC / 频道切换，测试目录与截图均按任务隔离。
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { chromium } = require("playwright-core");

const PORT = process.env.CDP_PORT;
const ROOT = process.env.PI_TEST_ROOT;
const ARTIFACTS = process.env.PI_TEST_ARTIFACT_DIR;
const TIMEOUT_MS = 30000;
const EXTRA_PROJECT_COUNT = 12;
const COMPACT_VIEWPORT = { width: 620, height: 740 };

async function screenshot(page, name) {
  await page.screenshot({ path: path.join(ARTIFACTS, `${name}.png`), scale: "css", animations: "disabled" });
}

async function prepare(page) {
  page.setDefaultTimeout(TIMEOUT_MS);
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.locator("#boot-screen").waitFor({ state: "hidden" });
  await page.locator("#release-notes-close").click();
  const projects = ["pi-desktop", "death_service", "team-a/shared", "team-b/shared", "special & project"]
    .concat(Array.from({ length: EXTRA_PROJECT_COUNT }, (_, index) => `project-${index}`))
    .map((name) => path.join(ROOT, "projects", name));
  for (const cwd of projects) fs.mkdirSync(cwd, { recursive: true });
  await page.evaluate(async (cwds) => {
    for (const cwd of cwds) await window.piDesktop.addProject(cwd);
    await reloadProjects();
  }, projects);
  return projects;
}

async function open(page) {
  await page.locator("#session-project-picker").click();
  await page.locator("#project-switcher").waitFor({ state: "visible" });
  await page.waitForFunction(() => document.activeElement.id === "project-switcher-search");
  assert.equal(await page.locator("#session-project-picker").getAttribute("aria-expanded"), "true");
}

async function choose(page, cwd) {
  await open(page);
  await page.locator("#project-switcher-search").fill(cwd);
  await page.locator("#project-switcher-list button").click();
  await ready(page, cwd);
}

async function ready(page, cwd) {
  await page.waitForFunction((expected) => state.cwd === expected && state.connected && !state.projectConnecting, cwd);
  assert.equal(await page.locator("#session-project-label").textContent(), path.basename(cwd));
  assert.equal(await page.locator("#session-project-picker").getAttribute("aria-expanded"), "false");
  assert.ok(!(await page.locator("#project-switcher").isVisible()));
  assert.equal(await page.locator("#project-list .project-item.active").getAttribute("data-cwd"), cwd);
}

async function checkSearchAndKeyboard(page, projects) {
  const search = page.locator("#project-switcher-search");
  const rows = page.locator("#project-switcher-list button");
  await open(page);
  await search.fill(" SHARED ");
  assert.equal(await rows.count(), 2, "同名项目均可搜索，路径用于区分");
  assert.deepEqual((await rows.locator("small").allTextContents()).sort(), projects.slice(2, 4).sort());
  await search.fill("team-b");
  assert.equal(await rows.count(), 1);
  await search.fill("& project");
  assert.equal(await rows.locator(".project-switcher-name > span").textContent(), "special & project");
  assert.equal(await rows.locator("project").count(), 0, "路径必须转义而非解析为 HTML");
  const original = await page.evaluate(() => state.cwd);
  await search.fill("no-such-project");
  assert.equal(await rows.count(), 0);
  await page.keyboard.press("Enter");
  assert.equal(await page.evaluate(() => state.cwd), original);
  assert.ok(await page.locator('#project-switcher-list [role="status"]').isVisible());
  await search.fill("DEATH_SERVICE");
  await page.keyboard.press("ArrowDown");
  assert.equal(await page.evaluate(() => document.activeElement.dataset.cwd), projects[1]);
  await page.keyboard.press("Enter");
  await ready(page, projects[1]);
  await open(page);
  await page.keyboard.press("Escape");
  assert.equal(await page.evaluate(() => document.activeElement.id), "session-project-picker");
  assert.equal(await page.locator("#session-project-picker").getAttribute("aria-expanded"), "false");
  await page.keyboard.press("Space");
  await search.waitFor({ state: "visible" });
  assert.equal(await search.inputValue(), "", "重开菜单清空上次搜索");
  await page.locator("#session-name").click();
  assert.ok(!(await page.locator("#project-switcher").isVisible()));
  console.log("✓ 名称/路径搜索、同名路径区分、HTML 转义、空结果及键盘操作");
}

async function checkSwitching(page, projects) {
  await choose(page, projects[0]);
  const file = await page.evaluate(() => state.activeFile);
  await open(page);
  await page.evaluate(() => WorkspaceTabs.sync());
  assert.equal(await page.evaluate(() => document.activeElement.id), "project-switcher-search", "后台标签同步不能抢走项目搜索焦点");
  assert.equal(await page.locator('#project-switcher-list [aria-current="true"]').getAttribute("data-cwd"), projects[0]);
  await page.locator('#project-switcher-list [aria-current="true"]').click();
  assert.equal(await page.evaluate(() => state.activeFile), file, "选择当前项目不创建会话");
  await page.locator("#input").fill("项目切换时保留未发送草稿");
  await choose(page, projects[1]);
  assert.equal(await page.locator("#input").evaluate((element) => element.value), "项目切换时保留未发送草稿");
  await page.locator("#input").fill("");
  await open(page);
  await page.locator("#project-switcher-search").fill(projects[2]);
  await page.keyboard.press("Enter");
  await choose(page, projects[0]);
  await page.evaluate(() => Promise.all([projectConnectPromise, refreshSessions()]));
  await ready(page, projects[0]);
  await open(page);
  await page.locator('#project-switcher [data-action="unscoped"]').click();
  await page.waitForFunction(() => state.cwd === state.emptyProjectCwd && state.connected && !state.projectConnecting);
  assert.equal(await page.locator("#session-project-label").textContent(), "空项目");
  await open(page);
  assert.equal(await page.locator('#project-switcher [data-action="unscoped"]').getAttribute("aria-current"), "true");
  await page.keyboard.press("Escape");
  await choose(page, projects[0]);
  console.log("✓ 真实频道切换、同项目不新建、草稿保留、快速切换及无项目模式");
}

async function checkConversationFollowsProject(page, projects) {
  const root = await page.evaluate(async () => (await piDesktop.getSessionManagerData()).root);
  const dir = path.join(root, "project-switcher-fixture");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "saved-conversation.jsonl");
  const timestamp = new Date().toISOString();
  const text = "跨项目延续会话的回归消息";
  fs.writeFileSync(file, [
    { type: "session", version: 3, id: "project-switcher-fixture", timestamp, cwd: projects[0] },
    { type: "message", id: "initial-user", parentId: null, timestamp,
      message: { role: "user", content: text, timestamp: Date.now() } },
  ].map((entry) => JSON.stringify(entry)).join("\n") + "\n");
  await page.evaluate(async (source) => {
    const result = await piDesktop.switchSession(source);
    if (!result.ok) throw new Error(result.error);
    applyConnectData(result.data);
  }, file);
  await page.waitForFunction((source) => state.activeFile === source && state.activeMsgCount > 0, file);
  await page.locator("#input").fill("仍未发送的草稿");
  await choose(page, projects[1]);
  const after = await page.evaluate(() => ({ file: state.activeFile, cwd: state.cwd, count: state.activeMsgCount }));
  assert.notEqual(after.file, file, "新项目使用独立会话文件，原会话不被覆盖");
  assert.equal(after.cwd, projects[1]);
  assert.equal(after.count, 1, "目标项目继续当前对话，而非切到该项目原有会话");
  assert.equal(await page.locator("#input").evaluate((element) => element.value), "仍未发送的草稿");
  assert.ok((await page.locator("#chat").textContent()).includes(text));
  assert.ok(fs.existsSync(file), "原始历史保留供回溯");
  const header = JSON.parse(fs.readFileSync(after.file, "utf8").split("\n")[0]);
  assert.equal(header.cwd, projects[1]);
  console.log("✓ 顶栏选择项目延续当前对话及草稿，目标会话绑定新工作目录");
}

async function checkLayout(page) {
  for (const theme of ["light", "dark"]) {
    await page.evaluate((value) => { document.documentElement.dataset.theme = value; }, theme);
    await open(page);
    const list = await page.locator("#project-switcher-list").evaluate((element) => ({
      height: element.clientHeight, scrollHeight: element.scrollHeight,
    }));
    assert.ok(list.scrollHeight > list.height, "多项目时列表独立滚动");
    await screenshot(page, `project-switcher-${theme}`);
    await page.keyboard.press("Escape");
  }
  await page.locator("#btn-sidebar").click();
  await page.setViewportSize(COMPACT_VIEWPORT);
  await open(page);
  const rect = await page.locator("#project-switcher").boundingBox();
  assert.ok(rect.x >= 0 && rect.x + rect.width <= COMPACT_VIEWPORT.width);
  assert.ok(rect.y >= 0 && rect.y + rect.height <= COMPACT_VIEWPORT.height);
  await screenshot(page, "project-switcher-compact");
  await page.keyboard.press("Escape");
  await page.locator("#session-project-picker").focus();
  await page.keyboard.press("ArrowDown");
  await page.locator("#project-switcher-search").waitFor({ state: "visible" });
  await page.locator('#project-switcher [data-action="unscoped"]').focus();
  await page.keyboard.press("Tab");
  assert.ok(!(await page.locator("#project-switcher").isVisible()), "Tab 离开后关闭菜单");
  console.log("✓ 深浅主题、滚动列表、收起侧栏、窄窗口及焦点退出");
}

async function main() {
  assert.ok(PORT && ROOT && ARTIFACTS, "请通过 test_run(ui=true) 运行");
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
  const page = browser.contexts().flatMap((context) => context.pages()).find((item) => item.url().includes("index.html"));
  assert.ok(page, "找不到 PI Desktop 页面");
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  try {
    const projects = await prepare(page);
    await checkSearchAndKeyboard(page, projects);
    await checkSwitching(page, projects);
    await checkConversationFollowsProject(page, projects);
    await checkLayout(page);
    assert.deepEqual(errors, []);
    console.log("顶部项目切换检查全部通过");
  } catch (error) {
    await screenshot(page, "project-switcher-failure").catch(() => {});
    fs.writeFileSync(path.join(ARTIFACTS, "project-switcher-errors.json"), JSON.stringify({ error: error.stack, errors }, null, 2));
    throw error;
  } finally {
    await browser.close();
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
