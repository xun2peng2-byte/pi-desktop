"use strict";

const { createHash } = require("node:crypto");
const os = require("node:os");
const { CODEX } = require("./chat-kernels");
const { CodexServer, resolveCodexBinary, codexError } = require("./codex-server");
const { CodexHost } = require("./codex-host");

const emailOf = account => String(account?.email || "").trim().toLowerCase();

function accountKey(account) {
  const email = emailOf(account);
  if (account?.type !== "chatgpt" || !email) return null;
  return createHash("sha256").update(JSON.stringify([email, account.workspaceName || ""])).digest("hex");
}

function codexModel(row) {
  const id = row?.model || row?.id;
  if (!id || typeof id !== "string" || row.hidden) return null;
  const levels = [...new Set((row.supportedReasoningEfforts || []).map(item => item.reasoningEffort || item)
    .filter(level => typeof level === "string").map(level => level === "none" ? "off" : level))];
  const tiers = (row.serviceTiers || []).map(tier => tier.id || tier);
  const fastTier = tiers.includes("priority") ? "priority" :
    tiers.includes("fast") || row.additionalSpeedTiers?.includes("fast") ? "fast" : null;
  const input = (row.inputModalities || []).filter(value => ["text", "image"].includes(value));
  return {
    provider: CODEX, api: CODEX, id, name: row.displayName || id, isDefault: row.isDefault === true,
    input: input.length ? input : ["text"], reasoning: levels.some(level => level !== "off"),
    levels: levels.length ? levels : ["off"], defaultEffort: row.defaultReasoningEffort, fastTier,
  };
}

async function readModels(server) {
  const models = new Map();
  let cursor;
  const seen = new Set();
  do {
    const page = await server.request("model/list", { modelProvider: "openai", limit: 100, cursor }, 15000);
    for (const row of page?.data || []) {
      const model = codexModel(row);
      if (model) models.set(model.id, model);
    }
    if (!page?.nextCursor || seen.has(page.nextCursor)) break;
    cursor = page.nextCursor;
    seen.add(cursor);
  } while (seen.size < 20);
  if (!models.size) throw new Error("Codex 没有返回可用的订阅模型，请检查登录状态或更新 CLI。");
  return [...models.values()].sort((a, b) => Number(b.isDefault) - Number(a.isDefault));
}

