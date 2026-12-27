"use strict";

// ---------------------------------------------------------------------------
// 基于 ssh2 的连接建立：认证、跳板机链与主机指纹校验。
//
// 取代原来「OpenSSH 客户端 + sshpass 应答口令」的子进程方案。认证顺序与跳板机链
// 的语义参考 rssh（https://github.com/rssh-org/rssh，MIT）core/src/ssh/auth.rs 与
// bastion.rs：
//   - 密码：password → keyboard-interactive（单个隐藏的密码提示自动用已存密码应答）；
//   - 私钥：publickey（加密私钥没有已存口令时询问用户，口令在本次运行期内缓存）；
//   - 私钥路径留空：SSH Agent / Pageant → ~/.ssh 默认私钥；
//   - 以上任一方式之后服务端仍要求 keyboard-interactive（如 2FA 验证码）时询问用户。
// 跳板机链按 OpenSSH `-J entry,...,last target` 的顺序逐跳 direct-tcpip 转发。
//
// 需要用户参与的步骤（未知指纹、私钥口令、验证码）都经 prompter.ask() 交给界面；
// 没有 prompter 的后台调用直接失败并说明原因，不会无限等待。
// ---------------------------------------------------------------------------

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
let ssh2Module = null;
function loadSsh2() {
  if (!ssh2Module) ssh2Module = require("ssh2");
  return ssh2Module;
}

const DEFAULT_CONNECT_TIMEOUT_MS = 20000;
const DEFAULT_KEEPALIVE_MS = 30000;
const MAX_JUMP_HOPS = 8;
const MAX_KEY_BYTES = 4 * 1024 * 1024;
const DEFAULT_IDENTITY_NAMES = ["id_ed25519", "id_ecdsa", "id_rsa"];
const WINDOWS_AGENT_PIPE = "\\\\.\\pipe\\openssh-ssh-agent";

class SshConnectError extends Error {
  constructor(message, code) {
    super(message);
    this.name = "SshConnectError";
    this.code = code || "ssh_connect_failed";
  }
}

function label(connection) {
  return connection.name || `${connection.username}@${connection.host}`;
}

function endpoint(connection) {
  return `${connection.host}:${connection.port || 22}`;
}

/** 按 jumpHostId 解析跳板机链，返回 [入口, ..., 目标]。去环并限制跳数。 */
function resolveHopChain(target, findConnection) {
  const chain = [target];
  const visited = new Set([target.id]);
  let nextId = target.jumpHostId || "";
  while (nextId) {
    if (visited.has(nextId)) {
      const names = chain.map(label).reverse();
      throw new SshConnectError(`跳板机配置形成环路：${names.join(" → ")}`, "ssh_jump_cycle");
    }
    if (chain.length > MAX_JUMP_HOPS) throw new SshConnectError(`跳板机链超过 ${MAX_JUMP_HOPS} 跳`, "ssh_jump_too_many");
    const hop = findConnection(nextId);
    if (!hop) throw new SshConnectError(`跳板机连接不存在（${nextId}），请重新选择`, "ssh_jump_missing");
    visited.add(nextId);
    chain.unshift(hop);
    nextId = hop.jumpHostId || "";
  }
  return chain;
}

function agentCandidates(env, platform) {
  const candidates = [];
  if (env.SSH_AUTH_SOCK) candidates.push(env.SSH_AUTH_SOCK);
  if (platform === "win32") candidates.push(WINDOWS_AGENT_PIPE, "pageant");
  return [...new Set(candidates)];
}

function defaultIdentityFiles(home) {
  return DEFAULT_IDENTITY_NAMES.map((name) => path.join(home, ".ssh", name));
}

function readKeyFile(file) {
  let stat;
  try { stat = fs.statSync(file); } catch { return null; }
  if (!stat.isFile() || stat.size > MAX_KEY_BYTES) return null;
  try { return fs.readFileSync(file); } catch { return null; }
}

