"use strict";

const { RESULT_PREFIX } = require("../src/main/pi-maintenance-runner");
const runtime = require("./pi-runtime");

async function execute(operation) {
  if (operation === "latest-version") return runtime.latestVersion();
  if (operation === "install") return runtime.installOrUpdatePi();
  if (operation === "prepare-startup") {
    const preparedNode = await require("./node-runtime").ensureNode({ restoreBundled: true });
    return runtime.ensureHealthyVendored({ useCachedCheck: true, preparedNode });
  }
  if (operation === "verify-bundle") {
    const root = require("path").join(__dirname, "..");
    const { bundledRuntimeDir } = require("../src/main/runtime-root");
    const fs = require("fs"), path = require("path"), os = require("os");
    const { runtimeSupplement, applyRuntimeSupplement } = require("./runtime-supplement");
    const pi = bundledRuntimeDir(root, "pi");
    if (!runtimeSupplement(root)) return require("./pi-compatibility").validatePiRuntime(pi, process.execPath, { writeStamp: false });
    try { return require("./pi-compatibility").validatePiRuntime(pi, process.execPath, { writeStamp: false }); }
    catch { /* 旧更新器可能漏掉依赖内部的 vendor；用受校验归档重建后再验证。 */ }
    const staging = fs.mkdtempSync(path.join(process.env.PI_TEST_ROOT || os.tmpdir(), "bundle-check-"));
    try {
      const candidate = path.join(staging, "pi");
      fs.cpSync(pi, candidate, { recursive: true, dereference: true });
      applyRuntimeSupplement(root, "pi", candidate);
      return require("./pi-compatibility").validatePiRuntime(candidate, process.execPath, { writeStamp: false });
    } finally { fs.rmSync(staging, { recursive: true, force: true }); }
  }
  if (operation === "ensure-and-update") {
    // 应用已启动后不能自愈替换正在使用的目录；启动器在开窗前负责修复。
    const health = { action: "none" };
    const update = await runtime.backgroundUpdate();
    return { health, update };
  }
  throw new Error(`不支持的 Pi 维护操作：${operation || "<empty>"}`);
}

execute(process.argv[2])
  .then((result) => {
    process.stdout.write(`${RESULT_PREFIX}${JSON.stringify({ ok: true, result })}\n`);
  })
  .catch((error) => {
    process.stdout.write(
      `${RESULT_PREFIX}${JSON.stringify({
        ok: false,
        error: String(error && error.message ? error.message : error),
      })}\n`
    );
    process.exitCode = 1;
  });
