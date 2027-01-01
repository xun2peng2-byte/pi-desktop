"use strict";

// 当前 Markdown 语法不含跨段引用；已闭合围栏、标题、分隔线与空行之前的块不会受后续文本影响。
// 流式渲染时增量追加已稳定块，并在活动尾部内对代码块、表格行、平级列表项与段落执行 O(Δ) 原位更新；
// 结束时（message_end）只终态化活动尾部与装饰器，避免整段 innerHTML 重建造成的卡顿与选区丢失。
{
  const streams = new WeakMap();
  const fenceCloseReCache = new Map();
  let sharedTemplate = null;

  const HEADING_RE = /^#{1,6}\s+/;
  const HR_RE = /^(-{3,}|\*{3,}|_{3,})$/;
  const LIST_ITEM_RE = /^([ \t]*)(?:[-*+]|(\d{1,9})[.)])\s+(.+)$/;
  const PLAIN_DELTA_BLOCKERS_RE = /[\n\r*_`~[\]()\\:<&!|>]/;

  function getTemplate() {
    return sharedTemplate || (sharedTemplate = document.createElement("template"));
  }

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
    return match ? { char: match[1][0], length: match[1].length, lang: (match[2] || "").trim() } : null;
  }

  function isFenceClose(line, fence) {
    if (!fence) return false;
    const trimmed = String(line || "").replace(/^[ \t]{0,3}/, "").replace(/[ \t]+$/, "");
    return trimmed.length >= fence.length && trimmed === fence.char.repeat(trimmed.length);
  }

  function parseListLine(line) {
    const match = LIST_ITEM_RE.exec(line);
    if (!match) return null;
    return {
      indent: match[1].replace(/\t/g, "    ").length,
      tag: match[2] ? "ol" : "ul",
      start: Number(match[2] || 1),
      text: match[3].trim(),
    };
  }

  function countNewlines(str) {
    let count = 0;
    for (let i = 0; i < str.length; i++) {
      if (str.charCodeAt(i) === 10) count++;
    }
    return count;
  }

  function stableBoundary(record, text) {
    let boundary = record.offset;
    let end;
    while ((end = text.indexOf("\n", record.scanned)) !== -1) {
      const lineStart = record.scanned;
      const line = text.slice(lineStart, end).replace(/\r$/, "");
      const trimmed = line.trim();
      if (!record.fence) {
        const opened = parseFenceStart(line);
        if (opened) {
          // 围栏开始前的正文已完整：先提交前缀，确保新代码块直达 O(1) openCode 追加路径。
          if (lineStart > boundary) boundary = lineStart;
          record.fence = opened;
          record.inTable = false;
          record.inQuote = false;
        } else if (!trimmed) {
          boundary = end + 1;
          record.inTable = false;
          record.inQuote = false;
        } else if (HEADING_RE.test(trimmed)) {
          boundary = end + 1;
          record.inTable = false;
          record.inQuote = false;
        } else if (HR_RE.test(trimmed) && !record.inTable) {
          boundary = end + 1;
          record.inTable = false;
          record.inQuote = false;
        } else if (trimmed.startsWith(">")) {
          if (!record.inQuote && lineStart > boundary) boundary = lineStart;
          record.inQuote = true;
          record.inTable = false;
        } else {
          if (record.inQuote) {
            if (lineStart > boundary) boundary = lineStart;
            record.inQuote = false;
          }
          if (record.inTable && !trimmed.includes("|")) {
            if (lineStart > boundary) boundary = lineStart;
            record.inTable = false;
          } else if (!record.inTable && trimmed.includes("|") && typeof Markdown.isTableSeparator === "function" && Markdown.isTableSeparator(trimmed)) {
            // 表格紧跟正文且前面没有空行时，在表头行之前提交前文，让表格直接进入 O(1) 增量追加路径。
            if (record.prevLineHasPipe && record.prevLineStart > boundary) boundary = record.prevLineStart;
            record.inTable = true;
          }
        }
      } else if (isFenceClose(line, record.fence)) {
        record.fence = null;
        boundary = end + 1;
      }
      record.prevLineStart = lineStart;
      record.prevLineHasPipe = !record.fence && trimmed.includes("|");
      record.scanned = end + 1;
    }
    return boundary;
  }

  function appendHtml(el, html, decorate) {
    if (!html) return [];
    const template = getTemplate();
    template.innerHTML = (el.childNodes.length ? "\n" : "") + html;
    decorate?.(template.content);
    const nodes = [...template.content.childNodes];
    el.appendChild(template.content);
    return nodes;
  }

  function clearTail(record) {
    for (let i = 0; i < record.tail.length; i++) record.tail[i].remove();
    record.tail = [];
    record.openCode = null;
    record.openTable = null;
    record.openList = null;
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
    const lang = (header[2] || "").trim();
    const rest = tail.slice(header[0].length);
    return fenceCloseRe(fenceChar, fenceLen).test(rest) ? null : { header: header[0], fenceChar, fenceLen, lang };
  }

  /**
   * 尝试原地提交已闭合的普通代码块，避免把已增量写完的 `<pre>` 整块删掉重建。
   * 可运行 Shell 块与纯路径围栏仍走完整渲染以生成运行按钮 / 文件 chip。
   */
  function tryCommitOpenCodeInPlace(record, chunk) {
    const open = record.openCode;
    if (!open || !open.pre || !open.pre.isConnected || !open.node) return false;
    if (!chunk.startsWith(open.header)) return false;
    if (typeof Markdown.isRunnableShell === "function" && Markdown.isRunnableShell(open.lang)) return false;
    if (typeof Markdown.isPathFenceLang === "function" && Markdown.isPathFenceLang(open.lang)) return false;

    const rest = chunk.slice(open.header.length);
    const trimmedRest = rest.replace(/\r?\n$/, "");
    const lastNl = trimmedRest.lastIndexOf("\n");
    const closeLine = lastNl === -1 ? trimmedRest : trimmedRest.slice(lastNl + 1);
    if (!isFenceClose(closeLine.replace(/\r$/, ""), { char: open.fenceChar, length: open.fenceLen })) return false;

    const finalCode = (lastNl === -1 ? "" : trimmedRest.slice(0, lastNl)).replace(/\r\n?/g, "\n");
    const current = open.node.data;
    if (finalCode.startsWith(current)) {
      const suffix = finalCode.slice(current.length);
      if (suffix) open.node.appendData(suffix);
    } else {
      open.node.data = finalCode;
    }
    const lineCount = finalCode ? countNewlines(finalCode) + 1 : 0;
    open.pre.dataset.codeLines = String(lineCount);
    record.tail = [];
    record.openCode = null;
    record.openTable = null;
    record.openList = null;
    return true;
  }

  /**
   * 尝试原地提交已结束的增量表格（如后面跟了空行），保留已追加的所有 `<tr>` 节点。
   */
  function tryCommitOpenTableInPlace(el, record, chunk, decorate) {
    if (!record.openTable || !record.openTable.tbody?.isConnected) return false;
    const bodyChunk = chunk.replace(/(?:\r?\n[ \t]*)+$/, "\n");
    if (!bodyChunk.startsWith(record.openTable.headerSig)) return false;
    if (!tryUpdateOpenTable(el, record, bodyChunk, decorate, { streaming: false })) return false;
    record.tail = [];
    record.openCode = null;
    record.openTable = null;
    record.openList = null;
    return true;
  }

  /**
   * 尝试原地提交已结束的增量平级列表（如后面跟了空行），保留已追加的所有 `<li>` 节点。
   */
  function tryCommitOpenListInPlace(el, record, chunk, decorate) {
    if (!record.openList || !record.openList.listEl?.isConnected) return false;
    const bodyChunk = chunk.replace(/(?:\r?\n[ \t]*)+$/, "\n");
    if (!tryUpdateOpenList(el, record, bodyChunk, decorate, { streaming: false })) return false;
    record.tail = [];
    record.openCode = null;
    record.openTable = null;
    record.openList = null;
    return true;
  }

  function commitStableChunk(el, record, chunk, decorate) {
    if (tryCommitOpenCodeInPlace(record, chunk)) return;
    if (tryCommitOpenTableInPlace(el, record, chunk, decorate)) return;
    if (tryCommitOpenListInPlace(el, record, chunk, decorate)) return;
    clearTail(record);
    appendHtml(el, Markdown.render(chunk, { streaming: false }), decorate);
  }

  /**
   * 增量表格流式渲染：表头与分隔行稳定后只建一次 `<table>`，后续每完成一行只追加 1 个 `<tr>`。
   */
  function tryUpdateOpenTable(el, record, tail, decorate, { streaming = true } = {}) {
    if (typeof Markdown.isTableSeparator !== "function" || typeof Markdown.renderTableRowHtml !== "function") return false;
    const nl1 = tail.indexOf("\n");
    if (nl1 <= 0) return false;
    const nl2 = tail.indexOf("\n", nl1 + 1);
    if (nl2 <= nl1) return false;
    const headerLine = tail.slice(0, nl1).replace(/\r$/, "").trim();
    if (!headerLine.includes("|")) return false;
    const sepLine = tail.slice(nl1 + 1, nl2).replace(/\r$/, "").trim();
    if (!Markdown.isTableSeparator(sepLine)) return false;

    const headerSig = tail.slice(0, nl2 + 1);
    let tableState = record.openTable;
    const bodyStart = nl2 + 1;

    // 确认从已提交偏移起的所有完整行仍是表格行；若混入非表格正文，退回完整块渲染。
    const checkFrom = tableState && tableState.headerSig === headerSig && tableState.tbody?.isConnected
      ? tableState.committedOffset
      : bodyStart;
    let scan = checkFrom;
    let nextNl;
    while ((nextNl = tail.indexOf("\n", scan)) !== -1) {
      const rowTrim = tail.slice(scan, nextNl).replace(/\r$/, "").trim();
      if (!rowTrim || !rowTrim.includes("|")) return false;
      scan = nextNl + 1;
    }

    if (!tableState || tableState.headerSig !== headerSig || !tableState.tbody?.isConnected) {
      clearTail(record);
      const html = Markdown.render(headerSig, { streaming: true });
      record.tail = appendHtml(el, html, decorate);
      const wrap = record.tail.find((n) => n.nodeType === 1 && n.classList?.contains("md-table-wrap"));
      const tbody = wrap && wrap.querySelector("tbody");
      if (!tbody) {
        record.openTable = null;
        return false;
      }
      tableState = {
        headerSig,
        committedOffset: bodyStart,
        tbody,
        activeRowEl: null,
        activeRowRaw: "",
      };
      record.openTable = tableState;
    }

    const template = getTemplate();
    let cursor = tableState.committedOffset;
    while ((nextNl = tail.indexOf("\n", cursor)) !== -1) {
      const rowLine = tail.slice(cursor, nextNl).replace(/\r$/, "");
      template.innerHTML = Markdown.renderTableRowHtml(rowLine, { streaming: false });
      decorate?.(template.content);
      const tr = template.content.firstElementChild;
      if (tableState.activeRowEl && tableState.activeRowEl.parentNode === tableState.tbody) {
        tableState.activeRowEl.replaceWith(tr);
        tableState.activeRowEl = null;
        tableState.activeRowRaw = "";
      } else if (tr) {
        tableState.tbody.appendChild(tr);
      }
      cursor = nextNl + 1;
    }
    tableState.committedOffset = cursor;

    const rem = tail.slice(cursor).replace(/\r$/, "");
    const remTrim = rem.trim();
    if (remTrim && remTrim.includes("|")) {
      if (!streaming || rem !== tableState.activeRowRaw || !tableState.activeRowEl?.isConnected) {
        template.innerHTML = Markdown.renderTableRowHtml(rem, { streaming });
        decorate?.(template.content);
        const tr = template.content.firstElementChild;
        if (tr) {
          if (tableState.activeRowEl && tableState.activeRowEl.parentNode === tableState.tbody) {
            tableState.activeRowEl.replaceWith(tr);
          } else {
            tableState.tbody.appendChild(tr);
          }
          tableState.activeRowEl = tr;
          tableState.activeRowRaw = rem;
        }
      }
    } else if (remTrim) {
      // 表格后紧跟非表格文本（无空行）：交由常规尾部渲染，避免吞掉新行文字。
      return false;
    } else if (tableState.activeRowEl) {
      tableState.activeRowEl.remove();
      tableState.activeRowEl = null;
      tableState.activeRowRaw = "";
    }
    return true;
  }

  /**
   * 增量平级列表渲染：同缩进同类型的连续列表项只建一次 `<ul>/<ol>`，每行结束固定对应 `<li>`，
   * 仅原地更新最后一条正在流式的列表项。出现嵌套缩进或非列表行时安全退回完整渲染。
   */
  function tryUpdateOpenList(el, record, tail, decorate, { streaming = true } = {}) {
    if (typeof Markdown.renderListItemHtml !== "function") return false;
    const firstNl = tail.indexOf("\n");
    const firstLine = (firstNl === -1 ? tail : tail.slice(0, firstNl)).replace(/\r$/, "");
    const first = parseListLine(firstLine);
    if (!first) return false;

    let listState = record.openList;
    const reuse = !!(
      listState &&
      listState.listEl?.isConnected &&
      listState.tag === first.tag &&
      listState.baseIndent === first.indent &&
      listState.start === first.start
    );

    // 校验待扫描区域内的全部完整行（以及终态尾行）均为同级同类型列表项。
    const checkFrom = reuse ? listState.committedOffset : 0;
    let scan = checkFrom;
    let nextNl;
    let lineCount = reuse ? listState.committedCount : 0;
    while ((nextNl = tail.indexOf("\n", scan)) !== -1) {
      const parsed = parseListLine(tail.slice(scan, nextNl).replace(/\r$/, ""));
      if (!parsed || parsed.indent !== first.indent || parsed.tag !== first.tag) return false;
      lineCount++;
      scan = nextNl + 1;
    }
    const remLine = tail.slice(scan).replace(/\r$/, "");
    let remParsed = null;
    if (remLine) {
      remParsed = parseListLine(remLine);
      if (!remParsed || remParsed.indent !== first.indent || remParsed.tag !== first.tag) {
        // 新行刚开始打 `-` 或 `1.` 尚未输入空格与正文时，或开始嵌套缩进时退回完整渲染。
        return false;
      }
      lineCount++;
    }
    // 单条尚未出现第二条时，直接走常规渲染更轻量（也避免误提前拆单行）。
    if (!reuse && lineCount < 2) return false;

    if (!reuse) {
      clearTail(record);
      const listEl = document.createElement(first.tag);
      if (first.tag === "ol" && first.start !== 1) listEl.setAttribute("start", String(first.start));
      if (el.childNodes.length) el.appendChild(document.createTextNode("\n"));
      el.appendChild(listEl);
      record.tail = [listEl];
      listState = {
        tag: first.tag,
        start: first.start,
        baseIndent: first.indent,
        listEl,
        committedOffset: 0,
        committedCount: 0,
        activeLi: null,
        activeRaw: "",
      };
      record.openList = listState;
    }

    const template = getTemplate();
    let cursor = listState.committedOffset;
    while ((nextNl = tail.indexOf("\n", cursor)) !== -1) {
      const parsed = parseListLine(tail.slice(cursor, nextNl).replace(/\r$/, ""));
      template.innerHTML = "<li>" + Markdown.renderListItemHtml(parsed.text, { streaming: false }) + "</li>";
      decorate?.(template.content);
      const li = template.content.firstElementChild;
      if (listState.activeLi && listState.activeLi.parentNode === listState.listEl) {
        listState.activeLi.replaceWith(li);
        listState.activeLi = null;
        listState.activeRaw = "";
      } else if (li) {
        listState.listEl.appendChild(li);
      }
      listState.committedCount++;
      cursor = nextNl + 1;
    }
    listState.committedOffset = cursor;

    if (remParsed) {
      if (!streaming || remLine !== listState.activeRaw || !listState.activeLi?.isConnected) {
        template.innerHTML = "<li>" + Markdown.renderListItemHtml(remParsed.text, { streaming }) + "</li>";
        decorate?.(template.content);
        const li = template.content.firstElementChild;
        if (li) {
          if (listState.activeLi && listState.activeLi.parentNode === listState.listEl) {
            listState.activeLi.replaceWith(li);
          } else {
            listState.listEl.appendChild(li);
          }
          listState.activeLi = li;
          listState.activeRaw = remLine;
        }
      }
    } else if (listState.activeLi) {
      listState.activeLi.remove();
      listState.activeLi = null;
      listState.activeRaw = "";
    }
    return true;
  }

  function nodesMatch(a, b) {
    if (a === b) return true;
    if (!a || !b || a.nodeType !== b.nodeType) return false;
    if (a.nodeType === 3) return a.data === b.data;
    if (a.nodeType === 1) {
      if (a.nodeName !== b.nodeName) return false;
      if (typeof a.isEqualNode === "function") return a.isEqualNode(b);
      return a.outerHTML === b.outerHTML;
    }
    return false;
  }

  /**
   * 单段富文本 `<p>` 原位局部 patch：保留前缀未变的 DOM 子节点（含强调、行内代码、链接与用户选区），
   * 优先用原生 `isEqualNode` 零序列化比对，只从首个变化的子节点开始替换。
   */
  function tryPatchSingleParagraph(record, html, decorate) {
    if (record.tail.length !== 1) return false;
    const prevP = record.tail[0];
    if (!prevP || prevP.nodeName !== "P" || !prevP.isConnected) return false;
    const template = getTemplate();
    template.innerHTML = html;
    decorate?.(template.content);
    if (template.content.childNodes.length !== 1 || template.content.firstChild.nodeName !== "P") return false;
    const nextP = template.content.firstChild;

    const oldNodes = [...prevP.childNodes];
    const newNodes = [...nextP.childNodes];
    let common = 0;
    const minLen = Math.min(oldNodes.length, newNodes.length);
    while (common < minLen && nodesMatch(oldNodes[common], newNodes[common])) {
      common++;
    }
    // 若仅有末尾文本节点增长，直接 appendData，连最后一个 Text 节点都不替换。
    if (common === oldNodes.length - 1 && common === newNodes.length - 1 &&
        oldNodes[common]?.nodeType === 3 && newNodes[common]?.nodeType === 3 &&
        newNodes[common].data.startsWith(oldNodes[common].data)) {
      const suffix = newNodes[common].data.slice(oldNodes[common].data.length);
      if (suffix) oldNodes[common].appendData(suffix);
      return true;
    }
    for (let i = oldNodes.length - 1; i >= common; i--) oldNodes[i].remove();
    for (let i = common; i < newNodes.length; i++) prevP.appendChild(newNodes[i]);
    return true;
  }

  function updateTail(el, record, tail, decorate, appendedStart) {
    if (!tail) {
      clearTail(record);
      return;
    }
    const open = openCodeHeader(tail, record.openCode, appendedStart);
    if (open && record.openCode && record.openCode.header === open.header) {
      // 纯追加只改同一个文本节点，避免每帧重建整段代码、打断选区。
      // 保留末尾换行到下一片再写入，跨片的 CRLF 也只算一次。
      const delta = tail.slice(open.written).replace(/(?:\r\n?|\n)$/, "");
      if (delta) {
        const normalized = delta.replace(/\r\n?/g, "\n");
        open.node.appendData(normalized);
        open.written += delta.length;
        open.lines = open.node.data ? open.lines + countNewlines(normalized) : 0;
        if (open.lines === 0 && open.node.data) open.lines = countNewlines(open.node.data) + 1;
        if (open.pre) open.pre.dataset.codeLines = String(open.lines);
      }
      return;
    }

    // 零解析段落尾文本追加快路径：无论是纯文本 `<p>` 还是已含 `<strong>`/`<code>` 前缀的富文本 `<p>`，
    // 只要末尾 Text 节点与本次增量都不含任何 Markdown 触发字符，直接 appendData，完全跳过完整解析与 DOM diff。
    if (!open && !record.openTable && !record.openList && appendedStart > 0 && record.tail.length === 1) {
      const paragraph = record.tail[0];
      const delta = tail.slice(appendedStart);
      if (delta && paragraph?.nodeName === "P" && paragraph.parentNode === el && !PLAIN_DELTA_BLOCKERS_RE.test(delta)) {
        const first = paragraph.firstChild;
        const last = paragraph.lastChild;
        if (first && first === last && first.nodeType === 3 && first.length === appendedStart) {
          first.appendData(delta);
          return;
        }
        if (
          last && last.nodeType === 3 &&
          appendedStart >= last.data.length &&
          !PLAIN_DELTA_BLOCKERS_RE.test(last.data) &&
          tail.slice(appendedStart - last.data.length, appendedStart) === last.data
        ) {
          last.appendData(delta);
          return;
        }
      }
    }

    // 增量表格与平级列表快路径：只更新最后一行 / 最后一项。
    if (!open && tryUpdateOpenTable(el, record, tail, decorate, { streaming: true })) return;
    if (!open && tryUpdateOpenList(el, record, tail, decorate, { streaming: true })) return;

    // 仍由完整解析器决定 Markdown 边界。普通段落的增量可直接追加到原文本节点，
    // 既保留选区，也不会在链接、强调等标记闭合时把富文本误当纯文本。
    const html = Markdown.render(open ? open.header : tail, { streaming: true });
    const paragraph = record.tail.at(-1);
    const node = paragraph?.firstChild;
    if (!open && !record.openTable && !record.openList && appendedStart > 0 &&
        paragraph?.nodeName === "P" && paragraph.parentNode === el &&
        node?.nodeType === 3 && !node.nextSibling && node.length === appendedStart &&
        !tail.includes("[") && tail.startsWith(node.data) && html === "<p>" + Markdown.escapeHtml(tail) + "</p>") {
      node.appendData(tail.slice(appendedStart));
      return;
    }
    if (!open && !record.openTable && !record.openList && tryPatchSingleParagraph(record, html, decorate)) {
      return;
    }

    clearTail(record);
    record.tail = appendHtml(el, html, decorate);
    if (open) {
      const pre = record.tail.find((n) => n.nodeName === "PRE");
      const code = pre && pre.querySelector(":scope > code");
      if (code) {
        const source = tail.slice(open.header.length).replace(/(?:\r\n?|\n)$/, "");
        const normalized = source.replace(/\r\n?/g, "\n");
        const textNode = document.createTextNode(normalized);
        code.replaceChildren(textNode);
        const lines = normalized ? countNewlines(normalized) + 1 : 0;
        pre.dataset.codeLines = String(lines);
        record.openCode = { ...open, pre, node: textNode, written: open.header.length + source.length, lines };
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
        record.inTable = false;
        record.inQuote = false;
        record.prevLineStart = record.offset;
        record.prevLineHasPipe = false;
        record.openCode = null;
        record.openTable = null;
        record.openList = null;
      } else {
        el.replaceChildren();
        record = {
          source: "",
          offset: 0,
          scanned: 0,
          fence: null,
          inTable: false,
          inQuote: false,
          prevLineStart: 0,
          prevLineHasPipe: false,
          tail: [],
          openCode: null,
          openTable: null,
          openList: null,
          lastNode: null,
        };
        streams.set(el, record);
      }
    } else {
      appendedTailOffset = Math.max(0, record.source.length - record.offset);
    }
    const boundary = stableBoundary(record, text);
    if (boundary > record.offset) {
      const chunk = text.slice(record.offset, boundary);
      commitStableChunk(el, record, chunk, decorate);
      record.offset = boundary;
      appendedTailOffset = 0;
    }
    updateTail(el, record, text.slice(record.offset), decorate, appendedTailOffset);
    record.source = text;
    record.lastNode = el.lastChild;
  }

  /**
   * 流式结束时的零重建终态化：保留所有已提交的稳定 DOM 块，只对尾部残段执行终态渲染并补齐终态装饰，
   * 将长回答 message_end 主线程阻塞从数百毫秒降至个位数毫秒。
   */
  function finalizeStreaming(el, record, text, decorate) {
    if (!record || record.lastNode !== el.lastChild || record.offset > text.length) return false;
    if (record.offset > 0 && !text.startsWith(record.source.slice(0, record.offset))) return false;

    if (!text.startsWith(record.source)) {
      record.scanned = record.offset;
      record.fence = null;
      record.inTable = false;
      record.inQuote = false;
      record.openCode = null;
      record.openTable = null;
      record.openList = null;
    }

    const boundary = stableBoundary(record, text);
    if (boundary > record.offset) {
      const chunk = text.slice(record.offset, boundary);
      commitStableChunk(el, record, chunk, decorate);
      record.offset = boundary;
    }

    const tail = text.slice(record.offset);
    if (!tail) {
      clearTail(record);
    } else if (record.openCode && tryCommitOpenCodeInPlace(record, tail)) {
      // 末尾以无尾换行的闭合代码块结束时，原地定格 `<pre>` 节点，零 DOM 重建。
    } else if (record.openTable && tryUpdateOpenTable(el, record, tail, decorate, { streaming: false })) {
      record.openTable = null;
    } else if (record.openList && tryUpdateOpenList(el, record, tail, decorate, { streaming: false })) {
      record.openList = null;
    } else {
      const tailHtml = Markdown.render(tail, { streaming: false });
      const onlyP = record.tail.length === 1 ? record.tail[0] : null;
      const keepPlainP = !!(
        onlyP?.nodeName === "P" &&
        onlyP.childNodes.length === 1 &&
        onlyP.firstChild.nodeType === 3 &&
        onlyP.firstChild.data === tail &&
        tailHtml === "<p>" + Markdown.escapeHtml(tail) + "</p>"
      );
      if (!keepPlainP && !tryPatchSingleParagraph(record, tailHtml, decorate)) {
        clearTail(record);
        appendHtml(el, tailHtml, decorate);
      }
    }
    decorate?.(el);
    return true;
  }

  Markdown.resetStream = (el) => streams.delete(el);
  Markdown.renderInto = (el, text, { streaming = false, decorate } = {}) => {
    const hadStream = streams.has(el);
    // 流式尾段会被频繁替换；复用原图，避免重复读盘、丢失已加载的网络图片或高度归零跳动。
    const images = hadStream && text.includes("![") ? [...el.querySelectorAll("pi-chat-image")] : [];
    if (streaming) {
      renderStreaming(el, text, decorate);
    } else {
      const record = hadStream ? streams.get(el) : null;
      streams.delete(el);
      if (!record || !finalizeStreaming(el, record, text, decorate)) {
        const html = Markdown.renderCached(text);
        // 单段纯文字结束时保留同一个段落和选择范围。富文本仍执行完整的终态装饰。
        const p = el.firstChild;
        if (!(p?.nodeName === "P" && !p.nextSibling && p.childNodes.length === 1 &&
              p.firstChild.nodeType === 3 && p.firstChild.data === text && html === "<p>" + Markdown.escapeHtml(text) + "</p>")) {
          el.innerHTML = html;
        }
        decorate?.(el);
      }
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
