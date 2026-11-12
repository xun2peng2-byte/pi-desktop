"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { privateKeyFile } = require("./ssh-import");

// version 2：新增 forwards（端口转发规则）与连接的 jumpHostId（跳板机）。旧版本读取时
// 只认 connections，字段缺省即为「无跳板机 / 无转发规则」。
const STORE_VERSION = 2;
const DEFAULT_SSH_PORT = 22;
const NAME_MAX_LENGTH = 64;
const SFTP_DONE_MARKER = "PI_SFTP_DONE:";
const FORWARD_TYPES = ["local", "remote", "dynamic"];
const BIND_HOST_PATTERN = /^[A-Za-z0-9._:\-[\]*]+$/;

function text(value) {
  return typeof value === "string" ? value.trim() : "";
}

function validateConnection(input) {
  const name = text(input && input.name);
  const host = text(input && input.host);
  const username = text(input && input.username);
  const port = Number(input && input.port) || DEFAULT_SSH_PORT;

  if (!name) throw new Error("请填写连接名称");
  if (name.length > NAME_MAX_LENGTH) throw new Error(`连接名称不能超过 ${NAME_MAX_LENGTH} 个字符`);
  if (/[[\]\r\n]/.test(name)) throw new Error("连接名称不能包含方括号或换行");
  if (!host) throw new Error("请填写 SSH 主机");
  if (/\s|[\r\n\0]/.test(host)) throw new Error("SSH 主机不能包含空白字符");
  if (!username) throw new Error("请填写 SSH 用户名");
  if (/\s|[\r\n\0]/.test(username)) throw new Error("SSH 用户名不能包含空白字符");
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("SSH 端口必须是 1 到 65535 的整数");

  return { name, host, port, username };
}

function portNumber(value, label, { allowZero = false } = {}) {
  const port = Number(value);
  const min = allowZero ? 0 : 1;
  if (!Number.isInteger(port) || port < min || port > 65535) throw new Error(`${label}必须是 ${min} 到 65535 的整数`);
  return port;
}

function hostField(value, label, fallback = "") {
  const host = text(value) || fallback;
  if (!host) throw new Error(`请填写${label}`);
  if (host.length > 255 || !BIND_HOST_PATTERN.test(host)) throw new Error(`${label}格式无效`);
  return host;
}

/** 端口转发规则：local / dynamic 在本机监听，remote 在远端监听后连回本机。 */
function validateForward(input) {
  const name = text(input && input.name);
  if (!name) throw new Error("请填写转发名称");
  if (name.length > NAME_MAX_LENGTH) throw new Error(`转发名称不能超过 ${NAME_MAX_LENGTH} 个字符`);
  if (/[\r\n]/.test(name)) throw new Error("转发名称不能包含换行");
  const connectionId = text(input && input.connectionId);
  if (!connectionId) throw new Error("请选择 SSH 连接");
  const type = text(input && input.type);
  if (!FORWARD_TYPES.includes(type)) throw new Error("转发类型必须是 local、remote 或 dynamic");
  const rule = {
    name,
    connectionId,
    type,
    bindHost: hostField(input.bindHost, "监听地址", type === "remote" ? "localhost" : "127.0.0.1"),
    bindPort: portNumber(input.bindPort, "监听端口", { allowZero: type === "remote" }),
    targetHost: "",
    targetPort: 0,
  };
  if (type !== "dynamic") {
    rule.targetHost = hostField(input.targetHost, "目标地址");
    rule.targetPort = portNumber(input.targetPort, "目标端口");
  }
  return rule;
}

function emptyDocument() {
  return { version: STORE_VERSION, connections: [], forwards: [] };
}

function readDocument(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!parsed || !Array.isArray(parsed.connections)) return emptyDocument();
    const valid = (item) => item && typeof item === "object";
    return {
      version: STORE_VERSION,
      connections: parsed.connections.filter(valid),
      forwards: Array.isArray(parsed.forwards) ? parsed.forwards.filter(valid) : [],
    };
  } catch (error) {
    if (error && error.code === "ENOENT") return emptyDocument();
    if (error instanceof SyntaxError) throw new Error("SSH 连接配置已损坏，无法读取");
    throw error;
  }
}

function writeDocument(file, document) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(document, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
  try {
    fs.renameSync(temp, file);
  } catch (error) {
    fs.rmSync(temp, { force: true });
    throw error;
  }
  try { fs.chmodSync(file, 0o600); } catch { /* Windows ACLs are managed by the OS encryption backend. */ }
}

