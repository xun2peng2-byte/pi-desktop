"use strict";

// ---------------------------------------------------------------------------
// SSH 服务器性能监控（主进程）：
// 通过现有 ssh2 共享连接执行一次轻量 POSIX 探测命令，采集 CPU、负载、内存/Swap、
// 磁盘分区、网络实时速率及 Top 进程，无需在目标服务器安装任何代理。
// ---------------------------------------------------------------------------

const { errorText } = require("./error-text");

const DEFAULT_INTERVAL_MS = 3000;
const MIN_INTERVAL_MS = 1500;
const MAX_INTERVAL_MS = 30000;
const MAX_HISTORY = 30;
const PROBE_TIMEOUT_SECONDS = 12;

const IGNORED_FS_TYPES = new Set([
  "tmpfs", "devtmpfs", "devfs", "overlay", "squashfs", "udev",
  "efivarfs", "proc", "sysfs", "cgroup", "cgroup2", "nsfs",
  "fuse.lxcfs", "autofs", "mqueue", "hugetlbfs", "debugfs", "tracefs",
  "ramfs", "securityfs", "pstore", "configfs", "binfmt_misc", "none",
]);

function clampInterval(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return DEFAULT_INTERVAL_MS;
  return Math.max(MIN_INTERVAL_MS, Math.min(MAX_INTERVAL_MS, Math.round(num)));
}

function buildMonitorScript({ withCpuDelta = false } = {}) {
  const cpuDeltaStep = withCpuDelta
    ? "printf '==CPU1==\\n'; head -n 1 /proc/stat 2>/dev/null || true; sleep 0.2 2>/dev/null || true; "
    : "";
  return [
    "LC_ALL=C sh -c '",
    "printf \"__PI_MON_V1__\\n\";",
    "printf \"==HOST==\\n\";",
    "uname -s 2>/dev/null || echo unknown;",
    "uname -r 2>/dev/null || true;",
    "hostname 2>/dev/null || true;",
    "nproc 2>/dev/null || grep -c \"^processor\" /proc/cpuinfo 2>/dev/null || sysctl -n hw.ncpu 2>/dev/null || echo 1;",
    "if [ -r /proc/stat ]; then ",
    cpuDeltaStep,
    "printf \"==CPU==\\n\"; head -n 1 /proc/stat 2>/dev/null || true;",
    "printf \"==LOAD==\\n\"; cat /proc/loadavg 2>/dev/null || true;",
    "printf \"==UPTIME==\\n\"; cat /proc/uptime 2>/dev/null || true;",
    "printf \"==MEM==\\n\"; grep -E \"^(MemTotal|MemFree|MemAvailable|Buffers|Cached|SReclaimable|SwapTotal|SwapFree):\" /proc/meminfo 2>/dev/null || true;",
    "printf \"==NET==\\n\"; cat /proc/net/dev 2>/dev/null || true;",
    "else ",
    "printf \"==LOAD==\\n\"; sysctl -n vm.loadavg 2>/dev/null || true;",
    "printf \"==UPTIME==\\n\"; sysctl -n kern.boottime 2>/dev/null || true;",
    "printf \"==DARWIN_MEM==\\n\"; sysctl -n hw.memsize 2>/dev/null || true; vm_stat 2>/dev/null || true;",
    "printf \"==DARWIN_CPU==\\n\"; top -l 1 -n 0 2>/dev/null | grep -E \"CPU usage\" | head -n 1 || true;",
    "fi;",
    "printf \"==DISK==\\n\"; df -kP 2>/dev/null || df -k 2>/dev/null || true;",
    "printf \"==PROCS==\\n\"; (ps -eo pid=,user=,pcpu=,pmem=,comm= --sort=-pcpu 2>/dev/null || ps -Ao pid=,user=,pcpu=,pmem=,comm= -r 2>/dev/null || ps -eo pid=,user=,pcpu=,pmem=,comm= 2>/dev/null) | head -n 10;",
    "printf \"==END==\\n\"",
    "'",
  ].join("");
}

