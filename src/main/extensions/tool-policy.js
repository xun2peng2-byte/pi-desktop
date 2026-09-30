"use strict";

const fs = require("node:fs");
const path = require("node:path");

function toolPolicy(name) {
  const dir = process.env.PI_CODING_AGENT_DIR || path.join(require("node:os").homedir(), ".pi", "agent");
  let settings = {};
  try { settings = JSON.parse(fs.readFileSync(path.join(dir, "settings.json"), "utf8")); }
  catch (error) { if (error.code !== "ENOENT") throw new Error("工具权限配置损坏，已阻止加载"); }
  const exposure = settings.desktopToolExposure?.[name];
  if (exposure && !["direct", "model-only", "codemode", "deferred", "hidden"].includes(exposure)) throw new Error(`工具 ${name} 暴露策略无效`);
  return exposure ? { exposure } : {};
}

module.exports = { toolPolicy };
