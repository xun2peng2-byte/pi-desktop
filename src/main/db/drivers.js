// 数据库驱动管理 —— 按需一键安装（对标 PyCharm 的 JDBC 驱动下载）
// 驱动安装到 userData/db-drivers（独立 package.json），安装后即可 require，
// 不污染应用自身 node_modules；绿色版 / 打包版均可工作。
"use strict";

const fs = require("fs");
const path = require("path");
const { app } = require("electron");
const { spawn } = require("child_process");
const { createRequire } = require("module");

// 驱动注册表：pkg 为 npm 依赖；builtin 表示运行时已内置（无需安装）
const DRIVERS = {
  mysql: { label: "MySQL / MariaDB", pkgs: { mysql2: "^3.11.0" }, require: "mysql2" },
  postgres: { label: "PostgreSQL", pkgs: { pg: "^8.13.0" }, require: "pg" },
  mssql: { label: "SQL Server", pkgs: { tedious: "^19.2.1" }, require: "tedious" },
  oracle: { label: "Oracle", pkgs: { oracledb: "^7.0.0" }, require: "oracledb" },
  clickhouse: { label: "ClickHouse", pkgs: { "@clickhouse/client": "^1.23.0" }, require: "@clickhouse/client" },
  // SQLite 走 Node 内置 node:sqlite（Node ≥ 22.5）；运行时不支持则标记不可用
  sqlite: { label: "SQLite", builtin: true, probe: () => !!require("node:sqlite") },
  pglite: { label: "PGlite 沙箱", pkgs: { "@electric-sql/pglite": "^0.5.0" }, require: "@electric-sql/pglite" },
  // ssh2 已随应用内置（SSH 模块的引擎），隧道无需再单独安装驱动；仅解析路径避免打开数据库面板时急切加载整套 ssh2。
  ssh: { label: "SSH 隧道支持", builtin: true, probe: () => !!require.resolve("ssh2") },
};

const NPM_INSTALL_TIMEOUT_MS = 5 * 60 * 1000;

function driversDir() {
  return path.join(app.getPath("userData"), "db-drivers");
}

function pkgJsonPath() {
  return path.join(driversDir(), "package.json");
}

/** 以 driversDir 为基准的 require（驱动安装后才能解析到） */
function driverRequire() {
  const base = pkgJsonPath();
  return createRequire(fs.existsSync(base) ? base : path.join(driversDir(), "noop.js"));
}

function driverMeta(id) {
  const meta = DRIVERS[id];
  if (!meta) throw new Error(`未知驱动：${id}`);
  return meta;
}

/** 已安装版本（未安装返回 null）；exports 不暴露 package.json 的包退回加载主模块探测 */
function installedVersion(id) {
  const meta = driverMeta(id);
  if (meta.builtin) {
    try {
      return meta.probe ? (meta.probe() ? "builtin" : null) : "builtin";
    } catch {
      return null;
    }
  }
  try {
    const pj = driverRequire()(meta.require + "/package.json");
    return pj.version || "unknown";
  } catch {
    try {
      driverRequire().resolve(meta.require);
      return "installed";
    } catch {
      return null;
    }
  }
}

function status(id) {
  const meta = driverMeta(id);
  const version = installedVersion(id);
  return { id, label: meta.label, builtin: !!meta.builtin, installed: !!version, version };
}

function statusAll() {
  return Object.keys(DRIVERS).map(status);
}

/** 加载驱动模块（sub 可指定子路径，如 "/promise"）；未安装抛 DRIVER_MISSING 错误 */
function requireDriver(id, sub = "") {
  const meta = driverMeta(id);
  if (meta.builtin) return null;
  try {
    return driverRequire()(meta.require + sub);
  } catch (err) {
    const e = new Error(`${meta.label} 驱动未安装，请先一键安装`);
    e.code = "DRIVER_MISSING";
    e.driverId = id;
    e.cause = err.message;
    throw e;
  }
}

// ---------------------------------------------------------------------------
// npm 定位与安装
// ---------------------------------------------------------------------------

/**
 * 解析 npm 调用方式：优先项目便携 Node 自带的 npm-cli（版本可控，打包场景
 * PATH 无 npm 也能工作），回退系统 PATH 上的 npm。
 * 返回 { cmd, argsPrefix }，调用 spawn(cmd, [...argsPrefix, "install", ...])。
 */
