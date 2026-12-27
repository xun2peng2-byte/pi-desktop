"use strict";

// ---------------------------------------------------------------------------
// SSH 管理（主进程）：连接存储、ssh2 连接池、远程命令 / SFTP 传输（agent 工具）、
// SFTP 文件浏览、SSH 工作区终端与终端 AI 助手、端口转发，以及需要用户参与的认证提示。
//
// 引擎为 ssh2（纯 JS），能力与交互设计移植自 rssh（https://github.com/rssh-org/rssh，MIT）。
// 共享连接：agent 命令、传输与文件浏览复用同一条连接（空闲 10 分钟关闭）；
// 终端与端口转发各自独占连接，关闭标签 / 停止转发即断开，互不影响。
// ---------------------------------------------------------------------------

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { StringDecoder } = require("node:string_decoder");
const { LocalBridge } = require("./local-bridge");
const { SshConnectionStore } = require("./ssh-core");
const {
  defaultSshDirectory,
  discoverSshDirectory,
  privateKeyFile,
} = require("./ssh-import");
const { planTransfer } = require("./ssh-transfer");
const { openSshClient, resolveHopChain } = require("./ssh-client");
const { KnownHostsStore } = require("./ssh-known-hosts");
const sftpOps = require("./ssh-sftp");
const { ForwardManager } = require("./ssh-forward");
const { SshPromptBroker } = require("./ssh-prompts");
const { ShellSession, PROBE_SCRIPT, parseProbe } = require("./ssh-shell");
const { OutputCoalescer } = require("./terminal-output-coalescer");
const { SshAssistant } = require("./ssh-assistant");
const { SshMonitor } = require("./ssh-monitor");
const { errorText } = require("./error-text");

// 本机 agent 代理只开这两条路由：/execute 跑远程命令，/transfer 走 SFTP 搬文件。
const MAX_REQUEST_BYTES = 256 * 1024;
const MAX_CAPTURE_BYTES = 4 * 1024 * 1024;
const DEFAULT_TIMEOUT_SECONDS = 120;
const MAX_TERMINAL_INPUT = 1024 * 1024;
const MAX_SHELLS = 32;
let cachedSsh2Version = null;
function ssh2Version() {
  if (cachedSsh2Version === null) {
    try { cachedSsh2Version = require("ssh2/package.json").version || ""; } catch { cachedSsh2Version = ""; }
  }
  return cachedSsh2Version;
}

function executableNames(name, platform) {
  return platform === "win32" ? [`${name}.exe`, `${name}.com`, name] : [name];
}

function findOnPath(name, options = {}) {
  const platform = options.platform || process.platform;
  const env = options.env || process.env;
  const existsSync = options.existsSync || fs.existsSync;
  const delimiter = platform === "win32" ? ";" : path.delimiter;
  for (const dir of String(env.PATH || env.Path || "").split(delimiter).filter(Boolean)) {
    for (const file of executableNames(name, platform)) {
      const candidate = path.join(dir.replace(/^"|"$/g, ""), file);
      try { if (existsSync(candidate)) return candidate; } catch { /* continue */ }
    }
  }
  return null;
}

function firstExisting(candidates, existsSync = fs.existsSync) {
  for (const candidate of candidates) {
    if (!candidate) continue;
    try { if (existsSync(candidate)) return candidate; } catch { /* continue */ }
  }
  return null;
}

/**
 * OpenSSH + sshpass 运行时。SSH 模块本身已改用 ssh2，这里只为「前端发布」
 * （site-publisher → tools/publish-site.js 子进程）继续提供可执行文件路径。
 */
function resolveSshRuntime(options = {}) {
  const platform = options.platform || process.platform;
  const arch = options.arch || process.arch;
  const env = options.env || process.env;
  const existsSync = options.existsSync || fs.existsSync;
  const appRoot = options.appRoot || path.join(__dirname, "..", "..");
  const programFiles = env.ProgramFiles || env.PROGRAMFILES || "C:\\Program Files";
  const systemRoot = env.SystemRoot || env.SYSTEMROOT || "C:\\Windows";
  const candidates = (name, systemDirs) => [
    path.join(appRoot, "runtime", "ssh", `${platform}-${arch}`, `${name}.exe`),
    path.join(appRoot, "runtime", "ssh", `${platform}-${arch}`, name),
    path.join(appRoot, "vendor", "ssh", `${platform}-${arch}`, `${name}.exe`),
    path.join(appRoot, "vendor", "ssh", `${platform}-${arch}`, name),
    path.join(appRoot, "vendor", "ssh", platform, `${name}.exe`),
    path.join(appRoot, "vendor", "ssh", platform, name),
    ...(platform === "win32" ? systemDirs.map((dir) => path.join(dir, `${name}.exe`)) : []),
    findOnPath(name, { platform, env, existsSync }),
  ];
  const sshpassPath = firstExisting([
    env.PI_DESKTOP_SSHPASS_PATH,
    ...candidates("sshpass", [path.join(systemRoot, "System32", "OpenSSH"), path.join(programFiles, "Git", "usr", "bin"), "C:\\msys64\\usr\\bin"]),
  ], existsSync);
  const winSshDirs = [path.join(programFiles, "Git", "usr", "bin"), path.join(systemRoot, "System32", "OpenSSH")];
  const sshPath = firstExisting([env.PI_DESKTOP_SSH_PATH, ...candidates("ssh", winSshDirs)], existsSync);
  const sftpPath = firstExisting([env.PI_DESKTOP_SFTP_PATH, ...candidates("sftp", winSshDirs)], existsSync);
  return {
    available: !!(sshpassPath && sshPath),
    sshpassPath,
    sshPath,
    sftpPath,
    sftpAvailable: !!(sshpassPath && sftpPath),
    pathEntries: platform === "win32" && sshPath ? [path.dirname(sshPath)] : [],
    error: !sshpassPath ? "未找到 sshpass，请安装后重启应用，或设置 PI_DESKTOP_SSHPASS_PATH" : !sshPath ? "未找到 OpenSSH 客户端" : null,
  };
}

