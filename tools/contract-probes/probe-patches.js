"use strict";

// 契约探针：vendor 补丁状态检查（pi-desktop 对 vendor/pi 的全部幂等改写）。
// 离线运行：node tools/contract-probes/probe-patches.js
// 失败即退出码 1：pi 更新后补丁未应用 / 源码格式漂移都会在这里暴露。

const fs = require("fs");
const path = require("path");
const { applySessionPersistPatch } = require("../pi-session-persist-patch");
const { applyReasoningPatch } = require("../pi-ai-reasoning-patch");
const { applyAbortCompactionPatch } = require("../pi-abort-compaction-patch");
const { applyCodexCompactionPatch } = require("../pi-codex-compaction-patch");

const PI_DIR = path.join(__dirname, "..", "..", "vendor", "pi");

const CHECKS = [
  {
    name: "发送即落盘（session-manager._persist）",
    run: () => applySessionPersistPatch(PI_DIR),
  },
  {
    name: "reasoning_content 跨轮剥离（pi-ai openai-completions）",
    run: () => applyReasoningPatch(PI_DIR),
  },
  {
    name: "abort_compaction RPC 命令（rpc-mode）",
    run: () => applyAbortCompactionPatch(PI_DIR),
  },
  {
    name: "Codex 远程压缩路由（runner/session/agent）",
    run: () => applyCodexCompactionPatch(PI_DIR),
  },
];

let failed = 0;
for (const check of CHECKS) {
  const result = check.run();
  if (result.ok && result.applied === false) {
    console.log(`ok - ${check.name}`);
  } else {
    failed += 1;
    console.error(`FAIL - ${check.name}: ${JSON.stringify(result)}`);
  }
}

if (failed) {
  console.error(`\n${failed} 个补丁未就绪：检查 pi 是否刚更新（重启应用会自动重打）或源码格式漂移。`);
  process.exit(1);
}
console.log("全部补丁已就绪");
