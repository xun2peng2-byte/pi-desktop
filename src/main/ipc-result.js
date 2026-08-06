"use strict";

function errorResult(error) {
  return {
    ok: false,
    error: error instanceof Error ? error.message : String(error),
    ...(error && error.detail ? { detail: String(error.detail) } : {}),
    ...(error && error.cancelled ? { cancelled: true } : {}),
    ...(error && error.stale ? { stale: true } : {}),
  };
}

function registerResultHandler(ipcMain, channel, action) {
  ipcMain.handle(channel, async (event, ...args) => {
    try {
      return { ok: true, ...(await action(event, ...args)) };
    } catch (error) {
      return errorResult(error);
    }
  });
}

module.exports = { errorResult, registerResultHandler };
