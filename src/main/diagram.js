"use strict";

const { diagramTool, shapes, colors, layouts } = require("./extensions/diagram-spec");
const { properties } = diagramTool.inputSchema;

function label(value, limit, name) {
  if (typeof value !== "string" || !value.trim() || value.length > limit || /[\x00-\x08\x0b\x0c\x0e-\x1f\ud800-\udfff\ufffe\uffff]/u.test(value)) {
    throw new Error(`${name} 必须是 1–${limit} 字符的纯文本`);
  }
  return value.trim().replace(/\r\n?/g, "\n");
}

function list(items, field) {
  const limit = properties[field].maxItems;
  if (!Array.isArray(items) || items.length > limit) throw new Error(`${field} 需要数组，最多 ${limit} 项`);
  return items;
}

// All labels are plain text. Never accept model-provided XML, styles, URLs or SVG paths.
function graphOf({ layout = "TB", nodes, edges = [] }) {
  if (!layouts.includes(layout)) throw new Error("layout 应为 TB、LR 或 sequence");
  const ids = new Set();
  nodes = list(nodes, "nodes").map(item => {
    const id = label(item?.id, 64, "节点 id");
    if (ids.has(id)) throw new Error(`重复节点 id：${id}`);
    ids.add(id);
    const { shape = "process", color } = item;
    if (!shapes.includes(shape) || (color !== undefined && !colors.includes(color))) throw new Error(`节点 ${id} 的 shape 或 color 无效`);
    return { id, label: label(item.label, 160, "节点名称"), shape, ...(color && { color }) };
  });
  if (!nodes.length) throw new Error("图中至少需要一个节点");
  edges = list(edges, "edges").map(item => {
    const from = label(item?.from, 64, "起点"), to = label(item?.to, 64, "终点");
    for (const id of [from, to]) if (!ids.has(id)) throw new Error(`连线引用了不存在的节点：${id}，请检查 nodes 和 edges`);
    if (item.dashed !== undefined && typeof item.dashed !== "boolean") throw new Error("dashed 应为布尔值");
    return { from, to, ...(item.label && { label: label(item.label, 80, "连线名称") }), ...(item.dashed === true && { dashed: true }) };
  });
  return { layout, nodes, edges };
}

function editGraph(current, patch) {
  const removed = new Set(list(patch.removeNodes ?? [], "removeNodes"));
  const nodes = new Map(current.nodes.map(n => [n.id, n]));
  for (const id of removed) if (!nodes.delete(id)) throw new Error(`没有节点 ${id}，请先 read`);
  const edited = new Set();
  for (const item of list(patch.nodes ?? [], "nodes")) {
    const id = label(item?.id, 64, "节点 id");
    if (edited.has(id) || removed.has(id)) throw new Error(`重复操作节点：${id}`);
    edited.add(id);
    nodes.set(id, { ...nodes.get(id), ...item });
  }
  return graphOf({
    layout: patch.layout ?? current.layout,
    nodes: [...nodes.values()],
    edges: patch.edges ?? current.edges.filter(e => !removed.has(e.from) && !removed.has(e.to)),
  });
}

function runDiagram(store, args, { toolCallId, sessionFile, cwd }) {
  const { action, id } = args;
  const title = action === "create" || args.title != null ? label(args.title, 120, "图解标题") : undefined;
  let result;
  if (action === "create") {
    if (id || args.removeNodes?.length) throw new Error("修改已有图解请使用 update");
    const content = JSON.stringify(graphOf(args), null, 2);
    result = store.create({ type: "diagram", title, content, sessionFile, cwd, toolCallId });
  } else if (action === "read" || action === "update") {
    result = store.read(id);
    const meta = result.artifact;
    if (meta.type !== "diagram" || meta.sessionFile !== sessionFile || (!sessionFile && meta.cwd !== cwd)) {
      throw new Error("请使用本会话中的图形 id");
    }
    if (action === "update") {
      const graph = editGraph(JSON.parse(result.content), args);
      const content = JSON.stringify(graph, null, 2);
      if (content === result.content && (!title || title === meta.title)) throw new Error("图解内容没有变化，请先 read 核对当前版本");
      result = store.rewrite({ id, title, content, toolCallId });
    }
  } else {
    throw new Error("draw_diagram 只支持 create、read、update");
  }
  const { artifact, version } = result;
  const details = { type: "diagram", action, id: artifact.id, title: artifact.title, version };
  return { details, ...(action === "read" && { graph: JSON.parse(result.content) }) };
}

module.exports = { graphOf, editGraph, runDiagram };
