"use strict";

const { RESULT_PREFIX } = require("../src/main/pi-maintenance-runner");
const runtime = require("./pi-runtime");

async function execute(operation) {
  if (operation === "latest-version") return runtime.latestVersion();
  if (operation === "install") return runtime.installOrUpdatePi();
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
