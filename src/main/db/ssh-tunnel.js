// SSH 隧道 —— 经跳板机转发本地端口到目标数据库（ssh2 随应用内置）
"use strict";

const net = require("net");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { KnownHostsStore } = require("../ssh-known-hosts");

const SSH_READY_TIMEOUT_MS = 20000;

function defaultKnownHostsStore() {
  const home = os.homedir();
  const readOnlyFiles = home ? [path.join(home, ".ssh", "known_hosts")] : [];
  let appKnownHosts = null;
  try {
    const { app } = require("electron");
    if (app && typeof app.getPath === "function") {
      appKnownHosts = path.join(app.getPath("userData"), "ssh", "known_hosts");
    }
  } catch {
    // 非 Electron 单测环境退回临时/主目录只读校验
  }
  if (!appKnownHosts && home) {
    appKnownHosts = path.join(home, ".pi", "agent", "db-known_hosts");
  }
  return appKnownHosts ? new KnownHostsStore({ file: appKnownHosts, readOnlyFiles }) : null;
}

/**
 * 建立 SSH 隧道；返回 { port, close }。
 * cfg: { host, port, username, authType: "password"|"key", password, keyPath, passphrase,
 *        targetHost, targetPort, knownHosts?, hostVerifier?, Client? }
 */
async function openTunnel(cfg) {
  const Client = cfg.Client || require("ssh2").Client;
  const ssh = new Client();
  const sshPort = Number(cfg.port) || 22;

  const connectCfg = {
    host: cfg.host,
    port: sshPort,
    username: cfg.username,
    readyTimeout: SSH_READY_TIMEOUT_MS,
  };
  if (cfg.authType === "key") {
    if (!cfg.keyPath) {
      throw new Error("SSH 私钥不存在：(未填写)");
    }
    try {
      connectCfg.privateKey = await fs.promises.readFile(cfg.keyPath);
    } catch {
      throw new Error(`SSH 私钥不存在或无法读取：${cfg.keyPath}`);
    }
    if (cfg.passphrase) connectCfg.passphrase = cfg.passphrase;
  } else {
    connectCfg.password = cfg.password || "";
  }

  let hostKeyError = null;
  if (typeof cfg.hostVerifier === "function") {
    connectCfg.hostVerifier = cfg.hostVerifier;
  } else if (cfg.hostVerifier !== false) {
    const store = cfg.knownHosts || defaultKnownHostsStore();
    if (store && typeof store.check === "function") {
      connectCfg.hostVerifier = (hashedKey, verify) => {
        const blob = Buffer.isBuffer(hashedKey) ? hashedKey : Buffer.from(hashedKey || []);
        const check = store.check(cfg.host, sshPort, blob);
        if (check.status === "trusted") return verify ? verify(true) : true;
        if (check.status === "revoked") {
          hostKeyError = new Error(`SSH 主机密钥已被吊销（${cfg.host}:${sshPort}，${check.fingerprint}）`);
          return verify ? verify(false) : false;
        }
        if (check.status === "changed") {
          hostKeyError = new Error(`SSH 主机密钥已变更（${cfg.host}:${sshPort}，${check.fingerprint}），可能存在中间人攻击`);
          return verify ? verify(false) : false;
        }
        // 首次连接（TOFU）：记录主机指纹，后续连接若变更立即拒绝
        try {
          if (typeof store.accept === "function") store.accept(cfg.host, sshPort, blob);
        } catch {
          // 落盘失败不阻断首次连接，但已记录内存状态
        }
        return verify ? verify(true) : true;
      };
    }
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    let closed = false;
    const sockets = new Set();

    const cleanup = () => {
      if (closed) return;
      closed = true;
      for (const sock of [...sockets]) {
        try { sock.destroy(); } catch { /* ignore */ }
      }
      sockets.clear();
      try { server.close(); } catch { /* ignore */ }
      try { ssh.end(); } catch { /* ignore */ }
    };

    const server = net.createServer((sock) => {
      if (closed) {
        sock.destroy();
        return;
      }
      sockets.add(sock);
      sock.once("close", () => sockets.delete(sock));
      ssh.forwardOut("127.0.0.1", 0, cfg.targetHost, cfg.targetPort, (err, stream) => {
        if (err || closed) {
          sock.destroy();
          if (stream) try { stream.destroy(); } catch { /* ignore */ }
          return;
        }
        sock.pipe(stream).pipe(sock);
        sock.on("error", () => { try { stream.destroy(); } catch { /* ignore */ } });
        stream.on("error", () => { try { sock.destroy(); } catch { /* ignore */ } });
      });
    });

    const fail = (err) => {
      if (settled) {
        cleanup();
        return;
      }
      settled = true;
      cleanup();
      reject(hostKeyError || err);
    };

    server.on("error", (err) => fail(new Error(`SSH 隧道本地监听失败：${err.message}`)));
    ssh.on("error", (err) => fail(new Error(`SSH 连接失败：${err.message}`)));
    ssh.on("close", () => {
      if (!settled) fail(new Error("SSH 连接在就绪前关闭"));
      else cleanup();
    });

    ssh.on("ready", () => {
      if (settled || closed) return;
      server.listen(0, "127.0.0.1", () => {
        if (settled || closed) {
          cleanup();
          return;
        }
        settled = true;
        const addr = server.address();
        const port = addr && typeof addr === "object" ? addr.port : 0;
        resolve({ port, close: cleanup });
      });
    });

    try {
      ssh.connect(connectCfg);
    } catch (err) {
      fail(err);
    }
  });
}

module.exports = { openTunnel };
