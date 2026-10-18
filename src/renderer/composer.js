"use strict";

// contenteditable 保留粘贴内容的语义格式；value 仍暴露 Markdown，兼容原有发送链路。
function installRichComposerInput(input) {
  if (!input || input.tagName === "TEXTAREA") return;
  const droppedTags = new Set(["SCRIPT", "STYLE", "META", "LINK", "IFRAME", "OBJECT", "EMBED", "SVG", "CANVAS"]);
  const blockTags = new Set(["ADDRESS", "ARTICLE", "ASIDE", "BLOCKQUOTE", "DIV", "FOOTER", "HEADER", "H1", "H2", "H3", "H4", "H5", "H6", "LI", "MAIN", "NAV", "OL", "P", "PRE", "SECTION", "TABLE", "UL"]);
  // Chromium 编辑兼容：零尺寸、无 src 的原子节点隔开粘贴格式，且原生重做能恢复光标。
  // 不塞空格/零宽字符，不发图片请求；空 alt 图片会被 sanitizeHtml 剔除，序列化也无正文。
  const typingBoundary = '<img data-composer-boundary width="0" height="0" alt="" draggable="false" aria-hidden="true">';
  const quoteSelector = 'blockquote[data-composer-quote="conversation"]';
  const quoteRemoveSelector = 'button[data-composer-quote-remove]';
  let pasteSeq = 0;
  let readOnly = false;

  function codeLanguage(node) {
    return node.querySelector("code")?.className.match(/(?:^|\s)language-([\w#+.-]+)(?=\s|$)/)?.[1] || "";
  }

  function cleanNode(node) {
    if (node.nodeType === Node.TEXT_NODE) {
      if (!node.data.trim() && node.parentNode && [...node.parentNode.children].some((child) => blockTags.has(child.tagName))) return null;
      return document.createTextNode(node.data);
    }
    if (node.nodeType !== Node.ELEMENT_NODE || droppedTags.has(node.tagName)) return null;
    if (node.matches(quoteRemoveSelector)) return null;
    if (node.tagName === "IMG") return node.alt ? document.createTextNode(node.alt) : null;
    if (node.tagName === "BR" || node.tagName === "HR") return document.createElement(node.tagName.toLowerCase());

    const children = document.createDocumentFragment();
    for (const child of node.childNodes) {
      const clean = cleanNode(child);
      if (clean) children.appendChild(clean);
    }

    const mapped = {
      B: "strong", STRONG: "strong", I: "em", EM: "em", DEL: "s", S: "s", STRIKE: "s",
      U: "u", CODE: "code", KBD: "code", SAMP: "code", PRE: "pre", BLOCKQUOTE: "blockquote",
      P: "p", DIV: "div", SECTION: "p", ARTICLE: "p", UL: "ul", OL: "ol", LI: "li",
      TABLE: "table", THEAD: "thead", TBODY: "tbody", TFOOT: "tfoot", TR: "tr", TH: "th", TD: "td",
      H1: "h1", H2: "h2", H3: "h3", H4: "h4", H5: "h5", H6: "h6", SUP: "sup", SUB: "sub",
    }[node.tagName];
    if (node.tagName === "A") {
      const href = node.getAttribute("href") || "";
      if (!/^(https?:|mailto:)/i.test(href)) return children;
      const link = document.createElement("a");
      link.href = href;
      link.appendChild(children);
      return link;
    }
    if (node.tagName === "PRE") {
      const pre = document.createElement("pre");
      const code = document.createElement("code");
      code.textContent = node.textContent || "";
      const language = codeLanguage(node);
      if (language) code.className = `language-${language}`;
      pre.appendChild(code);
      return pre;
    }
    if (["DIV", "SECTION", "ARTICLE"].includes(node.tagName) && [...node.children].some((child) => blockTags.has(child.tagName))) return children;
    if (mapped) {
      const element = document.createElement(mapped);
      if (node.matches(quoteSelector)) {
        if (!children.textContent.trim()) return null;
        element.dataset.composerQuote = "conversation";
      }
      element.appendChild(children);
      return element;
    }

    const style = node.style || {};
    const wrappers = [];
    if (/^(bold|bolder|[6-9]00)$/i.test(style.fontWeight || "")) wrappers.push("strong");
    if (/italic|oblique/i.test(style.fontStyle || "")) wrappers.push("em");
    if (/line-through/i.test(style.textDecoration || style.textDecorationLine || "")) wrappers.push("s");
    if (/underline/i.test(style.textDecoration || style.textDecorationLine || "")) wrappers.push("u");
    if (/mono|consolas|courier/i.test(style.fontFamily || "")) wrappers.push("code");
    let result = children;
    for (const tag of wrappers.reverse()) {
      const wrapper = document.createElement(tag);
      wrapper.appendChild(result);
      result = wrapper;
    }
    return result;
  }

  function sanitizeHtml(html, unwrapParagraph = false) {
    const template = document.createElement("template");
    template.innerHTML = String(html || "");
    const holder = document.createElement("div");
    for (const child of template.content.childNodes) {
      const clean = cleanNode(child);
      if (clean) holder.appendChild(clean);
    }
    // 单段落剪贴板只是行内片段的外壳，不能让 Chromium 在前后补换行。
    if (unwrapParagraph && holder.childNodes.length === 1 && holder.firstElementChild?.matches("p, div")) {
      return holder.firstElementChild.innerHTML;
    }
    return holder.innerHTML;
  }

  function inlineCode(text) {
    const longest = Math.max(0, ...((text.match(/`+/g) || []).map((part) => part.length)));
    const fence = "`".repeat(longest + 1);
    return `${fence}${text}${fence}`;
  }

  function tableMarkdown(table) {
    const rows = [...table.querySelectorAll("tr")].map((row) =>
      [...row.children].filter((cell) => cell.matches("th, td")).map((cell) => serializeChildren(cell).trim().replace(/\|/g, "\\|"))
    ).filter((row) => row.length);
    if (!rows.length) return "";
    const width = Math.max(...rows.map((row) => row.length));
    const line = (row) => `| ${Array.from({ length: width }, (_, index) => row[index] || "").join(" | ")} |`;
    return [line(rows[0]), line(Array(width).fill("---")), ...rows.slice(1).map(line)].join("\n");
  }

  function serializeNode(node) {
    if (node.nodeType === Node.TEXT_NODE) return node.data.replace(/\u00a0/g, " ");
    if (node.nodeType !== Node.ELEMENT_NODE) return "";
    if (node.matches(quoteRemoveSelector)) return "";
    const content = () => serializeChildren(node);
    switch (node.tagName) {
      case "BR": return "\n";
      case "HR": return "---";
      case "STRONG": case "B": return `**${content()}**`;
      case "EM": case "I": return `_${content()}_`;
      case "S": case "DEL": case "STRIKE": return `~~${content()}~~`;
      case "U": return `<u>${content()}</u>`;
      case "SUP": return `<sup>${content()}</sup>`;
      case "SUB": return `<sub>${content()}</sub>`;
      case "CODE": return node.parentElement && node.parentElement.tagName === "PRE" ? node.textContent : inlineCode(node.textContent || "");
      case "PRE": return `\`\`\`${codeLanguage(node)}\n${node.textContent || ""}\n\`\`\``;
      case "A": return `[${content()}](${node.getAttribute("href") || ""})`;
      case "BLOCKQUOTE": {
        if (node.matches(quoteSelector) && !node.textContent.trim()) return "";
        const quote = content().trim().split("\n").map((line) => `> ${line}`).join("\n");
        return node.dataset.composerQuote === "conversation" ? `引用会话内容：\n${quote}` : quote;
      }
      case "UL": case "OL": {
        const ordered = node.tagName === "OL";
        const lines = [...node.children].filter((child) => child.tagName === "LI").map((item, index) => {
          const body = serializeChildren(item).trim().replace(/\n/g, "\n  ");
          return `${ordered ? `${index + 1}.` : "-"} ${body}`;
        });
        return lines.join("\n");
      }
      case "LI": return content();
      case "TABLE": return tableMarkdown(node);
      case "H1": case "H2": case "H3": case "H4": case "H5": case "H6":
        return `${"#".repeat(Number(node.tagName[1]))} ${content().trim()}`;
      case "P": case "DIV":
        // Chromium 用 <div><br></div> 表示空行，BR 只是光标占位，不是第二个换行。
        return node.childNodes.length === 1 && node.firstChild.nodeName === "BR" ? "" : content();
      default: return content();
    }
  }

  function serializeChildren(node) {
    let value = "";
    let previousSeparator = null;
    for (const child of node.childNodes) {
      const text = serializeNode(child);
      const separator = child.nodeName === "DIV" ? "\n" : blockTags.has(child.nodeName) || child.nodeName === "HR" ? "\n\n" : "";
      if (!text && !separator) continue; // 忽略光标边界等无正文节点，但保留空行。
      if (previousSeparator !== null) value += separator.length > previousSeparator.length ? separator : previousSeparator;
      value += text;
      previousSeparator = separator;
    }
    return value;
  }

  function markdownValue(root = input) {
    return serializeChildren(root).replace(/\r/g, "");
  }

  function syncEmpty() {
    for (const quote of input.querySelectorAll(quoteSelector)) {
      if (quote.querySelector(quoteRemoveSelector)) continue;
      const button = document.createElement("button");
      button.type = "button";
      button.dataset.composerQuoteRemove = "";
      button.contentEditable = "false";
      button.setAttribute("aria-label", "删除整段引用");
      button.title = "删除整段引用";
      quote.prepend(button);
    }
    input.dataset.empty = String(!markdownValue().trim());
  }

  function removeQuote(quote) {
    if (readOnly) return;
    input.focus();
    // 临时作为行内原子节点删除，否则 Chromium 会留空壳或跳过首个不可编辑块。
    const display = quote.style.display;
    quote.contentEditable = "false";
    quote.style.display = "inline";
    const range = document.createRange();
    range.selectNode(quote);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    // 使用原生编辑命令，让删除、光标、input 事件与撤销保持一致。
    try { document.execCommand("delete"); }
    finally {
      quote.removeAttribute("contenteditable");
      quote.style.display = display;
    }
  }

  function deleteEmptyQuote(event) {
    if (readOnly || event.isComposing || !event.inputType.startsWith("delete")) return;
    const [target] = event.getTargetRanges();
    if (!target) return;
    const element = target.startContainer.nodeType === Node.ELEMENT_NODE ? target.startContainer : target.startContainer.parentElement;
    const quote = element.closest(quoteSelector);
    if (!quote || !quote.contains(target.endContainer)) return;
    const before = document.createRange();
    before.selectNodeContents(quote);
    before.setEnd(target.startContainer, target.startOffset);
    const after = document.createRange();
    after.selectNodeContents(quote);
    after.setStart(target.endContainer, target.endOffset);
    if (before.toString().trim() || after.toString().trim()) return;
    event.preventDefault();
    removeQuote(quote);
  }

  function selectionRange() {
    const selection = window.getSelection();
    if (!selection || !selection.rangeCount) return null;
    const range = selection.getRangeAt(0);
    return input.contains(range.commonAncestorContainer) || range.commonAncestorContainer === input ? range : null;
  }

  function markdownOffset(container, offset) {
    if (container !== input && !input.contains(container)) return markdownValue().length;
    const path = [];
    for (let node = container; node && node !== input; node = node.parentNode) path.unshift([...node.parentNode.childNodes].indexOf(node));
    const clone = input.cloneNode(true);
    let cloneContainer = clone;
    for (const index of path) cloneContainer = cloneContainer.childNodes[index];
    const marker = `\uFDD0${Math.random()}\uFDD1`;
    const range = document.createRange();
    const max = cloneContainer.nodeType === Node.TEXT_NODE ? cloneContainer.data.length : cloneContainer.childNodes.length;
    range.setStart(cloneContainer, Math.min(offset, max));
    range.collapse(true);
    range.insertNode(document.createTextNode(marker));
    const serialized = markdownValue(clone);
    const index = serialized.indexOf(marker);
    return index < 0 ? markdownValue().length : index;
  }

  function placeCaretAtEnd() {
    const range = document.createRange();
    range.selectNodeContents(input);
    range.collapse(false);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
  }

  function insertFragment(fragment) {
    let range = selectionRange();
    if (!range) {
      range = document.createRange();
      range.selectNodeContents(input);
      range.collapse(false);
    }
    range.deleteContents();
    const last = fragment.lastChild;
    range.insertNode(fragment);
    if (last) {
      range.setStartAfter(last);
      range.collapse(true);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
    }
  }

  function insertHtml(html, fallbackText = "") {
    const clean = sanitizeHtml(html, true);
    if (!clean) return insertText(fallbackText);
    const markerId = `composer-paste-${++pasteSeq}`;
    const insert = clean + typingBoundary.replace("<img ", `<img id="${markerId}" `);
    const before = input.innerHTML;
    try {
      document.execCommand("insertHTML", false, insert);
    } catch { /* Range fallback below */ }
    // Chromium 在中间插入不可编辑节点后可能返回 false，但 DOM 已改变。
    // 用本次边界确认插入并定位光标，不能按返回值重复执行 Range 兜底。
    const boundary = input.querySelector(`#${markerId}`);
    if (boundary) {
      const range = document.createRange();
      range.setStartAfter(boundary);
      range.collapse(true);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      syncEmpty();
      return true;
    }
    if (input.innerHTML !== before) return true;
    const template = document.createElement("template");
    template.innerHTML = insert;
    insertFragment(template.content);
    syncEmpty();
    return true;
  }

  function insertText(text) {
    if (!text) return false;
    try {
      if (document.execCommand("insertText", false, String(text))) return true;
    } catch { /* Range fallback below */ }
    insertFragment(document.createTextNode(String(text)));
    syncEmpty();
    return true;
  }

  Object.defineProperties(input, {
    value: {
      configurable: true,
      get: () => markdownValue(),
      set: (value) => {
        input.replaceChildren(document.createTextNode(String(value == null ? "" : value)));
        syncEmpty();
      },
    },
    readOnly: {
      configurable: true,
      get: () => readOnly,
      set: (value) => {
        readOnly = !!value;
        input.contentEditable = readOnly ? "false" : "true";
        input.setAttribute("aria-readonly", String(readOnly));
      },
    },
    selectionStart: {
      configurable: true,
      get: () => {
        const range = selectionRange();
        return range ? markdownOffset(range.startContainer, range.startOffset) : markdownValue().length;
      },
    },
    selectionEnd: {
      configurable: true,
      get: () => {
        const range = selectionRange();
        return range ? markdownOffset(range.endContainer, range.endOffset) : markdownValue().length;
      },
    },
  });

  input.setSelectionRange = (start, end = start) => {
    if (start <= 0 && end <= 0) {
      const range = document.createRange();
      range.selectNodeContents(input);
      range.collapse(true);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
    } else {
      placeCaretAtEnd();
    }
  };
  input.setRangeText = (replacement, start, end, selectionMode = "preserve") => {
    const range = selectionRange();
    if (range && input.selectionStart === start && input.selectionEnd === end) {
      range.deleteContents();
      const inserted = document.createTextNode(String(replacement));
      range.insertNode(inserted);
      range.selectNode(inserted);
      if (selectionMode !== "select") range.collapse(selectionMode === "start");
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      syncEmpty();
      return;
    }
    const value = markdownValue();
    input.value = value.slice(0, start) + replacement + value.slice(end);
    input.setSelectionRange(start + String(replacement).length, start + String(replacement).length);
  };
  input.insertClipboardHtml = insertHtml;
  input.insertPlainText = insertText;
  input.getRichHtml = () => sanitizeHtml(input.innerHTML);
  input.setRichHtml = (html) => {
    const template = document.createElement("template");
    const clean = sanitizeHtml(html);
    template.innerHTML = clean ? clean + typingBoundary : "";
    input.replaceChildren(template.content);
    syncEmpty();
  };
  input.addEventListener("mousedown", (event) => {
    if (event.target.closest(quoteRemoveSelector)) event.preventDefault();
  });
  input.addEventListener("click", (event) => {
    const button = event.target.closest(quoteRemoveSelector);
    if (button) removeQuote(button.closest(quoteSelector));
  });
  input.addEventListener("beforeinput", deleteEmptyQuote);
  input.addEventListener("input", syncEmpty);
  syncEmpty();
}

installRichComposerInput(els.input);

// ---------------------------------------------------------------------------
// 附件：图片（base64 直发）+ 文件（路径引用，pi 用工具读取）
// ---------------------------------------------------------------------------

let attachSeq = 0;

const IMAGE_MIME_BY_EXT = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg",
  gif: "image/gif", webp: "image/webp", bmp: "image/bmp", avif: "image/avif",
};

const DB_REF_TYPE_LABELS = {
  mysql: "MySQL", postgres: "PostgreSQL", sqlite: "SQLite",
  pglite: "PGlite", oracle: "Oracle", clickhouse: "ClickHouse",
};
const DB_REF_ICON = '<svg viewBox="0 0 16 16"><ellipse cx="8" cy="3.6" rx="5.4" ry="2.2"/><path d="M2.6 3.6v8.8c0 1.2 2.4 2.2 5.4 2.2s5.4-1 5.4-2.2V3.6"/><path d="M2.6 8c0 1.2 2.4 2.2 5.4 2.2s5.4-1 5.4-2.2"/></svg>';
const CHAT_REF_ICON = '<svg viewBox="0 0 16 16"><path d="M2.5 3.5a2 2 0 012-2h7a2 2 0 012 2v6a2 2 0 01-2 2H6l-3.5 3v-11z" stroke-linejoin="round"/></svg>';
const PROJECT_REF_ICON = '<svg viewBox="0 0 16 16"><path d="M2.5 4.5a1 1 0 011-1h2.6a1 1 0 01.8.4l.7 1a1 1 0 00.8.4h5.1a1 1 0 011 1v5.3a1 1 0 01-1 1h-10a1 1 0 01-1-1V4.5z" stroke-linejoin="round"/></svg>';
const FILE_REF_ICON = '<svg viewBox="0 0 16 16"><path d="M4 1.8h5l3 3V14H4z" stroke-linejoin="round"/><path d="M9 1.8v3h3"/></svg>';
const SKILL_REF_ICON = '<svg viewBox="0 0 16 16"><path d="M8 1.8l1.1 3.1L12.2 6 9.1 7.1 8 10.2 6.9 7.1 3.8 6l3.1-1.1L8 1.8zM12.5 10l.6 1.7 1.7.6-1.7.6-.6 1.7-.6-1.7-1.7-.6 1.7-.6.6-1.7z" stroke-linejoin="round"/></svg>';

// 文件类型 → 中文标签 + 徽标配色（Excel/Word/PDF 等一目了然）
const FILE_KINDS = [
  { exts: ["xls", "xlsx", "xlsm", "csv", "tsv", "ods"], label: "表格", cls: "excel" },
  { exts: ["doc", "docx", "odt", "rtf", "pages"], label: "文档", cls: "word" },
  { exts: ["ppt", "pptx", "key"], label: "演示", cls: "ppt" },
  { exts: ["pdf"], label: "PDF", cls: "pdf" },
  { exts: ["zip", "rar", "7z", "tar", "gz", "bz2"], label: "压缩包", cls: "archive" },
  { exts: ["mp3", "wav", "flac", "aac", "ogg", "m4a"], label: "音频", cls: "media" },
  { exts: ["mp4", "mov", "avi", "mkv", "webm"], label: "视频", cls: "media" },
  { exts: ["txt", "md", "markdown", "log"], label: "文本", cls: "text" },
];

function extOf(name) {
  const i = String(name || "").lastIndexOf(".");
  return i >= 0 ? String(name).slice(i + 1).toLowerCase() : "";
}

function fileKind(ext) {
  for (const k of FILE_KINDS) if (k.exts.includes(ext)) return k;
  return { label: "文件", cls: "generic" };
}

function fmtSize(bytes) {
  if (bytes == null || isNaN(bytes)) return "";
  if (bytes < 1024) return bytes + " B";
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + " KB";
  if (bytes < 1024 * 1024 * 1024) return (bytes / 1024 / 1024).toFixed(1) + " MB";
  return (bytes / 1024 / 1024 / 1024).toFixed(2) + " GB";
}

function baseName(p) {
  return String(p || "").split(/[\\/]/).pop() || p;
}

function timestampName() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function currentModelSupportsImages() {
  const m = state.session && state.session.model;
  if (!m || !Array.isArray(m.input)) return true; // 信息缺失时不阻止
  return m.input.includes("image");
}

const MAX_IMAGE_DIM = 1568; // 模型视觉输入推荐的最大边长
const MAX_IMAGE_B64 = 10 * 1024 * 1024; // base64 字符数上限（约 7.5MB 原始数据）

function loadImageEl(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = reject;
    img.src = src;
  });
}

/** 缩放过大图片；体积仍过大时转 JPEG。返回 { data, mimeType, dataUrl } */
async function normalizeImage(dataUrl) {
  try {
    const img = await loadImageEl(dataUrl);
    let mime = dataUrl.slice(5, dataUrl.indexOf(";")) || "image/png";
    let outUrl = dataUrl;
    const profile = state.session?.model?.inputLimits?.images?.resize || {};
    const width = Number(profile.maxWidth) > 0 ? Number(profile.maxWidth) : MAX_IMAGE_DIM;
    const height = Number(profile.maxHeight) > 0 ? Number(profile.maxHeight) : MAX_IMAGE_DIM;
    const budget = Number(profile.maxBytes) > 0 ? Math.min(MAX_IMAGE_B64, Number(profile.maxBytes)) : MAX_IMAGE_B64;
    const scale = Math.min(1, width / img.naturalWidth, height / img.naturalHeight);
    if (scale < 1 || dataUrl.length > budget) {
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
      canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
      canvas.getContext("2d").drawImage(img, 0, 0, canvas.width, canvas.height);
      outUrl = canvas.toDataURL("image/png");
      mime = "image/png";
      if (outUrl.length > budget) {
        const quality = Number.isFinite(profile.jpegQuality) ? Math.max(0.05, Math.min(1, profile.jpegQuality / 100)) : 0.85;
        outUrl = canvas.toDataURL("image/jpeg", quality);
        mime = "image/jpeg";
        while (outUrl.length > budget && canvas.width > 1 && canvas.height > 1) {
          const previous = await loadImageEl(outUrl);
          canvas.width = Math.max(1, Math.floor(canvas.width * 0.75));
          canvas.height = Math.max(1, Math.floor(canvas.height * 0.75));
          canvas.getContext("2d").drawImage(previous, 0, 0, canvas.width, canvas.height);
          outUrl = canvas.toDataURL("image/jpeg", quality);
        }
        if (outUrl.length > budget) throw new Error("图片配置的体积上限过小");
      }
    }
    return { data: outUrl.slice(outUrl.indexOf(",") + 1), mimeType: mime, dataUrl: outUrl };
  } catch {
    return null;
  }
}

async function addImageAttachment(dataUrl, name) {
  const norm = await normalizeImage(dataUrl);
  if (!norm) {
    toast("图片读取失败", "error");
    return;
  }
  if (norm.data.length > MAX_IMAGE_B64) {
    toast("图片过大，无法附加", "warning");
    return;
  }
  state.pendingAttachments.push({
    id: ++attachSeq,
    kind: "image",
    name: name || `图片-${timestampName()}.png`,
    size: Math.round((norm.data.length * 3) / 4),
    data: norm.data,
    mimeType: norm.mimeType,
    previewUrl: norm.dataUrl,
  });
  renderAttachTray();
}

/** 按路径添加附件：图片文件转 base64（模型直接看图），其余文件以路径引用 */
async function addPathAttachment(p, knownSize) {
  const name = baseName(p);
  const ext = extOf(name);
  const stat = Number.isFinite(knownSize) ? { size: knownSize } : await api.fileStat(p);
  if (!stat) {
    toast(`文件不存在：${name}`, "error");
    return;
  }
  if (IMAGE_MIME_BY_EXT[ext]) {
    const res = await api.readFileBase64(p);
    if (res && res.ok) {
      await addImageAttachment(`data:${IMAGE_MIME_BY_EXT[ext]};base64,${res.data}`, name);
      return;
    }
    // 读取失败（如超过 30MB）→ 退化为路径引用
  }
  if (state.pendingAttachments.some((a) => a.kind === "file" && a.path === p)) return;
  const kind = fileKind(ext);
  state.pendingAttachments.push({
    id: ++attachSeq,
    kind: "file",
    name,
    path: p,
    size: stat.size,
    ext,
    typeLabel: kind.label,
    kindCls: kind.cls,
  });
  renderAttachTray();
}

function addBrowserFile(file) {
  const ext = extOf(file.name);
  if (file.type.startsWith("image/") || IMAGE_MIME_BY_EXT[ext]) {
    const reader = new FileReader();
    reader.onload = () => addImageAttachment(reader.result, file.name);
    reader.readAsDataURL(file);
    return;
  }
  const osPath = api.getPathForFile(file);
  if (osPath) addPathAttachment(osPath, file.size);
  else toast(`无法获取文件路径：${file.name}`, "warning");
}

function databaseScopeLabel(ref) {
  if (ref.kind === "table") return [ref.group, ref.table].filter(Boolean).join(".") || ref.table || "表";
  if (ref.kind === "db") return `数据库 ${ref.group || "(未命名)"}`;
  if (ref.kind === "schema") return `Schema ${ref.group || "(未命名)"}`;
  return "当前可见结构";
}

function databaseReferenceKey(ref) {
  return [ref.sourceId, ref.refKind || ref.kind || "source", ref.group || "", ref.table || ""].join("\u0000");
}

function addDatabaseReference(ref) {
  if (!ref || !ref.sourceId) return false;
  const normalized = {
    sourceId: String(ref.sourceId),
    kind: ["source", "db", "schema", "table"].includes(ref.kind) ? ref.kind : "source",
    group: ref.group ? String(ref.group) : "",
    groupKind: ref.groupKind === "schema" ? "schema" : "db",
    table: ref.table ? String(ref.table) : "",
  };
  if (state.pendingAttachments.some((att) => att.kind === "database" && databaseReferenceKey(att) === databaseReferenceKey(normalized))) {
    toast("该数据库范围已在输入区", "info", 1600);
    return false;
  }
  if (state.pendingAttachments.filter((att) => att.kind === "database").length >= 5) {
    toast("每条消息最多引用 5 个数据库范围", "warning");
    return false;
  }
  state.pendingAttachments.push({
    id: ++attachSeq,
    kind: "database",
    refKind: normalized.kind,
    name: String(ref.name || "未命名数据源"),
    type: String(ref.type || ""),
    scopeLabel: databaseScopeLabel(normalized),
    sourceId: normalized.sourceId,
    group: normalized.group,
    groupKind: normalized.groupKind,
    table: normalized.table,
  });
  renderAttachTray();
  hideDbRefPopover();
  els.input.focus();
  toast(`已引用数据库「${ref.name || "未命名数据源"}」`, "info", 1600);
  return true;
}

const ICON_X_SM = '<svg viewBox="0 0 16 16"><path d="M4.5 4.5l7 7M11.5 4.5l-7 7" stroke-linecap="round"/></svg>';

function renderAttachTray() {
  const atts = state.pendingAttachments;
  els.attachTray.classList.toggle("hidden", !atts.length);
  els.attachTray.innerHTML = "";
  if (typeof updateSendEnabled === "function") updateSendEnabled();
  for (const att of atts) {
    const chip = document.createElement("div");
    chip.className = `attach-chip ${att.kind}`;
    if (att.kind === "image") {
      chip.innerHTML =
        `<button type="button" class="attach-thumb" data-image-preview aria-label="放大查看 ${escapeHtml(att.name)}"><img src="${att.previewUrl}" alt="${escapeHtml(att.name)}"></button>` +
        `<span class="attach-meta"><span class="attach-name" data-tip="${escapeHtml(att.name)}">${escapeHtml(att.name)}</span>` +
        `<span class="attach-sub">${escapeHtml(fmtSize(att.size))}</span></span>`;
    } else if (att.kind === "database") {
      chip.innerHTML =
        `<span class="attach-db-badge">${DB_REF_ICON}</span>` +
        `<span class="attach-meta"><span class="attach-name" data-tip="${escapeHtml(att.name)}">${escapeHtml(att.name)}</span>` +
        `<span class="attach-sub">${escapeHtml(DB_REF_TYPE_LABELS[att.type] || att.type || "数据库")} · ${escapeHtml(att.scopeLabel)}</span></span>`;
    } else if (att.kind === "context-reference") {
      const isSession = att.referenceKind === "session";
      const isSkill = att.referenceKind === "skill";
      const isFile = att.referenceKind === "file";
      const isDirectory = att.referenceKind === "directory";
      const referenceType = isSession ? "对话" : isSkill ? "Skill" : isFile ? "文件" : isDirectory ? "目录" : "项目";
      const referenceIcon = isSession ? CHAT_REF_ICON : isSkill ? SKILL_REF_ICON : isFile ? FILE_REF_ICON : PROJECT_REF_ICON;
      chip.innerHTML =
        `<span class="attach-context-badge ${att.referenceKind}">${referenceIcon}</span>` +
        `<span class="attach-meta"><span class="attach-name" data-tip="${escapeHtml(att.target)}">${escapeHtml(att.name)}</span>` +
        `<span class="attach-sub">${referenceType}${att.description ? ` · ${escapeHtml(att.description)}` : ""}</span></span>`;
    } else {
      const badge = (att.ext || "file").slice(0, 4).toUpperCase();
      chip.innerHTML =
        `<span class="attach-badge ${att.kindCls}">${escapeHtml(badge)}</span>` +
        `<span class="attach-meta"><span class="attach-name" data-tip="${escapeHtml(att.path)}">${escapeHtml(att.name)}</span>` +
        `<span class="attach-sub">${escapeHtml(att.typeLabel)} · ${escapeHtml(fmtSize(att.size))}</span></span>`;
    }
    const rm = document.createElement("button");
    rm.className = "attach-remove";
    PiTooltip.setText(rm, att.kind === "database" ? "移除数据库引用" : att.kind === "context-reference" ? "移除引用" : "移除附件");
    rm.innerHTML = ICON_X_SM;
    rm.addEventListener("click", () => {
      state.pendingAttachments = state.pendingAttachments.filter((a) => a.id !== att.id);
      renderAttachTray();
      els.input.focus();
    });
    chip.appendChild(rm);
    els.attachTray.appendChild(chip);
  }
}

// --- 粘贴：截图/复制的图片走 clipboardData；资源管理器复制的文件问主进程 ------

function clipboardEmbeddedImages(html) {
  const template = document.createElement("template");
  template.innerHTML = html;
  const images = [...template.content.querySelectorAll("img")].filter((image) =>
    /^data:image\/(png|jpeg|gif|webp|bmp|avif);base64,[A-Za-z0-9+/]+={0,2}$/.test(image.getAttribute("src") || ""));
  const sources = images.map((image) => image.getAttribute("src"));
  for (const image of images) image.remove();
  return { sources, html: template.innerHTML };
}

// 外部复制（终端、编辑器、整段网页选择）常在末尾附带换行/空行，粘贴后不应多出一行。
function trimPasteBreak(text, html) {
  const plain = String(text || "").replace(/\r\n?/g, "\n").replace(/\n+$/, "");
  if (!html) return { text: plain, html };
  const template = document.createElement("template");
  template.innerHTML = html;
  trimEmptyTail(template.content);
  return { text: plain, html: template.innerHTML };
}

function trimEmptyTail(node) {
  for (let last = node.lastChild; last;) {
    const emptyBlock = /^(P|DIV)$/.test(last.nodeName) && !last.textContent.trim() &&
      !last.querySelector("img, hr, table, ul, ol, pre, blockquote");
    if (last.nodeType === Node.TEXT_NODE && !last.data.trim()) last.remove();
    else if (last.nodeType === Node.ELEMENT_NODE && (last.nodeName === "BR" || emptyBlock)) last.remove();
    else if (last.nodeType === Node.ELEMENT_NODE && last.nodeName !== "PRE" && last.querySelector("br, p, div")) {
      trimEmptyTail(last);
      return;
    } else return;
    last = node.lastChild;
  }
}

function insertClipboardContent(html, text) {
  const template = document.createElement("template");
  template.innerHTML = html;
  const formatted = "h1, h2, h3, h4, h5, h6, strong, b, em, i, s, del, strike, u, code, pre, a, blockquote, ul, ol, table, hr, sup, sub";
  // 网页已有语义格式时保留；纯文本及编辑器的无语义 HTML 才解析 Markdown。
  if (text && !template.content.querySelector(formatted)) {
    template.innerHTML = Markdown.render(text.replace(/\r\n?/g, "\n"), { editable: true });
    if (template.content.querySelector(formatted)) {
      const first = template.content.firstElementChild;
      html = template.content.childElementCount === 1 && first.tagName === "P" ? first.innerHTML : template.innerHTML;
    }
  }
  if (html) els.input.insertClipboardHtml(html, text);
  else if (text) els.input.insertPlainText(text);
  els.input.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertFromPaste", data: text }));
}

els.input.addEventListener("paste", (e) => {
  const cd = e.clipboardData;
  if (!cd) return;
  const embedded = clipboardEmbeddedImages(cd.getData("text/html"));
  const { text, html } = trimPasteBreak(cd.getData("text/plain") || cd.getData("text"), embedded.html);
  const fileItems = [...(cd.items || [])].filter((i) => i.kind === "file");
  if (embedded.sources.length || fileItems.length) {
    e.preventDefault();
    insertClipboardContent(html, text);
    // HTML 和原生图像是同一内容的两种格式，不能重复附加。
    for (const item of fileItems) {
      if (embedded.sources.length && item.type.startsWith("image/")) continue;
      const file = item.getAsFile();
      if (!file) continue;
      addBrowserFile(file);
    }
    (async () => {
      for (const source of embedded.sources) await addImageAttachment(source);
    })();
    return;
  }
  if (html || text) {
    e.preventDefault();
    insertClipboardContent(html, text);
    return;
  }
  // 剪贴板没有文本也没有文件项 → 可能是资源管理器里复制的文件（CF_HDROP）
  if (!text) {
    e.preventDefault();
    (async () => {
      const paths = await api.readClipboardFiles();
      if (paths && paths.length) {
        for (const p of paths) await addPathAttachment(p);
        return;
      }
      // 兜底：某些截图工具只写图像数据，渲染进程 paste 事件拿不到
      const dataUrl = await api.readClipboardImage();
      if (dataUrl) addImageAttachment(dataUrl, `截图-${timestampName()}.png`);
    })();
  }
});

// --- 拖拽：全窗口放置，虚线遮罩提示 --------------------------------------------

let dragDepth = 0;

function eventHasFiles(e) {
  return e.dataTransfer && [...(e.dataTransfer.types || [])].includes("Files");
}

window.addEventListener("dragenter", (e) => {
  if (!eventHasFiles(e)) return;
  e.preventDefault();
  dragDepth++;
  els.dropOverlay.classList.remove("hidden");
});
window.addEventListener("dragover", (e) => {
  if (eventHasFiles(e)) e.preventDefault();
});
window.addEventListener("dragleave", (e) => {
  if (!eventHasFiles(e)) return;
  dragDepth = Math.max(0, dragDepth - 1);
  if (!dragDepth) els.dropOverlay.classList.add("hidden");
});
window.addEventListener("drop", (e) => {
  if (!eventHasFiles(e)) return;
  e.preventDefault();
  dragDepth = 0;
  els.dropOverlay.classList.add("hidden");
  for (const file of [...(e.dataTransfer.files || [])]) {
    addBrowserFile(file);
  }
  els.input.focus();
});

// --- 回形针：系统文件选择器 -----------------------------------------------------

els.btnAttach.addEventListener("click", async () => {
  const paths = await api.pickFiles();
  for (const p of paths || []) await addPathAttachment(p);
  els.input.focus();
});

// --- 数据库引用选择器 ----------------------------------------------------------

let dbRefSources = [];

function hideDbRefPopover() {
  els.dbRefPopover.classList.add("hidden");
  els.btnDbRef.classList.remove("active");
}

function databaseSourceDescription(source) {
  if (source.type === "sqlite") return source.filePath || "SQLite 文件";
  if (source.type === "pglite") return "内置本地沙箱";
  const endpoint = `${source.host || "127.0.0.1"}${source.port ? `:${source.port}` : ""}`;
  return source.database ? `${endpoint} · ${source.database}` : endpoint;
}

function renderDbRefSourceRows(query) {
  const list = els.dbRefPopover.querySelector(".db-ref-list");
  if (!list) return;
  const needle = String(query || "").trim().toLowerCase();
  const visible = dbRefSources.filter((source) =>
    [source.name, source.type, source.host, source.database, source.filePath]
      .some((value) => String(value || "").toLowerCase().includes(needle))
  );
  if (!visible.length) {
    list.innerHTML = `<div class="db-ref-empty">${dbRefSources.length ? "没有匹配的数据源" : "暂无已保存的数据源"}</div>`;
    return;
  }
  list.innerHTML = visible.map((source) => `
    <button class="db-ref-row" data-source-id="${escapeHtml(source.id)}">
      <span class="db-ref-row-icon">${DB_REF_ICON}</span>
      <span class="db-ref-row-copy">
        <span class="db-ref-row-name">${escapeHtml(source.name || "未命名数据源")}</span>
        <span class="db-ref-row-desc">${escapeHtml(databaseSourceDescription(source))}</span>
      </span>
      <span class="db-ref-row-type">${escapeHtml(DB_REF_TYPE_LABELS[source.type] || source.type || "DB")}</span>
    </button>`).join("");
}

async function showDbRefPopover() {
  if (window.SshManager) window.SshManager.hideReferencePicker();
  els.btnDbRef.classList.add("active");
  els.dbRefPopover.classList.remove("hidden");
  els.dbRefPopover.innerHTML = `
    <div class="db-ref-pop-head"><span>引用数据库</span><button data-db-ref-open data-tip="打开数据库管理">${DB_REF_ICON}</button></div>
    <input class="db-ref-search" type="search" placeholder="搜索已保存的数据源" spellcheck="false" />
    <div class="db-ref-list"><div class="db-ref-empty"><span class="db-ref-spinner"></span>正在读取…</div></div>`;
  const result = await api.dbListSources();
  if (els.dbRefPopover.classList.contains("hidden")) return;
  dbRefSources = result && result.ok && Array.isArray(result.sources) ? result.sources : [];
  renderDbRefSourceRows("");
  const input = els.dbRefPopover.querySelector(".db-ref-search");
  if (input) input.focus();
  if (!result || !result.ok) toast(`读取数据库列表失败：${(result && result.error) || "未知错误"}`, "error");
}

els.btnDbRef.addEventListener("click", (event) => {
  event.stopPropagation();
  if (!els.dbRefPopover.classList.contains("hidden")) hideDbRefPopover();
  else showDbRefPopover();
});

els.dbRefPopover.addEventListener("input", (event) => {
  if (event.target.classList.contains("db-ref-search")) renderDbRefSourceRows(event.target.value);
});

els.dbRefPopover.addEventListener("click", (event) => {
  event.stopPropagation();
  const row = event.target.closest("[data-source-id]");
  if (row) {
    const source = dbRefSources.find((entry) => entry.id === row.dataset.sourceId);
    if (source) addDatabaseReference({ sourceId: source.id, name: source.name, type: source.type, kind: "source" });
    return;
  }
  if (event.target.closest("[data-db-ref-open]")) {
    hideDbRefPopover();
    if (window.WorkspaceTabs) WorkspaceTabs.newDbTab();
  }
});

document.addEventListener("click", (event) => {
  if (!event.target.closest("#btn-db-ref, #db-ref-popover")) hideDbRefPopover();
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && !els.dbRefPopover.classList.contains("hidden")) hideDbRefPopover();
});

// ---------------------------------------------------------------------------
// 输入区
// ---------------------------------------------------------------------------

let contextReferenceItems = [];
let contextReferenceIndex = 0;
let contextReferenceTrigger = null;
let workspaceReferenceItems = [];
let workspaceReferenceQuery = "";
let workspaceReferenceCwd = "";
let workspaceReferenceRequest = 0;

function contextReferenceVisible() {
  return !els.contextRefPopup.classList.contains("hidden");
}

function hideContextReferencePopup() {
  els.contextRefPopup.classList.add("hidden");
  els.contextRefPopup.replaceChildren();
  contextReferenceItems = [];
  contextReferenceIndex = 0;
  contextReferenceTrigger = null;
  workspaceReferenceRequest++;
}

function findContextReferenceTrigger() {
  const input = els.input;
  const caret = input.selectionStart == null ? input.value.length : input.selectionStart;
  if (input.selectionEnd !== caret) return null;
  const match = input.value.slice(0, caret).match(/(^|[\s(])@([^\s@\[\]]*)$/);
  if (!match) return null;
  return { start: caret - match[2].length - 1, end: caret, query: match[2] };
}

function contextReferenceKey(kind, target) {
  return `${kind}\u0000${target}`;
}

function selectedContextReferenceKeys() {
  return new Set(state.pendingAttachments
    .filter((attachment) => attachment.kind === "context-reference")
    .map((attachment) => contextReferenceKey(attachment.referenceKind, attachment.target)));
}

// @ 引用分两步：先选类型（文件 / 目录 / 对话 / 项目 / Skill），选中后在输入框写入「类型:」前缀，
// 再在该类型内搜索。也可以直接手打前缀，如 @f:xx、@chat:xx、@项目：xx，中英文冒号都可以；
// 不带前缀直接输入关键词时，仍按全部类别混合搜索，并把名称匹配的类型排在最前。
const CONTEXT_REFERENCE_SCOPES = [
  { key: "file", label: "文件", prefix: "文件:", description: "当前项目中的文件", aliases: ["file", "files", "f", "文件"] },
  { key: "directory", label: "目录", prefix: "目录:", description: "当前项目中的目录", aliases: ["dir", "dirs", "d", "目录"] },
  { key: "session", label: "对话", prefix: "对话:", description: "所有项目的历史对话", aliases: ["chat", "chats", "session", "sessions", "c", "对话", "会话"] },
  { key: "project", label: "项目", prefix: "项目:", description: "已添加的项目", aliases: ["project", "projects", "proj", "p", "项目"] },
  { key: "skill", label: "Skill", prefix: "skill:", description: "为本条消息启用一个 Skill", aliases: ["skill", "skills", "技能"] },
];

function parseContextReferenceQuery(query) {
  const rawQuery = String(query || "").trim();
  // 兼容旧写法：单独输入 @skill / @skills 直接进入 Skill 列表
  if (/^skills?$/i.test(rawQuery)) return { scope: "skill", needle: "" };
  const match = /^([^:：]+)[:：](.*)$/.exec(rawQuery);
  const alias = match && match[1].toLocaleLowerCase();
  const scope = alias && CONTEXT_REFERENCE_SCOPES.find((item) => item.aliases.includes(alias));
  if (!scope) return { scope: "all", needle: rawQuery };
  return { scope: scope.key, needle: match[2].trim() };
}

function contextReferenceCandidates(query) {
  const rawQuery = String(query || "").trim();
  const { scope, needle: scopedNeedle } = parseContextReferenceQuery(rawQuery);
  const scoped = scope !== "all";
  const inScope = (key) => scope === "all" || scope === key;
  const needle = scopedNeedle.toLocaleLowerCase();
  const selected = selectedContextReferenceKeys();
  // 第一步：没有选类型时只列类型；输入了关键词则把名称匹配的类型放在混合结果前面
  const scopes = scoped ? [] : CONTEXT_REFERENCE_SCOPES
    .filter((item) => !needle || [item.label, ...item.aliases].some((name) => name.toLocaleLowerCase().startsWith(needle)))
    .map((item) => ({ kind: "scope", target: item.key, label: item.label, description: item.description, hint: `@${item.prefix}` }));
  if (!scoped && !needle) return { scopes, files: [], directories: [], sessions: [], projects: [], skills: [], scope };
  const matches = (...values) => !needle || values.some((value) => String(value || "").toLocaleLowerCase().includes(needle));
  // 按匹配程度排序再截断：标题前缀 > 标题包含 > 名称 > 项目/路径；同档保持最近优先，
  // 否则较早的精确匹配会被大量"标题里顺带出现关键词"的新对话挤出列表。
  const sessionRank = (session) => {
    if (!needle) return 0;
    const title = String(session.title || "").toLocaleLowerCase();
    if (title.startsWith(needle)) return 0;
    if (title.includes(needle)) return 1;
    if (String(session.name || "").toLocaleLowerCase().includes(needle)) return 2;
    return 3;
  };
  const sessions = (inScope("session") ? state.sessions : [])
    .filter((session) => session.file && session.file !== state.activeFile)
    .filter((session) => !selected.has(contextReferenceKey("session", session.file)))
    .filter((session) => matches(session.title, session.name, session.cwd, projectName(session.cwd || "")))
    .map((session, order) => ({ session, order, rank: sessionRank(session) }))
    .sort((a, b) => a.rank - b.rank || a.order - b.order)
    .map((entry) => entry.session)
    .slice(0, scoped ? 40 : needle ? 8 : 5)
    .map((session) => ({
      kind: "session",
      target: session.file,
      label: session.title || "未命名对话",
      description: [projectName(session.cwd || ""), fmtTime(session.mtime)].filter(Boolean).join(" · "),
      cwd: session.cwd || "",
    }));
  const projects = (inScope("project") ? state.projects : [])
    .filter((cwd) => !selected.has(contextReferenceKey("project", cwd)))
    .filter((cwd) => matches(projectName(cwd), cwd))
    .slice(0, scoped ? 40 : needle ? 8 : 5)
    .map((cwd) => ({ kind: "project", target: cwd, label: projectName(cwd), description: cwd, cwd }));
  const workspace = !(inScope("file") || inScope("directory")) || workspaceReferenceQuery !== rawQuery || workspaceReferenceCwd !== state.cwd
    ? []
    : workspaceReferenceItems.filter((item) => !selected.has(contextReferenceKey(item.kind, item.target)));
  const files = inScope("file") ? workspace.filter((item) => item.kind === "file").slice(0, scoped ? 40 : 12) : [];
  const directories = inScope("directory") ? workspace.filter((item) => item.kind === "directory").slice(0, scoped ? 40 : 10) : [];
  const skills = (inScope("skill") ? state.commands : [])
    .filter((command) => command && command.source === "skill" && command.name && command.name.startsWith("skill:"))
    .filter((command) => /^skill:[^\s]{1,200}$/.test(command.name))
    .filter((command) => !selected.has(contextReferenceKey("skill", command.name)))
    .filter((command) => matches(command.name.slice("skill:".length), command.description, command.sourceInfo && command.sourceInfo.path))
    .slice(0, scoped ? 50 : needle ? 10 : 7)
    .map((command) => ({
      kind: "skill",
      target: command.name,
      label: command.name.slice("skill:".length),
      description: command.description || "Skill",
      cwd: command.sourceInfo && command.sourceInfo.path || "",
    }));
  return { scopes, files, directories, sessions, projects, skills, scope };
}

function contextReferenceHeaderHtml(scopeKey, needle) {
  const scope = CONTEXT_REFERENCE_SCOPES.find((item) => item.key === scopeKey);
  if (scope) {
    return '<div class="context-ref-header">' +
      `<button type="button" class="context-ref-back" data-context-ref-back data-tip="返回选择类型">` +
      `<svg viewBox="0 0 16 16"><path d="M10 3.5 5.5 8l4.5 4.5" stroke-linecap="round" stroke-linejoin="round"/></svg>${escapeHtml(scope.label)}</button>` +
      `<span>${needle ? "Enter 选择" : "输入以筛选 · ⌫ 返回"}</span></div>`;
  }
  return `<div class="context-ref-header"><span>引用上下文</span><span>${needle ? "Enter 选择" : "选择类型"}</span></div>`;
}

const CONTEXT_REFERENCE_EMPTY_TEXT = {
  all: "没有匹配的文件、目录、对话、项目或 Skill",
  file: "没有匹配的文件",
  directory: "没有匹配的目录",
  session: "没有匹配的对话",
  project: "没有匹配的项目",
  skill: "没有可用或匹配的 Skill",
};

/**
 * 把 @ 后的查询改写为指定类型的前缀；scopeKey 为空时清空回到类型列表。
 * 从类型列表进入时丢弃用来匹配类型名的那段文字（如 @对 → @对话:），
 * 否则 @f 选「文件」会变成 @文件:f。
 */
function setContextReferenceScope(scopeKey) {
  const trigger = findContextReferenceTrigger() || contextReferenceTrigger;
  if (!trigger) return;
  const scope = CONTEXT_REFERENCE_SCOPES.find((item) => item.key === scopeKey);
  els.input.setRangeText(scope ? scope.prefix : "", trigger.start + 1, trigger.end, "end");
  els.input.dispatchEvent(new Event("input", { bubbles: true }));
  els.input.focus();
}

function renderContextReferencePopup(groups) {
  contextReferenceItems = [...groups.scopes, ...groups.files, ...groups.directories, ...groups.sessions, ...groups.projects, ...groups.skills];
  const trigger = contextReferenceTrigger;
  const needle = trigger ? parseContextReferenceQuery(trigger.query).needle : "";
  if (!contextReferenceItems.length) {
    els.contextRefPopup.innerHTML = contextReferenceHeaderHtml(groups.scope, needle) +
      `<div class="context-ref-empty">${CONTEXT_REFERENCE_EMPTY_TEXT[groups.scope] || CONTEXT_REFERENCE_EMPTY_TEXT.all}</div>`;
    els.contextRefPopup.classList.remove("hidden");
    return;
  }
  contextReferenceIndex = Math.min(contextReferenceIndex, contextReferenceItems.length - 1);
  let itemIndex = 0;
  const groupHtml = (label, items) => {
    if (!items.length) return "";
    const rows = items.map((item) => {
      const index = itemIndex++;
      const selected = index === contextReferenceIndex;
      const iconKind = item.kind === "scope" ? item.target : item.kind;
      const icon = iconKind === "session" ? CHAT_REF_ICON : iconKind === "skill" ? SKILL_REF_ICON : iconKind === "file" ? FILE_REF_ICON : PROJECT_REF_ICON;
      const kindLabel = item.kind === "scope" ? escapeHtml(item.hint)
        : item.kind === "session" ? "对话" : item.kind === "skill" ? "Skill" : item.kind === "file" ? "文件" : item.kind === "directory" ? "目录" : "项目";
      return `<button type="button" class="context-ref-item${item.kind === "scope" ? " scope" : ""}${selected ? " selected" : ""}" data-context-ref-index="${index}" role="option" aria-selected="${selected}">` +
        `<span class="context-ref-icon ${iconKind}">${icon}</span>` +
        `<span class="context-ref-copy"><span class="context-ref-name">${escapeHtml(item.label)}</span>` +
        `<span class="context-ref-description">${escapeHtml(item.description)}</span></span>` +
        `<span class="context-ref-kind">${kindLabel}</span></button>`;
    }).join("");
    return `<div class="context-ref-section">${label ? `<div class="context-ref-section-label">${label}</div>` : ""}${rows}</div>`;
  };
  els.contextRefPopup.innerHTML =
    contextReferenceHeaderHtml(groups.scope, needle) +
    groupHtml(needle ? "类型" : "", groups.scopes) + groupHtml("文件", groups.files) + groupHtml("目录", groups.directories) +
    groupHtml("对话", groups.sessions) + groupHtml("项目", groups.projects) + groupHtml("Skills", groups.skills);
  els.contextRefPopup.classList.remove("hidden");
  els.contextRefPopup.querySelector(".context-ref-item.selected")?.scrollIntoView({ block: "nearest" });
}

function loadWorkspaceReferenceCandidates(trigger) {
  const rawQuery = String(trigger.query || "").trim();
  const request = ++workspaceReferenceRequest;
  workspaceReferenceQuery = rawQuery;
  workspaceReferenceCwd = state.cwd;
  workspaceReferenceItems = [];
  const { scope, needle } = parseContextReferenceQuery(rawQuery);
  // 类型列表阶段（只输入了 @）不需要扫描文件
  if (!state.cwd || !["all", "file", "directory"].includes(scope) || (scope === "all" && !needle)) return;
  api.searchWorkspaceEntries(state.cwd, needle, scope === "all" ? "" : scope).then((result) => {
    const current = findContextReferenceTrigger();
    if (request !== workspaceReferenceRequest || !current || state.cwd !== trigger.cwd || current.query.trim() !== rawQuery) return;
    workspaceReferenceItems = result && result.ok && Array.isArray(result.entries) ? result.entries : [];
    renderContextReferencePopup(contextReferenceCandidates(current.query));
  }).catch(() => {});
}

function updateContextReferencePopup() {
  const trigger = findContextReferenceTrigger();
  if (!trigger) {
    hideContextReferencePopup();
    return;
  }
  contextReferenceTrigger = trigger;
  contextReferenceIndex = 0;
  renderContextReferencePopup(contextReferenceCandidates(trigger.query));
  loadWorkspaceReferenceCandidates({ ...trigger, cwd: state.cwd });
  hideSlashPopup();
}

function refreshContextReferencePopup() {
  if (!contextReferenceVisible()) return;
  const trigger = findContextReferenceTrigger();
  if (!trigger) return hideContextReferencePopup();
  contextReferenceTrigger = trigger;
  renderContextReferencePopup(contextReferenceCandidates(trigger.query));
}

function moveContextReferenceSelection(delta) {
  if (!contextReferenceItems.length) return;
  contextReferenceIndex = (contextReferenceIndex + delta + contextReferenceItems.length) % contextReferenceItems.length;
  const trigger = contextReferenceTrigger;
  if (trigger) renderContextReferencePopup(contextReferenceCandidates(trigger.query));
}

function addContextReference(item) {
  if (!item) return false;
  const pendingReferences = state.pendingAttachments.filter((attachment) => attachment.kind === "context-reference");
  if (item.kind === "skill" && pendingReferences.some((attachment) => attachment.referenceKind === "skill")) {
    toast("每条消息只能启用 1 个 Skill", "warning");
    return false;
  }
  if (pendingReferences.length >= 5) {
    toast("每条消息最多引用 5 个上下文", "warning");
    return false;
  }
  const key = contextReferenceKey(item.kind, item.target);
  if (selectedContextReferenceKeys().has(key)) return false;
  state.pendingAttachments.push({
    id: ++attachSeq,
    kind: "context-reference",
    referenceKind: item.kind,
    target: item.target,
    name: item.label,
    description: ["session", "skill", "file", "directory"].includes(item.kind)
      ? (item.kind === "session" ? projectName(item.cwd || "") : item.description)
      : "",
    cwd: item.cwd || "",
  });
  renderAttachTray();
  return true;
}

function pickContextReferenceSelection(index = contextReferenceIndex) {
  const item = contextReferenceItems[index];
  const trigger = contextReferenceTrigger;
  if (!item || !trigger) return;
  if (item.kind === "scope") return setContextReferenceScope(item.target);
  if (!addContextReference(item)) return;
  let end = trigger.end;
  if (/\s/.test(els.input.value.charAt(end)) && /\s/.test(els.input.value.charAt(trigger.start - 1))) end++;
  els.input.setRangeText("", trigger.start, end, "end");
  els.input.dispatchEvent(new Event("input", { bubbles: true }));
  hideContextReferencePopup();
  els.input.focus();
}

els.contextRefPopup.addEventListener("mousedown", (event) => {
  if (event.target.closest("[data-context-ref-back]")) {
    event.preventDefault();
    setContextReferenceScope("");
    return;
  }
  const row = event.target.closest("[data-context-ref-index]");
  if (!row) return;
  event.preventDefault();
  pickContextReferenceSelection(Number(row.dataset.contextRefIndex));
});

els.contextRefPopup.addEventListener("mousemove", (event) => {
  const row = event.target.closest("[data-context-ref-index]");
  if (!row) return;
  const index = Number(row.dataset.contextRefIndex);
  if (index === contextReferenceIndex) return;
  contextReferenceIndex = index;
  els.contextRefPopup.querySelectorAll("[data-context-ref-index]").forEach((item) => {
    const selected = Number(item.dataset.contextRefIndex) === index;
    item.classList.toggle("selected", selected);
    item.setAttribute("aria-selected", String(selected));
  });
});

document.addEventListener("mousedown", (event) => {
  if (!event.target.closest("#context-ref-popup, #input")) hideContextReferencePopup();
});

function autogrow() {
  els.input.style.height = "auto";
  els.input.style.height = Math.min(els.input.scrollHeight, 220) + "px";
}

let composerSendPending = false;

function databaseDisplayRef(att) {
  return {
    sourceId: att.sourceId,
    label: att.name || "未命名数据源",
    type: att.type || "",
    scopeLabel: att.scopeLabel || "当前可见结构",
    kind: att.refKind || (att.table ? "table" : att.group ? att.groupKind || "db" : "source"),
    group: att.group || "",
    groupKind: att.groupKind || "db",
    table: att.table || "",
  };
}

async function resolveDatabaseContext(databaseAtts) {
  const refs = databaseAtts.map((att) => ({
    sourceId: att.sourceId,
    kind: att.refKind || (att.table ? "table" : att.group ? att.groupKind || "db" : "source"),
    group: att.group || "",
    groupKind: att.groupKind || "db",
    table: att.table || "",
  }));
  try {
    const result = await api.dbBuildChatContext(refs);
    if (result && result.ok) return result;
    toast(`数据库结构读取失败：${(result && result.error) || "未知错误"}`, "warning");
  } catch (error) {
    toast(`数据库结构读取失败：${error && error.message ? error.message : "IPC 不可用"}`, "warning");
  }
  return {
    references: databaseAtts.map(databaseDisplayRef),
    context: "用户引用了已保存的数据库，但连接或元数据当前不可用。数据库凭据和数据行未发送。",
  };
}

async function resolveChatReferenceContext(referenceAtts) {
  const requested = referenceAtts.map((attachment) => ({
    kind: attachment.referenceKind,
    target: attachment.target,
  }));
  try {
    const result = await api.buildChatReferenceContext(requested);
    if (result && result.ok) {
      if (result.references.length < requested.length) toast("部分引用已不存在，发送时已忽略", "warning");
      return result;
    }
    toast(`引用上下文读取失败：${(result && result.error) || "未知错误"}`, "warning");
  } catch (error) {
    toast(`引用上下文读取失败：${error && error.message ? error.message : "IPC 不可用"}`, "warning");
  }
  return { references: [], context: "" };
}

async function sendCurrentInput({ complementary = false } = {}) {
  if (composerSendPending) return false;
  if (!els.input.value.trim() && !state.pendingAttachments.length) return false;
  // 「/plan 要做的事」：进入计划模式，后面的内容照常发出；只有 /plan 时只切换模式
  if (window.PlanMode && /^\/plan(\s|$)/i.test(els.input.value.trim())) {
    const rest = await PlanMode.consumeCommand(els.input.value);
    if (rest !== null) {
      els.input.value = rest;
      autogrow();
      saveComposerDraft();
      if (!rest && !state.pendingAttachments.length) {
        updateSendEnabled();
        return false;
      }
    }
  }
  const text = els.input.value.trim();
  const richHtml = typeof els.input.getRichHtml === "function" ? els.input.getRichHtml() : "";
  const atts = state.pendingAttachments.slice();
  const waitsForBackend = state.projectConnecting || state.sessionPreparing;
  let staged = false;

  const clearSubmittedComposer = () => {
    recordInputHistory(text);
    els.input.value = "";
    restoredDraftEcho = null;
    autogrow();
    const sentIds = new Set(atts.map((att) => att.id));
    state.pendingAttachments = state.pendingAttachments.filter((att) => !sentIds.has(att.id));
    renderAttachTray();
    saveComposerDraft(); // 已发送：清掉该会话的草稿
  };
  const restoreSubmittedComposer = () => {
    if (!els.input.value) {
      if (richHtml && typeof els.input.setRichHtml === "function") els.input.setRichHtml(richHtml);
      else els.input.value = text;
    }
    const existingIds = new Set(state.pendingAttachments.map((att) => att.id));
    state.pendingAttachments = [...atts.filter((att) => !existingIds.has(att.id)), ...state.pendingAttachments];
    autogrow();
    renderAttachTray();
    saveComposerDraft(); // 发送失败文本回到输入框：草稿同步恢复
  };

  composerSendPending = true;
  updateSendEnabled();
  els.input.readOnly = true;
  els.btnAttach.disabled = true;
  els.btnDbRef.disabled = true;
  if (els.btnSshRef) els.btnSshRef.disabled = true;
  els.attachTray.inert = true;
  try {
    if (waitsForBackend) {
      clearSubmittedComposer();
      staged = true;
      setComposerPreparing(true);
    }
    if (!(await ensureConversationReady())) {
      if (staged) restoreSubmittedComposer();
      return false;
    }
    if (!text && !atts.length) return false;
    const target = { cwd: state.cwd, file: state.activeFile, session: state.session };
    const databases = atts.filter((att) => att.kind === "database");
    const chatReferences = atts.filter((att) => att.kind === "context-reference");

    // 元数据读取可能包含多次 schema 查询。输入先原样保留；若期间切换会话，
    // 放弃本次发送，避免把旧会话的问题送进新会话。
    const [dbContext, chatReferenceContext] = await Promise.all([
      databases.length ? resolveDatabaseContext(databases) : null,
      chatReferences.length ? resolveChatReferenceContext(chatReferences) : null,
    ]);
    if (state.cwd !== target.cwd || state.activeFile !== target.file || state.session !== target.session) {
      if (staged) restoreSubmittedComposer();
      toast("会话已切换，消息仍保留在输入区", "warning", 3000);
      return false;
    }
    const validChatReferences = chatReferenceContext && Array.isArray(chatReferenceContext.references)
      ? chatReferenceContext.references
      : [];
    const otherAttachments = atts.filter((attachment) => attachment.kind !== "context-reference");
    if (chatReferences.length && !validChatReferences.length && !text && !otherAttachments.length) {
      if (staged) restoreSubmittedComposer();
      toast("引用目标已不存在，消息仍保留在输入区", "warning", 3000);
      return false;
    }

    if (!staged) clearSubmittedComposer();
    hideSlashPopup();
    hideContextReferencePopup();
    hideDbRefPopover();
    if (window.SshManager) window.SshManager.hideReferencePicker();
    // 图片走 RPC images 字段；文件以路径引用拼进消息文本（pi 用 read/bash 等工具读取）
    const images = atts
      .filter((a) => a.kind === "image")
      .map((a) => ({ type: "image", data: a.data, mimeType: a.mimeType }));
    const files = atts.filter((a) => a.kind === "file");

    let message = text;
    if (files.length) {
      const lines = files.map((f) => `- "${f.path}"（${f.typeLabel}，${fmtSize(f.size)}）`);
      message += (message ? "\n\n" : "") + "我附加了以下文件（可用工具直接读取）：\n" + lines.join("\n");
    }
    if (dbContext) message = DatabaseReference.append(message, dbContext.references, dbContext.context);
    if (validChatReferences.length) {
      message = ChatReference.append(message, validChatReferences, chatReferenceContext.context);
    }
    message = ChatReference.invokeSkill(message, validChatReferences);
    if (!message && images.length) message = "[图片]";

    const item = { id: ++queueSeq, rawText: text, rawHtml: richHtml, atts, message, images };

    // 运行中：按「繁忙时的发送行为」插话（steer，不中断当前回复）或进入本地队列等待
    if (state.isStreaming) {
      if (resolveBusySendMode(complementary) === "steer") return await steerQueueItem(item);
      const qs = queueState();
      qs.items.push(item);
      qs.paused = false;
      renderQueueChips();
      toast(steerAvailable() ? "已加入队列，当前回复完成后自动发送（Ctrl+Enter 插话）" : "已加入队列，当前回复完成后自动发送", "info", 2600);
      return true;
    }
    return await sendQueueItem(item);
  } finally {
    setComposerPreparing(false);
    composerSendPending = false;
    els.input.readOnly = false;
    els.btnAttach.disabled = false;
    els.btnDbRef.disabled = false;
    if (els.btnSshRef) els.btnSshRef.disabled = false;
    els.attachTray.inert = false;
    updateSendEnabled();
  }
}

els.btnSend.addEventListener("click", (event) => sendCurrentInput({ complementary: event.ctrlKey || event.metaKey }));

/**
 * 由其他模块代用户发一条纯文本消息（Artifact 选区修改、执行计划等），输入框里的草稿保持不动。
 * 运行中同样进入本地队列，当前回复结束后自动发送。
 */
async function sendTextPrompt(text) {
  const message = String(text || "").trim();
  if (!message) return false;
  if (!(await ensureConversationReady())) return false;
  const item = { id: ++queueSeq, rawText: message, rawHtml: "", atts: [], message, images: [] };
  if (state.isStreaming) {
    const qs = queueState();
    qs.items.push(item);
    qs.paused = false;
    renderQueueChips();
    toast("已加入队列，当前回复完成后自动发送", "info", 2600);
    return true;
  }
  return await sendQueueItem(item);
}

function addComposerText(value) {
  const text = String(value || "").trim();
  if (!text) return false;
  const input = els.input;
  const start = input.selectionStart == null ? input.value.length : input.selectionStart;
  const end = input.selectionEnd == null ? start : input.selectionEnd;
  const prefix = start > 0 && !input.value.slice(0, start).endsWith("\n\n") ? "\n\n" : "";
  const suffix = end < input.value.length && !input.value.slice(end).startsWith("\n\n") ? "\n\n" : "";
  input.setRangeText(`${prefix}${text}${suffix}`, start, end, "end");
  input.dispatchEvent(new Event("input", { bubbles: true }));
  input.focus();
  return true;
}

function addComposerQuote(value) {
  const text = String(value || "").trim();
  if (!text) return false;
  const input = els.input;
  const escaped = document.createElement("div");
  escaped.textContent = text;
  input.focus();
  input.setSelectionRange(input.value.length);
  input.insertClipboardHtml(`<blockquote data-composer-quote="conversation">${escaped.innerHTML}</blockquote><div><br></div>`);
  input.dispatchEvent(new Event("input", { bubbles: true }));
  return true;
}

window.ChatComposer = { addDatabaseReference, addContextReference, addText: addComposerText, addQuote: addComposerQuote, hideDbRefPopover, hideContextReferencePopup };
els.btnStop.addEventListener("click", () => {
  abortCurrentRun();
});

// --- 输入法（IME）组合保护 --------------------------------------------------
// 中文输入法里按 Enter 是「上屏候选」而不是「发送」：组合期间的按键要放给输入法。
let imeActive = false; // 组合进行中或刚结束（覆盖 compositionend 先于 Enter 的时序）
document.addEventListener("compositionstart", () => { imeActive = true; });
document.addEventListener("compositionend", () => {
  // 个别输入法 compositionend 先于 Enter 的 keydown 触发：延迟一个宏任务再解除，
  // 挡住紧随其后的那个 Enter
  setTimeout(() => { imeActive = false; }, 0);
});
function isImeKey(e) {
  return e.isComposing || e.keyCode === 229 || imeActive;
}

// --- 输入历史（↑ 召回）+ 草稿持久化 --------------------------------------------
const INPUT_HISTORY_KEY = "piDesktop.inputHistory";
const INPUT_HISTORY_LIMIT = 50;
const DRAFTS_KEY = "piDesktop.inputDrafts";
const RICH_DRAFTS_KEY = "piDesktop.inputRichDrafts";
const DRAFTS_LIMIT = 30;

let inputHistory = (() => {
  try {
    const v = JSON.parse(localStorage.getItem(INPUT_HISTORY_KEY));
    return Array.isArray(v) ? v.filter((x) => typeof x === "string" && x.trim()).slice(-INPUT_HISTORY_LIMIT) : [];
  } catch { return []; }
})();
let historyNav = null; // { index, stash } — 正在历史中游走
let restoredDraftEcho = null; // 上次恢复进输入框的草稿原文：未被用户改动时才允许被切换会话覆盖

function recordInputHistory(text) {
  const t = String(text || "").trim();
  if (!t) return;
  if (inputHistory[inputHistory.length - 1] !== t) {
    inputHistory.push(t);
    if (inputHistory.length > INPUT_HISTORY_LIMIT) inputHistory = inputHistory.slice(-INPUT_HISTORY_LIMIT);
    try { localStorage.setItem(INPUT_HISTORY_KEY, JSON.stringify(inputHistory)); } catch { /* 忽略持久化失败 */ }
  }
  historyNav = null;
}

function composerDraftKey() {
  return state.activeFile || `new@${state.cwd || ""}`;
}

function loadComposerDrafts() {
  try {
    const v = JSON.parse(localStorage.getItem(DRAFTS_KEY));
    return v && typeof v === "object" && !Array.isArray(v) ? v : {};
  } catch { return {}; }
}

function loadComposerRichDrafts() {
  try {
    const v = JSON.parse(localStorage.getItem(RICH_DRAFTS_KEY));
    return v && typeof v === "object" && !Array.isArray(v) ? v : {};
  } catch { return {}; }
}

function saveComposerDraft() {
  try {
    const drafts = loadComposerDrafts();
    const richDrafts = loadComposerRichDrafts();
    const key = composerDraftKey();
    if (els.input.value) {
      drafts[key] = els.input.value;
      if (typeof els.input.getRichHtml === "function") richDrafts[key] = els.input.getRichHtml();
    } else {
      delete drafts[key];
      delete richDrafts[key];
    }
    // ponytail: 超上限按插入顺序淘汰最旧；不刷新热度，够用了
    const keys = Object.keys(drafts);
    if (keys.length > DRAFTS_LIMIT) for (const k of keys.slice(0, keys.length - DRAFTS_LIMIT)) {
      delete drafts[k];
      delete richDrafts[k];
    }
    localStorage.setItem(DRAFTS_KEY, JSON.stringify(drafts));
    localStorage.setItem(RICH_DRAFTS_KEY, JSON.stringify(richDrafts));
  } catch { /* 忽略持久化失败 */ }
}

/** 会话/项目切换落地后恢复对应草稿；输入框里是用户真实输入（非草稿回显）时不动。 */
function restoreComposerDraft() {
  const current = els.input.value;
  if (current && current !== restoredDraftEcho) return;
  const value = loadComposerDrafts()[composerDraftKey()] || "";
  if (current === value) return;
  const richHtml = loadComposerRichDrafts()[composerDraftKey()] || "";
  if (value && richHtml && typeof els.input.setRichHtml === "function") els.input.setRichHtml(richHtml);
  else els.input.value = value;
  restoredDraftEcho = value || null;
  autogrow();
  updateSendEnabled();
}

els.input.addEventListener("keydown", (e) => {
  if (e.target.closest("[data-composer-quote-remove]")) return;
  if (isImeKey(e)) return; // 输入法组合中：Enter/方向键/Esc 均交给输入法处理
  if (contextReferenceVisible()) {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      moveContextReferenceSelection(e.key === "ArrowDown" ? 1 : -1);
      return;
    }
    if ((e.key === "Enter" || e.key === "Tab") && contextReferenceItems.length) {
      e.preventDefault();
      pickContextReferenceSelection();
      return;
    }
    if (e.key === "Escape") {
      e.preventDefault();
      hideContextReferencePopup();
      return;
    }
    // 已选类型且还没输入关键词时，退格整段删掉「类型:」前缀回到类型列表
    const trigger = findContextReferenceTrigger();
    if (e.key === "Backspace" && trigger) {
      const { scope, needle } = parseContextReferenceQuery(trigger.query);
      if (scope !== "all" && !needle) {
        e.preventDefault();
        setContextReferenceScope("");
        return;
      }
    }
  }
  if (slashVisible()) {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      moveSlashSelection(e.key === "ArrowDown" ? 1 : -1);
      return;
    }
    if (e.key === "Enter" || e.key === "Tab") {
      e.preventDefault();
      pickSlashSelection();
      return;
    }
    if (e.key === "Escape") {
      hideSlashPopup();
      return;
    }
  }
  // 输入历史回溯：光标在开头按 ↑ 逐条召回已发送消息，↓ 回到更新的/草稿
  if ((e.key === "ArrowUp" || e.key === "ArrowDown") && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
    const atStart = els.input.selectionStart === 0 && els.input.selectionEnd === 0;
    if (e.key === "ArrowUp" && (historyNav || atStart) && inputHistory.length) {
      e.preventDefault();
      if (!historyNav) historyNav = { index: inputHistory.length, stash: els.input.value };
      if (historyNav.index > 0) {
        historyNav.index--;
        els.input.value = inputHistory[historyNav.index];
        restoredDraftEcho = null;
        autogrow();
        updateSendEnabled();
        els.input.setSelectionRange(els.input.value.length, els.input.value.length);
      }
      return;
    }
    if (e.key === "ArrowDown" && historyNav) {
      e.preventDefault();
      if (historyNav.index < inputHistory.length - 1) {
        historyNav.index++;
        els.input.value = inputHistory[historyNav.index];
      } else {
        els.input.value = historyNav.stash;
        historyNav = null;
      }
      restoredDraftEcho = null;
      autogrow();
      updateSendEnabled();
      els.input.setSelectionRange(els.input.value.length, els.input.value.length);
      return;
    }
  }
  if (e.key === "Enter" && !e.shiftKey && !e.altKey) {
    e.preventDefault();
    const complementary = e.ctrlKey || e.metaKey;
    // 空输入框 Ctrl+Enter：把排队消息全部插话发送
    if (complementary && !els.input.value.trim() && !state.pendingAttachments.length && steerAllQueued()) return;
    sendCurrentInput({ complementary });
  } else if (e.key === "Escape" && state.isStreaming) {
    abortCurrentRun();
  }
});

function updateSendEnabled() {
  // DSH 式主操作位：运行中空草稿显示停止，有文字或附件时原位切换为发送。
  // 准备发送期间仍保留停止入口；Esc 在编辑草稿时也能中断当前任务。
  const hasDraft = !!els.input.value.trim() || state.pendingAttachments.length > 0;
  const showStop = state.isStreaming && (composerSendPending || !hasDraft);
  const previous = document.activeElement;
  const focusedAction = previous === els.btnSend || previous === els.btnStop;
  els.btnStop.classList.toggle("hidden", !showStop);
  els.btnSend.classList.toggle("hidden", showStop);
  els.btnSend.disabled = composerSendPending || !hasDraft;
  if (focusedAction && previous.classList.contains("hidden")) {
    const next = showStop ? els.btnStop : els.btnSend;
    (next.disabled ? els.input : next).focus({ preventScroll: true });
  }
  updateSendButtonTip();
}

els.input.addEventListener("input", () => {
  historyNav = null; // 手动编辑即退出历史游走
  autogrow();
  updateSendEnabled();
  updateContextReferencePopup();
  updateSlashPopup();
  saveComposerDraft();
});
updateSendEnabled();

// --- 斜杠命令 ----------------------------------------------------------------

let slashItems = [];
let slashIndex = 0;

function slashVisible() {
  return !els.slashPopup.classList.contains("hidden");
}

function updateSlashPopup() {
  const value = els.input.value;
  const match = value.match(/^\/([^\s]*)$/);
  if (!match) {
    hideSlashPopup();
    return;
  }
  const query = match[1].toLowerCase();
  // 桌面端自己的 /plan（计划模式）排在 pi 的命令前面
  const desktopCommands = window.PlanMode && PlanMode.available()
    ? [{ name: "plan", description: "进入计划模式：先调研并给出方案，批准后再动手（可接要做的事）" }]
    : [];
  slashItems = [...desktopCommands, ...state.commands.filter((c) => c.name !== "plan")]
    .filter((c) => c.name && c.name.toLowerCase().includes(query))
    .slice(0, 12);
  slashIndex = 0;
  if (!slashItems.length) {
    hideSlashPopup();
    return;
  }
  renderSlashPopup();
}

function renderSlashPopup() {
  els.slashPopup.innerHTML = slashItems
    .map(
      (c, i) =>
        `<div class="slash-item ${i === slashIndex ? "selected" : ""}" data-idx="${i}">` +
        `<span class="slash-name">/${escapeHtml(c.name)}</span>` +
        `<span class="slash-desc">${escapeHtml(c.description || c.source || "")}</span></div>`
    )
    .join("");
  els.slashPopup.classList.remove("hidden");
  els.slashPopup.querySelectorAll(".slash-item").forEach((el) => {
    el.addEventListener("mousedown", (e) => {
      e.preventDefault();
      slashIndex = Number(el.dataset.idx);
      pickSlashSelection();
    });
  });
}

function moveSlashSelection(delta) {
  slashIndex = (slashIndex + delta + slashItems.length) % slashItems.length;
  renderSlashPopup();
}

function pickSlashSelection() {
  const item = slashItems[slashIndex];
  if (!item) return;
  els.input.value = `/${item.name} `;
  autogrow();
  hideSlashPopup();
  els.input.focus();
}

function hideSlashPopup() {
  els.slashPopup.classList.add("hidden");
}
