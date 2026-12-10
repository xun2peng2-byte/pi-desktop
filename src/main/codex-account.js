"use strict";

const fsp = require("node:fs/promises");
const net = require("node:net");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const CODEX_PROVIDER_ID = "openai-codex";
const CODEX_USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";
const CODEX_REQUEST_TIMEOUT_MS = 15000;
const CODEX_CALLBACK_PORT = 1455;
const CODEX_CALLBACK_HOST = "localhost";
const CODEX_CLAIM = "https://api.openai.com/auth";

function finiteNumber(value, field, required = false) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (!required && value == null) return null;
  throw new Error(`Codex 额度响应字段无效：${field}`);
}

function normalizeWindow(value, field) {
  if (value == null) return null;
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`Codex 额度响应字段无效：${field}`);
  }
  const seconds = finiteNumber(value.limit_window_seconds, `${field}.limit_window_seconds`);
  return {
    usedPercent: finiteNumber(value.used_percent, `${field}.used_percent`, true),
    windowMinutes: seconds == null ? null : seconds / 60,
    resetsAt: finiteNumber(value.reset_at, `${field}.reset_at`),
  };
}

function normalizeCredits(value) {
  if (value == null) return null;
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Codex 额度响应字段无效：credits");
  }
  return {
    hasCredits: value.has_credits === true,
    unlimited: value.unlimited === true,
    balance: value.balance == null ? null : String(value.balance),
  };
}

function normalizeLimit(id, name, value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`Codex 额度响应字段无效：${id}.rate_limit`);
  }
  return {
    id,
    name,
    allowed: value.allowed !== false,
    limitReached: value.limit_reached === true,
    primary: normalizeWindow(value.primary_window, `${id}.primary_window`),
    secondary: normalizeWindow(value.secondary_window, `${id}.secondary_window`),
  };
}

function normalizeCodexUsage(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error("Codex 额度响应不是 JSON 对象");
  }
  const limits = [normalizeLimit("codex", "Codex", payload.rate_limit)];
  const additional = payload.additional_rate_limits == null ? [] : payload.additional_rate_limits;
  if (!Array.isArray(additional)) throw new Error("Codex 额度响应字段无效：additional_rate_limits");
  for (const [index, item] of additional.entries()) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new Error(`Codex 额度响应字段无效：additional_rate_limits[${index}]`);
    }
    const id = String(item.metered_feature || item.limit_name || `codex-${index + 1}`);
    limits.push(normalizeLimit(id, String(item.limit_name || id), item.rate_limit));
  }
  return {
    planType: typeof payload.plan_type === "string" ? payload.plan_type : null,
    credits: normalizeCredits(payload.credits),
    limits,
  };
}

function accountIdFromToken(token) {
  try {
    const parts = String(token || "").split(".");
    if (parts.length !== 3) throw new Error("token format");
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    const accountId = payload && payload[CODEX_CLAIM] && payload[CODEX_CLAIM].chatgpt_account_id;
    if (typeof accountId !== "string" || !accountId) throw new Error("account id");
    return accountId;
  } catch {
    throw new Error("无法从 Codex 登录凭据读取 ChatGPT 账户 ID");
  }
}

function waitForBrowserCallback(promptSignal, loginSignal) {
  return new Promise((_resolve, reject) => {
    const signals = [promptSignal, loginSignal].filter(Boolean);
    const abort = () => {
      for (const signal of signals) signal.removeEventListener("abort", abort);
      reject(new Error("Login cancelled"));
    };
    if (signals.some((signal) => signal.aborted)) return abort();
    for (const signal of signals) signal.addEventListener("abort", abort, { once: true });
  });
}

function createRuntimeLoader(options) {
  const { resolvePiCli, getAgentDir, createRuntime } = options;
  return async function loadRuntime() {
    const authPath = path.join(getAgentDir(), "auth.json");
    if (createRuntime) return createRuntime({ authPath });
    const cliPath = resolvePiCli();
    if (!cliPath) throw new Error("找不到内置 Pi，无法使用 Codex 登录");
    const entry = require("./pi-path").resolvePiSdk(cliPath);
    const { ModelRuntime } = await import(pathToFileURL(entry).href);
    return ModelRuntime.create({ authPath, modelsPath: null, refreshOnCreate: false });
  };
}