function clientConnection(record) {
  const authType = record.authType === "key" ? "key" : "password";
  return {
    id: record.id,
    name: record.name,
    host: record.host,
    port: record.port,
    username: record.username,
    authType,
    hasPassword: !!record.passwordEncrypted,
    hasPassphrase: !!record.passphraseEncrypted,
    keyPath: authType === "key" ? text(record.keyPath) : "",
    keyName: authType === "key" && record.keyPath ? path.basename(record.keyPath) : "",
    jumpHostId: text(record.jumpHostId),
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

function clientForward(record) {
  return {
    id: record.id,
    name: record.name,
    connectionId: record.connectionId,
    type: record.type,
    bindHost: record.bindHost,
    bindPort: record.bindPort,
    targetHost: record.targetHost || "",
    targetPort: record.targetPort || 0,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

/** 从 startId 沿 jumpHostId 往上走，若回到 selfId 即成环。 */
function jumpChainContains(connections, startId, selfId) {
  const byId = new Map(connections.map((item) => [item.id, item]));
  const seen = new Set();
  let current = startId;
  while (current) {
    if (current === selfId) return true;
    if (seen.has(current)) return false;
    seen.add(current);
    current = text(byId.get(current) && byId.get(current).jumpHostId);
  }
  return false;
}

class SshConnectionStore {
  constructor(file, codec) {
    if (!codec || typeof codec.encrypt !== "function" || typeof codec.decrypt !== "function") {
      throw new TypeError("SSH credential codec is required");
    }
    this.file = file;
    this.codec = codec;
  }

  list() {
    return readDocument(this.file).connections.map(clientConnection).sort((a, b) => a.name.localeCompare(b.name));
  }

  find(reference) {
    const key = text(reference);
    if (!key) return null;
    const lower = key.toLocaleLowerCase();
    const record = readDocument(this.file).connections.find(
      (item) => item.id === key || text(item.name).toLocaleLowerCase() === lower,
    );
    if (!record) return null;
    let password = "";
    let passphrase = "";
    if (record.passwordEncrypted) {
      try {
        password = this.codec.decrypt(record.passwordEncrypted);
      } catch {
        throw new Error(`SSH 连接「${record.name}」的密码无法解密，请重新保存`);
      }
    }
    if (record.passphraseEncrypted) {
      try {
        passphrase = this.codec.decrypt(record.passphraseEncrypted);
      } catch {
        throw new Error(`SSH 连接「${record.name}」的私钥口令无法解密，请重新保存`);
      }
    }
    return { ...clientConnection(record), password, passphrase };
  }

  save(input, previousId) {
    const normalized = validateConnection(input || {});
    const document = readDocument(this.file);
    const requestedId = text(previousId) || text(input && input.id);
    const index = requestedId ? document.connections.findIndex((item) => item.id === requestedId) : -1;
    if (requestedId && index < 0) throw new Error("要编辑的 SSH 连接不存在");
    const previous = index >= 0 ? document.connections[index] : null;
    const duplicate = document.connections.find(
      (item) => item.id !== (previous && previous.id) && text(item.name).toLocaleLowerCase() === normalized.name.toLocaleLowerCase(),
    );
    if (duplicate) throw new Error(`连接名称「${normalized.name}」已存在`);

    const now = Date.now();
    const record = {
      ...(previous || {}),
      ...normalized,
      id: previous ? previous.id : crypto.randomBytes(8).toString("hex"),
      createdAt: previous ? previous.createdAt : now,
      updatedAt: now,
    };
    const authType = input.authType === undefined && previous
      ? (previous.authType === "key" ? "key" : "password")
      : input.authType === "key" ? "key" : "password";
    record.authType = authType;
    if (authType === "password") {
      delete record.keyPath;
      delete record.passphraseEncrypted;
      if (input.password === undefined) {
        if (previous && previous.passwordEncrypted) record.passwordEncrypted = previous.passwordEncrypted;
      } else if (input.password === "") {
        delete record.passwordEncrypted;
      } else {
        record.passwordEncrypted = this.codec.encrypt(String(input.password));
      }
      if (!record.passwordEncrypted) throw new Error("请填写 SSH 密码");
    } else {
      delete record.passwordEncrypted;
      const rawKeyPath = input.keyPath === undefined && previous ? text(previous.keyPath) : text(input.keyPath);
      record.keyPath = rawKeyPath ? path.resolve(rawKeyPath.replace(/^~(?=$|[\\/])/, os.homedir())) : "";
      if (record.keyPath) {
        let stat;
        try { stat = fs.statSync(record.keyPath); } catch { throw new Error(`SSH 私钥不存在：${record.keyPath}`); }
        if (!stat.isFile()) throw new Error(`SSH 私钥不是文件：${record.keyPath}`);
        if (!privateKeyFile(record.keyPath)) throw new Error(`无法识别 SSH 私钥格式：${record.keyPath}`);
      }
      if (input.passphrase === undefined) {
        if (previous && previous.passphraseEncrypted) record.passphraseEncrypted = previous.passphraseEncrypted;
      } else if (input.passphrase === "") {
        delete record.passphraseEncrypted;
      } else {
        record.passphraseEncrypted = this.codec.encrypt(String(input.passphrase));
      }
    }

    const jumpHostId = input.jumpHostId === undefined && previous ? text(previous.jumpHostId) : text(input.jumpHostId);
    if (jumpHostId) {
      if (jumpHostId === record.id) throw new Error("跳板机不能是连接自身");
      if (!document.connections.some((item) => item.id === jumpHostId)) throw new Error("所选跳板机连接不存在");
      if (jumpChainContains(document.connections, jumpHostId, record.id)) throw new Error("跳板机设置会形成环路");
      record.jumpHostId = jumpHostId;
    } else {
      delete record.jumpHostId;
    }

    if (index >= 0) document.connections[index] = record;
    else document.connections.push(record);
    writeDocument(this.file, document);
    return { connection: clientConnection(record), previous: previous ? clientConnection(previous) : null };
  }

  delete(id) {
    const document = readDocument(this.file);
    const index = document.connections.findIndex((item) => item.id === id);
    if (index < 0) throw new Error("SSH 连接不存在");
    const dependents = document.connections.filter((item) => item.jumpHostId === id).map((item) => item.name);
    if (dependents.length) throw new Error(`该连接是「${dependents.join("」「")}」的跳板机，请先修改这些连接`);
    const [removed] = document.connections.splice(index, 1);
    const removedForwards = document.forwards.filter((item) => item.connectionId === id).map((item) => item.id);
    document.forwards = document.forwards.filter((item) => item.connectionId !== id);
    writeDocument(this.file, document);
    return { ...clientConnection(removed), removedForwards };
  }

  listForwards() {
    const document = readDocument(this.file);
    const names = new Map(document.connections.map((item) => [item.id, item.name]));
    return document.forwards
      .map((record) => ({ ...clientForward(record), connectionName: names.get(record.connectionId) || "" }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  findForward(id) {
    const record = readDocument(this.file).forwards.find((item) => item.id === text(id));
    return record ? clientForward(record) : null;
  }

  saveForward(input, previousId) {
    const normalized = validateForward(input || {});
    const document = readDocument(this.file);
    if (!document.connections.some((item) => item.id === normalized.connectionId)) throw new Error("所选 SSH 连接不存在");
    const requestedId = text(previousId) || text(input && input.id);
    const index = requestedId ? document.forwards.findIndex((item) => item.id === requestedId) : -1;
    if (requestedId && index < 0) throw new Error("要编辑的端口转发不存在");
    const previous = index >= 0 ? document.forwards[index] : null;
    const duplicate = document.forwards.find((item) =>
      item.id !== (previous && previous.id) && text(item.name).toLocaleLowerCase() === normalized.name.toLocaleLowerCase());
    if (duplicate) throw new Error(`转发名称「${normalized.name}」已存在`);
    const now = Date.now();
    const record = {
      ...normalized,
      id: previous ? previous.id : crypto.randomBytes(8).toString("hex"),
      createdAt: previous ? previous.createdAt : now,
      updatedAt: now,
    };
    if (index >= 0) document.forwards[index] = record;
    else document.forwards.push(record);
    writeDocument(this.file, document);
    return clientForward(record);
  }

  deleteForward(id) {
    const document = readDocument(this.file);
    const index = document.forwards.findIndex((item) => item.id === text(id));
    if (index < 0) throw new Error("端口转发不存在");
    const [removed] = document.forwards.splice(index, 1);
    writeDocument(this.file, document);
    return clientForward(removed);
  }
}

function quoteCommandLine(value) {
  const text = String(value);
  if (!text) return '""';
  return /[\s"]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/**
 * Windows 版 sshpass（ConPTY 实现）在子进程退出后仍阻塞在输出管道上，永远不会自己退出，
 * “等待进程结束”在这条路径上不成立。用 cmd.exe 包一层：sftp 结束后由 cmd.exe 回显
 * 完成标记与退出码，调用方见到标记就主动回收 sshpass（见 ssh-transfer.js 的 runSftpBatch）。
 * 原生 sshpass（macOS/Linux）行为正常，保持原样。
 */
function launchSftpWithMarker(sftpPath, args, platform = process.platform) {
  if (platform !== "win32") return { args: [sftpPath, ...args], marker: null };
  const line = [sftpPath, ...args].map(quoteCommandLine).join(" ");
  return {
    args: ["cmd.exe", "/c", `${line} && echo ${SFTP_DONE_MARKER}0 || echo ${SFTP_DONE_MARKER}1`],
    marker: SFTP_DONE_MARKER,
  };
}

module.exports = {
  FORWARD_TYPES,
  SshConnectionStore,
  SFTP_DONE_MARKER,
  clientConnection,
  clientForward,
  launchSftpWithMarker,
  validateConnection,
  validateForward,
};
