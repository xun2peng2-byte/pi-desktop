"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

function runtimeRootForInstallation(userDataPath, appRoot, platform = process.platform) {
  const resolvedRoot = path.resolve(appRoot);
  const identity = platform === "win32" ? resolvedRoot.toLowerCase() : resolvedRoot;
  const installationId = crypto.createHash("sha256").update(identity).digest("hex").slice(0, 16);
  return path.join(userDataPath, "runtimes", installationId);
}

// runtime/ 会随完整应用更新替换；vendor/ 仅兼容旧安装与开发仓库。
function bundledRuntimeDir(appRoot, name) {
  const updated = path.join(appRoot, "runtime", name);
  return fs.existsSync(updated) ? updated : path.join(appRoot, "vendor", name);
}

module.exports = { bundledRuntimeDir, runtimeRootForInstallation };