/**
 * 轻量读取 auth.json 判定 Codex OAuth 连接态，避免启动阶段仅查登录态就 dynamic import 整套 Pi ESM SDK
 * （SDK 加载会阻塞主进程事件循环数百毫秒并常驻大量内存）。
 */
async function readCodexStatusFromAuthFile(getAgentDir) {
  const authPath = path.join(getAgentDir(), "auth.json");
  let raw;
  try {
    raw = await fsp.readFile(authPath, "utf8");
  } catch (error) {
    if (error && error.code === "ENOENT") return { connected: false };
    throw new Error(`Failed to read auth.json: ${error instanceof Error ? error.message : String(error)}`);
  }
  const stripped = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
  if (!stripped.trim()) return { connected: false };
  const parsed = JSON.parse(stripped);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Invalid auth.json: expected an object");
  }
  const entry = parsed[CODEX_PROVIDER_ID];
  const connected = !!(
    entry &&
    typeof entry === "object" &&
    entry.type === "oauth" &&
    typeof entry.access === "string" &&
    typeof entry.refresh === "string" &&
    typeof entry.expires === "number" &&
    Number.isFinite(entry.expires)
  );
  return { connected };
}

async function codexStatus(loadRuntime, options = null) {
  if (options && !options.createRuntime && typeof options.getAgentDir === "function") {
    return readCodexStatusFromAuthFile(options.getAgentDir);
  }
  const credentials = await (await loadRuntime()).listCredentials();
  return { connected: credentials.some((item) => item.providerId === CODEX_PROVIDER_ID && item.type === "oauth") };
}

function isBrowserCallbackAvailable(host = process.env.PI_OAUTH_CALLBACK_HOST || CODEX_CALLBACK_HOST) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once("error", () => resolve(false));
    server.listen(CODEX_CALLBACK_PORT, host, () => {
      server.close(() => resolve(true));
    });
  });
}

function createCodexLoginInteraction(controller, openExternal, options) {
  let openError = null;
  const failOpen = (error) => {
    openError = error instanceof Error ? error : new Error(String(error));
    controller.abort();
  };
  return {
    getOpenError: () => openError,
    interaction: {
      signal: controller.signal,
      prompt: (prompt) => {
        if (prompt.type === "select") {
          const method = options.useDeviceCode ? "device_code" : "browser";
          const selected = prompt.options.find((option) => option.id === method);
          if (!selected) throw new Error(`内置 Pi 未提供 Codex ${method === "browser" ? "浏览器" : "设备码"}登录`);
          return Promise.resolve(selected.id);
        }
        if (prompt.type === "manual_code") return waitForBrowserCallback(prompt.signal, controller.signal);
        throw new Error(`Codex 登录要求不支持的输入类型：${prompt.type}`);
      },
      notify: (event) => {
        if (event.type === "device_code") {
          options.onDeviceCode?.(event);
          try {
            Promise.resolve(openExternal(event.verificationUri)).catch(failOpen);
          } catch (error) {
            failOpen(error);
          }
          return;
        }
        if (event.type !== "auth_url") return;
        try {
          Promise.resolve(openExternal(event.url)).catch(failOpen);
        } catch (error) {
          failOpen(error);
        }
      },
    },
  };
}

