"use strict";

const { layoutDiagram } = require("./diagram-layout");

const palette = {
  blue: ["#eaf3ff", "#5088cf", "#174779"],
  green: ["#e2f7ef", "#39a689", "#155b4c"],
  amber: ["#fff4db", "#d99b36", "#794908"],
  red: ["#ffebea", "#d76b67", "#952f37"],
  violet: ["#f1edff", "#9276d4", "#543e89"],
  gray: ["#f0f3f6", "#91a0b2", "#38485f"],
};
const xml = value => String(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;")
  .replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("\n", "&#10;");
const round = n => Math.round(n * 10) / 10;

function text(lines, x, y, size, color) {
  return `<text fill="${color}" font-size="${size}" text-anchor="middle" font-weight="${size === 15 ? 550 : 500}">` +
    lines.map((s, i) => `<tspan x="${round(x)}" y="${round(y + (i - (lines.length - 1) / 2) * (size + 6) + size * 0.35)}">${xml(s)}</tspan>`).join("") + "</text>";
}

function svgNode(n) {
  const [fill, stroke, ink] = palette[n.color];
  const a = n.width / 2, b = n.height / 2;
  let shape;
  if (n.shape === "decision") {
    shape = `<path d="M0 ${-b} L${a} 0 0 ${b} ${-a} 0Z"/>`;
  } else if (n.shape === "database") {
    shape = `<path d="M${-a} ${10-b} a${a} 10 0 0 1 ${2*a} 0 V${b-10} a${a} 10 0 0 1 ${-2*a} 0Z"/>` +
      `<path fill="none" d="M${-a} ${10-b} a${a} 10 0 0 0 ${2*a} 0"/>`;
  } else {
    const radius = n.shape === "terminal" ? b : n.shape === "group" ? 3 : 10;
    shape = `<rect x="${-a}" y="${-b}" width="${n.width}" height="${n.height}" rx="${radius}"/>`;
  }
  return `<g transform="translate(${round(n.x)} ${round(n.y)})"><g stroke-width="1.5" stroke="${stroke}" fill="${fill}">${shape}</g>` +
    text(n.lines, 0, n.shape === "database" ? 6 : 0, 15, ink) + "</g>";
}

function diagramSvg({ width, height, nodes, edges, sequence }, title) {
  const lifelines = sequence ? nodes.map(n => `<path d="M${n.x} ${n.y} V${height - 18}" stroke="#98aabc" stroke-dasharray="5 5"/>`).join("") : "";
  const links = edges.map(e => `<polyline fill="none" stroke="#75869f" stroke-width="1.7" stroke-linejoin="round" ` +
    `${e.dashed ? 'stroke-dasharray="6 4" ' : ''}marker-end="url(#arrow)" points="${e.points.map(p => `${round(p.x)},${round(p.y)}`).join(" ")}"/>`).join("");
  const labels = edges.filter(e => e.label).map(e =>
    `<rect x="${round(e.x - e.width / 2)}" y="${round(e.y - e.height / 2)}" width="${e.width}" height="${e.height}" rx="6" fill="#f4f6fa"/>` +
    text(e.lines, e.x, e.y, 13, "#40516a")).join("");
  return `<svg xmlns="http://www.w3.org/2000/svg" role="img" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" ` +
    `font-family="Segoe UI, Microsoft YaHei, PingFang SC, sans-serif"><title>${xml(title)}</title>` +
    '<defs><marker id="arrow" orient="auto" refX="9" refY="5" markerWidth="6" markerHeight="6" viewBox="0 0 10 10">' +
    '<path d="M0 0 L10 5 0 10 2 5Z" fill="#75869f"/></marker></defs>' +
    lifelines + links + labels + nodes.map(svgNode).join("") + "</svg>";
}

// True vertices and connected edges, not an embedded screenshot. Sequence
// messages attach to the participants' vertical lifelines at a fixed time.
function drawio({ width, height, nodes, edges, sequence }, title) {
  const keys = new Map(nodes.map(n => [n.id, n.key]));
  const cells = ['<mxCell id="0"/>', '<mxCell id="1" parent="0"/>'];
  const point = (p, as) => `<mxPoint x="${round(p.x)}" y="${round(p.y)}"${as ? ` as="${as}"` : ""}/>`;
  for (const n of nodes) {
    const [fill, stroke, ink] = palette[n.color];
    const shape = { decision: "rhombus", database: "shape=cylinder3;boundedLbl=1;size=10", terminal: "rounded=1;arcSize=50", process: "rounded=1;arcSize=16", group: "rounded=0" }[n.shape];
    const style = `${shape};whiteSpace=wrap;html=0;fillColor=${fill};strokeColor=${stroke};fontColor=${ink};fontSize=15;strokeWidth=1.5;`;
    cells.push(`<mxCell id="${n.key}" parent="1" vertex="1" value="${xml(n.lines.join("\n"))}" style="${style}">` +
      `<mxGeometry x="${round(n.x - n.width / 2)}" y="${round(n.y - n.height / 2)}" width="${n.width}" height="${n.height}" as="geometry"/></mxCell>`);
    if (sequence) {
      const top = n.y + n.height / 2;
      cells.push(`<mxCell id="life-${n.key}" parent="1" vertex="1" style="shape=line;direction=south;dashed=1;strokeColor=#98aabc;">` +
        `<mxGeometry x="${n.x - 1}" y="${top}" width="2" height="${height - top - 18}" as="geometry"/></mxCell>`);
    }
  }
  const lifelineAnchor = (id, y) => {
    const node = nodes.find(n => n.id === id);
    const top = node.y + node.height / 2;
    return ((y - top) / (height - top - 18)).toFixed(5);
  };
  edges.forEach((e, i) => {
    const via = e.points.slice(1, -1);
    const prefix = sequence ? "life-" : "";
    const anchors = sequence ? `exitX=0.5;exitY=${lifelineAnchor(e.from, e.points[0].y)};exitPerimeter=0;` +
      `entryX=0.5;entryY=${lifelineAnchor(e.to, e.points.at(-1).y)};entryPerimeter=0;` : "";
    const style = `endArrow=block;endFill=1;html=0;rounded=1;strokeColor=#75869f;fontColor=#40516a;fontSize=13;` +
      `labelBackgroundColor=#f4f6fa;dashed=${e.dashed ? 1 : 0};${anchors}`;
    cells.push(`<mxCell id="e${i}" parent="1" edge="1" source="${prefix}${keys.get(e.from)}" target="${prefix}${keys.get(e.to)}" ` +
      `value="${xml(e.lines.join("\n"))}" style="${style}"><mxGeometry relative="1" as="geometry">` +
      (via.length ? `<Array as="points">${via.map(p => point(p)).join("")}</Array>` : "") +
      (sequence ? point({ x: 0, y: -e.height / 2 - 4 }, "offset") : "") + "</mxGeometry></mxCell>");
  });
  return `<mxfile host="PI Desktop"><diagram id="pi" name="${xml(title)}"><mxGraphModel page="0" pageWidth="${Math.ceil(width)}" pageHeight="${Math.ceil(height)}">` +
    `<root>${cells.join("")}</root></mxGraphModel></diagram></mxfile>`;
}

function exportDiagram(content, title, format) {
  const graph = layoutDiagram(content);
  return format === "svg" ? diagramSvg(graph, title) : drawio(graph, title);
}

module.exports = { diagramSvg, drawio, exportDiagram, xml };