class TailCapture {
  constructor(limit = MAX_CAPTURE_BYTES) {
    this.limit = limit;
    this.parts = [];
    this.bytes = 0;
    this.totalBytes = 0;
  }

  push(chunk) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    this.totalBytes += buffer.length;
    this.parts.push(buffer);
    this.bytes += buffer.length;
    while (this.bytes > this.limit && this.parts.length > 1) {
      this.bytes -= this.parts.shift().length;
    }
    if (this.bytes > this.limit && this.parts.length === 1) {
      this.parts[0] = this.parts[0].subarray(this.parts[0].length - this.limit);
      this.bytes = this.parts[0].length;
    }
  }

  text() {
    return Buffer.concat(this.parts).toString("utf8");
  }
}

function openSftp(client) {
  return new Promise((resolve, reject) => {
    client.sftp((error, sftp) => (error ? reject(new Error(`无法启动 SFTP 子系统：${error.message}`)) : resolve(sftp)));
  });
}

/** 连接已失效（复用了一条刚断开的连接）时，重开一次即可恢复的错误。 */
function staleConnectionError(error) {
  return /Not connected|No response from server|Channel open failure|socket.*(closed|ended)|write after end/i.test(errorText(error));
}

function linkSignals(signal, timeoutMs) {
  const controller = new AbortController();
  let timedOut = false;
  const onAbort = () => controller.abort();
  signal?.addEventListener("abort", onAbort, { once: true });
  if (signal?.aborted) controller.abort();
  const timer = timeoutMs ? setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs) : null;
  return {
    signal: controller.signal,
    timedOut: () => timedOut,
    dispose() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    },
  };
}

class SshExecutor {
  constructor(options) {
    this.store = options.store;
    this.knownHosts = options.knownHosts || new KnownHostsStore({
      file: path.join(options.dataDir, "known_hosts"),
      readOnlyFiles: options.readOnlyKnownHosts || [],
    });
    this.knownHostsPath = this.knownHosts.file;
    this.prompter = options.prompter || null;
    this.onHostTrusted = options.onHostTrusted || null;
    this.onHostKeyChanged = options.onHostKeyChanged || null;
    this.openClient = options.openClient || openSshClient;
    this.connectOptions = options.connectOptions || {};
    this.idleMs = Number(options.idleMs) || 10 * 60 * 1000;
    this.passphraseCache = new Map();
    this.shared = new Map();
  }

  runtimeStatus() {
    return { available: true, engine: "ssh2", version: ssh2Version(), sftpAvailable: true, error: null };
  }

  async executeReference(reference, command, options = {}) {
    return this.executeConnection(this.requireConnection(reference), command, options);
  }

  async transferReference(reference, options = {}) {
    return this.transferConnection(this.requireConnection(reference), options);
  }

  requireConnection(reference) {
    const connection = this.store.find(reference);
    if (!connection) throw new Error(`未找到 SSH 连接「${reference}」`);
    return connection;
  }

  /** 连接自身的凭据前置条件，exec / transfer / 终端 / 转发共用。 */
  assertUsableConnection(connection) {
    if (!connection) throw new Error("SSH 连接不存在");
    if (connection.authType === "key") {
      if (connection.keyPath && !privateKeyFile(connection.keyPath)) {
        throw new Error(`SSH 私钥不存在或格式无效：${connection.keyPath}`);
      }
    } else if (!connection.password) {
      throw new Error("SSH 连接没有已保存的密码");
    }
  }

  /**
   * 新建一条独占连接（终端、端口转发用）；调用方负责 close()。
   * options.interactive：用户在界面前主动发起时为 true，未知主机指纹才会弹窗确认。
   */
  async connect(connection, options = {}) {
    this.assertUsableConnection(connection);
    const hops = resolveHopChain(connection, (id) => this.store.find(id));
    return this.openClient({
      ...this.connectOptions,
      hops,
      knownHosts: this.knownHosts,
      prompter: options.prompter === undefined ? this.prompter : options.prompter,
      interactive: options.interactive === true,
      onHostTrusted: this.onHostTrusted,
      onHostKeyChanged: this.onHostKeyChanged,
      passphraseCache: this.passphraseCache,
      signal: options.signal,
    });
  }

  /** 借用共享连接；用完 release()，最后一个借用者归还后开始空闲计时。 */
  async acquire(connection, options = {}) {
    if (options.signal?.aborted) {
      const err = new Error("SSH 连接已取消");
      err.cancelled = true;
      throw err;
    }
    let entry = this.shared.get(connection.id);
    const reused = !!(entry && entry.connection);
    if (!entry) {
      const controller = new AbortController();
      entry = { refs: 0, waiters: 0, controller, connection: null, idleTimer: null, promise: null };
      this.shared.set(connection.id, entry);
      entry.promise = this.connect(connection, { signal: controller.signal, interactive: options.interactive }).then((opened) => {
        entry.connection = opened;
        opened.client.once("close", () => {
          if (this.shared.get(connection.id) === entry) this.shared.delete(connection.id);
          clearTimeout(entry.idleTimer);
        });
        return opened;
      }, (error) => {
        if (this.shared.get(connection.id) === entry) this.shared.delete(connection.id);
        throw error;
      });
    }
    entry.refs += 1;
    clearTimeout(entry.idleTimer);
    let opened;
    try {
      if (options.signal && !entry.connection) {
        entry.waiters += 1;
        let onAbort;
        try {
          opened = await new Promise((resolve, reject) => {
            onAbort = () => {
              entry.waiters = Math.max(0, entry.waiters - 1);
              if (entry.waiters === 0 && !entry.connection) entry.controller?.abort();
              const err = new Error("SSH 连接已取消");
              err.cancelled = true;
              reject(err);
            };
            if (options.signal.aborted) {
              onAbort();
              return;
            }
            options.signal.addEventListener("abort", onAbort, { once: true });
            entry.promise.then((val) => {
              options.signal.removeEventListener("abort", onAbort);
              entry.waiters = Math.max(0, entry.waiters - 1);
              resolve(val);
            }, (err) => {
              options.signal.removeEventListener("abort", onAbort);
              entry.waiters = Math.max(0, entry.waiters - 1);
              reject(err);
            });
          });
        } catch (error) {
          options.signal.removeEventListener("abort", onAbort);
          throw error;
        }
      } else {
        opened = await entry.promise;
      }
    } catch (error) {
      entry.refs = Math.max(0, entry.refs - 1);
      throw error;
    }
    let released = false;
    return {
      client: opened.client,
      reused,
      release: () => {
        if (released) return;
        released = true;
        entry.refs = Math.max(0, entry.refs - 1);
        if (entry.refs === 0 && this.shared.get(connection.id) === entry) {
          clearTimeout(entry.idleTimer);
          entry.idleTimer = setTimeout(() => this.closeShared(connection.id, entry), this.idleMs);
          entry.idleTimer.unref?.();
        }
      },
      invalidate: () => this.closeShared(connection.id, entry),
    };
  }

