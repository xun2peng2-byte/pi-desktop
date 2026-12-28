"use strict";

const { graphOf } = require("./diagram");

function textWidth(text, size) {
  return Math.ceil(Array.from(text).reduce((w, ch) => w + size * (/[^\x00-\x7f]|[MW@%]/.test(ch) ? 1 : 0.62), 0));
}

function measure(text, size, limit) {
  const lines = [];
  for (const part of text.split("\n")) {
    let line = "", width = 0;
    for (const ch of part) {
      const advance = textWidth(ch, size);
      if (width + advance > limit) {
        lines.push(line);
        line = "";
        width = 0;
      }
      line += ch;
      width += advance;
    }
    lines.push(line);
  }
  return { lines, width: Math.max(...lines.map(s => textWidth(s, size))), height: (size + 6) * lines.length };
}

function nodeBox(node, index) {
  const { lines, width, height } = measure(node.label, 15, 190);
  const decision = node.shape === "decision";
  const color = node.color || ({ decision: "amber", database: "violet", terminal: "green", group: "gray" }[node.shape] || "blue");
  return {
    ...node, key: "n" + index, color, lines,
    width: decision ? Math.max(144, (width + 14) * 2) : Math.max(118, width + 40),
    height: decision ? (height + 20) * 2 : height + (node.shape === "database" ? 46 : 30),
  };
}

function edgeBox(edge) {
  const label = edge.label && measure(edge.label, 13, 144);
  return { ...edge, labelpos: "c", lines: label?.lines || [], width: label ? label.width + 18 : 0, height: label ? label.height + 4 : 0 };
}

// Dagre returns intersections with the bounding box, including its empty
// corners. Move the arrowhead onto the outline of the rendered shape.
function clip(node, point) {
  const dx = point.x - node.x, dy = point.y - node.y;
  const a = node.width / 2, b = node.height / 2;
  if (node.shape === "decision") {
    const ratio = Math.abs(dx) / a + Math.abs(dy) / b;
    if (!ratio) return;
    point.x = node.x + dx / ratio;
    point.y = node.y + dy / ratio;
    return;
  }
  const radius = node.shape === "terminal" ? Math.min(a, b) : node.shape === "group" ? 3 : 10;
  const rx = node.shape === "database" ? a : radius;
  const x = Math.abs(dx) - (a - rx), y = Math.abs(dy) - (b - radius);
  if (x <= 0 || y <= 0) return;
  const length = Math.hypot(x / rx, y / radius);
  point.x = node.x + Math.sign(dx) * (a - rx + x / length);
  point.y = node.y + Math.sign(dy) * (b - radius + y / length);
}

function graphLayout(layout, nodes, edges, byId) {
  const dagre = require("@dagrejs/dagre");
  const g = new dagre.graphlib.Graph({ multigraph: true });
  g.setGraph({ rankdir: layout, nodesep: 40, edgesep: 26, ranksep: 50, marginx: 24, marginy: 24, ranker: "longest-path" });
  // Never use user-defined IDs as graphlib keys or DOM IDs.
  for (const n of nodes) g.setNode(n.key, n);
  edges.forEach((e, i) => g.setEdge(byId.get(e.from).key, byId.get(e.to).key, e, String(i)));
  dagre.layout(g);
  for (const e of edges) {
    if (e.from === e.to) {
      const n = byId.get(e.from);
      const vertical = layout === "TB";
      const offset = vertical ? n.width / 2 : n.height / 2;
      const side = vertical ? e.x + e.width / 2 : e.y + e.height / 2;
      const center = vertical ? n.y : n.x;
      const spread = Math.min(14, (vertical ? n.height : n.width) / 4);
      const point = (a, b) => vertical ? { x: a, y: b } : { x: b, y: a };
      const start = (vertical ? n.x : n.y) + offset;
      const bend = Number.isFinite(side) ? side : start + 22;
      e.points = [point(start, center - spread), point(bend, center - spread),
        point(bend, center + spread), point(start, center + spread)];
      if (vertical) e.y = Math.max(12 + e.height / 2, center - spread - e.height / 2 - 3);
      else e.x = center + spread + e.width / 2 + 3;
    }
    clip(byId.get(e.from), e.points[0]);
    clip(byId.get(e.to), e.points.at(-1));
  }
  const width = Math.max(g.graph().width, ...edges.map(e => (e.x || 0) + e.width / 2 + 20));
  const height = Math.max(g.graph().height, ...edges.map(e => (e.y || 0) + e.height / 2 + 20));
  return { nodes, edges, width, height };
}

function sequenceLayout(nodes, edges, byId) {
  const span = Math.max(170, ...nodes.map(n => n.width + 32), ...edges.map(e => e.width + 24));
  const row = Math.max(...nodes.map(n => n.height));
  nodes.forEach((n, i) => {
    n.x = 20 + span * (i + 0.5);
    n.y = 20 + row / 2;
  });
  let y = row + 40;
  const loop = edges.some(e => e.from === e.to);
  for (const e of edges) {
    const from = byId.get(e.from).x, to = byId.get(e.to).x;
    y += e.height + 16;
    e.x = from === to ? from + e.width / 2 + 5 : (from + to) / 2;
    e.y = y - e.height / 2 - 4;
    e.points = from === to
      ? [{ x: from, y }, { x: from + 44, y }, { x: from + 44, y: y + 22 }, { x: from, y: y + 22 }]
      : [{ x: from, y }, { x: to, y }];
    y += from === to ? 44 : 22;
  }
  return { nodes, edges, width: nodes.length * span + 40 + (loop ? span / 2 : 0), height: y + 28, sequence: true };
}

function layoutDiagram(content) {
  const graph = graphOf(JSON.parse(content));
  const nodes = graph.nodes.map(nodeBox);
  const byId = new Map(nodes.map(n => [n.id, n]));
  const edges = graph.edges.map(edgeBox);
  return graph.layout === "sequence" ? sequenceLayout(nodes, edges, byId) : graphLayout(graph.layout, nodes, edges, byId);
}

module.exports = { layoutDiagram };
