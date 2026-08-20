"use strict";

function registerIdeBridgeIpc({ ipcMain, bridge }) {
  ipcMain.handle("ide:status", () => bridge.status());
  ipcMain.handle("ide:navigate", (_event, payload) => {
    try {
      return { ok: true, item: bridge.enqueueNavigation(payload) };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  });
}

module.exports = { registerIdeBridgeIpc };
