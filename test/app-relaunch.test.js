"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const root = path.join(__dirname, "..");
const read = (file) => fs.readFileSync(path.join(root, file), "utf8");

test("sidebar and settings restart buttons share the isolated app relaunch IPC", () => {
  const html = read("src/renderer/index.html");
  const renderer = read("src/renderer/app-updates.js");
  const preload = read("src/main/preload.js");
  const updateController = read("src/main/update-controller.js");

  assert.match(html, /id="app-relaunch"[^>]+aria-label="一键重启应用"/);
  const sidebarTools = html.slice(html.indexOf('class="sidebar-bottom-tools"'), html.indexOf("</aside>"));
  assert.match(sidebarTools, /id="app-relaunch"/);
  assert.equal(html.match(/id="app-relaunch"/g).length, 1);
  assert.match(html, /id="settings-relaunch"[^>]+aria-label="一键重启应用"/);
  assert.match(renderer, /btnSettingsRelaunch\.addEventListener\("click", \(\) => requestAppRelaunch\(\)\)/);
  assert.match(renderer, /btnRelaunch\.addEventListener\("click", \(\) => requestAppRelaunch\(\)\)/);
  assert.match(renderer, /await api\.relaunch\(\)/);
  assert.match(preload, /relaunch: \(\) => ipcRenderer\.invoke\("app:relaunch"\)/);
  assert.match(updateController, /this\.ipcMain\.handle\("app:relaunch", \(\) => this\.scheduleRelaunch\(\)\)/);
});

test("app relaunch scheduling is guarded and preserves the external updater restart", () => {
  const updateController = read("src/main/update-controller.js");

  assert.match(updateController, /if \(this\.relaunchScheduled\) return \{ ok: true, alreadyScheduled: true \}/);
  assert.match(updateController, /if \(!this\.httpRestartPending\) this\.app\.relaunch\(\)/);
  assert.match(updateController, /this\.killAllChannels\(\)[\s\S]*this\.app\.exit\(0\)/);
});

test("app relaunch saves running sessions before stopping their channels", async () => {
  const { UpdateController } = require("../src/main/update-controller");
  const calls = [];
  const controller = new UpdateController({
    app: { relaunch: () => calls.push("relaunch"), exit: () => calls.push("exit") },
    ipcMain: { handle() {} },
    updater: {},
    sendToRenderer() {},
    saveRestartRecovery: () => calls.push("save"),
    killAllChannels: () => calls.push("kill"),
  });

  controller.scheduleRelaunch();
  await new Promise((resolve) => setTimeout(resolve, 450));
  assert.deepEqual(calls, ["save", "kill", "relaunch", "exit"]);
});
