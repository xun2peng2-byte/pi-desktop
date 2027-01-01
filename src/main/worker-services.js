"use strict";

const path = require("node:path");
const { PiRpcClient } = require("./rpc-client");
const { AntigravityAcpAdapter } = require("./antigravity-acp-client");
const { errorText } = require("./error-text");
const { PiWorkerManager } = require("./pi-worker-manager");

function createWorkerServices({ app, ipcMain, configStore, resolvePiCli, codexKernel, antigravityAcp, systemProxy, getRpcEnvironment, channelManager, emptyProjectCwd, sendToRenderer, getWorktrees, smokeLog, silentTest = false }) {
  const piWorkerManager = new PiWorkerManager({
    configStore,
    resolvePiCli,
    createClient: (kernel, { verifier } = {}) => {
      const sessionsRoot = path.join(app.getPath("userData"), "worker-sessions");
      const isFullAccess = () => !verifier && configStore.getFullAccess();
      if (kernel === "codex") return new (require("./codex-adapter").CodexAdapter)({ sessionsRoot, codexKernel, isFullAccess });
      if (kernel === "antigravity-acp") return new AntigravityAcpAdapter({
        sessionsRoot,
        binaryPath: antigravityAcp.resolveBinary(),
        permissionMode: verifier ? "plan" : "default",
        isFullAccess,
        acpHost: antigravityAcp.host || null,
        antigravityAcp,
        lazyOpen: false,
      });
      return new PiRpcClient();
    },
    getNativeModels: () => [...(codexKernel.snapshot().models || []), ...(antigravityAcp.cachedModels() || [])],
    refreshNativeModels: async provider => {
      if (silentTest) return;
      const probes = [];
      if (!provider || provider === "codex-app-server") probes.push(codexKernel.status());
      if ((!provider || provider === "antigravity-acp") && antigravityAcp.canBootstrap())
        probes.push(antigravityAcp.warmStatus());
      await Promise.allSettled(probes);
    },
    getExternalEnvironment: () => systemProxy.environment(),
    getRpcEnvironment,
    getDefaultCwd: () => channelManager.getCurrentCwd() || emptyProjectCwd,
    getPiModels: () => channelManager.listPiModels(),
    getParentModel: file => channelManager.pool.get(file)?.settings?.model,
    worktreeService: {
      create: (opts) => {
        const worktreeServiceRef = getWorktrees();
        if (!worktreeServiceRef) throw new Error("Git Worktree 服务尚未初始化");
        return worktreeServiceRef.create(opts);
      },
    },
    sendToRenderer,
  });
  const wrapPiWorkerIpc = (fn) => async (_event, payload) => {
    try {
      return await fn(payload || {});
    } catch (error) {
      return { ok: false, error: errorText(error) };
    }
  };
  ipcMain.handle("piWorker:status", wrapPiWorkerIpc(() => piWorkerManager.getStatus()));
  ipcMain.handle("piWorker:models", wrapPiWorkerIpc(async ({ refresh }) => {
    if (refresh === true) await piWorkerManager.refreshNativeModels();
    return { ok: true, models: piWorkerManager.listAvailableModels() };
  }));
  ipcMain.handle("piWorker:configure", wrapPiWorkerIpc(async (patch) => {
    const before = piWorkerManager.readSettings();
    const status = piWorkerManager.configure(patch);
    const changedAttach = before.enabled !== status.enabled
      || (status.enabled && (before.provider !== status.provider || before.modelId !== status.modelId || before.thinkingLevel !== status.thinkingLevel || before.worktreeDefault !== status.worktreeDefault));
    if (changedAttach) {
      channelManager.invalidateAllBundles();
      await channelManager.syncAntigravityOrchestration().catch((err) => {
        smokeLog(`sync antigravity orchestration failed: ${errorText(err)}`);
      });
      if (status.enabled) {
        const active = channelManager.activeChannel();
        if (active && active.backend === "antigravity-acp") {
          piWorkerManager.prewarm(active.cwd).catch(() => {});
        }
      }
    }
    return status;
  }));
  ipcMain.handle("piWorker:list", wrapPiWorkerIpc(() => ({ ok: true, workers: piWorkerManager.listWorkers() })));
  ipcMain.handle("piWorker:get", wrapPiWorkerIpc(({ workerId }) => {
    const found = piWorkerManager.getWorker(workerId, { includeMessages: true });
    if (!found) return { ok: false, error: `未找到 Worker：${workerId}` };
    return { ok: true, ...found };
  }));
  ipcMain.handle("piWorker:abort", wrapPiWorkerIpc(async ({ workerId, remove }) => {
    const worker = await piWorkerManager.abortWorker(workerId, { remove: remove === true });
    return { ok: true, worker };
  }));
  return { piWorkerManager, wrapPiWorkerIpc };
}

module.exports = { createWorkerServices };
