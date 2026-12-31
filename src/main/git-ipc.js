"use strict";

const { errorResult } = require("./ipc-result");
const conflicts = require("./git-conflicts");
const cloner = require("./git-clone");

function registerGitIpc({ bashReady, getProjects = () => [], automation, ipcMain, app, git, operations, packager, publisher, getCwd, contextCwds, dialog, BrowserWindow, getWindow }) {
  ipcMain.handle("gitproj:setContext", (event, cwd) => {
    if (typeof cwd === "string" && cwd.trim()) contextCwds.set(event.sender.id, cwd.trim());
    else contextCwds.delete(event.sender.id);
    return { ok: true };
  });

  const invoke = async (event, action, args = []) => {
    try {
      if (bashReady) await bashReady;
      return await action(getCwd(event.sender), ...args);
    } catch (error) {
      return errorResult(error);
    }
  };
  const handle = (channel, action, args = (...values) => values) => {
    ipcMain.handle(channel, (event, ...values) => invoke(event, action, args(...values)));
  };
  const invokeAtCwd = async (cwd, action, args = []) => {
    if (typeof cwd !== "string" || !cwd.trim()) return { ok: false, error: "无效项目目录" };
    try {
      if (bashReady) await bashReady;
      return await action(cwd.trim(), ...args);
    } catch (error) {
      return errorResult(error);
    }
  };

  ipcMain.handle("gitproj:inspect", async (event, request = {}) => {
    const cwd = getCwd(event.sender);
    const root = request.root || cwd;
    if (!root || typeof root !== "string" || (root !== cwd && !getProjects().includes(root))) return { ok: false, error: "项目已切换" };
    return invokeAtCwd(root, require("./git-inspect").inspect, [request]);
  });
  handle("gitproj:status", git.status);
  handle("gitproj:branches", git.branches);
  handle("gitproj:log", git.log, (options) => [options || {}]);
  handle("gitproj:commitDetail", git.commitDetail);
  handle("gitproj:diff", git.diff, (options) => [options || {}]);
  ipcMain.handle("gitproj:workspaceChanges", (_event, cwd) => invokeAtCwd(cwd, git.workspaceChanges));
  ipcMain.handle("gitproj:init", (_event, cwd) => invokeAtCwd(cwd, git.init));
  ipcMain.handle("gitproj:workspaceDiff", (_event, cwd, options) =>
    invokeAtCwd(cwd, git.diff, [{ ...(options || {}), head: !(options && options.untracked) }])
  );
  handle("gitproj:stage", operations.stage);
  handle("gitproj:unstage", operations.unstage);
  handle("gitproj:discard", operations.discard);
  handle("gitproj:restoreDiscard", operations.restoreDiscard);
  handle("gitproj:rollback", operations.rollback);
  handle("gitproj:deleteFiles", operations.deleteFiles);
  handle("gitproj:addToGitignore", operations.addToGitignore);
  const scoped = (channel, action) => ipcMain.handle(channel, (event, payload, cwd) =>
    cwd === undefined ? invoke(event, action, [payload || {}]) : invokeAtCwd(cwd, action, [payload || {}]));
  scoped("gitproj:commit", async (cwd, options) => {
    await automation?.fire("git_before_commit", { cwd, tool: "git", backend: "desktop" });
    return operations.commit(cwd, options);
  });
  scoped("gitproj:conflictData", conflicts.read);
  scoped("gitproj:resolveConflict", conflicts.resolve);
  scoped("gitproj:finishOperation", conflicts.finish);
  handle("gitproj:checkout", operations.checkout);
  handle("gitproj:checkoutWithStash", operations.checkoutWithStash);
  handle("gitproj:checkoutRemote", operations.checkoutRemote);
  handle("gitproj:createBranch", operations.createBranch, (payload) => [payload || {}]);
  handle("gitproj:renameBranch", operations.renameBranch, (payload) => [payload || {}]);
  handle("gitproj:createTag", operations.createTag, (payload) => [payload || {}]);
  handle("gitproj:pushTag", operations.pushTag);
  handle("gitproj:deleteBranch", operations.deleteBranch, (payload) => [payload || {}]);
  handle("gitproj:updateBranch", operations.updateBranch);
  handle("gitproj:pushBranch", operations.pushBranch);
  handle("gitproj:merge", operations.merge);
  handle("gitproj:fetch", operations.fetchAll, () => []);
  scoped("gitproj:pull", operations.pull);
  scoped("gitproj:push", operations.push);
  scoped("gitproj:applyLines", operations.applyLines);
  ipcMain.handle("gitproj:restoreLines", (event, backup, cwd) =>
    cwd === undefined ? invoke(event, operations.restoreLines, [backup]) : invokeAtCwd(cwd, operations.restoreLines, [backup]));
  scoped("gitproj:cherryPick", operations.cherryPick);
  scoped("gitproj:revert", operations.revert);
  scoped("gitproj:reset", operations.resetTo);
  scoped("gitproj:checkoutRevision", operations.checkoutRevision);
  scoped("gitproj:undo", operations.undo);
  ipcMain.handle("gitproj:undoPeek", (event, cwd) =>
    cwd === undefined ? invoke(event, operations.undoPeek) : invokeAtCwd(cwd, operations.undoPeek));
  handle("gitproj:genCommitMsg", operations.generateCommitMessage, (options) => [options || {}]);

  // 克隆仓库：进度只推给发起克隆的窗口
  const wrap = async (fn) => {
    try {
      return await fn();
    } catch (error) {
      return errorResult(error);
    }
  };
  ipcMain.handle("gitproj:cloneDefaults", (_event, hintCwd) => wrap(() => cloner.defaults(hintCwd, app.getPath("home"))));
  ipcMain.handle("gitproj:cloneInspect", (_event, target) => wrap(() => cloner.inspectTarget(target)));
  ipcMain.handle("gitproj:clone", (event, payload) => wrap(async () => {
    if (bashReady) await bashReady;
    return cloner.clone(payload, (progress) => {
      if (!event.sender.isDestroyed()) event.sender.send("git:cloneEvent", progress);
    });
  }));
  ipcMain.handle("gitproj:cloneCancel", (_event, id) => wrap(() => cloner.cancel(id)));
  ipcMain.handle("gitproj:pickCloneDir", (event, defaultPath) => wrap(async () => {
    if (!dialog) return { ok: false, error: "当前环境不支持选择目录" };
    const parent = (BrowserWindow && BrowserWindow.fromWebContents(event.sender)) || (getWindow && getWindow()) || undefined;
    const result = await dialog.showOpenDialog(parent, {
      title: "选择克隆到的目录",
      defaultPath: typeof defaultPath === "string" && defaultPath ? defaultPath : app.getPath("home"),
      properties: ["openDirectory", "createDirectory"],
    });
    return { ok: true, path: result.canceled || !result.filePaths[0] ? null : result.filePaths[0] };
  }));
  ipcMain.handle("gitproj:aiDefaults", () => ({ ok: true, prompt: operations.COMMIT_MSG_PROMPT }));

  if (packager) {
    ipcMain.handle("gitproj:frontendPackStatus", (event) => {
      try { return { ok: true, ...packager.status(getCwd(event.sender)) }; }
      catch (error) { return errorResult(error); }
    });
    ipcMain.handle("gitproj:frontendPackStart", async (event) => {
      try { return { ok: true, ...(await packager.start(getCwd(event.sender))) }; }
      catch (error) { return errorResult(error); }
    });
    ipcMain.handle("gitproj:frontendPackCancel", (_event, id) => {
      try { return { ok: true, ...packager.cancel(id) }; }
      catch (error) { return errorResult(error); }
    });
  }

  if (publisher) {
    ipcMain.handle("gitproj:sitePublishStatus", async (event) => {
      try { return { ok: true, ...(await publisher.status(getCwd(event.sender))) }; }
      catch (error) { return errorResult(error); }
    });
    ipcMain.handle("gitproj:sitePublishConfigure", async (event, payload) => {
      try { return { ok: true, ...(await publisher.configure(getCwd(event.sender), payload || {})) }; }
      catch (error) { return errorResult(error); }
    });
    ipcMain.handle("gitproj:sitePublishStart", async (event, payload) => {
      try { return { ok: true, ...(await publisher.start(getCwd(event.sender), payload || {})) }; }
      catch (error) { return errorResult(error); }
    });
    ipcMain.handle("gitproj:sitePublishCancel", (_event, id) => {
      try { return { ok: true, ...publisher.cancel(id) }; }
      catch (error) { return errorResult(error); }
    });
  }

  app.on("web-contents-destroyed", (_event, contents) => contextCwds.delete(contents.id));
}

module.exports = { registerGitIpc };
