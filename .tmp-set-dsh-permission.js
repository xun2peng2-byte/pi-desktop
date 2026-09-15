"use strict";

// 一次性脚本：把本机 pi-desktop 配置里 dsh 内核的权限档位写成 full-access。
// 默认只预演（dry-run），加 --apply 才落盘（先备份原文件）。
// 必须在应用停止时执行：主进程启动时只读一次配置，运行中会用内存配置覆盖文件。

const fs = require("fs");
const path = require("path");

const file = path.join(process.env.APPDATA, "pi-desktop", "pi-desktop-config.json");
const apply = process.argv.includes("--apply");

const raw = fs.readFileSync(file, "utf8");
const config = JSON.parse(raw);
const before = config.agentKernel;
console.log("config:", file);
console.log("before:", JSON.stringify(before));

if (!apply) {
  console.log("dry-run：未写入（加 --apply 生效）");
  process.exit(0);
}

if (!before || before.id !== "dsh") {
  throw new Error(`agentKernel.id 不是 dsh（实际 ${before && before.id}），拒绝改写`);
}

const backup = `${file}.bak-${Date.now()}`;
fs.copyFileSync(file, backup);
config.agentKernel = { ...before, permissionMode: "full-access" };
fs.writeFileSync(file, JSON.stringify(config, null, 2), "utf8");

const written = JSON.parse(fs.readFileSync(file, "utf8"));
console.log("after :", JSON.stringify(written.agentKernel));
console.log("backup:", backup);