  closeShared(id, expected) {
    const entry = this.shared.get(id);
    if (!entry || (expected && entry !== expected)) return false;
    this.shared.delete(id);
    clearTimeout(entry.idleTimer);
    entry.promise?.then((opened) => opened.close(), () => {});
    return true;
  }

  runExec(client, command, options = {}) {
    return new Promise((resolve, reject) => {
      if (options.signal?.aborted) {
        resolve({ output: "", exitCode: null, signal: null, timedOut: false, cancelled: true, truncated: false, totalBytes: 0 });
        return;
      }
      // 远端统一交给 sh 执行（与原 `sh -s` 协议一致），不受登录 shell 是 fish / csh 影响；
      // 命令经 stdin 送达，不受 exec 请求长度限制。
      client.exec("sh -s", (error, stream) => {
        if (error) {
          reject(error);
          return;
        }
        const capture = new TailCapture();
        const decoder = new StringDecoder("utf8");
        let exitCode = null;
        let exitSignal = null;
        let timedOut = false;
        let cancelled = false;
        let settled = false;
        const stop = () => {
          try { stream.signal("KILL"); } catch { /* 服务端不支持 signal 请求 */ }
          try { stream.close(); } catch { /* 已关闭 */ }
        };
        const timeoutSeconds = Math.max(1, Math.min(600, Number(options.timeoutSeconds) || DEFAULT_TIMEOUT_SECONDS));
        const timer = setTimeout(() => { timedOut = true; stop(); }, timeoutSeconds * 1000);
        const onAbort = () => { cancelled = true; stop(); };
        options.signal?.addEventListener("abort", onAbort, { once: true });
        stream.on("data", (chunk) => capture.push(chunk));
        stream.stderr.on("data", (chunk) => capture.push(chunk));
        stream.on("exit", (code, signalName) => {
          exitCode = Number.isInteger(code) ? code : null;
          exitSignal = signalName || null;
        });
        stream.on("error", () => {});
        stream.once("close", () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          options.signal?.removeEventListener("abort", onAbort);
          decoder.end();
          resolve({
            output: capture.text(),
            exitCode,
            signal: exitSignal,
            timedOut,
            cancelled,
            truncated: capture.totalBytes > capture.bytes,
            totalBytes: capture.totalBytes,
          });
        });
        stream.end(`${command}\n`);
      });
    });
  }

  async executeConnection(connection, command, options = {}) {
    this.assertUsableConnection(connection);
    if (typeof command !== "string" || !command.trim()) throw new Error("远程命令不能为空");
    if (command.includes("\0")) throw new Error("远程命令不能包含 NUL 字符");
    if (Buffer.byteLength(command, "utf8") > 200 * 1024) throw new Error("远程命令过长");

    const startedAt = Date.now();
    let lease = await this.acquire(connection, options);
    let result;
    try {
      try {
        result = await this.runExec(lease.client, command, options);
      } catch (error) {
        if (!lease.reused || !staleConnectionError(error)) throw error;
        lease.invalidate();
        lease.release();
        lease = await this.acquire(connection, options);
        result = await this.runExec(lease.client, command, options);
      }
    } finally {
      lease.release();
    }
    return {
      connection: { id: connection.id, name: connection.name },
      ...result,
      reused: lease.reused,
      durationMs: Date.now() - startedAt,
    };
  }

  /** 通过 SFTP 搬运文件或目录：每次传输单开一个 sftp 通道，取消时只结束这一个通道。 */
  async transferConnection(connection, options = {}) {
    this.assertUsableConnection(connection);
    const plan = planTransfer(options);
    const label = plan.direction === "upload" ? "上传" : "下载";
    const startedAt = Date.now();
    const linked = linkSignals(options.signal, plan.timeoutSeconds * 1000);
    let lease = null;
    try {
      lease = await this.acquire(connection, { signal: linked.signal, interactive: options.interactive });
      let sftp;
      try {
        sftp = await openSftp(lease.client);
      } catch (error) {
        if (!lease.reused || !staleConnectionError(error)) throw error;
        lease.invalidate();
        lease.release();
        lease = await this.acquire(connection, { signal: linked.signal, interactive: options.interactive });
        sftp = await openSftp(lease.client);
      }
      try {
        const result = await sftpOps.runTransfer(sftp, plan, { signal: linked.signal, onProgress: options.onProgress });
        return {
          connection: { id: connection.id, name: connection.name },
          direction: plan.direction,
          localPath: result.localPath,
          remotePath: result.remotePath,
          recursive: plan.recursive,
          kind: result.kind,
          bytes: result.bytes,
          files: result.files,
          output: result.output,
          durationMs: Date.now() - startedAt,
        };
      } finally {
        try { sftp.end(); } catch { /* 已关闭 */ }
      }
    } catch (error) {
      if (linked.timedOut()) throw new Error(`SFTP ${label}超时（${plan.timeoutSeconds} 秒）`);
      if (error && error.cancelled) throw new Error(`SFTP ${label}已取消`);
      if (options.signal?.aborted) throw new Error(`SFTP ${label}已取消`);
      throw error;
    } finally {
      linked.dispose();
      lease?.release();
    }
  }

  async closeConnection(connection) {
    if (!connection) return false;
    return this.closeShared(connection.id);
  }

  async closeAll() {
    for (const id of [...this.shared.keys()]) this.closeShared(id);
  }
}

