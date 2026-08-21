"use strict";

const { buildPycharmPlugin } = require("./pack");

try {
  const artifact = buildPycharmPlugin();
  process.stdout.write(`[pycharm-plugin] 已生成 ${artifact}\n`);
} catch (error) {
  process.stderr.write(`[pycharm-plugin] ${error.message || error}\n`);
  process.exitCode = 1;
}
