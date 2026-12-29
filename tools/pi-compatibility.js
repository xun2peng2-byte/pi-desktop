"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { applyPiRuntimePatches } = require("./pi-runtime-patches");

const SUPPORTED_PI_VERSION = "1.9.0";
const COMPATIBILITY_SCHEMA = 1;

function nodeVersionSupported(version) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(version));
  return !!match && (Number(match[1]) > 22 || (Number(match[1]) === 22 && Number(match[2]) >= 19));
}

function compatibilityStatus(piDir) {
  try {
    const version = JSON.parse(fs.readFileSync(path.join(piDir, "package.json"), "utf8")).version;
    const check = JSON.parse(fs.readFileSync(path.join(piDir, ".desktop-compatibility.json"), "utf8"));
    return { ...check, verified: check.schema === COMPATIBILITY_SCHEMA && check.version === version && version === SUPPORTED_PI_VERSION };
  } catch {
    return { verified: false, supportedVersion: SUPPORTED_PI_VERSION };
  }
}

function validatePiRuntime(piDir, nodeExe, { spawn = spawnSync, writeStamp = true } = {}) {
  const version = JSON.parse(fs.readFileSync(path.join(piDir, "package.json"), "utf8")).version;
  if (version !== SUPPORTED_PI_VERSION) throw new Error(`Pi ${version} 尚未通过本产品验收，仅允许 ${SUPPORTED_PI_VERSION}`);
  const patches = applyPiRuntimePatches(piDir);
  const failed = patches.filter((item) => !item.ok);
  if (failed.length) throw new Error(`必要 Pi 补丁失败：${failed.map((item) => `${item.name}: ${item.reason}`).join("；")}`);
  // A mutable candidate can run its persistence probe beside the staging
  // directory. Portable Node may not have write access to the host TEMP.
  const scratch = process.env.PI_TEST_ROOT || (writeStamp ? path.dirname(piDir) : os.tmpdir());
  const temp = fs.mkdtempSync(path.join(scratch, "pi-candidate-"));
  try {
    // 候选自检不继承个人凭据、项目配置或已保存 MCP 服务。
    const allowed = new Set(["PATH", "PATHEXT", "SYSTEMROOT", "WINDIR", "COMSPEC", "TMP", "TEMP", "NODE_COMPILE_CACHE", "PI_TEST_ROOT", "PI_TEST_ARTIFACT_DIR"]);
    const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => allowed.has(key.toUpperCase()))),
      HOME: temp, USERPROFILE: temp, TMP: temp, TEMP: temp, TMPDIR: temp,
      XDG_CONFIG_HOME: path.join(temp, "config"), CODEX_HOME: path.join(temp, "codex"),
      PI_CODING_AGENT_DIR: path.join(temp, "agent"), PI_CODING_AGENT_SESSION_DIR: path.join(temp, "sessions"),
      PI_SKIP_VERSION_CHECK: "1", PI_OFFLINE: "1" };
    const result = spawn(nodeExe, [path.join(__dirname, "pi-candidate-check.mjs"), piDir, temp], {
      cwd: temp, env, encoding: "utf8", timeout: 30000, windowsHide: true, maxBuffer: 1024 * 1024,
    });
    if (result.error || result.status !== 0) throw new Error(`Pi 候选自检失败：${result.error?.message || result.stderr || result.stdout}`);
    const evidence = JSON.parse(result.stdout.trim());
    const check = { schema: COMPATIBILITY_SCHEMA, version, supportedVersion: SUPPORTED_PI_VERSION, node: evidence.node,
      checkedAt: new Date().toISOString(), evidence, patches };
    if (writeStamp) fs.writeFileSync(path.join(piDir, ".desktop-compatibility.json"), JSON.stringify(check, null, 2));
    return check;
  } finally { fs.rmSync(temp, { recursive: true, force: true }); }
}

module.exports = { COMPATIBILITY_SCHEMA, SUPPORTED_PI_VERSION, compatibilityStatus, nodeVersionSupported, validatePiRuntime };
