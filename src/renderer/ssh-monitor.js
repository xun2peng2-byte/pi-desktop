"use strict";

// ============================================================================
// SSH 工作区服务器性能监控视图（顶部简洁状态条 + 可展开详细仪表盘）
// 支持实时 CPU / 负载 / 内存与 Swap / 磁盘分区 / 网络速率 / Top 进程展示，
// 内置纯 SVG 实时趋势折线图（无第三方图表库依赖）。
// ============================================================================

window.SshMonitorView = (() => {
  const INTERVAL_OPTIONS = [
    { value: 2000, label: "2s" },
    { value: 3000, label: "3s" },
    { value: 5000, label: "5s" },
    { value: 10000, label: "10s" },
  ];

  const esc = (value) => (typeof escapeHtml === "function"
    ? escapeHtml(value == null ? "" : String(value))
    : String(value == null ? "" : value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;"));

  function formatBytes(bytes) {
    const value = Number(bytes);
    if (!Number.isFinite(value) || value < 0) return "-";
    if (value < 1024) return `${Math.round(value)} B`;
    if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
    if (value < 1024 * 1024 * 1024) return `${(value / 1024 / 1024).toFixed(1)} MB`;
    if (value < 1024 * 1024 * 1024 * 1024) return `${(value / 1024 / 1024 / 1024).toFixed(2)} GB`;
    return `${(value / 1024 / 1024 / 1024 / 1024).toFixed(2)} TB`;
  }

  function formatRate(bytesPerSec) {
    if (bytesPerSec == null || !Number.isFinite(Number(bytesPerSec))) return "--";
    return `${formatBytes(bytesPerSec)}/s`;
  }

  function formatUptime(seconds) {
    const total = Number(seconds);
    if (!Number.isFinite(total) || total < 0) return "";
    const days = Math.floor(total / 86400);
    const hours = Math.floor((total % 86400) / 3600);
    const mins = Math.floor((total % 3600) / 60);
    if (days > 0) return `${days} 天 ${hours} 小时`;
    if (hours > 0) return `${hours} 小时 ${mins} 分钟`;
    return `${Math.max(1, mins)} 分钟`;
  }

  function levelClass(percent) {
    const value = Number(percent);
    if (!Number.isFinite(value)) return "neutral";
    if (value >= 85) return "danger";
    if (value >= 65) return "warn";
    return "ok";
  }

  function formatPct(value) {
    return value == null || !Number.isFinite(Number(value)) ? "--" : `${Number(value).toFixed(1)}%`;
  }

  /** 生成轻量 SVG 面积折线图（0..max）。 */
  function sparklineSvg(values, { max = 100, color = "var(--accent)", height = 42, width = 180 } = {}) {
    const cleaned = (values || []).filter((v) => typeof v === "number" && Number.isFinite(v));
    if (cleaned.length < 2) {
      return `<svg class="sshm-spark" viewBox="0 0 ${width} ${height}" preserveAspectRatio="none" aria-hidden="true">` +
        `<line x1="0" y1="${height - 1}" x2="${width}" y2="${height - 1}" stroke="${color}" stroke-opacity="0.25" stroke-width="1"/>` +
      `</svg>`;
    }
    const ceiling = Math.max(max, ...cleaned, 1);
    const step = width / Math.max(1, cleaned.length - 1);
    const points = cleaned.map((val, idx) => {
      const x = Math.round(idx * step * 10) / 10;
      const clamped = Math.max(0, Math.min(ceiling, val));
      const y = Math.round((height - 3 - (clamped / ceiling) * (height - 6)) * 10) / 10;
      return [x, y];
    });
    const linePath = points.map(([x, y], i) => `${i === 0 ? "M" : "L"}${x} ${y}`).join(" ");
    const areaPath = `${linePath} L${points[points.length - 1][0]} ${height} L${points[0][0]} ${height} Z`;
    return (
      `<svg class="sshm-spark" viewBox="0 0 ${width} ${height}" preserveAspectRatio="none" aria-hidden="true">` +
        `<path d="${areaPath}" fill="${color}" fill-opacity="0.14" stroke="none"/>` +
        `<path d="${linePath}" fill="none" stroke="${color}" stroke-width="1.6" stroke-linejoin="round" stroke-linecap="round"/>` +
      `</svg>`
    );
  }

  /** 双曲线 SVG（用于网络下行/上行）。 */
  function dualSparklineSvg(rxValues, txValues, { height = 42, width = 180 } = {}) {
    const rx = (rxValues || []).map((v) => (typeof v === "number" && Number.isFinite(v) ? v : 0));
    const tx = (txValues || []).map((v) => (typeof v === "number" && Number.isFinite(v) ? v : 0));
    const count = Math.max(rx.length, tx.length);
    if (count < 2) {
      return `<svg class="sshm-spark" viewBox="0 0 ${width} ${height}" preserveAspectRatio="none" aria-hidden="true">` +
        `<line x1="0" y1="${height - 1}" x2="${width}" y2="${height - 1}" stroke="var(--border-strong)" stroke-width="1"/>` +
      `</svg>`;
    }
    const ceiling = Math.max(1024, ...rx, ...tx);
    const buildPath = (series) => {
      const step = width / Math.max(1, series.length - 1);
      return series.map((val, idx) => {
        const x = Math.round(idx * step * 10) / 10;
        const y = Math.round((height - 3 - (Math.max(0, val) / ceiling) * (height - 6)) * 10) / 10;
        return `${idx === 0 ? "M" : "L"}${x} ${y}`;
      }).join(" ");
    };
    return (
      `<svg class="sshm-spark" viewBox="0 0 ${width} ${height}" preserveAspectRatio="none" aria-hidden="true">` +
        `<path d="${buildPath(rx)}" fill="none" stroke="var(--green, #22c55e)" stroke-width="1.6" stroke-linejoin="round" stroke-linecap="round"/>` +
        `<path d="${buildPath(tx)}" fill="none" stroke="var(--accent, #4f8cff)" stroke-width="1.6" stroke-linejoin="round" stroke-linecap="round"/>` +
      `</svg>`
    );
  }

  function renderStrip(state) {
    const sample = state.sample;
    if (!sample) {
      return (
        `<div class="sshm-strip">` +
          `<span class="sshm-strip-status">${state.error
            ? `<span class="sshm-err-dot"></span>性能监控异常：${esc(state.error)}`
            : `<span class="spinner sshm-spin"></span>正在采集服务器性能指标…`}</span>` +
          `<span class="sshw-bar-spacer"></span>` +
          `<button class="sshm-mini-btn" type="button" data-sshm-refresh title="立即刷新">刷新</button>` +
          `<button class="sshm-mini-btn" type="button" data-sshm-expand title="展开性能详情">详情 ▾</button>` +
        `</div>`
      );
    }

    const cpuPct = sample.cpu ? sample.cpu.percent : null;
    const mem = sample.memory;
    const rootDisk = (sample.disks || [])[0] || null;
    const net = sample.network;
    const load1 = sample.cpu && Array.isArray(sample.cpu.load) ? sample.cpu.load[0] : null;
    const cpuLv = levelClass(cpuPct);
    const memLv = levelClass(mem && mem.percent);
    const diskLv = levelClass(rootDisk && rootDisk.percent);

    return (
      `<div class="sshm-strip" data-sshm-strip>` +
        `<button class="sshm-chip" type="button" data-sshm-expand title="点击展开详细性能监控">` +
          `<span class="sshm-chip-label">CPU</span>` +
          `<span class="sshm-chip-val ${cpuLv}">${esc(formatPct(cpuPct))}</span>` +
          `<span class="sshm-bar-mini"><i class="${cpuLv}" style="width:${Math.min(100, Math.max(0, Number(cpuPct) || 0))}%"></i></span>` +
        `</button>` +
        `<button class="sshm-chip" type="button" data-sshm-expand title="${mem ? `已用 ${formatBytes(mem.usedBytes)} / 总计 ${formatBytes(mem.totalBytes)}` : "内存"}">` +
          `<span class="sshm-chip-label">内存</span>` +
          `<span class="sshm-chip-val ${memLv}">${esc(formatPct(mem && mem.percent))}</span>` +
          `<span class="sshm-bar-mini"><i class="${memLv}" style="width:${Math.min(100, Math.max(0, Number(mem && mem.percent) || 0))}%"></i></span>` +
          (mem ? `<span class="sshm-chip-sub">${esc(formatBytes(mem.usedBytes))}/${esc(formatBytes(mem.totalBytes))}</span>` : "") +
        `</button>` +
        (rootDisk
          ? `<button class="sshm-chip" type="button" data-sshm-expand title="挂载点 ${esc(rootDisk.mount)}：已用 ${formatBytes(rootDisk.usedBytes)} / ${formatBytes(rootDisk.totalBytes)}">` +
              `<span class="sshm-chip-label">磁盘 ${esc(rootDisk.mount)}</span>` +
              `<span class="sshm-chip-val ${diskLv}">${esc(formatPct(rootDisk.percent))}</span>` +
            `</button>`
          : "") +
        (net
          ? `<button class="sshm-chip" type="button" data-sshm-expand title="实时网络吞吐">` +
              `<span class="sshm-chip-label">网络</span>` +
              `<span class="sshm-net-val"><span class="rx">↓${esc(formatRate(net.rxBytesPerSec))}</span><span class="tx">↑${esc(formatRate(net.txBytesPerSec))}</span></span>` +
            `</button>`
          : "") +
        (load1 != null
          ? `<button class="sshm-chip sshm-chip-load" type="button" data-sshm-expand title="系统平均负载（1/5/15 分钟）">` +
              `<span class="sshm-chip-label">负载</span>` +
              `<span class="sshm-chip-val neutral">${esc(sample.cpu.load.join(" "))}</span>` +
            `</button>`
          : "") +
        (state.error ? `<span class="sshm-inline-warn" title="${esc(state.error)}">采集重试中</span>` : "") +
        `<span class="sshw-bar-spacer"></span>` +
        `<button class="sshm-mini-btn" type="button" data-sshm-refresh title="立即刷新">刷新</button>` +
        `<button class="sshm-mini-btn primary" type="button" data-sshm-expand title="展开详细图表与进程">展开 ▾</button>` +
      `</div>`
    );
  }

  function renderDashboard(state) {
    const sample = state.sample;
    const history = state.history || [];
    const host = sample && sample.host ? sample.host : {};
    const uptime = sample ? formatUptime(sample.uptimeSeconds) : "";
    const metaParts = [
      host.hostname || "",
      host.os && host.kernel ? `${host.os} ${host.kernel}` : host.os || "",
      host.cores ? `${host.cores} 核` : "",
      uptime ? `已运行 ${uptime}` : "",
    ].filter(Boolean);

    const intervalButtons = INTERVAL_OPTIONS.map((opt) =>
      `<button class="sshm-seg-btn${state.intervalMs === opt.value ? " active" : ""}" type="button" data-sshm-interval="${opt.value}">${opt.label}</button>`
    ).join("");

    const headHtml =
      `<div class="sshm-dash-head">` +
        `<div class="sshm-dash-title">` +
          `<span class="sshm-live-dot${state.error ? " err" : ""}"></span>` +
          `<strong>服务器性能监控</strong>` +
          (metaParts.length ? `<span class="sshm-dash-meta mono">${esc(metaParts.join(" · "))}</span>` : "") +
        `</div>` +
        `<div class="sshm-dash-actions">` +
          `<div class="sshm-seg" role="group" aria-label="刷新间隔">${intervalButtons}</div>` +
          `<button class="sshm-mini-btn" type="button" data-sshm-ai-diagnose title="将当前监控指标交给终端 AI 助手分析">AI 诊断</button>` +
          `<button class="sshm-mini-btn" type="button" data-sshm-refresh title="立即刷新">刷新</button>` +
          `<button class="sshm-mini-btn" type="button" data-sshm-collapse title="收起为简洁监控条">收起 ▴</button>` +
        `</div>` +
      `</div>`;

    if (!sample) {
      return headHtml +
        `<div class="sshm-dash-empty">${state.error
          ? `<span class="sshm-err-text">采集失败：${esc(state.error)}</span>`
          : `<span class="spinner"></span><span>正在采集服务器性能数据…</span>`}</div>`;
    }

    const cpuSeries = history.map((item) => (item.cpu ? item.cpu.percent : null));
    const memSeries = history.map((item) => (item.memory ? item.memory.percent : null));
    const rxSeries = history.map((item) => (item.network ? item.network.rxBytesPerSec : 0));
    const txSeries = history.map((item) => (item.network ? item.network.txBytesPerSec : 0));

    const cpu = sample.cpu || {};
    const mem = sample.memory;
    const net = sample.network;
    const disks = sample.disks || [];
    const procs = sample.processes || [];
    const cpuLv = levelClass(cpu.percent);
    const memLv = levelClass(mem && mem.percent);

    const cpuCard =
      `<div class="sshm-card">` +
        `<div class="sshm-card-top"><span class="sshm-card-label">CPU 使用率</span><span class="sshm-card-big ${cpuLv}">${esc(formatPct(cpu.percent))}</span></div>` +
        sparklineSvg(cpuSeries, { max: 100, color: cpuLv === "danger" ? "var(--red)" : cpuLv === "warn" ? "var(--yellow)" : "var(--accent)" }) +
        `<div class="sshm-card-foot mono">` +
          (cpu.userPct != null ? `<span>用户 ${cpu.userPct}% · 系统 ${cpu.sysPct}%${cpu.iowaitPct ? ` · IO ${cpu.iowaitPct}%` : ""}</span>` : `<span>${cpu.cores || 1} 核</span>`) +
          (Array.isArray(cpu.load) ? `<span>负载 ${esc(cpu.load.join(" / "))}</span>` : "") +
        `</div>` +
      `</div>`;

    const memCard =
      `<div class="sshm-card">` +
        `<div class="sshm-card-top"><span class="sshm-card-label">内存占用</span><span class="sshm-card-big ${memLv}">${esc(formatPct(mem && mem.percent))}</span></div>` +
        sparklineSvg(memSeries, { max: 100, color: memLv === "danger" ? "var(--red)" : memLv === "warn" ? "var(--yellow)" : "var(--green, #22c55e)" }) +
        `<div class="sshm-card-foot mono">` +
          (mem ? `<span>已用 ${esc(formatBytes(mem.usedBytes))} / ${esc(formatBytes(mem.totalBytes))}</span>` : `<span>未获取到内存数据</span>`) +
          (mem && mem.swapTotalBytes > 0
            ? `<span>Swap ${esc(formatBytes(mem.swapUsedBytes))} / ${esc(formatBytes(mem.swapTotalBytes))} (${mem.swapPercent}%)</span>`
            : (mem ? `<span>可用 ${esc(formatBytes(mem.availableBytes))}</span>` : "")) +
        `</div>` +
      `</div>`;

    const netCard =
      `<div class="sshm-card">` +
        `<div class="sshm-card-top"><span class="sshm-card-label">网络吞吐</span><span class="sshm-net-head mono"><span class="rx">↓${esc(formatRate(net && net.rxBytesPerSec))}</span><span class="tx">↑${esc(formatRate(net && net.txBytesPerSec))}</span></span></div>` +
        dualSparklineSvg(rxSeries, txSeries) +
        `<div class="sshm-card-foot mono">` +
          (net
            ? `<span>累计 ↓${esc(formatBytes(net.totalRxBytes))} · ↑${esc(formatBytes(net.totalTxBytes))}</span>` +
              `<span>网卡 ${esc((net.interfaces || []).map((i) => i.name).slice(0, 3).join(", "))}</span>`
            : `<span>当前系统未提供 /proc/net/dev</span>`) +
        `</div>` +
      `</div>`;

    const diskRows = disks.length
      ? disks.slice(0, 4).map((disk) => {
          const lv = levelClass(disk.percent);
          return (
            `<div class="sshm-disk-row" title="${esc(disk.filesystem)} → ${esc(disk.mount)}">` +
              `<div class="sshm-disk-meta"><span class="sshm-disk-mount mono">${esc(disk.mount)}</span>` +
              `<span class="sshm-disk-stat mono">${esc(formatBytes(disk.usedBytes))}/${esc(formatBytes(disk.totalBytes))} (${disk.percent}%)</span></div>` +
              `<div class="sshm-bar-full"><i class="${lv}" style="width:${Math.min(100, Math.max(0, disk.percent))}%"></i></div>` +
            `</div>`
          );
        }).join("")
      : `<div class="sshm-card-foot">未检测到挂载分区</div>`;

    const diskCard =
      `<div class="sshm-card">` +
        `<div class="sshm-card-top"><span class="sshm-card-label">磁盘空间</span><span class="sshm-card-sub">${disks.length} 个分区</span></div>` +
        `<div class="sshm-disk-list">${diskRows}</div>` +
      `</div>`;

    const procHtml = procs.length
      ? `<div class="sshm-procs">` +
          `<div class="sshm-procs-head"><span>Top 进程（按 CPU 排序）</span>${state.error ? `<span class="sshm-err-text">${esc(state.error)}</span>` : ""}</div>` +
          `<div class="sshm-proc-table">` +
            `<div class="sshm-proc-row head"><span>PID</span><span>用户</span><span>CPU</span><span>内存</span><span>进程</span></div>` +
            procs.slice(0, 6).map((proc) =>
              `<div class="sshm-proc-row">` +
                `<span class="mono">${proc.pid}</span>` +
                `<span class="sshm-proc-user">${esc(proc.user)}</span>` +
                `<span class="mono ${levelClass(proc.cpu)}">${proc.cpu.toFixed(1)}%</span>` +
                `<span class="mono ${levelClass(proc.mem)}">${proc.mem.toFixed(1)}%</span>` +
                `<span class="mono sshm-proc-cmd" title="${esc(proc.command)}">${esc(proc.command)}</span>` +
              `</div>`
            ).join("") +
          `</div>` +
        `</div>`
      : "";

    return headHtml +
      `<div class="sshm-grid">${cpuCard}${memCard}${netCard}${diskCard}</div>` +
      procHtml;
  }

  function render(container, state) {
    if (!container) return;
    container.hidden = !state.open;
    if (!state.open) return;
    container.classList.toggle("expanded", !!state.expanded);
    container.innerHTML = state.expanded ? renderDashboard(state) : renderStrip(state);
  }

  function buildDiagnosePrompt(sample) {
    if (!sample) return "请检查当前服务器的 CPU、内存、磁盘、网络与高占用进程，给出排查建议。";
    const lines = ["请结合下面刚采集到的服务器实时监控数据，帮我分析是否存在性能瓶颈或异常，并给出排查建议："];
    if (sample.cpu) {
      lines.push(`- CPU：${formatPct(sample.cpu.percent)}（${sample.cpu.cores || 1} 核${sample.cpu.load ? `，负载 ${sample.cpu.load.join(" / ")}` : ""}）`);
    }
    if (sample.memory) {
      lines.push(`- 内存：${formatPct(sample.memory.percent)}（${formatBytes(sample.memory.usedBytes)} / ${formatBytes(sample.memory.totalBytes)}）`);
    }
    if (sample.disks && sample.disks.length) {
      lines.push(`- 磁盘：${sample.disks.slice(0, 3).map((d) => `${d.mount} ${d.percent}% (${formatBytes(d.usedBytes)}/${formatBytes(d.totalBytes)})`).join("；")}`);
    }
    if (sample.processes && sample.processes.length) {
      lines.push(`- Top 进程：${sample.processes.slice(0, 5).map((p) => `${p.command}(PID ${p.pid}, CPU ${p.cpu}%, MEM ${p.mem}%)`).join("；")}`);
    }
    return lines.join("\n");
  }

  return {
    INTERVAL_OPTIONS,
    render,
    formatBytes,
    formatRate,
    formatUptime,
    levelClass,
    sparklineSvg,
    buildDiagnosePrompt,
  };
})();
