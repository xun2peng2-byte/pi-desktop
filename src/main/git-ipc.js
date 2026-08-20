"use strict";

const { errorResult } = require("./ipc-result");

function registerGitIpc({ ipcMain, app, git, operations, packager, frontendPublisher, publisher, getCwd, contextCwds }) {
  ipcMain.handle("gitproj:setContext", (event, cwd) => {
    if (typeof cwd === "string" && cwd.trim()) contextCwds.set(event.sender.id, cwd.trim());
    else contextCwds.delete(event.sender.id);
    return { ok: true };
  });

  const invoke = async (event, action, args = []) => {
    try {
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
      return await action(cwd.trim(), ...args);
    } catch (error) {
      return errorResult(error);
    }
  };

  handle("gitproj:status", git.status);
  handle("gitproj:branches", git.branches);
  handle("gitproj:log", git.log, (options) => [options || {}]);
  handle("gitproj:commitDetail", git.commitDetail);
  handle("gitproj:diff", git.diff, (options) => [options || {}]);
  ipcMain.handle("gitproj:workspaceChanges", (_event, cwd) => invokeAtCwd(cwd, git.workspaceChanges));
  ipcMain.handle("gitproj:workspaceDiff", (_event, cwd, options) =>
    invokeAtCwd(cwd, git.diff, [{ ...(options || {}), head: !(options && options.untracked) }])
  );
  handle("gitproj:stage", operations.stage);
  handle("gitproj:unstage", operations.unstage);
  handle("gitproj:discard", operations.discard);
  handle("gitproj:rollback", operations.rollback);
  handle("gitproj:deleteFiles", operations.deleteFiles);
  handle("gitproj:addToGitignore", operations.addToGitignore);
  handle("gitproj:commit", operations.commit, (payload) => [payload || {}]);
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
  handle("gitproj:pull", operations.pull, () => []);
  handle("gitproj:push", operations.push, () => []);
  handle("gitproj:genCommitMsg", operations.generateCommitMessage, (options) => [options || {}]);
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

  if (frontendPublisher) {
    ipcMain.handle("gitproj:frontendPublishStatus", (event) => {
      try { return { ok: true, ...frontendPublisher.status(getCwd(event.sender)) }; }
      catch (error) { return errorResult(error); }
    });
    ipcMain.handle("gitproj:frontendPublishStart", async (event, payload) => {
      try { return { ok: true, ...(await frontendPublisher.start(getCwd(event.sender), payload || {})) }; }
      catch (error) { return errorResult(error); }
    });
    ipcMain.handle("gitproj:frontendPublishCancel", (_event, id) => {
      try { return { ok: true, ...frontendPublisher.cancel(id) }; }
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
