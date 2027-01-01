"use strict";

// Only these subscription identities may opt into a native runtime. In particular,
// an API provider named "openai" or a model containing "gemini" stays with Pi.
const CODEX = "codex-app-server";
const GOOGLE = "antigravity-acp";
const CHATGPT = "pi-chatgpt";
const ULTRA = "google-ai-ultra";
const MODES = ["auto", "pi", "codex", GOOGLE];

function providerBackend(provider) {
  if (provider === CODEX) return "codex";
  if (provider === GOOGLE) return GOOGLE;
  return "pi";
}

function normalizeKernelMode(mode) {
  return MODES.includes(mode) ? mode : "auto";
}

function createKernelRouter({ codexKernel, antigravityAcp, getKernelMode, getLastSelectedModel, getChatGPTModels }) {
  const mode = () => normalizeKernelMode(getKernelMode?.());
  const codex = () => codexKernel?.snapshot() || { connected: false, models: [] };
  const googleModels = () => antigravityAcp?.cachedModels?.() || [];
  let initialNative = null;

  function preferred() {
    const explicit = getLastSelectedModel();
    if (explicit || mode() !== "auto") return explicit;
    // A user may have logged into a subscription before picking any model.
    try {
      const initial = getChatGPTModels?.()?.[0];
      if (initial) return { provider: CHATGPT, modelId: initial.id };
    } catch { /* An unavailable Pi account does not prevent a CLI-only login. */ }
    if (initialNative) {
      const models = initialNative.provider === CODEX ? codex().models : googleModels();
      if (models.some(model => model.id === initialNative.modelId)) return initialNative;
    }
    return null;
  }

  async function prepare(selection = preferred(), targetMode = mode()) {
    const provider = selection?.provider;
    if (!provider && targetMode === "auto") {
      // An existing CLI login can be the only subscription on a fresh install.
      // Probe only when the user has never chosen a model. A saved API model
      // or fixed kernel always takes precedence, even if its name matches.
      await codexKernel?.status();
      const native = codex();
      if (native.connected && native.models.length) {
        const model = native.models.find(m => m.isDefault) || native.models[0];
        initialNative = { provider: CODEX, modelId: model.id };
      } else {
        if (!googleModels().length && antigravityAcp?.canBootstrap?.()) await antigravityAcp.warmStatus?.();
        const models = googleModels();
        const model = models.find(m => m.isDefault) || models[0];
        initialNative = model ? { provider: GOOGLE, modelId: model.id } : null;
      }
      return;
    }
    if (provider === CODEX || (provider === CHATGPT && targetMode === "auto")) {
      const status = codex();
      if (!status.connected || (selection?.modelId && !status.models.some(m => m.id === selection.modelId))) {
        await codexKernel?.status();
      }
    }
    if (provider === GOOGLE || (provider === ULTRA && targetMode === "auto")) {
      if (!googleModels().length) {
        if (provider === GOOGLE && antigravityAcp?.canBootstrap?.()) {
          // Preferred Antigravity ACP launches directly through the shared host;
          // avoid burning a throwaway status probe ahead of spawnChannel.
          return;
        }
        await antigravityAcp?.warmStatus?.();
      }
    }
  }

  function resolve(selection = preferred(), targetMode = mode()) {
    if (!selection) return null;
    const { provider, modelId } = selection;
    if (targetMode === "auto" && provider === CHATGPT) {
      const status = codex();
      if (status.connected && status.sameAccount && status.models.some(m => m.id === modelId)) {
        return { provider: CODEX, modelId };
      }
    }
    if (targetMode === "auto" && provider === ULTRA && googleModels().some(m => m.id === modelId)) {
      return { provider: GOOGLE, modelId };
    }
    return { provider, modelId };
  }

  function selectionError(actual) {
    const wanted = resolve();
    if (!wanted || ![CODEX, GOOGLE, CHATGPT, ULTRA].includes(wanted.provider)) return null;
    if (actual?.provider === wanted.provider && actual.id === wanted.modelId) return null;
    return "上次选择的订阅模型 " + wanted.modelId + " 当前不可用。请检查官方登录或重新选择模型，消息尚未发送。";
  }

  function describe() {
    const { installed, connected, sameAccount, version, error } = codex();
    const googleSnap = antigravityAcp?.cachedSnapshot?.() || null;
    const googleConnected = googleSnap ? !!googleSnap.connected : googleModels().length > 0;
    const googleInstalled = googleSnap ? !!googleSnap.installed : (googleConnected || !!antigravityAcp?.canBootstrap?.());
    return {
      mode: mode(),
      codex: { installed, connected, sameAccount, version, error },
      google: {
        installed: googleInstalled,
        connected: googleConnected,
        error: googleSnap?.error || null,
      },
    };
  }

  return { mode, prepare, resolve, describe, codex, googleModels, selectionError };
}

module.exports = { CODEX, GOOGLE, CHATGPT, ULTRA, normalizeKernelMode, providerBackend, createKernelRouter };