class SshManager {
  constructor(options) {
    this.store = new SshConnectionStore(options.file, options.codec);
    this.sendToRenderer = options.sendToRenderer || (() => {});
    this.homeDir = options.homeDir || os.homedir();
    this.appRoot = options.appRoot;
    this.prompts = options.prompter || new SshPromptBroker({
      send: (channel, payload) => this.sendToRenderer(channel, payload),
      hasWindow: options.hasWindow,
    });
    this.executor = new SshExecutor({
      store: this.store,
      dataDir: options.dataDir,
      readOnlyKnownHosts: options.readOnlyKnownHosts || [path.join(this.homeDir, ".ssh", "known_hosts")],
      prompter: this.prompts,
      onHostTrusted: (details) => this.sendToRenderer("ssh:hostKeyNotice", { ...details, status: "trusted" }),
      onHostKeyChanged: (details) => this.sendToRenderer("ssh:hostKeyNotice", { ...details, status: "changed" }),
      openClient: options.openClient,
      connectOptions: options.connectOptions,
      idleMs: options.idleMs,
    });
    this.forwards = new ForwardManager({
      findRule: (id) => this.store.findForward(id),
      openConnection: (connectionId, signal) => this.executor.connect(this.executor.requireConnection(connectionId), { signal, interactive: true }),
      onChange: (state) => this.sendToRenderer("ssh:forwardState", state),
    });
    this.localBridge = new LocalBridge({
      routes: ["/execute", "/transfer"],
      limit: MAX_REQUEST_BYTES,
      tokenBytes: 32,
      messages: { tooLarge: "request too large", invalid: "invalid JSON" },
      envKeys: { url: "PI_DESKTOP_SSH_BRIDGE", token: "PI_DESKTOP_SSH_TOKEN" },
      handle: (body, { route, signal }) => this.handleBridgeRequest(route, body, signal),
    });
    this.localUsername = options.localUsername || "";
    this.pickImportDirectory = options.pickImportDirectory || null;
    this.pickKeyFile = options.pickKeyFile || null;
    this.pickUploadPaths = options.pickUploadPaths || null;
    this.pickDownloadDirectory = options.pickDownloadDirectory || null;
    this.discoveries = new Map();
    this.browsers = new Map();
    this.transfers = new Map();
    this.shells = new Map();
    this.senders = new Map(); // 窗口 id → webContents：终端输出与 AI 事件只发给打开它的窗口
    this.assistant = options.assistant ? new SshAssistant({
      ...options.assistant,
      historyDir: path.join(options.dataDir, "assistant-history"),
      getShell: (id) => this.shells.get(id) || null,
      send: (ownerId, channel, payload) => this.sendToOwner(ownerId, channel, payload),
    }) : null;
    this.monitor = new SshMonitor({
      executeReference: (ref, cmd, opts) => this.executor.executeReference(ref, cmd, opts),
      sendToOwner: (ownerId, channel, payload) => this.sendToOwner(ownerId, channel, payload),
    });
  }

  sendToOwner(ownerId, channel, payload) {
    const sender = this.senders.get(ownerId);
    if (sender && !(typeof sender.isDestroyed === "function" && sender.isDestroyed())) {
      try { sender.send(channel, payload); } catch { /* 窗口已关闭 */ }
      return;
    }
    if (!sender) this.sendToRenderer(channel, payload);
  }

  snapshot() {
    return {
      connections: this.store.list(),
      forwards: this.store.listForwards(),
      forwardStates: this.forwards.states(),
      runtime: this.runtimeInfo(),
    };
  }

  emitSnapshot() {
    const snapshot = this.snapshot();
    this.sendToRenderer("ssh:changed", snapshot);
    return snapshot;
  }

  async discoverLocal(chooseDirectory = false) {
    const defaultDirectory = defaultSshDirectory({ home: this.homeDir });
    let directory = defaultDirectory;
    if (chooseDirectory) {
      if (!this.pickImportDirectory) throw new Error("当前环境不支持选择 SSH 文件夹");
      directory = await this.pickImportDirectory(defaultDirectory);
      if (!directory) return { canceled: true };
    }
    const discovery = discoverSshDirectory(directory, { home: this.homeDir, username: this.localUsername });
    const discoveryId = crypto.randomBytes(12).toString("hex");
    this.discoveries.clear();
    this.discoveries.set(discoveryId, { ...discovery, createdAt: Date.now() });
    return {
      ...discovery,
      discoveryId,
      defaultDirectory,
      isDefault: path.resolve(directory) === path.resolve(defaultDirectory),
      canceled: false,
    };
  }

  uniqueImportedName(name, usedNames) {
    const base = String(name || "SSH").trim().slice(0, 64) || "SSH";
    let candidate = base;
    let index = 2;
    while (usedNames.has(candidate.toLocaleLowerCase())) {
      const suffix = ` (${index})`;
      candidate = `${base.slice(0, 64 - suffix.length)}${suffix}`;
      index += 1;
    }
    usedNames.add(candidate.toLocaleLowerCase());
    return candidate;
  }

