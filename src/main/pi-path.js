// Resolves the pi CLI entry script (dist/cli.js) so we can spawn it with
// `node cli.js --mode rpc`. Avoids shell/.cmd quoting issues on Windows.
//
// 只使用打包内容：vendor/pi 内置副本（PI_CLI_PATH 为开发显式指定）。
// 刻意不回退用户全局安装的 pi——其运行时要求与本应用打包的 Node 不一定匹配
// （新版 pi 要求 Node >= 22，用户系统 Node 版本不可控）。
"use strict";

const fs = require("fs");
const path = require("path");
const { bundledRuntimeDir } = require("./runtime-root");

function resolvePiCli() {
  if (process.env.PI_CLI_PATH && fs.existsSync(process.env.PI_CLI_PATH)) {
    return process.env.PI_CLI_PATH;
  }

  const roots = [
    process.env.PI_DESKTOP_RUNTIME_ROOT,
    process.env.PI_DESKTOP_BUNDLED_ROOT,
    path.join(__dirname, "..", ".."),
  ].filter(Boolean);
  for (const root of roots) {
    const vendored = path.join(bundledRuntimeDir(root, "pi"), "dist", "cli.js");
    try {
      if (fs.existsSync(vendored)) return vendored;
    } catch {
      // Try the next runtime root.
    }
  }
  return null;
}

function piPackageRoot(cli = resolvePiCli()) {
  if (!cli) return null;
  let dir = path.dirname(cli);
  while (dir !== path.dirname(dir)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
      if (pkg.name === "@earendil-works/pi-coding-agent") return dir;
    } catch { /* Walk from the CLI to its package, never to the user's global npm. */ }
    dir = path.dirname(dir);
  }
  return null;
}

function resolvePiSdk(cli) {
  const root = piPackageRoot(cli);
  if (!root) throw new Error("找不到 Pi SDK 包根");
  const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  return path.join(root, pkg.exports?.["."]?.import || pkg.main || "dist/index.js");
}

module.exports = { resolvePiCli, resolvePiSdk, piPackageRoot };
