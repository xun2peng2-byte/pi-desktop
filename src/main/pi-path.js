// Resolves the pi CLI entry script (dist/cli.js) so we can spawn it with
// `node cli.js --mode rpc`. Avoids shell/.cmd quoting issues on Windows.
"use strict";

const { execSync } = require("child_process");
const fs = require("fs");
const path = require("path");

function resolvePiCli() {
  if (process.env.PI_CLI_PATH && fs.existsSync(process.env.PI_CLI_PATH)) {
    return process.env.PI_CLI_PATH;
  }

  const candidates = [];

  // 打包后的绿色版：resources/app/vendor/pi 内置副本（用户机器上可能没有 Node/npm）
  candidates.push(path.join(__dirname, "..", "..", "vendor", "pi", "dist", "cli.js"));

  // Global npm root (most common: pi installed via `npm i -g`)
  try {
    const root = execSync("npm root -g", { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    if (root) {
      candidates.push(path.join(root, "@earendil-works", "pi-coding-agent", "dist", "cli.js"));
    }
  } catch {
    // ignore
  }

  // Local dependency of this app (if the user installed pi-coding-agent locally)
  candidates.push(
    path.join(__dirname, "..", "..", "node_modules", "@earendil-works", "pi-coding-agent", "dist", "cli.js")
  );

  // Walk up from the `pi` shim on PATH
  try {
    const where = process.platform === "win32" ? "where" : "which";
    const shim = execSync(`${where} pi`, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean)[0];
    if (shim) {
      candidates.push(
        path.join(path.dirname(shim), "node_modules", "@earendil-works", "pi-coding-agent", "dist", "cli.js")
      );
    }
  } catch {
    // ignore
  }

  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch {
      // ignore
    }
  }
  return null;
}

module.exports = { resolvePiCli };
