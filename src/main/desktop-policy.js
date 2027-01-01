"use strict";

const { GOOGLE } = require("./chat-kernels");
const { READ_ACTIONS } = require("./extensions/remote-pc-spec");

const MODES = {
  codex: ["read-only", "workspace-write", "danger-full-access"],
  [GOOGLE]: ["inherit", "default", "accept-edits", "auto", "plan"],
};

function settingRequest(command, backend) {
  const type = command.type;
  if (type === "set_plan_mode") {
    if (typeof command.enabled !== "boolean") throw new Error("计划模式参数无效");
    return { type, enabled: command.enabled };
  }
  if (type === "set_acp_swarm_mode") {
    if (backend && backend !== GOOGLE) throw new Error("仅 Google Antigravity (ACP) 会话支持蜂群模式");
    if (typeof command.enabled !== "boolean") throw new Error("蜂群模式参数无效");
    return { type, enabled: command.enabled };
  }
  const kernel = type === "set_codex_permission" ? "codex" : type === "set_acp_mode" ? GOOGLE : null;
  if (!kernel || (backend && kernel !== backend) || !MODES[kernel].includes(command.mode)) throw new Error("权限与会话内核不匹配");
  const mode = command.mode;
  if (["danger-full-access", "auto"].includes(mode) && command.confirmed !== true) throw new Error("需要确认提高会话权限");
  return { type, mode, confirmed: command.confirmed === true };
}

function desktopPolicy({ backend, mode, plan, fullAccess }) {
  const restricted = !!plan || mode === "plan" || (mode === "read-only" && fullAccess !== true);
  const full = fullAccess === true || (backend === "codex" ? mode === "danger-full-access" : backend === GOOGLE && mode === "auto");
  return {
    restricted, full,
    check(name, args) {
      if (restricted) {
        const safe = (["artifact", "draw_diagram"].includes(name) && args.action === "read") ||
          (name === "memory" && ["list", "search"].includes(args.action)) ||
          (name === "database" && ["list", "schema"].includes(args.action)) ||
          (name === "remote_pc" && READ_ACTIONS.includes(args.action)) ||
          ["ssh_list", "pi_worker_list_models"].includes(name);
        if (!safe) throw new Error("计划或只读模式禁止此桌面操作");
      }
      // These tools can act outside the native CLI's sandbox. Source-specific
      // permissions (including SSH and database write checks) still run afterwards.
      return !full && !restricted && (["browser", "ssh_transfer", "ssh_exec", "window_debug", "generate_image", "describe_image"].includes(name)
        || (name === "remote_pc" && ["send", "abort"].includes(args.action))
        || (name === "database" && !["list", "schema"].includes(args.action)) || /^pi_worker_(start|run|message)$/.test(name));
    },
  };
}

module.exports = { MODES, settingRequest, desktopPolicy };
