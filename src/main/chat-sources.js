"use strict";

// 后端/渲染共用的来源提取与登记器：
// 只接受真实工具结果或显式结构化 sources，生成稳定的 sourceId（按内容哈希确定性生成，
// 刷新历史后仍与流式期间一致），并拒绝非安全协议链接（如 javascript:/data:）。

(function initChatSourcesCore(root, factory) {
  const api = factory();
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  if (root) root.PiChatSourcesCore = api;
})(globalThis, function createChatSourcesCore() {
  const MAX_SOURCES_PER_TOOL = 12;
  const MAX_SNIPPET_CHARS = 180;
  const URL_RE = /https?:\/\/[^\s<>"'`)\]}，。！？；：、（）【】「」《》“”‘’]+/gi;
  const PI_LINK_RE = /pi:\/\/(?:db|git|ssh|terminal)\/[^\s<>"'`)\]}]+/gi;

  function fnv1aHex(input) {
    let hash = 0x811c9dc5;
    const text = String(input || "");
    for (let i = 0; i < text.length; i++) {
      hash ^= text.charCodeAt(i);
      hash = Math.imul(hash, 0x01000193);
    }
    return (hash >>> 0).toString(16).padStart(8, "0");
  }

  function safeHref(raw) {
    const value = String(raw || "").trim();
    if (!value) return "";
    if (/^pi:\/\/(?:db|git|ssh|terminal)(?:\/|\?|$)/i.test(value)) return value;
    try {
      const parsed = new URL(value);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") return parsed.href;
    } catch {
      return "";
    }
    return "";
  }

  function domainOf(url) {
    try {
      return new URL(url).hostname.replace(/^www\./i, "");
    } catch {
      return "";
    }
  }

  function basenameOf(filePath) {
    const norm = String(filePath || "").replace(/[\\/]+$/, "");
    const parts = norm.split(/[\\/]/);
    return parts[parts.length - 1] || norm;
  }

  function clipText(value, limit = MAX_SNIPPET_CHARS) {
    const clean = String(value || "").replace(/\s+/g, " ").trim();
    if (clean.length <= limit) return clean;
    return clean.slice(0, limit - 1) + "…";
  }

  function stableSourceId(kind, target) {
    return `src_${fnv1aHex(`${kind}|${String(target || "").trim()}`)}`;
  }

  function normalizeSourceEntry(entry, fallbackMeta = {}) {
    if (!entry || typeof entry !== "object") return null;
    const rawKind = String(entry.kind || fallbackMeta.kind || "").trim().toLowerCase();
    const rawUrl = typeof entry.url === "string" ? entry.url.trim() : "";
    const rawPath = typeof entry.path === "string" ? entry.path.trim() : "";
    const href = safeHref(rawUrl);

    if (rawUrl && !href) return null; // 非法协议（如 javascript:）一律拒绝

    let kind = rawKind;
    let target = "";
    let domain = "";
    let title = typeof entry.title === "string" ? entry.title.trim() : "";

    if (href && /^pi:\/\//i.test(href)) {
      kind = kind || "record";
      target = href;
      const mod = href.slice(5).split(/[/?]/)[0] || "record";
      domain = `pi://${mod}`;
      title = title || `内部记录 (${mod})`;
    } else if (href) {
      kind = kind || "web";
      target = href;
      domain = domainOf(href);
      title = title || domain || href;
    } else if (rawPath) {
      kind = kind || "file";
      target = rawPath;
      domain = "本地文件";
      title = title || basenameOf(rawPath);
    } else {
      return null;
    }

    const explicitId = typeof entry.sourceId === "string" && /^[A-Za-z0-9_-]{3,48}$/.test(entry.sourceId.trim())
      ? entry.sourceId.trim()
      : "";
    const sourceId = explicitId || stableSourceId(kind, target);
    const snippet = clipText(entry.snippet || entry.description || fallbackMeta.snippet || "");
    const line = Number.isInteger(entry.line) && entry.line > 0 ? entry.line : null;

    return {
      sourceId,
      kind,
      title: clipText(title, 96),
      domain: clipText(domain, 64),
      url: href || "",
      path: rawPath || "",
      line,
      snippet,
      toolName: String(entry.toolName || fallbackMeta.toolName || ""),
      toolCallId: String(entry.toolCallId || fallbackMeta.toolCallId || ""),
    };
  }

  function textFromToolResult(result) {
    if (!result) return "";
    if (typeof result === "string") return result;
    if (typeof result.output === "string") return result.output;
    if (Array.isArray(result.content)) {
      return result.content
        .filter((part) => part && part.type === "text" && typeof part.text === "string")
        .map((part) => part.text)
        .join("\n");
    }
    return "";
  }

  /**
   * 从单次真实工具调用及其结果提取已验证来源。
   * 不猜测未在工具参数或工具结果中出现的外部网址或路径。
   */
  function extractSourcesFromTool({ toolName = "", toolCallId = "", args = {}, result = null, details = null, output = "" } = {}) {
    const out = [];
    const seen = new Set();
    const push = (candidate) => {
      if (out.length >= MAX_SOURCES_PER_TOOL) return;
      const normalized = normalizeSourceEntry(candidate, { toolName, toolCallId });
      if (!normalized || seen.has(normalized.sourceId)) return;
      seen.add(normalized.sourceId);
      out.push(normalized);
    };

    const meta = details || (result && result.details) || null;
    const text = output || textFromToolResult(result);

    // 1. 工具显式返回的结构化 sources 优先
    if (meta && Array.isArray(meta.sources)) {
      for (const item of meta.sources) push(item);
    }

    // 2. 工具参数里的真实文件路径（read / edit / write / grep / glob / find）
    const argObj = args && typeof args === "object" ? args : {};
    const filePath = argObj.path || argObj.file_path || argObj.filePath;
    if (typeof filePath === "string" && filePath.trim() && !/^[a-z]+:\/\//i.test(filePath.trim())) {
      const startLine = Number.isInteger(argObj.offset) ? argObj.offset
        : Number.isInteger(argObj.start_line) ? argObj.start_line
          : Number.isInteger(argObj.line) ? argObj.line : null;
      push({
        kind: "file",
        path: filePath.trim(),
        line: startLine,
        title: startLine ? `${basenameOf(filePath.trim())}:${startLine}` : basenameOf(filePath.trim()),
        snippet: filePath.trim(),
      });
    }

    // 3. 数据库工具：登记可打开的内部记录入口（pi://db/...）
    if (/^db_|database/i.test(toolName) && (argObj.source || argObj.sourceId)) {
      const source = String(argObj.source || argObj.sourceId).trim();
      const scope = String(argObj.database || argObj.db || argObj.schema || "").trim();
      const table = String(argObj.table || "").trim();
      const params = new URLSearchParams();
      params.set("source", source);
      if (scope) params.set("scope", scope);
      if (table) params.set("table", table);
      const url = table
        ? `pi://db/table?${params.toString()}`
        : `pi://db/source?${params.toString()}`;
      push({
        kind: "record",
        url,
        title: table ? `数据表 ${table}` : `数据源 ${source}`,
        domain: "数据库",
        snippet: [source, scope, table].filter(Boolean).join(" / "),
      });
    }

    // 4. SSH 工具：登记可打开的连接目录入口（pi://ssh/...）
    if (/^ssh_/i.test(toolName) && (argObj.connection || argObj.id || argObj.host)) {
      const connection = String(argObj.connection || argObj.id || argObj.host).trim();
      const remotePath = String(argObj.path || argObj.cwd || "").trim();
      const params = new URLSearchParams();
      params.set("connection", connection);
      if (remotePath) params.set("path", remotePath);
      push({
        kind: "record",
        url: `pi://ssh/connection?${params.toString()}`,
        title: remotePath ? `SSH ${connection}:${remotePath}` : `SSH ${connection}`,
        domain: "SSH",
        snippet: remotePath || connection,
      });
    }

    // 5. 工具参数或结果中出现的明确 URL 与 pi:// 内部链接
    const urlPool = [
      typeof argObj.url === "string" ? argObj.url : "",
      text.slice(0, 16000),
    ].filter(Boolean).join("\n");

    const piMatches = urlPool.match(PI_LINK_RE) || [];
    for (const raw of piMatches) {
      const cleaned = raw.replace(/[.,;!?]+$/, "");
      push({ kind: "record", url: cleaned });
    }

    const webMatches = urlPool.match(URL_RE) || [];
    for (const raw of webMatches) {
      const cleaned = raw.replace(/[.,;!?]+$/, "");
      push({ kind: "web", url: cleaned });
    }

    // 6. Git 提交记录（如 git log / git show 输出里的 commit <40-hex>）
    if (toolName === "bash" && typeof argObj.command === "string" && /\bgit\b/.test(argObj.command) && text) {
      const commitMatches = text.match(/\bcommit\s+([0-9a-f]{7,40})\b/gi) || [];
      for (const match of commitMatches.slice(0, 4)) {
        const hash = match.replace(/^commit\s+/i, "").trim();
        push({
          kind: "record",
          url: `pi://git/commit?hash=${encodeURIComponent(hash)}`,
          title: `Git 提交 ${hash.slice(0, 8)}`,
          domain: "Git",
          snippet: hash,
        });
      }
    }

    return out;
  }

  return {
    safeHref,
    domainOf,
    stableSourceId,
    normalizeSourceEntry,
    extractSourcesFromTool,
  };
});
