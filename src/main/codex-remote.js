"use strict";

const { registerResultHandler } = require("./ipc-result");
const { accountKey } = require("./codex-kernel");

function milliseconds(value) {
  const time = Number(value);
  return Number.isFinite(time) && time > 0 ? (time < 1e12 ? time * 1000 : time) : 0;
}

function remoteError(error) {
  const text = String(error?.message || "");
  if (/managed requirements|disabled by|not allowed|denied by/i.test(text)) return "当前工作区策略未允许远程连接。";
  if (/method not found|unsupported|unavailable for this app-server|unknown variant/i.test(text)) return "当前 Codex CLI 不支持远程连接，请升级 CLI。";
  if (/账号|登录|未找到 Codex|没有找到 Codex|未开启|配对码|设备列表|已关闭/.test(text)) return text;
  if (/unauthorized|forbidden|login|permission|401|403/i.test(text)) return "请检查 ChatGPT 登录与工作区的远程访问权限。";
  return "无法连接 Codex 远程服务，请检查网络、账号和 CLI 版本后重试。";
}

// Only the official app-server handles enrollment and device authentication.
// Never send the opaque pairing proof, environment id or credentials to a page.
class CodexRemote {
  constructor({ kernel, configStore, powerSaveBlocker, powerMonitor, sendToRenderer, openExternal, currentThread, now = Date.now }) {
    this.kernel = kernel;
    this.config = configStore;
    this.blocker = powerSaveBlocker;
    this.power = powerMonitor;
    this.send = sendToRenderer;
    this.open = openExternal;
    this.currentThread = currentThread;
    this.now = now;
    this.connection = null;
    this.host = { status: "disabled" };
    this.devices = [];
    this.pairing = null;
    this.tail = Promise.resolve();
    this.onPower = () => { this.updatePower(); this.broadcast(); };
    this.power?.on("on-ac", this.onPower);
    this.power?.on("on-battery", this.onPower);
  }

  get preferences() { return this.config.load().codexRemote || {}; }

  run(operation) {
    const next = this.tail.then(operation);
    this.tail = next.catch(() => {});
    return next;
  }

  save(changes) {
    this.config.update(config => { config.codexRemote = { ...config.codexRemote, ...changes }; });
    this.updatePower();
  }

  updatePower() {
    const awake = this.preferences.keepAwake && this.connection && this.host.status !== "disabled" &&
      this.host.status !== "errored" && !this.power?.isOnBatteryPower();
    if (awake && this.blockId == null) this.blockId = this.blocker?.start("prevent-app-suspension");
    if (!awake && this.blockId != null) {
      this.blocker.stop(this.blockId);
      this.blockId = null;
    }
  }

  snapshot() {
    const { status, serverName } = this.host;
    return {
      status, serverName: serverName || "", enabled: this.preferences.enabled === true,
      keepAwake: this.preferences.keepAwake === true, awake: this.blockId != null,
      signedIn: !!this.key, version: this.version || null, error: this.error || null,
      hasThread: !!this.currentThread?.(),
      devices: this.devices.map(({ clientId, displayName, platform, deviceModel, lastSeenAt }) => ({
        id: clientId, name: displayName || deviceModel || platform || "已配对设备",
        platform: platform || "", lastSeen: milliseconds(lastSeenAt),
      })),
    };
  }

  broadcast() { this.send("codexRemote:changed", this.snapshot()); }

  updateHost(value) {
    if (value.environmentId !== this.host.environmentId || value.status === "disabled") {
      this.devices = [];
      this.pairing = null;
    }
    this.host = value;
    this.updatePower();
  }

  release() {
    const connection = this.connection;
    this.connection = null;
    this.updatePower();
    connection?.stop();
  }

  async connect() {
    if (this.connection) return this.connection;
    const connection = this.kernel.serverFor();
    this.connection = connection;
    connection.on("notification", (method, data) => {
      if (this.connection !== connection) return;
      if (method === "remoteControl/status/changed") {
        this.updateHost(data);
        this.broadcast();
      }
      if (method === "account/updated" && this.key) {
        this.run(() => this.checkIdentity()).catch(() => {});
      }
    });
    connection.on("exit", () => {
      if (this.connection !== connection) return;
      this.release();
      this.pairing = null;
      this.devices = [];
      this.host = { status: "errored" };
      this.error = "Codex 服务已退出，请重新连接。";
      this.broadcast();
    });
    try {
      await connection.start();
      this.version = connection.agentVersion;
      const { account } = await connection.request("account/read", { refreshToken: false }, 10000);
      this.key = accountKey(account);
      this.updateHost(await connection.request("remoteControl/status/read", {}, 10000));
      return connection;
    } catch (error) {
      this.release();
      throw error;
    }
  }

  async checkIdentity() {
    if (!this.connection) throw new Error("远程连接已关闭。");
    const { account } = await this.connection.request("account/read", { refreshToken: false }, 10000);
    const key = accountKey(account);
    if (!key || key !== this.key || (this.preferences.enabled && key !== this.preferences.accountKey)) {
      await this.disable();
      this.key = null;
      this.error = "Codex 登录已变化，请用目标 ChatGPT 账号重新开启远程访问。";
      this.broadcast();
      throw new Error(this.error);
    }
  }

