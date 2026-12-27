"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { setTimeout: delay } = require("node:timers/promises");
const { authorize, renew, revoke, RESOURCE } = require("./chatgpt-auth");

const PROVIDER = "pi-chatgpt";
const GPT_6_3_ASTRA_CONTEXT_WINDOW = 512_000;
const active = (data) => data.accounts.find(a => a.id === data.active && a.tokens);
const positive = n => Number.isSafeInteger(n) && n > 0;
const text = s => typeof s === "string" ? s.trim() : "";

function modelCatalog(payload) {
  if (!Array.isArray(payload?.models)) throw new Error("OpenAI 未返回订阅模型目录。");
  const models = new Map();
  for (const row of payload.models) {
    const id = text(row?.slug);
    if (row?.visibility !== "list" || !id || models.has(id)) continue;
    const tiers = Array.isArray(row.service_tiers) ? row.service_tiers.map(t => t?.id ?? t) : [];
    const fastTier = tiers.includes("priority") ? "priority" :
      tiers.includes("fast") || row.additional_speed_tiers?.includes?.("fast") ? "fast" : null;
    const levels = Array.isArray(row.supported_reasoning_levels)
      ? row.supported_reasoning_levels.map(item => text(item?.effort ?? item)).filter(Boolean) : [];
    const contextWindow = [row.context_window, row.max_context_window].find(positive);
    const maxTokens = [row.max_output_tokens, row.max_output_token_count].find(positive);
    const input = Array.isArray(row.input_modalities) ? row.input_modalities.filter(v => v === "text" || v === "image") : [];
    models.set(id, { id, name: text(row.display_name) || id, fastTier, levels, contextWindow, maxTokens, input });
  }
  if (!models.size) throw new Error("当前账号没有可用的订阅模型，请检查订阅或工作区权限。");
  return [...models.values()];
}

