"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { registerGitIpc } = require("../src/main/git-ipc");

test("workspace review IPC uses its explicit project cwd", async () => {
  const handlers = new Map();
  const calls = [];
  const ipcMain = { handle: (name, handler) => handlers.set(name, handler) };
  const git = {
    workspaceChanges: async (cwd) => { calls.push(["changes", cwd]); return { ok: true, files: [] }; },
    diff: async (cwd, options) => { calls.push(["diff", cwd, options]); return { ok: true, diff: "" }; },
  };
  registerGitIpc({
    ipcMain,
    app: { on() {} },
    git,
    operations: {},
    packager: null,
    publisher: null,
    getCwd: () => "C:/routed-git-tab",
    contextCwds: new Map(),
  });

  assert.deepEqual(await handlers.get("gitproj:workspaceChanges")({}, " C:/active-project "), { ok: true, files: [] });
  await handlers.get("gitproj:workspaceDiff")({}, "C:/active-project", { file: "src/app.js" });
  await handlers.get("gitproj:workspaceDiff")({}, "C:/active-project", { file: "new.txt", untracked: true });
  assert.deepEqual(calls, [
    ["changes", "C:/active-project"],
    ["diff", "C:/active-project", { file: "src/app.js", head: true }],
    ["diff", "C:/active-project", { file: "new.txt", untracked: true, head: false }],
  ]);
});
