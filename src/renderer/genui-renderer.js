"use strict";

// 智能界面的宿主组件库：沙箱交出可序列化的元素树，这里用固定的组件词汇把它画成 DOM 并原地更新。
// 模型只能「描述」界面——每个视觉决定都在这里与 styles-genui.css 中做出，所以生成的界面与应用主题一致。
// 移植自 Disdjj/intelligent-ui-demo（MIT，见 src/main/genui/LICENSE.intelligent-ui-demo）。
//
//   const view = GenuiRenderer.mount(container, { onEvent });
//   view.update(tree);
//
// 元素树节点：{ t:"#text", v } 文本；{ t:"#frag", c } 片段；{ t, p, c } 元素。
// 事件处理函数不过边界：on* 属性是 { __dilFn: "fnN" }，触发时只把 id 与从 DOM 读到的值送回沙箱。
window.GenuiRenderer = (() => {
  // ---------------------------------------------------------------------------
  // DOM helpers
  // ---------------------------------------------------------------------------

  function el(tag, className) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    return node;
  }

  function esc(v) {
    return String(v == null ? "" : v).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
  }

  const SPACING = { 0: 0, 1: 4, 2: 8, 3: 12, 4: 16, 5: 20, 6: 24, 8: 32 };
  const SPACING_TOKENS = { none: 0, xs: 4, sm: 8, md: 12, lg: 16, xl: 24, "2xl": 32 };

  /** gap={2}（档位）与 gap="lg"（尺寸词）都换算成 px；其他值一律忽略，模型不能写任意 CSS。 */
  function space(v) {
    if (v == null || v === false) return "";
    if (typeof v === "number" && Number.isFinite(v)) return `${SPACING[v] ?? Math.max(0, Math.min(64, v * 4))}px`;
    if (typeof v === "string" && /^\d+$/.test(v)) return `${SPACING[v] ?? Math.min(64, Number(v) * 4)}px`;
    if (typeof v === "string" && v in SPACING_TOKENS) return `${SPACING_TOKENS[v]}px`;
    return "";
  }

  function length(v) {
    if (typeof v === "number" && Number.isFinite(v)) return `${Math.max(0, Math.min(4000, v))}px`;
    if (typeof v === "string" && /^(\d{1,4}(\.\d+)?(px|%|em|rem)|auto|fit-content)$/.test(v.trim())) return v.trim();
    return "";
  }

  const token = (v) => (typeof v === "string" && /^[a-z0-9-]{1,24}$/i.test(v) ? v.toLowerCase() : "");
  const justifyToken = (v) => token(String(v || "").replace(/^space-/, "").replace(/^flex-/, ""));

  function cls(base, ...pairs) {
    let out = base;
    for (const [on, name] of pairs) if (on && name && !/-$/.test(name)) out += ` ${name}`;
    return out;
  }

  function applyCommon(node, props) {
    node.setAttribute("data-d-component", props.__tag);
    node.style.width = length(props.width);
    node.style.display = props.hidden ? "none" : "";
  }

  function activeElement() {
    try {
      return document.activeElement || null;
    } catch {
      return null;
    }
  }

  function normalizeOptions(options) {
    if (!Array.isArray(options)) return [];
    return options.map((o) =>
      o != null && typeof o === "object"
        ? { label: String(o.label ?? o.value ?? ""), value: o.value ?? o.label }
        : { label: String(o), value: o });
  }

  // ---------------------------------------------------------------------------
  // Icons（Lucide 风格 24px 线性图标，内联以免任何资源请求；未知名称回落为中性圆点）
  // ---------------------------------------------------------------------------

  const ICONS = {
    activity: '<path d="M22 12h-4l-3 9L9 3l-3 9H2"/>',
    "alert-triangle": '<path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z"/><path d="M12 9v4M12 17h.01"/>',
    "arrow-down": '<path d="M12 5v14M6 13l6 6 6-6"/>',
    "arrow-right": '<path d="M5 12h14M13 6l6 6-6 6"/>',
    "arrow-up": '<path d="M12 19V5M6 11l6-6 6 6"/>',
    beaker: '<path d="M9 3h6M10 3v6.5L5.2 17A2 2 0 0 0 7 20h10a2 2 0 0 0 1.8-3L14 9.5V3"/>',
    bell: '<path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9"/><path d="M10.3 21a1.9 1.9 0 0 0 3.4 0"/>',
    book: '<path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20V3H6.5A2.5 2.5 0 0 0 4 5.5z"/><path d="M4 19.5A2.5 2.5 0 0 0 6.5 22H20v-5"/>',
    calendar: '<rect x="3" y="4" width="18" height="18" rx="2"/><path d="M16 2v4M8 2v4M3 10h18"/>',
    "chart-line": '<path d="M3 3v18h18"/><path d="m19 9-5 5-4-4-3 3"/>',
    "chart-bar": '<path d="M3 3v18h18"/><path d="M8 17V9M13 17V5M18 17v-6"/>',
    check: '<path d="M20 6 9 17l-5-5"/>',
    "check-circle": '<circle cx="12" cy="12" r="10"/><path d="m9 12 2 2 4-4"/>',
    "chevron-down": '<path d="m6 9 6 6 6-6"/>',
    "chevron-right": '<path d="m9 6 6 6-6 6"/>',
    clock: '<circle cx="12" cy="12" r="10"/><path d="M12 7v5l3 2"/>',
    cloud: '<path d="M17.5 19H9a7 7 0 1 1 6.7-9h1.8a4.5 4.5 0 1 1 0 9Z"/>',
    code: '<path d="m16 18 6-6-6-6M8 6l-6 6 6 6"/>',
    copy: '<rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>',
    cpu: '<rect x="4" y="4" width="16" height="16" rx="2"/><rect x="9" y="9" width="6" height="6"/><path d="M9 2v2M15 2v2M9 20v2M15 20v2M2 9h2M2 15h2M20 9h2M20 15h2"/>',
    database: '<ellipse cx="12" cy="5" rx="9" ry="3"/><path d="M3 5v14c0 1.7 4 3 9 3s9-1.3 9-3V5"/><path d="M3 12c0 1.7 4 3 9 3s9-1.3 9-3"/>',
    dollar: '<path d="M12 2v20M17 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6"/>',
    "external-link": '<path d="M15 3h6v6"/><path d="M10 14 21 3"/><path d="M21 14v5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5"/>',
    file: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/>',
    filter: '<path d="M22 3H2l8 9.5V19l4 2v-8.5Z"/>',
    flag: '<path d="M4 22V4a1 1 0 0 1 1-1h12l-2 4 2 4H5"/>',
    globe: '<circle cx="12" cy="12" r="10"/><path d="M2 12h20M12 2a15.3 15.3 0 0 1 0 20 15.3 15.3 0 0 1 0-20"/>',
    heart: '<path d="M19 14c1.5-1.5 3-3.2 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.8 0-3 .5-4.5 2-1.5-1.5-2.7-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4 3 5.5l7 7Z"/>',
    home: '<path d="m3 10 9-7 9 7v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z"/><path d="M9 22V12h6v10"/>',
    info: '<circle cx="12" cy="12" r="10"/><path d="M12 16v-4M12 8h.01"/>',
    layers: '<path d="m12 2 9 5-9 5-9-5 9-5Z"/><path d="m3 12 9 5 9-5"/><path d="m3 17 9 5 9-5"/>',
    lightbulb: '<path d="M9 18h6M10 22h4M12 2a7 7 0 0 0-4 12.7V17h8v-2.3A7 7 0 0 0 12 2Z"/>',
    loader: '<path d="M12 2v4M12 18v4M4.9 4.9l2.9 2.9M16.2 16.2l2.9 2.9M2 12h4M18 12h4M4.9 19.1l2.9-2.9M16.2 7.8l2.9-2.9"/>',
    lock: '<rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/>',
    mail: '<rect x="2" y="4" width="20" height="16" rx="2"/><path d="m22 7-10 6L2 7"/>',
    "map-pin": '<path d="M20 10c0 6-8 12-8 12S4 16 4 10a8 8 0 0 1 16 0Z"/><circle cx="12" cy="10" r="3"/>',
    minus: '<path d="M5 12h14"/>',
    "minus-circle": '<circle cx="12" cy="12" r="10"/><path d="M8 12h8"/>',
    package: '<path d="m16.5 9.4-9-5.2M21 16V8a2 2 0 0 0-1-1.7l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.7l7 4a2 2 0 0 0 2 0l7-4a2 2 0 0 0 1-1.7Z"/><path d="M3.3 7 12 12l8.7-5M12 22V12"/>',
    pause: '<rect x="6" y="4" width="4" height="16" rx="1"/><rect x="14" y="4" width="4" height="16" rx="1"/>',
    "pie-chart": '<path d="M21.2 15.9A10 10 0 1 1 8 2.8"/><path d="M22 12A10 10 0 0 0 12 2v10Z"/>',
    play: '<path d="m6 3 14 9-14 9V3Z"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    "plus-circle": '<circle cx="12" cy="12" r="10"/><path d="M8 12h8M12 8v8"/>',
    "receipt-text": '<path d="M4 2v20l2-1 2 1 2-1 2 1 2-1 2 1 2-1 2 1V2l-2 1-2-1-2 1-2-1-2 1-2-1-2 1Z"/><path d="M14 8H8M16 12H8M13 16H8"/>',
    "refresh-cw": '<path d="M21 12a9 9 0 0 1-15 6.7L3 16"/><path d="M3 12a9 9 0 0 1 15-6.7L21 8"/><path d="M21 3v5h-5M3 21v-5h5"/>',
    "rotate-ccw": '<path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/>',
    rocket: '<path d="M4.5 16.5c-1.5 1.3-2 5-2 5s3.7-.5 5-2c.7-.8.7-2.1-.1-2.9a2.2 2.2 0 0 0-2.9-.1Z"/><path d="m12 15-3-3a22 22 0 0 1 2-3.9A12.9 12.9 0 0 1 22 2c0 2.7-.8 7.5-6 11a22.4 22.4 0 0 1-4 2Z"/><path d="M9 12H4s.6-3 2-4c1.6-1.1 5 0 5 0M12 15v5s3-.6 4-2c1.1-1.6 0-5 0-5"/>',
    search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>',
    server: '<rect x="2" y="2" width="20" height="8" rx="2"/><rect x="2" y="14" width="20" height="8" rx="2"/><path d="M6 6h.01M6 18h.01"/>',
    settings: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1Z"/>',
    shield: '<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z"/>',
    "shopping-cart": '<circle cx="9" cy="21" r="1"/><circle cx="20" cy="21" r="1"/><path d="M1 1h4l2.7 13.4a2 2 0 0 0 2 1.6h9.7a2 2 0 0 0 2-1.6L23 6H6"/>',
    sparkles: '<path d="M12 3 9.9 8.6 4 9.5l4.5 4-1.3 6L12 16.6 16.8 19.5l-1.3-6 4.5-4-5.9-.9Z"/>',
    star: '<path d="m12 2 3.1 6.3 6.9 1-5 4.9 1.2 6.8L12 17.8 5.8 21l1.2-6.8-5-4.9 6.9-1Z"/>',
    sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>',
    target: '<circle cx="12" cy="12" r="10"/><circle cx="12" cy="12" r="6"/><circle cx="12" cy="12" r="2"/>',
    timer: '<circle cx="12" cy="14" r="8"/><path d="M12 10v4l2 2M10 2h4"/>',
    trash: '<path d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6"/>',
    "trending-down": '<path d="m22 17-8.5-8.5-5 5L2 7"/><path d="M16 17h6v-6"/>',
    "trending-up": '<path d="m22 7-8.5 8.5-5-5L2 17"/><path d="M16 7h6v6"/>',
    user: '<circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/>',
    users: '<circle cx="9" cy="8" r="4"/><path d="M2 21a7 7 0 0 1 14 0M16 3.1a4 4 0 0 1 0 7.8M22 21a7 7 0 0 0-4-6.3"/>',
    wallet: '<path d="M19 7V5a2 2 0 0 0-2-2H5a2 2 0 0 0 0 4h14a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5"/><path d="M16 12h.01"/>',
    workflow: '<rect x="3" y="3" width="8" height="8" rx="2"/><path d="M7 11v4a2 2 0 0 0 2 2h4"/><rect x="13" y="13" width="8" height="8" rx="2"/>',
    x: '<path d="M18 6 6 18M6 6l12 12"/>',
    "x-circle": '<circle cx="12" cy="12" r="10"/><path d="m15 9-6 6M9 9l6 6"/>',
    zap: '<path d="M4 14h7l-1 8 9-12h-7l1-8-9 12Z"/>',
  };
  ICONS["layers-3"] = ICONS.layers;
  ICONS["check-circle-2"] = ICONS["check-circle"];
  ICONS["bar-chart"] = ICONS["chart-bar"];
  ICONS["line-chart"] = ICONS["chart-line"];
  ICONS["dollar-sign"] = ICONS.dollar;
  ICONS["triangle-alert"] = ICONS["alert-triangle"];
  const ICON_SIZES = { xs: 12, sm: 14, md: 16, lg: 20, xl: 24 };

  function iconSvg(name, size) {
    const px = typeof size === "number" && size > 0 && size <= 64 ? size : ICON_SIZES[size] || 16;
    const body = Object.prototype.hasOwnProperty.call(ICONS, name) ? ICONS[name] : '<circle cx="12" cy="12" r="3"/>';
    // 内联尺寸：应用的全局 svg 规则（15px）不能改变组件图标大小
    return `<svg viewBox="0 0 24 24" width="${px}" height="${px}" style="width:${px}px;height:${px}px" fill="none" stroke="currentColor" ` +
      `stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
  }

  // ---------------------------------------------------------------------------
  // Layout
  // ---------------------------------------------------------------------------

  function flexBox(direction) {
    return (props) => {
      const node = el("div");
      function update(p) {
        applyCommon(node, p);
        node.className = cls(
          `dil-box dil-${direction}`,
          [p.border, "dil-border"],
          [p.radius, `dil-radius-${token(p.radius)}`],
          [p.background, `dil-bg-${token(p.background)}`],
          [p.align, `dil-align-${token(p.align)}`],
          [p.justify, `dil-justify-${justifyToken(p.justify)}`],
          [p.wrap, "dil-wrap"],
          [p.flex, "dil-flex"],
          [p.clip, "dil-clip"]);
        node.style.gap = space(p.gap);
        node.style.padding = space(p.padding);
        node.style.height = length(p.height);
      }
      update(props);
      return { node, update };
    };
  }

  const layout = {
    box: flexBox("column"),
    column: flexBox("column"),
    stack: flexBox("column"),
    row: flexBox("row"),
    grid(props) {
      const node = el("div", "dil-grid");
      function update(p) {
        applyCommon(node, p);
        const cols = Math.max(1, Math.min(6, Number(p.columns) || 2));
        const gap = space(p.gap) || "12px";
        // 窄屏自动折成单列：每列不小于 160px
        node.style.gridTemplateColumns = `repeat(auto-fit, minmax(min(100%, max(160px, calc((100% - ${cols - 1} * ${gap}) / ${cols}))), 1fr))`;
        node.style.gap = gap;
      }
      update(props);
      return { node, update };
    },
    "grid-item"(props) {
      const node = el("div", "dil-grid-item");
      function update(p) {
        applyCommon(node, p);
        const span = Math.max(1, Math.min(6, Number(p.span) || 0));
        node.style.gridColumn = p.span ? `span ${span}` : "";
      }
      update(props);
      return { node, update };
    },
    card(props) {
      const node = el("div");
      function update(p) {
        applyCommon(node, p);
        node.className = cls("dil-card", [p.background, `dil-bg-${token(p.background)}`]);
        node.style.gap = space(p.gap);
        node.style.padding = space(p.padding);
      }
      update(props);
      return { node, update };
    },
    divider(props) {
      const node = el("hr");
      function update(p) {
        applyCommon(node, p);
        node.className = cls("dil-divider", [p.color === "subtle", "dil-divider-subtle"]);
      }
      update(props);
      return { node, update };
    },
    spacer(props) {
      const node = el("div", "dil-spacer");
      return { node, update: (p) => applyCommon(node, p) };
    },
  };

  // ---------------------------------------------------------------------------
  // Text & chrome
  // ---------------------------------------------------------------------------

  function textLike(tag, base) {
    return (props) => {
      const node = el(tag);
      function update(p) {
        applyCommon(node, p);
        node.className = cls(
          base,
          [p.size, `dil-size-${token(p.size)}`],
          [p.color, `dil-color-${token(p.color)}`],
          [p.weight, `dil-weight-${token(p.weight)}`],
          [p.tabularNums, "dil-tabular"],
          [p.lineThrough, "dil-line-through"],
          [p.block, "dil-block"],
          [p.truncate, "dil-truncate"]);
        node.style.textAlign = ["left", "center", "right", "start", "end"].includes(p.textAlign) ? p.textAlign : "";
      }
      update(props);
      return { node, update };
    };
  }

  const text = {
    text: textLike("span", "dil-text"),
    caption: textLike("span", "dil-text dil-caption"),
    label: textLike("span", "dil-text dil-label"),
    bold: textLike("strong", "dil-bold"),
    code: textLike("code", "dil-code"),
    title(props) {
      const node = el("div");
      function update(p) {
        applyCommon(node, p);
        const size = ["xs", "sm", "md", "lg", "xl", "2xl"].includes(p.size) ? p.size : "md";
        node.className = cls("dil-title", [true, `dil-title-${size}`], [p.color, `dil-color-${token(p.color)}`], [p.tabularNums, "dil-tabular"]);
        node.setAttribute("role", "heading");
        node.style.textAlign = ["left", "center", "right"].includes(p.textAlign) ? p.textAlign : "";
      }
      update(props);
      return { node, update };
    },
    icon(props) {
      const node = el("span");
      let sig = null;
      function update(p) {
        applyCommon(node, p);
        node.className = cls("dil-icon", [p.inline, "dil-inline"], [p.color, `dil-color-${token(p.color)}`]);
        const next = `${p.name}|${p.size}`;
        if (next !== sig) {
          sig = next;
          node.innerHTML = iconSvg(String(p.name || ""), p.size);
        }
      }
      update(props);
      return { node, update };
    },
    badge(props) {
      const node = el("span");
      function update(p) {
        applyCommon(node, p);
        node.className = cls("dil-badge", [p.color, `dil-badge-${token(p.color)}`], [p.size, `dil-size-${token(p.size)}`]);
      }
      update(props);
      return { node, update };
    },
    link(props) {
      const node = el("a", "dil-link");
      node.target = "_blank";
      node.rel = "noreferrer noopener";
      function update(p) {
        applyCommon(node, p);
        // 只放行 http(s)：模型不能写出 javascript: 之类的链接；点击由聊天区统一交给系统浏览器。
        // pi:// 模块链接不给 href，由 module-links.js 的委托点击跳到数据库 / Git / SSH / 终端。
        const moduleLink = typeof p.href === "string" && window.PiModuleLinks ? window.PiModuleLinks.parse(p.href) : null;
        if (moduleLink) {
          node.removeAttribute("href");
          node.setAttribute("data-module-link", moduleLink.url);
          node.setAttribute("data-tip", window.PiModuleLinks.describe(moduleLink));
          node.setAttribute("role", "link");
          node.tabIndex = 0;
        } else {
          node.removeAttribute("data-module-link");
          node.removeAttribute("data-tip");
          node.removeAttribute("role");
          node.removeAttribute("tabindex");
          if (typeof p.href === "string" && /^https?:\/\//i.test(p.href)) node.setAttribute("href", p.href);
          else node.removeAttribute("href");
        }
      }
      update(props);
      return { node, update };
    },
    image(props) {
      const node = el("img", "dil-image");
      node.loading = "lazy";
      node.referrerPolicy = "no-referrer";
      function update(p) {
        applyCommon(node, p);
        // 只接受内联图片：网络图片会让界面借宿主页面向外发请求。
        if (typeof p.src === "string" && /^data:image\/(png|jpe?g|gif|webp|svg\+xml);/i.test(p.src)) node.src = p.src;
        else node.removeAttribute("src");
        node.alt = typeof p.alt === "string" ? p.alt : "";
        node.style.height = length(p.height) || "auto";
        node.style.borderRadius = p.radius === "full" ? "999px" : "";
      }
      update(props);
      return { node, update };
    },
    spinner(props) {
      const node = el("span", "dil-spinner");
      node.innerHTML = iconSvg("loader");
      return { node, update: (p) => applyCommon(node, p) };
    },
  };

  // ---------------------------------------------------------------------------
  // Controls：全部受控——显示的永远是沙箱给的值，用户输入作为处理函数调用送回沙箱。
  // ---------------------------------------------------------------------------

  function radioItem(name, value) {
    const node = el("label", "dil-radio");
    const input = el("input");
    input.type = "radio";
    input.name = name;
    const dot = el("span", "dil-radio-dot");
    const body = el("span", "dil-radio-body");
    node.append(input, dot, body);
    node.dilValue = value;
    return { node, input, body };
  }

  function syncRadio(item, group) {
    const on = String(item.dilValue) === group.dataset.value;
    const input = item.querySelector("input");
    if (input.checked !== on) input.checked = on;
    item.classList.toggle("dil-checked", on);
  }

  /** 用户正在输入时不覆盖值，避免光标跳动。 */
  function syncValue(input, next) {
    if (activeElement() === input) return;
    if (input.value !== next) input.value = next;
  }

  let radioSeq = 0;

  const controls = {
    button(props) {
      const node = el("button");
      node.type = "button";
      function update(p) {
        applyCommon(node, p);
        const variant = ["solid", "outline", "ghost", "secondary", "soft"].includes(p.variant) ? p.variant : "solid";
        node.className = cls("dil-button", [true, `dil-variant-${variant}`], [p.color, `dil-tone-${token(p.color)}`], [p.size, `dil-size-${token(p.size)}`], [p.block, "dil-block"]);
        node.disabled = !!p.disabled;
      }
      update(props);
      return { node, update };
    },
    input(props) {
      const node = el("input", "dil-input");
      function update(p) {
        applyCommon(node, p);
        node.type = ["number", "email", "search", "date", "time"].includes(p.type) ? p.type : "text";
        node.placeholder = typeof p.placeholder === "string" ? p.placeholder : "";
        node.disabled = !!p.disabled;
        if (p.min != null) node.min = String(p.min);
        if (p.max != null) node.max = String(p.max);
        if (p.step != null) node.step = String(p.step);
        if (typeof p.label === "string") node.setAttribute("aria-label", p.label);
        syncValue(node, p.value == null ? "" : String(p.value));
      }
      update(props);
      return { node, update, readValue: () => (node.type === "number" ? (node.value === "" ? null : Number(node.value)) : node.value) };
    },
    textarea(props) {
      const node = el("textarea", "dil-input dil-textarea");
      function update(p) {
        applyCommon(node, p);
        node.placeholder = typeof p.placeholder === "string" ? p.placeholder : "";
        node.rows = Math.max(1, Math.min(20, Number(p.rows) || 3));
        node.disabled = !!p.disabled;
        syncValue(node, p.value == null ? "" : String(p.value));
      }
      update(props);
      return { node, update };
    },
    checkbox(props) {
      const wrap = el("label", "dil-checkbox");
      const input = el("input");
      input.type = "checkbox";
      const box = el("span", "dil-checkbox-box");
      box.innerHTML = iconSvg("check", 12);
      const body = el("span", "dil-checkbox-body");
      const fallbackLabel = el("span");
      wrap.append(input, box, body);
      function update(p) {
        applyCommon(wrap, p);
        // 方言是 checked；模型偶尔写成 value，两者都认
        const on = !!(p.checked !== undefined ? p.checked : p.value);
        input.checked = on;
        input.disabled = !!p.disabled;
        wrap.className = cls("dil-checkbox", [on, "dil-checked"], [p.disabled, "dil-disabled"], [p.lineThrough && on, "dil-done"], [wrap.dilSwitch, "dil-switch"]);
        if (p.label != null) {
          fallbackLabel.textContent = String(p.label);
          if (!fallbackLabel.parentNode) body.append(fallbackLabel);
        } else fallbackLabel.remove();
      }
      update(props);
      return { node: wrap, childHost: body, update, events: { change: "onChange" }, readValue: () => input.checked };
    },
    switch(props) {
      const made = controls.checkbox(props);
      made.node.dilSwitch = true;
      made.update(props);
      return made;
    },
    select(props) {
      const wrap = el("div", "dil-select");
      const node = el("select");
      const chevron = el("span", "dil-select-chevron");
      chevron.innerHTML = iconSvg("chevron-down", 14);
      wrap.append(node, chevron);
      let sig = null;
      let options = [];
      function update(p) {
        applyCommon(wrap, p);
        options = normalizeOptions(p.options);
        const next = JSON.stringify(options);
        if (next !== sig) {
          sig = next;
          node.textContent = "";
          for (const o of options) {
            const opt = el("option");
            opt.value = String(o.value);
            opt.textContent = o.label;
            node.append(opt);
          }
        }
        node.disabled = !!p.disabled;
        if (typeof p.label === "string") node.setAttribute("aria-label", p.label);
        const v = String(p.value ?? "");
        for (const opt of node.options) if (opt.selected !== (opt.value === v)) opt.selected = opt.value === v;
      }
      update(props);
      // 送回原始（可能不是字符串的）选项值
      const readValue = () => (options.find((o) => String(o.value) === node.value) || { value: node.value }).value;
      return { node: wrap, update, events: { change: "onChange" }, readValue };
    },
    "segmented-control"(props) {
      const node = el("div");
      node.setAttribute("role", "group");
      let sig = null;
      let options = [];
      function update(p) {
        applyCommon(node, p);
        node.className = cls("dil-segmented", [p.block, "dil-block"], [p.size, `dil-size-${token(p.size)}`]);
        options = normalizeOptions(p.options);
        const next = JSON.stringify(options);
        if (next !== sig) {
          sig = next;
          node.textContent = "";
          options.forEach((o, i) => {
            const b = el("button", "dil-segmented-item");
            b.type = "button";
            b.textContent = o.label;
            b.dataset.index = String(i);
            node.append(b);
          });
        }
        const v = String(p.value ?? "");
        node.querySelectorAll(".dil-segmented-item").forEach((b, i) => {
          const active = !!options[i] && String(options[i].value) === v;
          b.classList.toggle("dil-active", active);
          b.setAttribute("aria-pressed", active ? "true" : "false");
          b.disabled = !!p.disabled;
        });
      }
      update(props);
      const readValue = (ev) => {
        const b = ev.target.closest && ev.target.closest(".dil-segmented-item");
        return b ? options[Number(b.dataset.index)]?.value : undefined;
      };
      return { node, update, events: { click: "onChange" }, readValue };
    },
    // 两种写法：options={[…]}，或 <radio value="a">…</radio> 子元素；都落成带真实单选框的 .dil-radio。
    "radio-group"(props) {
      const node = el("div", "dil-radio-group");
      node.setAttribute("role", "radiogroup");
      node.dataset.name = `dil-radio-${++radioSeq}`;
      const items = el("div", "dil-radio-items");
      const children = el("div", "dil-radio-items");
      node.append(items, children);
      let sig = null;
      function update(p) {
        applyCommon(node, p);
        node.classList.toggle("dil-row", p.direction === "row");
        node.dataset.value = String(p.value ?? "");
        const options = normalizeOptions(p.options);
        const next = JSON.stringify(options);
        if (next !== sig) {
          sig = next;
          items.textContent = "";
          for (const o of options) {
            const item = radioItem(node.dataset.name, o.value);
            item.body.textContent = o.label;
            items.append(item.node);
          }
        }
        for (const item of items.children) syncRadio(item, node);
      }
      update(props);
      const readValue = (ev) => ev.target.closest?.(".dil-radio")?.dilValue;
      return { node, childHost: children, update, events: { change: "onChange" }, readValue };
    },
    radio(props) {
      const item = radioItem("", props.value);
      function update(p) {
        applyCommon(item.node, p);
        item.node.dilValue = p.value;
        const group = item.node.closest?.(".dil-radio-group");
        if (group) {
          item.input.name = group.dataset.name;
          syncRadio(item.node, group);
        } else {
          item.input.checked = !!p.checked;
          item.node.classList.toggle("dil-checked", !!p.checked);
        }
        item.input.disabled = !!p.disabled;
      }
      update(props);
      return { node: item.node, childHost: item.body, update, afterChildren: update };
    },
    slider(props) {
      const wrap = el("div", "dil-slider");
      const head = el("div", "dil-slider-head");
      const label = el("span", "dil-slider-label");
      const value = el("span", "dil-slider-value");
      head.append(label, value);
      const input = el("input");
      input.type = "range";
      wrap.append(head, input);
      function update(p) {
        applyCommon(wrap, p);
        const min = Number.isFinite(Number(p.min)) ? Number(p.min) : 0;
        const max = Number.isFinite(Number(p.max)) ? Number(p.max) : 100;
        const v = Number.isFinite(Number(p.value)) ? Number(p.value) : min;
        input.min = String(min);
        input.max = String(max);
        input.step = Number(p.step) > 0 ? String(p.step) : "1";
        input.disabled = !!p.disabled;
        if (activeElement() !== input && Number(input.value) !== v) input.value = String(v);
        wrap.style.setProperty("--fill", `${max > min ? Math.max(0, Math.min(1, (v - min) / (max - min))) * 100 : 0}%`);
        label.textContent = p.label != null ? String(p.label) : "";
        input.setAttribute("aria-label", p.label != null ? String(p.label) : "滑块");
        value.textContent = p.showValue === false ? "" : String(v);
        head.style.display = p.label != null ? "" : "none";
      }
      update(props);
      return { node: wrap, update, events: { input: "onChange" }, readValue: () => Number(input.value) };
    },
  };

  // ---------------------------------------------------------------------------
  // Data display
  // ---------------------------------------------------------------------------

  const data = {
    table(props) {
      const node = el("div", "dil-table");
      node.setAttribute("role", "table");
      return { node, update: (p) => applyCommon(node, p) };
    },
    "table-row"(props) {
      const node = el("div");
      node.setAttribute("role", "row");
      function update(p) {
        applyCommon(node, p);
        node.className = cls("dil-table-row", [p.header, "dil-table-header"], [p.onClick, "dil-clickable"], [p.selected, "dil-selected"]);
      }
      update(props);
      return { node, update };
    },
    "table-cell"(props) {
      const node = el("div", "dil-table-cell");
      node.setAttribute("role", "cell");
      function update(p) {
        applyCommon(node, p);
        const end = p.align === "end" || p.align === "right";
        node.style.textAlign = end ? "right" : p.align === "center" ? "center" : "";
        node.style.alignItems = end ? "flex-end" : p.align === "center" ? "center" : "";
        node.style.flex = length(p.width) ? `0 0 ${length(p.width)}` : "";
      }
      update(props);
      return { node, update };
    },
    list(props) {
      const node = el(props.marker === "number" ? "ol" : "ul");
      function update(p) {
        applyCommon(node, p);
        node.className = cls("dil-list", [p.marker === "number", "dil-list-number"], [p.marker === "none", "dil-list-none"]);
      }
      update(props);
      return { node, update, signature: props.marker === "number" ? "ol" : "ul" };
    },
    "list-item"(props) {
      const node = el("li", "dil-list-item");
      return { node, update: (p) => applyCommon(node, p) };
    },
    progress(props) {
      const wrap = el("div", "dil-progress");
      const head = el("div", "dil-progress-head");
      const label = el("span");
      const pct = el("span", "dil-progress-pct");
      head.append(label, pct);
      const track = el("div", "dil-progress-track");
      const bar = el("div", "dil-progress-bar");
      track.append(bar);
      wrap.append(head, track);
      wrap.setAttribute("role", "progressbar");
      function update(p) {
        applyCommon(wrap, p);
        const max = Number(p.max ?? 100) || 100;
        const v = Number(p.value ?? 0) || 0;
        const ratio = Math.max(0, Math.min(1, v / max));
        bar.style.width = `${ratio * 100}%`;
        const tone = token(p.color) || (ratio > 0.9 ? "danger" : ratio > 0.7 ? "warning" : "accent");
        bar.className = `dil-progress-bar dil-tone-${tone}`;
        label.textContent = p.label != null ? String(p.label) : "";
        pct.textContent = p.showValue ? `${Math.round(ratio * 100)}%` : "";
        head.style.display = p.label != null || p.showValue ? "" : "none";
        wrap.setAttribute("aria-valuenow", String(Math.round(ratio * 100)));
      }
      update(props);
      return { node: wrap, update };
    },
  };

  // ---------------------------------------------------------------------------
  // Charts：无依赖的 SVG，按容器实际宽度布局，文字与线条不会被拉伸。
  // ---------------------------------------------------------------------------

  const PALETTE = ["var(--dil-chart-1)", "var(--dil-chart-2)", "var(--dil-chart-3)", "var(--dil-chart-4)", "var(--dil-chart-5)"];

  function fmtNumber(v) {
    const n = Number(v);
    if (!Number.isFinite(n)) return String(v ?? "");
    const abs = Math.abs(n);
    if (abs >= 1e8) return `${(n / 1e8).toFixed(1).replace(/\.0$/, "")}亿`;
    if (abs >= 1e4) return `${(n / 1e4).toFixed(1).replace(/\.0$/, "")}万`;
    return n.toLocaleString("en-US", { maximumFractionDigits: 2 });
  }

  const fmtValue = (v, s) => `${s?.valuePrefix || ""}${fmtNumber(v)}${s?.valueSuffix || ""}`;

  /** 「好看」的坐标刻度：4–6 段，步长取 1/2/2.5/5 × 10^k。 */
  function niceTicks(lo, hi) {
    if (lo === hi) hi = lo + 1;
    const raw = (hi - lo) / 4;
    const mag = 10 ** Math.floor(Math.log10(raw));
    const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw) || raw;
    const start = Math.floor(lo / step) * step;
    const ticks = [];
    for (let t = start; t <= hi + step * 1e-9 && ticks.length < 12; t += step) ticks.push(+t.toFixed(10));
    if (ticks[ticks.length - 1] < hi) ticks.push(ticks[ticks.length - 1] + step);
    return ticks;
  }

  function chartModel(p) {
    const rows = Array.isArray(p.data) ? p.data.filter((r) => r && typeof r === "object").slice(0, 500) : [];
    const series = Array.isArray(p.series) && p.series.length ? p.series.filter((s) => s && typeof s.dataKey === "string").slice(0, 8) : [{ dataKey: "value", type: p.type || "bar" }];
    let xKey = p.xAxis && typeof p.xAxis === "object" ? p.xAxis.dataKey : typeof p.xAxis === "string" ? p.xAxis : null;
    if (!xKey) xKey = rows[0] && rows[0].label != null ? "label" : "name";
    return { rows, series: series.length ? series : [{ dataKey: "value", type: "bar" }], xKey };
  }

  function legend(series) {
    if (series.length < 2 && !series[0]?.label) return "";
    return `<div class="dil-chart-legend">${series
      .map((s, i) => `<span><i style="background:${PALETTE[i % PALETTE.length]}"></i>${esc(s.label || s.dataKey)}</span>`)
      .join("")}</div>`;
  }

  function cartesian(p, width) {
    const { rows, series, xKey } = chartModel(p);
    const H = typeof p.height === "number" ? Math.max(120, Math.min(600, p.height)) : 220;
    const W = Math.max(240, width);
    const pad = { l: 48, r: 12, t: 12, b: 28 };
    const plotW = W - pad.l - pad.r;
    const plotH = H - pad.t - pad.b;
    const values = rows.flatMap((r) => series.map((s) => Number(r[s.dataKey]))).filter(Number.isFinite);
    const ticks = niceTicks(Math.min(0, ...values), Math.max(0, ...values, 1));
    const lo = ticks[0];
    const hi = ticks[ticks.length - 1];
    const y = (v) => pad.t + plotH - ((v - lo) / (hi - lo || 1)) * plotH;
    const band = plotW / Math.max(1, rows.length);
    const x = (i) => pad.l + band * i + band / 2;
    const out = [];
    for (const t of ticks) {
      const yy = y(t).toFixed(1);
      out.push(`<line x1="${pad.l}" x2="${W - pad.r}" y1="${yy}" y2="${yy}" class="dil-chart-grid${t === 0 ? " dil-chart-zero" : ""}"/>`);
      out.push(`<text x="${pad.l - 8}" y="${yy}" class="dil-chart-axis" text-anchor="end" dominant-baseline="middle">${esc(fmtNumber(t))}</text>`);
    }
    const stride = Math.max(1, Math.ceil((rows.length * 64) / plotW));
    rows.forEach((r, i) => {
      if (i % stride) return;
      out.push(`<text x="${x(i).toFixed(1)}" y="${H - 8}" class="dil-chart-axis" text-anchor="middle">${esc(r[xKey])}</text>`);
    });
    const bars = series.filter((s) => (s.type || "bar") === "bar");
    const barW = Math.max(4, Math.min(40, (band * 0.64) / Math.max(1, bars.length)));
    series.forEach((s, si) => {
      const tone = PALETTE[si % PALETTE.length];
      const tip = (r, v) => `<title>${esc(r[xKey])} · ${esc(s.label || s.dataKey)}：${esc(fmtValue(v, s))}</title>`;
      if ((s.type || "bar") === "line" || s.type === "scatter") {
        const pts = rows.map((r, i) => [x(i), y(Number(r[s.dataKey]) || 0)]);
        if (s.type !== "scatter") {
          const d = pts.map(([px, py], i) => `${i ? "L" : "M"}${px.toFixed(1)} ${py.toFixed(1)}`).join("");
          out.push(`<path d="${d}" fill="none" stroke="${tone}" class="dil-chart-line"/>`);
        }
        if (p.showDots !== false || s.type === "scatter") {
          rows.forEach((r, i) => out.push(`<circle cx="${pts[i][0].toFixed(1)}" cy="${pts[i][1].toFixed(1)}" r="3.5" fill="${tone}" class="dil-chart-dot">${tip(r, r[s.dataKey])}</circle>`));
        }
        return;
      }
      const bi = bars.indexOf(s);
      rows.forEach((r, i) => {
        const v = Number(r[s.dataKey]) || 0;
        const bx = x(i) - (barW * bars.length) / 2 + bi * barW + 1;
        const top = y(Math.max(v, 0));
        const h = Math.max(1, y(Math.min(v, 0)) - top);
        out.push(`<rect x="${bx.toFixed(1)}" y="${top.toFixed(1)}" width="${(barW - 2).toFixed(1)}" height="${h.toFixed(1)}" rx="4" fill="${tone}" class="dil-chart-bar">${tip(r, v)}</rect>`);
      });
    });
    return `${legend(series)}<svg class="dil-chart-svg" width="${W}" height="${H}" style="width:${W}px;height:${H}px" viewBox="0 0 ${W} ${H}" role="img">${out.join("")}</svg>`;
  }

  function pie(p) {
    const rows = Array.isArray(p.data) ? p.data.filter((r) => r && typeof r === "object").slice(0, 24) : [];
    const vKey = (Array.isArray(p.series) && p.series[0]?.dataKey) || "value";
    const nKey = typeof p.xAxis === "string" ? p.xAxis : rows[0] && rows[0].label != null ? "label" : "name";
    const items = rows.map((r) => ({ label: r[nKey] ?? r.label, value: Math.max(0, Number(r[vKey]) || 0) }));
    const total = items.reduce((a, d) => a + d.value, 0) || 1;
    const R = 70;
    const r0 = 44;
    let angle = -Math.PI / 2;
    const arcs = items.map((d, i) => {
      const sweep = (d.value / total) * Math.PI * 2;
      const a0 = angle;
      const a1 = angle + Math.max(sweep - 0.012, 0.001);
      angle += sweep;
      const pt = (rad, a) => `${(80 + rad * Math.cos(a)).toFixed(2)} ${(80 + rad * Math.sin(a)).toFixed(2)}`;
      const large = a1 - a0 > Math.PI ? 1 : 0;
      const path = sweep >= Math.PI * 2 - 1e-6
        ? `M${pt(R, 0)}A${R} ${R} 0 1 1 ${pt(R, Math.PI)}A${R} ${R} 0 1 1 ${pt(R, 0)}M${pt(r0, 0)}A${r0} ${r0} 0 1 0 ${pt(r0, Math.PI)}A${r0} ${r0} 0 1 0 ${pt(r0, 0)}Z`
        : `M${pt(R, a0)}A${R} ${R} 0 ${large} 1 ${pt(R, a1)}L${pt(r0, a1)}A${r0} ${r0} 0 ${large} 0 ${pt(r0, a0)}Z`;
      return `<path d="${path}" fill="${PALETTE[i % PALETTE.length]}" fill-rule="evenodd" class="dil-chart-slice"><title>${esc(d.label)}：${esc(fmtNumber(d.value))}</title></path>`;
    });
    const legendRows = items
      .map((d, i) => `<div class="dil-pie-item"><i style="background:${PALETTE[i % PALETTE.length]}"></i><span>${esc(d.label)}</span><b>${esc(fmtNumber(d.value))}</b><em>${Math.round((d.value / total) * 100)}%</em></div>`)
      .join("");
    return `<div class="dil-pie"><svg class="dil-pie-svg" viewBox="0 0 160 160" width="160" height="160" style="width:160px;height:160px" role="img">${arcs.join("")}</svg><div class="dil-pie-legend">${legendRows}</div></div>`;
  }

  function chartFactory(draw) {
    return (props) => {
      const node = el("div", "dil-chart");
      let sig = null;
      let latest = props;
      let width = 0;
      const redraw = () => {
        const next = JSON.stringify([latest.data, latest.series, latest.xAxis, latest.height, latest.type, latest.showDots, width]);
        if (next === sig) return;
        sig = next;
        node.innerHTML = draw(latest, width);
      };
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

  const charts = { chart: chartFactory(cartesian), "pie-chart": chartFactory(pie) };

  /** 宿主没有的组件（模型编出来的 PascalCase 名字）只显示占位，不会映射到任何真实组件。 */
  function unknownComponent(tag) {
    const node = el("div", "dil-widget");
    node.innerHTML = `<span class="dil-widget-icon">${iconSvg("layers", 16)}</span>` +
      `<span class="dil-widget-body"><b>${esc(tag)}</b><small>此组件在桌面端不可用</small></span>`;
    return { node, update() {} };
  }

  const FACTORIES = { ...layout, ...text, ...controls, ...data, ...charts };

  // ---------------------------------------------------------------------------
  // Patch engine
  // ---------------------------------------------------------------------------

  const EVENTS = { onClick: "click", onChange: "input", onInput: "input", onBlur: "blur", onFocus: "focus", onKeyDown: "keydown", onKeyUp: "keyup", onSubmit: "submit" };
  const isText = (n) => n && n.t === "#text";
  const isFrag = (n) => n && n.t === "#frag";

  function flatten(nodes, out = []) {
    for (const n of nodes || []) {
      if (!n || typeof n !== "object") continue;
      if (isFrag(n)) flatten(n.c, out);
      else out.push(n);
    }
    return out;
  }

  function mount(container, options = {}) {
    const onEvent = options.onEvent || (() => {});
    const records = [];
    const destroyers = new Set();

    function createHandle(tag, props) {
      const known = Object.prototype.hasOwnProperty.call(FACTORIES, tag);
      const handle = known ? FACTORIES[tag]({ ...props, __tag: tag }) : unknownComponent(tag);
      handle.node.setAttribute("data-d-component", tag);
      handle.tag = tag;
      if (handle.destroy) destroyers.add(handle.destroy);
      return handle;
    }

    /** on* 属性绑定到 DOM 事件；fnId 不变的监听器原样保留。只转发用户真实触发的事件。 */
    function bindEvents(handle, props) {
      const bound = handle.bound || (handle.bound = {});
      const override = {};
      for (const [domType, prop] of Object.entries(handle.events || {})) override[prop] = domType;
      for (const prop of Object.keys(EVENTS)) {
        const fnId = props[prop] && typeof props[prop] === "object" ? props[prop].__dilFn : null;
        const type = override[prop] || EVENTS[prop];
        const prev = bound[prop];
        if (prev && prev.fnId === fnId) continue;
        if (prev) handle.node.removeEventListener(prev.type, prev.listener);
        delete bound[prop];
        if (typeof fnId !== "string") continue;
        const listener = (ev) => {
          if (!ev.isTrusted) return;
          // 处理函数在沙箱里，值随事件一起过去：setChannel 需要以 setChannel(newValue) 的形式调用
          const value = handle.readValue ? handle.readValue(ev) : ev.target && "value" in ev.target ? ev.target.value : undefined;
          if (handle.readValue && value === undefined && type === "click" && prop === "onChange") return;
          onEvent(fnId, value === undefined ? [] : [value], { type: ev.type });
        };
        handle.node.addEventListener(type, listener);
        bound[prop] = { fnId, type, listener };
      }
    }

    function create(entry) {
      if (isText(entry)) return { text: true, node: document.createTextNode(String(entry.v)), children: [] };
      const handle = createHandle(String(entry.t), entry.p && typeof entry.p === "object" ? entry.p : {});
      return { text: false, handle, node: handle.node, children: [] };
    }

    function update(rec, entry) {
      if (isText(entry)) {
        const value = String(entry.v);
        if (rec.node.nodeValue !== value) rec.node.nodeValue = value;
        return;
      }
      const props = entry.p && typeof entry.p === "object" ? entry.p : {};
      rec.handle.update({ ...props, __tag: rec.handle.tag });
      bindEvents(rec.handle, props);
      patchChildren(rec.handle.childHost || rec.node, rec.children, flatten(entry.c));
      rec.handle.afterChildren?.({ ...props, __tag: rec.handle.tag });
    }

    function sameShape(rec, entry) {
      if (isText(entry)) return rec.text;
      if (rec.text || rec.handle.tag !== entry.t) return false;
      // list 的标签（ol/ul）创建后不变：marker 变化时重建
      return !rec.handle.signature || rec.handle.signature === (entry.p?.marker === "number" ? "ol" : "ul");
    }

    function patchChildren(host, recs, entries) {
      const next = [];
      entries.forEach((entry, i) => {
        const old = recs[i];
        if (old && sameShape(old, entry)) {
          update(old, entry);
          next.push(old);
          return;
        }
        const made = create(entry);
        if (old) host.replaceChild(made.node, old.node);
        else host.appendChild(made.node);
        update(made, entry);
        next.push(made);
      });
      for (let j = entries.length; j < recs.length; j++) recs[j].node.remove();
      recs.length = 0;
      recs.push(...next);
    }

    return {
      update(tree) {
        patchChildren(container, records, flatten(tree ? [tree] : []));
      },
      destroy() {
        for (const destroy of destroyers) destroy();
        destroyers.clear();
        container.textContent = "";
        records.length = 0;
      },
    };
  }

  /** 元素树里第一个标题的文字：作为界面在状态记录与提示里的名字。 */
  function firstTitle(tree) {
    const stack = tree ? [tree] : [];
    while (stack.length) {
      const node = stack.shift();
      if (!node || typeof node !== "object") continue;
      if (node.t === "title") {
        const textOf = (n) => (n.t === "#text" ? n.v : (n.c || []).map(textOf).join(""));
        const value = textOf(node).trim();
        if (value) return value.slice(0, 80);
      }
      if (Array.isArray(node.c)) stack.push(...node.c);
    }
    return "";
  }

  /** 元素树里宿主没有实现的标签（按出现顺序去重）：它们只画成占位，要报告给用户与模型。 */
  function unknownTags(tree) {
    const out = [];
    const stack = tree ? [tree] : [];
    while (stack.length) {
      const node = stack.pop();
      if (!node || typeof node !== "object") continue;
      const tag = node.t;
      if (typeof tag === "string" && tag !== "#text" && tag !== "#frag" &&
        !Object.prototype.hasOwnProperty.call(FACTORIES, tag) && !out.includes(tag)) out.push(tag);
      if (Array.isArray(node.c)) for (let i = node.c.length - 1; i >= 0; i--) stack.push(node.c[i]);
    }
    return out;
  }

  return { mount, iconSvg, firstTitle, unknownTags, niceTicks, fmtNumber, components: Object.keys(FACTORIES) };
})();