/** 解析私钥：返回 { key } / { needsPassphrase } / { badPassphrase } / { error }。 */
function parsePrivateKey(data, passphrase) {
  const parsed = loadSsh2().utils.parseKey(data, passphrase || undefined);
  if (parsed instanceof Error) {
    if (/no passphrase given/i.test(parsed.message)) return { needsPassphrase: true };
    if (/bad passphrase|integrity check failed/i.test(parsed.message)) return { badPassphrase: true };
    return { error: parsed.message };
  }
  const key = Array.isArray(parsed) ? parsed[0] : parsed;
  if (!key || typeof key.isPrivateKey !== "function" || !key.isPrivateKey()) return { error: "不是私钥文件" };
  return { key };
}

/**
 * 可暂停的连接超时：等待用户确认指纹 / 输入口令期间不计时，避免用户还没看完提示连接就超时。
 */
function pausableTimer(ms, onTimeout) {
  let remaining = ms;
  let startedAt = 0;
  let timer = null;
  let paused = 0;
  const start = () => {
    if (timer || remaining <= 0) return;
    startedAt = Date.now();
    timer = setTimeout(onTimeout, remaining);
  };
  return {
    start,
    pause() {
      paused += 1;
      if (!timer) return;
      clearTimeout(timer);
      timer = null;
      remaining = Math.max(1000, remaining - (Date.now() - startedAt));
    },
    resume() {
      paused = Math.max(0, paused - 1);
      if (!paused) start();
    },
    clear() {
      clearTimeout(timer);
      timer = null;
      remaining = 0;
    },
  };
}

class HopConnector {
  constructor(hop, context) {
    this.hop = hop;
    this.context = context;
    const { Client } = loadSsh2();
    this.client = new Client();
    this.attempted = [];
    this.hostKeyFailure = null;
    this.cancelledByUser = false;
    this.kbdPasswordUsed = false;
    this.attempts = null;
  }

  async ask(request) {
    const { prompter } = this.context;
    if (!prompter || typeof prompter.ask !== "function") return null;
    this.timer?.pause();
    try {
      return await prompter.ask({ connectionId: this.hop.id, connectionName: label(this.hop), host: this.hop.host, port: this.hop.port || 22, ...request });
    } finally {
      this.timer?.resume();
    }
  }

  verifyHost(blob, verify) {
    const { knownHosts } = this.context;
    if (!knownHosts) return verify(true);
    const { host } = this.hop;
    const port = this.hop.port || 22;
    let check;
    try {
      check = knownHosts.check(host, port, blob);
    } catch (error) {
      this.hostKeyFailure = `读取 known_hosts 失败：${error.message}`;
      return verify(false);
    }
    if (check.status === "trusted") return verify(true);
    if (check.status === "revoked") {
      this.hostKeyFailure = `主机 ${endpoint(this.hop)} 的密钥已被吊销（@revoked），拒绝连接`;
      return verify(false);
    }
    const changed = check.status === "changed";
    const details = { host, port, keyType: check.keyType, fingerprint: check.fingerprint, connectionId: this.hop.id, connectionName: label(this.hop) };
    const canAsk = !!this.context.prompter && this.context.interactive;
    if (!canAsk) {
      if (changed) {
        // 后台调用（AI 命令、传输）不等待确认：密钥变更立即失败，由用户在界面里确认一次。
        this.hostKeyFailure = `主机 ${endpoint(this.hop)} 的 ${check.keyType} 密钥与已保存的不一致（${check.fingerprint}），可能存在中间人攻击，已拒绝连接。请在 SSH 连接管理中测试该连接并确认新指纹`;
        this.context.onHostKeyChanged?.(details);
        return verify(false);
      }
      // 未知主机首次使用即信任（与 OpenSSH StrictHostKeyChecking=accept-new 一致），只做无打扰提示。
      try {
        knownHosts.accept(host, port, blob);
        this.context.onHostTrusted?.(details);
      } catch (error) {
        this.context.log?.(`写入 known_hosts 失败：${error.message}`);
      }
      return verify(true);
    }
    this.ask({
      kind: "hostKey",
      status: changed ? "changed" : "unknown",
      keyType: check.keyType,
      fingerprint: check.fingerprint,
      knownTypes: check.knownTypes,
      changedIn: check.changedIn,
    }).then((accepted) => {
      if (!accepted) {
        this.hostKeyFailure = changed
          ? `主机 ${endpoint(this.hop)} 的密钥已变更，已拒绝连接`
          : `已拒绝主机 ${endpoint(this.hop)} 的指纹 ${check.fingerprint}`;
        this.cancelledByUser = !changed;
        verify(false);
        return;
      }
      try {
        knownHosts.accept(host, port, blob, { replace: changed });
      } catch (error) {
        this.context.log?.(`写入 known_hosts 失败：${error.message}`);
      }
      verify(true);
    }, (error) => {
      this.hostKeyFailure = `确认主机指纹失败：${error.message}`;
      verify(false);
    });
    return undefined;
  }

