// 装配同步服务与 Electron 生命周期，应用窗口只接收状态，不接触已保存的设备密钥。
"use strict";

const path = require("node:path");
const os = require("node:os");
const { baseUrl } = require("../site-endpoints");
const { createClient } = require("./connection");
const { openLedger } = require("./ledger");
const { SyncService } = require("./service");

const SYNC_INTERVAL_MS = 30_000;
const RESTART_DELAY_MS = 400;
const DEVICE_LENGTH = 64;

/** 从未登录空间读取用户主动选择导入的配置和实际会话路径。 */
function localSource(profile, defaultRoot) {
  const config = profile.localConfig();
  const root = config.sessionStorageDir || defaultRoot;
  if (!path.isAbsolute(root)) throw new Error("本机会话路径无效");
  if (!config.sessionStorageDir) require("node:fs").mkdirSync(root, { recursive: true });
  return { config, root };
}

/** 将状态、操作、检查点与会话缓存绑定到当前启动空间，退出时停止定时任务。 */
function registerSyncIpc(options) {
  const { app, profile, configStore, channelManager, ipcMain, sendToRenderer, sessions } = options;
  const ledger = profile.account ? openLedger(path.join(profile.directory, "sync.sqlite3")) : null;
  const service = new SyncService({
    profile, ledger, config: configStore, codec: options.credentialCodec,
    server: baseUrl + "/sync", device: os.hostname().slice(0, DEVICE_LENGTH),
    root: sessions.getSessionsRoot(), emptyCwd: options.emptyCwd,
    localSource: () => localSource(profile, options.defaultRoot),
    connect: target => createClient(target, fetch),
    release: file => channelManager.releaseForSync(file),
    invalidate: file => {
      channelManager.historyStore.invalidate(file);
      channelManager.usageStore.invalidate(file);
      sessions.invalidateSyncedSession(file);
    },
    running: options.running,
    restart: () => setTimeout(() => {
      app.relaunch();
      app.quit();
    }, RESTART_DELAY_MS),
    broadcast: status => sendToRenderer("sync:status", status),
    refresh: () => sendToRenderer("pi:event", { type: "__sync_applied__" }),
    log: message => console.error("[PI 同步]", message),
  });
  ipcMain.handle("sync:status", () => service.status());
  ipcMain.handle("sync:action", (_event, request) => service.action(request));
  if (!profile.account) return;
  const tick = () => service.tick();
  const timer = setInterval(tick, SYNC_INTERVAL_MS);
  timer.unref();
  app.once("will-quit", () => clearInterval(timer));
  app.on("browser-window-focus", tick);
  setImmediate(tick);
}

module.exports = { registerSyncIpc };
