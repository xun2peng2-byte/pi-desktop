"use strict";

// 「系统代理」开关：探测本机代理 → 同时接管主进程（undici 全局代理）、Electron 会话与 Agent 子进程环境。
// 开关状态与上次探测到的地址持久化在应用配置里；切换后由调用方重启 Agent 频道。

const path = require("path");
const systemProxy = require("./system-proxy");

const PRELOAD_PATH = path.join(__dirname, "system-proxy.js");

/** Electron 会话代理规则：只代理 http/https，本机回环地址直连。 */
function electronProxyConfig(url) {
  const parsed = new URL(url);
  const rule = `${parsed.hostname}:${Number(parsed.port) || 80}`;
  return { proxyRules: `http=${rule};https=${rule}`, proxyBypassRules: "localhost,127.0.0.1,::1" };
}

function createSystemProxyController({
  getSession,
  configStore,
  confirmSwitch,
  restartChannels,
  detectProxyUrl = systemProxy.detectProxyUrl,
  applyProcessProxy = systemProxy.applyProcessProxy,
  clearProcessProxy = systemProxy.clearProcessProxy,
}) {
  const stored = configStore.load().systemProxyUrl;
  let currentUrl = typeof stored === "string" ? stored : null;

  const isEnabled = () => configStore.load().systemProxyEnabled === true;
  const url = () => currentUrl;
  const persist = (enabled, value) => configStore.update((config) => {
    config.systemProxyEnabled = enabled;
    config.systemProxyUrl = value;
  });

  async function useProxy(value) {
    currentUrl = value;
    applyProcessProxy(value, { preloadPath: PRELOAD_PATH });
    await getSession().setProxy(electronProxyConfig(value));
  }

  async function useDirect() {
    clearProcessProxy();
    await getSession().setProxy({ mode: "direct" });
  }

  /** 启动时按持久化的开关重新探测：代理已不在时自动关掉开关，避免所有请求都连不上。 */
  async function configure() {
    if (!isEnabled()) {
      await useDirect();
      return;
    }
    const detected = await detectProxyUrl();
    if (!detected) {
      currentUrl = null;
      persist(false, null);
      await useDirect();
      return;
    }
    persist(true, detected);
    await useProxy(detected);
  }

  async function set(enabled) {
    if (enabled === isEnabled()) return { enabled, url: currentUrl };
    if (!await confirmSwitch()) return { canceled: true, enabled: isEnabled(), url: currentUrl };
    if (enabled === true) {
      const detected = await detectProxyUrl();
      if (!detected) throw new Error("未检测到本机代理（已检查环境变量、系统代理与 127.0.0.1 常用端口），请先启动 Clash/Mihomo");
      await useProxy(detected);
      await getSession().closeAllConnections();
      persist(true, detected);
      restartChannels();
      return { enabled: true, url: detected };
    }
    currentUrl = null;
    await useDirect();
    await getSession().closeAllConnections();
    persist(false, null);
    restartChannels();
    return { enabled: false, url: null };
  }

  /** 交给 Agent 子进程的代理环境变量；开关关闭或尚未探测到地址时为空。 */
  const environment = () => (isEnabled() && currentUrl ? systemProxy.proxyEnvForUrl(currentUrl) : {});

  return { isEnabled, url, configure, set, environment };
}

module.exports = { createSystemProxyController, electronProxyConfig };