  importDiscovered(discoveryId, candidateIds) {
    const discovery = this.discoveries.get(String(discoveryId || ""));
    if (!discovery || Date.now() - discovery.createdAt > 10 * 60 * 1000) throw new Error("导入结果已过期，请重新扫描");
    const requested = [...new Set(Array.isArray(candidateIds) ? candidateIds.map(String) : [])];
    if (!requested.length) throw new Error("请选择要导入的 SSH 连接");
    if (requested.length > 100) throw new Error("一次最多导入 100 个 SSH 连接");
    const byId = new Map(discovery.connections.map((connection) => [connection.id, connection]));
    const selected = requested.map((id) => byId.get(id));
    if (selected.some((connection) => !connection)) throw new Error("导入内容与最近一次扫描结果不一致，请重新扫描");

    const existing = this.store.list();
    const usedNames = new Set(existing.map((connection) => connection.name.toLocaleLowerCase()));
    const imported = [];
    const skipped = [];
    // OpenSSH 别名 → 保存后的连接 id，用来把 ProxyJump 落成 jumpHostId。
    const aliasToId = new Map();
    const pendingJumps = [];
    for (const candidate of selected) {
      const duplicate = existing.concat(imported).find((connection) =>
        connection.host === candidate.host && Number(connection.port) === Number(candidate.port) &&
        connection.username === candidate.username && connection.authType === "key" &&
        String(connection.keyPath || "") === String(candidate.keyPath || ""));
      if (duplicate) {
        aliasToId.set(candidate.name, duplicate.id);
        skipped.push({ id: candidate.id, name: candidate.name, existingId: duplicate.id });
        continue;
      }
      const result = this.store.save({
        name: this.uniqueImportedName(candidate.name, usedNames),
        host: candidate.host,
        port: candidate.port,
        username: candidate.username,
        authType: "key",
        keyPath: candidate.keyPath,
      });
      aliasToId.set(candidate.name, result.connection.id);
      imported.push(result.connection);
      if (candidate.proxyJump) pendingJumps.push({ id: result.connection.id, alias: candidate.proxyJump });
    }
    const jumpWarnings = [];
    for (const pending of pendingJumps) {
      const jumpId = aliasToId.get(pending.alias) || (this.store.find(pending.alias) || {}).id;
      if (!jumpId) {
        jumpWarnings.push(`跳板机「${pending.alias}」未导入，已忽略`);
        continue;
      }
      try {
        const saved = this.store.list().find((item) => item.id === pending.id);
        this.store.save({ name: saved.name, host: saved.host, port: saved.port, username: saved.username, jumpHostId: jumpId }, pending.id);
      } catch (error) {
        jumpWarnings.push(errorText(error));
      }
    }
    this.discoveries.delete(discoveryId);
    return { imported: imported.map((item) => this.store.list().find((saved) => saved.id === item.id) || item), skipped, jumpWarnings, ...this.emitSnapshot() };
  }

  // -------------------------------------------------------------------------
  // SSH 工作区终端：独占连接，优先请求交互通道，主机信息走并行的 exec 通道。
  // -------------------------------------------------------------------------

  async probeShell(client) {
    try {
      const probe = await this.executor.runExec(client, PROBE_SCRIPT, { timeoutSeconds: 8 });
      if (probe.exitCode === 0) return parseProbe(probe.output);
    } catch { /* 只允许单通道或没有 sh 的服务器仍可使用终端。 */ }
    return {};
  }

  async shellOpen(ownerId, connectionId, size = {}) {
    if ([...this.shells.values()].filter((shell) => shell.ownerId === ownerId).length >= MAX_SHELLS) {
      throw new Error(`最多同时打开 ${MAX_SHELLS} 个 SSH 终端`);
    }
    const connection = this.executor.requireConnection(connectionId);
    const cols = Math.max(20, Math.min(500, Math.floor(Number(size.cols) || 100)));
    const rows = Math.max(5, Math.min(300, Math.floor(Number(size.rows) || 30)));
    const opened = await this.executor.connect(connection, { interactive: true });
    const id = crypto.randomBytes(10).toString("hex");
    const scope = { id: connection.id, name: connection.name, host: connection.host, port: connection.port, username: connection.username, jumpHostId: connection.jumpHostId };
    let shell;
    let info;
    let stream;
    let aiHistory;
    try {
      aiHistory = await this.assistant?.openConversation({ id, ownerId, connection: scope }, size);
      const streamReady = new Promise((resolve, reject) => {
        opened.client.shell({ term: "xterm-256color", cols, rows }, { env: { COLORTERM: "truecolor" } },
          (error, channel) => (error ? reject(new Error(`无法打开远程 shell：${error.message}`)) : resolve(channel)));
      });
      // 已完成主机指纹确认与认证，工作区现在可以并行建立文件浏览连接。
      if (typeof size.requestId === "string") this.sendToOwner(ownerId, "ssh:shellAuthenticated", size.requestId);
      this.probeShell(opened.client).then((result) => {
        info = result;
        shell?.applyProbe(result);
      });
      stream = await streamReady;
    } catch (error) {
      this.assistant?.shellClosed(id);
      opened.close();
      throw error;
    }
    shell = new ShellSession({
      id,
      ownerId,
      connection: scope,
      opened,
      stream,
      info,
      probePending: !info,
    });
    const coalescer = new OutputCoalescer({
      onFlush: (chunk) => this.sendToOwner(ownerId, "ssh:shellData", { id, data: chunk }),
    });
    shell._outputCoalescer = coalescer;
    this.shells.set(id, shell);
    shell.on("data", (data) => coalescer.push(data));
    shell.on("cwd", (cwd) => this.sendToOwner(ownerId, "ssh:shellCwd", { id, cwd }));
    shell.on("state", (summary) => this.sendToOwner(ownerId, "ssh:shellState", summary));
    shell.on("exit", (exitInfo) => {
      coalescer.flush();
      coalescer.dispose();
      this.shells.delete(id);
      this.assistant?.shellClosed(id);
      this.sendToOwner(ownerId, "ssh:shellExit", { id, ...exitInfo });
    });
    return { shell: shell.summary(), aiHistory };
  }

  ownedShell(ownerId, id) {
    const shell = this.shells.get(String(id || ""));
    if (!shell || shell.ownerId !== ownerId) throw new Error("终端已关闭");
    return shell;
  }

  closeShellsFor(predicate) {
    for (const shell of [...this.shells.values()]) if (predicate(shell)) shell.close();
  }

  // -------------------------------------------------------------------------
  // SFTP 文件浏览
  // -------------------------------------------------------------------------

