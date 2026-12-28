"use strict";

// 当前 Markdown 语法不含跨段引用；围栏外完整空行之前的块不会受后续文本影响。
// 流式渲染时只增量追加已稳定的块，末尾活动块独立更新；对切在围栏、表格分隔行或链接中的分片保持容错。
{
  const streams = new WeakMap();
  const fenceCloseReCache = new Map();
  let sharedTemplate = null;

  function fenceCloseRe(fenceChar, fenceLen) {
    const key = `${fenceChar}:${fenceLen}`;
    let re = fenceCloseReCache.get(key);
    if (!re) {
      re = new RegExp(`(?:^|\\n)[ \\t]{0,3}${fenceChar}{${fenceLen},}[ \\t]*(?:\\n|$)`);
      fenceCloseReCache.set(key, re);
    }
    return re;
  }

  function parseFenceStart(line) {
    const match = String(line || "").match(/^[ \t]{0,3}(`{3,}|~{3,})([^\n`]*)$/);
    return match ? { char: match[1][0], length: match[1].length } : null;
  }

  function isFenceClose(line, fence) {
    if (!fence) return false;
    const trimmed = String(line || "").replace(/^[ \t]{0,3}/, "").replace(/[ \t]+$/, "");
    return trimmed.length >= fence.length && trimmed === fence.char.repeat(trimmed.length);
  }

  function stableBoundary(record, text) {
    let boundary = record.offset;
    let end;
    while ((end = text.indexOf("\n", record.scanned)) !== -1) {
      const line = text.slice(record.scanned, end).replace(/\r$/, "");
      if (!record.fence) {
        const opened = parseFenceStart(line);
        if (opened) record.fence = opened;
      } else if (isFenceClose(line, record.fence)) {
        record.fence = null;
      }
      if (!record.fence && !line.trim()) boundary = end + 1;
      record.scanned = end + 1;
    }
    return boundary;
  }

  function appendHtml(el, html, decorate) {
    if (!html) return [];
    const template = sharedTemplate || (sharedTemplate = document.createElement("template"));
    template.innerHTML = (el.childNodes.length ? "\n" : "") + html;
    decorate?.(template.content);
    const nodes = [...template.content.childNodes];
    el.appendChild(template.content);
    return nodes;
  }

  function openCodeHeader(tail, existingOpenCode, appendedStart) {
    if (existingOpenCode && tail.startsWith(existingOpenCode.header)) {
      const scanFrom = Math.max(existingOpenCode.header.length, (appendedStart || 0));
      const lineStart = tail.lastIndexOf("\n", Math.max(existingOpenCode.header.length, scanFrom) - 1);
      const sliceStart = lineStart >= existingOpenCode.header.length ? lineStart + 1 : existingOpenCode.header.length;
      const tailChunk = tail.slice(sliceStart);
      if (!fenceCloseRe(existingOpenCode.fenceChar, existingOpenCode.fenceLen).test(tailChunk)) {
        return existingOpenCode;
      }
      return null;
    }
    const header = tail.match(/^[ \t]{0,3}(`{3,}|~{3,})([^\n`]*)\n/);
    if (!header) return null;
    const fenceChar = header[1][0];
    const fenceLen = header[1].length;
    const rest = tail.slice(header[0].length);
    return fenceCloseRe(fenceChar, fenceLen).test(rest) ? null : { header: header[0], fenceChar, fenceLen };
  }

  function updateTail(el, record, tail, decorate, appendedStart) {
    const open = openCodeHeader(tail, record.openCode, appendedStart);
    if (open && record.openCode && record.openCode.header === open.header) {
      // 纯追加只改同一个文本节点，避免每帧重建整段代码、打断选区。
      // 保留末尾换行到下一片再写入，跨片的 CRLF 也只算一次。
      const delta = tail.slice(open.written).replace(/(?:\r\n?|\n)$/, "");
      if (delta) {
        open.node.appendData(delta.replace(/\r\n?/g, "\n"));
        open.written += delta.length;
      }
      return;
    }
    // 仍由完整解析器决定 Markdown 边界。普通段落的增量可直接追加到原文本节点，
    // 既保留选区，也不会在链接、强调等标记闭合时把富文本误当纯文本。
    const html = Markdown.render(open ? open.header : tail, { streaming: true });
    const paragraph = record.tail.at(-1);
    const node = paragraph?.firstChild;
    if (!open && appendedStart > 0 && paragraph?.nodeName === "P" && paragraph.parentNode === el &&
        node?.nodeType === 3 && !node.nextSibling && node.length === appendedStart &&
        !tail.includes("[") && tail.startsWith(node.data) && html === "<p>" + Markdown.escapeHtml(tail) + "</p>") {
      node.appendData(tail.slice(appendedStart));
      return;
    }
    for (let i = 0; i < record.tail.length; i++) record.tail[i].remove();
    record.openCode = null;
    record.tail = appendHtml(el, html, decorate);
    if (open) {
      const pre = record.tail.find((node) => node.nodeName === "PRE");
      const code = pre && pre.querySelector(":scope > code");
      if (code) {
        const source = tail.slice(open.header.length).replace(/(?:\r\n?|\n)$/, "");
        const node = document.createTextNode(source.replace(/\r\n?/g, "\n"));
        code.replaceChildren(node);
        record.openCode = { ...open, node, written: open.header.length + source.length };
      }
    }
  }

  function renderStreaming(el, text, decorate) {
    let record = streams.get(el);
    const isPureAppend = !!(record && record.lastNode === el.lastChild && text.startsWith(record.source));
    let appendedTailOffset = 0;
    if (!isPureAppend) {
      // 如果已提交的稳定前缀（0..offset）未变化，保留已渲染的 DOM，只重扫尾部活动块，避免整段闪烁与 O(N) 重建。
      if (record && record.lastNode === el.lastChild && record.offset > 0 && text.length >= record.offset && text.startsWith(record.source.slice(0, record.offset))) {
        record.scanned = record.offset;
        record.fence = null;
        record.openCode = null;
      } else {
        el.replaceChildren();
        record = { source: "", offset: 0, scanned: 0, fence: null, tail: [], openCode: null, lastNode: null };
        streams.set(el, record);
      }
    } else {
      appendedTailOffset = Math.max(0, record.source.length - record.offset);
    }
    const boundary = stableBoundary(record, text);
    if (boundary > record.offset) {
      for (let i = 0; i < record.tail.length; i++) record.tail[i].remove();
      appendHtml(el, Markdown.render(text.slice(record.offset, boundary)), decorate);
      record.offset = boundary;
      record.tail = [];
      record.openCode = null;
      appendedTailOffset = 0;
    }
    updateTail(el, record, text.slice(record.offset), decorate, appendedTailOffset);
    record.source = text;
    record.lastNode = el.lastChild;
  }

  Markdown.resetStream = (el) => streams.delete(el);
  Markdown.renderInto = (el, text, { streaming = false, decorate } = {}) => {
    // 流式尾段会被频繁替换，结束时也会整段重建。复用原图，避免重复读盘、丢失
    // 已点击加载的网络图片，或因图片高度归零导致滚动位置跳动。
    const images = streams.has(el) && text.includes("![") ? [...el.querySelectorAll("pi-chat-image")] : [];
    if (streaming) {
      renderStreaming(el, text, decorate);
    } else {
      streams.delete(el);
      const html = Markdown.renderCached(text);
      // 单段纯文字结束时保留同一个段落和选择范围。富文本仍执行完整的终态装饰。
      const p = el.firstChild;
      if (!(p?.nodeName === "P" && !p.nextSibling && p.childNodes.length === 1 &&
            p.firstChild.nodeType === 3 && p.firstChild.data === text && html === "<p>" + Markdown.escapeHtml(text) + "</p>")) {
        el.innerHTML = html;
      }
      decorate?.(el);
    }
    if (!images.length) return;
    el.querySelectorAll("pi-chat-image").forEach((next, i) => {
      const prev = images[i];
      if (prev && prev !== next && prev.dataset.src === next.dataset.src && prev.dataset.alt === next.dataset.alt) {
        next.replaceWith(prev);
      }
    });
  };
}