async function resolveNpm() {
  try {
    const { resolveNodeForSpawn, npmCliPath } = require("../../../tools/node-runtime");
    const nodeExe = resolveNodeForSpawn();
    if (nodeExe) {
      const cli = npmCliPath(nodeExe);
      if (cli) return { cmd: nodeExe, argsPrefix: [cli] };
    }
  } catch { /* 便携 Node 不可用时落系统 npm */ }
  // Windows 上 Node ≥18.20.2/20.12.2（CVE-2024-27980）禁止不经 shell 直接
  // spawn .cmd/.bat（抛 EINVAL），必须 shell:true 走 cmd.exe 解释
  const win = process.platform === "win32";
  const candidates = win ? ["npm.cmd", "npm"] : ["npm"];
  for (const cmd of candidates) {
    const available = await new Promise(resolve => {
      const proc = spawn(cmd, ["--version"], { windowsHide: true, timeout: 8000, shell: win, stdio: "ignore" });
      proc.once("error", () => resolve(false));
      proc.once("exit", code => resolve(code === 0));
    });
    if (available) return { cmd, argsPrefix: [], shell: win };
  }
  return null;
}

async function writePackageJson() {
  const deps = {};
  for (const meta of Object.values(DRIVERS)) {
    if (meta.pkgs) Object.assign(deps, meta.pkgs);
  }
  await fs.promises.mkdir(driversDir(), { recursive: true });
  await fs.promises.writeFile(
    pkgJsonPath(),
    JSON.stringify({ name: "pi-desktop-db-drivers", private: true, version: "1.0.0", dependencies: deps }, null, 2)
  );
}

/**
 * 一键安装驱动（实际安装全部未装驱动，成本低且避免多次 npm install）。
 * 进度经 send({ channel, opId, phase, line }) 推给渲染进程。
 */
async function install(id, opId, send) {
  const meta = driverMeta(id);
  if (meta.builtin) {
    return Promise.resolve({ ok: false, error: "SQLite 依赖 Node ≥ 22.5 内置的 node:sqlite，当前 Electron 运行时不支持，无法自动安装" });
  }
  if (installedVersion(id)) return Promise.resolve({ ok: true, already: true });

  const npm = await resolveNpm();
  if (!npm) {
    return Promise.resolve({ ok: false, error: "未找到 npm，无法自动安装驱动。请先安装 Node.js。" });
  }
  await writePackageJson();
  send({ channel: "db:driverProgress", opId, phase: "start", line: `npm install（${meta.label}）…` });

  return new Promise((resolve) => {
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE; // 防子进程把 Electron 当 node 用
    const proc = spawn(npm.cmd, [...npm.argsPrefix, "install", "--no-audit", "--no-fund", "--loglevel=error", "--omit=dev"], {
      cwd: driversDir(),
      windowsHide: true,
      env,
      shell: !!npm.shell, // 系统 npm.cmd 回退时必须经 shell（见 resolveNpm 注释）
      stdio: ["ignore", "pipe", "pipe"], // 忽略 stdin，防 npm 交互式等待挂起
    });
    let errTail = "";
    const onData = (buf) => {
      const text = buf.toString();
      errTail = (errTail + text).slice(-4000);
      for (const line of text.split(/\r?\n/)) {
        if (line.trim()) send({ channel: "db:driverProgress", opId, phase: "log", line: line.trim() });
      }
    };
    proc.stdout.on("data", onData);
    proc.stderr.on("data", onData);
    const timer = setTimeout(() => {
      try { proc.kill(); } catch { /* ignore */ }
      send({ channel: "db:driverProgress", opId, phase: "error", line: "安装超时" });
      resolve({ ok: false, error: "npm install 超时（5 分钟）" });
    }, NPM_INSTALL_TIMEOUT_MS);
    proc.on("error", (err) => {
      clearTimeout(timer);
      resolve({ ok: false, error: String(err.message || err) });
    });
    proc.on("exit", (code) => {
      clearTimeout(timer);
      const version = installedVersion(id);
      if (code === 0 && version) {
        send({ channel: "db:driverProgress", opId, phase: "done", line: `安装完成（v${version}）` });
        resolve({ ok: true, version });
      } else {
        send({ channel: "db:driverProgress", opId, phase: "error", line: `npm 退出码 ${code}` });
        resolve({ ok: false, error: `npm install 失败（退出码 ${code}）\n${errTail.slice(-1200)}` });
      }
    });
  });
}

module.exports = { DRIVERS, driversDir, status, statusAll, installedVersion, requireDriver, install };
