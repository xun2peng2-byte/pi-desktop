"use strict";

const assert = require("node:assert/strict");
const path = require("node:path");
const test = require("node:test");
const { pathToFileURL } = require("node:url");
const { httpsUrl, installIpcSenderGuard, isTrustedRendererUrl } = require("../src/main/ipc-security");

test("IPC sender guard accepts only the main window local renderer", async () => {
  const handlers = new Map();
  const ipcMain = { handle: (channel, listener) => handlers.set(channel, listener) };
  const rendererFile = path.resolve("src/renderer/index.html");
  const webContents = {};
  const window = { isDestroyed: () => false, webContents };
  installIpcSenderGuard(ipcMain, { rendererFile, getWindow: () => window });
  ipcMain.handle("secure", (_event, value) => value);
  const trusted = { sender: webContents, senderFrame: { url: `${pathToFileURL(rendererFile)}#state` } };
  assert.equal(await handlers.get("secure")(trusted, "ok"), "ok");
  assert.throws(() => handlers.get("secure")({ ...trusted, senderFrame: { url: "https://evil.example/" } }), /非应用页面/);
  assert.throws(() => handlers.get("secure")({ ...trusted, sender: {} }), /非应用页面/);
});

test("renderer and external URL checks reject untrusted protocols", () => {
  const rendererFile = path.resolve("src/renderer/index.html");
  assert.equal(isTrustedRendererUrl(`${pathToFileURL(rendererFile)}#one`, rendererFile), true);
  assert.equal(isTrustedRendererUrl("https://evil.example/", rendererFile), false);
  assert.equal(httpsUrl("https://example.com/path"), "https://example.com/path");
  assert.equal(httpsUrl("http://example.com/path"), null);
  assert.equal(httpsUrl("file:///tmp/payload"), null);
});
