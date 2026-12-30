// The same scheduler runs Pi, Codex and Antigravity workers, including read-only reviewers.
"use strict";

const crypto = require("node:crypto");
const EventEmitter = require("node:events");
const fs = require("node:fs");
const path = require("node:path");
const { providerBackend } = require("./chat-kernels");
const { PiRpcClient, buildRpcArgs } = require("./rpc-client");
const { errorText } = require("./error-text");
const { isToolApproval } = require("./extensions/tool-policy");

const DEFAULT_MAX_CONCURRENT = 3;
const MAX_CONCURRENT_LIMIT = 6;
const DEFAULT_WAIT_SECONDS = 180;
const MAX_WAIT_SECONDS = 600;
const MAX_RECENT_ACTIVITY = 60;
const MAX_OUTPUT_CHARS = 32000;
const MAX_STORED_WORKERS = 30;
const SPARE_IDLE_TTL_MS = 5 * 60 * 1000;
const WORKER_IDLE_TTL_MS = 3 * 60 * 1000;
const VALID_THINKING_LEVELS = Object.freeze(["default", "off", "minimal", "low", "medium", "high", "xhigh", "max"]);

const WORKER_SYSTEM_PROMPT = [
  "## 协作执行代理角色说明",
  "你当前作为 pi-desktop 协作执行代理（Worker）被主控架构师代理委派执行具体任务。",
  "1. 严格围绕收到的任务范围和验收标准工作，优先读代码、做最小必要改动并跑定向验证。",
  "2. 不要向用户提出等待交互的问题；遇到明确阻塞直接说明原因与现场。",
  "3. 交付结果必须简明结构化：列出修改的文件、核心改动摘要、实际执行的验证命令及结果，以及任何剩余风险。",
].join("\n");

function clampInt(value, min, max, fallback) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.round(num)));
}

function normalizeThinkingLevel(value) {
  const clean = typeof value === "string" ? value.trim().toLowerCase() : "";
  return VALID_THINKING_LEVELS.includes(clean) ? clean : "default";
}

function normalizeSettings(raw = {}, { defaultEnabled = false } = {}) {
  const source = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  return {
    enabled: typeof source.enabled === "boolean" ? source.enabled : defaultEnabled === true,
    provider: typeof source.provider === "string" ? source.provider.trim() : "",
    modelId: typeof source.modelId === "string" ? source.modelId.trim() : "",
    thinkingLevel: normalizeThinkingLevel(source.thinkingLevel),
    allowedProviders: Array.isArray(source.allowedProviders)
      ? [...new Set(source.allowedProviders.filter(p => typeof p === "string" && p.trim()).map(p => p.trim()))] : null,
    allowParentModel: source.allowParentModel !== false,
    lockModel: source.lockModel === true,
    worktreeDefault: source.worktreeDefault === true,
    maxConcurrent: clampInt(source.maxConcurrent, 1, MAX_CONCURRENT_LIMIT, DEFAULT_MAX_CONCURRENT),
  };
}

function pickSmartDefaultModel(catalog, lastPiModel = null) {
  const models = Array.isArray(catalog)
    ? catalog.filter((item) => item && item.provider && item.id)
    : [];
  if (!models.length) return null;

  if (lastPiModel && lastPiModel.provider && lastPiModel.modelId) {
    const matched = models.find((m) => m.provider === lastPiModel.provider && m.id === lastPiModel.modelId);
    if (matched) return { ...matched };
  }

  // 优先匹配主流强编码模型（如 gpt-6.2-sol / codex），否则回退首个可用 Pi 模型
  const preferredPatterns = [
    /gpt[-._\s]*6(?:\.\d+)?[-._\s]*sol/i,
    /\bsol\b/i,
    /codex/i,
    /gpt[-._\s]*[56]/i,
  ];
  for (const pattern of preferredPatterns) {
    const hit = models.find((m) => pattern.test(`${m.id} ${m.name || ""}`));
    if (hit) return { ...hit };
  }
  return { ...models[0] };
}

