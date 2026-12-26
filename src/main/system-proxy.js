"use strict";

// 系统代理：自动发现本机代理并让 Node fetch 真正走代理。
//
// 背景：Node 的全局 fetch 默认忽略 HTTP_PROXY 等环境变量（实测即使设置
// NODE_USE_ENV_PROXY 也直连），只给子进程传环境变量等于没代理。本模块用
// 随 pi 一起打包的 undici 的 EnvHttpProxyAgent 给 fetch 加 dispatcher，
// 主进程直接调用，pi CLI 子进程经 NODE_OPTIONS --require 自动加载本文件。

const { execFile } = require("child_process");
const net = require("net");
const path = require("path");
const { bundledRuntimeDir } = require("./runtime-root");
const { errorText } = require("./error-text");

const PROXY_URL_KEYS = ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"];
const PROXY_NO_PROXY_KEYS = ["NO_PROXY", "no_proxy"];
const MANAGED_ENV_KEYS = [...PROXY_URL_KEYS, ...PROXY_NO_PROXY_KEYS, "NODE_OPTIONS", "PI_DESKTOP_APPLY_PROXY_ON_LOAD"];
const DEFAULT_NO_PROXY = "localhost,127.0.0.1,::1";
const LOOPBACK_CANDIDATE_PORTS = Object.freeze([7897, 7890, 7899, 10808, 10809, 7891]);
const PROBE_TIMEOUT_MS = 250;

let savedEnv = null;
let originalFetch = null;

function proxyEnvForUrl(url, noProxy = DEFAULT_NO_PROXY) {
  return {
    HTTP_PROXY: url,
    HTTPS_PROXY: url,
    ALL_PROXY: url,
    http_proxy: url,
    https_proxy: url,
    all_proxy: url,
    NO_PROXY: noProxy,
    no_proxy: noProxy,
  };
}

function explicitEnvProxyUrl(env = process.env) {
  for (const key of PROXY_URL_KEYS) {
    if (typeof env[key] === "string" && env[key].trim()) return env[key].trim();
  }
  return null;
}

// 解析 `scutil --proxy` 输出：{ http: "http://host:port"|null, https: ... }。
function parseScutilProxy(text) {
  const values = {};
  for (const line of String(text || "").split("\n")) {
    const match = /^\s*([A-Za-z]+)\s*:\s*(.+?)\s*$/.exec(line);
    if (match) values[match[1]] = match[2];
  }
  const entry = (prefix) => {
    if (values[`${prefix}Enable`] !== "1") return null;
    if (!values[`${prefix}Proxy`] || !values[`${prefix}Port`]) return null;
    return `http://${values[`${prefix}Proxy`]}:${values[`${prefix}Port`]}`;
  };
  return { http: entry("HTTP"), https: entry("HTTPS") };
}

function readOsProxyUrlText(text) {
  const parsed = parseScutilProxy(text);
  return parsed.https || parsed.http || null;
}

function probeTcp(host, port, timeoutMs = PROBE_TIMEOUT_MS) {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    const done = (open) => {
      try { socket.destroy(); } catch { /* ignore */ }
      resolve(open);
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => done(true));
    socket.once("timeout", () => done(false));
    socket.once("error", () => done(false));
  });
}

function proxyHostPort(url) {
  const parsed = new URL(url);
  const port = Number(parsed.port) || (parsed.protocol === "https:" ? 443 : 80);
  return { host: parsed.hostname, port };
}

async function safeProbe(probe, url) {
  try {
    const { host, port } = proxyHostPort(url);
    return (await probe(host, port)) === true;
  } catch {
    return false;
  }
}

// 顺序：显式环境变量 > 系统代理（需可连通）> 回环常用端口（需可连通）。
async function detectProxyUrl(deps = {}) {
  const env = deps.env || process.env;
  const explicit = explicitEnvProxyUrl(env);
  if (explicit) return explicit;
  const probe = deps.probe || probeTcp;
  if ((deps.platform || process.platform) === "darwin") {
    const osUrl = await Promise.resolve()
      .then(() => (typeof deps.readOsProxy === "function" ? deps.readOsProxy() : defaultReadOsProxy()));
    if (osUrl && await safeProbe(probe, osUrl)) return osUrl;
  }
  const ports = deps.candidatePorts || LOOPBACK_CANDIDATE_PORTS;
  const results = await Promise.all(ports.map((port) => probe("127.0.0.1", port).then(
    (open) => open === true,
    () => false
  )));
  const hit = ports.find((port, index) => results[index]);
  return hit ? `http://127.0.0.1:${hit}` : null;
}

