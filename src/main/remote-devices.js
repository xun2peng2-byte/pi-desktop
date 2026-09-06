"use strict";

// 已配对手机的登记与撤销。
// 配对二维码里的根密钥决定「谁能连上」，设备表决定「哪台手机还被允许操作」：
// 撤销一台手机后，它的命令会被拒绝并收到 revoked 通知；
// 需要彻底清场时由桌面重新配对（轮换根密钥），所有旧链接一次失效。
const MAX_DEVICES = 24;
const NAME_MAX = 48;
const DEVICE_ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;

function cleanText(value, max) {
  return String(value == null ? "" : value).replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, max);
}

function isDeviceId(value) {
  return typeof value === "string" && DEVICE_ID_PATTERN.test(value);
}

class RemoteDeviceRegistry {
  constructor({ configStore, now = Date.now } = {}) {
    this.configStore = configStore;
    this.now = now;
    this.devices = new Map();
    this.load();
  }

  load() {
    const stored = (this.configStore && this.configStore.read().remoteControl) || {};
    this.devices = new Map();
    for (const device of Array.isArray(stored.devices) ? stored.devices : []) {
      if (!device || !isDeviceId(device.id)) continue;
      this.devices.set(device.id, {
        id: device.id,
        name: cleanText(device.name, NAME_MAX) || "手机",
        platform: cleanText(device.platform, NAME_MAX),
        firstSeen: Number.isFinite(device.firstSeen) ? device.firstSeen : 0,
        lastSeen: Number.isFinite(device.lastSeen) ? device.lastSeen : 0,
        revoked: !!device.revoked,
      });
    }
  }

  persist() {
    if (!this.configStore) return;
    const devices = this.list();
    this.configStore.update((value) => {
      const remote = value.remoteControl || (value.remoteControl = {});
      remote.devices = devices;
    });
  }

  list() {
    return [...this.devices.values()]
      .map((device) => ({ ...device }))
      .sort((left, right) => (right.lastSeen || 0) - (left.lastSeen || 0));
  }

  get(id) {
    return isDeviceId(id) ? this.devices.get(id) || null : null;
  }

  allowed(id) {
    if (!isDeviceId(id)) return false;
    const device = this.devices.get(id);
    return !!device && !device.revoked;
  }

  /** 手机上线：首次见到即登记，已撤销的保持撤销状态直到人工恢复。 */
  seen({ id, name, platform } = {}) {
    if (!isDeviceId(id)) return { ok: false, error: "设备标识无效" };
    const existing = this.devices.get(id);
    const stamp = this.now();
    if (existing) {
      existing.lastSeen = stamp;
      if (name) existing.name = cleanText(name, NAME_MAX) || existing.name;
      if (platform) existing.platform = cleanText(platform, NAME_MAX) || existing.platform;
      this.persist();
      return { ok: true, device: { ...existing }, revoked: existing.revoked, added: false };
    }
    if (this.devices.size >= MAX_DEVICES) {
      const oldest = this.list().at(-1);
      if (oldest) this.devices.delete(oldest.id);
    }
    const device = {
      id,
      name: cleanText(name, NAME_MAX) || "手机",
      platform: cleanText(platform, NAME_MAX),
      firstSeen: stamp,
      lastSeen: stamp,
      revoked: false,
    };
    this.devices.set(id, device);
    this.persist();
    return { ok: true, device: { ...device }, revoked: false, added: true };
  }

  revoke(id) {
    const device = this.get(id);
    if (!device) return { ok: false, error: "设备不存在" };
    device.revoked = true;
    this.persist();
    return { ok: true, device: { ...device } };
  }

  restore(id) {
    const device = this.get(id);
    if (!device) return { ok: false, error: "设备不存在" };
    device.revoked = false;
    device.lastSeen = this.now();
    this.persist();
    return { ok: true, device: { ...device } };
  }

  remove(id) {
    if (!this.devices.delete(id)) return { ok: false, error: "设备不存在" };
    this.persist();
    return { ok: true };
  }

  clear() {
    this.devices.clear();
    this.persist();
    return { ok: true };
  }
}

module.exports = { RemoteDeviceRegistry, isDeviceId };
