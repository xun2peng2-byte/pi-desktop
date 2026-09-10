"use strict";

// 应用依赖自愈：应用在启动时就会 require 第三方模块（node-pty、qrcode…），
// 而 git 更新只换代码不换 node_modules —— 更新带来的新依赖缺失时，进程直接
// 以 MODULE_NOT_FOUND 崩掉，只能手动 pnpm install 才能启动。
// 这里做两件小事：判断依赖树是否过期（缺直接依赖 / lockfile 与上次安装不一致），
// 过期就跑一次包管理器安装，供启动器与应用内更新共用。

const fs = require("fs");
const path = require("path");

const INSTALL_TIMEOUT_MS = 600000;

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

/** package.json 里声明、但 node_modules 里解析不到的直接依赖 */
function missingPackages(appRoot) {
  const pkg = readJson(path.join(appRoot, "package.json"));
  if (!pkg) return [];
  const names = [...Object.keys(pkg.dependencies || {}), ...Object.keys(pkg.devDependencies || {})];
  return names.filter((name) => !fs.existsSync(path.join(appRoot, "node_modules", ...name.split("/"), "package.json")));
}

/** pnpm 会把安装时的清单留一份在 node_modules/.pnpm/lock.yaml；和项目里的
 *  pnpm-lock.yaml 不一致就说明当前依赖树不是这份清单装的（pull 换过 lockfile，
 *  版本变更同样能发现）。Windows 检出带 CRLF，比较前统一换行。 */
function lockfileChanged(appRoot) {
  try {
    const project = fs.readFileSync(path.join(appRoot, "pnpm-lock.yaml"), "utf8");
    const installed = fs.readFileSync(path.join(appRoot, "node_modules", ".pnpm", "lock.yaml"), "utf8");
    return project.replace(/\r\n/g, "\n") !== installed.replace(/\r\n/g, "\n");
  } catch {
    return false;
  }
}

/** @returns {string|null} 过期原因，null 表示依赖是齐的 */
function dependenciesOutOfDate(appRoot) {
  const missing = missingPackages(appRoot);
  if (missing.length) return `缺少依赖：${missing.join("、")}`;
  return lockfileChanged(appRoot) ? "依赖清单已更新（pnpm-lock.yaml）" : null;
}

function packageManager(appRoot) {
  return fs.existsSync(path.join(appRoot, "pnpm-lock.yaml")) ? "pnpm" : "npm";
}

/** 安装依赖（异步，不卡住主进程）。失败不抛异常：调用方决定是提示还是阻断启动。
 *  @returns {Promise<{ok: boolean, command: string, error: string|null}>} */
function installDependencies(appRoot, options = {}) {
  const spawn = options.spawn || require("child_process").spawn;
  const manager = options.manager || packageManager(appRoot);
  const command = `${manager} install`;
  const timeoutMs = options.timeoutMs === undefined ? INSTALL_TIMEOUT_MS : options.timeoutMs;
  return new Promise((resolve) => {
    let tail = "";
    const proc = spawn(command, {
      cwd: appRoot,
      shell: true,
      stdio: options.stdio || "inherit",
      windowsHide: true,
      env: options.env || process.env,
    });
    const feed = (chunk) => {
      tail = (tail + chunk.toString()).slice(-4000);
    };
    if (proc.stdout) proc.stdout.on("data", feed);
    if (proc.stderr) proc.stderr.on("data", feed);
    let timer = null;
    const done = (ok, error) => {
      if (timer) clearTimeout(timer);
      resolve({ ok, command, error: error ? String(error).slice(0, 300) : null });
    };
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        proc.kill();
        done(false, `安装超时（${Math.round(timeoutMs / 1000)}s）`);
      }, timeoutMs);
    }
    proc.on("error", (error) => done(false, (error && error.message) || error));
    proc.on("exit", (code) => {
      if (code === 0) return done(true);
      done(false, tail.trim().split("\n").pop() || `退出码 ${code}`);
    });
  });
}

module.exports = {
  dependenciesOutOfDate,
  installDependencies,
  lockfileChanged,
  missingPackages,
  packageManager,
};
