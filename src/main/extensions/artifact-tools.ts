import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";

type ArtifactSummary = {
  id: string;
  title: string;
  type: string;
  typeLabel: string;
  version: number;
  pending?: Array<{ key: string; intent: string }>;
};

type BridgeResult = {
  ok: boolean;
  details?: { type: "diagram"; action: string; id: string; title: string; version: number };
  graph?: unknown;
  error?: string;
  action?: string;
  version?: number;
  content?: string;
  truncated?: boolean;
  artifact?: ArtifactSummary;
  edits?: Array<{ id: string; title: string; version: number; typeLabel: string }>;
};

function requireText(value: unknown, name: string): string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`该 action 需要参数 ${name}`);
  return value;
}

async function callBridge(body: Record<string, unknown>, signal?: AbortSignal): Promise<BridgeResult> {
  const bridge = process.env.PI_DESKTOP_ARTIFACT_BRIDGE;
  const token = process.env.PI_DESKTOP_ARTIFACT_TOKEN;
  if (!bridge || !token) throw new Error("pi-desktop Artifact 服务尚未就绪，请重启应用后重试");
  const response = await fetch(`${bridge}/artifact`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
  const result = await response.json() as BridgeResult;
  if (!response.ok || !result.ok) throw new Error(result.error || `Artifact 服务请求失败（HTTP ${response.status}）`);
  return result;
}

function pendingText(artifact: ArtifactSummary): string {
  const pending = artifact.pending || [];
  if (!pending.length) return "";
  return `\n待写章节（按顺序逐节 action=fill，每次一节）：\n${pending.map((item) => `- ${item.key}：${item.intent}`).join("\n")}`;
}

export default function artifactToolsExtension(pi: ExtensionAPI) {
  const { diagramTool, diagramGuidance } = require("./diagram-spec.js");
  pi.registerTool({
    name: diagramTool.name,
    ...require("./tool-policy.js").toolPolicy("artifact"),
    label: "绘制图解",
    description: diagramTool.description,
    promptSnippet: "Draw and edit flowcharts, architecture, sequence and relationship diagrams inline in Intelligent UI",
    promptGuidelines: [diagramGuidance],
    parameters: diagramTool.inputSchema,
    async execute(toolCallId, args, signal, _onUpdate, ctx) {
      const { details, graph } = await callBridge({
        action: diagramTool.name, args, toolCallId, cwd: ctx.cwd, sessionFile: ctx.sessionManager.getSessionFile() || "",
      }, signal);
      if (!details) throw new Error("没有收到图解结果");
      const text = graph ? JSON.stringify(graph) : "已显示在会话中，可以继续用相同的 id 修改或导出 draw.io 文件。";
      return { content: [{ type: "text", text: `「${details.title}」(id: ${details.id}, v${details.version}) ${text}` }], details };
    },
  });

  pi.registerTool({
    name: "artifact",
    ...require("./tool-policy.js").toolPolicy("artifact"),
    label: "Artifact",
    description:
      "Create and edit an Artifact: a standalone deliverable or a free-form HTML/SVG interactive answer. HTML apps and SVG visuals " +
      "appear automatically, directly inside the conversation, with progressive layout previews and working controls after saving; no Open button or user click is needed. " +
      "Markdown documents open in an editable panel beside the chat. Every change becomes a new version. Artifacts are stored by the desktop app, not in the project.",
    promptSnippet: "Free-form HTML/SVG UI (games, animation, custom drawings) inline in chat, and standalone editable documents; component-based Intelligent UI uses a ```dil block instead",
    promptGuidelines: [
      "Use Intelligent UI proactively when interaction helps answer the question. It has two coexisting forms: calculators, comparisons, configurators, forms, dashboards and data charts are written as a ```dil block in the reply text (no tool call; see the Intelligent UI / DIL section of the system prompt). Use artifact action=create type=html only when the UI needs free-form HTML/CSS/JS that DIL components cannot express: small games, animation, canvas drawing or custom visualizations; use draw_diagram for structured diagrams and type=svg for free-form vector artwork. Both run directly in the conversation, not in a separate side panel. Do not just paste HTML code or describe controls the user cannot use. Plain questions still deserve plain text; do not force every answer into a UI.",
      "Choose the response format by the user's task: normal explanations, workflow descriptions and long text answers stay in chat. Use ```dil for component-based Intelligent UI, type=html for free-form interactive pages, draw_diagram for structured diagrams, and type=svg for custom illustrations; never use type=document for an interactive answer. HTML/SVG appear automatically in the conversation without an Open button, extra user click or confirmation.",
      "Keep interactive answers compact, responsive and accessible: labelled native inputs, keyboard-operable buttons, validation and live results. Match the user's language. Put CSS and body markup before the final script so the layout can appear progressively; the preview is read-only until the full artifact is saved. Avoid fixed page heights and body min-height:100vh. Local calculations and controls need no extra model request. Never invent real-time data or imply that a button can access host files, databases or execute agent tools: the sandbox has no such access.",
      "Inline UI is part of the answer, not a website in a card: use a transparent page, zero body padding and full available width; do not add an outer border, shadow, centered max-width container, repeated app title bar or project/version badges. Individual charts, fields and purposeful panels may still have structure. Prefer the host CSS variables --pi-fg, --pi-bg, --pi-muted, --pi-line, --pi-soft and --pi-accent (with standalone fallbacks) and inherit the body font. Keep explanatory prose as ordinary chat text around the UI.",
      "Use type=document only for a standalone deliverable the user wants to edit, export or reuse outside the chat, such as a report, plan, proposal, guide or spec. Do not create a document just because an answer is long, or as a substitute for an inline explanation or Intelligent UI. Do not use artifact for changes to project files (use edit/write) or files the user asked for inside the project.",
      "When a standalone document is needed, documents are written outline first. The FIRST call of the turn, before any research, file reading or thinking it through, is artifact action=create type=document with the title and an outline: one item per section whose intent says what the section will hold or what you will look up for it. The panel opens on the user's screen immediately, showing the plan.",
      "Then fill the document ONE section per call, in reading order: action=fill with the section key and content = \"## <heading>\\n\\n<body>\". Research or read what a section needs right before filling it, and write one short chat line about what you are working on between calls. Never write a whole multi-section document in one call. A short note (a few paragraphs) may be created whole with content instead of an outline.",
      "Document style: the first sentence of the document and of each section states its point; specifics over adjectives (numbers with units, names, dates); short paragraphs; tables for items compared on several attributes; no intro, recap or 'key takeaways' sections; write in the user's language.",
      "type=html must be one complete self-contained file with inline CSS and JS. External scripts and stylesheets may only come from https://cdnjs.cloudflare.com, https://cdn.jsdelivr.net or https://unpkg.com; all other network requests (fetch, XHR, external images) are blocked, and localStorage, sessionStorage and cookies are unavailable in the sandbox, so keep state in memory and inline images as data URIs or SVG. Support light and dark mode with prefers-color-scheme.",
      "To change an existing artifact reuse its id, never create a duplicate: action=update replaces old_str (exactly one match in the latest version) with new_str; action=rewrite replaces the whole content. The user may edit artifacts directly and their edits win: when told the user edited an artifact, or when unsure of its current text, call action=read first and keep the user's changes.",
      "After creating or finishing HTML/SVG, reply in one or two sentences that the user can use it directly above; never tell them to click Open or open a panel to use Intelligent UI. For documents, say what it is and that the user can edit it or ask for changes. Do not paste artifact content into the chat.",
    ],
    parameters: Type.Object({
      action: StringEnum(["create", "fill", "update", "rewrite", "read"] as const, {
        description: "create a new artifact, fill one outlined section of a document, update part of one, rewrite one entirely, or read its latest content",
      }),
      id: Type.Optional(Type.String({ description: "Artifact id returned by create (required for fill, update, rewrite and read)" })),
      section: Type.Optional(Type.String({ description: "Section key from the outline to fill (action=fill), e.g. s1" })),
      title: Type.Optional(Type.String({ maxLength: 120, description: "Short human-readable title (required for create; optional rename on update/rewrite)" })),
      type: Type.Optional(StringEnum(["document", "html", "svg"] as const, { description: "Required for create: html = interactive UI automatically inline in chat; svg = free-form vector illustration inline; document = standalone editable document in a separate panel (not an interactive answer)" })),
      outline: Type.Optional(Type.Array(Type.Object({
        key: Type.Optional(Type.String({ description: "Short section key, defaults to s1, s2…" })),
        intent: Type.String({ description: "What this section will hold, or what you will look up for it, e.g. \"Risks: what could slip and the fallback\"" }),
      }, { additionalProperties: false }), { description: "Document outline for create: one item per section, filled later with action=fill" })),
      lead: Type.Optional(Type.String({ description: "Optional opening sentence under the document title (create with outline)" })),
      old_str: Type.Optional(Type.String({ description: "Exact text to replace; must occur exactly once in the latest version (update)" })),
      new_str: Type.Optional(Type.String({ description: "Replacement text (update); may be empty to delete old_str" })),
      content: Type.Optional(Type.String({ description: "Full content (create without outline, rewrite) or the section's Markdown starting with its ## heading (fill)" })),
    }, { additionalProperties: false }),
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      const body: Record<string, unknown> = { action: params.action, toolCallId };
      if (params.action === "create") {
        body.title = requireText(params.title, "title");
        body.type = requireText(params.type, "type");
        const outline = Array.isArray(params.outline) ? params.outline : [];
        if (outline.length && params.type !== "document") throw new Error("outline 只用于 type=document");
        if (outline.length) {
          body.outline = outline;
          if (params.lead) body.lead = params.lead;
        } else {
          body.content = requireText(params.content, "content（或文档的 outline）");
        }
        body.cwd = ctx.cwd;
        body.sessionFile = ctx.sessionManager.getSessionFile() || "";
      } else {
        body.id = requireText(params.id, "id");
        if (params.title) body.title = params.title;
        if (params.action === "fill") {
          body.section = requireText(params.section, "section");
          body.content = requireText(params.content, "content");
        } else if (params.action === "update") {
          body.old_str = requireText(params.old_str, "old_str");
          body.new_str = typeof params.new_str === "string" ? params.new_str : "";
        } else if (params.action === "rewrite") {
          body.content = requireText(params.content, "content");
        }
      }
      if (params.action !== "read") onUpdate?.({ content: [{ type: "text", text: "正在保存 Artifact…" }], details: { running: true } });
      const result = await callBridge(body, signal);
      const artifact = result.artifact as ArtifactSummary;
      const details = {
        id: artifact.id, title: artifact.title, type: artifact.type, version: result.version, action: params.action,
        section: params.action === "fill" ? params.section : undefined,
        pending: (artifact.pending || []).length,
      };
      const head = `「${artifact.title}」（id: ${artifact.id}，${artifact.typeLabel}，版本 v${result.version}）`;
      if (params.action === "read") {
        const note = result.truncated ? "\n\n[内容过长，已截断；请用 update 精确修改]" : "";
        return { content: [{ type: "text", text: `Artifact${head}最新内容：\n\n${result.content || ""}${note}` }], details };
      }
      if (params.action === "create" && (artifact.pending || []).length) {
        return {
          content: [{ type: "text", text: `文档大纲已创建并在用户屏幕上打开：${head}。${pendingText(artifact)}` }],
          details,
        };
      }
      const verb = params.action === "create" ? "已创建" : params.action === "fill" ? `已写入 ${params.section}` : "已更新";
      const rest = pendingText(artifact) || (artifact.type === "markdown" && params.action === "fill" ? "\n所有章节都已写完。" : "");
      const inline = artifact.type === "html" || artifact.type === "svg" ? "\n已自动内嵌显示在会话中，可直接使用，无需点击「打开」。" : "";
      return {
        content: [{ type: "text", text: `Artifact ${verb}：${head}。${inline}${rest}` }],
        details,
      };
    },
  });

  // 新一轮开始前：用户在面板里直接改过本会话的 Artifact 时提醒模型——先读再改，保留用户的改动。
  // 以隐藏的上下文消息注入（不改系统提示词，不破坏提示词缓存，聊天里也不显示）。
  pi.on("before_agent_start", async (_event, ctx) => {
    let edits: BridgeResult["edits"] = [];
    try {
      const sessionFile = ctx.sessionManager.getSessionFile();
      if (!sessionFile || !process.env.PI_DESKTOP_ARTIFACT_BRIDGE) return;
      edits = (await callBridge({ action: "user-edits", sessionFile })).edits || [];
    } catch {
      return;
    }
    if (!edits.length) return;
    const list = edits.map((item) => `「${item.title}」（id: ${item.id}，${item.typeLabel}，现为 v${item.version}）`).join("、");
    return {
      message: {
        customType: "pi-desktop-artifact-edits",
        content: `用户在上一轮之后直接编辑了这些 Artifact：${list}。修改它们之前先用对应工具（图解用 draw_diagram，其余用 artifact）action=read 查看最新内容，保留用户的改动。`,
        display: false,
      },
    };
  });
}
