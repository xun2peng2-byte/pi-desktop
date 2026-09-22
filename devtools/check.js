"use strict";

// Invoked only inside runIsolatedTest. No user/model supplied commands or args.
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { bundleRenderer } = require("../tools/renderer-bundle");
const { removeDevelopmentPublisher, removeDevelopmentWorkbench } = require("../tools/pack");
const { verifyNoWorkbench } = require("../tools/package-prune");

const root = path.resolve(__dirname, "..");
const artifacts = process.env.PI_TEST_ARTIFACT_DIR;
if (!artifacts || !process.env.PI_TEST_ROOT) throw new Error("此入口必须由隔离测试执行器调用");
const step = process.argv[2];
let args;
if (step === "lint") args = ["node_modules/eslint/bin/eslint.js", "src/**/*.js", "tools/**/*.js", "devtools/**/*.js", "test/*.test.js", "eslint.config.js"];
else if (step === "test") args = ["--test", ...fs.readdirSync(path.join(root, "test")).filter((f) => f.endsWith(".test.js")).map((f) => `test/${f}`)];
else if (step === "build") {
  const stage = path.join(artifacts, "renderer-build");
  fs.mkdirSync(stage, { recursive: true });
  fs.cpSync(path.join(root, "src"), path.join(stage, "src"), { recursive: true });
  for (const file of ["release-notes.js", "package.json"]) fs.copyFileSync(path.join(root, file), path.join(stage, file));
  removeDevelopmentPublisher(stage);
  removeDevelopmentWorkbench(stage);
  const result = bundleRenderer({ appDir: stage });
  verifyNoWorkbench(stage);
  console.log(`生产渲染层构建通过：${JSON.stringify(result)}\n产物：${stage}`);
} else if (step === "pack") {
  args = ["tools/pack.js", "--zip"];
  process.env.PI_DESKTOP_RELEASE_DIR = path.join(artifacts, "release");
} else throw new Error("未知检查步骤");
if (args) {
  const result = spawnSync(process.execPath, args, { cwd: root, stdio: "inherit", env: process.env, windowsHide: true });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}
