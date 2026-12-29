"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");

const { decodeBackground, decodeTheme, registerAppearanceIpc } = require("../src/main/appearance-ipc");

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9ZQmcAAAAASUVORK5CYII=";

test("background data import accepts validated image content without renderer paths", async () => {
  const handlers = new Map();
  let imported = null;
  registerAppearanceIpc({
    ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) },
    store: {
      importBackgroundBuffer: (buffer, name) => {
        imported = { buffer, name };
        return { background: { enabled: true } };
      },
    },
    dialog: {},
    BrowserWindow: {},
  });
  const result = await handlers.get("appearance:importBackgroundData")({}, {
    name: "wallpaper.png",
    dataUrl: `data:image/png;base64,${PNG}`,
    path: "C:/private/ignored.txt",
  });
  assert.equal(result.ok, true);
  assert.equal(imported.name, "wallpaper.png");
  assert.equal(imported.buffer.toString("base64"), PNG);
});

test("background data import rejects unsupported, malformed, and oversized content", () => {
  assert.throws(() => decodeBackground({ dataUrl: "data:text/plain;base64,SGk=" }), /仅支持/);
  assert.throws(() => decodeBackground({ dataUrl: "data:image/png;base64,%%%%" }), /仅支持/);
  assert.throws(() => decodeBackground({ dataUrl: `data:image/png;base64,${"A".repeat(35 * 1024 * 1024)}` }), /过大/);
});

test("theme data import accepts bounded text without renderer paths", async () => {
  const handlers = new Map();
  let imported = null;
  registerAppearanceIpc({
    ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) },
    store: {
      importThemeText: (text, name) => {
        imported = { text, name };
        return { activeTheme: "custom" };
      },
    },
    dialog: {},
    BrowserWindow: {},
  });
  const payload = { name: "aurora.jsonc", text: '{ "name": "Aurora" }', path: "C:/private/ignored.json" };
  const result = await handlers.get("appearance:importThemeData")({}, payload);
  assert.equal(result.ok, true);
  assert.deepEqual(imported, { text: payload.text, name: payload.name });
  assert.throws(() => decodeTheme({ text: "界".repeat(175000) }), /过大/);
});
