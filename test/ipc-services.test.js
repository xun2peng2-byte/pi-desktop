"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");

const { registerPlatformIpc } = require("../src/main/ipc-services");

test("platform IPC composes feature registrars with their owned dependencies", async () => {
  const calls = [];
  class UpdateController {
    constructor(options) {
      this.options = options;
      calls.push(["update", options]);
    }

    registerIpc() {
      calls.push(["register-update"]);
    }

    check(options) {
      return { checked: options };
    }
  }
  const deps = {
    ipcMain: {}, app: {}, shell: {}, fs: {}, path: {}, clipboard: {}, dialog: {}, BrowserWindow: {}, execFile: () => {}, spawn: () => {}, platform: "test-platform",
    appearanceStore: {}, extensions: {}, restartIdleChannels: () => {}, sendToRenderer: () => {}, git: {}, gitOps: {}, frontendPackager: {}, frontendPublisher: {}, sitePublisher: {}, contextCwds: new Map(), updater: {}, restartRecoveryStore: { save: () => {} }, channelManager: { killAllChannels: () => {}, runningSessions: () => [], getCurrentCwd: () => "/cwd" }, resolvePiCli: () => {}, modelsStore: {}, providerAutomation: {}, resourceReloader: {}, piMaintenance: {}, codexAccount: {}, getCodexFastMode: () => false, setCodexFastMode: () => false, resolveChatFile: () => {}, selectProjectOpenerCommand: () => {}, launchProjectOpener: () => {}, getWindow: () => null,
    UpdateController,
  };
  for (const name of ["registerAppearanceIpc", "registerExtensionsIpc", "registerPycharmPluginIpc", "registerGitIpc", "registerRuntimeIpc", "registerFileIpc", "registerProjectOpenerIpc"]) {
    deps[name] = (options) => calls.push([name, options]);
  }

  const { updateController, checkForUpdatesAndNotify } = registerPlatformIpc(deps);
  assert.equal(updateController instanceof UpdateController, true);
  assert.deepEqual(checkForUpdatesAndNotify({ force: true }), { checked: { force: true } });
  assert.deepEqual(calls.map(([name]) => name), [
    "registerAppearanceIpc",
    "registerExtensionsIpc",
    "registerPycharmPluginIpc",
    "registerGitIpc",
    "update",
    "register-update",
    "registerRuntimeIpc",
    "registerFileIpc",
    "registerProjectOpenerIpc",
  ]);
  assert.equal(calls[3][1].getCwd({ id: 1 }), "/cwd");
  assert.equal(calls[4][1].killAllChannels, deps.channelManager.killAllChannels);
  assert.equal(calls[6][1].getCodexFastMode, deps.getCodexFastMode);
  assert.equal(calls[6][1].setCodexFastMode, deps.setCodexFastMode);
  assert.equal(calls[7][1].spawn, deps.spawn);
  assert.equal(calls[7][1].platform, "test-platform");
});
