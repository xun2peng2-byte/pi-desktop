"use strict";
/* global document, getComputedStyle, ResizeObserver */

const { diagramSvg, xml } = require("./diagram-render");
const { layoutDiagram } = require("./diagram-layout");

// Runs inside the existing sandbox. No model content is interpolated into JS.
function diagramControls() {
  const view = document.querySelector(".viewport");
  const svg = view.querySelector("svg");
  const { width, height } = svg.viewBox.baseVal;
  const [minus, fit, plus] = document.querySelectorAll("button");
  let scale = 1, drag;
  function resize(next, reset = false) {
    const x = (view.scrollLeft + view.clientWidth / 2) / (view.scrollWidth || 1);
    const y = (view.scrollTop + view.clientHeight / 2) / (view.scrollHeight || 1);
    scale = Math.max(0.02, Math.min(4, next));
    svg.style.width = `${width * scale}px`;
    svg.style.height = `${height * scale}px`;
    view.scrollLeft = reset ? 0 : view.scrollWidth * x - view.clientWidth / 2;
    view.scrollTop = reset ? 0 : view.scrollHeight * y - view.clientHeight / 2;
    fit.textContent = `${Math.round(scale * 100)}%`;
    plus.disabled = scale >= 4;
    minus.disabled = scale <= 0.02;
  }
  const available = () => Math.min(1, view.clientWidth / width, parseFloat(getComputedStyle(view).maxHeight) / height);
  minus.onclick = () => resize(scale / 1.25);
  plus.onclick = () => resize(scale * 1.25);
  fit.onclick = () => resize(available(), true);
  let lastWidth;
  new ResizeObserver(() => {
    const w = view.getBoundingClientRect().width;
    if (lastWidth === w || !w) return;
    lastWidth = w;
    resize(Math.max(0.7, available()), true);
  }).observe(view);
  view.onpointerdown = e => {
    if (e.button !== 0 || e.pointerType === "touch") return;
    view.setPointerCapture(e.pointerId);
    drag = { x: e.clientX + view.scrollLeft, y: e.clientY + view.scrollTop };
  };
  view.onpointermove = e => {
    if (drag) view.scrollTo(drag.x - e.clientX, drag.y - e.clientY);
  };
  view.onlostpointercapture = () => { drag = null; };
}

function diagramPage(content, title, inline) {
  const graph = layoutDiagram(content);
  const svg = diagramSvg(graph, title);
  return `<!doctype html><html><head><title>${xml(title)}</title><style>
    :root{color-scheme:light dark;--surface:light-dark(#fff,#202329);--ink:light-dark(#202b3d,#eff3fc)}
    html.pi-inline{overflow-y:hidden}
    body{font:14px system-ui;margin:0;background:var(--surface);color:var(--ink)}
    section{color:var(--pi-fg,var(--ink));background:var(--pi-bg,var(--surface));border:1px solid var(--pi-line,#8f9cb446);border-radius:12px;overflow:hidden}
    header{display:flex;align-items:center;gap:3px;padding:9px 11px 8px 16px;border-bottom:1px solid var(--pi-line,#8f9cb436)}
    strong{flex:1;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;margin-right:6px}
    button{font:18px/1 system-ui;color:inherit;height:28px;min-width:28px;background:none;border:none;border-radius:6px;cursor:pointer}
    button:nth-of-type(2){font-size:12px;font-variant-numeric:tabular-nums;width:60px}
    button:hover{background:#8f9cb422}button:disabled{opacity:.35;cursor:default}
    .viewport{overflow:auto;scrollbar-width:thin;max-height:${inline ? "520px" : "calc(100vh - 52px)"};user-select:none;cursor:grab;
      background:radial-gradient(circle,#8f9cb42b .8px,transparent 1px) 0 0/18px 18px}
    .viewport:active{cursor:grabbing}
    .viewport svg{display:block;max-width:none!important;margin:auto;height:auto;width:min(100%,${graph.width}px)}
    @media(prefers-color-scheme:dark){.viewport svg{filter:invert(.9) hue-rotate(180deg) saturate(1.45)}}
  </style></head><body><section><header><strong title="${xml(title)}">${xml(title)}</strong>
    <button aria-label="缩小" title="缩小">−</button><button aria-label="适应画布" title="适应画布">适应</button><button aria-label="放大" title="放大">+</button>
    </header><div class="viewport" tabindex="0" aria-label="图解，可拖动或滚动查看">${svg}</div></section>
    <script>(${diagramControls.toString()})();</script></body></html>`;
}

module.exports = { diagramPage };
