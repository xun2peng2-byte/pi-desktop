"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { spawn } = require("node:child_process");
const { StringDecoder } = require("node:string_decoder");
const { resolvePiSdk, piPackageRoot } = require("./pi-path");
const { nodeRuntimeEnv } = require("./extensions-runtime");

const BUILTINS = ["mcp", "llama.cpp", "codemode", "tool-search"];
const EXPOSURES = ["direct", "codemode", "codemode-deferred", "deferred", "hidden"];
const MODEL_CATALOG_KEYS = [
  "type", "id", "provider", "name", "api", "input", "output",
  "contextWindow", "maxTokens", "reasoning", "cost", "thinkingLevelMap", "inputLimits", "promptCache", "compat",
];
/**
 * 应用里直接发起的订阅登录。凭据由 Pi 内核自己的登录流程写入 auth.json：
 * google-ai-ultra 用的是 Google 只批给 Pi 的 OAuth client，本应用不内置、不替换任何 client，
 * 内核没有这个供应商时入口自动隐藏。
 */
const OAUTH_LOGINS = {
  // 与 Pi 的回调等待一致：留出在浏览器里升级套餐、付款的时间。
  "google-ai-ultra": { label: "Google AI Ultra", timeoutMs: 10 * 60 * 1000 },
};

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); }
  catch (error) { if (error.code === "ENOENT") return {}; throw new Error(`配置文件不能读取，未覆盖原文件：${file}`); }
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(value, null, 2) + "\n");
  fs.renameSync(temp, file);
}

const LOOPBACK_HOSTS = ["localhost", "127.0.0.1", "[::1]"];

/** Pi 1.0 的 MCP 命名空间：服务名中的 - 换成 _，仅 -/_ 不同的两个服务会被 Pi 拒绝。 */
function mcpNamespace(name) {
  return `mcp__${name.replace(/-/g, "_")}`;
}

function secureOrLoopback(value) {
  if (typeof value !== "string" || !URL.canParse(value)) return false;
  const url = new URL(value);
  return url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK_HOSTS.includes(url.hostname));
}