  async list() {
    const { environmentId, status } = this.host;
    if (!environmentId || status !== "connected" || !this.connection) return;
    const devices = [];
    let cursor;
    const seen = new Set();
    do {
      const page = await this.connection.request("remoteControl/client/list", { environmentId, cursor, limit: 100, order: "desc" }, 12000);
      devices.push(...(page.data || []).filter(d => typeof d.clientId === "string" && d.clientId));
      cursor = page.nextCursor;
      if (!cursor || seen.has(cursor)) break;
      seen.add(cursor);
    } while (seen.size < 10);
    if (this.host.environmentId === environmentId) this.devices = devices;
  }

  async status() {
    this.error = null;
    try {
      const existing = !!this.connection;
      const connection = await this.connect();
      if (existing) this.updateHost(await connection.request("remoteControl/status/read", {}, 10000));
      if (this.host.status !== "disabled") {
        await this.checkIdentity();
        await this.list();
      }
    } catch (error) {
      this.error = remoteError(error);
    } finally {
      if (this.host.status === "disabled") this.release();
    }
    return this.snapshot();
  }

  async enable(resume = false) {
    this.error = null;
    const connection = await this.connect();
    if (!this.key || (resume && this.preferences.accountKey !== this.key)) {
      this.release();
      if (resume) this.save({ enabled: false, accountKey: null });
      throw new Error("请用同一 ChatGPT 账号登录 Codex，再开启远程访问。");
    }
    try {
      // Keep other Codex installations and daemon preferences untouched. PI
      // restores only its own user-approved setting for the same account.
      this.updateHost(await connection.request("remoteControl/enable", { ephemeral: true }));
      if (this.host.status === "disabled") throw new Error("远程访问未开启。");
      this.save({ enabled: true, accountKey: this.key });
      this.broadcast();
      return this.snapshot();
    } catch (error) {
      if (this.host.status !== "disabled") await connection.request("remoteControl/disable", { ephemeral: true }).catch(() => {});
      this.updateHost({ status: "disabled" });
      this.release();
      throw error;
    }
  }

  async disable() {
    this.error = null;
    this.pairing = null;
    this.save({ enabled: false, accountKey: null });
    if (this.connection) {
      const result = await this.connection.request("remoteControl/disable", { ephemeral: true });
      this.updateHost(result);
      if (this.host.status !== "disabled") throw new Error("无法确认关闭状态。");
    } else this.updateHost({ status: "disabled" });
    this.release();
    this.broadcast();
    return this.snapshot();
  }

  async pair() {
    if (!this.preferences.enabled || !this.connection) throw new Error("远程访问未开启。");
    await this.checkIdentity();
    const result = await this.connection.request("remoteControl/pairing/start", { manualCode: true });
    const expiresAt = milliseconds(result.expiresAt);
    if (typeof result.manualPairingCode !== "string" || !result.manualPairingCode || expiresAt <= this.now()) {
      throw new Error("没有取得有效配对码，请使用官方桌面端扫码配对。");
    }
    this.pairing = { code: result.manualPairingCode, expiresAt };
    return { ...this.snapshot(), pairing: { ...this.pairing } };
  }

  async poll() {
    const pairing = this.pairing;
    if (!pairing || pairing.expiresAt <= this.now() || !this.connection) {
      this.pairing = null;
      return { ...this.snapshot(), expired: true };
    }
    const result = await this.connection.request("remoteControl/pairing/status", { manualPairingCode: pairing.code }, 10000);
    if (result.claimed) {
      this.pairing = null;
      await this.status();
      this.broadcast();
    }
    return { ...this.snapshot(), claimed: result.claimed === true };
  }

  async revoke(id) {
    if (!this.connection || !this.host.environmentId || !this.devices.some(d => d.clientId === id)) {
      throw new Error("设备列表已变更，请刷新后重试。");
    }
    await this.checkIdentity();
    await this.connection.request("remoteControl/client/revoke", { environmentId: this.host.environmentId, clientId: id });
    this.devices = this.devices.filter(device => device.clientId !== id);
    this.broadcast();
    return this.snapshot();
  }

  register(ipcMain) {
    const commands = {
      status: () => this.status(), enable: () => this.enable(), disable: () => this.disable(),
      pair: () => this.pair(), poll: () => this.poll(), revoke: id => this.revoke(id),
      dismiss: () => { this.pairing = null; return {}; },
      keepAwake: value => { this.save({ keepAwake: value === true }); this.broadcast(); return this.snapshot(); },
      settings: async page => {
        if (page === "thread") {
          const id = this.currentThread?.();
          if (!/^[a-zA-Z0-9_-]{8,100}$/.test(id || "")) throw new Error("会话已关闭。");
          await this.open("codex://threads/" + id);
          return {};
        }
        if (!["computer", "devices", "ssh"].includes(page)) throw new TypeError("无效的连接设置。");
        await this.open("codex://settings/connections/" + page);
        return {};
      },
    };
    for (const [name, action] of Object.entries(commands)) {
      registerResultHandler(ipcMain, "codexRemote:" + name, (_event, arg) => this.run(async () => {
        try { return await action(arg); }
        catch (error) { throw new Error(remoteError(error)); }
      }));
    }
  }

  resume() {
    if (this.preferences.enabled !== true) return;
    this.run(() => this.enable(true)).catch(error => { this.error = remoteError(error); this.broadcast(); });
  }

  dispose() {
    this.power?.off("on-ac", this.onPower);
    this.power?.off("on-battery", this.onPower);
    this.pairing = null;
    this.release();
  }
}

module.exports = { CodexRemote };
