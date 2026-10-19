"use strict";

// 当前 Markdown 语法不含跨段引用；围栏外完整空行之前的块不会受后续文本影响。
{
  const streams = new WeakMap();

  function stableBoundary(record, text) {
    let boundary = record.offset;
    let end;
    while ((end = text.indexOf("\n", record.scanned)) !== -1) {
      const line = text.slice(record.scanned, end);
      if ((line.match(/```/g) || []).length % 2) record.fenced = !record.fenced;
      if (!record.fenced && !line.trim()) boundary = end + 1;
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
    const header = tail.match(/^```([^\n`]*)\n/);
    return header && !tail.includes("```", header[0].length) ? header[0] : null;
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
      const code = record.tail.find((node) => node.nodeName === "PRE").querySelector(":scope > code");
      code.textContent = tail.slice(header.length).replace(/\n$/, "");
      record.openCode = { header, code };
    }
  }

  function renderStreaming(el, text, decorate) {
    let record = streams.get(el);
    if (!record || !text.startsWith(record.source) || record.lastNode !== el.lastChild) {
      el.replaceChildren();
      record = { source: "", offset: 0, scanned: 0, fenced: false, tail: [], openCode: null };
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
