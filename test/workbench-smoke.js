"use strict";

/* global document, window, state, WorkspaceTabs, LazyPanels, KeyboardEvent, TerminalWorkspace */
// An isolated, hidden GUI test. All state, fixture Git and SQLite files stay
// in a private temporary tree. No configured accounts or remote hosts needed.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync, spawn } = require("node:child_process");
const { setTimeout: delay } = require("node:timers/promises");
const { chromium } = require("playwright-core");
const { benchmarkEnvironment, devRuntime, seedConfig } = require("../tools/perf-smoke");

async function smoke() {
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-workbench-"));
  const project = path.join(runDir, "project");
  const profile = path.join(runDir, "udd");
  fs.mkdirSync(project);
  fs.mkdirSync(profile);
  seedConfig(runDir, project);
  const git = (...argv) => execFileSync("git", argv, { cwd: project, windowsHide: true, stdio: "ignore" });
  git("init");
  git("config", "user.name", "Pi test");
  git("config", "user.email", "pi@example.invalid");
  fs.writeFileSync(path.join(project, "one.ts"), "export const orderCount: number = 1;\n");
  fs.writeFileSync(path.join(project, "two.ts"), 'import {orderCount} from "./one";\nconst x: string = orderCount;\n');
  git("add", "-A");
  git("commit", "-m", "test fixture");
  fs.appendFileSync(path.join(project, "one.ts"), "// stash fixture\n");
  git("stash", "push", "-m", "fixture-stash");
  const dbfile = path.join(runDir, "test.db");
  const db = new (require("node:sqlite").DatabaseSync)(dbfile);
  db.exec("CREATE TABLE users(id INTEGER PRIMARY KEY); CREATE TABLE orders(id INTEGER PRIMARY KEY,user_id INTEGER); CREATE VIEW current_orders AS SELECT * FROM orders; CREATE TRIGGER check_orders AFTER INSERT ON orders BEGIN SELECT 1; END;");
  db.close();
  const runtime = process.argv[2] ? { command: process.argv[2], args: [] } : devRuntime();
  const env = benchmarkEnvironment(runDir, "", 0);
  delete env.PI_DESKTOP_SMOKE_JS;
  if (process.argv[2]) {
    env.PI_DESKTOP_SMOKE_JS = "window.packagedSmokeInjected = true";
    env.PI_DESKTOP_SMOKE_THEME = "bad-theme";
    env.PI_DESKTOP_SMOKE_QUIT_MS = "150000";
  }
  const app = spawn(runtime.command, [...runtime.args, "--remote-debugging-port=0", "--disable-background-timer-throttling", "--disable-renderer-backgrounding", "--user-data-dir=" + profile],
    { cwd: path.resolve(__dirname, ".."), env, windowsHide: true, stdio: ["ignore", "ignore", "pipe"] });
  console.log("isolated test pid", app.pid);
  let errors = "";
  app.stderr.on("data", data => { errors = (errors + data).slice(-3000); });
  const closed = new Promise(resolve => app.once("exit", resolve));
  let browser;
  let ok = false;
  try {
    let port;
    for (let i = 0; i < 300 && !port; i++) {
      const id = await fs.promises.readFile(path.join(profile, "DevToolsActivePort"), "utf8").catch(() => "");
      port = Number(id.split("\n")[0]);
      if (app.exitCode != null) throw Error("app exited " + app.exitCode);
      if (!port) await delay(80);
    }
    assert.ok(port);
    browser = await chromium.connectOverCDP("http://127.0.0.1:" + port);
    const ctx = browser.contexts()[0];
    const page = ctx.pages()[0] || await ctx.waitForEvent("page", { timeout: 5000 });
    const pageErrors = [];
    page.on("pageerror", error => { pageErrors.push(error.message); console.error(error); });
    page.on("console", message => { if (message.type() === "error") console.log("renderer", message.text().slice(0, 280)); });
    page.setDefaultTimeout(12000);
    page.on("dialog", dialog => dialog.accept());
    await page.waitForFunction(() => globalThis.piDesktop && typeof state === "object" && state.connected, null, { timeout: 40000 });
    const snapshot = await page.evaluate(() => ({ cwd: state.cwd, theme: document.documentElement.dataset.theme,
      injected: globalThis.packagedSmokeInjected, count: Object.keys(globalThis.piDesktop).length }));
    console.log("startup", snapshot);
    assert.equal(snapshot.cwd.toLowerCase(), project.toLowerCase());
    assert.notEqual(snapshot.theme, "bad-theme");
    assert.ok(!snapshot.injected);
    const save = await page.evaluate(filePath => globalThis.piDesktop.dbSaveSource({ type: "sqlite", name: "Local orders", filePath }), dbfile);
    assert.ok(save.ok, save.error);
    const sql = await page.evaluate(id => globalThis.piDesktop.dbSchemaObjects(id, {}), save.source.id);
    assert.equal(sql.objects.length, 2, sql.error);
    console.log("SQLite DDL", sql.objects.map(o => o.kind));
    const palette = async (query, label) => {
      await page.evaluate(() => document.getElementById("btn-command-palette").click());
      await page.locator("#command-palette-input").fill(query);
      await page.locator(".command-palette-item").filter({ hasText: label }).first().click();
    };
    const dismiss = async () => {
      await page.locator("dialog.wb-dialog .wb-head button").last().click();
      await page.waitForFunction(() => !document.querySelector("dialog.wb-dialog"));
    };
    await palette("定时", "定时任务");
    await page.locator("dialog.wb-dialog input[placeholder='任务名称']").waitFor();
    const ruleCount = await page.evaluate(async () => (await globalThis.piDesktop.automation({ action: "list" })).rules.length);
    assert.equal(ruleCount, 0);
    // The profile is isolated and temporary. Exercise a manual action only.
    const local = await page.evaluate(async cwd => {
      const api = globalThis.piDesktop;
      const call = async (fn, params) => {
        const result = await fn(params);
        if (!result.ok) throw new Error(result.error);
        return result;
      };
      const { rules } = await call(api.automation, { action: "save", rule: {
        title: "local-only test", trigger: "cron", cron: "0 5 * * *", action: "notify", cwd,
      } });
      if (rules[0].enabled) throw Error("unexpected active rule");
      const { history } = await call(api.automation, { action: "run", id: rules[0].id });
      await call(api.automation, { action: "remove", id: rules[0].id });
      const memory = params => call(api.memoryRequest, { ...params, cwd });
      await memory({ action: "configure", patch: { enabled: true, vectors: true } });
      const { item } = await memory({ action: "save", scope: "project", title: "Orders", text: "Use orderCount to count orders." });
      const hit = await memory({ action: "search", query: "orderCount" });
      await memory({ action: "delete", id: item.id, revision: item.revision });
      const empty = await memory({ action: "search", query: "orderCount" });
      return [history[0].status, hit.items[0]?.title, empty.items.length];
    }, project);
    assert.deepEqual(local, ["成功", "Orders", 0]);
    console.log("manual rule, project memory recall and deletion");
    await dismiss();
    await palette("协作任务", "协作任务");
    await page.locator("dialog .wb-status").filter({ hasText: "代理进程" }).waitFor();
    await dismiss();
    await palette("储藏", "储藏列表");
    await page.locator("dialog .wb-code").filter({ hasText: "stash fixture" }).waitFor();
    await dismiss();
    console.log("tasks, worker status, stash preview");
    for (const name of ["one.ts", "two.ts"]) {
      await palette(name, name);
      await page.locator("#ep-stage .cm-content").filter({ hasText: name === "one.ts" ? "export const" : "import" }).first().waitFor();
    }
    const widths = await page.evaluate(() => {
      const panel = document.getElementById("editor-panel");
      const project = panel.querySelector("#ep-proj-name");
      const label = project.textContent, previous = panel.style.width;
      const maximum = Math.floor(panel.getBoundingClientRect().width);
      const samples = [...new Set([maximum, 920, 790, 735, 560, 420, 340].filter(w => w <= maximum))];
      try {
        project.textContent = "Long-project-name-for-a-narrow-editor-panel-项目名称过长时截断";
        for (const width of samples) {
          panel.style.width = width + "px";
          const head = panel.querySelector(".ep-head").getBoundingClientRect();
          for (const btn of panel.querySelectorAll(".ep-head .ui-panel-actions > button, #ep-proj-btn")) {
            const r = btn.getBoundingClientRect();
            const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
            if (r.left < head.left || r.right > head.right + 1 || r.width < 20 || !btn.contains(hit))
              throw new Error("Editor " + width + "px " + btn.id + " covered by " + (hit?.id || hit?.className));
          }
        }
        return samples;
      } finally {
        panel.style.width = previous;
        project.textContent = label;
      }
    });
    console.log("editor toolbar hit testing", widths);
    await page.locator("#ep-split").click();
    await page.waitForFunction(() => document.querySelectorAll(".ep-split-grid .cm-content").length === 2);
    await page.locator("#ep-lang").click();
    await page.locator("dialog .wb-list").filter({ hasText: "TS2322" }).waitFor();
    await dismiss();
    await page.locator("#ep-project-search").click();
    await page.locator("dialog input[placeholder='搜索文字']").fill("orderCount");
    await page.locator("dialog input[placeholder='搜索文字']").press("Enter");
    await page.locator("dialog .wb-status").filter({ hasText: "3 处" }).waitFor();
    await page.locator("dialog input[placeholder^='替换为']").fill("itemCount");
    await page.getByRole("button", { name: "全选 / 清空" }).click();
    const replace = page.getByRole("button", { name: "替换所选文件" });
    await replace.click();
    await page.locator("dialog.wb-confirm").getByRole("button", { name: "取消" }).click();
    assert.match(fs.readFileSync(path.join(project, "one.ts"), "utf8"), /orderCount/);
    await replace.click();
    await page.locator("dialog.wb-confirm").getByRole("button", { name: "继续" }).click();
    await page.locator("dialog .wb-status").filter({ hasText: "已替换 3 处" }).waitFor();
    for (const file of ["one.ts", "two.ts"]) {
      assert.match(fs.readFileSync(path.join(project, file), "utf8"), /itemCount/);
    }
    await page.waitForFunction(() => Array.from(document.querySelectorAll(".ep-split-grid .cm-content"))
      .filter(el => el.textContent.includes("itemCount")).length === 2);
    await dismiss();
    await page.locator("#ep-history").click();
    await page.locator("dialog .wb-list").filter({ hasText: "test fixture" }).waitFor();
    await dismiss();
    console.log("editor, split, TypeScript, project search, history");
    await page.evaluate(async () => {
      for (const name of ["TerminalWorkspace", "GitPanel", "DbPanel", "SshWorkspace"]) {
        if (window[name]?.load) await window[name].load();
      }
      WorkspaceTabs.newDbTab();
      await LazyPanels.loadSequential(["db-panel-er.js", "db-panel-design.js", "db-panel-compare.js"]);
    });
    const er = await page.evaluate(async sourceId => {
      const api = globalThis.piDesktop;
      const panel = { groupsOf: async () => [] };
      const { el } = window.DbEr.create({ ctx: { api }, panel, tab: { sourceId, dialect: "sqlite" } });
      document.body.append(el);
      for (let i = 0; i < 60 && !el.querySelector(".dber-table"); i++) await new Promise(r => setTimeout(r, 50));
      el.querySelector(".dber-infer input").click();
      await new Promise(r => setTimeout(r, 100));
      const result = [el.querySelectorAll(".dber-table").length, el.querySelectorAll(".dber-virtual").length];
      el.remove();
      return result;
    }, save.source.id);
    assert.deepEqual(er, [2, 1]);
    await page.evaluate(async sourceId => {
      const { inspectSchema } = await import("./workbench/schema.mjs");
      const scope = { sourceId, name: "Local orders", group: "main" };
      await inspectSchema(globalThis.piDesktop, scope, scope);
    }, save.source.id);
    const ddl = page.locator("dialog.wb-dialog .wb-ddl");
    await page.locator("dialog.wb-dialog .wb-list button").filter({ hasText: "current_orders" }).click();
    await ddl.locator(".wb-ddl-line").filter({ hasText: "CREATE VIEW" }).first().waitFor();
    await page.locator("dialog.wb-dialog .wb-list button").filter({ hasText: "表 · orders" }).click();
    await ddl.locator(".wb-ddl-line").filter({ hasText: "CREATE TABLE" }).first().waitFor();
    await dismiss();
    const raster = await page.evaluate(async () => {
      const mod = await import("./workbench/relations.mjs");
      const png = await mod.rasterize('<svg xmlns="http://www.w3.org/2000/svg" width="80" height="50"><rect width="80" height="50" fill="red"/></svg>', 80, 50);
      return Array.from(png.slice(0, 4));
    });
    assert.deepEqual(raster, [137, 80, 78, 71]);
    await page.evaluate(profileId => WorkspaceTabs.openTerminal({ cwd: state.cwd, profileId }),
      process.platform === "win32" ? "cmd" : "bash");
    await page.waitForFunction(() => document.querySelector("#tw-canvas .tw-pane .xterm"));
    await page.evaluate(() => document.getElementById("tw-search-btn").click());
    await page.locator("#tw-canvas [data-pane-search-input]").first().waitFor();
    await page.evaluate(() => {
      document.querySelector('#tw-canvas [data-pane-action="close-search"]').click();
      document.getElementById("tw-history-btn").click();
    });
    await page.locator("#tw-canvas [data-ih-input]").first().waitFor();
    await page.evaluate(() => {
      document.querySelector("#tw-canvas [data-ih-input]").dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      document.getElementById("tw-palette-btn").click();
    });
    await page.waitForFunction(() => document.querySelector("#tw-palette-input"));
    await page.evaluate(() => {
      const split = [...document.querySelectorAll(".tw-pal-row")].find(row => row.textContent.includes("向右分屏"));
      if (!split) throw new Error("Missing terminal split command");
      split.click();
    });
    await page.waitForFunction(() => document.querySelectorAll("#tw-canvas .tw-pane .xterm").length === 2);
    await page.evaluate(() => TerminalWorkspace.openRightDrawer("outputs"));
    await page.waitForFunction(() => document.querySelector("#tw-right-drawer")?.textContent.includes("产物"));
    console.log("terminal search, history, command palette, local PTY split and output drawer");
    await page.evaluate(() => WorkspaceTabs.showPanel("git"));
    await page.locator("#gp-stashes").waitFor();
    console.log("lazy panels, inferred ER, PNG, Git");
    assert.deepEqual(pageErrors, []);
    const opened = ctx.waitForEvent("page");
    await page.evaluate(() => globalThis.piDesktop.detachTab({ nonce: "workbench-test" }));
    const mini = await opened;
    await mini.waitForFunction(() => !!globalThis.piDesktop && typeof state === "object");
    await page.evaluate(() => globalThis.piDesktop.closeWindow()).catch(() => {});
    if (!page.isClosed()) await page.waitForEvent("close", { timeout: 4000 }).catch(() => {});
    assert.equal(page.isClosed(), true);
    assert.equal(app.exitCode, null);
    assert.ok(await mini.evaluate(async () => (await globalThis.piDesktop.automation({ action: "list" })).ok));
    console.log("popout backend survived main window close");
    await mini.evaluate(() => globalThis.piDesktop.closeWindow()).catch(() => {});
    // Release the debugging connection as soon as the last webContents
    // closes. Keep waiting on the actual Electron process to detect leaks.
    await browser.close().catch(() => {});
    browser = null;
    const code = await Promise.race([closed, delay(15000, "timeout", { ref: false })]);
    assert.equal(code, 0);
    ok = true;
  } catch (error) {
    console.error("logs", runDir, errors);
    console.error((await fs.promises.readFile(path.join(runDir, "smoke.log"), "utf8").catch(() => "")).slice(-1200));
    const page = browser?.contexts()[0]?.pages()[0];
    if (page) {
      console.log(await page.evaluate(() => ({ text: document.body.innerText.slice(-380), dialogs: [...document.querySelectorAll("dialog")].map(d => d.innerText.slice(-420)) })).catch(() => null));
      await page.screenshot({ path: path.join(runDir, "failure.png"), timeout: 3000 }).catch(() => {});
    }
    throw error;
  } finally {
    await browser?.close().catch(() => {});
    if (app.exitCode == null) app.kill();
    await closed;
    if (ok) fs.rmSync(runDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 200 });
  }
}
smoke().catch(error => { console.error(error); process.exitCode = 1; });