  buildAttempts() {
    const hop = this.hop;
    const attempts = [{ type: "none" }];
    if (hop.authType === "key") {
      if (hop.keyPath) {
        attempts.push({ type: "publickey", file: hop.keyPath, passphrase: hop.passphrase || "", explicit: true });
      } else {
        for (const agent of agentCandidates(this.context.env, this.context.platform)) attempts.push({ type: "agent", agent });
        for (const file of defaultIdentityFiles(this.context.home)) attempts.push({ type: "publickey", file, passphrase: "", explicit: false });
      }
    } else {
      attempts.push({ type: "password" });
    }
    attempts.push({ type: "keyboard-interactive" });
    return attempts;
  }

  async loadPublicKey(attempt) {
    const data = readKeyFile(attempt.file);
    if (!data) {
      if (attempt.explicit) throw new SshConnectError(`SSH 私钥不存在或无法读取：${attempt.file}`, "ssh_key_missing");
      return null;
    }
    const cache = this.context.passphraseCache;
    let passphrase = attempt.passphrase || (cache && cache.get(attempt.file)) || "";
    let result = parsePrivateKey(data, passphrase);
    let retry = false;
    while (result.needsPassphrase || result.badPassphrase) {
      if (result.badPassphrase && cache) cache.delete(attempt.file);
      const answer = await this.ask({ kind: "passphrase", keyPath: attempt.file, retry: retry || !!result.badPassphrase });
      if (typeof answer !== "string") {
        if (attempt.explicit) {
          this.cancelledByUser = !!this.context.prompter;
          throw new SshConnectError(this.context.prompter ? "已取消输入私钥口令" : `私钥 ${attempt.file} 已加密，请在连接设置中保存口令`, "ssh_passphrase_required");
        }
        return null;
      }
      passphrase = answer;
      retry = true;
      result = parsePrivateKey(data, passphrase);
    }
    if (result.error) {
      if (attempt.explicit) throw new SshConnectError(`无法解析 SSH 私钥 ${attempt.file}：${result.error}`, "ssh_key_invalid");
      return null;
    }
    if (passphrase && cache) cache.set(attempt.file, passphrase);
    return result.key;
  }

  keyboardInteractive(name, instructions, _lang, prompts, finish) {
    const hop = this.hop;
    const list = Array.isArray(prompts) ? prompts : [];
    const single = list.length === 1 && !list[0].echo && /pass(word|code)?|密码|口令/i.test(String(list[0].prompt || ""));
    if (hop.authType !== "key" && hop.password && single && !this.kbdPasswordUsed) {
      this.kbdPasswordUsed = true;
      finish([hop.password]);
      return;
    }
    this.ask({
      kind: "keyboardInteractive",
      name: String(name || ""),
      instructions: String(instructions || ""),
      prompts: list.map((item) => ({ prompt: String(item.prompt || ""), echo: !!item.echo })),
    }).then((answers) => {
      if (!Array.isArray(answers)) {
        this.cancelledByUser = !!this.context.prompter;
        this.attempts = [];
        finish(list.map(() => ""));
        return;
      }
      finish(list.map((_item, index) => String(answers[index] == null ? "" : answers[index])));
    }, () => finish(list.map(() => "")));
  }

