"use strict";

const assert = require("node:assert/strict");
const path = require("node:path");
const test = require("node:test");
const { pathToFileURL } = require("node:url");
const { httpsUrl, installIpcSenderGuard, isTrustedRendererUrl, protectWindowNavigation, webUrl } = require("../src/main/ipc-security");

test("IPC sender guard accepts only the main window local renderer", async () => {
  const handlers = new Map();
  const ipcMain = { on() {}, handle: (channel, listener) => handlers.set(channel, listener) };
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

test("IPC guard permits a registered development window only at its allowlisted file", async () => {
  const handlers = new Map();
  const ipcMain = { on() {}, handle: (channel, listener) => handlers.set(channel, listener) };
  const rendererFile = path.resolve("src/renderer/index.html");
  const workbenchFile = path.resolve("devtools/window.html");
  const webContents = {};
  const workbench = { isDestroyed: () => false, webContents };
  installIpcSenderGuard(ipcMain, { rendererFile, getWindows: () => [workbench], getAdditionalRendererFiles: () => [workbenchFile] });
  ipcMain.handle("secure", () => true);
  const event = { sender: webContents, senderFrame: { url: pathToFileURL(workbenchFile).href } };
  assert.equal(await handlers.get("secure")(event), true);
  assert.throws(() => handlers.get("secure")({ ...event, senderFrame: { url: pathToFileURL(path.resolve("devtools/panel.js")).href } }), /非应用页面/);
  assert.throws(() => handlers.get("secure")({ ...event, sender: {} }), /非应用页面/);
});

test("chat links may open local http dev servers but never other schemes", () => {
  assert.equal(webUrl("http://localhost:5173/docs"), "http://localhost:5173/docs");
  assert.equal(webUrl("https://example.com/a?b=1"), "https://example.com/a?b=1");
  assert.equal(webUrl("http://0.0.0.0:8000/"), "http://localhost:8000/", "监听地址换成浏览器能访问的 localhost");
  assert.equal(webUrl("http://[::]:8000/"), "http://localhost:8000/");
  assert.equal(webUrl("file:///etc/passwd"), null);
  assert.equal(webUrl("javascript:alert(1)"), null);
  assert.equal(webUrl("not a url"), null);
});

test("window.open from the renderer hands only web URLs to the system browser", () => {
  const opened = [];
  let openHandler = null;
  const webContents = { on() {}, setWindowOpenHandler(handler) { openHandler = handler; } };
  protectWindowNavigation(webContents, { rendererFile: path.resolve("src/renderer/index.html"), openExternal: (url) => opened.push(url) });

  assert.deepEqual(openHandler({ url: "http://localhost:3000/" }), { action: "deny" });
  assert.deepEqual(openHandler({ url: "file:///tmp/payload" }), { action: "deny" });
  assert.deepEqual(opened, ["http://localhost:3000/"]);
});