function splitSections(raw) {
  const text = String(raw || "");
  const startIndex = text.indexOf("__PI_MON_V1__");
  const sliced = startIndex >= 0 ? text.slice(startIndex + "__PI_MON_V1__".length) : text;
  const sections = {};
  let current = null;
  for (const line of sliced.split(/\r?\n/)) {
    const marker = /^==([A-Z0-9_]+)==$/.exec(line.trim());
    if (marker) {
      if (marker[1] === "END") break;
      current = marker[1];
      sections[current] = [];
      continue;
    }
    if (current) sections[current].push(line);
  }
  return sections;
}

function parseCpuLine(line) {
  const match = /^cpu\s+(.+)$/.exec(String(line || "").trim());
  if (!match) return null;
  const nums = match[1].trim().split(/\s+/).map((item) => Number(item) || 0);
  if (nums.length < 4) return null;
  const [user, nice, system, idle, iowait = 0, irq = 0, softirq = 0, steal = 0] = nums;
  const idleAll = idle + iowait;
  const total = user + nice + system + idle + iowait + irq + softirq + steal;
  return { user: user + nice, system: system + irq + softirq + steal, iowait, idle: idleAll, total };
}

function diffCpuTicks(prev, curr) {
  if (!prev || !curr) return null;
  const totalDelta = curr.total - prev.total;
  if (totalDelta <= 0) return { percent: 0, userPct: 0, sysPct: 0, iowaitPct: 0 };
  const idleDelta = Math.max(0, curr.idle - prev.idle);
  const usedDelta = Math.max(0, totalDelta - idleDelta);
  const round1 = (val) => Math.round(Math.max(0, Math.min(100, val)) * 10) / 10;
  return {
    percent: round1((usedDelta / totalDelta) * 100),
    userPct: round1((Math.max(0, curr.user - prev.user) / totalDelta) * 100),
    sysPct: round1((Math.max(0, curr.system - prev.system) / totalDelta) * 100),
    iowaitPct: round1((Math.max(0, curr.iowait - prev.iowait) / totalDelta) * 100),
  };
}

function parseDarwinCpu(lines) {
  const line = (lines || []).find((item) => /CPU usage/i.test(item));
  if (!line) return null;
  const userMatch = /([\d.]+)%\s*user/i.exec(line);
  const sysMatch = /([\d.]+)%\s*sys/i.exec(line);
  const idleMatch = /([\d.]+)%\s*idle/i.exec(line);
  const userPct = userMatch ? Number(userMatch[1]) : 0;
  const sysPct = sysMatch ? Number(sysMatch[1]) : 0;
  const percent = idleMatch
    ? Math.max(0, Math.min(100, 100 - Number(idleMatch[1])))
    : Math.max(0, Math.min(100, userPct + sysPct));
  return {
    percent: Math.round(percent * 10) / 10,
    userPct: Math.round(userPct * 10) / 10,
    sysPct: Math.round(sysPct * 10) / 10,
    iowaitPct: 0,
  };
}

function parseLoad(lines) {
  const text = (lines || []).join(" ").replace(/[{}]/g, " ").trim();
  const nums = text.split(/\s+/).slice(0, 3).map((item) => Number(item));
  if (nums.length === 3 && nums.every((n) => Number.isFinite(n))) {
    return nums.map((n) => Math.round(n * 100) / 100);
  }
  return null;
}

function parseUptime(lines, nowMs) {
  const text = (lines || []).join(" ").trim();
  if (!text) return null;
  const secMatch = /sec\s*=\s*(\d+)/.exec(text);
  if (secMatch) {
    const bootSec = Number(secMatch[1]);
    return Math.max(0, Math.floor(nowMs / 1000) - bootSec);
  }
  const first = Number(text.split(/\s+/)[0]);
  return Number.isFinite(first) && first >= 0 ? Math.floor(first) : null;
}