function defaultReadOsProxy() {
  return new Promise((resolve) => {
    execFile("scutil", ["--proxy"], { timeout: 3000 }, (error, stdout) => {
      if (error) { resolve(null); return; }
      try { resolve(readOsProxyUrlText(stdout)); } catch { resolve(null); }
    });
  });
}

function resolveUndici() {
  const candidates = [];
  if (process.env.PI_DESKTOP_UNDICI_DIR) candidates.push(process.env.PI_DESKTOP_UNDICI_DIR);
  candidates.push(path.join(bundledRuntimeDir(path.join(__dirname, "..", ".."), "pi"), "node_modules", "undici"));
  let lastError = null;
  for (const candidate of candidates) {
    try { return require(candidate); } catch (error) { lastError = error; }
  }
  try { return require("undici"); } catch (error) { lastError = error; }
  throw new Error(`找不到 undici，无法接管代理：${errorText(lastError)}`);
}

// 全局 fetch 换成同源 undici fetch + EnvHttpProxyAgent（与 OpenAI SDK 兼容，
// 实测无 dispatcher 版本 mismatch；NO_PROXY 本地地址自动直连）。
function enableFetchProxy() {
  if (globalThis.fetch && globalThis.fetch.__piDesktopProxy) return true;
  const undici = resolveUndici();
  const agent = new undici.EnvHttpProxyAgent();
  const baseFetch = undici.fetch;
  const patched = (url, init) => baseFetch(url, { ...(init || {}), dispatcher: agent });
  patched.__piDesktopProxy = true;
  if (!originalFetch) originalFetch = globalThis.fetch;
  globalThis.fetch = patched;
  return true;
}

function disableFetchProxy() {
  if (originalFetch) {
    globalThis.fetch = originalFetch;
    originalFetch = null;
  }
}

function quoteNodeArg(value) {
  // NODE_OPTIONS 在双引号内会把反斜杠当作转义符，Windows 路径的分隔符也要转义。
  return /[\s"]/.test(value) ? `"${value.replace(/["\\]/g, "\\$&")}"` : value;
}

function applyProcessProxy(url, options = {}) {
  if (!savedEnv) {
    savedEnv = {};
    for (const key of MANAGED_ENV_KEYS) {
      if (Object.prototype.hasOwnProperty.call(process.env, key)) savedEnv[key] = process.env[key];
    }
  }
  Object.assign(process.env, proxyEnvForUrl(url));
  process.env.PI_DESKTOP_APPLY_PROXY_ON_LOAD = "1";
  const preloadArg = quoteNodeArg(options.preloadPath || __filename);
  const flag = `--require ${preloadArg}`;
  const current = process.env.NODE_OPTIONS || "";
  if (!current.includes(preloadArg)) process.env.NODE_OPTIONS = current ? `${current} ${flag}` : flag;
  enableFetchProxy();
  return url;
}

function clearProcessProxy() {
  if (savedEnv) {
    for (const key of MANAGED_ENV_KEYS) {
      if (Object.prototype.hasOwnProperty.call(savedEnv, key)) process.env[key] = savedEnv[key];
      else delete process.env[key];
    }
  } else {
    for (const key of MANAGED_ENV_KEYS) delete process.env[key];
  }
  disableFetchProxy();
}

// 子进程经 NODE_OPTIONS --require 加载本文件时自动生效（只读环境变量，不改配置）。
if (process.env.PI_DESKTOP_APPLY_PROXY_ON_LOAD === "1" && explicitEnvProxyUrl()) {
  try {
    enableFetchProxy();
  } catch (error) {
    console.error(`[pi-desktop] proxy preload failed: ${errorText(error)}`);
  }
}

module.exports = {
  DEFAULT_NO_PROXY,
  LOOPBACK_CANDIDATE_PORTS,
  PROBE_TIMEOUT_MS,
  proxyEnvForUrl,
  explicitEnvProxyUrl,
  parseScutilProxy,
  readOsProxyUrlText,
  probeTcp,
  detectProxyUrl,
  resolveUndici,
  enableFetchProxy,
  disableFetchProxy,
  applyProcessProxy,
  clearProcessProxy,
};
