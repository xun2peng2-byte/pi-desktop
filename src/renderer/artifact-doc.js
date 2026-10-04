"use strict";

// Artifact 文档的共用逻辑（主进程 require、渲染层 window.ArtifactDoc 共用一份）：
// - 大纲占位：一行 `<!-- pending:<key> <intent> -->` 表示「这一节还没写」，fill 时整行被替换成正文；
// - 分块：按空行 / 标题 / 代码围栏切成可单独渲染、单独编辑的块，并记录在原文中的精确位置；
// - 流式参数：模型生成工具调用时参数是不完整的 JSON，宽松解析出已写出的部分用于实时显示。

(function initArtifactDoc(root, factory) {
  const api = factory();
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  if (root) root.ArtifactDoc = api;
})(typeof window !== "undefined" ? window : null, function createArtifactDoc() {
  const KEY_RE = /^[A-Za-z0-9_-]{1,40}$/;
  const PENDING_LINE_RE = /^\s*<!--\s*pending:([A-Za-z0-9_-]{1,40})(?:\s+([\s\S]*?))?\s*-->\s*$/;

  function cleanIntent(value) {
    return String(value == null ? "" : value).replace(/-->/g, "→").replace(/\s+/g, " ").trim().slice(0, 300);
  }

  function pendingMarker(key, intent) {
    if (!KEY_RE.test(String(key || ""))) throw new Error(`章节 key 无效：${key}`);
    const text = cleanIntent(intent);
    return `<!-- pending:${key}${text ? ` ${text}` : ""} -->`;
  }

  function parsePendingLine(line) {
    const match = String(line).match(PENDING_LINE_RE);
    return match ? { key: match[1], intent: cleanIntent(match[2] || "") } : null;
  }

  /** 大纲：标题 + 可选导语 + 每节一个占位。sections: [{ key?, intent }] */
  function outlineDocument(title, lead, sections) {
    const list = Array.isArray(sections) ? sections : [];
    if (!list.length) throw new Error("大纲至少需要一个章节");
    const used = new Set();
    const markers = list.map((section, index) => {
      const intent = cleanIntent(section && (section.intent || section.title || section.heading));
      if (!intent) throw new Error(`第 ${index + 1} 节缺少 intent（这一节要写什么）`);
      let key = section && section.key ? String(section.key) : `s${index + 1}`;
      if (!KEY_RE.test(key) || used.has(key)) key = `s${index + 1}`;
      while (used.has(key)) key = `${key}x`;
      used.add(key);
      return pendingMarker(key, intent);
    });
    const parts = [`# ${String(title || "").replace(/\s+/g, " ").trim()}`];
    if (lead && String(lead).trim()) parts.push(String(lead).trim());
    return `${parts.concat(markers).join("\n\n")}\n`;
  }

  function pendingSections(markdown) {
    const sections = [];
    for (const line of String(markdown || "").split(/\r?\n/)) {
      const pending = parsePendingLine(line);
      if (pending) sections.push(pending);
    }
    return sections;
  }

  /** 用正文替换某一节的占位行；找不到时列出仍待写的章节，方便模型纠正。 */
  function fillSection(markdown, key, content) {
    const source = String(markdown || "");
    const body = String(content == null ? "" : content).replace(/^\n+|\s+$/g, "");
    if (!body) throw new Error("fill 需要这一节的正文");
    const lines = source.split("\n");
    const index = lines.findIndex((line) => {
      const pending = parsePendingLine(line);
      return pending && pending.key === key;
    });
    if (index < 0) {
      const remaining = pendingSections(source).map((item) => item.key);
      throw new Error(remaining.length
        ? `没有待写章节 ${key}；仍待写：${remaining.join(", ")}`
        : `没有待写章节 ${key}；文档的所有章节都已写完，修改已有内容请用 update`);
    }
    lines.splice(index, 1, body);
    return lines.join("\n");
  }

  /**
   * 按块切分 Markdown，返回 [{ kind: "md" | "pending", source, start, end, key?, intent? }]。
   * start/end 是块在原文中的字符区间，编辑某一块时精确替换这一段，其余内容一字不动。
   */
  function splitBlocks(markdown) {
    const text = String(markdown || "").replace(/\r\n?/g, "\n");
    const lines = text.split("\n");
    const offsets = [];
    let cursor = 0;
    for (const line of lines) {
      offsets.push(cursor);
      cursor += line.length + 1;
    }
    const blocks = [];
    let first = -1;
    let inFence = false;
    const flush = (last) => {
      if (first < 0) return;
      const start = offsets[first];
      const end = offsets[last] + lines[last].length;
      blocks.push({ kind: "md", source: text.slice(start, end), start, end });
      first = -1;
    };
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (inFence) {
        if (/^\s*```/.test(line)) {
          inFence = false;
          flush(i);
        }
        continue;
      }
      if (/^\s*```/.test(line)) {
        flush(i - 1);
        first = i;
        inFence = true;
        continue;
      }
      const pending = parsePendingLine(line);
      if (pending) {
        flush(i - 1);
        blocks.push({ kind: "pending", source: line, start: offsets[i], end: offsets[i] + line.length, ...pending });
        continue;
      }
      if (!line.trim()) {
        flush(i - 1);
        continue;
      }
      if (/^#{1,6}\s/.test(line)) {
        flush(i - 1);
        first = i;
        flush(i);
        continue;
      }
      if (first < 0) first = i;
    }
    flush(lines.length - 1);
    return blocks;
  }

  /**
   * 宽松解析可能被截断的 JSON：未闭合的字符串保留已写出的部分，未完成的键 / 数字 / 字面量丢弃，
   * 未闭合的对象和数组按已有内容闭合。用于在模型生成工具参数的过程中实时显示内容。
   */
  function parsePartialJson(input) {
    const s = String(input || "");
    let i = 0;
    let complete = true;
    const skipSpace = () => {
      while (i < s.length && (s[i] === " " || s[i] === "\n" || s[i] === "\r" || s[i] === "\t")) i++;
    };
    const ESCAPES = { '"': '"', "\\": "\\", "/": "/", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" };

    function string() {
      i++;
      let out = "";
      while (i < s.length) {
        const c = s[i];
        if (c === '"') {
          i++;
          complete = true;
          return out;
        }
        if (c === "\\") {
          if (i + 1 >= s.length) break;
          const next = s[i + 1];
          if (next === "u") {
            const hex = s.slice(i + 2, i + 6);
            if (hex.length < 4 || !/^[0-9a-fA-F]{4}$/.test(hex)) break;
            out += String.fromCharCode(parseInt(hex, 16));
            i += 6;
            continue;
          }
          out += Object.hasOwn(ESCAPES, next) ? ESCAPES[next] : next;
          i += 2;
          continue;
        }
        out += c;
        i++;
      }
      i = s.length;
      complete = false;
      return out;
    }

    function number() {
      const match = s.slice(i).match(/^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/);
      if (!match) {
        i = s.length;
        complete = false;
        return undefined;
      }
      i += match[0].length;
      if (i >= s.length) {
        // 数字后面还可能有位数没到：先不显示
        complete = false;
        return undefined;
      }
      return Number(match[0]);
    }

    function literal() {
      for (const [word, value] of [["true", true], ["false", false], ["null", null]]) {
        if (s.startsWith(word, i)) {
          i += word.length;
          return value;
        }
      }
      i = s.length;
      complete = false;
      return undefined;
    }

    function array() {
      i++;
      const out = [];
      for (;;) {
        skipSpace();
        if (i >= s.length) {
          complete = false;
          return out;
        }
        if (s[i] === "]") {
          i++;
          return out;
        }
        if (s[i] === ",") {
          i++;
          continue;
        }
        const item = value();
        if (item !== undefined) out.push(item);
        if (i >= s.length) return out;
      }
    }

    function object() {
      i++;
      const out = {};
      for (;;) {
        skipSpace();
        if (i >= s.length) {
          complete = false;
          return out;
        }
        if (s[i] === "}") {
          i++;
          return out;
        }
        if (s[i] === ",") {
          i++;
          continue;
        }
        if (s[i] !== '"') {
          i = s.length;
          complete = false;
          return out;
        }
        const key = string();
        if (!complete) return out;
        skipSpace();
        if (s[i] !== ":") {
          i = s.length;
          complete = false;
          return out;
        }
        i++;
        const item = value();
        if (item !== undefined) out[key] = item;
        if (i >= s.length) return out;
      }
    }

    function value() {
      skipSpace();
      if (i >= s.length) {
        complete = false;
        return undefined;
      }
      const c = s[i];
      if (c === "{") return object();
      if (c === "[") return array();
      if (c === '"') return string();
      if (c === "t" || c === "f" || c === "n") return literal();
      return number();
    }

    const result = value();
    return result === undefined ? {} : result;
  }

  return { fillSection, outlineDocument, parsePartialJson, pendingMarker, pendingSections, parsePendingLine, splitBlocks };
});
