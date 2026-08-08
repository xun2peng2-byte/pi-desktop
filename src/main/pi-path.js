// Resolves the pi CLI entry script (dist/cli.js) so we can spawn it with
// `node cli.js --mode rpc`. Avoids shell/.cmd quoting issues on Windows.
//
// 只使用打包内容：vendor/pi 内置副本（PI_CLI_PATH 为开发显式指定）。
// 刻意不回退用户全局安装的 pi——其运行时要求与本应用打包的 Node 不一定匹配
// （新版 pi 要求 Node >= 22，用户系统 Node 版本不可控）。
"use strict";

const fs = require("fs");
const path = require("path");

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
    const vendored = path.join(root, "vendor", "pi", "dist", "cli.js");
    try {
      if (fs.existsSync(vendored)) return vendored;
    } catch {
      // Try the next runtime root.
    }
  }
  return null;
}

module.exports = { resolvePiCli };
