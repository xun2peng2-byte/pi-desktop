"use strict";

// 来源引用系统（ChatGPT Search 风格）：
// - 只有后端登记（工具结果 / 历史工具记录 / 结构化 source part）的 sourceId 才能生成可点击引用徽标；
// - 未登记的编号或非法协议链接绝不生成伪造引用；
// - 点击或键盘触发引用徽标/来源条弹出紧凑来源卡片（标题、域名/类型、摘要、打开原始来源），
//   触屏与键盘（Enter/Space/Escape）同样可操作。

(function initChatSources(root, factory) {
  const api = factory(root);
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  if (root) root.PiChatSources = api;
})(typeof window !== "undefined" ? window : globalThis, function createChatSources(root) {
  const MAX_SOURCES_PER_TURN = 24;
  const URL_RE = /https?:\/\/[^\s<>"'`)\]}，。！？；：、（）【】「」《》“”‘’]+/gi;
  const PI_LINK_RE = /pi:\/\/(?:db|git|ssh|terminal)\/[^\s<>"'`)\]}]+/gi;

  const KIND_LABELS = {
    web: "网页",
    file: "文件",
    record: "内部记录",
  };

  const KIND_ICONS = {
    web: '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="5.6"/><path d="M2.6 8h10.8M8 2.4c1.7 1.5 2.6 3.4 2.6 5.6S9.7 12.1 8 13.6C6.3 12.1 5.4 10.2 5.4 8S6.3 3.9 8 2.4z"/></svg>',
    file: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4.2 1.8h4.6l3 3v9.4H4.2z" stroke-linejoin="round"/><path d="M8.8 1.8v3h3" stroke-linejoin="round"/></svg>',
    record: '<svg viewBox="0 0 16 16" aria-hidden="true"><ellipse cx="8" cy="3.6" rx="5" ry="2"/><path d="M3 3.6v8.8c0 1.1 2.2 2 5 2s5-.9 5-2V3.6M3 8c0 1.1 2.2 2 5 2s5-.9 5-2"/></svg>',
  };

  function escapeHtml(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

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

  function clipText(value, limit = 160) {
    const clean = String(value || "").replace(/\s+/g, " ").trim();
    if (clean.length <= limit) return clean;
    return clean.slice(0, limit - 1) + "…";
  }

  function normalizeSource(entry, fallbackMeta = {}) {
    if (!entry || typeof entry !== "object") return null;
    const rawUrl = typeof entry.url === "string" ? entry.url.trim() : "";
    const rawPath = typeof entry.path === "string" ? entry.path.trim() : "";
    const href = safeHref(rawUrl);
    if (rawUrl && !href) return null;

    let kind = String(entry.kind || fallbackMeta.kind || "").trim().toLowerCase();
    let target = "";
    let domain = typeof entry.domain === "string" ? entry.domain.trim() : "";
    let title = typeof entry.title === "string" ? entry.title.trim() : "";

    if (href && /^pi:\/\//i.test(href)) {
      kind = kind || "record";
      target = href;
      const mod = href.slice(5).split(/[/?]/)[0] || "record";
      domain = domain || `pi://${mod}`;
      title = title || `内部记录 (${mod})`;
    } else if (href) {
      kind = kind || "web";
      target = href;
      domain = domain || domainOf(href);
      title = title || domain || href;
    } else if (rawPath) {
      kind = kind || "file";
      target = rawPath;
      domain = domain || "本地文件";
      title = title || basenameOf(rawPath);
    } else {
      return null;
    }

    const explicitId = typeof entry.sourceId === "string" && /^[A-Za-z0-9_-]{3,48}$/.test(entry.sourceId.trim())
      ? entry.sourceId.trim()
      : "";
    const sourceId = explicitId || `src_${fnv1aHex(`${kind}|${target}`)}`;
    const line = Number.isInteger(entry.line) && entry.line > 0 ? entry.line : null;

    return {
      sourceId,
      kind: KIND_LABELS[kind] ? kind : "web",
      title: clipText(title, 96),
      domain: clipText(domain, 64),
      url: href || "",
      path: rawPath || "",
      line,
      snippet: clipText(entry.snippet || entry.description || fallbackMeta.snippet || "", 180),
      toolName: String(entry.toolName || fallbackMeta.toolName || ""),
      toolCallId: String(entry.toolCallId || fallbackMeta.toolCallId || ""),
    };
  }

  /** 历史回放时从已落盘的工具块推导同一批确定性来源（与主进程 chat-sources.js 规则一致）。 */
  function extractFromToolBlock(toolBlock) {
    if (!toolBlock || toolBlock.status === "error") return [];
    const out = [];
    const seen = new Set();
    const push = (item) => {
      if (out.length >= 12) return;
      const normalized = normalizeSource(item, { toolName: toolBlock.name, toolCallId: toolBlock.toolCallId });
      if (!normalized || seen.has(normalized.sourceId)) return;
      seen.add(normalized.sourceId);
      out.push(normalized);
    };

    if (toolBlock.details && Array.isArray(toolBlock.details.sources)) {
      for (const item of toolBlock.details.sources) push(item);
    }
    const args = toolBlock.args && typeof toolBlock.args === "object" ? toolBlock.args : {};
    const filePath = args.path || args.file_path || args.filePath;
    if (typeof filePath === "string" && filePath.trim() && !/^[a-z]+:\/\//i.test(filePath.trim())) {
      const line = Number.isInteger(args.offset) ? args.offset
        : Number.isInteger(args.start_line) ? args.start_line
          : Number.isInteger(args.line) ? args.line : null;
      push({
        kind: "file",
        path: filePath.trim(),
        line,
        title: line ? `${basenameOf(filePath.trim())}:${line}` : basenameOf(filePath.trim()),
        snippet: filePath.trim(),
      });
    }
    const toolName = String(toolBlock.name || "");
    if (/^db_|database/i.test(toolName) && (args.source || args.sourceId)) {
      const source = String(args.source || args.sourceId).trim();
      const scope = String(args.database || args.db || args.schema || "").trim();
      const table = String(args.table || "").trim();
      const params = new URLSearchParams();
      params.set("source", source);
      if (scope) params.set("scope", scope);
      if (table) params.set("table", table);
      push({
        kind: "record",
        url: table ? `pi://db/table?${params.toString()}` : `pi://db/source?${params.toString()}`,
        title: table ? `数据表 ${table}` : `数据源 ${source}`,
        domain: "数据库",
        snippet: [source, scope, table].filter(Boolean).join(" / "),
      });
    }
    if (/^ssh_/i.test(toolName) && (args.connection || args.id || args.host)) {
      const connection = String(args.connection || args.id || args.host).trim();
      const remotePath = String(args.path || args.cwd || "").trim();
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
    const text = String(toolBlock.output || "").slice(0, 16000);
    const pool = [typeof args.url === "string" ? args.url : "", text].filter(Boolean).join("\n");
    for (const raw of pool.match(PI_LINK_RE) || []) push({ kind: "record", url: raw.replace(/[.,;!?]+$/, "") });
    for (const raw of pool.match(URL_RE) || []) push({ kind: "web", url: raw.replace(/[.,;!?]+$/, "") });
    if (toolName === "bash" && typeof args.command === "string" && /\bgit\b/.test(args.command) && text) {
      for (const match of (text.match(/\bcommit\s+([0-9a-f]{7,40})\b/gi) || []).slice(0, 4)) {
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

  /** 会话级来源注册表（按 sourceId 去重，同时支持按轮次查询）。 */
  function createRegistry() {
    const byId = new Map();
    return {
      clear() {
        byId.clear();
      },
      register(list) {
        const added = [];
        for (const item of Array.isArray(list) ? list : [list]) {
          const normalized = normalizeSource(item);
          if (!normalized) continue;
          const existing = byId.get(normalized.sourceId);
          if (existing) {
            // 保留已登记项的稳定字段，补全更完整的标题或摘要
            if ((!existing.snippet && normalized.snippet) || (existing.title === existing.domain && normalized.title !== normalized.domain)) {
              byId.set(normalized.sourceId, { ...existing, ...normalized });
            }
            added.push(byId.get(normalized.sourceId));
          } else {
            byId.set(normalized.sourceId, normalized);
            added.push(normalized);
          }
        }
        return added;
      },
      get(sourceId) {
        return byId.get(sourceId) || null;
      },
      has(sourceId) {
        return byId.has(sourceId);
      },
      list() {
        return [...byId.values()];
      },
    };
  }

  const sessionRegistry = createRegistry();

  /** 合并去重一组来源并分配稳定的 1-based 显示序号。 */
  function mergeSourceList(sources = []) {
    const out = [];
    const seen = new Set();
    for (const item of sources) {
      const normalized = normalizeSource(item);
      if (!normalized || seen.has(normalized.sourceId)) continue;
      seen.add(normalized.sourceId);
      out.push(normalized);
      if (out.length >= MAX_SOURCES_PER_TURN) break;
    }
    return out;
  }

  /**
   * 仅把正文里的「已登记来源标记」升级为可交互引用徽标：
   * - `[cite:src_xxxx]` 或 `[src_xxxx]`：仅当 `src_xxxx` 在当前已登记集合中存在时渲染为按钮；
   * - `[1]`、`[2]`：仅当当前回答已登记第 N 条来源时渲染为按钮（跳过 code/pre/a/button 内部）。
   */
  function decorateCitations(container, sources = []) {
    if (!container || typeof document === "undefined") return;
    const list = mergeSourceList(sources);
    if (!list.length) return;

    const byId = new Map();
    const byIndex = new Map();
    list.forEach((source, idx) => {
      const displayIndex = idx + 1;
      byId.set(source.sourceId, { source, index: displayIndex });
      byIndex.set(displayIndex, { source, index: displayIndex });
      sessionRegistry.register(source);
    });

    const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        if (!node.nodeValue || !/\[/.test(node.nodeValue)) return NodeFilter.FILTER_REJECT;
        const parent = node.parentElement;
        if (!parent || parent.closest("code, pre, a, button, script, style, .citation-pill")) {
          return NodeFilter.FILTER_REJECT;
        }
        return NodeFilter.FILTER_ACCEPT;
      },
    });

    const textNodes = [];
    let current;
    while ((current = walker.nextNode())) textNodes.push(current);

    const tokenRe = /\[(?:cite:([A-Za-z0-9_-]{3,48})|(src_[A-Za-z0-9_-]{4,44})|(\d{1,2}))\]/g;
    for (const node of textNodes) {
      const text = node.nodeValue;
      tokenRe.lastIndex = 0;
      let match;
      let lastIndex = 0;
      let replaced = false;
      const frag = document.createDocumentFragment();

      while ((match = tokenRe.exec(text)) !== null) {
        const explicitId = match[1] || match[2] || "";
        const num = match[3] ? Number(match[3]) : 0;
        const hit = explicitId ? byId.get(explicitId) : byIndex.get(num);
        if (!hit) continue;

        if (match.index > lastIndex) {
          frag.appendChild(document.createTextNode(text.slice(lastIndex, match.index)));
        }
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "citation-pill";
        btn.dataset.sourceId = hit.source.sourceId;
        btn.dataset.sourceIndex = String(hit.index);
        btn.setAttribute("aria-haspopup", "dialog");
        btn.setAttribute("aria-expanded", "false");
        btn.setAttribute("aria-label", `查看来源 ${hit.index}：${hit.source.title}`);
        btn.title = `${hit.source.title}${hit.source.domain ? ` (${hit.source.domain})` : ""}`;
        btn.textContent = String(hit.index);
        frag.appendChild(btn);

        lastIndex = match.index + match[0].length;
        replaced = true;
      }

      if (replaced) {
        if (lastIndex < text.length) frag.appendChild(document.createTextNode(text.slice(lastIndex)));
        node.parentNode.replaceChild(frag, node);
      }
    }
  }

  /** 构建消息底部的「来源」条 DOM（不阻塞正文显示，按需展开）。 */
  function buildSourcesBar(sources = [], include = () => true) {
    // 先编号后筛选，正文中已登记的 [n] 仍指向原来源。
    const list = mergeSourceList(sources)
      .map((source, idx) => ({ ...source, index: idx + 1 }))
      .filter(include);
    if (!list.length || typeof document === "undefined") return null;
    list.forEach((s) => sessionRegistry.register(s));

    const bar = document.createElement("div");
    bar.className = "assistant-sources-bar";
    bar.setAttribute("role", "region");
    bar.setAttribute("aria-label", "回答来源");

    const toggle = document.createElement("button");
    toggle.type = "button";
    toggle.className = "assistant-sources-toggle";
    toggle.setAttribute("aria-expanded", "false");
    toggle.innerHTML =
      '<span class="assistant-sources-icon" aria-hidden="true">' + KIND_ICONS.web + "</span>" +
      `<span>来源 · ${list.length}</span>` +
      '<span class="assistant-sources-domains">' +
      escapeHtml([...new Set(list.map((s) => s.domain).filter(Boolean))].slice(0, 3).join(" · ")) +
      "</span>";

    const drawer = document.createElement("div");
    drawer.className = "assistant-sources-list";
    drawer.hidden = true;

    list.forEach((source) => {
      const chip = document.createElement("button");
      chip.type = "button";
      chip.className = "source-chip";
      chip.dataset.sourceId = source.sourceId;
      chip.dataset.sourceIndex = String(source.index);
      chip.setAttribute("aria-haspopup", "dialog");
      chip.setAttribute("aria-expanded", "false");
      chip.setAttribute("aria-label", `查看来源 ${source.index}：${source.title}`);
      chip.innerHTML =
        `<span class="source-chip-index">${source.index}</span>` +
        `<span class="source-chip-icon" aria-hidden="true">${KIND_ICONS[source.kind] || KIND_ICONS.web}</span>` +
        `<span class="source-chip-copy"><span class="source-chip-title">${escapeHtml(source.title)}</span>` +
        `<span class="source-chip-domain">${escapeHtml(source.domain || KIND_LABELS[source.kind] || "")}</span></span>`;
      drawer.appendChild(chip);
    });

    toggle.addEventListener("click", () => {
      const open = drawer.hidden;
      drawer.hidden = !open;
      toggle.setAttribute("aria-expanded", String(open));
      bar.classList.toggle("is-open", open);
    });

    bar.append(toggle, drawer);
    return bar;
  }

  // --- 来源预览弹层（触屏 + 鼠标 + 键盘全可用） ---
  let popoverEl = null;
  let activeTrigger = null;

  function closePopover({ restoreFocus = false } = {}) {
    if (activeTrigger) {
      activeTrigger.setAttribute("aria-expanded", "false");
    }
    const prev = activeTrigger;
    activeTrigger = null;
    if (popoverEl) {
      popoverEl.remove();
      popoverEl = null;
    }
    if (restoreFocus && prev && prev.isConnected) prev.focus();
  }

  async function openSourceTarget(source, openers = {}) {
    if (!source) return false;
    if (source.url && /^pi:\/\//i.test(source.url)) {
      if (typeof openers.openModule === "function") return openers.openModule(source.url);
      if (root.PiModuleLinks && typeof root.PiModuleLinks.open === "function") {
        return root.PiModuleLinks.open(source.url);
      }
      return false;
    }
    if (source.url) {
      const href = safeHref(source.url);
      if (!href) return false;
      if (typeof openers.openExternal === "function") return openers.openExternal(href);
      if (root.piDesktop && typeof root.piDesktop.openExternal === "function") {
        return root.piDesktop.openExternal(href);
      }
      return false;
    }
    if (source.path) {
      if (typeof openers.openFile === "function") return openers.openFile(source);
      if (root.FilePreviewDock && typeof root.FilePreviewDock.open === "function") {
        const ok = await root.FilePreviewDock.open({
          path: source.path,
          cwd: root.state?.cwd || "",
          line: source.line || null,
        });
        if (ok !== false) return true;
      }
      if (root.piDesktop && typeof root.piDesktop.openPath === "function") {
        return root.piDesktop.openPath(source.path, root.state?.cwd || "");
      }
    }
    return false;
  }

  function showPopover(trigger, sourceId, { index = null, openers = {} } = {}) {
    if (!trigger || typeof document === "undefined") return;
    if (activeTrigger === trigger && popoverEl) {
      closePopover({ restoreFocus: true });
      return;
    }
    const source = sessionRegistry.get(sourceId);
    if (!source) return;
    closePopover();

    const pop = document.createElement("div");
    pop.className = "source-popover";
    pop.setAttribute("role", "dialog");
    pop.setAttribute("aria-label", `来源详情：${source.title}`);
    const kindLabel = KIND_LABELS[source.kind] || "来源";
    const metaText = [source.domain, source.line ? `第 ${source.line} 行` : ""].filter(Boolean).join(" · ");
    const openLabel = source.kind === "file" ? "查看文件" : source.kind === "record" ? "打开记录" : "打开原始来源";

    pop.innerHTML =
      '<div class="source-popover-head">' +
        `<span class="source-popover-badge">${index ? `[${escapeHtml(index)}]` : escapeHtml(kindLabel)}</span>` +
        `<span class="source-popover-domain">${escapeHtml(metaText || kindLabel)}</span>` +
        '<button type="button" class="source-popover-close" aria-label="关闭来源详情">×</button>' +
      "</div>" +
      `<div class="source-popover-title">${escapeHtml(source.title)}</div>` +
      (source.snippet ? `<div class="source-popover-snippet">${escapeHtml(source.snippet)}</div>` : "") +
      '<div class="source-popover-actions">' +
        `<button type="button" class="source-popover-open">${escapeHtml(openLabel)}</button>` +
      "</div>";

    document.body.appendChild(pop);
    const rect = trigger.getBoundingClientRect();
    const popRect = pop.getBoundingClientRect();
    const left = Math.max(10, Math.min(rect.left, window.innerWidth - popRect.width - 10));
    const above = rect.bottom + popRect.height + 12 > window.innerHeight && rect.top - popRect.height - 12 > 8;
    const top = above
      ? Math.max(10, rect.top - popRect.height - 8)
      : Math.min(window.innerHeight - popRect.height - 10, rect.bottom + 8);
    pop.style.left = `${left}px`;
    pop.style.top = `${top}px`;

    popoverEl = pop;
    activeTrigger = trigger;
    trigger.setAttribute("aria-expanded", "true");

    const closeBtn = pop.querySelector(".source-popover-close");
    const openBtn = pop.querySelector(".source-popover-open");
    closeBtn.addEventListener("click", () => closePopover({ restoreFocus: true }));
    openBtn.addEventListener("click", () => {
      openSourceTarget(source, openers);
      closePopover({ restoreFocus: true });
    });
    openBtn.focus({ preventScroll: true });
  }

  if (typeof document !== "undefined") {
    document.addEventListener("click", (event) => {
      if (popoverEl && !event.target.closest(".source-popover, .citation-pill, .source-chip")) {
        closePopover();
      }
    });
    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && popoverEl) {
        event.preventDefault();
        event.stopPropagation();
        closePopover({ restoreFocus: true });
      }
    });
  }

  return {
    safeHref,
    normalizeSource,
    extractFromToolBlock,
    createRegistry,
    sessionRegistry,
    mergeSourceList,
    decorateCitations,
    buildSourcesBar,
    showPopover,
    closePopover,
    openSourceTarget,
  };
});