  async browserSftp(session) {
    if (session.sftp && !session.closed) return session.sftp;
    session.initialHome = null;
    if (session.lease) {
      session.lease.release();
      session.lease = null;
    }
    const lease = await this.executor.acquire(session.connection, { interactive: true });
    try {
      session.sftp = await openSftp(lease.client);
    } catch (error) {
      if (lease.reused && staleConnectionError(error)) lease.invalidate();
      lease.release();
      throw error;
    }
    session.lease = lease;
    session.closed = false;
    session.sftp.once("close", () => { session.closed = true; });
    return session.sftp;
  }

  async sftpOpen(ownerId, connectionId) {
    const connection = this.executor.requireConnection(connectionId);
    this.executor.assertUsableConnection(connection);
    const session = { id: crypto.randomBytes(10).toString("hex"), ownerId, connection, lease: null, sftp: null, closed: true };
    try {
      const sftp = await this.browserSftp(session);
      const home = await sftpOps.realpath(sftp, ".");
      session.initialHome = home;
      this.browsers.set(session.id, session);
      return { sessionId: session.id, home, connection: { id: connection.id, name: connection.name } };
    } catch (error) {
      try { session.sftp?.end(); } catch { /* 已关闭 */ }
      session.lease?.release();
      throw error;
    }
  }

  browser(ownerId, sessionId) {
    const session = this.browsers.get(String(sessionId || ""));
    if (!session || session.ownerId !== ownerId) throw new Error("文件浏览会话已关闭，请重新打开");
    return session;
  }

  /** 会话所用的连接断开时自动重连一次（共享连接空闲回收或网络抖动）。 */
  async withBrowser(ownerId, sessionId, action) {
    const session = this.browser(ownerId, sessionId);
    try {
      return await action(await this.browserSftp(session), session);
    } catch (error) {
      if (!session.closed && !staleConnectionError(error)) throw error;
      session.closed = true;
      return action(await this.browserSftp(session), session);
    }
  }

  remotePath(value) {
    const target = String(value == null ? "" : value).trim();
    if (!target) throw new Error("请填写远端路径");
    if (target.length > 4096 || /[\0\r\n]/.test(target)) throw new Error("远端路径无效");
    return target;
  }

  async sftpUpload(ownerId, sessionId, remoteDir, localPaths) {
    const directory = this.remotePath(remoteDir);
    let sources = Array.isArray(localPaths) ? localPaths.filter((item) => typeof item === "string" && path.isAbsolute(item)) : null;
    if (!sources) {
      if (!this.pickUploadPaths) throw new Error("当前环境不支持选择文件");
      sources = await this.pickUploadPaths();
      if (!sources || !sources.length) return { canceled: true };
    }
    if (!sources.length) throw new Error("没有可上传的本地文件");
    const session = this.browser(ownerId, sessionId);
    return this.startBrowserTransfer(session, sources.map((source) => ({
      direction: "upload", localPath: source, remotePath: directory, recursive: true,
    })), directory);
  }

  async sftpDownload(ownerId, sessionId, remotePaths, localDir) {
    const targets = (Array.isArray(remotePaths) ? remotePaths : [remotePaths]).map((item) => this.remotePath(item));
    if (!targets.length) throw new Error("请选择要下载的文件");
    let directory = typeof localDir === "string" && path.isAbsolute(localDir) ? localDir : "";
    if (!directory) {
      if (!this.pickDownloadDirectory) throw new Error("当前环境不支持选择保存位置");
      directory = await this.pickDownloadDirectory();
      if (!directory) return { canceled: true };
    }
    const session = this.browser(ownerId, sessionId);
    return this.startBrowserTransfer(session, targets.map((remote) => ({
      direction: "download", localPath: directory, remotePath: remote, recursive: true,
    })), directory);
  }

  /** 后台执行一组传输，进度经 ssh:sftpTransfer 推送；立即返回 transferId。 */
  startBrowserTransfer(session, items, destination) {
    const transferId = crypto.randomBytes(10).toString("hex");
    const controller = new AbortController();
    this.transfers.set(transferId, { controller, ownerId: session.ownerId, sessionId: session.id });
    const direction = items[0].direction;
    const emit = (patch) => this.sendToRenderer("ssh:sftpTransfer", {
      transferId, sessionId: session.id, direction, destination, count: items.length, ...patch,
    });
    emit({ status: "running", transferred: 0, total: 0, file: "" });
    (async () => {
      let files = 0;
      let bytes = 0;
      try {
        for (let idx = 0; idx < items.length; idx += 1) {
          const item = items[idx];
          const result = await this.executor.transferConnection(session.connection, {
            ...item,
            interactive: true,
            timeoutSeconds: 3600,
            signal: controller.signal,
            onProgress: (progress) => {
              const itemTransferred = Number(progress.transferred) || 0;
              const itemTotal = Number(progress.total) || 0;
              emit({
                status: "running",
                file: progress.file,
                itemIndex: idx + 1,
                transferred: bytes + itemTransferred,
                total: itemTotal > 0 ? bytes + itemTotal : 0,
              });
            },
          });
          files += result.files || 0;
          bytes += Number(result.bytes) || 0;
        }
        emit({ status: "done", files, transferred: bytes });
      } catch (error) {
        emit({ status: controller.signal.aborted ? "cancelled" : "error", error: errorText(error), files });
      } finally {
        this.transfers.delete(transferId);
      }
    })();
    return { transferId };
  }

  cancelTransfer(ownerId, transferId) {
    const transfer = this.transfers.get(String(transferId || ""));
    if (!transfer || transfer.ownerId !== ownerId) return { cancelled: false };
    transfer.controller.abort();
    return { cancelled: true };
  }

  sftpClose(ownerId, sessionId) {
    const session = this.browsers.get(String(sessionId || ""));
    if (!session || session.ownerId !== ownerId) return { closed: false };
    this.closeBrowser(session);
    return { closed: true };
  }

