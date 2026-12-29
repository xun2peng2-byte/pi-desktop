"use strict";

(function (root) {
  const WHERE_OPERATORS = ["=", "!=", ">", ">=", "<", "<=", "LIKE", "NOT LIKE", "IN", "NOT IN", "IS NULL", "IS NOT NULL", "BETWEEN"];
  const WHERE_LOGIC_KEYWORDS = ["AND", "OR"];
  const WHERE_NOT_OPERATORS = ["LIKE", "IN", "BETWEEN"];
  const WHERE_IS_RHS = ["NULL", "NOT NULL"];
  const WHERE_IS_NOT_RHS = ["NULL"];
  const WHERE_COMPARE_WORDS = new Set(["LIKE", "ILIKE", "IN", "BETWEEN", "REGEXP"]);
  const WHERE_TERMINAL_OPS = new Set(["IS NULL", "IS NOT NULL", "NULL", "NOT NULL"]);

  /** 将光标前文本词法化；处于未闭合引号内时返回 inQuote: true */
  function tokenizeWherePrefix(before) {
    const tokens = [];
    const len = before.length;
    let i = 0;
    while (i < len) {
      const ch = before[i];
      if (/\s/.test(ch)) {
        i++;
        continue;
      }
      if (ch === "'" || ch === '"') {
        const start = i;
        const quote = ch;
        i++;
        let closed = false;
        while (i < len) {
          if (before[i] === "\\" && i + 1 < len) {
            i += 2;
            continue;
          }
          if (before[i] === quote) {
            if (before[i + 1] === quote) {
              i += 2;
              continue;
            }
            i++;
            closed = true;
            break;
          }
          i++;
        }
        if (!closed) return { inQuote: true, tokens: [], endsWithSpace: false };
        const raw = before.slice(start, i);
        tokens.push({ type: "str", text: raw, inner: raw.slice(1, -1), quote, start, end: i });
        continue;
      }
      if (ch === "`" || ch === "[") {
        const start = i;
        const close = ch === "`" ? "`" : "]";
        i++;
        let closed = false;
        while (i < len) {
          if (before[i] === close) {
            if (before[i + 1] === close) {
              i += 2;
              continue;
            }
            i++;
            closed = true;
            break;
          }
          i++;
        }
        if (!closed) return { inQuote: true, tokens: [], endsWithSpace: false };
        const raw = before.slice(start, i);
        tokens.push({ type: "qident", text: raw.slice(1, -1), raw, start, end: i });
        continue;
      }
      const two = before.slice(i, i + 2);
      if (two === "!=" || two === "<>" || two === ">=" || two === "<=") {
        tokens.push({ type: "op", text: two, start: i, end: i + 2 });
        i += 2;
        continue;
      }
      if (ch === "=" || ch === ">" || ch === "<") {
        tokens.push({ type: "op", text: ch, start: i, end: i + 1 });
        i++;
        continue;
      }
      if (ch === "(" || ch === ")" || ch === ",") {
        tokens.push({ type: "punct", text: ch, start: i, end: i + 1 });
        i++;
        continue;
      }
      const numMatch = /^\d+(?:\.\d+)?/.exec(before.slice(i));
      if (numMatch) {
        const text = numMatch[0];
        tokens.push({ type: "num", text, start: i, end: i + text.length });
        i += text.length;
        continue;
      }
      const wordMatch = /^[A-Za-z_\u4e00-\u9fa5][\w\u4e00-\u9fa5$]*/.exec(before.slice(i));
      if (wordMatch) {
        const text = wordMatch[0];
        tokens.push({ type: "word", text, upper: text.toUpperCase(), start: i, end: i + text.length });
        i += text.length;
        continue;
      }
      tokens.push({ type: "other", text: ch, start: i, end: i + 1 });
      i++;
    }
    return { inQuote: false, tokens, endsWithSpace: len > 0 && /\s$/.test(before) };
  }

  function whereColumns(tab) {
    return (tab && tab.colMeta && tab.colMeta.length) ? tab.colMeta : ((tab && tab.columns) || []);
  }

  function isBetweenAndAt(tokens, andIdx) {
    let depth = 0;
    for (let i = andIdx - 1; i >= 0; i--) {
      const t = tokens[i];
      if (t.type === "punct" && t.text === ")") { depth++; continue; }
      if (t.type === "punct" && t.text === "(") {
        if (depth === 0) return false;
        depth--;
        continue;
      }
      if (depth > 0) continue;
      if (t.type === "word") {
        if (t.upper === "BETWEEN") return true;
        if (t.upper === "AND" || t.upper === "OR") return false;
      }
      if (t.type === "punct" && t.text === ",") return false;
    }
    return false;
  }

  function enclosingParenIsBoolean(tokens, endIdx) {
    let depth = 0;
    for (let i = endIdx; i >= 0; i--) {
      const t = tokens[i];
      if (t.type === "punct" && t.text === ")") { depth++; continue; }
      if (t.type === "punct" && t.text === "(") {
        if (depth === 0) {
          const prev = tokens[i - 1];
          if (!prev) return true;
          if (prev.type === "punct" && prev.text === "(") return true;
          if (prev.type === "word" && (prev.upper === "AND" || prev.upper === "OR" || prev.upper === "NOT")) return true;
          return false;
        }
        depth--;
      }
    }
    return false;
  }

  /**
   * 解析 WHERE 输入上下文：
   * - 字符串字面量内 / 比较操作符后（待填值）/ 已完成条件后（无连接词前缀）：返回 null，避免弹出并劫持回车搜索
   * - 行首 / AND / OR / NOT / 布尔左括号后：推荐列（行首无前缀时不预选，直接按回车仍提交）
   * - 完整列名后（空格或刚接受补全或键入操作符前缀）：推荐操作符
   * - 已完成条件 + 空格 + 词前缀：仅推荐 AND / OR
   */
  function whereContext(tab, text, pos, opts) {
    const manual = Boolean(opts && opts.manual);
    const afterAccept = Boolean(opts && opts.afterAccept);
    const caret = typeof pos === "number" ? pos : text.length;
    const before = text.slice(0, caret);
    const lex = tokenizeWherePrefix(before);
    if (lex.inQuote) return null;

    const { tokens, endsWithSpace } = lex;
    let prefix = "";
    let prevTokens = tokens;
    if (!endsWithSpace && tokens.length && tokens[tokens.length - 1].type === "word") {
      prefix = tokens[tokens.length - 1].text;
      prevTokens = tokens.slice(0, -1);
    }

    const colNames = new Set(whereColumns(tab).map((c) => c.name.toLowerCase()));
    const isColToken = (t) => {
      if (!t) return false;
      if (t.type === "qident") return true;
      if (t.type === "word") return colNames.has(t.text.toLowerCase());
      if (t.type === "str" && t.quote === '"') return colNames.has(t.inner.toLowerCase());
      return false;
    };
    const isCompareToken = (t) => !!t && (t.type === "op" || (t.type === "word" && WHERE_COMPARE_WORDS.has(t.upper)));
    const isBoolNotAt = (idx) => {
      const t = prevTokens[idx];
      if (!t || t.type !== "word" || t.upper !== "NOT") return false;
      const beforeNot = prevTokens[idx - 1];
      if (!beforeNot) return true;
      if (beforeNot.type === "punct" && beforeNot.text === "(") return true;
      return beforeNot.type === "word" && (beforeNot.upper === "AND" || beforeNot.upper === "OR" || beforeNot.upper === "NOT");
    };
    const isExprStarterAt = (idx) => {
      if (idx < 0) return true;
      const t = prevTokens[idx];
      if (t.type === "word" && t.upper === "OR") return true;
      if (t.type === "word" && t.upper === "AND") return !isBetweenAndAt(prevTokens, idx);
      if (isBoolNotAt(idx)) return true;
      if (t.type === "punct" && t.text === "(") return enclosingParenIsBoolean(prevTokens, idx);
      return false;
    };

    // 1. 表达式起始位置（开头 / 布尔 AND / OR / 一元 NOT / 布尔左括号后）
    if (isExprStarterAt(prevTokens.length - 1)) {
      if (afterAccept && prefix && colNames.has(prefix.toLowerCase())) {
        return { mode: "operator", prefix: "", preselect: false };
      }
      return { mode: "column", prefix, preselect: prefix.length > 0 };
    }

    const lastIdx = prevTokens.length - 1;
    const last = prevTokens[lastIdx];
    const prev2 = prevTokens[lastIdx - 1];

    // 2. 期望值位置（=, !=, >, <, LIKE, IN, BETWEEN, BETWEEN x AND, IN(...) 内）
    const expectingValue =
      isCompareToken(last) ||
      (last.type === "word" && last.upper === "AND" && isBetweenAndAt(prevTokens, lastIdx)) ||
      (last.type === "punct" && (last.text === "(" || last.text === ","));
    if (expectingValue) {
      if (manual) return { mode: "column", prefix, preselect: prefix.length > 0 };
      return null;
    }

    // 3. 列名 + IS / IS NOT / NOT 后的操作符补全
    const colBefore = (idx) => isColToken(prevTokens[idx]) && isExprStarterAt(idx - 1);
    if (last.type === "word" && last.upper === "NOT" && prev2 && prev2.type === "word" && prev2.upper === "IS" && colBefore(lastIdx - 2)) {
      return { mode: "is_not_rhs", prefix, preselect: prefix.length > 0 };
    }
    if (last.type === "word" && last.upper === "IS" && colBefore(lastIdx - 1)) {
      return { mode: "is_rhs", prefix, preselect: prefix.length > 0 };
    }
    if (last.type === "word" && last.upper === "NOT" && colBefore(lastIdx - 1)) {
      return { mode: "not_op", prefix, preselect: prefix.length > 0 };
    }

    // 4. LHS 列名之后（已有空格或正在输入操作符关键词，如 user_code li / user_code is）
    if (colBefore(lastIdx)) {
      const hasGap = prefix ? last.end < before.length - prefix.length : endsWithSpace;
      if (hasGap || afterAccept || manual) {
        return { mode: "operator", prefix, preselect: prefix.length > 0 };
      }
      return null;
    }

    // 5. 其余均为已完成的值/条件（如 user_code=''、id = 123、IN (1, 2)、IS NULL 等）
    // 只有空出一格并开始输入连接词前缀（a / o）或手动 Ctrl+Space 才提示 AND / OR
    if (prefix && last.end < before.length - prefix.length) {
      return { mode: "logic", prefix, preselect: true };
    }
    if (manual && endsWithSpace) {
      return { mode: "logic", prefix: "", preselect: false };
    }
    return null;
  }

  function whereItems(tab, ctxx) {
    const prefix = (ctxx.prefix || "").toLowerCase();
    if (ctxx.mode === "operator") {
      const list = prefix ? WHERE_OPERATORS.filter((op) => op.toLowerCase().startsWith(prefix)) : WHERE_OPERATORS;
      return list.map((op) => ({ label: op, kind: "op", dim: "" }));
    }
    if (ctxx.mode === "not_op") {
      const list = prefix ? WHERE_NOT_OPERATORS.filter((op) => op.toLowerCase().startsWith(prefix)) : WHERE_NOT_OPERATORS;
      return list.map((op) => ({ label: op, kind: "op", dim: "" }));
    }
    if (ctxx.mode === "is_rhs") {
      const list = prefix ? WHERE_IS_RHS.filter((op) => op.toLowerCase().startsWith(prefix)) : WHERE_IS_RHS;
      return list.map((op) => ({ label: op, kind: "op", dim: "" }));
    }
    if (ctxx.mode === "is_not_rhs") {
      const list = prefix ? WHERE_IS_NOT_RHS.filter((op) => op.toLowerCase().startsWith(prefix)) : WHERE_IS_NOT_RHS;
      return list.map((op) => ({ label: op, kind: "op", dim: "" }));
    }
    if (ctxx.mode === "logic") {
      const list = prefix ? WHERE_LOGIC_KEYWORDS.filter((k) => k.toLowerCase().startsWith(prefix)) : WHERE_LOGIC_KEYWORDS;
      return list.map((k) => ({ label: k, kind: "kw", dim: "" }));
    }
    const cols = whereColumns(tab).map((c) => ({
      label: c.name,
      kind: "col",
      dim: [c.type, c.comment].filter(Boolean).join(" · "),
      comment: (c.comment || "").toLowerCase(),
    }));
    if (!prefix) return cols;
    const nameMatches = cols.filter((it) => it.label.toLowerCase().startsWith(prefix));
    const commentMatches = cols.filter((it) => !it.label.toLowerCase().startsWith(prefix) && it.comment && it.comment.includes(prefix));
    const matchedKws = "not".startsWith(prefix) ? [{ label: "NOT", kind: "kw", dim: "" }] : [];
    return nameMatches.concat(commentMatches, matchedKws);
  }

  function visibleColumns(tab) {
    return (tab.columns || []).filter((c) => !tab.hiddenCols.has(c.name));
  }

  /** 单元格当前文本（含待提交更改） */
  function cellRawText(tab, ri, col) {
    const row = tab.rows[ri];
    if (!row) return "";
    const change = tab.edits.get(ri) && tab.edits.get(ri)[col];
    const value = change ? (change.isNull ? null : change.value) : row[col];
    return value === null || value === undefined ? "" : String(value);
  }

  function newRowRawText(tab, ni) {
    const nr = tab.newRows[ni];
    if (!nr) return "";
    return visibleColumns(tab).map((c) => (nr.values[c.name] === undefined || nr.values[c.name] === null ? "" : String(nr.values[c.name]))).join(" ");
  }

  /** TSV 单元格：含制表符/换行/引号时加引号转义（Excel 兼容） */
  function tsvCell(value) {
    const s = String(value == null ? "" : value);
    return /[\t\r\n"]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }

  /** 解析粘贴文本为二维网格（TSV / CSV 混合：优先制表符，否则逗号） */
  function parseTsvGrid(text) {
    const src = String(text == null ? "" : text).replace(/\r\n/g, "\n").replace(/\r/g, "\n");
    const sep = src.includes("\t") ? "\t" : ",";
    const rows = [];
    let row = [];
    let field = "";
    let quoted = false;
    for (let i = 0; i < src.length; i++) {
      const ch = src[i];
      if (quoted) {
        if (ch === '"' && src[i + 1] === '"') { field += '"'; i += 1; continue; }
        if (ch === '"') { quoted = false; continue; }
        field += ch;
        continue;
      }
      if (ch === '"') { quoted = true; continue; }
      if (ch === sep) { row.push(field); field = ""; continue; }
      if (ch === "\n") { row.push(field); rows.push(row); row = []; field = ""; continue; }
      field += ch;
    }
    if (field !== "" || row.length) { row.push(field); rows.push(row); }
    while (rows.length && rows[rows.length - 1].every((c) => c === "")) rows.pop();
    return rows;
  }

  const api = { WHERE_TERMINAL_OPS, tokenizeWherePrefix, whereContext, whereItems, visibleColumns, cellRawText, newRowRawText, tsvCell, parseTsvGrid };
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.DbGridModel = api;
})(typeof window !== "undefined" ? window : globalThis);
