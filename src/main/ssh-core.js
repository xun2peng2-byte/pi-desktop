"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const STORE_VERSION = 1;
const DEFAULT_SSH_PORT = 22;
const NAME_MAX_LENGTH = 64;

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

function emptyDocument() {
  return { version: STORE_VERSION, connections: [] };
}

function readDocument(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!parsed || !Array.isArray(parsed.connections)) return emptyDocument();
    return { version: STORE_VERSION, connections: parsed.connections.filter((item) => item && typeof item === "object") };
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
  return {
    id: record.id,
    name: record.name,
    host: record.host,
    port: record.port,
    username: record.username,
    hasPassword: !!record.passwordEncrypted,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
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
    if (record.passwordEncrypted) {
      try {
        password = this.codec.decrypt(record.passwordEncrypted);
      } catch {
        throw new Error(`SSH 连接「${record.name}」的密码无法解密，请重新保存`);
      }
    }
    return { ...clientConnection(record), password };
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
    if (input.password === undefined) {
      if (previous && previous.passwordEncrypted) record.passwordEncrypted = previous.passwordEncrypted;
    } else if (input.password === "") {
      delete record.passwordEncrypted;
    } else {
      record.passwordEncrypted = this.codec.encrypt(String(input.password));
    }
    if (!record.passwordEncrypted) throw new Error("请填写 SSH 密码");

    if (index >= 0) document.connections[index] = record;
    else document.connections.push(record);
    writeDocument(this.file, document);
    return { connection: clientConnection(record), previous: previous ? clientConnection(previous) : null };
  }

  delete(id) {
    const document = readDocument(this.file);
    const index = document.connections.findIndex((item) => item.id === id);
    if (index < 0) throw new Error("SSH 连接不存在");
    const [removed] = document.connections.splice(index, 1);
    writeDocument(this.file, document);
    return clientConnection(removed);
  }
}

function connectionTarget(connection) {
  return `${connection.username}@${connection.host}`;
}

function portablePath(value) {
  return process.platform === "win32" ? String(value).replace(/\\/g, "/") : String(value);
}

function buildSshArgs(connection, options = {}) {
  const knownHostsPath = portablePath(options.knownHostsPath);
  const args = [
    "-p", String(connection.port || DEFAULT_SSH_PORT),
    "-o", "ServerAliveInterval=30",
    "-o", "ServerAliveCountMax=3",
    "-o", "ConnectTimeout=15",
    "-o", "StrictHostKeyChecking=accept-new",
    "-o", `UserKnownHostsFile=${knownHostsPath}`,
    "-o", "PreferredAuthentications=password,keyboard-interactive",
    "-o", "PubkeyAuthentication=no",
    "-o", "NumberOfPasswordPrompts=1",
    "-T",
    connectionTarget(connection),
    "sh -s",
  ];
  return args;
}

function buildSshpassInvocation(runtime, connection, options) {
  return {
    command: runtime.sshpassPath,
    args: ["-e", runtime.sshPath, ...buildSshArgs(connection, options)],
    env: { SSHPASS: connection.password },
  };
}

module.exports = {
  SshConnectionStore,
  buildSshArgs,
  buildSshpassInvocation,
  clientConnection,
  connectionTarget,
  validateConnection,
};