  closeBrowser(session) {
    this.browsers.delete(session.id);
    for (const [id, transfer] of this.transfers) {
      if (transfer.sessionId === session.id) {
        transfer.controller.abort();
        this.transfers.delete(id);
      }
    }
    try { session.sftp?.end(); } catch { /* 已关闭 */ }
    session.lease?.release();
  }

  closeBrowsersFor(predicate) {
    for (const session of [...this.browsers.values()]) if (predicate(session)) this.closeBrowser(session);
  }

  /** 连接被编辑或删除：断开共享连接、文件浏览与转发，下次使用按新配置重连。 */
  async disconnectConnection(connection) {
    if (!connection) return;
    this.monitor.stopForConnection(connection.id);
    this.closeBrowsersFor((session) => session.connection.id === connection.id);
    this.forwards.stopForConnection(connection.id);
    await this.executor.closeConnection(connection);
  }

  registerIpc(ipcMain) {
    const handle = (channel, callback) => ipcMain.handle(channel, async (_event, ...args) => {
      try { return { ok: true, ...(await callback(...args)) }; }
      catch (error) { return { ok: false, error: errorText(error) }; }
    });
    // 文件浏览会话归属发起的窗口：窗口关闭时一并关闭；回调第一个参数是窗口 id。
    const handleOwned = (channel, callback) => ipcMain.handle(channel, async (event, ...args) => {
      try { return { ok: true, ...(await callback(owner(event), ...args)) }; }
      catch (error) { return { ok: false, error: errorText(error) }; }
    });
    const owner = (event) => {
      const sender = event && event.sender;
      const id = sender && typeof sender.id === "number" ? sender.id : 0;
      if (sender && typeof sender.send === "function") this.senders.set(id, sender);
      if (sender && typeof sender.once === "function" && !this.boundSenders?.has(id)) {
        this.boundSenders = this.boundSenders || new Set();
        this.boundSenders.add(id);
        sender.once("destroyed", () => {
          this.boundSenders.delete(id);
          this.senders.delete(id);
          this.monitor.stopForOwner(id);
          this.closeBrowsersFor((session) => session.ownerId === id);
          this.closeShellsFor((shell) => shell.ownerId === id);
        });
      }
      return id;
    };
    handle("ssh:list", async () => this.snapshot());
    handle("ssh:save", async (input, previousId) => {
      const previous = previousId ? this.store.find(previousId) : input && input.id ? this.store.find(input.id) : null;
      if (previous) await this.disconnectConnection(previous);
      const result = this.store.save(input || {}, previousId);
      return { connection: result.connection, ...this.emitSnapshot() };
    });
    handle("ssh:delete", async (id) => {
      const connection = this.store.find(id);
      if (connection) await this.disconnectConnection(connection);
      this.store.delete(id);
      return this.emitSnapshot();
    });
    handle("ssh:test", async (id) => {
      const result = await this.executor.executeReference(id, "printf '__PI_DESKTOP_SSH_OK__\\n'", { timeoutSeconds: 25, interactive: true });
      if (result.timedOut) throw new Error("SSH 连接测试超时");
      if (result.cancelled) throw new Error("SSH 连接测试已取消");
      if (result.exitCode !== 0 || !result.output.includes("__PI_DESKTOP_SSH_OK__")) {
        throw new Error(result.output.trim() || `SSH 进程退出码 ${result.exitCode}`);
      }
      return { latencyMs: result.durationMs, reused: result.reused };
    });
    handle("ssh:discover", async (options = {}) => this.discoverLocal(options && options.chooseDirectory === true));
    handle("ssh:import", async (discoveryId, candidateIds) => this.importDiscovered(discoveryId, candidateIds));
    handle("ssh:pickKey", async () => {
      if (!this.pickKeyFile) throw new Error("当前环境不支持选择 SSH 私钥");
      const file = await this.pickKeyFile(defaultSshDirectory({ home: this.homeDir }));
      if (!file) return { canceled: true };
      if (!privateKeyFile(file)) throw new Error("所选文件不是可识别的 OpenSSH 私钥");
      return { canceled: false, key: { path: path.resolve(file), name: path.basename(file) } };
    });

    // 注入的 prompter 只需实现 ask()；作答与补发由默认的 SshPromptBroker 提供。
    handle("ssh:promptRespond", async (id, answer) => ({ accepted: typeof this.prompts.respond === "function" ? this.prompts.respond(id, answer) : false }));
    handle("ssh:pendingPrompts", async () => ({ prompts: typeof this.prompts.pendingRequests === "function" ? this.prompts.pendingRequests() : [] }));

    handle("ssh:forwardSave", async (input, previousId) => {
      const previous = previousId ? this.store.findForward(previousId) : null;
      if (previous) this.forwards.stop(previous.id);
      const forward = this.store.saveForward(input || {}, previousId);
      return { forward, ...this.emitSnapshot() };
    });
    handle("ssh:forwardDelete", async (id) => {
      this.forwards.stop(id);
      this.store.deleteForward(id);
      return this.emitSnapshot();
    });
    handle("ssh:forwardStart", async (id) => ({ state: await this.forwards.start(id) }));
    handle("ssh:forwardStop", async (id) => ({ state: this.forwards.stop(id) }));
    handle("ssh:forwardStates", async () => ({ states: this.forwards.states() }));

    handleOwned("ssh:sftpOpen", (ownerId, connectionId) => this.sftpOpen(ownerId, connectionId));
    handleOwned("ssh:sftpList", (ownerId, sessionId, directory) =>
      this.withBrowser(ownerId, sessionId, (sftp, session) => {
        // 首次打开主目录时复用 sftpOpen 刚解析的路径，刷新、跳转、重连仍重新解析。
        const initialHome = session.initialHome;
        session.initialHome = null;
        return sftpOps.listDirectory(sftp, directory || ".", initialHome);
      }));
    handleOwned("ssh:sftpMkdir", (ownerId, sessionId, target) =>
      this.withBrowser(ownerId, sessionId, async (sftp) => { await sftpOps.makeDirectory(sftp, this.remotePath(target)); return {}; }));
    handleOwned("ssh:sftpRename", (ownerId, sessionId, from, to) =>
      this.withBrowser(ownerId, sessionId, async (sftp) => { await sftpOps.renameRemote(sftp, this.remotePath(from), this.remotePath(to)); return {}; }));
    handleOwned("ssh:sftpRemove", (ownerId, sessionId, targets) =>
      this.withBrowser(ownerId, sessionId, async (sftp) => {
        let removed = 0;
        for (const target of (Array.isArray(targets) ? targets : [targets]).slice(0, 500)) {
          removed += await sftpOps.removeRemote(sftp, this.remotePath(target), { recursive: true });
        }
        return { removed };
      }));
    handleOwned("ssh:sftpUpload", (ownerId, sessionId, remoteDir, localPaths) => this.sftpUpload(ownerId, sessionId, remoteDir, localPaths));
    handleOwned("ssh:sftpDownload", (ownerId, sessionId, remotePaths) => this.sftpDownload(ownerId, sessionId, remotePaths));
    handleOwned("ssh:sftpCancel", (ownerId, transferId) => this.cancelTransfer(ownerId, transferId));
    handleOwned("ssh:sftpClose", (ownerId, sessionId) => this.sftpClose(ownerId, sessionId));

    handleOwned("ssh:shellOpen", (ownerId, connectionId, size) => this.shellOpen(ownerId, connectionId, size || {}));
    // 键盘输入：单向发送，不为每个字符往返一次 Promise；会话已关闭直接忽略。
    ipcMain.on("ssh:shellWrite", (event, id, data) => {
      try {
        if (typeof data !== "string" || data.length > MAX_TERMINAL_INPUT) return;
        const shell = this.ownedShell(owner(event), id);
        if (data.includes("\x03") || data.includes("\x04") || data.includes("\x1c")) {
          shell._outputCoalescer?.prioritizeNext();
        }
        shell.write(data);
      } catch { /* 终端已关闭 */ }
    });
    handleOwned("ssh:shellResize", (ownerId, id, cols, rows) => {
      const shell = this.ownedShell(ownerId, id);
      shell._outputCoalescer?.flush();
      shell.resize(
        Math.max(20, Math.min(500, Math.floor(Number(cols) || 80))),
        Math.max(5, Math.min(300, Math.floor(Number(rows) || 24))),
      );
      return {};
    });
    handleOwned("ssh:shellClose", (ownerId, id) => {
      const shell = this.shells.get(String(id || ""));
      if (!shell || shell.ownerId !== ownerId) return { closed: false };
      shell.close();
      return { closed: true };
    });
    handleOwned("ssh:shellInfo", (ownerId, id) => ({ shell: this.ownedShell(ownerId, id).summary() }));

    const assistant = () => {
      if (!this.assistant) throw new Error("当前环境不支持终端 AI 助手");
      return this.assistant;
    };
    handleOwned("ssh:aiSend", (ownerId, shellId, text, options) => assistant().sendMessage(ownerId, shellId, text, options || {}));
    handleOwned("ssh:aiAbort", (ownerId, shellId) => assistant().abort(ownerId, shellId));
    handleOwned("ssh:aiReset", (ownerId, shellId) => assistant().reset(ownerId, shellId));
    handleOwned("ssh:aiSetMode", (ownerId, shellId, mode) => assistant().setMode(ownerId, shellId, mode));
    handleOwned("ssh:aiRemoveRule", (ownerId, shellId, key) => assistant().removeRule(ownerId, shellId, key));
    handleOwned("ssh:aiState", (ownerId, shellId) => assistant().getState(ownerId, shellId));
    handle("ssh:aiHistory", (connectionId) => ({ conversations: assistant().history(this.executor.requireConnection(connectionId)) }));
    handleOwned("ssh:aiDecide", (ownerId, shellId, approvalId, decision) => assistant().decideApproval(ownerId, shellId, approvalId, decision || {}));

    handleOwned("ssh:monitorStart", (ownerId, connectionId, options) => this.monitor.start(ownerId, connectionId, options || {}));
    handleOwned("ssh:monitorStop", (ownerId, connectionId) => this.monitor.stop(ownerId, connectionId));
    handleOwned("ssh:monitorSample", (_ownerId, connectionId) => this.monitor.sample(connectionId, { broadcast: true }));
  }

