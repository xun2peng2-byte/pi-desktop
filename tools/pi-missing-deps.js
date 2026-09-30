"use strict";

// 上游 pi 包漏声明的依赖：dist 里 import 了，但 package.json 的 dependencies 和
// 随包分发的 npm-shrinkwrap.json 里都没有。npm 严格按 shrinkwrap 装，装出来的树
// 天生就缺这个包，`pi --version` 照样跑得通（没加载到那条 import），一进 rpc 模式
// 才 ERR_MODULE_NOT_FOUND 崩掉 —— 冒烟自检因此发现不了，只能在这里显式补装。
//
// 已知案例：@earendil-works/pi-coding-agent 0.85.0 的
// dist/experimental/server.js `import ... from "@earendil-works/pi-server"`，
// 而 pi-server 不在它的依赖表里（0.84.x 的 dist 还没这条 import）。
//
// 补装前会先确认 dist 里确实存在那条 import，所以对不需要它的版本是空操作，
// 上游哪天把依赖补全了这里也会自动歇菜，不会长期塞一个多余的包。

const fs = require("fs");
const path = require("path");

const INSTALL_TIMEOUT_MS = 120000;

const UNDECLARED_DEPS = Object.freeze([
  Object.freeze({
    name: "@earendil-works/pi-server",
    // 只要这个文件里 import 了该包，就必须补装
    probe: path.join("dist", "experimental", "server.js"),
  }),
]);

/** 该 pi 目录里能否解析到这个包 */
function hasPackage(piDir, name) {
  return fs.existsSync(path.join(piDir, "node_modules", name, "package.json"));
}

/** dist 里是否真的 import 了这个包（避免给用不上它的版本硬塞依赖） */
function distImports(piDir, entry) {
  let source;
  try {
    source = fs.readFileSync(path.join(piDir, entry.probe), "utf8");
  } catch {
    return false;
  }
  return source.includes(`"${entry.name}"`) || source.includes(`"${entry.name}/`);
}

/** 列出该 pi 目录里「dist 用到了但没装上」的包 */
function missingUndeclaredDeps(piDir, deps = UNDECLARED_DEPS) {
  if (typeof piDir !== "string" || !piDir) return [];
  if (deps === UNDECLARED_DEPS && readVersion(piDir) !== "0.85.0") return [];
  return deps.filter((entry) => distImports(piDir, entry) && !hasPackage(piDir, entry.name));
}

function readVersion(piDir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(piDir, "package.json"), "utf8")).version || null;
  } catch {
    return null;
  }
}

/** 装到临时目录再整包拷进去：直接在 piDir 里 npm install 会让 npm 按 shrinkwrap
 *  重排整棵树（可能顺手删掉已打好的补丁文件），风险远大于收益。 */
function installInto(piDir, entry, { nodeExe, npmCli, env, version, spawnSync }) {
  const scratch = path.join(path.dirname(piDir), `.pi-deps-${process.pid}`);
  fs.rmSync(scratch, { recursive: true, force: true });
  fs.mkdirSync(scratch, { recursive: true });
  try {
    fs.writeFileSync(
      path.join(scratch, "package.json"),
      JSON.stringify({ name: "pi-missing-deps", private: true }, null, 2)
    );
    // pi 的各个子包版本号是同步发布的，优先跟 pi 本体对齐；该版本不存在再退回 latest
    const specs = [version ? `${entry.name}@${version}` : null, `${entry.name}@latest`].filter(Boolean);
    let installed = false;
    for (const spec of specs) {
      const r = spawnSync(nodeExe, [npmCli, "install", spec, "--omit=dev", "--no-audit", "--no-fund"], {
        cwd: scratch,
        env,
        stdio: "pipe",
        timeout: INSTALL_TIMEOUT_MS,
        windowsHide: true,
      });
      if (!r.error && r.status === 0) {
        installed = true;
        break;
      }
    }
    if (!installed) return { ok: false, reason: "install-failed" };

    const src = path.join(scratch, "node_modules", entry.name);
    if (!fs.existsSync(path.join(src, "package.json"))) return { ok: false, reason: "install-empty" };
    const dest = path.join(piDir, "node_modules", entry.name);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.rmSync(dest, { recursive: true, force: true });
    fs.cpSync(src, dest, { recursive: true, verbatimSymlinks: true });
    return { ok: true, applied: true };
  } catch (error) {
    return { ok: false, reason: `copy-failed: ${error.message}` };
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

/**
 * 补齐 piDir 里漏装的依赖；已经齐了就是空操作（不联网）。
 * 只有真的缺包时才会去 npm 拉取，装不上不抛异常——由调用方决定要不要提示。
 */
function ensureUndeclaredDeps(piDir, options = {}) {
  if (typeof piDir !== "string" || !piDir) return { ok: false, reason: "bad dir", installed: [] };
  const missing = missingUndeclaredDeps(piDir, options.deps || UNDECLARED_DEPS);
  if (!missing.length) return { ok: true, installed: [] };

  const { nodeExe, npmCli, env = process.env, spawnSync = require("child_process").spawnSync } = options;
  if (!nodeExe || !npmCli) return { ok: false, reason: "no npm", installed: [] };
  const version = options.version || readVersion(piDir);

  const installed = [];
  const failures = [];
  for (const entry of missing) {
    const r = installInto(piDir, entry, { nodeExe, npmCli, env, version, spawnSync });
    if (r.ok) installed.push(entry.name);
    else failures.push(`${entry.name}: ${r.reason}`);
  }
  return failures.length
    ? { ok: false, reason: failures.join("; "), installed }
    : { ok: true, installed };
}

module.exports = { UNDECLARED_DEPS, missingUndeclaredDeps, ensureUndeclaredDeps };