  authHandler(methodsLeft, partialSuccess, callback) {
    if (!this.attempts) this.attempts = this.buildAttempts();
    const allowed = Array.isArray(methodsLeft) ? methodsLeft : null;
    // 多因素认证：上一步部分成功后服务端可能再要一轮 keyboard-interactive（如验证码）。
    if (partialSuccess && allowed && allowed.includes("keyboard-interactive") && !this.cancelledByUser &&
        !this.attempts.some((item) => item.type === "keyboard-interactive") && (this.kbdRounds || 0) < 3) {
      this.attempts.push({ type: "keyboard-interactive" });
    }
    const next = async () => {
      while (this.attempts.length) {
        const attempt = this.attempts.shift();
        if (attempt.type !== "none" && allowed && !allowed.includes(attempt.type === "agent" ? "publickey" : attempt.type)) continue;
        if (attempt.type === "none" && allowed) continue;
        const username = this.hop.username;
        if (attempt.type === "none") return { type: "none", username };
        if (attempt.type === "password") {
          if (!this.hop.password) continue;
          this.attempted.push("password");
          return { type: "password", username, password: this.hop.password };
        }
        if (attempt.type === "agent") {
          this.attempted.push("agent");
          return { type: "agent", username, agent: attempt.agent };
        }
        if (attempt.type === "publickey") {
          const key = await this.loadPublicKey(attempt);
          if (!key) continue;
          this.attempted.push(`publickey(${path.basename(attempt.file)})`);
          return { type: "publickey", username, key };
        }
        if (attempt.type === "keyboard-interactive") {
          this.kbdRounds = (this.kbdRounds || 0) + 1;
          if (!this.attempted.includes("keyboard-interactive")) this.attempted.push("keyboard-interactive");
          return { type: "keyboard-interactive", username, prompt: (...args) => this.keyboardInteractive(...args) };
        }
      }
      return false;
    };
    next().then(callback, (error) => {
      this.fatal = error;
      this.attempts = [];
      callback(false);
    });
  }

  connect(sock) {
    const hop = this.hop;
    const timeoutMs = this.context.timeoutMs || DEFAULT_CONNECT_TIMEOUT_MS;
    return new Promise((resolve, reject) => {
      let settled = false;
      const client = this.client;
      const finish = (error) => {
        if (settled) return;
        settled = true;
        this.timer.clear();
        this.context.signal?.removeEventListener("abort", onAbort);
        if (error) {
          try { client.end(); } catch { /* 已断开 */ }
          reject(error);
        } else {
          resolve(client);
        }
      };
      const onAbort = () => finish(new SshConnectError("SSH 连接已取消", "ssh_cancelled"));
      this.timer = pausableTimer(timeoutMs, () => {
        try { client.end(); } catch { /* 已断开 */ }
        finish(new SshConnectError(`连接 ${label(hop)}（${endpoint(hop)}）超时`, "ssh_timeout"));
      });
      if (this.context.signal?.aborted) return onAbort();
      this.context.signal?.addEventListener("abort", onAbort, { once: true });

      client.once("ready", () => finish(null));
      client.on("error", (error) => {
        // agent 不可用、单把密钥签名失败时 ssh2 会继续尝试下一种方式，只有终局错误才中止。
        if (error && (error.level === "agent" || (error.level === "client-authentication" && !/All configured authentication methods failed/.test(error.message)))) {
          this.context.log?.(`${label(hop)}: ${error.message}`);
          return;
        }
        finish(this.describeError(error));
      });
      client.once("close", () => finish(this.describeError(null)));
      this.timer.start();
      try {
        client.connect({
          host: hop.host,
          port: Number(hop.port) || 22,
          username: hop.username,
          sock,
          readyTimeout: 0,
          keepaliveInterval: this.context.keepaliveMs ?? DEFAULT_KEEPALIVE_MS,
          keepaliveCountMax: 3,
          hostVerifier: (blob, verify) => this.verifyHost(blob, verify),
          authHandler: (methods, partial, callback) => this.authHandler(methods, partial, callback),
        });
        // 握手、开通道和键盘输入都是小包，避免等待上一包的延迟 ACK。
        client.setNoDelay?.(true);
      } catch (error) {
        finish(this.describeError(error));
      }
    });
  }

