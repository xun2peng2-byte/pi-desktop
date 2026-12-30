"use strict";

const fs = require("node:fs");
const path = require("node:path");

// Pi RPC 的 confirm 请求只携带标题和正文。与发起授权的扩展共用标题，不自动回答其他对话框。
const APPROVAL_TITLES = Object.freeze({
  mcp: "MCP 工具调用授权",
  capture: "浏览器诊断数据授权",
  window: "允许调试项目窗口？",
});

function isToolApproval(event) {
  return event?.type === "extension_ui_request" && event.method === "confirm" && !!event.id &&
    Object.values(APPROVAL_TITLES).includes(event.title);
}

function toolPolicy(name) {
  const dir = process.env.PI_CODING_AGENT_DIR || path.join(require("node:os").homedir(), ".pi", "agent");
  let settings = {};
  try { settings = JSON.parse(fs.readFileSync(path.join(dir, "settings.json"), "utf8")); }
  catch (error) { if (error.code !== "ENOENT") throw new Error("工具权限配置损坏，已阻止加载"); }
  const exposure = settings.desktopToolExposure?.[name];
  if (exposure && !["direct", "model-only", "codemode", "deferred", "hidden"].includes(exposure)) throw new Error(`工具 ${name} 暴露策略无效`);
  return exposure ? { exposure } : {};
}

module.exports = { toolPolicy, APPROVAL_TITLES, isToolApproval };