function textFromMessage(message) {
  if (!message) return "";
  const content = message.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((part) => part && part.type === "text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("\n");
}

function compactText(value, limit = MAX_OUTPUT_CHARS) {
  const text = String(value || "");
  if (text.length <= limit) return text;
  const suffix = "\n...[output truncated]";
  return `${text.slice(0, Math.max(0, limit - suffix.length))}${suffix}`;
}

function summarizeToolCall(name, args) {
  const safeArgs = args && typeof args === "object" ? args : {};
  if (name === "bash") return `$ ${String(safeArgs.command || "").trim().slice(0, 120)}`;
  const target = safeArgs.path || safeArgs.file_path || safeArgs.filePath || safeArgs.pattern || safeArgs.query || safeArgs.command || "";
  const labelMap = {
    read: "读取",
    edit: "编辑",
    write: "写入",
    apply_patch: "补丁",
    grep: "搜索",
    find: "查找",
    ls: "列表",
    test_run: "测试",
  };
  const label = labelMap[name] || name || "工具";
  return target ? `${label} ${String(target).trim().slice(0, 120)}` : label;
}

function extractUsage(rawUsage) {
  if (!rawUsage || typeof rawUsage !== "object") return null;
  const input = Number(rawUsage.input ?? rawUsage.inputTokens) || 0;
  const output = Number(rawUsage.output ?? rawUsage.outputTokens) || 0;
  const cacheRead = Number(rawUsage.cacheRead ?? rawUsage.cacheReadTokens ?? rawUsage.cachedReadTokens) || 0;
  const cacheWrite = Number(rawUsage.cacheWrite ?? rawUsage.cacheWriteTokens ?? rawUsage.cachedWriteTokens) || 0;
  const cost = Number(rawUsage.cost && typeof rawUsage.cost === "object" ? rawUsage.cost.total : rawUsage.cost) || 0;
  return { input, output, cacheRead, cacheWrite, cost };
}

/**
 * 解析模型规格：支持单独传 provider + modelId，也支持字符串 "provider/modelId"（modelId 本身可能含 `/`，例如
 * `myown/codex/gpt-6.2-sol`）、仅传 modelId、或按显示名称模糊匹配。
 */
function resolveModelFromCatalog(catalog, { provider = "", modelId = "", model = "" } = {}) {
  const models = Array.isArray(catalog)
    ? catalog.filter((item) => item && item.provider && item.id)
    : [];
  const cleanProvider = typeof provider === "string" ? provider.trim() : "";
  const cleanModelId = typeof modelId === "string" ? modelId.trim() : "";
  const cleanModel = typeof model === "string" ? model.trim() : "";

  if (cleanProvider && cleanModelId) {
    const exact = models.find((m) => m.provider === cleanProvider && m.id === cleanModelId);
    if (exact) return { ...exact };
    return { provider: cleanProvider, id: cleanModelId, name: cleanModelId };
  }

  const query = cleanModel || cleanModelId;
  if (!query) return null;

  // 1. 精确匹配 `${provider}/${id}`（即使 id 本身包含 `/` 也安全）
  const exactFull = models.find((m) => `${m.provider}/${m.id}` === query);
  if (exactFull) return { ...exactFull };

  // 2. 忽略大小写匹配 `${provider}/${id}`、id 或 name
  const lower = query.toLowerCase();
  const ciFull = models.find((m) => `${m.provider}/${m.id}`.toLowerCase() === lower);
  if (ciFull) return { ...ciFull };
  const byId = models.find((m) => m.id.toLowerCase() === lower && (!cleanProvider || m.provider === cleanProvider));
  if (byId) return { ...byId };
  const byName = models.find((m) => String(m.name || "").toLowerCase() === lower && (!cleanProvider || m.provider === cleanProvider));
  if (byName) return { ...byName };

  // 3. 按尾部后缀或子串匹配（例如 "gpt-6.2-sol" 命中 "codex/gpt-6.2-sol"）
  const bySuffix = models.find((m) => m.id.toLowerCase().endsWith(`/${lower}`) && (!cleanProvider || m.provider === cleanProvider));
  if (bySuffix) return { ...bySuffix };
  const byContains = models.find((m) =>
    (m.id.toLowerCase().includes(lower) || String(m.name || "").toLowerCase().includes(lower))
    && (!cleanProvider || m.provider === cleanProvider));
  if (byContains) return { ...byContains };

  // 4. 若带有斜杠且前缀匹配某个已知 provider，拆成 provider + remainder
  const slashIdx = query.indexOf("/");
  if (slashIdx > 0) {
    const head = query.slice(0, slashIdx);
    const tail = query.slice(slashIdx + 1);
    const knownProviders = new Set(models.map((m) => m.provider));
    if (knownProviders.has(head) && tail) {
      return { provider: head, id: tail, name: tail };
    }
  }
  return null;
}

class PiWorkerManager extends EventEmitter {
  constructor({
    configStore = null,
    resolvePiCli = () => null,
    createClient = () => new PiRpcClient(),
    getRpcEnvironment = () => ({}),
    getDefaultCwd = () => process.cwd(),
    getPiModels = () => [],
    getParentModel = () => null,
    getNativeModels = () => [],
    refreshNativeModels = null,
    getExternalEnvironment = () => ({}),
    worktreeService = null,
    sendToRenderer = () => {},
    now = () => Date.now(),
    buildArgs = null,
    workerIdleTtlMs = WORKER_IDLE_TTL_MS,
  } = {}) {
    super();
    this.configStore = configStore;
    this.resolvePiCli = resolvePiCli;
    this.createClient = createClient;
    this.getRpcEnvironment = getRpcEnvironment;
    this.getDefaultCwd = getDefaultCwd;
    this.getPiModels = getPiModels;
    this.getParentModel = getParentModel;
    this.getNativeModels = getNativeModels;
    this.refreshNativeModels = refreshNativeModels;
    this.getExternalEnvironment = getExternalEnvironment;
    this.worktreeService = worktreeService;
    this.sendToRenderer = sendToRenderer;
    this.now = now;
    this.buildArgs = typeof buildArgs === "function"
      ? buildArgs
      : (cliPath, mapPath) => [
        ...buildRpcArgs(cliPath, mapPath),
        "--no-session",
        "--append-system-prompt",
        WORKER_SYSTEM_PROMPT,
      ];

    this.workers = new Map();
    this.workerOrder = [];
    this.warmSpare = null;
    this.warmSpareInflight = null;
    this.warmSpareEpoch = 0;
    this.startingReserved = 0;
    this.disposed = false;
    this.workerIdleTtlMs = Math.max(0, Number(workerIdleTtlMs) || 0);
    this.enablePrewarm = true;
  }

  _readLastPiModel() {
    if (!this.configStore) return null;
    if (typeof this.configStore.getLastPiSelectedModel === "function") {
      return this.configStore.getLastPiSelectedModel();
    }
    const raw = typeof this.configStore.load === "function" ? this.configStore.load() : null;
    const saved = raw && raw.lastPiSelectedModel;
    if (saved && typeof saved === "object" && saved.provider && saved.provider !== "antigravity-acp" && saved.modelId) {
      return { provider: String(saved.provider), modelId: String(saved.modelId) };
    }
    return null;
  }

  readSettings() {
    const raw = this.configStore && typeof this.configStore.load === "function"
      ? this.configStore.load().acpOrchestration
      : null;
    return normalizeSettings(raw, { defaultEnabled: false });
  }

  configure(patch = {}) {
    if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
      throw new Error("无效的协作配置");
    }
    const previous = this.readSettings();
    const next = normalizeSettings({ ...previous, ...patch });
    if (patch.allowedProviders !== undefined && patch.allowedProviders !== null && !Array.isArray(patch.allowedProviders))
      throw new Error("供应商范围无效");
    if (next.lockModel && (!next.provider || !next.modelId || !this.resolveDefaultModel(next)))
      throw new Error("请先选择允许使用的默认模型再锁定");
    if (this.configStore && typeof this.configStore.update === "function") {
      this.configStore.update((config) => {
        config.acpOrchestration = next;
      });
    }
    if (!next.enabled) {
      this._disposeWarmSpare();
    } else if (JSON.stringify(previous.allowedProviders) !== JSON.stringify(next.allowedProviders) ||
      previous.allowParentModel !== next.allowParentModel || previous.lockModel !== next.lockModel ||
      previous.provider !== next.provider || previous.modelId !== next.modelId || previous.thinkingLevel !== next.thinkingLevel) {
      this._disposeWarmSpare();
    }
    const status = this.getStatus();
    this.emit("settings_changed", { previous, next, status });
    this._emitRenderer("pi-worker:status", status);
    return status;
  }

  listAvailableModels() {
    const raw = typeof this.getPiModels === "function" ? this.getPiModels() : [];
    const out = [];
    const seen = new Set();
    for (const model of [...(Array.isArray(raw) ? raw : []), ...this.getNativeModels()]) {
      if (!model || typeof model !== "object" || !model.provider || !model.id) continue;
      const key = `${model.provider}/${model.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        provider: String(model.provider),
        id: String(model.id),
        name: String(model.name || model.id),
        reasoning: model.reasoning === true,
        ...(Number.isFinite(model.contextWindow) ? { contextWindow: model.contextWindow } : {}),
      });
    }
    return out;
  }

  resolveDefaultModel(settings = this.readSettings()) {
    const catalog = this.listAvailableModels().filter(m => !settings.allowedProviders || settings.allowedProviders.includes(m.provider));
    if (settings.provider && settings.modelId) {
      return catalog.find(m => m.provider === settings.provider && m.id === settings.modelId) || null;
    }
    if (settings.modelId) {
      return resolveModelFromCatalog(catalog, { model: settings.modelId });
    }
    return pickSmartDefaultModel(catalog, this._readLastPiModel());
  }

  _disposeWarmSpare() {
    this.warmSpareEpoch += 1;
    const spare = this.warmSpare;
    this.warmSpare = null;
    if (spare) {
      if (spare.timer) clearTimeout(spare.timer);
      try { spare.client?.stop(); } catch { /* ignore */ }
    }
  }

  _clearWorkerIdleTimer(worker) {
    if (worker && worker.idleTimer) {
      clearTimeout(worker.idleTimer);
      worker.idleTimer = null;
    }
  }

  _scheduleWorkerIdleStop(worker) {
    this._clearWorkerIdleTimer(worker);
    if (!worker || !worker.client || !worker.client.running || !(this.workerIdleTtlMs > 0)) return;
    worker.idleTimer = setTimeout(() => {
      worker.idleTimer = null;
      if (worker.status === "running" || worker.status === "starting") return;
      try { worker.client?.stop(); } catch { /* ignore */ }
    }, this.workerIdleTtlMs);
    if (typeof worker.idleTimer.unref === "function") worker.idleTimer.unref();
  }

  /** 后台静默预热 1 个空闲 Pi Worker（已选好默认执行模型），委派时毫秒级秒启。 */
  async prewarm(cwd = "") {
    if (this.disposed || !this.enablePrewarm) return false;
    const settings = this.readSettings();
    if (!settings.enabled || settings.worktreeDefault) return false;
    const cliPath = this.resolvePiCli();
    if (!cliPath) return false;
    const targetModel = this.resolveDefaultModel(settings);
    if (!targetModel || providerBackend(targetModel.provider) !== "pi") return false;

    let resolvedCwd;
    try {
      resolvedCwd = this._resolveTargetCwd(cwd);
    } catch {
      return false;
    }

    if (
      this.warmSpare
      && this.warmSpare.client?.running
      && this.warmSpare.cwd === resolvedCwd
      && this.warmSpare.provider === targetModel.provider
      && this.warmSpare.modelId === targetModel.id
    ) {
      return true;
    }

    if (this.warmSpareInflight) return this.warmSpareInflight;

    this._disposeWarmSpare();
    const epoch = this.warmSpareEpoch;
    const task = (async () => {
      const client = this.createClient();
      try {
        client.start({
          cwd: resolvedCwd,
          cliPath,
          env: this.getRpcEnvironment(),
          buildArgs: this.buildArgs,
        });
        const stateRes = await client.sendCommand({ type: "get_state" }, { timeoutMs: 30000 });
        if (!stateRes || !stateRes.success) throw new Error("prewarm get_state failed");

        let modelName = targetModel.name || targetModel.id;
        const current = stateRes.data && stateRes.data.model;
        if (!current || current.provider !== targetModel.provider || current.id !== targetModel.id) {
          const setRes = await client.sendCommand({
            type: "set_model",
            provider: targetModel.provider,
            modelId: targetModel.id,
          }, { timeoutMs: 20000 });
          if (!setRes || !setRes.success) throw new Error("prewarm set_model failed");
          if (setRes.data && setRes.data.name) modelName = setRes.data.name;
        }
        if (settings.thinkingLevel && settings.thinkingLevel !== "default") {
          await client.sendCommand({ type: "set_thinking_level", level: settings.thinkingLevel }, { timeoutMs: 10000 }).catch(() => {});
        }
        if (!client.running || this.disposed || this.warmSpareEpoch !== epoch || !this.readSettings().enabled) {
          try { client.stop(); } catch { /* ignore */ }
          return false;
        }

        const spare = {
          client,
          cwd: resolvedCwd,
          provider: targetModel.provider,
          modelId: targetModel.id,
          modelName,
          thinkingLevel: settings.thinkingLevel,
          timer: null,
        };
        spare.timer = setTimeout(() => {
          if (this.warmSpare === spare) this._disposeWarmSpare();
        }, SPARE_IDLE_TTL_MS);
        if (typeof spare.timer.unref === "function") spare.timer.unref();

        client.once("exit", () => {
          if (this.warmSpare === spare) {
            if (spare.timer) clearTimeout(spare.timer);
            this.warmSpare = null;
          }
        });
        this.warmSpare = spare;
        return true;
      } catch {
        try { client.stop(); } catch { /* ignore */ }
        return false;
      } finally {
        if (this.warmSpareInflight === task) this.warmSpareInflight = null;
      }
    })();

    this.warmSpareInflight = task;
    return task;
  }

  _claimWarmSpare(cwd) {
    const spare = this.warmSpare;
    if (!spare || !spare.client?.running || spare.cwd !== cwd) return null;
    this.warmSpare = null;
    if (spare.timer) clearTimeout(spare.timer);
    return spare;
  }

  getStatus() {
    const settings = this.readSettings();
    const models = this.listAvailableModels();
    const resolvedModel = this.resolveDefaultModel(settings);
    const workers = this.listWorkers();
    const runningCount = workers.filter((w) => w.status === "starting" || w.status === "running").length;
    return {
      ok: true,
      enabled: settings.enabled,
      allowedProviders: settings.allowedProviders,
      allowParentModel: settings.allowParentModel,
      lockModel: settings.lockModel,
      provider: settings.provider,
      modelId: settings.modelId,
      thinkingLevel: settings.thinkingLevel,
      worktreeDefault: settings.worktreeDefault,
      maxConcurrent: settings.maxConcurrent,
      resolvedModel,
      piAvailable: !!this.resolvePiCli(),
      modelCount: models.length,
      runningCount,
      workers,
    };
  }

  _emitRenderer(channel, payload) {
    try {
      this.sendToRenderer(channel, payload);
    } catch {
      /* 窗口尚未就绪或已关闭 */
    }
  }

  _emitWorkerUpdate(worker, eventType = "update") {
    const snapshot = this._snapshotWorker(worker, { includeMessages: false });
    const fullSnapshot = this._snapshotWorker(worker, { includeMessages: true });
    this.emit("worker_update", { type: eventType, worker: fullSnapshot });
    this._emitRenderer("pi-worker:event", {
      type: eventType,
      worker: snapshot,
      subagent: this.toSubagentDetails(worker),
    });
  }

  _activeWorkerCount() {
    let count = 0;
    for (const worker of this.workers.values()) {
      if (worker.status === "starting" || worker.status === "running") count += 1;
    }
    return count;
  }

  _pruneFinishedWorkers() {
    while (this.workerOrder.length > MAX_STORED_WORKERS) {
      const candidateId = this.workerOrder.find((id) => {
        const w = this.workers.get(id);
        return w && w.status !== "starting" && w.status !== "running";
      });
      if (!candidateId) break;
      const victim = this.workers.get(candidateId);
      if (victim) {
        this._clearWorkerIdleTimer(victim);
        try { victim.client?.stop(); } catch { /* ignore */ }
      }
      this.workers.delete(candidateId);
      this.workerOrder = this.workerOrder.filter((id) => id !== candidateId);
    }
  }

  _snapshotWorker(worker, { includeMessages = false } = {}) {
    if (!worker) return null;
    const endedAt = worker.endedAt || (worker.status === "running" || worker.status === "starting" ? null : this.now());
    const durationSec = worker.startedAt
      ? Math.max(0, ((endedAt || this.now()) - worker.startedAt) / 1000)
      : 0;
    return {
      id: worker.id, kernel: worker.kernel, lastActivity: worker.lastActivity || worker.startedAt,
      title: worker.title,
      role: worker.role,
      task: worker.task,
      status: worker.status,
      provider: worker.provider,
      modelId: worker.modelId,
      modelName: worker.modelName,
      thinkingLevel: worker.thinkingLevel,
      cwd: worker.cwd,
      requestedCwd: worker.requestedCwd,
      worktree: worker.worktree ? { ...worker.worktree } : null,
      parentSessionFile: worker.parentSessionFile || null,
      startedAt: worker.startedAt,
      endedAt,
      durationSec: Number(durationSec.toFixed(2)),
      turnCount: worker.turnCount,
      currentActivity: worker.currentActivity || "",
      recentActivityTotal: worker.recentActivityTotal,
      recentActivity: worker.recentActivity.slice(-20),
      finalOutput: worker.finalOutput || "",
      error: worker.error || null,
      usage: { ...worker.usage },
      canFollowUp: !!(worker.client && worker.client.running && worker.status !== "aborted"),
      ...(includeMessages ? { messages: worker.messages.slice(-40) } : {}),
    };
  }

  /** 将 Worker 状态转换成与 SubagentPanel 兼容的结构化 details */
  toSubagentDetails(worker) {
    const exitCode = worker.status === "completed"
      ? 0
      : worker.status === "failed" || worker.status === "aborted"
        ? 1
        : -1;
    const stopReason = worker.status === "aborted"
      ? "aborted"
      : worker.status === "failed"
        ? "error"
        : worker.status === "completed"
          ? "stop"
          : null;
    const modelLabel = worker.modelName || worker.modelId || "Pi Worker";
    const agentLabel = worker.role && worker.role !== modelLabel
      ? `${worker.role} (${modelLabel})`
      : modelLabel;
    return {
      mode: "single",
      agentScope: "pi-worker",
      workerId: worker.id,
      results: [{
        agent: agentLabel,
        task: worker.task,
        exitCode,
        stopReason,
        errorMessage: worker.error || "",
        actualProvider: worker.provider,
        actualModel: worker.modelId,
        model: worker.modelName || worker.modelId,
        thinkingLevel: worker.thinkingLevel !== "default" ? worker.thinkingLevel : "",
        finalOutput: worker.finalOutput || "",
        recentActivityTotal: worker.recentActivityTotal,
        recentActivity: worker.recentActivity.slice(-MAX_RECENT_ACTIVITY),
        messages: worker.messages.slice(-40),
        usage: {
          turns: worker.turnCount,
          input: worker.usage.input,
          output: worker.usage.output,
          cacheRead: worker.usage.cacheRead,
          cost: worker.usage.cost,
        },
        worktree: worker.worktree ? { ...worker.worktree } : null,
      }],
    };
  }

  listWorkers() {
    return [...this.workerOrder]
      .reverse()
      .map((id) => this.workers.get(id))
      .filter(Boolean)
      .map((worker) => this._snapshotWorker(worker, { includeMessages: false }));
  }

  getWorker(workerId, { includeMessages = true } = {}) {
    const worker = this.workers.get(String(workerId || "").trim());
    if (!worker) return null;
    return {
      worker: this._snapshotWorker(worker, { includeMessages }),
      subagent: this.toSubagentDetails(worker),
    };
  }

  _recordActivity(worker, item) {
    worker.recentActivityTotal += 1;
    worker.recentActivity.push(item);
    if (worker.recentActivity.length > MAX_RECENT_ACTIVITY) {
      worker.recentActivity.shift();
    }
  }

  permittedModels(parentSessionFile = null, settings = this.readSettings()) {
    const parent = settings.allowParentModel || !parentSessionFile ? null : this.getParentModel(parentSessionFile);
    if (!settings.allowParentModel && parentSessionFile && (!parent?.id || !parent.provider)) return [];
    return this.listAvailableModels().filter(m =>
      (!settings.allowedProviders || settings.allowedProviders.includes(m.provider)) &&
      (!settings.lockModel || (m.provider === settings.provider && m.id === settings.modelId)) &&
      !(parent && parent.provider === m.provider && parent.id === m.id));
  }

  _assertAllowed(model, file) {
    if (!this.permittedModels(file).some(m => m.provider === model.provider && m.id === (model.id || model.modelId)))
      throw new Error("协作模型受限或不可用，请检查供应商、父模型权限和默认模型锁定。");
  }

  _resolveTargetModel({ parentSessionFile = null, provider = "", modelId = "", model = "" } = {}) {
    const settings = this.readSettings();
    const catalog = this.listAvailableModels();
    const requested = resolveModelFromCatalog(catalog, { provider, modelId, model });
    if (requested) {
      this._assertAllowed(requested, parentSessionFile);
      return requested;
    }
    if (provider || modelId || model) {
      const label = [provider, modelId || model].filter(Boolean).join("/");
      throw new Error(`未找到匹配的执行模型：${label}。请先调用 pi_worker_list_models 查看可用模型。`);
    }
    const fallback = this.resolveDefaultModel(settings);
    if (!fallback) {
      throw new Error("请先在协作设置中选择可用的执行模型。");
    }
    this._assertAllowed(fallback, parentSessionFile);
    return fallback;
  }

  _resolveTargetCwd(cwd) {
    const raw = typeof cwd === "string" && cwd.trim() ? cwd.trim() : this.getDefaultCwd();
    const resolved = path.resolve(raw || process.cwd());
    if (!fs.existsSync(resolved)) {
      throw new Error(`目标工作目录不存在：${resolved}`);
    }
    return resolved;
  }

  async _prepareWorktree(baseCwd, title) {
    if (!this.worktreeService || typeof this.worktreeService.create !== "function") {
      throw new Error("当前环境未启用 Git Worktree 服务，无法创建隔离工作树");
    }
    const slugBase = String(title || "worker")
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 24) || "worker";
    const uniqueSuffix = crypto.randomBytes(2).toString("hex");
    const name = `w-${slugBase}-${uniqueSuffix}`.slice(0, 38);
    const record = await this.worktreeService.create({ project: baseCwd, name });
    return {
      cwd: record.cwd,
      dir: record.dir,
      branch: record.branch,
      base: record.base,
      name: record.name,
    };
  }

  _checkCapacity(settings) {
    if (this.disposed) throw new Error("调度器正在退出");
    if (this._activeWorkerCount() + this.startingReserved >= settings.maxConcurrent) {
      throw new Error("同时运行的 Worker 已达到上限（" + settings.maxConcurrent + " 个），请等待任务完成或中止其他任务。");
    }
  }

  async startWorker({
    task,
    title = "",
    role = "",
    cwd = "",
    provider = "",
    modelId = "",
    model = "",
    thinkingLevel = "",
    worktree = null,
    parentSessionFile = null,
  } = {}) {
    const prompt = typeof task === "string" ? task.trim() : "";
    if (!prompt) throw new Error("缺少任务描述 task");

    const settings = this.readSettings();
    this._checkCapacity(settings);
    const requestedProvider = provider || (model ? String(model).split("/")[0] : settings.provider);
    if (this.refreshNativeModels && providerBackend(requestedProvider) !== "pi" &&
        !this.getNativeModels().some(entry => entry.provider === requestedProvider)) {
      await this.refreshNativeModels(requestedProvider);
      this._checkCapacity(this.readSettings());
    }
    const targetModel = this._resolveTargetModel({ provider, modelId, model, parentSessionFile });
    const kernel = providerBackend(targetModel.provider);
    const cliPath = kernel === "pi" ? this.resolvePiCli() : null;
    if (kernel === "pi" && !cliPath) throw new Error("内置 Pi 运行时不可用，无法启动 Worker");
    const verifier = /^@?verifier$/i.test(String(role).trim());
    const resolvedThinking = thinkingLevel
      ? normalizeThinkingLevel(thinkingLevel)
      : settings.thinkingLevel;
    const requestedCwd = this._resolveTargetCwd(cwd);
    const useWorktree = typeof worktree === "boolean" ? worktree : settings.worktreeDefault;

    // 同步预占并发槽位，避免并发异步创建 worktree 时绕过 maxConcurrent 上限
    this.startingReserved += 1;
    let effectiveCwd = requestedCwd;
    let worktreeInfo = null;
    try {
      if (useWorktree) {
        worktreeInfo = await this._prepareWorktree(requestedCwd, title || role);
        effectiveCwd = worktreeInfo.cwd;
      }
    } catch (error) {
      this.startingReserved = Math.max(0, this.startingReserved - 1);
      throw error;
    }

    const workerId = `w_${crypto.randomBytes(4).toString("hex")}`;
    const workerTitle = String(title || "").trim() || prompt.replace(/\s+/g, " ").slice(0, 48);
    const workerRole = String(role || "").trim() || targetModel.name || targetModel.id;

    const claimedSpare = kernel === "pi" && !verifier && this._claimWarmSpare(effectiveCwd);
    let client;
    try {
      if (this.disposed) throw new Error("调度器正在退出");
      client = claimedSpare ? claimedSpare.client : this.createClient(kernel, { verifier });
    } catch (error) {
      this.startingReserved--;
      throw error;
    }
    const worker = {
      id: workerId, kernel, verifier,
      title: workerTitle,
      role: workerRole,
      task: prompt,
      status: "starting",
      provider: targetModel.provider,
      modelId: targetModel.id,
      modelName: (claimedSpare && claimedSpare.provider === targetModel.provider && claimedSpare.modelId === targetModel.id && claimedSpare.modelName)
        || targetModel.name
        || targetModel.id,
      thinkingLevel: resolvedThinking,
      cwd: effectiveCwd,
      requestedCwd,
      worktree: worktreeInfo,
      parentSessionFile: parentSessionFile || null,
      client,
      startedAt: this.now(),
      endedAt: null,
      turnCount: 0,
      currentActivity: claimedSpare ? "已就绪，正在派发任务…" : "正在启动 Pi Worker…",
      recentActivityTotal: 0,
      recentActivity: [],
      messages: [],
      finalOutput: "",
      error: null,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
      turnWaiters: [],
      activeTurnPromise: null,
      activeTurnResolve: null,
      idleTimer: null,
      lastProgressBroadcastAt: 0,
    };

    this.workers.set(workerId, worker);
    this.startingReserved = Math.max(0, this.startingReserved - 1);
    this.workerOrder.push(workerId);
    this._pruneFinishedWorkers();
    this._attachClientEvents(worker);
    this._emitWorkerUpdate(worker, "started");

    try {
      if (claimedSpare) {
        if (claimedSpare.provider !== worker.provider || claimedSpare.modelId !== worker.modelId) {
          const setRes = await client.sendCommand({
            type: "set_model",
            provider: worker.provider,
            modelId: worker.modelId,
          }, { timeoutMs: 20000 });
          if (!setRes || !setRes.success) {
            throw new Error((setRes && setRes.error) || `切换到模型 ${worker.provider}/${worker.modelId} 失败`);
          }
          if (setRes.data && setRes.data.name) worker.modelName = setRes.data.name;
        }
        if (worker.thinkingLevel && worker.thinkingLevel !== "default" && worker.thinkingLevel !== claimedSpare.thinkingLevel) {
          await client.sendCommand({
            type: "set_thinking_level",
            level: worker.thinkingLevel,
          }, { timeoutMs: 10000 }).catch(() => { /* ignore */ });
        }
      } else {
        client.start({
          cwd: effectiveCwd, cliPath,
          initialModelId: worker.modelId, initialThinkingLevel: resolvedThinking === "default" ? null : resolvedThinking,
          env: kernel === "pi" ? this.getRpcEnvironment() : this.getExternalEnvironment(),
          buildArgs: verifier ? (cli, map) => [map(cli), "--mode", "rpc", "--no-session", "--no-mcp", "--no-extensions",
            "--no-skills", "--tools", "read,grep,find,ls", "--append-system-prompt", WORKER_SYSTEM_PROMPT,
            ...(worker.provider === "pi-chatgpt" ? ["--extension", map(path.join(__dirname, "extensions", "chatgpt.ts"))] : [])] : this.buildArgs,
        });

        const stateRes = await client.sendCommand({ type: "get_state" }, { timeoutMs: 30000 });
        if (!stateRes || !stateRes.success) {
          throw new Error((stateRes && stateRes.error) || "Pi Worker 初始化失败");
        }

        const current = stateRes.data && stateRes.data.model;
        if (!current || current.provider !== worker.provider || current.id !== worker.modelId) {
          const setRes = await client.sendCommand({
            type: "set_model",
            provider: worker.provider,
            modelId: worker.modelId,
          }, { timeoutMs: 20000 });
          if (!setRes || !setRes.success) {
            throw new Error((setRes && setRes.error) || `切换到模型 ${worker.provider}/${worker.modelId} 失败`);
          }
          if (setRes.data && setRes.data.name) worker.modelName = setRes.data.name;
        }

        if (worker.thinkingLevel && worker.thinkingLevel !== "default") {
          await client.sendCommand({
            type: "set_thinking_level",
            level: worker.thinkingLevel,
          }, { timeoutMs: 10000 }).catch(() => { /* 模型不支持思考档位时静默忽略 */ });
        }
      }

      if (verifier && kernel === "codex") worker.client.session.permissionMode = "read-only";
      if (verifier && kernel === "antigravity-acp" && client.acpState.currentMode !== "plan") throw new Error("无法进入 ACP 计划模式");
      await this._dispatchPrompt(worker, (verifier ? "@verifier 只读审查，按严重程度列出证据和复现步骤，不改文件。\n" : "") + prompt);
      // 消耗了热备后，后台静默补充下一个（仅非 worktree 且未达并发上限时）
      if (claimedSpare && !useWorktree && this._activeWorkerCount() < settings.maxConcurrent) {
        this.prewarm(requestedCwd).catch(() => {});
      }
      return this._snapshotWorker(worker, { includeMessages: false });
    } catch (error) {
      worker.status = "failed";
      worker.error = errorText(error);
      worker.endedAt = this.now();
      worker.currentActivity = `启动失败：${worker.error}`;
      try { client.stop(); } catch { /* ignore */ }
      this._resolveTurnWaiters(worker);
      this._emitWorkerUpdate(worker, "failed");
      throw error;
    }
  }

  _attachClientEvents(worker) {
    const client = worker.client;

    client.on("event", (event) => {
      if (!event || typeof event !== "object") return;
      this._handleWorkerEvent(worker, event);
    });

    client.on("exit", (info) => {
      this._clearWorkerIdleTimer(worker);
      if (worker.status === "running" || worker.status === "starting") {
        if (info && info.intentional) {
          worker.status = "aborted";
          worker.currentActivity = "已停止";
        } else {
          worker.status = "failed";
          const stderr = info && info.stderr ? info.stderr.trim().slice(-600) : "";
          worker.error = stderr || `Pi Worker 进程异常退出（code=${info?.code}, signal=${info?.signal}）`;
          worker.currentActivity = "异常退出";
        }
        worker.endedAt = this.now();
        this._resolveTurnWaiters(worker);
        this._emitWorkerUpdate(worker, worker.status);
      }
    });
  }

  _handleWorkerEvent(worker, event) {
    worker.lastActivity = this.now();
    if (event.type === "extension_ui_request") {
      // 完全权限只适用于普通 Worker 的工具授权，不能代替用户作答或放开只读审查。
      if (["select", "confirm", "input", "editor"].includes(event.method) && event.id) {
        const allow = worker.kernel === "pi" && !worker.verifier && worker.status === "running" &&
          isToolApproval(event) && this.configStore?.getFullAccess?.() === true;
        const response = event.method === "confirm"
          ? { type: "extension_ui_response", id: event.id, confirmed: allow, cancelled: !allow }
          : { type: "extension_ui_response", id: event.id, cancelled: true };
        worker.client.sendCommand(response).catch(() => { /* ignore */ });
      }
      return;
    }

    if (event.type === "agent_start") {
      worker.status = "running";
      worker.endedAt = null;
      worker.error = null;
      worker.currentActivity = "正在思考…";
      this._emitWorkerUpdate(worker, "progress");
      return;
    }

    if (event.type === "tool_execution_start") {
      const toolName = String(event.toolName || "tool");
      const args = event.args && typeof event.args === "object" ? event.args : {};
      worker.currentActivity = summarizeToolCall(toolName, args);
      this._recordActivity(worker, {
        type: "toolCall",
        toolCallId: event.toolCallId || "",
        name: toolName,
        args,
        timestamp: this.now(),
      });
      this._emitWorkerUpdate(worker, "progress");
      return;
    }

    if (event.type === "tool_execution_end") {
      const toolName = String(event.toolName || "tool");
      const result = event.result && typeof event.result === "object" ? event.result : {};
      const text = compactText(textFromMessage(result), 8000);
      if (text) {
        worker.messages.push({
          role: "toolResult",
          toolCallId: event.toolCallId || "",
          toolName,
          content: [{ type: "text", text }],
          isError: event.isError === true,
        });
        if (worker.messages.length > 60) worker.messages.shift();
      }
      worker.currentActivity = event.isError ? `${toolName} 失败，正在处理…` : "正在继续分析…";
      this._emitWorkerUpdate(worker, "progress");
      return;
    }

    if (event.type === "message_end" && event.message) {
      const msg = event.message;
      if (msg.role === "assistant") {
        worker.turnCount += 1;
        const usage = extractUsage(msg.usage);
        if (usage) {
          worker.usage.input += usage.input;
          worker.usage.output += usage.output;
          worker.usage.cacheRead += usage.cacheRead;
          worker.usage.cacheWrite += usage.cacheWrite;
          worker.usage.cost += usage.cost;
        }
        const text = textFromMessage(msg).trim();
        if (text) {
          worker.finalOutput = compactText(text);
          this._recordActivity(worker, {
            type: "text",
            text: compactText(text, 4000),
            timestamp: this.now(),
          });
        }
        if (msg.stopReason === "error" && msg.errorMessage) {
          worker.error = String(msg.errorMessage);
        }
        worker.messages.push({
          role: "assistant",
          content: Array.isArray(msg.content) ? msg.content : (text ? [{ type: "text", text }] : []),
          stopReason: msg.stopReason || "stop",
          ...(msg.errorMessage ? { errorMessage: msg.errorMessage } : {}),
        });
        if (worker.messages.length > 60) worker.messages.shift();
        this._emitWorkerUpdate(worker, "progress");
      }
      return;
    }

    if (event.type === "message_update" && event.assistantMessageEvent) {
      const now = this.now();
      if (now - worker.lastProgressBroadcastAt >= 600) {
        worker.lastProgressBroadcastAt = now;
        const ev = event.assistantMessageEvent;
        if (ev.type === "thinking_delta") worker.currentActivity = "正在深度推理…";
        else if (ev.type === "text_delta") worker.currentActivity = "正在输出结论…";
        this._emitWorkerUpdate(worker, "progress");
      }
      return;
    }

    if (event.type === "agent_end") {
      if (event.willRetry || event.autoRetryPending) return;
      if (worker.status === "aborted") {
        worker.endedAt = this.now();
        this._clearWorkerIdleTimer(worker);
        try { worker.client?.stop(); } catch { /* ignore */ }
        this._resolveTurnWaiters(worker);
        this._emitWorkerUpdate(worker, "aborted");
        return;
      }
      if (event.error || worker.error) {
        worker.status = "failed";
        worker.error = worker.error || errorText(event.error);
        worker.currentActivity = "执行失败";
        this._clearWorkerIdleTimer(worker);
        try { worker.client?.stop(); } catch { /* ignore */ }
      } else {
        worker.status = "completed";
        worker.currentActivity = "已完成";
        this._scheduleWorkerIdleStop(worker);
      }
      worker.endedAt = this.now();
      this._resolveTurnWaiters(worker);
      this._emitWorkerUpdate(worker, worker.status);
    }
  }

  _dispatchPrompt(worker, message) {
    this._assertAllowed({ provider: worker.provider, id: worker.modelId }, worker.parentSessionFile);
    this._clearWorkerIdleTimer(worker);
    worker.status = "running";
    worker.endedAt = null;
    worker.error = null;
    worker.currentActivity = "正在分析任务…";

    worker.activeTurnPromise = new Promise((resolve) => {
      worker.activeTurnResolve = resolve;
    });

    return worker.client.sendCommand({ type: "prompt", message }, { timeoutMs: 30000 }).then((res) => {
      if (!res || !res.success) {
        throw new Error((res && res.error) || "发送任务给 Pi Worker 失败");
      }
      this._emitWorkerUpdate(worker, "running");
      return res;
    });
  }

  _resolveTurnWaiters(worker) {
    if (worker.activeTurnResolve) {
      const resolve = worker.activeTurnResolve;
      worker.activeTurnResolve = null;
      worker.activeTurnPromise = null;
      resolve(this._snapshotWorker(worker, { includeMessages: false }));
    }
    if (worker.turnWaiters.length) {
      const waiters = worker.turnWaiters.splice(0, worker.turnWaiters.length);
      for (const resolve of waiters) resolve(worker);
    }
  }

  async waitForWorkers(workerIds, { waitSeconds = DEFAULT_WAIT_SECONDS, mode = "all", signal = null } = {}) {
    const ids = (Array.isArray(workerIds) ? workerIds : [workerIds])
      .map((id) => String(id || "").trim())
      .filter(Boolean);
    if (!ids.length) throw new Error("缺少要等待的 workerId");

    const targets = ids.map((id) => {
      const worker = this.workers.get(id);
      if (!worker) throw new Error(`未找到 Worker：${id}`);
      return worker;
    });

    const timeoutMs = clampInt(waitSeconds, 1, MAX_WAIT_SECONDS, DEFAULT_WAIT_SECONDS) * 1000;
    const isTerminal = (w) => w.status === "completed" || w.status === "failed" || w.status === "aborted";

    const isSatisfied = () => (mode === "any"
      ? targets.some(isTerminal)
      : targets.every(isTerminal));

    if (!isSatisfied()) {
      await new Promise((resolve) => {
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (signal) signal.removeEventListener("abort", done);
          for (const w of targets) {
            const idx = w.turnWaiters.indexOf(onWorkerDone);
            if (idx >= 0) w.turnWaiters.splice(idx, 1);
          }
          resolve();
        };
        const onWorkerDone = () => {
          if (isSatisfied()) done();
        };
        const timer = setTimeout(done, timeoutMs);
        if (signal) {
          if (signal.aborted) {
            done();
            return;
          }
          signal.addEventListener("abort", done, { once: true });
        }
        for (const w of targets) {
          if (!isTerminal(w)) w.turnWaiters.push(onWorkerDone);
        }
      });
    }

    return {
      timedOut: !isSatisfied(),
      workers: targets.map((w) => this._snapshotWorker(w, { includeMessages: false })),
    };
  }

  async runWorker(options = {}, { signal = null } = {}) {
    const started = await this.startWorker(options);
    const waitSeconds = clampInt(options.waitSeconds, 5, MAX_WAIT_SECONDS, DEFAULT_WAIT_SECONDS);
    const waited = await this.waitForWorkers([started.id], { waitSeconds, mode: "all", signal });
    return {
      timedOut: waited.timedOut,
      worker: waited.workers[0],
    };
  }

  async control(workerId, { action, message, model }) {
    const worker = this.workers.get(workerId);
    if (!worker) throw new Error("未找到任务");
    if (action === "nudge") {
      this._assertAllowed({ provider: worker.provider, id: worker.modelId }, worker.parentSessionFile);
      const text = String(message || "请汇报当前进度、卡点和下一步，继续完成原任务。").slice(0, 2000);
      if (worker.status !== "running") return this.sendMessage(workerId, text, { wait: false });
      const response = await worker.client.sendCommand({ type: "steer", message: text }, { timeoutMs: 15000 });
      if (!response?.success) throw new Error(response?.error || "无法补充消息");
      return { worker: this._snapshotWorker(worker) };
    }
    if (action !== "switch-model" || !this.permittedModels(worker.parentSessionFile).some(m => m.provider + "/" + m.id === model))
      throw new Error("请选择当前可用模型");
    if (worker.status === "starting") throw new Error("请等任务启动后再切换");
    const original = worker.task;
    const context = compactText(worker.finalOutput || worker.currentActivity || "", 2400);
    if (worker.status === "running") await this.abortWorker(workerId);
    const resumed = await this.startWorker({ task: original + "\n继续原有任务，先检查现有文件。此前进度 " + context,
      cwd: worker.cwd, parentSessionFile: worker.parentSessionFile, title: worker.title, role: worker.role, model, worktree: false });
    return { worker: resumed };
  }

  async sendMessage(workerId, message, { waitSeconds = DEFAULT_WAIT_SECONDS, wait = true, signal = null } = {}) {
    const id = String(workerId || "").trim();
    const text = typeof message === "string" ? message.trim() : "";
    if (!id) throw new Error("缺少 workerId");
    if (!text) throw new Error("缺少追问消息 message");

    const worker = this.workers.get(id);
    if (!worker) throw new Error(`未找到 Worker：${id}`);
    if (worker.status === "starting" || worker.status === "running") {
      throw new Error(`Worker ${id} 仍在运行中，请先等待完成（pi_worker_wait）或中止后再发新消息。`);
    }
    if (!worker.client || !worker.client.running) {
      throw new Error(`Worker ${id} 进程已关闭，无法继续追问，请使用 pi_worker_run 启动新的 Worker。`);
    }

    this._checkCapacity(this.readSettings());
    this._assertAllowed({ provider: worker.provider, id: worker.modelId }, worker.parentSessionFile);
    worker.task = `${worker.task}\n\n[追问] ${text}`;
    try {
      await this._dispatchPrompt(worker, text);
    } catch (error) {
      if (worker.status === "running") {
        worker.status = "failed";
        worker.error = errorText(error);
        worker.currentActivity = "追问失败";
        worker.endedAt = this.now();
        this._resolveTurnWaiters(worker);
        this._scheduleWorkerIdleStop(worker);
        this._emitWorkerUpdate(worker, "failed");
      }
      throw error;
    }

    if (!wait) {
      return { timedOut: false, worker: this._snapshotWorker(worker, { includeMessages: false }) };
    }
    const waited = await this.waitForWorkers([id], { waitSeconds, mode: "all", signal });
    return {
      timedOut: waited.timedOut,
      worker: waited.workers[0],
    };
  }

  async abortWorker(workerId, { remove = false } = {}) {
    const id = String(workerId || "").trim();
    const worker = this.workers.get(id);
    if (!worker) throw new Error(`未找到 Worker：${id}`);

    const wasRunning = worker.status === "starting" || worker.status === "running";
    this._clearWorkerIdleTimer(worker);
    if (wasRunning) {
      worker.status = "aborted";
      worker.endedAt = this.now();
      worker.currentActivity = "已手动停止";
      if (worker.client && worker.client.running) {
        await worker.client.sendCommand({ type: "abort" }, { timeoutMs: 5000 }).catch(() => { /* ignore */ });
      }
      this._resolveTurnWaiters(worker);
    }

    // 中止后 canFollowUp 为 false，无论是否 remove 都停止子进程避免残留空闲 Node 进程
    try { worker.client?.stop(); } catch { /* ignore */ }

    const snapshot = this._snapshotWorker(worker, { includeMessages: false });
    if (remove) {
      this.workers.delete(id);
      this.workerOrder = this.workerOrder.filter((item) => item !== id);
    }
    this._emitWorkerUpdate(worker, remove ? "removed" : "aborted");
    return snapshot;
  }

  shutdown() {
    this.disposed = true;
    this._disposeWarmSpare();
    for (const worker of this.workers.values()) {
      this._clearWorkerIdleTimer(worker);
      try { worker.client?.stop(); } catch { /* ignore */ }
      this._resolveTurnWaiters(worker);
    }
    this.workers.clear();
    this.workerOrder = [];
  }
}

module.exports = {
  DEFAULT_MAX_CONCURRENT,
  DEFAULT_WAIT_SECONDS,
  MAX_CONCURRENT_LIMIT,
  MAX_WAIT_SECONDS,
  PiWorkerManager,
  VALID_THINKING_LEVELS,
  WORKER_SYSTEM_PROMPT,
  normalizeSettings,
  normalizeThinkingLevel,
  pickSmartDefaultModel,
  resolveModelFromCatalog,
};
