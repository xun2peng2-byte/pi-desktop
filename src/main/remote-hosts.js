"use strict";

// 本机可以操控的其他电脑。配对密钥只以系统加密的形式保存，不返回给界面或模型。
const { randomUUID } = require("node:crypto");
const { importPairingKey } = require("./remote-crypto");
const { normalizeEndpoint } = require("./remote-control");
const { migrateEndpoint } = require("./site-endpoints");
const { RemoteHostClient } = require("./remote-host-client");
const { errorText } = require("./error-text");

const MAX_LINK_CHARS = 8192;
const MAX_NAME_CHARS = 48;
const MAX_HOSTS = 16;
const DEVICE_SUFFIX = " · PI Desktop";
const SESSION_ID = /^[A-Za-z0-9_-]{20,64}$/;

function cleanName(value) {
  return String(value || "").replace(/[\p{Cc}\p{Cf}]/gu, "").trim().slice(0, MAX_NAME_CHARS);
}

async function parsePairing(link) {
  const invalid = new Error("配对链接无效，请在另一台电脑的「PI 手机端」重新复制");
  const text = String(link || "").trim();
  if (!text || text.length > MAX_LINK_CHARS || !URL.canParse(text)) throw invalid;
  let data;
  try { data = JSON.parse(Buffer.from(new URLSearchParams(new URL(text).hash.slice(1)).get("pair") || "", "base64url").toString("utf8")); }
  catch { throw invalid; }
  const urls = Array.isArray(data?.relayUrls) && data.relayUrls.length ? data.relayUrls : [data?.relayUrl];
  if (!SESSION_ID.test(data?.sessionId)) throw invalid;
  try { await importPairingKey(data.secret); } catch { throw invalid; }
  return { sessionId: data.sessionId, secret: data.secret, hostName: cleanName(data.hostName),
    relayUrls: urls.map(url => normalizeEndpoint(migrateEndpoint(url), "relay")) };
}

class RemoteHosts {
  constructor({ configStore, codec, hostName, WebSocket }) {
    this.configStore = configStore;
    this.codec = codec;
    this.deviceName = hostName.slice(0, MAX_NAME_CHARS - DEVICE_SUFFIX.length) + DEVICE_SUFFIX;
    this.WebSocket = WebSocket;
    this.clients = new Map();
  }

  registerIpc(ipcMain) {
    ipcMain.handle("remoteHosts:request", async (_event, request) => {
      try { return { ok: true, ...(await this.handle(request || {})), hosts: this.list() }; }
      catch (error) { return { ok: false, error: errorText(error), hosts: this.list() }; }
    });
  }

  async handle({ action, id, link, name }) {
    switch (action) {
      case "list": return {};
      case "add": return { id: await this.add(link, name) };
      case "rename": return this.rename(id, name);
      case "remove": return this.remove(id);
      case "check": {
        const { hostName, composer } = await this.client(id).connect();
        return { hostName, projects: composer.projects.length };
      }
      default: throw new Error("无效的电脑操作");
    }
  }

  stored() { return this.configStore.load().remoteHosts || []; }

  list() {
    return this.stored().map(({ id, name }) => ({ id, name, connected: !!this.clients.get(id)?.connected }));
  }

  find(reference) {
    const host = this.stored().find(item => item.id === reference) || this.stored().find(item => item.name === reference);
    if (!host) throw new Error(`没有名为「${reference || ""}」的电脑，请先在「远程连接 → 其他设备」添加`);
    return host;
  }

  assertName(name, id) {
    if (!name) throw new Error("请填写电脑名称");
    if (this.stored().some(host => host.id !== id && host.name === name)) throw new Error("已有同名电脑。请换个名称，重新配对过的电脑请先移除旧记录");
  }

  async add(link, label) {
    const { secret, hostName, ...pairing } = await parsePairing(link);
    const name = cleanName(label) || hostName;
    if (this.configStore.load().remoteControl?.pairing?.sessionId === pairing.sessionId) throw new Error("这是本机的配对链接，请复制另一台电脑的链接");
    if (this.stored().some(host => host.sessionId === pairing.sessionId)) throw new Error("这台电脑已经添加过");
    if (this.stored().length >= MAX_HOSTS) throw new Error(`最多添加 ${MAX_HOSTS} 台电脑`);
    this.assertName(name);
    // 系统加密不可用时 encrypt 会抛错，此时不保存。
    const host = { id: randomUUID(), name, ...pairing, secretEncrypted: this.codec.encrypt(secret), deviceId: randomUUID() };
    this.configStore.update(config => { config.remoteHosts = [...(config.remoteHosts || []), host]; });
    return host.id;
  }

  rename(id, label) {
    const name = cleanName(label);
    this.find(id);
    this.assertName(name, id);
    this.configStore.update(config => { config.remoteHosts.find(host => host.id === id).name = name; });
    const client = this.clients.get(id);
    if (client) client.host = { ...client.host, name };
    return {};
  }

  remove(id) {
    this.find(id);
    this.configStore.update(config => { config.remoteHosts = config.remoteHosts.filter(host => host.id !== id); });
    this.clients.get(id)?.close();
    this.clients.delete(id);
    return {};
  }

  client(reference) {
    const { secretEncrypted, ...host } = this.find(reference);
    if (!this.clients.has(host.id)) {
      this.clients.set(host.id, new RemoteHostClient({
        host: { ...host, secret: this.codec.decrypt(secretEncrypted) }, deviceName: this.deviceName, WebSocket: this.WebSocket,
      }));
    }
    return this.clients.get(host.id);
  }

  shutdown() {
    for (const client of this.clients.values()) client.close();
    this.clients.clear();
  }
}

module.exports = { RemoteHosts, parsePairing };
