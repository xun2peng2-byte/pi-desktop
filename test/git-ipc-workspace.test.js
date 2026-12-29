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
  const operations = {
    updateBranch: async (cwd, name) => { calls.push(["update", cwd, name]); return { ok: true }; },
    pushBranch: async (cwd, name) => { calls.push(["push", cwd, name]); return { ok: true }; },
    pull: async (cwd, payload) => { calls.push(["pull", cwd, payload]); return { ok: true }; },
    push: async (cwd, payload) => { calls.push(["retry", cwd, payload]); return { ok: true }; },
  };
  registerGitIpc({
    ipcMain,
    app: { on() {} },
    git,
    operations,
    packager: null,
    publisher: null,
    getCwd: () => "C:/routed-git-tab",
    contextCwds: new Map(),
  });

  assert.deepEqual(await handlers.get("gitproj:workspaceChanges")({}, " C:/active-project "), { ok: true, files: [] });
  await handlers.get("gitproj:workspaceDiff")({}, "C:/active-project", { file: "src/app.js" });
  await handlers.get("gitproj:workspaceDiff")({}, "C:/active-project", { file: "new.txt", untracked: true });
  await handlers.get("gitproj:updateBranch")({ sender: {} }, "feature/api");
  await handlers.get("gitproj:pushBranch")({ sender: {} }, "feature/api");
  await handlers.get("gitproj:pull")({ sender: {} }, { strategy: "merge" }, "C:/original-project");
  await handlers.get("gitproj:push")({ sender: {} }, {}, "C:/original-project");
  assert.deepEqual(calls, [
    ["changes", "C:/active-project"],
    ["diff", "C:/active-project", { file: "src/app.js", head: true }],
    ["diff", "C:/active-project", { file: "new.txt", untracked: true, head: false }],
    ["update", "C:/routed-git-tab", "feature/api"],
    ["push", "C:/routed-git-tab", "feature/api"],
    ["pull", "C:/original-project", { strategy: "merge" }],
    ["retry", "C:/original-project", {}],
  ]);
});
