"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const root = path.join(__dirname, "..");
const read = (file) => fs.readFileSync(path.join(root, file), "utf8");

test("titlebar restart button is wired through the isolated app relaunch IPC", () => {
  const html = read("src/renderer/index.html");
  const renderer = read("src/renderer/app.js");
  const preload = read("src/main/preload.js");
  const main = read("src/main/main.js");

  assert.match(html, /id="app-relaunch"[^>]+aria-label="一键重启应用"/);
  assert.match(renderer, /btnRelaunch\.addEventListener\("click", \(\) => requestAppRelaunch\(\)\)/);
  assert.match(renderer, /await api\.relaunch\(\)/);
  assert.match(preload, /relaunch: \(\) => ipcRenderer\.invoke\("app:relaunch"\)/);
  assert.match(main, /ipcMain\.handle\("app:relaunch", scheduleAppRelaunch\)/);
});

test("app relaunch scheduling is guarded and preserves the external updater restart", () => {
  const main = read("src/main/main.js");

  assert.match(main, /if \(relaunchScheduled\) return \{ ok: true, alreadyScheduled: true \}/);
  assert.match(main, /if \(!pendingHttpRestart\) app\.relaunch\(\)/);
  assert.match(main, /killAllChannels\(\)[\s\S]*app\.exit\(0\)/);
});