function validateMcp(config, { scope = "global", otherNames = [] } = {}) {
  if (!config || typeof config !== "object" || Array.isArray(config) || !config.mcpServers || typeof config.mcpServers !== "object" || Array.isArray(config.mcpServers)) throw new Error("需要 mcpServers 对象");
  if (config.autoEnableCodemode != null && typeof config.autoEnableCodemode !== "boolean") throw new Error("autoEnableCodemode 必须是布尔值");
  const namespaces = new Map(otherNames.map((name) => [mcpNamespace(name), name]));
  for (const [name, server] of Object.entries(config.mcpServers)) {
    if (!/^[A-Za-z0-9_-]+$/.test(name) || !server || typeof server !== "object" || Array.isArray(server)) throw new Error(`无效 MCP 服务：${name}`);
    const clash = namespaces.get(mcpNamespace(name));
    if (clash && clash !== name) throw new Error(`${name} 与 ${clash} 仅 - / _ 不同，Pi 会拒绝其中一个；请改名`);
    namespaces.set(mcpNamespace(name), name);
    if (server.description != null && typeof server.description !== "string") throw new Error(`${name} description 必须是文本`);
    if (server.oauth != null) {
      if (typeof server.oauth !== "object" || Array.isArray(server.oauth)) throw new Error(`${name} oauth 必须是对象`);
      if (server.oauth.clientName != null && (typeof server.oauth.clientName !== "string" || !server.oauth.clientName.trim())) throw new Error(`${name} oauth.clientName 必须是非空文本`);
      if (server.oauth.authServerMetadataUrl != null && !secureOrLoopback(server.oauth.authServerMetadataUrl)) throw new Error(`${name} oauth.authServerMetadataUrl 需要 https，或本机 http`);
    }
    if (server.auth != null) {
      // 项目文件不能决定把 /login 凭据发往哪里（与 Pi 一致）。
      if (scope === "project") throw new Error(`${name} 的 auth 只能写在全局 mcp.json`);
      if (!server.url) throw new Error(`${name} 的 auth 只用于 HTTP 服务`);
      if (typeof server.auth !== "object" || Array.isArray(server.auth) || typeof server.auth.provider !== "string" || !server.auth.provider) throw new Error(`${name} auth.provider 必须是提供商名称`);
      if (!secureOrLoopback(server.url)) throw new Error(`${name} 使用 auth 时需要 https，或本机 http`);
    }
    if (server.type === "sse") throw new Error(`${name} 使用旧 SSE，原生 MCP 不支持；请保留旧适配器或改为 streamable HTTP`);
    if (server.type && !["stdio", "http", "streamable-http"].includes(server.type)) throw new Error(`${name} 传输类型无效`);
    if (!!server.command === !!server.url) throw new Error(`${name} 必须且只能设置 command 或 url`);
    if (server.command && (typeof server.command !== "string" || !server.command.trim() || server.command.includes("\0"))) throw new Error(`${name} command 无效`);
    if (server.args && (!Array.isArray(server.args) || server.args.some((arg) => typeof arg !== "string" || arg.includes("\0")))) throw new Error(`${name} args 必须是文本数组`);
    if (server.url && !/^https?:\/\//i.test(server.url)) throw new Error(`${name} 需要 HTTP(S) URL`);
    if (server.exposure && !EXPOSURES.includes(server.exposure)) throw new Error(`${name} exposure 无效`);
    if (server.enabled != null && typeof server.enabled !== "boolean") throw new Error(`${name} enabled 必须是布尔值`);
    if (server.timeout != null && (!Number.isFinite(server.timeout) || server.timeout <= 0 || server.timeout > 3600)) throw new Error(`${name} timeout 无效`);
    if (server.toolExposure && (typeof server.toolExposure !== "object" || Object.values(server.toolExposure).some((value) => !EXPOSURES.includes(value)))) throw new Error(`${name} toolExposure 无效`);
  }
  return config;
}

/** 内核实际提供 OAuth 登录的应用内登录项；Pi 不认识的供应商不出现。 */
function oauthLogins(runtime) {
  const result = {};
  for (const [id, login] of Object.entries(OAUTH_LOGINS)) {
    const oauth = runtime.getProvider?.(id)?.auth?.oauth;
    if (oauth) result[id] = { label: login.label, name: oauth.name || login.label, subscription: oauth.isSubscription === true };
  }
  return result;
}

class PiServices {
  constructor({ resolvePiCli, getAgentDir, getCwd, openExternal, sendToRenderer, agentRuntime, spawnFn = spawn, loadSdk } = {}) {
    Object.assign(this, { resolvePiCli, getAgentDir, getCwd, openExternal, sendToRenderer, agentRuntime, spawnFn, loadSdk });
    this.loginController = null;
    this._sdkPromise = null;
    this._sdkKey = null;
  }

  sdk() {
    if (this.loadSdk) return this.loadSdk();
    const entry = resolvePiSdk(this.resolvePiCli());
    if (this._sdkPromise && this._sdkKey === entry) return this._sdkPromise;
    this._sdkKey = entry;
    this._sdkPromise = import(pathToFileURL(entry).href).catch((error) => {
      if (this._sdkKey === entry) {
        this._sdkPromise = null;
        this._sdkKey = null;
      }
      throw error;
    });
    return this._sdkPromise;
  }
  async runtime({ loadCatalog = false } = {}) {
    const { ModelRuntime } = await this.sdk();
    const dir = this.getAgentDir();
    return ModelRuntime.create({ authPath: path.join(dir, "auth.json"), modelsPath: path.join(dir, "models.json"),
      // Pi 1.9 只在 refresh 时合并 models-store.json。常规目录读取只加载磁盘，不等待网络。
      modelsStorePath: path.join(dir, "models-store.json"), refreshOnCreate: loadCatalog, allowModelNetwork: false });
  }

  async trust() {
    const cwd = this.getCwd();
    if (!cwd) return { cwd: null, required: false, trusted: false, decision: null };
    if (this.agentRuntime?.isWsl) {
      const result = await this.runTrust(cwd, "inspect");
      if (!result.success) throw new Error(result.output || "WSL 项目信任读取失败");
      return { ...JSON.parse(result.stdout), cwd };
    }
    const { ProjectTrustStore, hasTrustRequiringProjectResources } = await this.sdk();
    const store = new ProjectTrustStore(this.getAgentDir());
    const decision = store.get(cwd);
    const settings = readJson(path.join(this.getAgentDir(), "settings.json"));
    return { cwd, required: hasTrustRequiringProjectResources(cwd), decision,
      trusted: decision === true || (decision == null && settings.defaultProjectTrust === "always") };
  }

  /** 新建的工作树沿用原项目的信任决定，项目里的 .pi 资源和 MCP 才能照常加载。 */
  async copyTrust(fromCwd, toCwd) {
    if (!fromCwd || !toCwd) return;
    if (this.agentRuntime?.isWsl) {
      const inspected = await this.runTrust(fromCwd, "inspect");
      if (!inspected.success) return;
      const { decision } = JSON.parse(inspected.stdout);
      if (decision === true || decision === false) await this.runTrust(toCwd, "set", decision);
      return;
    }
    const { ProjectTrustStore } = await this.sdk();
    const store = new ProjectTrustStore(this.getAgentDir());
    const decision = store.get(fromCwd);
    if (decision === true || decision === false) store.set(toCwd, decision);
  }

  async setTrust(decision) {
    if (decision !== true && decision !== false && decision !== null) throw new Error("无效的信任决定");
    const cwd = this.getCwd();
    if (!cwd) throw new Error("请先选择项目");
    if (this.agentRuntime?.isWsl) { const result = await this.runTrust(cwd, "set", decision); if (!result.success) throw new Error(result.output || "WSL 项目信任保存失败"); return this.trust(); }
    const { ProjectTrustStore } = await this.sdk();
    new ProjectTrustStore(this.getAgentDir()).set(cwd, decision);
    return this.trust();
  }

  async configPath(scope) {
    if (scope === "global") return path.join(this.getAgentDir(), "mcp.json");
    if (scope !== "project") throw new Error("MCP 范围无效");
    const trust = await this.trust();
    if (!trust.cwd || !trust.trusted) throw new Error("先信任当前项目，才能编辑或启动项目 MCP 服务");
    return path.join(trust.cwd, ".pi", "mcp.json");
  }

  async integration() {
    const settings = readJson(path.join(this.getAgentDir(), "settings.json"));
    const trust = await this.trust();
    const adapters = (settings.packages || []).filter((item) => /pi-mcp-adapter/.test(typeof item === "string" ? item : item?.source || ""));
    return { trust, adapterInstalled: adapters.length > 0, builtins: BUILTINS.map((name) => ({ name,
      enabled: !(settings.extensions || []).includes(`-builtin:${name}`) })),
      codemode: settings.codemode || {}, defaultTools: settings.defaultTools || [],
      diagnosticEnabled: settings.desktopProviderDiagnostics === true, toolExposure: settings.desktopToolExposure || {},
      implementation: settings.desktopMcpImplementation || (adapters.length ? "adapter" : "native") };
  }

  async configureBuiltin({ name, enabled, codemode, diagnostics, implementation, toolExposure }) {
    const file = path.join(this.getAgentDir(), "settings.json");
    const settings = readJson(file);
    if (implementation) {
      if (!["native", "adapter"].includes(implementation)) throw new Error("MCP 实现无效");
      const saved = settings.desktopMcpAdapterBackup || {};
      if (implementation === "adapter" && !Object.keys(saved).length && !(settings.packages || []).some((entry) => /pi-mcp-adapter/.test(typeof entry === "string" ? entry : entry?.source || ""))) throw new Error("未安装旧 MCP 适配器，不能切换到不可用的实现");
      settings.packages = (settings.packages || []).map((entry) => {
        const source = typeof entry === "string" ? entry : entry?.source;
        if (!/pi-mcp-adapter/.test(source || "")) return entry;
        if (implementation === "native") {
          if (!Object.hasOwn(saved, source)) saved[source] = entry;
          return { ...(typeof entry === "string" ? { source } : entry), extensions: [] };
        }
        return saved[source] || entry;
      });
      settings.desktopMcpAdapterBackup = saved;
      settings.desktopMcpImplementation = implementation;
      settings.extensions = (settings.extensions || []).filter((value) => !["+builtin:mcp", "-builtin:mcp"].includes(value));
      settings.extensions.push(implementation === "native" ? "+builtin:mcp" : "-builtin:mcp");
    }
    if (toolExposure != null) {
      const names = ["browser", "database", "ssh_exec", "ssh_transfer", "remote_pc", "generate_image", "artifact", "memory", "describe_image", "test_run", "todo_batch", "apply_patch"];
      if (!toolExposure || typeof toolExposure !== "object" || Array.isArray(toolExposure) || Object.entries(toolExposure).some(([key, value]) => !names.includes(key) || !["direct", "model-only", "codemode", "deferred", "hidden"].includes(value))) throw new Error("工具暴露策略无效");
      settings.desktopToolExposure = toolExposure;
    }
    if (name) {
      if (!BUILTINS.includes(name) || typeof enabled !== "boolean") throw new Error("无效内置扩展设置");
      settings.extensions = (settings.extensions || []).filter((value) => value !== `+builtin:${name}` && value !== `-builtin:${name}`);
      settings.extensions.push(`${enabled ? "+" : "-"}builtin:${name}`);
    }
    if (codemode) {
      if (!["on", "only"].includes(codemode.mode) || !Number.isSafeInteger(codemode.inlineBudget) || codemode.inlineBudget < 0 || codemode.inlineBudget > 30000) throw new Error("无效 codemode 设置");
      settings.codemode = { ...settings.codemode, ...codemode };
      const tools = (settings.defaultTools || []).filter((value) => !["codemode", "+codemode", "-codemode", "tool_search", "+tool_search", "-tool_search"].includes(value));
      settings.defaultTools = [...tools, codemode.enabled === false ? "-codemode" : "+codemode", codemode.enabled === false ? "-tool_search" : "+tool_search"];
    }
    if (diagnostics != null) { if (typeof diagnostics !== "boolean") throw new Error("诊断开关无效"); settings.desktopProviderDiagnostics = diagnostics; }
    writeJson(file, settings);
    return this.integration();
  }

  async mcpRead(scope) {
    const file = await this.configPath(scope);
    return { file, config: readJson(file) };
  }

  async mcpSave({ scope, text, apply = false, expectedFile }) {
    if (typeof apply !== "boolean") throw new Error("MCP 保存标记必须是布尔值");
    if (typeof text !== "string" || Buffer.byteLength(text) > 1024 * 1024) throw new Error("MCP 配置超过 1MB 或不是文本");
    const file = await this.configPath(scope);
    const config = validateMcp(JSON.parse(text), { scope, otherNames: await this.otherScopeServerNames(scope) });
    if (expectedFile && (typeof expectedFile !== "string" || path.resolve(expectedFile) !== path.resolve(file))) throw new Error("项目或配置范围已切换，请刷新后重试");
    // 预览不会覆盖配置，也不会运行任意服务或展开凭据命令。
    if (!apply) return { file, servers: Object.keys(config.mcpServers), applied: false };
    if (fs.existsSync(file)) fs.copyFileSync(file, `${file}.backup-${Date.now()}`);
    writeJson(file, { ...readJson(file), ...config });
    return { file, servers: Object.keys(config.mcpServers), applied: true };
  }

  /** 另一范围已有的服务名：Pi 合并全局与项目配置后按命名空间判冲突。读不到时不阻断保存。 */
  async otherScopeServerNames(scope) {
    try {
      const { config } = await this.mcpRead(scope === "project" ? "global" : "project");
      return Object.keys(config.mcpServers || {});
    } catch { return []; }
  }

  async mcpRun({ scope, action, name }) {
    if (!["list", "login", "logout", "reconnect"].includes(action)) throw new Error("MCP 操作无效");
    const { config, file } = await this.mcpRead(scope);
    if (action !== "list" && (!/^[A-Za-z0-9_-]+$/.test(name || "") || !Object.hasOwn(config.mcpServers || {}, name))) throw new Error("MCP 服务不存在");
    const cwd = scope === "project" ? path.dirname(path.dirname(file)) : path.dirname(file);
    if (action === "reconnect") return { output: "配置已验证；当前会话重连通过 /mcp reconnect 执行", reconnect: name };
    return this.runCli(["mcp", action, ...(name ? [name] : [])], cwd);
  }

  runTrust(cwd, operation, decision = null) {
    const map = (value) => this.agentRuntime.toAgentPath(value);
    return this.runCli([map(resolvePiSdk(this.resolvePiCli())), map(this.getAgentDir()), map(cwd), operation, JSON.stringify(decision)], cwd,
      path.resolve(__dirname, "../../tools/pi-project-trust.mjs"));
  }

  runCli(args, cwd, entry = this.resolvePiCli()) {
    const { runtimeEnv, nodeExecutable } = nodeRuntimeEnv();
    return new Promise((resolve, reject) => {
      const env = { ...runtimeEnv, PI_CODING_AGENT_DIR: this.getAgentDir(), PI_SKIP_VERSION_CHECK: "1" };
      const launch = this.agentRuntime?.isWsl
        ? this.agentRuntime.launch(this.agentRuntime.resolveNode(), [this.agentRuntime.toAgentPath(entry), ...args],
          { cwd, env: this.agentRuntime.agentEnv({ PI_CODING_AGENT_DIR: this.getAgentDir(), PI_SKIP_VERSION_CHECK: "1" }) })
        : { executable: nodeExecutable(), args: [entry, ...args] };
      const child = this.spawnFn(launch.executable, launch.args, {
        cwd, env,
        stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
      });
      let output = "";
      let stdout = "";
      const stdoutDecoder = new StringDecoder("utf8");
      const stderrDecoder = new StringDecoder("utf8");
      const feed = (decoder) => (chunk) => { output = (output + decoder.write(chunk)).slice(-50000); };
      child.stdout.on("data", (chunk) => { const text = stdoutDecoder.write(chunk); stdout = (stdout + text).slice(-50000); output = (output + text).slice(-50000); });
      child.stderr.on("data", feed(stderrDecoder));
      const timer = setTimeout(() => { child.kill(); reject(new Error("MCP 操作超时")); }, 180000);
      child.on("error", (error) => { clearTimeout(timer); reject(error); });
      child.on("close", (code) => { clearTimeout(timer); const tail = stdoutDecoder.end(); stdout += tail; output += tail + stderrDecoder.end(); resolve({ output, stdout, success: code === 0 }); });
    });
  }

  async catalog() {
    const runtime = await this.runtime({ loadCatalog: true });
    return { models: runtime.getAllModels().filter(m => m.provider !== "openai-codex").map((model) => Object.fromEntries(MODEL_CATALOG_KEYS.filter((key) => model[key] !== undefined).map((key) => [key, model[key]]))),
      credentials: (await runtime.listCredentials()).filter(c => c.providerId !== "openai-codex"), oauthLogins: oauthLogins(runtime) };
  }

  async availableModels(providerId) {
    const runtime = await this.runtime({ loadCatalog: true });
    const { PROVIDER, createChatGPTStore, toModel } = require("./chatgpt-account");
    const models = providerId === PROVIDER ? [] : (await runtime.getAvailable(providerId)).filter(m => m.provider !== "openai-codex" && m.provider !== PROVIDER);
    if (!providerId || providerId === PROVIDER) {
      const current = createChatGPTStore(this.getAgentDir()).current();
      for (const row of current?.models || []) models.push(toModel(row, runtime.getModel("openai", row.id)));
    }
    return models.map((model) => Object.fromEntries(MODEL_CATALOG_KEYS.filter((key) => model[key] !== undefined).map((key) => [key, model[key]])));
  }

  async refreshProviderCatalog(providerId, { force = false } = {}) {
    const runtime = await this.runtime();
    const result = await runtime.refresh({ providers: [providerId], force, signal: AbortSignal.timeout(10000) });
    if (result.aborted || result.errors.size) throw new Error("无法更新模型目录，请检查网络后重试");
  }

  /** 走内核自带的 OAuth 登录：浏览器回调完成即结束；设备码、手动粘贴回调地址之类的交互留给 Pi CLI /login。 */
  async loginOAuth(providerId) {
    const login = OAUTH_LOGINS[providerId];
    if (!login) throw new Error(`不支持在应用内登录：${providerId}`);
    if (this.loginController) throw new Error("已有登录操作进行中");
    const controller = new AbortController(); this.loginController = controller;
    let timedOut = false;
    let openError = null;
    const failOpen = (error) => {
      openError = error instanceof Error ? error : new Error(String(error));
      controller.abort();
    };
    const openUrl = (url) => {
      try { Promise.resolve(this.openExternal(url)).catch(failOpen); }
      catch (error) { failOpen(error); }
    };
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, login.timeoutMs);
    try {
      const runtime = await this.runtime();
      if (!runtime.getProvider?.(providerId)?.auth?.oauth) throw new Error(`当前 Pi 内核不支持 ${login.label} 登录，请先更新内核`);
      await runtime.login(providerId, "oauth", {
        signal: controller.signal,
        notify: (event) => {
          if (event.type === "auth_url") openUrl(event.url);
          if (event.type === "device_code") {
            this.sendToRenderer?.("pi:event", { type: "__openai_device_code__", userCode: event.userCode });
            openUrl(event.verificationUri);
          }
        },
        prompt: (prompt) => {
          if (prompt.type === "select") {
            const option = prompt.options.find((item) => ["browser", "device_code"].includes(item.id));
            if (option) return Promise.resolve(option.id);
          }
          // 浏览器回调完成会中止 manual_code 的等待，不记录任何凭据。
          if (prompt.type === "manual_code") return new Promise((_resolve, reject) => {
            const signals = [prompt.signal, controller.signal].filter(Boolean);
            const onAbort = () => {
              for (const signal of signals) signal.removeEventListener("abort", onAbort);
              reject(new Error("登录已取消"));
            };
            if (signals.some((signal) => signal.aborted)) return onAbort();
            for (const signal of signals) signal.addEventListener("abort", onAbort, { once: true });
          });
          throw new Error(`此登录要求交互 ${prompt.type}，请使用 Pi CLI /login 完成后刷新`);
        },
      });
      if (openError) throw new Error(`无法打开 ${login.label} 登录页：${openError.message}`);
      return { connected: true };
    } catch (error) {
      if (openError) throw new Error(`无法打开 ${login.label} 登录页：${openError.message}`);
      if (timedOut) throw new Error(`${login.label} 登录超时，请重试`);
      throw error;
    } finally { clearTimeout(timer); this.loginController = null; }
  }

  async logoutOAuth(providerId) {
    if (!OAUTH_LOGINS[providerId]) throw new Error(`不支持在应用内登出：${providerId}`);
    await (await this.runtime()).logout(providerId);
  }

  async experimentalStatus() {
    const root = piPackageRoot(this.resolvePiCli());
    const pkg = root ? readJson(path.join(root, "package.json")) : {};
    return { productionBackend: "rpc", experimental: true, available: false,
      reason: "实验 client/server 为 source-only，不进入生产包；使用独立源码探针验证",
      exports: Object.keys(pkg.exports || {}).filter((name) => name.includes("client") || name.includes("experimental")) };
  }
}

module.exports = { BUILTINS, OAUTH_LOGINS, PiServices, readJson, validateMcp, writeJson };
