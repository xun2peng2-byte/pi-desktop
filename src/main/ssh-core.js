"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { privateKeyFile } = require("./ssh-import");

const STORE_VERSION = 1;
const DEFAULT_SSH_PORT = 22;
const NAME_MAX_LENGTH = 64;
const SFTP_DONE_MARKER = "PI_SFTP_DONE:";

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
  const authType = connection.authType === "key" ? "key" : "password";
  const args = [
    "-p", String(connection.port || DEFAULT_SSH_PORT),
    "-o", "ServerAliveInterval=30",
    "-o", "ServerAliveCountMax=3",
    "-o", "ConnectTimeout=15",
    "-o", "StrictHostKeyChecking=accept-new",
    "-o", `UserKnownHostsFile=${knownHostsPath}`,
  ];
  if (authType === "key") {
    args.push(
      "-o", "PreferredAuthentications=publickey",
      "-o", "PubkeyAuthentication=yes",
      "-o", "PasswordAuthentication=no",
      "-o", "KbdInteractiveAuthentication=no",
      // ssh 只在 NumberOfPasswordPrompts >= 1 时才提示私钥口令（sshpass 才能应答）；设为 0 会让
      // 带口令的私钥在签名阶段重新加载失败：Server accepts key 之后直接 Permission denied。
      "-o", `NumberOfPasswordPrompts=${connection.passphrase ? 1 : 0}`,
    );
    if (connection.keyPath) args.push("-o", "IdentitiesOnly=yes", "-i", portablePath(connection.keyPath));
  } else {
    args.push(
      "-o", "PreferredAuthentications=password,keyboard-interactive",
      "-o", "PubkeyAuthentication=no",
      "-o", "NumberOfPasswordPrompts=1",
    );
  }
  args.push("-T", connectionTarget(connection), "sh -s");
  return args;
}

function buildSshpassInvocation(runtime, connection, options) {
  return {
    command: runtime.sshpassPath,
    args: ["-e", runtime.sshPath, ...buildSshArgs(connection, options)],
    env: { SSHPASS: connection.password },
  };
}

function buildSshInvocation(runtime, connection, options) {
  if (connection.authType !== "key") return buildSshpassInvocation(runtime, connection, options);
  const sshArgs = buildSshArgs(connection, options);
  if (connection.passphrase) {
    return {
      command: runtime.sshpassPath,
      args: ["-P", "Enter passphrase for key", "-e", runtime.sshPath, ...sshArgs],
      env: { SSHPASS: connection.passphrase },
    };
  }
  return { command: runtime.sshPath, args: sshArgs, env: {} };
}

function buildSftpArgs(connection, options = {}) {
  const args = buildSshArgs(connection, options).slice(2, -3);
  if (connection.authType !== "key") args.push("-o", "BatchMode=no");
  // -b 会让 sftp 内部强制 BatchMode=yes（无法用 -o 覆盖）：靠口令提示认证时一条提示都不会出现，
  // sshpass 无从应答，连接必然 Permission denied。所以只要需要提示（密码认证、带口令的私钥）就不传 -b；
  // 去掉 -b 后 sftp 仍从 stdin 读同一份批处理：出错继续执行，但退出码仍为 1。
  const promptRequired = connection.authType !== "key" || !!connection.passphrase;
  const batchFlag = promptRequired ? [] : ["-b", "-"];
  // 不再传 -B：OpenSSH 10 客户端在 -B 超过服务端上限时直接报
  // "Outbound message too long"，导致 256KB 以上的文件传不上去，用默认缓冲区。
  return [
    "-P", String(connection.port || DEFAULT_SSH_PORT),
    "-R", "128",
    ...batchFlag,
    ...args,
    connectionTarget(connection),
  ];
}

function buildSftpInvocation(runtime, connection, options = {}) {
  const args = buildSftpArgs(connection, options);
  if (connection.authType === "key" && !connection.passphrase) {
    return { command: runtime.sftpPath, args, env: {}, marker: null };
  }
  const passphrase = connection.authType === "key";
  const sshpassArgs = passphrase ? ["-P", "Enter passphrase for key", "-e"] : ["-e"];
  const env = passphrase ? { SSHPASS: connection.passphrase } : { SSHPASS: connection.password };
  // sshpass 只用来回答口令提示；Windows 版在 sftp 退出后不回收，因此包一层完成标记。
  const launch = launchSftpWithMarker(runtime.sftpPath, args, options.platform);
  return {
    command: runtime.sshpassPath,
    args: [...sshpassArgs, ...launch.args],
    env,
    marker: launch.marker,
  };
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
  SshConnectionStore,
  SFTP_DONE_MARKER,
  buildSshArgs,
  buildSshInvocation,
  buildSshpassInvocation,
  buildSftpArgs,
  buildSftpInvocation,
  clientConnection,
  connectionTarget,
  launchSftpWithMarker,
  validateConnection,
};
