"use strict";

const { CodexAdapter } = require("./codex-adapter");
const { DshAcpAdapter } = require("./dsh-adapter");

function createAgentAdapter({ kernel, PiRpcClient, ...options }) {
  if (kernel.id === "codex") return new CodexAdapter(options);
  if (kernel.id === "dsh") return new DshAcpAdapter(options);
  return new PiRpcClient(options);
}

module.exports = { createAgentAdapter };
