// 旧版 OCI 在独立 Node 进程中运行，避免主进程的架构及 Thin/Thick 锁定影响其他连接。
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { fork } = require("node:child_process");
const { driversDir } = require("./drivers");
const { encode, decode } = require("./oracle-ipc");

const STDERR_TAIL_CHARS = 4000;

function compatibilityCode(error) {
  for (let current = error; current; current = current.cause) {
    const match = /\b(?:NJS-138|NJS-116|NJS-118|DPI-1047|DPI-1072|ORA-03134)\b/.exec(`${current.code || ""} ${current.message}`);
    if (match) return match[0];
  }
  return null;
}

function legacyRuntime() {
  const file = path.join(driversDir(), "oracle-legacy", "runtime.json");
  if (!fs.existsSync(file)) return null;
  const runtime = JSON.parse(fs.readFileSync(file, "utf8"));
  for (const key of ["node", "driver", "libDir"]) {
    if (typeof runtime[key] !== "string" || !path.isAbsolute(runtime[key]) || !fs.existsSync(runtime[key])) {
      throw new Error(`Oracle 兼容运行时配置无效：${key}（${file}）`);
    }
  }
  return runtime;
}

function workerEnvironment() {
  // 凭据只经私有 IPC 发送；不把模型密钥、bridge token 或 Node 注入配置带入客户端进程。
  const allowed = new Set(["PATH", "HOME", "USERPROFILE", "SYSTEMROOT", "WINDIR", "TEMP", "TMP", "TMPDIR", "LANG", "LC_ALL", "TZ", "TNS_ADMIN", "NLS_LANG"]);
  return Object.fromEntries(Object.entries(process.env).filter(([key]) => allowed.has(key.toUpperCase())));
}

function createChannel(child) {
  const pending = new Map();
  let sequence = 0;
  let failure = null;
  let stderr = "";
  function fail(error) {
    failure = error;
    for (const task of pending.values()) task.reject(error);
    pending.clear();
  }
  child.on("error", fail);
  child.stderr.on("data", (chunk) => { stderr = (stderr + chunk.toString()).slice(-STDERR_TAIL_CHARS); });
  child.on("close", (code, signal) => fail(Object.assign(
    new Error(`Oracle 兼容进程退出（${signal || code}）${stderr ? `\n${stderr.trim()}` : ""}`), { code: "ECONNRESET" }
  )));
  child.on("message", ({ id, result, error }) => {
    const task = pending.get(id);
    if (!task) return;
    pending.delete(id);
    if (error) task.reject(Object.assign(new Error(error.message), error));
    else {
      try { task.resolve(decode(result)); }
      catch (decodeError) { task.reject(decodeError); }
    }
  });
  return (method, args = []) => new Promise((resolve, reject) => {
    if (failure) return reject(failure);
    const encodedArgs = encode(args);
    const id = ++sequence;
    pending.set(id, { resolve, reject });
    child.send({ id, method, args: encodedArgs }, (error) => {
      if (!error) return;
      pending.delete(id);
      reject(error);
    });
  });
}

async function connectLegacy(runtime, options) {
  // ponytail: 每个连接一个子进程；仅在大量并发 Oracle 连接时再改为多连接 worker。
  const child = fork(path.join(__dirname, "oracle-legacy-worker.js"), [], {
    execPath: runtime.node, execArgv: [], serialization: "json",
    env: workerEnvironment(), stdio: ["ignore", "ignore", "pipe", "ipc"], windowsHide: true,
  });
  const call = createChannel(child);
  try {
    const info = await call("connect", [runtime, options]);
    return connectionProxy({ child, call, info });
  } catch (error) {
    child.kill();
    throw error;
  }
}

function connectionProxy({ child, call, info }) {
  const conn = {
    ...info,
    callTimeout: 0,
    execute(sql, binds = [], options = {}) {
      // 驱动类型对象不能跨版本序列化，只传适配器使用的执行选项。
      return call("execute", [sql, binds, {
        maxRows: options.maxRows, autoCommit: options.autoCommit,
        callTimeout: conn.callTimeout,
      }]);
    },
    commit: () => call("commit"),
    rollback: () => call("rollback"),
    break: () => call("break"),
    async close() {
      try { await call("close"); }
      finally { child.kill(); }
    },
  };
  return conn;
}

module.exports = { legacyRuntime, compatibilityCode, connectLegacy };
