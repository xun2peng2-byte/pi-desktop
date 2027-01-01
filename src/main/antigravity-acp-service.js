// AntigravityAcpService: manages official Google Antigravity CLI (`agy acp`)
// discovery, login (ACP `authenticate`), logout (ACP `auth/logout`), model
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
  spawnAgyBinary,
  parseAcpConfigState,
} = require("./antigravity-acp-client");
const { AntigravityAcpHost, AntigravityAcpServer, DEFAULT_IDLE_GRACE_MS } = require("./antigravity-acp-host");
const { errorText } = require("./error-text");

const STATUS_TTL_MS = 30 * 60 * 1000;
const USAGE_TTL_MS = 10 * 60 * 1000;
const USAGE_BG_DEBOUNCE_MS = 1500;
const USAGE_BG_MIN_INTERVAL_MS = 5 * 60 * 1000;
const PROBE_TIMEOUT_MS = 15 * 1000;
const USAGE_TIMEOUT_MS = 20 * 1000;
const USAGE_GRACEFUL_EXIT_MS = 10 * 1000;
const LOGIN_TIMEOUT_MS = 10 * 60 * 1000;
const BINARY_CACHE_TTL_MS = 60 * 1000;
const BINARY_MISS_TTL_MS = 5 * 1000;
const PERMISSION_STAT_TTL_MS = 2 * 1000;
const permissionSummaryCache = new Map();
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
  const useRealFsCache = existsSync === fs.existsSync && readFileSync === fs.readFileSync;
  const nowTs = useRealFsCache ? Date.now() : 0;
  let stat = null;
  if (useRealFsCache) {
    const cached = permissionSummaryCache.get(filePath);
    if (cached && (nowTs - cached.checkedAt) < PERMISSION_STAT_TTL_MS) {
      return { ...cached.value };
    }
    try {
      stat = fs.statSync(filePath);
      if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
        cached.checkedAt = nowTs;
        return { ...cached.value };
      }
    } catch {
      permissionSummaryCache.set(filePath, { mtimeMs: -1, size: -1, checkedAt: nowTs, value: empty });
      return empty;
    }
  }
  try {
    if (!useRealFsCache && !existsSync(filePath)) return empty;
    const raw = JSON.parse(readFileSync(filePath, "utf8"));
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      if (useRealFsCache && stat) permissionSummaryCache.set(filePath, { mtimeMs: stat.mtimeMs, size: stat.size, checkedAt: nowTs, value: empty });
      return empty;
    }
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
    const summary = {
      exists: true,
      path: filePath,
      toolPermission,
      allowNonWorkspaceAccess,
      allowCount,
      denyCount,
      trustedWorkspaceCount,
      sandbox,
    };
    if (useRealFsCache && stat) {
      permissionSummaryCache.set(filePath, { mtimeMs: stat.mtimeMs, size: stat.size, checkedAt: nowTs, value: summary });
    }
    return { ...summary };
  } catch {
    if (useRealFsCache && stat) permissionSummaryCache.set(filePath, { mtimeMs: stat.mtimeMs, size: stat.size, checkedAt: nowTs, value: empty });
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
  onSpawn = null,
} = {}) {
  return new Promise((resolve, reject) => {
    const proc = spawnAgyBinary(spawnFn, binaryPath, ["acp"], {
      cwd,
      env: { ...process.env, ...(env || {}) },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    proc.stdin?.on?.("error", () => {});
    onSpawn?.(proc);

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
        finish(new Error(`agy acp 异常退出（code=${code}, signal=${signal}）${stderr && action !== "login" ? `：${stderr.trim()}` : ""}`));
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
      if (action === "login") {
        // --login expects an interactive terminal and a pasted code. The ACP
        // browser method works in Electron and keeps OAuth inside Google CLI.
        if (!authMethods.some(method => method.id === "oauth-personal")) {
          throw new Error("此版本不支持浏览器登录，请更新 Antigravity CLI 或在终端运行 agy 登录。");
        }
        await request("authenticate", { methodId: "oauth-personal" });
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
  gracefulExitMs = USAGE_GRACEFUL_EXIT_MS,
  now = Date.now,
} = {}) {
  return new Promise((resolve, reject) => {
    const proc = spawnAgyBinary(spawnFn, binaryPath, ["usage", "--json"], {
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
    let exited = false;
    let graceTimer = null;

    const clearGraceTimer = () => {
      if (graceTimer) {
        clearTimeout(graceTimer);
        graceTimer = null;
      }
    };

    const finish = (err, value, { early = false } = {}) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (early && !exited && Number.isFinite(gracefulExitMs) && gracefulExitMs > 0) {
        // agy usage 吐完完整 JSON 后还会自行清理内部 language_server（约 4~5s）；
        // 先立即返回数据，同时允许子进程自然退出以免残留孤儿进程，仅在超时不退时兜底强杀。
        graceTimer = setTimeout(() => {
          graceTimer = null;
          if (!exited) {
            try { proc.kill(); } catch { /* ignore */ }
          }
        }, gracefulExitMs);
        if (typeof graceTimer.unref === "function") graceTimer.unref();
      } else {
        clearGraceTimer();
      }
      if (err) reject(err);
      else resolve(value);
    };

    const tryResolveEarly = (chunkText) => {
      if (settled) return;
      if (!chunkText.includes("\n") && !stdout.trimEnd().endsWith("}")) return;
      try {
        const parsed = parseUsageJsonOutput(stdout);
        const normalized = normalizeAntigravityUsage(parsed, { now });
        finish(null, normalized, { early: true });
      } catch {
        // JSON 尚未输出完整，或为非 SUCCESS 错误体（留到 close 结合 stderr 统一报错）。
      }
    };

    const timer = setTimeout(() => {
      try { proc.kill(); } catch { /* ignore */ }
      finish(new Error(`读取 Antigravity 配额超时（${Math.round(timeoutMs / 1000)}s）`));
    }, timeoutMs);

    proc.stdout?.on("data", (chunk) => {
      if (settled) return;
      const chunkText = stdoutDecoder.write(chunk);
      stdout += chunkText;
      if (stdout.length > 512 * 1024) stdout = stdout.slice(-512 * 1024);
      tryResolveEarly(chunkText);
    });

    proc.stderr?.on("data", (chunk) => {
      if (settled) return;
      stderr += stderrDecoder.write(chunk);
      if (stderr.length > 8192) stderr = stderr.slice(-8192);
    });

    proc.on("error", (err) => {
      exited = true;
      clearGraceTimer();
      finish(err);
    });
    proc.on("exit", () => {
      exited = true;
      clearGraceTimer();
    });
    proc.on("close", (code, signal) => {
      exited = true;
      clearGraceTimer();
      if (settled) return;
      stdout += stdoutDecoder.end();
      stderr += stderrDecoder.end();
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

function hasExpiredUsageReset(snapshot, currentTs) {
  if (!snapshot || !Array.isArray(snapshot.groups)) return false;
  const fetchedSec = Number.isFinite(snapshot.fetchedAt) && snapshot.fetchedAt > 0
    ? Math.floor(snapshot.fetchedAt / 1000)
    : 0;
  for (const group of snapshot.groups) {
    const buckets = Array.isArray(group?.buckets) ? group.buckets : [];
    for (const bucket of buckets) {
      const resetsAt = bucket?.resetsAt;
      if (Number.isFinite(resetsAt) && resetsAt > 0 && fetchedSec < resetsAt && currentTs >= resetsAt * 1000) {
        return true;
      }
    }
  }
  return false;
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
  loadUsageCache = null,
  saveUsageCache = null,
  getLiveRuntime = null,
  isRuntimeBusy = null,
  onUsageUpdated = null,
  statusTtlMs = STATUS_TTL_MS,
  usageTtlMs = USAGE_TTL_MS,
  usageBgDebounceMs = USAGE_BG_DEBOUNCE_MS,
  usageBgMinIntervalMs = USAGE_BG_MIN_INTERVAL_MS,
  getProbeCwd = () => os.tmpdir(),
  getEnv = () => ({}),
  binaryPath = null,
  clientVersion = "1.0.0",
  now = Date.now,
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
  createHostServer = null,
  hostIdleGraceMs = DEFAULT_IDLE_GRACE_MS,
} = {}) {
  let cachedStatus = null;
  let cachedAt = 0;
  let cachedUsage = null;
  let cachedUsageAt = 0;
  let inflightStatus = null;
  let inflightUsage = null;
  let scheduledUsageTimer = null;
  let loginProc = null;
  let loginCancelled = false;
  let busyChecker = typeof isRuntimeBusy === "function" ? isRuntimeBusy : null;
  let warmHostPromise = null;
  let binaryCache = null; // { value, checkedAt }

  function resolveProbeCwd() {
    const probeCwd = getProbeCwd();
    return probeCwd && existsSync(probeCwd) ? probeCwd : os.tmpdir();
  }

  const host = new AntigravityAcpHost(() => {
    const bin = resolveBinary();
    const cwd = resolveProbeCwd();
    const env = getEnv();
    if (typeof createHostServer === "function") {
      return createHostServer({ binaryPath: bin, cwd, env, clientVersion });
    }
    return new AntigravityAcpServer({
      binaryPath: bin,
      cwd,
      env,
      spawnFn,
      clientVersion,
      initTimeoutMs: PROBE_TIMEOUT_MS,
    });
  }, { idleGraceMs: hostIdleGraceMs });

  function clearScheduledUsageTimer() {
    if (scheduledUsageTimer) {
      clearTimeoutFn(scheduledUsageTimer);
      scheduledUsageTimer = null;
    }
  }

  function notifyUsageListeners(snapshot) {
    if (typeof onUsageUpdated !== "function" || !snapshot) return;
    try {
      onUsageUpdated(cloneUsage(snapshot, { cached: false, stale: false }));
    } catch {
      /* ignore listener failure */
    }
  }

  function isUsageFresh(currentTs = now()) {
    if (!cachedUsage || !(cachedUsageAt > 0)) return false;
    if ((currentTs - cachedUsageAt) >= usageTtlMs) return false;
    if (hasExpiredUsageReset(cachedUsage, currentTs)) return false;
    return true;
  }

  function peekUsage() {
    if (!cachedUsage) return null;
    return cloneUsage(cachedUsage, {
      cached: true,
      stale: !isUsageFresh(),
    });
  }

  function normalizedPermissionMode() {
    const mode = typeof getPermissionMode === "function" ? getPermissionMode() : INHERIT_ACP_MODE;
    return VALID_ACP_MODES.includes(mode) ? mode : INHERIT_ACP_MODE;
  }

  function readDefaultPermissions() {
    return readAntigravityPermissionSummary({ settingsPath, homeDir, existsSync, readFileSync });
  }

  function resolveBinary({ refresh = false } = {}) {
    const currentTs = now();
    if (!refresh && binaryCache) {
      const ttl = binaryCache.value ? BINARY_CACHE_TTL_MS : BINARY_MISS_TTL_MS;
      if ((currentTs - binaryCache.checkedAt) < ttl) return binaryCache.value;
    }
    const resolved = resolveAgyBinary({ binaryPath, existsSync });
    binaryCache = { value: resolved, checkedAt: currentTs };
    return resolved;
  }

  function invalidateBinaryCache() {
    binaryCache = null;
  }

  function normalizeThinkingLevels(raw) {
    if (!Array.isArray(raw)) return [];
    return [...new Set(raw.filter((item) => typeof item === "string" && item.trim()).map((item) => item.trim()))];
  }

  function normalizeModelsWithLevels(models, thinkingLevels) {
    if (!Array.isArray(models)) return [];
    const fallbackLevels = normalizeThinkingLevels(thinkingLevels);
    return models
      .filter((item) => item && typeof item === "object" && typeof item.id === "string" && item.id)
      .map((item) => {
        const levels = Array.isArray(item.levels) && item.levels.length
          ? normalizeThinkingLevels(item.levels)
          : (item.reasoning === true && fallbackLevels.length ? [...fallbackLevels] : null);
        return levels ? { ...item, levels } : { ...item };
      });
  }

  function buildSnapshot(base = {}, extra = {}) {
    const connected = !!base.connected;
    const thinkingLevels = normalizeThinkingLevels(base.thinkingLevels);
    const modes = Array.isArray(base.modes) ? base.modes
      : Array.isArray(base.acpModes) ? base.acpModes : [];
    const permissionMode = normalizedPermissionMode();
    return {
      providerId: ANTIGRAVITY_PROVIDER_ID,
      providerName: ANTIGRAVITY_PROVIDER_NAME,
      installed: !!base.installed,
      connected,
      binaryPath: base.binaryPath || null,
      version: base.version || null,
      models: normalizeModelsWithLevels(base.models, thinkingLevels),
      modes,
      acpModes: modes,
      acpMode: permissionMode,
      thinkingLevels,
      permissionMode,
      defaultPermissions: readDefaultPermissions(),
      cachedUsage: connected ? peekUsage() : null,
      error: base.error || null,
      ...extra,
    };
  }

  function cloneUsage(snapshot, extra = {}) {
    if (!snapshot) return null;
    return {
      description: snapshot.description || null,
      groups: Array.isArray(snapshot.groups)
        ? snapshot.groups.map((group) => ({
          ...group,
          buckets: Array.isArray(group?.buckets) ? group.buckets.map((bucket) => ({ ...bucket })) : [],
        }))
        : [],
      fetchedAt: Number.isFinite(snapshot.fetchedAt) ? snapshot.fetchedAt : 0,
      ...extra,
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
        acpModes: Array.isArray(snapshot.modes) ? snapshot.modes : [],
        acpMode: snapshot.permissionMode || normalizedPermissionMode(),
        thinkingLevels: normalizeThinkingLevels(snapshot.thinkingLevels),
      });
    } catch {
      /* ignore cache persistence failure */
    }
  }

  function persistUsage(usageSnapshot) {
    if (typeof saveUsageCache !== "function") return;
    try {
      saveUsageCache(usageSnapshot ? cloneUsage(usageSnapshot) : null);
    } catch {
      /* ignore usage cache persistence failure */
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
          modes: Array.isArray(persisted.modes) ? persisted.modes
            : Array.isArray(persisted.acpModes) ? persisted.acpModes : [],
          thinkingLevels: Array.isArray(persisted.thinkingLevels) ? persisted.thinkingLevels : [],
        });
      }
    } catch {
      /* ignore corrupt cache */
    }
  }

  if (typeof loadUsageCache === "function") {
    try {
      const persistedUsage = loadUsageCache();
      if (persistedUsage && typeof persistedUsage === "object" && Array.isArray(persistedUsage.groups)) {
        cachedUsage = cloneUsage(persistedUsage);
        cachedUsageAt = Number.isFinite(cachedUsage.fetchedAt) ? cachedUsage.fetchedAt : 0;
      }
    } catch {
      /* ignore corrupt usage cache */
    }
  }

  function syncFromLiveRuntime() {
    if (typeof getLiveRuntime !== "function") return null;
    let live = null;
    try {
      live = getLiveRuntime();
    } catch {
      return null;
    }
    if (!live || typeof live !== "object") return null;
    return recordRuntimeSnapshot({
      version: live.version || null,
      models: Array.isArray(live.models) ? live.models : null,
      modes: Array.isArray(live.modes) ? live.modes : null,
      thinkingLevels: Array.isArray(live.thinkingLevels) ? live.thinkingLevels : null,
    });
  }

  async function probeViaSharedHost(cwd) {
    const conn = host.connection();
    let probeConnected = false;
    try {
      await conn.start();
      const version = conn.agentInfo?.version || null;
      const authMethods = Array.isArray(conn.authMethods) ? conn.authMethods : [];
      const supportsImage = conn.agentCapabilities?.promptCapabilities?.image !== false;
      try {
        const sessionResult = await conn.request("session/new", { cwd, mcpServers: [] }, PROBE_TIMEOUT_MS);
        const parsed = parseAcpConfigState(sessionResult || {}, { supportsImage });
        if (sessionResult?.sessionId) {
          conn.closeSessionAsync(sessionResult.sessionId);
        }
        probeConnected = true;
        return {
          version,
          authMethods,
          connected: true,
          models: parsed.models,
          modes: parsed.modes,
          currentMode: parsed.currentMode,
          thinkingLevels: parsed.thinkingLevels,
        };
      } catch (sessionError) {
        const msg = errorText(sessionError);
        const needsAuth = sessionError?.code === -32000 || AUTH_ERROR_PATTERN.test(msg);
        return {
          version,
          authMethods,
          connected: false,
          models: [],
          modes: [],
          currentMode: "default",
          thinkingLevels: ["off"],
          error: needsAuth ? null : msg,
        };
      }
    } finally {
      conn.stop({ closeSession: false, allowIdleGrace: probeConnected && !inflightUsage });
    }
  }

  function startStatusProbe({ force = false } = {}) {
    if (inflightStatus) return inflightStatus;
    const pendingUsage = inflightUsage;

    let task;
    task = (async () => {
      try {
        if (pendingUsage) {
          // 实测 agy acp 与 agy usage 并发冷启动会争抢同一本地存储，导致配额耗时翻倍（~7s → ~14s）；
          // 若当前已有配额子进程在跑，排队等其结束后再核验状态。
          await pendingUsage.catch(() => null);
          if (!force) {
            const liveSnapshot = syncFromLiveRuntime();
            if (liveSnapshot) return buildSnapshot(liveSnapshot, { stale: false });
            if (cachedStatus && cachedAt > 0 && (now() - cachedAt) < statusTtlMs) {
              return buildSnapshot(cachedStatus, { stale: false });
            }
          }
        }
        const bin = resolveBinary();
        if (!bin) {
          cachedStatus = buildSnapshot({ installed: false, connected: false });
          cachedAt = now();
          return buildSnapshot(cachedStatus, { stale: false });
        }
        try {
          const cwd = resolveProbeCwd();
          const result = await probeViaSharedHost(cwd);
          cachedStatus = buildSnapshot({
            installed: true,
            binaryPath: bin,
            ...result,
          });
          cachedAt = now();
          persistSnapshot(cachedStatus);
          return buildSnapshot(cachedStatus, { stale: false });
        } catch (error) {
          cachedStatus = buildSnapshot({
            installed: true,
            binaryPath: bin,
            connected: false,
            error: errorText(error),
          });
          cachedAt = now();
          return buildSnapshot(cachedStatus, { stale: false });
        }
      } finally {
        if (inflightStatus === task) inflightStatus = null;
      }
    })();

    inflightStatus = task;
    return task;
  }

  async function status({ refresh = false, allowStale = false } = {}) {
    if (!refresh) {
      const liveSnapshot = syncFromLiveRuntime();
      if (liveSnapshot) {
        return buildSnapshot(liveSnapshot, { stale: false });
      }
    }
    const fresh = !!(cachedStatus && cachedAt > 0 && (now() - cachedAt) < statusTtlMs);
    if (!refresh && fresh) {
      return buildSnapshot(cachedStatus, { stale: false });
    }
    if (!refresh && allowStale && cachedStatus) {
      startStatusProbe({ force: false }).catch(() => null);
      return buildSnapshot(cachedStatus, { stale: true });
    }
    return startStatusProbe({ force: !!refresh });
  }

  function startUsageFetch() {
    clearScheduledUsageTimer();
    if (inflightUsage) return inflightUsage;
    const bin = resolveBinary();
    if (!bin) {
      return Promise.reject(new Error("未检测到官方 Antigravity CLI（agy），请先安装后再查看配额。"));
    }
    const pendingStatus = inflightStatus;
    let task;
    task = (async () => {
      try {
        if (pendingStatus) {
          const statusSnapshot = await pendingStatus.catch(() => null);
          if (statusSnapshot && statusSnapshot.installed && !statusSnapshot.connected && !statusSnapshot.error) {
            throw new Error("尚未登录 Google Antigravity，请先登录后查看配额");
          }
        }
        // Release idle-only probe host before spawning `agy usage` so the two CLIs do not contend on local storage.
        host.disposeIfIdle();
        const probeCwd = getProbeCwd();
        const cwd = probeCwd && existsSync(probeCwd) ? probeCwd : os.tmpdir();
        const freshUsage = await runAgyUsage(bin, {
          cwd,
          env: getEnv(),
          spawnFn,
          now,
        });
        const completedAt = now();
        cachedUsage = cloneUsage(freshUsage);
        cachedUsageAt = completedAt;
        if (cachedStatus && cachedStatus.installed && cachedStatus.connected && Array.isArray(cachedStatus.models) && cachedStatus.models.length > 0) {
          cachedAt = completedAt;
        }
        persistUsage(cachedUsage);
        notifyUsageListeners(cachedUsage);
        return cloneUsage(cachedUsage, { cached: false, stale: false });
      } catch (error) {
        if (/尚未登录 Google Antigravity/.test(errorText(error)) && cachedStatus && cachedStatus.connected) {
          cachedAt = 0;
        }
        throw error;
      } finally {
        if (inflightUsage === task) inflightUsage = null;
      }
    })();
    inflightUsage = task;
    return task;
  }

  async function usage({ refresh = false, allowStale = false } = {}) {
    if (!refresh && isUsageFresh()) {
      return cloneUsage(cachedUsage, { cached: true, stale: false });
    }
    if (!refresh && allowStale && cachedUsage) {
      startUsageFetch().catch(() => null);
      return cloneUsage(cachedUsage, { cached: true, stale: true });
    }
    return startUsageFetch();
  }

  function isAnyAcpBusy() {
    if (typeof busyChecker !== "function") return false;
    try { return !!busyChecker(); }
    catch { return false; }
  }

  function scheduleUsageRefresh({ delayMs = usageBgDebounceMs } = {}) {
    if (!canBootstrap()) return false;
    if (isAnyAcpBusy()) return false;
    clearScheduledUsageTimer();
    const currentTs = now();
    const sinceLast = cachedUsageAt > 0 ? Math.max(0, currentTs - cachedUsageAt) : Infinity;
    const cooldownRemaining = Number.isFinite(usageBgMinIntervalMs) && usageBgMinIntervalMs > 0 && sinceLast < usageBgMinIntervalMs
      ? (usageBgMinIntervalMs - sinceLast)
      : 0;
    const waitMs = Math.max(0, Number.isFinite(delayMs) ? delayMs : 0, cooldownRemaining);
    scheduledUsageTimer = setTimeoutFn(() => {
      scheduledUsageTimer = null;
      if (!isAvailable() || isAnyAcpBusy()) return;
      startUsageFetch().catch(() => null);
    }, waitMs);
    if (scheduledUsageTimer && typeof scheduledUsageTimer.unref === "function") {
      scheduledUsageTimer.unref();
    }
    return true;
  }

  async function login() {
    if (loginProc) throw new Error("已有进行中的 Antigravity 登录流程");
    const bin = resolveBinary();
    if (!bin) {
      throw new Error("未检测到官方 Antigravity CLI（agy），请先安装后再登录。");
    }

    loginCancelled = false;
    const probeCwd = getProbeCwd();
    let result;
    try {
      result = await runAcpProbe(bin, {
        cwd: probeCwd && existsSync(probeCwd) ? probeCwd : os.tmpdir(),
        env: getEnv(), spawnFn, clientVersion, action: "login", timeoutMs: LOGIN_TIMEOUT_MS,
        onSpawn: proc => { loginProc = proc; },
      });
    } catch (error) {
      if (loginCancelled) throw new Error("已取消 Google Antigravity 登录");
      if (/不支持浏览器登录|超时/.test(error.message)) throw error;
      throw new Error("Google 授权失败，请检查浏览器和网络，或在终端运行 agy 登录后刷新。");
    } finally { loginProc = null; }
    if (loginCancelled) throw new Error("已取消 Google Antigravity 登录");
    if (!result.connected) throw new Error("尚未检测到有效的 Antigravity 会话，请重试。");
    host.dispose();
    const next = recordRuntimeSnapshot(result);
    cachedUsage = null;
    cachedUsageAt = 0;
    persistUsage(null);
    void warmUsage();
    return next;
  }

  function cancelLogin() {
    if (!loginProc) return { cancelled: false };
    loginCancelled = true;
    const proc = loginProc;
    try { proc.kill(); } catch { /* ignore */ }
    return { cancelled: true };
  }

  async function logout() {
    clearScheduledUsageTimer();
    host.dispose();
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
      thinkingLevels: [],
    });
    cachedAt = now();
    cachedUsage = null;
    cachedUsageAt = 0;
    persistSnapshot(cachedStatus);
    persistUsage(null);
    return buildSnapshot(cachedStatus);
  }

  function updatePermissionMode(mode) {
    const normalized = String(mode || "").trim();
    if (!VALID_ACP_MODES.includes(normalized)) {
      throw new Error(`不支持的 Antigravity 权限模式：${normalized}`);
    }
    if (typeof setPermissionMode === "function") setPermissionMode(normalized);
    if (cachedStatus) {
      cachedStatus.permissionMode = normalized;
      cachedStatus.acpMode = normalized;
    }
    return {
      permissionMode: normalized,
      defaultPermissions: readDefaultPermissions(),
    };
  }

  function recordRuntimeSnapshot({ version = null, models = null, modes = null, thinkingLevels = null } = {}) {
    const bin = resolveBinary();
    const nextThinking = Array.isArray(thinkingLevels) && thinkingLevels.length
      ? thinkingLevels
      : (cachedStatus?.thinkingLevels || []);
    const nextModels = Array.isArray(models) && models.length ? models : (cachedStatus?.models || []);
    const nextModes = Array.isArray(modes) && modes.length ? modes : (cachedStatus?.modes || []);
    cachedStatus = buildSnapshot({
      installed: true,
      binaryPath: bin || cachedStatus?.binaryPath || null,
      connected: true,
      version: version || cachedStatus?.version || null,
      models: nextModels,
      modes: nextModes,
      thinkingLevels: nextThinking,
    });
    cachedAt = now();
    persistSnapshot(cachedStatus);
    return buildSnapshot(cachedStatus);
  }

  function cachedModels() {
    return cachedStatus && cachedStatus.connected && Array.isArray(cachedStatus.models)
      ? cachedStatus.models.map((item) => ({ ...item, ...(Array.isArray(item.levels) ? { levels: [...item.levels] } : {}) }))
      : [];
  }

  function cachedThinkingLevels() {
    return cachedStatus && Array.isArray(cachedStatus.thinkingLevels)
      ? [...cachedStatus.thinkingLevels]
      : [];
  }

  function cachedModes() {
    return cachedStatus && Array.isArray(cachedStatus.modes)
      ? cachedStatus.modes.map((item) => ({ ...item }))
      : [];
  }

  function cachedSnapshot() {
    if (cachedStatus) return buildSnapshot(cachedStatus, { stale: !(cachedAt > 0 && (now() - cachedAt) < statusTtlMs) });
    const bin = resolveBinary();
    return buildSnapshot({ installed: !!bin, binaryPath: bin, connected: false }, { stale: true });
  }

  function setBusyChecker(fn) {
    busyChecker = typeof fn === "function" ? fn : null;
  }

  function warmHost() {
    if (host.isRunning()) return Promise.resolve(true);
    if (warmHostPromise) return warmHostPromise;
    if (!resolveBinary()) return Promise.resolve(false);
    warmHostPromise = host.warm()
      .then(() => true)
      .catch(() => false)
      .finally(() => { warmHostPromise = null; });
    return warmHostPromise;
  }

  function isAvailable() {
    if (cachedStatus && cachedStatus.installed && cachedStatus.connected) return true;
    return !!syncFromLiveRuntime();
  }

  function canBootstrap() {
    if (syncFromLiveRuntime()) return true;
    if (cachedStatus) return !!(cachedStatus.installed && cachedStatus.connected);
    return !!resolveBinary();
  }

  function warmStatus() {
    return status().catch(() => null);
  }

  function warmUsage() {
    if (!isAvailable()) return Promise.resolve(null);
    return usage({ refresh: false }).catch(() => null);
  }

  function dispose() {
    clearScheduledUsageTimer();
    cancelLogin();
    host.dispose();
  }

  return {
    providerId: ANTIGRAVITY_PROVIDER_ID,
    providerName: ANTIGRAVITY_PROVIDER_NAME,
    host,
    warmHost,
    setBusyChecker,
    status,
    warmStatus,
    usage,
    peekUsage,
    warmUsage,
    scheduleUsageRefresh,
    login,
    cancelLogin,
    logout,
    dispose,
    setPermissionMode: updatePermissionMode,
    getPermissionMode: normalizedPermissionMode,
    resolveBinary,
    invalidateBinaryCache,
    recordRuntimeSnapshot,
    cachedModels,
    cachedThinkingLevels,
    cachedModes,
    cachedSnapshot,
    peekStatus: cachedSnapshot,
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