  describeError(error) {
    const hop = this.hop;
    if (this.fatal) return this.fatal;
    if (this.hostKeyFailure) return new SshConnectError(this.hostKeyFailure, this.cancelledByUser ? "ssh_cancelled" : "ssh_host_key");
    if (this.cancelledByUser) return new SshConnectError(`已取消 ${label(hop)} 的认证`, "ssh_cancelled");
    const message = error ? String(error.message || error) : "";
    if (/All configured authentication methods failed/.test(message)) {
      const tried = this.attempted.length ? this.attempted.join("、") : "无可用方式";
      return new SshConnectError(`SSH 认证失败：${label(hop)}（已尝试 ${tried}）`, "ssh_auth_failed");
    }
    const code = error && error.code;
    if (code === "ECONNREFUSED") return new SshConnectError(`${endpoint(hop)} 拒绝连接（ECONNREFUSED）`, "ssh_refused");
    if (code === "ENOTFOUND" || code === "EAI_AGAIN") return new SshConnectError(`无法解析主机 ${hop.host}`, "ssh_dns");
    if (code === "ETIMEDOUT" || code === "EHOSTUNREACH" || code === "ENETUNREACH") {
      return new SshConnectError(`无法连通 ${endpoint(hop)}（${code}）`, "ssh_unreachable");
    }
    if (code === "ECONNRESET") return new SshConnectError(`${endpoint(hop)} 重置了连接`, "ssh_reset");
    if (!message) return new SshConnectError(`${label(hop)} 在握手完成前断开了连接`, "ssh_closed");
    return new SshConnectError(`${label(hop)}：${message}`, "ssh_connect_failed");
  }
}

function forwardThrough(client, hop) {
  return new Promise((resolve, reject) => {
    client.forwardOut("127.0.0.1", 0, hop.host, Number(hop.port) || 22, (error, stream) => {
      if (error) reject(new SshConnectError(`跳板机无法转发到 ${label(hop)}（${endpoint(hop)}）：${error.message}`, "ssh_jump_forward"));
      else resolve(stream);
    });
  });
}

/**
 * 建立到目标主机的 SSH 连接（可经跳板机链）。
 * @param {object} options
 * @param {object[]} options.hops [入口, ..., 目标]，每项是含明文凭据的连接记录
 * @param {object} [options.knownHosts] KnownHostsStore
 * @param {{ask: Function}} [options.prompter]
 * @param {boolean} [options.interactive] 用户在场时 true：未知主机指纹弹窗确认
 * @param {Map} [options.passphraseCache]
 * @returns {Promise<{client: Client, clients: Client[], close: Function}>}
 */
async function openSshClient(options) {
  const hops = Array.isArray(options.hops) ? options.hops : [];
  if (!hops.length) throw new SshConnectError("缺少 SSH 连接信息");
  const context = {
    knownHosts: options.knownHosts || null,
    prompter: options.prompter || null,
    // interactive=true：用户正在界面前操作（终端、测试连接、文件浏览），未知指纹弹窗确认；
    // false：后台调用（AI 命令 / 传输），未知指纹首次使用即信任，密钥变更直接失败。
    interactive: options.interactive === true,
    onHostTrusted: options.onHostTrusted || null,
    onHostKeyChanged: options.onHostKeyChanged || null,
    passphraseCache: options.passphraseCache || null,
    signal: options.signal || null,
    timeoutMs: options.timeoutMs,
    keepaliveMs: options.keepaliveMs,
    env: options.env || process.env,
    platform: options.platform || process.platform,
    home: options.home || os.homedir(),
    log: options.log || null,
  };
  const clients = [];
  const closeAll = () => {
    for (const client of [...clients].reverse()) {
      try { client.end(); } catch { /* 已断开 */ }
    }
  };
  try {
    let sock;
    for (const hop of hops) {
      if (clients.length) sock = await forwardThrough(clients[clients.length - 1], hop);
      const connector = new HopConnector(hop, context);
      clients.push(connector.client);
      await connector.connect(sock);
    }
  } catch (error) {
    closeAll();
    throw error;
  }
  const client = clients[clients.length - 1];
  // 任意一跳断开，整条链都不可用：统一关闭，让上层只需监听目标 client 的 close。
  for (const hopClient of clients.slice(0, -1)) hopClient.once("close", () => closeAll());
  client.once("close", () => closeAll());
  return { client, clients, close: closeAll };
}

module.exports = {
  DEFAULT_CONNECT_TIMEOUT_MS,
  MAX_JUMP_HOPS,
  SshConnectError,
  agentCandidates,
  defaultIdentityFiles,
  openSshClient,
  parsePrivateKey,
  pausableTimer,
  resolveHopChain,
};