async function codexLogin(loadRuntime, openExternal, options) {
  const useDeviceCode = !(await options.isBrowserCallbackAvailable());
  const previousCallbackHost = process.env.PI_OAUTH_CALLBACK_HOST;
  if (!previousCallbackHost) process.env.PI_OAUTH_CALLBACK_HOST = CODEX_CALLBACK_HOST;
  const controller = new AbortController();
  options.onController?.(controller);
  let getOpenError = () => null;
  try {
    const interactionState = createCodexLoginInteraction(controller, openExternal, {
      useDeviceCode,
      onDeviceCode: options.onDeviceCode,
    });
    getOpenError = interactionState.getOpenError;
    await (await loadRuntime()).login(CODEX_PROVIDER_ID, "oauth", interactionState.interaction);
    const openError = getOpenError();
    if (openError) throw new Error(`无法打开 Codex 登录页：${openError.message}`);
    return { connected: true };
  } catch (error) {
    const openError = getOpenError();
    if (openError) throw new Error(`无法打开 Codex 登录页：${openError.message}`);
    throw error;
  } finally {
    options.onController?.(null);
    if (previousCallbackHost) process.env.PI_OAUTH_CALLBACK_HOST = previousCallbackHost;
    else delete process.env.PI_OAUTH_CALLBACK_HOST;
  }
}

async function codexLogout(loadRuntime) {
  await (await loadRuntime()).logout(CODEX_PROVIDER_ID);
  return { connected: false };
}

async function codexUsage(loadRuntime, fetchImpl) {
  const signal = AbortSignal.timeout(CODEX_REQUEST_TIMEOUT_MS);
  const started = performance.now();
  const timings = {};
  let stage = "初始化运行时";
  const mark = (name) => { timings[name] = Math.round(performance.now() - started); };
  try {
    const runtime = await loadRuntime();
    mark("runtimeReadyMs");
    stage = "获取登录凭据";
    const auth = await runtime.getAuth(CODEX_PROVIDER_ID, { signal });
    mark("authReadyMs");
    const token = auth && auth.auth && auth.auth.apiKey;
    if (!token) throw new Error("尚未登录 Codex");
    stage = "等待额度接口响应";
    const response = await fetchImpl(CODEX_USAGE_URL, {
      headers: {
        Authorization: `Bearer ${token}`,
        "ChatGPT-Account-Id": accountIdFromToken(token),
        "User-Agent": "pi-desktop",
      },
      signal,
    });
    mark("headersReceivedMs");
    stage = "读取额度响应正文";
    const body = await response.text();
    mark("bodyReceivedMs");
    if (!response.ok) throw new Error(`读取 Codex 额度失败（HTTP ${response.status}）：${body.slice(0, 500)}`);
    stage = "解析额度数据";
    return { ...normalizeCodexUsage(JSON.parse(body)), timings };
  } catch (error) {
    const failure = signal.aborted ? new Error(`读取 Codex 额度超时（${stage}）`, { cause: error })
      : stage === "解析额度数据" && error instanceof SyntaxError ? new Error("Codex 额度接口返回了无效 JSON", { cause: error }) : error;
    failure.detail = JSON.stringify({ stage, ...timings, elapsedMs: Math.round(performance.now() - started) });
    throw failure;
  } finally {
    console.info("[codex-usage]", JSON.stringify({ stage, ...timings, elapsedMs: Math.round(performance.now() - started) }));
  }
}

function createCodexAccountService(options) {
  const loadRuntime = createRuntimeLoader(options);
  // 代理会在启动后或设置切换时替换全局 fetch，不能在创建服务时捕获旧函数。
  const fetchImpl = options.fetch || ((...args) => globalThis.fetch(...args));
  const isBrowserCallbackAvailableImpl = options.isBrowserCallbackAvailable || isBrowserCallbackAvailable;
  let loginController = null;
  return {
    status: () => codexStatus(loadRuntime, options),
    login: () => codexLogin(loadRuntime, options.openExternal, {
      isBrowserCallbackAvailable: isBrowserCallbackAvailableImpl,
      onDeviceCode: options.onDeviceCode,
      onController: (controller) => { loginController = controller; },
    }),
    /** 取消等待中的浏览器登录；没有进行中的登录时无事可做。 */
    cancelLogin: () => { loginController?.abort(); return { cancelled: !!loginController }; },
    logout: () => codexLogout(loadRuntime),
    usage: () => codexUsage(loadRuntime, fetchImpl),
  };
}

module.exports = {
  CODEX_CALLBACK_PORT,
  CODEX_PROVIDER_ID,
  CODEX_USAGE_URL,
  createCodexAccountService,
  normalizeCodexUsage,
};
