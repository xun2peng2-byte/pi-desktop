"use strict";

const { CodexAdapter } = require("./codex-adapter");
const { DshAcpAdapter } = require("./dsh-adapter");
const { capabilityError } = require("./agent-kernels");

function createAgentAdapter({ kernel, PiRpcClient, ...options }) {
  if (kernel.id === "codex") return new CodexAdapter(options);
  if (kernel.id === "dsh") return new DshAcpAdapter(options);
  return new PiRpcClient(options);
}

function requireCapability(client, capability) {
  if (client.capabilities && client.capabilities[capability] === false) {
    return Promise.reject(capabilityError(client.kernel || "agent", capability));
  }
  return null;
}

module.exports = { createAgentAdapter, requireCapability };