  listConnections() {
    return this.store.list();
  }

  resolveConnection(reference) {
    return this.store.find(reference);
  }

  executeReference(reference, command, options = {}) {
    return this.executor.executeReference(reference, command, options);
  }

  transferReference(reference, options = {}) {
    return this.executor.transferReference(reference, options);
  }

  knownHostsFile() {
    return this.executor.knownHostsPath;
  }

  runtimeInfo() {
    return { ...this.executor.runtimeStatus(), bridgeReady: !!this.localBridge.url };
  }

  /** 前端发布子进程仍走 OpenSSH + sshpass。 */
  legacyRuntime() {
    return resolveSshRuntime({ appRoot: this.appRoot });
  }

  bridgeEnvironment() {
    return this.localBridge.environment();
  }

  async handleBridgeRequest(route, body, signal) {
    const result = route === "/transfer"
      ? await this.executor.transferReference(body.connection, {
        direction: body.direction,
        localPath: body.localPath,
        remotePath: body.remotePath,
        recursive: body.recursive,
        cwd: body.cwd,
        timeoutSeconds: body.timeoutSeconds,
        signal,
      })
      : await this.executor.executeReference(body.connection, body.command, {
        timeoutSeconds: body.timeoutSeconds,
        signal,
      });
    return { ok: true, ...result };
  }

  startBridge() {
    return this.localBridge.start();
  }

  async shutdown() {
    this.prompts.cancelAll?.();
    this.monitor.stopAll();
    this.forwards.stopAll();
    this.closeBrowsersFor(() => true);
    this.closeShellsFor(() => true);
    await this.assistant?.shutdown();
    await this.executor.closeAll();
    await this.localBridge.close();
  }
}

module.exports = { MAX_TERMINAL_INPUT, SshExecutor, SshManager, TailCapture, findOnPath, resolveSshRuntime };
