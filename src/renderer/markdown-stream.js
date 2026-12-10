"use strict";

// 当前 Markdown 语法不含跨段引用；围栏外完整空行之前的块不会受后续文本影响。
// 流式渲染时只增量追加已稳定的块，末尾活动块独立更新；对切在围栏、表格分隔行或链接中的分片保持容错。
{
  const streams = new WeakMap();
  const fenceCloseReCache = new Map();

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
    const template = document.createElement("template");
    template.innerHTML = (el.childNodes.length ? "\n" : "") + html;
    decorate?.(template.content);
    const nodes = [...template.content.childNodes];
    el.appendChild(template.content);
    return nodes;
  }

  function openCodeHeader(tail) {
    const header = tail.match(/^[ \t]{0,3}(`{3,}|~{3,})([^\n`]*)\n/);
    if (!header) return null;
    const fenceChar = header[1][0];
    const fenceLen = header[1].length;
    const rest = tail.slice(header[0].length);
    return fenceCloseRe(fenceChar, fenceLen).test(rest) ? null : header[0];
  }

  function updateTail(el, record, tail, decorate) {
    const header = openCodeHeader(tail);
    if (header && record.openCode?.header === header) {
      record.openCode.code.textContent = tail.slice(header.length).replace(/\n$/, "");
      return;
    }
    record.tail.forEach((node) => node.remove());
    record.openCode = null;
    record.tail = appendHtml(el, Markdown.render(header || tail), decorate);
    if (header) {
      const pre = record.tail.find((node) => node.nodeName === "PRE");
      const code = pre && pre.querySelector(":scope > code");
      if (code) {
        code.textContent = tail.slice(header.length).replace(/\n$/, "");
        record.openCode = { header, code };
      }
    }
  }

  function renderStreaming(el, text, decorate) {
    let record = streams.get(el);
    if (!record || !text.startsWith(record.source) || record.lastNode !== el.lastChild) {
      el.replaceChildren();
      record = { source: "", offset: 0, scanned: 0, fence: null, tail: [], openCode: null };
      streams.set(el, record);
    }
    const boundary = stableBoundary(record, text);
    if (boundary > record.offset) {
      record.tail.forEach((node) => node.remove());
      appendHtml(el, Markdown.render(text.slice(record.offset, boundary)), decorate);
      record.offset = boundary;
      record.tail = [];
      record.openCode = null;
    }
    updateTail(el, record, text.slice(record.offset), decorate);
    record.source = text;
    record.lastNode = el.lastChild;
  }

  Markdown.resetStream = (el) => streams.delete(el);
  Markdown.renderInto = (el, text, { streaming = false, decorate } = {}) => {
    if (streaming) return renderStreaming(el, text, decorate);
    streams.delete(el);
    el.innerHTML = Markdown.renderCached(text);
    decorate?.(el);
  };
}
