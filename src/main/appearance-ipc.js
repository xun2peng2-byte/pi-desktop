"use strict";

function registerAppearanceIpc({ ipcMain, store }) {
  const result = (task) => {
    try {
      return { ok: true, appearance: task() };
    } catch (error) {
      return { ok: false, error: String(error && error.message ? error.message : error) };
    }
  };

  ipcMain.handle("appearance:get", () => result(() => store.getState()));
  ipcMain.handle("appearance:save", (_event, preferences) =>
    result(() => store.updatePreferences(preferences))
  );
  ipcMain.handle("appearance:importTheme", (_event, filePath) =>
    result(() => store.importTheme(filePath))
  );
  ipcMain.handle("appearance:deleteTheme", (_event, id) =>
    result(() => store.deleteTheme(id))
  );
  ipcMain.handle("appearance:importBackground", (_event, filePath) =>
    result(() => store.importBackground(filePath))
  );
  ipcMain.handle("appearance:clearBackground", () =>
    result(() => store.clearBackground())
  );
}

module.exports = { registerAppearanceIpc };
