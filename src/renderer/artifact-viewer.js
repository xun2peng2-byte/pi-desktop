// Artifact 查看器：对话内交互回答、会话侧栏（dock）与工作区标签页共用。
// - 文档（Markdown）直接在应用里渲染：按块显示，大纲占位显示为「待写」卡片，双击一块即可原地编辑；
// - 模型正在写的内容（工具参数的流式片段）实时叠加显示：逐节填写时那一节边写边出现；
// - HTML / SVG 在沙箱 iframe 中运行；对话内生成时显示只读布局，侧栏与源码视图显示代码。
"use strict";

/* global escapeHtml, fmtTime, copyText, errorText, Markdown, ArtifactDoc, ArtifactInline, TabsView, WorkspaceTabs */

window.ArtifactViewer = (() => {
  const ID_RE = /^[a-f0-9]{12}$/;
  const SANDBOX = "allow-scripts allow-modals allow-forms";
  const TYPE_LABELS = { html: "HTML", markdown: "文档", document: "文档", svg: "SVG", diagram: "图解" };
  const ICONS = {
    refresh: '<svg viewBox="0 0 16 16"><path d="M13 6a5.3 5.3 0 10.2 3.4" stroke-linecap="round"/><path d="M13 3v3h-3" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    copy: '<svg viewBox="0 0 16 16"><rect x="5.2" y="5.2" width="7.5" height="7.5" rx="1.5"/><path d="M10.8 5.2V4.1a1.5 1.5 0 00-1.5-1.5H4.1a1.5 1.5 0 00-1.5 1.5v5.2a1.5 1.5 0 001.5 1.5h1.1"/></svg>',
    export: '<svg viewBox="0 0 16 16"><path d="M8 2.5v7.5M5 7l3 3 3-3" stroke-linecap="round" stroke-linejoin="round"/><path d="M3 11.5v1a1 1 0 001 1h8a1 1 0 001-1v-1" stroke-linecap="round"/></svg>',
    folder: '<svg viewBox="0 0 16 16"><path d="M2 4.5a1 1 0 011-1h3.2l1.5 1.6H13a1 1 0 011 1v5.9a1 1 0 01-1 1H3a1 1 0 01-1-1z" stroke-linejoin="round"/></svg>',
    external: '<svg viewBox="0 0 16 16"><path d="M6.5 3.5H4a1 1 0 00-1 1V12a1 1 0 001 1h7.5a1 1 0 001-1V9.5" stroke-linecap="round"/><path d="M9 3h4v4M13 3L7.5 8.5" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    session: '<svg viewBox="0 0 16 16"><path d="M2.5 3.5a2 2 0 012-2h7a2 2 0 012 2v6a2 2 0 01-2 2H6l-3.5 3v-11z" stroke-linejoin="round"/></svg>',
    grid: '<svg viewBox="0 0 16 16"><rect x="2" y="2" width="5" height="5" rx="1.2"/><rect x="9" y="2" width="5" height="5" rx="1.2"/><rect x="2" y="9" width="5" height="5" rx="1.2"/><rect x="9" y="9" width="5" height="5" rx="1.2"/></svg>',
    more: '<svg viewBox="0 0 16 16"><circle cx="3.5" cy="8" r="1.1"/><circle cx="8" cy="8" r="1.1"/><circle cx="12.5" cy="8" r="1.1"/></svg>',
    prev: '<svg viewBox="0 0 16 16"><path d="M9.8 3.5L5.3 8l4.5 4.5" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    next: '<svg viewBox="0 0 16 16"><path d="M6.2 3.5L10.7 8l-4.5 4.5" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    expand: '<svg viewBox="0 0 16 16"><path d="M9.5 2.5h4v4M13.3 2.7L9 7M6.5 13.5h-4v-4M2.7 13.3L7 9" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    close: '<svg viewBox="0 0 16 16"><path d="M4 4l8 8M12 4l-8 8" stroke-linecap="round"/></svg>',
    spark: '<svg viewBox="0 0 16 16"><path d="M8 2.2l1.3 3.4 3.5 1.3-3.5 1.3L8 11.7 6.7 8.2 3.2 6.9l3.5-1.3z" stroke-linejoin="round"/><path d="M12.6 10.6l.5 1.3 1.3.5-1.3.5-.5 1.3-.5-1.3-1.3-.5 1.3-.5z" stroke-linejoin="round"/></svg>',
    pencil: '<svg viewBox="0 0 16 16"><path d="M10.6 2.9l2.5 2.5-7.4 7.4-3 .5.5-3z" stroke-linejoin="round"/><path d="M9.3 4.2l2.5 2.5" stroke-linecap="round"/></svg>',
    send: '<svg viewBox="0 0 16 16"><path d="M8 13V3.5M4 7.2L8 3.2l4 4" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    html: '<svg viewBox="0 0 16 16"><rect x="2" y="2.5" width="12" height="11" rx="1.8"/><path d="M2 5.5h12" stroke-linecap="round"/><path d="M6.6 8.2L5 9.8l1.6 1.6M9.4 8.2L11 9.8l-1.6 1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    markdown: '<svg viewBox="0 0 16 16"><path d="M4.2 1.8h4.6l3 3v9.4H4.2z" stroke-linejoin="round"/><path d="M8.8 1.8v3h3M6 8h4M6 10.5h4" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    svg: '<svg viewBox="0 0 16 16"><circle cx="5.5" cy="10.5" r="3"/><path d="M8.5 2.5l5 8.5h-6.5" stroke-linejoin="round"/></svg>',
  };
  const typeIcon = (type) => ICONS[type === "document" ? "markdown" : type === "diagram" ? "svg" : type] || ICONS.html;

  // 沙箱页面的链接请求统一由宿主确认：只认当前显示的 iframe 发来的 http(s) 地址。
  const viewers = new Set();
  let linkConfirmOpen = false;
  window.addEventListener("message", (event) => {
    for (const viewer of viewers) viewer.handleFrameMessage(event);
  });
  let themeQueued = false;
  new MutationObserver((records) => {
    if (document.body?.classList.contains("col-resizing") && records.every((r) => r.attributeName === "style")) return;
    if (themeQueued) return;
    themeQueued = true;
    requestAnimationFrame(() => {
      themeQueued = false;
      for (const viewer of viewers) {
        if (viewer.mode !== "inline") continue;
        for (const frame of viewer.stage.querySelectorAll(".av-frame")) viewer.sendPresentation(frame);
      }
    });
  }).observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "data-theme-base", "class", "style"] });

  /** 流式参数里的大纲 → 骨架文档（还没写完的条目先不显示）。 */
  function draftOutlineText(args) {
    const outline = (Array.isArray(args.outline) ? args.outline : []).filter((item) => item && typeof item.intent === "string" && item.intent.trim());
    if (!outline.length) return `# ${args.title || ""}\n`;
    try {
      return ArtifactDoc.outlineDocument(args.title || "未命名文档", args.lead, outline);
    } catch {
      return `# ${args.title || ""}\n`;
    }
  }

  const CARET = '<span class="ad-caret" aria-hidden="true"></span>';
  const CARET_HOSTS = /^(P|LI|UL|OL|H[1-6]|BLOCKQUOTE|PRE|CODE|TABLE|THEAD|TBODY|TR|TD|TH)$/;

  /** 光标放进最后一个文字容器的末尾（段落、列表项、表格、代码），紧跟正在写出的文字。 */
  function appendCaret(el) {
    let target = el;
    while (target.lastElementChild && CARET_HOSTS.test(target.lastElementChild.tagName)) target = target.lastElementChild;
    target.insertAdjacentHTML("beforeend", CARET);
  }

  // 选中文字后的快捷要求；「AI 修改…」让用户自己写
  const SELECTION_ACTIONS = [
    { act: "rewrite", label: "改写", instruction: "改写得更清楚、更通顺，意思不变" },
    { act: "shorten", label: "精简", instruction: "精简，删掉冗余的话，保留关键信息" },
    { act: "expand", label: "扩写", instruction: "扩写，补充具体的细节、数字或例子" },
  ];
  const SELECTION_TEXT_LIMIT = 1500;
  const SELECTION_SOURCE_LIMIT = 6000;

  const clip = (text, limit) => (text.length > limit ? `${text.slice(0, limit)}…` : text);

  /** 发给会话的修改请求：带上选中的文字和它所在段落的 Markdown 原文，模型据此用 update 精确替换。 */
  function selectionPrompt(artifact, selection, instruction) {
    const quote = clip(selection.text, SELECTION_TEXT_LIMIT).split("\n").map((line) => `> ${line}`).join("\n");
    const source = clip(selection.source, SELECTION_SOURCE_LIMIT);
    return `请修改 Artifact「${artifact.title}」（id: ${artifact.id}）中我选中的这部分：\n\n${quote}\n\n` +
      `它所在段落的 Markdown 原文：\n\n\`\`\`\`markdown\n${source}\n\`\`\`\`\n\n要求：${instruction}\n\n` +
      "只改选中的部分（为了通顺可以微调同一段落），其他内容保持不变。用 artifact action=update，old_str 从上面的原文里逐字截取。改完用一句话说明改了什么。";
  }

  function sectionLabel(intent) {
    const text = String(intent || "");
    const head = text.split(/[:：]/)[0].trim();
    return (head && head.length <= 24 ? head : text.slice(0, 24)) || "";
  }

  /** 未完成代码只预览布局：template 保持解析惰性，独立 CSP + 无脚本沙箱禁止执行与联网。 */
  function draftMarkup(content) {
    const template = document.createElement("template");
    template.innerHTML = String(content || "");
    template.content.querySelectorAll("script, noscript, meta, base, link, iframe, frame, object, embed").forEach((el) => el.remove());
    for (const el of template.content.querySelectorAll("*")) {
      for (const attr of [...el.attributes]) {
        if (/^on/i.test(attr.name) || ["href", "xlink:href", "action", "formaction", "target", "autofocus"].includes(attr.name)) el.removeAttribute(attr.name);
      }
    }
    return template.innerHTML;
  }

  class Viewer {
    constructor(host, options = {}) {
      // 自己的根元素：销毁时连同其上的事件一起移除，宿主容器可以反复复用
      this.root = document.createElement("div");
      this.root.className = "av-root";
      this.listeners = new AbortController();
      this.ctx = options.ctx;
      this.mode = options.mode || "tab";
      if (this.mode === "inline") this.root.classList.add("av-inline");
      this.onClose = options.onClose || null;
      this.onExpand = options.onExpand || null;
      this.id = null;
      this.artifact = null;
      this.version = null; // null = 跟随最新版本
      this.view = "preview";
      this.content = null;
      this.contentVersion = null;
      this.error = "";
      this.request = 0;
      this.draft = null; // 新建中：{ toolCallId, args, ended }
      this.stream = null; // 修改中：{ toolCallId, args, ended }
      this.editing = null;
      this.sourceDraft = null;
      this.blockEls = [];
      this.headerHtml = "";
      this.renderQueued = false;
      this.renderFrame = 0;
      this.destroyed = false;
      this.follow = true;
      this.menuEl = null;
      this.selectionBar = null;
      this.root.innerHTML = '<div class="av"><header class="av-bar"></header><div class="av-stage"></div></div>';
      host.appendChild(this.root);
      this.bind();
      viewers.add(this);
    }

    destroy() {
      this.destroyed = true;
      clearTimeout(this.draftTimer);
      if (this.renderFrame) {
        cancelAnimationFrame(this.renderFrame);
        this.renderFrame = 0;
      }
      this.renderQueued = false;
      this.closeMenu();
      this.hideSelectionBar();
      viewers.delete(this);
      this.request++;
      this.listeners.abort();
      this.root.remove();
    }

    get api() {
      return this.ctx.api;
    }

    // -----------------------------------------------------------------------
    // 打开 / 刷新
    // -----------------------------------------------------------------------

    open(id, { version = null } = {}) {
      if (!ID_RE.test(id || "")) return;
      if (id !== this.id) {
        this.artifact = null;
        this.content = null;
        this.contentVersion = null;
        this.error = "";
        this.view = "preview";
        this.sourceDraft = null;
        this.editing = null;
        if (!this.stream || (this.stream.args && this.stream.args.id !== id)) this.stream = null;
      }
      this.id = id;
      this.draft = null;
      this.version = version || null;
      this.follow = true;
      this.render();
      return this.load();
    }

    /** 新建的 Artifact 还没落盘：按流式参数显示草稿。 */
    showDraft(toolCallId, args, ended = false) {
      if (!this.draft || this.draft.toolCallId !== toolCallId) {
        this.id = null;
        this.artifact = null;
        this.content = null;
        this.contentVersion = null;
        this.error = "";
        this.view = "preview";
        this.stream = null;
        this.editing = null;
        this.blockEls = [];
        this.follow = true;
      }
      this.draft = { toolCallId, args: args || {}, ended };
      this.scheduleRender();
    }

    /** 模型正在修改当前 Artifact（fill / update / rewrite）：参数逐帧叠加到显示内容上。 */
    applyStream(toolCallId, args, ended = false) {
      if (this.draft && this.draft.toolCallId === toolCallId) return this.showDraft(toolCallId, args, ended);
      if (!this.id || !args || args.id !== this.id) return;
      if (!this.stream || this.stream.toolCallId !== toolCallId) this.follow = true;
      this.stream = { toolCallId, args, ended };
      this.scheduleRender();
    }

    /** 工具执行结束：成功时内容随 artifacts:changed 重新加载，失败则撤掉叠加层。 */
    endStream(toolCallId, failed) {
      if (this.draft && this.draft.toolCallId === toolCallId && failed) {
        this.draft = null;
        this.error = "Artifact 生成失败，详情见聊天里的工具记录";
        this.render();
        return;
      }
      if (this.stream && this.stream.toolCallId === toolCallId) {
        this.stream.ended = true;
        if (failed) {
          this.stream = null;
          this.render();
        }
      }
    }

    refresh() {
      if (this.id) return this.load();
      return undefined;
    }

    markDeleted(id) {
      if (id !== this.id) return;
      this.artifact = null;
      this.error = "这个 Artifact 已被删除";
      this.render();
    }

    currentVersion() {
      return this.version != null ? this.version : this.artifact ? this.artifact.version : null;
    }

    isLatest() {
      return !!this.artifact && this.currentVersion() === this.artifact.version;
    }

    async load() {
      const request = ++this.request;
      const id = this.id;
      try {
        const result = await this.api.artifactsGet(id);
        if (request !== this.request) return;
        if (!result || !result.ok) throw new Error((result && result.error) || "读取 Artifact 失败");
        this.artifact = result.artifact;
        this.error = "";
        if (this.version != null && !result.artifact.versions.some((item) => item.version === this.version)) this.version = null;
        if (window.WorkspaceTabs) WorkspaceTabs.setArtifactTabTitle(id, result.artifact.title);
        const version = this.currentVersion();
        if (this.artifact.type === "markdown" || this.view === "source") {
          if (this.contentVersion !== version) {
            const read = await this.api.artifactsRead(id, version);
            if (request !== this.request) return;
            if (!read || !read.ok) throw new Error((read && read.error) || "读取内容失败");
            this.content = read.content;
            this.contentVersion = read.version;
          }
        }
        // 落盘的新版本已经包含模型这次写的内容：叠加层功成身退
        if (this.stream && this.stream.ended) this.stream = null;
        this.render();
      } catch (error) {
        if (request !== this.request) return;
        this.artifact = null;
        this.error = errorText(error);
        this.render();
      }
    }

    // -----------------------------------------------------------------------
    // 渲染
    // -----------------------------------------------------------------------

    scheduleRender() {
      if (this.destroyed || this.renderQueued) return;
      this.renderQueued = true;
      this.renderFrame = requestAnimationFrame(() => {
        this.renderFrame = 0;
        this.renderQueued = false;
        if (this.destroyed) return;
        this.render();
      });
    }

    get stage() {
      return this.root.querySelector(".av-stage");
    }

    streamStatus() {
      if (this.draft) {
        const args = this.draft.args || {};
        if (args.type === "document" && Array.isArray(args.outline)) return "正在列提纲…";
        return args.type === "html" ? "正在生成页面…" : ["svg", "diagram"].includes(args.type) ? "正在绘制…" : "正在撰写…";
      }
      if (!this.stream) return "";
      const args = this.stream.args || {};
      if (args.action === "fill") {
        const pending = this.artifact && (this.artifact.pending || []).find((item) => item.key === args.section);
        const label = pending ? sectionLabel(pending.intent) : args.section;
        return label ? `正在撰写「${label}」…` : "正在撰写…";
      }
      return args.action === "rewrite" ? "正在重写…" : "正在修改…";
    }

    renderHeader() {
      const bar = this.root.querySelector(".av-bar");
      if (!bar) return;
      const artifact = this.artifact;
      const draftArgs = this.draft ? this.draft.args || {} : null;
      const type = artifact ? artifact.type : draftArgs ? draftArgs.type : "";
      const title = artifact ? artifact.title : draftArgs ? draftArgs.title || "新 Artifact" : this.error ? "Artifact" : "正在打开…";
      const status = this.notice || this.streamStatus();
      const button = (act, icon, label, disabled = false) =>
        `<button type="button" class="av-icon-btn" data-av-act="${act}" data-tip="${label}" aria-label="${label}"${disabled ? " disabled" : ""}>${icon}</button>`;
      if (this.mode === "inline") {
        bar.hidden = !status && !artifact;
        const html = (status ? `<span class="av-inline-status${this.notice ? " av-status-error" : ""}" role="${this.notice ? "alert" : "status"}">${escapeHtml(status)}</span>` : "") +
          (artifact ? '<div class="av-inline-actions" role="toolbar" aria-label="交互回答操作">' + (type === "diagram" ? button("export", ICONS.export, "导出为 draw.io") : button("copy", ICONS.copy, "复制界面源码")) + button("menu", ICONS.more, "交互回答更多操作") + '</div>' : "");
        if (html !== this.headerHtml) { this.headerHtml = html; bar.innerHTML = html; }
        return;
      }
      let meta = "";
      let actions = "";
      if (artifact) {
        const version = this.currentVersion();
        const versions = artifact.versions.map((item) => item.version);
        const index = versions.indexOf(version);
        const project = artifact.cwd ? this.ctx.projectName(artifact.cwd) : "";
        const author = artifact.versions.find((item) => item.version === version)?.author === "user" ? " · 你的编辑" : "";
        meta = `<span class="av-type-badge">${escapeHtml(TYPE_LABELS[type] || type)}</span>` +
          `<span>${escapeHtml([project, `更新于 ${fmtTime(artifact.updatedAt)}`].filter(Boolean).join(" · "))}${author}</span>`;
        actions =
          '<div class="av-version" role="group" aria-label="版本">' +
          button("prev-version", ICONS.prev, "上一个版本", index <= 0) +
          `<span class="av-version-label">${version === artifact.version ? `v${version}` : `v${version}/${artifact.version}`}</span>` +
          button("next-version", ICONS.next, "下一个版本", index < 0 || index >= versions.length - 1) +
          '</div>' +
          '<div class="av-segment" role="group" aria-label="视图">' +
          `<button type="button" data-av-view="preview" aria-pressed="${this.view === "preview"}">${type === "markdown" ? "阅读" : "预览"}</button>` +
          `<button type="button" data-av-view="source" aria-pressed="${this.view === "source"}">${type === "markdown" ? "Markdown" : "源码"}</button>` +
          '</div>' +
          button("copy", ICONS.copy, "复制内容") +
          button("menu", ICONS.more, "更多操作");
      } else if (draftArgs) {
        meta = `<span class="av-type-badge">${escapeHtml(TYPE_LABELS[type] || "Artifact")}</span><span>生成中</span>`;
      }
      if (this.mode === "dock") {
        actions += (artifact ? button("expand", ICONS.expand, "在标签页中打开") : "") + button("close", ICONS.close, "关闭面板");
      }
      const html =
        '<div class="av-title">' +
        `<span class="av-title-icon">${typeIcon(type)}</span>` +
        '<div class="av-title-text">' +
        `<h2 data-tip="${escapeHtml(title)}">${escapeHtml(title)}</h2>` +
        `<div class="av-meta">${status ? `<span class="av-status${this.notice ? " av-status-error" : ""}"${this.notice ? ' role="alert"' : ""}>${this.notice ? "" : '<span class="av-status-dot"></span>'}${escapeHtml(status)}</span>` : meta}</div>` +
        '</div></div>' +
        `<div class="av-actions">${actions}</div>`;
      if (html === this.headerHtml) return;
      this.headerHtml = html;
      bar.innerHTML = html;
    }

    render() {
      if (this.selectionBar && !this.selectionBar.contains(document.activeElement)) this.hideSelectionBar();
      this.renderHeader();
      const stage = this.stage;
      if (!stage) return;
      if (this.error) {
        this.blockEls = [];
        stage.innerHTML = '<div class="av-empty">' +
          `<strong>无法打开这个 Artifact</strong><span>${escapeHtml(this.error)}</span>` +
          (window.WorkspaceTabs ? `<button type="button" class="btn" data-av-act="gallery">${ICONS.grid}<span>打开 Artifacts 画廊</span></button>` : "") +
          '</div>';
        return;
      }
      if (this.draft) return this.renderDraft();
      if (!this.artifact) {
        if (this.mode === "inline" && stage.querySelector(".av-frame")) return;
        this.blockEls = [];
        stage.innerHTML = '<div class="av-empty"><span class="spinner"></span><span>正在打开…</span></div>';
        return;
      }
      if (this.artifact.type === "markdown") return this.renderDocument();
      return this.renderPage();
    }

    renderDraft() {
      const args = this.draft.args || {};
      if (args.type === "diagram") {
        const count = Array.isArray(args.nodes) ? args.nodes.length : 0;
        const message = count ? `已收到 ${count} 个节点，正在绘制…` : "正在绘制图解…";
        this.stage.innerHTML = `<div class="av-empty"><span class="spinner"></span><span>${message}</span></div>`;
        return;
      }
      if (args.type === "document") {
        const text = Array.isArray(args.outline) && args.outline.length ? draftOutlineText(args) : (args.content || `# ${args.title || ""}`);
        return this.renderBlocks(text, { editable: false, tail: !this.draft.ended && !Array.isArray(args.outline) });
      }
      if (this.mode === "inline") return this.renderDraftPage(args.content || "");
      this.renderCode(args.content || "", !this.draft.ended);
    }

    renderDraftPage(content) {
      if (typeof content !== "string") content = "";
      if (!content.trim()) {
        this.stage.innerHTML = '<div class="av-empty"><span class="spinner"></span><span>正在构建交互界面…</span></div>';
        return;
      }
      let iframe = this.stage.querySelector(":scope > .av-draft-frame");
      if (!iframe) {
        iframe = document.createElement("iframe");
        iframe.className = "av-frame av-draft-frame";
        iframe.title = "正在生成的界面（只读预览）";
        iframe.setAttribute("sandbox", "allow-scripts");
        iframe.setAttribute("referrerpolicy", "no-referrer");
        iframe.inert = true;
        const nonce = crypto.randomUUID().replaceAll("-", "");
        const policy = `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; img-src data: blob:; form-action 'none'; base-uri 'none'`;
        iframe.srcdoc = `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${policy}">` +
          `<meta name="viewport" content="width=device-width,initial-scale=1"><style>${ArtifactInline.style}</style><script nonce="${nonce}">${ArtifactInline.script(true)}</script></head><body></body></html>`;
        this.mountFrame(iframe);
      }
      // ponytail: 250ms 重建只读预览 DOM，但不重载 iframe；超大 UI 再换增量组件协议。
      this.draftContent = content;
      if (this.draftTimer) return;
      this.draftTimer = setTimeout(() => {
        this.draftTimer = null;
        if (iframe.isConnected) this.sendPresentation(iframe);
      }, 250);
    }

    /** 文档：阅读视图按块渲染（含流式叠加），Markdown 视图可整篇编辑。 */
    renderDocument() {
      const version = this.currentVersion();
      if (this.contentVersion !== version || this.content == null) {
        this.blockEls = [];
        this.stage.innerHTML = '<div class="av-empty"><span class="spinner"></span><span>正在读取…</span></div>';
        return;
      }
      if (this.view === "source") return this.renderSourceEditor();
      const base = this.content;
      const args = this.stream ? this.stream.args || {} : null;
      if (args && args.action === "fill" && args.section) {
        return this.renderBlocks(base, { editable: this.isLatest(), liveKey: args.section, liveText: args.content || "" });
      }
      if (args && args.action === "rewrite") return this.renderBlocks(args.content || "", { editable: false, tail: !this.stream.ended });
      if (args && args.action === "update" && typeof args.old_str === "string" && typeof args.new_str === "string" && args.old_str) {
        const index = base.indexOf(args.old_str);
        if (index >= 0 && base.indexOf(args.old_str, index + args.old_str.length) < 0) {
          const display = base.slice(0, index) + args.new_str + base.slice(index + args.old_str.length);
          return this.renderBlocks(display, { editable: false, changedFrom: base });
        }
      }
      this.renderBlocks(base, { editable: this.isLatest() });
    }

    ensureScroll(className) {
      const stage = this.stage;
      let scroll = stage.querySelector(`:scope > .av-scroll.${className}`);
      if (!scroll) {
        this.blockEls = [];
        scroll = document.createElement("div");
        scroll.className = `av-scroll ${className}`;
        stage.replaceChildren(scroll);
      }
      return scroll;
    }

    /**
     * 按块渲染文档。相同内容的块复用原有元素（流式时只重绘变化的那一块）；
     * liveKey：用流式正文替换对应的待写占位；tail：内容仍在增长，末块显示光标。
     */
    renderBlocks(text, { editable = false, liveKey = null, liveText = "", tail = false, changedFrom = null } = {}) {
      const scroll = this.ensureScroll("av-doc-scroll");
      let doc = scroll.querySelector(".ad-doc");
      if (!doc) {
        doc = document.createElement("article");
        doc.className = "ad-doc md";
        scroll.appendChild(doc);
      }
      const blocks = ArtifactDoc.splitBlocks(text);
      const previous = new Map();
      for (const entry of this.blockEls) {
        if (!previous.has(entry.key)) previous.set(entry.key, []);
        previous.get(entry.key).push(entry.el);
      }
      const known = changedFrom ? new Set(ArtifactDoc.splitBlocks(changedFrom).map((block) => block.source)) : null;
      let liveEl = null;
      const entries = blocks.map((block, index) => {
        if (block.kind === "pending" && block.key === liveKey) {
          const el = this.liveElement();
          el.innerHTML = liveText.trim() ? Markdown.render(liveText) : `<p class="ad-live-wait">正在撰写：${escapeHtml(block.intent)}</p>`;
          appendCaret(el);
          liveEl = el;
          return { key: "live", el };
        }
        const key = `${block.kind}\u0000${block.source}`;
        const isTail = tail && index === blocks.length - 1;
        let el = !isTail && previous.get(key)?.shift();
        if (!el) {
          el = document.createElement("div");
          if (block.kind === "pending") {
            el.className = "ad-pending";
            el.innerHTML = `<span class="ad-pending-bar"></span><span class="ad-pending-text"><span class="ad-pending-label">待写</span>${escapeHtml(block.intent || block.key)}</span>`;
          } else {
            el.className = "ad-block";
            el.innerHTML = Markdown.render(block.source);
            if (isTail) appendCaret(el);
          }
        }
        if (block.kind === "md") el.classList.toggle("ad-changed", !!(known && !known.has(block.source)));
        el.__block = block;
        el.classList.toggle("ad-editable", editable && block.kind === "md");
        return { key: isTail ? "tail" : key, el };
      });
      if (this.editing && this.editing.el.isConnected) {
        // 用户正在改某一块：不重排整篇，免得输入框被替换；流式那一节照常更新。
        this.blockEls = this.blockEls.map((entry) => (entry.key === "live" && liveEl ? { key: "live", el: liveEl } : entry));
        return;
      }
      doc.replaceChildren(...entries.map((entry) => entry.el));
      this.blockEls = entries;
      doc.classList.toggle("ad-doc-editable", editable);
      this.followStream(scroll, liveEl || (tail ? doc.lastElementChild : null) || doc.querySelector(".ad-changed"));
    }

    liveElement() {
      const existing = this.blockEls.find((entry) => entry.key === "live");
      if (existing) return existing.el;
      const el = document.createElement("div");
      el.className = "ad-block ad-live";
      return el;
    }

    /** 跟随正在写的位置滚动；用户手动往回翻后不再抢滚动，下一次写入新位置时恢复。 */
    followStream(scroll, target) {
      if (!target || !this.follow) return;
      const top = target.offsetTop;
      const bottom = top + target.offsetHeight;
      if (bottom > scroll.scrollTop + scroll.clientHeight - 24) scroll.scrollTop = Math.max(top - 24, bottom - scroll.clientHeight + 48);
      else if (top < scroll.scrollTop) scroll.scrollTop = top - 24;
    }

    renderCode(text, live) {
      const scroll = this.ensureScroll("av-code-scroll");
      let code = scroll.querySelector("code");
      if (!code) {
        scroll.innerHTML = '<pre class="av-code"><code></code></pre>';
        code = scroll.querySelector("code");
      }
      if (code.textContent !== text) code.textContent = text;
      scroll.classList.toggle("av-code-live", !!live);
      if (live && this.follow) scroll.scrollTop = scroll.scrollHeight;
    }

    /**
     * Markdown 整篇编辑。sourceDraft.version 记下开始编辑时的版本，保存时以它为基准：
     * 期间模型写了新版本，保存会被拒绝而不是覆盖；没改动时自动换成最新内容。
     */
    renderSourceEditor() {
      const scroll = this.ensureScroll("av-source-scroll");
      let textarea = scroll.querySelector("textarea");
      const dirtyBefore = textarea && this.sourceDraft ? textarea.value !== this.sourceDraft.base : false;
      if (!textarea || !this.sourceDraft || (!dirtyBefore && this.sourceDraft.version !== this.contentVersion)) {
        this.sourceDraft = { version: this.contentVersion, base: this.content };
        if (!textarea) {
          scroll.innerHTML =
            '<textarea class="av-source-editor" spellcheck="false" aria-label="Markdown 源码"></textarea>' +
            '<div class="av-source-bar"><span class="av-source-hint"></span>' +
            '<button type="button" class="btn" data-av-act="source-revert">还原</button>' +
            '<button type="button" class="btn btn-send" data-av-act="source-save">保存为新版本</button></div>';
          textarea = scroll.querySelector("textarea");
        }
        textarea.value = this.content;
      }
      const latest = this.isLatest();
      const busy = !!this.stream;
      const outdated = this.sourceDraft.version !== this.contentVersion;
      const dirty = textarea.value !== this.sourceDraft.base;
      textarea.readOnly = !latest || busy;
      scroll.querySelector(".av-source-hint").textContent = !latest
        ? "这是历史版本，切换到最新版本后才能编辑"
        : busy ? "模型正在修改这份文档，完成后再编辑"
          : outdated ? `文档已更新到 v${this.contentVersion}：先复制你的改动，再点「还原」载入最新内容`
            : "直接修改 Markdown，保存后成为新版本";
      scroll.querySelector('[data-av-act="source-save"]').disabled = !latest || busy || !dirty || outdated;
      scroll.querySelector('[data-av-act="source-revert"]').disabled = !dirty && !outdated;
    }

    /** HTML / SVG：预览走沙箱 iframe；修改中或源码视图显示代码。 */
    renderPage() {
      const args = this.stream ? this.stream.args || {} : null;
      if (args && args.action === "rewrite") return this.mode === "inline"
        ? this.renderDraftPage(args.content || "")
        : this.renderCode(args.content || "", !this.stream.ended);
      if (this.view === "source") {
        const version = this.currentVersion();
        if (this.contentVersion !== version) {
          this.stage.innerHTML = '<div class="av-empty"><span class="spinner"></span><span>正在读取源码…</span></div>';
          this.blockEls = [];
          this.load();
          return;
        }
        return this.renderCode(this.content || "", false);
      }
      const version = this.currentVersion();
      // A previous version can still be loading when a fast edit completes.
      // Its late "rendered" event must never replace the newly requested frame.
      const src = `${this.artifact.id}/v${version}`;
      for (const frame of this.stage.querySelectorAll(":scope > .av-frame-pending")) {
        if (frame.dataset.src !== src) frame.remove();
      }
      if ([...this.stage.querySelectorAll(":scope > .av-frame")].some((frame) => frame.dataset.src === src)) return;
      this.blockEls = [];
      const iframe = document.createElement("iframe");
      iframe.className = "av-frame";
      iframe.title = this.artifact.title;
      iframe.setAttribute("sandbox", SANDBOX);
      iframe.setAttribute("referrerpolicy", "no-referrer");
      if (this.mode === "inline") iframe.loading = "lazy";
      iframe.dataset.src = src;
      iframe.src = `pi-artifact://${this.artifact.id}/v${version}${this.mode === "inline" ? "?inline=1" : ""}`;
      this.mountFrame(iframe);
    }

    mountFrame(frame) {
      if (this.mode !== "inline") return this.stage.replaceChildren(frame);
      frame.classList.add("av-frame-pending");
      this.stage.appendChild(frame); // 旧预览留到新界面完成布局，避免中间闪白或变回加载框。
    }

    sendPresentation(frame) {
      if (frame.dataset.ready !== "true") return;
      const text = document.querySelector(".msg-assistant .md") || document.querySelector(".assistant-body") || this.root;
      const style = getComputedStyle(text), root = getComputedStyle(document.documentElement);
      const fg = root.getPropertyValue("--text").trim() || style.color;
      const rgb = style.color.match(/[\d.]+/g)?.slice(0, 3).map(Number) || [0, 0, 0];
      const theme = {
        fg, bg: root.getPropertyValue("--bg").trim(), muted: root.getPropertyValue("--text-dim").trim(),
        line: root.getPropertyValue("--border-strong").trim(), soft: root.getPropertyValue("--accent-soft").trim(), accent: root.getPropertyValue("--accent").trim(),
        font: style.fontFamily, size: style.fontSize, leading: style.lineHeight, scheme: rgb.reduce((a, b) => a + b, 0) > 384 ? "dark" : "light",
      };
      const preview = frame.classList.contains("av-draft-frame");
      frame.style.colorScheme = theme.scheme; // 父子 scheme 一致时 Chromium 才保留 iframe 的透明画布。
      frame.contentWindow.postMessage({ type: preview ? "pi-artifact:preview" : "pi-artifact:presentation", theme,
        ...(preview ? { html: draftMarkup(this.draftContent) } : {}),
      }, "*");
    }

    setView(view) {
      if (view === this.view) return;
      if (this.editing) this.finishEdit(true);
      this.view = view;
      this.blockEls = [];
      this.stage.replaceChildren();
      return this.artifact && this.artifact.type !== "markdown" && view === "source" ? this.load() : this.render();
    }

    // -----------------------------------------------------------------------
    // 编辑
    // -----------------------------------------------------------------------

    startEdit(el) {
      if (this.editing || !el.__block || el.__block.kind !== "md") return;
      if (!this.isLatest()) return this.ctx.toast("这是历史版本，切换到最新版本后再编辑", "warning");
      const block = el.__block;
      const textarea = document.createElement("textarea");
      textarea.className = "ad-editor";
      textarea.value = block.source;
      textarea.spellcheck = false;
      el.classList.add("ad-editing");
      el.replaceChildren(textarea);
      const hint = document.createElement("div");
      hint.className = "ad-editor-hint";
      hint.textContent = "⌘/Ctrl + Enter 保存 · Esc 取消 · 点击别处自动保存";
      el.appendChild(hint);
      this.editing = { el, block, baseVersion: this.artifact.version, done: false };
      const resize = () => {
        textarea.style.height = "auto";
        textarea.style.height = `${textarea.scrollHeight + 2}px`;
      };
      resize();
      textarea.addEventListener("input", resize);
      textarea.addEventListener("keydown", (event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          this.finishEdit(false);
        } else if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
          event.preventDefault();
          this.finishEdit(true);
        }
      });
      textarea.addEventListener("blur", () => this.finishEdit(true));
      textarea.focus();
      textarea.setSelectionRange(textarea.value.length, textarea.value.length);
    }

    async finishEdit(save) {
      const editing = this.editing;
      if (!editing || editing.done) return;
      editing.done = true;
      const newText = editing.el.querySelector("textarea")?.value ?? editing.block.source;
      const changed = save && newText !== editing.block.source;
      if (!changed) {
        this.editing = null;
        this.blockEls = this.blockEls.filter((entry) => entry.el !== editing.el);
        this.render();
        return;
      }
      editing.el.classList.add("ad-saving");
      try {
        const result = await this.api.artifactsEditBlock({
          id: this.id,
          baseVersion: editing.baseVersion,
          start: editing.block.start,
          end: editing.block.end,
          oldText: editing.block.source,
          newText,
        });
        if (!result || !result.ok) throw new Error((result && result.error) || "保存失败");
        this.version = null;
      } catch (error) {
        this.ctx.toast(errorText(error), "error");
      } finally {
        this.editing = null;
        this.blockEls = this.blockEls.filter((entry) => entry.el !== editing.el);
        await this.load();
      }
    }

    async saveSource() {
      const textarea = this.root.querySelector(".av-source-editor");
      if (!textarea || !this.artifact) return;
      const baseVersion = this.sourceDraft ? this.sourceDraft.version : this.artifact.version;
      const result = await this.api.artifactsSave(this.id, baseVersion, textarea.value);
      if (!result || !result.ok) throw new Error((result && result.error) || "保存失败");
      this.sourceDraft = null;
      this.version = null;
      this.ctx.toast(`已保存为 v${result.version}`);
      await this.load();
    }

    // -----------------------------------------------------------------------
    // 选中文字 → 让 AI 修改
    // -----------------------------------------------------------------------

    /** 当前选区落在文档的哪些块上：返回选中的文字与这些块的原文；不可用时返回 null。 */
    selectionInfo() {
      if (!this.artifact || this.artifact.type !== "markdown" || this.view !== "preview") return null;
      if (!this.isLatest() || this.stream || this.draft || this.editing) return null;
      const selection = window.getSelection();
      if (!selection || selection.isCollapsed || !selection.rangeCount) return null;
      const range = selection.getRangeAt(0);
      const doc = this.root.querySelector(".ad-doc");
      if (!doc || !doc.contains(range.commonAncestorContainer)) return null;
      const text = selection.toString().trim();
      if (text.length < 2) return null;
      const blockOf = (node) => (node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement)?.closest(".ad-block, .ad-pending");
      const elements = this.blockEls.map((entry) => entry.el);
      const first = elements.indexOf(blockOf(range.startContainer));
      let last = elements.indexOf(blockOf(range.endContainer));
      // 三击选中整段时选区终点落在下一块的开头：那一块并没有被选中
      if (last > first && range.endOffset === 0) last--;
      if (first < 0 || last < first) return null;
      const blocks = elements.slice(first, last + 1).map((el) => el.__block).filter((block) => block && block.kind === "md");
      if (!blocks.length) return null;
      return { text, source: blocks.map((block) => block.source).join("\n\n"), rect: range.getBoundingClientRect() };
    }

    onSelectionEnd() {
      // 等浏览器把选区定下来（双击选词、Shift+方向键）
      requestAnimationFrame(() => {
        const info = this.selectionInfo();
        if (info) this.showSelectionBar(info);
        else if (this.selectionBar && !this.selectionBar.contains(document.activeElement)) this.hideSelectionBar();
      });
    }

    showSelectionBar(info) {
      this.hideSelectionBar();
      const bar = document.createElement("div");
      bar.className = "av-sel-bar";
      bar.setAttribute("role", "toolbar");
      bar.setAttribute("aria-label", "让 AI 修改选中的文字");
      bar.innerHTML =
        `<span class="av-sel-ai">${ICONS.spark}</span>` +
        SELECTION_ACTIONS.map((item) => `<button type="button" data-sel-act="${item.act}">${item.label}</button>`).join("") +
        '<button type="button" data-sel-act="custom">AI 修改…</button>' +
        '<span class="av-sel-sep" aria-hidden="true"></span>' +
        `<button type="button" class="av-sel-icon" data-sel-act="edit" data-tip="自己编辑这一段" aria-label="自己编辑这一段">${ICONS.pencil}</button>`;
      document.body.appendChild(bar);
      this.selectionBar = bar;
      this.selection = info;
      this.placeSelectionBar();
      // 按下按钮不要清掉文档里的选区
      bar.addEventListener("mousedown", (event) => {
        if (!event.target.closest("input")) event.preventDefault();
      });
      bar.addEventListener("click", (event) => {
        const button = event.target.closest("[data-sel-act]");
        if (!button) return;
        const act = button.dataset.selAct;
        if (act === "custom") return this.showSelectionInput();
        if (act === "send") return this.submitSelectionInput();
        if (act === "edit") {
          const el = this.blockEls.find((entry) => entry.el.__block && this.selection.source.startsWith(entry.el.__block.source))?.el;
          this.hideSelectionBar();
          window.getSelection()?.removeAllRanges();
          if (el) this.startEdit(el);
          return;
        }
        const preset = SELECTION_ACTIONS.find((item) => item.act === act);
        if (preset) this.askAboutSelection(preset.instruction);
      });
    }

    placeSelectionBar() {
      const bar = this.selectionBar;
      const rect = this.selection && this.selection.rect;
      if (!bar || !rect) return;
      const width = bar.offsetWidth;
      const height = bar.offsetHeight;
      const left = Math.max(8, Math.min(rect.left + rect.width / 2 - width / 2, window.innerWidth - width - 8));
      const above = rect.top - height - 8;
      bar.style.left = `${Math.round(left)}px`;
      bar.style.top = `${Math.round(above >= 8 ? above : Math.min(rect.bottom + 8, window.innerHeight - height - 8))}px`;
    }

    showSelectionInput() {
      const bar = this.selectionBar;
      if (!bar) return;
      bar.classList.add("av-sel-bar--input");
      bar.innerHTML =
        `<span class="av-sel-ai">${ICONS.spark}</span>` +
        '<input type="text" class="av-sel-input" placeholder="告诉 AI 怎么改，例如：语气更正式" aria-label="修改要求" maxlength="500">' +
        `<button type="button" class="av-sel-icon av-sel-send" data-sel-act="send" data-tip="发送" aria-label="发送">${ICONS.send}</button>`;
      this.placeSelectionBar();
      const input = bar.querySelector("input");
      input.addEventListener("keydown", (event) => {
        if (event.key === "Enter" && !event.isComposing) {
          event.preventDefault();
          this.submitSelectionInput();
        } else if (event.key === "Escape") {
          event.preventDefault();
          this.hideSelectionBar();
        }
      });
      input.focus();
    }

    submitSelectionInput() {
      const value = this.selectionBar?.querySelector("input")?.value.trim();
      if (value) this.askAboutSelection(value);
      else this.selectionBar?.querySelector("input")?.focus();
    }

    hideSelectionBar() {
      if (!this.selectionBar) return;
      this.selectionBar.remove();
      this.selectionBar = null;
      this.selection = null;
    }

    askAboutSelection(instruction) {
      const selection = this.selection;
      const artifact = this.artifact;
      this.hideSelectionBar();
      if (!selection || !artifact) return;
      window.getSelection()?.removeAllRanges();
      if (!this.ctx.askAgent) return this.ctx.toast("当前无法发送给模型", "warning");
      Promise.resolve(this.ctx.askAgent(selectionPrompt(artifact, selection, instruction), { artifactId: artifact.id }))
        .catch((error) => this.ctx.toast(errorText(error), "error"));
    }

    // -----------------------------------------------------------------------
    // 操作
    // -----------------------------------------------------------------------

    async readCurrent() {
      if (this.contentVersion === this.currentVersion() && this.content != null) return this.content;
      const result = await this.api.artifactsRead(this.id, this.currentVersion());
      if (!result || !result.ok) throw new Error((result && result.error) || "读取内容失败");
      return result.content;
    }

    async runAction(act, anchor) {
      const artifact = this.artifact;
      if (act === "close") return this.onClose && this.onClose();
      if (act === "gallery") return window.WorkspaceTabs && WorkspaceTabs.showArtifacts();
      if (!artifact) return;
      const version = this.currentVersion();
      if (act === "view-source" || act === "view-preview") return this.setView(act === "view-source" ? "source" : "preview");
      if (act === "expand") return this.onExpand ? this.onExpand(artifact.id, version) : WorkspaceTabs.openArtifactTab(artifact.id, { title: artifact.title, version });
      if (act === "prev-version" || act === "next-version") {
        const versions = artifact.versions.map((item) => item.version);
        const index = versions.indexOf(version) + (act === "prev-version" ? -1 : 1);
        if (index < 0 || index >= versions.length) return;
        this.version = versions[index] === artifact.version ? null : versions[index];
        return this.load();
      }
      if (act === "copy") return copyText(await this.readCurrent(), "已复制内容");
      if (act === "menu") return this.openMenu(anchor);
      if (act === "source-save") return this.saveSource();
      if (act === "source-revert") {
        this.sourceDraft = null;
        this.root.querySelector(".av-source-editor")?.remove();
        return this.render();
      }
      if (act === "reload") return this.load();
      if (act === "export" || act === "export-svg") {
        const result = await this.api.artifactsExport(artifact.id, version, act === "export-svg" ? "svg" : undefined);
        if (result && result.ok && result.file) this.ctx.toast(`已导出到 ${result.file}`);
        else if (!result || (!result.ok && !result.cancelled)) throw new Error((result && result.error) || "导出失败");
        return;
      }
      if (act === "reveal" || act === "open-default") {
        const result = act === "reveal" ? await this.api.artifactsReveal(artifact.id, version) : await this.api.artifactsOpenDefault(artifact.id, version);
        if (!result || !result.ok) throw new Error((result && result.error) || "操作失败");
        return;
      }
      if (act === "session" && artifact.sessionFile) {
        const opened = await this.ctx.openSession(artifact.sessionFile);
        if (opened === false) this.ctx.toast("来源会话已不存在或无法打开", "warning");
      }
    }

    openMenu(anchor) {
      this.closeMenu();
      const artifact = this.artifact;
      if (!artifact || !anchor) return;
      const versions = artifact.versions.map((item) => item.version), index = versions.indexOf(this.currentVersion());
      const items = [
        ...(this.mode === "inline" ? [
          { act: this.view === "source" ? "view-preview" : "view-source", label: this.view === "source" ? "返回交互界面" : "查看源码" },
          { act: "expand", label: "在标签页中打开" },
          { act: "prev-version", label: "上一个版本", disabled: index <= 0 },
          { act: "next-version", label: "下一个版本", disabled: index < 0 || index >= versions.length - 1 },
          { sep: true },
        ] : []),
        { act: "reload", label: "重新加载" },
        { act: "export", label: artifact.type === "diagram" ? "导出为 draw.io…" : "导出…" },
        ...(artifact.type === "diagram" ? [{ act: "export-svg", label: "导出为 SVG…" }] : []),
        { act: "reveal", label: "在文件管理器中显示" },
        { act: "open-default", label: "用默认应用打开" },
        { sep: true },
        { act: "session", label: "打开来源会话", disabled: !artifact.sessionFile },
        { act: "gallery", label: "Artifacts 画廊" },
      ];
      const menu = document.createElement("div");
      menu.className = "wtab-menu av-menu";
      menu.innerHTML = TabsView.ctxMenuHtml(items);
      document.body.appendChild(menu);
      const rect = anchor.getBoundingClientRect();
      menu.style.left = Math.max(4, Math.min(rect.right - menu.offsetWidth, window.innerWidth - menu.offsetWidth - 4)) + "px";
      menu.style.top = Math.max(4, Math.min(rect.bottom + 4, window.innerHeight - menu.offsetHeight - 4)) + "px";
      this.menuEl = menu;
      menu.addEventListener("click", (event) => {
        const button = event.target.closest("[data-act]");
        if (!button || button.disabled) return;
        this.closeMenu();
        this.runAction(button.dataset.act).catch((error) => this.ctx.toast(errorText(error), "error"));
      });
    }

    closeMenu() {
      if (!this.menuEl) return;
      this.menuEl.remove();
      this.menuEl = null;
    }

    async handleFrameMessage(event) {
      const frame = [...this.root.querySelectorAll(".av-frame")].find((item) => event.source === item.contentWindow);
      if (!frame) return;
      const data = event.data;
      if (this.mode === "inline" && ["pi-artifact:ready", "pi-artifact:rendered", "pi-artifact:resize"].includes(data?.type)) {
        if (data.type === "pi-artifact:ready") {
          frame.dataset.ready = "true";
          this.sendPresentation(frame);
          return;
        }
        if (typeof data.height === "number" && Number.isFinite(data.height)) frame.style.height = `${Math.min(20000, Math.max(32, Math.ceil(data.height)))}px`;
        if (data.type === "pi-artifact:rendered" && frame.classList.contains("av-frame-pending")) {
          for (const child of [...this.stage.children]) if (child !== frame) child.remove();
          frame.classList.remove("av-frame-pending"); // 不移动新 iframe，避免浏览器再次加载它。
        }
        return;
      }
      if (!data || data.type !== "pi-artifact:open-link" || typeof data.url !== "string" || linkConfirmOpen) return;
      let url;
      try {
        url = new URL(data.url);
      } catch {
        return;
      }
      if (url.protocol !== "https:" && url.protocol !== "http:") {
        this.ctx.toast("Artifact 只能打开网页链接", "warning");
        return;
      }
      linkConfirmOpen = true;
      try {
        const ok = await this.ctx.confirmDialog({
          title: "打开外部链接",
          message: `这个 Artifact 想在浏览器中打开：\n${url.href}`,
          okText: "在浏览器中打开",
        });
        if (ok) await this.api.openExternal(url.href);
      } finally {
        linkConfirmOpen = false;
      }
    }

    bind() {
      this.root.addEventListener("click", (event) => {
        const view = event.target.closest("[data-av-view]");
        if (view && this.root.contains(view)) {
          const next = view.dataset.avView === "source" ? "source" : "preview";
          return this.setView(next);
        }
        const act = event.target.closest("[data-av-act]");
        if (act && this.root.contains(act) && !act.disabled) {
          event.stopPropagation();
          return this.runAction(act.dataset.avAct, act).catch((error) => this.ctx.toast(errorText(error), "error"));
        }
        const copy = event.target.closest(".ad-doc [data-copy]");
        if (copy) {
          const code = copy.closest("pre")?.querySelector("code");
          if (code) copyText(code.textContent, "已复制");
          return;
        }
        const link = event.target.closest(".ad-doc a[href]");
        if (link) {
          event.preventDefault();
          if (/^https?:/i.test(link.href)) this.api.openExternal(link.href);
        }
      });
      this.root.addEventListener("dblclick", (event) => {
        const block = event.target.closest(".ad-block.ad-editable");
        if (block && !event.target.closest("a, button, textarea")) this.startEdit(block);
      });
      this.root.addEventListener("input", (event) => {
        if (event.target.matches(".av-source-editor")) this.renderSourceEditor();
      });
      // 用户自己往回翻看时不再跟随写入位置滚动
      this.root.addEventListener("wheel", (event) => {
        if (event.deltaY < 0 && (this.stream || this.draft)) this.follow = false;
      }, { passive: true });
      // 选中文档里的文字：浮出「让 AI 改」工具条
      this.root.addEventListener("mouseup", (event) => {
        if (event.button === 0 && event.target.closest(".ad-doc")) this.onSelectionEnd();
      });
      this.root.addEventListener("keyup", (event) => {
        if (event.shiftKey && event.target.closest && !event.target.closest("textarea, input")) this.onSelectionEnd();
      });
      this.root.addEventListener("scroll", () => this.hideSelectionBar(), { capture: true, passive: true });
      const { signal } = this.listeners;
      document.addEventListener("mousedown", (event) => {
        if (this.selectionBar && !this.selectionBar.contains(event.target)) this.hideSelectionBar();
      }, { signal });
      document.addEventListener("click", (event) => {
        if (this.menuEl && !event.target.closest(".av-menu")) this.closeMenu();
      }, { signal });
      document.addEventListener("keydown", (event) => {
        if (event.key !== "Escape") return;
        this.closeMenu();
        this.hideSelectionBar();
      }, { signal });
      window.addEventListener("blur", () => this.closeMenu(), { signal });
    }
  }

  return { Viewer, ICONS, TYPE_LABELS, typeIcon };
})();
