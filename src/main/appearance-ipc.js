"use strict";

const { MAX_BACKGROUND_BYTES, MAX_THEME_BYTES } = require("./appearance-store");

const BACKGROUND_DATA_URL = /^data:image\/(png|jpeg|webp);base64,([a-z0-9+/]+={0,2})$/i;

function decodeBackground(payload) {
  if (!payload || typeof payload !== "object" || typeof payload.dataUrl !== "string") {
    throw new TypeError("背景图片内容无效");
  }
  const match = BACKGROUND_DATA_URL.exec(payload.dataUrl);
  if (!match) throw new TypeError("背景图片仅支持 PNG、JPEG 或 WebP");
  if (match[2].length > Math.ceil(MAX_BACKGROUND_BYTES / 3) * 4) throw new RangeError("背景图片过大（上限 25MB）");
  const buffer = Buffer.from(match[2], "base64");
  if (buffer.length > MAX_BACKGROUND_BYTES) throw new RangeError("背景图片过大（上限 25MB）");
  return { buffer, name: String(payload.name || "背景图片").slice(0, 120) };
}

function decodeTheme(payload) {
  if (!payload || typeof payload !== "object" || typeof payload.text !== "string") {
    throw new TypeError("主题文件内容无效");
  }
  if (Buffer.byteLength(payload.text, "utf8") > MAX_THEME_BYTES) throw new RangeError("主题文件过大（上限 512KB）");
  return { text: payload.text, name: String(payload.name || "theme.json").slice(0, 120) };
}

function registerAppearanceIpc({ ipcMain, store, dialog, BrowserWindow }) {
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
  ipcMain.handle("appearance:importTheme", async (event) => {
    const selection = await dialog.showOpenDialog(BrowserWindow.fromWebContents(event.sender), {
      title: "导入主题",
      properties: ["openFile"],
      filters: [{ name: "主题文件", extensions: ["json", "jsonc", "code-workspace"] }],
    });
    return selection.canceled || !selection.filePaths[0]
      ? { ok: false, canceled: true }
      : result(() => store.importTheme(selection.filePaths[0]));
  });
  ipcMain.handle("appearance:importThemeData", (_event, payload) =>
    result(() => {
      const theme = decodeTheme(payload);
      return store.importThemeText(theme.text, theme.name);
    })
  );
  ipcMain.handle("appearance:deleteTheme", (_event, id) =>
    result(() => store.deleteTheme(id))
  );
  ipcMain.handle("appearance:importBackground", async (event) => {
    const selection = await dialog.showOpenDialog(BrowserWindow.fromWebContents(event.sender), {
      title: "选择背景图片",
      properties: ["openFile"],
      filters: [{ name: "图片", extensions: ["png", "jpg", "jpeg", "webp"] }],
    });
    return selection.canceled || !selection.filePaths[0]
      ? { ok: false, canceled: true }
      : result(() => store.importBackground(selection.filePaths[0]));
  });
  ipcMain.handle("appearance:importBackgroundData", (_event, payload) =>
    result(() => {
      const image = decodeBackground(payload);
      return store.importBackgroundBuffer(image.buffer, image.name);
    })
  );
  ipcMain.handle("appearance:clearBackground", () =>
    result(() => store.clearBackground())
  );
}

module.exports = { decodeBackground, decodeTheme, registerAppearanceIpc };
