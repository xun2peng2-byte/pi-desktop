// AntigravityAcpService: manages official Google Antigravity CLI (`agy acp`)
// discovery, login (`agy acp --login`), logout (ACP `auth/logout`), model
// catalog caching, and permission mode preferences. Never reads or handles raw
// Google OAuth tokens.
"use strict";

const { spawn } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { StringDecoder } = require("string_decoder");
const {
  ANTIGRAVITY_PROVIDER_ID,
  ANTIGRAVITY_PROVIDER_NAME,
  ACP_PROTOCOL_VERSION,
  INHERIT_ACP_MODE,
  VALID_ACP_MODES,
  resolveAgyBinary,
  parseAcpConfigState,
} = require("./antigravity-acp-client");
const { errorText } = require("./error-text");

const STATUS_TTL_MS = 60 * 1000;
const PROBE_TIMEOUT_MS = 15 * 1000;
const USAGE_TIMEOUT_MS = 15 * 1000;
const LOGIN_TIMEOUT_MS = 10 * 60 * 1000;
const AUTH_ERROR_PATTERN = /auth|login|sign\s*in|unauthenticated|credential|unauthorized/i;
const UNSUPPORTED_USAGE_PATTERN = /unknown\s+(?:sub)?command|unknown\s+flag|flag\s+provided\s+but\s+not\s+defined|usage:\s*antigravity\s+\[/i;

function resolveAntigravitySettingsPath({ settingsPath = null, homeDir = os.homedir() } = {}) {
  if (typeof settingsPath === "string" && settingsPath.trim()) return settingsPath.trim();
  return homeDir ? path.join(homeDir, ".gemini", "antigravity-cli", "settings.json") : "";
}

function readAntigravityPermissionSummary({
  settingsPath = null,
  homeDir = os.homedir(),
  existsSync = fs.existsSync,
  readFileSync = fs.readFileSync,
} = {}) {
  const filePath = resolveAntigravitySettingsPath({ settingsPath, homeDir });
  const empty = {
    exists: false,
    path: filePath || null,
    toolPermission: null,
    allowNonWorkspaceAccess: null,
    allowCount: 0,
    denyCount: 0,
    trustedWorkspaceCount: 0,
    sandbox: null,
  };
  if (!filePath) return empty;
  try {
    if (!existsSync(filePath)) return empty;
    const raw = JSON.parse(readFileSync(filePath, "utf8"));
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return empty;
    const toolPermission = typeof raw.toolPermission === "string" && raw.toolPermission.trim()
      ? raw.toolPermission.trim()
      : null;
    const allowNonWorkspaceAccess = typeof raw.allowNonWorkspaceAccess === "boolean"
      || (typeof raw.allowNonWorkspaceAccess === "string" && raw.allowNonWorkspaceAccess.trim())
      ? raw.allowNonWorkspaceAccess
      : null;
    const allowCount = Array.isArray(raw.permissions?.allow) ? raw.permissions.allow.length : 0;
    const denyCount = Array.isArray(raw.permissions?.deny) ? raw.permissions.deny.length : 0;
    const trustedWorkspaceCount = Array.isArray(raw.trustedWorkspaces) ? raw.trustedWorkspaces.length : 0;
    const sandbox = typeof raw.sandbox === "boolean" ? raw.sandbox : null;
    return {
      exists: true,
      path: filePath,
      toolPermission,
      allowNonWorkspaceAccess,
      allowCount,
      denyCount,
      trustedWorkspaceCount,
      sandbox,
    };
  } catch {
    return empty;
  }
}

function runAcpProbe(binaryPath, {
  cwd = os.tmpdir(),
  env = process.env,
  spawnFn = spawn,
  clientVersion = "1.0.0",
  action = "status",
  timeoutMs = PROBE_TIMEOUT_MS,
} = {}) {
  return new Promise((resolve, reject) => {
    const proc = spawnFn(binaryPath, ["acp"], {
      cwd,
      env: { ...process.env, ...(env || {}) },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });

    const decoder = new StringDecoder("utf8");
    let buffer = "";
    let stderr = "";
    let nextId = 1;
    let settled = false;
    const pending = new Map();

    const cleanup = () => {
      try { proc.stdin.end(); } catch { /* ignore */ }
      try { proc.kill(); } catch { /* ignore */ }
    };

    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      for (const item of pending.values()) {
        if (err) item.reject(err);
      }
      pending.clear();
      cleanup();
      if (err) reject(err);
      else resolve(value);
    };

    const timer = setTimeout(() => {
      finish(new Error(`Antigravity ACP 探测超时（${Math.round(timeoutMs / 1000)}s）`));
    }, timeoutMs);

    const request = (method, params) => new Promise((reqResolve, reqReject) => {
      const id = nextId++;
      pending.set(id, { resolve: reqResolve, reject: reqReject });
      proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`, (err) => {
        if (err) {
          pending.delete(id);
          reqReject(err);
        }
      });
    });

    proc.stdout.on("data", (chunk) => {
      const text = decoder.write(chunk);
      let start = 0;
      let idx;
      while ((idx = text.indexOf("\n", start)) !== -1) {
        let line = buffer + text.slice(start, idx);
        buffer = "";
        start = idx + 1;
        if (line.endsWith("\r")) line = line.slice(0, -1);
        if (!line.trim()) continue;
        let msg;
        try { msg = JSON.parse(line); }
        catch { continue; }
        if (msg.id != null && !msg.method && pending.has(msg.id)) {
          const waiter = pending.get(msg.id);
          pending.delete(msg.id);
          if (msg.error) {
            const error = new Error(msg.error.message || `ACP error (${msg.error.code})`);
            error.code = msg.error.code;
            waiter.reject(error);
          } else {
            waiter.resolve(msg.result);
          }
        }
      }
      buffer += text.slice(start);
    });

    proc.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
      if (stderr.length > 4096) stderr = stderr.slice(-4096);
    });

    proc.on("error", (err) => finish(err));
    proc.on("exit", (code, signal) => {
      if (!settled) {
        finish(new Error(`agy acp 异常退出（code=${code}, signal=${signal}）${stderr ? `：${stderr.trim()}` : ""}`));
      }
    });

    (async () => {
      const initResult = await request("initialize", {
        protocolVersion: ACP_PROTOCOL_VERSION,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: "pi-desktop", version: clientVersion },
      });

      const version = initResult?.agentInfo?.version || null;
      const authMethods = Array.isArray(initResult?.authMethods) ? initResult.authMethods : [];
      const supportsImage = initResult?.agentCapabilities?.promptCapabilities?.image !== false;

      if (action === "logout") {
        await request("auth/logout", {});
        finish(null, { version, authMethods, loggedOut: true });
        return;
      }

      try {
        const sessionResult = await request("session/new", { cwd, mcpServers: [] });
        const parsed = parseAcpConfigState(sessionResult || {}, { supportsImage });
        if (sessionResult?.sessionId) {
          await request("session/close", { sessionId: sessionResult.sessionId }).catch(() => { /* ignore */ });
        }
        finish(null, {
          version,
          authMethods,
          connected: true,
          models: parsed.models,
          modes: parsed.modes,
          currentMode: parsed.currentMode,
          thinkingLevels: parsed.thinkingLevels,
        });
      } catch (sessionError) {
        const msg = errorText(sessionError);
        const needsAuth = sessionError?.code === -32000 || AUTH_ERROR_PATTERN.test(msg);
        finish(null, {
          version,
          authMethods,
          connected: false,
          models: [],
          modes: [],
          currentMode: "default",
          thinkingLevels: ["off"],
          error: needsAuth ? null : msg,
        });
      }
    })().catch((err) => finish(err));
  });
}

function inferUsageWindowMinutes(windowValue, bucketId = "", bucketName = "") {
  const normalized = String(windowValue || "").trim().toLowerCase();
  if (normalized === "5h") return 5 * 60;
  if (normalized === "weekly" || normalized === "week" || normalized === "7d") return 7 * 24 * 60;
  if (normalized === "daily" || normalized === "day" || normalized === "24h" || normalized === "1d") return 24 * 60;
  const hourMatch = normalized.match(/^(\d+)\s*h$/i);
  if (hourMatch) return Number(hourMatch[1]) * 60;
  const dayMatch = normalized.match(/^(\d+)\s*d$/i);
  if (dayMatch) return Number(dayMatch[1]) * 24 * 60;
  const minMatch = normalized.match(/^(\d+)\s*m$/i);
  if (minMatch) return Number(minMatch[1]);
  const fallback = `${bucketId || ""} ${bucketName || ""}`;
  if (/\b5h\b|five[\s-]*hour/i.test(fallback)) return 5 * 60;
  if (/\bweek(?:ly)?\b/i.test(fallback)) return 7 * 24 * 60;
  return null;
}

function usageBucketSortRank(bucket) {
  if (bucket.window === "5h" || bucket.windowMinutes === 5 * 60) return 0;
  if (bucket.window === "weekly" || bucket.windowMinutes === 7 * 24 * 60) return 1;
  return 2;
}

function parseUsageResetTimeSeconds(raw) {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    if (raw <= 0) return null;
    return raw > 1e12 ? Math.floor(raw / 1000) : Math.floor(raw);
  }
  if (typeof raw === "string" && raw.trim()) {
    const ms = Date.parse(raw.trim());
    if (!Number.isFinite(ms) || ms <= 0) return null;
    return Math.floor(ms / 1000);
  }
  return null;
}

function normalizeAntigravityUsage(payload, { now = Date.now } = {}) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error("Antigravity 配额响应不是 JSON 对象");
  }
  if (typeof payload.status === "string" && payload.status.trim() && payload.status.trim().toUpperCase() !== "SUCCESS") {
    const detail = String(payload.error || payload.message || payload.response || payload.status).trim();
    if (AUTH_ERROR_PATTERN.test(detail)) {
      throw new Error("尚未登录 Google Antigravity，请先登录后查看配额");
    }
    throw new Error(`读取 Antigravity 配额失败：${detail}`);
  }
  const data = (payload.command && typeof payload.command.data === "object" && !Array.isArray(payload.command.data) && payload.command.data)
    || (payload.data && typeof payload.data === "object" && !Array.isArray(payload.data) && payload.data)
    || payload;
  if (!Array.isArray(data.groups)) {
    throw new Error("Antigravity 配额响应缺少分组数据");
  }

  const groups = data.groups.map((group, groupIndex) => {
    if (!group || typeof group !== "object" || Array.isArray(group)) {
      throw new Error(`Antigravity 配额分组无效：groups[${groupIndex}]`);
    }
    const groupName = typeof group.name === "string" && group.name.trim()
      ? group.name.trim()
      : `模型组 ${groupIndex + 1}`;
    const rawBuckets = Array.isArray(group.buckets) ? group.buckets : [];
    const buckets = rawBuckets
      .map((bucket, bucketIndex) => {
        if (!bucket || typeof bucket !== "object" || Array.isArray(bucket)) {
          throw new Error(`Antigravity 配额字段无效：${groupName}.buckets[${bucketIndex}]`);
        }
        let rawRemaining;
        if (typeof bucket.remaining_fraction === "number" && Number.isFinite(bucket.remaining_fraction)) {
          rawRemaining = bucket.remaining_fraction;
        } else if (typeof bucket.remainingFraction === "number" && Number.isFinite(bucket.remainingFraction)) {
          rawRemaining = bucket.remainingFraction;
        } else if (typeof bucket.used_percent === "number" && Number.isFinite(bucket.used_percent)) {
          rawRemaining = 1 - bucket.used_percent / 100;
        } else {
          throw new Error(`Antigravity 配额字段无效：${groupName}.buckets[${bucketIndex}].remaining_fraction`);
        }
        const remainingFraction = Math.max(0, Math.min(1, rawRemaining));
        const usedFraction = Math.max(0, Math.min(1, 1 - remainingFraction));
        const remainingPercent = Number((remainingFraction * 100).toFixed(2));
        const usedPercent = Number((usedFraction * 100).toFixed(2));
        const rawWindow = typeof bucket.window === "string" && bucket.window.trim()
          ? bucket.window.trim().toLowerCase()
          : "";
        const windowMinutes = inferUsageWindowMinutes(rawWindow, bucket.id, bucket.name);
        const windowKey = rawWindow || (windowMinutes === 5 * 60 ? "5h" : windowMinutes === 7 * 24 * 60 ? "weekly" : "unknown");
        return {
          _index: bucketIndex,
          id: typeof bucket.id === "string" && bucket.id.trim() ? bucket.id.trim() : `${groupName}-${bucketIndex}`,
          name: typeof bucket.name === "string" && bucket.name.trim() ? bucket.name.trim() : windowKey,
          window: windowKey,
          windowMinutes,
          remainingFraction,
          remainingPercent,
          usedPercent,
          limitReached: remainingFraction <= 0,
          resetsAt: parseUsageResetTimeSeconds(bucket.reset_time ?? bucket.resets_at ?? bucket.resetAt),
          description: typeof bucket.description === "string" && bucket.description.trim() ? bucket.description.trim() : null,
        };
      })
      .sort((left, right) => {
        const diff = usageBucketSortRank(left) - usageBucketSortRank(right);
        return diff !== 0 ? diff : left._index - right._index;
      })
      .map(({ _index, ...bucket }) => bucket);

    return {
      name: groupName,
      description: typeof group.description === "string" && group.description.trim() ? group.description.trim() : null,
      limitReached: buckets.some((bucket) => bucket.limitReached),
      buckets,
    };
  });

  return {
    description: typeof data.description === "string" && data.description.trim() ? data.description.trim() : null,
    groups,
    fetchedAt: typeof now === "function" ? now() : Date.now(),
  };
}

function parseUsageJsonOutput(stdout) {
  const trimmed = String(stdout || "").trim();
  if (!trimmed) throw new Error("agy usage 未返回配额数据");
  try {
    return JSON.parse(trimmed);
  } catch {
    const lines = trimmed.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      if (!lines[i].startsWith("{")) continue;
      try {
        return JSON.parse(lines[i]);
      } catch {
        /* keep scanning */
      }
    }
    throw new Error("Antigravity 配额接口返回了无效 JSON");
  }
}

function runAgyUsage(binaryPath, {
  cwd = os.tmpdir(),
  env = process.env,
  spawnFn = spawn,
  timeoutMs = USAGE_TIMEOUT_MS,
  now = Date.now,
} = {}) {
  return new Promise((resolve, reject) => {
    const proc = spawnFn(binaryPath, ["usage", "--json"], {
      cwd,
      env: { ...process.env, ...(env || {}) },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });

    const stdoutDecoder = new StringDecoder("utf8");
    const stderrDecoder = new StringDecoder("utf8");
    let stdout = "";
    let stderr = "";
    let settled = false;

    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(value);
    };

    const timer = setTimeout(() => {
      try { proc.kill(); } catch { /* ignore */ }
      finish(new Error(`读取 Antigravity 配额超时（${Math.round(timeoutMs / 1000)}s）`));
    }, timeoutMs);

    proc.stdout?.on("data", (chunk) => {
      stdout += stdoutDecoder.write(chunk);
      if (stdout.length > 512 * 1024) stdout = stdout.slice(-512 * 1024);
    });

    proc.stderr?.on("data", (chunk) => {
      stderr += stderrDecoder.write(chunk);
      if (stderr.length > 8192) stderr = stderr.slice(-8192);
    });

    proc.on("error", (err) => finish(err));
    proc.on("close", (code, signal) => {
      stdout += stdoutDecoder.end();
      stderr += stderrDecoder.end();
      if (settled) return;
      if (code !== 0) {
        try {
          const parsed = parseUsageJsonOutput(stdout);
          normalizeAntigravityUsage(parsed, { now });
        } catch (parsedErr) {
          if (stdout.trim().startsWith("{")) {
            finish(parsedErr);
            return;
          }
        }
        const combined = [stderr.trim(), stdout.trim()].filter(Boolean).join("\n");
        if (AUTH_ERROR_PATTERN.test(combined)) {
          finish(new Error("尚未登录 Google Antigravity，请先登录后查看配额"));
          return;
        }
        if (UNSUPPORTED_USAGE_PATTERN.test(combined)) {
          finish(new Error("当前安装的 agy CLI 版本暂不支持配额查询，请先运行 agy update 升级"));
          return;
        }
        finish(new Error(combined
          ? `读取 Antigravity 配额失败：${combined.slice(0, 500)}`
          : `读取 Antigravity 配额失败（code=${code}, signal=${signal || "none"}）`));
        return;
      }
      try {
        const parsed = parseUsageJsonOutput(stdout);
        finish(null, normalizeAntigravityUsage(parsed, { now }));
      } catch (err) {
        finish(err);
      }
    });
  });
}

function createAntigravityAcpService({
  spawnFn = spawn,
  existsSync = fs.existsSync,
  readFileSync = fs.readFileSync,
  settingsPath = null,
  homeDir = os.homedir(),
  getPermissionMode = () => INHERIT_ACP_MODE,
  setPermissionMode = null,
  loadCache = null,
  saveCache = null,
  getProbeCwd = () => os.tmpdir(),
  getEnv = () => ({}),
  binaryPath = null,
  clientVersion = "1.0.0",
  now = Date.now,
} = {}) {
  let cachedStatus = null;
  let cachedAt = 0;
  let inflightStatus = null;
  let inflightUsage = null;
  let loginProc = null;
  let loginCancelled = false;

  function normalizedPermissionMode() {
    const mode = typeof getPermissionMode === "function" ? getPermissionMode() : INHERIT_ACP_MODE;
    return VALID_ACP_MODES.includes(mode) ? mode : INHERIT_ACP_MODE;
  }

  function readDefaultPermissions() {
    return readAntigravityPermissionSummary({ settingsPath, homeDir, existsSync, readFileSync });
  }

  function resolveBinary() {
    return resolveAgyBinary({ binaryPath, existsSync });
  }

  function buildSnapshot(base = {}) {
    return {
      providerId: ANTIGRAVITY_PROVIDER_ID,
      providerName: ANTIGRAVITY_PROVIDER_NAME,
      installed: !!base.installed,
      connected: !!base.connected,
      binaryPath: base.binaryPath || null,
      version: base.version || null,
      models: Array.isArray(base.models) ? base.models : [],
      modes: Array.isArray(base.modes) ? base.modes : [],
      permissionMode: normalizedPermissionMode(),
      defaultPermissions: readDefaultPermissions(),
      error: base.error || null,
    };
  }

  function persistSnapshot(snapshot) {
    if (typeof saveCache !== "function" || !snapshot) return;
    try {
      saveCache({
        connected: !!snapshot.connected,
        version: snapshot.version || null,
        models: Array.isArray(snapshot.models) ? snapshot.models : [],
        modes: Array.isArray(snapshot.modes) ? snapshot.modes : [],
      });
    } catch {
      /* ignore cache persistence failure */
    }
  }

  // 启动时从磁盘轻量快照秒级回填状态与模型列表（不阻塞首屏）；cachedAt 保持 0 以便后台静默核验。
  if (typeof loadCache === "function") {
    try {
      const persisted = loadCache();
      const bin = persisted ? resolveBinary() : null;
      if (persisted && bin) {
        cachedStatus = buildSnapshot({
          installed: true,
          binaryPath: bin,
          connected: persisted.connected === true,
          version: persisted.version || null,
          models: Array.isArray(persisted.models) ? persisted.models : [],
          modes: Array.isArray(persisted.modes) ? persisted.modes : [],
        });
      }
    } catch {
      /* ignore corrupt cache */
    }
  }

  async function status({ refresh = false } = {}) {
    if (!refresh && cachedStatus && (now() - cachedAt) < STATUS_TTL_MS) {
      return buildSnapshot(cachedStatus);
    }
    if (inflightStatus) return inflightStatus;

    const task = (async () => {
      const bin = resolveBinary();
      if (!bin) {
        cachedStatus = buildSnapshot({ installed: false, connected: false });
        cachedAt = now();
        return buildSnapshot(cachedStatus);
      }
      try {
        const probeCwd = getProbeCwd();
        const cwd = probeCwd && existsSync(probeCwd) ? probeCwd : os.tmpdir();
        const result = await runAcpProbe(bin, {
          cwd,
          env: getEnv(),
          spawnFn,
          clientVersion,
          action: "status",
        });
        cachedStatus = buildSnapshot({
          installed: true,
          binaryPath: bin,
          ...result,
        });
        cachedAt = now();
        persistSnapshot(cachedStatus);
        return buildSnapshot(cachedStatus);
      } catch (error) {
        cachedStatus = buildSnapshot({
          installed: true,
          binaryPath: bin,
          connected: false,
          error: errorText(error),
        });
        cachedAt = now();
        return buildSnapshot(cachedStatus);
      }
    })();

    inflightStatus = task;
    try {
      return await task;
    } finally {
      if (inflightStatus === task) inflightStatus = null;
    }
  }

  async function usage() {
    if (inflightUsage) return inflightUsage;
    const bin = resolveBinary();
    if (!bin) {
      throw new Error("未检测到官方 Antigravity CLI（agy），请先安装后再查看配额。");
    }
    const task = (async () => {
      const probeCwd = getProbeCwd();
      const cwd = probeCwd && existsSync(probeCwd) ? probeCwd : os.tmpdir();
      return runAgyUsage(bin, {
        cwd,
        env: getEnv(),
        spawnFn,
        now,
      });
    })();
    inflightUsage = task;
    try {
      return await task;
    } finally {
      if (inflightUsage === task) inflightUsage = null;
    }
  }

  async function login() {
    if (loginProc) throw new Error("已有进行中的 Antigravity 登录流程");
    const bin = resolveBinary();
    if (!bin) {
      throw new Error("未检测到官方 Antigravity CLI（agy），请先安装后再登录。");
    }

    loginCancelled = false;
    await new Promise((resolve, reject) => {
      const proc = spawnFn(bin, ["acp", "--login"], {
        env: { ...process.env, ...(getEnv() || {}) },
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
      loginProc = proc;
      let output = "";
      const collect = (chunk) => {
        output += chunk.toString();
        if (output.length > 4096) output = output.slice(-4096);
      };
      proc.stdout?.on("data", collect);
      proc.stderr?.on("data", collect);

      const timer = setTimeout(() => {
        try { proc.kill(); } catch { /* ignore */ }
        reject(new Error("Google Antigravity 登录超时，请重试"));
      }, LOGIN_TIMEOUT_MS);

      proc.on("error", (err) => {
        clearTimeout(timer);
        if (loginProc === proc) loginProc = null;
        reject(err);
      });

      proc.on("exit", (code, signal) => {
        clearTimeout(timer);
        if (loginProc === proc) loginProc = null;
        if (loginCancelled) {
          reject(new Error("已取消 Google Antigravity 登录"));
          return;
        }
        if (code === 0) {
          resolve();
          return;
        }
        const detail = output.trim();
        reject(new Error(detail || `Google Antigravity 登录失败（code=${code}, signal=${signal || "none"}）`));
      });
    });

    const next = await status({ refresh: true });
    if (!next.connected) {
      throw new Error(next.error || "已完成登录流程，但仍未检测到有效的 Antigravity 会话状态，请重试");
    }
    return next;
  }

  function cancelLogin() {
    if (!loginProc) return { cancelled: false };
    loginCancelled = true;
    const proc = loginProc;
    loginProc = null;
    try { proc.kill(); } catch { /* ignore */ }
    return { cancelled: true };
  }

  async function logout() {
    const bin = resolveBinary();
    if (!bin) {
      cachedStatus = buildSnapshot({ installed: false, connected: false });
      cachedAt = now();
      return buildSnapshot(cachedStatus);
    }
    const probeCwd = getProbeCwd();
    const cwd = probeCwd && existsSync(probeCwd) ? probeCwd : os.tmpdir();
    await runAcpProbe(bin, {
      cwd,
      env: getEnv(),
      spawnFn,
      clientVersion,
      action: "logout",
    });
    cachedStatus = buildSnapshot({
      installed: true,
      binaryPath: bin,
      connected: false,
      version: cachedStatus?.version || null,
      models: [],
      modes: cachedStatus?.modes || [],
    });
    cachedAt = now();
    persistSnapshot(cachedStatus);
    return buildSnapshot(cachedStatus);
  }

  function updatePermissionMode(mode) {
    const normalized = String(mode || "").trim();
    if (!VALID_ACP_MODES.includes(normalized)) {
      throw new Error(`不支持的 Antigravity 权限模式：${normalized}`);
    }
    if (typeof setPermissionMode === "function") setPermissionMode(normalized);
    if (cachedStatus) cachedStatus.permissionMode = normalized;
    return {
      permissionMode: normalized,
      defaultPermissions: readDefaultPermissions(),
    };
  }

  function recordRuntimeSnapshot({ version = null, models = null, modes = null } = {}) {
    const bin = resolveBinary();
    cachedStatus = buildSnapshot({
      installed: true,
      binaryPath: bin || cachedStatus?.binaryPath || null,
      connected: true,
      version: version || cachedStatus?.version || null,
      models: Array.isArray(models) && models.length ? models : (cachedStatus?.models || []),
      modes: Array.isArray(modes) && modes.length ? modes : (cachedStatus?.modes || []),
    });
    cachedAt = now();
    persistSnapshot(cachedStatus);
    return buildSnapshot(cachedStatus);
  }

  function cachedModels() {
    return cachedStatus && cachedStatus.connected && Array.isArray(cachedStatus.models)
      ? cachedStatus.models.map((item) => ({ ...item }))
      : [];
  }

  function isAvailable() {
    return !!(cachedStatus && cachedStatus.installed && cachedStatus.connected);
  }

  function canBootstrap() {
    if (cachedStatus) return !!(cachedStatus.installed && cachedStatus.connected);
    return !!resolveBinary();
  }

  function warmStatus() {
    return status().catch(() => null);
  }

  return {
    providerId: ANTIGRAVITY_PROVIDER_ID,
    providerName: ANTIGRAVITY_PROVIDER_NAME,
    status,
    warmStatus,
    usage,
    login,
    cancelLogin,
    logout,
    setPermissionMode: updatePermissionMode,
    getPermissionMode: normalizedPermissionMode,
    resolveBinary,
    recordRuntimeSnapshot,
    cachedModels,
    isAvailable,
    canBootstrap,
  };
}

module.exports = {
  ANTIGRAVITY_PROVIDER_ID,
  ANTIGRAVITY_PROVIDER_NAME,
  INHERIT_ACP_MODE,
  VALID_ACP_MODES,
  readAntigravityPermissionSummary,
  normalizeAntigravityUsage,
  runAgyUsage,
  runAcpProbe,
  createAntigravityAcpService,
};