function parseLinuxMemory(lines) {
  const values = {};
  for (const line of lines || []) {
    const match = /^([A-Za-z0-9_]+):\s+(\d+)/.exec(line.trim());
    if (match) values[match[1]] = Number(match[2]) * 1024;
  }
  const totalBytes = values.MemTotal || 0;
  if (totalBytes <= 0) return null;
  const availableBytes = values.MemAvailable !== undefined
    ? Math.min(totalBytes, values.MemAvailable)
    : Math.min(totalBytes, (values.MemFree || 0) + (values.Buffers || 0) + (values.Cached || 0) + (values.SReclaimable || 0));
  const usedBytes = Math.max(0, totalBytes - availableBytes);
  const swapTotalBytes = values.SwapTotal || 0;
  const swapUsedBytes = Math.max(0, swapTotalBytes - (values.SwapFree || 0));
  return {
    totalBytes,
    usedBytes,
    availableBytes,
    percent: Math.round((usedBytes / totalBytes) * 1000) / 10,
    swapTotalBytes,
    swapUsedBytes,
    swapPercent: swapTotalBytes > 0 ? Math.round((swapUsedBytes / swapTotalBytes) * 1000) / 10 : 0,
  };
}

function parseDarwinMemory(lines) {
  if (!lines || !lines.length) return null;
  const totalBytes = Number(String(lines[0] || "").trim()) || 0;
  if (totalBytes <= 0) return null;
  let pageSize = 4096;
  const stats = {};
  for (const line of lines.slice(1)) {
    const pageMatch = /page size of (\d+) bytes/i.exec(line);
    if (pageMatch) { pageSize = Number(pageMatch[1]) || 4096; continue; }
    const kv = /^([^:]+):\s+(\d+)/.exec(line.trim());
    if (kv) stats[kv[1].trim()] = Number(kv[2]) * pageSize;
  }
  const usedBytes = Math.min(totalBytes, (stats["Pages active"] || 0) + (stats["Pages wired down"] || 0) + (stats["Pages occupied by compressor"] || 0));
  const availableBytes = Math.max(0, totalBytes - usedBytes);
  return {
    totalBytes,
    usedBytes,
    availableBytes,
    percent: Math.round((usedBytes / totalBytes) * 1000) / 10,
    swapTotalBytes: 0,
    swapUsedBytes: 0,
    swapPercent: 0,
  };
}

function parseDisks(lines) {
  const results = [];
  const seenMounts = new Set();
  for (const rawLine of (lines || []).slice(1)) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = line.split(/\s+/);
    if (parts.length < 6) continue;
    const filesystem = parts[0];
    const totalKb = Number(parts[1]);
    const usedKb = Number(parts[2]);
    const availKb = Number(parts[3]);
    const mount = parts.slice(5).join(" ");
    if (!Number.isFinite(totalKb) || totalKb <= 0 || !mount) continue;
    if (IGNORED_FS_TYPES.has(filesystem)) continue;
    if (/^\/(proc|sys|dev|run|snap|var\/lib\/docker\/overlay2)\b/.test(mount) && mount !== "/") continue;
    if (seenMounts.has(mount)) continue;
    seenMounts.add(mount);
    const totalBytes = totalKb * 1024;
    const usedBytes = Math.max(0, usedKb * 1024);
    const availBytes = Math.max(0, availKb * 1024);
    const pctRaw = parseFloat(String(parts[4] || "").replace("%", ""));
    const percent = Number.isFinite(pctRaw) ? pctRaw : Math.round((usedBytes / totalBytes) * 1000) / 10;
    results.push({ filesystem, mount, totalBytes, usedBytes, availBytes, percent });
  }
  results.sort((a, b) => {
    if (a.mount === "/") return -1;
    if (b.mount === "/") return 1;
    return b.totalBytes - a.totalBytes;
  });
  return results.slice(0, 8);
}

function parseLinuxNet(lines, prevState, nowMs) {
  const interfaces = [];
  let totalRxBytes = 0;
  let totalTxBytes = 0;
  for (const rawLine of lines || []) {
    const colon = rawLine.indexOf(":");
    if (colon < 0) continue;
    const name = rawLine.slice(0, colon).trim();
    if (!name || name === "lo" || name === "lo0" || /^veth|^br-|^docker/.test(name)) continue;
    const fields = rawLine.slice(colon + 1).trim().split(/\s+/);
    if (fields.length < 10) continue;
    const rxBytes = Number(fields[0]) || 0;
    const txBytes = Number(fields[8]) || 0;
    totalRxBytes += rxBytes;
    totalTxBytes += txBytes;
    interfaces.push({ name, rxBytes, txBytes });
  }
  if (!interfaces.length) return null;
  let rxBytesPerSec = null;
  let txBytesPerSec = null;
  if (prevState && prevState.net && prevState.ts && nowMs > prevState.ts) {
    const dtSec = (nowMs - prevState.ts) / 1000;
    if (dtSec > 0.1) {
      const rxDelta = totalRxBytes - prevState.net.totalRxBytes;
      const txDelta = totalTxBytes - prevState.net.totalTxBytes;
      rxBytesPerSec = rxDelta >= 0 ? Math.round(rxDelta / dtSec) : 0;
      txBytesPerSec = txDelta >= 0 ? Math.round(txDelta / dtSec) : 0;
    }
  }
  return {
    rxBytesPerSec,
    txBytesPerSec,
    totalRxBytes,
    totalTxBytes,
    interfaces: interfaces.slice(0, 6),
  };
}