function createCodexKernel({
  getEnv, getCwd, openExternal, chatGPTAccount, configStore, version, resolveBinary = resolveCodexBinary,
  createServer = options => new CodexServer(options),
}) {
  let cache = null;
  let inflight = null;
  let loginJob = null;
  const host = new CodexHost(() => createServer({
    binary: resolveBinary(), cwd: getCwd?.() || os.tmpdir(), env: getEnv?.(), version,
  }));

  function subscription() {
    try { return chatGPTAccount?.subscription() || null; } catch { return null; }
  }

  const serverFor = cwd => host.client(!cwd);

  // Keep grants on this desktop. Importing or copying a transcript must not
  // grant access, even if the copy still refers to the same native thread.
  function permissionKey(session) {
    return createHash("sha256").update(JSON.stringify([
      session.accountKey, session.cwd, session.file, session.id,
    ])).digest("hex");
  }

  function readPermission(session) {
    return configStore?.load().codexPermissions?.[permissionKey(session)];
  }

  function savePermission(session, mode) {
    const key = permissionKey(session);
    configStore.update(config => {
      if (mode === "workspace-write") delete config.codexPermissions?.[key];
      else (config.codexPermissions ??= {})[key] = mode;
    });
  }

  function snapshot() {
    const pi = cache?.connected ? subscription() : null;
    const sameAccount = !!(cache?.connected && emailOf(pi) && emailOf(pi) === cache.email);
    const catalog = sameAccount ? new Map(pi.models.map(model => [model.id, model])) : null;
    return {
      installed: cache?.installed, connected: !!cache?.connected, sameAccount,
      fastMode: sameAccount ? pi.fast === true : cache?.fastMode === true,
      version: cache?.version, error: cache?.error,
      models: (cache?.models || []).map(model => {
        const row = catalog?.get(model.id);
        return { ...model, ...(row?.contextWindow ? { contextWindow: row.contextWindow } : {}) };
      }),
    };
  }

  async function inspect(server) {
    const { account } = await server.request("account/read", { refreshToken: false }, 10000);
    const key = accountKey(account);
    const [models, fastMode] = key ? await Promise.all([
      readModels(server),
      server.request("config/read", { includeLayers: false }, 5000)
        .then(({ config }) => ["priority", "fast"].includes(config?.service_tier ?? config?.serviceTier))
        .catch(() => false),
    ]) : [[], false];
    cache = {
      installed: true, connected: !!key, version: server.agentVersion, models, fastMode,
      key, email: emailOf(account), at: Date.now(),
      error: key ? null : account?.type === "apiKey"
        ? "Codex 当前使用 API Key，请在 Codex 中使用 ChatGPT 登录。"
        : "请在订阅账号中使用 ChatGPT 登录 Codex。",
    };
    return snapshot();
  }

  async function probe() {
    if (!resolveBinary()) {
      cache = { installed: false, at: Date.now(), error: "未找到 Codex CLI。" };
      return snapshot();
    }
    const server = serverFor();
    try {
      await server.start();
      return await inspect(server);
    } catch (error) {
      cache = { installed: true, at: Date.now(), error: codexError(error.message) };
      return snapshot();
    } finally {
      server.stop();
    }
  }

  function status({ refresh = false } = {}) {
    if (inflight) return inflight;
    if (!refresh && cache && Date.now() - cache.at < (cache.connected ? 60000 : 10000)) return Promise.resolve(snapshot());
    inflight = probe().finally(() => { inflight = null; });
    return inflight;
  }

  // The OAuth callback, code exchange and credential store belong to the CLI.
  // Only the main process sees the one-time authorization URL.
  async function login() {
    if (loginJob) throw new Error("已有 Codex 登录正在进行。");
    const server = serverFor();
    const controller = new AbortController();
    const job = { server, controller };
    loginJob = job;
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(300000)]);
    let completed;
    const done = new Promise(resolve => { completed = resolve; });
    const cancel = () => completed({ cancelled: true });
    signal.addEventListener("abort", cancel, { once: true });
    server.on("exit", () => completed({ success: false }));
    server.on("notification", (method, params) => {
      if (method === "account/login/completed" && params.loginId === job.loginId) completed(params);
    });
    try {
      if (inflight) await inflight;
      signal.throwIfAborted();
      await server.start();
      const { authUrl, loginId } = await server.request("account/login/start", { type: "chatgpt" });
      job.loginId = loginId;
      signal.throwIfAborted();
      if (!loginId || new URL(authUrl).origin !== "https://auth.openai.com") throw new Error("Codex 返回了无效的登录地址。");
      await openExternal(authUrl);
      const result = await done;
      if (!result.success) throw new Error("Codex 授权未完成，请重试。");
      job.loginId = null;
      const account = await inspect(server);
      if (!account.connected) throw new Error(account.error);
      return account;
    } catch (error) {
      if (job.loginId) await server.request("account/login/cancel", { loginId: job.loginId }, 1500).catch(() => {});
      if (controller.signal.aborted) throw new Error("已取消 Codex 登录。");
      if (signal.aborted) throw new Error("Codex 登录超时，请重试。");
      throw new Error(codexError(error.message).includes("https://") ? "无法打开 Codex 登录页。" : codexError(error.message));
    } finally {
      signal.removeEventListener("abort", cancel);
      server.stop();
      loginJob = null;
    }
  }

  function cancelLogin() {
    loginJob?.controller.abort();
    return { cancelled: !!loginJob };
  }

  // Verify the live CLI identity before sending. Never switch users (or fall
  // through to an API key) just because an external login changed on disk.
  async function verify(server, expectedKey) {
    const { account } = await server.request("account/read", { refreshToken: false }, 10000);
    const key = accountKey(account);
    if (!key || key !== expectedKey || key !== cache?.key) {
      cache = null;
      throw new Error("Codex 登录已失效或账号已更换，请刷新订阅账号后新建会话。");
    }
    const pi = subscription();
    return { linked: !!pi && emailOf(pi) === emailOf(account), fast: !!pi?.fast };
  }

  function dispose() {
    cancelLogin();
    loginJob?.server.stop();
    host.dispose();
  }

  return { snapshot, status, login, cancelLogin, serverFor, verify, dispose, readPermission, savePermission, accountKey: () => cache?.key };
}

module.exports = { createCodexKernel, codexModel, accountKey };
