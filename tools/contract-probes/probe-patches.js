"use strict";

// 契约探针：vendor 补丁状态检查（pi-desktop 对 vendor/pi 的全部幂等改写）。
// 离线运行：node tools/contract-probes/probe-patches.js
// 失败即退出码 1：pi 更新后补丁未应用 / 源码格式漂移都会在这里暴露。

const fs = require("fs");
const path = require("path");
const { applyPiRuntimePatches } = require("../pi-runtime-patches");

const PI_DIR = path.join(__dirname, "..", "..", "vendor", "pi");

let failed = 0;
for (const result of applyPiRuntimePatches(PI_DIR)) {
  if (result.ok && result.applied === false) {
    console.log(`ok - ${result.name}`);
  } else {
    failed += 1;
    console.error(`FAIL - ${result.name}: ${JSON.stringify(result)}`);
  }
}

if (failed) {
  console.error(`\n${failed} 个补丁未就绪：检查 pi 是否刚更新（重启应用会自动重打）或源码格式漂移。`);
  process.exit(1);
}
console.log("全部补丁已就绪");