function parseProcesses(lines) {
  const processes = [];
  for (const rawLine of lines || []) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = /^(\d+)\s+(\S+)\s+([\d.]+)\s+([\d.]+)\s+(.+)$/.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    const user = match[2];
    const cpu = Number(match[3]);
    const mem = Number(match[4]);
    const command = match[5].trim();
    if (!Number.isFinite(pid) || !command) continue;
    processes.push({ pid, user, cpu, mem, command });
  }
  processes.sort((a, b) => b.cpu - a.cpu || b.mem - a.mem);
  return processes.slice(0, 8);
}

function parseMonitorOutput(rawOutput, prevState = null, nowMs = Date.now()) {
  const sections = splitSections(rawOutput);
  const hostLines = (sections.HOST || []).map((line) => line.trim());
  const osName = hostLines[0] || "unknown";
  const kernel = hostLines[1] || "";
  const hostname = hostLines[2] || "";
  const cores = Math.max(1, parseInt(hostLines[3], 10) || 1);

  const cpuTicks = parseCpuLine((sections.CPU || [])[0]);
  const cpuTicksPrevInScript = parseCpuLine((sections.CPU1 || [])[0]);
  const cpuDiff = cpuTicks
    ? (prevState && prevState.cpuTicks ? diffCpuTicks(prevState.cpuTicks, cpuTicks) : diffCpuTicks(cpuTicksPrevInScript, cpuTicks))
    : parseDarwinCpu(sections.DARWIN_CPU);

  const load = parseLoad(sections.LOAD);
  const uptimeSeconds = parseUptime(sections.UPTIME, nowMs);
  const memory = sections.MEM ? parseLinuxMemory(sections.MEM) : parseDarwinMemory(sections.DARWIN_MEM);
  const disks = parseDisks(sections.DISK);
  const network = sections.NET ? parseLinuxNet(sections.NET, prevState, nowMs) : null;
  const processes = parseProcesses(sections.PROCS);

  const sample = {
    ts: nowMs,
    host: { os: osName, kernel, hostname, cores },
    uptimeSeconds,
    cpu: {
      percent: cpuDiff ? cpuDiff.percent : null,
      userPct: cpuDiff ? cpuDiff.userPct : null,
      sysPct: cpuDiff ? cpuDiff.sysPct : null,
      iowaitPct: cpuDiff ? cpuDiff.iowaitPct : null,
      cores,
      load,
    },
    memory,
    disks,
    network,
    processes,
  };

  const nextRawState = {
    ts: nowMs,
    cpuTicks: cpuTicks || null,
    net: network ? { totalRxBytes: network.totalRxBytes, totalTxBytes: network.totalTxBytes } : null,
  };
  return { sample, nextRawState };
}

class SshMonitor {
  constructor({ executeReference, sendToOwner, now = () => Date.now() }) {
    this.executeReference = executeReference;
    this.sendToOwner = sendToOwner || (() => {});
    this.now = now;
    this.states = new Map(); // connectionId → { rawState, history, inFlight, timer, intervalMs, subscribers: Map<ownerId, intervalMs> }
  }

  ensureState(connectionId) {
    const id = String(connectionId || "");
    if (!id) throw new Error("缺少 SSH 连接 ID");
    let state = this.states.get(id);
    if (!state) {
      state = {
        connectionId: id,
        rawState: null,
        history: [],
        inFlight: null,
        timer: null,
        intervalMs: DEFAULT_INTERVAL_MS,
        subscribers: new Map(),
      };
      this.states.set(id, state);
    }
    return state;
  }

