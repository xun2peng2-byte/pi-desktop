"use strict";

const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawn } = require("node:child_process");
const { StringDecoder } = require("node:string_decoder");
const {
  SshConnectionStore,
  buildSftpInvocation,
  buildSshInvocation,
} = require("./ssh-core");
const {
  defaultSshDirectory,
  discoverSshDirectory,
  privateKeyFile,
} = require("./ssh-import");
const {
  buildTransferBatch,
  measureLocalTarget,
  planTransfer,
  runSftpBatch,
} = require("./ssh-transfer");

// 本机 agent 代理只开这两条路由：/execute 跑远程命令，/transfer 走 SFTP 搬文件。
const ROUTES = new Set(["/execute", "/transfer"]);
const MAX_REQUEST_BYTES = 256 * 1024;
const MAX_CAPTURE_BYTES = 4 * 1024 * 1024;
const DEFAULT_TIMEOUT_SECONDS = 120;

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

function resolveSshRuntime(options = {}) {
  const platform = options.platform || process.platform;
  const arch = options.arch || process.arch;
  const env = options.env || process.env;
  const existsSync = options.existsSync || fs.existsSync;
  const appRoot = options.appRoot || path.join(__dirname, "..", "..");
  const programFiles = env.ProgramFiles || env.PROGRAMFILES || "C:\\Program Files";
  const systemRoot = env.SystemRoot || env.SYSTEMROOT || "C:\\Windows";
  const sshpassPath = firstExisting([
    env.PI_DESKTOP_SSHPASS_PATH,
    path.join(appRoot, "runtime", "ssh", `${platform}-${arch}`, "sshpass.exe"),
    path.join(appRoot, "runtime", "ssh", `${platform}-${arch}`, "sshpass"),
    path.join(appRoot, "vendor", "ssh", `${platform}-${arch}`, "sshpass.exe"),
    path.join(appRoot, "vendor", "ssh", `${platform}-${arch}`, "sshpass"),
    path.join(appRoot, "vendor", "ssh", platform, "sshpass.exe"),
    path.join(appRoot, "vendor", "ssh", platform, "sshpass"),
    platform === "win32" ? path.join(systemRoot, "System32", "OpenSSH", "sshpass.exe") : null,
    platform === "win32" ? path.join(programFiles, "Git", "usr", "bin", "sshpass.exe") : null,
    platform === "win32" ? "C:\\msys64\\usr\\bin\\sshpass.exe" : null,
    findOnPath("sshpass", { platform, env, existsSync }),
  ], existsSync);
  const sshPath = firstExisting([
    env.PI_DESKTOP_SSH_PATH,
    path.join(appRoot, "runtime", "ssh", `${platform}-${arch}`, "ssh.exe"),
    path.join(appRoot, "runtime", "ssh", `${platform}-${arch}`, "ssh"),
    path.join(appRoot, "vendor", "ssh", `${platform}-${arch}`, "ssh.exe"),
    path.join(appRoot, "vendor", "ssh", `${platform}-${arch}`, "ssh"),
    path.join(appRoot, "vendor", "ssh", platform, "ssh.exe"),
    path.join(appRoot, "vendor", "ssh", platform, "ssh"),
    platform === "win32" ? path.join(programFiles, "Git", "usr", "bin", "ssh.exe") : null,
    platform === "win32" ? path.join(systemRoot, "System32", "OpenSSH", "ssh.exe") : null,
    findOnPath("ssh", { platform, env, existsSync }),
  ], existsSync);
  const sftpPath = firstExisting([
    env.PI_DESKTOP_SFTP_PATH,
    path.join(appRoot, "runtime", "ssh", `${platform}-${arch}`, "sftp.exe"),
    path.join(appRoot, "runtime", "ssh", `${platform}-${arch}`, "sftp"),
    path.join(appRoot, "vendor", "ssh", `${platform}-${arch}`, "sftp.exe"),
    path.join(appRoot, "vendor", "ssh", `${platform}-${arch}`, "sftp"),
    path.join(appRoot, "vendor", "ssh", platform, "sftp.exe"),
    path.join(appRoot, "vendor", "ssh", platform, "sftp"),
    platform === "win32" ? path.join(programFiles, "Git", "usr", "bin", "sftp.exe") : null,
    platform === "win32" ? path.join(systemRoot, "System32", "OpenSSH", "sftp.exe") : null,
    findOnPath("sftp", { platform, env, existsSync }),
  ], existsSync);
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

class SshExecutor {
  constructor(options) {
    this.store = options.store;
    this.appRoot = options.appRoot;
    this.knownHostsPath = path.join(options.dataDir, "known_hosts");
    this.spawn = options.spawn || spawn;
    this.runtimeResolver = options.runtimeResolver || (() => resolveSshRuntime({ appRoot: this.appRoot }));
    this.idleMs = Number(options.idleMs) || 10 * 60 * 1000;
    this.sessions = new Map();
  }

  runtimeStatus() {
    const runtime = this.runtimeResolver();
    return {
      available: runtime.available,
      sshpassPath: runtime.sshpassPath || null,
      sshPath: runtime.sshPath || null,
      sftpPath: runtime.sftpPath || null,
      sftpAvailable: !!runtime.sftpAvailable,
      error: runtime.error || null,
    };
  }

  childEnvironment(runtime, extra = {}) {
    const environment = { ...process.env, ...extra };
    if (Array.isArray(runtime.pathEntries) && runtime.pathEntries.length) {
      const currentPath = environment.PATH || environment.Path || "";
      environment.PATH = [...runtime.pathEntries, currentPath].filter(Boolean).join(path.delimiter);
    }
    return environment;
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

  /** 连接自身的凭据前置条件，exec 与 transfer 共用。 */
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

  handleStdout(record, chunk) {
    this.handleStdoutText(record, record.decoder.write(chunk));
  }

  handleStdoutText(record, text) {
    if (!text) return;
    const active = record.active;
    if (!active) {
      record.preamble.push(text);
      return;
    }
    active.scan += text;
    const pattern = new RegExp(`\\r?\\n${active.marker}:(\\d+)\\r?\\n`);
    const match = pattern.exec(active.scan);
    if (match) {
      active.capture.push(active.scan.slice(0, match.index));
      const trailing = active.scan.slice(match.index + match[0].length);
      if (trailing) record.preamble.push(trailing);
      this.finishActive(record, Number(match[1]));
      return;
    }
    const keep = active.marker.length + 64;
    if (active.scan.length > keep) {
      active.capture.push(active.scan.slice(0, active.scan.length - keep));
      active.scan = active.scan.slice(-keep);
    }
  }

  handleStderr(record, chunk) {
    if (record.active) record.active.capture.push(chunk);
    else record.preamble.push(chunk);
  }

  finishActive(record, exitCode, transport = {}) {
    const active = record.active;
    if (!active || active.settled) return;
    active.settled = true;
    clearTimeout(active.timer);
    active.signal?.removeEventListener("abort", active.onAbort);
    record.active = null;
    active.resolve({
      output: active.capture.text(),
      exitCode: Number.isInteger(exitCode) ? exitCode : null,
      signal: transport.signal || null,
      timedOut: active.timedOut,
      cancelled: active.cancelled,
      truncated: active.capture.totalBytes > active.capture.bytes,
      totalBytes: active.capture.totalBytes,
    });
  }

  terminateSession(record) {
    if (!record || record.closed) return;
    try { record.child.kill(); } catch { /* already exited */ }
  }

  runProtocolCommand(record, command, options = {}) {
    if (record.closed) return Promise.reject(new Error("SSH 连接已断开"));
    if (options.signal?.aborted) {
      return Promise.resolve({
        output: "", exitCode: null, signal: null, timedOut: false, cancelled: true,
        truncated: false, totalBytes: 0,
      });
    }
    clearTimeout(record.idleTimer);
    return new Promise((resolve, reject) => {
      const token = crypto.randomBytes(16).toString("hex");
      const marker = `__PI_DESKTOP_SSH_${token}__`;
      const delimiter = `__PI_DESKTOP_COMMAND_${token}__`;
      const active = {
        marker,
        scan: "",
        capture: new TailCapture(),
        resolve,
        signal: options.signal,
        settled: false,
        timedOut: false,
        cancelled: false,
        timer: null,
        onAbort: null,
      };
      record.active = active;
      if (record.preamble.bytes) {
        active.capture.push(record.preamble.text());
        record.preamble = new TailCapture(256 * 1024);
      }
      active.onAbort = () => {
        active.cancelled = true;
        this.terminateSession(record);
      };
      options.signal?.addEventListener("abort", active.onAbort, { once: true });
      const timeoutSeconds = Math.max(1, Math.min(600, Number(options.timeoutSeconds) || DEFAULT_TIMEOUT_SECONDS));
      active.timer = setTimeout(() => {
        active.timedOut = true;
        this.terminateSession(record);
      }, timeoutSeconds * 1000);
      const script =
        `sh <<'${delimiter}' 2>&1\n` +
        `${command}\n` +
        `${delimiter}\n` +
        `__pi_desktop_status=$?\n` +
        `printf '\\n${marker}:%s\\n' "$__pi_desktop_status"\n`;
      try {
        record.child.stdin.write(script, "utf8");
      } catch (error) {
        clearTimeout(active.timer);
        options.signal?.removeEventListener("abort", active.onAbort);
        record.active = null;
        reject(error);
      }
    });
  }

  async startSession(connection, runtime) {
    const existing = this.sessions.get(connection.id);
    if (existing && !existing.closed) {
      await existing.readyPromise;
      return { record: existing, reused: true };
    }

    fs.mkdirSync(path.dirname(this.knownHostsPath), { recursive: true });
    const invocation = buildSshInvocation(runtime, connection, { knownHostsPath: this.knownHostsPath });
    const child = this.spawn(invocation.command, invocation.args, {
      env: this.childEnvironment(runtime, invocation.env),
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      shell: false,
    });
    const record = {
      child,
      connection,
      decoder: new StringDecoder("utf8"),
      preamble: new TailCapture(256 * 1024),
      active: null,
      closed: false,
      ready: false,
      readyPromise: null,
      queue: Promise.resolve(),
      idleTimer: null,
    };
    this.sessions.set(connection.id, record);
    child.stdout?.on("data", (chunk) => this.handleStdout(record, chunk));
    child.stderr?.on("data", (chunk) => this.handleStderr(record, chunk));
    child.once("error", (error) => {
      record.closed = true;
      clearTimeout(record.idleTimer);
      if (this.sessions.get(connection.id) === record) this.sessions.delete(connection.id);
      if (record.active && !record.active.settled) {
        if (record.active.scan) record.active.capture.push(record.active.scan);
        record.active.capture.push(`\nSSH 进程启动失败：${error.message}`);
        this.finishActive(record, null);
      }
    });
    child.once("close", (code, signal) => {
      const tail = record.decoder.end();
      if (tail) this.handleStdoutText(record, tail);
      record.closed = true;
      clearTimeout(record.idleTimer);
      if (this.sessions.get(connection.id) === record) this.sessions.delete(connection.id);
      if (record.active && !record.active.settled) {
        if (record.active.scan) record.active.capture.push(record.active.scan);
        this.finishActive(record, code, { signal });
      }
    });

    record.readyPromise = this.runProtocolCommand(record, ":", { timeoutSeconds: 20 })
      .then((result) => {
        if (result.exitCode !== 0) throw new Error(result.output.trim() || `SSH 连接失败，退出码 ${result.exitCode}`);
        record.ready = true;
        return record;
      })
      .catch((error) => {
        this.terminateSession(record);
        if (this.sessions.get(connection.id) === record) this.sessions.delete(connection.id);
        throw error;
      });
    await record.readyPromise;
    return { record, reused: false };
  }

  scheduleIdleClose(record) {
    clearTimeout(record.idleTimer);
    record.idleTimer = setTimeout(() => this.closeConnection(record.connection), this.idleMs);
    record.idleTimer.unref?.();
  }

  async executeConnection(connection, command, options = {}) {
    this.assertUsableConnection(connection);
    if (typeof command !== "string" || !command.trim()) throw new Error("远程命令不能为空");
    if (command.includes("\0")) throw new Error("远程命令不能包含 NUL 字符");
    if (Buffer.byteLength(command, "utf8") > 200 * 1024) throw new Error("远程命令过长");
    const runtime = this.runtimeResolver();
    if (!runtime.available) throw new Error(runtime.error || "SSH 运行时不可用");

    const startedAt = Date.now();
    const session = await this.startSession(connection, runtime);
    const run = () => this.runProtocolCommand(session.record, command, options);
    const pending = session.record.queue.then(run);
    session.record.queue = pending.catch(() => {});
    const result = await pending;
    if (!session.record.closed) this.scheduleIdleClose(session.record);
    return {
      connection: { id: connection.id, name: connection.name },
      ...result,
      reused: session.reused,
      durationMs: Date.now() - startedAt,
    };
  }

  /**
   * 通过 SFTP 搬运文件或目录。持久 shell 会话只跑命令，传输另起一个 sftp 子进程，
   * 因此不受 executeConnection 的队列影响，也不会打断正在进行的远程命令。
   */
  async transferConnection(connection, options = {}) {
    this.assertUsableConnection(connection);
    const runtime = this.runtimeResolver();
    if (!runtime.available) throw new Error(runtime.error || "SSH 运行时不可用");
    if (!runtime.sftpAvailable || !runtime.sftpPath) throw new Error("内置 SFTP 运行时不可用，无法传输文件");

    const plan = planTransfer(options);
    fs.mkdirSync(path.dirname(this.knownHostsPath), { recursive: true });
    const invocation = buildSftpInvocation(runtime, connection, { knownHostsPath: this.knownHostsPath });
    const result = await runSftpBatch({
      spawn: this.spawn,
      invocation,
      environment: this.childEnvironment(runtime, invocation.env),
      batch: buildTransferBatch(plan),
      marker: invocation.marker,
      timeoutSeconds: plan.timeoutSeconds,
      signal: options.signal,
      secrets: [connection.password, connection.passphrase],
    });

    const label = plan.direction === "upload" ? "上传" : "下载";
    if (result.spawnError) throw new Error(`无法启动 SFTP：${result.spawnError}`);
    if (result.timedOut) throw new Error(`SFTP ${label}超时（${plan.timeoutSeconds} 秒）。${result.output}`.trim());
    if (result.cancelled) throw new Error(`SFTP ${label}已取消。${result.output}`.trim());
    if (result.exitCode !== 0) throw new Error(`${result.output}\n[SFTP exit ${result.exitCode}]`.trim());

    const measured = plan.direction === "upload"
      ? { localPath: plan.localPath, kind: plan.localKind, bytes: plan.localBytes }
      : measureLocalTarget(plan);
    return {
      connection: { id: connection.id, name: connection.name },
      direction: plan.direction,
      localPath: measured.localPath,
      remotePath: plan.remotePath,
      recursive: plan.recursive,
      kind: measured.kind,
      bytes: measured.bytes,
      output: result.output,
      durationMs: result.durationMs,
    };
  }

  async closeConnection(connection) {
    if (!connection) return false;
    const record = this.sessions.get(connection.id);
    if (!record) return false;
    this.sessions.delete(connection.id);
    clearTimeout(record.idleTimer);
    if (record.closed) return true;
    return new Promise((resolve) => {
      let settled = false;
      let timer = null;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        resolve(value);
      };
      record.child.once("close", () => finish(true));
      try { record.child.stdin.end("exit\n"); }
      catch { this.terminateSession(record); }
      timer = setTimeout(() => {
        this.terminateSession(record);
        finish(false);
      }, 3000);
    });
  }

  async closeAll() {
    const connections = [...this.sessions.values()].map((record) => record.connection);
    await Promise.allSettled(connections.map((connection) => this.closeConnection(connection)));
    this.sessions.clear();
  }
}

function jsonResponse(response, status, payload) {
  const body = Buffer.from(JSON.stringify(payload));
  response.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": body.length });
  response.end(body);
}

function readJson(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let bytes = 0;
    request.on("data", (chunk) => {
      bytes += chunk.length;
      if (bytes > MAX_REQUEST_BYTES) {
        reject(new Error("request too large"));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}")); }
      catch { reject(new Error("invalid JSON")); }
    });
    request.on("error", reject);
  });
}