function toModel(row, known = {}) {
  const supported = row.levels || [];
  const levels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
  const thinkingLevelMap = supported.length ? Object.fromEntries(levels.map(k => {
    const value = k === "off" ? "none" : k;
    return [k, supported.includes(value) ? value : null];
  })) : known.thinkingLevelMap;
  return {
    type: "chat", provider: PROVIDER, id: row.id, name: row.name, baseUrl: RESOURCE, api: "openai-responses",
    contextWindow: row.id === "gpt-6.3-astra" ? GPT_6_3_ASTRA_CONTEXT_WINDOW : row.contextWindow || known.contextWindow || 128000,
    maxTokens: row.maxTokens || known.maxTokens || 16384,
    reasoning: supported.length ? supported.some(v => v !== "none") : known.reasoning ?? true,
    input: row.input?.length ? row.input : known.input || ["text"],
    cost: known.cost || { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    thinkingLevelMap, compat: { ...known.compat, supportsAdditionalTools: true, supportsToolSearch: false,
      supportsMidConvoEffort: false, supportsMaxOutputTokens: false, supportsMidConvoSystemMessages: true },
  };
}

// Pi RPC workers and the main process share rotating refresh tokens. Serialize
// changes under a short-lived, exclusive file lock and publish by atomic rename.
function createChatGPTStore(dir) {
  const root = path.join(dir, "desktop-chatgpt");
  const file = path.join(root, "accounts.json");
  function read() {
    try {
      const data = JSON.parse(fs.readFileSync(file, "utf8"));
      if (!Array.isArray(data?.accounts) || !data.hostId) throw new Error();
      return data;
    } catch (error) {
      if (error.code === "ENOENT") return { hostId: "urn:uuid:" + randomUUID(), accounts: [], active: null };
      throw new Error("ChatGPT 账号文件无法读取，已保留原文件。");
    }
  }
  function publish(data) {
    const temp = file + "." + randomUUID() + ".tmp";
    try {
      fs.writeFileSync(temp, JSON.stringify(data), { flag: "wx", mode: 0o600 });
      fs.renameSync(temp, file);
    } finally { fs.rmSync(temp, { force: true }); }
  }
  async function change(operation, signal) {
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    const lock = file + ".lock";
    const deadline = Date.now() + 35000;
    for (;;) {
      signal?.throwIfAborted();
      try {
        fs.writeFileSync(lock, String(process.pid), { flag: "wx", mode: 0o600 });
        break;
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
        try {
          const pid = Number(fs.readFileSync(lock, "utf8"));
          if (pid > 0) process.kill(pid, 0);
        } catch (e) {
          if (e.code === "ESRCH") fs.rmSync(lock, { force: true });
        }
        if (Date.now() > deadline) throw new Error("ChatGPT 正在刷新授权，请稍后重试。");
        await delay(60, undefined, { signal });
      }
    }
    try {
      const data = read();
      const result = await operation(data);
      publish(data);
      return result;
    } finally { fs.rmSync(lock, { force: true }); }
  }
  function status() {
    const data = read(), current = active(data);
    return {
      connected: !!current, active: current?.id || null, fastMode: current?.fast === true,
      models: current?.models?.map(({ id, fastTier }) => ({ id, fastTier })) || [],
      accounts: data.accounts.map((a, index) => ({ id: a.id, label: (a.email || "ChatGPT") + " · " + (index + 1) })),
    };
  }
  async function access(signal, expected) {
    const current = active(read());
    const missing = new Error("ChatGPT 账号已切换或退出，请重新打开会话。");
    if (!current || (expected && current.id !== expected)) throw missing;
    if (current.tokens.expires > Date.now() + 120000) return current;
    const result = await change(async data => {
      const account = active(data);
      if (!account || account.id !== current.id) throw missing;
      if (account.tokens.expires <= Date.now() + 120000) {
        try { account.tokens = await renew(account, signal); }
        catch (error) {
          if (error.code !== "REAUTHORIZE") throw error;
          delete account.tokens;
          data.active = null;
          return null;
        }
      }
      return account;
    }, signal);
    if (!result) throw new Error("ChatGPT 登录已过期，请重新授权。");
    return result;
  }
  async function refreshModels(signal) {
    const account = await access(signal);
    const response = await fetch(RESOURCE + "/models", {
      redirect: "error", headers: { Authorization: "Bearer " + account.tokens.access }, signal,
    });
    if (response.status === 401) throw new Error("ChatGPT 登录已过期，请重新授权。");
    if (!response.ok) throw new Error("读取订阅模型失败（HTTP " + response.status + "）。");
    const models = modelCatalog(await response.json().catch(() => null));
    await change(data => {
      const current = active(data);
      if (!current || current.id !== account.id || current.tokens.access !== account.tokens.access) {
        throw new Error("账号已更换，请重新刷新模型。");
      }
      current.models = models;
    }, signal);
  }
  return { status, access, refreshModels, change, current: () => active(read()) };
}

function createChatGPTAccountService({ getAgentDir, openExternal }) {
  const store = () => createChatGPTStore(getAgentDir());
  let pending;
  return {
    status: () => store().status(),
    // Main process only. Codex authenticates itself and never receives Pi's tokens.
    subscription() {
      const account = store().current();
      return account ? { email: account.email, models: account.models || [], fast: !!account.fast, id: account.id } : null;
    },
    cachedModels: () => (store().current()?.models || []).map(row => toModel(row)),
    refreshModels: () => store().refreshModels(AbortSignal.timeout(15000)),
    async login(id) {
      if (pending) throw new Error("已有 ChatGPT 登录正在进行。");
      const controller = new AbortController();
      pending = controller;
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(300000)]);
      const db = store();
      try {
        const { hostId, saved } = await db.change(data => {
          const saved = id ? data.accounts.find(a => a.id === id) : null;
          if (id && !saved) throw new Error("无法找到所选 ChatGPT 账号。");
          return { hostId: data.hostId, saved };
        }, signal);
        const account = await authorize({ hostId, saved, openExternal, signal });
        await db.change(data => {
          signal.throwIfAborted();
          let target = data.accounts.find(a => a.clientId === account.clientId);
          if (target && target.subject !== account.subject) throw new Error("授权身份与已保存账号不一致。");
          if (!target) {
            target = { id: randomUUID(), models: [], fast: false };
            data.accounts.push(target);
          }
          Object.assign(target, account);
          data.active = target.id;
        }, signal);
        return { connected: true };
      } catch (error) {
        if (controller.signal.aborted) throw new Error("登录已取消");
        if (signal.aborted) throw new Error("浏览器授权超时，请重新登录。");
        throw error;
      } finally { pending = null; }
    },
    cancelLogin() { pending?.abort(); return { cancelled: !!pending }; },
    async logout() {
      if (pending) throw new Error("请先取消正在进行的登录。");
      return store().change(async data => {
        const account = active(data);
        data.active = null;
        if (!account) return { connected: false };
        const revoked = await revoke(account);
        delete account.tokens;
        account.fast = false;
        account.models = [];
        return { connected: false, revoked };
      });
    },
    async setFastMode(enabled) {
      return store().change(data => {
        const account = active(data);
        if (!account) throw new Error("请先登录 ChatGPT。");
        if (enabled && !account.models.some(m => m.fastTier)) throw new Error("此账号的模型目录未列出 Fast 档位。");
        account.fast = enabled === true;
        return { fastMode: account.fast };
      });
    },
  };
}

module.exports = { PROVIDER, RESOURCE, createChatGPTAccountService, createChatGPTStore, modelCatalog, toModel };
