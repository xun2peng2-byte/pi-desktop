"use strict";

// Pi 和 Codex 共用同一个模型工具。布局、样式和文件路径由桌面端决定。
const shapes = ["process", "decision", "terminal", "database", "group"];
const colors = ["blue", "green", "amber", "red", "violet", "gray"];
const layouts = ["TB", "LR", "sequence"];
const nodeId = { type: "string", minLength: 1, maxLength: 64 };
const node = {
  type: "object", additionalProperties: false, required: ["id", "label"],
  properties: {
    id: nodeId,
    label: { type: "string", minLength: 1, maxLength: 160 },
    shape: { type: "string", enum: shapes },
    color: { type: "string", enum: colors },
  },
};
const edge = {
  type: "object", additionalProperties: false, required: ["from", "to"],
  properties: {
    from: nodeId, to: nodeId, label: { type: "string", maxLength: 80 }, dashed: { type: "boolean" },
  },
};
const diagramTool = {
  name: "draw_diagram",
  description: "Draw or revise an editable draw.io diagram inline in this conversation. Use automatically for flowcharts, system architecture, mind maps, ER/dependency graphs and sequence diagrams. Supply short labels in the user's language and stable node IDs. The desktop lays out and renders the graph. No XML, coordinates, image generator, file writes or setup needed.",
  inputSchema: {
    type: "object", additionalProperties: false, required: ["action"],
    properties: {
      action: { type: "string", enum: ["create", "read", "update"], description: "create needs title, nodes and edges. For follow-up changes reuse id with update. If uncertain read first." },
      id: { type: "string", description: "Diagram ID returned by create, required for read/update." },
      title: { type: "string", maxLength: 120 },
      layout: { type: "string", enum: layouts, description: "TB top down (default), LR left to right, sequence for messages in chronological edge order." },
      nodes: { type: "array", items: node, maxItems: 60, description: "On update add or edit only the listed nodes by ID. Each has id and label. Preserve existing IDs." },
      edges: { type: "array", items: edge, maxItems: 100, description: "Directed from → to. On update omit to keep connections, or supply the complete replacement list." },
      removeNodes: { type: "array", items: nodeId, maxItems: 60, description: "On update remove these nodes and their incident edges." },
    },
  },
};
const diagramGuidance = "用户要求画流程图、系统架构图、思维导图、关系图、时序图或用图展示流程时，直接调用 draw_diagram，按上下文组织节点和连线，无需询问开关、格式或安装工具。后续改图沿用原图 id，必要时先 read，调整连线时传完整 edges。图已在会话中展示，简短概括即可。仅询问原理、要求纯文字或明确指定源码时尊重原要求。数值图表与插画另选对应工具。";

module.exports = { diagramTool, diagramGuidance, shapes, colors, layouts };