class SshManager {
  constructor(options) {
    this.store = new SshConnectionStore(options.file, options.codec);
    this.executor = new SshExecutor({
      store: this.store,
      appRoot: options.appRoot,
      dataDir: options.dataDir,
      controlDir: options.controlDir,
      runtimeResolver: options.runtimeResolver,
      spawn: options.spawn,
    });
    this.server = null;
    this.bridge = null;
    this.token = crypto.randomBytes(32).toString("hex");
    this.sendToRenderer = options.sendToRenderer || (() => {});
    this.homeDir = options.homeDir || require("node:os").homedir();
    this.localUsername = options.localUsername || "";
    this.pickImportDirectory = options.pickImportDirectory || null;
    this.pickKeyFile = options.pickKeyFile || null;
    this.discoveries = new Map();
  }

  snapshot() {
    return { connections: this.store.list(), runtime: this.runtimeInfo() };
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
    for (const candidate of selected) {
      const duplicate = existing.concat(imported).find((connection) =>
        connection.host === candidate.host && Number(connection.port) === Number(candidate.port) &&
        connection.username === candidate.username && connection.authType === "key" &&
        String(connection.keyPath || "") === String(candidate.keyPath || ""));
      if (duplicate) {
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
      imported.push(result.connection);
    }
    this.discoveries.delete(discoveryId);
    return { imported, skipped, ...this.emitSnapshot() };
  }

  registerIpc(ipcMain) {
    const handle = (channel, callback) => ipcMain.handle(channel, async (_event, ...args) => {
      try { return { ok: true, ...(await callback(...args)) }; }
      catch (error) { return { ok: false, error: String(error && error.message ? error.message : error) }; }
    });
    handle("ssh:list", async () => this.snapshot());
    handle("ssh:save", async (input, previousId) => {
      const previous = previousId ? this.store.find(previousId) : input && input.id ? this.store.find(input.id) : null;
      if (previous) await this.executor.closeConnection(previous);
      const result = this.store.save(input || {}, previousId);
      return { connection: result.connection, ...this.emitSnapshot() };
    });
    handle("ssh:delete", async (id) => {
      const connection = this.store.find(id);
      if (connection) await this.executor.closeConnection(connection);
      this.store.delete(id);
      return this.emitSnapshot();
    });
    handle("ssh:test", async (id) => {
      const result = await this.executor.executeReference(id, "printf '__PI_DESKTOP_SSH_OK__\\n'", { timeoutSeconds: 25 });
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
  }

  listConnections() {
    return this.store.list();
  }

  resolveConnection(reference) {
    return this.store.find(reference);
  }

  knownHostsFile() {
    return this.executor.knownHostsPath;
  }

  runtimeInfo() {
    return { ...this.executor.runtimeStatus(), bridgeReady: !!this.bridge };
  }

  bridgeEnvironment() {
    return this.bridge ? {
      PI_DESKTOP_SSH_BRIDGE: this.bridge,
      PI_DESKTOP_SSH_TOKEN: this.token,
    } : {};
  }

  async startBridge() {
    if (this.server) return this.bridge;
    this.server = http.createServer(async (request, response) => {
      const expected = `Bearer ${this.token}`;
      const authorized = request.method === "POST" && request.headers.authorization === expected;
      const route = authorized && ROUTES.has(request.url) ? request.url : null;
      if (!route) {
        jsonResponse(response, 404, { ok: false, error: "not found" });
        return;
      }
      const controller = new AbortController();
      response.on("close", () => { if (!response.writableEnded) controller.abort(); });
      try {
        const body = await readJson(request);
        const result = route === "/transfer"
          ? await this.executor.transferReference(body.connection, {
            direction: body.direction,
            localPath: body.localPath,
            remotePath: body.remotePath,
            recursive: body.recursive,
            cwd: body.cwd,
            timeoutSeconds: body.timeoutSeconds,
            signal: controller.signal,
          })
          : await this.executor.executeReference(body.connection, body.command, {
            timeoutSeconds: body.timeoutSeconds,
            signal: controller.signal,
          });
        jsonResponse(response, 200, { ok: true, ...result });
      } catch (error) {
        if (!response.headersSent) jsonResponse(response, 400, { ok: false, error: String(error && error.message ? error.message : error) });
      }
    });
    await new Promise((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(0, "127.0.0.1", resolve);
    });
    const address = this.server.address();
    this.bridge = `http://127.0.0.1:${address.port}`;
    return this.bridge;
  }

  async shutdown() {
    await this.executor.closeAll();
    if (this.server) {
      const server = this.server;
      this.server = null;
      this.bridge = null;
      await new Promise((resolve) => server.close(resolve));
    }
  }
}

module.exports = { SshExecutor, SshManager, findOnPath, resolveSshRuntime };