  effectiveInterval(state) {
    if (!state.subscribers.size) return DEFAULT_INTERVAL_MS;
    return Math.min(...state.subscribers.values());
  }

  scheduleNext(state) {
    clearTimeout(state.timer);
    state.timer = null;
    if (!state.subscribers.size) return;
    state.intervalMs = this.effectiveInterval(state);
    state.timer = setTimeout(() => {
      state.timer = null;
      if (!state.subscribers.size) return;
      this.sample(state.connectionId, { broadcast: true }).catch(() => {}).finally(() => {
        if (this.states.get(state.connectionId) === state && state.subscribers.size) {
          this.scheduleNext(state);
        }
      });
    }, state.intervalMs);
    if (typeof state.timer.unref === "function") state.timer.unref();
  }

  broadcast(state, payload) {
    for (const ownerId of state.subscribers.keys()) {
      this.sendToOwner(ownerId, "ssh:monitorData", { connectionId: state.connectionId, ...payload });
    }
  }

  async sample(connectionId, { broadcast = false } = {}) {
    const state = this.ensureState(connectionId);
    if (state.inFlight) return state.inFlight;
    let run;
    run = (async () => {
      const script = buildMonitorScript({ withCpuDelta: !state.rawState });
      try {
        const result = await this.executeReference(state.connectionId, script, {
          timeoutSeconds: PROBE_TIMEOUT_SECONDS,
          interactive: false,
        });
        if (result.timedOut) throw new Error("性能采集超时");
        if (result.cancelled) throw new Error("性能采集已取消");
        if (!String(result.output || "").includes("__PI_MON_V1__")) {
          throw new Error(String(result.output || "").trim() || `远端返回异常（退出码 ${result.exitCode}）`);
        }
        const { sample, nextRawState } = parseMonitorOutput(result.output, state.rawState, this.now());
        state.rawState = nextRawState;
        state.history.push(sample);
        if (state.history.length > MAX_HISTORY) state.history.shift();
        const payload = { sample, history: [...state.history], intervalMs: state.intervalMs };
        if (broadcast) this.broadcast(state, payload);
        return payload;
      } catch (error) {
        const message = errorText(error);
        if (broadcast) this.broadcast(state, { error: message, history: [...state.history] });
        throw new Error(message);
      }
    })().finally(() => {
      if (state.inFlight === run) state.inFlight = null;
    });
    state.inFlight = run;
    return run;
  }

  async start(ownerId, connectionId, options = {}) {
    const state = this.ensureState(connectionId);
    const intervalMs = clampInterval(options.intervalMs);
    state.subscribers.set(ownerId, intervalMs);
    state.intervalMs = this.effectiveInterval(state);
    clearTimeout(state.timer);
    state.timer = null;
    try {
      const payload = await this.sample(state.connectionId, { broadcast: true });
      if (state.subscribers.has(ownerId)) this.scheduleNext(state);
      return payload;
    } catch (error) {
      if (state.subscribers.has(ownerId)) this.scheduleNext(state);
      throw error;
    }
  }

  stop(ownerId, connectionId) {
    const state = this.states.get(String(connectionId || ""));
    if (!state) return { stopped: false };
    state.subscribers.delete(ownerId);
    if (!state.subscribers.size) {
      clearTimeout(state.timer);
      state.timer = null;
    } else {
      this.scheduleNext(state);
    }
    return { stopped: true };
  }

  stopForOwner(ownerId) {
    for (const state of this.states.values()) {
      if (state.subscribers.has(ownerId)) this.stop(ownerId, state.connectionId);
    }
  }

  stopForConnection(connectionId) {
    const state = this.states.get(String(connectionId || ""));
    if (!state) return;
    clearTimeout(state.timer);
    state.timer = null;
    state.subscribers.clear();
    this.states.delete(state.connectionId);
  }

  stopAll() {
    for (const id of [...this.states.keys()]) this.stopForConnection(id);
  }
}

module.exports = {
  DEFAULT_INTERVAL_MS,
  MAX_HISTORY,
  SshMonitor,
  buildMonitorScript,
  clampInterval,
  parseMonitorOutput,
};
