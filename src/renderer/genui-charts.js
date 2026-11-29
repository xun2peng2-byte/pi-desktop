"use strict";

// 智能界面的图表（宿主组件）：无依赖 SVG，按容器实际宽度布局，文字与线条不会被拉伸。
//   · 悬停：十字线 + 数值浮层（同一 x 上所有系列），柱子高亮；饼图悬停时中心显示该块
//   · 图例可点：显隐单个系列（至少留一个）
//   · 柱 / 折线 / 面积 / 散点可在一张图里混用；同一 stack 的柱或面积堆叠；layout="vertical" 画横向条形
//   · 数值 x 轴（函数图像、散点）、参考线（目标值、预测起点）、虚线系列（预测段）、缺失值断开
//   · 数值格式：前后缀、percent（0.12 → 12%）、currency（按币种加符号）、小数位
// 重画用 morph 原地合并：状态变化时不重播入场动画，悬停与焦点不丢。
(() => {
  const { el, esc, applyCommon, cssColor, morph, niceTicks, fmtNumber } = GenuiRenderer.kit;

  const PALETTE = [1, 2, 3, 4, 5, 6].map((i) => `var(--dil-chart-${i})`);
  const TYPES = ["bar", "line", "area", "scatter"];
  const CURRENCY = { CNY: "¥", RMB: "¥", USD: "$", EUR: "€", GBP: "£", JPY: "¥", HKD: "HK$", TWD: "NT$", KRW: "₩", INR: "₹" };
  const LATIN_PREFIX = /^(\$|€|£|US\$|HK\$|NT\$|₹)$/;

  const num = (v) => (v == null || v === "" || typeof v === "boolean" ? null : Number.isFinite(Number(v)) ? Number(v) : null);
  const stripZero = (text) => text.replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, "");

  function prefixOf(s) {
    if (typeof s.valuePrefix === "string") return s.valuePrefix.slice(0, 6);
    if (s.format === "currency") return CURRENCY[String(s.currency || "CNY").toUpperCase()] || "";
    return "";
  }

  function decimalsOf(s, fallback) {
    const d = Number(s && s.decimals);
    return Number.isInteger(d) && d >= 0 && d <= 6 ? d : fallback;
  }

  /** 一个数值的显示文字；short=true 用于坐标轴（紧凑写法）。 */
  function fmtValue(v, s = {}, short = false) {
    const n = num(v);
    if (n == null) return v == null || v === "" ? "—" : String(v);
    const prefix = prefixOf(s);
    const suffix = typeof s.valueSuffix === "string" ? s.valueSuffix.slice(0, 8) : "";
    let body;
    if (s.format === "percent") body = `${stripZero((Math.abs(n) * 100).toFixed(decimalsOf(s, short ? 0 : 1)))}%`;
    else if (short) body = fmtNumber(Math.abs(n), LATIN_PREFIX.test(prefix));
    else {
      const d = decimalsOf(s, s.format === "currency" ? 2 : Math.abs(n) >= 100 ? 1 : 2);
      body = Math.abs(n).toLocaleString("en-US", { maximumFractionDigits: d, minimumFractionDigits: s.format === "currency" && !Number.isInteger(n) ? Math.min(2, d) : 0 });
    }
    return `${n < 0 ? "-" : ""}${prefix}${body}${suffix}`;
  }

  function normSeries(p) {
    const list = Array.isArray(p.series) && p.series.length ? p.series : [{ dataKey: "value" }];
    return list
      .filter((s) => s && typeof s === "object" && typeof s.dataKey === "string")
      .slice(0, 8)
      .map((s, i) => ({
        ...s,
        key: s.dataKey,
        label: s.label != null ? String(s.label) : s.dataKey,
        type: TYPES.includes(s.type) ? s.type : TYPES.includes(p.type) ? p.type : "bar",
        color: cssColor(s.color) || PALETTE[i % PALETTE.length],
        stack: s.stack != null && s.stack !== false && s.stack !== "" ? String(s.stack) : p.stacked ? "__all" : null,
      }));
  }

  function xKeyOf(p, rows) {
    if (p.xAxis && typeof p.xAxis === "object" && typeof p.xAxis.dataKey === "string") return p.xAxis.dataKey;
    if (typeof p.xAxis === "string") return p.xAxis;
    return rows[0] && rows[0].label != null && rows[0].name == null ? "label" : "name";
  }

  function legendHtml(all, hidden) {
    if (all.length < 2 && !(all[0] && all[0].label && all[0].label !== all[0].key)) return "";
    return all
      .map((s) => `<button type="button" class="dil-chart-legend-item${hidden.has(s.key) ? " dil-off" : ""}" data-series="${esc(s.key)}" ` +
        `aria-pressed="${hidden.has(s.key) ? "false" : "true"}"><i class="dil-legend-${s.type}${s.dashed ? " dil-legend-dashed" : ""}" style="--c:${s.color}"></i>${esc(s.label)}</button>`)
      .join("");
  }

  /** 每个系列每行的 [底, 顶]：堆叠系列累加（正负分开），其余柱 / 面积从 0 起，线和点底顶相同。 */
  function spansOf(rows, series) {
    const stacks = new Map();
    const spans = new Map();
    for (const s of series) {
      const values = rows.map((r) => num(r[s.key]));
      if (s.stack && (s.type === "bar" || s.type === "area")) {
        const st = stacks.get(s.stack) || { pos: rows.map(() => 0), neg: rows.map(() => 0) };
        stacks.set(s.stack, st);
        spans.set(s.key, values.map((v, i) => {
          if (v == null) return null;
          const side = v >= 0 ? st.pos : st.neg;
          const lo = side[i];
          side[i] += v;
          return [lo, side[i]];
        }));
      } else {
        const filled = s.type === "bar" || s.type === "area";
        spans.set(s.key, values.map((v) => (v == null ? null : [filled ? 0 : v, v])));
      }
    }
    return spans;
  }

  function pathOf(points) {
    // 缺失值把线断开：null 之后的第一个点重新起笔
    let d = "";
    let pen = false;
    for (const pt of points) {
      if (!pt) {
        pen = false;
        continue;
      }
      d += `${pen ? "L" : "M"}${pt[0].toFixed(1)} ${pt[1].toFixed(1)}`;
      pen = true;
    }
    return d;
  }

  function areaPaths(tops, bases) {
    const out = [];
    let run = [];
    const flush = () => {
      if (run.length > 1) {
        const up = run.map((i) => `${tops[i][0].toFixed(1)} ${tops[i][1].toFixed(1)}`);
        const down = run.slice().reverse().map((i) => `${bases[i][0].toFixed(1)} ${bases[i][1].toFixed(1)}`);
        out.push(`M${up.join("L")}L${down.join("L")}Z`);
      }
      run = [];
    };
    tops.forEach((pt, i) => (pt ? run.push(i) : flush()));
    flush();
    return out;
  }

  function textWidth(text) {
    let w = 0;
    for (const ch of String(text)) w += /[⺀-￿]/.test(ch) ? 12 : 6.6;
    return w;
  }

  /** 柱 / 线 / 面积 / 散点。返回 { svg, legend, geo }，geo 供悬停换算坐标。 */
  function cartesian(p, width, hidden) {
    const rows = Array.isArray(p.data) ? p.data.filter((r) => r && typeof r === "object" && !Array.isArray(r)).slice(0, 500) : [];
    const all = normSeries(p);
    let series = all.filter((s) => !hidden.has(s.key));
    if (!series.length) series = all.slice(0, 1);
    const xKey = xKeyOf(p, rows);
    const horizontal = p.layout === "vertical" && series.every((s) => s.type === "bar");
    const numericX = !horizontal && (p.xType === "number" || (p.xAxis && p.xAxis.type === "number") ||
      (series.every((s) => s.type === "scatter") && rows.length > 0 && rows.every((r) => num(r[xKey]) != null)));
    const spans = spansOf(rows, series);
    const fmt = series[0] || {};
    const refs = (Array.isArray(p.referenceLines) ? p.referenceLines : []).filter((r) => r && typeof r === "object").slice(0, 6);

    // 值域：有柱或面积时包含 0；纯折线 / 散点贴着数据（留 6% 余量），yMin / yMax 可以覆盖
    const values = [];
    for (const s of series) for (const sp of spans.get(s.key)) if (sp) values.push(sp[0], sp[1]);
    for (const r of refs) if (num(r.y) != null) values.push(num(r.y));
    const filled = series.some((s) => s.type === "bar" || s.type === "area");
    let lo = values.length ? Math.min(...values) : 0;
    let hi = values.length ? Math.max(...values) : 1;
    if (filled || p.zero === true) {
      lo = Math.min(0, lo);
      hi = Math.max(0, hi);
    } else if (hi > lo) {
      const padY = (hi - lo) * 0.06;
      lo -= lo >= 0 && lo - padY < 0 ? lo : padY;
      hi += padY;
    }
    if (num(p.yMin) != null) lo = num(p.yMin);
    if (num(p.yMax) != null) hi = num(p.yMax);
    const ticks = niceTicks(lo, hi > lo ? hi : lo + 1);
    const vLo = num(p.yMin) != null ? num(p.yMin) : ticks[0];
    const vHi = num(p.yMax) != null ? num(p.yMax) : ticks[ticks.length - 1];
    const shownTicks = ticks.filter((t) => t >= vLo - 1e-9 && t <= vHi + 1e-9);

    const H = num(p.height) != null ? Math.max(140, Math.min(640, num(p.height))) : horizontal ? Math.max(160, 40 + rows.length * 30) : 240;
    const W = Math.max(260, width);
    const tickLabels = shownTicks.map((t) => fmtValue(t, fmt, true));
    const catLabels = rows.map((r) => (r[xKey] == null ? "" : String(r[xKey])));
    const pad = { t: 14, r: 16, b: 30, l: 0 };
    pad.l = horizontal
      ? Math.min(160, Math.max(40, ...catLabels.map(textWidth)) + 12)
      : Math.min(84, Math.max(28, ...tickLabels.map(textWidth)) + 14);
    if (p.yLabel) pad.t += 14;
    if (p.xLabel) pad.b += 16;
    const plotW = W - pad.l - pad.r;
    const plotH = H - pad.t - pad.b;
    const out = [];

    // 值轴
    const valuePos = horizontal
      ? (v) => pad.l + ((v - vLo) / (vHi - vLo || 1)) * plotW
      : (v) => pad.t + plotH - ((v - vLo) / (vHi - vLo || 1)) * plotH;
    shownTicks.forEach((t, i) => {
      const at = valuePos(t).toFixed(1);
      const zero = Math.abs(t) < 1e-12 ? " dil-chart-zero" : "";
      if (horizontal) {
        out.push(`<line x1="${at}" x2="${at}" y1="${pad.t}" y2="${H - pad.b}" class="dil-chart-grid${zero}"/>`);
        out.push(`<text x="${at}" y="${H - pad.b + 16}" class="dil-chart-axis" text-anchor="middle">${esc(tickLabels[i])}</text>`);
      } else {
        out.push(`<line x1="${pad.l}" x2="${W - pad.r}" y1="${at}" y2="${at}" class="dil-chart-grid${zero}"/>`);
        out.push(`<text x="${pad.l - 8}" y="${at}" class="dil-chart-axis" text-anchor="end" dominant-baseline="middle">${esc(tickLabels[i])}</text>`);
      }
    });

    // 类目 / 数值 x 轴
    let pos;
    let band;
    let xScale = null;
    if (numericX) {
      const xs = rows.map((r) => num(r[xKey])).filter((v) => v != null);
      const xTicks = niceTicks(Math.min(...xs), Math.max(...xs), Math.max(3, Math.min(8, Math.floor(plotW / 90))));
      const xLo = num(p.xMin) != null ? num(p.xMin) : xs.length ? Math.min(...xs) : 0;
      const xHi = num(p.xMax) != null ? num(p.xMax) : xs.length ? Math.max(...xs) : 1;
      const span = xHi - xLo || 1;
      pos = (i) => pad.l + ((num(rows[i][xKey]) - xLo) / span) * plotW;
      band = plotW / Math.max(1, rows.length);
      const xAt = (v) => pad.l + ((v - xLo) / span) * plotW;
      for (const t of xTicks) {
        if (t < xLo - 1e-9 || t > xHi + 1e-9) continue;
        const at = xAt(t).toFixed(1);
        out.push(`<line x1="${at}" x2="${at}" y1="${pad.t}" y2="${H - pad.b}" class="dil-chart-grid dil-chart-grid-x${Math.abs(t) < 1e-12 ? " dil-chart-zero" : ""}"/>`);
        out.push(`<text x="${at}" y="${H - pad.b + 18}" class="dil-chart-axis" text-anchor="middle">${esc(fmtNumber(t))}</text>`);
      }
      xScale = xAt;
    } else if (horizontal) {
      band = plotH / Math.max(1, rows.length);
      pos = (i) => pad.t + band * i + band / 2;
      catLabels.forEach((label, i) => {
        out.push(`<text x="${pad.l - 8}" y="${pos(i).toFixed(1)}" class="dil-chart-axis dil-chart-cat" text-anchor="end" dominant-baseline="middle">${esc(label)}</text>`);
      });
    } else {
      band = plotW / Math.max(1, rows.length);
      pos = (i) => pad.l + band * i + band / 2;
      const widest = Math.max(24, ...catLabels.map(textWidth)) + 10;
      const stride = Math.max(1, Math.ceil(widest / band));
      catLabels.forEach((label, i) => {
        if (i % stride) return;
        out.push(`<text x="${pos(i).toFixed(1)}" y="${H - pad.b + 18}" class="dil-chart-axis" text-anchor="middle">${esc(label)}</text>`);
      });
    }
    if (p.yLabel) out.push(`<text x="${horizontal ? W - pad.r : pad.l - 8}" y="${pad.t - 10}" class="dil-chart-axis dil-chart-title" text-anchor="end">${esc(String(p.yLabel).slice(0, 40))}</text>`);
    if (p.xLabel) out.push(`<text x="${(pad.l + W - pad.r) / 2}" y="${H - 4}" class="dil-chart-axis dil-chart-title" text-anchor="middle">${esc(String(p.xLabel).slice(0, 60))}</text>`);

    // 系列：面积在最底，柱，线，点在最上
    const order = { area: 0, bar: 1, line: 2, scatter: 3 };
    const drawOrder = series.slice().sort((a, b) => order[a.type] - order[b.type]);
    const barSeries = series.filter((s) => s.type === "bar");
    const slots = [];
    for (const s of barSeries) {
      const slot = s.stack || `__${s.key}`;
      if (!slots.includes(slot)) slots.push(slot);
    }
    const barW = Math.max(3, Math.min(horizontal ? 26 : 46, (band * (slots.length > 1 ? 0.78 : 0.62)) / Math.max(1, slots.length)));
    const dotsOn = p.showDots !== false && rows.length <= 40;
    series.forEach((s) => {
      s.points = spans.get(s.key).map((sp, i) => (sp ? [pos(i), valuePos(sp[1])] : null));
    });
    for (const s of drawOrder) {
      const sp = spans.get(s.key);
      if (s.type === "bar") {
        const si = slots.indexOf(s.stack || `__${s.key}`);
        sp.forEach((span, i) => {
          if (!span) return;
          const a = valuePos(Math.min(span[0], span[1]));
          const b = valuePos(Math.max(span[0], span[1]));
          const offset = -(barW * slots.length) / 2 + si * barW + 1;
          const thick = Math.max(1, barW - 2);
          const rect = horizontal
            ? `x="${a.toFixed(1)}" y="${(pos(i) + offset).toFixed(1)}" width="${Math.max(1, b - a).toFixed(1)}" height="${thick.toFixed(1)}"`
            : `x="${(pos(i) + offset).toFixed(1)}" y="${b.toFixed(1)}" width="${thick.toFixed(1)}" height="${Math.max(1, a - b).toFixed(1)}"`;
          out.push(`<rect ${rect} rx="${s.stack ? 2 : 4}" fill="${s.color}" class="dil-chart-bar${horizontal ? " dil-chart-hbar" : ""}" data-i="${i}"/>`);
        });
      } else if (s.type === "area") {
        const tops = sp.map((span, i) => (span ? [pos(i), valuePos(span[1])] : null));
        const bases = sp.map((span, i) => (span ? [pos(i), valuePos(span[0])] : null));
        for (const d of areaPaths(tops, bases)) out.push(`<path d="${d}" fill="${s.color}" class="dil-chart-area"/>`);
        out.push(`<path d="${pathOf(tops)}" fill="none" stroke="${s.color}" class="dil-chart-line${s.dashed ? " dil-chart-dashed" : ""}"/>`);
      } else if (s.type === "line") {
        out.push(`<path d="${pathOf(s.points)}" fill="none" stroke="${s.color}" class="dil-chart-line${s.dashed ? " dil-chart-dashed" : ""}"/>`);
        if (dotsOn) s.points.forEach((pt) => pt && out.push(`<circle cx="${pt[0].toFixed(1)}" cy="${pt[1].toFixed(1)}" r="3" fill="${s.color}" class="dil-chart-dot"/>`));
      } else {
        s.points.forEach((pt) => pt && out.push(`<circle cx="${pt[0].toFixed(1)}" cy="${pt[1].toFixed(1)}" r="4" fill="${s.color}" class="dil-chart-dot dil-chart-scatter"/>`));
      }
    }

    // 参考线：y = 目标值 / 阈值；x = 某个类目（如「预测」起点）或数值
    for (const ref of refs) {
      const color = cssColor(ref.color) || "var(--dil-text-tertiary)";
      const label = ref.label != null ? esc(String(ref.label).slice(0, 30)) : "";
      if (num(ref.y) != null && num(ref.y) >= vLo && num(ref.y) <= vHi) {
        const at = valuePos(num(ref.y)).toFixed(1);
        out.push(horizontal
          ? `<line x1="${at}" x2="${at}" y1="${pad.t}" y2="${H - pad.b}" stroke="${color}" class="dil-chart-ref"/>`
          : `<line x1="${pad.l}" x2="${W - pad.r}" y1="${at}" y2="${at}" stroke="${color}" class="dil-chart-ref"/>`);
        if (label) out.push(horizontal
          ? `<text x="${at}" y="${pad.t - 3}" class="dil-chart-ref-label" text-anchor="middle" style="fill:${color}">${label}</text>`
          : `<text x="${W - pad.r}" y="${(Number(at) - 5).toFixed(1)}" class="dil-chart-ref-label" text-anchor="end" style="fill:${color}">${label}</text>`);
      } else if (ref.x != null && !horizontal) {
        let at = null;
        if (numericX && num(ref.x) != null) at = xScale(num(ref.x));
        else {
          const i = catLabels.indexOf(String(ref.x));
          if (i >= 0) at = pos(i) - (ref.at === "center" ? 0 : band / 2);
        }
        if (at != null && at >= pad.l - 1 && at <= W - pad.r + 1) {
          out.push(`<line x1="${at.toFixed(1)}" x2="${at.toFixed(1)}" y1="${pad.t}" y2="${H - pad.b}" stroke="${color}" class="dil-chart-ref"/>`);
          if (label) out.push(`<text x="${(at + 5).toFixed(1)}" y="${pad.t + 10}" class="dil-chart-ref-label" style="fill:${color}">${label}</text>`);
        }
      }
    }

    // 悬停层（初始隐藏）：十字线与每个线型系列一个高亮点
    out.push(horizontal
      ? `<line class="dil-chart-guide" x1="${pad.l}" x2="${W - pad.r}" y1="0" y2="0" visibility="hidden"/>`
      : `<line class="dil-chart-guide" x1="0" x2="0" y1="${pad.t}" y2="${H - pad.b}" visibility="hidden"/>`);
    series.forEach((s, si) => {
      if (s.type !== "bar") out.push(`<circle class="dil-chart-hover-dot" data-s="${si}" r="4.5" fill="${s.color}" visibility="hidden"/>`);
    });

    const svg = `<svg class="dil-chart-svg" width="${W}" height="${H}" style="width:${W}px;height:${H}px" viewBox="0 0 ${W} ${H}" role="img"` +
      ` aria-label="${esc(p.ariaLabel || `${series.map((s) => s.label).join("、")}图表`)}">${out.join("")}</svg>`;
    return {
      svg,
      legend: legendHtml(all, hidden),
      geo: { W, H, pad, horizontal, rows, series, xKey, pos, band, catLabels, numericX },
    };
  }

  /** 饼图 / 环形图：中心显示合计，悬停某块时显示该块。 */
  function pie(p, hidden) {
    const rows = Array.isArray(p.data) ? p.data.filter((r) => r && typeof r === "object").slice(0, 24) : [];
    const s0 = (Array.isArray(p.series) && p.series[0]) || {};
    const vKey = typeof s0.dataKey === "string" ? s0.dataKey : "value";
    const nKey = typeof p.xAxis === "string" ? p.xAxis : rows[0] && rows[0].label != null && rows[0].name == null ? "label" : "name";
    const items = rows.map((r, i) => ({ i, label: String(r[nKey] ?? r.label ?? `#${i + 1}`), value: Math.max(0, num(r[vKey]) || 0), color: cssColor(r.color) || PALETTE[i % PALETTE.length] }));
    const shown = items.filter((d) => !hidden.has(String(d.i)));
    const total = shown.reduce((a, d) => a + d.value, 0);
    const R = 76;
    const r0 = 50;
    let angle = -Math.PI / 2;
    const pt = (rad, a) => `${(90 + rad * Math.cos(a)).toFixed(2)} ${(90 + rad * Math.sin(a)).toFixed(2)}`;
    const arcs = shown.map((d) => {
      const sweep = total ? (d.value / total) * Math.PI * 2 : 0;
      const a0 = angle;
      const a1 = angle + Math.max(sweep - (shown.length > 1 ? 0.014 : 0), 0.0001);
      angle += sweep;
      if (!sweep) return "";
      const large = a1 - a0 > Math.PI ? 1 : 0;
      const path = sweep >= Math.PI * 2 - 1e-6
        ? `M${pt(R, 0)}A${R} ${R} 0 1 1 ${pt(R, Math.PI)}A${R} ${R} 0 1 1 ${pt(R, 0)}M${pt(r0, 0)}A${r0} ${r0} 0 1 0 ${pt(r0, Math.PI)}A${r0} ${r0} 0 1 0 ${pt(r0, 0)}Z`
        : `M${pt(R, a0)}A${R} ${R} 0 ${large} 1 ${pt(R, a1)}L${pt(r0, a1)}A${r0} ${r0} 0 ${large} 0 ${pt(r0, a0)}Z`;
      return `<path d="${path}" fill="${d.color}" fill-rule="evenodd" class="dil-chart-slice" data-i="${d.i}"/>`;
    });
    const center = `<text x="90" y="84" class="dil-pie-center-value" text-anchor="middle">${esc(fmtValue(total, s0))}</text>` +
      `<text x="90" y="104" class="dil-pie-center-label" text-anchor="middle">${esc(p.centerLabel ? String(p.centerLabel).slice(0, 12) : "合计")}</text>`;
    const isPercent = s0.format === "percent" || s0.valueSuffix === "%";
    const legendRows = items
      .map((d) => `<button type="button" class="dil-pie-item${hidden.has(String(d.i)) ? " dil-off" : ""}" data-i="${d.i}"><i style="background:${d.color}"></i>` +
        `<span>${esc(d.label)}</span><b>${esc(fmtValue(d.value, s0))}</b>${isPercent ? "" : `<em>${total && !hidden.has(String(d.i)) ? Math.round((d.value / total) * 100) : 0}%</em>`}</button>`)
      .join("");
    return {
      svg: `<div class="dil-pie"><svg class="dil-pie-svg" viewBox="0 0 180 180" width="180" height="180" style="width:180px;height:180px" role="img">${arcs.join("")}${center}</svg>` +
        `<div class="dil-pie-legend">${legendRows}</div></div>`,
      items,
      total,
      s0,
    };
  }

  function chartFactory(kind) {
    return (props) => {
      const node = el("div", "dil-chart");
      const legendHost = el("div", "dil-chart-legend");
      const plot = el("div", "dil-chart-plot");
      const svgHost = el("div", "dil-chart-svg-host");
      const tip = el("div", "dil-chart-tip");
      tip.hidden = true;
      plot.append(svgHost, tip);
      node.append(legendHost, plot);
      const hidden = new Set();
      let latest = props;
      let width = 0;
      let sig = null;
      let geo = null;
      let pieModel = null;
      let drawn = false;
      let hoverIndex = -1;

      function redraw() {
        const next = JSON.stringify([latest.data, latest.series, latest.xAxis, latest.height, latest.type, latest.layout, latest.showDots,
          latest.stacked, latest.xType, latest.yMin, latest.yMax, latest.xMin, latest.xMax, latest.referenceLines, latest.xLabel, latest.yLabel,
          latest.centerLabel, latest.zero, width, [...hidden]]);
        if (next === sig) return;
        sig = next;
        if (kind === "pie") {
          pieModel = pie(latest, hidden);
          morph(svgHost, pieModel.svg);
          legendHost.hidden = true;
        } else {
          const outp = cartesian(latest, width, hidden);
          geo = outp.geo;
          morph(legendHost, outp.legend);
          legendHost.hidden = !outp.legend;
          morph(svgHost, outp.svg);
        }
        if (!drawn) {
          drawn = true;
          node.classList.add("dil-chart-enter");
          setTimeout(() => node.classList.remove("dil-chart-enter"), 900);
        }
        hideHover();
      }

      function hideHover() {
        hoverIndex = -1;
        tip.hidden = true;
        const svg = svgHost.firstElementChild;
        if (!svg) return;
        svg.querySelector(".dil-chart-guide")?.setAttribute("visibility", "hidden");
        for (const dot of svg.querySelectorAll(".dil-chart-hover-dot")) dot.setAttribute("visibility", "hidden");
        for (const bar of svg.querySelectorAll(".dil-active")) bar.classList.remove("dil-active");
        if (pieModel) resetPieCenter();
      }

      function showCartesian(i, clientY) {
        const svg = svgHost.querySelector("svg.dil-chart-svg");
        if (!svg || !geo || !geo.rows[i]) return;
        if (i !== hoverIndex) {
          hoverIndex = i;
          const at = geo.pos(i);
          const guide = svg.querySelector(".dil-chart-guide");
          if (guide) {
            if (geo.horizontal) {
              guide.setAttribute("y1", at.toFixed(1));
              guide.setAttribute("y2", at.toFixed(1));
            } else {
              guide.setAttribute("x1", at.toFixed(1));
              guide.setAttribute("x2", at.toFixed(1));
            }
            guide.setAttribute("visibility", "visible");
          }
          for (const dot of svg.querySelectorAll(".dil-chart-hover-dot")) {
            const s = geo.series[Number(dot.dataset.s)];
            const pt = s && s.points[i];
            if (!pt) {
              dot.setAttribute("visibility", "hidden");
              continue;
            }
            dot.setAttribute("cx", pt[0].toFixed(1));
            dot.setAttribute("cy", pt[1].toFixed(1));
            dot.setAttribute("visibility", "visible");
          }
          for (const bar of svg.querySelectorAll(".dil-chart-bar")) bar.classList.toggle("dil-active", Number(bar.dataset.i) === i);
          const row = geo.rows[i];
          const title = geo.numericX ? fmtNumber(row[geo.xKey]) : geo.catLabels[i];
          const lines = geo.series
            .filter((s) => num(row[s.key]) != null || row[s.key] != null)
            .map((s) => `<div class="dil-chart-tip-row"><i style="background:${s.color}"></i><span>${esc(s.label)}</span><b>${esc(fmtValue(row[s.key], s))}</b></div>`);
          tip.innerHTML = `<div class="dil-chart-tip-title">${esc(title)}</div>${lines.join("")}`;
          tip.hidden = false;
        }
        // 浮层跟着指针纵向移动，横向在十字线一侧，碰到右边界就换到左侧
        const plotRect = plot.getBoundingClientRect();
        const tw = tip.offsetWidth;
        const th = tip.offsetHeight;
        const at = geo.pos(i);
        let left;
        let top;
        if (geo.horizontal) {
          left = Math.min(plotRect.width - tw - 4, Math.max(geo.pad.l, plotRect.width - tw - 8));
          top = at + 12 + th > geo.H ? at - th - 12 : at + 12;
        } else {
          left = at + 14 + tw > plotRect.width ? at - 14 - tw : at + 14;
          top = Math.max(0, Math.min(geo.H - th - 4, clientY - plotRect.top - th / 2));
        }
        tip.style.transform = `translate(${Math.max(0, left).toFixed(0)}px, ${Math.max(0, top).toFixed(0)}px)`;
      }

      function nearestIndex(ev) {
        const svg = svgHost.querySelector("svg.dil-chart-svg");
        if (!svg || !geo || !geo.rows.length) return -1;
        const rect = svg.getBoundingClientRect();
        const mx = ev.clientX - rect.left;
        const my = ev.clientY - rect.top;
        const { pad, W, H } = geo;
        if (mx < pad.l - 6 || mx > W - pad.r + 6 || my < pad.t - 6 || my > H - pad.b + 6) return -1;
        const target = geo.horizontal ? my : mx;
        let best = -1;
        let bestD = Infinity;
        geo.rows.forEach((_, i) => {
          const d = Math.abs(geo.pos(i) - target);
          if (d < bestD) {
            bestD = d;
            best = i;
          }
        });
        return bestD <= Math.max(geo.band, 24) ? best : -1;
      }

      function resetPieCenter() {
        const svg = svgHost.querySelector("svg");
        if (!svg || !pieModel) return;
        const [value, label] = svg.querySelectorAll("text");
        if (value) value.textContent = fmtValue(pieModel.total, pieModel.s0);
        if (label) label.textContent = latest.centerLabel ? String(latest.centerLabel).slice(0, 12) : "合计";
        for (const item of svgHost.querySelectorAll(".dil-active")) item.classList.remove("dil-active");
      }

      function showPie(i) {
        const svg = svgHost.querySelector("svg");
        const d = pieModel && pieModel.items[i];
        if (!svg || !d || hidden.has(String(i))) return;
        const [value, label] = svg.querySelectorAll("text");
        if (value) value.textContent = fmtValue(d.value, pieModel.s0);
        if (label) label.textContent = `${d.label.slice(0, 8)} · ${pieModel.total ? Math.round((d.value / pieModel.total) * 100) : 0}%`;
        for (const item of svgHost.querySelectorAll("[data-i]")) item.classList.toggle("dil-active", Number(item.dataset.i) === i);
      }

      plot.addEventListener("pointermove", (ev) => {
        if (kind === "pie") {
          const target = ev.target.closest && ev.target.closest("[data-i]");
          if (target) showPie(Number(target.dataset.i));
          else resetPieCenter();
          return;
        }
        const i = nearestIndex(ev);
        if (i < 0) hideHover();
        else showCartesian(i, ev.clientY);
      });
      plot.addEventListener("pointerleave", hideHover);
      // 图例：点一下显隐这个系列（饼图点图例行显隐这一块）；至少留一个
      node.addEventListener("click", (ev) => {
        const item = ev.target.closest && (ev.target.closest(".dil-chart-legend-item") || ev.target.closest(".dil-pie-item"));
        if (!item || !node.contains(item)) return;
        const key = item.dataset.series != null ? item.dataset.series : item.dataset.i;
        const total = kind === "pie" ? (pieModel ? pieModel.items.length : 0) : normSeries(latest).length;
        if (hidden.has(key)) hidden.delete(key);
        else if (hidden.size < total - 1) hidden.add(key);
        redraw();
      });

      function update(p) {
        applyCommon(node, p);
        latest = p;
        width = node.clientWidth || width || 560;
        redraw();
      }
      const observer = typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(([entry]) => {
          const w = Math.round(entry.contentRect.width);
          if (w && Math.abs(w - width) > 2) {
            width = w;
            redraw();
          }
        })
        : null;
      observer?.observe(node);
      update(props);
      return { node, update, destroy: () => observer?.disconnect() };
    };
  }

  function lintChart(p) {
    const out = [];
    if (!Array.isArray(p.data) || !p.data.length) out.push("图表没有数据（data 为空）");
    else if (!p.data.some((r) => r && typeof r === "object" && normSeries(p).some((s) => num(r[s.dataKey]) != null))) {
      out.push(`图表的 data 里找不到 series 指定的数值字段（${normSeries(p).map((s) => s.dataKey).join("、")}），图表是空的`);
    }
    return out;
  }

  GenuiRenderer.register(
    { chart: chartFactory("cartesian"), "pie-chart": chartFactory("pie") },
    { chart: lintChart, "pie-chart": lintChart },
  );

  window.GenuiCharts = { fmtValue, cartesian, pie, normSeries };
})();
