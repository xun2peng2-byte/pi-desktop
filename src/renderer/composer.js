"use strict";

// 富文本输入器的纯 HTML 清洗与 Markdown 序列化工具（不依赖具体 input 实例）。
const ComposerRichCodec = (() => {
  const droppedTags = new Set(["SCRIPT", "STYLE", "META", "LINK", "TITLE", "IFRAME", "OBJECT", "EMBED", "SVG", "CANVAS"]);
  const blockTags = new Set(["ADDRESS", "ARTICLE", "ASIDE", "BLOCKQUOTE", "DIV", "FOOTER", "HEADER", "H1", "H2", "H3", "H4", "H5", "H6", "LI", "MAIN", "NAV", "OL", "P", "PRE", "SECTION", "TABLE", "UL"]);
  // Chromium 编辑兼容：零尺寸、无 src 的原子节点隔开粘贴格式，且原生重做能恢复光标。
  // 不塞空格/零宽字符，不发图片请求；空 alt 图片会被 sanitizeHtml 剔除，序列化也无正文。
  const typingBoundary = '<img data-composer-boundary width="0" height="0" alt="" draggable="false" aria-hidden="true">';
  const quoteSelector = 'blockquote:is([data-composer-quote="conversation"], [data-composer-quote="review"])';
  const quoteRemoveSelector = 'button[data-composer-quote-remove]';

  function codeLanguage(node) {
    return node.querySelector("code")?.className.match(/(?:^|\s)language-([\w#+.-]+)(?=\s|$)/)?.[1] || "";
  }

  function hasInlineSibling(node, direction) {
    for (let cursor = node[direction]; cursor; cursor = cursor[direction]) {
      if (cursor.nodeType === Node.COMMENT_NODE) continue;
      if (cursor.nodeType === Node.TEXT_NODE) {
        if (cursor.data.trim()) return true;
        continue;
      }
      if (cursor.nodeType !== Node.ELEMENT_NODE || droppedTags.has(cursor.tagName)) continue;
      if (cursor.tagName === "BR" || cursor.tagName === "HR" || blockTags.has(cursor.tagName)) return false;
      return true;
    }
    return false;
  }

  function normalizeClipboardTextNode(node) {
    const data = node.data;
    if (!data.trim()) {
      if (node.parentNode && [...node.parentNode.children].some((child) => blockTags.has(child.tagName))) return null;
      if (!/[\r\n]/.test(data)) return document.createTextNode(data);
      return hasInlineSibling(node, "previousSibling") && hasInlineSibling(node, "nextSibling")
        ? document.createTextNode(" ")
        : null;
    }
    if (!/[\r\n]/.test(data)) return document.createTextNode(data);
    let normalized = data.replace(/[ \t]*\r?\n[ \t]*/g, " ");
    if (/^[ \t]*\r?\n/.test(data) && !hasInlineSibling(node, "previousSibling")) normalized = normalized.replace(/^ /, "");
    if (/\r?\n[ \t]*$/.test(data) && !hasInlineSibling(node, "nextSibling")) normalized = normalized.replace(/ $/, "");
    return normalized ? document.createTextNode(normalized) : null;
  }

  function cleanNode(node, options = {}) {
    const { normalizeWhitespace = false, preserveWhitespace = false } = options;
    if (node.nodeType === Node.TEXT_NODE) {
      if (normalizeWhitespace && !preserveWhitespace) return normalizeClipboardTextNode(node);
      if (!preserveWhitespace && !node.data.trim() && node.parentNode && [...node.parentNode.children].some((child) => blockTags.has(child.tagName))) return null;
      return document.createTextNode(normalizeWhitespace ? node.data.replace(/\r\n?/g, "\n") : node.data);
    }
    if (node.nodeType !== Node.ELEMENT_NODE || droppedTags.has(node.tagName)) return null;
    if (node.matches(quoteRemoveSelector)) return null;
    if (node.tagName === "IMG") return node.alt ? document.createTextNode(node.alt) : null;
    if (node.tagName === "BR" || node.tagName === "HR") return document.createElement(node.tagName.toLowerCase());

    const style = node.style || {};
    const keepSpace = preserveWhitespace || node.tagName === "PRE" || node.matches(quoteSelector) || /^pre(?:-wrap|-line)?$/i.test(style.whiteSpace || "");
    const childOptions = keepSpace === preserveWhitespace ? options : { normalizeWhitespace, preserveWhitespace: keepSpace };
    const children = document.createDocumentFragment();
    for (const child of node.childNodes) {
      const clean = cleanNode(child, childOptions);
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
      const raw = String(node.textContent || "").replace(/\r\n?/g, "\n");
      code.textContent = normalizeWhitespace ? raw.replace(/(?:\n[ \t]*)+$/, "") : raw;
      const language = codeLanguage(node);
      if (language) code.className = `language-${language}`;
      if (normalizeWhitespace && !node.querySelector("code")) pre.dataset.composerPlainPre = "1";
      pre.appendChild(code);
      return pre;
    }
    if (["DIV", "SECTION", "ARTICLE"].includes(node.tagName) && [...node.children].some((child) => blockTags.has(child.tagName))) return children;
    if (mapped) {
      const element = document.createElement(mapped);
      if (node.matches(quoteSelector)) {
        if (!children.textContent.trim()) return null;
        element.dataset.composerQuote = node.dataset.composerQuote;
      }
      element.appendChild(children);
      return element;
    }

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

  function singleInlineInnerHtml(element) {
    if (![...element.children].some((child) => blockTags.has(child.tagName))) return element.innerHTML;
    if (element.childNodes.length === 1 && element.firstElementChild?.matches("p, div") &&
        ![...element.firstElementChild.children].some((child) => blockTags.has(child.tagName))) {
      return element.firstElementChild.innerHTML;
    }
    return null;
  }

  function unwrapSingleClipboardBlock(holder) {
    if (holder.childNodes.length !== 1 || !holder.firstElementChild) return null;
    const only = holder.firstElementChild;
    if (only.matches("p, div, h1, h2, h3, h4, h5, h6")) return only.innerHTML;
    if (only.tagName === "PRE") {
      const text = only.querySelector("code")?.textContent ?? only.textContent ?? "";
      if (text.includes("\n")) return null;
      const temp = document.createElement("div");
      if (only.dataset.composerPlainPre === "1") {
        temp.textContent = text;
      } else {
        const code = document.createElement("code");
        code.textContent = text;
        temp.appendChild(code);
      }
      return temp.innerHTML;
    }
    if (only.matches("ul, ol")) {
      const items = [...only.children].filter((child) => child.tagName === "LI");
      return items.length === 1 ? singleInlineInnerHtml(items[0]) : null;
    }
    if (only.tagName === "LI") return singleInlineInnerHtml(only);
    if (only.tagName === "BLOCKQUOTE" && !only.matches(quoteSelector)) return singleInlineInnerHtml(only);
    if (only.tagName === "TABLE") {
      const cells = [...only.querySelectorAll("th, td")];
      return cells.length === 1 ? singleInlineInnerHtml(cells[0]) : null;
    }
    return null;
  }

  function sanitizeHtml(html, options = false) {
    const opts = typeof options === "boolean"
      ? { unwrapBlock: options, normalizeWhitespace: options, inlineContext: false }
      : { unwrapBlock: false, normalizeWhitespace: false, inlineContext: false, ...(options || {}) };
    const template = document.createElement("template");
    template.innerHTML = String(html || "");
    const holder = document.createElement("div");
    for (const child of template.content.childNodes) {
      const clean = cleanNode(child, { normalizeWhitespace: opts.normalizeWhitespace, preserveWhitespace: false });
      if (clean) holder.appendChild(clean);
    }
    if (opts.unwrapBlock) {
      const unwrapped = unwrapSingleClipboardBlock(holder);
      if (unwrapped !== null) return unwrapped;
      if (opts.inlineContext && holder.firstChild === holder.firstElementChild && holder.firstElementChild?.matches("p, div") &&
          holder.firstElementChild.textContent.trim()) {
        const first = holder.firstElementChild;
        const fragment = document.createDocumentFragment();
        while (first.firstChild) fragment.appendChild(first.firstChild);
        holder.replaceChild(fragment, first);
      }
    }
    for (const pre of holder.querySelectorAll("pre[data-composer-plain-pre]")) delete pre.dataset.composerPlainPre;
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
        if (node.dataset.composerQuote === "review") return `代码审阅：\n${quote}`;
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
      case "P": case "DIV": {
        const meaningful = [...node.childNodes].filter((child) =>
          !(child.nodeType === Node.ELEMENT_NODE && child.hasAttribute("data-composer-boundary")));
        return meaningful.length === 1 && meaningful[0].nodeName === "BR" ? "" : content();
      }
      default: return content();
    }
  }

  function serializeChildren(node) {
    let value = "";
    let previousSeparator = null;
    for (const child of node.childNodes) {
      const text = serializeNode(child);
      const separator = child.nodeName === "DIV" ? "\n" : blockTags.has(child.nodeName) || child.nodeName === "HR" ? "\n\n" : "";
      if (!text && !separator) continue;
      if (previousSeparator !== null) value += separator.length > previousSeparator.length ? separator : previousSeparator;
      value += text;
      previousSeparator = separator;
    }
    return value;
  }

  function serializeChildrenPrefix(root, targetContainer, targetOffset) {
    let value = "";
    let previousSeparator = null;
    const limit = root === targetContainer ? Math.min(targetOffset, root.childNodes.length) : root.childNodes.length;
    for (let i = 0; i < limit; i++) {
      const child = root.childNodes[i];
      const separator = child.nodeName === "DIV" ? "\n" : blockTags.has(child.nodeName) || child.nodeName === "HR" ? "\n\n" : "";
      if (child === targetContainer || (child.nodeType === Node.ELEMENT_NODE && child.contains(targetContainer))) {
        if (previousSeparator !== null) value += separator.length > previousSeparator.length ? separator : previousSeparator;
        return { found: true, text: value + serializeNodePrefix(child, targetContainer, targetOffset) };
      }
      const text = serializeNode(child);
      if (!text && !separator) continue;
      if (previousSeparator !== null) value += separator.length > previousSeparator.length ? separator : previousSeparator;
      value += text;
      previousSeparator = separator;
    }
    return { found: root === targetContainer, text: value };
  }

  function serializeNodePrefix(node, targetContainer, targetOffset) {
    if (node.nodeType === Node.TEXT_NODE) {
      const slice = node === targetContainer ? node.data.slice(0, targetOffset) : node.data;
      return slice.replace(/\u00a0/g, " ");
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return "";
    if (node.matches(quoteRemoveSelector)) return "";
    // 含复杂前缀/缩进规则的块级元素只克隆当前单个块，绝不深克隆整个编辑器。
    if (node.tagName === "TABLE" || node.tagName === "BLOCKQUOTE" || node.tagName === "UL" || node.tagName === "OL" || node.tagName === "PRE") {
      const path = [];
      for (let cur = targetContainer; cur && cur !== node; cur = cur.parentNode) {
        path.unshift(Array.prototype.indexOf.call(cur.parentNode.childNodes, cur));
      }
      const clone = node.cloneNode(true);
      let cloneTarget = clone;
      for (const index of path) cloneTarget = cloneTarget.childNodes[index];
      const marker = `\uFDD0${Math.random()}\uFDD1`;
      const range = document.createRange();
      const max = cloneTarget.nodeType === Node.TEXT_NODE ? cloneTarget.data.length : cloneTarget.childNodes.length;
      range.setStart(cloneTarget, Math.min(targetOffset, max));
      range.collapse(true);
      range.insertNode(document.createTextNode(marker));
      const serialized = serializeNode(clone);
      const idx = serialized.indexOf(marker);
      return idx < 0 ? serialized : serialized.slice(0, idx);
    }
    const inner = () => serializeChildrenPrefix(node, targetContainer, targetOffset).text;
    switch (node.tagName) {
      case "BR": return targetContainer === node && targetOffset === 0 ? "" : "\n";
      case "HR": return "---";
      case "STRONG": case "B": return `**${inner()}`;
      case "EM": case "I": return `_${inner()}`;
      case "S": case "DEL": case "STRIKE": return `~~${inner()}`;
      case "U": return `<u>${inner()}`;
      case "SUP": return `<sup>${inner()}`;
      case "SUB": return `<sub>${inner()}`;
      case "CODE": {
        if (node.parentElement && node.parentElement.tagName === "PRE") return inner();
        const full = node.textContent || "";
        const longest = Math.max(0, ...((full.match(/`+/g) || []).map((part) => part.length)));
        return "`".repeat(longest + 1) + inner();
      }
      case "A": return `[${inner()}`;
      case "H1": case "H2": case "H3": case "H4": case "H5": case "H6":
        return `${"#".repeat(Number(node.tagName[1]))} ${inner().trimStart()}`;
      case "P": case "DIV":
        return inner();
      default: return inner();
    }
  }

  return { typingBoundary, quoteSelector, quoteRemoveSelector, sanitizeHtml, serializeChildren, serializeChildrenPrefix };
})();

// contenteditable 保留粘贴内容的语义格式；value 仍暴露 Markdown，兼容原有发送链路。
function installRichComposerInput(input) {
  if (!input || input.tagName === "TEXTAREA") return;
  const { typingBoundary, quoteSelector, quoteRemoveSelector, sanitizeHtml, serializeChildren, serializeChildrenPrefix } = ComposerRichCodec;
  let pasteSeq = 0;
  let readOnly = false;
  let cachedMarkdown;
  let caretCache = null;
  const invalidateInputCache = () => { cachedMarkdown = undefined; caretCache = null; };
  const inputObserver = new MutationObserver(invalidateInputCache);
  inputObserver.observe(input, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ["href", "data-composer-quote"] });

  function markdownValue(root = input) {
    if (root !== input) return serializeChildren(root).replace(/\r/g, "");
    if (inputObserver.takeRecords().length) invalidateInputCache();
    return cachedMarkdown ??= serializeChildren(input).replace(/\r/g, "");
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
    const empty = String(!markdownValue().trim());
    if (input.dataset.empty !== empty) input.dataset.empty = empty;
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
    if (container === input && offset === input.childNodes.length) return markdownValue().length;
    if (container === input && offset === 0) return 0;
    const prefix = serializeChildrenPrefix(input, container, offset);
    if (prefix.found) return prefix.text.replace(/\r/g, "").length;
    return markdownValue().length;
  }

  function selectionOffsets() {
    const value = markdownValue(); // 同步消费尚未投递的 DOM 变更，避免同一事件里读到旧缓存。
    const range = selectionRange();
    if (!range) return { start: value.length, end: value.length };
    const { startContainer, startOffset, endContainer, endOffset } = range;
    if (caretCache && caretCache.startContainer === startContainer && caretCache.startOffset === startOffset
      && caretCache.endContainer === endContainer && caretCache.endOffset === endOffset) return caretCache;
    const start = markdownOffset(startContainer, startOffset);
    const end = range.collapsed ? start : markdownOffset(endContainer, endOffset);
    caretCache = { startContainer, startOffset, endContainer, endOffset, start, end };
    return caretCache;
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

  function hasInlinePrefixBeforeCaret() {
    const start = selectionOffsets().start;
    if (start <= 0) return false;
    const before = markdownValue().slice(0, start);
    const lastNewline = before.lastIndexOf("\n");
    return before.slice(lastNewline + 1).trim().length > 0;
  }

  function appendTypingBoundary(cleanHtml, markerId = "") {
    const boundaryHtml = markerId ? typingBoundary.replace("<img ", `<img id="${markerId}" `) : typingBoundary;
    const template = document.createElement("template");
    template.innerHTML = cleanHtml;
    const last = template.content.lastChild;
    if (last && last.nodeType === Node.ELEMENT_NODE) {
      let target = null;
      if (last.matches("p, div, h1, h2, h3, h4, h5, h6, li")) target = last;
      else if (last.matches("ul, ol") && last.lastElementChild?.tagName === "LI") target = last.lastElementChild;
      if (target) {
        const marker = document.createElement("template");
        marker.innerHTML = boundaryHtml;
        const boundaryNode = marker.content.firstChild;
        if (target.childNodes.length === 1 && target.firstChild.nodeName === "BR") target.insertBefore(boundaryNode, target.firstChild);
        else target.appendChild(boundaryNode);
        return template.innerHTML;
      }
    }
    return cleanHtml + boundaryHtml;
  }

  function insertHtml(html, fallbackText = "", options = {}) {
    const { alreadySanitized = false, normalizeWhitespace = true, inlineContext = hasInlinePrefixBeforeCaret() } = options;
    const clean = alreadySanitized
      ? String(html || "")
      : sanitizeHtml(html, { unwrapBlock: true, normalizeWhitespace, inlineContext });
    if (!clean) return insertText(fallbackText);
    const markerId = `composer-paste-${++pasteSeq}`;
    const insert = appendTypingBoundary(clean, markerId);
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
      get: () => selectionOffsets().start,
    },
    selectionEnd: {
      configurable: true,
      get: () => selectionOffsets().end,
    },
  });

  function findDomPositionAtOffset(targetOffset) {
    let remaining = Math.max(0, Number(targetOffset) || 0);
    const walker = document.createTreeWalker(input, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
    let node;
    let lastText = null;
    while ((node = walker.nextNode())) {
      if (node.nodeType === Node.TEXT_NODE) {
        const len = node.nodeValue ? node.nodeValue.length : 0;
        if (remaining <= len) return { node, offset: remaining };
        remaining -= len;
        lastText = node;
      } else if (node.tagName === "BR") {
        if (remaining <= 1) {
          const parent = node.parentNode || input;
          const idx = Array.prototype.indexOf.call(parent.childNodes, node);
          return { node: parent, offset: remaining === 0 ? idx : idx + 1 };
        }
        remaining -= 1;
      }
    }
    if (lastText) return { node: lastText, offset: lastText.nodeValue.length };
    return { node: input, offset: input.childNodes.length };
  }

  input.setSelectionRange = (start, end = start) => {
    const selection = window.getSelection();
    if (!selection) return;
    if (start <= 0 && end <= 0) {
      const range = document.createRange();
      range.selectNodeContents(input);
      range.collapse(true);
      selection.removeAllRanges();
      selection.addRange(range);
      return;
    }
    const maxLen = markdownValue().length;
    if (start >= maxLen && end >= maxLen) {
      placeCaretAtEnd();
      return;
    }
    try {
      const a = findDomPositionAtOffset(start);
      const b = end === start ? a : findDomPositionAtOffset(end);
      const range = document.createRange();
      range.setStart(a.node, a.offset);
      range.setEnd(b.node, b.offset);
      selection.removeAllRanges();
      selection.addRange(range);
    } catch {
      placeCaretAtEnd();
    }
  };
  input.setRangeText = (replacement, start, end, selectionMode = "preserve") => {
    const text = String(replacement);
    const hasQuote = !!input.querySelector("blockquote[data-composer-quote]");
    let range = selectionRange();
    if (!range || input.selectionStart !== start || input.selectionEnd !== end) {
      if (!hasQuote) {
        try {
          const a = findDomPositionAtOffset(start);
          const b = findDomPositionAtOffset(end);
          range = document.createRange();
          range.setStart(a.node, a.offset);
          range.setEnd(b.node, b.offset);
        } catch {
          range = null;
        }
      } else {
        // 含引用块时仅尝试在当前光标所在文本节点局部替换，避免破坏引用块结构
        const active = selectionRange();
        if (active && active.collapsed && active.startContainer.nodeType === Node.TEXT_NODE) {
          const delta = end - start;
          const localEnd = active.startOffset;
          const localStart = Math.max(0, localEnd - delta);
          if (localEnd >= localStart) {
            range = document.createRange();
            range.setStart(active.startContainer, localStart);
            range.setEnd(active.startContainer, localEnd);
          }
        }
      }
    }
    if (range) {
      const selection = window.getSelection();
      if (selection) {
        selection.removeAllRanges();
        selection.addRange(range);
      }
      // 优先通过 execCommand 保持原生 Ctrl/Cmd+Z 撤销栈
      let replaced = false;
      try {
        replaced = text
          ? document.execCommand("insertText", false, text)
          : document.execCommand("delete", false);
      } catch {
        replaced = false;
      }
      if (!replaced) {
        range.deleteContents();
        if (text) {
          const inserted = document.createTextNode(text);
          range.insertNode(inserted);
          range.selectNode(inserted);
          if (selectionMode !== "select") range.collapse(selectionMode === "start");
        } else {
          range.collapse(true);
        }
        if (selection) {
          selection.removeAllRanges();
          selection.addRange(range);
        }
      }
      syncEmpty();
      return;
    }
    const value = markdownValue();
    input.value = value.slice(0, start) + text + value.slice(end);
    input.setSelectionRange(start + text.length, start + text.length);
  };
  input.insertClipboardHtml = insertHtml;
  input.insertPlainText = insertText;
  input.hasInlinePrefixBeforeCaret = hasInlinePrefixBeforeCaret;
  input.sanitizeClipboardHtml = (html, options = {}) => sanitizeHtml(html, { unwrapBlock: true, normalizeWhitespace: true, ...options });
  input.getRichHtml = () => sanitizeHtml(input.innerHTML);
  input.setRichHtml = (html) => {
    const template = document.createElement("template");
    const clean = sanitizeHtml(html);
    template.innerHTML = clean ? appendTypingBoundary(clean) : "";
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
const RASTER_IMAGE_MIMES = new Set([
  "image/png", "image/jpeg", "image/jpg", "image/gif", "image/webp", "image/bmp", "image/avif",
]);

const DB_REF_TYPE_LABELS = {
  mysql: "MySQL", postgres: "PostgreSQL", sqlite: "SQLite",
  pglite: "PGlite", oracle: "Oracle", clickhouse: "ClickHouse",
};
const DB_REF_ICON = '<svg viewBox="0 0 16 16"><ellipse cx="8" cy="3.6" rx="5.4" ry="2.2"/><path d="M2.6 3.6v8.8c0 1.2 2.4 2.2 5.4 2.2s5.4-1 5.4-2.2V3.6"/><path d="M2.6 8c0 1.2 2.4 2.2 5.4 2.2s5.4-1 5.4-2.2"/></svg>';
const CHAT_REF_ICON = '<svg viewBox="0 0 16 16"><path d="M2.5 3.5a2 2 0 012-2h7a2 2 0 012 2v6a2 2 0 01-2 2H6l-3.5 3v-11z" stroke-linejoin="round"/></svg>';
const PROJECT_REF_ICON = '<svg viewBox="0 0 16 16"><path d="M2.5 4.5a1 1 0 011-1h2.6a1 1 0 01.8.4l.7 1a1 1 0 00.8.4h5.1a1 1 0 011 1v5.3a1 1 0 01-1 1h-10a1 1 0 01-1-1V4.5z" stroke-linejoin="round"/></svg>';
const FILE_REF_ICON = '<svg viewBox="0 0 16 16"><path d="M4 1.8h5l3 3V14H4z" stroke-linejoin="round"/><path d="M9 1.8v3h3"/></svg>';
const SKILL_REF_ICON = '<svg viewBox="0 0 16 16"><path d="M8 1.8l1.1 3.1L12.2 6 9.1 7.1 8 10.2 6.9 7.1 3.8 6l3.1-1.1L8 1.8zM12.5 10l.6 1.7 1.7.6-1.7.6-.6 1.7-.6-1.7-1.7-.6 1.7-.6.6-1.7z" stroke-linejoin="round"/></svg>';

// 文件类型 → 中文标签 + 徽标配色（覆盖常见办公、版式、媒体、代码与任意扩展名）
const FILE_KINDS = [
  { exts: ["xls", "xlsx", "xlsm", "csv", "tsv", "ods"], label: "表格", cls: "excel" },
  { exts: ["doc", "docx", "odt", "rtf", "pages", "wps", "ofd", "epub"], label: "文档", cls: "word" },
  { exts: ["ppt", "pptx", "key", "dps"], label: "演示", cls: "ppt" },
  { exts: ["pdf"], label: "PDF", cls: "pdf" },
  { exts: ["zip", "rar", "7z", "tar", "gz", "bz2", "xz", "tgz"], label: "压缩包", cls: "archive" },
  { exts: ["mp3", "wav", "flac", "aac", "ogg", "m4a", "wma", "opus"], label: "音频", cls: "media" },
  { exts: ["mp4", "mov", "avi", "mkv", "webm", "flv", "wmv", "m4v"], label: "视频", cls: "media" },
  { exts: ["png", "jpg", "jpeg", "gif", "webp", "bmp", "avif", "svg", "ico", "tif", "tiff", "heic", "heif", "psd"], label: "图片", cls: "image" },
  { exts: ["js", "ts", "jsx", "tsx", "mjs", "cjs", "py", "java", "go", "rs", "c", "cpp", "h", "hpp", "cs", "php", "rb", "sh", "bash", "zsh", "ps1", "bat", "cmd", "sql", "json", "yaml", "yml", "xml", "html", "htm", "css", "scss", "less", "toml", "ini", "vue", "svelte"], label: "代码", cls: "code" },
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
    if (src.startsWith("pi-preview:")) img.crossOrigin = "anonymous";
    img.onload = () => resolve(img);
    img.onerror = reject;
    img.src = src;
  });
}

/** 缩放过大图片；体积仍过大时转 JPEG。返回 { data, mimeType, dataUrl } */
async function normalizeImage(dataUrl, model = state.session?.model) {
  try {
    const img = await loadImageEl(dataUrl);
    let mime = dataUrl.slice(5, dataUrl.indexOf(";")) || "image/png";
    let outUrl = dataUrl;
    const profile = model?.inputLimits?.images?.resize || {};
    const width = Number(profile.maxWidth) > 0 ? Number(profile.maxWidth) : MAX_IMAGE_DIM;
    const height = Number(profile.maxHeight) > 0 ? Number(profile.maxHeight) : MAX_IMAGE_DIM;
    const budget = Number(profile.maxBytes) > 0 ? Math.min(MAX_IMAGE_B64, Number(profile.maxBytes)) : MAX_IMAGE_B64;
    const scale = Math.min(1, width / img.naturalWidth, height / img.naturalHeight);
    if (dataUrl.startsWith("pi-preview:") || scale < 1 || dataUrl.length > budget) {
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

function isRasterImageFile(fileName, mimeType) {
  const mime = String(mimeType || "").toLowerCase().trim();
  if (RASTER_IMAGE_MIMES.has(mime)) return true;
  if (mime && mime.startsWith("image/")) return false; // svg/tiff/heic/ico/psd 等走普通文件附件避免解码报错
  return Boolean(IMAGE_MIME_BY_EXT[extOf(fileName)]);
}

function normalizeAttachPath(filePath) {
  const value = String(filePath || "").trim();
  if (!value) return "";
  const isWin = typeof PiPlatform !== "undefined" ? !!PiPlatform.isWindows : /Windows/i.test(navigator.userAgent || "");
  return isWin ? value.replace(/\//g, "\\").toLowerCase() : value;
}

async function addImageAttachment(dataUrl, name, owner = captureComposerOwner(), { fallbackOnError = false } = {}) {
  return loadComposerAttachment(owner, async () => {
    const norm = await normalizeImage(dataUrl, owner.model);
    if (!norm) {
      if (!fallbackOnError) toast("图片读取失败", "error");
      return false;
    }
    if (norm.data.length > MAX_IMAGE_B64) {
      if (!fallbackOnError) toast("图片过大，无法附加", "warning");
      return false;
    }
    appendComposerAttachment(owner, {
      id: ++attachSeq,
      kind: "image",
      name: name || `图片-${timestampName()}.png`,
      size: Math.round((norm.data.length * 3) / 4),
      data: norm.data,
      mimeType: norm.mimeType,
      previewUrl: norm.dataUrl,
    });
    return true;
  });
}

function appendFilePathAttachment(owner, { path: filePath, name, size, isDir }) {
  if (isDir) {
    appendComposerAttachment(owner, {
      id: ++attachSeq,
      kind: "file",
      isDir: true,
      name,
      path: filePath,
      size: 0,
      ext: "",
      typeLabel: "文件夹",
      kindCls: "folder",
    });
    return;
  }
  const ext = extOf(name);
  const kind = fileKind(ext);
  appendComposerAttachment(owner, {
    id: ++attachSeq,
    kind: "file",
    isDir: false,
    name,
    path: filePath,
    size,
    ext,
    typeLabel: kind.label,
    kindCls: kind.cls,
  });
}

/** 用户点选聊天文件时复用只读预览和已验证路径，不授予文件选择器的通用读取权限。 */
async function attachReplyFile(path) {
  const owner = captureComposerOwner();
  await loadComposerAttachment(owner, async () => {
    const [file] = await api.resolvePaths([path], "");
    if (!file?.exists || !file.resolved) throw new Error("文件不存在，可能已被移动或删除");
    const name = baseName(file.resolved);
    if (!file.isDir && IMAGE_MIME_BY_EXT[extOf(name)]) {
      const preview = await api.previewChatImage(file.resolved, "");
      if (preview?.ok) {
        try {
          if (await addImageAttachment(preview.url, name, owner, { fallbackOnError: true })) return;
        } finally {
          api.previewRelease(preview.token);
        }
      }
      toast("图片无法直接附加，已改为引用文件路径", "warning");
    }
    appendFilePathAttachment(owner, { path: file.resolved, name, isDir: file.isDir });
  });
  if (owner === captureComposerOwner()) els.input.focus();
}

/** 按路径添加附件：光栅图片转 base64（失败或过大自动降级为路径引用），其余文件及文件夹均以路径引用 */
async function addPathAttachment(p, knownInfo, owner = captureComposerOwner()) {
  return loadComposerAttachment(owner, async () => {
    const name = baseName(p);
    const ext = extOf(name);
    const knownObj = knownInfo && typeof knownInfo === "object" ? knownInfo : null;
    const knownSize = knownObj ? knownObj.size : knownInfo;
    const knownIsDir = knownObj ? Boolean(knownObj.isDir) : false;

    let stat = null;
    if (typeof api.fileStat === "function") {
      try {
        stat = await api.fileStat(p);
      } catch {
        stat = null;
      }
    }
    if (!stat) {
      if (knownIsDir || Number.isFinite(knownSize)) {
        stat = { size: knownIsDir ? 0 : knownSize, isDir: knownIsDir };
      } else {
        toast(`文件不存在：${name}`, "error");
        return;
      }
    }
    if (stat.isDir) {
      appendFilePathAttachment(owner, { path: p, name, size: 0, isDir: true });
      return;
    }
    if (IMAGE_MIME_BY_EXT[ext] && typeof api.readFileBase64 === "function") {
      const res = await api.readFileBase64(p);
      if (res && res.ok) {
        const added = await addImageAttachment(
          `data:${IMAGE_MIME_BY_EXT[ext]};base64,${res.data}`,
          name,
          owner,
          { fallbackOnError: true }
        );
        if (added) return;
      }
      // 读取失败（如超过 30MB 或浏览器无法解码）→ 退化为路径引用
    }
    appendFilePathAttachment(owner, { path: p, name, size: stat.size, isDir: false });
  });
}

async function saveBrowserFileToTemp(file, owner) {
  if (typeof api.saveClipboardFileTemp !== "function") {
    toast(`无法获取文件路径：${file.name}`, "warning");
    return;
  }
  const fallbackName = file.name || `粘贴文件-${timestampName()}.bin`;
  try {
    const buffer = await file.arrayBuffer();
    const res = await api.saveClipboardFileTemp({
      name: fallbackName,
      data: new Uint8Array(buffer),
    });
    if (res && res.ok && res.path) {
      await addPathAttachment(res.path, { size: res.size, isDir: false }, owner);
      return;
    }
    toast(`附件保存失败：${(res && res.error) || fallbackName}`, "warning");
  } catch (error) {
    toast(`附件读取失败：${error && error.message ? error.message : fallbackName}`, "error");
  }
}

function addBrowserFile(file, owner = captureComposerOwner(), options = {}) {
  const isDir = Boolean(options.isDir);
  const osPath = options.osPath !== undefined ? String(options.osPath || "") : api.getPathForFile(file);
  if (!isDir && isRasterImageFile(file.name, file.type)) {
    return loadComposerAttachment(owner, async () => {
      let added = false;
      try {
        const dataUrl = await new Promise((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(reader.result);
          reader.onerror = () => reject(reader.error);
          reader.readAsDataURL(file);
        });
        added = await addImageAttachment(dataUrl, file.name, owner, { fallbackOnError: true });
      } catch {
        added = false;
      }
      if (added) return;
      if (osPath) await addPathAttachment(osPath, { size: file.size, isDir: false }, owner);
      else await saveBrowserFileToTemp(file, owner);
    }).catch((error) => toast(`附件读取失败：${error.message}`, "error"));
  }
  if (osPath) return addPathAttachment(osPath, { size: file.size, isDir }, owner);
  if (isDir) {
    toast(`无法获取文件夹路径：${file.name}`, "warning");
    return Promise.resolve();
  }
  return loadComposerAttachment(owner, () => saveBrowserFileToTemp(file, owner));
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
  updateSendEnabled();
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
    } else if (att.isDir) {
      chip.innerHTML =
        `<span class="attach-badge folder">${PROJECT_REF_ICON}</span>` +
        `<span class="attach-meta"><span class="attach-name" data-tip="${escapeHtml(att.path)}">${escapeHtml(att.name)}</span>` +
        `<span class="attach-sub">文件夹</span></span>`;
    } else {
      const badge = (att.ext || "file").slice(0, 4).toUpperCase();
      const sizeText = fmtSize(att.size);
      const sub = sizeText ? `${att.typeLabel} · ${sizeText}` : att.typeLabel;
      chip.innerHTML =
        `<span class="attach-badge ${att.kindCls}">${escapeHtml(badge)}</span>` +
        `<span class="attach-meta"><span class="attach-name" data-tip="${escapeHtml(att.path)}">${escapeHtml(att.name)}</span>` +
        `<span class="attach-sub">${escapeHtml(sub)}</span></span>`;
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

// 外部复制（终端、编辑器、整段网页选择）常在首尾附带空白换行或空段落，粘贴后不应多出一行。
function trimPasteBreak(text, html) {
  const plain = String(text || "")
    .replace(/\r\n?/g, "\n")
    .replace(/^(?:[ \t]*\n)+/, "")
    .replace(/(?:\n[ \t]*)+$/, "");
  if (!html) return { text: plain, html };
  const template = document.createElement("template");
  template.innerHTML = html;
  trimEmptyEdge(template.content, "firstChild");
  trimEmptyEdge(template.content, "lastChild");
  return { text: plain, html: template.innerHTML };
}

function isRemovablePasteEdgeNode(node) {
  if (node.nodeType === Node.COMMENT_NODE) return true;
  if (node.nodeType === Node.TEXT_NODE) {
    if (node.data.trim()) return false;
    if (/[\r\n]/.test(node.data)) return true;
    return !!(node.parentNode && [...node.parentNode.children].some((child) => /^(P|DIV|BR|BLOCKQUOTE|PRE|UL|OL|TABLE|H[1-6])$/.test(child.nodeName)));
  }
  if (node.nodeType !== Node.ELEMENT_NODE) return false;
  if (/^(BR|META|STYLE|SCRIPT|LINK|TITLE)$/.test(node.nodeName)) return true;
  return /^(P|DIV|SPAN)$/.test(node.nodeName) && !node.textContent.trim() &&
    !node.querySelector("img, hr, table, ul, ol, pre, blockquote");
}

function trimEmptyEdge(node, edge) {
  for (let child = node[edge]; child;) {
    if (isRemovablePasteEdgeNode(child)) {
      child.remove();
      child = node[edge];
      continue;
    }
    if (child.nodeType === Node.TEXT_NODE) {
      const next = edge === "firstChild"
        ? child.data.replace(/^(?:[ \t]*\r?\n)+/, "")
        : child.data.replace(/(?:\r?\n[ \t]*)+$/, "");
      if (next !== child.data) child.data = next;
      return;
    }
    if (child.nodeType === Node.ELEMENT_NODE && child.nodeName !== "PRE" &&
        !child.matches("img, hr, table, blockquote") && child.childNodes.length) {
      trimEmptyEdge(child, edge);
      if (isRemovablePasteEdgeNode(child)) {
        child.remove();
        child = node[edge];
        continue;
      }
    }
    return;
  }
}

const RICH_PASTE_SELECTOR = "h1, h2, h3, h4, h5, h6, strong, b, em, i, s, del, strike, u, code, pre, a, blockquote, ul, ol, table, hr, sup, sub";

function insertClipboardContent(html, text) {
  const inlineContext = typeof els.input.hasInlinePrefixBeforeCaret === "function" && els.input.hasInlinePrefixBeforeCaret();
  let richHtml = "";
  let alreadySanitized = false;
  if (html) {
    const clean = typeof els.input.sanitizeClipboardHtml === "function"
      ? els.input.sanitizeClipboardHtml(html, { inlineContext })
      : html;
    const probe = document.createElement("template");
    probe.innerHTML = clean;
    if (probe.content.querySelector(RICH_PASTE_SELECTOR) || !text) {
      richHtml = clean;
      alreadySanitized = typeof els.input.sanitizeClipboardHtml === "function";
    }
  }
  // 网页/文档已有真实语义格式时保留；纯文本及无语义 HTML（如编辑器纯文本外壳、单行 <pre>）才解析 Markdown，
  // 否则退回纯文本粘贴，避免 HTML 块外壳或句中块级 Markdown 引入多余换行。
  if (!richHtml && text) {
    const template = document.createElement("template");
    template.innerHTML = Markdown.render(text.replace(/\r\n?/g, "\n"), { editable: true });
    const first = template.content.firstElementChild;
    const singleParagraph = template.content.childElementCount === 1 && first && first.tagName === "P";
    const singleLine = !text.includes("\n");
    if (template.content.querySelector(RICH_PASTE_SELECTOR)) {
      if (singleParagraph) richHtml = first.innerHTML;
      else if (!inlineContext && !singleLine) richHtml = template.innerHTML;
    }
  }
  if (richHtml) els.input.insertClipboardHtml(richHtml, text, { alreadySanitized, inlineContext });
  else if (text) els.input.insertPlainText(text);
  els.input.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertFromPaste", data: text }));
}

function collectTransferFiles(dataTransfer) {
  if (!dataTransfer) return [];
  const out = [];
  const seenFiles = new Set();
  const seenPaths = new Set();
  const pushEntry = (file, isDir = false) => {
    if (!file || seenFiles.has(file)) return;
    seenFiles.add(file);
    const osPath = api.getPathForFile(file) || "";
    const pathKey = normalizeAttachPath(osPath);
    if (pathKey && seenPaths.has(pathKey)) return;
    if (pathKey) seenPaths.add(pathKey);
    out.push({ file, osPath, isDir });
  };
  // files 按顺序映射 items 中的文件项，同一张截图可能返回不同的 File 实例。
  const files = dataTransfer.files || [];
  let fileIndex = 0;
  for (const item of [...(dataTransfer.items || [])]) {
    if (!item || item.kind !== "file") continue;
    let isDir = false;
    try {
      const entry = typeof item.webkitGetAsEntry === "function" ? item.webkitGetAsEntry() : null;
      isDir = Boolean(entry && entry.isDirectory);
    } catch {
      isDir = false;
    }
    pushEntry(item.getAsFile() ?? files[fileIndex], isDir);
    fileIndex++;
  }
  for (; fileIndex < files.length; fileIndex++) {
    pushEntry(files[fileIndex]);
  }
  return out;
}

function isClipboardTextRedundantForPaths(text, attachedPaths, eventFiles) {
  const lines = String(text || "")
    .split(/\r?\n/)
    .map((line) => line.trim().replace(/^["']|["']$/g, ""))
    .filter(Boolean);
  if (!lines.length) return false;
  const known = new Set();
  const addKnown = (value) => {
    const clean = String(value || "").trim();
    if (!clean) return;
    known.add(clean.toLowerCase());
    known.add(clean.replace(/\\/g, "/").toLowerCase());
  };
  for (const p of attachedPaths || []) {
    addKnown(p);
    addKnown(baseName(p));
    addKnown(`file:///${String(p).replace(/\\/g, "/").replace(/^\/+/, "")}`);
  }
  for (const entry of eventFiles || []) {
    if (entry.osPath) {
      addKnown(entry.osPath);
      addKnown(baseName(entry.osPath));
    }
    if (entry.file && entry.file.name) addKnown(entry.file.name);
  }
  return lines.every((line) => known.has(line.toLowerCase()) || known.has(line.replace(/\\/g, "/").toLowerCase()));
}

function handleComposerPaste(e) {
  const cd = e.clipboardData;
  if (!cd) return;
  const owner = captureComposerOwner();
  const rawHtml = cd.getData("text/html") || "";
  const rawText = cd.getData("text/plain") || cd.getData("text") || "";
  const rawUriList = cd.getData("text/uri-list") || "";
  const embedded = clipboardEmbeddedImages(rawHtml);
  const { text, html } = trimPasteBreak(rawText, embedded.html);
  // 必须在同步事件帧内取出 File 与 osPath，异步后 Chromium 会清空 DataTransferItemList
  const eventFiles = collectTransferFiles(cd);
  const types = [...(cd.types || [])];
  const hasFileSignal = eventFiles.length > 0 || types.includes("Files") || types.includes("text/uri-list") || Boolean(rawUriList.trim());

  // 纯文本 / 富文本快路径：同步插入，保持零延迟与既有撤销栈体验
  if (!embedded.sources.length && !hasFileSignal && (html || text)) {
    e.preventDefault();
    insertClipboardContent(html, text);
    return;
  }

  e.preventDefault();
  loadComposerAttachment(owner, async () => {
    let osPaths = [];
    if (typeof api.readClipboardFiles === "function") {
      try {
        const list = await api.readClipboardFiles();
        if (Array.isArray(list)) osPaths = list.filter((p) => typeof p === "string" && p.trim());
      } catch {
        osPaths = [];
      }
    }

    const handledPathKeys = new Set();
    const attachedPaths = [];

    // 1) 系统剪贴板真实文件/文件夹路径（完整支持多选、目录、所有扩展名，且已获 fileAccess 授权）
    for (const p of osPaths) {
      const key = normalizeAttachPath(p);
      if (!key || handledPathKeys.has(key)) continue;
      handledPathKeys.add(key);
      attachedPaths.push(p);
      await addPathAttachment(p, undefined, owner);
    }

    // 2) 渲染层 paste 事件中的文件项（补齐无本地路径的内存/虚拟文件、截图、拖拽流文件等）
    const osPathNames = new Set(osPaths.map((p) => baseName(p).toLowerCase()));
    let attachedEventFiles = 0;
    for (const entry of eventFiles) {
      const { file, osPath, isDir } = entry;
      // HTML 内嵌图和剪贴板原生图像是同一内容的两种格式，避免重复附加
      if (embedded.sources.length && !osPath && file.type && file.type.startsWith("image/")) continue;
      const pathKey = normalizeAttachPath(osPath);
      if (pathKey && handledPathKeys.has(pathKey)) continue;
      if (!osPath && file.name && osPathNames.has(file.name.toLowerCase())) continue;
      if (pathKey) {
        handledPathKeys.add(pathKey);
        attachedPaths.push(osPath);
      }
      await addBrowserFile(file, owner, { osPath, isDir });
      attachedEventFiles += 1;
    }

    // 3) HTML 内嵌 data:image/* 图片
    for (const source of embedded.sources) {
      await addImageAttachment(source, undefined, owner);
    }

    const hasAnyFiles = attachedPaths.length > 0 || attachedEventFiles > 0;
    // 4) 若已附加文件且剪贴板文本只是系统/IDE 附带的文件名/路径，避免重复塞进输入框
    if ((html || text) && !(hasAnyFiles && !html && isClipboardTextRedundantForPaths(text, attachedPaths, eventFiles))) {
      insertClipboardContent(html, text);
    }

    // 5) 兜底：既无文件也无内嵌图也无文本时，读取系统剪贴板原生位图或文本
    if (!hasAnyFiles && !embedded.sources.length && !html && !text) {
      const dataUrl = typeof api.readClipboardImage === "function" ? await api.readClipboardImage() : null;
      if (dataUrl) {
        await addImageAttachment(dataUrl, `截图-${timestampName()}.png`, owner);
        return;
      }
      if (typeof api.readClipboardText === "function") {
        const res = await api.readClipboardText();
        const fallbackText = res && res.ok && typeof res.text === "string" ? trimPasteBreak(res.text, "").text : "";
        if (fallbackText) insertClipboardContent("", fallbackText);
      }
    }
  }).catch((error) => toast(`剪贴板读取失败：${error.message}`, "error"));
}

els.input.addEventListener("paste", handleComposerPaste);

function isEditableOrIsolatedPasteTarget(node) {
  if (!node || node === document || node === document.body || node === document.documentElement) return false;
  const el = node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement;
  if (!el || el === els.input || els.input.contains(el)) return false;
  if (el.closest("input, textarea, select, [contenteditable='true'], [contenteditable=''], .xterm, .cm-editor")) return true;
  if (el.closest("#terminal-panel, #terminal-workspace-panel, #terminal-workspace, #editor-panel, #ssh-panel, #ssh-workspace, #db-panel, #git-panel, #artifacts-panel, .modal-overlay")) return true;
  return false;
}

// 聊天区全局粘贴兜底：焦点在消息区/空白处时按 Ctrl+V 也能直接粘贴任意文件、图片或文本到输入区
document.addEventListener("paste", (e) => {
  if (e.defaultPrevented) return;
  if (els.input.contains(e.target)) return;
  if (els.input.readOnly || els.input.offsetParent === null) return;
  if (typeof Shortcuts !== "undefined" && Shortcuts.dialogOpen()) return;
  if (isEditableOrIsolatedPasteTarget(e.target) || isEditableOrIsolatedPasteTarget(document.activeElement)) return;
  els.input.focus({ preventScroll: true });
  handleComposerPaste(e);
});

// --- 拖拽：全窗口放置，虚线遮罩提示 --------------------------------------------

let dragDepth = 0;

function eventHasFiles(e) {
  return e.dataTransfer && [...(e.dataTransfer.types || [])].includes("Files");
}

window.addEventListener("dragenter", (e) => {
  if (e.defaultPrevented || !eventHasFiles(e)) return;
  e.preventDefault();
  dragDepth++;
  els.dropOverlay.classList.remove("hidden");
});
window.addEventListener("dragover", (e) => {
  if (e.defaultPrevented) return;
  if (eventHasFiles(e)) e.preventDefault();
});
window.addEventListener("dragleave", (e) => {
  if (e.defaultPrevented || !eventHasFiles(e)) return;
  dragDepth = Math.max(0, dragDepth - 1);
  if (!dragDepth) els.dropOverlay.classList.add("hidden");
});
window.addEventListener("drop", (e) => {
  if (e.defaultPrevented || !eventHasFiles(e)) return;
  e.preventDefault();
  dragDepth = 0;
  els.dropOverlay.classList.add("hidden");
  const owner = captureComposerOwner();
  for (const entry of collectTransferFiles(e.dataTransfer)) {
    addBrowserFile(entry.file, owner, { osPath: entry.osPath, isDir: entry.isDir });
  }
  els.input.focus();
});

// --- 回形针：系统文件选择器 -----------------------------------------------------

els.btnAttach.addEventListener("click", async () => {
  const owner = captureComposerOwner();
  const paths = await api.pickFiles();
  for (const p of paths || []) await addPathAttachment(p, undefined, owner);
  if (owner === composerOwner) els.input.focus();
});

// --- 「+」菜单：附件 / 数据库引用 / SSH 引用合并成一个入口 -------------------------

UiMenu.bind(els.btnComposeAdd, els.composeAddMenu, {
  onOpen() {
    hideDbRefPopover();
    if (window.SshManager) window.SshManager.hideReferencePicker();
  },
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

els.dbRefPopover.addEventListener("keydown", (event) => {
  if (PiPlatform.isImeKey(event)) return;
  const rows = [...els.dbRefPopover.querySelectorAll("[data-source-id]")];
  if (event.key === "Escape") {
    event.preventDefault();
    event.stopPropagation();
    hideDbRefPopover();
    els.input.focus();
    return;
  }
  if (!rows.length) return;
  const current = rows.findIndex((row) => row.classList.contains("selected") || row === document.activeElement);
  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    event.preventDefault();
    const next = current < 0 ? (event.key === "ArrowUp" ? rows.length - 1 : 0)
      : (current + (event.key === "ArrowDown" ? 1 : -1) + rows.length) % rows.length;
    rows.forEach((row, idx) => row.classList.toggle("selected", idx === next));
    rows[next].scrollIntoView({ block: "nearest" });
  } else if (event.key === "Enter") {
    event.preventDefault();
    const target = rows[current >= 0 ? current : 0];
    if (target) target.click();
  }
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
  if (event.key === "Escape" && !els.dbRefPopover.classList.contains("hidden")) {
    event.preventDefault();
    event.stopPropagation();
    hideDbRefPopover();
  }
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
  if (workspaceReferenceTimer) {
    clearTimeout(workspaceReferenceTimer);
    workspaceReferenceTimer = null;
  }
  if (!contextReferenceVisible() && !contextReferenceTrigger && !contextReferenceItems.length) return;
  els.contextRefPopup.classList.add("hidden");
  els.contextRefPopup.replaceChildren();
  contextReferenceItems = [];
  contextReferenceIndex = 0;
  contextReferenceTrigger = null;
  workspaceReferenceRequest++;
}

function findContextReferenceTrigger(cachedValue) {
  const input = els.input;
  const value = cachedValue !== undefined ? cachedValue : input.value;
  if (!value.includes("@")) return null;
  const caret = input.selectionStart ?? value.length;
  if (input.selectionEnd !== caret) return null;
  const match = value.slice(0, caret).match(/(^|[\s(])@([^\s@\[\]]*)$/);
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

let workspaceReferenceTimer = null;

function loadWorkspaceReferenceCandidates(trigger) {
  clearTimeout(workspaceReferenceTimer);
  const rawQuery = String(trigger.query || "").trim();
  const request = ++workspaceReferenceRequest;
  workspaceReferenceQuery = rawQuery;
  workspaceReferenceCwd = state.cwd;
  const { scope, needle } = parseContextReferenceQuery(rawQuery);
  // 类型列表阶段（只输入了 @）不需要扫描文件
  if (!state.cwd || !["all", "file", "directory"].includes(scope) || (scope === "all" && !needle)) {
    workspaceReferenceItems = [];
    return;
  }
  workspaceReferenceTimer = setTimeout(() => {
    api.searchWorkspaceEntries(state.cwd, needle, scope === "all" ? "" : scope).then((result) => {
      const current = findContextReferenceTrigger();
      if (request !== workspaceReferenceRequest || !current || state.cwd !== trigger.cwd || current.query.trim() !== rawQuery) return;
      workspaceReferenceItems = result && result.ok && Array.isArray(result.entries) ? result.entries : [];
      renderContextReferencePopup(contextReferenceCandidates(current.query));
    }).catch(() => {});
  }, 110);
}

function updateContextReferencePopup(cachedValue) {
  const trigger = findContextReferenceTrigger(cachedValue);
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

let lastComposerHeight = "";
let lastComposerHeightPx = 0;
let lastComposerTextLen = 0;
function isComposerInputEmpty() {
  const input = els.input;
  if (!input) return true;
  if (input.tagName === "TEXTAREA") return !input.value;
  if (!input.firstChild) return true;
  if (
    input.childNodes.length === 1 &&
    (input.firstChild.nodeName === "BR" || (input.firstChild.nodeType === 3 && !input.firstChild.data))
  ) {
    return true;
  }
  return false;
}
function autogrow(forceMeasure = false) {
  if (isComposerInputEmpty()) {
    if (lastComposerHeight !== "") {
      els.input.style.height = "";
      lastComposerHeight = "";
      lastComposerHeightPx = 0;
    }
    lastComposerTextLen = 0;
    return;
  }
  const curLen = els.input.value.length;
  const mayShrink = forceMeasure || curLen < lastComposerTextLen || !lastComposerHeightPx;
  lastComposerTextLen = curLen;
  if (!mayShrink && lastComposerHeightPx >= 220) return;
  if (mayShrink) els.input.style.height = "auto";
  const measured = els.input.scrollHeight;
  const clamped = Math.min(measured, 220);
  if (!mayShrink && clamped <= lastComposerHeightPx) return;
  const next = clamped + "px";
  if (mayShrink || next !== lastComposerHeight) {
    els.input.style.height = next;
    lastComposerHeight = next;
    lastComposerHeightPx = clamped;
  }
}

let composerSendPending = false;

function nextClientMessageId() {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return crypto.randomUUID();
  return `cm_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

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
  if (composerSendPending || state.switchingKernel) return false;
  if (!els.input.value.trim() && !state.pendingAttachments.length) return false;
  const side = els.input.value.trim().match(/^\/side(?:\s+([\s\S]+))?$/i);
  if (side && window.SideChat) {
    els.input.value = "";
    hideSlashPopup();
    autogrow();
    saveComposerDraft();
    updateSendEnabled();
    SideChat.open("", side[1] || "");
    return true;
  }
  const owner = captureComposerOwner();
  const resumeTyping = document.activeElement === els.input || document.activeElement === els.btnSend;
  // 在第一个 await 之前用标志位锁定本次提交，不再同步切换 contenteditable 的 readOnly，
  // 彻底消除每次按 Enter 发送时 Chromium 将焦点弹到 body 再拉回的焦点抖动。
  composerSendPending = true;
  owner.pending += 1;
  updateSendEnabled();
  els.btnComposeAdd.disabled = true;
  els.btnAttach.disabled = true;
  els.btnDbRef.disabled = true;
  if (els.btnSshRef) els.btnSshRef.disabled = true;
  els.attachTray.inert = true;
  let locked = true;
  const unlock = () => {
    if (!locked) return;
    locked = false;
    if (state.sendPreparing) setComposerPreparing(false);
    composerSendPending = false;
    els.btnComposeAdd.disabled = false;
    els.btnAttach.disabled = false;
    els.btnDbRef.disabled = false;
    if (els.btnSshRef) els.btnSshRef.disabled = false;
    els.attachTray.inert = false;
    updateSendEnabled();
    if (resumeTyping && resolvedComposerOwner(owner) === composerOwner &&
        [document.body, els.btnSend, els.btnStop].includes(document.activeElement)) {
      els.input.focus({ preventScroll: true });
    }
  };
  try {
    return await submitComposer(owner, complementary, unlock);
  } catch (error) {
    toast(`发送失败：${errorText(error)}`, "error");
    return false;
  } finally {
    unlock();
    resolvedComposerOwner(owner).pending -= 1;
  }
}

async function submitComposer(owner, complementary, unlock) {
  const busyMode = resolveBusySendMode(complementary);
  // 「/plan 要做的事」：进入计划模式，后面的内容照常发出；只有 /plan 时只切换模式
  if (window.PlanMode && /^\/plan(\s|$)/i.test(els.input.value.trim())) {
    const rest = await PlanMode.consumeCommand(els.input.value);
    if (owner !== composerOwner) return false;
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
  const compact = text.match(/^\/compact(?:\s+([\s\S]+))?$/i);
  const richHtml = typeof els.input.getRichHtml === "function" ? els.input.getRichHtml() : "";
  const atts = compact ? [] : state.pendingAttachments.slice();
  const waitsForBackend = !compact && (state.projectConnecting || state.sessionPreparing);
  let staged = false;
  let preMountedTurn = null;

  const clearSubmittedComposer = () => {
    recordInputHistory(text);
    els.input.value = "";
    autogrow();
    const sentIds = new Set(atts.map((att) => att.id));
    state.pendingAttachments = state.pendingAttachments.filter((att) => !sentIds.has(att.id));
    renderAttachTray();
    saveComposerDraft(); // 已发送：清掉该会话的草稿
  };
  const restoreSubmittedComposer = () => {
    if (preMountedTurn) {
      removeOptimisticTurn(preMountedTurn);
      preMountedTurn = null;
    }
    restoreComposerSubmission(owner, { text, html: richHtml, attachments: atts });
  };

  const buildPlainMessage = (baseText, fileAtts, imageAtts) => {
    let msg = baseText;
    if (fileAtts.length) {
      const lines = fileAtts.map((f) => {
        if (f.isDir) return `- "${f.path}"（文件夹）`;
        const meta = [f.typeLabel, fmtSize(f.size)].filter(Boolean).join("，");
        return meta ? `- "${f.path}"（${meta}）` : `- "${f.path}"`;
      });
      msg += (msg ? "\n\n" : "") + "我附加了以下文件（可用工具直接读取）：\n" + lines.join("\n");
    }
    if (!msg && imageAtts.length) msg = "[图片]";
    return msg;
  };

  try {
    const databases = atts.filter((att) => att.kind === "database");
    const chatReferences = atts.filter((att) => att.kind === "context-reference");
    const isSlash = text.startsWith("/");
    const images = atts
      .filter((a) => a.kind === "image")
      .map((a) => ({ type: "image", data: a.data, mimeType: a.mimeType }));
    const files = atts.filter((a) => a.kind === "file");
    const needsAsyncRefs = databases.length > 0 || chatReferences.length > 0;
    const needsVision = images.length > 0 && !currentModelSupportsImages();
    const canMountOptimisticNow = !compact && !isSlash && !needsAsyncRefs && !needsVision
      && !hasPendingQueue() && !state.isStreaming && !!(text || images.length || files.length)
      && !(state.connected && state.models?.length === 0);

    // 同步 0ms 乐观渲染快路径：在任何 await 之前立即挂载用户气泡与等待中助手壳，
    // 即使后端会话仍在连接/冷启动（waitsForBackend）也不会让用户输入凭空消失。
    let preBuiltItem = null;
    if (canMountOptimisticNow) {
      const message = buildPlainMessage(text, files, images);
      preBuiltItem = {
        id: ++queueSeq,
        clientMessageId: nextClientMessageId(),
        rawText: text,
        rawHtml: richHtml,
        atts,
        message,
        images,
      };
      if (window.__piChatPerf) window.__piChatPerf.begin(preBuiltItem.clientMessageId);
      clearSubmittedComposer();
      staged = true;
      hideSlashPopup();
      hideContextReferencePopup();
      hideDbRefPopover();
      if (window.SshManager) window.SshManager.hideReferencePicker();
      preMountedTurn = mountOptimisticTurn(preBuiltItem, {
        file: state.activeFile,
        phase: waitsForBackend ? "connecting" : "thinking",
        reveal: true,
      });
    } else if (waitsForBackend) {
      clearSubmittedComposer();
      staged = true;
    }

    if (waitsForBackend) {
      setComposerPreparing(true);
      if (!(await ensureConversationReady())) {
        if (staged) restoreSubmittedComposer();
        return false;
      }
      if (owner !== composerOwner) {
        if (staged) restoreSubmittedComposer();
        toast("会话已切换，消息保留在原会话的输入区", "warning", 3000);
        return false;
      }
    } else if (state.connected === false) {
      if (!(await ensureConversationReady())) {
        if (staged) restoreSubmittedComposer();
        return false;
      }
    }

    if (!text && !atts.length) return false;
    // 首次连接可能在用户按回车之后才完成。没有模型时不要创建失败的请求或暂停后续队列。
    if (!compact && state.connected && state.models?.length === 0 && !state.isStreaming) {
      if (staged) restoreSubmittedComposer();
      toast("请先登录订阅账号或添加 API Key。消息已保留，连接后再按回车发送。", "info", 5000);
      await window.openProviderManager({ page: "accounts" });
      return false;
    }

    // 同步直发路径：零额外微任务、零重复构造，直接在 Enter 同一事件循环内发出 prompt IPC。
    if (preBuiltItem) {
      staged = false;
      preMountedTurn = null;
      unlock();
      if (hasPendingQueue()) {
        removeOptimisticTurn(preBuiltItem.__optimisticTurn);
        preBuiltItem.__optimisticTurn = null;
        return appendPendingQueue(preBuiltItem);
      }
      if (state.isStreaming) {
        removeOptimisticTurn(preBuiltItem.__optimisticTurn);
        preBuiltItem.__optimisticTurn = null;
        if (busyMode === "steer") return await steerQueueItem(preBuiltItem);
        const qs = queueState();
        qs.items.push(preBuiltItem);
        qs.paused = false;
        renderQueueChips();
        if (typeof ensureSessionAutoPinned === "function") ensureSessionAutoPinned(state.activeFile);
        toast("已排到下轮，当前回复完成后自动发送", "info", 2600);
        return true;
      }
      return await sendQueueItem(preBuiltItem);
    }

    const target = { cwd: state.cwd, file: state.activeFile, session: state.session };
    if (compact) {
      if (state.isStreaming || state.runPhase === "compacting") {
        toast("请等当前会话运行结束后再压缩", "warning");
        return false;
      }
      clearSubmittedComposer();
      hideSlashPopup();
      try {
        const result = await api.command({ type: "compact", customInstructions: compact[1], __sessionFile: target.file });
        if (!result?.success) throw new Error(result?.error || "压缩失败");
        return true;
      } catch (error) {
        restoreSubmittedComposer();
        toast(`上下文压缩失败：${errorText(error)}`, "error");
        return false;
      }
    }

    // 元数据读取可能包含多次 schema 查询。仅在实际存在数据库/上下文引用时才 await。
    let dbContext = null;
    let chatReferenceContext = null;
    if (needsAsyncRefs) {
      [dbContext, chatReferenceContext] = await Promise.all([
        databases.length ? resolveDatabaseContext(databases) : null,
        chatReferences.length ? resolveChatReferenceContext(chatReferences) : null,
      ]);
      if (state.cwd !== target.cwd || state.activeFile !== target.file || state.session !== target.session) {
        if (staged) restoreSubmittedComposer();
        toast("会话已切换，消息保留在原会话的输入区", "warning", 3000);
        return false;
      }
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

    let message = buildPlainMessage(text, files, images);
    if (dbContext) message = DatabaseReference.append(message, dbContext.references, dbContext.context);
    if (validChatReferences.length) {
      message = ChatReference.append(message, validChatReferences, chatReferenceContext.context);
    }
    message = ChatReference.invokeSkill(message, validChatReferences);
    if (!message && images.length) message = "[图片]";

    const item = {
      id: ++queueSeq,
      clientMessageId: nextClientMessageId(),
      rawText: text,
      rawHtml: richHtml,
      atts,
      message,
      images,
    };

    if (!staged) clearSubmittedComposer();
    staged = false;
    hideSlashPopup();
    hideContextReferencePopup();
    hideDbRefPopover();
    if (window.SshManager) window.SshManager.hideReferencePicker();
    unlock();
    // 运行中：按「繁忙时的发送行为」插话或进入本地队列等待
    if (hasPendingQueue()) return appendPendingQueue(item);
    if (state.isStreaming) {
      if (busyMode === "steer") return await steerQueueItem(item);
      const qs = queueState();
      qs.items.push(item);
      qs.paused = false;
      renderQueueChips();
      if (typeof ensureSessionAutoPinned === "function") ensureSessionAutoPinned(state.activeFile);
      toast("已排到下轮，当前回复完成后自动发送", "info", 2600);
      return true;
    }
    return await sendQueueItem(item);
  } catch (error) {
    if (staged) restoreSubmittedComposer();
    throw error;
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
  const owner = captureComposerOwner();
  if (!(await ensureConversationReady())) return false;
  if (resolvedComposerOwner(owner) !== composerOwner) return false;
  const item = { id: ++queueSeq, rawText: message, rawHtml: "", atts: [], message, images: [] };
  if (hasPendingQueue()) return appendPendingQueue(item);
  if (state.isStreaming) {
    const qs = queueState();
    qs.items.push(item);
    qs.paused = false;
    renderQueueChips();
    if (typeof ensureSessionAutoPinned === "function") ensureSessionAutoPinned(state.activeFile);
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

function addComposerQuote(value, kind = "conversation") {
  const text = String(value || "").trim();
  if (!text) return false;
  const input = els.input;
  const escaped = document.createElement("div");
  escaped.textContent = text;
  input.focus();
  input.setSelectionRange(input.value.length);
  input.insertClipboardHtml(
    `<blockquote data-composer-quote="${kind === "review" ? "review" : "conversation"}">${escaped.innerHTML}</blockquote><div><br></div>`,
    "",
    { normalizeWhitespace: false }
  );
  input.dispatchEvent(new Event("input", { bubbles: true }));
  return true;
}

window.ChatComposer = { addDatabaseReference, addContextReference, addText: addComposerText, addQuote: addComposerQuote, hideDbRefPopover, hideContextReferencePopup };
els.btnStop.addEventListener("click", () => {
  abortCurrentRun();
});

// --- 输入法（IME）组合保护 --------------------------------------------------
// 中文输入法里按 Enter 是「上屏候选」而不是「发送」：组合期间以及刚结束的极短窗口内的 Enter 都放给输入法。
let imeActive = false; // 组合进行中或刚结束（覆盖 compositionend 先于 Enter 的时序）
let lastCompositionEndAt = 0;
const IME_CONFIRM_GUARD_MS = 45;
document.addEventListener("compositionstart", () => { imeActive = true; });
document.addEventListener("compositionend", () => {
  lastCompositionEndAt = performance.now();
  // 个别输入法（特别是 macOS Electron）compositionend 先于 Enter keydown 触发：
  // 同时用宏任务延迟和短时间窗挡住紧随其后的确认回车。
  setTimeout(() => { imeActive = false; }, 0);
});
function isImeKey(e) {
  if (e.isComposing || e.keyCode === 229 || e.which === 229 || imeActive) return true;
  if (e.key === "Enter" && lastCompositionEndAt > 0 && performance.now() - lastCompositionEndAt < IME_CONFIRM_GUARD_MS) {
    return true;
  }
  return false;
}

// --- 输入历史（↑ 召回）+ 草稿持久化 --------------------------------------------
const INPUT_HISTORY_KEY = "piDesktop.inputHistory";
const INPUT_HISTORY_LIMIT = 50;

let inputHistory = (() => {
  try {
    const v = JSON.parse(localStorage.getItem(INPUT_HISTORY_KEY));
    return Array.isArray(v) ? v.filter((x) => typeof x === "string" && x.trim()).slice(-INPUT_HISTORY_LIMIT) : [];
  } catch { return []; }
})();
let historyNav = null; // { index, stash } — 正在历史中游走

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
      e.preventDefault();
      e.stopPropagation();
      hideSlashPopup();
      return;
    }
  }
  // 输入历史回溯：光标在首行按 ↑ 逐条召回已发送消息，末行按 ↓ 回到更新的/草稿
  if ((e.key === "ArrowUp" || e.key === "ArrowDown") && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
    const val = els.input.value;
    const selStart = els.input.selectionStart;
    const selEnd = els.input.selectionEnd;
    const collapsed = selStart === selEnd;
    const onFirstLine = collapsed && !val.slice(0, selStart).includes("\n");
    const onLastLine = collapsed && !val.slice(selEnd).includes("\n");
    if (e.key === "ArrowUp" && ((historyNav && onFirstLine) || (selStart === 0 && selEnd === 0)) && inputHistory.length) {
      e.preventDefault();
      if (!historyNav) {
        historyNav = {
          index: inputHistory.length,
          stash: val,
          stashHtml: typeof els.input.getRichHtml === "function" ? els.input.getRichHtml() : "",
        };
      }
      if (historyNav.index > 0) {
        historyNav.index--;
        els.input.value = inputHistory[historyNav.index];
        autogrow();
        updateSendEnabled();
        const nextVal = els.input.value;
        const pos = nextVal.includes("\n") ? 0 : nextVal.length;
        els.input.setSelectionRange(pos, pos);
      }
      return;
    }
    if (e.key === "ArrowDown" && historyNav && onLastLine) {
      e.preventDefault();
      if (historyNav.index < inputHistory.length - 1) {
        historyNav.index++;
        els.input.value = inputHistory[historyNav.index];
      } else {
        if (historyNav.stashHtml && typeof els.input.setRichHtml === "function") els.input.setRichHtml(historyNav.stashHtml);
        else els.input.value = historyNav.stash;
        historyNav = null;
      }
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
  }
});

function updateSendEnabled(cachedValue) {
  // 由统一请求状态驱动：发送中 / 生成中（含等待工具）始终显示停止按钮；有草稿时允许并行编辑与排队/插话。
  const reqStatus = state.request?.status || (state.isStreaming ? "streaming" : "idle");
  const isBusy = state.isStreaming || reqStatus === "sending" || reqStatus === "streaming";
  const rawValue = cachedValue !== undefined ? cachedValue : els.input.value;
  const hasDraft = !!rawValue.trim() || state.pendingAttachments.length > 0;
  if (composerOwner?.busyMode && composerOwner.key === composerDraftKey() && (!hasDraft || !isBusy)) {
    delete composerOwner.busyMode;
  }
  const showStop = isBusy;
  const showSend = !isBusy || (hasDraft && !composerSendPending);
  const previous = document.activeElement;
  const focusedAction = previous === els.btnSend || previous === els.btnStop;
  els.btnStop.classList.toggle("hidden", !showStop);
  els.btnStop.disabled = false;
  els.btnSend.classList.toggle("hidden", !showSend);
  els.btnSend.disabled = composerSendPending || !!state.switchingKernel || !hasDraft;
  if (focusedAction && previous.classList.contains("hidden")) {
    const next = showStop ? els.btnStop : els.btnSend;
    (next.disabled ? els.input : next).focus({ preventScroll: true });
  }
  updateSendButtonTip();
}

// 编辑时立即同步发送状态、候选和草稿。把 scrollHeight 的布局读取合到绘制前一次，
// 同一帧内的输入法修改、粘贴和程序化替换只量最终内容。
let composerMeasureFrame = 0;
els.input.addEventListener("input", (event) => {
  historyNav = null; // 手动编辑即退出历史游走
  if (!composerMeasureFrame) {
    composerMeasureFrame = requestAnimationFrame(() => {
      composerMeasureFrame = 0;
      autogrow();
    });
  }
  const value = els.input.value;
  updateSendEnabled(value);
  if (!event.isComposing) {
    updateContextReferencePopup(value);
    updateSlashPopup(value);
  }
  scheduleComposerDraftSave();
});
els.input.addEventListener("compositionend", () => {
  const value = els.input.value;
  updateContextReferencePopup(value);
  updateSlashPopup(value);
});
updateSendEnabled();

// --- 斜杠命令 ----------------------------------------------------------------

let slashItems = [];
let slashIndex = 0;

function slashVisible() {
  return !els.slashPopup.classList.contains("hidden");
}

function updateSlashPopup(cachedValue) {
  const value = cachedValue !== undefined ? cachedValue : els.input.value;
  if (!value.startsWith("/")) {
    hideSlashPopup();
    return;
  }
  const match = value.match(/^\/([^\s]*)$/);
  if (!match) {
    hideSlashPopup();
    return;
  }
  const query = match[1].toLowerCase();
  const desktopCommands = [{ name: "compact", description: "压缩当前会话上下文（可接压缩说明）" }];
  if (window.SideChat) desktopCommands.push({ name: "side", description: "打开侧边聊天，不打断主任务" });
  if (window.PlanMode) {
    desktopCommands.push({ name: "plan", description: "进入计划模式：先调研并给出方案，批准后再动手（可接要做的事）" });
  }
  slashItems = [...desktopCommands, ...state.commands.filter((c) => !desktopCommands.some((d) => d.name === c.name))]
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
    el.addEventListener("mousemove", () => {
      const idx = Number(el.dataset.idx);
      if (idx !== slashIndex) {
        slashIndex = idx;
        els.slashPopup.querySelectorAll(".slash-item").forEach((row) => row.classList.toggle("selected", Number(row.dataset.idx) === slashIndex));
      }
    });
    el.addEventListener("mousedown", (e) => {
      e.preventDefault();
      slashIndex = Number(el.dataset.idx);
      pickSlashSelection();
    });
  });
  els.slashPopup.querySelector(".slash-item.selected")?.scrollIntoView({ block: "nearest" });
}

function moveSlashSelection(delta) {
  slashIndex = (slashIndex + delta + slashItems.length) % slashItems.length;
  renderSlashPopup();
}

function pickSlashSelection() {
  const item = slashItems[slashIndex];
  if (!item) return;
  if (item.name === "side" && window.SideChat) {
    els.input.value = "/side";
    sendCurrentInput();
    return;
  }
  els.input.value = `/${item.name} `;
  autogrow();
  updateSendEnabled();
  hideSlashPopup();
  els.input.focus();
  els.input.setSelectionRange(els.input.value.length, els.input.value.length);
}

function hideSlashPopup() {
  if (!slashVisible()) return;
  els.slashPopup.classList.add("hidden");
}
