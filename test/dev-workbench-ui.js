"use strict";

const path = require("node:path");
const { runIsolatedTest } = require("../src/main/extensions/test-runner-core");

async function main() {
  if (!process.env.PI_TEST_ROOT) throw new Error("必须通过 test_run 执行");
  for (const workbench of [false, true]) {
    const result = await runIsolatedTest({ cwd: path.resolve(__dirname, ".."), ui: true, workbench,
      tempBase: process.env.PI_TEST_ARTIFACT_DIR,
      command: `node test/cdp-dev-workbench-check.js${workbench ? " --workbench" : ""}`, timeoutMs: 120000 });
    console.log(JSON.stringify(result));
    if (result.exitCode !== 0 || result.timedOut || result.cancelled) throw new Error("开发工作台 UI 验证失败");
  }
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
