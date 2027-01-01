// 由 tools/sync-remote-assets.js 从 src/renderer/ 生成，请勿直接编辑。
// Minimal, safe markdown renderer (no dependencies, offline-friendly).
// Supports: fenced code (copy, plus run for shell blocks on desktop), inline code, bold, italic,
// strikethrough, links, chat images, headings, lists, blockquotes, hr, tables, paragraphs.
"use strict";

(function () {
  const RENDER_CACHE_LIMIT = 512;
  const RENDER_CACHE_MAX_CHARS = 8 * 1024 * 1024;
  const renderCache = new Map();
  let renderCacheChars = 0;

  function escapeHtml(s) {
    return String(s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  // --- File references: candidates stay inert until the main process confirms them on disk. ---

  const FILE_ICON =
    '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.4">' +
    '<path d="M4.2 1.8h4.6l3 3v9.4H4.2z" stroke-linejoin="round"/>' +
    '<path d="M8.8 1.8v3h3" stroke-linejoin="round"/></svg>';
  const LINK_ICON =
    '<svg class="external-link-icon" viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.4">' +
    '<circle cx="8" cy="8" r="5.6"/><path d="M2.6 8h10.8M8 2.4c1.7 1.5 2.6 3.4 2.6 5.6S9.7 12.1 8 13.6C6.3 12.1 5.4 10.2 5.4 8S6.3 3.9 8 2.4z"/></svg>';
  const COPY_ICON =
    '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="9" width="11" height="11" rx="2"/>' +
    '<path d="M15 9V6a2 2 0 00-2-2H6a2 2 0 00-2 2v7a2 2 0 002 2h3"/></svg>';
  const WRAP_ICON =
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 6h16M4 11h13a3.5 3.5 0 0 1 0 7h-5m3-3-3 3 3 3M4 17h3" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  const RUN_ICON =
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5.8v12.4a.8.8 0 001.2.7l9.6-6.2a.8.8 0 000-1.4L9.2 5.1a.8.8 0 00-1.2.7z" stroke-linejoin="round"/></svg>';

  // 「运行」按钮只在桌面端开启（手机远程页与文件预览共用本文件但没有本机终端），
  // 且只认当前系统终端能直接执行的语言标签。
  const SHELL_LANGUAGES = {
    posix: ["bash", "sh", "shell", "zsh", "console", "terminal", "shellscript", "shell-session"],
    windows: ["powershell", "pwsh", "ps1", "ps", "cmd", "bat", "batch", "console", "terminal"],
  };
  let runnableLanguages = new Set();
  // pi:// 模块链接只在桌面主窗口可点（module-links.js 负责跳转）；手机远程页与文件预览只显示文字。
  let moduleLinksEnabled = false;
  let chatImagesEnabled = false;

  function configure(options = {}) {
    const family = options.runShell;
    runnableLanguages = new Set(SHELL_LANGUAGES[family] || []);
    moduleLinksEnabled = options.moduleLinks === true;
    chatImagesEnabled = options.chatImages === true;
    renderCache.clear();
    renderCacheChars = 0;
  }

  /** 代码块里形如 `$ npm test` 的终端记录只取命令行；其余输出行不送进终端。 */
  function commandText(code) {
    const lines = String(code || "").replace(/\r\n?/g, "\n").split("\n");
    const prompted = lines.filter((line) => /^\s*[$%]\s/.test(line));
    const picked = prompted.length ? prompted.map((line) => line.replace(/^\s*[$%]\s+/, "")) : lines;
    return picked.join("\n").replace(/^\n+|\s+$/g, "");
  }

  function basenameOf(p) {
    const norm = String(p).replace(/[\\/]+$/, "");
    const seg = norm.split(/[\\/]/);
    return seg[seg.length - 1] || String(p);
  }

  const COMMON_FILE_EXTENSIONS = new Set(
    (
      "txt md markdown log csv tsv json jsonl yaml yml toml xml ini cfg conf env " +
      "pdf doc docx xls xlsx ppt pptx rtf odt ods odp " +
      "png jpg jpeg gif webp bmp svg ico heic avif " +
      "mp3 wav ogg m4a flac mp4 mov avi mkv webm " +
      "zip 7z rar tar gz bz2 xz tgz " +
      "js jsx ts tsx mjs cjs css scss less html htm vue svelte " +
      "py pyw java kt kts c cpp cc cxx h hpp cs go rs rb php swift " +
      "sh bash zsh ps1 bat cmd sql graphql proto " +
      "exe msi apk dmg pkg deb rpm wasm dll so dylib jar lock"
    ).split(/\s+/)
  );

  /** Keep bare field-like values inert; disk existence is checked separately before activation. */
  function looksLikeFilePath(s) {
    if (!s || s.length > 300) return false;
    const value = String(s).trim();
    if (!localTarget(value) || /:\/\//.test(value)) return false;
    if (/[`'"{}=;|<>\r\n]/.test(value)) return false;
    const pathValue = value.replace(/(?:#L\d+(?:-L\d+)?|:\d+(?::\d+)?)$/i, "");
    const match = pathValue.match(/\.([A-Za-z0-9]{1,16})$/);
    if (!match || !/[A-Za-z]/.test(match[1])) return false;
    const hasPathSyntax = /[\\/]/.test(pathValue) || /^\.\.?[\\/]/.test(pathValue);
    return hasPathSyntax || COMMON_FILE_EXTENSIONS.has(match[1].toLowerCase());
  }

  function fileCandidateHtml(raw, display) {
    return (
      `<code class="file-ref-candidate" data-file-path="${raw}">` +
      `${FILE_ICON}<span class="file-chip-name">${display}</span></code>`
    );
  }

  const INLINE_LINK_RE = /(!?)\[([^\[\]\n]*)\]\(((?:[^()\n]|\((?:[^()\n]|\([^()\n]*\))*\))*)\)/g;

  function linkDestination(dest) {
    return dest.trim().replace(/\s+(?:&quot;.*?&quot;|"[^"]*"|'[^']*')$/, "").replace(/^&lt;(.*)&gt;$|^<(.*)>$/, "$1$2");
  }

  function localTarget(url) {
    const path = url.replace(/(\.[\w]+):\d+(?::\d+)?$/, "$1");
    return !!url && !/[\x00-\x1f]|^[\\/]{2}/.test(url)
      && (!/^[a-z][\w+.-]*:/i.test(path) || /^(?:[a-z]:[\\/]|file:\/\/(?:localhost)?\/(?!\/))/i.test(path));
  }

  // 只提取助手正文中明确给出的本地链接。示例代码、远程地址和工具日志不算交付文件。
  function localLinks(text) {
    if (!text || !text.includes("](")) return [];
    const prose = extractCode(text, []).replace(/`([^`\n]+)`/g, (_, code) => code.includes("](") ? "" : code);
    const links = [];
    for (const [, image, label, dest] of prose.matchAll(INLINE_LINK_RE)) {
      const path = linkDestination(dest);
      if (localTarget(path) && !path.startsWith("#")) links.push({ path, label, image: !!image });
    }
    return links;
  }

  // 模型常把产物路径单独放进一个无语言围栏；只有这种「整块就是一个路径」的纯文本块才当文件引用，
  // 带语言的块（bash 等）里的路径属于命令的一部分，保持原样。
  const PATH_FENCE_LANGUAGES = new Set(["", "text", "txt", "plaintext", "plain", "path"]);

  function fencedFilePath(item) {
    if (!item.closed || !PATH_FENCE_LANGUAGES.has(item.lang.toLowerCase())) return "";
    const value = item.code.trim();
    return !value.includes("\n") && looksLikeFilePath(value) ? value : "";
  }

  // 中文行文里网址后面常紧跟全角标点和正文，网址在这些字符处截断。
  const URL_CHAR = "(?:(?!&(?:lt|gt|quot);)[^\\s\\x00<()\"，。！？；：、（）【】「」《》“”‘’]|\\([^()\\s\\x00]*\\))";
  // 本机开发服务常被写成不带协议的 localhost:3000，补上 http:// 后同样可以点开。
  const LOCAL_ADDRESS = `(?:localhost|127\\.0\\.0\\.1|0\\.0\\.0\\.0|\\[::1\\]):\\d{2,5}(?!\\d)(?:/${URL_CHAR}*)?`;
  const LOCAL_ADDRESS_RE = new RegExp(`^${LOCAL_ADDRESS}$`, "i");
  const BARE_URL_RE = new RegExp(`(^|[\\s(（:：]|&lt;)(https?://${URL_CHAR}+)`, "gi");
  const BARE_LOCAL_ADDRESS_RE = new RegExp(`(^|[\\s(（：])(${LOCAL_ADDRESS})`, "gi");
  const FENCE_CLOSE_CACHE = new Map();
  function fenceCloseRegExp(fenceChar, fenceLen) {
    const key = `${fenceChar}:${fenceLen}`;
    let re = FENCE_CLOSE_CACHE.get(key);
    if (!re) {
      re = new RegExp(`^[ \\t]{0,3}${fenceChar}{${fenceLen},}[ \\t]*$`);
      FENCE_CLOSE_CACHE.set(key, re);
    }
    return re;
  }

  /** 整段 inline code 恰好是一个网址时返回可打开的地址，否则返回空串。入参已转义。 */
  function webAddress(escaped) {
    const value = String(escaped).trim();
    if (/^https?:\/\/[^\s<>"]+$/i.test(value)) return value;
    if (LOCAL_ADDRESS_RE.test(value)) return `http://${value}`;
    return "";
  }

  function compactUrlLabel(raw) {
    try {
      const url = new URL(raw.replace(/&amp;/g, "&"));
      const host = url.host.replace(/^www\./i, "");
      const parts = url.pathname
        .split("/")
        .filter(Boolean)
        .slice(0, 2)
        .map((part) => {
          try {
            return decodeURIComponent(part);
          } catch (_error) {
            return part;
          }
        });
      return escapeHtml(host + (parts.length ? ` › ${parts.join("/")}` : ""));
    } catch (_error) {
      return raw;
    }
  }

  const MODULE_ICONS = {
    db: '<svg viewBox="0 0 16 16" aria-hidden="true"><ellipse cx="8" cy="3.8" rx="5" ry="1.9"/><path d="M3 3.8v8.4c0 1 2.2 1.9 5 1.9s5-.9 5-1.9V3.8M3 8c0 1 2.2 1.9 5 1.9s5-.9 5-1.9"/></svg>',
    git: '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="4.5" cy="3.5" r="1.6"/><circle cx="4.5" cy="12.5" r="1.6"/><circle cx="11.5" cy="6" r="1.6"/><path d="M4.5 5.1v5.8M11.5 7.6c0 2.6-4.5 1.6-6.6 3.6"/></svg>',
    ssh: '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="1.8" y="2.6" width="12.4" height="8.6" rx="1.4"/><path d="M5.5 13.6h5M8 11.2v2.4M4.6 5.6l1.8 1.4-1.8 1.4M8 8.4h2.6"/></svg>',
    terminal: '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="1.8" y="2.6" width="12.4" height="10.8" rx="1.6"/><path d="M4.6 6l2 1.8-2 1.8M8.4 10h3"/></svg>',
  };

  /** [文字](pi://…)：桌面端渲染为模块 chip，其余场景退化为纯文字（链接从不在渲染时触发任何动作）。 */
  function moduleLinkHtml(escapedUrl, labelHtml) {
    const label = String(labelHtml).replace(/<[^>]*>/g, "");
    const links = typeof window !== "undefined" ? window.PiModuleLinks : null;
    if (!moduleLinksEnabled || !links) return label;
    const url = escapedUrl.replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
    const link = links.parse(url);
    if (!link) return label;
    return (
      `<button type="button" class="module-link module-link--${link.module}" data-module-link="${escapeHtml(url)}" ` +
      `data-tip="${escapeHtml(links.describe(link))}">${MODULE_ICONS[link.module]}<span class="module-link-label">${label}</span></button>`
    );
  }

  function externalLinkHtml(url, label, compact) {
    try {
      if (!/^https?:$/.test(new URL(url).protocol)) return label;
    } catch { return label; }
    return (
      `<a class="external-link" href="${url}" target="_blank" rel="noreferrer" title="${url}">` +
      `${LINK_ICON}<span class="external-link-label">${compact ? compactUrlLabel(url) : label}</span></a>`
    );
  }

  function emphasize(s) {
    if (s.includes("*")) {
      s = s.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");
      s = s.replace(/(^|[^*\w])\*([^*\n]+)\*(?!\*)/g, "$1<em>$2</em>");
    }
    if (s.includes("_")) {
      s = s.replace(/__([^_\n]+)__/g, "<strong>$1</strong>");
      s = s.replace(/(^|[^_\w])_([^_\n]+)_(?!_)/g, "$1<em>$2</em>");
    }
    return s.includes("~~") ? s.replace(/~~([^~\n]+)~~/g, "<del>$1</del>") : s;
  }

  // 只生成惰性标记，不把模型提供的路径直接赋给 img.src。加载与释放由 chat-images.js 负责。
  function chatImageHtml(alt, dest) {
    const label = alt || "图片";
    if (/^http:\/\//i.test(dest)) return externalLinkHtml(dest, label, false);
    if (!dest || dest.includes("\x00") || /^[\\/]{2}/.test(dest) ||
        (/^[a-z][\w+.-]*:/i.test(dest) && !/^(?:[a-z]:[\\/]|file:\/\/|https:\/\/|data:image\/(?:png|jpeg|webp|gif|avif|bmp);base64,[A-Za-z0-9+/]+={0,2}$)/i.test(dest))) {
      return label;
    }
    return '<pi-chat-image data-src="' + dest + '" data-alt="' + label + '">' + label + '</pi-chat-image>';
  }

  function renderInline(escaped, editable = false, streaming = false) {
    let s = escaped;
    if (!s) return s;
    const link = (url, label, compact) => editable ? `<a href="${url}">${label}</a>` : externalLinkHtml(url, label, compact);
    // code span / 文件 chip 先转换为占位符，避免后续裸路径匹配命中已生成标签的属性或内容
    const stash = [];
    const stashHtml = (html) => {
      stash.push(html);
      return `\x00FC${stash.length - 1}\x00`;
    };
    // Inline code marks conservative file candidates; a bare web address stays clickable.
    if (s.includes("`")) {
      s = s.replace(/`([^`\n]+)`/g, (_m, c) => {
        if (editable) return stashHtml("<code>" + c + "</code>");
        const url = webAddress(c);
        if (url) return stashHtml(`<a class="code-link" href="${url}" target="_blank" rel="noreferrer" title="${url}"><code>${c}</code></a>`);
        return stashHtml(looksLikeFilePath(c) ? fileCandidateHtml(c, c) : "<code>" + c + "</code>");
      });
    }
    const restoreStash = (html) => (stash.length ? html.replace(/\x00FC(\d+)\x00/g, (_m, i) => stash[Number(i)]) : html);
    if (s.includes("[") && s.includes("](")) {
      // 在强调语法前保护路径中的下划线和星号，允许带空格的 <路径>、成对括号和可选标题。
      s = s.replace(INLINE_LINK_RE, (raw, image, text, dest) => {
        const url = linkDestination(dest);
        if (image) {
          if (editable) return stashHtml(raw);
          const alt = restoreStash(text).replace(/<[^>]*>/g, "");
          return stashHtml(chatImagesEnabled ? chatImageHtml(alt, url) : alt);
        }
        if (!url || url.includes("\x00") || /^(?:mailto:|#)/i.test(url)) return stashHtml(raw);
        const label = emphasize(restoreStash(text).replace(/<[^>]*>/g, ""));
        if (/^https?:\/\//i.test(url)) return stashHtml(link(url, label || url, !label || text === url));
        if (LOCAL_ADDRESS_RE.test(url)) return stashHtml(link(`http://${url}`, label || url, false));
        if (editable) return stashHtml(raw);
        if (/^pi:\/\//i.test(url)) return stashHtml(moduleLinkHtml(url, label));
        return stashHtml(localTarget(url) ? fileCandidateHtml(url, label || basenameOf(url)) : label);
      });
      // 流式分片可能停在路径或查询参数中间，只显示说明，避免闪过长地址或 Base64。
      if (streaming && !editable) {
        s = s.replace(/(!?)\[([^\[\]\n]*)\]\((?:[^()\n]|\([^()\n]*\))*$/, (_raw, image, alt) => alt || (image ? "图片" : "链接"));
      }
    }
    if (!editable) {
      // bare urls（跳过尚未闭合的 Markdown 链接 `[文字](https://...` 中的 URL，防止流式闪烁）
      if (s.includes("://")) {
        BARE_URL_RE.lastIndex = 0;
        s = s.replace(BARE_URL_RE, (m, pre, raw, offset, full) => {
          if (pre === "(" && offset > 0 && full[offset - 1] === "]") return m;
          const match = raw.match(/^(.*?)([.,!?;:，。！？；：、]*)$/);
          const url = match[1];
          return pre + stashHtml(externalLinkHtml(url, url, true)) + match[2];
        });
      }
      // bare local dev addresses (localhost:5173, 127.0.0.1:8000/docs)
      if (s.includes(":")) {
        BARE_LOCAL_ADDRESS_RE.lastIndex = 0;
        s = s.replace(BARE_LOCAL_ADDRESS_RE, (_m, pre, raw) => {
          const match = raw.match(/^(.*?)([.,!?;:，。！？；：、]*)$/);
          return pre + stashHtml(externalLinkHtml(`http://${match[1]}`, match[1], true)) + match[2];
        });
      }
      // 裸 Windows 绝对路径（前缀不能是引号/等号，避免命中已生成 <a> 标签的属性值）
      if (s.includes("\\") || s.includes(":/")) {
        s = s.replace(
          /(^|[\s(（>：:“‘【《「])([A-Za-z]:[\\/][^\s\x00<>"'|?*，。！？；、]+)/g,
          (m, pre, p) => {
            const path = p.replace(/[.,;:!)\]）】」》”’]+$/, "");
            if (!looksLikeFilePath(path)) return m;
            return pre + stashHtml(fileCandidateHtml(path, basenameOf(path))) + p.slice(path.length);
          }
        );
      }
    }
    s = emphasize(s);
    // 还原 code span / chip 占位符
    if (stash.length) {
      s = s.replace(/\x00FC(\d+)\x00/g, (_m, i) => stash[Number(i)]);
    }
    return s;
  }

  const PLACEHOLDER = "\x00CODE";

  function extractCode(src, stash) {
    // 按行扫描围栏代码块（支持 ``` / ~~~ 以及 3 个以上反引号，避免被行内 ``` 误切断）
    const lines = String(src).replace(/\r\n?/g, "\n").split("\n");
    const out = [];
    let i = 0;
    while (i < lines.length) {
      const open = lines[i].match(/^[ \t]{0,3}(`{3,}|~{3,})([^\n`]*)$/);
      if (open) {
        const fenceChar = open[1][0];
        const fenceLen = open[1].length;
        const lang = (open[2] || "").trim();
        const closeRe = fenceCloseRegExp(fenceChar, fenceLen);
        const codeLines = [];
        let closed = false;
        i += 1;
        while (i < lines.length) {
          if (closeRe.test(lines[i])) {
            closed = true;
            i += 1;
            break;
          }
          codeLines.push(lines[i]);
          i += 1;
        }
        const idx = stash.length;
        stash.push({ lang, code: codeLines.join("\n"), closed });
        out.push(`${PLACEHOLDER}${idx}\x00`);
        continue;
      }
      out.push(lines[i]);
      i += 1;
    }
    return out.join("\n");
  }

  function isTableSeparator(line) {
    return /^\|?[\s:|-]+\|[\s:|-]*$/.test(line) && line.includes("-");
  }

  function splitRow(line) {
    let l = line.trim();
    if (l.startsWith("|")) l = l.slice(1);
    if (l.endsWith("|") && !l.endsWith("\\|")) l = l.slice(0, -1);
    const cells = [];
    let current = "";
    for (let i = 0; i < l.length; i++) {
      if (l[i] === "\\" && l[i + 1] === "|") {
        current += "|";
        i += 1;
        continue;
      }
      if (l[i] === "|") {
        cells.push(current.trim());
        current = "";
        continue;
      }
      current += l[i];
    }
    cells.push(current.trim());
    return cells;
  }

  function renderBlocks(text, stash, editable = false, streaming = false) {
    const lines = text.split("\n");
    const html = [];
    let i = 0;
    let para = [];
    const inline = (value) => renderInline(value, editable, streaming);

    function flushPara() {
      if (!para.length) return;
      html.push("<p>" + para.map(inline).join("<br>") + "</p>");
      para = [];
    }

    function listItem(line) {
      const match = /^([ \t]*)(?:[-*+]|(\d{1,9})[.)])\s+(.+)$/.exec(line);
      if (!match) return null;
      return {
        indent: match[1].replace(/\t/g, "    ").length,
        tag: match[2] ? "ol" : "ul",
        start: Number(match[2] || 1),
        text: match[3].trim(),
      };
    }

    // 保留嵌套层级和起始编号，代码块或插图将步骤分段后仍能从正确的数字继续。
    function renderList(first, depth = 0) {
      const start = first.start === 1 ? "" : ' start="' + first.start + '"';
      const items = [];
      let item = first;
      while (item && item.indent >= first.indent && item.tag === first.tag) {
        i++;
        let body = inline(escapeHtml(item.text));
        item = listItem(lines[i]);
        while (item && item.indent > first.indent && depth < 12) {
          body += renderList(item, depth + 1);
          item = listItem(lines[i]);
        }
        items.push("<li>" + body + "</li>");
      }
      return "<" + first.tag + start + ">" + items.join("") + "</" + first.tag + ">";
    }

    while (i < lines.length) {
      const line = lines[i];
      const trimmed = line.trim();

      // code placeholder line
      const phMatch = trimmed.match(/^\x00CODE(\d+)\x00$/);
      if (phMatch) {
        flushPara();
        const item = stash[Number(phMatch[1])];
        if (editable) {
          const language = item.lang ? ` class="language-${escapeHtml(item.lang)}"` : "";
          html.push(`<pre><code${language}>${escapeHtml(item.code)}</code></pre>`);
          i++;
          continue;
        }
        const language = item.lang ? `<span class="code-language">${escapeHtml(item.lang)}</span>` : "";
        const runnable = item.closed && runnableLanguages.has(item.lang.toLowerCase()) && commandText(item.code);
        const run = runnable
          ? `<button type="button" data-run-code data-tip="在终端中运行" aria-label="在终端中运行">${RUN_ICON}</button>`
          : "";
        const filePath = fencedFilePath(item);
        const body = filePath ? fileCandidateHtml(escapeHtml(filePath), escapeHtml(filePath)) : escapeHtml(item.code);
        const codeLines = item.code ? item.code.split("\n").length : 0;
        const wrap = !filePath
          ? `<button type="button" data-wrap-code data-tip="自动换行" aria-label="自动换行" aria-pressed="false">${WRAP_ICON}</button>`
          : "";
        html.push(
          `<pre class="code-block${item.lang ? "" : " code-block-plain"}${filePath ? " code-block-file" : ""}" data-code-lines="${codeLines}">` +
            `<div class="code-header">${language}<div class="code-actions" role="toolbar" aria-label="代码块操作">` +
            run +
            wrap +
            `<button type="button" data-copy data-tip="复制内容" aria-label="复制内容">${COPY_ICON}<span class="code-copy-label" aria-hidden="true">复制</span></button>` +
            `</div></div><code>${body}</code></pre>`
        );
        i++;
        continue;
      }

      if (!trimmed) {
        flushPara();
        i++;
        continue;
      }

      // heading
      const h = trimmed.match(/^(#{1,6})\s+(.*)$/);
      if (h) {
        flushPara();
        const level = h[1].length;
        html.push(`<h${level}>${inline(escapeHtml(h[2]))}</h${level}>`);
        i++;
        continue;
      }

      // hr
      if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
        flushPara();
        html.push("<hr>");
        i++;
        continue;
      }

      // blockquote
      if (trimmed.startsWith(">")) {
        flushPara();
        const quote = [];
        while (i < lines.length && lines[i].trim().startsWith(">")) {
          quote.push(lines[i].trim().replace(/^>\s?/, ""));
          i++;
        }
        html.push(`<blockquote>${renderBlocks(quote.join("\n"), stash, editable, streaming)}</blockquote>`);
        continue;
      }

      // table
      if (trimmed.includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1].trim())) {
        flushPara();
        const header = splitRow(trimmed);
        i += 2;
        const rows = [];
        while (i < lines.length && lines[i].trim().includes("|") && lines[i].trim()) {
          rows.push(splitRow(lines[i]));
          i++;
        }
        let t = '<div class="md-table-wrap" tabindex="0" role="region" aria-label="数据表格"><table><thead><tr>' + header.map((c) => `<th>${inline(escapeHtml(c))}</th>`).join("") + "</tr></thead><tbody>";
        for (const row of rows) {
          t += "<tr>" + row.map((c) => `<td>${inline(escapeHtml(c))}</td>`).join("") + "</tr>";
        }
        t += "</tbody></table></div>";
        html.push(t);
        continue;
      }

      const item = listItem(line);
      if (item) {
        flushPara();
        html.push(renderList(item));
        continue;
      }

      para.push(escapeHtml(line));
      i++;
    }
    flushPara();
    return html.join("\n");
  }

  function render(src, { editable = false, streaming = false } = {}) {
    if (!src) return "";
    const stash = [];
    const withoutCode = extractCode(String(src), stash);
    return renderBlocks(withoutCode, stash, editable, streaming);
  }

  function renderCached(src) {
    if (!src) return "";
    const source = String(src);
    const hit = renderCache.get(source);
    if (hit) {
      renderCache.delete(source);
      renderCache.set(source, hit);
      return hit.html;
    }
    const html = render(source);
    const weight = source.length + html.length;
    if (weight > RENDER_CACHE_MAX_CHARS) return html;
    renderCache.set(source, { html, weight });
    renderCacheChars += weight;
    while (renderCache.size > RENDER_CACHE_LIMIT || renderCacheChars > RENDER_CACHE_MAX_CHARS) {
      const oldest = renderCache.keys().next().value;
      renderCacheChars -= renderCache.get(oldest).weight;
      renderCache.delete(oldest);
    }
    return html;
  }

  function renderTableRowHtml(line, { streaming = false } = {}) {
    return "<tr>" + splitRow(line).map((c) => `<td>${renderInline(escapeHtml(c), false, streaming)}</td>`).join("") + "</tr>";
  }

  function renderListItemHtml(text, { streaming = false } = {}) {
    return renderInline(escapeHtml(text), false, streaming);
  }

  function isRunnableShell(lang) {
    return runnableLanguages.has(String(lang || "").toLowerCase());
  }

  function isPathFenceLang(lang) {
    return PATH_FENCE_LANGUAGES.has(String(lang || "").toLowerCase());
  }

  window.Markdown = {
    render,
    renderCached,
    escapeHtml,
    configure,
    commandText,
    localLinks,
    isTableSeparator,
    renderTableRowHtml,
    renderListItemHtml,
    isRunnableShell,
    isPathFenceLang,
    fileReference: (path, label) => fileCandidateHtml(escapeHtml(path), escapeHtml(label)),
  };
})();
