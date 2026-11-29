"use strict";

// 智能界面的扩展组件（宿主组件）：对标 ChatGPT Intelligent UI 的教学、地图、模拟与表单场景。
//   diagram       示意图画板：数据驱动的 SVG 图形（矩形、圆、多边形、曲线、箭头、文字），可点选、悬停说明、
//                 数学坐标系（xRange / yRange + 坐标轴网格）——解剖结构分层、函数图像、物理示意
//   map           离线示意地图：经纬度点位 + 路线（按天分组上色），拖动平移、⌘/Ctrl+滚轮或按钮缩放、
//                 比例尺，点选地点弹出说明并可在地图应用中打开。没有底图，不发任何网络请求
//   timer         不可见的节拍器：界面可见且生成结束后按间隔调用 onTick(dt)，驱动动画、模拟与小游戏
//   stat          指标卡：标签、数值、涨跌
//   callout       提示框；collapsible 可折叠段落
//   toggle-group  胶囊单选 / 多选；stepper 数字步进器
// 所有绘制都在宿主完成，属性逐个校验（颜色只认 token / 颜色名 / #hex），模型写不出任意 HTML、CSS 或网络地址。
(() => {
  const { el, esc, applyCommon, cls, token, normalizeOptions, iconSvg, cssColor, morph, niceTicks, fmtNumber } = GenuiRenderer.kit;
  const PALETTE = [1, 2, 3, 4, 5, 6].map((i) => `var(--dil-chart-${i})`);
  const num = (v) => (v == null || v === "" || typeof v === "boolean" ? null : Number.isFinite(Number(v)) ? Number(v) : null);
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const f1 = (v) => (Math.round(v * 10) / 10).toString();
  const idKey = (v) => (typeof v === "string" || typeof v === "number" ? String(v).slice(0, 80) : "");

  // ---------------------------------------------------------------------------
  // diagram
  // ---------------------------------------------------------------------------

  const SHAPES = ["rect", "circle", "ellipse", "line", "arrow", "polyline", "polygon", "path", "text"];
  const PATH_OK = /^[MmLlHhVvCcSsQqTtAaZz0-9eE\s,.+-]*$/;
  const MAX_SHAPES = 600;

  function pointList(v) {
    if (typeof v === "string") {
      const nums = v.trim().split(/[\s,]+/).map(Number);
      const out = [];
      for (let i = 0; i + 1 < nums.length; i += 2) if (Number.isFinite(nums[i]) && Number.isFinite(nums[i + 1])) out.push([nums[i], nums[i + 1]]);
      return out;
    }
    if (!Array.isArray(v)) return [];
    return v
      .map((pt) => (Array.isArray(pt) ? [num(pt[0]), num(pt[1])] : pt && typeof pt === "object" ? [num(pt.x), num(pt.y)] : [null, null]))
      .filter((pt) => pt[0] != null && pt[1] != null)
      .slice(0, 2000);
  }

  /** Catmull-Rom → 三次贝塞尔：smooth 曲线穿过每个点。 */
  function smoothPath(pts) {
    if (pts.length < 3) return pts.map((p, i) => `${i ? "L" : "M"}${f1(p[0])} ${f1(p[1])}`).join("");
    let d = `M${f1(pts[0][0])} ${f1(pts[0][1])}`;
    for (let i = 0; i < pts.length - 1; i++) {
      const p0 = pts[i - 1] || pts[i];
      const p1 = pts[i];
      const p2 = pts[i + 1];
      const p3 = pts[i + 2] || p2;
      d += `C${f1(p1[0] + (p2[0] - p0[0]) / 6)} ${f1(p1[1] + (p2[1] - p0[1]) / 6)} ${f1(p2[0] - (p3[0] - p1[0]) / 6)} ${f1(p2[1] - (p3[1] - p1[1]) / 6)} ${f1(p2[0])} ${f1(p2[1])}`;
    }
    return d;
  }

  /** 数学坐标下变换 path：只支持绝对命令（M L H V C S Q T Z），其余原样返回 null。 */
  function transformPath(d, tx, ty) {
    if (/[a-y]/.test(d.replace(/e/g, "")) || /A/.test(d)) return null;
    const tokens = d.match(/[MLHVCSQTZ]|-?\d*\.?\d+(?:e[-+]?\d+)?/gi) || [];
    let out = "";
    let cmd = "";
    let buf = [];
    const flush = () => {
      if (!cmd) return;
      if (cmd === "H") out += buf.map((x) => `H${f1(tx(x))}`).join("");
      else if (cmd === "V") out += buf.map((y) => `V${f1(ty(y))}`).join("");
      else if (cmd !== "Z") {
        let seg = cmd;
        for (let i = 0; i + 1 < buf.length; i += 2) seg += `${i ? " " : ""}${f1(tx(buf[i]))} ${f1(ty(buf[i + 1]))}`;
        out += seg;
      } else out += "Z";
      buf = [];
    };
    for (const t of tokens) {
      if (/^[A-Z]$/i.test(t)) {
        flush();
        cmd = t.toUpperCase();
      } else buf.push(Number(t));
    }
    flush();
    return out;
  }

  function arrowHead(x1, y1, x2, y2, size, color) {
    const a = Math.atan2(y2 - y1, x2 - x1);
    const p = (ang, r) => `${f1(x2 + r * Math.cos(ang))},${f1(y2 + r * Math.sin(ang))}`;
    return `<polygon points="${f1(x2)},${f1(y2)} ${p(a + Math.PI - 0.42, size)} ${p(a + Math.PI + 0.42, size)}" fill="${color}" class="dil-shape-arrowhead"/>`;
  }

  function diagramModel(p) {
    const W = clamp(num(p.width) || 400, 40, 2000);
    const H = clamp(num(p.height) || 260, 40, 2000);
    const xr = Array.isArray(p.xRange) && p.xRange.length === 2 && num(p.xRange[0]) != null && num(p.xRange[1]) != null && num(p.xRange[0]) !== num(p.xRange[1]) ? [num(p.xRange[0]), num(p.xRange[1])] : null;
    const yr = Array.isArray(p.yRange) && p.yRange.length === 2 && num(p.yRange[0]) != null && num(p.yRange[1]) != null && num(p.yRange[0]) !== num(p.yRange[1]) ? [num(p.yRange[0]), num(p.yRange[1])] : null;
    const math = !!(xr && yr);
    const sx = math ? W / (xr[1] - xr[0]) : 1;
    const sy = math ? H / (yr[1] - yr[0]) : 1;
    const tx = math ? (x) => (x - xr[0]) * sx : (x) => x;
    const ty = math ? (y) => H - (y - yr[0]) * sy : (y) => y;
    return { W, H, xr, yr, math, sx, sy, tx, ty };
  }

  function diagramSvg(p, m, ids) {
    const { W, H, math, tx, ty, sx, sy } = m;
    const out = [];
    // 网格与坐标轴
    if (math) {
      const xt = niceTicks(Math.min(...m.xr), Math.max(...m.xr), Math.max(3, Math.round(W / 70)));
      const yt = niceTicks(Math.min(...m.yr), Math.max(...m.yr), Math.max(3, Math.round(H / 60)));
      const inX = (v) => v >= Math.min(...m.xr) - 1e-9 && v <= Math.max(...m.xr) + 1e-9;
      const inY = (v) => v >= Math.min(...m.yr) - 1e-9 && v <= Math.max(...m.yr) + 1e-9;
      if (p.grid) {
        for (const t of xt) if (inX(t)) out.push(`<line x1="${f1(tx(t))}" x2="${f1(tx(t))}" y1="0" y2="${H}" class="dil-diagram-grid"/>`);
        for (const t of yt) if (inY(t)) out.push(`<line x1="0" x2="${W}" y1="${f1(ty(t))}" y2="${f1(ty(t))}" class="dil-diagram-grid"/>`);
      }
      if (p.axes !== false) {
        const ax = inY(0) ? ty(0) : H;
        const ay = inX(0) ? tx(0) : 0;
        out.push(`<line x1="0" x2="${W}" y1="${f1(ax)}" y2="${f1(ax)}" class="dil-diagram-axis"/>`);
        out.push(`<line x1="${f1(ay)}" x2="${f1(ay)}" y1="0" y2="${H}" class="dil-diagram-axis"/>`);
        const edgeX = (t) => tx(t) < 10 || tx(t) > W - 10;
        const edgeY = (t) => ty(t) < 8 || ty(t) > H - 8;
        for (const t of xt) if (inX(t) && Math.abs(t) > 1e-12 && !edgeX(t)) out.push(`<text x="${f1(tx(t))}" y="${f1(Math.min(H - 3, ax + 14))}" class="dil-diagram-tick" text-anchor="middle">${esc(fmtNumber(t))}</text>`);
        for (const t of yt) if (inY(t) && Math.abs(t) > 1e-12 && !edgeY(t)) out.push(`<text x="${f1(Math.max(3, ay - 5))}" y="${f1(ty(t))}" class="dil-diagram-tick" text-anchor="${ay - 5 < 12 ? "start" : "end"}" dominant-baseline="middle">${esc(fmtNumber(t))}</text>`);
        if (typeof p.xLabel === "string") out.push(`<text x="${W - 4}" y="${f1(Math.max(12, ax - 6))}" class="dil-diagram-tick dil-diagram-axis-label" text-anchor="end">${esc(p.xLabel.slice(0, 24))}</text>`);
        if (typeof p.yLabel === "string") out.push(`<text x="${f1(ay + 6)}" y="12" class="dil-diagram-tick dil-diagram-axis-label">${esc(p.yLabel.slice(0, 24))}</text>`);
      }
    } else if (num(p.grid) > 0) {
      const step = clamp(num(p.grid), 4, 400);
      for (let x = step; x < W; x += step) out.push(`<line x1="${f1(x)}" x2="${f1(x)}" y1="0" y2="${H}" class="dil-diagram-grid"/>`);
      for (let y = step; y < H; y += step) out.push(`<line x1="0" x2="${W}" y1="${f1(y)}" y2="${f1(y)}" class="dil-diagram-grid"/>`);
    }

    const selected = new Set((Array.isArray(p.selected) ? p.selected : p.selected != null ? [p.selected] : []).map(idKey).filter(Boolean));
    const dim = !!p.dimOthers && selected.size > 0;
    const shapes = Array.isArray(p.shapes) ? p.shapes.slice(0, MAX_SHAPES) : [];
    shapes.forEach((s) => {
      if (!s || typeof s !== "object" || !SHAPES.includes(s.type)) return;
      if (s.hidden) return;
      const id = idKey(s.id);
      if (id) ids.set(id, s.id);
      const isText = s.type === "text";
      const isLine = s.type === "line" || s.type === "arrow" || s.type === "polyline" || (s.type === "path" && !s.fill);
      const fill = cssColor(s.fill) || (isText ? "var(--dil-text)" : isLine ? "none" : "var(--dil-sunken)");
      const stroke = cssColor(s.stroke) || (isText ? "none" : isLine ? "var(--dil-text-secondary)" : "var(--dil-border-strong)");
      const sw = clamp(num(s.strokeWidth) ?? (isLine ? 2 : 1.25), 0, 24);
      const attrs = [`fill="${fill}"`, `stroke="${stroke}"`, `stroke-width="${sw}"`];
      if (num(s.opacity) != null) attrs.push(`opacity="${clamp(num(s.opacity), 0, 1)}"`);
      if (s.dashed) attrs.push(`stroke-dasharray="${s.dashed === "dot" ? "1.5 4" : "6 4"}"`);
      const classes = ["dil-shape", `dil-shape-${s.type}`];
      if (id) {
        classes.push("dil-shape-hit");
        if (selected.has(id)) classes.push("dil-shape-selected");
        else if (dim) classes.push("dil-shape-dim");
        attrs.push(`data-id="${esc(id)}"`, 'tabindex="0"', 'role="button"', `aria-label="${esc(String(s.label || s.tip || id).slice(0, 80))}"`);
      } else if (dim && !isText) classes.push("dil-shape-dim-soft");
      if (typeof s.tip === "string" && s.tip) attrs.push(`data-tip="${esc(s.tip.slice(0, 300))}"`);
      let geom = "";
      let center = null;
      if (s.type === "rect") {
        const w = Math.abs(num(s.width ?? s.w) ?? 0) * (math ? sx : 1);
        const h = Math.abs(num(s.height ?? s.h) ?? 0) * (math ? sy : 1);
        const x = tx(num(s.x) ?? 0);
        const y = math ? ty((num(s.y) ?? 0) + Math.abs(num(s.height ?? s.h) ?? 0)) : num(s.y) ?? 0;
        const r = clamp(num(s.radius ?? s.rx) ?? 0, 0, 400);
        geom = `<rect x="${f1(x)}" y="${f1(y)}" width="${f1(w)}" height="${f1(h)}" rx="${r}"`;
        center = [x + w / 2, y + h / 2];
      } else if (s.type === "circle") {
        const cx = tx(num(s.cx ?? s.x) ?? 0);
        const cy = ty(num(s.cy ?? s.y) ?? 0);
        geom = `<circle cx="${f1(cx)}" cy="${f1(cy)}" r="${f1(Math.abs(num(s.r) ?? 10) * (math ? sx : 1))}"`;
        center = [cx, cy];
      } else if (s.type === "ellipse") {
        const cx = tx(num(s.cx ?? s.x) ?? 0);
        const cy = ty(num(s.cy ?? s.y) ?? 0);
        geom = `<ellipse cx="${f1(cx)}" cy="${f1(cy)}" rx="${f1(Math.abs(num(s.rx) ?? 20) * (math ? sx : 1))}" ry="${f1(Math.abs(num(s.ry) ?? 12) * (math ? sy : 1))}"`;
        center = [cx, cy];
      } else if (s.type === "line" || s.type === "arrow") {
        const x1 = tx(num(s.x1) ?? 0);
        const y1 = ty(num(s.y1) ?? 0);
        const x2 = tx(num(s.x2) ?? 0);
        const y2 = ty(num(s.y2) ?? 0);
        geom = `<line x1="${f1(x1)}" y1="${f1(y1)}" x2="${f1(x2)}" y2="${f1(y2)}" stroke-linecap="round"`;
        center = [(x1 + x2) / 2, (y1 + y2) / 2];
        const heads = s.type === "arrow" ? (s.arrow === "both" ? ["start", "end"] : s.arrow === "start" ? ["start"] : ["end"]) : s.arrow === true || s.arrow === "end" ? ["end"] : s.arrow === "both" ? ["start", "end"] : s.arrow === "start" ? ["start"] : [];
        const size = 7 + sw * 1.6;
        const headColor = stroke === "none" ? "var(--dil-text-secondary)" : stroke;
        const headHtml = heads.map((h) => (h === "end" ? arrowHead(x1, y1, x2, y2, size, headColor) : arrowHead(x2, y2, x1, y1, size, headColor))).join("");
        if (headHtml) {
          out.push(`<g class="${classes.join(" ")}"${id ? ` data-id="${esc(id)}"` : ""}>`);
          out.push(`${geom} ${attrs.filter((a) => !a.startsWith("data-id") && !a.startsWith("tabindex") && !a.startsWith("role") && !a.startsWith("aria-")).join(" ")}/>${headHtml}</g>`);
          if (s.label != null) out.push(labelText(s, center, true));
          return;
        }
      } else if (s.type === "polyline" || s.type === "polygon") {
        const pts = pointList(s.points).map(([x, y]) => [tx(x), ty(y)]);
        if (!pts.length) return;
        if (s.smooth) geom = `<path d="${smoothPath(pts)}${s.type === "polygon" ? "Z" : ""}"`;
        else geom = `<${s.type} points="${pts.map((pt) => `${f1(pt[0])},${f1(pt[1])}`).join(" ")}"`;
        if (s.type === "polyline" && !cssColor(s.fill)) attrs[0] = 'fill="none"';
        attrs.push('stroke-linejoin="round"', 'stroke-linecap="round"');
        center = [pts.reduce((a, pt) => a + pt[0], 0) / pts.length, pts.reduce((a, pt) => a + pt[1], 0) / pts.length];
      } else if (s.type === "path") {
        const d = typeof s.d === "string" && s.d.length <= 8000 && PATH_OK.test(s.d) ? s.d : "";
        const dd = math ? transformPath(d, tx, ty) : d;
        if (!dd) return;
        geom = `<path d="${esc(dd)}" stroke-linejoin="round" stroke-linecap="round"`;
      } else if (isText) {
        const x = tx(num(s.x) ?? 0);
        const y = ty(num(s.y) ?? 0);
        const size = clamp(num(s.size) ?? 13, 7, 64);
        const anchor = ["start", "middle", "end"].includes(s.anchor) ? s.anchor : "start";
        const weight = s.weight === "bold" || s.bold ? ' font-weight="650"' : "";
        const textColor = cssColor(s.color) || fill;
        out.push(`<text x="${f1(x)}" y="${f1(y)}" font-size="${size}" text-anchor="${anchor}" dominant-baseline="middle" fill="${textColor}"${weight} class="${classes.join(" ")}"` +
          `${id ? ` data-id="${esc(id)}" tabindex="0" role="button"` : ""}${typeof s.tip === "string" && s.tip ? ` data-tip="${esc(s.tip.slice(0, 300))}"` : ""}>${esc(String(s.text ?? s.label ?? "").slice(0, 200))}</text>`);
        return;
      }
      const rotate = num(s.rotate);
      if (rotate && center) attrs.push(`transform="rotate(${f1(rotate)} ${f1(center[0])} ${f1(center[1])})"`);
      out.push(`${geom} ${attrs.join(" ")} class="${classes.join(" ")}"/>`);
      if (s.label != null && center) out.push(labelText(s, center, isLine));
    });
    const bg = p.background === "none" ? "" : ` dil-diagram-bg-${token(p.background) || "surface"}`;
    return `<svg class="dil-diagram-svg${bg}" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet" role="img"` +
      ` aria-label="${esc(String(p.ariaLabel || p.title || "示意图").slice(0, 80))}" style="max-width:${num(p.maxWidth) ? clamp(num(p.maxWidth), 80, 4000) : Math.round(W * 1.6)}px">${out.join("")}</svg>`;
  }

  function labelText(s, center, offset) {
    const size = clamp(num(s.labelSize) ?? 12, 7, 40);
    const color = cssColor(s.labelColor) || "var(--dil-text)";
    const dy = offset ? -8 : 0;
    return `<text x="${f1(center[0])}" y="${f1(center[1] + dy)}" font-size="${size}" text-anchor="middle" dominant-baseline="middle" fill="${color}" class="dil-shape-label">${esc(String(s.label).slice(0, 80))}</text>`;
  }

  function diagram(props, env) {
    const node = el("div", "dil-diagram");
    const host = el("div", "dil-diagram-host");
    const tip = el("div", "dil-diagram-tip");
    tip.hidden = true;
    node.append(host, tip);
    let ids = new Map();
    let sig = null;
    function update(p) {
      applyCommon(node, p);
      node.style.width = ""; // width / height 是画板坐标尺寸，不是 CSS 宽度
      const next = JSON.stringify([p.shapes, p.width, p.height, p.xRange, p.yRange, p.grid, p.axes, p.selected, p.dimOthers, p.background, p.xLabel, p.yLabel, p.maxWidth]);
      if (next === sig) return;
      sig = next;
      ids = new Map();
      morph(host, diagramSvg(p, diagramModel(p), ids));
      node.classList.toggle("dil-diagram-selectable", !!(p.onSelect && p.onSelect.__dilFn));
    }
    host.addEventListener("pointermove", (ev) => {
      const target = ev.target.closest && ev.target.closest("[data-tip]");
      if (!target) {
        tip.hidden = true;
        return;
      }
      tip.textContent = target.getAttribute("data-tip");
      tip.hidden = false;
      const box = node.getBoundingClientRect();
      const x = ev.clientX - box.left + 14;
      const y = ev.clientY - box.top + 14;
      tip.style.transform = `translate(${Math.min(x, box.width - tip.offsetWidth - 4).toFixed(0)}px, ${Math.min(y, box.height - tip.offsetHeight + 40).toFixed(0)}px)`;
    });
    host.addEventListener("pointerleave", () => { tip.hidden = true; });
    host.addEventListener("pointerdown", () => { tip.hidden = true; });
    host.addEventListener("keydown", (ev) => {
      if (!ev.isTrusted || (ev.key !== "Enter" && ev.key !== " ")) return;
      const target = ev.target.closest && ev.target.closest("[data-id]");
      if (!target) return;
      ev.preventDefault();
      env.emit("onSelect", [ids.get(target.getAttribute("data-id"))]);
    });
    update(props);
    const readValue = (ev) => {
      const target = ev.target.closest && ev.target.closest("[data-id]");
      return target && ids.has(target.getAttribute("data-id")) ? ids.get(target.getAttribute("data-id")) : undefined;
    };
    return { node, update, events: { click: "onSelect" }, readValue };
  }

  function lintDiagram(p) {
    const out = [];
    const shapes = Array.isArray(p.shapes) ? p.shapes : [];
    if (!Array.isArray(p.shapes)) out.push("diagram 需要 shapes 数组");
    const bad = [...new Set(shapes.filter((s) => s && typeof s === "object" && !SHAPES.includes(s.type)).map((s) => String(s.type)))];
    if (bad.length) out.push(`diagram 不支持的图形 type：${bad.slice(0, 5).join("、")}（只支持 ${SHAPES.join(" / ")}），这些图形没有画出来`);
    const m = diagramModel(p);
    if (m.math && shapes.some((s) => s && s.type === "path" && typeof s.d === "string" && transformPath(s.d, m.tx, m.ty) == null)) {
      out.push("数学坐标（xRange / yRange）下 path 只支持绝对命令 M L H V C S Q T Z；曲线请改用 polyline 的 points（可加 smooth）");
    }
    if (shapes.some((s) => s && s.type === "path" && (typeof s.d !== "string" || !PATH_OK.test(s.d)))) out.push("diagram 里有 path 的 d 不是合法的路径数据，没有画出来");
    if (shapes.length > MAX_SHAPES) out.push(`diagram 最多画 ${MAX_SHAPES} 个图形，多出的被省略`);
    return out;
  }

  // ---------------------------------------------------------------------------
  // map：离线示意地图（Web Mercator 投影，自动适配范围；没有底图瓦片）
  // ---------------------------------------------------------------------------

  const RAD = Math.PI / 180;
  const EARTH = 6371008.8;
  const mercX = (lng) => lng * RAD;
  const mercY = (lat) => Math.log(Math.tan(Math.PI / 4 + (clamp(lat, -85, 85) * RAD) / 2));
  const invY = (y) => (2 * Math.atan(Math.exp(y)) - Math.PI / 2) / RAD;

  function haversine(a, b) {
    const dLat = (b.lat - a.lat) * RAD;
    const dLng = (b.lng - a.lng) * RAD;
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * RAD) * Math.cos(b.lat * RAD) * Math.sin(dLng / 2) ** 2;
    return 2 * EARTH * Math.asin(Math.min(1, Math.sqrt(h)));
  }

  const fmtDistance = (m) => (m >= 1000 ? `${(m / 1000).toFixed(m >= 10000 ? 0 : 1)} km` : `${Math.round(m)} m`);

  function coord(v) {
    if (!v || typeof v !== "object") return null;
    const lat = num(Array.isArray(v) ? v[0] : v.lat ?? v.latitude);
    const lng = num(Array.isArray(v) ? v[1] : v.lng ?? v.lon ?? v.longitude);
    return lat != null && lng != null && Math.abs(lat) <= 90 && Math.abs(lng) <= 180 ? { lat, lng } : null;
  }

  function mapModel(p) {
    const markers = (Array.isArray(p.markers) ? p.markers : []).slice(0, 200)
      .map((m, i) => {
        const c = coord(m);
        if (!c) return null;
        return { ...c, i, id: idKey(m.id ?? i), raw: m.id ?? i, name: m.name != null ? String(m.name).slice(0, 60) : "", label: m.label != null ? String(m.label).slice(0, 3) : String(i + 1),
          group: m.group != null ? String(m.group).slice(0, 30) : "", color: cssColor(m.color), description: m.description != null ? String(m.description).slice(0, 600) : "" };
      })
      .filter(Boolean);
    const byId = new Map(markers.map((m) => [m.id, m]));
    const routes = (Array.isArray(p.routes) ? p.routes : []).slice(0, 40)
      .map((r) => {
        if (!r || typeof r !== "object") return null;
        const pts = (Array.isArray(r.points) ? r.points : Array.isArray(r.path) ? r.path : []).slice(0, 500)
          .map((pt) => (typeof pt === "string" || typeof pt === "number" ? byId.get(idKey(pt)) || null : coord(pt)))
          .filter(Boolean);
        return pts.length > 1 ? { pts, group: r.group != null ? String(r.group).slice(0, 30) : "", color: cssColor(r.color), dashed: !!r.dashed, label: r.label != null ? String(r.label).slice(0, 40) : "", showDistance: r.showDistance } : null;
      })
      .filter(Boolean);
    const groups = [];
    for (const g of [...routes.map((r) => r.group), ...markers.map((m) => m.group)]) if (g && !groups.includes(g)) groups.push(g);
    const groupColor = (g) => (g ? PALETTE[groups.indexOf(g) % PALETTE.length] : "var(--dil-accent)");
    return { markers, routes, groups, groupColor, byId };
  }

  function niceStep(raw) {
    const steps = [0.0005, 0.001, 0.002, 0.005, 0.01, 0.02, 0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30];
    return steps.find((s) => s >= raw) || 30;
  }

  function mapWidget(props, env) {
    const node = el("div", "dil-map");
    const stage = el("div", "dil-map-stage");
    stage.tabIndex = 0;
    stage.setAttribute("role", "application");
    stage.setAttribute("aria-label", "示意地图：拖动平移，⌘ 或 Ctrl 加滚轮缩放");
    const svgHost = el("div", "dil-map-svg");
    const pop = el("div", "dil-map-pop");
    pop.hidden = true;
    const controls = el("div", "dil-map-controls");
    controls.innerHTML =
      `<button type="button" data-map="in" aria-label="放大">${iconSvg("plus", 14)}</button>` +
      `<button type="button" data-map="out" aria-label="缩小">${iconSvg("minus", 14)}</button>` +
      `<button type="button" data-map="fit" aria-label="显示全部">${iconSvg("rotate-ccw", 13)}</button>`;
    const note = el("div", "dil-map-note");
    note.textContent = "示意图 · 无底图";
    const scale = el("div", "dil-map-scale");
    const hint = el("div", "dil-map-hint");
    hint.textContent = "按住 ⌘ / Ctrl 再滚动来缩放";
    hint.hidden = true;
    stage.append(svgHost, pop, controls, note, scale, hint);
    const legend = el("div", "dil-map-legend");
    node.append(stage, legend);

    let latest = props;
    let model = mapModel(props);
    let view = { k: 1, tx: 0, ty: 0 };
    let size = { w: 0, h: 0 };
    let fit = null;
    let localSelected = null;
    const hiddenGroups = new Set();
    let sig = null;
    let drag = null;
    let hintTimer = null;

    function computeFit() {
      const pts = [...model.markers, ...model.routes.flatMap((r) => r.pts)];
      if (!pts.length) return { cx: mercX(112.94), cy: mercY(28.23), s: 2000 };
      const xs = pts.map((pt) => mercX(pt.lng));
      const ys = pts.map((pt) => mercY(pt.lat));
      let [x0, x1, y0, y1] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
      const minSpan = 0.0004; // 约 2.5 km
      if (x1 - x0 < minSpan) { const c = (x0 + x1) / 2; x0 = c - minSpan / 2; x1 = c + minSpan / 2; }
      if (y1 - y0 < minSpan) { const c = (y0 + y1) / 2; y0 = c - minSpan / 2; y1 = c + minSpan / 2; }
      const padX = 56;
      const padY = 48;
      const s = Math.min((size.w - padX * 2) / (x1 - x0), (size.h - padY * 2) / (y1 - y0));
      return { cx: (x0 + x1) / 2, cy: (y0 + y1) / 2, s: Math.max(1, s) };
    }

    const scaleNow = () => fit.s * view.k;
    const project = (pt) => [size.w / 2 + (mercX(pt.lng) - fit.cx) * scaleNow() + view.tx, size.h / 2 - (mercY(pt.lat) - fit.cy) * scaleNow() + view.ty];

    function selectedId() {
      const fromProps = latest.selected !== undefined ? idKey(latest.selected) : null;
      return fromProps !== null && latest.onSelect && latest.onSelect.__dilFn ? fromProps : localSelected;
    }

    function draw() {
      if (!size.w || !size.h) return;
      fit = fit || computeFit();
      const out = [];
      const s = scaleNow();
      // 经纬网：给出方位与尺度感
      const lng0 = (fit.cx + (-size.w / 2 - view.tx) / s) / RAD;
      const lng1 = (fit.cx + (size.w / 2 - view.tx) / s) / RAD;
      const lat1 = invY(fit.cy + (size.h / 2 + view.ty) / s);
      const lat0 = invY(fit.cy - (size.h / 2 - view.ty) / s);
      const step = niceStep(Math.max(lng1 - lng0, lat1 - lat0) / 5);
      for (let g = Math.ceil(lng0 / step) * step; g <= lng1 && out.length < 60; g += step) {
        const x = project({ lat: 0, lng: g })[0];
        out.push(`<line x1="${f1(x)}" x2="${f1(x)}" y1="0" y2="${size.h}" class="dil-map-grat"/>`);
      }
      for (let g = Math.ceil(lat0 / step) * step; g <= lat1 && out.length < 120; g += step) {
        const y = project({ lat: g, lng: 0 })[1];
        out.push(`<line x1="0" x2="${size.w}" y1="${f1(y)}" y2="${f1(y)}" class="dil-map-grat"/>`);
      }
      // 路线
      for (const r of model.routes) {
        if (r.group && hiddenGroups.has(r.group)) continue;
        const color = r.color || model.groupColor(r.group);
        const pts = r.pts.map(project);
        out.push(`<polyline points="${pts.map((pt) => `${f1(pt[0])},${f1(pt[1])}`).join(" ")}" stroke="${color}" class="dil-map-route${r.dashed ? " dil-map-dashed" : ""}"/>`);
        for (let i = 0; i + 1 < pts.length; i++) {
          const [a, b] = [pts[i], pts[i + 1]];
          const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
          if (len < 44) continue;
          const mx = (a[0] + b[0]) / 2;
          const my = (a[1] + b[1]) / 2;
          const ang = Math.atan2(b[1] - a[1], b[0] - a[0]);
          const tipPt = (d, o) => `${f1(mx + d * Math.cos(ang) - o * Math.sin(ang))},${f1(my + d * Math.sin(ang) + o * Math.cos(ang))}`;
          out.push(`<polygon points="${tipPt(5, 0)} ${tipPt(-4, 4.5)} ${tipPt(-4, -4.5)}" fill="${color}" class="dil-map-arrow"/>`);
          if (r.showDistance || latest.showDistance) {
            out.push(`<text x="${f1(mx)}" y="${f1(my - 9)}" class="dil-map-dist" text-anchor="middle">${esc(fmtDistance(haversine(r.pts[i], r.pts[i + 1])))}</text>`);
          }
        }
      }
      // 地点
      const sel = selectedId();
      const showNames = latest.showNames !== false && model.markers.length <= 40;
      for (const m of model.markers) {
        if (m.group && hiddenGroups.has(m.group)) continue;
        const [x, y] = project(m);
        if (x < -40 || y < -40 || x > size.w + 40 || y > size.h + 40) continue;
        const color = m.color || model.groupColor(m.group);
        const on = sel != null && sel === m.id;
        out.push(`<g class="dil-map-marker${on ? " dil-selected" : ""}" data-id="${esc(m.id)}" transform="translate(${f1(x)} ${f1(y)})" tabindex="0" role="button" aria-label="${esc(m.name || m.label)}">` +
          `<circle r="${on ? 13 : 11}" fill="${color}"/><text class="dil-map-marker-label" text-anchor="middle" dominant-baseline="central">${esc(m.label)}</text>` +
          (showNames && m.name ? `<text class="dil-map-name" x="${on ? 18 : 15}" y="1" dominant-baseline="middle">${esc(m.name)}</text>` : "") +
          "</g>");
      }
      morph(svgHost, `<svg class="dil-map-canvas" width="${size.w}" height="${size.h}" viewBox="0 0 ${size.w} ${size.h}">${out.join("")}</svg>`);
      drawScale(s);
      drawPopup(sel);
    }

    function drawScale(s) {
      const lat = invY(fit.cy + view.ty / s);
      const mPerPx = (EARTH * Math.cos(lat * RAD)) / s;
      const target = mPerPx * 90;
      const mag = 10 ** Math.floor(Math.log10(target));
      const dist = [1, 2, 5, 10].map((x) => x * mag).filter((d) => d <= target).pop() || mag;
      scale.style.setProperty("--w", `${Math.max(20, dist / mPerPx).toFixed(0)}px`);
      scale.textContent = fmtDistance(dist);
    }

    function drawPopup(sel) {
      const m = sel != null ? model.byId.get(sel) : null;
      if (!m || (m.group && hiddenGroups.has(m.group))) {
        pop.hidden = true;
        return;
      }
      const china = m.lat > 3 && m.lat < 54 && m.lng > 73 && m.lng < 136;
      const href = china
        ? `https://uri.amap.com/marker?position=${m.lng},${m.lat}&name=${encodeURIComponent(m.name || "地点")}&coordinate=wgs84&callnative=0`
        : `https://www.openstreetmap.org/?mlat=${m.lat}&mlon=${m.lng}#map=15/${m.lat}/${m.lng}`;
      const sigPop = `${m.id}|${m.name}|${m.description}|${m.group}`;
      if (pop.dataset.sig !== sigPop) {
        pop.dataset.sig = sigPop;
        pop.innerHTML =
          `<div class="dil-map-pop-head"><b>${esc(m.name || `地点 ${m.label}`)}</b><button type="button" class="dil-map-pop-close" aria-label="关闭">${iconSvg("x", 12)}</button></div>` +
          (m.group ? `<span class="dil-map-pop-group" style="--c:${m.color || model.groupColor(m.group)}">${esc(m.group)}</span>` : "") +
          (m.description ? `<div class="dil-map-pop-desc">${esc(m.description)}</div>` : "") +
          `<a class="dil-link dil-map-pop-link" href="${esc(href)}">${china ? "在高德地图中查看" : "在 OpenStreetMap 中查看"}</a>`;
      }
      const [x, y] = project(m);
      // 地点被拖出视野时说明框跟着收起，拖回来再出现
      if (x < 0 || y < 0 || x > size.w || y > size.h) {
        pop.hidden = true;
        return;
      }
      pop.hidden = false;
      const w = pop.offsetWidth;
      const h = pop.offsetHeight;
      // 依次尝试上方、右侧、左侧、下方，选第一个放得下的位置，尽量不盖住别的地点
      const spots = [
        [x - w / 2, y - h - 20],
        [x + 22, y - h / 2],
        [x - w - 22, y - h / 2],
        [x - w / 2, y + 22],
        [x + 14, y - h - 16],
        [x - w - 14, y - h - 16],
        [x + 14, y + 16],
        [x - w - 14, y + 16],
      ];
      const fits = ([l, t]) => l >= 6 && t >= 6 && l + w <= size.w - 6 && t + h <= size.h - 6;
      const others = model.markers.filter((o) => o !== m && !(o.group && hiddenGroups.has(o.group))).map(project);
      const covered = ([l, t]) => others.filter(([ox, oy]) => ox > l - 12 && ox < l + w + 12 && oy > t - 12 && oy < t + h + 12).length;
      const placed = spots.filter(fits);
      let best = placed[0] || [clamp(x - w / 2, 6, size.w - w - 6), clamp(y + 22, 6, size.h - h - 6)];
      for (const spot of placed) if (covered(spot) < covered(best)) best = spot;
      const [left, top] = best;
      pop.style.transform = `translate(${left.toFixed(0)}px, ${top.toFixed(0)}px)`;
    }

    function drawLegend() {
      if (!model.groups.length) {
        legend.hidden = true;
        return;
      }
      legend.hidden = false;
      morph(legend, model.groups.map((g) => `<button type="button" class="dil-map-legend-item${hiddenGroups.has(g) ? " dil-off" : ""}" data-group="${esc(g)}" aria-pressed="${hiddenGroups.has(g) ? "false" : "true"}">` +
        `<i style="background:${model.groupColor(g)}"></i>${esc(g)}</button>`).join(""));
    }

    function zoomAt(factor, mx = size.w / 2, my = size.h / 2) {
      const k = clamp(view.k * factor, 0.3, 80);
      const ratio = k / view.k;
      view = { k, tx: mx - size.w / 2 - (mx - size.w / 2 - view.tx) * ratio, ty: my - size.h / 2 - (my - size.h / 2 - view.ty) * ratio };
      draw();
    }

    function select(id) {
      localSelected = id;
      draw();
    }

    controls.addEventListener("click", (ev) => {
      const b = ev.target.closest("[data-map]");
      if (!b) return;
      if (b.dataset.map === "in") zoomAt(1.6);
      else if (b.dataset.map === "out") zoomAt(1 / 1.6);
      else {
        view = { k: 1, tx: 0, ty: 0 };
        draw();
      }
    });
    legend.addEventListener("click", (ev) => {
      const b = ev.target.closest("[data-group]");
      if (!b) return;
      const g = b.dataset.group;
      if (hiddenGroups.has(g)) hiddenGroups.delete(g);
      else if (hiddenGroups.size < model.groups.length - 1) hiddenGroups.add(g);
      drawLegend();
      draw();
    });
    pop.addEventListener("click", (ev) => {
      if (!ev.target.closest(".dil-map-pop-close")) return;
      ev.stopPropagation();
      localSelected = null;
      if (latest.selected != null) env.emit("onSelect", [null]);
      draw();
    });
    stage.addEventListener("wheel", (ev) => {
      // 普通滚轮留给聊天滚动；⌘ / Ctrl + 滚轮（触控板双指捏合也是）才缩放
      if (!(ev.ctrlKey || ev.metaKey)) {
        hint.hidden = false;
        clearTimeout(hintTimer);
        hintTimer = setTimeout(() => { hint.hidden = true; }, 1200);
        return;
      }
      ev.preventDefault();
      const box = stage.getBoundingClientRect();
      zoomAt(clamp(Math.exp(-ev.deltaY * 0.004), 0.6, 1.7), ev.clientX - box.left, ev.clientY - box.top);
    }, { passive: false });
    stage.addEventListener("dblclick", (ev) => {
      if (ev.target.closest(".dil-map-controls, .dil-map-pop")) return;
      const box = stage.getBoundingClientRect();
      zoomAt(1.8, ev.clientX - box.left, ev.clientY - box.top);
    });
    stage.addEventListener("pointerdown", (ev) => {
      if (ev.button !== 0 || ev.target.closest(".dil-map-controls, .dil-map-pop, .dil-map-marker")) return;
      drag = { x: ev.clientX, y: ev.clientY, tx: view.tx, ty: view.ty, id: ev.pointerId };
      stage.setPointerCapture(ev.pointerId);
      stage.classList.add("dil-dragging");
    });
    stage.addEventListener("pointermove", (ev) => {
      if (!drag || ev.pointerId !== drag.id) return;
      view = { ...view, tx: drag.tx + ev.clientX - drag.x, ty: drag.ty + ev.clientY - drag.y };
      draw();
    });
    const endDrag = (ev) => {
      if (!drag || ev.pointerId !== drag.id) return;
      drag = null;
      stage.classList.remove("dil-dragging");
    };
    stage.addEventListener("pointerup", endDrag);
    stage.addEventListener("pointercancel", endDrag);
    stage.addEventListener("click", (ev) => {
      const marker = ev.target.closest && ev.target.closest(".dil-map-marker");
      if (marker) select(marker.getAttribute("data-id"));
    });
    stage.addEventListener("keydown", (ev) => {
      if (!ev.isTrusted) return;
      const marker = ev.target.closest && ev.target.closest(".dil-map-marker");
      if (marker && (ev.key === "Enter" || ev.key === " ")) {
        ev.preventDefault();
        const id = marker.getAttribute("data-id");
        select(id);
        env.emit("onSelect", [model.byId.get(id)?.raw ?? id]);
      } else if (ev.key === "+" || ev.key === "=") zoomAt(1.4);
      else if (ev.key === "-") zoomAt(1 / 1.4);
    });

    function measure() {
      const w = Math.round(stage.clientWidth);
      const h = Math.round(stage.clientHeight);
      if (!w || !h || (w === size.w && h === size.h)) return false;
      size = { w, h };
      fit = null;
      return true;
    }

    function update(p) {
      applyCommon(node, p);
      latest = p;
      stage.style.height = `${clamp(num(p.height) || 340, 180, 900)}px`;
      const next = JSON.stringify([p.markers, p.routes]);
      if (next !== sig) {
        sig = next;
        model = mapModel(p);
        for (const g of [...hiddenGroups]) if (!model.groups.includes(g)) hiddenGroups.delete(g);
        fit = null;
        view = { k: 1, tx: 0, ty: 0 };
        drawLegend();
      }
      measure();
      draw();
    }
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(() => { if (measure()) draw(); }) : null;
    observer?.observe(stage);
    update(props);
    const readValue = (ev) => {
      const marker = ev.target.closest && ev.target.closest(".dil-map-marker");
      if (!marker) return undefined;
      const m = model.byId.get(marker.getAttribute("data-id"));
      return m ? m.raw : undefined;
    };
    return { node, update, events: { click: "onSelect" }, readValue, destroy: () => { observer?.disconnect(); clearTimeout(hintTimer); } };
  }

  function lintMap(p) {
    const out = [];
    const markers = Array.isArray(p.markers) ? p.markers : [];
    if (!markers.length && !(Array.isArray(p.routes) && p.routes.length)) out.push("map 没有地点（markers 为空）");
    const bad = markers.map((m, i) => (coord(m) ? -1 : i + 1)).filter((i) => i > 0);
    if (bad.length) out.push(`map 第 ${bad.slice(0, 6).join("、")} 个地点缺少有效的 lat / lng（纬度 -90～90、经度 -180～180），没有画出来`);
    const ids = new Set(markers.map((m, i) => idKey(m && m.id != null ? m.id : i)));
    const missing = [];
    for (const r of Array.isArray(p.routes) ? p.routes : []) {
      for (const pt of (r && (r.points || r.path)) || []) if ((typeof pt === "string" || typeof pt === "number") && !ids.has(idKey(pt))) missing.push(String(pt));
    }
    if (missing.length) out.push(`map 的 routes 引用了不存在的地点 id：${[...new Set(missing)].slice(0, 6).join("、")}`);
    return out;
  }

  // ---------------------------------------------------------------------------
  // timer：不可见；界面可见、生成结束、窗口在前台时才走，onTick 收到距上次的毫秒数
  // ---------------------------------------------------------------------------

  function timer(props, env) {
    const node = el("span", "dil-timer");
    node.hidden = true;
    let latest = props;
    let handle = null;
    let period = 0;
    let last = 0;
    const fnOf = (p) => (p.onTick && typeof p.onTick === "object" && typeof p.onTick.__dilFn === "string" ? p.onTick.__dilFn : null);
    function fire() {
      const now = performance.now();
      const fn = fnOf(latest);
      if (!fn || !env.isActive()) {
        last = now;
        return;
      }
      const dt = Math.min(1000, Math.round(now - last));
      last = now;
      env.tick(fn, [dt]);
    }
    function sync() {
      const want = latest.running !== false && !!fnOf(latest);
      const next = clamp(num(latest.interval) || 1000, 33, 60000);
      if (handle && (!want || next !== period)) {
        clearInterval(handle);
        handle = null;
      }
      if (want && !handle) {
        period = next;
        last = performance.now();
        handle = setInterval(fire, period);
      }
    }
    function update(p) {
      latest = p;
      sync();
    }
    update(props);
    return { node, update, destroy: () => { clearInterval(handle); handle = null; } };
  }

  // ---------------------------------------------------------------------------
  // stat / callout / collapsible
  // ---------------------------------------------------------------------------

  function stat(props) {
    const node = el("div", "dil-stat");
    function update(p) {
      applyCommon(node, p);
      const fmt = window.GenuiCharts ? window.GenuiCharts.fmtValue : (v) => String(v);
      const value = typeof p.value === "number" ? fmt(p.value, p) : p.value == null ? "—" : String(p.value);
      const deltaNum = typeof p.delta === "number" ? p.delta : p.delta == null ? null : Number.parseFloat(String(p.delta).replace(/[,\s+]/g, "").replace(/^[^\d.-]+/, ""));
      const trend = ["up", "down", "flat"].includes(p.trend) ? p.trend : deltaNum == null || !Number.isFinite(deltaNum) ? "" : deltaNum > 0 ? "up" : deltaNum < 0 ? "down" : "flat";
      const good = p.good === "down" ? "down" : p.good === "none" ? "" : "up";
      const tone = !trend || trend === "flat" || !good ? "neutral" : trend === good ? "good" : "bad";
      // 有 ▲ / ▼ 时不再重复正负号
      const deltaText = p.delta == null ? "" : typeof p.delta === "number"
        ? `${trend ? "" : p.delta > 0 ? "+" : ""}${p.deltaFormat === "percent" ? `${(Math.abs(p.delta) * 100).toFixed(1).replace(/\.0$/, "")}%` : (trend ? Math.abs(p.delta) : p.delta).toLocaleString("en-US", { maximumFractionDigits: 2 })}`
        : trend === "up" || trend === "down" ? String(p.delta).replace(/^\s*[+-]\s*/, "") : String(p.delta);
      node.className = cls("dil-stat", [p.background === "none", "dil-stat-plain"]);
      morph(node,
        `<div class="dil-stat-label">${p.icon ? `<span class="dil-icon">${iconSvg(String(p.icon), 14)}</span>` : ""}${esc(p.label ?? "")}</div>` +
        `<div class="dil-stat-value">${esc(value)}</div>` +
        (deltaText || p.caption ? `<div class="dil-stat-foot">${deltaText ? `<span class="dil-stat-delta dil-stat-${tone}">${trend === "up" ? "▲" : trend === "down" ? "▼" : ""}${esc(deltaText)}</span>` : ""}` +
          `${p.caption ? `<span class="dil-stat-caption">${esc(p.caption)}</span>` : ""}</div>` : ""));
    }
    update(props);
    return { node, update };
  }

  const CALLOUT_ICONS = { info: "info", success: "check-circle", warning: "alert-triangle", danger: "x-circle", tip: "lightbulb" };

  function callout(props) {
    const node = el("div");
    const icon = el("span", "dil-callout-icon");
    const body = el("div", "dil-callout-body");
    const title = el("div", "dil-callout-title");
    const content = el("div", "dil-callout-content");
    body.append(title, content);
    node.append(icon, body);
    let sig = null;
    function update(p) {
      applyCommon(node, p);
      const tone = ["info", "success", "warning", "danger", "tip"].includes(p.color) ? p.color : ["info", "success", "warning", "danger", "tip"].includes(p.tone) ? p.tone : "info";
      node.className = `dil-callout dil-callout-${tone}`;
      const name = typeof p.icon === "string" ? p.icon : CALLOUT_ICONS[tone];
      if (name !== sig) {
        sig = name;
        icon.innerHTML = iconSvg(name, 16);
      }
      title.textContent = p.title != null ? String(p.title) : "";
      title.hidden = p.title == null;
    }
    update(props);
    return { node, childHost: content, update };
  }

  function collapsible(props) {
    const node = el("div", "dil-collapsible");
    const head = el("button", "dil-collapsible-head");
    head.type = "button";
    const chevron = el("span", "dil-collapsible-chevron");
    chevron.innerHTML = iconSvg("chevron-right", 14);
    const title = el("span", "dil-collapsible-title");
    head.append(chevron, title);
    const body = el("div", "dil-collapsible-body");
    node.append(head, body);
    let open = !!props.open;
    let lastTitle = null;
    const render = () => {
      node.classList.toggle("dil-open", open);
      head.setAttribute("aria-expanded", open ? "true" : "false");
      body.hidden = !open;
    };
    head.addEventListener("click", () => {
      open = !open;
      render();
    });
    function update(p) {
      applyCommon(node, p);
      const t = p.title != null ? String(p.title) : "详情";
      // 换了标题视为另一段内容：按它自己的 open 初值
      if (lastTitle !== null && t !== lastTitle) open = !!p.open;
      lastTitle = t;
      title.textContent = t;
      render();
    }
    update(props);
    return { node, childHost: body, update };
  }

  // ---------------------------------------------------------------------------
  // toggle-group / stepper
  // ---------------------------------------------------------------------------

  function toggleGroup(props) {
    const node = el("div");
    node.setAttribute("role", "group");
    let options = [];
    let latest = props;
    let sig = null;
    const selectedSet = (p) => new Set((p.multiple ? (Array.isArray(p.value) ? p.value : []) : [p.value]).map((v) => String(v)));
    function update(p) {
      applyCommon(node, p);
      latest = p;
      node.className = cls("dil-toggle-group", [p.size, `dil-size-${token(p.size)}`]);
      if (typeof p.label === "string") node.setAttribute("aria-label", p.label);
      options = normalizeOptions(p.options);
      const next = JSON.stringify(options);
      if (next !== sig) {
        sig = next;
        node.textContent = "";
        options.forEach((o, i) => {
          const b = el("button", "dil-chip");
          b.type = "button";
          b.dataset.index = String(i);
          b.innerHTML = `<span class="dil-chip-check">${iconSvg("check", 12)}</span><span></span>`;
          b.lastChild.textContent = o.label;
          node.append(b);
        });
      }
      const on = selectedSet(p);
      node.querySelectorAll(".dil-chip").forEach((b, i) => {
        const active = !!options[i] && on.has(String(options[i].value));
        b.classList.toggle("dil-active", active);
        b.setAttribute("aria-pressed", active ? "true" : "false");
        b.disabled = !!p.disabled;
      });
    }
    update(props);
    const readValue = (ev) => {
      const b = ev.target.closest && ev.target.closest(".dil-chip");
      const o = b ? options[Number(b.dataset.index)] : null;
      if (!o) return undefined;
      if (!latest.multiple) return o.value;
      const current = Array.isArray(latest.value) ? latest.value : [];
      const has = current.some((v) => String(v) === String(o.value));
      if (has) return current.filter((v) => String(v) !== String(o.value));
      // 按选项顺序返回，便于模型代码比较
      const next = new Set([...current.map(String), String(o.value)]);
      return options.filter((x) => next.has(String(x.value))).map((x) => x.value);
    };
    return { node, update, events: { click: "onChange" }, readValue };
  }

  function stepper(props, env) {
    const node = el("div", "dil-stepper");
    const label = el("span", "dil-stepper-label");
    const box = el("div", "dil-stepper-box");
    const minus = el("button", "dil-stepper-btn");
    minus.type = "button";
    minus.dataset.step = "-1";
    minus.setAttribute("aria-label", "减少");
    minus.innerHTML = iconSvg("minus", 14);
    const value = el("span", "dil-stepper-value");
    value.setAttribute("role", "spinbutton");
    value.tabIndex = 0;
    const plus = el("button", "dil-stepper-btn");
    plus.type = "button";
    plus.dataset.step = "1";
    plus.setAttribute("aria-label", "增加");
    plus.innerHTML = iconSvg("plus", 14);
    box.append(minus, value, plus);
    node.append(label, box);
    let latest = props;
    const cfg = (p) => {
      const min = num(p.min) ?? -Infinity;
      const max = num(p.max) ?? Infinity;
      const step = num(p.step) > 0 ? num(p.step) : 1;
      return { min, max, step, v: num(p.value) ?? (Number.isFinite(min) ? min : 0) };
    };
    const nextValue = (dir) => {
      const { min, max, step, v } = cfg(latest);
      const decimals = (String(step).split(".")[1] || "").length;
      const n = clamp(+(v + dir * step).toFixed(decimals), min, max);
      return n === v ? undefined : n;
    };
    function update(p) {
      applyCommon(node, p);
      latest = p;
      const { min, max, v } = cfg(p);
      label.textContent = p.label != null ? String(p.label) : "";
      label.hidden = p.label == null;
      value.textContent = `${v.toLocaleString("en-US", { maximumFractionDigits: 4 })}${p.suffix != null ? String(p.suffix) : p.unit != null ? String(p.unit) : ""}`;
      value.setAttribute("aria-valuenow", String(v));
      if (p.label != null) value.setAttribute("aria-label", String(p.label));
      minus.disabled = !!p.disabled || v <= min;
      plus.disabled = !!p.disabled || v >= max;
    }
    value.addEventListener("keydown", (ev) => {
      if (!ev.isTrusted || (ev.key !== "ArrowUp" && ev.key !== "ArrowDown")) return;
      ev.preventDefault();
      const n = nextValue(ev.key === "ArrowUp" ? 1 : -1);
      if (n !== undefined) env.emit("onChange", [n]);
    });
    update(props);
    const readValue = (ev) => {
      const b = ev.target.closest && ev.target.closest("[data-step]");
      return b && !b.disabled ? nextValue(Number(b.dataset.step)) : undefined;
    };
    return { node, update, events: { click: "onChange" }, readValue };
  }

  function lintToggle(p) {
    return p.multiple && p.value != null && !Array.isArray(p.value) ? ["toggle-group 设了 multiple 时 value 必须是数组"] : [];
  }

  GenuiRenderer.register(
    { diagram, map: mapWidget, timer, stat, callout, collapsible, "toggle-group": toggleGroup, stepper },
    { diagram: lintDiagram, map: lintMap, "toggle-group": lintToggle },
  );
})();
