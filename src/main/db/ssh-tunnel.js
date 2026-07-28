// SSH 隧道 —— 经跳板机转发本地端口到目标数据库（ssh2 驱动，按需加载）
"use strict";

const net = require("net");
const fs = require("fs");
const { requireDriver } = require("./drivers");

const SSH_READY_TIMEOUT_MS = 20000;

/**
 * 建立 SSH 隧道；返回 { port, close }。
 * cfg: { host, port, username, authType: "password"|"key", password, keyPath, passphrase,
 *        targetHost, targetPort }
 */
function openTunnel(cfg) {
  const { Client } = requireDriver("ssh");
  const ssh = new Client();

  const connectCfg = {
    host: cfg.host,
    port: Number(cfg.port) || 22,
    username: cfg.username,
    readyTimeout: SSH_READY_TIMEOUT_MS,
  };
  if (cfg.authType === "key") {
    if (!cfg.keyPath || !fs.existsSync(cfg.keyPath)) {
      return Promise.reject(new Error(`SSH 私钥不存在：${cfg.keyPath || "(未填写)"}`));
    }
    connectCfg.privateKey = fs.readFileSync(cfg.keyPath);
    if (cfg.passphrase) connectCfg.passphrase = cfg.passphrase;
  } else {
    connectCfg.password = cfg.password || "";
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    const server = net.createServer((sock) => {
      ssh.forwardOut("127.0.0.1", 0, cfg.targetHost, cfg.targetPort, (err, stream) => {
        if (err) {
          sock.destroy();
          return;
        }
        sock.pipe(stream).pipe(sock);
        sock.on("error", () => stream.destroy());
        stream.on("error", () => sock.destroy());
      });
    });

    const fail = (err) => {
      if (settled) return;
      settled = true;
      try { server.close(); } catch { /* ignore */ }
      try { ssh.end(); } catch { /* ignore */ }
      reject(err);
    };

    ssh.on("ready", () => {
      server.listen(0, "127.0.0.1", () => {
        if (settled) return;
        settled = true;
        const port = server.address().port;
        resolve({
          port,
          close: () => {
            try { server.close(); } catch { /* ignore */ }
            try { ssh.end(); } catch { /* ignore */ }
          },
        });
      });
    });
    ssh.on("error", (err) => fail(new Error(`SSH 连接失败：${err.message}`)));
    try {
      ssh.connect(connectCfg);
    } catch (err) {
      fail(err);
    }
  });
}

module.exports = { openTunnel };
