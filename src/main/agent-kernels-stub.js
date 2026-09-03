"use strict";

// Stub implementation for removed agent-kernels module
// Provides minimal interface to prevent runtime errors

const DEFAULT_KERNEL = { id: "pi", path: "", permissionMode: "workspace" };

function getAgentKernel(configStore) {
  const config = configStore.read();
  return config.agentKernel || DEFAULT_KERNEL;
}

function saveAgentKernel(configStore, kernel) {
  const config = configStore.read();
  config.agentKernel = kernel || DEFAULT_KERNEL;
  configStore.write(config);
}

function validateAgentKernel(kernel) {
  if (!kernel || typeof kernel !== "object") {
    return DEFAULT_KERNEL;
  }

  const id = kernel.id === "codex" ? "codex" : "pi";
  const path = typeof kernel.path === "string" ? kernel.path : "";
  const permissionMode = ["read-only", "workspace", "full-access"].includes(kernel.permissionMode)
    ? kernel.permissionMode
    : "workspace";

  return { id, path, permissionMode };
}

function getAgentKernelStatus() {
  return { available: ["pi"] };
}

module.exports = {
  getAgentKernel,
  saveAgentKernel,
  validateAgentKernel,
  getAgentKernelStatus,
};
