"use strict";

const crypto = require("node:crypto");
const path = require("node:path");

function runtimeRootForInstallation(userDataPath, appRoot, platform = process.platform) {
  const resolvedRoot = path.resolve(appRoot);
  const identity = platform === "win32" ? resolvedRoot.toLowerCase() : resolvedRoot;
  const installationId = crypto.createHash("sha256").update(identity).digest("hex").slice(0, 16);
  return path.join(userDataPath, "runtimes", installationId);
}

module.exports = { runtimeRootForInstallation };
