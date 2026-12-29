"use strict";

const { registerResultHandler } = require("./ipc-result");

function registerExtensionsIpc({ ipcMain, shell, extensions, piServices, packageConfigs, reloadResources, sendToRenderer, openDefaultPath = (target) => shell.openPath(target) }) {
  registerResultHandler(ipcMain, "ext:scan", async () => ({ ...await (extensions.scanAsync?.() || extensions.scanAll()),
    ...(piServices ? { integration: await piServices.integration() } : {}) }));

  registerResultHandler(ipcMain, "ext:setEnabled", async (_event, type, file, enabled) => {
    extensions.setResourceEnabled(type, file, Boolean(enabled));
    return reloadResources();
  });

  registerResultHandler(ipcMain, "ext:delete", async (_event, file) => {
    await extensions.deleteResource(file);
    return reloadResources();
  });

  registerResultHandler(ipcMain, "ext:create", async (_event, name) => {
    const file = extensions.createExtension(name);
    return { file, ...(await reloadResources()) };
  });

  registerResultHandler(ipcMain, "ext:createPrompt", async (_event, name, payload) => {
    const file = extensions.createPrompt(name, payload || {});
    return { file, ...(await reloadResources()) };
  });

  registerResultHandler(ipcMain, "ext:saveContext", async (_event, name, content) => {
    const file = extensions.saveContextFile(name, content);
    return { file, ...(await reloadResources()) };
  });

  registerResultHandler(ipcMain, "ext:importCodex", async (_event, type, options) => {
    const result = extensions.importCodexResources(type, {
      overwrite: !!(options && options.overwrite),
    });
    return { ...result, ...(await reloadResources()) };
  });

  registerResultHandler(ipcMain, "ext:diagnose", () => extensions.diagnoseExtensions());

  registerResultHandler(ipcMain, "pkg:config", (_event, id) => packageConfigs.getPackageConfig(id));

  registerResultHandler(ipcMain, "pkg:saveConfig", async (_event, id, payload) => {
    const config = packageConfigs.savePackageConfig(id, payload || {});
    return { config, ...(await reloadResources()) };
  });

  ipcMain.handle("ext:reveal", (_event, file) => {
    if (typeof file === "string" && file) shell.showItemInFolder(file);
  });
  ipcMain.handle("ext:openDir", (_event, file) => {
    if (typeof file === "string" && file) return openDefaultPath(file);
  });

  registerResultHandler(ipcMain, "pkg:run", async (_event, action, source, operationId) => {
    await extensions.runPackageCommand(action, source || null, (line) => {
      sendToRenderer("ext:pkgOutput", { opId: operationId, action, source, line });
    });
    return reloadResources();
  });
}

module.exports = { registerExtensionsIpc };
